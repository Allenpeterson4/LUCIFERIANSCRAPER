import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, BadgeCheck, Check, ChevronDown, ChevronUp, FileUp, History, Loader2, ListFilter, RefreshCw, Send, ShieldCheck, Trash2, X } from "lucide-react";
import { supabase } from "@/lib/supabase";
import type { ScrapeCampaignBatch } from "@/lib/types";
import { useAuth } from "@/lib/auth";
import { extractEmailAddresses, parseEmailFiles } from "@/lib/emailFileParser";
import { NetvantagePreloader } from "@/components/NetvantagePreloader";
import { formatDateTime } from "@/lib/format-date-time";
import { loadEmailListContactCounts } from "@/lib/email-list-counts";

interface SavedList {
  id: string;
  name: string;
  contactCount?: number;
}

interface VerificationResult {
  id?: string;
  runId?: string;
  email: string;
  status: "mail_enabled" | "invalid" | "duplicate" | "check_failed";
  reason: string | null;
  retry_attempts?: number;
}

interface VerificationResponse {
  validationMode: "domain_routing";
  results: VerificationResult[];
  summary: {
    totalProcessed: number;
    mailEnabledCount: number;
    invalidCount: number;
    duplicateCount: number;
    checkFailedCount: number;
  };
}

interface VerificationHistoryRun {
  id: string;
  source: InputMode;
  created_at: string;
  total_processed: number;
  mail_enabled_count: number;
  invalid_count: number;
  duplicate_count: number;
  check_failed_count: number;
}

interface VerificationHistoryResult extends VerificationResult {
  id: string;
  retry_attempts: number;
}

type VerificationStatus = VerificationResult["status"];
type VerificationFilter = VerificationStatus | "disposable" | "role_based" | null;

interface DuplicateGroup {
  email: string;
  results: VerificationResult[];
}

interface VerificationHistorySnapshot {
  version: 1;
  userId: string;
  history: VerificationHistoryRun[];
  historyResults: Record<string, VerificationHistoryResult[]>;
  lists: SavedList[];
}

type InputMode = "manual" | "csv" | "list";

interface EmailVerifierPageProps {
  initialBatch?: ScrapeCampaignBatch | null;
  onBatchConsumed?: () => void;
  onSendMessage?: (batch: ScrapeCampaignBatch) => void;
}

const VERIFICATION_REQUEST_SIZE = 2000;
const INVALID_ADDRESS_REASON = "Address does not match the supported email syntax.";
const VERIFICATION_HISTORY_CACHE_VERSION = 1;
const VERIFICATION_STATUSES: VerificationStatus[] = ["mail_enabled", "invalid", "duplicate", "check_failed"];

interface ImportedFileSummary {
  fileName: string;
  fileType: string;
  emailCount: number;
}

