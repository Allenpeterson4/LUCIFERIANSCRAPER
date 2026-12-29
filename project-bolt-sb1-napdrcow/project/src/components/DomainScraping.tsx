import { useCallback, useEffect, useRef, useState } from "react";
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
  CheckSquare,
  Square,
  ArrowRight,
  Store,
  Building2,
  Layers,
} from "lucide-react";
import { useAuth } from "@/lib/auth";
import { supabase } from "@/lib/supabase";
import { extractDomainDirectory, previewDomainDirectory, type DirectoryPreview } from "@/lib/parse";
import type { DomainParseActivity, DomainParsingRun, DomainParseResult, ParseDomainsResponse } from "@/lib/types";
import type { ScrapeCampaignBatch } from "@/lib/types";
import type { View } from "@/components/Header";
import { HistoryView } from "@/components/HistoryView";
import { KeywordSearchPanel } from "@/components/KeywordSearchPanel";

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

function statusLabel(status: string) {
  return status.charAt(0).toUpperCase() + status.slice(1);
}

export function DomainScraping({ onSendToScraper, onSendCampaign }: DomainScrapingProps) {
  const { session } = useAuth();
  const [url, setUrl] = useState("");
  const urlInputRef = useRef<HTMLInputElement>(null);
  const previewRequestIdRef = useRef(0);
  const [loading, setLoading] = useState(false);
  const [loadingAction, setLoadingAction] = useState<"preview" | "extract">("preview");
  const [error, setError] = useState<string | null>(null);
  const [errorAction, setErrorAction] = useState<"preview" | "extract">("preview");
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [directoryPreview, setDirectoryPreview] = useState<DirectoryPreview | null>(null);
  const [parseResult, setParseResult] = useState<ParseDomainsResponse | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const [runs, setRuns] = useState<DomainParsingRun[]>([]);
  const [resultsByRun, setResultsByRun] = useState<Record<string, DomainParseResult[]>>({});
  const [activitiesByRun, setActivitiesByRun] = useState<Record<string, DomainParseActivity[]>>({});
  const [activeRun, setActiveRun] = useState<DomainParsingRun | null>(null);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [expandedRun, setExpandedRun] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [websiteHistoryOpen, setWebsiteHistoryOpen] = useState(false);
  const parsedListings = Array.isArray(parseResult?.domains) ? parseResult.domains : [];

  const loadHistory = useCallback(async (showLoading = true) => {
    if (showLoading) setHistoryLoading(true);
    try {
      const { data, error: historyError } = await supabase
        .from("domain_parsing_runs")
        .select("*")
        .order("created_at", { ascending: false });
      if (historyError) throw historyError;
      const nextRuns = (data as DomainParsingRun[]) ?? [];
      setHistoryError(null);
      setRuns(nextRuns);
      setActiveRun((current) => {
        if (current) return nextRuns.find((run) => run.id === current.id) ?? current;
        return nextRuns.find((run) => run.status === "queued" || run.status === "running") ?? null;
      });
    } catch (historyError) {
      setHistoryError(historyError instanceof Error ? historyError.message : "Could not load domain extraction history.");
    } finally {
      setHistoryLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadHistory();
    const intervalId = window.setInterval(() => void loadHistory(false), 5000);
    return () => window.clearInterval(intervalId);
  }, [loadHistory]);

  const loadRunResults = async (runId: string) => {
    if (resultsByRun[runId]) return;
    const { data } = await supabase
      .from("domain_parse_results")
      .select("*")
      .eq("run_id", runId)
      .order("ordinal", { ascending: true, nullsFirst: false });
    if (data) {
      setResultsByRun((prev) => ({ ...prev, [runId]: data as DomainParseResult[] }));
    } else {
      setHistoryError("Could not load the domains from this run.");
    }
  };

  const loadRunActivity = async (runId: string) => {
    const { data, error: activityError } = await supabase
      .from("domain_parse_activity")
      .select("*")
      .eq("run_id", runId)
      .order("created_at", { ascending: false });
    if (activityError) {
      setHistoryError(activityError.message);
      return;
    }
    setActivitiesByRun((prev) => ({ ...prev, [runId]: (data as DomainParseActivity[] ?? []).reverse() }));
  };

  const activeRunId = activeRun?.id;
  const activeRunStatus = activeRun?.status;

  useEffect(() => {
    if (!activeRunId || (activeRunStatus !== "queued" && activeRunStatus !== "running")) return;
    let cancelled = false;
    const runId = activeRunId;

    const refreshActiveRun = async () => {
      const [runResponse, resultsResponse, activityResponse] = await Promise.all([
        supabase.from("domain_parsing_runs").select("*").eq("id", runId).maybeSingle(),
        supabase.from("domain_parse_results").select("*").eq("run_id", runId).order("ordinal", { ascending: true, nullsFirst: false }),
        supabase.from("domain_parse_activity").select("*").eq("run_id", runId).order("created_at", { ascending: false }),
      ]);
      if (cancelled) return;
      const queryError = runResponse.error ?? resultsResponse.error ?? activityResponse.error;
      if (queryError) {
        setHistoryError(queryError.message);
        return;
      }
      if (!runResponse.data) return;
      const refreshedRun = runResponse.data as DomainParsingRun;
      const refreshedResults = (resultsResponse.data as DomainParseResult[]) ?? [];
      setActiveRun(refreshedRun);
      setRuns((previous) => previous.map((run) => run.id === runId ? refreshedRun : run));
      setResultsByRun((previous) => ({ ...previous, [runId]: refreshedResults }));
      setActivitiesByRun((previous) => ({
        ...previous,
        [runId]: ((activityResponse.data as DomainParseActivity[]) ?? []).reverse(),
      }));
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
            category: result.category ?? "Other",
            source: refreshedRun.source_type === "exhibition" ? "exhibition" : "b2b",
            name: result.name,
            source_page_url: result.source_page_url,
            directory_href: result.directory_href,
            directory_hrefs: result.directory_hrefs ?? [],
            intermediate_hrefs: result.intermediate_hrefs ?? [],
            source_page_number: result.source_page_number,
          })),
        });
        setSelected(new Set(refreshedResults.flatMap((result) => result.domain ? [result.domain] : [])));
        window.dispatchEvent(new Event("credits-updated"));
      }
    };

    void refreshActiveRun();
    const intervalId = window.setInterval(() => void refreshActiveRun(), 2000);
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [activeRunId, activeRunStatus]);

  const toggleRun = (runId: string) => {
    setExpandedRun((prev) => {
      if (prev === runId) return null;
      void loadRunResults(runId);
      void loadRunActivity(runId);
      return runId;
    });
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
    setActivitiesByRun((prev) => {
      const next = { ...prev };
      delete next[runId];
      return next;
    });
    if (expandedRun === runId) setExpandedRun(null);
  };

  const handleFindDirectory = async () => {
    const sourceUrl = urlInputRef.current?.value.trim() || url.trim();
    const requestId = ++previewRequestIdRef.current;
    if (!sourceUrl) {
      setErrorAction("preview");
      setLoading(false);
      setDirectoryPreview(null);
      setParseResult(null);
      setSelected(new Set());
      setError("Please enter a website domain.");
      return;
    }
    setUrl(sourceUrl);
    setError(null);
    setLoading(true);
    setLoadingAction("preview");
    setErrorAction("preview");
    setDirectoryPreview(null);
    setParseResult(null);
    setSelected(new Set());

    try {
      if (!session) throw new Error("Sign in to find an exhibitor directory.");
      const data = await previewDomainDirectory(sourceUrl, session.access_token);
      if (requestId !== previewRequestIdRef.current) return;
      setError(null);
      setDirectoryPreview(data);
    } catch (err) {
      if (requestId !== previewRequestIdRef.current) return;
      setError(err instanceof Error ? err.message : "Could not locate a directory on this site.");
    } finally {
      if (requestId === previewRequestIdRef.current) setLoading(false);
    }
  };

  const invalidatePreviewRequest = () => {
    previewRequestIdRef.current += 1;
    if (loadingAction === "preview") setLoading(false);
    setError(null);
  };

  const handleExtractDirectory = async () => {
    if (!directoryPreview) return;
    setError(null);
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
      setResultsByRun((previous) => ({ ...previous, [queuedRun.id]: [] }));
      setActivitiesByRun((previous) => ({ ...previous, [queuedRun.id]: [] }));
      setParseResult(null);
      setSelected(new Set());
      setDirectoryPreview(null);
      window.dispatchEvent(new Event("credits-updated"));
      void loadHistory(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to extract directory listings.");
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
    const d = new Date(iso);
    return d.toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  };

  const sourceTypeMeta = (type: string) => {
    switch (type) {
      case "exhibition":
        return { label: "Exhibition", icon: <Building2 size={14} />, color: "bg-primary-50 text-primary-700" };
      case "b2b":
        return { label: "B2B Marketplace", icon: <Store size={14} />, color: "bg-accent-50 text-accent-700" };
      default:
        return { label: "Generic", icon: <Globe size={14} />, color: "bg-neutral-100 text-neutral-600" };
    }
  };

  const categories = Array.from(new Set(parsedListings.map((domain) => domain.category))).sort();

  return (
    <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 py-10 animate-fade-in">
      <div className="mb-8">
        <h1 className="text-3xl font-bold mb-2">Domain Scraping</h1>
        <p className="text-neutral-600">
          Enter a trade show or B2B website domain. The scraper will locate validated exhibitor, participant, vendor, seller, or distributor directories before extracting anything.
        </p>
      </div>

      <KeywordSearchPanel
        destination="domain-listing"
        onUseResult={(result) => {
          invalidatePreviewRequest();
          setUrl(result.link);
          setDirectoryPreview(null);
          setParseResult(null);
          setSelected(new Set());
        }}
      />

      {/* URL Input */}
      <div className="bg-white rounded-2xl border border-neutral-200 p-6 mb-6">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <label className="text-sm font-medium text-neutral-700">Website domain or directory URL</label>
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
              onChange={(e) => {
                invalidatePreviewRequest();
                setUrl(e.target.value);
                setDirectoryPreview(null);
                setParseResult(null);
                setSelected(new Set());
              }}
              onKeyDown={(e) => e.key === "Enter" && !loading && handleFindDirectory()}
              placeholder="example-trade-show.com"
              className="w-full pl-10 pr-4 py-3 rounded-lg border border-neutral-200 focus:border-primary-500 focus:ring-2 focus:ring-primary-100 outline-none transition-all font-mono text-sm"
            />
          </div>
          <button
            onClick={handleFindDirectory}
            disabled={loading}
            className="flex items-center justify-center gap-2 bg-primary-600 hover:bg-primary-700 disabled:opacity-60 text-white font-medium px-6 py-3 rounded-lg transition-colors"
          >
            {loading ? <Loader2 size={18} className="animate-spin" /> : <Globe size={18} />}
            {loading && loadingAction === "preview" ? "Finding directory..." : "Find directory"}
          </button>
        </div>
      </div>

      {websiteHistoryOpen && <div id="website-scrape-history" className="mb-6"><HistoryView sourceType="website" title="Domain scraper history" onSendCampaign={onSendCampaign} /></div>}

      {error && (errorAction === "extract" || !directoryPreview) && (
        <div className="flex items-start gap-3 bg-red-50 border border-red-200 rounded-xl px-4 py-3 mb-6 animate-slide-in">
          <AlertCircle size={20} className="text-red-600 shrink-0 mt-0.5" />
          <div>
            <p className="font-medium text-red-800 text-sm">Parsing error</p>
            <p className="text-red-700 text-sm mt-0.5">{error}</p>
          </div>
        </div>
      )}

      {directoryPreview && !loading && (
        <section className="mb-6 border border-primary-200 bg-primary-50/60 rounded-xl p-5 animate-fade-in">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <p className="text-sm font-semibold text-neutral-800">Directory found</p>
              <p className="mt-1 text-2xl font-bold text-primary-700">{directoryPreview.total_listings.toLocaleString()} listings</p>
              <p className="mt-2 break-all text-sm text-neutral-600">{directoryPreview.directory_url}</p>
              {directoryPreview.intent && <p className="mt-2 text-sm text-neutral-600">Detected topic: <span className="font-medium">{directoryPreview.intent}</span></p>}
              <p className="mt-1 text-xs text-neutral-500">Extraction uses {directoryPreview.total_listings.toLocaleString()} credits, 1 per listing. Confirm to charge credits and save this extraction to history; the preview expires after two hours.</p>
            </div>
            <div className="flex shrink-0 gap-2">
              <button onClick={() => { setDirectoryPreview(null); setError(null); }} className="px-3 py-2 border border-neutral-200 bg-white rounded-lg text-sm font-medium">Cancel</button>
              <button onClick={() => void handleExtractDirectory()} disabled={loading} className="inline-flex items-center gap-2 px-4 py-2 bg-primary-600 text-white rounded-lg text-sm font-medium disabled:opacity-60">
                <Globe size={15} />Extract listings
              </button>
            </div>
          </div>
        </section>
      )}

      {loading && (
        <div className="bg-white rounded-2xl border border-neutral-200 p-10 text-center animate-fade-in">
          <Loader2 size={36} className="animate-spin text-primary-600 mx-auto mb-4" />
          <p role="status" className="font-medium text-neutral-700">{loadingAction === "preview" ? "Searching this site for a directory..." : "Starting background extraction..."}</p>
          <p className="text-sm text-neutral-400 mt-1">{loadingAction === "preview" ? "The directory preview may take a little while on large exhibitor lists." : "Your extraction will continue on the server if you leave this page."}</p>
        </div>
      )}

      {activeRun && (
        <section aria-label="Active directory extraction" className="mb-6 overflow-hidden rounded-2xl border border-primary-200 bg-white shadow-sm">
          <div className="border-b border-neutral-100 bg-primary-50/60 px-5 py-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="font-semibold text-neutral-900">Extraction dashboard</h2>
                <p className="mt-1 break-all text-xs text-neutral-500">{activeRun.source_url}</p>
              </div>
              <span className={`rounded-full px-3 py-1 text-xs font-semibold uppercase ${
                activeRun.status === "completed" ? "bg-accent-100 text-accent-800"
                  : activeRun.status === "failed" ? "bg-red-100 text-red-700"
                    : "bg-primary-100 text-primary-800"
              }`}>{statusLabel(activeRun.status)}</span>
            </div>
          </div>
          <div className="px-5 py-4">
            <div className="grid gap-4 sm:grid-cols-4">
              <div><p className="text-xs text-neutral-500">Listings processed</p><p className="mt-1 text-lg font-semibold">{(activeRun.processed_listings ?? 0).toLocaleString()} / {activeRun.total_listings.toLocaleString()}</p></div>
              <div><p className="text-xs text-neutral-500">Domains found</p><p className="mt-1 text-lg font-semibold">{(resultsByRun[activeRun.id] ?? []).filter((result) => result.domain).length.toLocaleString()}{activeRun.status === "completed" ? ` / ${activeRun.total_domains.toLocaleString()}` : ""}</p></div>
              <div><p className="text-xs text-neutral-500">Started</p><p className="mt-1 text-sm font-medium">{formatDate(activeRun.started_at ?? activeRun.created_at)}</p></div>
              <div><p className="text-xs text-neutral-500">Last updated</p><p className="mt-1 text-sm font-medium">{formatDate(activeRun.updated_at ?? activeRun.created_at)}</p></div>
            </div>
            <div className="mt-4 h-2 overflow-hidden rounded-full bg-neutral-100" role="progressbar" aria-valuenow={activeRun.processed_listings ?? 0} aria-valuemin={0} aria-valuemax={Math.max(activeRun.total_listings, 1)}>
              <div className="h-full rounded-full bg-primary-600 transition-all" style={{ width: `${activeRun.total_listings > 0 ? Math.min(100, ((activeRun.processed_listings ?? 0) / activeRun.total_listings) * 100) : activeRun.status === "completed" ? 100 : 0}%` }} />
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
                <ol className="mt-2 max-h-64 space-y-2 overflow-y-auto">
                  {[...(activitiesByRun[activeRun.id] ?? [])].reverse().slice(0, 20).map((activity) => (
                    <li key={activity.id} className="flex gap-3 text-xs">
                      <time className="shrink-0 text-neutral-400">{formatDate(activity.created_at)}</time>
                      <span className="min-w-0 flex-1 text-neutral-700">
                        {activity.message}
                        {activity.href && <a className="ml-1 break-all text-primary-700 underline" href={activity.href} target="_blank" rel="noreferrer">{activity.href}</a>}
                      </span>
                    </li>
                  ))}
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
                <div className="text-2xl font-bold text-primary-600">{parseResult.total_domains}</div>
                <div className="text-xs text-neutral-500 uppercase tracking-wide">domains found</div>
                <div className="mt-1 text-xs text-neutral-500">{parseResult.total_listings} exhibitors captured</div>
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

          {categories.map((category) => {
            const categoryDomains = parsedListings.filter((domain) => domain.category === category);
            return (
              <div key={category} className="bg-white rounded-2xl border border-neutral-200 overflow-hidden">
                <div className="flex items-center gap-2 px-5 py-3 bg-neutral-50 border-b border-neutral-100">
                  <Tag size={15} className="text-primary-600" />
                  <span className="font-semibold text-sm text-neutral-700">{category}</span>
                  <span className="text-xs text-neutral-400">({categoryDomains.length})</span>
                </div>
                <div className="divide-y divide-neutral-50">
                  {categoryDomains.map((d: ParsedDomain) => (
                    <div key={`${d.directory_href ?? ""}-${(d.directory_hrefs ?? []).join("|")}-${d.source_page_number}-${d.business_name}`} className="flex items-center gap-3 px-5 py-3 hover:bg-neutral-50/50 transition-colors">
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
                        <span className="block truncate text-sm font-medium text-neutral-800">{d.business_name || d.name || "Unnamed business"}</span>
                        <span className="block truncate font-mono text-xs text-neutral-500">{d.domain ?? "Company domain not found"}</span>
                        <span className="mt-1 block text-xs text-neutral-500 line-clamp-2">{d.service_summary}</span>
                        <details className="mt-2 text-xs text-neutral-500">
                          <summary className="cursor-pointer">Source links · page {d.source_page_number}</summary>
                          <div className="mt-1 space-y-1 break-all">
                            {d.source_page_url && <p>Listing page: {d.source_page_url}</p>}
                            {d.directory_href && <p>Exhibitor href: {d.directory_href}</p>}
                            {(d.directory_hrefs ?? []).length > 0 && <p>Listing hrefs: {(d.directory_hrefs ?? []).join(" · ")}</p>}
                            {(d.intermediate_hrefs ?? []).length > 0 && <p>Followed hrefs: {(d.intermediate_hrefs ?? []).join(" · ")}</p>}
                          </div>
                        </details>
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

        {historyLoading && (
          <div className="bg-white rounded-2xl border border-neutral-200 p-8 text-center">
            <Loader2 size={28} className="animate-spin text-primary-600 mx-auto mb-2" />
            <p className="text-neutral-500 text-sm">Loading history...</p>
          </div>
        )}

        {!historyLoading && runs.length === 0 && (
          <div className="bg-white rounded-2xl border border-neutral-200 p-10 text-center">
            <Inbox size={36} className="text-neutral-300 mx-auto mb-3" />
            <p className="text-neutral-500 text-sm">No domain parsing history yet. Parse a URL above to get started.</p>
          </div>
        )}

        {!historyLoading && runs.length > 0 && (
          <div className="space-y-3">
            {runs.map((run) => {
              const results = resultsByRun[run.id];
              const isOpen = expandedRun === run.id;
              const meta = sourceTypeMeta(run.source_type);
              return (
                <div key={run.id} className="bg-white rounded-2xl border border-neutral-200 overflow-hidden">
                  <div className="flex items-center gap-3 px-5 py-4">
                    <button
                      onClick={() => toggleRun(run.id)}
                      className="flex items-center gap-3 flex-1 text-left min-w-0"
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
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-medium text-neutral-800 truncate text-sm">
                            {run.source_url}
                          </span>
                          <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${meta.color}`}>
                            {meta.label}
                          </span>
                          <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${
                            run.status === "completed" ? "bg-accent-50 text-accent-700"
                              : run.status === "failed" ? "bg-red-50 text-red-700"
                                : "bg-primary-50 text-primary-700"
                          }`}>{statusLabel(run.status)}</span>
                        </div>
                        <div className="flex items-center gap-1 text-xs text-neutral-400 mt-0.5">
                          <Calendar size={12} />
                          {formatDate(run.created_at)}
                          {run.processed_listings > 0 && <span>· {run.processed_listings}/{run.total_listings} processed</span>}
                        </div>
                      </div>
                    </button>
                    <div className="flex items-center gap-4 shrink-0">
                      <div className="text-right hidden sm:block">
                        <div className="text-sm font-semibold text-neutral-800">{run.total_domains}</div>
                        <div className="text-xs text-neutral-400">domains · {run.total_listings} exhibitors</div>
                      </div>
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
                        <div className="flex items-center gap-2 text-sm text-neutral-400 py-3">
                          <Loader2 size={16} className="animate-spin" />
                          Loading domains...
                        </div>
                      ) : results.length === 0 ? (
                        <p className="text-sm text-neutral-500 py-3">No domains found in this run.</p>
                      ) : (
                        <div className="grid sm:grid-cols-2 gap-2">
                          {results.map((res) => (
                            <div
                              key={res.id}
                              className="flex items-center gap-2 px-3 py-2.5 rounded-lg bg-neutral-50 border border-neutral-100"
                            >
                              <Globe size={15} className="text-primary-600 shrink-0" />
                              <div className="min-w-0 flex-1">
                                <span className="font-mono text-sm text-neutral-800 block truncate">
                                  {res.domain ?? "Company domain not found"}
                                </span>
                                {res.business_name && <span className="block truncate text-xs font-medium text-neutral-700">{res.business_name}</span>}
                                {res.category && (
                                  <span className="text-xs text-neutral-400">{res.category}</span>
                                )}
                                {res.service_summary && <span className="mt-1 block text-xs text-neutral-500 line-clamp-2">{res.service_summary}</span>}
                                <details className="mt-2 text-xs text-neutral-500">
                                  <summary className="cursor-pointer">Source links · page {res.source_page_number}</summary>
                                  <div className="mt-1 space-y-1 break-all">
                                    {res.source_page_url && <p>Listing page: {res.source_page_url}</p>}
                                    {res.directory_href && <p>Exhibitor href: {res.directory_href}</p>}
                                    {(res.directory_hrefs ?? []).length > 0 && <p>Listing hrefs: {(res.directory_hrefs ?? []).join(" · ")}</p>}
                                    {(res.intermediate_hrefs ?? []).length > 0 && <p>Followed hrefs: {(res.intermediate_hrefs ?? []).join(" · ")}</p>}
                                  </div>
                                </details>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                      <div className="mt-5 border-t border-neutral-100 pt-4">
                        <h3 className="text-sm font-semibold text-neutral-800">Transaction log</h3>
                        {!activitiesByRun[run.id] ? (
                          <p className="mt-2 text-xs text-neutral-500">Loading activity...</p>
                        ) : activitiesByRun[run.id].length === 0 ? (
                          <p className="mt-2 text-xs text-neutral-500">No activity was recorded for this run.</p>
                        ) : (
                          <ol className="mt-2 max-h-72 space-y-2 overflow-y-auto">
                            {[...activitiesByRun[run.id]].reverse().map((activity) => (
                              <li key={activity.id} className="flex gap-3 text-xs">
                                <time className="shrink-0 text-neutral-400">{formatDate(activity.created_at)}</time>
                                <span className="min-w-0 flex-1 text-neutral-700">
                                  {activity.message}
                                  {activity.href && <a className="ml-1 break-all text-primary-700 underline" href={activity.href} target="_blank" rel="noreferrer">{activity.href}</a>}
                                </span>
                              </li>
                            ))}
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
    </div>
  );
}
