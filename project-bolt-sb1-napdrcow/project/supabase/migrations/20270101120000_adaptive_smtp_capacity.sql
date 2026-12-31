ALTER TABLE public.smtp_configs
  ADD COLUMN IF NOT EXISTS baseline_hourly_limit integer NOT NULL DEFAULT 20;

UPDATE public.smtp_configs
SET baseline_hourly_limit = least(baseline_hourly_limit, hourly_limit)
WHERE baseline_hourly_limit > hourly_limit;

ALTER TABLE public.smtp_configs
  DROP CONSTRAINT IF EXISTS smtp_configs_baseline_hourly_limit_check,
  ADD CONSTRAINT smtp_configs_baseline_hourly_limit_check
    CHECK (baseline_hourly_limit BETWEEN 1 AND hourly_limit);

GRANT SELECT (baseline_hourly_limit) ON public.smtp_configs TO authenticated;
GRANT INSERT (baseline_hourly_limit) ON public.smtp_configs TO authenticated;
GRANT UPDATE (baseline_hourly_limit) ON public.smtp_configs TO authenticated;

ALTER TABLE public.smtp_provider_rate_state
  ADD COLUMN IF NOT EXISTS baseline_hourly_limit integer NOT NULL DEFAULT 20,
  ADD COLUMN IF NOT EXISTS adaptive_hourly_limit integer NOT NULL DEFAULT 20,
  ADD COLUMN IF NOT EXISTS health_score numeric(5, 2) NOT NULL DEFAULT 100,
  ADD COLUMN IF NOT EXISTS last_adjustment text NOT NULL DEFAULT 'held',
  ADD COLUMN IF NOT EXISTS last_adjustment_reason text NOT NULL DEFAULT 'warming_up',
  ADD COLUMN IF NOT EXISTS last_provider_code integer,
  ADD COLUMN IF NOT EXISTS last_provider_response_at timestamptz,
  ADD COLUMN IF NOT EXISTS cooldown_until timestamptz,
  ADD COLUMN IF NOT EXISTS quarantined_until timestamptz,
  ADD COLUMN IF NOT EXISTS auth_failure_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_latency_ms integer,
  ADD COLUMN IF NOT EXISTS utc_hour_bucket timestamptz;

ALTER TABLE public.smtp_provider_rate_state
  DROP CONSTRAINT IF EXISTS smtp_provider_rate_state_adaptive_hourly_limit_check,
  ADD CONSTRAINT smtp_provider_rate_state_adaptive_hourly_limit_check
    CHECK (adaptive_hourly_limit BETWEEN 1 AND 10000),
  DROP CONSTRAINT IF EXISTS smtp_provider_rate_state_baseline_hourly_limit_check,
  ADD CONSTRAINT smtp_provider_rate_state_baseline_hourly_limit_check
    CHECK (baseline_hourly_limit BETWEEN 1 AND 10000),
  DROP CONSTRAINT IF EXISTS smtp_provider_rate_state_health_score_check,
  ADD CONSTRAINT smtp_provider_rate_state_health_score_check
    CHECK (health_score BETWEEN 0 AND 100),
  DROP CONSTRAINT IF EXISTS smtp_provider_rate_state_auth_failure_count_check,
  ADD CONSTRAINT smtp_provider_rate_state_auth_failure_count_check
    CHECK (auth_failure_count >= 0);

