import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Globe,
  Link2,
  Loader2,
  AlertCircle,
  Inbox,
  Calendar,
  Trash2,
  ChevronDown,
  ChevronRight,
  Mail,
  Tag,
  CheckCircle2,
  CheckSquare,
  Square,
  ArrowRight,
  Store,
  Building2,
  Layers,
  Pause,
  Play,
} from "lucide-react";
import { useAuth } from "@/lib/auth";
import { supabase } from "@/lib/supabase";
import {
  DomainParseRequestError,
  extractDomainDirectory,
  previewDomainDirectory,
  getActiveDomainPreviewJob,
  resumeDomainPreviewJob,
  controlDomainPreviewJob,
  controlDomainExtractionRun,
  type DirectoryPreview,
  type DirectoryPreviewProgress,
} from "@/lib/parse";
import type { DomainParseActivity, DomainParsingRun, DomainParseResult, ParseDomainsResponse } from "@/lib/types";
import type { ScrapeCampaignBatch } from "@/lib/types";
import type { View } from "@/components/Header";
import { NetvantagePreloader } from "@/components/NetvantagePreloader";
import { HistoryView } from "@/components/HistoryView";
import { KeywordSearchPanel } from "@/components/KeywordSearchPanel";
import { ScrapeMetricGrid, type ScrapeMetric } from "@/components/ScrapeMetricGrid";
import { formatDateTime } from "@/lib/format-date-time";

interface ParsedDomain {
  domain: string | null;
  name: string | null;
  business_name: string;
  service_summary: string;
  category: string;
  source_page_url: string | null;
  directory_href: string | null;
  directory_hrefs: string[];
  intermediate_hrefs: string[];
  source_page_number: number;
}

interface DomainScrapingProps {
  onNavigate: (v: View) => void;
  onSendToScraper: (domains: string[], intent?: string) => void;
  onSendCampaign?: (batch: ScrapeCampaignBatch) => void;
}

const DOMAIN_RESULT_PAGE_SIZE = 1000;
const DOMAIN_HISTORY_CACHE_VERSION = 2;
const DOMAIN_RUN_STALE_AFTER_MS = 2 * 60 * 1000;
const DOMAIN_RUN_RECOVERY_COOLDOWN_MS = 30 * 1000;

interface DomainHistorySnapshot {
  version: number;
  userId: string;
  runs: DomainParsingRun[];
  resultsByRun: Record<string, DomainParseResult[]>;
  revisionsByRun: Record<string, string>;
}

function statusLabel(status: string) {
  return status.charAt(0).toUpperCase() + status.slice(1);
}

function domainScanErrorHeading(action: "preview" | "extract", code: string | null): string {
  if (action === "extract") {
    return code === "PREVIEW_WORKER_FAILED" || code === "INTERNAL_ERROR"
      ? "Extraction service error"
      : "Extraction failed";
  }
  switch (code) {
    case "HTML_PARSE_ERROR": return "Page parsing failed";
    case "UPSTREAM_ACCESS_DENIED": return "Website blocked the scan";
    case "UPSTREAM_RATE_LIMITED": return "Website rate-limited the scan";
    case "UPSTREAM_TIMEOUT": return "Website timed out";
    case "UPSTREAM_FETCH_FAILED": return "Could not fetch website";
    case "NO_DOMAINS_FOUND": return "No domains found";
    case "PREVIEW_WORKER_FAILED":
    case "INTERNAL_ERROR": return "Scan service or database error";
    case "PREVIEW_WORKER_NOT_CONFIGURED": return "Scan service is not configured";
    default: return "Scan failed";
  }
}

const SOCIAL_AND_TRACKING_DOMAINS = [
  "facebook.com", "twitter.com", "x.com", "instagram.com", "linkedin.com",
  "youtube.com", "tiktok.com", "pinterest.com", "snapchat.com", "reddit.com",
  "whatsapp.com", "telegram.org", "github.com", "gitlab.com", "google.com",
  "googleapis.com", "gstatic.com", "google-analytics.com", "w3.org", "schema.org",
  "jquery.com", "cdn.jsdelivr.net", "unpkg.com", "cloudflare.com", "cloudfront.net",
  "jsdelivr.net", "bootstrapcdn.com", "fontawesome.com", "wordpress.com", "wp.com",
  "gravatar.com", "addtoany.com", "addthis.com", "sharethis.com", "bit.ly",
  "tinyurl.com", "t.co", "ow.ly", "buff.ly", "lnkd.in", "linktr.ee", "rebrand.ly",
  "shorturl.at", "rb.gy",
  "yelp.com", "yellowpages.com", "whitepages.com", "superpages.com", "bbb.org",
  "crunchbase.com", "zoominfo.com", "kompass.com", "europages.com", "thomasnet.com",
  "alibaba.com", "made-in-china.com", "globalsources.com", "tradeindia.com", "indiamart.com",
  "manta.com", "mapquest.com", "opencorporates.com", "dnb.com", "bloomberg.com",
  "foursquare.com", "cylex.com", "bizapedia.com", "merchantcircle.com", "yellowbook.com",
  "chamberofcommerce.com", "trustpilot.com", "tripadvisor.com",
  "globaltradefairs.com", "10times.com", "eventseye.com", "tradefairdates.com",
  "tradekey.com", "ec21.com", "ecplaza.net", "dhgate.com", "exporthub.com",
  "etsy.com", "ebay.com", "amazon.com",
];

