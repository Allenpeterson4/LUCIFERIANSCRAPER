ALTER TABLE public.email_message_replies
  ADD COLUMN IF NOT EXISTS sender_name text;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_publication
    WHERE pubname = 'supabase_realtime'
  ) THEN
    IF NOT EXISTS (
      SELECT 1
      FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime'
        AND schemaname = 'public'
        AND tablename = 'email_message_replies'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.email_message_replies;
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime'
        AND schemaname = 'public'
        AND tablename = 'email_message_threads'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.email_message_threads;
    END IF;
  END IF;
END;
$$;
