ALTER TABLE public.email_message_threads
  DROP CONSTRAINT IF EXISTS email_message_threads_reply_to_address_key;
