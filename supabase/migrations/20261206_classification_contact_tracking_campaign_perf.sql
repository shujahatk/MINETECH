-- ==============================================================================
-- MINETECH CRM — CLASSIFICATION, CONTACT TRACKING & CAMPAIGN PERFORMANCE
-- Backward-compatible migration: preserves all existing leads, campaigns,
-- email_messages, calls, and activity_logs.
-- ==============================================================================

-- 1. Canonical Lead Classification & Contact Tracking Columns on public.leads
ALTER TABLE public.leads
  ADD COLUMN IF NOT EXISTS classification VARCHAR(32) DEFAULT 'Unassigned',
  ADD COLUMN IF NOT EXISTS last_contacted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_contact_channel VARCHAR(32),
  ADD COLUMN IF NOT EXISTS last_contact_outcome VARCHAR(64),
  ADD COLUMN IF NOT EXISTS last_successful_contact_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS next_follow_up_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS total_calls INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS total_emails INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS contact_status VARCHAR(48) DEFAULT 'NEVER_CONTACTED';

CREATE INDEX IF NOT EXISTS idx_leads_classification_canonical
  ON public.leads(classification);

CREATE INDEX IF NOT EXISTS idx_leads_contact_status
  ON public.leads(contact_status);

CREATE INDEX IF NOT EXISTS idx_leads_last_contacted_at
  ON public.leads(last_contacted_at DESC);

CREATE INDEX IF NOT EXISTS idx_leads_next_follow_up_at
  ON public.leads(next_follow_up_at ASC);

-- 2. Campaign Queue Performance & Retry Columns on public.email_recipients
ALTER TABLE public.email_recipients
  ADD COLUMN IF NOT EXISTS resend_id TEXT DEFAULT '',
  ADD COLUMN IF NOT EXISTS retry_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

CREATE INDEX IF NOT EXISTS idx_email_recipients_campaign_status_retry
  ON public.email_recipients(campaign_id, status, next_retry_at);

CREATE INDEX IF NOT EXISTS idx_email_recipients_idempotency
  ON public.email_recipients(idempotency_key);
