CREATE TABLE public.email_verification_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  source text NOT NULL CHECK (source IN ('manual', 'csv', 'list')),
  total_processed integer NOT NULL CHECK (total_processed >= 0),
  mail_enabled_count integer NOT NULL CHECK (mail_enabled_count >= 0),
  invalid_count integer NOT NULL CHECK (invalid_count >= 0),
  duplicate_count integer NOT NULL CHECK (duplicate_count >= 0),
  check_failed_count integer NOT NULL CHECK (check_failed_count >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, user_id),
  CHECK (total_processed = mail_enabled_count + invalid_count + duplicate_count + check_failed_count)
);

CREATE TABLE public.email_verification_results (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  position integer NOT NULL CHECK (position >= 0),
  email text NOT NULL CHECK (length(email) BETWEEN 1 AND 320),
  status text NOT NULL CHECK (status IN ('mail_enabled', 'invalid', 'duplicate', 'check_failed')),
  reason text,
  FOREIGN KEY (run_id, user_id)
    REFERENCES public.email_verification_runs(id, user_id) ON DELETE CASCADE,
  UNIQUE (run_id, position)
);

CREATE INDEX idx_email_verification_runs_user_created
  ON public.email_verification_runs (user_id, created_at DESC);
CREATE INDEX idx_email_verification_results_run_position
  ON public.email_verification_results (run_id, position);

ALTER TABLE public.email_verification_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_verification_results ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.email_verification_runs, public.email_verification_results FROM PUBLIC, anon;
GRANT SELECT, INSERT ON TABLE public.email_verification_runs, public.email_verification_results TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.email_verification_runs, public.email_verification_results TO service_role;

CREATE POLICY "owners_read_email_verification_runs" ON public.email_verification_runs
  FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE POLICY "owners_insert_email_verification_runs" ON public.email_verification_runs
  FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());
CREATE POLICY "owners_read_email_verification_results" ON public.email_verification_results
  FOR SELECT TO authenticated USING (user_id = auth.uid());
CREATE POLICY "owners_insert_email_verification_results" ON public.email_verification_results
  FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());

CREATE OR REPLACE FUNCTION public.save_email_verification_run(
  p_source text,
  p_results jsonb,
  p_summary jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  owner_id uuid := auth.uid();
  created_run_id uuid;
  total_count integer;
  enabled_count integer;
  invalid_total integer;
  duplicate_total integer;
  failed_total integer;
BEGIN
  IF owner_id IS NULL THEN
    RAISE EXCEPTION 'Authentication is required to save verification history.';
  END IF;
  IF p_source IS NULL OR p_source NOT IN ('manual', 'csv', 'list') THEN
    RAISE EXCEPTION 'Invalid verification source.';
  END IF;
  IF p_results IS NULL OR jsonb_typeof(p_results) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Verification history results must be an array.';
  END IF;
  IF jsonb_array_length(p_results) NOT BETWEEN 1 AND 2000 THEN
    RAISE EXCEPTION 'Verification history must contain between 1 and 2,000 results.';
  END IF;
  IF p_summary IS NULL OR jsonb_typeof(p_summary) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Verification summary is invalid.';
  END IF;

  total_count := (p_summary->>'totalProcessed')::integer;
  enabled_count := (p_summary->>'mailEnabledCount')::integer;
  invalid_total := (p_summary->>'invalidCount')::integer;
  duplicate_total := (p_summary->>'duplicateCount')::integer;
  failed_total := (p_summary->>'checkFailedCount')::integer;
  IF total_count IS NULL OR enabled_count IS NULL OR invalid_total IS NULL
     OR duplicate_total IS NULL OR failed_total IS NULL
     OR total_count <> jsonb_array_length(p_results)
     OR total_count <> enabled_count + invalid_total + duplicate_total + failed_total THEN
    RAISE EXCEPTION 'Verification summary does not match the results.';
  END IF;

  INSERT INTO public.email_verification_runs (
    user_id, source, total_processed, mail_enabled_count, invalid_count, duplicate_count, check_failed_count
  ) VALUES (
    owner_id, p_source, total_count, enabled_count, invalid_total, duplicate_total, failed_total
  ) RETURNING id INTO created_run_id;

  INSERT INTO public.email_verification_results (run_id, user_id, position, email, status, reason)
  SELECT
    created_run_id,
    owner_id,
    item.ordinality::integer - 1,
    item.value->>'email',
    item.value->>'status',
    NULLIF(item.value->>'reason', '')
  FROM jsonb_array_elements(p_results) WITH ORDINALITY AS item(value, ordinality);

  RETURN created_run_id;
END;
$$;

REVOKE ALL ON FUNCTION public.save_email_verification_run(text, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_email_verification_run(text, jsonb, jsonb) TO authenticated;