UPDATE public.smtp_provider_rate_state AS state
SET baseline_hourly_limit = config.baseline_hourly_limit,
    adaptive_hourly_limit = least(state.adaptive_hourly_limit, config.hourly_limit),
    utc_hour_bucket = coalesce(
      state.utc_hour_bucket,
      state.hourly_window_started_at,
      date_trunc('hour', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
    )
FROM public.smtp_configs AS config
WHERE config.id = state.smtp_config_id;

UPDATE public.smtp_provider_rate_state
SET utc_hour_bucket = coalesce(
  utc_hour_bucket,
  hourly_window_started_at,
  date_trunc('hour', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
)
WHERE utc_hour_bucket IS NULL;

ALTER TABLE public.smtp_dispatch_attempts
  ADD COLUMN IF NOT EXISTS provider_code integer,
  ADD COLUMN IF NOT EXISTS response_category text,
  ADD COLUMN IF NOT EXISTS latency_ms integer;

ALTER TABLE public.smtp_dispatch_attempts
  DROP CONSTRAINT IF EXISTS smtp_dispatch_attempts_latency_ms_check,
  ADD CONSTRAINT smtp_dispatch_attempts_latency_ms_check
    CHECK (latency_ms IS NULL OR latency_ms >= 0);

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
  v_provider_host text;
  v_ceiling integer;
  v_baseline integer;
  v_hourly_limit integer;
  v_minute_limit integer;
BEGIN
  SELECT lower(smtp.host), smtp.hourly_limit, smtp.baseline_hourly_limit
  INTO v_provider_host, v_ceiling, v_baseline
  FROM public.smtp_configs AS smtp
  WHERE smtp.id = p_smtp_config_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'SMTP configuration not found';
  END IF;

  v_window_start := date_trunc('hour', v_now AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  v_next_hour := v_window_start + interval '1 hour';

  INSERT INTO public.smtp_provider_rate_state (
    smtp_config_id, provider_host, messages_per_minute, hourly_window_started_at,
    utc_hour_bucket, baseline_hourly_limit, adaptive_hourly_limit
  ) VALUES (
    p_smtp_config_id, v_provider_host,
    greatest(1, ceil(v_baseline / 60.0)::integer),
    v_window_start, v_window_start, v_baseline, v_baseline
  )
  ON CONFLICT (smtp_config_id) DO NOTHING;

  SELECT * INTO v_state
  FROM public.smtp_provider_rate_state
  WHERE smtp_config_id = p_smtp_config_id
  FOR UPDATE;

  IF v_state.provider_host <> v_provider_host THEN
    UPDATE public.smtp_provider_rate_state
    SET provider_host = v_provider_host,
        baseline_hourly_limit = v_baseline,
        adaptive_hourly_limit = v_baseline,
        messages_per_minute = greatest(1, ceil(v_baseline / 60.0)::integer),
        hourly_window_started_at = v_window_start,
        utc_hour_bucket = v_window_start,
        hourly_attempts = 0,
        attempts_this_minute = 0,
        minute_started_at = v_now,
        next_send_at = v_now,
        paused_until = NULL,
        pause_reason = NULL,
        cooldown_until = NULL,
        quarantined_until = NULL,
        connection_failure_count = 0,
        auth_failure_count = 0,
        throttle_count = 0,
        consecutive_successes = 0,
        health_score = 100,
        last_adjustment = 'held',
        last_adjustment_reason = 'provider_changed',
        last_provider_code = NULL,
        last_provider_response = NULL,
        updated_at = v_now
    WHERE smtp_config_id = p_smtp_config_id
    RETURNING * INTO v_state;
  ELSIF v_state.baseline_hourly_limit <> v_baseline
     OR v_state.adaptive_hourly_limit > v_ceiling THEN
    UPDATE public.smtp_provider_rate_state
    SET baseline_hourly_limit = v_baseline,
        adaptive_hourly_limit = CASE
          WHEN baseline_hourly_limit <> v_baseline THEN v_baseline
          ELSE least(adaptive_hourly_limit, v_ceiling)
        END,
        messages_per_minute = greatest(1, ceil((
          CASE
            WHEN baseline_hourly_limit <> v_baseline THEN v_baseline
            ELSE least(adaptive_hourly_limit, v_ceiling)
          END
        ) / 60.0)::integer),
        last_adjustment = CASE
          WHEN baseline_hourly_limit <> v_baseline THEN 'held'
          ELSE 'throttled_down'
        END,
        last_adjustment_reason = CASE
          WHEN baseline_hourly_limit <> v_baseline THEN 'baseline_updated'
          ELSE 'provider_ceiling_lowered'
        END,
        updated_at = v_now
    WHERE smtp_config_id = p_smtp_config_id
    RETURNING * INTO v_state;
  END IF;

  v_hourly_limit := least(v_ceiling, greatest(1, v_state.adaptive_hourly_limit));
  v_minute_limit := greatest(1, ceil(v_hourly_limit / 60.0)::integer);
  IF v_state.messages_per_minute <> v_minute_limit THEN
    UPDATE public.smtp_provider_rate_state
    SET messages_per_minute = v_minute_limit,
        updated_at = v_now
    WHERE smtp_config_id = p_smtp_config_id
    RETURNING * INTO v_state;
  END IF;

  IF v_state.hourly_window_started_at < v_window_start THEN
    UPDATE public.smtp_provider_rate_state
    SET hourly_window_started_at = v_window_start,
        utc_hour_bucket = v_window_start,
        hourly_attempts = 0,
        paused_until = CASE
          WHEN pause_reason IN ('provider_throttle', 'connection_error', 'latency', 'account_quarantined')
            AND paused_until > v_now THEN paused_until
          ELSE NULL
        END,
        pause_reason = CASE
          WHEN pause_reason IN ('provider_throttle', 'connection_error', 'latency', 'account_quarantined')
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

  IF v_state.quarantined_until IS NOT NULL AND v_state.quarantined_until > v_now THEN
    UPDATE public.smtp_provider_rate_state
    SET pause_reason = 'account_quarantined',
        paused_until = v_state.quarantined_until,
        updated_at = v_now
    WHERE smtp_config_id = p_smtp_config_id;
    RETURN QUERY SELECT false, v_state.quarantined_until, v_minute_limit,
      v_state.hourly_attempts, v_hourly_limit, 'account_quarantined'::text;
    RETURN;
  END IF;

  IF v_state.send_lock_until IS NOT NULL AND v_state.send_lock_until > v_now THEN
    RETURN QUERY SELECT false, v_state.send_lock_until, v_minute_limit,
      v_state.hourly_attempts, v_hourly_limit, 'send_in_progress'::text;
    RETURN;
  END IF;

  IF coalesce(v_state.cooldown_until, v_state.paused_until) IS NOT NULL
     AND coalesce(v_state.cooldown_until, v_state.paused_until) > v_now THEN
    RETURN QUERY SELECT false, coalesce(v_state.cooldown_until, v_state.paused_until),
      v_minute_limit, v_state.hourly_attempts, v_hourly_limit, v_state.pause_reason;
    RETURN;
  END IF;

  IF v_state.hourly_attempts >= v_hourly_limit THEN
    UPDATE public.smtp_provider_rate_state
    SET paused_until = v_next_hour,
        pause_reason = 'hourly_limit',
        messages_per_minute = v_minute_limit,
        updated_at = v_now
    WHERE smtp_config_id = p_smtp_config_id;
    RETURN QUERY SELECT false, v_next_hour, v_minute_limit,
      v_state.hourly_attempts, v_hourly_limit, 'hourly_limit'::text;
    RETURN;
  END IF;

  IF v_state.attempts_this_minute >= v_minute_limit THEN
    RETURN QUERY SELECT false, v_state.minute_started_at + interval '1 minute',
      v_minute_limit, v_state.hourly_attempts, v_hourly_limit, 'minute_rate'::text;
    RETURN;
  END IF;

  UPDATE public.smtp_provider_rate_state
  SET hourly_attempts = hourly_attempts + 1,
      attempts_this_minute = attempts_this_minute + 1,
      send_lock_until = v_now + interval '5 minutes',
      messages_per_minute = v_minute_limit,
      cooldown_until = NULL,
      updated_at = v_now
  WHERE smtp_config_id = p_smtp_config_id
  RETURNING * INTO v_state;

  RETURN QUERY SELECT true, NULL::timestamptz, v_minute_limit,
    v_state.hourly_attempts, v_hourly_limit, NULL::text;
END;
$$;

DROP FUNCTION IF EXISTS public.record_smtp_dispatch_attempt(uuid, uuid, uuid, text, text, text, integer, uuid);

CREATE FUNCTION public.record_smtp_dispatch_attempt(
  p_smtp_config_id uuid,
  p_user_id uuid,
  p_campaign_queue_id uuid,
  p_recipient text,
  p_outcome text,
  p_provider_response text DEFAULT NULL,
  p_retry_after_seconds integer DEFAULT NULL,
  p_message_id uuid DEFAULT NULL,
  p_latency_ms integer DEFAULT NULL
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
  v_now timestamptz := clock_timestamp();
  v_provider_code integer;
  v_is_dns boolean;
  v_is_auth_block boolean;
  v_is_throttle boolean;
  v_quarantine boolean := false;
  v_ceiling integer;
  v_latency_ms integer := greatest(0, coalesce(p_latency_ms, 0));
BEGIN
  IF p_outcome NOT IN ('sent', 'failed', 'throttled', 'retrying') THEN
    RAISE EXCEPTION 'Invalid SMTP dispatch outcome';
  END IF;

  SELECT hourly_limit INTO v_ceiling
  FROM public.smtp_configs
  WHERE id = p_smtp_config_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'SMTP configuration not found';
  END IF;

  v_provider_code := substring(coalesce(p_provider_response, '') from '([245][0-9]{2})')::integer;
  v_is_dns := coalesce(p_provider_response, '') ~* '(ENOTFOUND|EAI_AGAIN|name or service not known|failed to lookup address|DNS lookup|could not resolve)';
  v_is_auth_block := coalesce(p_provider_response, '') ~* '(authentication failed|invalid credentials|auth(?:entication)? (?:failed|error|rejected)|sender (?:address )?rejected|not authorized|account blocked|sender blocked)'
    OR coalesce(v_provider_code IN (530, 535, 538, 553), false);
  v_is_throttle := p_outcome = 'throttled'
    OR coalesce(v_provider_code BETWEEN 420 AND 429, false)
    OR coalesce(v_provider_code BETWEEN 450 AND 454, false)
    OR coalesce(p_provider_response, '') ~* '(rate.?limit|throttl|too many|quota exceeded|try again later)';

  INSERT INTO public.smtp_provider_rate_state (smtp_config_id, provider_host)
  SELECT id, lower(host) FROM public.smtp_configs WHERE id = p_smtp_config_id
  ON CONFLICT (smtp_config_id) DO NOTHING;

  INSERT INTO public.smtp_dispatch_attempts (
    smtp_config_id, user_id, campaign_queue_id, message_id, recipient, outcome,
    provider_response, provider_code, response_category, latency_ms
  ) VALUES (
    p_smtp_config_id, p_user_id, p_campaign_queue_id, p_message_id, p_recipient,
    p_outcome, left(p_provider_response, 1000), v_provider_code,
    CASE
      WHEN v_is_dns THEN 'dns'
      WHEN v_is_auth_block THEN 'authentication'
      WHEN v_is_throttle THEN 'provider_throttle'
      WHEN coalesce(p_provider_response, '') ~* '(STARTTLS|TLS handshake|certificate|EHLO|SMTP banner)' THEN 'smtp_handshake'
      WHEN p_outcome = 'sent' THEN 'accepted'
      WHEN v_provider_code BETWEEN 500 AND 599 THEN 'permanent_rejection'
      WHEN p_outcome = 'retrying' THEN 'connection'
      ELSE p_outcome
    END,
    p_latency_ms
  );

  SELECT * INTO v_state
  FROM public.smtp_provider_rate_state
  WHERE smtp_config_id = p_smtp_config_id
  FOR UPDATE;

  IF v_is_throttle OR v_is_dns OR v_is_auth_block OR p_outcome = 'retrying' THEN
    v_retry_seconds := CASE
      WHEN v_is_throttle THEN greatest(60, least(86400, coalesce(
        p_retry_after_seconds,
        60 * power(2, least(v_state.throttle_count, 6))::integer
      )))
      ELSE greatest(30, least(3600, coalesce(
        p_retry_after_seconds,
        30 * power(2, least(v_state.connection_failure_count, 6))::integer
      )))
    END;
    v_paused_until := v_now + make_interval(secs => v_retry_seconds);
    v_quarantine := (v_is_dns AND v_state.connection_failure_count + 1 >= 3)
      OR (v_is_auth_block AND v_state.auth_failure_count + 1 >= 2);
    IF v_quarantine THEN
      v_paused_until := greatest(v_paused_until, v_now + interval '1 hour');
    END IF;

    UPDATE public.smtp_provider_rate_state
    SET adaptive_hourly_limit = greatest(1, floor(adaptive_hourly_limit * CASE
          WHEN v_is_throttle THEN 0.5
          WHEN v_is_auth_block THEN 0.5
          ELSE 0.75
        END)::integer),
        messages_per_minute = greatest(1, ceil(greatest(1, floor(adaptive_hourly_limit * CASE
          WHEN v_is_throttle THEN 0.5
          WHEN v_is_auth_block THEN 0.5
          ELSE 0.75
        END)::integer) / 60.0)::integer),
        health_score = greatest(0, health_score - CASE
          WHEN v_is_auth_block THEN 30
          WHEN v_is_dns THEN 20
          WHEN v_is_throttle THEN 15
          WHEN v_latency_ms > 15000 THEN 10
          ELSE 8
        END),
        last_adjustment = CASE WHEN v_quarantine THEN 'quarantined' ELSE 'throttled_down' END,
        last_adjustment_reason = CASE
          WHEN v_quarantine AND v_is_dns THEN 'repeated_dns_failure'
          WHEN v_quarantine THEN 'repeated_auth_or_sender_rejection'
          WHEN v_is_auth_block THEN 'smtp_auth_or_sender_block'
          WHEN v_is_dns THEN 'smtp_hostname_resolution_failure'
          WHEN v_is_throttle THEN 'provider_throttle_response'
          WHEN v_latency_ms > 15000 THEN 'high_smtp_latency'
          ELSE 'transient_connection_failure'
        END,
        last_provider_code = coalesce(v_provider_code, last_provider_code),
        last_provider_response = left(p_provider_response, 1000),
        last_provider_response_at = v_now,
        last_latency_ms = CASE WHEN p_latency_ms IS NULL THEN last_latency_ms ELSE p_latency_ms END,
        consecutive_successes = 0,
        throttle_count = CASE WHEN v_is_throttle THEN throttle_count + 1 ELSE throttle_count END,
        connection_failure_count = CASE WHEN v_is_dns OR (p_outcome = 'retrying' AND NOT v_is_throttle)
          THEN connection_failure_count + 1 ELSE connection_failure_count END,
        auth_failure_count = CASE WHEN v_is_auth_block THEN auth_failure_count + 1 ELSE auth_failure_count END,
        send_lock_until = NULL,
        cooldown_until = v_paused_until,
        paused_until = v_paused_until,
        quarantined_until = CASE
          WHEN v_quarantine THEN v_paused_until
          WHEN quarantined_until <= v_now THEN NULL
          ELSE quarantined_until
        END,
        pause_reason = CASE
          WHEN v_quarantine THEN 'account_quarantined'
          WHEN v_is_throttle THEN 'provider_throttle'
          WHEN v_latency_ms > 15000 THEN 'latency'
          ELSE 'connection_error'
        END,
        hourly_attempts = CASE WHEN v_is_dns OR v_is_auth_block
          THEN greatest(0, hourly_attempts - 1) ELSE hourly_attempts END,
        attempts_this_minute = CASE
          WHEN (v_is_dns OR v_is_auth_block)
            AND minute_started_at > v_now - interval '1 minute'
            THEN greatest(0, attempts_this_minute - 1)
          ELSE attempts_this_minute
        END,
        updated_at = v_now
    WHERE smtp_config_id = p_smtp_config_id;
  ELSIF p_outcome = 'sent' AND v_latency_ms > 15000 THEN
    v_paused_until := v_now + interval '30 seconds';
    UPDATE public.smtp_provider_rate_state
    SET adaptive_hourly_limit = greatest(1, floor(adaptive_hourly_limit * 0.9)::integer),
        messages_per_minute = greatest(1, ceil(greatest(1, floor(adaptive_hourly_limit * 0.9)::integer) / 60.0)::integer),
        health_score = greatest(0, health_score - 5),
        last_adjustment = 'throttled_down',
        last_adjustment_reason = 'high_smtp_latency',
        last_provider_code = coalesce(v_provider_code, last_provider_code),
        last_provider_response = coalesce(left(p_provider_response, 1000), 'SMTP relay accepted the message; response latency was high.'),
        last_provider_response_at = v_now,
        last_latency_ms = p_latency_ms,
        consecutive_successes = 0,
        throttle_count = 0,
        connection_failure_count = 0,
        auth_failure_count = 0,
        send_lock_until = NULL,
        cooldown_until = v_paused_until,
        paused_until = v_paused_until,
        pause_reason = 'latency',
        updated_at = v_now
    WHERE smtp_config_id = p_smtp_config_id;
  ELSIF p_outcome = 'sent' THEN
    UPDATE public.smtp_provider_rate_state
    SET adaptive_hourly_limit = CASE
          WHEN consecutive_successes >= 9
            THEN least(v_ceiling, adaptive_hourly_limit + greatest(1, ceil(adaptive_hourly_limit * 0.1)::integer))
          ELSE adaptive_hourly_limit
        END,
        messages_per_minute = greatest(1, ceil((
          CASE
            WHEN consecutive_successes >= 9
              THEN least(v_ceiling, adaptive_hourly_limit + greatest(1, ceil(adaptive_hourly_limit * 0.1)::integer))
            ELSE adaptive_hourly_limit
          END
        ) / 60.0)::integer),
        health_score = least(100, health_score + 1),
        last_adjustment = CASE WHEN consecutive_successes >= 9 AND adaptive_hourly_limit < v_ceiling THEN 'up' ELSE 'held' END,
        last_adjustment_reason = CASE
          WHEN consecutive_successes >= 9 AND adaptive_hourly_limit < v_ceiling THEN 'clean_delivery_streak'
          ELSE 'healthy_delivery'
        END,
        last_provider_code = coalesce(v_provider_code, last_provider_code),
        last_provider_response = coalesce(left(p_provider_response, 1000), last_provider_response),
        last_provider_response_at = CASE WHEN p_provider_response IS NULL THEN last_provider_response_at ELSE v_now END,
        last_latency_ms = CASE WHEN p_latency_ms IS NULL THEN last_latency_ms ELSE p_latency_ms END,
        consecutive_successes = CASE WHEN consecutive_successes >= 9 THEN 0 ELSE consecutive_successes + 1 END,
        throttle_count = 0,
        connection_failure_count = 0,
        auth_failure_count = 0,
        send_lock_until = NULL,
        cooldown_until = NULL,
        paused_until = NULL,
        pause_reason = NULL,
        quarantined_until = NULL,
        updated_at = v_now
    WHERE smtp_config_id = p_smtp_config_id;
  ELSE
    UPDATE public.smtp_provider_rate_state
    SET health_score = greatest(0, health_score - CASE
          WHEN v_provider_code BETWEEN 500 AND 599 THEN 5
          ELSE 2
        END),
        last_adjustment = CASE WHEN v_provider_code BETWEEN 500 AND 599 THEN 'throttled_down' ELSE 'held' END,
        last_adjustment_reason = CASE
          WHEN v_provider_code BETWEEN 500 AND 599 THEN 'smtp_permanent_rejection'
          ELSE 'recipient_delivery_failure'
        END,
        last_provider_code = coalesce(v_provider_code, last_provider_code),
        last_provider_response = left(p_provider_response, 1000),
        last_provider_response_at = v_now,
        last_latency_ms = CASE WHEN p_latency_ms IS NULL THEN last_latency_ms ELSE p_latency_ms END,
        consecutive_successes = 0,
        send_lock_until = NULL,
        updated_at = v_now
    WHERE smtp_config_id = p_smtp_config_id;
  END IF;

  RETURN v_paused_until;
END;
$$;

REVOKE ALL ON FUNCTION public.reserve_smtp_send_slot(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_smtp_dispatch_attempt(uuid, uuid, uuid, text, text, text, integer, uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_smtp_send_slot(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_smtp_dispatch_attempt(uuid, uuid, uuid, text, text, text, integer, uuid, integer) TO service_role;
