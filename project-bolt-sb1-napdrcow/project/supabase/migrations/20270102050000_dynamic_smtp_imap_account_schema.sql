-- smtp_configs is the normalized per-user mail-account table: one row holds
-- the SMTP settings and optional paired IMAP settings for each account.
ALTER TABLE public.smtp_configs
  ADD COLUMN IF NOT EXISTS imap_host text,
  ADD COLUMN IF NOT EXISTS imap_port integer NOT NULL DEFAULT 993,
  ADD COLUMN IF NOT EXISTS imap_encryption text NOT NULL DEFAULT 'ssl',
  ADD COLUMN IF NOT EXISTS imap_username text,
  ADD COLUMN IF NOT EXISTS imap_password text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.smtp_configs'::regclass
      AND conname = 'smtp_configs_imap_port_check'
  ) THEN
    ALTER TABLE public.smtp_configs
      ADD CONSTRAINT smtp_configs_imap_port_check CHECK (imap_port BETWEEN 1 AND 65535);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.smtp_configs'::regclass
      AND conname = 'smtp_configs_imap_encryption_check'
  ) THEN
    ALTER TABLE public.smtp_configs
      ADD CONSTRAINT smtp_configs_imap_encryption_check CHECK (imap_encryption IN ('ssl', 'tls'));
  END IF;
END;
$$;

ALTER TABLE public.smtp_configs ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'smtp_configs'
      AND policyname = 'select_own_smtp'
  ) THEN
    CREATE POLICY "select_own_smtp" ON public.smtp_configs
      FOR SELECT TO authenticated USING (auth.uid() = user_id);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'smtp_configs'
      AND policyname = 'insert_own_smtp'
  ) THEN
    CREATE POLICY "insert_own_smtp" ON public.smtp_configs
      FOR INSERT TO authenticated WITH CHECK (auth.uid() = user_id);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'smtp_configs'
      AND policyname = 'update_own_smtp'
  ) THEN
    CREATE POLICY "update_own_smtp" ON public.smtp_configs
      FOR UPDATE TO authenticated USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'smtp_configs'
      AND policyname = 'delete_own_smtp'
  ) THEN
    CREATE POLICY "delete_own_smtp" ON public.smtp_configs
      FOR DELETE TO authenticated USING (auth.uid() = user_id);
  END IF;
END;
$$;

GRANT SELECT, INSERT, UPDATE ON public.smtp_configs TO service_role;
GRANT SELECT (imap_host, imap_port, imap_encryption, imap_username)
  ON public.smtp_configs TO authenticated;
GRANT INSERT (imap_host, imap_port, imap_encryption, imap_username, imap_password)
  ON public.smtp_configs TO authenticated;
GRANT UPDATE (imap_host, imap_port, imap_encryption, imap_username, imap_password)
  ON public.smtp_configs TO authenticated;

CREATE INDEX IF NOT EXISTS idx_smtp_configs_user_active_accounts
  ON public.smtp_configs (user_id, created_at, id)
  WHERE is_active;
CREATE INDEX IF NOT EXISTS idx_smtp_configs_user_imap_accounts
  ON public.smtp_configs (user_id, created_at, id)
  WHERE imap_host IS NOT NULL;
