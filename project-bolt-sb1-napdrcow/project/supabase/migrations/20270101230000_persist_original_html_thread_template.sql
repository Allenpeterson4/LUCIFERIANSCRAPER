ALTER TABLE public.email_message_threads
  ADD COLUMN IF NOT EXISTS original_html_template text;

UPDATE public.email_message_threads
SET original_html_template = body
WHERE original_html_template IS NULL
  AND format = 'html'
  AND body ~* '<[a-z][^>]*>';

UPDATE public.email_message_threads AS thread
SET original_html_template = message.body
FROM public.email_messages AS message
WHERE thread.original_html_template IS NULL
  AND thread.format = 'html'
  AND message.format = 'html'
  AND thread.message_id = message.id
  AND message.body ~* '<[a-z][^>]*>';
