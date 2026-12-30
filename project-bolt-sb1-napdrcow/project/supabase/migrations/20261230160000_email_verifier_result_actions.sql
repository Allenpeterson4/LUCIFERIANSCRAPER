ALTER TABLE public.email_verification_results
  ADD COLUMN retry_attempts integer NOT NULL DEFAULT 0
  CHECK (retry_attempts BETWEEN 0 AND 3);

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
  updated_run public.email_verification_runs%ROWTYPE;
BEGIN
  IF owner_id IS NULL THEN
    RAISE EXCEPTION 'Authentication is required to delete verification results.';
  END IF;
  IF p_expected_status IS NULL OR p_expected_status NOT IN ('invalid', 'duplicate') THEN
    RAISE EXCEPTION 'Only invalid or duplicate verification results can be deleted.';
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

  DELETE FROM public.email_verification_results
  WHERE run_id = p_run_id
    AND user_id = owner_id
    AND status = p_expected_status
    AND id = ANY(p_result_ids);
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  IF deleted_count = 0 THEN
    RAISE EXCEPTION 'No matching verification results were found to delete.';
  END IF;

  UPDATE public.email_verification_runs
  SET total_processed = total_processed - deleted_count,
      invalid_count = invalid_count - CASE WHEN p_expected_status = 'invalid' THEN deleted_count ELSE 0 END,
      duplicate_count = duplicate_count - CASE WHEN p_expected_status = 'duplicate' THEN deleted_count ELSE 0 END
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
  next_status text := p_status;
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

  IF p_status = 'check_failed' AND p_retry_attempts = 3 THEN
    next_status := 'invalid';
    next_reason := 'No valid MX / DNS record could be confirmed after 3 verification attempts.';
  END IF;

  UPDATE public.email_verification_results
  SET status = next_status,
      reason = next_reason,
      retry_attempts = p_retry_attempts
  WHERE id = p_result_id AND run_id = result_run_id AND user_id = owner_id;

  UPDATE public.email_verification_runs
  SET check_failed_count = check_failed_count - 1,
      mail_enabled_count = mail_enabled_count + CASE WHEN next_status = 'mail_enabled' THEN 1 ELSE 0 END,
      invalid_count = invalid_count + CASE WHEN next_status = 'invalid' THEN 1 ELSE 0 END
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

CREATE OR REPLACE FUNCTION public.save_verified_emails_to_list(
  p_result_ids uuid[],
  p_list_id uuid DEFAULT NULL,
  p_new_list_name text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  owner_id uuid := auth.uid();
  destination_id uuid := p_list_id;
  destination_name text;
  valid_emails text[];
  valid_result_count integer;
BEGIN
  IF owner_id IS NULL THEN
    RAISE EXCEPTION 'Authentication is required to save verified addresses.';
  END IF;
  IF p_result_ids IS NULL OR cardinality(p_result_ids) NOT BETWEEN 1 AND 2000
     OR array_position(p_result_ids, NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'Select between 1 and 2,000 verified results.';
  END IF;

  SELECT count(*), array_agg(DISTINCT lower(result.email))
  INTO valid_result_count, valid_emails
  FROM public.email_verification_results AS result
  JOIN public.email_verification_runs AS run
    ON run.id = result.run_id AND run.user_id = owner_id
  WHERE result.id = ANY(p_result_ids)
    AND result.user_id = owner_id
    AND result.status = 'mail_enabled';
  IF valid_result_count <> cardinality(p_result_ids) OR cardinality(valid_emails) = 0 THEN
    RAISE EXCEPTION 'Only saved mail-enabled verification results can be added to a list.';
  END IF;

  IF p_new_list_name IS NOT NULL THEN
    IF length(trim(p_new_list_name)) NOT BETWEEN 1 AND 120 THEN
      RAISE EXCEPTION 'Email list name must contain between 1 and 120 characters.';
    END IF;
    INSERT INTO public.email_lists (user_id, name)
    VALUES (owner_id, trim(p_new_list_name))
    RETURNING id, name INTO destination_id, destination_name;
  ELSE
    SELECT name INTO destination_name
    FROM public.email_lists
    WHERE id = destination_id AND user_id = owner_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'The selected email list was not found.';
    END IF;
  END IF;

  INSERT INTO public.email_contacts (user_id, email, domain)
  SELECT owner_id, email, split_part(email, '@', 2)
  FROM unnest(valid_emails) AS item(email)
  ON CONFLICT (user_id, email) DO NOTHING;

  INSERT INTO public.email_list_contacts (user_id, list_id, contact_id)
  SELECT owner_id, destination_id, contact.id
  FROM public.email_contacts AS contact
  WHERE contact.user_id = owner_id AND contact.email = ANY(valid_emails)
  ON CONFLICT (list_id, contact_id) DO NOTHING;

  RETURN jsonb_build_object(
    'list_id', destination_id,
    'list_name', destination_name,
    'emails', to_jsonb(valid_emails),
    'saved_count', cardinality(valid_emails)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.save_verified_emails_to_list(uuid[], uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_verified_emails_to_list(uuid[], uuid, text) TO authenticated;
