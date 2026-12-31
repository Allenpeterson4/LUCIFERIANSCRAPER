import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Loader2,
  Trash2,
  Globe,
  Layers,
  ChevronDown,
  ChevronRight,
  Copy,
  Check,
  AlertCircle,
  Inbox,
  Calendar,
  Download,
  Printer,
  Send,
  ShieldCheck,
  Play,
  MapPin,
} from "lucide-react";
import { supabase } from "@/lib/supabase";
import { useAuth } from "@/lib/auth";
import { NetvantagePreloader } from "@/components/NetvantagePreloader";
import { resumeScrapeRun, uniqueScrapedEmails } from "@/lib/scrape";
import type { ScrapeCampaignBatch, ScrapeDomainJob, ScrapingRun, ScrapeResult } from "@/lib/types";
import { formatDateTime } from "@/lib/format-date-time";

interface HistoryViewProps {
  sourceType: "website" | "maps";
  title?: string;
  compact?: boolean;
  onSendCampaign?: (batch: ScrapeCampaignBatch) => void;
  onSendToVerifier?: (batch: ScrapeCampaignBatch) => void;
  onOpenMapQuery?: (query: string) => void;
  onSendDomainsToScraper?: (domains: string[]) => void;
  onWebsiteDashboardSnapshots?: (snapshots: { run: ScrapingRun; jobs: ScrapeDomainJob[]; results: ScrapeResult[] }[]) => void;
}

const SCRAPE_RESULT_PAGE_SIZE = 1000;
const WEBSITE_HISTORY_CACHE_VERSION = 1;
const MAPS_HISTORY_CACHE_VERSION = 1;
type WebsiteHistoryFilter = "all" | "emails-found" | "active-no-email" | "incomplete" | "unreachable";

interface WebsiteHistorySnapshot {
  version: number;
  userId: string;
  runs: ScrapingRun[];
  resultsByRun: Record<string, ScrapeResult[]>;
  jobsByRun: Record<string, ScrapeDomainJob[]>;
  revisionByRun: Record<string, string>;
}

interface MapsHistorySnapshot {
  version: number;
  userId: string;
  runs: ScrapingRun[];
  resultsByRun: Record<string, ScrapeResult[]>;
  jobsByRun: Record<string, ScrapeDomainJob[]>;
}

interface MapsBulkMetadata {
  totalBusinesses: number;
  noOfficialDomain: number;
  websiteBusinesses: number;
  uniqueDomains: number;
}

interface MapsRunSummary extends MapsBulkMetadata {
  processedBusinesses: number;
  processedDomains: number;
  totalDomains: number;
  successfulResults: ScrapeResult[];
  creditsConsumed: number;
}

function readMapsBulkMetadata(batchLabel: string): MapsBulkMetadata | null {
  const match = batchLabel.match(/^maps-bulk:v1:(\d+):(\d+):(\d+):(\d+)\|/);
  if (!match) return null;
  const [totalBusinesses, noOfficialDomain, websiteBusinesses, uniqueDomains] = match.slice(1).map(Number);
  if (![totalBusinesses, noOfficialDomain, websiteBusinesses, uniqueDomains].every(Number.isSafeInteger)) return null;
  return { totalBusinesses, noOfficialDomain, websiteBusinesses, uniqueDomains };
}

function getSuccessfulMapResults(results: ScrapeResult[]): ScrapeResult[] {
  const successfulByDomain = new Map<string, ScrapeResult>();
  for (const result of results) {
    if (!["completed", "no_emails"].includes(result.status)) continue;
    const domainKey = result.domain.toLowerCase();
    if (!successfulByDomain.has(domainKey)) successfulByDomain.set(domainKey, result);
  }
  return [...successfulByDomain.values()];
}

function getMapsRunSummary(run: ScrapingRun, jobs: ScrapeDomainJob[], results: ScrapeResult[]): MapsRunSummary {
  const metadata = readMapsBulkMetadata(run.batch_label);
  const terminalStatuses = new Set(["completed", "no_emails", "not_relevant", "failed"]);
  const processedDomains = jobs.filter((job) => terminalStatuses.has(job.status)).length;
  const totalBusinesses = metadata?.totalBusinesses ?? Math.max(jobs.length, results.length, run.is_bulk ? 0 : 1);
  const noOfficialDomain = metadata?.noOfficialDomain ?? 0;
  const websiteBusinesses = metadata?.websiteBusinesses ?? jobs.length;
  const uniqueDomains = metadata?.uniqueDomains ?? jobs.length;
  return {
    totalBusinesses,
    noOfficialDomain,
    websiteBusinesses,
    uniqueDomains,
    processedBusinesses: Math.min(totalBusinesses, noOfficialDomain + processedDomains),
    processedDomains,
    totalDomains: metadata?.websiteBusinesses ?? jobs.length,
    successfulResults: getSuccessfulMapResults(results),
    creditsConsumed: jobs.filter((job) => job.credit_charged).length,
  };
}

async function fetchAllScrapeJobs(runId: string): Promise<ScrapeDomainJob[]> {
  const jobs: ScrapeDomainJob[] = [];
  let offset = 0;
  while (true) {
    const { data, error } = await supabase.from("scrape_domain_jobs")
      .select("id,run_id,ordinal,input,domain,status,error,credit_charged,updated_at")
      .eq("run_id", runId)
      .order("ordinal", { ascending: true })
      .range(offset, offset + SCRAPE_RESULT_PAGE_SIZE - 1);
    if (error) throw error;
    const page = (data as ScrapeDomainJob[] | null) ?? [];
    if (page.length === 0) return jobs;
    jobs.push(...page);
    offset += page.length;
  }
}

async function fetchAllScrapeJobsForRuns(runIds: string[]): Promise<Record<string, ScrapeDomainJob[]>> {
  const jobsByRun = Object.fromEntries(runIds.map((runId) => [runId, [] as ScrapeDomainJob[]]));
  const runIdBatchSize = 100;

  for (let runOffset = 0; runOffset < runIds.length; runOffset += runIdBatchSize) {
    const runIdBatch = runIds.slice(runOffset, runOffset + runIdBatchSize);
    let offset = 0;
    while (true) {
      const { data, error } = await supabase.from("scrape_domain_jobs")
        .select("id,run_id,ordinal,input,domain,status,error,credit_charged,updated_at")
        .in("run_id", runIdBatch)
        .order("run_id", { ascending: true })
        .order("ordinal", { ascending: true })
        .range(offset, offset + SCRAPE_RESULT_PAGE_SIZE - 1);
      if (error) throw error;
      const page = (data as ScrapeDomainJob[] | null) ?? [];
      for (const job of page) jobsByRun[job.run_id]?.push(job);
      if (page.length === 0) break;
      offset += page.length;
    }
  }

  return jobsByRun;
}

async function fetchAllScrapeResults(runId: string): Promise<ScrapeResult[]> {
  const results: ScrapeResult[] = [];
  let offset = 0;
  while (true) {
    const { data, error } = await supabase.from("scrape_results")
      .select("*")
      .eq("run_id", runId)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(offset, offset + SCRAPE_RESULT_PAGE_SIZE - 1);
    if (error) throw error;
    const page = (data as ScrapeResult[] | null) ?? [];
    if (page.length === 0) return results;
    results.push(...page);
    offset += page.length;
  }
}

async function fetchAllScrapeResultsForRuns(runIds: string[]): Promise<Record<string, ScrapeResult[]>> {
  const resultsByRun = Object.fromEntries(runIds.map((runId) => [runId, [] as ScrapeResult[]]));
  const runIdBatchSize = 100;

  for (let runOffset = 0; runOffset < runIds.length; runOffset += runIdBatchSize) {
    const runIdBatch = runIds.slice(runOffset, runOffset + runIdBatchSize);
    let offset = 0;
    while (true) {
      const { data, error } = await supabase.from("scrape_results")
        .select("*")
        .in("run_id", runIdBatch)
        .order("run_id", { ascending: true })
        .order("created_at", { ascending: true })
        .order("id", { ascending: true })
        .range(offset, offset + SCRAPE_RESULT_PAGE_SIZE - 1);
      if (error) throw error;
      const page = (data as ScrapeResult[] | null) ?? [];
      for (const result of page) resultsByRun[result.run_id]?.push(result);
      if (page.length === 0) break;
      offset += page.length;
    }
  }

  return resultsByRun;
}

function scrapeRunRevision(run: ScrapingRun, jobs: ScrapeDomainJob[], results: ScrapeResult[]): string {
  const jobRevision = jobs.map((job) => [job.id, job.status, job.updated_at ?? "", job.credit_charged]);
  const resultRevision = results.map((result) => [result.id, result.status, result.created_at, result.emails, result.error]);
  return JSON.stringify([run.id, run.status, run.total_emails, jobRevision, resultRevision]);
}

function isInvalidScrapeInput(error: string | null): boolean {
  return Boolean(error && /enter a domain|valid public domain|valid website url|only public http/i.test(error));
}

function isIncompleteScrapeError(error: string | null): boolean {
  return Boolean(error?.startsWith("Crawl incomplete:"));
}

function isUnreachableScrapeError(error: string | null, pagesScanned: number): boolean {
  if (isInvalidScrapeInput(error) || pagesScanned > 0) return false;
  return Boolean(error && /timed out\s*\/\s*unreachable|failed to resolve|dns (?:lookup|resolution)|enotfound|econnrefused|connection (?:refused|timed out)/i.test(error));
}

function isUnreachableScrapeResult(result: ScrapeResult): boolean {
  return result.status === "failed" && isUnreachableScrapeError(result.error, result.pages_scanned);
}

function websiteHistoryStorageKey(userId: string): string {
  return `netvantage-email-history-v${WEBSITE_HISTORY_CACHE_VERSION}:${userId}`;
}

