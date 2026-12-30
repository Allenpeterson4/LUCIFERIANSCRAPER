CREATE OR REPLACE FUNCTION public.claim_due_scrape_domain_jobs(p_limit integer DEFAULT 1)
RETURNS SETOF public.scrape_domain_jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_job public.scrape_domain_jobs%ROWTYPE;
  v_credit record;
BEGIN
  FOR v_job IN
    SELECT job.*
    FROM public.scrape_domain_jobs AS job
    JOIN public.scraping_runs AS run ON run.id = job.run_id
    WHERE job.available_at <= clock_timestamp()
      AND run.status IN ('queued', 'running')
      AND (
        job.status = 'queued'
        OR (job.status = 'processing' AND job.locked_until <= clock_timestamp())
      )
      AND NOT EXISTS (
        SELECT 1
        FROM public.scrape_domain_jobs AS earlier
        WHERE earlier.run_id = job.run_id
          AND earlier.ordinal < job.ordinal
          AND earlier.status NOT IN ('completed', 'no_emails', 'not_relevant', 'failed')
      )
    ORDER BY job.created_at, job.run_id, job.ordinal
    LIMIT greatest(1, least(p_limit, 5))
    FOR UPDATE OF job SKIP LOCKED
  LOOP
    IF v_job.error IS NULL AND NOT v_job.credit_charged THEN
      SELECT * INTO v_credit
      FROM public.consume_user_credits(
        v_job.user_id,
        1,
        'email_domain_scrape',
        v_job.id::text
      );

      IF NOT coalesce(v_credit.allowed, false) THEN
        UPDATE public.scraping_runs
        SET status = 'paused_insufficient_credits'
        WHERE id = v_job.run_id
          AND status IN ('queued', 'running');
        EXIT;
      END IF;

      UPDATE public.scrape_domain_jobs
      SET credit_charged = true
      WHERE id = v_job.id;
      v_job.credit_charged := true;
    END IF;

    UPDATE public.scrape_domain_jobs AS job
    SET status = 'processing',
        attempts = job.attempts + 1,
        locked_until = clock_timestamp() + interval '45 seconds',
        updated_at = clock_timestamp()
    WHERE job.id = v_job.id
    RETURNING job.* INTO v_job;

    UPDATE public.scraping_runs
    SET status = 'running'
    WHERE id = v_job.run_id
      AND status = 'queued';

    RETURN NEXT v_job;
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_due_scrape_domain_jobs(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_due_scrape_domain_jobs(integer) TO service_role;

CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;

DO $$
DECLARE
  v_job_id bigint;
  v_vault_ready boolean := false;
BEGIN
  SELECT jobid INTO v_job_id
  FROM cron.job
  WHERE jobname = 'scrape-domain-dispatch';
  IF v_job_id IS NOT NULL THEN
    PERFORM cron.unschedule(v_job_id);
  END IF;

  IF to_regclass('vault.decrypted_secrets') IS NOT NULL THEN
    EXECUTE $check$
      SELECT EXISTS (SELECT 1 FROM vault.decrypted_secrets WHERE name = 'supabase_url')
         AND EXISTS (SELECT 1 FROM vault.decrypted_secrets WHERE name = 'scrape_dispatcher_secret')
    $check$ INTO v_vault_ready;
  END IF;

  IF NOT v_vault_ready THEN
    RAISE EXCEPTION 'Configure Vault secrets supabase_url and scrape_dispatcher_secret before enabling scrape worker recovery.';
  END IF;

  PERFORM cron.schedule(
    'scrape-domain-dispatch',
    '* * * * *',
    $job$
      SELECT net.http_post(
        url := (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'supabase_url') || '/functions/v1/scrape-emails',
        headers := jsonb_build_object(
          'X-Scrape-Dispatcher-Secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'scrape_dispatcher_secret'),
          'Content-Type', 'application/json'
        ),
        body := '{"action":"dispatch_due"}'::jsonb
      );
    $job$
  );
END;
$$;