function verificationHistoryStorageKey(userId: string) {
  return `netvantage-verification-history-v${VERIFICATION_HISTORY_CACHE_VERSION}:${userId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSavedList(value: unknown): value is SavedList {
  return isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    (value.contactCount === undefined || typeof value.contactCount === "number");
}

function isVerificationHistoryRun(value: unknown): value is VerificationHistoryRun {
  if (!isRecord(value)) return false;
  return typeof value.id === "string" &&
    ["manual", "csv", "list"].includes(String(value.source)) &&
    typeof value.created_at === "string" &&
    ["total_processed", "mail_enabled_count", "invalid_count", "duplicate_count", "check_failed_count"]
      .every((field) => typeof value[field] === "number");
}

function isVerificationHistoryResult(value: unknown): value is VerificationHistoryResult {
  return isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.email === "string" &&
    VERIFICATION_STATUSES.includes(value.status as VerificationStatus) &&
    (typeof value.reason === "string" || value.reason === null) &&
    (value.retry_attempts === undefined || (typeof value.retry_attempts === "number" && value.retry_attempts >= 0 && value.retry_attempts <= 3));
}

function readVerificationHistorySnapshot(userId: string): { snapshot: VerificationHistorySnapshot | null; error: string | null } {
  try {
    const raw = window.localStorage.getItem(verificationHistoryStorageKey(userId));
    if (!raw) return { snapshot: null, error: null };
    const value: unknown = JSON.parse(raw);
    if (
      !isRecord(value) ||
      value.version !== VERIFICATION_HISTORY_CACHE_VERSION ||
      value.userId !== userId ||
      !Array.isArray(value.history) ||
      !value.history.every(isVerificationHistoryRun) ||
      !isRecord(value.historyResults) ||
      !Array.isArray(value.lists) ||
      !value.lists.every(isSavedList)
    ) return { snapshot: null, error: "Saved verification history was invalid and will be refreshed." };

    const runIds = new Set((value.history as VerificationHistoryRun[]).map((run) => run.id));
    const historyResults = Object.fromEntries(Object.entries(value.historyResults).filter(([runId, rows]) =>
      runIds.has(runId) && Array.isArray(rows) && rows.every(isVerificationHistoryResult),
    )) as Record<string, VerificationHistoryResult[]>;
    return {
      snapshot: {
        version: VERIFICATION_HISTORY_CACHE_VERSION,
        userId,
        history: value.history as VerificationHistoryRun[],
        historyResults: Object.fromEntries(Object.entries(historyResults).map(([runId, rows]) => [
          runId,
          rows.map((row) => ({ ...row, runId, retry_attempts: row.retry_attempts ?? 0 })),
        ])),
        lists: value.lists as SavedList[],
      },
      error: null,
    };
  } catch (error) {
    return {
      snapshot: null,
      error: error instanceof Error ? `Could not restore verification history: ${error.message}` : "Could not restore verification history.",
    };
  }
}

const resultLabels: Record<VerificationResult["status"], string> = {
  mail_enabled: "MX records found",
  invalid: "Invalid",
  duplicate: "Duplicate",
  check_failed: "Unknown / Retry",
};

const resultColors: Record<VerificationResult["status"], string> = {
  mail_enabled: "text-green-700",
  invalid: "text-red-700",
  duplicate: "text-amber-700",
  check_failed: "text-neutral-700",
};

const verificationFlagLabels = {
  disposable: "Disposable",
  role_based: "Role-Based",
} as const;

function hasVerificationFlag(result: VerificationResult, flag: keyof typeof verificationFlagLabels): boolean {
  const marker = flag === "disposable" ? "[Disposable]" : "[Role-Based]";
  return result.reason?.includes(marker) ?? false;
}

function isRiskFlagged(result: VerificationResult): boolean {
  return hasVerificationFlag(result, "disposable") || hasVerificationFlag(result, "role_based");
}

function matchesVerificationFilter(result: VerificationResult, filter: VerificationFilter): boolean {
  if (!filter) return true;
  if (filter === "disposable" || filter === "role_based") return hasVerificationFlag(result, filter);
  return result.status === filter;
}

function verificationFilterLabel(filter: VerificationFilter): string {
  if (!filter) return "All Results";
  if (filter === "disposable" || filter === "role_based") return verificationFlagLabels[filter];
  return resultLabels[filter];
}

function isEligibleForTransfer(result: VerificationResult): boolean {
  return result.status === "mail_enabled" &&
    !hasVerificationFlag(result, "disposable") &&
    !hasVerificationFlag(result, "role_based");
}

function splitCandidates(value: string) {
  const extracted = extractEmailAddresses(value);
  if (extracted.length > 0) return extracted;
  return value.split(/[\r\n,;]+/)
    .map((candidate) => candidate.trim().replace(/^.*<([^<>]+)>.*$/, "$1").replace(/^['"]|['"]$/g, "").trim())
    .filter(Boolean);
}

function summarizeResults(results: VerificationResult[]): VerificationResponse["summary"] {
  return {
    totalProcessed: results.length,
    mailEnabledCount: results.filter((result) => result.status === "mail_enabled").length,
    invalidCount: results.filter((result) => result.status === "invalid").length,
    duplicateCount: results.filter((result) => result.status === "duplicate").length,
    checkFailedCount: results.filter((result) => result.status === "check_failed").length,
  };
}

function getDuplicateGroups(results: VerificationResult[]): DuplicateGroup[] {
  const groups = new Map<string, DuplicateGroup>();
  for (const result of results) {
    if (result.status !== "duplicate") continue;
    const key = result.email.trim().toLowerCase();
    const existing = groups.get(key);
    if (existing) existing.results.push(result);
    else groups.set(key, { email: result.email, results: [result] });
  }
  return [...groups.values()];
}

export function EmailVerifierPage({ initialBatch = null, onBatchConsumed, onSendMessage }: EmailVerifierPageProps) {
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const initialCacheRead = useMemo(
    () => userId ? readVerificationHistorySnapshot(userId) : { snapshot: null, error: null },
    [userId],
  );
  const initialSnapshot = initialCacheRead.snapshot;
  const [mode, setMode] = useState<InputMode>("manual");
  const [input, setInput] = useState("");
  const [importingFiles, setImportingFiles] = useState(false);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [importedFiles, setImportedFiles] = useState<ImportedFileSummary[]>([]);
  const [lists, setLists] = useState<SavedList[]>(initialSnapshot?.lists ?? []);
  const [selectedList, setSelectedList] = useState("");
  const [loadingList, setLoadingList] = useState(false);
  const [listsLoading, setListsLoading] = useState(!initialSnapshot);
  const [busy, setBusy] = useState(false);
  const [mutatingResults, setMutatingResults] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [report, setReport] = useState<VerificationResponse | null>(null);
  const [reportFilter, setReportFilter] = useState<VerificationFilter>(null);
  const [history, setHistory] = useState<VerificationHistoryRun[]>(initialSnapshot?.history ?? []);
  const [historyLoading, setHistoryLoading] = useState(!initialSnapshot);
  const [historyError, setHistoryError] = useState("");
  const [historyCacheError, setHistoryCacheError] = useState<string | null>(initialCacheRead.error);
  const [expandedRun, setExpandedRun] = useState<string | null>(null);
  const [historyFilter, setHistoryFilter] = useState<VerificationFilter>(null);
  const [historyResults, setHistoryResults] = useState<Record<string, VerificationHistoryResult[]>>(initialSnapshot?.historyResults ?? {});
  const [loadingRun, setLoadingRun] = useState<string | null>(null);
  const [reportBatch, setReportBatch] = useState<ScrapeCampaignBatch | null>(null);
  const [selectedResultIds, setSelectedResultIds] = useState<Set<string>>(new Set());
  const [pendingDelete, setPendingDelete] = useState<{ status: "invalid" | "duplicate" | "risky"; groupedIds: Record<string, string[]> } | null>(null);
  const [sendDialog, setSendDialog] = useState<{ emails: string[]; resultIds: string[]; batchLabel: string; runId: string } | null>(null);
  const [sendToNewList, setSendToNewList] = useState(false);
  const [sendListId, setSendListId] = useState("");
  const [sendNewListName, setSendNewListName] = useState("");
  const [savingSendList, setSavingSendList] = useState(false);
  const handledBatchId = useRef<string | null>(null);
  const historyOwnerIdRef = useRef(userId);
  const historyLoadedRef = useRef(Boolean(initialSnapshot));
  const historyRequestSequence = useRef(0);
  const [historyStateOwnerId, setHistoryStateOwnerId] = useState(userId);

  const loadHistory = useCallback(async () => {
    if (!userId) return;
    const requestSequence = ++historyRequestSequence.current;
    if (!historyLoadedRef.current) setHistoryLoading(true);
    try {
      const { data, error: historyLoadError } = await supabase.from("email_verification_runs")
        .select("id,source,created_at,total_processed,mail_enabled_count,invalid_count,duplicate_count,check_failed_count")
        .order("created_at", { ascending: false })
        .limit(20);
      if (historyOwnerIdRef.current !== userId || requestSequence !== historyRequestSequence.current) return;
      if (historyLoadError) {
        setHistoryError(historyLoadError.message);
      } else {
        setHistory((data as VerificationHistoryRun[]) ?? []);
        setHistoryError("");
        historyLoadedRef.current = true;
      }
    } catch (historyLoadError) {
      if (historyOwnerIdRef.current !== userId || requestSequence !== historyRequestSequence.current) return;
      setHistoryError(historyLoadError instanceof Error ? historyLoadError.message : "Could not load verification history.");
    } finally {
      if (historyOwnerIdRef.current === userId && requestSequence === historyRequestSequence.current) {
        setHistoryLoading(false);
      }
    }
  }, [userId]);

  useLayoutEffect(() => {
    if (historyOwnerIdRef.current === userId) return;
    historyOwnerIdRef.current = userId;
    setHistoryStateOwnerId(userId);
    handledBatchId.current = null;
    setExpandedRun(null);
    setHistoryError("");
    const cacheRead = userId
      ? readVerificationHistorySnapshot(userId)
      : { snapshot: null, error: null };
    const snapshot = cacheRead.snapshot;
    setLists(snapshot?.lists ?? []);
    setHistory(snapshot?.history ?? []);
    setHistoryResults(snapshot?.historyResults ?? {});
    setHistoryCacheError(cacheRead.error);
    setHistoryLoading(!snapshot);
    historyLoadedRef.current = Boolean(snapshot);
    setHistoryFilter(null);
    setSelectedResultIds(new Set());
    setSendDialog(null);
  }, [userId]);

  useEffect(() => {
    if (!userId) return;
    let active = true;
    setListsLoading(true);
    void supabase.from("email_lists").select("id,name").order("name").then(
      async ({ data, error: listError }) => {
        if (!active || historyOwnerIdRef.current !== userId) return;
        if (listError) {
          setError(listError.message);
        } else {
          const savedLists = (data as SavedList[]) ?? [];
          try {
            const counts = await loadEmailListContactCounts(savedLists.map((list) => list.id));
            if (!active || historyOwnerIdRef.current !== userId) return;
            setLists(savedLists.map((list) => ({ ...list, contactCount: counts[list.id] ?? 0 })));
          } catch (countError) {
            if (!active || historyOwnerIdRef.current !== userId) return;
            setLists(savedLists);
            setError(countError instanceof Error ? countError.message : "Could not load saved-list contact counts.");
          }
        }
        setListsLoading(false);
      },
      (listError: unknown) => {
        if (!active || historyOwnerIdRef.current !== userId) return;
        setError(listError instanceof Error ? listError.message : "Could not load email lists.");
        setListsLoading(false);
      },
    );
    return () => { active = false; };
  }, [userId]);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  useEffect(() => {
    if (!userId || historyStateOwnerId !== userId) return;
    try {
      const snapshot: VerificationHistorySnapshot = {
        version: VERIFICATION_HISTORY_CACHE_VERSION,
        userId,
        history,
        historyResults,
        lists,
      };
      window.localStorage.setItem(verificationHistoryStorageKey(userId), JSON.stringify(snapshot));
      setHistoryCacheError(null);
    } catch (cacheError) {
      setHistoryCacheError(cacheError instanceof Error ? `Could not save verification history locally: ${cacheError.message}` : "Could not save verification history locally.");
    }
  }, [userId, historyStateOwnerId, history, historyResults, lists]);

  const uploadFiles = async (files: FileList | File[]) => {
    const selectedFiles = Array.from(files);
    if (selectedFiles.length === 0) return;
    setImportingFiles(true);
    setError("");
    setNotice("");
    setReport(null);
    setReportBatch(null);
    setReportFilter(null);
    setSelectedResultIds(new Set());
    try {
      const results = await parseEmailFiles(selectedFiles);
      const successfulFiles = results.filter((result) => result.error === null);
      const failedFiles = results.filter((result) => result.error !== null);
      const importedEmails = [...new Set(successfulFiles.flatMap((result) => result.emails))];
      const combinedEmails = [...new Set([...extractEmailAddresses(input), ...importedEmails])];

      if (importedEmails.length > 0) {
        setInput(combinedEmails.join("\n"));
        setImportedFiles((current) => [
          ...current,
          ...successfulFiles.map((result) => ({
            fileName: result.fileName,
            fileType: result.fileType,
            emailCount: result.emails.length,
          })),
        ]);
        setNotice(`Added ${importedEmails.length.toLocaleString()} unique email${importedEmails.length === 1 ? "" : "s"}. Preview now contains ${combinedEmails.length.toLocaleString()} unique addresses.`);
      }
      if (failedFiles.length > 0) {
        setError(failedFiles.map((result) => result.error).join(" "));
      } else if (importedEmails.length === 0) {
        setError("No email addresses were detected in the selected files.");
      }
    } catch (parseError) {
      setError(parseError instanceof Error ? parseError.message : "Could not parse the selected files.");
    } finally {
      setImportingFiles(false);
    }
  };

  const loadList = async () => {
    if (!selectedList) return;
    setLoadingList(true);
    setError("");
    setNotice("");
    setReport(null);
    try {
      const contactIds: string[] = [];
      for (let offset = 0; ; offset += 1000) {
        const { data, error: relationError } = await supabase.from("email_list_contacts")
          .select("contact_id").eq("list_id", selectedList)
          .order("contact_id").range(offset, offset + 999);
        if (relationError) throw relationError;
        const batch = data ?? [];
        contactIds.push(...batch.map((row) => row.contact_id));
        if (batch.length < 1000) break;
      }

      const emails: string[] = [];
      for (let offset = 0; offset < contactIds.length; offset += 200) {
        const { data, error: contactsError } = await supabase.from("email_contacts").select("email")
          .in("id", contactIds.slice(offset, offset + 200));
        if (contactsError) throw contactsError;
        emails.push(...(data ?? []).map((contact) => contact.email));
      }
      setInput(emails.join("\n"));
      setImportedFiles([]);
      setNotice(`Loaded ${emails.length.toLocaleString()} addresses for review. The saved list was not changed.`);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Could not load this list.");
    }
    setLoadingList(false);
  };

  const verify = useCallback(async (
    emails: string[] = splitCandidates(input),
    source: InputMode = mode,
    batchLabel?: string,
    reportBatchId?: string,
  ) => {
    if (emails.length === 0) {
      setError("Add email addresses, import a supported file, or load a saved list first.");
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    setReport(null);
    setReportFilter(null);
    setReportBatch(null);
    setSelectedResultIds(new Set());
    const combinedResults: VerificationResult[] = [];
    const seenValidEmails = new Set<string>();
    let savedCount = 0;
    try {
      const totalBatches = Math.ceil(emails.length / VERIFICATION_REQUEST_SIZE);
      for (let offset = 0; offset < emails.length; offset += VERIFICATION_REQUEST_SIZE) {
        const chunk = emails.slice(offset, offset + VERIFICATION_REQUEST_SIZE);
        const batchNumber = Math.floor(offset / VERIFICATION_REQUEST_SIZE) + 1;
        const { data, error: invokeError } = await supabase.functions.invoke<VerificationResponse>("email-verifier", {
          body: { emails: chunk },
        });
        if (invokeError) throw new Error(`Verification batch ${batchNumber} failed: ${invokeError.message}`);
        if (!data || data.validationMode !== "domain_routing" || !Array.isArray(data.results) || data.results.length !== chunk.length) {
          throw new Error(`Verification batch ${batchNumber} returned an incomplete response.`);
        }

        const results = data.results.map((result) => {
          const normalizedEmail = result.email.trim().toLowerCase();
          if (result.status === "invalid" && result.reason === INVALID_ADDRESS_REASON) return result;
          if (seenValidEmails.has(normalizedEmail)) {
            return { ...result, status: "duplicate" as const, reason: "This address appeared earlier in the submitted batch." };
          }
          seenValidEmails.add(normalizedEmail);
          return result;
        });
        const summary = summarizeResults(results);
        const resultOffset = combinedResults.length;
        combinedResults.push(...results);
        const { data: savedRunId, error: saveError } = await supabase.rpc("save_email_verification_run", {
          p_source: source,
          p_results: results,
          p_summary: summary,
        });
        if (saveError) {
          throw new Error(`Verification completed for batch ${batchNumber}, but its results could not be saved: ${saveError.message}`);
        }
        const { data: storedResults, error: storedResultsError } = await supabase.from("email_verification_results")
          .select("id,email,status,reason,retry_attempts")
          .eq("run_id", savedRunId)
          .order("position")
          .range(0, VERIFICATION_REQUEST_SIZE - 1);
        if (storedResultsError) throw new Error(`Verification results were saved, but their database records could not be loaded: ${storedResultsError.message}`);
        const savedRows = (storedResults as VerificationHistoryResult[]) ?? [];
        combinedResults.splice(resultOffset, results.length, ...results.map((result, index) => ({
          ...result,
          id: savedRows[index]?.id,
          runId: savedRunId,
          retry_attempts: 0,
        })));
        savedCount += results.length;
        setNotice(`Checked and saved ${savedCount.toLocaleString()} of ${emails.length.toLocaleString()} addresses (${batchNumber} of ${totalBatches} batches).`);
      }

      const verifiedBatch: ScrapeCampaignBatch = {
        runId: reportBatchId ?? `verification-${crypto.randomUUID()}`,
        sourceRunId: null,
        recipientMode: "verified",
        batchLabel: batchLabel ?? `Verified addresses · ${new Date().toLocaleString()}`,
        emails: combinedResults.filter(isEligibleForTransfer).map((result) => result.email),
      };
      setReport({ validationMode: "domain_routing", results: combinedResults, summary: summarizeResults(combinedResults) });
      setReportBatch(verifiedBatch);
      setNotice(`Verified and saved ${savedCount.toLocaleString()} addresses in ${totalBatches.toLocaleString()} batch${totalBatches === 1 ? "" : "es"}.`);
      await loadHistory();
    } catch (verifyError) {
      const message = verifyError instanceof Error ? verifyError.message : "Could not check these addresses.";
      if (combinedResults.length > 0) {
        const partialBatch: ScrapeCampaignBatch = {
          runId: reportBatchId ?? `verification-${crypto.randomUUID()}`,
          sourceRunId: null,
          recipientMode: "verified",
          batchLabel: batchLabel ?? `Verified addresses · ${new Date().toLocaleString()}`,
          emails: combinedResults.filter(isEligibleForTransfer).map((result) => result.email),
        };
        setReport({ validationMode: "domain_routing", results: combinedResults, summary: summarizeResults(combinedResults) });
        setReportBatch(partialBatch);
        setNotice(`${savedCount.toLocaleString()} of ${emails.length.toLocaleString()} checked addresses were saved to history.`);
        setError(message);
        await loadHistory();
      } else {
        setError(message);
      }
    } finally {
      setBusy(false);
    }
  }, [input, loadHistory, mode]);

  useEffect(() => {
    if (!initialBatch || handledBatchId.current === initialBatch.runId) return;
    handledBatchId.current = initialBatch.runId;
    setMode("manual");
    setInput(initialBatch.emails.join("\n"));
    setReport(null);
    setReportBatch(null);
    onBatchConsumed?.();
    void verify(initialBatch.emails, "manual", initialBatch.batchLabel, `verified-${initialBatch.runId}`);
  }, [initialBatch, onBatchConsumed, verify]);

  const fetchHistoryResults = async (runId: string) => {
    const { data, error: resultsError } = await supabase.from("email_verification_results")
      .select("id,email,status,reason,retry_attempts")
      .eq("run_id", runId)
      .order("position")
      .range(0, VERIFICATION_REQUEST_SIZE - 1);
    if (resultsError) throw resultsError;
    return ((data as VerificationHistoryResult[]) ?? []).map((result) => ({ ...result, runId }));
  };

  const toggleHistoryRun = async (runId: string) => {
    if (expandedRun === runId) {
      setExpandedRun(null);
      setHistoryFilter(null);
      return;
    }
    setExpandedRun(runId);
    setHistoryFilter(null);
    if (historyResults[runId]) return;

    setLoadingRun(runId);
    setHistoryError("");
    try {
      const results = await fetchHistoryResults(runId);
      setHistoryResults((current) => ({ ...current, [runId]: results }));
    } catch (historyLoadError) {
      setHistoryError(historyLoadError instanceof Error ? historyLoadError.message : "Could not load verification results.");
    }
    setLoadingRun(null);
  };

  const selectHistoryStatus = async (runId: string, status: VerificationFilter) => {
    setExpandedRun(runId);
    setHistoryFilter((current) => current === status && expandedRun === runId ? null : status);
    if (historyResults[runId]) return;
    setLoadingRun(runId);
    setHistoryError("");
    try {
      const rows = await fetchHistoryResults(runId);
      setHistoryResults((current) => ({ ...current, [runId]: rows }));
    } catch (historyLoadError) {
      setHistoryError(historyLoadError instanceof Error ? historyLoadError.message : "Could not load verification results.");
    }
    setLoadingRun(null);
  };

  const uniqueMailEnabledResults = (rows: VerificationResult[]) => [...new Map(
    rows.filter((result) => isEligibleForTransfer(result) && result.id)
      .map((result) => [result.email.trim().toLowerCase(), result]),
  ).values()];

  const openReportSendDialog = () => {
    if (!report || !reportBatch) return;
    setError("");
    const validResults = uniqueMailEnabledResults(report.results);
    if (validResults.length === 0) {
      setError("This verification batch has no eligible MX-routed addresses to transfer.");
      return;
    }
    setSendDialog({
      emails: validResults.map((result) => result.email.trim().toLowerCase()),
      resultIds: validResults.map((result) => result.id!),
      batchLabel: reportBatch.batchLabel,
      runId: reportBatch.runId,
    });
    setSendToNewList(false);
    setSendListId(lists[0]?.id ?? "");
    setSendNewListName("");
  };

  const openHistorySendDialog = async (run: VerificationHistoryRun) => {
    setLoadingRun(run.id);
    setHistoryError("");
    try {
      const rows = historyResults[run.id] ?? await fetchHistoryResults(run.id);
      setHistoryResults((current) => ({ ...current, [run.id]: rows }));
      const validResults = uniqueMailEnabledResults(rows);
      if (validResults.length === 0) {
        setHistoryError("This verification batch has no eligible MX-routed addresses to transfer.");
        return;
      }
      setSendDialog({
        emails: validResults.map((result) => result.email.trim().toLowerCase()),
        resultIds: validResults.map((result) => result.id!),
        batchLabel: `Verified addresses · ${new Date(run.created_at).toLocaleString()}`,
        runId: `verified-${run.id}`,
      });
      setSendToNewList(false);
      setSendListId(lists[0]?.id ?? "");
      setSendNewListName("");
    } catch (sendError) {
      setHistoryError(sendError instanceof Error ? sendError.message : "Could not load verified addresses.");
    } finally {
      setLoadingRun(null);
    }
  };

  const saveVerifiedEmailsToList = async () => {
    if (!sendDialog || !userId || !onSendMessage) return;
    const listName = sendNewListName.trim();
    if (sendToNewList && !listName) {
      setError("Enter a name for the new email list.");
      return;
    }
    if (!sendToNewList && !sendListId) {
      setError("Choose an existing email list.");
      return;
    }
    setSavingSendList(true);
    setError("");
    try {
      const { data, error: saveError } = await supabase.rpc("save_verified_emails_to_list", {
        p_result_ids: sendDialog.resultIds,
        p_list_id: sendToNewList ? null : sendListId,
        p_new_list_name: sendToNewList ? listName : null,
      });
      if (saveError) throw saveError;
      if (!isRecord(data) || typeof data.list_id !== "string" || typeof data.list_name !== "string" ||
          !Array.isArray(data.emails) || !data.emails.every((email) => typeof email === "string") ||
          data.emails.length !== sendDialog.emails.length || data.saved_count !== sendDialog.emails.length) {
        throw new Error("The verified email list was saved, but its details could not be loaded.");
      }
      const destination = { id: data.list_id, name: data.list_name, contactCount: data.emails.length };
      const emails = data.emails as string[];
      setLists((current) => current.some((list) => list.id === destination.id) ? current : [...current, destination].sort((a, b) => a.name.localeCompare(b.name)));
      try {
        const counts = await loadEmailListContactCounts([destination.id]);
        setLists((current) => current.map((list) => list.id === destination.id
          ? { ...list, contactCount: counts[destination.id] ?? 0 }
          : list));
      } catch (countError) {
        setError(countError instanceof Error
          ? `Saved the verified emails, but could not refresh the list count: ${countError.message}`
          : "Saved the verified emails, but could not refresh the list count.");
      }
      onSendMessage({
        runId: `${sendDialog.runId}-${destination.id}`,
        sourceRunId: null,
        recipientMode: "verified",
        recipientListId: destination.id,
        batchLabel: `${sendDialog.batchLabel} · ${destination.name}`,
        emails,
      });
      setSendDialog(null);
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "Could not add verified addresses to this email list.");
    } finally {
      setSavingSendList(false);
    }
  };

  const beginDeleteResults = (rows: VerificationResult[], status: "invalid" | "duplicate" | "risky") => {
    const groupedIds: Record<string, string[]> = {};
    rows.filter((result) => (status === "risky" ? isRiskFlagged(result) : result.status === status) && result.id && result.runId).forEach((result) => {
      (groupedIds[result.runId!] ??= []).push(result.id!);
    });
    if (Object.values(groupedIds).every((ids) => ids.length === 0)) {
      setError("These results are not connected to saved database records. Refresh the saved history and try again.");
      return;
    }
    setPendingDelete({ status, groupedIds });
    setError("");
  };

  const applyDeletedResults = (deletedIds: string[], status: "invalid" | "duplicate" | "risky", groupedIds: Record<string, string[]>) => {
    const deleted = new Set(deletedIds);
    const deletedStatusCounts = new Map<string, Record<VerificationStatus, number>>();
    for (const [runId, ids] of Object.entries(groupedIds)) {
      const targetIds = new Set(ids);
      const sourceRows = [
        ...(historyResults[runId] ?? []),
        ...(report?.results ?? []).filter((result) => result.runId === runId),
      ];
      const uniqueRows = new Map(sourceRows.filter((result) => result.id && targetIds.has(result.id)).map((result) => [result.id!, result]));
      const counts: Record<VerificationStatus, number> = { mail_enabled: 0, invalid: 0, duplicate: 0, check_failed: 0 };
      uniqueRows.forEach((result) => { counts[result.status] += 1; });
      deletedStatusCounts.set(runId, counts);
    }
    setReport((current) => current ? (() => {
      const results = current.results.filter((result) => !result.id || !deleted.has(result.id));
      return { ...current, results, summary: summarizeResults(results) };
    })() : current);
    setHistoryResults((current) => Object.fromEntries(Object.entries(current).map(([runId, rows]) => [
      runId,
      rows.filter((result) => !deleted.has(result.id)),
    ])));
    setHistory((current) => current.map((run) => {
      const removed = groupedIds[run.id]?.length ?? 0;
      if (removed === 0) return run;
      const removedCounts = deletedStatusCounts.get(run.id);
      return {
        ...run,
        total_processed: Math.max(0, run.total_processed - removed),
        mail_enabled_count: Math.max(0, run.mail_enabled_count - (status === "risky" ? removedCounts?.mail_enabled ?? 0 : 0)),
        invalid_count: Math.max(0, run.invalid_count - (status === "invalid" ? removed : status === "risky" ? removedCounts?.invalid ?? 0 : 0)),
        duplicate_count: Math.max(0, run.duplicate_count - (status === "duplicate" ? removed : status === "risky" ? removedCounts?.duplicate ?? 0 : 0)),
        check_failed_count: Math.max(0, run.check_failed_count - (status === "risky" ? removedCounts?.check_failed ?? 0 : 0)),
      };
    }));
  };

  const confirmDeleteResults = async () => {
    if (!pendingDelete) return;
    setMutatingResults(true);
    setError("");
    const deletedIds: string[] = [];
    try {
      for (const [runId, resultIds] of Object.entries(pendingDelete.groupedIds)) {
        const { error: deleteError } = await supabase.rpc("delete_email_verification_results", {
          p_run_id: runId,
          p_result_ids: resultIds,
          p_expected_status: pendingDelete.status,
        });
        if (deleteError) throw deleteError;
        deletedIds.push(...resultIds);
      }
      applyDeletedResults(deletedIds, pendingDelete.status, pendingDelete.groupedIds);
      setSelectedResultIds(new Set());
      const deleteLabel = pendingDelete.status === "risky" ? "risk-flagged" : pendingDelete.status;
      setNotice(`Deleted ${deletedIds.length.toLocaleString()} ${deleteLabel} result${deletedIds.length === 1 ? "" : "s"}.`);
      setPendingDelete(null);
      await loadHistory();
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : "Could not delete verification results.");
      if (deletedIds.length > 0) {
        applyDeletedResults(deletedIds, pendingDelete.status, pendingDelete.groupedIds);
        await loadHistory();
      }
      setPendingDelete(null);
    } finally {
      setMutatingResults(false);
    }
  };

  const retryVerification = async (result: VerificationResult) => {
    if (!result.id || !result.runId || result.status !== "check_failed") return;
    setLoadingRun(result.id);
    setError("");
    try {
      const { data, error: invokeError } = await supabase.functions.invoke<VerificationResponse>("email-verifier", {
        body: { emails: [result.email] },
      });
      if (invokeError) throw invokeError;
      if (!data || data.validationMode !== "domain_routing" || data.results.length !== 1) {
        throw new Error("The verifier returned an incomplete retry result.");
      }
      const next = data.results[0];
      const retryAttempts = (result.retry_attempts ?? 0) + 1;
      const status = next.status;
      const reason = next.reason;
      const { error: updateError } = await supabase.rpc("update_email_verification_result", {
        p_result_id: result.id,
        p_status: status,
        p_reason: reason,
        p_retry_attempts: retryAttempts,
      });
      if (updateError) throw updateError;
      const updatedResult = { ...result, status, reason, retry_attempts: retryAttempts };
      setReport((current) => {
        if (!current) return current;
        const results = current.results.map((item) => item.id === result.id ? updatedResult : item);
        return { ...current, results, summary: summarizeResults(results) };
      });
      setReportBatch((current) => {
        if (!current || !report?.results.some((item) => item.id === result.id)) return current;
        const latestResults = report.results.map((item) => item.id === result.id ? updatedResult : item);
        return { ...current, emails: uniqueMailEnabledResults(latestResults).map((item) => item.email.trim().toLowerCase()) };
      });
      setHistoryResults((current) => Object.fromEntries(Object.entries(current).map(([runId, rows]) => [
        runId,
        rows.map((item) => item.id === result.id ? updatedResult as VerificationHistoryResult : item),
      ])));
      setHistory((current) => current.map((run) => run.id === result.runId ? {
        ...run,
        check_failed_count: Math.max(0, run.check_failed_count - (status === "check_failed" ? 0 : 1)),
        mail_enabled_count: run.mail_enabled_count + (status === "mail_enabled" ? 1 : 0),
        invalid_count: run.invalid_count + (status === "invalid" ? 1 : 0),
      } : run));
      setNotice(`Retry ${retryAttempts} saved for ${result.email}.`);
      await loadHistory();
    } catch (retryError) {
      setError(retryError instanceof Error ? retryError.message : "Could not retry this email verification.");
    } finally {
      setLoadingRun(null);
    }
  };

  const toggleResultSelection = (resultId: string) => {
    setSelectedResultIds((current) => {
      const next = new Set(current);
      if (next.has(resultId)) next.delete(resultId);
      else next.add(resultId);
      return next;
    });
  };

  const renderResultTable = (rows: VerificationResult[], filter: VerificationFilter) => {
    const visibleRows = rows.filter((result) => matchesVerificationFilter(result, filter));
    const duplicateGroups = filter === "duplicate" ? getDuplicateGroups(visibleRows) : [];
    const riskCategoryFilter = filter === "disposable" || filter === "role_based";
    const deletableRows = visibleRows.filter((result) =>
      riskCategoryFilter ? isRiskFlagged(result) : result.status === "invalid" || result.status === "duplicate",
    );
    const selectedInvalidRows = visibleRows.filter((result) =>
      result.status === "invalid" && result.id && selectedResultIds.has(result.id),
    );
    const selectedRiskRows = visibleRows.filter((result) =>
      isRiskFlagged(result) && result.id && selectedResultIds.has(result.id),
    );
    const canDeleteInvalid = filter === "invalid" && deletableRows.some((result) => result.id && result.runId);
    const canDeleteDuplicates = filter === "duplicate" && deletableRows.some((result) => result.id && result.runId);
    const canDeleteRisky = riskCategoryFilter && deletableRows.some((result) => result.id && result.runId);

    return <>
      {(canDeleteInvalid || canDeleteDuplicates || canDeleteRisky) && <div className="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-neutral-200 bg-neutral-50 p-3">
        {canDeleteInvalid && <label className="inline-flex items-center gap-2 text-sm font-medium text-neutral-700">
          <input type="checkbox" checked={deletableRows.filter((result) => result.id).length > 0 && deletableRows.filter((result) => result.id).every((result) => selectedResultIds.has(result.id ?? ""))}
            onChange={(event) => {
              const checked = event.currentTarget.checked;
              setSelectedResultIds((current) => {
              const next = new Set(current);
              deletableRows.forEach((result) => result.id && (checked ? next.add(result.id) : next.delete(result.id)));
              return next;
              });
            }} />
          Select All Invalid Emails
        </label>}
        {canDeleteInvalid && <button type="button"
          onClick={() => beginDeleteResults(selectedInvalidRows.length > 0 ? selectedInvalidRows : deletableRows, "invalid")}
          disabled={mutatingResults || (selectedInvalidRows.length === 0 && deletableRows.length === 0)}
          className="inline-flex min-h-9 items-center gap-2 rounded-lg bg-red-600 px-3 py-2 text-sm font-semibold text-white hover:bg-red-700 disabled:opacity-50">
          <Trash2 size={15} />{selectedInvalidRows.length ? `Delete Selected Invalid (${selectedInvalidRows.length})` : "Delete All Invalid Emails"}
        </button>}
        {canDeleteDuplicates && <button type="button" onClick={() => beginDeleteResults(deletableRows, "duplicate")}
          disabled={mutatingResults} className="inline-flex min-h-9 items-center gap-2 rounded-lg bg-red-600 px-3 py-2 text-sm font-semibold text-white hover:bg-red-700 disabled:opacity-50">
          <Trash2 size={15} />Delete Duplicate Emails
        </button>}
        {canDeleteRisky && <>
          <label className="inline-flex items-center gap-2 text-sm font-medium text-neutral-700">
            <input type="checkbox" checked={deletableRows.filter((result) => result.id).length > 0 && deletableRows.filter((result) => result.id).every((result) => selectedResultIds.has(result.id ?? ""))}
              onChange={(event) => {
                const checked = event.currentTarget.checked;
                setSelectedResultIds((current) => {
                  const next = new Set(current);
                  deletableRows.forEach((result) => result.id && (checked ? next.add(result.id) : next.delete(result.id)));
                  return next;
                });
              }} />
            Select All Flagged Emails
          </label>
          <button type="button"
            onClick={() => beginDeleteResults(selectedRiskRows.length > 0 ? selectedRiskRows : deletableRows, "risky")}
            disabled={mutatingResults || (selectedRiskRows.length === 0 && deletableRows.length === 0)}
            className="inline-flex min-h-9 items-center gap-2 rounded-lg bg-red-600 px-3 py-2 text-sm font-semibold text-white hover:bg-red-700 disabled:opacity-50">
            <Trash2 size={15} />{selectedRiskRows.length ? `Delete Selected Flagged (${selectedRiskRows.length})` : "Delete Flagged Emails"}
          </button>
        </>}
      </div>}
      <div className="overflow-x-auto rounded-lg border border-neutral-200 bg-white">
        <table className="w-full min-w-[520px] text-left text-sm">
          <thead className="bg-neutral-50 text-neutral-500"><tr>
            {(filter === "invalid" || riskCategoryFilter) && <th className="w-10 p-3"><span className="sr-only">Select</span></th>}
            <th className="p-3">Address{filter ? ` · ${verificationFilterLabel(filter)}` : ""}</th>
            <th className="p-3">Result</th><th className="p-3">Details</th>
            {filter === "check_failed" && <th className="p-3">Action</th>}
          </tr></thead>
          <tbody className="divide-y divide-neutral-100">
            {filter === "duplicate" ? duplicateGroups.map((group) => <tr key={group.email.toLowerCase()}>
              <td className="break-all p-3 font-mono text-xs">{group.email}</td>
              <td className="whitespace-nowrap p-3 text-xs font-medium text-amber-700">Duplicate</td>
              <td className="p-3 text-xs text-neutral-600">{group.results.length} duplicate{group.results.length === 1 ? "" : "s"}</td>
            </tr>) : visibleRows.map((result, index) => <tr key={result.id ?? `${result.email}-${index}`}>
              {(filter === "invalid" || riskCategoryFilter) && <td className="p-3">
                <input type="checkbox" aria-label={`Select ${result.email}`}
                  checked={Boolean(result.id && selectedResultIds.has(result.id))}
                  disabled={!result.id}
                  onChange={() => result.id && toggleResultSelection(result.id)} />
              </td>}
              <td className="break-all p-3 font-mono text-xs">{result.email}</td>
              <td className="p-3">
                <span className={`whitespace-nowrap text-xs font-medium ${resultColors[result.status]}`}>{resultLabels[result.status]}</span>
                <span className="mt-1 flex flex-wrap gap-1">
                  {hasVerificationFlag(result, "disposable") && <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-medium text-amber-800">Disposable</span>}
                  {hasVerificationFlag(result, "role_based") && <span className="rounded-full bg-orange-100 px-2 py-0.5 text-[10px] font-medium text-orange-800">Role-Based</span>}
                </span>
              </td>
              <td className="p-3 text-xs text-neutral-500">{result.reason ?? "Domain mail routing found."}{result.retry_attempts ? ` · ${result.retry_attempts} retry attempt${result.retry_attempts === 1 ? "" : "s"}` : ""}</td>
              {filter === "check_failed" && <td className="p-3">
                <button type="button" onClick={() => void retryVerification(result)}
                  disabled={!result.id || !result.runId || loadingRun === result.id || (result.retry_attempts ?? 0) >= 3}
                  title={(result.retry_attempts ?? 0) >= 3 ? "Retry limit reached; this result remains unknown." : "Retry the DNS mail-routing check."}
                  className="inline-flex min-h-9 items-center gap-2 rounded-lg border border-primary-200 px-3 py-1.5 text-xs font-semibold text-primary-700 hover:bg-primary-50 disabled:opacity-50">
                  {loadingRun === result.id ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
                  {(result.retry_attempts ?? 0) >= 3 ? "Retry limit reached" : "Re-verify"}
                </button>
              </td>}
            </tr>)}
            {(filter === "duplicate" ? duplicateGroups.length : visibleRows.length) === 0 &&
              <tr><td colSpan={filter === "invalid" || riskCategoryFilter ? 4 : filter === "check_failed" ? 4 : 3} className="p-5 text-center text-sm text-neutral-500">
                {filter ? `No ${verificationFilterLabel(filter).toLowerCase()} results were found in this run.` : "No verification results are available."}
              </td></tr>}
          </tbody>
        </table>
      </div>
    </>;
  };

  const updateInput = (value: string) => {
    setInput(value);
    setReport(null);
    setReportFilter(null);
    setError("");
    setNotice("");
  };

  const visibleReportResults = report?.results.filter((result) => matchesVerificationFilter(result, reportFilter)) ?? [];
  const reportFilterLabel = verificationFilterLabel(reportFilter);
  const previewEmailCount = extractEmailAddresses(input).length;

  return (
    <div className="w-full px-4 py-10 sm:px-6 lg:px-8 animate-fade-in">
      <header className="mb-7 flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="mb-2 text-xs uppercase tracking-wider text-neutral-500">Contact quality</p>
          <h1 className="mb-2 text-3xl font-bold">Email Verifier</h1>
          <p className="max-w-2xl text-neutral-600">Check address formatting, domain mail routing, and common mailbox risk signals before choosing whether to use an address.</p>
        </div>
        <div className="flex items-center gap-2 rounded-lg border border-neutral-200 bg-white px-3 py-2 text-sm text-neutral-600">
          <ShieldCheck size={17} className="text-primary-700" /> DNS/MX only · no email sent
        </div>
      </header>

      <section className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_300px]">
        <div className="min-w-0 space-y-5">
          <div className="border-b border-neutral-200" role="tablist" aria-label="Address source">
            {([ ["manual", "Paste addresses"], ["csv", "Import Files"], ["list", "Saved list"] ] as const).map(([target, label]) => (
              <button key={target} role="tab" aria-selected={mode === target} onClick={() => { setMode(target); setError(""); setNotice(""); }}
                disabled={importingFiles}
                className={`mr-4 border-b-2 px-1 py-3 text-sm font-medium ${mode === target ? "border-primary-600 text-primary-700" : "border-transparent text-neutral-500 hover:text-neutral-800"} disabled:cursor-not-allowed disabled:opacity-50`}>
                {label}
              </button>
            ))}
          </div>

          {mode === "manual" && <label className="block text-sm font-medium">Email addresses · {previewEmailCount.toLocaleString()} detected<textarea value={input} onChange={(event) => updateInput(event.target.value)} rows={11} placeholder={"name@example.com\nsecond@example.org"} className="mt-2 w-full resize-y rounded-lg border border-neutral-200 bg-white px-3 py-3 font-mono text-sm" /></label>}

          {mode === "csv" && <section className="rounded-lg border border-neutral-200 bg-white p-5">
            <div
              onDragOver={(event) => { event.preventDefault(); setDraggingFiles(true); }}
              onDragLeave={() => setDraggingFiles(false)}
              onDrop={(event) => {
                event.preventDefault();
                setDraggingFiles(false);
                void uploadFiles(event.dataTransfer.files);
              }}
              className={`rounded-lg border border-dashed px-4 py-6 text-center transition-colors ${draggingFiles ? "border-primary-500 bg-primary-50" : "border-neutral-300 hover:border-primary-400"}`}
            >
              <label className="flex cursor-pointer flex-col items-center">
                {importingFiles ? <Loader2 size={23} className="mb-2 animate-spin text-primary-700" /> : <FileUp size={23} className="mb-2 text-primary-700" />}
                <span className="text-sm font-medium">{importingFiles ? "Extracting email addresses..." : "Upload CSV, Excel, PDF, Word, TXT, or paste emails"}</span>
                <span className="mt-1 text-xs text-neutral-500">Supports CSV, TSV, XLSX, XLS, ODS, PDF, DOCX, DOC, RTF, TXT, JSON, XML, and VCF. Drop multiple files or select them here.</span>
                <input type="file" multiple disabled={importingFiles}
                  accept=".csv,.tsv,.xlsx,.xls,.ods,.pdf,.docx,.doc,.rtf,.txt,.json,.xml,.vcf,text/csv,text/tab-separated-values,application/pdf,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel,application/vnd.oasis.opendocument.spreadsheet,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/msword,application/rtf,text/plain,application/json,text/xml,text/vcard"
                  onChange={(event) => {
                    const files = event.currentTarget.files;
                    if (files) void uploadFiles(files);
                    event.currentTarget.value = "";
                  }}
                  className="sr-only" />
              </label>
            </div>
            {importingFiles && <NetvantagePreloader statusText="Extracting email addresses from your files..." />}
            {importedFiles.length > 0 && <div className="mt-4 rounded-lg border border-green-200 bg-green-50 p-3">
              <p className="mb-2 text-sm font-semibold text-green-900">Imported files · {previewEmailCount.toLocaleString()} unique emails in preview</p>
              <ul className="space-y-1">
                {importedFiles.map((file, index) => <li key={`${file.fileName}-${index}`} className="flex flex-wrap items-center justify-between gap-2 text-xs text-green-800">
                  <span className="break-all font-medium">{file.fileName}</span>
                  <span>{file.fileType} · {file.emailCount.toLocaleString()} unique emails extracted</span>
                </li>)}
              </ul>
            </div>}
            <label className="mt-4 block text-sm font-medium">Email preview · {previewEmailCount.toLocaleString()} detected
              <textarea value={input} onChange={(event) => updateInput(event.target.value)} rows={7} disabled={importingFiles}
                placeholder="Upload supported files or paste email addresses, document text, or spreadsheet rows"
                className="mt-2 w-full resize-y rounded-lg border border-neutral-200 px-3 py-2.5 font-mono text-sm disabled:bg-neutral-50" />
            </label>
          </section>}

          {mode === "list" && <section className="rounded-lg border border-neutral-200 bg-white p-5">
            <label className="block text-sm font-medium">Saved email list<select value={selectedList} onChange={(event) => setSelectedList(event.target.value)} className="mt-2 w-full rounded-lg border border-neutral-200 bg-white px-3 py-2.5">
              <option value="">Choose a list</option>{lists.map((list) => <option key={list.id} value={list.id}>{list.name} ({list.contactCount === undefined ? "count loading" : `${list.contactCount.toLocaleString()} emails`})</option>)}
            </select></label>
            <button onClick={() => void loadList()} disabled={!selectedList || loadingList} className="mt-3 inline-flex items-center gap-2 rounded-lg border border-neutral-200 px-3 py-2 text-sm font-medium disabled:opacity-50">
              {loadingList ? <Loader2 size={16} className="animate-spin" /> : <ListFilter size={16} />}Load list for review
            </button>
            {loadingList && <NetvantagePreloader statusText="Loading addresses from the saved list..." />}
            <label className="mt-4 block text-sm font-medium">Loaded addresses<textarea value={input} onChange={(event) => updateInput(event.target.value)} rows={8} placeholder="Choose a saved list to load its addresses" className="mt-2 w-full resize-y rounded-lg border border-neutral-200 px-3 py-2.5 font-mono text-sm" /></label>
          </section>}

          {error && <p role="alert" className="flex items-start gap-2 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-700"><AlertCircle size={16} className="mt-0.5 shrink-0" />{error}</p>}
          {notice && <p role="status" className="rounded-lg border border-green-300 bg-green-50 p-3 text-sm text-green-800">{notice}</p>}

          <button onClick={() => void verify()} disabled={busy || loadingList || importingFiles || !input.trim()} className="inline-flex items-center gap-2 rounded-lg bg-primary-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-primary-700 disabled:opacity-50">
            {busy ? <Loader2 size={17} className="animate-spin" /> : <BadgeCheck size={17} />}Check address and domain signals
          </button>
          {busy && <NetvantagePreloader statusText="Checking address and domain signals..." />}
        </div>

        <aside className="h-fit rounded-lg border border-amber-200 bg-amber-50 p-5">
          <h2 className="text-sm font-semibold text-amber-950">Scope of this check</h2>
          <p className="mt-2 text-sm text-amber-900">Checks include syntax, duplicates, DNS/MX mail routing, common disposable-domain matches, and role-based mailbox prefixes. The MX result is domain-level only: no SMTP mailbox handshake, catch-all test, or email delivery is attempted.</p>
          <p className="mt-3 text-sm text-amber-900">Disposable and role-based tags are heuristic; this check does not identify spam traps or prove an individual mailbox exists or can receive messages. Use addresses only when you have permission to contact them. List additions require a separate confirmation.</p>
        </aside>
      </section>

      {report && <section className="mt-8" aria-live="polite">
        {onSendMessage && reportBatch && reportBatch.emails.length > 0 && <div className="mb-4 flex flex-col gap-3 rounded-xl border border-primary-200 bg-primary-50 p-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <p className="font-semibold text-primary-950">Ready for messaging</p>
            <p className="mt-1 text-sm text-primary-800">{reportBatch.emails.length.toLocaleString()} MX-routed, unflagged addresses from {reportBatch.batchLabel}.</p>
          </div>
          <button onClick={openReportSendDialog} className="inline-flex min-h-11 items-center justify-center gap-2 rounded-lg bg-primary-600 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-primary-700">
            <Send size={16} />Send a Message
          </button>
        </div>}
        <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-5">
          <div className="rounded-lg border border-neutral-200 bg-white p-4">
            <p className="text-xs text-neutral-500">Processed</p><p className="mt-1 text-xl font-semibold">{report.summary.totalProcessed.toLocaleString()}</p>
          </div>
          {VERIFICATION_STATUSES.map((status) => {
            const label = status === "mail_enabled" ? "MX Records Found" : resultLabels[status];
            const count = status === "mail_enabled" ? report.summary.mailEnabledCount
              : status === "invalid" ? report.summary.invalidCount
                : status === "duplicate" ? report.summary.duplicateCount : report.summary.checkFailedCount;
            const colors = status === "mail_enabled" ? ["border-green-400 bg-green-100", "border-neutral-200 bg-white hover:border-green-300 hover:bg-green-50", "text-green-700"]
              : status === "invalid" ? ["border-red-400 bg-red-100", "border-neutral-200 bg-white hover:border-red-300 hover:bg-red-50", "text-red-700"]
                : status === "duplicate" ? ["border-amber-400 bg-amber-100", "border-neutral-200 bg-white hover:border-amber-300 hover:bg-amber-50", "text-amber-700"]
                  : ["border-neutral-400 bg-neutral-100", "border-neutral-200 bg-white hover:border-neutral-300 hover:bg-neutral-50", "text-neutral-700"];
            return <button key={status} type="button" aria-pressed={reportFilter === status}
              onClick={() => setReportFilter((current) => current === status ? null : status)}
              className={`rounded-lg border p-4 text-left transition-colors focus:outline-none focus:ring-2 focus:ring-primary-500 ${reportFilter === status ? colors[0] : colors[1]}`}>
              <p className={`text-xs font-medium ${colors[2]}`}>{label} · View list</p>
              <p className={`mt-1 text-xl font-semibold ${colors[2]}`}>{count.toLocaleString()}</p>
            </button>;
          })}
          {(["disposable", "role_based"] as const).map((flag) => {
            const count = report.results.filter((result) => hasVerificationFlag(result, flag)).length;
            const selected = reportFilter === flag;
            const colors = flag === "disposable"
              ? ["border-amber-400 bg-amber-100", "border-neutral-200 bg-white hover:border-amber-300 hover:bg-amber-50", "text-amber-800"]
              : ["border-orange-400 bg-orange-100", "border-neutral-200 bg-white hover:border-orange-300 hover:bg-orange-50", "text-orange-800"];
            return <button key={flag} type="button" aria-pressed={selected}
              onClick={() => setReportFilter((current) => current === flag ? null : flag)}
              className={`rounded-lg border p-4 text-left transition-colors focus:outline-none focus:ring-2 focus:ring-primary-500 ${selected ? colors[0] : colors[1]}`}>
              <p className={`text-xs font-medium ${colors[2]}`}>{verificationFlagLabels[flag]} · View list</p>
              <p className={`mt-1 text-xl font-semibold ${colors[2]}`}>{count.toLocaleString()}</p>
            </button>;
          })}
        </div>
        {reportFilter && <div className="mb-3 flex flex-col gap-3 rounded-xl border border-neutral-200 bg-neutral-50 p-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <p className="font-semibold text-neutral-900">{reportFilter === "mail_enabled" ? "MX Records Found" : reportFilterLabel} <span className="text-neutral-500">({visibleReportResults.length.toLocaleString()})</span></p>
            <p className="mt-1 text-sm text-neutral-600">
              {reportFilter === "mail_enabled"
                ? "These domains have mail-routing records; individual mailboxes have not been verified."
                : reportFilter === "disposable" || reportFilter === "role_based"
                  ? "These addresses are flagged for review and are excluded from the default transfer selection."
                : "This view contains only addresses with the selected verification status."}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={() => setReportFilter(null)} className="inline-flex min-h-10 items-center justify-center rounded-lg border border-neutral-300 bg-white px-3 py-2 text-sm font-medium text-neutral-700 hover:bg-neutral-100">Show all results</button>
            {onSendMessage && reportFilter === "mail_enabled" && <button
              type="button"
              onClick={openReportSendDialog}
              disabled={!reportBatch || reportBatch.emails.length === 0}
              className="inline-flex min-h-10 items-center justify-center gap-2 rounded-lg bg-primary-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Send size={16} />Add Eligible Emails to a List
            </button>}
          </div>
        </div>}
        {renderResultTable(report.results, reportFilter)}
      </section>}

      <section className="mt-8" aria-labelledby="verification-history-title">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 id="verification-history-title" className="flex items-center gap-2 text-lg font-semibold text-neutral-900"><History size={19} />Saved verification history</h2>
            <p className="mt-1 text-sm text-neutral-500">Your 20 most recent checks, grouped by run.</p>
          </div>
          <button onClick={() => void loadHistory()} disabled={historyLoading} className="inline-flex items-center gap-2 rounded-lg border border-neutral-200 bg-white px-3 py-2 text-sm font-medium disabled:opacity-50">
            {historyLoading ? <Loader2 size={15} className="animate-spin" /> : <RefreshCw size={15} />}Refresh
          </button>
        </div>
        {historyError && <p role="alert" className="mb-3 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-700">{historyError}</p>}
        {historyCacheError && <p role="alert" className="mb-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">{historyCacheError}</p>}
        {historyLoading && history.length === 0 ? <NetvantagePreloader statusText="Loading saved verification checks..." />
          : history.length === 0 ? <p className="rounded-lg border border-neutral-200 bg-white p-5 text-sm text-neutral-500">No saved checks yet. Verification results will appear here.</p>
            : <div className="space-y-3">
              {history.map((run) => {
                const isExpanded = expandedRun === run.id;
                const rows = historyResults[run.id];
                return <article key={run.id} className="overflow-hidden rounded-lg border border-neutral-200 bg-white">
                  <div className="space-y-3 p-4">
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                      <button
                        type="button"
                        aria-expanded={isExpanded}
                        onClick={() => void toggleHistoryRun(run.id)}
                        disabled={loadingRun !== null && loadingRun !== run.id}
                        className="flex min-w-0 flex-1 items-center justify-between gap-4 text-left hover:opacity-80 disabled:opacity-60"
                      >
                        <span className="min-w-0">
                          <span className="block text-sm font-semibold text-neutral-900">Verified Emails</span>
                          <span className="mt-1 block text-xs text-neutral-500">
                            {formatDateTime(run.created_at)} · {run.source === "manual" ? "Pasted" : run.source === "csv" ? "File import" : "Saved list"} / Processed · {run.total_processed.toLocaleString()} checked
                          </span>
                        </span>
                        {isExpanded ? <ChevronUp size={18} className="shrink-0 text-neutral-500" /> : <ChevronDown size={18} className="shrink-0 text-neutral-500" />}
                      </button>
                      {onSendMessage && <button
                        type="button"
                        onClick={() => void openHistorySendDialog(run)}
                        disabled={loadingRun !== null || run.mail_enabled_count === 0}
                        title={run.mail_enabled_count === 0 ? "This batch has no MX-routed addresses." : "Transfer eligible addresses to an email list"}
                        className="inline-flex min-h-10 w-full items-center justify-center gap-2 rounded-lg bg-primary-600 px-3 py-2 text-sm font-semibold text-white transition hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto"
                      >
                        {loadingRun === run.id ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} />}
                        Send Message
                      </button>}
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {VERIFICATION_STATUSES.map((status) => {
                        const count = status === "mail_enabled" ? run.mail_enabled_count
                          : status === "invalid" ? run.invalid_count
                            : status === "duplicate" ? run.duplicate_count : run.check_failed_count;
                        const active = isExpanded && historyFilter === status;
                        const colors = status === "mail_enabled" ? "text-green-700 bg-green-50 hover:bg-green-100"
                          : status === "invalid" ? "text-red-700 bg-red-50 hover:bg-red-100"
                            : status === "duplicate" ? "text-amber-700 bg-amber-50 hover:bg-amber-100"
                              : "text-neutral-700 bg-neutral-100 hover:bg-neutral-200";
                        return <button key={status} type="button" aria-pressed={active}
                          onClick={() => void selectHistoryStatus(run.id, status)}
                          disabled={loadingRun !== null && loadingRun !== run.id}
                          className={`rounded-full px-2.5 py-1 text-xs font-medium transition ${colors} ${active ? "ring-2 ring-primary-500 ring-offset-1" : ""}`}>
                          {status === "mail_enabled" ? "MX found" : resultLabels[status]} · {count.toLocaleString()}
                        </button>;
                      })}
                        {isExpanded && (historyResults[run.id] ?? []).length > 0 && (["disposable", "role_based"] as const).map((flag) => {
                          const count = (historyResults[run.id] ?? []).filter((result) => hasVerificationFlag(result, flag)).length;
                          if (count === 0) return null;
                          return <button key={flag} type="button" aria-pressed={historyFilter === flag}
                            onClick={() => void selectHistoryStatus(run.id, flag)}
                            disabled={loadingRun !== null && loadingRun !== run.id}
                            className={`rounded-full px-2.5 py-1 text-xs font-medium text-amber-800 bg-amber-50 hover:bg-amber-100 ${historyFilter === flag ? "ring-2 ring-primary-500 ring-offset-1" : ""}`}>
                            {verificationFlagLabels[flag]} · {count.toLocaleString()}
                          </button>;
                        })}
                      {isExpanded && <button type="button" onClick={() => setHistoryFilter(null)}
                        className="rounded-full border border-neutral-200 px-2.5 py-1 text-xs font-medium text-neutral-600 hover:bg-neutral-50">
                        All results
                      </button>}
                    </div>
                  </div>
                  {isExpanded && <div className="border-t border-neutral-200">
                    {loadingRun === run.id ? <NetvantagePreloader statusText="Loading verification results..." />
                      : rows ? renderResultTable(rows, historyFilter)
                        : <p className="p-4 text-sm text-neutral-500">No result rows were found for this check.</p>}
                  </div>}
                </article>;
              })}
            </div>}
      </section>

      {sendDialog && <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="presentation">
        <section role="dialog" aria-modal="true" aria-labelledby="verified-list-dialog-title" className="w-full max-w-lg rounded-2xl border border-neutral-200 bg-white p-6 shadow-xl">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h2 id="verified-list-dialog-title" className="text-lg font-semibold text-neutral-900">Transfer eligible emails to a list</h2>
              <p className="mt-1 text-sm text-neutral-600">Only unique addresses with MX records and without disposable or role-based flags are included. MX records do not confirm mailbox existence.</p>
            </div>
            <button type="button" onClick={() => setSendDialog(null)} aria-label="Close" className="rounded-lg p-1 text-neutral-500 hover:bg-neutral-100"><X size={18} /></button>
          </div>
          <div className="mt-5 rounded-xl border border-green-200 bg-green-50 p-4">
            <p className="text-sm font-medium text-green-900">{sendDialog.emails.length.toLocaleString()} unique, MX-routed, unflagged addresses</p>
            <p className="mt-1 text-xs text-green-800">{sendDialog.batchLabel}</p>
          </div>
          <div className="mt-5 flex gap-2">
            <button type="button" aria-pressed={!sendToNewList} onClick={() => setSendToNewList(false)}
              className={`flex-1 rounded-lg border px-3 py-2 text-sm font-medium ${!sendToNewList ? "border-primary-500 bg-primary-50 text-primary-800" : "border-neutral-200 text-neutral-600"}`}>
              Existing list
            </button>
            <button type="button" aria-pressed={sendToNewList} onClick={() => setSendToNewList(true)}
              className={`flex-1 rounded-lg border px-3 py-2 text-sm font-medium ${sendToNewList ? "border-primary-500 bg-primary-50 text-primary-800" : "border-neutral-200 text-neutral-600"}`}>
              Create new list
            </button>
          </div>
          {sendToNewList
            ? <label className="mt-4 block text-sm font-medium text-neutral-700">New list name
              <input value={sendNewListName} onChange={(event) => setSendNewListName(event.target.value)} maxLength={120}
                placeholder="e.g. Verified contacts" className="mt-1.5 w-full rounded-lg border border-neutral-300 px-3 py-2.5" />
            </label>
            : <label className="mt-4 block text-sm font-medium text-neutral-700">Email list
              <select value={sendListId} onChange={(event) => setSendListId(event.target.value)} disabled={listsLoading}
                className="mt-1.5 w-full rounded-lg border border-neutral-300 bg-white px-3 py-2.5">
                <option value="">{listsLoading ? "Loading lists..." : "Choose a saved list"}</option>
                {lists.map((list) => <option key={list.id} value={list.id}>{list.name} ({list.contactCount === undefined ? "count loading" : `${list.contactCount.toLocaleString()} emails`})</option>)}
              </select>
              {!listsLoading && lists.length === 0 && <span className="mt-1 block text-xs text-neutral-500">There are no saved lists yet. Choose “Create new list.”</span>}
            </label>}
          {error && <p role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">{error}</p>}
          <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <button type="button" onClick={() => setSendDialog(null)} disabled={savingSendList}
              className="min-h-10 rounded-lg border border-neutral-300 px-4 py-2 text-sm font-medium text-neutral-700 hover:bg-neutral-50">Cancel</button>
            <button type="button" onClick={() => void saveVerifiedEmailsToList()}
              disabled={savingSendList || listsLoading || (!sendToNewList && !sendListId) || (sendToNewList && !sendNewListName.trim())}
              className="inline-flex min-h-10 items-center justify-center gap-2 rounded-lg bg-primary-600 px-4 py-2 text-sm font-semibold text-white hover:bg-primary-700 disabled:opacity-50">
              {savingSendList ? <Loader2 size={16} className="animate-spin" /> : <Check size={16} />}
              Save and open message composer
            </button>
          </div>
        </section>
      </div>}

      {pendingDelete && <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="presentation">
        <section role="alertdialog" aria-modal="true" aria-labelledby="delete-results-title" className="w-full max-w-md rounded-2xl border border-neutral-200 bg-white p-6 shadow-xl">
          <h2 id="delete-results-title" className="text-lg font-semibold text-neutral-900">
            Delete {pendingDelete.status === "risky" ? "risk-flagged" : pendingDelete.status} email results?
          </h2>
          <p className="mt-2 text-sm text-neutral-600">
            {Object.values(pendingDelete.groupedIds).reduce((total, ids) => total + ids.length, 0).toLocaleString()} result records will be permanently removed from this verification history. Related run counts will be updated.
          </p>
          <div className="mt-6 flex justify-end gap-2">
            <button type="button" onClick={() => setPendingDelete(null)} disabled={mutatingResults}
              className="min-h-10 rounded-lg border border-neutral-300 px-4 py-2 text-sm font-medium text-neutral-700">Cancel</button>
            <button type="button" onClick={() => void confirmDeleteResults()} disabled={mutatingResults}
              className="inline-flex min-h-10 items-center gap-2 rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-700 disabled:opacity-50">
              {mutatingResults ? <Loader2 size={15} className="animate-spin" /> : <Trash2 size={15} />}Delete permanently
            </button>
          </div>
        </section>
      </div>}
    </div>
  );
}
