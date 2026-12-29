import { useCallback, useEffect, useState } from "react";
import { AlertCircle, BadgeCheck, ChevronDown, ChevronUp, FileUp, History, Loader2, ListFilter, RefreshCw, ShieldCheck } from "lucide-react";
import { supabase } from "@/lib/supabase";

interface SavedList {
  id: string;
  name: string;
}

interface VerificationResult {
  email: string;
  status: "mail_enabled" | "invalid" | "duplicate" | "check_failed";
  reason: string | null;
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
}

type InputMode = "manual" | "csv" | "list";

const resultLabels: Record<VerificationResult["status"], string> = {
  mail_enabled: "Mail routing found",
  invalid: "Invalid",
  duplicate: "Duplicate",
  check_failed: "Check failed",
};

const resultColors: Record<VerificationResult["status"], string> = {
  mail_enabled: "text-green-700",
  invalid: "text-red-700",
  duplicate: "text-amber-700",
  check_failed: "text-neutral-700",
};

function splitCandidates(value: string) {
  return value.split(/[\r\n,;]+/)
    .map((candidate) => candidate.trim().replace(/^.*<([^<>]+)>.*$/, "$1").replace(/^['"]|['"]$/g, "").trim())
    .filter(Boolean);
}

export function EmailVerifierPage() {
  const [mode, setMode] = useState<InputMode>("manual");
  const [input, setInput] = useState("");
  const [lists, setLists] = useState<SavedList[]>([]);
  const [selectedList, setSelectedList] = useState("");
  const [loadingList, setLoadingList] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [report, setReport] = useState<VerificationResponse | null>(null);
  const [history, setHistory] = useState<VerificationHistoryRun[]>([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyError, setHistoryError] = useState("");
  const [expandedRun, setExpandedRun] = useState<string | null>(null);
  const [historyResults, setHistoryResults] = useState<Record<string, VerificationHistoryResult[]>>({});
  const [loadingRun, setLoadingRun] = useState<string | null>(null);

  const loadHistory = useCallback(async () => {
    setHistoryLoading(true);
    setHistoryError("");
    const { data, error: historyLoadError } = await supabase.from("email_verification_runs")
      .select("id,source,created_at,total_processed,mail_enabled_count,invalid_count,duplicate_count,check_failed_count")
      .order("created_at", { ascending: false })
      .limit(20);
    if (historyLoadError) {
      setHistoryError(historyLoadError.message);
    } else {
      setHistory((data as VerificationHistoryRun[]) ?? []);
    }
    setHistoryLoading(false);
  }, []);

  useEffect(() => {
    let active = true;
    void supabase.from("email_lists").select("id,name").order("name").then(({ data, error: listError }) => {
      if (!active) return;
      if (listError) setError(listError.message);
      setLists((data as SavedList[]) ?? []);
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  const uploadCsv = async (file?: File) => {
    if (!file) return;
    setError("");
    setNotice("");
    setReport(null);
    try {
      setInput(await file.text());
      setNotice(`Loaded ${file.name}. Review the addresses before checking.`);
    } catch {
      setError("Could not read this file.");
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
      setNotice(`Loaded ${emails.length.toLocaleString()} addresses for review. The saved list was not changed.`);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Could not load this list.");
    }
    setLoadingList(false);
  };

  const verify = async () => {
    const emails = splitCandidates(input);
    if (emails.length === 0) {
      setError("Add email addresses or load a CSV or saved list first.");
      return;
    }
    if (emails.length > 2000) {
      setError("Check up to 2,000 addresses at a time.");
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const { data, error: invokeError } = await supabase.functions.invoke<VerificationResponse>("email-verifier", {
        body: { emails },
      });
      if (invokeError) throw invokeError;
      if (!data || data.validationMode !== "domain_routing") {
        throw new Error("Deploy the updated email-verifier function to enable domain mail-routing checks.");
      }
      setReport(data);
      const { error: saveError } = await supabase.rpc("save_email_verification_run", {
        p_source: mode,
        p_results: data.results,
        p_summary: data.summary,
      });
      if (saveError) {
        setError(`Verification completed, but its results could not be saved to history: ${saveError.message}`);
      } else {
        setNotice("Verification results saved to history.");
        await loadHistory();
      }
    } catch (verifyError) {
      setError(verifyError instanceof Error ? verifyError.message : "Could not check these addresses.");
    }
    setBusy(false);
  };

  const toggleHistoryRun = async (runId: string) => {
    if (expandedRun === runId) {
      setExpandedRun(null);
      return;
    }
    setExpandedRun(runId);
    if (historyResults[runId]) return;

    setLoadingRun(runId);
    setHistoryError("");
    const { data, error: resultsError } = await supabase.from("email_verification_results")
      .select("id,email,status,reason")
      .eq("run_id", runId)
      .order("position")
      .range(0, 1999);
    if (resultsError) {
      setHistoryError(resultsError.message);
    } else {
      setHistoryResults((current) => ({ ...current, [runId]: (data as VerificationHistoryResult[]) ?? [] }));
    }
    setLoadingRun(null);
  };

  const updateInput = (value: string) => {
    setInput(value);
    setReport(null);
    setError("");
    setNotice("");
  };

  return (
    <div className="mx-auto max-w-6xl px-4 py-10 sm:px-6 lg:px-8 animate-fade-in">
      <header className="mb-7 flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="mb-2 text-xs uppercase tracking-wider text-neutral-500">Contact quality</p>
          <h1 className="mb-2 text-3xl font-bold">Email Verifier</h1>
          <p className="max-w-2xl text-neutral-600">Check address formatting and domain mail-routing records without changing your saved contacts.</p>
        </div>
        <div className="flex items-center gap-2 rounded-lg border border-neutral-200 bg-white px-3 py-2 text-sm text-neutral-600">
          <ShieldCheck size={17} className="text-primary-700" /> Read-only review
        </div>
      </header>

      <section className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_300px]">
        <div className="min-w-0 space-y-5">
          <div className="border-b border-neutral-200" role="tablist" aria-label="Address source">
            {([ ["manual", "Paste addresses"], ["csv", "Import CSV"], ["list", "Saved list"] ] as const).map(([target, label]) => (
              <button key={target} role="tab" aria-selected={mode === target} onClick={() => { setMode(target); setError(""); setNotice(""); }}
                className={`mr-4 border-b-2 px-1 py-3 text-sm font-medium ${mode === target ? "border-primary-600 text-primary-700" : "border-transparent text-neutral-500 hover:text-neutral-800"}`}>
                {label}
              </button>
            ))}
          </div>

          {mode === "manual" && <label className="block text-sm font-medium">Email addresses<textarea value={input} onChange={(event) => updateInput(event.target.value)} rows={11} placeholder={"name@example.com\nsecond@example.org"} className="mt-2 w-full resize-y rounded-lg border border-neutral-200 bg-white px-3 py-3 font-mono text-sm" /></label>}

          {mode === "csv" && <section className="rounded-lg border border-neutral-200 bg-white p-5">
            <label className="flex min-h-40 cursor-pointer flex-col items-center justify-center rounded-lg border border-dashed border-neutral-300 px-4 text-center hover:border-primary-400">
              <FileUp size={23} className="mb-2 text-primary-700" />
              <span className="text-sm font-medium">Choose a CSV file</span>
              <span className="mt-1 text-xs text-neutral-500">CSV text is read locally; review it before checking.</span>
              <input type="file" accept=".csv,text/csv" onChange={(event) => { void uploadCsv(event.target.files?.[0]); event.currentTarget.value = ""; }} className="sr-only" />
            </label>
            <label className="mt-4 block text-sm font-medium">Imported CSV contents<textarea value={input} onChange={(event) => updateInput(event.target.value)} rows={7} placeholder="Choose a CSV or paste CSV rows" className="mt-2 w-full resize-y rounded-lg border border-neutral-200 px-3 py-2.5 font-mono text-sm" /></label>
          </section>}

          {mode === "list" && <section className="rounded-lg border border-neutral-200 bg-white p-5">
            <label className="block text-sm font-medium">Saved email list<select value={selectedList} onChange={(event) => setSelectedList(event.target.value)} className="mt-2 w-full rounded-lg border border-neutral-200 bg-white px-3 py-2.5">
              <option value="">Choose a list</option>{lists.map((list) => <option key={list.id} value={list.id}>{list.name}</option>)}
            </select></label>
            <button onClick={() => void loadList()} disabled={!selectedList || loadingList} className="mt-3 inline-flex items-center gap-2 rounded-lg border border-neutral-200 px-3 py-2 text-sm font-medium disabled:opacity-50">
              {loadingList ? <Loader2 size={16} className="animate-spin" /> : <ListFilter size={16} />}Load list for review
            </button>
            <label className="mt-4 block text-sm font-medium">Loaded addresses<textarea value={input} onChange={(event) => updateInput(event.target.value)} rows={8} placeholder="Choose a saved list to load its addresses" className="mt-2 w-full resize-y rounded-lg border border-neutral-200 px-3 py-2.5 font-mono text-sm" /></label>
          </section>}

          {error && <p role="alert" className="flex items-start gap-2 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-700"><AlertCircle size={16} className="mt-0.5 shrink-0" />{error}</p>}
          {notice && <p role="status" className="rounded-lg border border-green-300 bg-green-50 p-3 text-sm text-green-800">{notice}</p>}

          <button onClick={() => void verify()} disabled={busy || loadingList || !input.trim()} className="inline-flex items-center gap-2 rounded-lg bg-primary-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-primary-700 disabled:opacity-50">
            {busy ? <Loader2 size={17} className="animate-spin" /> : <BadgeCheck size={17} />}Check address and mail domain
          </button>
        </div>

        <aside className="h-fit rounded-lg border border-amber-200 bg-amber-50 p-5">
          <h2 className="text-sm font-semibold text-amber-950">Scope of this check</h2>
          <p className="mt-2 text-sm text-amber-900">Results check syntax, duplicates, and DNS mail-routing records. A mail-enabled domain does not prove that a specific mailbox exists or can receive messages; this check does not contact mail servers or send email.</p>
          <p className="mt-3 text-sm text-amber-900">Use addresses only when you have permission to contact them. This review never changes saved lists or sends messages.</p>
        </aside>
      </section>

      {report && <section className="mt-8" aria-live="polite">
        <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
          {[["Processed", report.summary.totalProcessed], ["Mail routing found", report.summary.mailEnabledCount], ["Invalid", report.summary.invalidCount], ["Duplicates", report.summary.duplicateCount], ["Check failed", report.summary.checkFailedCount]].map(([label, count]) => (
            <div key={label} className="rounded-lg border border-neutral-200 bg-white p-4">
              <p className="text-xs text-neutral-500">{label}</p><p className="mt-1 text-xl font-semibold">{Number(count).toLocaleString()}</p>
            </div>
          ))}
        </div>
        <div className="overflow-x-auto rounded-lg border border-neutral-200 bg-white">
          <table className="w-full min-w-[520px] text-left text-sm">
            <thead className="bg-neutral-50 text-neutral-500"><tr><th className="p-3">Address</th><th className="p-3">Result</th><th className="p-3">Details</th></tr></thead>
            <tbody className="divide-y divide-neutral-100">
              {report.results.map((result, index) => <tr key={`${result.email}-${index}`}>
                <td className="break-all p-3 font-mono text-xs">{result.email}</td>
                <td className={`whitespace-nowrap p-3 text-xs font-medium ${resultColors[result.status]}`}>{resultLabels[result.status]}</td>
                <td className="p-3 text-xs text-neutral-500">{result.reason ?? "Domain mail routing found."}</td>
              </tr>)}
            </tbody>
          </table>
        </div>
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
        {historyLoading && history.length === 0 ? <p className="rounded-lg border border-neutral-200 bg-white p-5 text-sm text-neutral-500">Loading saved checks...</p>
          : history.length === 0 ? <p className="rounded-lg border border-neutral-200 bg-white p-5 text-sm text-neutral-500">No saved checks yet. Verification results will appear here.</p>
            : <div className="space-y-3">
              {history.map((run) => {
                const isExpanded = expandedRun === run.id;
                const rows = historyResults[run.id];
                return <article key={run.id} className="overflow-hidden rounded-lg border border-neutral-200 bg-white">
                  <button
                    type="button"
                    aria-expanded={isExpanded}
                    onClick={() => void toggleHistoryRun(run.id)}
                    disabled={loadingRun !== null && loadingRun !== run.id}
                    className="flex w-full flex-wrap items-center justify-between gap-4 p-4 text-left hover:bg-neutral-50 disabled:opacity-60"
                  >
                    <span className="w-full min-w-0 sm:w-auto sm:flex-1">
                      <span className="block text-sm font-semibold text-neutral-900">{new Date(run.created_at).toLocaleString()}</span>
                      <span className="mt-1 block text-xs text-neutral-500">
                        {run.source === "manual" ? "Pasted addresses" : run.source === "csv" ? "CSV import" : "Saved list"} · {run.total_processed.toLocaleString()} checked
                      </span>
                    </span>
                    <span className="flex flex-wrap gap-2 text-xs">
                      <span className="rounded-full bg-green-50 px-2.5 py-1 text-green-700">{run.mail_enabled_count} mail-enabled</span>
                      <span className="rounded-full bg-red-50 px-2.5 py-1 text-red-700">{run.invalid_count} invalid</span>
                      <span className="rounded-full bg-amber-50 px-2.5 py-1 text-amber-700">{run.duplicate_count} duplicates</span>
                      <span className="rounded-full bg-neutral-100 px-2.5 py-1 text-neutral-700">{run.check_failed_count} failed</span>
                    </span>
                    {isExpanded ? <ChevronUp size={18} className="shrink-0 text-neutral-500" /> : <ChevronDown size={18} className="shrink-0 text-neutral-500" />}
                  </button>
                  {isExpanded && <div className="border-t border-neutral-200">
                    {loadingRun === run.id ? <p className="p-4 text-sm text-neutral-500">Loading results...</p>
                      : rows && rows.length > 0 ? <div className="overflow-x-auto">
                        <table className="w-full min-w-[520px] text-left text-sm">
                          <thead className="bg-neutral-50 text-neutral-500"><tr><th className="p-3">Address</th><th className="p-3">Result</th><th className="p-3">Details</th></tr></thead>
                          <tbody className="divide-y divide-neutral-100">
                            {rows.map((result) => <tr key={result.id}>
                              <td className="break-all p-3 font-mono text-xs">{result.email}</td>
                              <td className={`whitespace-nowrap p-3 text-xs font-medium ${resultColors[result.status]}`}>{resultLabels[result.status]}</td>
                              <td className="p-3 text-xs text-neutral-500">{result.reason ?? "Domain mail routing found."}</td>
                            </tr>)}
                          </tbody>
                        </table>
                      </div> : <p className="p-4 text-sm text-neutral-500">No result rows were found for this check.</p>}
                  </div>}
                </article>;
              })}
            </div>}
      </section>
    </div>
  );
}
