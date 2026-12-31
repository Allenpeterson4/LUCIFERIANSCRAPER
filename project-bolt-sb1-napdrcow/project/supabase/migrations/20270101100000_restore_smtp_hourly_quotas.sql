ALTER TABLE public.smtp_configs
  ADD COLUMN IF NOT EXISTS hourly_limit integer NOT NULL DEFAULT 100;

ALTER TABLE public.smtp_configs
  DROP CONSTRAINT IF EXISTS smtp_configs_hourly_limit_check,
  ADD CONSTRAINT smtp_configs_hourly_limit_check CHECK (hourly_limit BETWEEN 1 AND 10000);

GRANT SELECT (hourly_limit) ON public.smtp_configs TO authenticated;
GRANT INSERT (hourly_limit) ON public.smtp_configs TO authenticated;
GRANT UPDATE (hourly_limit) ON public.smtp_configs TO authenticated;

ALTER TABLE public.smtp_provider_rate_state
  ADD COLUMN IF NOT EXISTS hourly_window_started_at timestamptz NOT NULL
    DEFAULT (date_trunc('hour', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'),
  ADD COLUMN IF NOT EXISTS hourly_attempts integer NOT NULL DEFAULT 0 CHECK (hourly_attempts >= 0),
  ADD COLUMN IF NOT EXISTS pause_reason text,
  ADD COLUMN IF NOT EXISTS connection_failure_count integer NOT NULL DEFAULT 0 CHECK (connection_failure_count >= 0),
  ADD COLUMN IF NOT EXISTS send_lock_until timestamptz;

ALTER TABLE public.smtp_dispatch_attempts
  DROP CONSTRAINT IF EXISTS smtp_dispatch_attempts_outcome_check,
  ADD CONSTRAINT smtp_dispatch_attempts_outcome_check
    CHECK (outcome IN ('sent', 'failed', 'throttled', 'retrying'));

UPDATE public.smtp_provider_rate_state
SET hourly_window_started_at = date_trunc('hour', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
WHERE hourly_window_started_at IS NULL;

UPDATE public.smtp_provider_rate_state
SET pause_reason = 'provider_throttle'
WHERE paused_until > clock_timestamp()
  AND pause_reason IS NULL
  AND last_provider_response IS NOT NULL;

DROP FUNCTION IF EXISTS public.reserve_smtp_send_slot(uuid);

CREATE FUNCTION public.reserve_smtp_send_slot(p_smtp_config_id uuid)
RETURNS TABLE(
  allowed boolean,
  retry_at timestamptz,
  current_rate integer,
  hourly_used integer,
  hourly_limit integer,
  pause_reason text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_state public.smtp_provider_rate_state%ROWTYPE;
  v_now timestamptz := clock_timestamp();
  v_window_start timestamptz;
  v_next_hour timestamptz;
  v_hourly_limit integer;
  v_minute_limit integer;
BEGIN
  SELECT smtp.hourly_limit
  INTO v_hourly_limit
  FROM public.smtp_configs AS smtp
  WHERE smtp.id = p_smtp_config_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'SMTP configuration not found';
  END IF;

  v_window_start := date_trunc('hour', v_now AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  v_next_hour := v_window_start + interval '1 hour';
  v_minute_limit := greatest(1, ceil(v_hourly_limit / 60.0)::integer);

  INSERT INTO public.smtp_provider_rate_state (smtp_config_id, provider_host, messages_per_minute, hourly_window_started_at)
  SELECT id, lower(host), v_minute_limit, v_window_start
  FROM public.smtp_configs
  WHERE id = p_smtp_config_id
  ON CONFLICT (smtp_config_id) DO NOTHING;

  SELECT * INTO v_state
  FROM public.smtp_provider_rate_state
  WHERE smtp_config_id = p_smtp_config_id
  FOR UPDATE;

  IF v_state.provider_host <> (
    SELECT lower(host) FROM public.smtp_configs WHERE id = p_smtp_config_id
  ) THEN
    UPDATE public.smtp_provider_rate_state
    SET provider_host = (SELECT lower(host) FROM public.smtp_configs WHERE id = p_smtp_config_id),
        messages_per_minute = v_minute_limit,
        hourly_window_started_at = v_window_start,
        hourly_attempts = 0,
        attempts_this_minute = 0,
        minute_started_at = v_now,
        next_send_at = v_now,
        paused_until = NULL,
        pause_reason = NULL,
        connection_failure_count = 0,
        throttle_count = 0,
        updated_at = v_now
    WHERE smtp_config_id = p_smtp_config_id
    RETURNING * INTO v_state;
  END IF;

  IF v_state.hourly_window_started_at < v_window_start THEN
    UPDATE public.smtp_provider_rate_state
    SET hourly_window_started_at = v_window_start,
        hourly_attempts = 0,
        paused_until = CASE
          WHEN pause_reason IN ('provider_throttle', 'connection_error')
            AND paused_until > v_now THEN paused_until
          ELSE NULL
        END,
        pause_reason = CASE
          WHEN pause_reason IN ('provider_throttle', 'connection_error')
            AND paused_until > v_now THEN pause_reason
          ELSE NULL
        END,
        updated_at = v_now
    WHERE smtp_config_id = p_smtp_config_id
    RETURNING * INTO v_state;
  END IF;

  IF v_state.minute_started_at <= v_now - interval '1 minute' THEN
    UPDATE public.smtp_provider_rate_state
    SET minute_started_at = v_now,
        attempts_this_minute = 0,
        updated_at = v_now
    WHERE smtp_config_id = p_smtp_config_id
    RETURNING * INTO v_state;
  END IF;

  IF v_state.send_lock_until IS NOT NULL AND v_state.send_lock_until > v_now THEN
    RETURN QUERY SELECT
      false, v_state.send_lock_until, v_minute_limit,
      v_state.hourly_attempts, v_hourly_limit, 'send_in_progress'::text;
    RETURN;
  END IF;

  IF v_state.paused_until IS NOT NULL AND v_state.paused_until > v_now THEN
    RETURN QUERY SELECT
      false, v_state.paused_until, v_minute_limit,
      v_state.hourly_attempts, v_hourly_limit, v_state.pause_reason;
    RETURN;
  END IF;

  IF v_state.hourly_attempts >= v_hourly_limit THEN
    UPDATE public.smtp_provider_rate_state
    SET paused_until = v_next_hour,
        pause_reason = 'hourly_limit',
        messages_per_minute = v_minute_limit,
        updated_at = v_now
    WHERE smtp_config_id = p_smtp_config_id;
    RETURN QUERY SELECT false, v_next_hour, v_minute_limit, v_state.hourly_attempts, v_hourly_limit, 'hourly_limit'::text;
    RETURN;
  END IF;

  IF v_state.attempts_this_minute >= v_minute_limit THEN
    RETURN QUERY SELECT
      false, v_state.minute_started_at + interval '1 minute', v_minute_limit,
      v_state.hourly_attempts, v_hourly_limit, 'minute_rate'::text;
    RETURN;
  END IF;

  UPDATE public.smtp_provider_rate_state
  SET hourly_attempts = hourly_attempts + 1,
      attempts_this_minute = attempts_this_minute + 1,
      send_lock_until = v_now + interval '5 minutes',
      messages_per_minute = v_minute_limit,
      updated_at = v_now
  WHERE smtp_config_id = p_smtp_config_id
  RETURNING * INTO v_state;

  RETURN QUERY SELECT true, NULL::timestamptz, v_minute_limit, v_state.hourly_attempts, v_hourly_limit, NULL::text;
END;
$$;

DROP FUNCTION IF EXISTS public.release_smtp_send_slot(uuid);

CREATE FUNCTION public.release_smtp_send_slot(
  p_smtp_config_id uuid,
  p_release_reservation boolean DEFAULT false
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE public.smtp_provider_rate_state
  SET send_lock_until = NULL,
      hourly_attempts = CASE
        WHEN p_release_reservation THEN greatest(0, hourly_attempts - 1)
        ELSE hourly_attempts
      END,
      attempts_this_minute = CASE
        WHEN p_release_reservation
          AND minute_started_at > clock_timestamp() - interval '1 minute'
          THEN greatest(0, attempts_this_minute - 1)
        ELSE attempts_this_minute
      END,
      updated_at = clock_timestamp()
  WHERE smtp_config_id = p_smtp_config_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.record_smtp_dispatch_attempt(
  p_smtp_config_id uuid,
  p_user_id uuid,
  p_campaign_queue_id uuid,
  p_recipient text,
  p_outcome text,
  p_provider_response text DEFAULT NULL,
  p_retry_after_seconds integer DEFAULT NULL,
  p_message_id uuid DEFAULT NULL
)
RETURNS timestamptz
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_state public.smtp_provider_rate_state%ROWTYPE;
  v_retry_seconds integer;
  v_paused_until timestamptz;
BEGIN
  IF p_outcome NOT IN ('sent', 'failed', 'throttled', 'retrying') THEN
    RAISE EXCEPTION 'Invalid SMTP dispatch outcome';
  END IF;

  INSERT INTO public.smtp_provider_rate_state (smtp_config_id, provider_host)
  SELECT id, lower(host) FROM public.smtp_configs WHERE id = p_smtp_config_id
  ON CONFLICT (smtp_config_id) DO NOTHING;

  INSERT INTO public.smtp_dispatch_attempts (
    smtp_config_id, user_id, campaign_queue_id, message_id, recipient, outcome, provider_response
  ) VALUES (
    p_smtp_config_id, p_user_id, p_campaign_queue_id, p_message_id, p_recipient, p_outcome,
    left(p_provider_response, 1000)
  );

  SELECT * INTO v_state
  FROM public.smtp_provider_rate_state
  WHERE smtp_config_id = p_smtp_config_id
  FOR UPDATE;

  IF p_outcome = 'throttled' THEN
    v_retry_seconds := greatest(60, least(86400, coalesce(
      p_retry_after_seconds,
      60 * power(2, least(v_state.throttle_count, 6))::integer
    )));
    v_paused_until := clock_timestamp() + make_interval(secs => v_retry_seconds);
    UPDATE public.smtp_provider_rate_state
    SET throttle_count = throttle_count + 1,
        consecutive_successes = 0,
        send_lock_until = NULL,
        paused_until = v_paused_until,
        pause_reason = 'provider_throttle',
        last_provider_response = left(p_provider_response, 1000),
        updated_at = clock_timestamp()
    WHERE smtp_config_id = p_smtp_config_id;
  ELSIF p_outcome = 'retrying' THEN
    v_retry_seconds := greatest(30, least(3600, coalesce(
      p_retry_after_seconds,
      30 * power(2, least(v_state.connection_failure_count, 6))::integer
    )));
    v_paused_until := clock_timestamp() + make_interval(secs => v_retry_seconds);
    UPDATE public.smtp_provider_rate_state
    SET connection_failure_count = connection_failure_count + 1,
        consecutive_successes = 0,
        send_lock_until = NULL,
        paused_until = v_paused_until,
        pause_reason = 'connection_error',
        last_provider_response = left(p_provider_response, 1000),
        updated_at = clock_timestamp()
    WHERE smtp_config_id = p_smtp_config_id;
  ELSIF p_outcome = 'sent' THEN
    UPDATE public.smtp_provider_rate_state
    SET consecutive_successes = CASE
          WHEN consecutive_successes >= 9 THEN 0
          ELSE consecutive_successes + 1
        END,
        throttle_count = 0,
        connection_failure_count = 0,
        send_lock_until = NULL,
        paused_until = NULL,
        pause_reason = NULL,
        last_provider_response = NULL,
        updated_at = clock_timestamp()
    WHERE smtp_config_id = p_smtp_config_id;
  ELSE
    UPDATE public.smtp_provider_rate_state
    SET consecutive_successes = 0,
        send_lock_until = NULL,
        last_provider_response = left(p_provider_response, 1000),
        updated_at = clock_timestamp()
    WHERE smtp_config_id = p_smtp_config_id;
  END IF;

  RETURN v_paused_until;
END;
$$;

REVOKE ALL ON FUNCTION public.reserve_smtp_send_slot(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.release_smtp_send_slot(uuid, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_smtp_dispatch_attempt(uuid, uuid, uuid, text, text, text, integer, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_smtp_send_slot(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.release_smtp_send_slot(uuid, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_smtp_dispatch_attempt(uuid, uuid, uuid, text, text, text, integer, uuid) TO service_role;

CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;

DO $$
DECLARE
  v_job_id bigint;
  v_vault_ready boolean := false;
BEGIN
  SELECT jobid INTO v_job_id FROM cron.job WHERE jobname = 'smtp-campaign-dispatch';
  IF to_regclass('vault.decrypted_secrets') IS NOT NULL THEN
    EXECUTE $check$
      SELECT EXISTS (SELECT 1 FROM vault.decrypted_secrets WHERE name = 'supabase_url')
         AND EXISTS (SELECT 1 FROM vault.decrypted_secrets WHERE name = 'service_role_key')
         AND EXISTS (SELECT 1 FROM vault.decrypted_secrets WHERE name = 'smtp_dispatcher_secret')
    $check$ INTO v_vault_ready;
  END IF;

  IF v_vault_ready THEN
    IF v_job_id IS NOT NULL THEN
      PERFORM cron.unschedule(v_job_id);
    END IF;
    PERFORM cron.schedule(
      'smtp-campaign-dispatch',
      '* * * * *',
      $job$
        SELECT net.http_post(
          url := (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'supabase_url') || '/functions/v1/smtp-send',
          headers := jsonb_build_object(
            'Authorization', 'Bearer ' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'service_role_key'),
            'X-Dispatcher-Secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'smtp_dispatcher_secret'),
            'Content-Type', 'application/json'
          ),
          body := '{"action":"dispatch_due"}'::jsonb
        );
      $job$
    );
  ELSE
    RAISE NOTICE 'SMTP background dispatch schedule was not changed. If no smtp-campaign-dispatch job exists, add Vault secrets supabase_url, service_role_key, and smtp_dispatcher_secret, set the Edge Function secret SMTP_DISPATCHER_SECRET to the same value, then rerun this migration.';
  END IF;
END;
$$;
