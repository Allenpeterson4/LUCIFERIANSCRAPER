ALTER TABLE public.email_message_replies
  ADD COLUMN IF NOT EXISTS read_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_email_message_replies_unread_by_user
  ON public.email_message_replies (user_id, created_at DESC)
  WHERE direction = 'inbound' AND read_at IS NULL;

GRANT UPDATE (read_at) ON public.email_message_replies TO authenticated;

DO $$
BEGIN
  CREATE POLICY "owners_mark_own_email_replies_read"
    ON public.email_message_replies
    FOR UPDATE
    TO authenticated
    USING (user_id = auth.uid())
    WITH CHECK (user_id = auth.uid());
EXCEPTION
  WHEN duplicate_object THEN NULL;
END;
$$;
