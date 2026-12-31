DO $$
DECLARE
  v_function text;
BEGIN
  SELECT pg_get_functiondef('public.reserve_smtp_send_slot(uuid)'::regprocedure)
  INTO v_function;

  IF regexp_count(v_function, 'WHEN pause_reason IN') <> 2
     OR regexp_count(v_function, 'THEN pause_reason') <> 1
     OR strpos(v_function, E'UPDATE public.smtp_provider_rate_state\n    SET hourly_window_started_at') = 0 THEN
    RAISE EXCEPTION 'Unexpected reserve_smtp_send_slot definition; refusing to apply the pause_reason fix';
  END IF;

  v_function := replace(
    v_function,
    E'UPDATE public.smtp_provider_rate_state\n    SET hourly_window_started_at',
    E'UPDATE public.smtp_provider_rate_state AS rate_state\n    SET hourly_window_started_at'
  );
  v_function := replace(v_function, 'WHEN pause_reason IN', 'WHEN rate_state.pause_reason IN');
  v_function := replace(v_function, 'THEN pause_reason', 'THEN rate_state.pause_reason');

  EXECUTE v_function;
END;
$$;
