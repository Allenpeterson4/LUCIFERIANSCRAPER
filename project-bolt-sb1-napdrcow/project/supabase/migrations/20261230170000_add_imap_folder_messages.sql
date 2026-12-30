CREATE TABLE IF NOT EXISTS public.email_imap_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  smtp_config_id uuid NOT NULL REFERENCES public.smtp_configs(id) ON DELETE CASCADE,
  thread_id uuid REFERENCES public.email_message_threads(id) ON DELETE SET NULL,
  folder_path text NOT NULL,
  uid_validity bigint NOT NULL,
  uid bigint NOT NULL CHECK (uid > 0),
  provider_message_id text,
  sender_email text NOT NULL DEFAULT '',
  recipient_email text NOT NULL DEFAULT '',
  subject text NOT NULL DEFAULT '',
  body_text text NOT NULL DEFAULT '',
  body_html text,
  received_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (smtp_config_id, folder_path, uid_validity, uid)
);

CREATE INDEX IF NOT EXISTS idx_email_imap_messages_user_folder_received
  ON public.email_imap_messages (user_id, folder_path, received_at DESC)
  WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_email_imap_messages_thread
  ON public.email_imap_messages (thread_id)
  WHERE thread_id IS NOT NULL;

ALTER TABLE public.email_imap_messages ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.email_imap_messages FROM PUBLIC, anon;
GRANT SELECT ON TABLE public.email_imap_messages TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.email_imap_messages TO service_role;

CREATE POLICY "owners_read_email_imap_messages"
  ON public.email_imap_messages
  FOR SELECT
  TO authenticated
  USING (user_id = auth.uid());

CREATE TABLE IF NOT EXISTS public.smtp_imap_folder_sync_state (
  smtp_config_id uuid NOT NULL REFERENCES public.smtp_configs(id) ON DELETE CASCADE,
  folder_path text NOT NULL,
  uid_validity bigint NOT NULL,
  last_uid bigint NOT NULL DEFAULT 0 CHECK (last_uid >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (smtp_config_id, folder_path)
);

ALTER TABLE public.smtp_imap_folder_sync_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.smtp_imap_folder_sync_state FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.smtp_imap_folder_sync_state TO service_role;
