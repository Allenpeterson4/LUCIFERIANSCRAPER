ALTER TABLE public.email_message_replies
  ADD COLUMN IF NOT EXISTS attachments jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE public.email_imap_messages
  ADD COLUMN IF NOT EXISTS attachments jsonb NOT NULL DEFAULT '[]'::jsonb;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'message-attachments',
  'message-attachments',
  false,
  6291456,
  ARRAY[
    'image/jpeg', 'image/png', 'image/gif', 'image/webp',
    'application/pdf', 'text/plain', 'text/csv', 'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  ]::text[]
)
ON CONFLICT (id) DO UPDATE
SET public = false,
    file_size_limit = 6291456,
    allowed_mime_types = EXCLUDED.allowed_mime_types;

DROP POLICY IF EXISTS "users_read_own_message_attachments" ON storage.objects;
CREATE POLICY "users_read_own_message_attachments" ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'message-attachments'
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

DROP POLICY IF EXISTS "users_delete_own_message_attachments" ON storage.objects;
CREATE POLICY "users_delete_own_message_attachments" ON storage.objects
  FOR DELETE TO authenticated
  USING (
    bucket_id = 'message-attachments'
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

CREATE OR REPLACE FUNCTION public.purge_my_bounced_recipients(
  p_recipients text[] DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user_id uuid := auth.uid();
  v_requested text[];
  v_recipients text[];
  v_deleted_contacts integer := 0;
  v_deleted_threads integer := 0;
  v_deleted_mailbox_messages integer := 0;
  v_deleted_attempts integer := 0;
  v_deleted_bounces integer := 0;
  v_deleted_verification_results integer := 0;
  v_attachment_paths text[] := ARRAY[]::text[];
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication is required to remove bounced recipients.';
  END IF;

  IF p_recipients IS NOT NULL THEN
    SELECT array_agg(DISTINCT lower(trim(u.value)))
    INTO v_requested
    FROM unnest(p_recipients) AS u(value)
    WHERE trim(u.value) <> '';
    IF COALESCE(cardinality(v_requested), 0) = 0 THEN
      RAISE EXCEPTION 'At least one bounced recipient email is required.';
    END IF;
  END IF;

  SELECT array_agg(DISTINCT lower(trim(b.recipient)))
  INTO v_recipients
  FROM public.smtp_bounce_entries AS b
  WHERE b.user_id = v_user_id
    AND (v_requested IS NULL OR lower(trim(b.recipient)) = ANY(v_requested));

  IF COALESCE(cardinality(v_recipients), 0) = 0 THEN
    RAISE EXCEPTION 'No matching bounced recipients belong to this account.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.campaign_queue AS q
    JOIN public.smtp_bounce_entries AS b
      ON b.campaign_queue_id = q.id
    WHERE q.user_id = v_user_id
      AND b.user_id = v_user_id
      AND lower(trim(b.recipient)) = ANY(v_recipients)
      AND q.dispatch_lock_until > clock_timestamp()
  ) THEN
    RAISE EXCEPTION 'A matching campaign is dispatching right now. Retry after its current send finishes.';
  END IF;

  SELECT COALESCE(array_agg(DISTINCT attachment->>'storagePath'), ARRAY[]::text[])
  INTO v_attachment_paths
  FROM (
    SELECT jsonb_array_elements(
      CASE WHEN jsonb_typeof(mailbox.attachments) = 'array' THEN mailbox.attachments ELSE '[]'::jsonb END
    ) AS attachment
    FROM public.email_imap_messages AS mailbox
    WHERE mailbox.user_id = v_user_id
      AND (
        lower(trim(mailbox.sender_email)) = ANY(v_recipients)
        OR EXISTS (
          SELECT 1
          FROM regexp_split_to_table(mailbox.recipient_email, '\s*,\s*') AS a(address)
          WHERE lower(trim(a.address)) = ANY(v_recipients)
        )
      )
    UNION ALL
    SELECT jsonb_array_elements(
      CASE WHEN jsonb_typeof(reply.attachments) = 'array' THEN reply.attachments ELSE '[]'::jsonb END
    ) AS attachment
    FROM public.email_message_replies AS reply
    JOIN public.email_message_threads AS thread ON thread.id = reply.thread_id
    WHERE reply.user_id = v_user_id
      AND thread.user_id = v_user_id
      AND (
        lower(trim(thread.recipient_email)) = ANY(v_recipients)
        OR lower(trim(thread.sender_email)) = ANY(v_recipients)
      )
  ) AS stored_attachments
  WHERE attachment->>'storagePath' IS NOT NULL;

  WITH adjusted AS (
    SELECT
      q.id,
      ARRAY(
        SELECT u.recipient
        FROM unnest(q.recipients) AS u(recipient)
        WHERE lower(trim(u.recipient)) <> ALL(v_recipients)
      ) AS recipients,
      LEAST(
        q.total_failed,
        (
          SELECT count(DISTINCT lower(trim(b.recipient)))::integer
          FROM public.smtp_bounce_entries AS b
          WHERE b.user_id = v_user_id
            AND b.campaign_queue_id = q.id
            AND lower(trim(b.recipient)) = ANY(v_recipients)
        )
      ) AS failed_to_remove
    FROM public.campaign_queue AS q
    WHERE q.user_id = v_user_id
      AND EXISTS (
        SELECT 1
        FROM unnest(q.recipients) AS u(recipient)
        WHERE lower(trim(u.recipient)) = ANY(v_recipients)
      )
  )
  UPDATE public.campaign_queue AS q
  SET recipients = adjusted.recipients,
      total_failed = q.total_failed - adjusted.failed_to_remove,
      status = CASE
        WHEN q.status IN ('queued', 'sending')
          AND cardinality(adjusted.recipients) <= q.total_sent + q.total_failed - adjusted.failed_to_remove
          THEN 'completed'
        ELSE q.status
      END,
      next_batch_at = CASE
        WHEN q.status IN ('queued', 'sending')
          AND cardinality(adjusted.recipients) <= q.total_sent + q.total_failed - adjusted.failed_to_remove
          THEN NULL
        ELSE q.next_batch_at
      END,
      dispatch_lock_until = NULL,
      updated_at = clock_timestamp()
  FROM adjusted
  WHERE q.id = adjusted.id;

  DELETE FROM public.email_imap_messages AS mailbox
  WHERE mailbox.user_id = v_user_id
    AND (
      lower(trim(mailbox.sender_email)) = ANY(v_recipients)
      OR EXISTS (
        SELECT 1
        FROM regexp_split_to_table(mailbox.recipient_email, '\s*,\s*') AS a(address)
        WHERE lower(trim(a.address)) = ANY(v_recipients)
      )
    );
  GET DIAGNOSTICS v_deleted_mailbox_messages = ROW_COUNT;

  DELETE FROM public.email_message_threads AS thread
  WHERE thread.user_id = v_user_id
    AND (
      lower(trim(thread.recipient_email)) = ANY(v_recipients)
      OR lower(trim(thread.sender_email)) = ANY(v_recipients)
    );
  GET DIAGNOSTICS v_deleted_threads = ROW_COUNT;

  DELETE FROM public.email_reply_tracking AS tracking
  WHERE tracking.user_id = v_user_id
    AND lower(trim(tracking.recipient_email)) = ANY(v_recipients);

  WITH removed AS (
    DELETE FROM public.email_verification_results AS result
    WHERE result.user_id = v_user_id
      AND lower(trim(result.email)) = ANY(v_recipients)
    RETURNING result.run_id, result.status
  ), removed_by_run AS (
    SELECT
      run_id,
      count(*)::integer AS total,
      count(*) FILTER (WHERE status = 'mail_enabled')::integer AS mail_enabled,
      count(*) FILTER (WHERE status = 'invalid')::integer AS invalid,
      count(*) FILTER (WHERE status = 'duplicate')::integer AS duplicate,
      count(*) FILTER (WHERE status = 'check_failed')::integer AS check_failed
    FROM removed
    GROUP BY run_id
  ), updated_runs AS (
    UPDATE public.email_verification_runs AS run
    SET total_processed = run.total_processed - removed_by_run.total,
        mail_enabled_count = run.mail_enabled_count - removed_by_run.mail_enabled,
        invalid_count = run.invalid_count - removed_by_run.invalid,
        duplicate_count = run.duplicate_count - removed_by_run.duplicate,
        check_failed_count = run.check_failed_count - removed_by_run.check_failed
    FROM removed_by_run
    WHERE run.id = removed_by_run.run_id
      AND run.user_id = v_user_id
    RETURNING run.id
  )
  SELECT COALESCE(sum(removed_by_run.total), 0)::integer
  INTO v_deleted_verification_results
  FROM removed_by_run;

  DELETE FROM public.smtp_dispatch_attempts AS attempts
  WHERE attempts.user_id = v_user_id
    AND lower(trim(attempts.recipient)) = ANY(v_recipients);
  GET DIAGNOSTICS v_deleted_attempts = ROW_COUNT;

  DELETE FROM public.smtp_bounce_entries AS bounces
  WHERE bounces.user_id = v_user_id
    AND lower(trim(bounces.recipient)) = ANY(v_recipients);
  GET DIAGNOSTICS v_deleted_bounces = ROW_COUNT;

  DELETE FROM public.email_contacts AS contacts
  WHERE contacts.user_id = v_user_id
    AND contacts.email = ANY(v_recipients);
  GET DIAGNOSTICS v_deleted_contacts = ROW_COUNT;

  RETURN jsonb_build_object(
    'recipients', cardinality(v_recipients),
    'contacts_deleted', v_deleted_contacts,
    'threads_deleted', v_deleted_threads,
    'mailbox_messages_deleted', v_deleted_mailbox_messages,
    'verification_results_deleted', v_deleted_verification_results,
    'attempts_deleted', v_deleted_attempts,
    'bounces_deleted', v_deleted_bounces,
    'attachment_paths', to_jsonb(v_attachment_paths)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.purge_my_bounced_recipients(text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.purge_my_bounced_recipients(text[]) TO authenticated;

CREATE OR REPLACE FUNCTION public.resume_my_soft_failed_campaigns(
  p_campaign_queue_id uuid DEFAULT NULL
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user_id uuid := auth.uid();
  v_resumed integer := 0;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication is required to resume message delivery.';
  END IF;

  UPDATE public.campaign_queue AS q
  SET status = 'queued',
      next_batch_at = clock_timestamp(),
      dispatch_lock_until = NULL,
      updated_at = clock_timestamp()
  WHERE q.user_id = v_user_id
    AND q.status IN ('queued', 'sending')
    AND (p_campaign_queue_id IS NULL OR q.id = p_campaign_queue_id)
    AND (q.dispatch_lock_until IS NULL OR q.dispatch_lock_until <= clock_timestamp())
    AND EXISTS (
      SELECT 1
      FROM public.smtp_dispatch_attempts AS attempt
      WHERE attempt.user_id = v_user_id
        AND attempt.campaign_queue_id = q.id
        AND attempt.outcome IN ('failed', 'throttled')
        AND lower(trim(attempt.recipient)) = ANY (
          ARRAY(
            SELECT lower(trim(u.recipient))
            FROM unnest(q.recipients) AS u(recipient)
          )
        )
        AND NOT EXISTS (
          SELECT 1
          FROM public.smtp_bounce_entries AS bounce
          WHERE bounce.user_id = v_user_id
            AND bounce.campaign_queue_id = q.id
            AND lower(trim(bounce.recipient)) = lower(trim(attempt.recipient))
        )
    );
  GET DIAGNOSTICS v_resumed = ROW_COUNT;
  RETURN v_resumed;
END;
$$;

REVOKE ALL ON FUNCTION public.resume_my_soft_failed_campaigns(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resume_my_soft_failed_campaigns(uuid) TO authenticated;
