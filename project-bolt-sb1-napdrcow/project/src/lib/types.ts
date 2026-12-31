export interface CompanyRecord {
  business_name: string;
  domain: string;
  service_summary: string;
  category: string;
  source: "maps" | "website" | "exhibition" | "b2b";
}

export interface ScrapeResult {
  id: string;
  job_id?: string | null;
  run_id: string;
  user_id: string;
  domain: string;
  business_name?: string | null;
  service_summary?: string | null;
  category?: string | null;
  emails: string[];
  status: string;
  pages_scanned: number;
  error: string | null;
  created_at: string;
}

export interface ScrapeDomainJob {
  id: string;
  run_id: string;
  ordinal: number;
  input: string;
  domain: string;
  status: string;
  error: string | null;
  credit_charged: boolean;
  updated_at?: string;
}

export interface ScrapingRun {
  id: string;
  user_id: string;
  domain: string;
  is_bulk: boolean;
  status: string;
  total_emails: number;
  created_at: string;
  source_type: "website" | "maps";
  source_query: string | null;
  batch_label: string;
}

export interface ScrapeCampaignBatch {
  runId: string;
  batchLabel: string;
  emails: string[];
  sourceRunId?: string | null;
  recipientMode?: "verified";
  recipientListId?: string;
  reminderSubject?: string;
  reminderBody?: string;
}

export interface ScrapeEdgeResponse {
  run_id: string;
  total_emails: number;
  domains_scraped: number;
  results: Array<CompanyRecord & {
    emails: string[];
    status: string;
    pages_scanned: number;
    error: string | null;
  }>;
}

export interface DomainParsingRun {
  id: string;
  user_id: string;
  source_url: string;
  source_type: string;
  status: string;
  total_domains: number;
  total_listings: number;
  pages_scanned?: number;
  scanned_urls?: string[];
  processed_listings: number;
  current_page: number | null;
  current_item: string | null;
  intent: string;
  started_at: string | null;
  completed_at: string | null;
  updated_at: string;
  error: string | null;
  created_at: string;
}

export interface DomainParseActivity {
  id: string;
  run_id: string;
  user_id: string;
  event_key: string;
  event_type: "page_processed" | "listing_extracted" | "href_traversed";
  message: string;
  href: string | null;
  page_number: number | null;
  entry_ordinal: number | null;
  created_at: string;
}

export interface DomainParseResult {
  id: string;
  run_id: string;
  user_id: string;
  domain: string | null;
  name: string | null;
  business_name?: string | null;
  service_summary?: string | null;
  source?: "exhibition" | "b2b" | "website";
  category: string | null;
  source_page_url: string | null;
  directory_href: string | null;
  directory_hrefs: string[];
  intermediate_hrefs: string[];
  source_page_number: number;
  ordinal: number | null;
  created_at: string;
}

export interface ParseDomainsResponse {
  run_id: string;
  source_url: string;
  source_type: string;
  intent: string;
  total_domains: number;
  total_listings: number;
  domains: Array<{
    domain: string | null;
    business_name: string;
    service_summary: string;
    category: string;
    source: "exhibition" | "b2b" | "website";
    name: string | null;
    source_page_url: string | null;
    directory_href: string | null;
    directory_hrefs: string[];
    intermediate_hrefs: string[];
    source_page_number: number;
  }>;
}
