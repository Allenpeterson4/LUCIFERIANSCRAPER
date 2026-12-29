ALTER TABLE public.domain_parsing_runs
  ADD COLUMN IF NOT EXISTS preview_id uuid,
  ADD COLUMN IF NOT EXISTS intent text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS processed_listings integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS current_page integer,
  ADD COLUMN IF NOT EXISTS current_item text,
  ADD COLUMN IF NOT EXISTS started_at timestamptz,
  ADD COLUMN IF NOT EXISTS completed_at timestamptz,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS locked_until timestamptz,
  ADD COLUMN IF NOT EXISTS error text;

ALTER TABLE public.domain_parse_results
  ADD COLUMN IF NOT EXISTS ordinal integer;

CREATE UNIQUE INDEX IF NOT EXISTS idx_domain_parse_results_run_ordinal
  ON public.domain_parse_results (run_id, ordinal);

CREATE TABLE IF NOT EXISTS public.domain_parse_previews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  source_url text NOT NULL,
  source_type text NOT NULL,
  intent text NOT NULL DEFAULT '',
  domains jsonb NOT NULL CHECK (jsonb_typeof(domains) = 'array'),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '2 hours',
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.domain_parse_previews ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.domain_parse_previews TO service_role;

CREATE TABLE IF NOT EXISTS public.domain_parse_activity (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES public.domain_parsing_runs(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  event_key text NOT NULL,
  event_type text NOT NULL CHECK (event_type IN ('page_processed', 'listing_extracted', 'href_traversed')),
  message text NOT NULL,
  href text,
  page_number integer,
  entry_ordinal integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, event_key)
);

ALTER TABLE public.domain_parse_activity ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON public.domain_parse_activity TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.domain_parse_activity TO service_role;
DROP POLICY IF EXISTS "owners_read_domain_parse_activity" ON public.domain_parse_activity;
CREATE POLICY "owners_read_domain_parse_activity" ON public.domain_parse_activity
  FOR SELECT TO authenticated USING (auth.uid() = user_id);

CREATE INDEX IF NOT EXISTS idx_domain_parse_activity_run_created
  ON public.domain_parse_activity (run_id, created_at);
CREATE INDEX IF NOT EXISTS idx_domain_parse_previews_expiration
  ON public.domain_parse_previews (expires_at);

CREATE OR REPLACE FUNCTION public.enqueue_domain_parsing_run(
  p_user_id uuid,
  p_preview_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_preview public.domain_parse_previews%ROWTYPE;
  v_credit record;
  v_run public.domain_parsing_runs%ROWTYPE;
  v_total_listings integer;
  v_total_domains integer;
  v_credits_remaining bigint := 0;
BEGIN
  SELECT * INTO v_preview
  FROM public.domain_parse_previews
  WHERE id = p_preview_id
    AND user_id = p_user_id
    AND expires_at > clock_timestamp()
    AND used_at IS NULL
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'The directory preview expired. Find the directory again before extracting.';
  END IF;

  v_total_listings := jsonb_array_length(v_preview.domains);
  SELECT count(*)::integer INTO v_total_domains
  FROM jsonb_array_elements(v_preview.domains) AS entries(value)
  WHERE nullif(value->>'domain', '') IS NOT NULL;

  IF v_total_listings > 0 THEN
    PERFORM public.refresh_user_credit_account(p_user_id);
    SELECT * INTO v_credit
    FROM public.consume_user_credits(p_user_id, v_total_listings, 'directory_listing_extraction', NULL);
    IF NOT coalesce(v_credit.allowed, false) THEN
      RAISE EXCEPTION 'Not enough credits. This extraction needs % credits; % remain.',
        v_total_listings, v_credit.total_remaining
        USING ERRCODE = 'P0001', DETAIL = 'INSUFFICIENT_CREDITS';
    END IF;
    v_credits_remaining := coalesce(v_credit.total_remaining, 0);
  END IF;

  INSERT INTO public.domain_parsing_runs (
    user_id, source_url, source_type, status, total_domains, total_listings,
    preview_id, intent, updated_at
  ) VALUES (
    p_user_id, v_preview.source_url, v_preview.source_type, 'queued',
    v_total_domains, v_total_listings, v_preview.id, v_preview.intent, clock_timestamp()
  ) RETURNING * INTO v_run;
  UPDATE public.domain_parse_previews
  SET used_at = clock_timestamp()
  WHERE id = v_preview.id;

  RETURN jsonb_build_object(
    'run_id', v_run.id,
    'queued', true,
    'source_url', v_run.source_url,
    'source_type', v_run.source_type,
    'intent', v_run.intent,
    'total_domains', v_run.total_domains,
    'total_listings', v_run.total_listings,
    'credits_remaining', v_credits_remaining
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.claim_due_domain_parsing_runs(p_limit integer DEFAULT 1)
RETURNS SETOF public.domain_parsing_runs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN QUERY
  WITH due AS (
    SELECT id
    FROM public.domain_parsing_runs
    WHERE status = 'queued'
      OR (status = 'running' AND locked_until <= clock_timestamp())
    ORDER BY created_at
    LIMIT greatest(1, least(p_limit, 3))
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.domain_parsing_runs AS run
  SET status = 'running',
      started_at = coalesce(run.started_at, clock_timestamp()),
      locked_until = clock_timestamp() + interval '10 minutes',
      updated_at = clock_timestamp()
  FROM due
  WHERE run.id = due.id
  RETURNING run.*;
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_domain_parsing_run(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_due_domain_parsing_runs(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_domain_parsing_run(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_due_domain_parsing_runs(integer) TO service_role;

CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;

DO $$
DECLARE
  v_job_id bigint;
  v_vault_ready boolean := false;
BEGIN
  SELECT jobid INTO v_job_id FROM cron.job WHERE jobname = 'domain-parse-dispatch';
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
    RAISE NOTICE 'Directory parser cron not scheduled. Configure Vault secrets supabase_url and scrape_dispatcher_secret, set the Edge Function secret SCRAPE_DISPATCHER_SECRET to the same value, then rerun this migration.';
  END IF;
END;
$$;
