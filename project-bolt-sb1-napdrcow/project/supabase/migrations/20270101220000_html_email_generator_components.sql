ALTER TABLE public.email_messages
  ADD COLUMN IF NOT EXISTS html_signature_text text,
  ADD COLUMN IF NOT EXISTS html_footer_link_label text,
  ADD COLUMN IF NOT EXISTS html_footer_link_url text;

ALTER TABLE public.email_message_threads
  ADD COLUMN IF NOT EXISTS html_signature_text text,
  ADD COLUMN IF NOT EXISTS html_footer_link_label text,
  ADD COLUMN IF NOT EXISTS html_footer_link_url text;
