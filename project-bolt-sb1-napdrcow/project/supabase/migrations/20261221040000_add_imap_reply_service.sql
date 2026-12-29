ALTER TABLE public.smtp_configs
  ADD COLUMN IF NOT EXISTS imap_host text,
  ADD COLUMN IF NOT EXISTS imap_port integer NOT NULL DEFAULT 993,
  ADD COLUMN IF NOT EXISTS imap_encryption text NOT NULL DEFAULT 'ssl',
  ADD COLUMN IF NOT EXISTS imap_username text,
  ADD COLUMN IF NOT EXISTS imap_password text;

ALTER TABLE public.smtp_configs
  ADD CONSTRAINT smtp_configs_imap_port_check CHECK (imap_port BETWEEN 1 AND 65535),
  ADD CONSTRAINT smtp_configs_imap_encryption_check CHECK (imap_encryption IN ('ssl', 'tls'));

ALTER TABLE public.email_message_threads
  DROP CONSTRAINT email_message_threads_reply_to_address_key;

CREATE INDEX IF NOT EXISTS idx_email_message_replies_outbound_provider_id
  ON public.email_message_replies (provider_message_id)
  WHERE provider_message_id IS NOT NULL AND direction = 'outbound';

CREATE TABLE public.smtp_imap_sync_state (
  smtp_config_id uuid PRIMARY KEY REFERENCES public.smtp_configs(id) ON DELETE CASCADE,
  uid_validity bigint NOT NULL,
  last_uid bigint NOT NULL DEFAULT 0 CHECK (last_uid >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.smtp_imap_sync_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.smtp_imap_sync_state FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.smtp_imap_sync_state TO service_role;

GRANT SELECT (imap_host, imap_port, imap_encryption, imap_username)
  ON public.smtp_configs TO authenticated;
GRANT INSERT (imap_host, imap_port, imap_encryption, imap_username, imap_password)
  ON public.smtp_configs TO authenticated;
GRANT UPDATE (imap_host, imap_port, imap_encryption, imap_username, imap_password)
  ON public.smtp_configs TO authenticated;

CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;

DO $$
DECLARE
  v_job_id bigint;
  v_vault_ready boolean := false;
BEGIN
  SELECT jobid INTO v_job_id FROM cron.job WHERE jobname = 'smtp-imap-reply-sync';
  IF v_job_id IS NOT NULL THEN
    PERFORM cron.unschedule(v_job_id);
  END IF;

  IF to_regclass('vault.decrypted_secrets') IS NOT NULL THEN
    EXECUTE $check$
      SELECT EXISTS (SELECT 1 FROM vault.decrypted_secrets WHERE name = 'supabase_url')
         AND EXISTS (SELECT 1 FROM vault.decrypted_secrets WHERE name = 'service_role_key')
    $check$ INTO v_vault_ready;
  END IF;

  IF v_vault_ready THEN
    PERFORM cron.schedule(
      'smtp-imap-reply-sync',
      '*/5 * * * *',
      $job$
        SELECT net.http_post(
          url := (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'supabase_url') || '/functions/v1/email-imap-sync',
          headers := jsonb_build_object(
            'Authorization', 'Bearer ' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'service_role_key'),
            'Content-Type', 'application/json'
          ),
          body := '{"action":"sync"}'::jsonb
        );
      $job$
    );
  ELSE
    RAISE NOTICE 'IMAP reply sync cron not scheduled. Configure Vault secrets supabase_url and service_role_key, then rerun this migration.';
  END IF;
END;
$$;
