import { supabaseAdmin } from '../supabase.js';

export const MAX_RECIPIENT_RETRIES = 5;

/**
 * Compute exponential backoff delay in seconds for transient failures
 */
export function computeBackoffSeconds(retryCount = 1) {
  const attempt = Math.max(1, Number(retryCount) || 1);
  return Math.min(3600, Math.pow(2, attempt - 1) * 15); // 15s, 30s, 60s, 120s, 240s
}

function isCandidateEligible(candidate, nowMs, staleThresholdMs) {
  const status = (candidate.status || '').toUpperCase();
  const isPending = status === 'PENDING';
  const lockTime = candidate.locked_at || candidate.claimed_at;
  const isStale =
    status === 'PROCESSING' &&
    lockTime &&
    new Date(lockTime).getTime() < staleThresholdMs;

  if (!isPending && !isStale) return false;

  // Never resend if already has a provider resend_id or sent_at
  if (candidate.sent_at || candidate.tokens?.resend_id || candidate.resend_id) {
    return false;
  }

  // Respect scheduled_at
  if (candidate.scheduled_at && new Date(candidate.scheduled_at).getTime() > nowMs + 2000) {
    return false;
  }

  // Respect exponential backoff next_retry_at
  const nextRetryAt = candidate.next_retry_at || candidate.tokens?.next_retry_at;
  if (nextRetryAt && new Date(nextRetryAt).getTime() > nowMs) {
    return false;
  }

  // Strict AI Generation Status Blocking
  const genStatus = candidate.tokens?.generation_status || candidate.generation_status || 'ready';
  if (genStatus !== 'ready') return false;

  // Strict Approval Status Blocking
  const approvalStatus = candidate.tokens?.approval_status || candidate.approval_status;
  if (approvalStatus && approvalStatus !== 'approved') return false;

  return true;
}

/**
 * Atomically claim a batch of pending/stale recipients for high-throughput concurrent processing.
 */
export async function claimPendingRecipientsBatch(
  workerId = 'worker-default',
  batchSize = 8,
  timeoutMinutes = 5,
  campaignId = null
) {
  const now = new Date();
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  const staleThresholdMs = nowMs - timeoutMinutes * 60 * 1000;

  let query = supabaseAdmin
    .from('email_recipients')
    .select('*')
    .in('status', ['PENDING', 'pending', 'PROCESSING', 'processing'])
    .order('created_at', { ascending: true })
    .limit(Math.max(batchSize * 4, 30));

  if (campaignId) {
    query = query.eq('campaign_id', campaignId);
  }

  const { data: candidates, error: findError } = await query;
  if (findError || !candidates || candidates.length === 0) {
    return [];
  }

  // Pre-fetch all referenced campaigns in ONE query (eliminates N+1 inside loop)
  const campIds = [...new Set(candidates.map((c) => c.campaign_id || c.blast_id).filter(Boolean))];
  const runningCampIds = new Set();
  if (campIds.length > 0) {
    const { data: camps } = await supabaseAdmin
      .from('email_campaigns')
      .select('id, status')
      .in('id', campIds);
    for (const c of camps || []) {
      if (String(c.status || '').toUpperCase() === 'RUNNING') {
        runningCampIds.add(c.id);
      }
    }
  }

  const eligible = candidates.filter((c) => {
    const cid = c.campaign_id || c.blast_id;
    if (cid && !runningCampIds.has(cid)) return false;
    return isCandidateEligible(c, nowMs, staleThresholdMs);
  });

  if (eligible.length === 0) return [];

  const targetSlice = eligible.slice(0, batchSize);
  const claimedResults = [];

  // Claim candidates concurrently via conditional atomic updates
  const claimPromises = targetSlice.map(async (candidate) => {
    const status = (candidate.status || '').toUpperCase();
    const isPending = status === 'PENDING';

    let claimQuery = supabaseAdmin
      .from('email_recipients')
      .update({
        status: 'PROCESSING',
        claimed_by: workerId,
        locked_at: nowIso,
        updated_at: nowIso,
      })
      .eq('id', candidate.id);

    if (isPending) {
      claimQuery = claimQuery.in('status', ['PENDING', 'pending']);
    } else if (candidate.locked_at) {
      claimQuery = claimQuery.eq('locked_at', candidate.locked_at);
    }

    const { data: claimed, error: lockError } = await claimQuery.select().maybeSingle();
    if (!lockError && claimed) {
      return formatClaimedRecipient(claimed);
    }
    return null;
  });

  const settled = await Promise.all(claimPromises);
  for (const item of settled) {
    if (item) claimedResults.push(item);
  }

  return claimedResults;
}

/**
 * Single-recipient atomic claimer (kept for backward compatibility)
 */
