CREATE OR REPLACE FUNCTION public.normalize_email_message_id(value text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE
    WHEN value IS NULL THEN NULL
    ELSE NULLIF(lower(regexp_replace(value, '[<>[:space:]]', '', 'g')), '')
  END
$$;

CREATE OR REPLACE FUNCTION public.normalize_email_message_ids(input_ids text[])
RETURNS text[]
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(
    array_agg(normalized_id ORDER BY normalized_id),
    ARRAY[]::text[]
  )
  FROM (
    SELECT DISTINCT public.normalize_email_message_id(raw_id) AS normalized_id
    FROM unnest(COALESCE(input_ids, ARRAY[]::text[])) AS ids(raw_id)
  ) AS normalized_ids
  WHERE normalized_id IS NOT NULL
$$;

REVOKE ALL ON FUNCTION public.normalize_email_message_id(text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.normalize_email_message_ids(text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.normalize_email_message_id(text) TO service_role;
GRANT EXECUTE ON FUNCTION public.normalize_email_message_ids(text[]) TO service_role;

ALTER TABLE public.email_message_threads
  ADD COLUMN IF NOT EXISTS provider_message_id_normalized text
    GENERATED ALWAYS AS (public.normalize_email_message_id(provider_message_id)) STORED;

ALTER TABLE public.email_message_replies
  ADD COLUMN IF NOT EXISTS provider_message_id_normalized text
    GENERATED ALWAYS AS (public.normalize_email_message_id(provider_message_id)) STORED,
  ADD COLUMN IF NOT EXISTS in_reply_to_ids text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS references_ids text[] NOT NULL DEFAULT '{}';

ALTER TABLE public.email_message_replies
  ADD COLUMN IF NOT EXISTS in_reply_to_ids_normalized text[]
    GENERATED ALWAYS AS (public.normalize_email_message_ids(in_reply_to_ids)) STORED,
  ADD COLUMN IF NOT EXISTS references_ids_normalized text[]
    GENERATED ALWAYS AS (public.normalize_email_message_ids(references_ids)) STORED;

CREATE INDEX IF NOT EXISTS idx_email_message_threads_normalized_provider_id
  ON public.email_message_threads (smtp_config_id, provider_message_id_normalized)
  WHERE provider_message_id_normalized IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_email_message_replies_normalized_outbound_provider_id
  ON public.email_message_replies (user_id, provider_message_id_normalized)
  WHERE direction = 'outbound' AND provider_message_id_normalized IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_email_message_replies_normalized_inbound_provider_id
  ON public.email_message_replies (provider_message_id_normalized)
  WHERE direction = 'inbound' AND provider_message_id_normalized IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_email_message_replies_normalized_in_reply_to
  ON public.email_message_replies USING gin (in_reply_to_ids_normalized)
  WHERE direction = 'inbound';

CREATE INDEX IF NOT EXISTS idx_email_message_replies_normalized_references
  ON public.email_message_replies USING gin (references_ids_normalized)
  WHERE direction = 'inbound';

NOTIFY pgrst, 'reload schema';
