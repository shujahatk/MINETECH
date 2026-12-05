/**
 * MineTech CRM — Unified Lead Classification Service
 * Single source of truth for Buyer, Seller, Buyer & Seller, and Unassigned lead classifications.
 * Shared across CRM table filters, Pipeline counters, Kanban cards, CSV imports, and MineTech AI.
 *
 * Strict Evidence Rules:
 * - BUYER ('Buyer'): Explicit evidence that the company purchases/sources minerals/materials.
 * - SELLER ('Seller'): Explicit evidence that the company supplies/produces/sells/exports minerals/materials.
 * - BUYER_AND_SELLER ('Buyer & Seller'): Explicit evidence of both activities.
 * - UNASSIGNED ('Unassigned'): Insufficient information to establish either classification.
 *
 * NEVER classify a lead as Buyer solely from job_title (e.g. "Purchasing").
 * NEVER classify a lead as Seller solely because company_type is "Manufacturer" or a default placeholder.
 */

export const LEAD_ROLES = ['Buyer', 'Seller', 'Buyer & Seller', 'Unassigned'];

export const CANONICAL_ROLE_ENUMS = {
  Buyer: 'BUYER',
  Seller: 'SELLER',
  'Buyer & Seller': 'BUYER_AND_SELLER',
  Unassigned: 'UNASSIGNED',
};

export const ENUM_TO_DISPLAY_ROLE = {
  BUYER: 'Buyer',
  SELLER: 'Seller',
  BUYER_AND_SELLER: 'Buyer & Seller',
  UNASSIGNED: 'Unassigned',
};

export const ROLE_BADGE_STYLES = {
  Buyer: 'bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-500/25',
  Seller: 'bg-purple-500/10 text-purple-600 dark:text-purple-400 border-purple-500/25',
  'Buyer & Seller': 'bg-teal-500/10 text-teal-600 dark:text-teal-400 border-teal-500/25',
  Unassigned: 'bg-muted text-muted-foreground border-border',
};

export const ROLE_TEXT_COLORS = {
  ALL: 'text-foreground',
  Buyer: 'text-blue-600 dark:text-blue-400',
  Seller: 'text-purple-600 dark:text-purple-400',
  'Buyer & Seller': 'text-teal-600 dark:text-teal-400',
  Unassigned: 'text-muted-foreground',
};

export function toCanonicalEnum(role) {
  const display = normalizeLeadRole(role);
  return CANONICAL_ROLE_ENUMS[display] || 'UNASSIGNED';
}

export function fromCanonicalEnum(val) {
  return normalizeLeadRole(val);
}

function parseExplicitRoleString(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();

  if (
    lower === 'buyer_and_seller' ||
    lower === 'buyer & seller' ||
    lower === 'buyer and seller' ||
    lower === 'dual' ||
    lower === 'both' ||
    (lower.includes('buyer') && (lower.includes('seller') || lower.includes('supplier') || lower.includes('exporter')))
  ) {
    return 'Buyer & Seller';
  }
  if (lower === 'buyer' || lower === 'buyers' || lower === 'purchaser' || lower === 'importer') {
    return 'Buyer';
  }
  if (lower === 'seller' || lower === 'sellers' || lower === 'supplier' || lower === 'exporter') {
    return 'Seller';
  }
  if (lower === 'unassigned' || lower === 'unclassified' || lower === 'none' || lower === 'n/a' || lower === 'pending' || lower === 'unknown') {
    return 'Unassigned';
  }
  return null;
}

/**
 * Normalizes any lead record, raw row, string, or custom_fields object into one of four canonical roles:
 * 'Buyer' | 'Seller' | 'Buyer & Seller' | 'Unassigned'
 */
export function normalizeLeadRole(leadOrRowOrCustomFields) {
  if (!leadOrRowOrCustomFields) return 'Unassigned';

  if (typeof leadOrRowOrCustomFields === 'string') {
    return parseExplicitRoleString(leadOrRowOrCustomFields) || 'Unassigned';
  }

  const obj = leadOrRowOrCustomFields;
  const cf = obj.custom_fields || obj.customFields || obj;
  const aiIntel = obj.enrich_data?.ai_intelligence || {};

  // Only inspect explicit classification / role fields — NEVER job_title or generic company_type ("Manufacturer")
  const candidates = [
    obj.leadRole,
    obj.classification,
    obj.role,
    obj.lead_role,
    cf.leadRole,
    cf.classification,
    cf.role,
    cf.lead_role,
    obj.cf_classification,
    aiIntel.classification,
    aiIntel.leadRole,
    aiIntel.role,
  ].filter(Boolean);

  for (const raw of candidates) {
    const parsed = parseExplicitRoleString(raw);
    if (parsed) return parsed;
  }

  return 'Unassigned';
}

/**
 * Computes exact classification totals from a list of leads
 */
export function calculateClassificationCounts(leads = []) {
  const counts = {
    all: leads.length,
    buyers: 0,
    sellers: 0,
    buyer_and_sellers: 0,
    unassigned: 0,
    unclassified: 0,
  };

  for (const lead of leads) {
    const role = normalizeLeadRole(lead);
    if (role === 'Buyer') counts.buyers++;
    else if (role === 'Seller') counts.sellers++;
    else if (role === 'Buyer & Seller') counts.buyer_and_sellers++;
    else counts.unassigned++;
  }
  counts.unclassified = counts.unassigned;

  return counts;
}

/**
 * PostgREST JSONB filter clauses for Supabase database queries
 * Strictly matches canonical explicit classification fields (never guesses from supplier_type/job_title).
 */
export const CLASSIFICATION_POSTGREST_FILTERS = {
  Buyer: 'custom_fields->>classification.eq.Buyer,custom_fields->>classification.eq.BUYER,custom_fields->>leadRole.eq.Buyer,custom_fields->>lead_role.eq.Buyer',
  Seller: 'custom_fields->>classification.eq.Seller,custom_fields->>classification.eq.SELLER,custom_fields->>leadRole.eq.Seller,custom_fields->>lead_role.eq.Seller',
  'Buyer & Seller': 'custom_fields->>classification.eq.Buyer & Seller,custom_fields->>classification.eq.BUYER_AND_SELLER,custom_fields->>classification.eq.Buyer and Seller,custom_fields->>leadRole.eq.Buyer & Seller,custom_fields->>lead_role.eq.Buyer & Seller',
  Unassigned: 'custom_fields->>classification.is.null,custom_fields->>classification.eq.Unassigned,custom_fields->>classification.eq.UNASSIGNED,custom_fields->>classification.eq.Unclassified',
};