function normalizePrimaryDomain(value: string | null | undefined, sourceUrl?: string): string | null {
  if (!value?.trim()) return null;
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value.trim() : `https://${value.trim()}`);
    const hostname = url.hostname.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
    let sourceHostname: string | null = null;
    if (sourceUrl) {
      try {
        sourceHostname = new URL(/^https?:\/\//i.test(sourceUrl) ? sourceUrl : `https://${sourceUrl}`)
          .hostname.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
      } catch {
        sourceHostname = null;
      }
    }
    if (
      url.username ||
      url.password ||
      !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(hostname) ||
      /(?:^|\/)(?:redirect|track|click|outbound|short|visit|go)(?:\/|$)/i.test(url.pathname) ||
      Array.from(url.searchParams.keys()).some((key) => /^(?:url|target|dest|destination|redirect|redirect_url|to)$/i.test(key)) ||
      (sourceHostname && (hostname === sourceHostname || hostname.endsWith(`.${sourceHostname}`))) ||
      SOCIAL_AND_TRACKING_DOMAINS.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`))
    ) return null;
    return hostname;
  } catch {
    return null;
  }
}

function cleanCompanyText(value: string | null | undefined, fallback = ""): string {
  const cleaned = (value ?? "")
    .replace(/(?:https?:\/\/|www\.)\S+|(?:\b[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s]*)?/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || fallback;
}

function listingCategory(value: string | null | undefined): string {
  const category = cleanCompanyText(value, "General");
  return category.toLowerCase() === "other" ? "General" : category;
}

interface NormalizedRunListing {
  result: DomainParseResult;
  officialDomain: string | null;
}

interface NormalizedRunListings {
  allListings: NormalizedRunListing[];
  validDomains: NormalizedRunListing[];
  noOfficialDomainListings: NormalizedRunListing[];
}

function normalizeRunListings(sourceUrl: string, results: DomainParseResult[]): NormalizedRunListings {
  const allListings = results.map((result) => ({
    result,
    officialDomain: normalizePrimaryDomain(result.domain, sourceUrl),
  }));
  const validDomains = allListings.filter((listing) => listing.officialDomain !== null);
  const noOfficialDomainListings = allListings.filter((listing) => listing.officialDomain === null);
  return { allListings, validDomains, noOfficialDomainListings };
}

function groupListingsBySourceAndCategory<T extends { source_page_url?: string | null; category?: string | null }>(
  listings: T[],
  fallbackSourceUrl = "",
): Array<{ sourceUrl: string; category: string; listings: T[] }> {
  const groups = new Map<string, { sourceUrl: string; category: string; listings: T[] }>();
  for (const listing of listings) {
    const sourceUrl = listing.source_page_url || fallbackSourceUrl;
    const category = listingCategory(listing.category);
    const key = `${sourceUrl}\u0000${category}`;
    const group = groups.get(key) ?? { sourceUrl, category, listings: [] };
    group.listings.push(listing);
    groups.set(key, group);
  }
  return Array.from(groups.values()).sort((left, right) =>
    left.category.localeCompare(right.category) || left.sourceUrl.localeCompare(right.sourceUrl)
  );
}

function getValidPrimaryDomains(results: DomainParseResult[], sourceUrl: string): string[] {
  return Array.from(new Set(normalizeRunListings(sourceUrl, results).validDomains.flatMap((listing) =>
    listing.officialDomain ? [listing.officialDomain] : [],
  )));
}

async function fetchAllDomainParseResults(runId: string): Promise<DomainParseResult[]> {
  const results: DomainParseResult[] = [];
  let offset = 0;

  while (true) {
    const { data, error } = await supabase
      .from("domain_parse_results")
      .select("*")
      .eq("run_id", runId)
      .order("ordinal", { ascending: true, nullsFirst: false })
      .order("id", { ascending: true })
      .range(offset, offset + DOMAIN_RESULT_PAGE_SIZE - 1);
    if (error) throw error;

    const page = (data as DomainParseResult[] | null) ?? [];
    if (page.length === 0) return results;
    results.push(...page);
    offset += page.length;
  }
}

async function fetchDomainParseResultsAfterOrdinal(runId: string, ordinal: number): Promise<DomainParseResult[]> {
  const results: DomainParseResult[] = [];
  let offset = 0;

  while (true) {
    const { data, error } = await supabase
      .from("domain_parse_results")
      .select("*")
      .eq("run_id", runId)
      .gt("ordinal", ordinal)
      .order("ordinal", { ascending: true, nullsFirst: false })
      .order("id", { ascending: true })
      .range(offset, offset + DOMAIN_RESULT_PAGE_SIZE - 1);
    if (error) throw error;

    const page = (data as DomainParseResult[] | null) ?? [];
    if (page.length === 0) return results;
    results.push(...page);
    offset += page.length;
  }
}

function mergeDomainParseResults(
  existing: DomainParseResult[],
  incoming: DomainParseResult[],
): DomainParseResult[] {
  const resultsById = new Map(existing.map((result) => [result.id, result]));
  for (const result of incoming) resultsById.set(result.id, result);
  return Array.from(resultsById.values()).sort((left, right) =>
    (left.ordinal ?? Number.MAX_SAFE_INTEGER) - (right.ordinal ?? Number.MAX_SAFE_INTEGER) ||
    left.id.localeCompare(right.id)
  );
}

async function fetchDomainParseResultsForRuns(runIds: string[]): Promise<Record<string, DomainParseResult[]>> {
  const resultsByRun = Object.fromEntries(runIds.map((runId) => [runId, [] as DomainParseResult[]]));
  const runIdBatchSize = 100;

  for (let runOffset = 0; runOffset < runIds.length; runOffset += runIdBatchSize) {
    const runIdBatch = runIds.slice(runOffset, runOffset + runIdBatchSize);
    let offset = 0;
    while (true) {
      const { data, error } = await supabase
        .from("domain_parse_results")
        .select("*")
        .in("run_id", runIdBatch)
        .order("run_id", { ascending: true })
        .order("ordinal", { ascending: true, nullsFirst: false })
        .order("id", { ascending: true })
        .range(offset, offset + DOMAIN_RESULT_PAGE_SIZE - 1);
      if (error) throw error;

      const page = (data as DomainParseResult[] | null) ?? [];
      for (const result of page) resultsByRun[result.run_id]?.push(result);
      if (page.length === 0) break;
      offset += page.length;
    }
  }

  return resultsByRun;
}

function domainRunRevision(run: Pick<DomainParsingRun, "updated_at" | "processed_listings" | "status" | "total_listings" | "total_domains" | "pages_scanned">): string {
  return [run.updated_at, run.processed_listings, run.status, run.total_listings, run.total_domains, run.pages_scanned ?? 0].join(":");
}

function domainHistoryStorageKey(userId: string): string {
  return `netvantage-domain-history-v${DOMAIN_HISTORY_CACHE_VERSION}:${userId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCachedRun(value: unknown, userId: string): value is DomainParsingRun {
  if (!isRecord(value)) return false;
  return value.user_id === userId &&
    typeof value.id === "string" &&
    typeof value.source_url === "string" &&
    typeof value.source_type === "string" &&
    typeof value.status === "string" &&
    typeof value.intent === "string" &&
    typeof value.updated_at === "string" &&
    typeof value.created_at === "string" &&
    typeof value.total_domains === "number" &&
    typeof value.total_listings === "number" &&
    typeof value.processed_listings === "number" &&
    (value.scanned_urls === undefined || (Array.isArray(value.scanned_urls) && value.scanned_urls.every((url) => typeof url === "string"))) &&
    (typeof value.current_page === "number" || value.current_page === null) &&
    (typeof value.current_item === "string" || value.current_item === null) &&
    (typeof value.started_at === "string" || value.started_at === null) &&
    (typeof value.completed_at === "string" || value.completed_at === null) &&
    (typeof value.error === "string" || value.error === null);
}

function isCachedResult(value: unknown, userId: string, runId: string): value is DomainParseResult {
  if (!isRecord(value)) return false;
  const optionalTextFields = ["name", "business_name", "service_summary", "category", "source_page_url"];
  return value.run_id === runId &&
    value.user_id === userId &&
    typeof value.id === "string" &&
    (typeof value.domain === "string" || value.domain === null) &&
    optionalTextFields.every((field) => value[field] === undefined || value[field] === null || typeof value[field] === "string") &&
    (typeof value.ordinal === "number" || value.ordinal === null) &&
    typeof value.source_page_number === "number" &&
    typeof value.created_at === "string";
}

function compactCachedResult(result: DomainParseResult): DomainParseResult {
  return {
    id: result.id,
    run_id: result.run_id,
    user_id: result.user_id,
    domain: result.domain,
    name: result.name,
    business_name: result.business_name,
    service_summary: result.service_summary,
    category: result.category,
    source_page_url: result.source_page_url,
    directory_href: null,
    directory_hrefs: [],
    intermediate_hrefs: [],
    source_page_number: result.source_page_number ?? 0,
    ordinal: result.ordinal,
    created_at: result.created_at,
  };
}

function readDomainHistorySnapshot(userId: string): { snapshot: DomainHistorySnapshot | null; error: string | null } {
  try {
    const serialized = window.localStorage.getItem(domainHistoryStorageKey(userId));
    if (!serialized) return { snapshot: null, error: null };
    const parsed: unknown = JSON.parse(serialized);
    if (
      !isRecord(parsed) ||
      parsed.version !== DOMAIN_HISTORY_CACHE_VERSION ||
      parsed.userId !== userId ||
      !Array.isArray(parsed.runs) ||
      !isRecord(parsed.resultsByRun) ||
      !isRecord(parsed.revisionsByRun) ||
      !parsed.runs.every((run) => isCachedRun(run, userId))
    ) {
      return { snapshot: null, error: "The saved domain history cache was invalid and will be refreshed." };
    }

    const runs = parsed.runs as DomainParsingRun[];
    const resultsByRun: Record<string, DomainParseResult[]> = {};
    const revisionsByRun: Record<string, string> = {};
    for (const run of runs) {
      const cachedResults = parsed.resultsByRun[run.id];
      const cachedRevision = parsed.revisionsByRun[run.id];
      if (
        !Array.isArray(cachedResults) ||
        !cachedResults.every((result) => isCachedResult(result, userId, run.id)) ||
        typeof cachedRevision !== "string" ||
        cachedRevision !== domainRunRevision(run)
      ) continue;
      resultsByRun[run.id] = cachedResults as DomainParseResult[];
      revisionsByRun[run.id] = cachedRevision;
    }

    return {
      snapshot: { version: DOMAIN_HISTORY_CACHE_VERSION, userId, runs, resultsByRun, revisionsByRun },
      error: null,
    };
  } catch (error) {
    return {
      snapshot: null,
      error: error instanceof Error ? `Could not read saved domain history: ${error.message}` : "Could not read saved domain history.",
    };
  }
}

function hasCompleteCachedHistory(snapshot: DomainHistorySnapshot | null): boolean {
  return Boolean(snapshot && snapshot.runs.every((run) => {
    if (run.status !== "completed" && run.status !== "complete") return true;
    return Array.isArray(snapshot.resultsByRun[run.id]);
  }));
}

function persistDomainHistorySnapshot(
  userId: string,
  runs: DomainParsingRun[],
  resultsByRun: Record<string, DomainParseResult[]>,
  revisionsByRun: Record<string, string | null>,
): string | null {
  const validRuns = runs.filter((run) => run.user_id === userId);
  const validResults: Record<string, DomainParseResult[]> = {};
  const validRevisions: Record<string, string> = {};
  for (const run of validRuns) {
    const revision = domainRunRevision(run);
    const results = resultsByRun[run.id];
    if (revisionsByRun[run.id] !== revision || !Array.isArray(results)) continue;
    validResults[run.id] = results.map(compactCachedResult);
    validRevisions[run.id] = revision;
  }
  if (validRuns.some((run) =>
    (run.status === "completed" || run.status === "complete") &&
    !Array.isArray(validResults[run.id]),
  )) return null;

  try {
    const snapshot: DomainHistorySnapshot = {
      version: DOMAIN_HISTORY_CACHE_VERSION,
      userId,
      runs: validRuns,
      resultsByRun: validResults,
      revisionsByRun: validRevisions,
    };
    window.localStorage.setItem(domainHistoryStorageKey(userId), JSON.stringify(snapshot));
    return null;
  } catch (error) {
    return error instanceof Error ? `Could not save domain history locally: ${error.message}` : "Could not save domain history locally.";
  }
}

async function fetchDomainRunRevision(runId: string): Promise<string | null> {
  const { data, error } = await supabase
    .from("domain_parsing_runs")
    .select("updated_at,processed_listings,status,total_listings,total_domains,pages_scanned")
    .eq("id", runId)
    .maybeSingle();
  if (error) throw error;
  return data ? domainRunRevision(data as Pick<DomainParsingRun, "updated_at" | "processed_listings" | "status" | "total_listings" | "total_domains" | "pages_scanned">) : null;
}

function BrandedDirectoryPreloader({
  sourceUrl,
  action,
  progress,
  preview,
}: {
  sourceUrl: string;
  action: "preview" | "extract";
  progress: DirectoryPreviewProgress | null;
  preview: DirectoryPreview | null;
}) {
  const listingsFound = action === "preview" ? progress?.listings_found ?? 0 : preview?.total_listings ?? 0;

  return (
    <div className="mb-6">
      {action === "preview" && progress && (
        <div aria-label="Live scan metrics" className="mb-4 grid grid-cols-2 gap-2 text-center sm:grid-cols-4 sm:gap-3">
          {[
            { label: "Pages scanned", value: progress.pages_processed },
            { label: "Pages queued", value: progress.pages_pending },
            { label: "Listings found", value: listingsFound },
            { label: "Est. credits if extracted", value: listingsFound },
          ].map(({ label, value }) => (
            <div key={label} className="rounded-lg border border-neutral-200 bg-neutral-50 px-2 py-3">
              <p className="text-xs text-neutral-500">{label}</p>
              <p className="mt-1 text-lg font-semibold leading-none">{value.toLocaleString()}</p>
            </div>
          ))}
        </div>
      )}
      <NetvantagePreloader
        statusText={action === "preview" ? "Scraping domain pages..." : "Processing domain scraping..."}
      />
      <p className="break-all text-center text-sm text-primary-700">{sourceUrl}</p>
      <p className="mt-1 text-center text-sm text-neutral-500">
        {action === "preview" ? "Crawling in small, resumable batches — no credits are charged for preview." : "Your extraction will continue on the server."}
      </p>
    </div>
  );
}

export function DomainScraping({ onSendToScraper, onSendCampaign }: DomainScrapingProps) {
  const { session } = useAuth();
  const userId = session?.user.id ?? null;
  const initialHistoryCacheRead = useMemo(
    () => userId ? readDomainHistorySnapshot(userId) : { snapshot: null, error: null },
    [userId],
  );
  const initialHistorySnapshot = initialHistoryCacheRead.snapshot;
  const initialHistoryReady = hasCompleteCachedHistory(initialHistorySnapshot);
  const [url, setUrl] = useState("");
  const urlInputRef = useRef<HTMLInputElement>(null);
  const previewRequestIdRef = useRef(0);
  const [loading, setLoading] = useState(false);
  const [loadingAction, setLoadingAction] = useState<"preview" | "extract">("preview");
  const [error, setError] = useState<string | null>(null);
  const [errorAction, setErrorAction] = useState<"preview" | "extract">("preview");
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [crawlWarnings, setCrawlWarnings] = useState<string[]>([]);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [directoryPreview, setDirectoryPreview] = useState<DirectoryPreview | null>(null);
  const [previewProgress, setPreviewProgress] = useState<DirectoryPreviewProgress | null>(null);
  const [previewJobId, setPreviewJobId] = useState<string | null>(null);
  const [previewJobUrl, setPreviewJobUrl] = useState("");
  const [previewControlBusy, setPreviewControlBusy] = useState(false);
  const [runControlBusy, setRunControlBusy] = useState(false);
  const [parseResult, setParseResult] = useState<ParseDomainsResponse | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const [runs, setRuns] = useState<DomainParsingRun[]>(initialHistorySnapshot?.runs ?? []);
  const [resultsByRun, setResultsByRun] = useState<Record<string, DomainParseResult[]>>(initialHistorySnapshot?.resultsByRun ?? {});
  const [resultsRevisionByRun, setResultsRevisionByRun] = useState<Record<string, string | null>>(initialHistorySnapshot?.revisionsByRun ?? {});
  const resultsCacheRef = useRef<Record<string, DomainParseResult[]>>(initialHistorySnapshot?.resultsByRun ?? {});
  const resultsRevisionsRef = useRef<Record<string, string | null>>(initialHistorySnapshot?.revisionsByRun ?? {});
  const [activitiesByRun, setActivitiesByRun] = useState<Record<string, DomainParseActivity[]>>({});
  const [activitiesRevisionByRun, setActivitiesRevisionByRun] = useState<Record<string, string | null>>({});
  const [activeRun, setActiveRun] = useState<DomainParsingRun | null>(null);
  const [historyLoading, setHistoryLoading] = useState(!initialHistoryReady);
  const [historyDataReady, setHistoryDataReady] = useState(initialHistoryReady);
  const [historyCacheError, setHistoryCacheError] = useState<string | null>(initialHistoryCacheRead.error);
  const [expandedRun, setExpandedRun] = useState<string | null>(null);
  const [expandedScannedUrlsRun, setExpandedScannedUrlsRun] = useState<string | null>(null);
  const [expandedListingKey, setExpandedListingKey] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [websiteHistoryOpen, setWebsiteHistoryOpen] = useState(false);
  const [summaryFilter, setSummaryFilter] = useState<{ runId: string; kind: "all" | "valid" | "no-domain" } | null>(null);
  const loadingResultsRunsRef = useRef(new Set<string>());
  const loadingActivityRunsRef = useRef(new Set<string>());
  const workerRecoveryAttemptAtRef = useRef<Record<string, number>>({});
  const historyLoadingRef = useRef(false);
  const pendingHistoryRevalidationRef = useRef(false);
  const historyRequestGenerationRef = useRef(0);
  const historyUserIdRef = useRef(userId);
  const currentUserIdRef = useRef(userId);
  const [historyDataUserId, setHistoryDataUserId] = useState(userId);
  currentUserIdRef.current = userId;
  const [handoff, setHandoff] = useState<{
    run: DomainParsingRun;
    domains: string[];
    loading: boolean;
    error: string | null;
  } | null>(null);
  const storeRunResults = useCallback((runId: string, results: DomainParseResult[], revision: string) => {
    const mergedResults = mergeDomainParseResults(resultsCacheRef.current[runId] ?? [], results);
    resultsCacheRef.current = { ...resultsCacheRef.current, [runId]: mergedResults };
    resultsRevisionsRef.current = { ...resultsRevisionsRef.current, [runId]: revision };
    setResultsByRun((previous) => ({ ...previous, [runId]: mergedResults }));
    setResultsRevisionByRun((previous) => ({ ...previous, [runId]: revision }));
  }, []);
  const parsedListings = Array.isArray(parseResult?.domains)
    ? parseResult.domains.flatMap((listing) => {
      const domain = normalizePrimaryDomain(listing.domain, parseResult.source_url);
      return domain ? [{ ...listing, domain }] : [];
    })
    : [];

  const loadHistory = useCallback(async (queueIfRunning = false) => {
    if (!userId) return;
    if (historyLoadingRef.current) {
      if (queueIfRunning) pendingHistoryRevalidationRef.current = true;
      return;
    }
    historyLoadingRef.current = true;
    setHistoryLoading(true);
    const requestGeneration = historyRequestGenerationRef.current;
    try {
      const { data, error: historyError } = await supabase
        .from("domain_parsing_runs")
        .select("*")
        .order("created_at", { ascending: false });
      if (historyError) throw historyError;
      if (requestGeneration !== historyRequestGenerationRef.current || currentUserIdRef.current !== userId) return;
      const nextRuns = (data as DomainParsingRun[]) ?? [];
      const staleCompletedRuns = nextRuns.filter((run) =>
        (run.status === "completed" || run.status === "complete") &&
        resultsRevisionsRef.current[run.id] !== domainRunRevision(run),
      );
      if (staleCompletedRuns.length > 0) {
        const freshResults = await fetchDomainParseResultsForRuns(staleCompletedRuns.map((run) => run.id));
        if (requestGeneration !== historyRequestGenerationRef.current || currentUserIdRef.current !== userId) return;
        for (const run of staleCompletedRuns) {
          storeRunResults(run.id, freshResults[run.id] ?? [], domainRunRevision(run));
        }
      }
      const currentRunIds = new Set(nextRuns.map((run) => run.id));
      for (const runId of Object.keys(resultsCacheRef.current)) {
        if (!currentRunIds.has(runId)) {
          delete resultsCacheRef.current[runId];
          delete resultsRevisionsRef.current[runId];
        }
      }
      for (const runId of Object.keys(resultsRevisionsRef.current)) {
        if (!currentRunIds.has(runId)) delete resultsRevisionsRef.current[runId];
      }
      setResultsByRun({ ...resultsCacheRef.current });
      setResultsRevisionByRun({ ...resultsRevisionsRef.current });
      setHistoryError(null);
      setRuns(nextRuns);
      setActiveRun((current) => {
        if (current) return nextRuns.find((run) => run.id === current.id) ?? current;
        return nextRuns.find((run) => run.status === "queued" || run.status === "running" || run.status === "paused") ?? null;
      });
      setHistoryDataReady(true);
    } catch (historyError) {
      if (requestGeneration === historyRequestGenerationRef.current && currentUserIdRef.current === userId) {
        setHistoryError(historyError instanceof Error ? historyError.message : "Could not load domain extraction history.");
      }
    } finally {
      if (requestGeneration === historyRequestGenerationRef.current) {
        historyLoadingRef.current = false;
        setHistoryLoading(false);
      }
      if (requestGeneration === historyRequestGenerationRef.current && pendingHistoryRevalidationRef.current) {
        pendingHistoryRevalidationRef.current = false;
        void loadHistory(false);
      }
    }
  }, [storeRunResults, userId]);

  useLayoutEffect(() => {
    if (historyUserIdRef.current !== userId) {
      historyUserIdRef.current = userId;
      setHistoryDataUserId(userId);
      historyRequestGenerationRef.current += 1;
      historyLoadingRef.current = false;
      pendingHistoryRevalidationRef.current = false;
      setHistoryError(null);
      setExpandedRun(null);
      setExpandedScannedUrlsRun(null);
      setExpandedListingKey(null);
      setSummaryFilter(null);
      setActiveRun(null);
      setActivitiesByRun({});
      setActivitiesRevisionByRun({});
      if (userId) {
        const cacheRead = readDomainHistorySnapshot(userId);
        const snapshot = cacheRead.snapshot;
        const isReady = hasCompleteCachedHistory(snapshot);
        resultsCacheRef.current = snapshot?.resultsByRun ?? {};
        resultsRevisionsRef.current = snapshot?.revisionsByRun ?? {};
        setRuns(snapshot?.runs ?? []);
        setResultsByRun(snapshot?.resultsByRun ?? {});
        setResultsRevisionByRun(snapshot?.revisionsByRun ?? {});
        setHistoryDataReady(isReady);
        setHistoryLoading(!isReady);
        setHistoryCacheError(cacheRead.error);
        setActiveRun(snapshot?.runs.find((run) => run.status === "queued" || run.status === "running" || run.status === "paused") ?? null);
      } else {
        resultsCacheRef.current = {};
        resultsRevisionsRef.current = {};
        setRuns([]);
        setResultsByRun({});
        setResultsRevisionByRun({});
        setHistoryDataReady(false);
        setHistoryLoading(false);
        setHistoryCacheError(null);
      }
    }
  }, [userId]);

  useEffect(() => {
    if (!userId) return;
    void loadHistory(true);
    const pollHistoryWhenVisible = () => {
      if (document.visibilityState === "visible") void loadHistory(false);
    };
    const revalidateWhenVisible = () => {
      if (document.visibilityState === "visible") void loadHistory(true);
    };
    const intervalId = window.setInterval(pollHistoryWhenVisible, 5000);
    window.addEventListener("focus", revalidateWhenVisible);
    document.addEventListener("visibilitychange", revalidateWhenVisible);
    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener("focus", revalidateWhenVisible);
      document.removeEventListener("visibilitychange", revalidateWhenVisible);
    };
  }, [loadHistory, userId]);

  useEffect(() => {
    if (!session) return;
    let cancelled = false;
    const startingRequestId = previewRequestIdRef.current;
    let restoreRequestId = startingRequestId;
    const restorePreview = async () => {
      try {
        const job = await getActiveDomainPreviewJob(session.access_token);
        if (cancelled || !job || previewRequestIdRef.current !== startingRequestId) return;
        const requestId = ++previewRequestIdRef.current;
        restoreRequestId = requestId;
        setPreviewJobId(job.job_id);
        setPreviewJobUrl(job.source_url);
        setUrl(job.source_url);
        setPreviewProgress({
          status: job.status,
          pages_processed: job.pages_processed,
          listings_found: job.listings_found,
          pages_pending: job.pages_pending,
        });
        if (job.status === "paused") return;
        setLoading(true);
        setLoadingAction("preview");
        const preview = await resumeDomainPreviewJob(job.job_id, session.access_token, (progress) => {
          if (cancelled || requestId !== previewRequestIdRef.current) return false;
          setPreviewProgress(progress);
          return true;
        });
        if (cancelled || requestId !== previewRequestIdRef.current) return;
        setDirectoryPreview(preview);
        setCrawlWarnings(preview.warnings ?? []);
        setPreviewProgress(null);
        setPreviewJobId(null);
        setPreviewJobUrl("");
      } catch (restoreError) {
        if (!cancelled && previewRequestIdRef.current === restoreRequestId) {
          setError(restoreError instanceof Error ? restoreError.message : "Could not restore the directory scan.");
          setErrorCode(restoreError instanceof DomainParseRequestError ? restoreError.code : null);
        }
      } finally {
        if (!cancelled && previewRequestIdRef.current === restoreRequestId) setLoading(false);
      }
    };
    void restorePreview();
    return () => {
      cancelled = true;
      previewRequestIdRef.current += 1;
    };
  }, [session, userId]);

  useEffect(() => {
    if (!userId || historyDataUserId !== userId || !historyDataReady) return;
    const cacheError = persistDomainHistorySnapshot(
      userId,
      runs,
      resultsByRun,
      resultsRevisionByRun,
    );
    setHistoryCacheError(cacheError);
  }, [userId, historyDataUserId, runs, resultsByRun, resultsRevisionByRun, historyDataReady]);

  const loadRunResults = useCallback(async (runId: string) => {
    if (loadingResultsRunsRef.current.has(runId)) return;
    loadingResultsRunsRef.current.add(runId);
    try {
      const revision = await fetchDomainRunRevision(runId);
      if (revision === null) {
        delete resultsCacheRef.current[runId];
        delete resultsRevisionsRef.current[runId];
        setResultsByRun((prev) => { const next = { ...prev }; delete next[runId]; return next; });
        setResultsRevisionByRun((prev) => { const next = { ...prev }; delete next[runId]; return next; });
        return;
      }
      const results = await fetchAllDomainParseResults(runId);
      storeRunResults(runId, results, revision);
    } catch (resultsError) {
      setHistoryError(resultsError instanceof Error ? resultsError.message : "Could not load the domains from this run.");
    } finally {
      loadingResultsRunsRef.current.delete(runId);
    }
  }, [storeRunResults]);

  const loadRunActivity = useCallback(async (runId: string) => {
    if (loadingActivityRunsRef.current.has(runId)) return;
    loadingActivityRunsRef.current.add(runId);
    try {
      const revision = await fetchDomainRunRevision(runId);
      if (revision === null) {
        setActivitiesByRun((prev) => { const next = { ...prev }; delete next[runId]; return next; });
        setActivitiesRevisionByRun((prev) => { const next = { ...prev }; delete next[runId]; return next; });
        return;
      }
      const { data, error: activityError } = await supabase
        .from("domain_parse_activity")
        .select("*")
        .eq("run_id", runId)
        .order("created_at", { ascending: false });
      if (activityError) throw activityError;
      setActivitiesByRun((prev) => ({ ...prev, [runId]: ((data as DomainParseActivity[] | null) ?? []).reverse() }));
      setActivitiesRevisionByRun((prev) => ({ ...prev, [runId]: revision }));
    } catch (activityError) {
      setHistoryError(activityError instanceof Error ? activityError.message : "Could not load extraction activity.");
    } finally {
      loadingActivityRunsRef.current.delete(runId);
    }
  }, []);

  useEffect(() => {
    if (!expandedRun) return;
    const run = runs.find((item) => item.id === expandedRun);
    if (!run) return;
    const revision = domainRunRevision(run);
    if (resultsRevisionByRun[run.id] !== revision) void loadRunResults(run.id);
    if (activitiesRevisionByRun[run.id] !== revision) void loadRunActivity(run.id);
  }, [expandedRun, runs, resultsRevisionByRun, activitiesRevisionByRun, loadRunResults, loadRunActivity]);

  const openEmailScraperHandoff = (run: DomainParsingRun, validDomains: string[]) => {
    setHandoff({ run, domains: validDomains, loading: false, error: null });
  };

  const confirmEmailScraperHandoff = () => {
    if (!handoff || handoff.loading || handoff.domains.length === 0) return;
    onSendToScraper(handoff.domains, handoff.run.intent);
    setHandoff(null);
  };

  const activeRunId = activeRun?.id;
  const activeRunStatus = activeRun?.status;
  const accessToken = session?.access_token;

  useEffect(() => {
    if (!activeRunId || (activeRunStatus !== "queued" && activeRunStatus !== "running")) return;
    let cancelled = false;
    const runId = activeRunId;

    const refreshActiveRun = async () => {
      try {
        const [runResponse, activityResponse] = await Promise.all([
          supabase.from("domain_parsing_runs").select("*").eq("id", runId).maybeSingle(),
          supabase.from("domain_parse_activity").select("*").eq("run_id", runId).order("created_at", { ascending: false }),
        ]);
        if (cancelled) return;
        const queryError = runResponse.error ?? activityResponse.error;
        if (queryError) {
          setHistoryError(queryError.message);
          return;
        }
        if (!runResponse.data) return;
        const refreshedRun = runResponse.data as DomainParsingRun;
        let refreshedResults: DomainParseResult[];
        if (refreshedRun.status === "completed") {
          refreshedResults = await fetchAllDomainParseResults(runId);
        } else {
          const cachedResults = resultsCacheRef.current[runId] ?? [];
          const lastOrdinal = cachedResults.reduce(
            (highestOrdinal, result) => Math.max(highestOrdinal, result.ordinal ?? 0),
            0,
          );
          refreshedResults = await fetchDomainParseResultsAfterOrdinal(runId, lastOrdinal);
        }
        if (cancelled) return;
        setActiveRun(refreshedRun);
        const revision = domainRunRevision(refreshedRun);
        storeRunResults(runId, refreshedResults, revision);
        setActivitiesByRun((previous) => ({
          ...previous,
          [runId]: ((activityResponse.data as DomainParseActivity[]) ?? []).reverse(),
        }));
        setActivitiesRevisionByRun((previous) => ({ ...previous, [runId]: revision }));
        setRuns((previous) => previous.map((run) => run.id === runId ? refreshedRun : run));
        const updatedAt = Date.parse(refreshedRun.updated_at);
        const now = Date.now();
        const lastRecoveryAttempt = workerRecoveryAttemptAtRef.current[runId] ?? 0;
        if (
          accessToken &&
          (refreshedRun.status === "queued" || refreshedRun.status === "running") &&
          Number.isFinite(updatedAt) &&
          now - updatedAt >= DOMAIN_RUN_STALE_AFTER_MS &&
          now - lastRecoveryAttempt >= DOMAIN_RUN_RECOVERY_COOLDOWN_MS
        ) {
          workerRecoveryAttemptAtRef.current[runId] = now;
          void controlDomainExtractionRun(runId, "resume_run", accessToken).catch((recoveryError) => {
            if (!cancelled) {
              setHistoryError(recoveryError instanceof Error
                ? recoveryError.message
                : "Could not restart the stalled directory worker.");
            }
          });
        }
        if (refreshedRun.status === "completed") {
          setParseResult({
            run_id: refreshedRun.id,
            source_url: refreshedRun.source_url,
            source_type: refreshedRun.source_type,
            intent: refreshedRun.intent,
            total_domains: refreshedRun.total_domains,
            total_listings: refreshedRun.total_listings,
            domains: refreshedResults.map((result) => ({
              domain: result.domain,
              business_name: result.business_name ?? result.name ?? "Unnamed business",
              service_summary: result.service_summary ?? "",
              category: result.category ?? "General",
              source: refreshedRun.source_type === "exhibition"
                ? "exhibition"
                : refreshedRun.source_type === "b2b" ? "b2b" : "website",
              name: result.name,
              source_page_url: result.source_page_url,
              directory_href: result.directory_href,
              directory_hrefs: result.directory_hrefs ?? [],
              intermediate_hrefs: result.intermediate_hrefs ?? [],
              source_page_number: result.source_page_number,
            })),
          });
          setSelected(new Set(getValidPrimaryDomains(refreshedResults, refreshedRun.source_url)));
          window.dispatchEvent(new Event("credits-updated"));
        }
      } catch (refreshError) {
        if (!cancelled) {
          setHistoryError(refreshError instanceof Error ? refreshError.message : "Could not refresh the active extraction.");
        }
      }
    };

    void refreshActiveRun();
    const intervalId = window.setInterval(() => void refreshActiveRun(), 2000);
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [accessToken, activeRunId, activeRunStatus, storeRunResults]);

  const toggleRun = (runId: string) => {
    if (expandedRun !== runId) {
      const run = runs.find((item) => item.id === runId);
      setSummaryFilter(run?.status === "completed" || run?.status === "complete"
        ? null
        : { runId, kind: "all" });
    }
    setExpandedRun((prev) => {
      if (prev === runId) return null;
      return runId;
    });
  };

  const stopPreview = async () => {
    if (!previewJobId || !session || previewControlBusy) return;
    setPreviewControlBusy(true);
    try {
      await controlDomainPreviewJob(previewJobId, "pause_preview", session.access_token);
      previewRequestIdRef.current += 1;
      setLoading(false);
      setPreviewProgress((progress) => progress ? { ...progress, status: "paused" } : progress);
      setError(null);
      setErrorCode(null);
    } catch (controlError) {
      setError(controlError instanceof Error ? controlError.message : "Could not stop the directory scan.");
      setErrorCode(controlError instanceof DomainParseRequestError ? controlError.code : null);
      if (controlError instanceof Error && /this directory scan can no longer be continued/i.test(controlError.message)) {
        previewRequestIdRef.current += 1;
        setLoading(false);
        setPreviewProgress(null);
        setPreviewJobId(null);
        setPreviewJobUrl("");
      }
    } finally {
      setPreviewControlBusy(false);
    }
  };

  const continuePreview = async () => {
    if (!previewJobId || !session || previewControlBusy) return;
    const requestId = ++previewRequestIdRef.current;
    setPreviewControlBusy(true);
    setLoading(true);
    setLoadingAction("preview");
    setError(null);
    setErrorCode(null);
    try {
      await controlDomainPreviewJob(previewJobId, "resume_preview", session.access_token);
      const preview = await resumeDomainPreviewJob(previewJobId, session.access_token, (progress) => {
        if (requestId !== previewRequestIdRef.current) return false;
        setPreviewProgress(progress);
        return true;
      });
      if (requestId !== previewRequestIdRef.current) return;
      setDirectoryPreview(preview);
      setCrawlWarnings(preview.warnings ?? []);
      setPreviewProgress(null);
      setPreviewJobId(null);
      setPreviewJobUrl("");
      setUrl(preview.directory_url);
    } catch (resumeError) {
      if (requestId === previewRequestIdRef.current) {
        setError(resumeError instanceof Error ? resumeError.message : "Could not continue the directory scan.");
        setErrorCode(resumeError instanceof DomainParseRequestError ? resumeError.code : null);
      }
    } finally {
      if (requestId === previewRequestIdRef.current) setLoading(false);
      setPreviewControlBusy(false);
    }
  };

  const controlExtractionRun = async (run: DomainParsingRun, action: "pause_run" | "resume_run") => {
    if (!session || runControlBusy) return;
    setRunControlBusy(true);
    try {
      await controlDomainExtractionRun(run.id, action, session.access_token);
      const status = action === "pause_run" ? "paused" : "queued";
      const updatedRun = { ...run, status, updated_at: new Date().toISOString() };
      setActiveRun(updatedRun);
      setRuns((previous) => previous.map((item) => item.id === run.id ? updatedRun : item));
      void loadHistory(true);
    } catch (controlError) {
      setHistoryError(controlError instanceof Error ? controlError.message : "Could not update the directory extraction.");
    } finally {
      setRunControlBusy(false);
    }
  };

  const deleteRun = async (runId: string) => {
    setDeleting(runId);
    const { error: err } = await supabase.from("domain_parsing_runs").delete().eq("id", runId);
    setDeleting(null);
    if (err) {
      setHistoryError(err.message);
      return;
    }
    setRuns((prev) => prev.filter((r) => r.id !== runId));
    setResultsByRun((prev) => {
      const next = { ...prev };
      delete next[runId];
      return next;
    });
    delete resultsCacheRef.current[runId];
    delete resultsRevisionsRef.current[runId];
    setResultsRevisionByRun((prev) => {
      const next = { ...prev };
      delete next[runId];
      return next;
    });
    setActivitiesByRun((prev) => {
      const next = { ...prev };
      delete next[runId];
      return next;
    });
    setActivitiesRevisionByRun((prev) => {
      const next = { ...prev };
      delete next[runId];
      return next;
    });
    setSummaryFilter((current) => current?.runId === runId ? null : current);
    if (expandedRun === runId) setExpandedRun(null);
  };

  const handleFindDirectory = async () => {
    const sourceUrl = urlInputRef.current?.value.trim() || url.trim();
    const requestId = ++previewRequestIdRef.current;
    if (!sourceUrl) {
      setErrorAction("preview");
      setLoading(false);
      setDirectoryPreview(null);
      setPreviewProgress(null);
      setParseResult(null);
      setSelected(new Set());
      setError("Please enter a website domain.");
      setErrorCode("INVALID_URL");
      return;
    }
    setUrl(sourceUrl);
    setError(null);
    setErrorCode(null);
    setCrawlWarnings([]);
    setPreviewJobId(null);
    setPreviewJobUrl(sourceUrl);
    setPreviewProgress({ status: "queued", pages_processed: 0, listings_found: 0, pages_pending: 0 });
    setLoading(true);
    setLoadingAction("preview");
    setErrorAction("preview");
    setDirectoryPreview(null);
    setParseResult(null);
    setSelected(new Set());

    try {
      if (!session) throw new Error("Sign in to scan this website.");
      const data = await previewDomainDirectory(sourceUrl, session.access_token, "", (progress) => {
        if (requestId !== previewRequestIdRef.current) return false;
        setPreviewProgress(progress);
        return true;
      }, setPreviewJobId);
      if (requestId !== previewRequestIdRef.current) return;
      setError(null);
      setErrorCode(null);
      setCrawlWarnings(data.warnings ?? []);
      setDirectoryPreview(data);
      setPreviewProgress(null);
      setPreviewJobId(null);
      setPreviewJobUrl("");
    } catch (err) {
      if (requestId !== previewRequestIdRef.current) return;
      const message = err instanceof DomainParseRequestError && err.requestId
        ? `${err.message} (${err.code === "PARSER_GATEWAY_NO_FUNCTION_RESPONSE" ? "Client correlation ID" : "Request ID"}: ${err.requestId})`
        : err instanceof Error ? err.message : "Could not scan this website.";
      setError(message);
      setErrorCode(err instanceof DomainParseRequestError ? err.code : null);
      setPreviewProgress(null);
    } finally {
      if (requestId === previewRequestIdRef.current) setLoading(false);
    }
  };

  const invalidatePreviewRequest = () => {
    previewRequestIdRef.current += 1;
    if (loadingAction === "preview") setLoading(false);
    if (previewProgress?.status !== "paused") setPreviewProgress(null);
    setError(null);
    setErrorCode(null);
  };

  const handleExtractDirectory = async () => {
    if (!directoryPreview) return;
    setError(null);
    setErrorCode(null);
    setLoading(true);
    setLoadingAction("extract");
    setErrorAction("extract");

    try {
      if (!session) throw new Error("Sign in to extract this directory.");
      const data = await extractDomainDirectory(directoryPreview.preview_id, session.access_token);
      const queuedRun: DomainParsingRun = {
        id: data.run_id,
        user_id: session.user.id,
        source_url: data.source_url,
        source_type: data.source_type,
        status: "queued",
        total_domains: data.total_domains,
        total_listings: data.total_listings,
        pages_scanned: data.pages_scanned ?? directoryPreview.pages_scanned ?? 0,
        processed_listings: 0,
        current_page: null,
        current_item: null,
        intent: data.intent,
        started_at: null,
        completed_at: null,
        updated_at: new Date().toISOString(),
        error: null,
        created_at: new Date().toISOString(),
      };
      setActiveRun(queuedRun);
      setRuns((previous) => [queuedRun, ...previous.filter((run) => run.id !== queuedRun.id)]);
      const revision = domainRunRevision(queuedRun);
      storeRunResults(queuedRun.id, [], revision);
      setActivitiesByRun((previous) => ({ ...previous, [queuedRun.id]: [] }));
      setActivitiesRevisionByRun((previous) => ({ ...previous, [queuedRun.id]: revision }));
      setParseResult(null);
      setSelected(new Set());
      setDirectoryPreview(null);
      window.dispatchEvent(new Event("credits-updated"));
      void loadHistory(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to extract directory listings.");
      setErrorCode(err instanceof DomainParseRequestError ? err.code : null);
    } finally {
      setLoading(false);
    }
  };

  const toggleSelect = (domain: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(domain)) next.delete(domain);
      else next.add(domain);
      return next;
    });
  };

  const toggleAll = () => {
    if (!parseResult) return;
    const allDomains = new Set(parsedListings.flatMap((domain) => domain.domain ? [domain.domain] : []));
    if (selected.size === allDomains.size) {
      setSelected(new Set());
    } else {
      setSelected(allDomains);
    }
  };

  const sendSelected = () => {
    const domains = Array.from(selected);
    if (domains.length === 0) return;
    onSendToScraper(domains, parseResult?.intent);
  };

  const formatDate = (iso: string) => {
    return formatDateTime(iso);
  };

  const sourceTypeMeta = (type: string) => {
    switch (type) {
      case "exhibition":
        return { label: "Exhibition", icon: <Building2 size={14} />, color: "bg-primary-50 text-primary-700" };
      case "b2b":
        return { label: "B2B Marketplace", icon: <Store size={14} />, color: "bg-accent-50 text-accent-700" };
      case "registry":
        return { label: "Commercial Registry", icon: <Building2 size={14} />, color: "bg-primary-50 text-primary-700" };
      case "association":
        return { label: "Association", icon: <Building2 size={14} />, color: "bg-accent-50 text-accent-700" };
      case "directory":
        return { label: "Directory", icon: <Layers size={14} />, color: "bg-primary-50 text-primary-700" };
      case "general_list":
        return { label: "General List", icon: <Globe size={14} />, color: "bg-neutral-100 text-neutral-600" };
      default:
        return { label: "Generic", icon: <Globe size={14} />, color: "bg-neutral-100 text-neutral-600" };
    }
  };

  const parsedListingGroups = groupListingsBySourceAndCategory(parsedListings);
  const activeProgress = activeRun
    ? activeRun.status === "completed"
      ? 100
      : Math.min(100, Math.round(((activeRun.processed_listings ?? 0) / Math.max(activeRun.total_listings, 1)) * 100))
    : 0;
  const activeRunResults = activeRun ? resultsByRun[activeRun.id] ?? [] : [];
  const activeValidListings = activeRun
    ? normalizeRunListings(activeRun.source_url, activeRunResults).validDomains.length
    : 0;
  const activeUniqueDomains = activeRun ? getValidPrimaryDomains(activeRunResults, activeRun.source_url).length : 0;
  const activeDirectoryMetrics: ScrapeMetric[] = activeRun ? [
    {
      label: "Pages Scanned",
      value: Number(activeRun.pages_scanned ?? 0).toLocaleString(),
      tone: "neutral",
    },
    {
      label: "Valid Listings",
      value: activeValidListings.toLocaleString(),
      tone: "primary",
    },
    {
      label: "Unique Domains Found",
      value: activeUniqueDomains.toLocaleString(),
      detail: <>of {Number(activeRun.total_listings ?? 0).toLocaleString()} listings</>,
      tone: "neutral",
    },
    {
      label: "Credits Used",
      value: Number(activeRun.total_listings ?? 0).toLocaleString(),
      detail: "1 credit per directory listing",
      tone: "accent",
    },
  ] : [];

  return (
    <div className="domain-scraping-page w-full px-4 sm:px-6 lg:px-8 py-10 animate-fade-in">
      <div className="mb-8">
        <h1 className="text-3xl font-bold mb-2">Domain Scraping</h1>
        <p className="text-neutral-600">
          Enter any public website domain or deep URL. The scraper follows up to 10,000 accessible internal pages per scan and extracts external business and organization domains with available names and categories.
        </p>
      </div>

      <KeywordSearchPanel
        destination="domain-listing"
        onUseResult={(result) => {
          invalidatePreviewRequest();
          setUrl(result.link);
          setDirectoryPreview(null);
          setPreviewProgress(null);
          setParseResult(null);
          setSelected(new Set());
        }}
      />

      {/* URL Input */}
      <div className="bg-white rounded-2xl border border-neutral-200 p-6 mb-6">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <label className="text-sm font-medium text-neutral-700">Any website domain or deep URL</label>
          <button onClick={() => setWebsiteHistoryOpen((open) => !open)} className="inline-flex items-center gap-2 px-3 py-1.5 border border-neutral-200 bg-white rounded-lg text-xs font-medium">
            <Inbox size={14} />{websiteHistoryOpen ? "Hide Domain scraper history" : "Domain scraper history"}
          </button>
        </div>
        <div className="flex flex-col sm:flex-row gap-3">
          <div className="flex-1 relative">
            <Link2 size={18} className="absolute left-3 top-1/2 -translate-y-1/2 text-neutral-400" />
            <input
              ref={urlInputRef}
              name="url"
              autoComplete="url"
              type="text"
              value={url}
              disabled={loading || previewProgress?.status === "paused"}
              onChange={(e) => {
                invalidatePreviewRequest();
                setUrl(e.target.value);
                setDirectoryPreview(null);
                setParseResult(null);
                setSelected(new Set());
              }}
              onKeyDown={(e) => e.key === "Enter" && !loading && handleFindDirectory()}
              placeholder="example.com/us/businesses or full URL"
              className="w-full pl-10 pr-4 py-3 rounded-lg border border-neutral-200 focus:border-primary-500 focus:ring-2 focus:ring-primary-100 outline-none transition-all font-mono text-sm"
            />
          </div>
          <button
            onClick={handleFindDirectory}
            disabled={loading || previewProgress?.status === "paused"}
            className="flex items-center justify-center gap-2 bg-primary-600 hover:bg-primary-700 disabled:opacity-60 text-white font-medium px-6 py-3 rounded-lg transition-colors"
          >
            <Globe size={18} />
            {loading && loadingAction === "preview" ? "Scanning website..." : "Scan website"}
          </button>
          {loading && loadingAction === "preview" && <button
            type="button"
            onClick={() => void stopPreview()}
            disabled={!previewJobId || previewControlBusy}
            className="inline-flex items-center justify-center gap-2 rounded-lg border border-red-200 bg-white px-4 py-3 text-sm font-medium text-red-700 disabled:opacity-50"
          >
            <Pause size={16} />{previewControlBusy ? "Stopping..." : "Stop"}
          </button>}
        </div>
      </div>
      {loading && (
        <BrandedDirectoryPreloader
          sourceUrl={url}
          action={loadingAction}
          progress={previewProgress}
          preview={directoryPreview}
        />
      )}
      {!loading && previewProgress?.status === "paused" && (
        <section className="mb-6 rounded-xl border border-amber-200 bg-amber-50 p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="font-semibold text-amber-900">Directory scan stopped</p>
              <p className="mt-1 text-sm text-amber-800">
                No more pages are being scanned. {previewProgress.pages_processed.toLocaleString()} pages scanned · {previewProgress.listings_found.toLocaleString()} listings found · {previewProgress.pages_pending.toLocaleString()} pages remain queued.
              </p>
              <p className="mt-1 break-all text-xs text-amber-800">{previewJobUrl || url}</p>
            </div>
            <button type="button" onClick={() => void continuePreview()} disabled={previewControlBusy} className="inline-flex items-center gap-2 rounded-lg bg-primary-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
              <Play size={15} />{previewControlBusy ? "Continuing..." : "Continue scan"}
            </button>
          </div>
        </section>
      )}

      {websiteHistoryOpen && <div id="website-scrape-history" className="mb-6"><HistoryView sourceType="website" title="Domain scraper history" onSendCampaign={onSendCampaign} /></div>}

      {error && (errorAction === "extract" || !directoryPreview) && (() => {
        const scanStopped = errorAction === "preview" && /this directory scan can no longer be continued/i.test(error);
        return (
          <div className={`flex items-start justify-between gap-3 rounded-xl px-4 py-3 mb-6 animate-slide-in ${
            scanStopped ? "border border-green-200 bg-green-50" : "border border-red-200 bg-red-50"
          }`}>
            {scanStopped
              ? <CheckCircle2 size={20} className="mt-0.5 shrink-0 text-green-700" />
              : <AlertCircle size={20} className="mt-0.5 shrink-0 text-red-600" />}
            <div className="min-w-0 flex-1">
              <p className={`text-sm font-medium ${scanStopped ? "text-green-800" : "text-red-800"}`}>
                {scanStopped ? "Directory scan stopped" : domainScanErrorHeading(errorAction, errorCode)}
              </p>
              <p className={`mt-0.5 text-sm ${scanStopped ? "text-green-700" : "text-red-700"}`}>
                {scanStopped
                  ? "This scan is no longer running and cannot be resumed. Start a new scan to try again."
                  : error}
              </p>
            </div>
            {errorAction === "preview" && url.trim() && <button
              type="button"
              onClick={() => void handleFindDirectory()}
              disabled={loading}
              className={`shrink-0 rounded-lg border bg-white px-3 py-2 text-sm font-medium disabled:opacity-50 ${
                scanStopped ? "border-green-300 text-green-800 hover:bg-green-100" : "border-red-300 text-red-800 hover:bg-red-100"
              }`}
            >{scanStopped ? "Start new scan" : "Retry scan"}</button>}
          </div>
        );
      })()}

      {directoryPreview && !loading && (
        <section className="mb-6 border border-primary-200 bg-white rounded-xl p-5 animate-fade-in">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <p className="text-sm font-semibold text-neutral-800">Business listing source found</p>
              <p className="mt-1 text-2xl font-bold text-primary-700">{directoryPreview.total_listings.toLocaleString()} listings</p>
              <p className="mt-1 text-sm text-neutral-600">{Number(directoryPreview.pages_scanned ?? 0).toLocaleString()} pages scanned</p>
              <p className="mt-2 break-all text-sm text-neutral-600">{directoryPreview.directory_url}</p>
              {directoryPreview.intent && <p className="mt-2 text-sm text-neutral-600">Detected topic: <span className="font-medium">{directoryPreview.intent}</span></p>}
              {crawlWarnings.length > 0 && <div role="status" className="mt-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
                <p className="font-medium">Some pages were unavailable</p>
                <ul className="mt-1 list-disc pl-5">{crawlWarnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
              </div>}
              <p className="mt-1 text-xs text-neutral-500">Extraction uses {directoryPreview.total_listings.toLocaleString()} credits, 1 per listing. Confirm to charge credits and save this extraction to history; the preview expires after two hours.</p>
            </div>
            <div className="flex shrink-0 gap-2">
              <button onClick={() => { setDirectoryPreview(null); setPreviewProgress(null); setError(null); }} className="px-3 py-2 border border-neutral-200 bg-white rounded-lg text-sm font-medium">Cancel</button>
              <button onClick={() => void handleExtractDirectory()} disabled={loading} className="inline-flex items-center gap-2 px-4 py-2 bg-primary-600 text-white rounded-lg text-sm font-medium disabled:opacity-60">
                <Globe size={15} />Extract listings
              </button>
            </div>
          </div>
        </section>
      )}

      {activeRun && activeRun.status !== "completed" && activeRun.status !== "complete" && (
        <section aria-label="Active directory extraction" className="domain-extraction-dashboard mb-6 overflow-hidden rounded-2xl border border-primary-200 bg-white shadow-sm">
          <div className="border-b border-neutral-100 bg-white px-5 py-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="font-semibold text-neutral-900">Extraction dashboard</h2>
                <p className="mt-1 break-all text-xs text-neutral-500">{activeRun.source_url}</p>
              </div>
              <span className={`rounded-full px-3 py-1 text-xs font-semibold uppercase ${
                activeRun.status === "completed" ? "bg-accent-100 text-accent-800"
                  : activeRun.status === "failed" ? "bg-red-100 text-red-700"
                    : activeRun.status === "paused" ? "bg-amber-100 text-amber-800"
                      : "bg-primary-100 text-primary-800"
              }`}>{statusLabel(activeRun.status)}</span>
              {(activeRun.status === "queued" || activeRun.status === "running" || activeRun.status === "paused") && (
                <button
                  type="button"
                  onClick={() => void controlExtractionRun(activeRun, activeRun.status === "paused" ? "resume_run" : "pause_run")}
                  disabled={runControlBusy}
                  className={`inline-flex items-center gap-2 rounded-lg border px-3 py-2 text-sm font-medium disabled:opacity-50 ${
                    activeRun.status === "paused" ? "border-primary-200 bg-primary-600 text-white" : "border-amber-200 bg-white text-amber-800"
                  }`}
                >
                  {activeRun.status === "paused" ? <Play size={15} /> : <Pause size={15} />}
                  {runControlBusy ? "Updating..." : activeRun.status === "paused" ? "Continue extraction" : "Stop extraction"}
                </button>
              )}
            </div>
          </div>
          <div className="px-5 py-4">
            <div className="mb-5">
              <ScrapeMetricGrid metrics={activeDirectoryMetrics} label="Directory extraction metrics" />
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div><p className="text-xs text-neutral-500">Started</p><p className="mt-1 text-sm font-medium">{formatDate(activeRun.started_at ?? activeRun.created_at)}</p></div>
              <div><p className="text-xs text-neutral-500">Last updated</p><p className="mt-1 text-sm font-medium">{formatDate(activeRun.updated_at ?? activeRun.created_at)}</p></div>
            </div>
            <div className="mt-4">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs font-medium text-neutral-600">
                <span>{activeProgress}% complete</span>
                <span>Credits charged: {activeRun.total_listings.toLocaleString()} / {activeRun.total_listings.toLocaleString()}</span>
              </div>
              <div className="h-2 overflow-hidden rounded-full border border-neutral-200 bg-white" role="progressbar" aria-label="Directory extraction progress" aria-valuenow={activeProgress} aria-valuemin={0} aria-valuemax={100}>
                <div className="h-full rounded-full bg-primary-600 transition-all" style={{ width: `${activeProgress}%` }} />
              </div>
            </div>
            {(activeRun.current_page || activeRun.current_item) && (
              <p className="mt-3 text-sm text-neutral-600">
                {activeRun.current_page ? `Page ${activeRun.current_page}` : "Processing"}
                {activeRun.current_item ? ` · ${activeRun.current_item}` : ""}
              </p>
            )}
            {activeRun.error && <p role="alert" className="mt-3 text-sm text-red-700">{activeRun.error}</p>}
            <div className="mt-5 border-t border-neutral-100 pt-4">
              <h3 className="text-sm font-semibold text-neutral-800">Activity log</h3>
              {(activitiesByRun[activeRun.id] ?? []).length === 0 ? (
                <p className="mt-2 text-xs text-neutral-500">{activeRun.status === "queued" ? "Waiting for a background worker..." : "Activity will appear as entries are saved."}</p>
              ) : (
                <ol className="mt-2 max-h-64 space-y-2 overflow-y-auto rounded-lg border border-neutral-200 bg-white p-3">
                  {[...(activitiesByRun[activeRun.id] ?? [])]
                    .filter((activity) => activity.event_type !== "href_traversed")
                    .reverse()
                    .slice(0, 20)
                    .map((activity) => {
                      const result = activity.event_type === "listing_extracted"
                        ? (resultsByRun[activeRun.id] ?? []).find((item) => item.ordinal === activity.entry_ordinal)
                        : undefined;
                      const activityDomain = normalizePrimaryDomain(result?.domain, activeRun.source_url);
                      const message = activity.event_type === "listing_extracted" && result
                        ? `${cleanCompanyText(result.business_name || result.name, "Company")} · ${activityDomain ?? "No official domain"} · ${listingCategory(result.category)}`
                        : activity.message;
                      return (
                    <li key={activity.id} className="flex gap-3 text-xs">
                      <time className="shrink-0 text-neutral-400">{formatDate(activity.created_at)}</time>
                      <span className="min-w-0 flex-1 text-neutral-700">{message}</span>
                    </li>
                      );
                    })}
                </ol>
              )}
            </div>
          </div>
        </section>
      )}

      {/* Parse Results */}
      {parseResult && !loading && (
        <div className="space-y-4 animate-fade-in">
          <div className="flex items-center justify-between bg-white rounded-2xl border border-neutral-200 px-6 py-4 flex-wrap gap-3">
            <div className="flex items-center gap-6">
              <div>
                <div className="text-3xl font-bold text-primary-600">{parsedListings.length}</div>
                <div className="text-xs font-semibold text-neutral-600 uppercase tracking-wide">Total Valid Business Domains</div>
                <div className="mt-1 text-xs text-neutral-500">{parseResult.total_listings} listings captured</div>
              </div>
              <div className="h-10 w-px bg-neutral-200" />
              <div className={`flex items-center gap-1.5 text-sm font-medium px-3 py-1.5 rounded-full ${sourceTypeMeta(parseResult.source_type).color}`}>
                {sourceTypeMeta(parseResult.source_type).icon}
                {sourceTypeMeta(parseResult.source_type).label}
              </div>
            </div>
            <div className="flex items-center gap-3">
              <button
                onClick={toggleAll}
                className="flex items-center gap-1.5 text-sm font-medium text-neutral-600 hover:text-neutral-900 transition-colors"
              >
                {selected.size === new Set(parsedListings.flatMap((domain) => domain.domain ? [domain.domain] : [])).size ? (
                  <CheckSquare size={16} className="text-primary-600" />
                ) : (
                  <Square size={16} />
                )}
                {selected.size}/{new Set(parsedListings.flatMap((domain) => domain.domain ? [domain.domain] : [])).size} selected
              </button>
              <button
                onClick={sendSelected}
                disabled={selected.size === 0}
                className="flex items-center gap-2 bg-primary-600 hover:bg-primary-700 disabled:opacity-50 text-white font-medium px-4 py-2 rounded-lg transition-colors text-sm"
              >
                <Mail size={15} />
                Send to email scraper
                <ArrowRight size={15} />
              </button>
            </div>
          </div>

          <h2 className="pt-2 text-lg font-semibold text-neutral-800">Valid Business Domains</h2>
          {parsedListingGroups.map((group) => {
            return (
              <div key={`${group.sourceUrl}-${group.category}`} className="bg-white rounded-2xl border border-neutral-200 overflow-hidden">
                <div className="flex items-center gap-2 px-5 py-3 bg-white border-b border-neutral-100">
                  <Tag size={15} className="text-primary-600" />
                  <span className="font-semibold text-sm text-neutral-700">{group.category}</span>
                  <span className="text-xs text-neutral-400">({group.listings.length})</span>
                  {group.sourceUrl && <a href={group.sourceUrl} target="_blank" rel="noreferrer" className="ml-auto min-w-0 truncate text-xs text-neutral-500 hover:text-primary-700">{group.sourceUrl}</a>}
                </div>
                <div className="divide-y divide-neutral-50">
                  {group.listings.map((d: ParsedDomain) => (
                    <div key={`${d.directory_href ?? ""}-${(d.directory_hrefs ?? []).join("|")}-${d.source_page_number}-${d.business_name}`} className="flex items-center gap-3 bg-white px-5 py-3 transition-colors">
                      <button
                        onClick={() => d.domain && toggleSelect(d.domain)}
                        disabled={!d.domain}
                        className="shrink-0 text-neutral-400 hover:text-primary-600 transition-colors disabled:cursor-not-allowed disabled:opacity-40"
                        aria-label="Toggle selection"
                      >
                        {d.domain && selected.has(d.domain) ? (
                          <CheckSquare size={18} className="text-primary-600" />
                        ) : (
                          <Square size={18} />
                        )}
                      </button>
                      <Globe size={16} className="text-neutral-400 shrink-0" />
                      <div className="min-w-0 flex-1">
                        <span className="block text-[10px] font-semibold uppercase text-neutral-500">Company / Business Name</span>
                        <span className="block truncate text-sm font-medium text-neutral-800">{cleanCompanyText(d.business_name || d.name, "Unnamed business")}</span>
                        <span className="mt-1 block text-[10px] font-semibold uppercase text-neutral-500">Primary Domain</span>
                        <span className="block truncate font-mono text-xs text-neutral-700">{d.domain}</span>
                        <span className="mt-1 block text-[10px] font-semibold uppercase text-neutral-500">Category / Industry</span>
                        <span className="block text-xs font-medium text-primary-700">{listingCategory(d.category)}</span>
                        {cleanCompanyText(d.service_summary) && <span className="mt-1 block text-xs text-neutral-500 line-clamp-2">{cleanCompanyText(d.service_summary)}</span>}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Domain History */}
      <div className="mt-12">
        <div className="flex items-center justify-between mb-5">
          <div className="flex items-center gap-2">
            <Layers size={20} className="text-neutral-700" />
            <h2 className="text-xl font-bold">Domain History</h2>
          </div>
        </div>

        {historyError && (
          <p role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
            Domain history could not be updated: {historyError}
          </p>
        )}
        {historyCacheError && (
          <p role="alert" className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
            {historyCacheError}
          </p>
        )}

        {!historyDataReady && runs.length === 0 && historyLoading && (
          <p role="status" className="mb-4 text-sm text-neutral-500">Restoring your saved domain history...</p>
        )}

        {!historyLoading && historyDataReady && !historyError && runs.length === 0 && (
          <div className="bg-white rounded-2xl border border-neutral-200 p-10 text-center">
            <Inbox size={36} className="text-neutral-300 mx-auto mb-3" />
            <p className="text-neutral-500 text-sm">No domain parsing history yet. Parse a URL above to get started.</p>
          </div>
        )}

        {runs.length > 0 && historyDataReady && (
          <div className="space-y-3">
            {runs.map((run, runIndex) => {
              const revision = domainRunRevision(run);
              const results = resultsRevisionByRun[run.id] === revision ? resultsByRun[run.id] : undefined;
              const runActivities = activitiesRevisionByRun[run.id] === revision ? activitiesByRun[run.id] : undefined;
              const normalizedListings = results ? normalizeRunListings(run.source_url, results) : null;
              const allListings = normalizedListings?.allListings ?? [];
              const validDomains = normalizedListings?.validDomains ?? [];
              const noOfficialDomainListings = normalizedListings?.noOfficialDomainListings ?? [];
              const validDomainValues = validDomains.flatMap((listing) =>
                listing.officialDomain ? [listing.officialDomain] : [],
              );
              const isCompleted = run.status === "completed" || run.status === "complete";
              const processedListings = isCompleted
                ? allListings.length
                : Number(run.processed_listings ?? results?.length ?? 0);
              const uniqueDomainCount = new Set(validDomainValues).size;
              const pagesScanned = Math.max(
                Number(run.pages_scanned ?? 0),
                ...allListings.map(({ result }) => Number(result.source_page_number ?? 0)),
              );
              const scannedUrls = Array.from(new Set([
                ...(run.scanned_urls ?? []),
                ...allListings.flatMap(({ result }) => result.source_page_url ? [result.source_page_url] : []),
              ]));
              const activeSummaryKind = summaryFilter?.runId === run.id
                ? summaryFilter.kind
                : isCompleted ? "none" : "all";
              const visibleResults = activeSummaryKind === "valid"
                ? validDomains
                : activeSummaryKind === "no-domain"
                  ? noOfficialDomainListings
                  : activeSummaryKind === "none" ? [] : allListings;
              const groupedVisibleResults = groupListingsBySourceAndCategory(
                visibleResults.map((listing) => listing.result),
                run.source_url,
              );
              const creditsConsumed = Number(run.total_listings ?? 0);
              const isOpen = expandedRun === run.id;
              const meta = sourceTypeMeta(run.source_type);
              return (
                <div key={run.id} className="bg-white rounded-2xl border border-neutral-200 overflow-hidden">
                  <div className="flex flex-col gap-4 px-4 py-4 sm:flex-row sm:items-center sm:px-5">
                    <button
                      onClick={() => toggleRun(run.id)}
                      aria-expanded={isOpen}
                      className="flex min-w-0 items-start gap-3 text-left sm:flex-1 sm:items-center"
                    >
                      {isOpen ? (
                        <ChevronDown size={18} className="text-neutral-400 shrink-0" />
                      ) : (
                        <ChevronRight size={18} className="text-neutral-400 shrink-0" />
                      )}
                      <div className={`w-10 h-10 rounded-lg flex items-center justify-center shrink-0 ${meta.color}`}>
                        {meta.icon}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                          <span className="font-semibold text-neutral-900">Scraped Domain</span>
                          <span className="rounded-full border border-neutral-200 bg-neutral-50 px-2 py-0.5 text-xs font-semibold text-neutral-600">
                            Batch {String(runIndex + 1).padStart(2, "0")}
                          </span>
                          <span className="rounded-full border border-neutral-200 bg-white px-2 py-0.5 text-xs font-medium text-neutral-600">
                            {run.total_listings > 1 ? "Multi-domain run" : "Single-domain run"}
                          </span>
                          <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${meta.color}`}>
                            {meta.label}
                          </span>
                          {!isCompleted && <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${
                            run.status === "completed" ? "bg-accent-50 text-accent-700"
                              : run.status === "failed" ? "bg-red-50 text-red-700"
                                : "bg-primary-50 text-primary-700"
                          }`}>{statusLabel(run.status)}</span>}
                        </div>
                        <div className="mt-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-neutral-500 sm:mt-1">
                          <Calendar size={12} />
                          <time dateTime={run.created_at}>{formatDate(run.created_at)}</time>
                          <span className="min-w-0 break-all font-medium">Source URL: {run.source_url}</span>
                          {!isCompleted && processedListings > 0 && <span>· {processedListings.toLocaleString()}/{creditsConsumed.toLocaleString()} processed</span>}
                        </div>
                      </div>
                    </button>
                    <div className="flex min-w-0 flex-col gap-3 sm:w-auto sm:shrink-0 sm:flex-row sm:items-center sm:gap-4">
                      <div className="grid grid-cols-2 gap-x-3 gap-y-1 sm:block sm:text-right">
                        <div className="text-sm font-semibold text-neutral-800">{uniqueDomainCount.toLocaleString()} validated domains</div>
                        <div className="text-xs text-neutral-400">{isCompleted ? `${processedListings.toLocaleString()} processed` : `${creditsConsumed.toLocaleString()} listings`}</div>
                      </div>
                      {isCompleted && <div
                        aria-label={`${creditsConsumed.toLocaleString()} credits consumed`}
                        className="min-w-[136px]"
                      >
                        <p className="text-[11px] font-semibold uppercase tracking-wide text-accent-700">Credits Consumed</p>
                        <p className="mt-1 text-xl font-bold leading-none text-green-700">{creditsConsumed.toLocaleString()}</p>
                      </div>}
                      <div className="flex items-center gap-2">
                        {isCompleted && <button
                          onClick={() => openEmailScraperHandoff(run, validDomainValues)}
                          className="inline-flex min-h-10 min-w-0 flex-1 items-center justify-center gap-2 whitespace-nowrap rounded-lg bg-primary-600 px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-primary-700 sm:flex-none"
                        >
                          <Mail size={14} />Send to Email Scraper
                        </button>}
                        <button
                          onClick={() => deleteRun(run.id)}
                          disabled={deleting === run.id}
                          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg p-2 text-neutral-400 transition-colors hover:bg-red-50 hover:text-red-600 disabled:opacity-50"
                          aria-label="Delete run"
                          title="Delete extraction"
                        >
                          {deleting === run.id ? (
                            <Loader2 size={16} className="animate-spin" />
                          ) : (
                            <Trash2 size={16} />
                          )}
                        </button>
                      </div>
                    </div>
                  </div>

                  {isOpen && (
                    <div className="border-t border-neutral-100 px-5 py-4 animate-slide-in">
                        <section aria-label="Extraction summary" className={`mb-5 grid gap-3 ${isCompleted ? "grid-cols-1" : "sm:grid-cols-2 xl:grid-cols-4"}`}>
                          {isCompleted ? (
                            <div className="overflow-hidden rounded-xl border border-neutral-200 bg-white">
                              <div className="border-b border-neutral-100 px-4 py-3 text-xs font-semibold uppercase tracking-wide text-neutral-600">
                                Listings Processed &amp; Valid Domains
                              </div>
                              <div className="grid grid-cols-2">
                                <button
                                  type="button"
                                  onClick={() => setSummaryFilter({ runId: run.id, kind: "all" })}
                                  aria-label={`View all ${processedListings} processed listings`}
                                  aria-pressed={activeSummaryKind === "all"}
                                  className={`p-4 text-left transition-colors hover:bg-primary-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary-500 ${activeSummaryKind === "all" ? "bg-primary-50" : ""}`}
                                >
                                  <span className="flex items-center justify-between gap-2 text-xs font-semibold uppercase tracking-wide text-neutral-600">
                                    Listings Processed <ChevronRight size={14} />
                                  </span>
                                  <span className="mt-1 block text-2xl font-bold text-neutral-800">{processedListings.toLocaleString()}</span>
                                  <span className="mt-1 block text-xs text-neutral-500">
                                    {activeSummaryKind === "all" ? "Listing details shown below" : "Tap to view all listings"}
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setSummaryFilter({ runId: run.id, kind: "valid" })}
                                  aria-label={`View ${uniqueDomainCount} valid domains`}
                                  aria-pressed={activeSummaryKind === "valid"}
                                  className={`border-l border-neutral-200 p-4 text-left transition-colors hover:bg-primary-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary-500 ${activeSummaryKind === "valid" ? "bg-primary-50" : ""}`}
                                >
                                  <span className="flex items-center justify-between gap-2 text-xs font-semibold uppercase tracking-wide text-primary-700">
                                    Valid Domains <ChevronRight size={14} />
                                  </span>
                                  <span className="mt-1 block text-2xl font-bold text-primary-700">{uniqueDomainCount.toLocaleString()}</span>
                                  <span className="mt-1 block text-xs text-neutral-500">
                                    {activeSummaryKind === "valid" ? "Valid listing details shown below" : "Tap to view valid listings"}
                                  </span>
                                </button>
                              </div>
                            </div>
                          ) : (
                            <>
                              <div className="grid grid-cols-2 overflow-hidden rounded-xl border border-neutral-200 bg-white">
                                <div className="p-4">
                                  <p className="text-xs font-semibold uppercase tracking-wide text-neutral-600">Pages Scanned</p>
                                  <p className="mt-1 text-2xl font-bold text-neutral-800">{pagesScanned.toLocaleString()}</p>
                                  <p className="mt-1 text-xs text-neutral-500">Static metric</p>
                                </div>
                                <button
                                  type="button"
                                  onClick={() => setSummaryFilter({ runId: run.id, kind: "all" })}
                                  className={`border-l border-neutral-200 p-4 text-left transition-colors hover:bg-neutral-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary-500 ${summaryFilter?.runId === run.id && summaryFilter.kind === "all" ? "bg-neutral-50" : ""}`}
                                >
                                  <span className="flex items-center justify-between gap-2 text-xs font-semibold uppercase tracking-wide text-neutral-600">
                                    Listings Processed <ChevronRight size={14} />
                                  </span>
                                  <span className="mt-1 block text-2xl font-bold text-neutral-800">{processedListings.toLocaleString()}</span>
                                  <span className="mt-1 block text-xs text-neutral-500">of {Number(run.total_listings ?? 0).toLocaleString()} · View listings</span>
                                </button>
                              </div>
                              <button
                                type="button"
                                onClick={() => setSummaryFilter({ runId: run.id, kind: "valid" })}
                                className={`rounded-xl border p-4 text-left transition-colors hover:bg-primary-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary-500 ${summaryFilter?.runId === run.id && summaryFilter.kind === "valid" ? "border-primary-400 bg-primary-50" : "border-primary-200 bg-white"}`}
                              >
                                <span className="flex items-center justify-between gap-2 text-xs font-semibold uppercase tracking-wide text-primary-700">
                                  Valid Domains <ChevronRight size={14} />
                                </span>
                                <span className="mt-1 block text-2xl font-bold text-primary-700">{uniqueDomainCount.toLocaleString()}</span>
                                <span className="mt-1 block text-xs text-neutral-500">View matching listings</span>
                              </button>
                              <div className="rounded-xl border border-neutral-200 bg-white p-4">
                                <p className="text-xs font-semibold uppercase tracking-wide text-neutral-600">Credits Used</p>
                                <p className="mt-1 text-2xl font-bold text-neutral-800">{creditsConsumed.toLocaleString()}</p>
                              </div>
                              <div className="rounded-xl border border-neutral-200 bg-white p-4">
                                <p className="text-xs font-semibold uppercase tracking-wide text-neutral-600">Status</p>
                                <p className="mt-1 text-2xl font-bold text-neutral-800">{statusLabel(run.status)}</p>
                              </div>
                            </>
                          )}
                        </section>
                        {!isCompleted && <section className="mb-5 rounded-xl border border-neutral-200 bg-white">
                          <button
                            type="button"
                            onClick={() => setExpandedScannedUrlsRun((current) => current === run.id ? null : run.id)}
                            aria-expanded={expandedScannedUrlsRun === run.id}
                            className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left"
                          >
                            <span className="min-w-0">
                              <span className="block text-sm font-semibold text-neutral-800">Scanned page URLs</span>
                              <span className="block text-xs text-neutral-500">{scannedUrls.length.toLocaleString()} recorded</span>
                            </span>
                            {expandedScannedUrlsRun === run.id ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                          </button>
                          {expandedScannedUrlsRun === run.id && (
                            <div className="max-h-52 overflow-y-auto border-t border-neutral-100 px-4 py-3">
                              {scannedUrls.length ? (
                                <ol className="space-y-2">
                                  {scannedUrls.map((url) => (
                                    <li key={url} className="break-all text-xs">
                                      <a href={url} target="_blank" rel="noreferrer" className="text-primary-700 underline decoration-primary-200 underline-offset-2 hover:text-primary-800">{url}</a>
                                    </li>
                                  ))}
                                </ol>
                              ) : <p className="text-xs text-neutral-500">No scanned page URLs were recorded for this run.</p>}
                            </div>
                          )}
                        </section>}
                        {(run.status === "queued" || run.status === "running" || run.status === "paused") && (
                          <div className="mb-5 flex justify-end">
                            <button
                              type="button"
                              onClick={() => void controlExtractionRun(run, run.status === "paused" ? "resume_run" : "pause_run")}
                              disabled={runControlBusy}
                              className={`inline-flex items-center gap-2 rounded-lg border px-3 py-2 text-sm font-medium disabled:opacity-50 ${
                                run.status === "paused" ? "border-primary-200 bg-primary-600 text-white" : "border-amber-200 bg-white text-amber-800"
                              }`}
                            >
                              {run.status === "paused" ? <Play size={15} /> : <Pause size={15} />}
                              {runControlBusy ? "Updating..." : run.status === "paused" ? "Continue extraction" : "Stop extraction"}
                            </button>
                          </div>
                        )}
                      {activeSummaryKind === "none" ? null : !results && !isCompleted ? (
                        <NetvantagePreloader statusText="Loading extracted domains..." />
                      ) : results && visibleResults.length === 0 ? (
                        <p className="text-sm text-neutral-500 py-3">No domains found in this run.</p>
                      ) : results ? <section aria-live="polite">
                        <h3 className="mb-3 text-sm font-semibold text-neutral-800">
                          {activeSummaryKind === "all"
                            ? `All listings (${visibleResults.length.toLocaleString()})`
                            : activeSummaryKind === "valid"
                              ? `Valid business domains (${visibleResults.length.toLocaleString()})`
                              : `Listings without an official business domain (${visibleResults.length.toLocaleString()})`}
                        </h3>
                        {groupedVisibleResults.map((group) => <div key={`${run.id}-${group.sourceUrl}-${group.category}`} className="mb-4 overflow-hidden rounded-xl border border-neutral-200">
                          <header className="flex flex-wrap items-center gap-2 border-b border-neutral-200 bg-white px-4 py-3">
                            <Tag size={14} className="text-primary-600" />
                            <span className="text-sm font-semibold text-neutral-700">{group.category}</span>
                            <span className="text-xs text-neutral-400">({group.listings.length})</span>
                            {group.sourceUrl && <a href={group.sourceUrl} target="_blank" rel="noreferrer" className="ml-auto min-w-0 truncate text-xs text-neutral-500 hover:text-primary-700">{group.sourceUrl}</a>}
                          </header>
                          <div className="space-y-3 p-3">
                            {Array.from({ length: Math.ceil(group.listings.length / 2) }, (_, pairIndex) => {
                              const pair = group.listings.slice(pairIndex * 2, pairIndex * 2 + 2);
                              return (
                                <div key={`${group.sourceUrl}-${group.category}-pair-${pairIndex}`} className="grid gap-3 rounded-xl border border-neutral-200 bg-neutral-50 p-2 sm:grid-cols-2">
                                  {pair.map((result) => {
                                    const officialDomain = normalizePrimaryDomain(result.domain, run.source_url);
                                    const listingKey = `${run.id}:${result.id}`;
                                    const isListingExpanded = expandedListingKey === listingKey;
                                    return (
                                      <div key={result.id} className="overflow-hidden rounded-lg border border-neutral-200 bg-white">
                                        <button
                                          type="button"
                                          aria-expanded={isListingExpanded}
                                          onClick={() => setExpandedListingKey((current) => current === listingKey ? null : listingKey)}
                                          className="w-full p-3 text-left transition-colors hover:bg-neutral-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary-500"
                                        >
                                          <span className="flex items-start justify-between gap-2">
                                            <span className="min-w-0">
                                              <span className="block truncate text-sm font-semibold text-neutral-800">{cleanCompanyText(result.business_name || result.name, "Unnamed business")}</span>
                                              <span className={`mt-1 block break-all font-mono text-xs ${officialDomain ? "text-neutral-700" : "text-amber-700"}`}>{officialDomain ?? "No official domain found"}</span>
                                            </span>
                                            <span className="flex shrink-0 items-center gap-1 text-[10px] font-semibold uppercase text-primary-700">
                                              {isListingExpanded ? "Hide" : "Details"}
                                              {isListingExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                                            </span>
                                          </span>
                                          <span className="mt-2 flex flex-wrap items-center gap-2 text-xs text-neutral-500">
                                            <span>{listingCategory(result.category)}</span>
                                            <span>Page {Number(result.source_page_number ?? 0).toLocaleString()}</span>
                                            <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${officialDomain ? "bg-accent-50 text-accent-700" : "bg-amber-50 text-amber-800"}`}>
                                              {officialDomain ? "VALID" : "NO DOMAIN"}
                                            </span>
                                          </span>
                                        </button>
                                        {isListingExpanded && (
                                          <div className="space-y-2 border-t border-neutral-100 px-3 py-3 text-xs">
                                            {cleanCompanyText(result.service_summary) && <p className="text-neutral-600">{cleanCompanyText(result.service_summary)}</p>}
                                            {result.domain && !officialDomain && <p className="break-all text-amber-700">Excluded value: {result.domain}</p>}
                                            {result.source_page_url && <p><a href={result.source_page_url} target="_blank" rel="noreferrer" className="break-all text-primary-700 underline underline-offset-2">Scanned page: {result.source_page_url}</a></p>}
                                            {(result.directory_hrefs ?? []).map((href) => (
                                              <p key={href}><a href={href} target="_blank" rel="noreferrer" className="break-all text-primary-700 underline underline-offset-2">Directory link: {href}</a></p>
                                            ))}
                                            {(result.intermediate_hrefs ?? []).map((href) => (
                                              <p key={href}><a href={href} target="_blank" rel="noreferrer" className="break-all text-primary-700 underline underline-offset-2">Reference link: {href}</a></p>
                                            ))}
                                          </div>
                                        )}
                                      </div>
                                    );
                                  })}
                                </div>
                              );
                            })}
                          </div>
                        </div>)}
                      </section> : null}
                      <div className="mt-5 border-t border-neutral-100 pt-4">
                        <h3 className="text-sm font-semibold text-neutral-800">Transaction log</h3>
                        {!runActivities ? (
                          <NetvantagePreloader statusText="Loading domain scrape activity..." />
                        ) : runActivities.length === 0 ? (
                          <p className="mt-2 text-xs text-neutral-500">No activity was recorded for this run.</p>
                        ) : (
                          <ol className="mt-2 max-h-72 space-y-2 overflow-y-auto">
                            {[...runActivities]
                              .filter((activity) => activity.event_type !== "href_traversed")
                              .reverse()
                              .map((activity) => {
                                const result = activity.event_type === "listing_extracted"
                                  ? (results ?? []).find((item) => item.ordinal === activity.entry_ordinal)
                                  : undefined;
                                const activityDomain = normalizePrimaryDomain(result?.domain, run.source_url);
                                const message = activity.event_type === "listing_extracted" && result
                                  ? `${cleanCompanyText(result.business_name || result.name, "Company")} · ${activityDomain ?? "No official domain"} · ${listingCategory(result.category)}`
                                  : activity.message;
                                return (
                              <li key={activity.id} className="flex gap-3 text-xs">
                                <time className="shrink-0 text-neutral-400">{formatDate(activity.created_at)}</time>
                                <span className="min-w-0 flex-1 text-neutral-700">{message}</span>
                              </li>
                                );
                              })}
                          </ol>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
      {handoff && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-neutral-950/50 px-4 py-6" onClick={() => !handoff.loading && setHandoff(null)}>
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="domain-handoff-title"
            className="flex max-h-[90vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-neutral-200 bg-white p-5 shadow-2xl sm:p-6"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="mb-4 flex h-11 w-11 items-center justify-center rounded-xl bg-primary-50 text-primary-700"><Mail size={21} /></div>
            <h2 id="domain-handoff-title" className="text-xl font-semibold text-neutral-900">Send domains to Email Scraper</h2>
            <p className="mt-2 text-sm text-neutral-600">
              {handoff.loading
                ? "Loading valid company domains from this completed extraction..."
                : `${handoff.domains.length.toLocaleString()} valid domain${handoff.domains.length === 1 ? "" : "s"} will be added to the Email Scraper.`}
            </p>
            {handoff.error && <p role="alert" className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{handoff.error}</p>}
            {!handoff.loading && !handoff.error && handoff.domains.length === 0 && (
              <p className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">No valid primary company domains were found in this extraction.</p>
            )}
            {!handoff.loading && handoff.domains.length > 0 && (
              <ol aria-label="Domains to transfer" className="mt-4 min-h-0 flex-1 space-y-1 overflow-y-auto rounded-lg border border-neutral-200 bg-white p-2">
                {handoff.domains.map((domain, index) => (
                  <li key={`${domain}-${index}`} className="flex items-start gap-2 rounded px-2 py-1.5 text-sm">
                    <span className="w-8 shrink-0 text-right text-xs text-neutral-400">{index + 1}.</span>
                    <span className="min-w-0 break-all font-mono text-neutral-800">{domain}</span>
                  </li>
                ))}
              </ol>
            )}
            <div className="mt-6 flex justify-end gap-3">
              <button onClick={() => setHandoff(null)} disabled={handoff.loading} className="rounded-lg border border-neutral-200 px-4 py-2.5 text-sm font-medium text-neutral-700 disabled:opacity-50">Cancel</button>
              <button onClick={confirmEmailScraperHandoff} disabled={handoff.loading || handoff.domains.length === 0} className="inline-flex items-center gap-2 rounded-lg bg-primary-600 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-50">
                {handoff.loading ? <Loader2 size={16} className="animate-spin" /> : <ArrowRight size={16} />}
                Confirm and continue
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
