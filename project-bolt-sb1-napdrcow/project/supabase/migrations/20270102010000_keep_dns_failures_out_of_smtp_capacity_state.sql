DO $migration$
DECLARE
  v_definition text;
  v_retry_condition text := $condition$
  IF v_is_throttle OR v_is_dns OR v_is_auth_block OR p_outcome = 'retrying' THEN
$condition$;
  v_retry_condition_without_dns_adaptation text := $condition$
  IF (v_is_throttle OR v_is_auth_block OR p_outcome = 'retrying') AND NOT v_is_dns THEN
$condition$;
  v_dns_retry text := $dns_retry$
    v_paused_until := CASE WHEN v_is_dns THEN NULL ELSE v_now + make_interval(secs => v_retry_seconds) END;
$dns_retry$;
  v_dns_retry_without_backoff text := $dns_retry$
    v_paused_until := v_now + make_interval(secs => v_retry_seconds);
$dns_retry$;
  v_dns_branch_anchor text := $branch$
    WHERE smtp_config_id = p_smtp_config_id;
  ELSIF p_outcome = 'sent' AND v_latency_ms > 15000 THEN
$branch$;
  v_dns_branch text := $branch$
    WHERE smtp_config_id = p_smtp_config_id;
  ELSIF v_is_dns THEN
    UPDATE public.smtp_provider_rate_state
    SET last_provider_code = coalesce(v_provider_code, last_provider_code),
        last_provider_response = left(p_provider_response, 1000),
        last_provider_response_at = v_now,
        last_latency_ms = CASE WHEN p_latency_ms IS NULL THEN last_latency_ms ELSE p_latency_ms END,
        send_lock_until = NULL,
        cooldown_until = NULL,
        paused_until = NULL,
        quarantined_until = NULL,
        pause_reason = NULL,
        hourly_attempts = greatest(0, hourly_attempts - 1),
        attempts_this_minute = CASE
          WHEN minute_started_at > v_now - interval '1 minute'
            THEN greatest(0, attempts_this_minute - 1)
          ELSE attempts_this_minute
        END,
        updated_at = v_now
    WHERE smtp_config_id = p_smtp_config_id;
  ELSIF p_outcome = 'sent' AND v_latency_ms > 15000 THEN
$branch$;
BEGIN
  v_definition := pg_get_functiondef(
    'public.record_smtp_dispatch_attempt(uuid,uuid,uuid,text,text,text,integer,uuid,integer)'::regprocedure
  );

  IF strpos(v_definition, v_retry_condition) = 0
     OR strpos(v_definition, v_dns_retry) = 0
     OR strpos(v_definition, v_dns_branch_anchor) = 0 THEN
    RAISE EXCEPTION 'Unexpected record_smtp_dispatch_attempt definition; refusing to change DNS capacity handling';
  END IF;

  v_definition := replace(v_definition, v_retry_condition, v_retry_condition_without_dns_adaptation);
  v_definition := replace(v_definition, v_dns_retry, v_dns_retry_without_backoff);
  v_definition := replace(v_definition, v_dns_branch_anchor, v_dns_branch);

  IF strpos(v_definition, v_retry_condition) > 0
     OR strpos(v_definition, 'ELSIF v_is_dns THEN') = 0
     OR strpos(v_definition, 'v_paused_until := CASE WHEN v_is_dns THEN NULL') > 0 THEN
    RAISE EXCEPTION 'DNS failures still affect adaptive SMTP capacity after migration rewrite';
  END IF;

  EXECUTE v_definition;
END;
$migration$;
