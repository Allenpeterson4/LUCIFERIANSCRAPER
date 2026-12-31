CREATE OR REPLACE FUNCTION public.delete_my_smtp_failure_diagnostics(
  p_mode text DEFAULT 'single',
  p_campaign_queue_id uuid DEFAULT NULL,
  p_message_id uuid DEFAULT NULL,
  p_recipient text DEFAULT NULL,
  p_bounce_entry_id bigint DEFAULT NULL,
  p_attempt_ids bigint[] DEFAULT ARRAY[]::bigint[]
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user_id uuid := auth.uid();
  v_attempts_deleted integer := 0;
  v_bounces_deleted integer := 0;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication is required to delete delivery diagnostics.';
  END IF;

  IF p_mode = 'single' THEN
    IF NULLIF(trim(p_recipient), '') IS NULL OR
       (p_campaign_queue_id IS NULL AND p_message_id IS NULL AND
        p_bounce_entry_id IS NULL AND cardinality(p_attempt_ids) = 0) THEN
      RAISE EXCEPTION 'A delivery failure record is required.';
    END IF;

    IF p_bounce_entry_id IS NOT NULL THEN
      DELETE FROM public.smtp_bounce_entries AS bounce
      WHERE bounce.id = p_bounce_entry_id
        AND bounce.user_id = v_user_id
        AND lower(trim(bounce.recipient)) = lower(trim(p_recipient))
        AND (p_campaign_queue_id IS NULL OR bounce.campaign_queue_id = p_campaign_queue_id);
      GET DIAGNOSTICS v_bounces_deleted = ROW_COUNT;
    END IF;

    DELETE FROM public.smtp_dispatch_attempts AS attempt
    WHERE attempt.user_id = v_user_id
      AND attempt.outcome IN ('failed', 'throttled')
      AND lower(trim(attempt.recipient)) = lower(trim(p_recipient))
      AND (
        (p_campaign_queue_id IS NOT NULL AND attempt.campaign_queue_id = p_campaign_queue_id)
        OR (p_campaign_queue_id IS NULL AND p_message_id IS NOT NULL AND attempt.message_id = p_message_id)
        OR (
          p_campaign_queue_id IS NULL AND p_message_id IS NULL
          AND attempt.id = ANY(COALESCE(p_attempt_ids, ARRAY[]::bigint[]))
        )
      );
    GET DIAGNOSTICS v_attempts_deleted = ROW_COUNT;
  ELSIF p_mode = 'soft' OR p_mode = 'bounced' THEN
    WITH latest_attempts AS (
      SELECT DISTINCT ON (
        COALESCE(attempt.campaign_queue_id::text, attempt.message_id::text, 'attempt-' || attempt.id::text),
        lower(trim(attempt.recipient))
      )
        attempt.id,
        attempt.campaign_queue_id,
        attempt.message_id,
        attempt.recipient,
        attempt.outcome,
        attempt.provider_response
      FROM public.smtp_dispatch_attempts AS attempt
      WHERE attempt.user_id = v_user_id
      ORDER BY
        COALESCE(attempt.campaign_queue_id::text, attempt.message_id::text, 'attempt-' || attempt.id::text),
        lower(trim(attempt.recipient)),
        attempt.created_at DESC,
        attempt.id DESC
    ),
    target_groups AS (
      SELECT latest.*
      FROM latest_attempts AS latest
      WHERE
        (
          p_mode = 'soft'
          AND latest.outcome IN ('failed', 'throttled')
          AND NOT (
            COALESCE(latest.provider_response, '') ~*
            '(invalid recipient|user unknown|no such user|mailbox[[:space:]]+(not found|unavailable)|recipient[[:space:]]+(address[[:space:]]+)?rejected|address rejected|550[[:space:]]+5[.]1[.][0-9]|550[[:space:]]+5[.]2[.][0-9]|domain[[:space:]]+(not found|does not exist))'
          )
          AND NOT EXISTS (
            SELECT 1
            FROM public.smtp_bounce_entries AS bounce
            WHERE bounce.user_id = v_user_id
              AND bounce.campaign_queue_id = latest.campaign_queue_id
              AND lower(trim(bounce.recipient)) = lower(trim(latest.recipient))
          )
        )
        OR
        (
          p_mode = 'bounced'
          AND (
            COALESCE(latest.provider_response, '') ~*
            '(invalid recipient|user unknown|no such user|mailbox[[:space:]]+(not found|unavailable)|recipient[[:space:]]+(address[[:space:]]+)?rejected|address rejected|550[[:space:]]+5[.]1[.][0-9]|550[[:space:]]+5[.]2[.][0-9]|domain[[:space:]]+(not found|does not exist))'
            OR EXISTS (
              SELECT 1
              FROM public.smtp_bounce_entries AS bounce
              WHERE bounce.user_id = v_user_id
                AND bounce.campaign_queue_id = latest.campaign_queue_id
                AND lower(trim(bounce.recipient)) = lower(trim(latest.recipient))
            )
          )
          AND (
            latest.outcome IN ('failed', 'throttled')
            OR EXISTS (
              SELECT 1
              FROM public.smtp_bounce_entries AS bounce
              WHERE bounce.user_id = v_user_id
                AND bounce.campaign_queue_id = latest.campaign_queue_id
                AND lower(trim(bounce.recipient)) = lower(trim(latest.recipient))
            )
          )
        )
    )
    DELETE FROM public.smtp_dispatch_attempts AS attempt
    USING target_groups AS target
    WHERE attempt.user_id = v_user_id
      AND attempt.outcome IN ('failed', 'throttled')
      AND lower(trim(attempt.recipient)) = lower(trim(target.recipient))
      AND (
        (
          target.campaign_queue_id IS NULL AND target.message_id IS NULL
          AND attempt.id = target.id
        )
        OR (
          (target.campaign_queue_id IS NOT NULL OR target.message_id IS NOT NULL)
          AND attempt.campaign_queue_id IS NOT DISTINCT FROM target.campaign_queue_id
          AND attempt.message_id IS NOT DISTINCT FROM target.message_id
        )
      );
    GET DIAGNOSTICS v_attempts_deleted = ROW_COUNT;

    IF p_mode = 'bounced' THEN
      DELETE FROM public.smtp_bounce_entries AS bounce
      WHERE bounce.user_id = v_user_id;
      GET DIAGNOSTICS v_bounces_deleted = ROW_COUNT;
    END IF;
  ELSE
    RAISE EXCEPTION 'Unsupported delivery diagnostics deletion mode.';
  END IF;

  RETURN jsonb_build_object(
    'attempts_deleted', v_attempts_deleted,
    'bounces_deleted', v_bounces_deleted
  );
END;
$$;

REVOKE ALL ON FUNCTION public.delete_my_smtp_failure_diagnostics(text, uuid, uuid, text, bigint, bigint[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_my_smtp_failure_diagnostics(text, uuid, uuid, text, bigint, bigint[]) TO authenticated;
