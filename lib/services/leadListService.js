import { supabaseAdmin } from '../supabase.js';
import { deriveTemperature, TEMPERATURES, TEMPERATURE_FILTERS } from '../leads/temperature.js';
import {
  normalizeLeadRole,
  calculateClassificationCounts,
  CLASSIFICATION_POSTGREST_FILTERS,
} from './leadClassificationService.js';
import { getContactSummariesForLeads } from './contactTrackingService.js';

/**
 * Leads list service — optimised for the Leads table.
 *
 *  - Server-side filtering, sorting and pagination (never loads the whole table).
 *  - Selects only the columns the table renders; JSON fields are projected with
 *    `custom_fields->>key` so large blobs (AI studies, contacts) never leave the database.
 *  - One request returns the page and the exact total (no second count round-trip).
 *  - Owner names come from a short-lived cache; last-contact comes from one aggregate lookup
 *    for the whole page (no N+1).
 *  - Degrades gracefully when optional columns (next_follow_up_at, last_contacted_at) have not
 *    been migrated yet.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const CORE_COLUMNS =
  'id, first_name, last_name, full_name, email, phone, company, job_title, status, score, tags, is_dnc, assigned_to, created_at, updated_at';
const JSON_PROJECTION = [
  'cf_priority:custom_fields->>priority',
  'cf_next_action:custom_fields->>next_action',
  'cf_next_action_date:custom_fields->>next_action_date',
  'cf_owner:custom_fields->>assigned_salesperson',
  'cf_product:custom_fields->>product_category',
  'cf_materials:custom_fields->>materials',
  'cf_country:custom_fields->>country',
  'cf_classification:custom_fields->>classification',
  'cf_supplier_type:custom_fields->>supplier_type',
  'cf_company_type:custom_fields->>company_type',
].join(', ');

export const SORT_COLUMNS = {
  name: 'full_name',
  fullName: 'full_name',
  company: 'company',
  email: 'email',
  status: 'status',
  priority: 'score',
  score: 'score',
  leadScore: 'score',
  lastContact: 'updated_at',
  last_contact: 'updated_at',
  nextFollowUp: 'custom_fields->>next_action_date',
  next_follow_up: 'custom_fields->>next_action_date',
  createdAt: 'created_at',
  created_at: 'created_at',
  updatedAt: 'updated_at',
  updated_at: 'updated_at',
};

const HEAVY_CUSTOM_FIELD_KEYS = new Set(['ai_intelligence', 'conversation_intelligence', 'contacts']);

/* ------------------------------------------------------------------ */
/* Parameter normalisation (pure, unit-tested)                          */
/* ------------------------------------------------------------------ */

