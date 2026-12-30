import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Mail,
  Search,
  Layers,
  Loader2,
  AlertCircle,
  Copy,
  Check,
  Globe,
  FileText,
  Inbox,
} from "lucide-react";
import { useAuth } from "@/lib/auth";
import { BrandMark } from "@/components/BrandMark";
import { scrapeDomains, uniqueScrapedEmails } from "@/lib/scrape";
import { supabase } from "@/lib/supabase";
import { HistoryView } from "@/components/HistoryView";
import { KeywordSearchPanel } from "@/components/KeywordSearchPanel";
import type { CompanyRecord, ScrapeCampaignBatch, ScrapeDomainJob, ScrapeResult, ScrapingRun } from "@/lib/types";

interface DomainResult extends CompanyRecord {
  emails: string[];
  status: string;
  pages_scanned: number;
  error: string | null;
}

interface ScrapeToolProps {
  pendingDomains?: string[];
  pendingIntent?: string;
  onPendingConsumed?: () => void;
  onSendCampaign?: (batch: ScrapeCampaignBatch) => void;
  onSendToVerifier?: (batch: ScrapeCampaignBatch) => void;
}

interface EmailScrapeDashboardSnapshot {
  run: ScrapingRun;
  jobs: ScrapeDomainJob[];
  results: ScrapeResult[];
}

const SCRAPE_DASHBOARD_PAGE_SIZE = 1000;
const TERMINAL_SCRAPE_JOB_STATUSES = new Set(["completed", "no_emails", "not_relevant", "failed"]);
const ACTIVE_SCRAPE_RUN_STATUSES = ["queued", "running", "paused_insufficient_credits"];

async function fetchDashboardJobs(runId: string): Promise<ScrapeDomainJob[]> {
  const jobs: ScrapeDomainJob[] = [];
  for (let offset = 0; ; offset += SCRAPE_DASHBOARD_PAGE_SIZE) {
    const { data, error } = await supabase
      .from("scrape_domain_jobs")
      .select("*")
      .eq("run_id", runId)
      .order("ordinal", { ascending: true })
      .range(offset, offset + SCRAPE_DASHBOARD_PAGE_SIZE - 1);
    if (error) throw new Error(`Could not load scrape activity: ${error.message}`);
    const page = (data as ScrapeDomainJob[]) ?? [];
    jobs.push(...page);
    if (page.length < SCRAPE_DASHBOARD_PAGE_SIZE) return jobs;
  }
}

async function fetchDashboardResults(runId: string): Promise<ScrapeResult[]> {
  const results: ScrapeResult[] = [];
  for (let offset = 0; ; offset += SCRAPE_DASHBOARD_PAGE_SIZE) {
    const { data, error } = await supabase
      .from("scrape_results")
      .select("*")
      .eq("run_id", runId)
      .order("created_at", { ascending: true })
      .range(offset, offset + SCRAPE_DASHBOARD_PAGE_SIZE - 1);
    if (error) throw new Error(`Could not load scrape results: ${error.message}`);
    const page = (data as ScrapeResult[]) ?? [];
    results.push(...page);
    if (page.length < SCRAPE_DASHBOARD_PAGE_SIZE) return results;
  }
}

async function fetchEmailScrapeDashboards(
  userId: string,
  runId: string | null,
): Promise<{ snapshots: EmailScrapeDashboardSnapshot[]; hasActiveRuns: boolean; error: string | null }> {
  const activeRuns: ScrapingRun[] = [];
  for (let offset = 0; ; offset += SCRAPE_DASHBOARD_PAGE_SIZE) {
    const { data, error } = await supabase
      .from("scraping_runs")
      .select("*")
      .eq("user_id", userId)
      .eq("source_type", "website")
      .in("status", ACTIVE_SCRAPE_RUN_STATUSES)
      .order("created_at", { ascending: true })
      .range(offset, offset + SCRAPE_DASHBOARD_PAGE_SIZE - 1);
    if (error) throw new Error(`Could not load active scrape batches: ${error.message}`);
    const page = (data as ScrapingRun[]) ?? [];
    activeRuns.push(...page);
    if (page.length < SCRAPE_DASHBOARD_PAGE_SIZE) break;
  }

  const { data: latestData, error: latestError } = await supabase
    .from("scraping_runs")
    .select("*")
    .eq("user_id", userId)
    .eq("source_type", "website")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (latestError) throw new Error(`Could not load the latest scrape batch: ${latestError.message}`);

  const runsById = new Map(activeRuns.map((run) => [run.id, run]));
  if (latestData) runsById.set(latestData.id, latestData as ScrapingRun);
  if (runId && !runsById.has(runId)) {
    const { data, error } = await supabase
      .from("scraping_runs")
      .select("*")
      .eq("user_id", userId)
      .eq("source_type", "website")
      .eq("id", runId)
      .maybeSingle();
    if (error) throw new Error(`Could not load the requested scrape batch: ${error.message}`);
    if (data) runsById.set(data.id, data as ScrapingRun);
  }

  const runs = [...runsById.values()].sort(
    (left, right) => new Date(left.created_at).getTime() - new Date(right.created_at).getTime(),
  );
  let firstPayloadError: string | null = null;
  const snapshots = (await Promise.all(runs.map(async (run) => {
    try {
      const [jobs, results] = await Promise.all([
        fetchDashboardJobs(run.id),
        fetchDashboardResults(run.id),
      ]);
      return { run, jobs, results };
    } catch (loadError) {
      firstPayloadError ??= loadError instanceof Error ? loadError.message : "Could not load scrape activity.";
      return null;
    }
  }))).filter((snapshot): snapshot is EmailScrapeDashboardSnapshot => snapshot !== null);

  return {
    snapshots,
    hasActiveRuns: activeRuns.length > 0,
    error: firstPayloadError,
  };
}

