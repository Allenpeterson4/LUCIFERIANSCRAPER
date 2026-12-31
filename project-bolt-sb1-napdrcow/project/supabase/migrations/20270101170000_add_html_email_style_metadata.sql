ALTER TABLE public.email_messages
  ADD COLUMN IF NOT EXISTS html_style_id text,
  ADD COLUMN IF NOT EXISTS html_source_text text;

ALTER TABLE public.email_message_threads
  ADD COLUMN IF NOT EXISTS html_style_id text,
  ADD COLUMN IF NOT EXISTS html_source_text text;

ALTER TABLE public.email_message_replies
  ADD COLUMN IF NOT EXISTS html_style_id text;