function clampInt(value, fallback, min, max) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** Strip characters that would break PostgREST filter syntax or act as wildcards. */
export function sanitizeSearch(value = '') {
  return String(value ?? '')
    .replace(/[,()%*\\"'`;:]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
}

function sanitizeToken(value = '', max = 60) {
  return String(value ?? '')
    .replace(/[,()%*\\"'`;:]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function addDays(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

export function normalizeLeadListParams(raw = {}) {
  const get = (k) => (typeof raw.get === 'function' ? raw.get(k) : raw[k]);

  const status = String(get('status') || '').trim().toUpperCase();
  const temperature = String(get('temperature') || '').trim().toUpperCase();
  const owner = String(get('owner') || '').trim();
  const campaign = String(get('campaign') || '').trim();
  const followUp = String(get('followUp') || '').trim().toLowerCase();
  const contactStatus = String(get('contactStatus') || '').trim().toLowerCase();
  const classification = String(get('classification') || '').trim();
  const product = sanitizeToken(get('product') || '');
  const today = String(get('today') || '').trim();
  const view = String(get('view') || '').trim().toLowerCase() === 'board' ? 'board' : 'table';
  const sortBy = SORT_COLUMNS[get('sortBy')] ? get('sortBy') : 'createdAt';
  const sortDir = String(get('sortDir') || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';

  return {
    page: clampInt(get('page'), 1, 1, 100000),
    limit: clampInt(get('limit'), 25, 1, 100),
    search: sanitizeSearch(get('search')),
    status: /^[A-Z_]{2,40}$/.test(status) && status !== 'ALL' ? status : '',
    temperature: TEMPERATURES.includes(temperature) ? temperature : '',
    owner: UUID_RE.test(owner) ? owner : '',
    campaign: UUID_RE.test(campaign) ? campaign : '',
    campaignQuery: !UUID_RE.test(campaign) && campaign && campaign !== 'ALL' ? sanitizeSearch(campaign) : '',
    followUp: ['overdue', 'today', 'week', 'none'].includes(followUp) ? followUp : '',
    contactStatus: [
      'never_contacted',
      'contacted',
      'successfully_reached',
      'no_answer',
      'email_sent',
      'email_replied',
      'follow_up_due',
      'follow_up_overdue',
    ].includes(contactStatus)
      ? contactStatus
      : '',
    classification: ['Buyer', 'Seller', 'Buyer & Seller', 'Unassigned', 'Unclassified', 'BUYER', 'SELLER', 'BUYER_AND_SELLER', 'UNASSIGNED'].includes(classification)
      ? normalizeLeadRole(classification)
      : '',
    today: DATE_RE.test(today) ? today : new Date().toISOString().slice(0, 10),
    product: product && product.toUpperCase() !== 'ALL' ? product : '',
    ai: '',
    tag: sanitizeToken(get('tag') || '', 40),
    view,
    sortBy,
    sortDir,
  };
}

/* ------------------------------------------------------------------ */
/* Query building                                                       */
/* ------------------------------------------------------------------ */

const BUYER_FILTER_OR = 'custom_fields->>classification.eq.Buyer,custom_fields->>leadRole.eq.Buyer,custom_fields->>lead_role.eq.Buyer,custom_fields->>classification.ilike.buyer,custom_fields->>leadRole.ilike.buyer,and(custom_fields->>classification.is.null,custom_fields->>supplier_type.ilike.%buyer%)';
const SELLER_FILTER_OR = 'custom_fields->>classification.eq.Seller,custom_fields->>leadRole.eq.Seller,custom_fields->>lead_role.eq.Seller,custom_fields->>classification.ilike.seller,custom_fields->>leadRole.ilike.seller,and(custom_fields->>classification.is.null,custom_fields->>supplier_type.ilike.%producer%),and(custom_fields->>classification.is.null,custom_fields->>supplier_type.ilike.%processor%),and(custom_fields->>classification.is.null,custom_fields->>supplier_type.ilike.%supplier%)';
const BUYER_SELLER_FILTER_OR = 'custom_fields->>classification.eq.Buyer & Seller,custom_fields->>classification.eq.Buyer and Seller,custom_fields->>leadRole.eq.Buyer & Seller,custom_fields->>lead_role.eq.Buyer & Seller';

/** Applies the normalised filter spec to a Supabase query builder. Returns the builder. */
export function applyLeadFilters(query, spec) {
  let q = query;

  if (spec.status) q = q.eq('status', spec.status);
  if (spec.owner) q = q.eq('assigned_to', spec.owner);
  if (spec.tag) q = q.contains('tags', [spec.tag]);
  if (spec.product) {
    const p = spec.product;
    q = q.or(`custom_fields->>product_category.ilike.%${p}%,custom_fields->>materials.ilike.%${p}%`);
  }
  if (Array.isArray(spec.enrolledLeadIds)) {
    if (spec.enrolledLeadIds.length === 0) {
      q = q.eq('id', '00000000-0000-0000-0000-000000000000');
    } else {
      q = q.in('id', spec.enrolledLeadIds);
    }
  }

  if (spec.temperature) q = q.or(TEMPERATURE_FILTERS[spec.temperature]);

  if (spec.followUp) {
    const col = 'custom_fields->>next_action_date';
    if (spec.followUp === 'overdue') {
      q = q.lt(col, spec.today);
    } else if (spec.followUp === 'today') {
      q = q.gte(col, spec.today).lt(col, addDays(spec.today, 1));
    } else if (spec.followUp === 'week') {
      q = q.gte(col, spec.today).lt(col, addDays(spec.today, 8));
    } else if (spec.followUp === 'none') {
      q = q.or(`${col}.is.null,${col}.eq.`);
    }
  }

  if (spec.classification === 'Buyer') {
    q = q.or(CLASSIFICATION_POSTGREST_FILTERS.Buyer);
  } else if (spec.classification === 'Seller') {
    q = q.or(CLASSIFICATION_POSTGREST_FILTERS.Seller);
  } else if (spec.classification === 'Buyer & Seller') {
    q = q.or(CLASSIFICATION_POSTGREST_FILTERS['Buyer & Seller']);
  } else if (spec.classification === 'Unassigned' || spec.classification === 'Unclassified') {
    q = q.or(CLASSIFICATION_POSTGREST_FILTERS.Unassigned);
  }

  if (spec.search) {
    const s = spec.search;
    q = q.or(`full_name.ilike.%${s}%,email.ilike.%${s}%,company.ilike.%${s}%`);
  }

  return q;
}

function buildSelect(spec, tier) {
  if (spec.view === 'board') {
    return `${CORE_COLUMNS}, custom_fields`;
  }
  return tier === 1
    ? `${CORE_COLUMNS}, ${JSON_PROJECTION}`
    : `${CORE_COLUMNS}, custom_fields`;
}

function runPageQuery(spec, tier, page) {
  const offset = (page - 1) * spec.limit;
  const ascending = spec.sortDir === 'asc';
  let q = supabaseAdmin.from('leads').select(buildSelect(spec, tier), { count: 'exact' });
  q = applyLeadFilters(q, spec);
  return q
    .order(SORT_COLUMNS[spec.sortBy], { ascending, nullsFirst: false })
    .order('id', { ascending: true })
    .range(offset, offset + spec.limit - 1);
}

/* ------------------------------------------------------------------ */
/* Lookups (cached / batched)                                           */
/* ------------------------------------------------------------------ */

let userNameCache = { at: 0, map: {}, list: [] };
const USER_CACHE_MS = 60_000;

async function loadUsers() {
  if (Date.now() - userNameCache.at < USER_CACHE_MS) return userNameCache;
  const { data } = await supabaseAdmin.from('users').select('id, name, email').limit(200);
  const map = {};
  const list = [];
  (data || []).forEach((u) => {
    const label = u.name || u.email || 'User';
    map[u.id] = label;
    list.push({ id: u.id, name: label });
  });
  userNameCache = { at: Date.now(), map, list };
  return userNameCache;
}

let lastContactRpcMissing = false;

/**
 * Latest outbound email touch per lead for one page of leads — a single aggregate lookup.
 * Uses the `leads_last_contact` RPC when migrated, otherwise two bounded queries.
 */
export async function getLastContactMap(ids = []) {
  const map = new Map();
  if (!ids.length) return map;

  const keep = (leadId, ts) => {
    if (!leadId || !ts) return;
    const prev = map.get(leadId);
    if (!prev || new Date(ts) > new Date(prev)) map.set(leadId, ts);
  };

  if (!lastContactRpcMissing) {
    const { data, error } = await supabaseAdmin.rpc('leads_last_contact', { p_lead_ids: ids });
    if (!error && Array.isArray(data)) {
      data.forEach((r) => keep(r.lead_id, r.last_contacted_at));
      return map;
    }
    if (error && (error.code === 'PGRST202' || error.code === '42883' || /could not find the function/i.test(error.message || ''))) {
      lastContactRpcMissing = true;
    }
  }

  const cap = Math.min(1000, ids.length * 6);
  const [msgs, recs] = await Promise.all([
    supabaseAdmin
      .from('email_messages')
      .select('lead_id, sent_at, created_at')
      .in('lead_id', ids)
      .eq('direction', 'outbound')
      .order('created_at', { ascending: false })
      .limit(cap),
    supabaseAdmin
      .from('email_recipients')
      .select('lead_id, sent_at')
      .in('lead_id', ids)
      .not('sent_at', 'is', null)
      .order('sent_at', { ascending: false })
      .limit(cap),
  ]);
  (msgs.data || []).forEach((m) => keep(m.lead_id, m.sent_at || m.created_at));
  (recs.data || []).forEach((r) => keep(r.lead_id, r.sent_at));
  return map;
}

/* ------------------------------------------------------------------ */
/* Row mapping (pure, unit-tested)                                      */
/* ------------------------------------------------------------------ */

function slimCustomFields(cf = {}) {
  const out = {};
  Object.keys(cf).forEach((k) => {
    if (!HEAVY_CUSTOM_FIELD_KEYS.has(k)) out[k] = cf[k];
  });
  return out;
}

export function mapLeadListRow(row, { ownerNames = {}, lastContact = null, contactSummary = null, campaigns = [], activeCampaignId = '', view = 'table' } = {}) {
  const cf = row.custom_fields || {};
  const priorityRaw = row.cf_priority ?? cf.priority ?? '';
  const nextAction = row.cf_next_action ?? cf.next_action ?? cf.nextAction ?? '';
  const nextActionDate =
    row.cf_next_action_date ?? cf.next_action_date ?? cf.nextActionDate ?? row.next_follow_up_at ?? null;
  const score = row.score === null || row.score === undefined ? null : Number(row.score);

  const first = row.first_name || '';
  const last = row.last_name || '';
  const name = row.full_name || `${first} ${last}`.trim() || row.company || row.email || 'Unnamed lead';

  let lastContactedAt = contactSummary?.lastContactedAt || lastContact || null;
  if (row.last_contacted_at && (!lastContactedAt || new Date(row.last_contacted_at) > new Date(lastContactedAt))) {
    lastContactedAt = row.last_contacted_at;
  }

  const ownerName =
    (row.assigned_to && ownerNames[row.assigned_to]) || row.cf_owner || cf.assigned_salesperson || '';

  const productCategory = row.cf_product || row.cf_materials || cf.product_category || cf.productCategory || cf.materials || '';
  const country = row.cf_country || cf.country || '';
  const slim = slimCustomFields(cf);

  const classification = normalizeLeadRole(row);

  const base = {
    id: row.id,
    _id: row.id,
    name,
    fullName: name,
    firstName: first,
    lastName: last,
    company: row.company || '',
    email: row.email || '',
    phone: row.phone || '',
    jobTitle: row.job_title || '',
    classification,
    leadRole: classification,
    role: classification,
    status: row.status || 'NEW',
    score,
    temperature: deriveTemperature({ priority: priorityRaw, score }),
    priority: String(priorityRaw || '').toUpperCase() || null,
    tags: row.tags || [],
    isDnc: Boolean(row.is_dnc),
    ownerId: row.assigned_to || null,
    ownerName,
    lastContactedAt,
    lastContactChannel: contactSummary?.lastContactChannel || null,
    lastContactOutcome: contactSummary?.lastContactOutcome || null,
    lastSuccessfulContactAt: contactSummary?.lastSuccessfulContactAt || null,
    totalCalls: contactSummary?.totalCalls || 0,
    totalEmails: contactSummary?.totalEmails || 0,
    contactStatus: contactSummary?.contactStatus || (lastContactedAt ? 'CONTACTED' : 'NEVER_CONTACTED'),
    nextAction: nextAction || '',
    nextActionDate: nextActionDate || null,
    campaigns,
    campaignEnrollment: activeCampaignId
      ? campaigns.find((c) => c.id === activeCampaignId) || null
      : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    productCategory,
    country,
    customFields: slim,
    custom_fields: slim,
  };

  if (view !== 'board') return base;

  return {
    ...base,
    priority: base.temperature, // Kanban cards badge off this field; keep it consistent with the table
    pipelineStage: base.status,
    productGrade: cf.product_grade || cf.productGrade || '',
    application: cf.application || cf.industry_application || '',
    sampleStatus: cf.sample_status || cf.sampleStatus || '',
    trialStatus: cf.trial_status || cf.trialStatus || '',
    opportunityStatus: cf.opportunity_status || cf.opportunityStatus || 'ACTIVE',
    nextFollowUpAt: row.next_follow_up_at || null,
  };
}

/* ------------------------------------------------------------------ */
/* Public API                                                           */
/* ------------------------------------------------------------------ */

function matchesContactStatusFilter(lead, filterVal, todayStr) {
  if (!filterVal) return true;
  const cs = lead.contactStatus;
  const nextDate = lead.nextActionDate ? String(lead.nextActionDate).slice(0, 10) : '';
  switch (filterVal) {
    case 'never_contacted':
      return cs === 'NEVER_CONTACTED';
    case 'contacted':
      return cs !== 'NEVER_CONTACTED';
    case 'successfully_reached':
      return cs === 'SUCCESSFULLY_REACHED' || cs === 'EMAIL_REPLIED';
    case 'no_answer':
      return cs === 'NO_ANSWER';
    case 'email_sent':
      return (lead.totalEmails || 0) > 0;
    case 'email_replied':
      return cs === 'EMAIL_REPLIED';
    case 'follow_up_due':
      return Boolean(nextDate && nextDate === todayStr);
    case 'follow_up_overdue':
      return Boolean(nextDate && nextDate < todayStr);
    default:
      return true;
  }
}

export async function getLeadsList(rawParams = {}) {
  const spec = normalizeLeadListParams(rawParams);

  // If a text query was passed for campaign, resolve to campaign IDs
  if (spec.campaignQuery && !spec.campaign) {
    const { data: matchedCamps } = await supabaseAdmin
      .from('email_campaigns')
      .select('id')
      .ilike('name', `%${spec.campaignQuery}%`)
      .limit(50);
    const ids = (matchedCamps || []).map((c) => c.id);
    if (ids.length === 1) {
      spec.campaign = ids[0];
    } else if (ids.length > 1) {
      spec.campaignIds = ids;
    } else {
      spec.campaignIds = ['00000000-0000-0000-0000-000000000000'];
    }
  }

  // Resolve campaign filter to exact enrolled lead IDs (100% deterministic, avoids PostgREST !inner join quirks)
  if (spec.campaign || (Array.isArray(spec.campaignIds) && spec.campaignIds.length > 0)) {
    let recQ = supabaseAdmin.from('email_recipients').select('lead_id').not('lead_id', 'is', null);
    if (spec.campaign) recQ = recQ.eq('campaign_id', spec.campaign);
    else recQ = recQ.in('campaign_id', spec.campaignIds);
    const { data: recLeadRows } = await recQ.limit(5000);
    spec.enrolledLeadIds = [...new Set((recLeadRows || []).map((r) => r.lead_id).filter(Boolean))];
  }

  let page = spec.page;
  let pageReset = false;

  const needsFullContactSweep = Boolean(spec.contactStatus || spec.sortBy === 'lastContact');
  const effectiveSpec = needsFullContactSweep ? { ...spec, page: 1, limit: 500 } : spec;

  let result = await runPageQuery(effectiveSpec, 1, needsFullContactSweep ? 1 : page);

  if (result.error && result.error.code !== 'PGRST103') {
    result = await runPageQuery(effectiveSpec, 2, needsFullContactSweep ? 1 : page);
  }

  if (!needsFullContactSweep && result.error && result.error.code === 'PGRST103' && page > 1) {
    page = 1;
    pageReset = true;
    result = await runPageQuery(effectiveSpec, 1, page);
    if (result.error) result = await runPageQuery(effectiveSpec, 2, page);
  }

  if (result.error) {
    const err = new Error(result.error.message || 'Could not load leads');
    err.code = result.error.code;
    throw err;
  }

  const rawRows = result.data || [];
  const seenIds = new Set();
  const rows = [];
  for (const r of rawRows) {
    if (!seenIds.has(r.id)) {
      seenIds.add(r.id);
      rows.push(r);
    }
  }

  const rowsById = new Map(rows.map((r) => [r.id, r]));

  // Compute authoritative classification breakdown across all leads (scoped to campaign if filtered)
  let countQ = supabaseAdmin.from('leads').select('id, custom_fields');
  if (Array.isArray(spec.enrolledLeadIds)) {
    if (spec.enrolledLeadIds.length === 0) {
      countQ = Promise.resolve({ data: [] });
    } else {
      countQ = supabaseAdmin.from('leads').select('id, custom_fields').in('id', spec.enrolledLeadIds);
    }
  }

  const pageIds = rows.map((r) => r.id);
  const [users, contactSummaryMap, countRes, campEnrollRes] = await Promise.all([
    loadUsers(),
    getContactSummariesForLeads(pageIds, rowsById),
    countQ,
    pageIds.length > 0
      ? supabaseAdmin
          .from('email_recipients')
          .select('lead_id, campaign_id, status, sent_at, replied_at, bounced_at, error_message, email_campaigns(id, name, status)')
          .in('lead_id', pageIds)
          .limit(1000)
      : Promise.resolve({ data: [] }),
  ]);

  const campaignsByLeadId = new Map();
  for (const er of campEnrollRes?.data || []) {
    if (!er.lead_id || !er.campaign_id) continue;
    if (!campaignsByLeadId.has(er.lead_id)) campaignsByLeadId.set(er.lead_id, []);
    campaignsByLeadId.get(er.lead_id).push({
      id: er.campaign_id,
      name: er.email_campaigns?.name || 'Campaign',
      campaignStatus: er.email_campaigns?.status || 'DRAFT',
      enrollmentStatus: er.status || 'PENDING',
      sentAt: er.sent_at || null,
      repliedAt: er.replied_at || null,
      bouncedAt: er.bounced_at || null,
      errorMessage: er.error_message || '',
    });
  }

  const allRecordsForCounts = countRes?.data && countRes.data.length > 0 ? countRes.data : rows;
  const classificationCounts = calculateClassificationCounts(allRecordsForCounts);

  let leads = rows.map((row) =>
    mapLeadListRow(row, {
      ownerNames: users.map,
      contactSummary: contactSummaryMap.get(row.id) || null,
      campaigns: campaignsByLeadId.get(row.id) || [],
      activeCampaignId: spec.campaign || '',
      view: spec.view,
    })
  );

  let total = result.count ?? rows.length;
  if (classificationCounts.all === 0 && total > 0) {
    classificationCounts.all = total;
  }

  if (needsFullContactSweep) {
    if (spec.contactStatus) {
      leads = leads.filter((l) => matchesContactStatusFilter(l, spec.contactStatus, spec.today));
    }
    if (spec.sortBy === 'lastContact') {
      const dir = spec.sortDir === 'asc' ? 1 : -1;
      leads.sort((a, b) => {
        const ta = a.lastContactedAt ? new Date(a.lastContactedAt).getTime() : 0;
        const tb = b.lastContactedAt ? new Date(b.lastContactedAt).getTime() : 0;
        return (ta - tb) * dir;
      });
    }
    total = leads.length;
    const totalPages = Math.max(1, Math.ceil(total / spec.limit));
    if (page > totalPages) {
      page = 1;
      pageReset = true;
    }
    const start = (page - 1) * spec.limit;
    leads = leads.slice(start, start + spec.limit);
  }

  return {
    leads,
    total,
    classificationCounts,
    pagination: {
      total,
      page,
      limit: spec.limit,
      totalPages: Math.max(1, Math.ceil(total / spec.limit)),
      pageReset,
    },
  };
}

export function invalidateFilterOptionsCache() {
  // Kept as a no-op export for backwards compatibility; getLeadFilterOptions always queries live Supabase.
}

function formatDuplicateCampaignLabel(name, createdAt, id) {
  let timeLabel = '';
  if (createdAt) {
    const d = new Date(createdAt);
    if (!Number.isNaN(d.getTime())) {
      const hh = String(d.getUTCHours()).padStart(2, '0');
      const mm = String(d.getUTCMinutes()).padStart(2, '0');
      timeLabel = `${hh}:${mm} UTC`;
    }
  }
  const shortId = String(id || '').slice(0, 6);
  const suffix = [timeLabel, shortId ? `#${shortId}` : ''].filter(Boolean).join(' · ');
  return suffix ? `${name} (${suffix})` : name;
}

/** Owners + campaigns for the filter dropdowns — always queried live with distinct enrolled lead counts. */
export async function getLeadFilterOptions() {
  const [users, campaignsRes, recipientsRes] = await Promise.all([
    loadUsers(),
    supabaseAdmin
      .from('email_campaigns')
      .select('id, name, status, created_at')
      .not('status', 'in', '("SETTINGS","AI_CHAT_CONVERSATION")')
      .order('created_at', { ascending: false })
      .limit(200),
    supabaseAdmin
      .from('email_recipients')
      .select('campaign_id, lead_id')
      .limit(10000),
  ]);

  if (campaignsRes.error) {
    throw new Error(`Failed to load campaigns for filter options: ${campaignsRes.error.message}`);
  }
  if (recipientsRes.error) {
    throw new Error(`Failed to load campaign recipients for filter options: ${recipientsRes.error.message}`);
  }

  // Count distinct enrolled lead_ids per campaign_id
  const distinctLeadSets = {};
  (recipientsRes.data || []).forEach((r, idx) => {
    if (!r.campaign_id) return;
    if (!distinctLeadSets[r.campaign_id]) {
      distinctLeadSets[r.campaign_id] = new Set();
    }
    distinctLeadSets[r.campaign_id].add(r.lead_id || `row_${idx}`);
  });

  const rawCampaigns = campaignsRes.data || [];
  const nameCounts = {};
  rawCampaigns.forEach((c) => {
    const key = String(c.name || 'Untitled campaign').trim().toLowerCase();
    nameCounts[key] = (nameCounts[key] || 0) + 1;
  });

  return {
    owners: users.list,
    campaigns: rawCampaigns.map((c) => {
      const baseName = c.name || 'Untitled campaign';
      const isDuplicateName = (nameCounts[baseName.trim().toLowerCase()] || 0) > 1;
      const leadCount = distinctLeadSets[c.id] ? distinctLeadSets[c.id].size : 0;
      return {
        id: c.id,
        name: baseName,
        displayName: isDuplicateName ? formatDuplicateCampaignLabel(baseName, c.created_at, c.id) : baseName,
        isDuplicateName,
        shortId: String(c.id || '').slice(0, 6),
        status: c.status || 'DRAFT',
        createdAt: c.created_at,
        leadCount,
        totalLeads: leadCount,
      };
    }),
  };
}

/** Small per-lead summary for the drawer: campaigns the lead is in + last contact. */
export async function getLeadSummary(leadId) {
  const [recipients, lastContactMap, aiRes, usersCache] = await Promise.all([
    supabaseAdmin
      .from('email_recipients')
      .select('campaign_id, status, sent_at, opened_at, clicked_at, replied_at, bounced_at, created_at')
      .eq('lead_id', leadId)
      .order('created_at', { ascending: false })
      .limit(20),
    getLastContactMap([leadId]),
    // Tiny AI snapshot (three JSON keys, not the whole study) so the drawer can show study status without loading it
    supabaseAdmin
      .from('leads')
      .select(
        'assigned_to, ai_status:enrich_data->ai_intelligence->>status, ai_relevance:enrich_data->ai_intelligence->>relevance, ai_summary:enrich_data->ai_intelligence->>leadSummary'
      )
      .eq('id', leadId)
      .maybeSingle(),
    loadUsers(),
  ]);
  const ai = aiRes.data || {};

  const rows = recipients.data || [];
  const campaignIds = [...new Set(rows.map((r) => r.campaign_id).filter(Boolean))];
  let campaignMap = {};
  if (campaignIds.length) {
    const { data: camps } = await supabaseAdmin
      .from('email_campaigns')
      .select('id, name, status')
      .in('id', campaignIds);
    campaignMap = Object.fromEntries((camps || []).map((c) => [c.id, c]));
  }

  return {
    lastContactedAt: lastContactMap.get(leadId) || null,
    ownerName: (ai.assigned_to && usersCache.map[ai.assigned_to]) || '',
    ai: ai.ai_summary
      ? {
        status: ai.ai_status || 'CURRENT',
        relevance: ai.ai_relevance || '',
        summary: String(ai.ai_summary).slice(0, 400),
      }
      : null,
    campaigns: rows.map((r) => ({
      id: r.campaign_id,
      name: campaignMap[r.campaign_id]?.name || 'Campaign',
      campaignStatus: campaignMap[r.campaign_id]?.status || '',
      recipientStatus: r.status,
      sentAt: r.sent_at,
      openedAt: r.opened_at,
      clickedAt: r.clicked_at,
      repliedAt: r.replied_at,
      bouncedAt: r.bounced_at,
    })),
  };
}

export default { getLeadsList, getLeadFilterOptions, getLeadSummary, getLastContactMap };
