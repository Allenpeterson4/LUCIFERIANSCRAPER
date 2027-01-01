DO $migration$
DECLARE
  v_reserve_definition text;
  v_record_definition text;
  v_quarantine_gate text := $gate$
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
$gate$;
  v_cooldown_check text := $cooldown$
  IF coalesce(v_state.cooldown_until, v_state.paused_until) IS NOT NULL
     AND coalesce(v_state.cooldown_until, v_state.paused_until) > v_now THEN
    RETURN QUERY SELECT false, coalesce(v_state.cooldown_until, v_state.paused_until),
      v_minute_limit, v_state.hourly_attempts, v_hourly_limit, v_state.pause_reason;
    RETURN;
  END IF;
$cooldown$;
  v_cooldown_check_without_dns_lockout text := $cooldown$
  IF coalesce(v_state.cooldown_until, v_state.paused_until) IS NOT NULL
     AND coalesce(v_state.cooldown_until, v_state.paused_until) > v_now
     AND coalesce(v_state.pause_reason, '') <> 'account_quarantined'
     AND NOT coalesce(
       v_state.pause_reason = 'connection_error'
       AND (
         v_state.last_adjustment_reason IN ('repeated_dns_failure', 'smtp_hostname_resolution_failure')
         OR coalesce(v_state.last_provider_response, '') ~* '(ENOTFOUND|EAI_AGAIN|name or service not known|failed to lookup address|DNS lookup|could not resolve)'
       ),
       false
     ) THEN
    RETURN QUERY SELECT false, coalesce(v_state.cooldown_until, v_state.paused_until),
      v_minute_limit, v_state.hourly_attempts, v_hourly_limit, v_state.pause_reason;
    RETURN;
  END IF;
$cooldown$;
BEGIN
  v_reserve_definition := pg_get_functiondef('public.reserve_smtp_send_slot(uuid)'::regprocedure);
  IF strpos(v_reserve_definition, v_quarantine_gate) = 0
     OR strpos(v_reserve_definition, v_cooldown_check) = 0 THEN
    RAISE EXCEPTION 'Unexpected reserve_smtp_send_slot definition; refusing to disable DNS quarantine';
  END IF;

  v_reserve_definition := replace(v_reserve_definition, v_quarantine_gate, '');
  v_reserve_definition := replace(
    v_reserve_definition,
    v_cooldown_check,
    v_cooldown_check_without_dns_lockout
  );
  v_reserve_definition := replace(
    v_reserve_definition,
    '''provider_throttle'', ''connection_error'', ''latency'', ''account_quarantined''',
    '''provider_throttle'', ''connection_error'', ''latency'''
  );
  EXECUTE v_reserve_definition;

  v_record_definition := pg_get_functiondef(
    'public.record_smtp_dispatch_attempt(uuid,uuid,uuid,text,text,text,integer,uuid,integer)'::regprocedure
  );

  IF strpos(v_record_definition, '  v_quarantine boolean := false;') = 0
     OR strpos(v_record_definition, 'v_quarantine := (v_is_dns AND v_state.connection_failure_count + 1 >= 3)') = 0
     OR strpos(v_record_definition, 'last_adjustment = CASE WHEN v_quarantine THEN ''quarantined'' ELSE ''throttled_down'' END,') = 0
     OR strpos(v_record_definition, 'v_paused_until := v_now + make_interval(secs => v_retry_seconds);') = 0
     OR strpos(v_record_definition, 'cooldown_until = v_paused_until,') = 0
     OR strpos(v_record_definition, 'paused_until = v_paused_until,') = 0
     OR strpos(v_record_definition, 'quarantined_until = CASE') = 0
     OR strpos(v_record_definition, 'WHEN v_quarantine THEN ''account_quarantined''') = 0 THEN
    RAISE EXCEPTION 'Unexpected record_smtp_dispatch_attempt definition; refusing to disable DNS quarantine';
  END IF;

  v_record_definition := replace(v_record_definition, '  v_quarantine boolean := false;' || E'\n', '');
  v_record_definition := replace(
    v_record_definition,
    $quarantine_logic$
    v_quarantine := (v_is_dns AND v_state.connection_failure_count + 1 >= 3)
      OR (v_is_auth_block AND v_state.auth_failure_count + 1 >= 2);
    IF v_quarantine THEN
      v_paused_until := greatest(v_paused_until, v_now + interval '1 hour');
    END IF;
$quarantine_logic$,
    ''
  );
  v_record_definition := replace(
    v_record_definition,
    'v_paused_until := v_now + make_interval(secs => v_retry_seconds);',
    'v_paused_until := CASE WHEN v_is_dns THEN NULL ELSE v_now + make_interval(secs => v_retry_seconds) END;'
  );
  v_record_definition := replace(
    v_record_definition,
    'last_adjustment = CASE WHEN v_quarantine THEN ''quarantined'' ELSE ''throttled_down'' END,',
    'last_adjustment = CASE WHEN v_is_dns THEN ''held'' ELSE ''throttled_down'' END,'
  );
  v_record_definition := replace(
    v_record_definition,
    $quarantine_reasons$
          WHEN v_quarantine AND v_is_dns THEN 'repeated_dns_failure'
          WHEN v_quarantine THEN 'repeated_auth_or_sender_rejection'
$quarantine_reasons$,
    ''
  );
  v_record_definition := replace(
    v_record_definition,
    'cooldown_until = v_paused_until,',
    'cooldown_until = CASE WHEN v_is_dns THEN NULL ELSE v_paused_until END,'
  );
  v_record_definition := replace(
    v_record_definition,
    'paused_until = v_paused_until,',
    'paused_until = CASE WHEN v_is_dns THEN NULL ELSE v_paused_until END,'
  );
  v_record_definition := replace(
    v_record_definition,
    $quarantine_timestamp$
        quarantined_until = CASE
          WHEN v_quarantine THEN v_paused_until
          WHEN quarantined_until <= v_now THEN NULL
          ELSE quarantined_until
        END,
$quarantine_timestamp$,
    '        quarantined_until = NULL,' || E'\n'
  );
  v_record_definition := replace(
    v_record_definition,
    $pause_reason$
        pause_reason = CASE
          WHEN v_quarantine THEN 'account_quarantined'
          WHEN v_is_throttle THEN 'provider_throttle'
          WHEN v_latency_ms > 15000 THEN 'latency'
          ELSE 'connection_error'
        END,
$pause_reason$,
    $pause_reason$
        pause_reason = CASE
          WHEN v_is_dns THEN NULL
          WHEN v_is_throttle THEN 'provider_throttle'
          WHEN v_latency_ms > 15000 THEN 'latency'
          ELSE 'connection_error'
        END,
$pause_reason$
  );

  IF strpos(v_record_definition, 'v_quarantine') > 0
     OR strpos(v_record_definition, 'repeated_dns_failure') > 0
     OR strpos(v_record_definition, '''account_quarantined''') > 0
     OR strpos(v_record_definition, 'v_paused_until := CASE WHEN v_is_dns THEN NULL') = 0
     OR strpos(v_record_definition, 'cooldown_until = CASE WHEN v_is_dns THEN NULL ELSE v_paused_until END,') = 0
     OR strpos(v_record_definition, 'paused_until = CASE WHEN v_is_dns THEN NULL ELSE v_paused_until END,') = 0
     OR strpos(v_record_definition, 'WHEN v_is_dns THEN NULL') = 0 THEN
    RAISE EXCEPTION 'SMTP quarantine logic remains after migration rewrite';
  END IF;

  EXECUTE v_record_definition;
END;
$migration$;
