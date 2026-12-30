ALTER TABLE public.scrape_domain_jobs
  ADD COLUMN IF NOT EXISTS credit_charged boolean NOT NULL DEFAULT false;

UPDATE public.scrape_domain_jobs
SET credit_charged = (error IS NULL)
WHERE credit_charged = false;

CREATE TABLE IF NOT EXISTS public.scrape_domain_crawl_pages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES public.scrape_domain_jobs(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  url text NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'processing', 'completed')),
  locked_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (job_id, url)
);

ALTER TABLE public.scrape_domain_crawl_pages ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.scrape_domain_crawl_pages TO service_role;
CREATE INDEX IF NOT EXISTS idx_scrape_domain_crawl_pages_due
  ON public.scrape_domain_crawl_pages (job_id, created_at, id)
  WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS idx_scrape_domain_crawl_pages_expired
  ON public.scrape_domain_crawl_pages (job_id, locked_until)
  WHERE status = 'processing';

CREATE OR REPLACE FUNCTION public.enqueue_scrape_batch(
  p_user_id uuid,
  p_source_type text,
  p_source_query text,
  p_batch_label text,
  p_intent text,
  p_tasks jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_primary_domain text;
  v_total integer;
  v_valid_count integer;
  v_remaining integer;
  v_charge integer;
  v_credit record;
  v_credits_remaining bigint := 0;
  v_subscription_remaining bigint := 0;
  v_account public.user_credit_accounts%ROWTYPE;
  v_run public.scraping_runs%ROWTYPE;
BEGIN
  IF p_user_id IS NULL OR jsonb_typeof(p_tasks) <> 'array' OR jsonb_array_length(p_tasks) = 0 THEN
    RAISE EXCEPTION 'A user and at least one domain task are required';
  END IF;

  SELECT count(*)::integer,
         count(*) FILTER (WHERE coalesce(value->>'error', '') = '')::integer,
         coalesce((array_agg(coalesce(nullif(value->>'domain', ''), value->>'input') ORDER BY ordinality))[1], '')
  INTO v_total, v_valid_count, v_primary_domain
  FROM jsonb_array_elements(p_tasks) WITH ORDINALITY AS tasks(value, ordinality);

  IF v_valid_count > 0 THEN
    v_account := public.refresh_user_credit_account(p_user_id);
    IF p_source_type = 'maps' THEN
      v_remaining := v_valid_count;
      WHILE v_remaining > 0 LOOP
        v_charge := least(v_remaining, 100000);
        SELECT * INTO v_credit
        FROM public.consume_user_credits(p_user_id, v_charge, 'email_domain_scrape', NULL);
        IF NOT coalesce(v_credit.allowed, false) THEN
          RAISE EXCEPTION 'Not enough credits. This batch needs % credits; % remain.', v_valid_count, v_credit.total_remaining
            USING ERRCODE = 'P0001', DETAIL = 'INSUFFICIENT_CREDITS';
        END IF;
        v_remaining := v_remaining - v_charge;
      END LOOP;
    END IF;
  END IF;

  SELECT account.*
  INTO v_account
  FROM public.user_credit_accounts AS account
  WHERE account.user_id = p_user_id;

  SELECT COALESCE(sum(subscription.credits_remaining), 0)
  INTO v_subscription_remaining
  FROM public.credit_subscriptions AS subscription
  WHERE subscription.user_id = p_user_id
    AND subscription.starts_at <= now()
    AND subscription.expires_at > now();

  v_credits_remaining := COALESCE(v_account.daily_remaining, 0)
    + COALESCE(v_account.purchased_credits, 0)
    + v_subscription_remaining;

  INSERT INTO public.scraping_runs (
    user_id, domain, is_bulk, status, total_emails, source_type, source_query, batch_label
  ) VALUES (
    p_user_id,
    v_primary_domain,
    v_total > 1,
    'queued',
    0,
    CASE WHEN p_source_type = 'maps' THEN 'maps' ELSE 'website' END,
    nullif(left(coalesce(p_source_query, ''), 200), ''),
    coalesce(nullif(left(coalesce(p_batch_label, ''), 120), ''), 'Website: ' || v_primary_domain)
  ) RETURNING * INTO v_run;

  INSERT INTO public.scrape_domain_jobs (
    run_id, user_id, ordinal, input, domain, start_url, intent, source_type, status, error, credit_charged
  )
  SELECT
    v_run.id,
    p_user_id,
    tasks.ordinality::integer,
    coalesce(value->>'input', ''),
    coalesce(nullif(value->>'domain', ''), value->>'input', ''),
    nullif(value->>'start_url', ''),
    left(coalesce(p_intent, ''), 200),
    CASE WHEN p_source_type = 'maps' THEN 'maps' ELSE 'website' END,
    'queued',
    nullif(value->>'error', ''),
    p_source_type = 'maps' AND coalesce(value->>'error', '') = ''
  FROM jsonb_array_elements(p_tasks) WITH ORDINALITY AS tasks(value, ordinality);

  RETURN jsonb_build_object(
    'run_id', v_run.id,
    'total_domains', v_total,
    'valid_domains', v_valid_count,
    'credits_remaining', v_credits_remaining
  );
END;
$$;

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
    FOR UPDATE OF job, run SKIP LOCKED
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
        WHERE id = v_job.run_id;
        CONTINUE;
      END IF;

      UPDATE public.scrape_domain_jobs
      SET credit_charged = true
      WHERE id = v_job.id;
      v_job.credit_charged := true;
    END IF;

    UPDATE public.scrape_domain_jobs AS job
    SET status = 'processing',
        attempts = job.attempts + 1,
        locked_until = clock_timestamp() + interval '10 minutes',
        updated_at = clock_timestamp()
    WHERE job.id = v_job.id
    RETURNING job.* INTO v_job;

    UPDATE public.scraping_runs
    SET status = 'running'
    WHERE id = v_job.run_id;

    RETURN NEXT v_job;
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION public.resume_scrape_run(p_run_id uuid, p_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_run public.scraping_runs%ROWTYPE;
  v_account public.user_credit_accounts%ROWTYPE;
  v_subscription_remaining bigint := 0;
  v_total_remaining bigint := 0;
BEGIN
  SELECT *
  INTO v_run
  FROM public.scraping_runs
  WHERE id = p_run_id
    AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Scrape batch was not found.';
  END IF;
  IF v_run.status <> 'paused_insufficient_credits' THEN
    RAISE EXCEPTION 'This scrape batch is not paused for insufficient credits.';
  END IF;

  v_account := public.refresh_user_credit_account(p_user_id);
  SELECT COALESCE(sum(subscription.credits_remaining), 0)
  INTO v_subscription_remaining
  FROM public.credit_subscriptions AS subscription
  WHERE subscription.user_id = p_user_id
    AND subscription.starts_at <= now()
    AND subscription.expires_at > now();

  v_total_remaining := COALESCE(v_account.daily_remaining, 0)
    + COALESCE(v_account.purchased_credits, 0)
    + v_subscription_remaining;
  IF v_total_remaining < 1 THEN
    RAISE EXCEPTION 'Not enough credits to continue this scrape batch.';
  END IF;

  UPDATE public.scraping_runs
  SET status = 'queued'
  WHERE id = p_run_id;

  RETURN jsonb_build_object(
    'run_id', p_run_id,
    'status', 'queued',
    'credits_remaining', v_total_remaining
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.finalize_scrape_run(p_run_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_current_status text;
  v_total_jobs bigint;
  v_all_finished boolean;
  v_all_failed boolean;
  v_total_emails bigint;
  v_status text;
BEGIN
  SELECT status INTO v_current_status
  FROM public.scraping_runs
  WHERE id = p_run_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Scrape batch was not found.';
  END IF;

  SELECT
    count(*),
    COALESCE(bool_and(job.status IN ('completed', 'no_emails', 'not_relevant', 'failed')), false),
    COALESCE(bool_and(job.status = 'failed'), false)
  INTO v_total_jobs, v_all_finished, v_all_failed
  FROM public.scrape_domain_jobs AS job
  WHERE job.run_id = p_run_id;

  SELECT COALESCE(sum(cardinality(result.emails)), 0)
  INTO v_total_emails
  FROM public.scrape_results AS result
  WHERE result.run_id = p_run_id;

  IF v_total_jobs > 0 AND v_all_finished THEN
    v_status := CASE WHEN v_all_failed THEN 'failed' ELSE 'completed' END;
  ELSIF v_current_status = 'paused_insufficient_credits' THEN
    v_status := 'paused_insufficient_credits';
  ELSE
    v_status := 'running';
  END IF;

  UPDATE public.scraping_runs
  SET status = v_status,
      total_emails = v_total_emails
  WHERE id = p_run_id;

  RETURN jsonb_build_object(
    'status', v_status,
    'total_emails', v_total_emails,
    'completed', (SELECT count(*) FROM public.scrape_domain_jobs WHERE run_id = p_run_id AND status IN ('completed', 'no_emails', 'not_relevant', 'failed')),
    'total', v_total_jobs
  );
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_scrape_batch(uuid, text, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_due_scrape_domain_jobs(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.resume_scrape_run(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finalize_scrape_run(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_scrape_batch(uuid, text, text, text, text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_due_scrape_domain_jobs(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.resume_scrape_run(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.finalize_scrape_run(uuid) TO service_role;
