import { supabaseAdmin } from '../supabase.js';

/**
 * MineTech CRM — Unified Contact Activity Tracking Service
 *
 * Tracks every communication event independently across Email, Call, SMS, and Follow-ups:
 * - Email: EMAIL_SENT, EMAIL_DELIVERED, EMAIL_OPENED, EMAIL_CLICKED, EMAIL_BOUNCED, EMAIL_REPLIED
 * - Call:  CALL_INITIATED, CALL_RINGING, CALL_ANSWERED, CALL_COMPLETED, CALL_UNANSWERED, CALL_FAILED
 * - Follow-up: FOLLOW_UP_SCHEDULED, FOLLOW_UP_COMPLETED
 *
 * Strict semantic rules:
 * - Queued/Sent email != Delivered email.
 * - Initiated/Ringing call != Answered call.
 */

export const CONTACT_STATUSES = {
  NEVER_CONTACTED: 'NEVER_CONTACTED',
  CONTACTED: 'CONTACTED',
  SUCCESSFULLY_REACHED: 'SUCCESSFULLY_REACHED',
  NO_ANSWER: 'NO_ANSWER',
  EMAIL_SENT: 'EMAIL_SENT',
  EMAIL_REPLIED: 'EMAIL_REPLIED',
  EMAIL_BOUNCED: 'EMAIL_BOUNCED',
};

const DELIVERED_EMAIL_STATUSES = new Set(['DELIVERED', 'OPENED', 'CLICKED', 'REPLIED']);
const ANSWERED_CALL_STATUSES = new Set(['in-progress', 'answered']);
const UNANSWERED_CALL_STATUSES = new Set(['no-answer', 'busy', 'canceled']);
const FAILED_CALL_STATUSES = new Set(['failed']);

/**
 * Record an independent chronological contact activity in activity_logs
 */
export async function recordContactEvent({
  leadId,
  userId = null,
  type,
  description,
  metadata = {},
}) {
  if (!leadId || !type) return null;
  try {
    const { data, error } = await supabaseAdmin
      .from('activity_logs')
      .insert({
        lead_id: leadId,
        user_id: userId || null,
        type: String(type).toUpperCase(),
        description: description || String(type),
        metadata,
        created_at: new Date().toISOString(),
      })
      .select()
      .maybeSingle();

    if (error) {
      console.warn('[ContactTracking] activity_logs insert warning:', error.message);
      return null;
    }
    return data;
  } catch (err) {
    console.warn('[ContactTracking] recordContactEvent error:', err.message);
    return null;
  }
}

/**
 * Batch-compute authoritative contact summaries for a list of lead IDs
 * from real email_messages, email_recipients, calls, and activity_logs.
 */