function mapsHistoryStorageKey(userId: string): string {
  return `netvantage-maps-history-v${MAPS_HISTORY_CACHE_VERSION}:${userId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCachedMapsRun(value: unknown, userId: string): value is ScrapingRun {
  return isRecord(value) &&
    value.user_id === userId &&
    value.source_type === "maps" &&
    typeof value.id === "string" &&
    typeof value.domain === "string" &&
    typeof value.is_bulk === "boolean" &&
    typeof value.status === "string" &&
    typeof value.total_emails === "number" &&
    typeof value.created_at === "string" &&
    (typeof value.source_query === "string" || value.source_query === null) &&
    typeof value.batch_label === "string";
}

function readMapsHistorySnapshot(userId: string): {
  runs: ScrapingRun[] | null;
  resultsByRun: Record<string, ScrapeResult[]>;
  jobsByRun: Record<string, ScrapeDomainJob[]>;
  error: string | null;
} {
  try {
    const serialized = window.localStorage.getItem(mapsHistoryStorageKey(userId));
    if (!serialized) return { runs: null, resultsByRun: {}, jobsByRun: {}, error: null };
    const parsed: unknown = JSON.parse(serialized);
    if (!isRecord(parsed) || parsed.version !== MAPS_HISTORY_CACHE_VERSION || parsed.userId !== userId || !Array.isArray(parsed.runs)) {
      return { runs: null, resultsByRun: {}, jobsByRun: {}, error: "Saved Maps history was invalid and will be refreshed." };
    }
    const runs = parsed.runs.filter((value): value is ScrapingRun => isCachedMapsRun(value, userId));
    if (runs.length !== parsed.runs.length) {
      return { runs: null, resultsByRun: {}, jobsByRun: {}, error: "Saved Maps history was invalid and will be refreshed." };
    }
    const runIds = new Set(runs.map((run) => run.id));
    const resultsByRun: Record<string, ScrapeResult[]> = {};
    const jobsByRun: Record<string, ScrapeDomainJob[]> = {};
    let payloadError: string | null = null;
    if (isRecord(parsed.resultsByRun)) {
      for (const [runId, results] of Object.entries(parsed.resultsByRun)) {
        if (!runIds.has(runId) || !Array.isArray(results)) continue;
        if (results.every((result) => isCachedScrapeResult(result, userId, runId))) resultsByRun[runId] = results;
        else payloadError = "Some saved Maps results were invalid and will be refreshed.";
      }
    }
    if (isRecord(parsed.jobsByRun)) {
      for (const [runId, jobs] of Object.entries(parsed.jobsByRun)) {
        if (!runIds.has(runId) || !Array.isArray(jobs)) continue;
        if (jobs.every((job) => isCachedScrapeJob(job, runId))) jobsByRun[runId] = jobs;
        else payloadError = "Some saved Maps activity logs were invalid and will be refreshed.";
      }
    }
    return { runs, resultsByRun, jobsByRun, error: payloadError };
  } catch (error) {
    return {
      runs: null,
      resultsByRun: {},
      jobsByRun: {},
      error: error instanceof Error ? `Could not read saved Maps history: ${error.message}` : "Could not read saved Maps history.",
    };
  }
}

function persistMapsHistorySnapshot(userId: string, runs: ScrapingRun[], resultsByRun: Record<string, ScrapeResult[]>, jobsByRun: Record<string, ScrapeDomainJob[]>): string | null {
  try {
    const runIds = new Set(runs.map((run) => run.id));
    window.localStorage.setItem(mapsHistoryStorageKey(userId), JSON.stringify({
      version: MAPS_HISTORY_CACHE_VERSION,
      userId,
      runs,
      resultsByRun: Object.fromEntries(Object.entries(resultsByRun).filter(([runId]) => runIds.has(runId))),
      jobsByRun: Object.fromEntries(Object.entries(jobsByRun).filter(([runId]) => runIds.has(runId))),
    } satisfies MapsHistorySnapshot));
    return null;
  } catch (error) {
    return error instanceof Error ? `Could not save Maps history locally: ${error.message}` : "Could not save Maps history locally.";
  }
}

function isCachedScrapeRun(value: unknown, userId: string): value is ScrapingRun {
  if (!isRecord(value)) return false;
  return value.user_id === userId &&
    value.source_type === "website" &&
    typeof value.id === "string" &&
    typeof value.domain === "string" &&
    typeof value.is_bulk === "boolean" &&
    typeof value.status === "string" &&
    typeof value.total_emails === "number" &&
    typeof value.created_at === "string" &&
    (typeof value.source_query === "string" || value.source_query === null) &&
    typeof value.batch_label === "string";
}

function isCachedScrapeResult(value: unknown, userId: string, runId: string): value is ScrapeResult {
  if (!isRecord(value)) return false;
  const optionalTextFields = ["business_name", "service_summary", "category"];
  return value.run_id === runId &&
    value.user_id === userId &&
    typeof value.id === "string" &&
    typeof value.domain === "string" &&
    Array.isArray(value.emails) &&
    value.emails.every((email) => typeof email === "string") &&
    typeof value.status === "string" &&
    typeof value.pages_scanned === "number" &&
    (typeof value.error === "string" || value.error === null) &&
    typeof value.created_at === "string" &&
    optionalTextFields.every((field) => value[field] === undefined || value[field] === null || typeof value[field] === "string") &&
    (value.job_id === undefined || value.job_id === null || typeof value.job_id === "string");
}

function isCachedScrapeJob(value: unknown, runId: string): value is ScrapeDomainJob {
  if (!isRecord(value)) return false;
  return value.run_id === runId &&
    typeof value.id === "string" &&
    typeof value.ordinal === "number" &&
    typeof value.input === "string" &&
    typeof value.domain === "string" &&
    typeof value.status === "string" &&
    (typeof value.error === "string" || value.error === null) &&
    typeof value.credit_charged === "boolean" &&
    (value.updated_at === undefined || typeof value.updated_at === "string");
}

function readWebsiteHistorySnapshot(userId: string): { snapshot: WebsiteHistorySnapshot | null; error: string | null } {
  try {
    const serialized = window.localStorage.getItem(websiteHistoryStorageKey(userId));
    if (!serialized) return { snapshot: null, error: null };
    const parsed: unknown = JSON.parse(serialized);
    if (
      !isRecord(parsed) ||
      parsed.version !== WEBSITE_HISTORY_CACHE_VERSION ||
      parsed.userId !== userId ||
      !Array.isArray(parsed.runs) ||
      !isRecord(parsed.resultsByRun) ||
      !isRecord(parsed.jobsByRun) ||
      !isRecord(parsed.revisionByRun) ||
      !parsed.runs.every((run) => isCachedScrapeRun(run, userId))
    ) {
      return { snapshot: null, error: "The saved email history cache was invalid and will be refreshed." };
    }

    const runs = parsed.runs as ScrapingRun[];
    const resultsByRun: Record<string, ScrapeResult[]> = {};
    const jobsByRun: Record<string, ScrapeDomainJob[]> = {};
    const revisionByRun: Record<string, string> = {};
    for (const run of runs) {
      const results = parsed.resultsByRun[run.id];
      const jobs = parsed.jobsByRun[run.id];
      const revision = parsed.revisionByRun[run.id];
      if (
        !Array.isArray(results) ||
        !results.every((result) => isCachedScrapeResult(result, userId, run.id)) ||
        !Array.isArray(jobs) ||
        !jobs.every((job) => isCachedScrapeJob(job, run.id)) ||
        typeof revision !== "string" ||
        revision !== scrapeRunRevision(run, jobs as ScrapeDomainJob[], results as ScrapeResult[])
      ) continue;
      resultsByRun[run.id] = results as ScrapeResult[];
      jobsByRun[run.id] = jobs as ScrapeDomainJob[];
      revisionByRun[run.id] = revision;
    }
    return {
      snapshot: { version: WEBSITE_HISTORY_CACHE_VERSION, userId, runs, resultsByRun, jobsByRun, revisionByRun },
      error: null,
    };
  } catch (error) {
    return {
      snapshot: null,
      error: error instanceof Error ? `Could not read saved email history: ${error.message}` : "Could not read saved email history.",
    };
  }
}

function hasCompleteWebsiteHistory(snapshot: WebsiteHistorySnapshot | null): boolean {
  return Boolean(snapshot && snapshot.runs.every((run) => {
    if (run.status !== "completed") return true;
    return Array.isArray(snapshot.resultsByRun[run.id]) && Array.isArray(snapshot.jobsByRun[run.id]);
  }));
}

function persistWebsiteHistorySnapshot(
  userId: string,
  runs: ScrapingRun[],
  resultsByRun: Record<string, ScrapeResult[]>,
  jobsByRun: Record<string, ScrapeDomainJob[]>,
  revisionByRun: Record<string, string>,
): string | null {
  const userRuns = runs.filter((run) => run.user_id === userId && run.source_type === "website");
  const validResults: Record<string, ScrapeResult[]> = {};
  const validJobs: Record<string, ScrapeDomainJob[]> = {};
  const validRevisions: Record<string, string> = {};
  for (const run of userRuns) {
    const results = resultsByRun[run.id];
    const jobs = jobsByRun[run.id];
    const revision = revisionByRun[run.id];
    if (
      !Array.isArray(results) ||
      !Array.isArray(jobs) ||
      revision !== scrapeRunRevision(run, jobs, results)
    ) continue;
    validResults[run.id] = results;
    validJobs[run.id] = jobs;
    validRevisions[run.id] = revision;
  }
  if (userRuns.some((run) =>
    run.status === "completed" &&
    (!Array.isArray(validResults[run.id]) || !Array.isArray(validJobs[run.id])),
  )) return null;

  try {
    const snapshot: WebsiteHistorySnapshot = {
      version: WEBSITE_HISTORY_CACHE_VERSION,
      userId,
      runs: userRuns,
      resultsByRun: validResults,
      jobsByRun: validJobs,
      revisionByRun: validRevisions,
    };
    window.localStorage.setItem(websiteHistoryStorageKey(userId), JSON.stringify(snapshot));
    return null;
  } catch (error) {
    return error instanceof Error ? `Could not save email history locally: ${error.message}` : "Could not save email history locally.";
  }
}

export function HistoryView({ sourceType, title, compact = false, onSendCampaign, onSendToVerifier, onOpenMapQuery, onSendDomainsToScraper, onWebsiteDashboardSnapshots }: HistoryViewProps) {
  const { session } = useAuth();
  const userId = session?.user.id ?? null;
  const ownerKey = `${sourceType}:${userId ?? "signed-out"}`;
  const initialHistoryCacheRead = useMemo(
    () => sourceType === "website" && userId ? readWebsiteHistorySnapshot(userId) : { snapshot: null, error: null },
    [sourceType, userId],
  );
  const initialHistorySnapshot = initialHistoryCacheRead.snapshot;
  const initialHistoryReady = sourceType === "website" && hasCompleteWebsiteHistory(initialHistorySnapshot);
  const initialMapsHistoryRead = useMemo(
    () => sourceType === "maps" && userId
      ? readMapsHistorySnapshot(userId)
      : { runs: null, resultsByRun: {}, jobsByRun: {}, error: null },
    [sourceType, userId],
  );
  const initialMapsRuns = initialMapsHistoryRead.runs;
  const [runs, setRuns] = useState<ScrapingRun[]>(initialHistorySnapshot?.runs ?? initialMapsRuns ?? []);
  const [resultsByRun, setResultsByRun] = useState<Record<string, ScrapeResult[]>>(initialHistorySnapshot?.resultsByRun ?? initialMapsHistoryRead.resultsByRun);
  const [jobsByRun, setJobsByRun] = useState<Record<string, ScrapeDomainJob[]>>(initialHistorySnapshot?.jobsByRun ?? initialMapsHistoryRead.jobsByRun);
  const [websiteRevisionByRun, setWebsiteRevisionByRun] = useState<Record<string, string>>(initialHistorySnapshot?.revisionByRun ?? {});
  const [websiteHistoryReady, setWebsiteHistoryReady] = useState(initialHistoryReady);
  const [historyCacheError, setHistoryCacheError] = useState<string | null>(initialHistoryCacheRead.error ?? initialMapsHistoryRead.error);
  const [historyStateOwnerKey, setHistoryStateOwnerKey] = useState(ownerKey);
  const [loading, setLoading] = useState(!initialHistoryReady && initialMapsRuns === null);
  const [mapsHistoryValidated, setMapsHistoryValidated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [copied, setCopied] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [sendingToVerifier, setSendingToVerifier] = useState<string | null>(null);
  const [sendingDomainsToScraper, setSendingDomainsToScraper] = useState<string | null>(null);
  const [successfulDomainsExpanded, setSuccessfulDomainsExpanded] = useState<Set<string>>(new Set());
  const [resuming, setResuming] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [dateFilter, setDateFilter] = useState("");
  const [websiteHistoryFilters, setWebsiteHistoryFilters] = useState<Record<string, WebsiteHistoryFilter>>({});
  const expandedRunsRef = useRef(expanded);
  const previousStatusesRef = useRef(new Map<string, string>());
  const loadingRunsRef = useRef(false);
  const pendingHistoryRefreshRef = useRef(false);
  const historyOwnerKeyRef = useRef(ownerKey);
  const resultsByRunRef = useRef(resultsByRun);
  const jobsByRunRef = useRef(jobsByRun);
  const websiteRevisionByRunRef = useRef(websiteRevisionByRun);
  resultsByRunRef.current = resultsByRun;
  jobsByRunRef.current = jobsByRun;
  websiteRevisionByRunRef.current = websiteRevisionByRun;

  useEffect(() => {
    expandedRunsRef.current = expanded;
  }, [expanded]);

  useLayoutEffect(() => {
    if (sourceType !== "website" || !onWebsiteDashboardSnapshots || historyStateOwnerKey !== ownerKey) return;
    const activeStatuses = new Set(["queued", "running", "paused_insufficient_credits"]);
    const candidateRuns = runs.filter((run, index) => activeStatuses.has(run.status) || index === 0);
    const snapshots = candidateRuns.flatMap((run) => {
      const jobs = jobsByRun[run.id];
      const results = resultsByRun[run.id];
      return Array.isArray(jobs) && Array.isArray(results) ? [{ run, jobs, results }] : [];
    });
    if (snapshots.length) onWebsiteDashboardSnapshots(snapshots);
  }, [sourceType, onWebsiteDashboardSnapshots, historyStateOwnerKey, ownerKey, runs, jobsByRun, resultsByRun]);

  const storeWebsiteRunPayload = useCallback((run: ScrapingRun, jobs: ScrapeDomainJob[], results: ScrapeResult[]) => {
    resultsByRunRef.current = { ...resultsByRunRef.current, [run.id]: results };
    jobsByRunRef.current = { ...jobsByRunRef.current, [run.id]: jobs };
    websiteRevisionByRunRef.current = {
      ...websiteRevisionByRunRef.current,
      [run.id]: scrapeRunRevision(run, jobs, results),
    };
    setJobsByRun((previous) => ({ ...previous, [run.id]: jobs }));
    setResultsByRun((previous) => ({ ...previous, [run.id]: results }));
    setWebsiteRevisionByRun((previous) => ({ ...previous, [run.id]: scrapeRunRevision(run, jobs, results) }));
  }, []);

  useLayoutEffect(() => {
    if (historyOwnerKeyRef.current === ownerKey) return;
    historyOwnerKeyRef.current = ownerKey;
    setHistoryStateOwnerKey(ownerKey);
    loadingRunsRef.current = false;
    pendingHistoryRefreshRef.current = false;
    setMapsHistoryValidated(false);
    previousStatusesRef.current.clear();
    setExpanded(new Set());
    setWebsiteHistoryFilters({});
    setError(null);

    const cacheRead = sourceType === "website" && userId
      ? readWebsiteHistorySnapshot(userId)
      : { snapshot: null, error: null };
    const snapshot = cacheRead.snapshot;
    const mapsCacheRead = sourceType === "maps" && userId
      ? readMapsHistorySnapshot(userId)
      : { runs: null, resultsByRun: {}, jobsByRun: {}, error: null };
    const isReady = sourceType === "website" && hasCompleteWebsiteHistory(snapshot);
    const nextRuns = snapshot?.runs ?? mapsCacheRead.runs ?? [];
    const nextResults = snapshot?.resultsByRun ?? mapsCacheRead.resultsByRun;
    const nextJobs = snapshot?.jobsByRun ?? mapsCacheRead.jobsByRun;
    const nextRevisions = snapshot?.revisionByRun ?? {};
    resultsByRunRef.current = nextResults;
    jobsByRunRef.current = nextJobs;
    websiteRevisionByRunRef.current = nextRevisions;
    setRuns(nextRuns);
    setResultsByRun(nextResults);
    setJobsByRun(nextJobs);
    setWebsiteRevisionByRun(nextRevisions);
    setWebsiteHistoryReady(isReady);
    setHistoryCacheError(cacheRead.error ?? mapsCacheRead.error);
    setLoading(!isReady && mapsCacheRead.runs === null);
  }, [ownerKey, sourceType, userId]);

  const loadRuns = useCallback(async (showLoading = true) => {
    const requestOwnerKey = ownerKey;
    if (historyOwnerKeyRef.current !== requestOwnerKey) return;
    if (loadingRunsRef.current) {
      if (showLoading) {
        pendingHistoryRefreshRef.current = true;
        setLoading(true);
      }
      return;
    }
    loadingRunsRef.current = true;
    if (showLoading) setLoading(true);
    try {
      let query = supabase
        .from("scraping_runs")
        .select("*")
        .eq("source_type", sourceType)
        .order("created_at", { ascending: false });
      if (dateFilter) {
        const start = new Date(`${dateFilter}T00:00:00`);
        const end = new Date(start);
        end.setDate(end.getDate() + 1);
        query = query.gte("created_at", start.toISOString()).lt("created_at", end.toISOString());
      }
      const { data, error: err } = await query;
      if (historyOwnerKeyRef.current !== requestOwnerKey) return;

      if (err) {
        setError(err.message);
        return;
      }

      const nextRuns = (data as ScrapingRun[]) ?? [];
      const previousStatuses = previousStatusesRef.current;
      const transitionedRuns = nextRuns.filter((run) =>
        ["completed", "failed"].includes(run.status) &&
        ["queued", "running", "paused_insufficient_credits"].includes(previousStatuses.get(run.id) ?? ""),
      );
      const activeRuns = sourceType === "website" || sourceType === "maps"
        ? nextRuns.filter((run) => ["queued", "running", "paused_insufficient_credits"].includes(run.status))
        : [];
      const completedRunsToRefresh = sourceType === "website"
        ? showLoading
          ? nextRuns.filter((run) => run.status === "completed")
          : nextRuns.filter((run) => {
            if (run.status !== "completed") return false;
            const cachedResults = resultsByRunRef.current[run.id];
            const cachedJobs = jobsByRunRef.current[run.id];
            return !cachedResults || !cachedJobs ||
              websiteRevisionByRunRef.current[run.id] !== scrapeRunRevision(run, cachedJobs, cachedResults);
          })
        : [];
      const failedRunsToRefresh = sourceType === "website"
        ? transitionedRuns.filter((run) => run.status === "failed" && expandedRunsRef.current.has(run.id))
        : [];
      const mapsFinalRunsToRefresh = sourceType === "maps"
        ? transitionedRuns.filter((run) => expandedRunsRef.current.has(run.id))
        : [];
      const [completedJobs, completedResults, liveProgress, failedPayloads, mapsFinalPayloads] = await Promise.all([
        completedRunsToRefresh.length > 0
          ? fetchAllScrapeJobsForRuns(completedRunsToRefresh.map((run) => run.id))
          : Promise.resolve({} as Record<string, ScrapeDomainJob[]>),
        completedRunsToRefresh.length > 0
          ? fetchAllScrapeResultsForRuns(completedRunsToRefresh.map((run) => run.id))
          : Promise.resolve({} as Record<string, ScrapeResult[]>),
        Promise.all(activeRuns.map(async (run) => {
        const [jobs, results] = await Promise.all([
          fetchAllScrapeJobs(run.id),
          fetchAllScrapeResults(run.id),
        ]);
        return { run, jobs, results };
        })),
        Promise.all(failedRunsToRefresh.map(async (run) => {
          const [jobs, results] = await Promise.all([
            fetchAllScrapeJobs(run.id),
            fetchAllScrapeResults(run.id),
          ]);
          return { run, jobs, results };
        })),
        Promise.all(mapsFinalRunsToRefresh.map(async (run) => {
          const [jobs, results] = await Promise.all([
            fetchAllScrapeJobs(run.id),
            fetchAllScrapeResults(run.id),
          ]);
          return { run, jobs, results };
        })),
      ]);
      if (historyOwnerKeyRef.current !== requestOwnerKey) return;

      completedRunsToRefresh.forEach((run) => {
        storeWebsiteRunPayload(run, completedJobs[run.id] ?? [], completedResults[run.id] ?? []);
      });
      liveProgress.forEach(({ run, jobs, results }) => storeWebsiteRunPayload(run, jobs, results));
      failedPayloads.forEach(({ run, jobs, results }) => storeWebsiteRunPayload(run, jobs, results));
      mapsFinalPayloads.forEach(({ run, jobs, results }) => {
        setJobsByRun((previous) => ({ ...previous, [run.id]: jobs }));
        setResultsByRun((previous) => ({ ...previous, [run.id]: results }));
      });

      const currentRunIds = new Set(nextRuns.map((run) => run.id));
      resultsByRunRef.current = Object.fromEntries(Object.entries(resultsByRunRef.current).filter(([runId]) => currentRunIds.has(runId)));
      jobsByRunRef.current = Object.fromEntries(Object.entries(jobsByRunRef.current).filter(([runId]) => currentRunIds.has(runId)));
      websiteRevisionByRunRef.current = Object.fromEntries(Object.entries(websiteRevisionByRunRef.current).filter(([runId]) => currentRunIds.has(runId)));
      setResultsByRun((previous) => Object.fromEntries(Object.entries(previous).filter(([runId]) => currentRunIds.has(runId))));
      setJobsByRun((previous) => Object.fromEntries(Object.entries(previous).filter(([runId]) => currentRunIds.has(runId))));
      setWebsiteRevisionByRun((previous) => Object.fromEntries(Object.entries(previous).filter(([runId]) => currentRunIds.has(runId))));
      setRuns(nextRuns);
      if (sourceType === "maps") setMapsHistoryValidated(true);
      previousStatusesRef.current = new Map(nextRuns.map((run) => [run.id, run.status]));
      setError(null);
      if (sourceType === "website" && nextRuns.some((run) => run.status === "queued" || run.status === "running")) {
        window.dispatchEvent(new Event("credits-updated"));
      }
      if (sourceType === "website") setWebsiteHistoryReady(true);
    } catch (loadError) {
      if (historyOwnerKeyRef.current === requestOwnerKey) {
        setError(loadError instanceof Error ? loadError.message : "Could not refresh scrape history.");
      }
    } finally {
      if (historyOwnerKeyRef.current === requestOwnerKey) {
        loadingRunsRef.current = false;
        setLoading(false);
      }
      if (historyOwnerKeyRef.current === requestOwnerKey && pendingHistoryRefreshRef.current) {
        pendingHistoryRefreshRef.current = false;
        void loadRuns(true);
      }
    }
  }, [sourceType, dateFilter, ownerKey, storeWebsiteRunPayload]);

  useEffect(() => {
    void loadRuns();
    const pollWhenVisible = () => {
      if (document.visibilityState === "visible") void loadRuns(false);
    };
    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") void loadRuns();
    };
    const intervalId = window.setInterval(pollWhenVisible, 5000);
    window.addEventListener("focus", refreshWhenVisible);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener("focus", refreshWhenVisible);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [loadRuns, userId]);

  useEffect(() => {
    if (
      sourceType !== "website" ||
      !userId ||
      historyStateOwnerKey !== ownerKey ||
      dateFilter ||
      !websiteHistoryReady
    ) return;
    setHistoryCacheError(persistWebsiteHistorySnapshot(
      userId,
      runs,
      resultsByRun,
      jobsByRun,
      websiteRevisionByRun,
    ));
  }, [
    sourceType,
    userId,
    ownerKey,
    historyStateOwnerKey,
    dateFilter,
    websiteHistoryReady,
    runs,
    resultsByRun,
    jobsByRun,
    websiteRevisionByRun,
  ]);

  useEffect(() => {
    if (sourceType !== "maps" || !userId || historyStateOwnerKey !== ownerKey || loading || error) return;
    setHistoryCacheError(persistMapsHistorySnapshot(userId, runs, resultsByRun, jobsByRun));
  }, [sourceType, userId, ownerKey, historyStateOwnerKey, loading, error, runs, resultsByRun, jobsByRun]);

  const loadResults = async (runId: string) => {
    try {
      const [results, jobs] = await Promise.all([
        fetchAllScrapeResults(runId),
        fetchAllScrapeJobs(runId),
      ]);
      const run = runs.find((item) => item.id === runId);
      if (sourceType === "website" && run) {
        storeWebsiteRunPayload(run, jobs, results);
      } else {
        setResultsByRun((prev) => ({ ...prev, [runId]: results }));
        setJobsByRun((prev) => ({ ...prev, [runId]: jobs }));
      }
      return results;
    } catch (resultsError) {
      setError(resultsError instanceof Error ? resultsError.message : "Could not load scrape results.");
      return [];
    }
  };

  const toggleRun = (runId: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(runId)) {
        next.delete(runId);
      } else {
        next.add(runId);
        const run = runs.find((item) => item.id === runId);
        if (sourceType !== "website" || run?.status !== "completed") void loadResults(runId);
      }
      return next;
    });
  };

  const copyEmail = async (email: string) => {
    try {
      await navigator.clipboard.writeText(email);
      setCopied(email);
      setTimeout(() => setCopied(null), 1500);
    } catch {
      // clipboard unavailable
    }
  };

  const deleteRun = async (runId: string) => {
    setDeleting(runId);
    const { error: err } = await supabase
      .from("scraping_runs")
      .delete()
      .eq("id", runId);
    setDeleting(null);
    if (err) {
      setError(err.message);
      return;
    }
    setRuns((prev) => prev.filter((r) => r.id !== runId));
    setResultsByRun((prev) => {
      const next = { ...prev };
      delete next[runId];
      return next;
    });
    setJobsByRun((prev) => {
      const next = { ...prev };
      delete next[runId];
      return next;
    });
    setWebsiteRevisionByRun((prev) => {
      const next = { ...prev };
      delete next[runId];
      return next;
    });
    setExpanded((prev) => {
      const next = new Set(prev);
      next.delete(runId);
      return next;
    });
  };

  const continueRun = async (run: ScrapingRun) => {
    if (!session) {
      setError("Sign in again to resume this scrape batch.");
      return;
    }
    setResuming(run.id);
    setError(null);
    setActionNotice(null);
    try {
      await resumeScrapeRun(run.id);
      window.dispatchEvent(new Event("credits-updated"));
      setActionNotice("Scraping resumed from the next unprocessed domain.");
      await loadRuns(false);
    } catch (resumeError) {
      setError(resumeError instanceof Error ? resumeError.message : "Could not resume this scrape batch.");
    } finally {
      setResuming(null);
    }
  };

  const formatDate = (iso: string) => {
    return formatDateTime(iso);
  };

  const formatStatus = (status: string) => status === "paused_insufficient_credits"
    ? "Paused (Insufficient Credits)"
    : status.charAt(0).toUpperCase() + status.slice(1);

  const groupedRuns = () => {
    const today = new Date();
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    const groups = new Map<string, ScrapingRun[]>();
    for (const run of runs) {
      const date = new Date(run.created_at);
      const key = date.toDateString() === today.toDateString()
        ? "Today’s scrapes"
        : date.toDateString() === yesterday.toDateString()
          ? "Yesterday’s scrapes"
          : date.toLocaleDateString(undefined, { weekday: "long", year: "numeric", month: "long", day: "numeric" });
      groups.set(key, [...(groups.get(key) ?? []), run]);
    }
    return [...groups.entries()];
  };

  const escapeCsv = (val: string): string => {
    const needsQuotes = val.includes(",") || val.includes('"') || val.includes("\n");
    if (needsQuotes) {
      return '"' + val.replace(/"/g, '""') + '"';
    }
    return val;
  };

  const exportRunCsv = async (run: ScrapingRun) => {
    const results = await loadResults(run.id);
    const rows = ["Extracted At,Batch,Target,Business Name,Domain,Core Services,Category,Email,Status,Pages Scanned"];
    for (const result of results) {
      const company = [
        formatDate(run.created_at),
        run.batch_label || run.domain,
        run.source_query || run.domain,
        result.business_name || result.domain,
        result.domain,
        result.service_summary ?? "",
        result.category ?? "",
      ];
      if (result.emails.length === 0) {
        rows.push([...company, "", result.status, String(result.pages_scanned)].map(escapeCsv).join(","));
      } else {
        for (const email of result.emails) rows.push([...company, email, result.status, String(result.pages_scanned)].map(escapeCsv).join(","));
      }
    }
    const url = URL.createObjectURL(new Blob([rows.join("\r\n")], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `netvantage-${sourceType}-batch-${run.id}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const exportRunPdf = async (run: ScrapingRun) => {
    const printWindow = window.open("", "_blank");
    if (!printWindow) {
      setError("Allow pop-ups to print this batch as a PDF.");
      return;
    }
    const results = await loadResults(run.id);
    const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
    const emails = results.flatMap((result) => result.emails);
    printWindow.document.write(`<!doctype html><title>Scrape batch</title><style>body{font:12px Arial,sans-serif;padding:24px;color:#111}h1{font-size:20px}p{margin:5px 0}table{width:100%;border-collapse:collapse;margin-top:18px}td,th{text-align:left;padding:7px;border-bottom:1px solid #ddd;overflow-wrap:anywhere}</style><h1>${escapeHtml(run.batch_label || run.domain)}</h1><p>${escapeHtml(formatDate(run.created_at))}</p><p>${escapeHtml(run.source_query || run.domain)} · ${emails.length} emails</p><table><thead><tr><th>Business Name</th><th>Domain</th><th>Core Services</th><th>Category</th><th>Email</th></tr></thead><tbody>${results.flatMap((result) => (result.emails.length ? result.emails : [""]).map((email) => `<tr><td>${escapeHtml(result.business_name || result.domain)}</td><td>${escapeHtml(result.domain)}</td><td>${escapeHtml(result.service_summary ?? "")}</td><td>${escapeHtml(result.category ?? "")}</td><td>${escapeHtml(email)}</td></tr>`)).join("")}</tbody></table>`);
    printWindow.document.close();
    printWindow.focus();
    printWindow.print();
  };

  const sendRunCampaign = async (run: ScrapingRun) => {
    const results = await loadResults(run.id);
    const emails = [...new Set(results.flatMap((result) => result.emails.map((email) => email.toLowerCase())))];
    if (emails.length === 0) {
      setError("This batch has no email addresses to send to.");
      return;
    }
    onSendCampaign?.({ runId: run.id, batchLabel: run.batch_label || run.domain, emails });
  };

  const sendRunDomainsToScraper = async (run: ScrapingRun) => {
    if (!onSendDomainsToScraper) return;
    setSendingDomainsToScraper(run.id);
    setError(null);
    try {
      const [results, jobs] = await Promise.all([
        fetchAllScrapeResults(run.id),
        fetchAllScrapeJobs(run.id),
      ]);
      setResultsByRun((previous) => ({ ...previous, [run.id]: results }));
      setJobsByRun((previous) => ({ ...previous, [run.id]: jobs }));
      const domains = getSuccessfulMapResults(results).map((result) => result.domain).filter(Boolean);
      if (domains.length === 0) {
        setError("This Maps scrape has no successfully scraped domains to send to Email Scraper.");
        return;
      }
      onSendDomainsToScraper(domains);
    } catch (sendError) {
      setError(sendError instanceof Error ? sendError.message : "Could not load domains for Email Scraping.");
    } finally {
      setSendingDomainsToScraper(null);
    }
  };

  const sendRunToVerifier = async (run: ScrapingRun, selectedResults?: ScrapeResult[]) => {
    if (run.status !== "completed" || !onSendToVerifier) return;
    setSendingToVerifier(run.id);
    setError(null);
    try {
      let results = selectedResults;
      if (!results) {
        const [freshResults, jobs] = await Promise.all([
          fetchAllScrapeResults(run.id),
          fetchAllScrapeJobs(run.id),
        ]);
        results = freshResults;
        storeWebsiteRunPayload(run, jobs, results);
      }
      const emails = results.flatMap((result) => result.emails);
      if (emails.length === 0) {
        setError("This completed batch has no extracted email addresses to verify.");
        return;
      }
      onSendToVerifier({ runId: run.id, batchLabel: run.batch_label || run.domain, emails });
    } catch (sendError) {
      setError(sendError instanceof Error ? sendError.message : "Could not load emails from this batch.");
    } finally {
      setSendingToVerifier(null);
    }
  };

  const exportCsv = async () => {
    const allRows: string[] = [
      "Source,Batch Label,Search Query,Run Date,Business Name,Domain,Core Services,Category,Status,Emails,Pages Scanned,Error",
    ];

    for (const run of runs) {
      let resList = resultsByRun[run.id];
      if (!resList) {
        const { data } = await supabase
          .from("scrape_results")
          .select("*")
          .eq("run_id", run.id)
          .order("created_at", { ascending: true });
        resList = (data as ScrapeResult[]) ?? [];
        if (resList.length > 0) {
          setResultsByRun((prev) => ({ ...prev, [run.id]: resList! }));
        }
      }
      const runType = run.is_bulk ? "Bulk" : "Single";
      const dateStr = formatDate(run.created_at);
      if (!resList || resList.length === 0) {
        allRows.push([run.source_type, run.batch_label || run.domain, run.source_query ?? "", dateStr, run.domain, run.domain, "", "", run.status, "0", "0", ""].map(escapeCsv).join(","));
        continue;
      }
      for (const res of resList) {
        const emailsJoined = res.emails.join("; ");
        allRows.push([run.source_type, run.batch_label || runType, run.source_query ?? "", dateStr, res.business_name || res.domain, res.domain, res.service_summary ?? "", res.category ?? "", res.status, emailsJoined, String(res.pages_scanned), res.error ?? ""].map(escapeCsv).join(","));
      }
    }

    const csv = allRows.join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `netvantage-history-${Date.now()}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(link.href);
  };

  return (
    <div className={`${compact ? "w-full" : "w-full px-4 py-10 sm:px-6 lg:px-8"} ${sourceType === "maps" ? "maps-scrape-history" : ""} animate-fade-in`}>
      {!compact && <div className="mb-8 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold mb-2">{title ?? (sourceType === "maps" ? "Maps scraper history" : "Email scraper history")}</h1>
          <p className="text-neutral-600">
            Dated batches, extracted contacts, and campaign actions.
          </p>
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <label className="text-xs font-medium text-neutral-500">Specific date<input type="date" value={dateFilter} onChange={(event) => setDateFilter(event.target.value)} className="block mt-1 px-3 py-2 border border-neutral-200 rounded-lg bg-white text-sm text-neutral-800" /></label>
          {dateFilter && <button onClick={() => setDateFilter("")} className="px-3 py-2 border border-neutral-200 rounded-lg text-sm">Clear date</button>}
          <button onClick={exportCsv} disabled={runs.length === 0} className="inline-flex items-center gap-2 bg-white border border-neutral-200 hover:border-neutral-300 text-neutral-700 font-medium px-4 py-2.5 rounded-lg transition-colors text-sm disabled:opacity-50"><Download size={16} />Export CSV</button>
        </div>
      </div>}

      {sourceType === "website" && <div className="space-y-3">
        {error && <div role="alert" className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"><AlertCircle size={17} />{error}</div>}
        {historyCacheError && <div role="alert" className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">{historyCacheError}</div>}
        {actionNotice && <div role="status" className="rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800">{actionNotice}</div>}
        {!websiteHistoryReady && runs.length === 0 && loading && <p role="status" className="text-sm text-neutral-500">Restoring your email scraper history...</p>}
        {websiteHistoryReady && !error && runs.length === 0 && <div className="bg-white rounded-2xl border border-neutral-200 p-10 text-center"><Inbox size={36} className="text-neutral-300 mx-auto mb-3" /><p className="text-neutral-600 text-sm">No website scrapes yet.</p></div>}
        {websiteHistoryReady && runs.map((run, runIndex) => {
          const cachedResults = resultsByRun[run.id];
          const cachedJobs = jobsByRun[run.id];
          const revision = cachedResults && cachedJobs ? scrapeRunRevision(run, cachedJobs, cachedResults) : "";
          const hasFreshPayload = Boolean(revision && websiteRevisionByRun[run.id] === revision);
          const results = hasFreshPayload ? cachedResults : undefined;
          const runJobs = hasFreshPayload ? cachedJobs : [];
          const emailsFoundResults = results?.filter((result) => uniqueScrapedEmails(result.emails).length > 0) ?? [];
          const activeWithoutEmailResults = results?.filter((result) =>
            uniqueScrapedEmails(result.emails).length === 0 &&
            ["no_emails", "not_relevant", "completed"].includes(result.status),
          ) ?? [];
          const incompleteResults = results?.filter((result) => isIncompleteScrapeError(result.error)) ?? [];
          const unreachableResults = results?.filter(isUnreachableScrapeResult) ?? [];
          const domainsWithEmails = emailsFoundResults.length;
          const activeWithoutEmail = activeWithoutEmailResults.length;
          const unreachableDomains = unreachableResults.length;
          const totalEmailsFound = uniqueScrapedEmails(results?.flatMap((result) => result.emails) ?? []).length;
          const creditsConsumed = runJobs.filter((job) => job.credit_charged).length;
          const isOpen = expanded.has(run.id);
          const historyFilter = websiteHistoryFilters[run.id] ?? "all";
          const visibleResults = (results ?? []).filter((result) => {
            if (historyFilter === "emails-found") return emailsFoundResults.includes(result);
            if (historyFilter === "active-no-email") return activeWithoutEmailResults.includes(result);
            if (historyFilter === "incomplete") return incompleteResults.includes(result);
            if (historyFilter === "unreachable") return unreachableResults.includes(result);
            return true;
          });
          const visibleCount = visibleResults.length;
          const selectedFilterEmails = visibleResults.flatMap((result) => result.emails);
          return <article key={run.id} className="bg-white rounded-2xl border border-neutral-200 overflow-hidden">
            <div className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center sm:px-5">
              <button onClick={() => toggleRun(run.id)} aria-expanded={isOpen} className="flex min-w-0 flex-1 items-center gap-3 text-left">
                {isOpen ? <ChevronDown size={18} className="shrink-0 text-neutral-400" /> : <ChevronRight size={18} className="shrink-0 text-neutral-400" />}
                <div className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-lg ${run.is_bulk ? "bg-primary-50 text-primary-600" : "bg-neutral-100 text-neutral-500"}`}>{run.is_bulk ? <Layers size={18} /> : <Globe size={18} />}</div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold text-neutral-900">Scraped Emails</span>
                    <span className="rounded-full border border-neutral-200 bg-neutral-50 px-2 py-0.5 text-xs font-semibold text-neutral-600">Run #{String(runIndex + 1).padStart(2, "0")}</span>
                    <span className="min-w-0 break-words text-xs font-medium text-neutral-700">Batch: {run.batch_label || run.domain || "Email scrape"}</span>
                    <span className="rounded-full bg-neutral-100 px-2 py-0.5 text-xs font-medium text-neutral-600">{run.is_bulk ? "Multi-domain run" : "Single-domain run"}</span>
                    <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${run.status === "completed" ? "bg-accent-50 text-accent-700" : run.status === "failed" ? "bg-red-50 text-red-600" : run.status === "queued" || run.status === "running" ? "bg-primary-50 text-primary-700" : run.status === "paused_insufficient_credits" ? "bg-amber-50 text-amber-700" : "bg-neutral-100 text-neutral-500"}`}>
                      {run.status === "running" && sourceType === "website" && (jobsByRun[run.id]?.length ?? 0) > 0
                        ? `${Math.floor((jobsByRun[run.id].filter((job) => ["completed", "no_emails", "not_relevant", "failed"].includes(job.status)).length / jobsByRun[run.id].length) * 100)}% complete`
                        : formatStatus(run.status)}
                    </span>
                  </div>
                  <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-neutral-500">
                    <Calendar size={12} />
                    <time dateTime={run.created_at}>{formatDateTime(run.created_at)}</time>
                    <span className="min-w-0 break-all font-medium">Source URL: {run.domain}</span>
                  </div>
                </div>
              </button>
              <div className="flex w-full shrink-0 flex-wrap items-center justify-between gap-2 sm:w-auto sm:justify-end sm:gap-3">
                {run.status === "completed" && hasFreshPayload && <div aria-label={`${creditsConsumed.toLocaleString()} credits consumed`} className="min-w-[136px]">
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-accent-700">Credits Consumed</p>
                  <p className="mt-1 text-xl font-bold leading-none text-green-700">{creditsConsumed.toLocaleString()}</p>
                </div>}
                <div className="sm:text-right"><p className="text-sm font-semibold text-neutral-800">{(results ? totalEmailsFound : run.total_emails).toLocaleString()}</p><p className="text-xs text-neutral-400">emails</p></div>
                {run.status === "paused_insufficient_credits" && <button
                  onClick={() => void continueRun(run)}
                  disabled={resuming !== null}
                  className="inline-flex min-h-10 flex-1 items-center justify-center gap-2 rounded-lg bg-primary-600 px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-primary-700 disabled:opacity-60 sm:flex-none"
                >
                  {resuming === run.id ? <Loader2 size={15} className="animate-spin" /> : <Play size={15} />}
                  Continue Scraping
                </button>}
                {run.status === "completed" && onSendToVerifier && <button
                  onClick={() => void sendRunToVerifier(run)}
                  disabled={sendingToVerifier === run.id}
                  className="inline-flex min-h-10 flex-1 items-center justify-center gap-2 rounded-lg bg-primary-600 px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-primary-700 disabled:opacity-60 sm:flex-none"
                >
                  {sendingToVerifier === run.id ? <Loader2 size={15} className="animate-spin" /> : <ShieldCheck size={15} />}
                  Send to Email Verifier
                </button>}
                <button onClick={() => void deleteRun(run.id)} disabled={deleting === run.id} title="Delete scrape history" aria-label="Delete scrape history" className="rounded-lg p-2 text-neutral-400 transition-colors hover:bg-red-50 hover:text-red-600 disabled:opacity-50">{deleting === run.id ? <Loader2 size={16} className="animate-spin" /> : <Trash2 size={16} />}</button>
              </div>
            </div>
            {sourceType === "website" && ["queued", "running", "paused_insufficient_credits"].includes(run.status) && (() => {
              const jobs = jobsByRun[run.id] ?? [];
              const finishedCount = jobs.filter((job) => ["completed", "no_emails", "not_relevant", "failed"].includes(job.status)).length;
              const percent = jobs.length > 0 ? Math.floor((finishedCount / jobs.length) * 100) : 0;
              const resultByJobId = new Map((results ?? []).filter((result) => result.job_id).map((result) => [result.job_id!, result]));
              const resultByDomain = new Map((results ?? []).filter((result) => !result.job_id).map((result) => [result.domain, result]));
              return <div className="border-t border-neutral-100 px-4 py-3 sm:px-5">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs font-medium text-neutral-600">
                  <span>{percent}% complete</span>
                  <span>{finishedCount.toLocaleString()} / {jobs.length.toLocaleString()} domains processed</span>
                </div>
                <div className="relative h-6 overflow-hidden rounded-full border border-neutral-200 bg-white" role="progressbar" aria-label="Email scraping progress" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
                  <div className="h-full rounded-full bg-primary-600 transition-all" style={{ width: `${percent}%` }} />
                  <span className={`absolute inset-0 flex items-center justify-center text-[11px] font-semibold ${percent >= 50 ? "text-white" : "text-neutral-700"}`}>{percent}%</span>
                </div>
                {isOpen && <div className="mt-3 divide-y divide-neutral-100 border-t border-neutral-100">
                  {jobs.map((job) => {
                    const result = resultByJobId.get(job.id) ?? resultByDomain.get(job.domain);
                    const complete = ["completed", "no_emails", "not_relevant", "failed"].includes(job.status);
                    const statusText = job.status === "no_emails"
                      ? "No email found"
                      : result?.emails.length
                        ? isIncompleteScrapeError(result.error)
                          ? `${result.emails.length.toLocaleString()} emails found · partial scan`
                          : `${result.emails.length.toLocaleString()} email${result.emails.length === 1 ? "" : "s"} found`
                        : complete && job.status !== "failed"
                          ? "No email found"
                          : job.status === "failed"
                            ? isInvalidScrapeInput(job.error)
                              ? "Invalid domain"
                              : isIncompleteScrapeError(result?.error ?? job.error)
                                ? "Scan incomplete"
                              : isUnreachableScrapeError(result?.error ?? job.error, result?.pages_scanned ?? 0)
                                ? "Inactive / unreachable"
                                : "Needs review"
                            : job.status === "not_relevant"
                              ? "No email found"
                              : job.status === "processing" || result?.status === "processing"
                                ? "Scraping"
                                : "Queued";
                    return <div key={job.id} className="flex flex-wrap items-start justify-between gap-2 py-2 text-xs">
                      <span className="min-w-0 flex-1 break-all font-mono text-neutral-700">{job.domain || job.input}</span>
                      <span className={isIncompleteScrapeError(result?.error ?? job.error) ? "shrink-0 text-amber-700" : job.status === "failed" ? "shrink-0 text-red-600" : job.status === "no_emails" ? "shrink-0 text-neutral-500" : "shrink-0 text-neutral-600"}>{statusText}</span>
                      {(result?.error ?? job.error) && <span className={`w-full ${isIncompleteScrapeError(result?.error ?? job.error) ? "text-amber-700" : "text-red-600"}`}>{result?.error ?? job.error}</span>}
                    </div>;
                  })}
                  {jobs.length === 0 && <NetvantagePreloader statusText="Loading domain scrape progress..." />}
                </div>}
              </div>;
            })()}
            {isOpen && <div className="border-t border-neutral-100 px-5 py-4">
              {sourceType === "website" && run.status === "completed" && results && <section aria-label="Completed email scrape summary" className="mb-5 grid grid-cols-1 gap-3">
                <div className="rounded-2xl border border-neutral-200 bg-white p-3 sm:p-4">
                  <h3 className="mb-3 text-xs font-semibold uppercase tracking-wide text-neutral-500">Email results</h3>
                  <div className="grid grid-cols-2 gap-2 sm:gap-3">
                    <button
                      type="button"
                      aria-pressed={historyFilter === "emails-found"}
                      onClick={() => setWebsiteHistoryFilters((current) => ({ ...current, [run.id]: "emails-found" }))}
                      className={`group flex min-h-28 w-full cursor-pointer flex-col items-start justify-between gap-3 rounded-xl border p-3 text-left transition-all hover:-translate-y-0.5 hover:shadow-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-green-600 active:translate-y-0 sm:p-4 ${historyFilter === "emails-found" ? "border-green-500 bg-green-50" : "border-green-200 bg-white hover:border-green-400 hover:bg-green-50/60"}`}
                    >
                      <span className="text-xs font-semibold uppercase leading-snug tracking-wide text-green-700">Domains with valid emails</span>
                      <span className="text-2xl font-bold text-green-700">{domainsWithEmails.toLocaleString()}</span>
                      <span className="inline-flex items-center gap-1 text-xs font-semibold text-green-700">
                        {totalEmailsFound.toLocaleString()} emails found · View domains <ChevronRight size={14} aria-hidden="true" />
                      </span>
                    </button>
                    <button
                      type="button"
                      aria-pressed={historyFilter === "active-no-email"}
                      onClick={() => setWebsiteHistoryFilters((current) => ({ ...current, [run.id]: "active-no-email" }))}
                      className={`group flex min-h-28 w-full cursor-pointer flex-col items-start justify-between gap-3 rounded-xl border p-3 text-left transition-all hover:-translate-y-0.5 hover:shadow-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-neutral-600 active:translate-y-0 sm:p-4 ${historyFilter === "active-no-email" ? "border-neutral-400 bg-neutral-50" : "border-neutral-200 bg-white hover:border-neutral-400 hover:bg-neutral-50"}`}
                    >
                      <span className="text-xs font-semibold uppercase leading-snug tracking-wide text-neutral-600">Domains with no valid emails</span>
                      <span className="text-2xl font-bold text-neutral-700">{activeWithoutEmail.toLocaleString()}</span>
                      <span className="inline-flex items-center gap-1 text-xs font-semibold text-neutral-600">
                        View domains <ChevronRight size={14} aria-hidden="true" />
                      </span>
                    </button>
                  </div>
                </div>
                <div className="rounded-2xl border border-neutral-200 bg-white p-3 sm:p-4">
                  <h3 className="mb-3 text-xs font-semibold uppercase tracking-wide text-neutral-500">Scan outcomes</h3>
                  <div className="grid grid-cols-2 gap-2 sm:gap-3">
                    <button
                      type="button"
                      aria-pressed={historyFilter === "incomplete"}
                      onClick={() => setWebsiteHistoryFilters((current) => ({ ...current, [run.id]: "incomplete" }))}
                      className={`group flex min-h-28 w-full cursor-pointer flex-col items-start justify-between gap-3 rounded-xl border p-3 text-left transition-all hover:-translate-y-0.5 hover:shadow-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-600 active:translate-y-0 sm:p-4 ${historyFilter === "incomplete" ? "border-amber-400 bg-amber-50" : "border-amber-200 bg-white hover:border-amber-400 hover:bg-amber-50/60"}`}
                    >
                      <span className="text-xs font-semibold uppercase leading-snug tracking-wide text-amber-700">Scan Incomplete</span>
                      <span className="text-2xl font-bold text-amber-700">{incompleteResults.length.toLocaleString()}</span>
                      <span className="inline-flex items-center gap-1 text-xs font-semibold text-amber-700">
                        May contain more emails · View domains <ChevronRight size={14} aria-hidden="true" />
                      </span>
                    </button>
                    <button
                      type="button"
                      aria-pressed={historyFilter === "unreachable"}
                      onClick={() => setWebsiteHistoryFilters((current) => ({ ...current, [run.id]: "unreachable" }))}
                      className={`group flex min-h-28 w-full cursor-pointer flex-col items-start justify-between gap-3 rounded-xl border p-3 text-left transition-all hover:-translate-y-0.5 hover:shadow-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-600 active:translate-y-0 sm:p-4 ${historyFilter === "unreachable" ? "border-red-400 bg-red-50" : "border-red-200 bg-white hover:border-red-400 hover:bg-red-50/60"}`}
                    >
                      <span className="text-xs font-semibold uppercase leading-snug tracking-wide text-red-700">Inactive / Unreachable</span>
                      <span className="text-2xl font-bold text-red-700">{unreachableDomains.toLocaleString()}</span>
                      <span className="inline-flex items-center gap-1 text-xs font-semibold text-red-700">
                        View domains <ChevronRight size={14} aria-hidden="true" />
                      </span>
                    </button>
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-neutral-200 bg-white p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <button type="button" onClick={() => setWebsiteHistoryFilters((current) => ({ ...current, [run.id]: "all" }))} className={`rounded-lg px-3 py-2 text-xs font-semibold ${historyFilter === "all" ? "bg-neutral-800 text-white" : "border border-neutral-200 bg-white text-neutral-600"}`}>All domains</button>
                    <span className="text-xs text-neutral-500">{visibleCount.toLocaleString()} shown</span>
                  </div>
                  {onSendToVerifier && <div className="flex items-center gap-2">
                    {selectedFilterEmails.length === 0 && <span className="text-xs text-neutral-500">This filter has no email addresses to verify.</span>}
                    <button
                      type="button"
                      onClick={() => void sendRunToVerifier(run, visibleResults)}
                      disabled={sendingToVerifier === run.id || selectedFilterEmails.length === 0}
                      className="inline-flex min-h-10 items-center justify-center gap-2 rounded-lg bg-primary-600 px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {sendingToVerifier === run.id ? <Loader2 size={15} className="animate-spin" /> : <ShieldCheck size={15} />}
                      Send {selectedFilterEmails.length.toLocaleString()} emails to Email Verifier
                    </button>
                  </div>}
                </div>
              </section>}
              {!results && run.status !== "completed" ? <NetvantagePreloader statusText="Loading scrape targets..." />
                : !results ? <p role="alert" className="py-3 text-sm text-red-600">This completed batch could not be loaded. Refresh history to retry.</p>
                  : results.length === 0 ? <p className="py-3 text-sm text-neutral-500">No target domains were recorded.</p>
                    : visibleResults.length === 0 ? <p className="py-3 text-sm text-neutral-500">No domains match this status filter.</p>
                      : <div className="overflow-x-auto rounded-xl border border-neutral-200">
                        <table className="w-full min-w-[720px] text-left">
                          <thead className="bg-white text-xs font-semibold uppercase tracking-wide text-neutral-500">
                            <tr><th className="px-4 py-3">Domain</th><th className="px-4 py-3">Status</th><th className="px-4 py-3">Extracted emails</th></tr>
                          </thead>
                          <tbody className="divide-y divide-neutral-200">
                            {visibleResults.map((result) => {
                              const emails = uniqueScrapedEmails(result.emails);
                              const statusLabel = isIncompleteScrapeError(result.error)
                                ? emails.length > 0 ? "Partial results" : "Scan incomplete"
                                : emails.length > 0
                                  ? "Valid"
                                  : isUnreachableScrapeResult(result)
                                    ? "Inactive / unreachable"
                                    : result.status === "failed"
                                      ? isInvalidScrapeInput(result.error) ? "Invalid input" : "Needs review"
                                      : "No email found";
                              const statusClass = statusLabel === "Valid"
                                ? "bg-green-100 text-green-800"
                                : statusLabel === "Inactive / unreachable"
                                  ? "bg-red-100 text-red-800"
                                  : statusLabel === "Partial results" || statusLabel === "Scan incomplete"
                                    ? "bg-amber-100 text-amber-800"
                                    : "bg-neutral-100 text-neutral-700";
                              return <tr key={result.id} className="align-top">
                                <td className="px-4 py-4">
                                  <p className="font-medium text-neutral-900">{result.business_name || result.domain}</p>
                                  <p className="break-all font-mono text-xs text-neutral-500">{result.domain}</p>
                                  {result.category && <p className="mt-1 text-xs font-medium text-primary-700">{result.category}</p>}
                                  {result.service_summary && <p className="mt-1 text-xs text-neutral-600">{result.service_summary}</p>}
                                </td>
                                <td className="px-4 py-4">
                                  <span className={`inline-flex rounded-full px-2.5 py-1 text-xs font-semibold ${statusClass}`}>{statusLabel}</span>
                                  <p className="mt-2 text-xs text-neutral-500">{result.pages_scanned} pages scanned</p>
                                  {result.error && <p className={`mt-2 max-w-xs text-xs ${isIncompleteScrapeError(result.error) ? "text-amber-700" : "text-red-700"}`}>{result.error}</p>}
                                </td>
                                <td className="px-4 py-4">
                                  <span className="mb-2 inline-flex rounded-full bg-blue-50 px-2.5 py-1 text-xs font-semibold text-blue-800">{emails.length} {emails.length === 1 ? "email" : "emails"}</span>
                                  {emails.length > 0
                                    ? <ul className="mt-1 space-y-1.5">{emails.map((email) => <li key={email} className="break-all rounded-lg border border-neutral-100 bg-white px-2.5 py-2 font-mono text-xs text-neutral-800">{email}</li>)}</ul>
                                    : <p className="mt-1 text-sm text-neutral-500">No emails extracted from this domain.</p>}
                                </td>
                              </tr>;
                            })}
                          </tbody>
                        </table>
                      </div>}
            </div>}
          </article>;
        })}
      </div>}

      {sourceType !== "website" && error && (
        <div className="flex items-start gap-3 bg-red-50 border border-red-200 rounded-xl px-4 py-3 mb-6">
          <AlertCircle size={20} className="text-red-600 shrink-0 mt-0.5" />
          <p className="text-sm text-red-700">{error}</p>
        </div>
      )}

      {sourceType !== "website" && actionNotice && (
        <div role="status" className="mb-6 rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800">{actionNotice}</div>
      )}

      {sourceType === "maps" && historyCacheError && <div role="alert" className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">{historyCacheError}</div>}

      {sourceType === "maps" && !mapsHistoryValidated && runs.length === 0 && !error && <p role="status" className="py-4 text-center text-sm text-neutral-500">Restoring saved Maps scrape history…</p>}

      {sourceType === "maps" && mapsHistoryValidated && !loading && !error && runs.length === 0 && (
        <div className={`rounded-2xl border border-neutral-200 bg-white text-center ${compact ? "p-5" : "p-12"}`}>
          <Inbox size={40} className="text-neutral-300 mx-auto mb-4" />
          <h3 className="font-semibold text-neutral-700 mb-1">No scraping history yet</h3>
          <p className="text-neutral-500 text-sm">Queued, processing, and completed {sourceType === "maps" ? "Maps" : "website"} scrapes appear here automatically.</p>
        </div>
      )}

      {sourceType !== "website" && runs.length > 0 && (
        <div className={compact ? "space-y-3" : "space-y-7"}>
          {groupedRuns().map(([groupName, groupRuns]) => (
            <section key={groupName}>
              <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-neutral-500">{groupName}</h2>
              <div className="space-y-3">
          {groupRuns.map((run, runIndex) => {
            const results = resultsByRun[run.id];
                const mapSummary = sourceType === "maps"
                  ? getMapsRunSummary(run, jobsByRun[run.id] ?? [], results ?? [])
                  : null;
            const isOpen = expanded.has(run.id);
                const showSuccessfulDomains = successfulDomainsExpanded.has(run.id);
            const mapsBulkMetadata = sourceType === "maps" ? readMapsBulkMetadata(run.batch_label) : null;
            const displayBatchLabel = mapsBulkMetadata
              ? `Maps batch · ${mapsBulkMetadata.totalBusinesses.toLocaleString()} businesses`
              : run.batch_label || run.domain;
            return (
              <div
                key={run.id}
                className="bg-white rounded-2xl border border-neutral-200 overflow-hidden"
              >
                <div className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center">
                  <button
                    onClick={() => toggleRun(run.id)}
                    className="flex w-full min-w-0 items-center gap-3 text-left sm:flex-1"
                  >
                    {isOpen ? (
                      <ChevronDown size={18} className="text-neutral-400 shrink-0" />
                    ) : (
                      <ChevronRight size={18} className="text-neutral-400 shrink-0" />
                    )}
                    <div
                      className={`w-10 h-10 rounded-lg flex items-center justify-center shrink-0 ${
                        run.is_bulk ? "bg-primary-50 text-primary-600" : "bg-neutral-100 text-neutral-500"
                      }`}
                    >
                      {run.is_bulk ? <Layers size={18} /> : <Globe size={18} />}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-semibold text-neutral-900">Scraped Maps</span>
                        <span className="rounded-full border border-neutral-200 bg-neutral-50 px-2 py-0.5 text-xs font-semibold text-neutral-600">Batch {String(runIndex + 1).padStart(2, "0")}</span>
                        <span className="min-w-0 break-words text-sm font-medium text-neutral-700">{displayBatchLabel}</span>
                        <span
                          className={`text-xs font-medium px-2 py-0.5 rounded-full ${
                            run.status === "completed"
                              ? "bg-accent-50 text-accent-700"
                              : run.status === "failed"
                              ? "bg-red-50 text-red-600"
                              :                               run.status === "queued" || run.status === "running"
                              ? "bg-primary-50 text-primary-700"
                                : run.status === "paused_insufficient_credits"
                                ? "bg-amber-50 text-amber-700"
                              : "bg-neutral-100 text-neutral-500"
                          }`}
                        >
                          {formatStatus(run.status)}
                        </span>
                        <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-neutral-100 text-neutral-600">
                          {run.is_bulk ? "Multi-domain run" : "Single-domain run"}
                        </span>
                      </div>
                      <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-neutral-500">
                        <Calendar size={12} />
                        <time dateTime={run.created_at}>{formatDateTime(run.created_at)}</time>
                        <span className="min-w-0 break-all font-medium">Source URL: {run.domain}</span>
                        {run.source_query && <span className="min-w-0 break-words">Search: {run.source_query}</span>}
                      </div>
                      {mapSummary && mapSummary.totalDomains > 0 && <div className="mt-1 text-xs text-neutral-500">
                        {mapSummary.processedBusinesses} / {mapSummary.totalBusinesses} businesses processed
                      </div>}
                    </div>
                  </button>
                  <div className="flex w-full shrink-0 flex-wrap items-center justify-start gap-2 sm:w-auto sm:justify-end">
                    <div className="text-right hidden sm:block">
                      <div className="text-sm font-semibold text-neutral-800">
                        {run.total_emails}
                      </div>
                      <div className="text-xs text-neutral-400">emails</div>
                    </div>
                    {sourceType === "maps" && onOpenMapQuery && <button
                      type="button"
                      onClick={() => onOpenMapQuery(run.source_query || run.domain)}
                      className="inline-flex items-center gap-1 rounded border border-neutral-200 px-2 py-1.5 text-xs hover:bg-neutral-50"
                    >
                      <MapPin size={14} />Open area
                    </button>}
                    {sourceType === "maps" && run.status === "completed" && (!results || (mapSummary?.successfulResults.length ?? 0) > 0) && onSendDomainsToScraper && <button
                      type="button"
                      onClick={() => void sendRunDomainsToScraper(run)}
                      disabled={sendingDomainsToScraper === run.id}
                      className="inline-flex items-center gap-1 rounded bg-primary-600 px-3 py-2 text-xs font-semibold text-white hover:bg-primary-700 disabled:opacity-60"
                    >
                      {sendingDomainsToScraper === run.id ? <Loader2 size={14} className="animate-spin" /> : <Globe size={14} />}
                      Send to Email Scraper
                    </button>}
                    <button onClick={() => void exportRunCsv(run)} title="Export batch CSV" aria-label="Export batch CSV" className="inline-flex items-center gap-1 px-2 py-1.5 border border-neutral-200 rounded text-xs"><Download size={14} />CSV</button>
                    <button onClick={() => void exportRunPdf(run)} title="Export batch PDF" aria-label="Export batch PDF" className="inline-flex items-center gap-1 px-2 py-1.5 border border-neutral-200 rounded text-xs"><Printer size={14} />PDF</button>
                    {onSendCampaign && <button onClick={() => void sendRunCampaign(run)} className="inline-flex items-center gap-1 px-2 py-1.5 bg-primary-600 text-white rounded text-xs"><Send size={14} />Send Campaign</button>}
                    {run.status === "paused_insufficient_credits" && <button
                      onClick={() => void continueRun(run)}
                      disabled={resuming !== null}
                      className="inline-flex min-h-9 items-center gap-2 rounded-lg bg-primary-600 px-3 py-2 text-xs font-semibold text-white disabled:opacity-60"
                    >
                      {resuming === run.id ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
                      Continue Scraping
                    </button>}
                    <button
                      onClick={() => deleteRun(run.id)}
                      disabled={deleting === run.id}
                      className="text-neutral-400 hover:text-red-600 transition-colors p-2 rounded-lg hover:bg-red-50 disabled:opacity-50"
                      aria-label="Delete run"
                    >
                      {deleting === run.id ? (
                        <Loader2 size={16} className="animate-spin" />
                      ) : (
                        <Trash2 size={16} />
                      )}
                    </button>
                  </div>
                </div>

                {isOpen && (
                  <div className="border-t border-neutral-100 px-5 py-4 animate-slide-in">
                    {!results ? (
                      <NetvantagePreloader statusText="Loading scrape results..." />
                    ) : (
                      <div className="space-y-4">
                        {(jobsByRun[run.id] ?? []).length > 0 && <section aria-label="Scrape activity logs" className="rounded-lg border border-neutral-200 bg-neutral-50 p-4">
                          <h3 className="text-sm font-semibold text-neutral-800">Scrape activity</h3>
                          <div className="mt-3 divide-y divide-neutral-200">
                            {(jobsByRun[run.id] ?? []).map((job) => <div key={job.id} className="flex flex-wrap items-start justify-between gap-2 py-2 text-xs">
                              <div className="min-w-0">
                                <p className="break-all font-mono font-medium text-neutral-800">{job.domain}</p>
                                {job.error && <p className="mt-1 text-red-600">{job.error}</p>}
                              </div>
                              <div className="flex shrink-0 items-center gap-2 text-neutral-500">
                                <span className={`rounded-full px-2 py-0.5 font-medium ${job.status === "completed" ? "bg-accent-50 text-accent-700" : job.status === "failed" ? "bg-red-50 text-red-600" : job.status === "processing" ? "bg-primary-50 text-primary-700" : "bg-neutral-200 text-neutral-700"}`}>{formatStatus(job.status)}</span>
                                {job.updated_at && <time dateTime={job.updated_at}>{formatDate(job.updated_at)}</time>}
                              </div>
                            </div>)}
                          </div>
                        </section>}
                        {mapSummary && <section aria-label="Maps scrape summary" className="rounded-lg border border-neutral-200 bg-white p-4">
                          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                            <div className="rounded-lg bg-neutral-50 p-3">
                              <p className="text-xs font-medium text-neutral-500">Businesses detected / processed</p>
                              <p className="mt-1 text-lg font-semibold text-neutral-900">{mapSummary.processedBusinesses} / {mapSummary.totalBusinesses}</p>
                              <p className="mt-1 text-xs text-neutral-500">{mapSummary.websiteBusinesses} businesses with listed websites</p>
                            </div>
                            <div className="rounded-lg bg-neutral-50 p-3">
                              <p className="text-xs font-medium text-neutral-500">Successful domains found</p>
                              <button
                                type="button"
                                onClick={() => setSuccessfulDomainsExpanded((previous) => {
                                  const next = new Set(previous);
                                  if (next.has(run.id)) next.delete(run.id);
                                  else next.add(run.id);
                                  return next;
                                })}
                                aria-expanded={showSuccessfulDomains}
                                disabled={mapSummary.successfulResults.length === 0}
                                className="mt-1 text-lg font-semibold text-primary-700 underline decoration-primary-300 underline-offset-2 disabled:cursor-default disabled:text-neutral-400 disabled:no-underline"
                              >
                                {mapSummary.successfulResults.length}
                              </button>
                              <p className="text-xs text-neutral-500">Click to view the successful businesses and domains</p>
                            </div>
                            <div className="rounded-lg bg-neutral-50 p-3">
                              <p className="text-xs font-medium text-neutral-500">No official domain / skipped</p>
                              <p className="mt-1 text-lg font-semibold text-neutral-900">{mapSummary.noOfficialDomain}</p>
                              <p className="mt-1 text-xs text-neutral-500">Businesses without a listed website</p>
                            </div>
                            <div className="rounded-lg bg-neutral-50 p-3">
                              <p className="text-xs font-medium text-neutral-500">Credits consumed</p>
                              <p className="mt-1 text-lg font-semibold text-neutral-900">{mapSummary.creditsConsumed}</p>
                              <p className="mt-1 text-xs text-neutral-500">{mapSummary.processedDomains} / {mapSummary.totalDomains} domains processed</p>
                            </div>
                          </div>
                          <div className="mt-4">
                            <div className="mb-1 flex justify-between text-xs text-neutral-500">
                              <span>Bulk scrape progress</span>
                              <span>{mapSummary.processedBusinesses} / {mapSummary.totalBusinesses}</span>
                            </div>
                            <progress
                              className="h-2 w-full accent-primary-600"
                              value={mapSummary.processedBusinesses}
                              max={Math.max(mapSummary.totalBusinesses, 1)}
                              aria-label={`${mapSummary.processedBusinesses} of ${mapSummary.totalBusinesses} businesses processed`}
                            />
                          </div>
                          {showSuccessfulDomains && mapSummary.successfulResults.length > 0 && <div className="mt-4 rounded-lg border border-primary-100 bg-primary-50/50 p-3">
                            <h4 className="text-xs font-semibold text-neutral-800">Successful businesses and domains ({mapSummary.successfulResults.length})</h4>
                            <div className="mt-2 divide-y divide-primary-100">
                              {mapSummary.successfulResults.map((result) => <div key={result.id} className="flex flex-wrap justify-between gap-1 py-2 text-xs">
                                <span className="font-medium text-neutral-800">{result.business_name || result.domain}</span>
                                <span className="font-mono text-neutral-600">{result.domain}</span>
                              </div>)}
                            </div>
                          </div>}
                        </section>}
                        {results.length === 0
                          ? <p className="text-sm text-neutral-500 py-3">No domain results found yet.</p>
                          : <>
                        <section aria-label="Scrape details" className="rounded-lg border border-neutral-200 bg-neutral-50 p-4">
                          <div className="grid gap-3 sm:grid-cols-3 text-sm">
                            <div><p className="text-xs font-medium text-neutral-500">Scrape type</p><p className="mt-1 font-medium">{run.is_bulk ? "Bulk domains" : "Single domain"}</p></div>
                            <div><p className="text-xs font-medium text-neutral-500">Emails extracted</p><p className="mt-1 font-medium">{run.total_emails.toLocaleString()}</p></div>
                            <div><p className="text-xs font-medium text-neutral-500">Timestamp</p><p className="mt-1 font-medium">{formatDate(run.created_at)}</p></div>
                          </div>
                          <div className="mt-4 border-t border-neutral-200 pt-3">
                            <p className="text-xs font-medium text-neutral-500">Target domains ({results.length})</p>
                            <div className="mt-2 flex flex-wrap gap-2">{results.map((result) => <span key={result.id} className="rounded border border-neutral-200 bg-white px-2 py-1 font-mono text-xs text-neutral-700">{result.domain}</span>)}</div>
                          </div>
                        </section>
                        {results.map((res) => (
                          <div key={res.id} className="border border-neutral-100 rounded-lg p-4">
                            <div className="flex items-center gap-2 mb-3">
                              <Globe size={15} className="text-primary-600 shrink-0" />
                              <div className="min-w-0 flex-1">
                                <span className="block text-[10px] font-semibold uppercase text-neutral-500">Business Name</span>
                                <span className="block truncate text-sm font-medium text-neutral-800">{res.business_name || res.domain}</span>
                                <span className="mt-1 block text-[10px] font-semibold uppercase text-neutral-500">Domain</span>
                                <span className="block truncate font-mono text-xs text-neutral-700">{res.domain}</span>
                                {res.category && <span className="mt-1 block text-xs font-medium text-primary-700">{res.category}</span>}
                                {res.service_summary && <span className="mt-1 block text-sm text-neutral-600">{res.service_summary}</span>}
                              </div>
                              <span
                                className={`text-xs px-2 py-0.5 rounded-full ${
                                  res.status === "completed"
                                    ? "bg-accent-50 text-accent-700"
                                    : res.status === "no_emails"
                                    ? "bg-neutral-100 text-neutral-500"
                                    : "bg-red-50 text-red-600"
                                }`}
                              >
                                {res.emails.length} email{res.emails.length !== 1 ? "s" : ""}
                              </span>
                            </div>
                            {res.status === "failed" && res.error ? (
                              <p className="text-sm text-red-600 flex items-center gap-1.5">
                                <AlertCircle size={14} /> {res.error}
                              </p>
                            ) : res.emails.length === 0 ? (
                              <p className="text-sm text-neutral-500">
                                No emails found. Scanned {res.pages_scanned} page
                                {res.pages_scanned !== 1 ? "s" : ""}.
                              </p>
                            ) : (
                              <div className="grid sm:grid-cols-2 gap-2">
                                {res.emails.map((email) => (
                                  <div
                                    key={email}
                                    className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-neutral-50 border border-neutral-100 hover:border-primary-200 transition-colors"
                                  >
                                    <span className="font-mono text-sm text-neutral-800 truncate">
                                      {email}
                                    </span>
                                    <button
                                      onClick={() => copyEmail(email)}
                                      className="text-neutral-400 hover:text-primary-600 transition-colors shrink-0"
                                      aria-label="Copy email"
                                    >
                                      {copied === email ? (
                                        <Check size={14} className="text-accent-600" />
                                      ) : (
                                        <Copy size={14} />
                                      )}
                                    </button>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        ))}
                          </>}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