function formatScrapeTimestamp(value: string | null | undefined): string {
  if (!value) return "—";
  const timestamp = new Date(value);
  return Number.isNaN(timestamp.getTime()) ? "—" : timestamp.toLocaleString();
}

function getScrapeResultStatus(job: ScrapeDomainJob, result: ScrapeResult | undefined): string {
  const error = result?.error ?? job.error;
  if (job.status === "processing") return "PROCESSING";
  if (job.status === "queued") return "QUEUED";
  if (isIncompleteScrapeError(error)) return uniqueScrapedEmails(result?.emails ?? []).length ? "PARTIAL" : "INCOMPLETE";
  if (job.status === "failed") return isInvalidScrapeInput(error) ? "INVALID" : "UNREACHABLE";
  if (uniqueScrapedEmails(result?.emails ?? []).length) return "VALID";
  if (["completed", "no_emails", "not_relevant"].includes(job.status)) return "NO EMAIL";
  return job.status.replace(/_/g, " ").toUpperCase();
}

function BrandedScrapePreloader({ target }: { target: string }) {
  return (
    <div className="flex flex-col items-center justify-center py-5 text-center" role="status" aria-live="polite" aria-busy="true">
      <div className="relative mb-3 flex h-16 w-16 items-center justify-center">
        <div className="domain-preloader-ring absolute inset-0 animate-spin rounded-full border-2 border-primary-200 border-t-primary-600" style={{ animationDuration: "2.2s" }} />
        <BrandMark markClassName="relative h-10 w-10 rounded-xl bg-white p-1 shadow-sm" nameClassName="sr-only" />
      </div>
      <p className="font-medium text-neutral-800">Processing the domain queue</p>
      <p className="mt-1 break-all text-sm text-neutral-600">{target}</p>
    </div>
  );
}