export async function getContactSummariesForLeads(leadIds = [], leadsById = new Map()) {
  const summaryMap = new Map();
  if (!Array.isArray(leadIds) || leadIds.length === 0) return summaryMap;

  for (const id of leadIds) {
    summaryMap.set(id, {
      lastContactedAt: null,
      lastContactChannel: null,
      lastContactOutcome: null,
      lastSuccessfulContactAt: null,
      totalCalls: 0,
      totalEmails: 0,
      emailDelivered: false,
      emailReplied: false,
      emailBounced: false,
      callAnswered: false,
      callUnanswered: false,
      contactStatus: CONTACT_STATUSES.NEVER_CONTACTED,
    });
  }

  const cap = Math.min(2000, leadIds.length * 10);
  const [msgsRes, recsRes, callsRes, actsRes] = await Promise.all([
    supabaseAdmin
      .from('email_messages')
      .select('lead_id, direction, status, sent_at, created_at')
      .in('lead_id', leadIds)
      .order('created_at', { ascending: false })
      .limit(cap),
    supabaseAdmin
      .from('email_recipients')
      .select('lead_id, status, sent_at, opened_at, clicked_at, replied_at, bounced_at, created_at')
      .in('lead_id', leadIds)
      .order('created_at', { ascending: false })
      .limit(cap),
    supabaseAdmin
      .from('calls')
      .select('lead_id, direction, status, duration, outcome, created_at')
      .in('lead_id', leadIds)
      .order('created_at', { ascending: false })
      .limit(cap),
    supabaseAdmin
      .from('activity_logs')
      .select('lead_id, type, created_at')
      .in('lead_id', leadIds)
      .order('created_at', { ascending: false })
      .limit(cap),
  ]);

  const considerTouch = (entry, ts, channel, outcome, isSuccessful = false) => {
    if (!ts) return;
    const tMs = new Date(ts).getTime();
    if (!Number.isFinite(tMs)) return;

    if (!entry.lastContactedAt || tMs > new Date(entry.lastContactedAt).getTime()) {
      entry.lastContactedAt = ts;
      entry.lastContactChannel = channel;
      entry.lastContactOutcome = outcome;
    }
    if (isSuccessful) {
      if (!entry.lastSuccessfulContactAt || tMs > new Date(entry.lastSuccessfulContactAt).getTime()) {
        entry.lastSuccessfulContactAt = ts;
      }
    }
  };

  // Deduplicate blast emails vs email_messages per timestamp bucket where possible
  const seenEmailMsgs = new Set();
  for (const m of msgsRes.data || []) {
    const entry = summaryMap.get(m.lead_id);
    if (!entry) continue;
    const ts = m.sent_at || m.created_at;
    const st = String(m.status || '').toLowerCase();

    if (m.direction === 'inbound') {
      entry.emailReplied = true;
      considerTouch(entry, ts, 'email', 'Replied', true);
    } else {
      entry.totalEmails++;
      seenEmailMsgs.add(`${m.lead_id}:${String(ts).slice(0, 16)}`);
      const isDeliv = ['delivered', 'opened', 'clicked', 'replied'].includes(st);
      if (isDeliv) entry.emailDelivered = true;
      if (st === 'bounced' || st === 'failed') entry.emailBounced = true;
      const outcome =
        st === 'replied'
          ? 'Replied'
          : st === 'clicked'
            ? 'Clicked'
            : st === 'opened'
              ? 'Opened'
              : st === 'delivered'
                ? 'Delivered'
                : st === 'bounced'
                  ? 'Bounced'
                  : st === 'failed'
                    ? 'Failed'
                    : 'Sent';
      considerTouch(entry, ts, 'email', outcome, isDeliv);
    }
  }

  for (const r of recsRes.data || []) {
    const entry = summaryMap.get(r.lead_id);
    if (!entry) continue;
    const st = String(r.status || '').toUpperCase();
    const ts = r.replied_at || r.clicked_at || r.opened_at || r.bounced_at || r.sent_at;
    if (!ts) continue;

    if (r.sent_at && !seenEmailMsgs.has(`${r.lead_id}:${String(r.sent_at).slice(0, 16)}`)) {
      entry.totalEmails++;
    }
    if (DELIVERED_EMAIL_STATUSES.has(st) || r.opened_at || r.clicked_at) entry.emailDelivered = true;
    if (r.replied_at || st === 'REPLIED') entry.emailReplied = true;
    if (r.bounced_at || st === 'BOUNCED') entry.emailBounced = true;

    const outcome =
      r.replied_at || st === 'REPLIED'
        ? 'Replied'
        : r.bounced_at || st === 'BOUNCED'
          ? 'Bounced'
          : r.clicked_at || st === 'CLICKED'
            ? 'Clicked'
            : r.opened_at || st === 'OPENED'
              ? 'Opened'
              : st === 'DELIVERED'
                ? 'Delivered'
                : st === 'FAILED'
                  ? 'Failed'
                  : 'Sent';

    const isSuccessful = Boolean(r.replied_at || r.clicked_at || r.opened_at || DELIVERED_EMAIL_STATUSES.has(st));
    considerTouch(entry, ts, 'email', outcome, isSuccessful);
  }

  for (const c of callsRes.data || []) {
    const entry = summaryMap.get(c.lead_id);
    if (!entry) continue;
    entry.totalCalls++;
    const st = String(c.status || '').toLowerCase();
    const dur = Number(c.duration) || 0;
    const isAnswered = ANSWERED_CALL_STATUSES.has(st) || (st === 'completed' && dur > 0) || /answered|interested|callback|meeting/i.test(c.outcome || '');
    const isUnanswered = UNANSWERED_CALL_STATUSES.has(st) || (st === 'completed' && dur === 0 && !c.outcome) || /no.?answer|busy|voicemail/i.test(c.outcome || '');
    const isFailed = FAILED_CALL_STATUSES.has(st);

    if (isAnswered) entry.callAnswered = true;
    if (isUnanswered) entry.callUnanswered = true;

    const outcome = c.outcome
      ? c.outcome
      : isAnswered
        ? 'Answered'
        : isUnanswered
          ? 'No Answer'
          : isFailed
            ? 'Failed'
            : st === 'ringing'
              ? 'Ringing'
              : 'Initiated';

    considerTouch(entry, c.created_at, 'call', outcome, isAnswered);
  }

  for (const a of actsRes.data || []) {
    const entry = summaryMap.get(a.lead_id);
    if (!entry) continue;
    const t = String(a.type || '').toUpperCase();
    if (t === 'EMAIL_REPLIED') entry.emailReplied = true;
    if (t === 'EMAIL_DELIVERED' || t === 'EMAIL_OPENED' || t === 'EMAIL_CLICKED') entry.emailDelivered = true;
    if (t === 'CALL_ANSWERED') entry.callAnswered = true;
    if (t === 'CALL_UNANSWERED') entry.callUnanswered = true;
  }

  // Resolve final canonical contactStatus for each lead
  for (const [id, entry] of summaryMap.entries()) {
    const leadRow = leadsById.get(id);
    const leadStatus = String(leadRow?.status || '').toUpperCase();

    if (entry.emailReplied || leadStatus === 'ENGAGED') {
      entry.contactStatus = CONTACT_STATUSES.EMAIL_REPLIED;
    } else if (entry.callAnswered || entry.emailDelivered) {
      entry.contactStatus = CONTACT_STATUSES.SUCCESSFULLY_REACHED;
    } else if (entry.callUnanswered && entry.totalEmails === 0) {
      entry.contactStatus = CONTACT_STATUSES.NO_ANSWER;
    } else if (entry.emailBounced && !entry.emailDelivered && !entry.callAnswered) {
      entry.contactStatus = CONTACT_STATUSES.EMAIL_BOUNCED;
    } else if (entry.totalEmails > 0) {
      entry.contactStatus = CONTACT_STATUSES.EMAIL_SENT;
    } else if (entry.totalCalls > 0 || entry.lastContactedAt || leadStatus === 'CONTACTED') {
      entry.contactStatus = CONTACT_STATUSES.CONTACTED;
    } else {
      entry.contactStatus = CONTACT_STATUSES.NEVER_CONTACTED;
    }
  }

  return summaryMap;
}
