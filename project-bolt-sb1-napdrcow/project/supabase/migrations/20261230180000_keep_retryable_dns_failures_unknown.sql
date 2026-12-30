CREATE OR REPLACE FUNCTION public.delete_email_verification_results(
  p_run_id uuid,
  p_result_ids uuid[],
  p_expected_status text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  owner_id uuid := auth.uid();
  deleted_count integer;
  deleted_mail_enabled_count integer;
  deleted_invalid_count integer;
  deleted_duplicate_count integer;
  deleted_check_failed_count integer;
  updated_run public.email_verification_runs%ROWTYPE;
BEGIN
  IF owner_id IS NULL THEN
    RAISE EXCEPTION 'Authentication is required to delete verification results.';
  END IF;
  IF p_expected_status IS NULL OR p_expected_status NOT IN ('invalid', 'duplicate', 'risky') THEN
    RAISE EXCEPTION 'Only invalid, duplicate, or risk-flagged verification results can be deleted.';
  END IF;
  IF p_result_ids IS NULL OR cardinality(p_result_ids) NOT BETWEEN 1 AND 2000 THEN
    RAISE EXCEPTION 'Select between 1 and 2,000 verification results to delete.';
  END IF;

  PERFORM 1
  FROM public.email_verification_runs
  WHERE id = p_run_id AND user_id = owner_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Verification run was not found.';
  END IF;

  WITH removed AS (
    DELETE FROM public.email_verification_results
    WHERE run_id = p_run_id
      AND user_id = owner_id
      AND id = ANY(p_result_ids)
      AND (
        status = p_expected_status
        OR (
          p_expected_status = 'risky'
          AND (position('[Disposable]' IN reason) > 0 OR position('[Role-Based]' IN reason) > 0)
        )
      )
    RETURNING status
  )
  SELECT
    count(*),
    count(*) FILTER (WHERE status = 'mail_enabled'),
    count(*) FILTER (WHERE status = 'invalid'),
    count(*) FILTER (WHERE status = 'duplicate'),
    count(*) FILTER (WHERE status = 'check_failed')
  INTO deleted_count, deleted_mail_enabled_count, deleted_invalid_count, deleted_duplicate_count, deleted_check_failed_count
  FROM removed;
  IF deleted_count = 0 THEN
    RAISE EXCEPTION 'No matching verification results were found to delete.';
  END IF;
  IF deleted_count <> cardinality(p_result_ids) THEN
    RAISE EXCEPTION 'Every selected result must match the requested deletion category.';
  END IF;

  UPDATE public.email_verification_runs
  SET total_processed = total_processed - deleted_count,
      mail_enabled_count = mail_enabled_count - deleted_mail_enabled_count,
      invalid_count = invalid_count - deleted_invalid_count,
      duplicate_count = duplicate_count - deleted_duplicate_count,
      check_failed_count = check_failed_count - deleted_check_failed_count
  WHERE id = p_run_id AND user_id = owner_id
  RETURNING * INTO updated_run;

  RETURN jsonb_build_object(
    'id', updated_run.id,
    'total_processed', updated_run.total_processed,
    'mail_enabled_count', updated_run.mail_enabled_count,
    'invalid_count', updated_run.invalid_count,
    'duplicate_count', updated_run.duplicate_count,
    'check_failed_count', updated_run.check_failed_count
  );
END;
$$;

REVOKE ALL ON FUNCTION public.delete_email_verification_results(uuid, uuid[], text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_email_verification_results(uuid, uuid[], text) TO authenticated;

CREATE OR REPLACE FUNCTION public.update_email_verification_result(
  p_result_id uuid,
  p_status text,
  p_reason text,
  p_retry_attempts integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  owner_id uuid := auth.uid();
  result_run_id uuid;
  old_status text;
  old_attempts integer;
  next_reason text := NULLIF(p_reason, '');
  updated_run public.email_verification_runs%ROWTYPE;
BEGIN
  IF owner_id IS NULL THEN
    RAISE EXCEPTION 'Authentication is required to update verification results.';
  END IF;
  IF p_status IS NULL OR p_status NOT IN ('mail_enabled', 'invalid', 'check_failed') THEN
    RAISE EXCEPTION 'The verification result status is not supported for a retry.';
  END IF;

  SELECT result.run_id, result.status, result.retry_attempts
  INTO result_run_id, old_status, old_attempts
  FROM public.email_verification_results AS result
  JOIN public.email_verification_runs AS run
    ON run.id = result.run_id AND run.user_id = owner_id
  WHERE result.id = p_result_id AND result.user_id = owner_id
  FOR UPDATE OF result;

  IF NOT FOUND OR old_status <> 'check_failed' THEN
    RAISE EXCEPTION 'Only a failed verification result can be retried.';
  END IF;
  IF p_retry_attempts <> old_attempts + 1 OR p_retry_attempts NOT BETWEEN 1 AND 3 THEN
    RAISE EXCEPTION 'Retry attempts must increase sequentially and cannot exceed three.';
  END IF;

  UPDATE public.email_verification_results
  SET status = p_status,
      reason = next_reason,
      retry_attempts = p_retry_attempts
  WHERE id = p_result_id AND run_id = result_run_id AND user_id = owner_id;

  UPDATE public.email_verification_runs
  SET check_failed_count = check_failed_count - CASE WHEN p_status = 'check_failed' THEN 0 ELSE 1 END,
      mail_enabled_count = mail_enabled_count + CASE WHEN p_status = 'mail_enabled' THEN 1 ELSE 0 END,
      invalid_count = invalid_count + CASE WHEN p_status = 'invalid' THEN 1 ELSE 0 END
  WHERE id = result_run_id AND user_id = owner_id
  RETURNING * INTO updated_run;

  RETURN jsonb_build_object(
    'id', updated_run.id,
    'total_processed', updated_run.total_processed,
    'mail_enabled_count', updated_run.mail_enabled_count,
    'invalid_count', updated_run.invalid_count,
    'duplicate_count', updated_run.duplicate_count,
    'check_failed_count', updated_run.check_failed_count,
    'retry_attempts', p_retry_attempts
  );
END;
$$;

REVOKE ALL ON FUNCTION public.update_email_verification_result(uuid, text, text, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_email_verification_result(uuid, text, text, integer) TO authenticated;
