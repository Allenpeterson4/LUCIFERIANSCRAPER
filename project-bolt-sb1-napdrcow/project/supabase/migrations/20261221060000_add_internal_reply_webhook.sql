ALTER TABLE public.smtp_configs
  ADD COLUMN IF NOT EXISTS inbound_webhook_token text;

CREATE UNIQUE INDEX IF NOT EXISTS idx_smtp_configs_inbound_webhook_token
  ON public.smtp_configs (inbound_webhook_token)
  WHERE inbound_webhook_token IS NOT NULL;

GRANT SELECT (inbound_webhook_token)
  ON public.smtp_configs TO authenticated;
GRANT INSERT (inbound_webhook_token)
  ON public.smtp_configs TO authenticated;
GRANT UPDATE (inbound_webhook_token)
  ON public.smtp_configs TO authenticated;