function EmailScrapeDashboard({
  snapshot,
  queueProgress,
  error,
}: {
  snapshot: EmailScrapeDashboardSnapshot | null;
  queueProgress: { queuedDomains: number; totalDomains: number } | null;
  error: string | null;
}) {
  if (!snapshot && !queueProgress && !error) return null;

  if (queueProgress) {
    const progress = queueProgress.totalDomains
      ? Math.min(100, Math.round((queueProgress.queuedDomains / queueProgress.totalDomains) * 100))
      : 0;
    return (
      <section aria-label="Email extraction dashboard" className="email-extraction-dashboard mb-6 overflow-hidden rounded-2xl border border-neutral-300 bg-white p-5 text-neutral-900 shadow-sm sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-bold">Extraction dashboard</h2>
            <p className="mt-1 text-sm text-neutral-600">Queueing {queueProgress.totalDomains.toLocaleString()} domains</p>
          </div>
          <span className="rounded-full bg-blue-100 px-3 py-1 text-xs font-bold tracking-wide text-blue-800">RUNNING</span>
        </div>
        <BrandedScrapePreloader target={`${queueProgress.totalDomains.toLocaleString()} domains`} />
        <div className="flex justify-between gap-3 text-xs font-medium text-neutral-600">
          <span>{progress}% queued</span>
          <span>{queueProgress.queuedDomains.toLocaleString()} / {queueProgress.totalDomains.toLocaleString()} domains</span>
        </div>
        <div className="mt-2 h-2.5 overflow-hidden rounded-full border border-neutral-200 bg-white" role="progressbar" aria-label="Domains queued" aria-valuenow={queueProgress.queuedDomains} aria-valuemin={0} aria-valuemax={queueProgress.totalDomains}>
          <div className="h-full rounded-full bg-blue-600 transition-all duration-500" style={{ width: `${progress}%` }} />
        </div>
      </section>
    );
  }
  if (!snapshot) {
    return <p role="alert" className="mb-6 rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800">{error}</p>;
  }

  const { run, jobs, results } = snapshot;
  const resultsByJobId = new Map<string, ScrapeResult>();
  for (const result of results) {
    if (result.job_id) resultsByJobId.set(result.job_id, result);
  }
  const resultsByDomain = new Map(results.filter((result) => !result.job_id).map((result) => [result.domain, result]));
  const terminalJobs = jobs.filter((job) => TERMINAL_SCRAPE_JOB_STATUSES.has(job.status));
  const processedDomains = terminalJobs.length;
  const totalDomains = jobs.length;
  const uniqueEmails = uniqueScrapedEmails(results.flatMap((result) => result.emails));
  const domainsWithEmails = results.filter((result) => uniqueScrapedEmails(result.emails).length > 0).length;
  const noEmailDomains = terminalJobs.filter((job) => {
    const result = resultsByJobId.get(job.id);
    return uniqueScrapedEmails(result?.emails ?? []).length === 0 &&
      ["completed", "no_emails", "not_relevant"].includes(job.status);
  }).length;
  const unreachableDomains = terminalJobs.filter((job) => {
    const result = resultsByJobId.get(job.id);
    const error = result?.error ?? job.error;
    return job.status === "failed" && !isIncompleteScrapeError(error) && !isInvalidScrapeInput(error);
  }).length;
  const creditsConsumed = jobs.filter((job) => job.credit_charged).length;
  const isActive = ["queued", "running", "paused_insufficient_credits"].includes(run.status);
  const hasPartialResults = terminalJobs.some((job) => job.status === "failed") ||
    results.some((result) => isIncompleteScrapeError(result.error));
  const status = run.status === "queued"
    ? "RUNNING"
    : run.status === "running"
      ? processedDomains > 0 ? "PROCESSING" : "RUNNING"
      : run.status === "completed"
        ? hasPartialResults ? "PARTIAL" : "COMPLETED"
        : run.status === "paused_insufficient_credits" ? "PARTIAL" : "PARTIAL";
  const progress = totalDomains
    ? Math.min(100, Math.round((processedDomains / totalDomains) * 100))
    : run.status === "completed" ? 100 : 0;
  const statusStyles = status === "COMPLETED"
    ? "bg-green-100 text-green-800"
    : status === "PARTIAL"
      ? "bg-amber-100 text-amber-800"
      : "bg-blue-100 text-blue-800";
  const latestUpdatedAt = [run.created_at, ...jobs.map((job) => job.updated_at), ...results.map((result) => result.created_at)]
    .filter((value): value is string => Boolean(value))
    .sort((left, right) => new Date(right).getTime() - new Date(left).getTime())[0] ?? run.created_at;
  const activityJobs = jobs
    .filter((job) => job.status !== "queued")
    .sort((left, right) => new Date(right.updated_at ?? 0).getTime() - new Date(left.updated_at ?? 0).getTime())
    .slice(0, 50);
  const sourceLabel = run.batch_label || run.source_query || run.domain || "Email scrape batch";

  return (
    <section aria-label="Email extraction dashboard" className="email-extraction-dashboard mb-6 overflow-hidden rounded-2xl border border-neutral-300 bg-white p-5 text-neutral-900 shadow-sm sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-lg font-bold">Extraction dashboard</h2>
          <p className="mt-1 truncate text-sm text-neutral-600" title={sourceLabel}>{sourceLabel}</p>
        </div>
        <span className={`rounded-full px-3 py-1 text-xs font-bold tracking-wide ${statusStyles}`}>{status}</span>
      </div>

      <div className="mt-5 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <div className="rounded-xl border border-blue-200 bg-white p-4">
          <p className="text-xs font-bold uppercase tracking-wide text-blue-800">Valid emails found</p>
          <p className="mt-1 text-2xl font-bold text-blue-900">{uniqueEmails.length.toLocaleString()}</p>
          <p className="text-xs text-blue-800">Unique addresses</p>
        </div>
        <div className="rounded-xl border border-neutral-300 bg-white p-4">
          <p className="text-xs font-bold uppercase tracking-wide text-neutral-600">Domains processed</p>
          <p className="mt-1 text-2xl font-bold text-neutral-900">{processedDomains.toLocaleString()} <span className="text-base font-medium text-neutral-500">/ {totalDomains.toLocaleString()}</span></p>
          <p className="text-xs text-neutral-600">Terminal domain attempts</p>
        </div>
        <div className="rounded-xl border border-violet-200 bg-white p-4">
          <p className="text-xs font-bold uppercase tracking-wide text-violet-800">Domains with emails</p>
          <p className="mt-1 text-2xl font-bold text-violet-900">{domainsWithEmails.toLocaleString()}</p>
          <p className="text-xs text-violet-800">No email {noEmailDomains.toLocaleString()} · unreachable {unreachableDomains.toLocaleString()}</p>
        </div>
        <div className="rounded-xl border border-green-200 bg-white p-4">
          <p className="text-xs font-bold uppercase tracking-wide text-green-800">Total credits consumed</p>
          <p className="mt-1 text-2xl font-bold text-green-900">{creditsConsumed.toLocaleString()}</p>
          <p className="text-xs text-green-800">Charged domain attempts</p>
        </div>
      </div>

      {isActive && <BrandedScrapePreloader target={sourceLabel} />}

      <div className="mt-4 grid gap-2 rounded-xl border border-neutral-200 bg-white p-3 text-sm sm:grid-cols-2">
        <p><span className="font-semibold">Started:</span> {formatScrapeTimestamp(run.created_at)}</p>
        <p><span className="font-semibold">Last updated:</span> {formatScrapeTimestamp(latestUpdatedAt)}</p>
      </div>

      <div className="mt-4">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-sm font-semibold">
          <span>{progress}% complete</span>
          <span className="text-neutral-600">{processedDomains.toLocaleString()} / {totalDomains.toLocaleString()} domains processed</span>
        </div>
        <div className="h-3 overflow-hidden rounded-full border border-neutral-200 bg-white" role="progressbar" aria-label="Domain processing progress" aria-valuenow={processedDomains} aria-valuemin={0} aria-valuemax={totalDomains}>
          <div className="h-full rounded-full bg-blue-600 transition-all duration-500" style={{ width: `${progress}%` }} />
        </div>
      </div>

      <div className="mt-5">
        <div className="mb-2 flex items-center justify-between gap-2">
          <h3 className="text-sm font-bold">Activity log</h3>
          <span className="text-xs text-neutral-500">Latest {activityJobs.length} attempts</span>
        </div>
        {activityJobs.length === 0 ? (
          <p className="rounded-lg border border-dashed border-neutral-300 bg-white px-3 py-4 text-sm text-neutral-500">Waiting for the first domain to start.</p>
        ) : (
          <ol className="max-h-72 divide-y divide-neutral-200 overflow-y-auto rounded-xl border border-neutral-200 bg-white">
            {activityJobs.map((job) => {
              const result = resultsByJobId.get(job.id) ?? resultsByDomain.get(job.domain);
              const emails = uniqueScrapedEmails(result?.emails ?? []);
              const statusLabel = getScrapeResultStatus(job, result);
              const statusClass = statusLabel === "VALID"
                ? "text-green-700"
                : statusLabel === "UNREACHABLE" || statusLabel === "INVALID"
                  ? "text-red-700"
                  : statusLabel === "NO EMAIL"
                    ? "text-neutral-600"
                    : statusLabel === "PARTIAL" || statusLabel === "INCOMPLETE"
                      ? "text-amber-700"
                      : "text-blue-700";
              return <li key={job.id} className="px-3 py-2.5 text-sm">
                <p className="break-words">
                  <time className="text-xs text-neutral-500">{formatScrapeTimestamp(job.updated_at ?? result?.created_at)}</time>
                  <span className="mx-1.5 text-neutral-400">·</span>
                  <span className="font-mono font-medium">{job.domain || job.input}</span>
                  <span className="mx-1.5 text-neutral-400">·</span>
                  <span className={`font-semibold ${statusClass}`}>{statusLabel}</span>
                  <span className="mx-1.5 text-neutral-400">·</span>
                  <span>{emails.length} {emails.length === 1 ? "email" : "emails"} {job.status === "processing" ? "found so far" : "found"}</span>
                </p>
                {emails.length > 0 && <p className="mt-1 break-all text-xs text-neutral-600">{emails.join(", ")}</p>}
              </li>;
            })}
          </ol>
        )}
      </div>
      {error && <p role="alert" className="mt-4 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800">{error}</p>}
    </section>
  );
}

