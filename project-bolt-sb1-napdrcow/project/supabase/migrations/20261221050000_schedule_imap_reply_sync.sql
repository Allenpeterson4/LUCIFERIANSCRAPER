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
         AND EXISTS (SELECT 1 FROM vault.decrypted_secrets WHERE name = 'scrape_dispatcher_secret')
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
            'X-Imap-Dispatcher-Secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'scrape_dispatcher_secret'),
            'Content-Type', 'application/json'
          ),
          body := '{"action":"sync"}'::jsonb
        );
      $job$
    );
  ELSE
    RAISE NOTICE 'IMAP reply sync cron not scheduled. Configure Vault secrets supabase_url and scrape_dispatcher_secret, then rerun this migration.';
  END IF;
END;
$$;
