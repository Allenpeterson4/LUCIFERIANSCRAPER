ALTER TABLE public.domain_parse_previews
  ADD COLUMN IF NOT EXISTS pages_scanned integer NOT NULL DEFAULT 0 CHECK (pages_scanned >= 0);

ALTER TABLE public.domain_parsing_runs
  ADD COLUMN IF NOT EXISTS pages_scanned integer NOT NULL DEFAULT 0 CHECK (pages_scanned >= 0);

ALTER TABLE public.domain_parse_preview_jobs
  DROP CONSTRAINT IF EXISTS domain_parse_preview_jobs_status_check;

ALTER TABLE public.domain_parse_preview_jobs
  ADD CONSTRAINT domain_parse_preview_jobs_status_check
  CHECK (status IN ('queued', 'running', 'paused', 'completed', 'failed'));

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
    pages_scanned, preview_id, intent, updated_at
  ) VALUES (
    p_user_id, v_preview.source_url, v_preview.source_type, 'queued',
    v_total_domains, v_total_listings, v_preview.pages_scanned, v_preview.id,
    v_preview.intent, clock_timestamp()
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
    'pages_scanned', v_run.pages_scanned,
    'credits_remaining', v_credits_remaining
  );
END;
$$;
