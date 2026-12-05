import { supabaseAdmin } from '../supabase.js';
import { sendLeadEmail, EMAIL_CONFIG, isTransientError } from '../services/emailService.js';
import {
  claimPendingRecipientsBatch,
  releaseRecipientLock,
  markRecipientSent,
  markRecipientPermanentFailure,
} from '../queue/claimRecipient.js';

const DEFAULT_CONCURRENCY = Math.min(6, Math.max(2, parseInt(process.env.EMAIL_WORKER_CONCURRENCY || '4', 10)));
const DEFAULT_BATCH_SIZE = 10;

export function getDynamicRateDelay() {
  const ratePerMin = EMAIL_CONFIG.RATE_LIMIT_PER_MINUTE || 60;
  return Math.max(150, Math.floor(60000 / ratePerMin));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Simple token-bucket / minimum-interval pacer shared across concurrent worker slots
 * so Resend's per-minute and per-second rate limits are always respected.
 */
function createRatePacer(minIntervalMs) {
  let nextSlotMs = Date.now();
  return async () => {
    const now = Date.now();
    const waitMs = Math.max(0, nextSlotMs - now);
    nextSlotMs = Math.max(now, nextSlotMs) + minIntervalMs;
    if (waitMs > 0) await sleep(waitMs);
  };
}

/**
 * High-throughput asynchronous campaign worker:
 * - Batch claims eligible recipients (single DB round-trip)
 * - Pre-fetches leads for the batch in ONE query
 * - Processes recipients with controlled concurrency & Resend rate-limit pacing
 * - Passes deterministic Idempotency-Key to Resend to prevent duplicate sends
 * - Uses exponential backoff for transient errors & isolates per-recipient failures
 * - Updates campaign progress once per batch
 */
export async function runEmailBlastWorker(
  campaignId = null,
  workerId = `worker-${Date.now()}`,
  options = {}
) {
  const concurrency = options.concurrency || DEFAULT_CONCURRENCY;
  const batchSize = options.batchSize || DEFAULT_BATCH_SIZE;
  const startTimeMs = Date.now();
  const minSpacingMs = options.rateDelayMs ?? Math.max(200, Math.floor(60000 / (EMAIL_CONFIG.RATE_LIMIT_PER_MINUTE || 60)));
  const pace = createRatePacer(minSpacingMs);

  console.log(`[EmailBlastWorker] Starting batch worker ${workerId} (concurrency=${concurrency}, batch=${batchSize}) for campaign: ${campaignId || 'ALL'}`);

  let processedCount = 0;
  let failedCount = 0;
  let lastErrorMsg = '';
  let nextRetryAt = null;

  let activeCampaign = null;
  if (campaignId) {
    const { data: campData } = await supabaseAdmin
      .from('email_campaigns')
      .select('*')
      .eq('id', campaignId)
      .maybeSingle();
    activeCampaign = campData;
  }

  while (true) {
    try {
      // 1. Check if campaign was paused, cancelled, or completed
      if (campaignId) {
        const { data: currentCamp } = await supabaseAdmin
          .from('email_campaigns')
          .select('status, stats')
          .eq('id', campaignId)
          .maybeSingle();

        if (currentCamp) activeCampaign = { ...(activeCampaign || {}), ...currentCamp };
        const currentStatus = (currentCamp?.status || 'RUNNING').toUpperCase();
        if (['PAUSED', 'CANCELLED', 'DRAFT', 'COMPLETED'].includes(currentStatus)) {
          console.log(`[EmailBlastWorker] Campaign is in state "${currentStatus}". Halting worker.`);
          break;
        }
      }

      // 2. Claim a batch of eligible recipients atomically
      const batch = await claimPendingRecipientsBatch(workerId, batchSize, 5, campaignId);
      if (!batch || batch.length === 0) {
        break;
      }

      // 3. Pre-fetch all leads in the batch in ONE query
      const leadIds = [...new Set(batch.map((r) => r.lead_id || r.leadId).filter(Boolean))];
      const leadsMap = new Map();
      if (leadIds.length > 0) {
        const { data: leadRows } = await supabaseAdmin
          .from('leads')
          .select('*')
          .in('id', leadIds);
        for (const l of leadRows || []) {
          leadsMap.set(l.id, l);
        }
      }

      // 4. Process batch with controlled concurrency pool
      let batchSent = 0;
      let batchFailed = 0;
      let cursor = 0;

      const processOne = async (recipient) => {
        const recipientId = recipient.id || recipient._id;
        const leadId = recipient.lead_id || recipient.leadId;
        const targetEmail = (recipient.email || '').trim().toLowerCase();
        const targetCampId = recipient.campaign_id || recipient.campaignId || campaignId;

        // Idempotency guard: if already sent, never resend
        if (recipient.sent_at || recipient.tokens?.resend_id || recipient.resend_id) {
          await markRecipientSent(recipientId, recipient.tokens?.resend_id || recipient.resend_id, recipient.tokens);
          return;
        }

        const targetLead = leadId ? leadsMap.get(leadId) || null : null;
        if (targetLead && (targetLead.is_dnc || targetLead.status === 'DO_NOT_CONTACT' || targetLead.status === 'DNC')) {
          await markRecipientPermanentFailure(recipientId, 'Suppressed by DNC / Opt-out policy');
          batchFailed++;
          return;
        }

        const approvalStatus = recipient.tokens?.approval_status || recipient.approval_status;
        if (approvalStatus && approvalStatus !== 'approved') {
          await markRecipientPermanentFailure(recipientId, `Blocked: Recipient draft not approved (status: ${approvalStatus})`);
          batchFailed++;
          return;
        }

        const emailSubject =
          recipient.tokens?.custom_subject ||
          recipient.tokens?.subject ||
          recipient.custom_subject ||
          recipient.generatedSubject ||
          recipient.tokens?.generated_subject ||
          activeCampaign?.subject ||
          'Outbound Update';

        let rawBody =
          recipient.tokens?.custom_body_html ||
          recipient.tokens?.custom_body ||
          recipient.tokens?.body_html ||
          recipient.tokens?.body ||
          recipient.custom_body ||
          recipient.generatedBody ||
          recipient.tokens?.generated_body ||
          activeCampaign?.body_html ||
          activeCampaign?.bodyHtml ||
          '<p>We are pleased to assist you with our outbound solutions.</p>';

        const signatureHtml = recipient.tokens?.signature_html || activeCampaign?.stats?.signature_html || '';
        if (signatureHtml && !rawBody.includes(signatureHtml.trim())) {
          const sigTextOnly = signatureHtml.replace(/<[^>]*>/g, '').trim();
          const firstLineSig = sigTextOnly.split('\n')[0]?.trim() || '';
          if (!firstLineSig || !rawBody.includes(firstLineSig)) {
            rawBody = rawBody.startsWith('<') || rawBody.includes('</p>') || rawBody.includes('</div>')
              ? `${rawBody}<br/><br/>${signatureHtml}`
              : `${rawBody}\n\n${signatureHtml}`;
          }
        }

        const rawAttachments = recipient.tokens?.attachments || activeCampaign?.stats?.campaign_attachments || activeCampaign?.stats?.attachments || [];
        const attachments = (Array.isArray(rawAttachments) ? rawAttachments : []).map((att) => {
          if (typeof att === 'string') return { filename: att, path: att };
          const fname = att.fileName || att.filename || att.name || 'document.pdf';
          const base64Content = att.dataBase64 || att.content;
          if (base64Content) return { filename: fname, content: base64Content };
          if (att.url && att.url.startsWith('http')) return { filename: fname, path: att.url };
          return null;
        }).filter(Boolean);

        const cc = recipient.tokens?.cc || [];
        const bcc = recipient.tokens?.bcc || [];
        const emailHtml = rawBody.startsWith('<')
          ? rawBody
          : `<div style="font-family: sans-serif; font-size: 14px; line-height: 1.6; color: #1e293b;">${rawBody.replace(/\n\n/g, '</p><p>').replace(/\n/g, '<br/>')}</div>`;
        const emailText = rawBody.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

        const idempotencyKey = `minetech-camp-${targetCampId || 'adhoc'}-rec-${recipientId}`;

        try {
          await pace();

          let providerMessageId = null;
          if (leadId && targetLead) {
            const campaignSenderName =
              recipient.tokens?.senderName ||
              recipient.tokens?.sender_name ||
              activeCampaign?.stats?.sender?.name ||
              'Rauf';
            const campaignSenderEmail =
              recipient.tokens?.senderEmail ||
              recipient.tokens?.sender_email ||
              activeCampaign?.stats?.sender?.email ||
              'rauf@mine-tech.be';
            const campaignReplyTo =
              recipient.tokens?.replyTo ||
              recipient.tokens?.reply_to ||
              activeCampaign?.stats?.sender?.replyTo ||
              campaignSenderEmail;

            const sendRes = await sendLeadEmail({
              leadId,
              preloadedLead: targetLead,
              to: targetEmail,
              subject: emailSubject,
              bodyHtml: emailHtml,
              bodyText: emailText,
              attachments,
              cc,
              bcc,
              senderName: campaignSenderName,
              senderEmail: campaignSenderEmail,
              replyTo: campaignReplyTo,
              campaignId: targetCampId,
              idempotencyKey,
            });

            if (!sendRes?.success) {
              throw new Error(sendRes?.error || 'Failed to dispatch blast email via Resend');
            }
            providerMessageId = sendRes?.providerMessageId || null;
          }

          await markRecipientSent(recipientId, providerMessageId, recipient.tokens);
          batchSent++;
          processedCount++;
        } catch (sendErr) {
          lastErrorMsg = sendErr.message;
          console.error(`[EmailBlastWorker] Dispatch failed for ${targetEmail}:`, sendErr.message);
          if (isTransientError(sendErr)) {
            const rel = await releaseRecipientLock(recipientId, sendErr.message, recipient.tokens);
            const relTokens = rel?.data?.tokens;
            if (relTokens?.next_retry_at) nextRetryAt = relTokens.next_retry_at;
          } else {
            await markRecipientPermanentFailure(recipientId, sendErr.message);
            batchFailed++;
            failedCount++;
          }
        }
      };

      const workerSlots = Array.from({ length: Math.min(concurrency, batch.length) }, async () => {
        while (cursor < batch.length) {
          const item = batch[cursor++];
          if (item) await processOne(item);
        }
      });

      await Promise.all(workerSlots);

      // 5. Single batch-level campaign stats update
      if (campaignId && (batchSent > 0 || batchFailed > 0 || lastErrorMsg)) {
        const elapsedMin = Math.max(0.05, (Date.now() - startTimeMs) / 60000);
        const ratePerMin = Math.round((processedCount / elapsedMin) * 10) / 10;

        const { data: campDoc } = await supabaseAdmin
          .from('email_campaigns')
          .select('stats')
          .eq('id', campaignId)
          .maybeSingle();

        const currentStats = campDoc?.stats || { sent: 0, delivered: 0, opened: 0, clicked: 0, replied: 0, bounced: 0, failed: 0 };
        await supabaseAdmin
          .from('email_campaigns')
          .update({
            stats: {
              ...currentStats,
              sent: (currentStats.sent || 0) + batchSent,
              failed: (currentStats.failed || 0) + batchFailed,
              last_processed_at: new Date().toISOString(),
              processing_rate_per_min: ratePerMin,
              ...(nextRetryAt ? { next_retry_at: nextRetryAt } : {}),
              ...(lastErrorMsg ? { last_error: lastErrorMsg } : {}),
            },
            updated_at: new Date().toISOString(),
          })
          .eq('id', campaignId);
      }
    } catch (loopErr) {
      console.error('[EmailBlastWorker] Error in worker batch:', loopErr);
      await sleep(1000);
      break;
    }
  }

  // Mark COMPLETED only when zero PENDING/PROCESSING recipients remain (including future retries)
  if (campaignId) {
    const { count: remainingCount } = await supabaseAdmin
      .from('email_recipients')
      .select('*', { count: 'exact', head: true })
      .eq('campaign_id', campaignId)
      .in('status', ['PENDING', 'pending', 'PROCESSING', 'processing']);

    if (remainingCount === 0) {
      await supabaseAdmin
        .from('email_campaigns')
        .update({
          status: 'COMPLETED',
          updated_at: new Date().toISOString(),
        })
        .eq('id', campaignId);
    }
  }

  console.log(`[EmailBlastWorker] Worker ${workerId} finished. Processed=${processedCount}, Failed=${failedCount}.`);
  return { success: true, processedCount, failedCount };
}

/**
 * Scan database for any RUNNING campaigns with pending recipients and resume processing
 */
export async function recoverAndProcessRunningCampaigns() {
  try {
    const { data: runningCampaigns } = await supabaseAdmin
      .from('email_campaigns')
      .select('id')
      .eq('status', 'RUNNING');

    if (runningCampaigns && runningCampaigns.length > 0) {
      console.log(`[EmailBlastWorker] Recovering ${runningCampaigns.length} running campaigns...`);
      await Promise.all(
        runningCampaigns.map((camp) =>
          runEmailBlastWorker(camp.id).catch((err) => {
            console.error(`[EmailBlastWorker] Recovery error for campaign ${camp.id}:`, err);
          })
        )
      );
    }
  } catch (err) {
    console.error('[EmailBlastWorker] Recovery scan error:', err);
  }
}

export default { runEmailBlastWorker, recoverAndProcessRunningCampaigns };
