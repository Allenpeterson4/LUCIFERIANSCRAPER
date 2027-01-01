DROP INDEX IF EXISTS public.idx_smtp_configs_one_active_per_user;

ALTER TABLE public.email_message_replies
  ADD COLUMN IF NOT EXISTS reply_to_address text,
  ADD COLUMN IF NOT EXISTS received_at_address text;

CREATE INDEX IF NOT EXISTS idx_email_message_replies_inbound_route
  ON public.email_message_replies (thread_id, created_at DESC)
  WHERE direction = 'inbound';
