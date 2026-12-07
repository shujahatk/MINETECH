CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_normalized_email_unique
ON public.leads (LOWER(BTRIM(email)))
WHERE email IS NOT NULL AND BTRIM(email) <> '';