export async function claimNextPendingRecipient(arg1 = 'worker-default', arg2 = 5, arg3 = null) {
  let workerId = 'worker-default';
  let timeoutMinutes = 5;
  let campaignId = null;

  if (typeof arg2 === 'string') {
    campaignId = arg1;
    workerId = arg2;
    timeoutMinutes = typeof arg3 === 'number' ? arg3 : 5;
  } else {
    workerId = typeof arg1 === 'string' ? arg1 : 'worker-default';
    timeoutMinutes = typeof arg2 === 'number' ? arg2 : 5;
    campaignId = arg3;
  }

  const batch = await claimPendingRecipientsBatch(workerId, 1, timeoutMinutes, campaignId);
  return batch[0] || null;
}

function formatClaimedRecipient(row) {
  return {
    ...row,
    _id: row.id,
    leadId: row.lead_id,
    campaignId: row.campaign_id || row.blast_id,
    blast_id: row.blast_id || row.campaign_id,
    resendId: row.resend_id || row.tokens?.resend_id || '',
    generatedSubject: row.generated_subject || row.custom_subject || row.tokens?.generated_subject || '',
    generatedBody: row.generated_body || row.custom_body || row.tokens?.generated_body || '',
    generationStatus: row.tokens?.generation_status || row.generation_status || 'ready',
  };
}

/**
 * Release lock on transient failure with exponential backoff retry scheduling.
 * Marks permanent FAILED once MAX_RECIPIENT_RETRIES is exceeded.
 */
export async function releaseRecipientLock(recipientId, errorMsg = '', existingTokens = null) {
  const cleanId = typeof recipientId === 'object' && recipientId.id ? recipientId.id : recipientId;
  const now = new Date();
  const nowIso = now.toISOString();

  let tokens = existingTokens;
  if (!tokens) {
    const { data: rec } = await supabaseAdmin
      .from('email_recipients')
      .select('tokens')
      .eq('id', cleanId)
      .maybeSingle();
    tokens = rec?.tokens || {};
  }

  const nextRetryCount = (Number(tokens.retry_count) || 0) + 1;
  if (nextRetryCount > MAX_RECIPIENT_RETRIES) {
    return markRecipientFailed(cleanId, `Max retries (${MAX_RECIPIENT_RETRIES}) exceeded: ${errorMsg}`);
  }

  const backoffSec = computeBackoffSeconds(nextRetryCount);
  const nextRetryIso = new Date(now.getTime() + backoffSec * 1000).toISOString();

  return supabaseAdmin
    .from('email_recipients')
    .update({
      status: 'PENDING',
      claimed_by: null,
      locked_at: null,
      error_message: String(errorMsg || ''),
      tokens: {
        ...tokens,
        retry_count: nextRetryCount,
        next_retry_at: nextRetryIso,
        last_error: String(errorMsg || ''),
      },
      updated_at: nowIso,
    })
    .eq('id', cleanId);
}

/**
 * Mark recipient as successfully sent with provider message ID (idempotent)
 */
export async function markRecipientSent(recipientId, providerMessageId = null, existingTokens = null) {
  const cleanId = typeof recipientId === 'object' && recipientId.id ? recipientId.id : recipientId;
  const nowIso = new Date().toISOString();

  let currentTokens = existingTokens;
  if (!currentTokens) {
    const { data: currentRec } = await supabaseAdmin
      .from('email_recipients')
      .select('tokens')
      .eq('id', cleanId)
      .maybeSingle();
    currentTokens = currentRec?.tokens || {};
  }

  const updatedTokens = {
    ...currentTokens,
    next_retry_at: null,
  };
  if (providerMessageId) {
    updatedTokens.resend_id = String(providerMessageId);
  }

  return supabaseAdmin
    .from('email_recipients')
    .update({
      status: 'SENT',
      sent_at: nowIso,
      claimed_by: null,
      locked_at: null,
      error_message: '',
      tokens: updatedTokens,
      updated_at: nowIso,
    })
    .eq('id', cleanId);
}

/**
 * Mark recipient as permanently failed
 */
export async function markRecipientFailed(recipientId, errorReason = 'Failed to send') {
  const cleanId = typeof recipientId === 'object' && recipientId.id ? recipientId.id : recipientId;
  const nowIso = new Date().toISOString();

  return supabaseAdmin
    .from('email_recipients')
    .update({
      status: 'FAILED',
      error_message: String(errorReason),
      claimed_by: null,
      locked_at: null,
      updated_at: nowIso,
    })
    .eq('id', cleanId);
}

export const markRecipientPermanentFailure = markRecipientFailed;

export default {
  claimPendingRecipientsBatch,
  claimNextPendingRecipient,
  releaseRecipientLock,
  markRecipientSent,
  markRecipientFailed,
  markRecipientPermanentFailure,
  computeBackoffSeconds,
  MAX_RECIPIENT_RETRIES,
};