function isInvalidScrapeInput(error: string | null): boolean {
  return Boolean(error && /enter a domain|valid public domain|valid website url|only public http/i.test(error));
}

function isIncompleteScrapeError(error: string | null): boolean {
  return Boolean(error?.startsWith("Crawl incomplete:"));
}

export function ScrapeTool({ pendingDomains, pendingIntent, onPendingConsumed, onSendCampaign, onSendToVerifier }: ScrapeToolProps) {
  const { session } = useAuth();
  const userId = session?.user.id ?? null;
  const [activeTab, setActiveTab] = useState<"single" | "bulk" | "history">("single");
  const [inputMode, setInputMode] = useState<"single" | "bulk">("single");
  const [singleDomain, setSingleDomain] = useState("");
  const [bulkInput, setBulkInput] = useState("");
  const [automaticIntent, setAutomaticIntent] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [queueNotice, setQueueNotice] = useState<string | null>(null);
  const [queueProgress, setQueueProgress] = useState<{
    queuedDomains: number;
    totalDomains: number;
  } | null>(null);
  const [results, setResults] = useState<DomainResult[] | null>(null);
  const [dashboardRunId, setDashboardRunId] = useState<string | null>(null);
  const [dashboardSnapshots, setDashboardSnapshots] = useState<EmailScrapeDashboardSnapshot[]>([]);
  const [dashboardError, setDashboardError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const hydrateDashboardFromHistory = useCallback((snapshots: EmailScrapeDashboardSnapshot[]) => {
    const userSnapshots = snapshots.filter((snapshot) => snapshot.run.user_id === userId);
    if (!userSnapshots.length || (dashboardRunId && !userSnapshots.some((snapshot) => snapshot.run.id === dashboardRunId))) return;
    setDashboardSnapshots(userSnapshots);
  }, [dashboardRunId, userId]);

  useEffect(() => {
    if (!userId) {
      setDashboardSnapshots([]);
      setDashboardError(null);
      return;
    }

    let cancelled = false;
    let timerId: number | undefined;
    const refresh = async () => {
      try {
        const refreshResult = await fetchEmailScrapeDashboards(userId, dashboardRunId);
        if (cancelled) return;
        if (refreshResult.snapshots.length || !refreshResult.error) {
          setDashboardSnapshots(refreshResult.snapshots);
        }
        setDashboardError(refreshResult.error);
        if (refreshResult.hasActiveRuns) timerId = window.setTimeout(refresh, 5000);
      } catch (loadError) {
        if (cancelled) return;
        setDashboardError(loadError instanceof Error ? loadError.message : "Could not load scrape activity.");
        timerId = window.setTimeout(refresh, 8000);
      }
    };

    void refresh();
    return () => {
      cancelled = true;
      if (timerId !== undefined) window.clearTimeout(timerId);
    };
  }, [userId, dashboardRunId]);

  useEffect(() => {
    setDashboardRunId(null);
    setDashboardSnapshots([]);
    setDashboardError(null);
  }, [userId]);

  useEffect(() => {
    if (pendingDomains && pendingDomains.length > 0) {
      setActiveTab("bulk");
      setInputMode("bulk");
      setBulkInput(pendingDomains.join("\n"));
      setAutomaticIntent(pendingIntent ?? "");
      onPendingConsumed?.();
    }
  }, [pendingDomains, pendingIntent, onPendingConsumed]);

  const domains = useMemo(() => {
    if (inputMode === "single") return [singleDomain.trim()].filter(Boolean);
    return bulkInput
      .replace(/(?=https?:\/\/)/gi, "\n")
      .split(/[\n,;\s]+/)
      .map((domain) => domain.trim())
      .filter(Boolean);
  }, [inputMode, bulkInput, singleDomain]);

  const handleScrape = async () => {
    if (domains.length === 0) {
      setError("Please enter at least one domain.");
      return;
    }
    setError(null);
    setQueueNotice(null);
    setLoading(true);
    setResults(null);
    setDashboardError(null);

    const batchLabel = domains.length > 1 ? `Bulk Domains ${new Date().toISOString()}` : undefined;
    let queuedDomains = 0;
    setQueueProgress({
      queuedDomains,
      totalDomains: domains.length,
    });
    try {
      if (!session) throw new Error("Sign in to start a scrape batch.");
      const queued = await scrapeDomains(domains, session.access_token, {
        intent: automaticIntent || undefined,
        sourceQuery: batchLabel,
        batchLabel,
      });
      queuedDomains = queued.total_domains;
      setDashboardRunId(queued.run_id);
      setQueueProgress({ queuedDomains, totalDomains: domains.length });
      if (queuedDomains !== domains.length) {
        throw new Error(`The queue confirmed ${queuedDomains} of ${domains.length} domains. Check history before retrying.`);
      }
      window.dispatchEvent(new Event("credits-updated"));
      setQueueNotice(null);
      setQueueProgress(null);
      setActiveTab("history");
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not queue the scrape batch.";
      if (queuedDomains > 0) {
        window.dispatchEvent(new Event("credits-updated"));
        setQueueProgress(null);
        setQueueNotice(
          `${queuedDomains.toLocaleString()} of ${domains.length.toLocaleString()} domains were confirmed queued. The remaining ${(domains.length - queuedDomains).toLocaleString()} were not confirmed queued.`,
        );
        setError(`${message} Check history before retrying; a connection failure may have queued the current batch.`);
      } else {
        setQueueProgress(null);
        setError(message);
      }
    } finally {
      setLoading(false);
    }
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

  const copyAll = async (emails: string[]) => {
    try {
      await navigator.clipboard.writeText(emails.join("\n"));
      setCopied(`all-${emails[0]}`);
      setTimeout(() => setCopied(null), 1500);
    } catch {
      // clipboard unavailable
    }
  };

  const totalDomains = results?.length ?? 0;
  const totalEmails = uniqueScrapedEmails(results?.flatMap((result) => result.emails) ?? []).length;
  const successfulDomains = results?.filter((result) => uniqueScrapedEmails(result.emails).length > 0).length ?? 0;
  const noEmailDomains = results?.filter((result) => result.status === "no_emails").length ?? 0;
  const notRelevantDomains = results?.filter((result) => result.status === "not_relevant").length ?? 0;
  const invalidDomains = results?.filter((result) => result.status === "failed" && isInvalidScrapeInput(result.error)).length ?? 0;
  const incompleteDomains = results?.filter((result) => isIncompleteScrapeError(result.error)).length ?? 0;
  const failedDomains = results?.filter((result) =>
    result.status === "failed" && !isInvalidScrapeInput(result.error) && !isIncompleteScrapeError(result.error),
  ).length ?? 0;
  const visibleDashboardSnapshots = dashboardSnapshots
    .filter((snapshot) => snapshot.run.user_id === userId)
    .sort((left, right) => new Date(left.run.created_at).getTime() - new Date(right.run.created_at).getTime());

  return (
    <div className="email-scraper-page w-full px-4 sm:px-6 lg:px-8 py-10 animate-fade-in">
      <div className="mb-8">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-3xl font-bold">Scrape emails</h1>
        </div>
        <p className="text-neutral-600">
          Enter a domain or a list of domains. We'll crawl each one and extract every
          reachable email address. Scrape jobs run on the server, so they continue if you
          leave this page. Each domain uses 1 credit.
        </p>
      </div>

      {/* Mode toggle */}
      <nav role="tablist" aria-label="Email scraper sections" className="mb-6 flex flex-wrap gap-1 border-b border-neutral-200">
        {([
          ["single", "Single domain", <Search size={16} />],
          ["bulk", "Bulk domains", <Layers size={16} />],
          ["history", "Email scraper history", <Inbox size={16} />],
        ] as const).map(([tab, label, icon]) => <button
          key={tab}
          role="tab"
          aria-selected={activeTab === tab}
          onClick={() => {
            setActiveTab(tab);
            if (tab !== "history") setInputMode(tab);
          }}
          className={`inline-flex items-center gap-2 px-4 py-3 border-b-2 text-sm font-medium ${activeTab === tab ? "border-primary-600 text-primary-700" : "border-transparent text-neutral-500 hover:text-neutral-800"}`}
        >{icon}{label}</button>)}
      </nav>

      {/* Input */}
      <div className="bg-white rounded-2xl border border-neutral-200 p-6 mb-6">
        {inputMode === "single" ? (
          <div>
            <label className="block text-sm font-medium text-neutral-700 mb-2">
              Domain to analyze
            </label>
            <div className="flex flex-col sm:flex-row gap-3">
              <div className="flex-1 relative">
                <Globe
                  size={18}
                  className="absolute left-3 top-1/2 -translate-y-1/2 text-neutral-400"
                />
                <input
                  type="text"
                  value={singleDomain}
                  onChange={(e) => { setSingleDomain(e.target.value); setAutomaticIntent(""); }}
                  onKeyDown={(e) => e.key === "Enter" && !loading && handleScrape()}
                  placeholder="example.com"
                  className="w-full pl-10 pr-4 py-3 rounded-lg border border-neutral-200 focus:border-primary-500 focus:ring-2 focus:ring-primary-100 outline-none transition-all font-mono text-sm"
                />
              </div>
              <button
                onClick={handleScrape}
                disabled={loading}
                className="flex items-center justify-center gap-2 bg-primary-600 hover:bg-primary-700 disabled:opacity-60 text-white font-medium px-6 py-3 rounded-lg transition-colors"
              >
                {loading ? (
                  <Loader2 size={18} className="animate-spin" />
                ) : (
                  <Mail size={18} />
                )}
                {loading ? "Queueing..." : "Extract emails"}
              </button>
            </div>
          </div>
        ) : (
          <div>
            <label className="block text-sm font-medium text-neutral-700 mb-2">
              Domains to analyze — one per line, or comma/space separated
            </label>
            <textarea
              value={bulkInput}
              onChange={(e) => { setBulkInput(e.target.value); setAutomaticIntent(""); }}
              placeholder={"Paste domains here, for example:\nexample.com\nanother.org third-company.co"}
              rows={7}
              disabled={loading}
              className="w-full px-4 py-3 rounded-lg border border-neutral-200 focus:border-primary-500 focus:ring-2 focus:ring-primary-100 outline-none transition-all font-mono text-sm resize-y"
            />
            <p className="mt-2 text-xs text-neutral-500">Repeated domains are retained and queued as separate entries.</p>
            <div className="flex items-center justify-between mt-3">
              <span className="text-sm text-neutral-400">
                {domains.length === 0
                  ? "Paste domains to begin"
                  : `${domains.length.toLocaleString()} domain${domains.length !== 1 ? "s" : ""} detected`}
              </span>
              <button
                onClick={handleScrape}
                disabled={loading || domains.length === 0}
                className="flex items-center justify-center gap-2 bg-primary-600 hover:bg-primary-700 disabled:opacity-60 text-white font-medium px-6 py-3 rounded-lg transition-colors"
              >
                {loading ? (
                  <Loader2 size={18} className="animate-spin" />
                ) : (
                  <Layers size={18} />
                )}
                {loading ? "Queueing..." : "Scrape all domains"}
              </button>
            </div>
          </div>
        )}
      </div>

      {activeTab !== "history" && <KeywordSearchPanel
        destination="email-domain"
        onUseResult={(result) => {
          try {
            setSingleDomain(new URL(result.link).hostname.replace(/^www\./, ""));
            setInputMode("single");
            setActiveTab("single");
            setError(null);
          } catch {
            setError("This search result does not have a valid website address.");
          }
        }}
      />}

      {error && (
        <div className="flex items-start gap-3 bg-red-50 border border-red-200 rounded-xl px-4 py-3 mb-6 animate-slide-in">
          <AlertCircle size={20} className="text-red-600 shrink-0 mt-0.5" />
          <div>
            <p className="font-medium text-red-800 text-sm">Scraping error</p>
            <p className="text-red-700 text-sm mt-0.5">{error}</p>
          </div>
        </div>
      )}

      {queueNotice && (
        <div role="status" className="mb-6 rounded-xl border border-primary-200 bg-white px-4 py-3 text-sm text-primary-800">
          {queueNotice}
        </div>
      )}

      {queueProgress && <EmailScrapeDashboard snapshot={null} queueProgress={queueProgress} error={null} />}
      {visibleDashboardSnapshots.map((snapshot) => (
        <EmailScrapeDashboard key={snapshot.run.id} snapshot={snapshot} queueProgress={null} error={null} />
      ))}
      {dashboardError && <EmailScrapeDashboard snapshot={null} queueProgress={null} error={dashboardError} />}

      {/* Results */}
      {results && !loading && activeTab !== "history" && (
        <div className="space-y-4 animate-fade-in">
          <div className="flex items-center justify-between bg-white rounded-2xl border border-neutral-200 px-6 py-4">
            <div className="flex items-center gap-6">
              <div>
                <div className="text-2xl font-bold text-primary-600">{totalEmails}</div>
                <div className="text-xs text-neutral-500 uppercase tracking-wide">emails found</div>
              </div>
              <div className="h-10 w-px bg-neutral-200" />
              <div>
                <div className="text-2xl font-bold text-neutral-800">{totalDomains}</div>
                <div className="text-xs text-neutral-500 uppercase tracking-wide">domains scanned</div>
              </div>
            </div>
            <button
              onClick={() => setActiveTab("history")}
              className="text-sm font-medium text-primary-600 hover:text-primary-700 flex items-center gap-1.5"
            >
              View history
            </button>
          </div>

          <section aria-label="Batch result summary" className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
            {[
              ["Domains with emails", successfulDomains, "text-green-700"],
              ["Active — no email found", noEmailDomains + notRelevantDomains, "text-neutral-700"],
              ["Scan incomplete", incompleteDomains, "text-amber-700"],
              ["Inactive / unreachable", failedDomains, "text-red-700"],
              ["Invalid inputs", invalidDomains, "text-neutral-700"],
              ["Total emails found", totalEmails, "text-primary-700"],
            ].map(([label, count, color]) => <div key={label} className="rounded-lg border border-neutral-200 bg-white p-4">
              <p className="text-xs text-neutral-500">{label}</p><p className={`mt-1 text-xl font-semibold ${color}`}>{Number(count).toLocaleString()}</p>
            </div>)}
          </section>

          {results.length === 0 ? (
            <div className="bg-white rounded-2xl border border-neutral-200 p-10 text-center">
              <Inbox size={36} className="text-neutral-300 mx-auto mb-3" />
              <p className="text-neutral-500">No results returned.</p>
            </div>
          ) : (
            <div className="overflow-x-auto rounded-2xl border border-neutral-200 bg-white">
              <table className="w-full min-w-[720px] text-left">
                <thead className="bg-white text-xs font-semibold uppercase tracking-wide text-neutral-500">
                  <tr><th className="px-4 py-3">Domain</th><th className="px-4 py-3">Status</th><th className="px-4 py-3">Extracted emails</th></tr>
                </thead>
                <tbody className="divide-y divide-neutral-200">
                  {results.map((r, index) => {
                    const emails = uniqueScrapedEmails(r.emails);
                    const status = isIncompleteScrapeError(r.error)
                      ? "PARTIAL"
                      : r.status === "failed"
                        ? isInvalidScrapeInput(r.error) ? "INVALID INPUT" : "INACTIVE / UNREACHABLE"
                        : emails.length > 0 ? "VALID" : "NO EMAIL FOUND";
                    const statusClass = status === "VALID"
                      ? "bg-green-100 text-green-800"
                      : status === "INACTIVE / UNREACHABLE"
                        ? "bg-red-100 text-red-800"
                        : status === "PARTIAL"
                          ? "bg-amber-100 text-amber-800"
                          : "bg-neutral-100 text-neutral-700";
                    return <tr key={`${r.domain}-${index}`} className="align-top">
                      <td className="px-4 py-4">
                        <div className="flex items-start gap-2">
                          <Globe size={16} className="mt-0.5 shrink-0 text-primary-600" />
                          <div className="min-w-0">
                            <p className="font-medium text-neutral-900">{r.business_name || r.domain}</p>
                            <p className="break-all font-mono text-xs text-neutral-500">{r.domain}</p>
                            {r.category && <p className="mt-1 text-xs font-medium text-primary-700">{r.category}</p>}
                            {r.service_summary && <p className="mt-1 text-xs text-neutral-600">{r.service_summary}</p>}
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-4">
                        <span className={`inline-flex rounded-full px-2.5 py-1 text-xs font-semibold ${statusClass}`}>{status}</span>
                        <p className="mt-2 flex items-center gap-1 text-xs text-neutral-500"><FileText size={13} />{r.pages_scanned} pages</p>
                        {r.error && <p className="mt-2 max-w-xs text-xs text-red-700">{r.error}</p>}
                      </td>
                      <td className="px-4 py-4">
                        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                          <span className="rounded-full bg-blue-50 px-2.5 py-1 text-xs font-semibold text-blue-800">{emails.length} {emails.length === 1 ? "email" : "emails"}</span>
                          {emails.length > 0 && <button type="button" onClick={() => void copyAll(emails)} className="text-xs font-semibold text-primary-700 hover:text-primary-800">
                            {copied === `all-${emails[0]}` ? "Copied" : "Copy all"}
                          </button>}
                        </div>
                        {emails.length > 0 ? <ul className="space-y-1.5">
                          {emails.map((email) => <li key={email} className="flex items-center justify-between gap-2 rounded-lg border border-neutral-100 bg-white px-2.5 py-2">
                            <span className="break-all font-mono text-xs text-neutral-800">{email}</span>
                            <button type="button" onClick={() => void copyEmail(email)} className="shrink-0 text-neutral-500 hover:text-primary-700" aria-label={`Copy ${email}`}>
                              {copied === email ? <Check size={14} className="text-green-700" /> : <Copy size={14} />}
                            </button>
                          </li>)}
                        </ul> : <p className="text-sm text-neutral-500">No emails extracted from this domain.</p>}
                      </td>
                    </tr>;
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
      <div className="border-t border-neutral-200 pt-6"><HistoryView sourceType="website" title="Email scraper history" onSendCampaign={onSendCampaign} onSendToVerifier={onSendToVerifier} onWebsiteDashboardSnapshots={hydrateDashboardFromHistory} /></div>
    </div>
  );
}
