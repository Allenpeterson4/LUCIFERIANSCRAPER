ALTER TABLE domain_parse_results
  ADD COLUMN IF NOT EXISTS directory_href text,
  ADD COLUMN IF NOT EXISTS directory_hrefs text[] NOT NULL DEFAULT ARRAY[]::text[],
  ADD COLUMN IF NOT EXISTS intermediate_hrefs text[] NOT NULL DEFAULT ARRAY[]::text[],
  ADD COLUMN IF NOT EXISTS source_page_number integer NOT NULL DEFAULT 1;

ALTER TABLE domain_parse_results ALTER COLUMN domain DROP NOT NULL;

ALTER TABLE domain_parsing_runs
  ADD COLUMN IF NOT EXISTS total_listings integer NOT NULL DEFAULT 0;

UPDATE domain_parsing_runs
SET total_listings = total_domains
WHERE total_listings = 0;
