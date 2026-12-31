ALTER TABLE public.domain_parse_previews
  ADD COLUMN IF NOT EXISTS scanned_urls jsonb NOT NULL DEFAULT '[]'::jsonb
  CHECK (jsonb_typeof(scanned_urls) = 'array');

ALTER TABLE public.domain_parsing_runs
  ADD COLUMN IF NOT EXISTS scanned_urls jsonb NOT NULL DEFAULT '[]'::jsonb
  CHECK (jsonb_typeof(scanned_urls) = 'array');
