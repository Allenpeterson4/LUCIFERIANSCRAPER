ALTER TABLE public.email_message_replies
  DROP CONSTRAINT IF EXISTS email_message_replies_status_check,
  ADD CONSTRAINT email_message_replies_status_check
    CHECK (status IN ('received', 'sending', 'sent', 'failed', 'queued')),
  ADD COLUMN IF NOT EXISTS smtp_config_id uuid REFERENCES public.smtp_configs(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS scheduled_send_at timestamptz,
  ADD COLUMN IF NOT EXISTS dispatch_lock_until timestamptz,
  ADD COLUMN IF NOT EXISTS error_detail text,
  ADD COLUMN IF NOT EXISTS credit_consumed boolean NOT NULL DEFAULT false;

UPDATE public.email_message_replies
SET credit_consumed = true
WHERE direction = 'outbound';

CREATE INDEX IF NOT EXISTS idx_email_message_replies_due_outbound
  ON public.email_message_replies (scheduled_send_at, created_at)
  WHERE direction = 'outbound' AND status = 'queued';

CREATE OR REPLACE FUNCTION public.claim_due_smtp_replies(p_user_id uuid DEFAULT NULL, p_limit integer DEFAULT 25)
RETURNS SETOF public.email_message_replies
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN QUERY
  WITH due AS (
    SELECT reply.id
    FROM public.email_message_replies AS reply
    WHERE reply.direction = 'outbound'
      AND (p_user_id IS NULL OR reply.user_id = p_user_id)
      AND (
        (reply.status = 'queued' AND coalesce(reply.scheduled_send_at, clock_timestamp()) <= clock_timestamp())
        OR
        (reply.status = 'sending' AND reply.dispatch_lock_until <= clock_timestamp())
      )
      AND (reply.dispatch_lock_until IS NULL OR reply.dispatch_lock_until <= clock_timestamp())
    ORDER BY coalesce(reply.scheduled_send_at, reply.created_at), reply.created_at
    LIMIT greatest(1, least(p_limit, 100))
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.email_message_replies AS reply
  SET status = 'sending',
      dispatch_lock_until = clock_timestamp() + interval '5 minutes'
  FROM due
  WHERE reply.id = due.id
  RETURNING reply.*;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_due_smtp_replies(uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_due_smtp_replies(uuid, integer) TO service_role;
