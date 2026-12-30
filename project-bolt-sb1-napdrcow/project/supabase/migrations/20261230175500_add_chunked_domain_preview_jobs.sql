CREATE TABLE IF NOT EXISTS public.domain_parse_preview_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  client_request_id uuid NOT NULL,
  source_url text NOT NULL,
  requested_intent text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  crawl_state jsonb NOT NULL CHECK (jsonb_typeof(crawl_state) = 'object'),
  page_count integer NOT NULL DEFAULT 0 CHECK (page_count >= 0),
  entry_count integer NOT NULL DEFAULT 0 CHECK (entry_count >= 0),
  pending_count integer NOT NULL DEFAULT 0 CHECK (pending_count >= 0),
  failure_attempts integer NOT NULL DEFAULT 0 CHECK (failure_attempts >= 0),
  result_preview_id uuid REFERENCES public.domain_parse_previews(id) ON DELETE SET NULL,
  error text,
  error_code text,
  error_retryable boolean NOT NULL DEFAULT false,
  upstream_status integer,
  error_target text,
  locked_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, client_request_id)
);

ALTER TABLE public.domain_parse_preview_jobs ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.domain_parse_preview_jobs TO service_role;

CREATE INDEX IF NOT EXISTS idx_domain_parse_preview_jobs_due
  ON public.domain_parse_preview_jobs (status, locked_until, created_at);
CREATE INDEX IF NOT EXISTS idx_domain_parse_preview_jobs_user_created
  ON public.domain_parse_preview_jobs (user_id, created_at DESC);

CREATE OR REPLACE FUNCTION public.claim_due_domain_parse_preview_job()
RETURNS SETOF public.domain_parse_preview_jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN QUERY
  WITH due AS (
    SELECT id
    FROM public.domain_parse_preview_jobs
    WHERE status = 'queued'
       OR (status = 'running' AND locked_until <= clock_timestamp())
    ORDER BY created_at
    LIMIT 1
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.domain_parse_preview_jobs AS job
  SET status = 'running',
      locked_until = clock_timestamp() + interval '2 minutes',
      updated_at = clock_timestamp()
  FROM due
  WHERE job.id = due.id
  RETURNING job.*;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_due_domain_parse_preview_job() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_due_domain_parse_preview_job() TO service_role;

DO $$
DECLARE
  v_job_id bigint;
  v_vault_ready boolean := false;
BEGIN
  SELECT jobid INTO v_job_id FROM cron.job WHERE jobname = 'domain-parse-dispatch';
  IF v_job_id IS NULL AND to_regclass('vault.decrypted_secrets') IS NOT NULL THEN
    EXECUTE $check$
      SELECT EXISTS (SELECT 1 FROM vault.decrypted_secrets WHERE name = 'supabase_url')
         AND EXISTS (SELECT 1 FROM vault.decrypted_secrets WHERE name = 'scrape_dispatcher_secret')
    $check$ INTO v_vault_ready;

    IF v_vault_ready THEN
      PERFORM cron.schedule(
        'domain-parse-dispatch',
        '* * * * *',
        $job$
          SELECT net.http_post(
            url := (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'supabase_url') || '/functions/v1/parse-domains',
            headers := jsonb_build_object(
              'X-Domain-Parse-Dispatcher-Secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'scrape_dispatcher_secret'),
              'Content-Type', 'application/json'
            ),
            body := '{"action":"dispatch_due"}'::jsonb
          );
        $job$
      );
    ELSE
      RAISE NOTICE 'Directory parser recovery cron not scheduled. Configure Vault secrets supabase_url and scrape_dispatcher_secret to recover interrupted scans.';
    END IF;
  END IF;
END;
$$;
