import { useCallback, useEffect, useState } from "react";
import { AlertCircle, Activity, Check, CheckCircle2, Clock, Edit2, Loader2, Plus, RefreshCw, Server, Trash2, Zap } from "lucide-react";
import { supabase } from "@/lib/supabase";
import { useAuth } from "@/lib/auth";
import { testSmtpConnection } from "@/lib/smtp";

interface SmtpSettings {
  id: string;
  host: string;
  port: number;
  username: string;
  encryption: string;
  from_email: string;
  from_name: string | null;
  imap_host: string | null;
  imap_port: number;
  imap_encryption: string;
  imap_username: string | null;
  inbound_webhook_token: string | null;
  is_active: boolean;
}

interface SmtpRateState {
  messages_per_minute: number;
  attempts_this_minute: number;
  minute_started_at: string;
  paused_until: string | null;
  last_provider_response: string | null;
}

interface SmtpAttempt {
  id: number;
  recipient: string;
  outcome: "sent" | "failed" | "throttled";
  provider_response: string | null;
  created_at: string;
}

interface SmtpAnalytics {
  sent: number;
  delivered: number;
  failed: number;
  bounced: number;
  pending: number;
  recentAttempts: SmtpAttempt[];
  rateState: SmtpRateState | null;
}

interface SmtpPageCache {
  configs: SmtpSettings[];
  selectedAnalyticsId: string | null;
  analytics: Record<string, SmtpAnalytics>;
}

function smtpCacheKey(userId: string): string {
  return `netvantage-smtp-page-v1:${userId}`;
}

function isSmtpSettings(value: unknown): value is SmtpSettings {
  if (!value || typeof value !== "object") return false;
  const config = value as Partial<SmtpSettings>;
  return typeof config.id === "string" &&
    typeof config.host === "string" &&
    typeof config.username === "string" &&
    typeof config.encryption === "string" &&
    typeof config.from_email === "string" &&
    typeof config.port === "number" &&
    typeof config.imap_port === "number" &&
    typeof config.is_active === "boolean";
}

function isSmtpAnalytics(value: unknown): value is SmtpAnalytics {
  if (!value || typeof value !== "object") return false;
  const analytics = value as Partial<SmtpAnalytics>;
  const validCounters = ["sent", "delivered", "failed", "bounced", "pending"].every((key) =>
    typeof analytics[key as keyof SmtpAnalytics] === "number"
  );
  const validAttempts = Array.isArray(analytics.recentAttempts) && analytics.recentAttempts.every((attempt) =>
    Boolean(attempt) &&
    typeof attempt.id === "number" &&
    typeof attempt.recipient === "string" &&
    typeof attempt.outcome === "string" &&
    typeof attempt.created_at === "string"
  );
  const rate = analytics.rateState;
  const validRate = rate === null || Boolean(rate && typeof rate === "object" &&
    typeof rate.messages_per_minute === "number" &&
    typeof rate.attempts_this_minute === "number");
  return validCounters && validAttempts && validRate;
}

function readSmtpCache(userId: string | undefined): SmtpPageCache | null {
  if (!userId) return null;
  try {
    const raw = localStorage.getItem(smtpCacheKey(userId));
    if (!raw) return null;
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const cache = value as Partial<SmtpPageCache>;
    const analytics: Record<string, SmtpAnalytics> = {};
    if (cache.analytics && typeof cache.analytics === "object" && !Array.isArray(cache.analytics)) {
      for (const [id, item] of Object.entries(cache.analytics)) {
        if (isSmtpAnalytics(item)) analytics[id] = item;
      }
    }
    return {
      configs: Array.isArray(cache.configs) ? cache.configs.filter(isSmtpSettings) : [],
      selectedAnalyticsId: typeof cache.selectedAnalyticsId === "string" ? cache.selectedAnalyticsId : null,
      analytics,
    };
  } catch {
    return null;
  }
}

export function SmtpSettingsPage() {
  const { session, user } = useAuth();
  const [configs, setConfigs] = useState<SmtpSettings[]>(() => readSmtpCache(user?.id)?.configs ?? []);
  const [config, setConfig] = useState<SmtpSettings | null>(() => {
    const cached = readSmtpCache(user?.id)?.configs ?? [];
    return cached.find((item) => item.is_active) ?? cached[0] ?? null;
  });
  const [selectedAnalyticsId, setSelectedAnalyticsId] = useState<string | null>(() => readSmtpCache(user?.id)?.selectedAnalyticsId ?? null);
  const [analyticsByAccount, setAnalyticsByAccount] = useState<Record<string, SmtpAnalytics>>(() => readSmtpCache(user?.id)?.analytics ?? {});
  const [configureOpen, setConfigureOpen] = useState(false);
  const [host, setHost] = useState("");
  const [port, setPort] = useState(587);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [encryption, setEncryption] = useState("tls");
  const [fromEmail, setFromEmail] = useState("");
  const [fromName, setFromName] = useState("");
  const [imapHost, setImapHost] = useState("");
  const [imapPort, setImapPort] = useState(993);
  const [imapEncryption, setImapEncryption] = useState("ssl");
  const [imapUsername, setImapUsername] = useState("");
  const [imapPassword, setImapPassword] = useState("");
  const [inboundWebhookToken, setInboundWebhookToken] = useState("");
  const [loading, setLoading] = useState(() => (readSmtpCache(user?.id)?.configs.length ?? 0) === 0);
  const [saving, setSaving] = useState(false);
  const [savingImap, setSavingImap] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testingImap, setTestingImap] = useState(false);
  const [statusLoading, setStatusLoading] = useState(false);
  const [feedback, setFeedback] = useState<{ success: boolean; message: string } | null>(null);

  const loadAdaptiveStatus = useCallback(async (smtpConfigId: string) => {
    setStatusLoading(true);
    const [stateResult, attemptsResult, sentResult, failedResult, deliveredResult, bouncedResult, pendingResult] = await Promise.all([
      supabase.from("smtp_provider_rate_state")
        .select("messages_per_minute,attempts_this_minute,minute_started_at,paused_until,last_provider_response")
        .eq("smtp_config_id", smtpConfigId).maybeSingle(),
      supabase.from("smtp_dispatch_attempts")
        .select("id,recipient,outcome,provider_response,created_at")
        .eq("smtp_config_id", smtpConfigId).order("created_at", { ascending: false }).limit(20),
      supabase.from("smtp_dispatch_attempts").select("id", { count: "exact", head: true }).eq("smtp_config_id", smtpConfigId).eq("outcome", "sent"),
      supabase.from("smtp_dispatch_attempts").select("id", { count: "exact", head: true }).eq("smtp_config_id", smtpConfigId).eq("outcome", "failed"),
      supabase.from("email_message_threads").select("id", { count: "exact", head: true }).eq("smtp_config_id", smtpConfigId).in("status", ["delivered", "replied"]),
      supabase.from("smtp_bounce_entries").select("id", { count: "exact", head: true }).eq("smtp_config_id", smtpConfigId),
      supabase.from("campaign_queue").select("recipients,total_sent,total_failed").eq("smtp_config_id", smtpConfigId).in("status", ["queued", "sending"]),
    ]);
    const error = stateResult.error ?? attemptsResult.error ?? sentResult.error ?? failedResult.error ?? deliveredResult.error ?? bouncedResult.error ?? pendingResult.error;
    if (error) {
      setStatusLoading(false);
      setFeedback({ success: false, message: `Could not load SMTP analytics: ${error.message}` });
      return;
    }
    const attempts = (attemptsResult.data as SmtpAttempt[]) ?? [];
    const metrics: SmtpAnalytics = {
      sent: sentResult.count ?? 0,
      delivered: deliveredResult.count ?? 0,
      failed: failedResult.count ?? 0,
      bounced: bouncedResult.count ?? 0,
      pending: (pendingResult.data ?? []).reduce((total, campaign) =>
        total + Math.max(0, campaign.recipients.length - campaign.total_sent - campaign.total_failed), 0),
      recentAttempts: attempts,
      rateState: stateResult.data as SmtpRateState | null,
    };
    setAnalyticsByAccount((current) => ({ ...current, [smtpConfigId]: metrics }));
    setStatusLoading(false);
  }, []);

  useEffect(() => {
    if (!user?.id) return;
    try {
      const cache: SmtpPageCache = {
        configs: configs.map((item) => ({ ...item, inbound_webhook_token: null })),
        selectedAnalyticsId,
        analytics: analyticsByAccount,
      };
      localStorage.setItem(smtpCacheKey(user.id), JSON.stringify(cache));
    } catch (error) {
      setFeedback({
        success: false,
        message: error instanceof Error ? `Could not save the SMTP page's local cache: ${error.message}` : "Could not save the SMTP page's local cache.",
      });
    }
  }, [analyticsByAccount, configs, selectedAnalyticsId, user?.id]);

  const applyConfig = useCallback((saved: SmtpSettings | null) => {
    if (!saved) {
      setHost("");
      setPort(587);
      setUsername("");
      setPassword("");
      setEncryption("tls");
      setFromEmail("");
      setFromName("");
      setImapHost("");
      setImapPort(993);
      setImapEncryption("ssl");
      setImapUsername("");
      setImapPassword("");
      setInboundWebhookToken("");
      setConfig(null);
      return;
    }
    setConfig(saved);
    setHost(saved.host);
    setPort(saved.port);
    setUsername(saved.username);
    setEncryption(saved.encryption);
    setFromEmail(saved.from_email);
    setFromName(saved.from_name ?? "");
    setImapHost(saved.imap_host ?? "");
    setImapPort(saved.imap_port ?? 993);
    setImapEncryption(saved.imap_encryption ?? "ssl");
    setImapUsername(saved.imap_username ?? "");
    setImapPassword("");
    setInboundWebhookToken(saved.inbound_webhook_token ?? "");
    setPassword("");
  }, []);

  useEffect(() => {
    let active = true;
    const load = async () => {
      const savedConfigs: SmtpSettings[] = [];
      for (let offset = 0; ; offset += 1000) {
        const { data, error } = await supabase.from("smtp_configs")
          .select("id,host,port,username,encryption,from_email,from_name,imap_host,imap_port,imap_encryption,imap_username,inbound_webhook_token,is_active")
          .order("created_at", { ascending: true })
          .range(offset, offset + 999);
        if (!active) return;
        if (error) {
          setFeedback({ success: false, message: `Could not load saved SMTP accounts: ${error.message}` });
          setLoading(false);
          return;
        }
        savedConfigs.push(...((data as SmtpSettings[] | null) ?? []));
        if ((data ?? []).length < 1000) break;
      }
      if (!active) return;
      setConfigs(savedConfigs);
      const saved = savedConfigs.find((item) => item.is_active) ?? savedConfigs[0] ?? null;
      if (saved) applyConfig(saved);
      else applyConfig(null);
      setSelectedAnalyticsId((current) => savedConfigs.some((item) => item.id === current) ? current : saved?.id ?? null);
      setLoading(false);
    };
    void load();
    return () => { active = false; };
  }, [applyConfig]);

  useEffect(() => {
    if (selectedAnalyticsId && configs.some((item) => item.id === selectedAnalyticsId)) {
      void loadAdaptiveStatus(selectedAnalyticsId);
    }
  }, [configs, loadAdaptiveStatus, selectedAnalyticsId]);

  const saveSmtpSettings = async () => {
    setFeedback(null);
    if (!host.trim() || !username.trim() || !fromEmail.trim() || (!config && !password)) {
      setFeedback({ success: false, message: "Host, username, sender email, and an initial password are required." });
      return;
    }
    setSaving(true);
    const payload: Record<string, unknown> = {
      host: host.trim(), port: Number(port), username: username.trim(), encryption,
      from_email: fromEmail.trim(), from_name: fromName.trim() || null,
      inbound_webhook_token: inboundWebhookToken.trim() || null,
    };
    if (password) payload.password = password;
    const isEdit = Boolean(config);
    const { data, error } = isEdit
      ? await supabase.from("smtp_configs").update(payload).eq("id", config!.id).select("id").single()
      : await supabase.from("smtp_configs").insert({ ...payload, is_active: false, password, user_id: user?.id }).select("id").single();
    setSaving(false);
    if (error) {
      setFeedback({ success: false, message: error.message });
      return;
    }

    const savedId = data?.id ?? config?.id;
    if (savedId) {
      const { data: refreshed } = await supabase.from("smtp_configs")
        .select("id,host,port,username,encryption,from_email,from_name,imap_host,imap_port,imap_encryption,imap_username,inbound_webhook_token,is_active")
        .eq("id", savedId).maybeSingle();
      if (refreshed) {
        const activeConfig = { ...refreshed, is_active: true } as SmtpSettings;
        await supabase.from("smtp_configs").update({ is_active: false }).eq("user_id", user?.id ?? "").neq("id", savedId);
        await supabase.from("smtp_configs").update({ is_active: true }).eq("id", savedId);
        setConfigs((current) => [
          ...current.filter((item) => item.id !== savedId).map((item) => ({ ...item, is_active: false })),
          activeConfig,
        ]);
        setConfig(activeConfig);
        setSelectedAnalyticsId(savedId);
      }
      setPassword("");
      setFeedback({ success: true, message: isEdit ? "SMTP settings updated." : "SMTP account saved. Save IMAP settings separately when ready." });
      return;
    }
    setPassword("");
    setFeedback({ success: true, message: "SMTP settings saved." });
  };

  const saveImapSettings = async () => {
    setFeedback(null);
    if (!user || !config) {
      setFeedback({ success: false, message: "Save the SMTP account before saving IMAP settings independently." });
      return;
    }

    const imapHostValue = imapHost.trim();
    const imapPortValue = Number(imapPort);
    if (imapHostValue && (!Number.isInteger(imapPortValue) || imapPortValue < 1 || imapPortValue > 65535)) {
      setFeedback({ success: false, message: "Enter a valid IMAP port between 1 and 65535." });
      return;
    }

    setSavingImap(true);
    const payload: Record<string, unknown> = {
      imap_host: imapHostValue || null,
      imap_port: imapPortValue || config.imap_port || 993,
      imap_encryption: imapEncryption,
      imap_username: imapUsername.trim() || null,
    };
    if (imapPassword) payload.imap_password = imapPassword;
    else if (!imapHostValue) payload.imap_password = null;

    const { error } = await supabase.from("smtp_configs")
      .update(payload)
      .eq("id", config.id)
      .eq("user_id", user.id)
      .select("id")
      .single();
    setSavingImap(false);
    if (error) {
      setFeedback({ success: false, message: error.message });
      return;
    }

    const updatedConfig = {
      ...config,
      imap_host: imapHostValue || null,
      imap_port: imapPortValue || config.imap_port || 993,
      imap_encryption: imapEncryption,
      imap_username: imapUsername.trim() || null,
    };
    setConfig(updatedConfig);
    setConfigs((current) => current.map((item) => item.id === config.id ? updatedConfig : item));
    setImapPassword("");
    setFeedback({ success: true, message: "IMAP inbox settings saved independently." });
  };

  const selectConfig = async (id: string) => {
    if (!user) return;
    const { error } = await supabase.from("smtp_configs").update({ is_active: false }).eq("user_id", user.id);
    if (error) {
      setFeedback({ success: false, message: error.message });
      return;
    }
    const { error: updateError } = await supabase.from("smtp_configs").update({ is_active: true }).eq("id", id).eq("user_id", user.id);
    if (updateError) {
      setFeedback({ success: false, message: updateError.message });
      return;
    }
    const next = configs.find((item) => item.id === id) ?? null;
    setConfigs((current) => current.map((item) => ({ ...item, is_active: item.id === id }))); 
    if (next) applyConfig(next);
    setFeedback({ success: true, message: "Active SMTP account updated." });
  };

  const configureNewAccount = () => {
    applyConfig(null);
    setConfigureOpen(true);
    setFeedback(null);
  };

  const editConfig = (saved: SmtpSettings) => {
    applyConfig(saved);
    setConfigureOpen(true);
    setFeedback(null);
  };

  const removeConfig = async (id: string) => {
    if (configs.length <= 1) {
      setFeedback({ success: false, message: "Keep at least one SMTP account saved." });
      return;
    }
    const deletedWasActive = configs.some((item) => item.id === id && item.is_active);
    const { error } = await supabase.from("smtp_configs").delete().eq("id", id).eq("user_id", user?.id ?? "");
    if (error) {
      setFeedback({ success: false, message: error.message });
      return;
    }
    const remaining = configs.filter((item) => item.id !== id);
    setConfigs(remaining);
    const next = remaining.find((item) => item.is_active) ?? remaining[0] ?? null;
    if (deletedWasActive && next) {
      const { error: activeError } = await supabase.from("smtp_configs")
        .update({ is_active: true })
        .eq("id", next.id)
        .eq("user_id", user?.id ?? "");
      if (activeError) {
        setFeedback({ success: false, message: `SMTP account was deleted, but the next account could not be activated: ${activeError.message}` });
      } else {
        setConfigs((current) => current.map((item) => ({ ...item, is_active: item.id === next.id })));
        setFeedback({ success: true, message: "SMTP account deleted; the next saved account is now active." });
      }
    } else {
      setFeedback({ success: true, message: "SMTP account deleted." });
    }
    if (selectedAnalyticsId === id) {
      setSelectedAnalyticsId(next?.id ?? null);
      if (!next) setAnalyticsByAccount({});
    }
    applyConfig(next);
  };

  const test = async () => {
    if (!session) return;
    setTesting(true);
    setFeedback(null);
    const result = await testSmtpConnection(session.access_token, config?.id);
    setTesting(false);
    setFeedback({ success: result.success, message: result.message });
    if (config) void loadAdaptiveStatus(config.id);
  };

  const testImap = async () => {
    if (!session || !config?.imap_host) return;
    setTestingImap(true);
    setFeedback(null);
    const { data, error } = await supabase.functions.invoke<{ success?: boolean; message?: string; error?: string }>("email-imap-sync", {
      body: { action: "test", config_id: config.id },
    });
    setTestingImap(false);
    setFeedback({
      success: !error && Boolean(data?.success),
      message: error?.message ?? data?.message ?? data?.error ?? "Could not test the IMAP inbox.",
    });
  };

  const generateWebhookToken = () => {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    setInboundWebhookToken(Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(""));
  };

  const selectedAnalytics = selectedAnalyticsId ? analyticsByAccount[selectedAnalyticsId] : null;
  const selectedAnalyticsConfig = configs.find((item) => item.id === selectedAnalyticsId) ?? null;
  const rateState = selectedAnalytics?.rateState ?? null;
  const recentAttempts = selectedAnalytics?.recentAttempts ?? [];

  return (
    <div className="w-full px-4 sm:px-6 lg:px-8 py-10 animate-fade-in">
      <header className="mb-8">
        <p className="text-xs uppercase tracking-wider text-neutral-500 mb-2">Delivery settings</p>
        <h1 className="text-3xl font-bold mb-2">SMTP configuration</h1>
        <p className="text-neutral-600">Configure and test the mail server used by your message campaigns.</p>
      </header>

      {feedback && <div role={feedback.success ? "status" : "alert"} className={`mb-5 flex items-start gap-2 p-3 border rounded-lg text-sm ${feedback.success ? "border-green-300 bg-green-50 text-green-800" : "border-red-300 bg-red-50 text-red-700"}`}>
        {feedback.success ? <CheckCircle2 size={16} className="shrink-0 mt-0.5" /> : <AlertCircle size={16} className="shrink-0 mt-0.5" />}{feedback.message}
      </div>}
      <section className="border border-neutral-200 bg-white rounded-lg overflow-hidden">
        <header className="flex flex-wrap items-center justify-between gap-3 p-5 border-b border-neutral-200">
          <div className="flex items-center gap-3"><div className="p-2 rounded-lg bg-neutral-100"><Server size={19} /></div><div><h2 className="font-semibold">Saved SMTP accounts</h2><p className="text-xs text-neutral-500">Select a card to view its sending analytics; use the active control to choose the account for new campaigns.</p></div></div>
          <button onClick={configureNewAccount} className="inline-flex items-center gap-2 px-3 py-2 bg-primary-600 text-white rounded-lg text-sm font-medium"><Plus size={16} />Add SMTP account</button>
        </header>
        {configs.length === 0 ? loading ? <div className="flex items-center gap-2 p-8 text-neutral-500"><Loader2 className="animate-spin" size={18} />Loading accounts</div> : <div className="p-8 text-center"><p className="text-sm text-neutral-600">No SMTP accounts saved yet.</p><button onClick={configureNewAccount} className="mt-3 inline-flex items-center gap-2 px-3 py-2 border border-neutral-200 rounded-lg text-sm font-medium"><Plus size={15} />Configure your first account</button></div> : <div className="divide-y divide-neutral-100">
          {configs.map((item) => <article key={item.id} className={`flex flex-wrap items-center justify-between gap-3 p-4 transition-colors ${selectedAnalyticsId === item.id ? "bg-primary-50/60" : ""}`}>
            <button type="button" onClick={() => setSelectedAnalyticsId(item.id)} aria-pressed={selectedAnalyticsId === item.id} className="min-w-0 flex-1 text-left">
              <span className="block truncate text-sm font-medium text-neutral-800">{item.from_name || item.from_email}</span>
              <span className="mt-1 block truncate text-xs text-neutral-500">{item.host} · {item.from_email}</span>
              <span className="mt-1 block text-xs font-medium text-primary-700">{selectedAnalyticsId === item.id ? "Viewing account analytics" : "View account analytics"}</span>
            </button>
            <div className="flex shrink-0 items-center gap-2">
              <span className={`rounded-full px-2 py-1 text-[10px] font-medium ${item.is_active ? "bg-green-100 text-green-700" : "bg-neutral-100 text-neutral-500"}`}>{item.is_active ? "Active" : "Saved"}</span>
              {!item.is_active && <button type="button" onClick={() => void selectConfig(item.id)} className="rounded border border-neutral-200 px-2.5 py-1.5 text-xs font-medium hover:border-primary-300">Use for sending</button>}
              <button onClick={() => editConfig(item)} className="p-2 rounded text-neutral-500 hover:text-primary-700" aria-label={`Edit ${item.from_email}`} title="Edit SMTP account"><Edit2 size={15} /></button>
              <button onClick={() => void removeConfig(item.id)} className="p-2 rounded text-neutral-500 hover:text-red-700" aria-label={`Delete ${item.from_email}`} title="Delete SMTP account"><Trash2 size={15} /></button>
            </div>
          </article>)}
        </div>}
      </section>
      <section className="mt-6 border border-neutral-200 bg-white rounded-lg overflow-hidden">
        <header className="flex flex-wrap items-center justify-between gap-3 p-5">
          <div><h2 className="font-semibold">Configure an account</h2><p className="mt-1 text-xs text-neutral-500">Add a server or edit a saved account’s connection details.</p></div>
          <button onClick={configureOpen ? () => setConfigureOpen(false) : configureNewAccount} className="px-3 py-2 border border-neutral-200 rounded-lg text-sm font-medium">{configureOpen ? "Close configuration" : "Configure account"}</button>
        </header>
        {configureOpen && <div className="border-t border-neutral-200 p-5">
          <h3 className="mb-4 text-sm font-semibold">{config ? `Edit ${config.from_email}` : "New SMTP account"}</h3>
          <div className="grid sm:grid-cols-2 gap-4">
            <label className="text-sm font-medium">Host<input value={host} onChange={(event) => setHost(event.target.value)} placeholder="smtp.example.com" autoComplete="off" className="mt-1.5 w-full px-3 py-2.5 border border-neutral-200 rounded-lg text-sm" /></label>
            <label className="text-sm font-medium">Port<input type="number" min={1} max={65535} value={port} onChange={(event) => setPort(Number(event.target.value))} className="mt-1.5 w-full px-3 py-2.5 border border-neutral-200 rounded-lg text-sm" /></label>
            <label className="text-sm font-medium">Username<input value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="username" className="mt-1.5 w-full px-3 py-2.5 border border-neutral-200 rounded-lg text-sm" /></label>
            <label className="text-sm font-medium">Password<input type="password" value={password} onChange={(event) => setPassword(event.target.value)} placeholder={config ? "Leave empty to keep saved password" : "SMTP password"} autoComplete="new-password" className="mt-1.5 w-full px-3 py-2.5 border border-neutral-200 rounded-lg text-sm" /></label>
            <label className="text-sm font-medium">Encryption<select value={encryption} onChange={(event) => setEncryption(event.target.value)} className="mt-1.5 w-full px-3 py-2.5 border border-neutral-200 rounded-lg bg-white text-sm"><option value="tls">STARTTLS</option><option value="ssl">SSL/TLS</option><option value="none">None</option></select></label>
            <label className="text-sm font-medium">From email<input type="email" value={fromEmail} onChange={(event) => setFromEmail(event.target.value)} autoComplete="email" className="mt-1.5 w-full px-3 py-2.5 border border-neutral-200 rounded-lg text-sm" /></label>
            <label className="text-sm font-medium">From name<input value={fromName} onChange={(event) => setFromName(event.target.value)} className="mt-1.5 w-full px-3 py-2.5 border border-neutral-200 rounded-lg text-sm" /></label>
            <div className="sm:col-span-2 rounded-lg border border-neutral-200 bg-neutral-50 p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h4 className="text-sm font-semibold">SMTP account settings</h4>
                  <p className="mt-1 text-xs text-neutral-500">Save SMTP server and sender details independently from IMAP inbox settings.</p>
                </div>
                <button type="button" onClick={() => void saveSmtpSettings()} disabled={saving} className="inline-flex items-center gap-2 rounded-lg bg-primary-600 px-3 py-2 text-sm font-medium text-white disabled:opacity-50">
                  {saving ? <Loader2 className="animate-spin" size={16} /> : <Check size={16} />}
                  Save SMTP settings
                </button>
              </div>
            </div>
            <div className="sm:col-span-2 rounded-lg border border-neutral-200 p-4">
              <h4 className="text-sm font-semibold">Internal reply inbox (IMAP)</h4>
              <p className="mt-1 text-xs text-neutral-500">Configure the inbox that receives replies. NetVantage checks this account and its available folders about every 10 seconds while the application is open and visible, backing off after errors. Scheduled server sync remains available when the browser is closed. The connection automatically tries SSL/993 and STARTTLS/143. Username and password default to the SMTP account credentials if left blank.</p>
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <label className="text-sm font-medium">IMAP host<input value={imapHost} onChange={(event) => setImapHost(event.target.value)} placeholder="mail.example.com" autoComplete="off" className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2.5 text-sm" /></label>
                <label className="text-sm font-medium">IMAP port<input type="number" min={1} max={65535} value={imapPort} onChange={(event) => setImapPort(Number(event.target.value))} className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2.5 text-sm" /></label>
                <label className="text-sm font-medium">IMAP encryption<select value={imapEncryption} onChange={(event) => setImapEncryption(event.target.value)} className="mt-1.5 w-full rounded-lg border border-neutral-200 bg-white px-3 py-2.5 text-sm"><option value="ssl">SSL/TLS</option><option value="tls">STARTTLS</option></select></label>
                <label className="text-sm font-medium">IMAP username (optional)<input value={imapUsername} onChange={(event) => setImapUsername(event.target.value)} placeholder={username || "Uses SMTP username"} autoComplete="username" className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2.5 text-sm" /></label>
                <label className="text-sm font-medium sm:col-span-2">IMAP password (optional)<input type="password" value={imapPassword} onChange={(event) => setImapPassword(event.target.value)} placeholder={config ? "Leave blank to keep saved password or use SMTP password" : "Uses SMTP password when blank"} autoComplete="new-password" className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2.5 text-sm" /></label>
              </div>
              <div className="mt-4 flex flex-wrap items-center gap-3">
                <button type="button" onClick={() => void saveImapSettings()} disabled={savingImap || !config} className="inline-flex items-center gap-2 rounded-lg border border-neutral-200 px-3 py-2 text-sm font-medium disabled:opacity-50">
                  {savingImap ? <Loader2 className="animate-spin" size={16} /> : <Check size={16} />}
                  Save IMAP settings
                </button>
                {!config && <span className="text-xs text-neutral-500">Save the SMTP account first to save IMAP settings separately.</span>}
              </div>
            </div>
            <div className="sm:col-span-2 rounded-lg border border-neutral-200 p-4">
              <h4 className="text-sm font-semibold">Internal inbound email webhook (optional)</h4>
              <p className="mt-1 text-xs text-neutral-500">This endpoint belongs to your NetVantage project. Use it only if your mail host can POST incoming messages; IMAP above will continue syncing the same replies automatically.</p>
              <p className="mt-3 break-all font-mono text-xs text-neutral-700">{`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/email-reply-webhook`}</p>
              <div className="mt-3 flex flex-wrap gap-2">
                <input aria-label="Inbound webhook token" value={inboundWebhookToken} readOnly placeholder="Generate a token before configuring your mail host" className="min-w-0 flex-1 rounded-lg border border-neutral-200 bg-neutral-50 px-3 py-2 font-mono text-xs" />
                <button type="button" onClick={generateWebhookToken} className="rounded-lg border border-neutral-200 px-3 py-2 text-xs font-medium">{inboundWebhookToken ? "Rotate token" : "Generate token"}</button>
              </div>
              <p className="mt-2 text-xs text-neutral-500">Save SMTP settings, then configure the mail host to POST either a raw RFC 822 message or JSON containing <code>from</code>, <code>subject</code>, <code>text</code>, <code>message_id</code>, and <code>in_reply_to</code>, with this token in <code>X-Email-Webhook-Token</code>.</p>
            </div>
          </div>
          <div className="mt-4 rounded-lg border border-neutral-200 bg-neutral-50 p-4 text-xs text-neutral-600">
            <p className="font-semibold text-neutral-800">Reply handling</p>
            <p className="mt-1">Outgoing messages use the SMTP host configured above. Replies are addressed to the From email; configure IMAP above to collect them into conversations and send reply alerts from this account.</p>
          </div>
          <div className="flex flex-wrap gap-3 mt-6">
            <button onClick={test} disabled={testing || !config} className="inline-flex items-center gap-2 px-4 py-2.5 border border-neutral-200 rounded-lg text-sm font-medium disabled:opacity-50">{testing ? <Loader2 className="animate-spin" size={16} /> : <Zap size={16} />}Send test email</button>
            <button onClick={() => void testImap()} disabled={testingImap || !config?.imap_host} className="inline-flex items-center gap-2 px-4 py-2.5 border border-neutral-200 rounded-lg text-sm font-medium disabled:opacity-50">{testingImap ? <Loader2 className="animate-spin" size={16} /> : <RefreshCw size={16} />}Test IMAP inbox</button>
          </div>
        </div>}
      </section>
      {selectedAnalyticsConfig && <section className="mt-6 border border-neutral-200 bg-white rounded-lg">
        <header className="p-5 border-b border-neutral-200 flex items-center justify-between gap-3">
          <div><h2 className="font-semibold flex items-center gap-2"><Activity size={17} />Sending analytics · {selectedAnalyticsConfig.from_name || selectedAnalyticsConfig.from_email}</h2><p className="mt-1 text-xs text-neutral-500">Statistics and delivery attempts are scoped to this SMTP account.</p></div>
          <button onClick={() => void loadAdaptiveStatus(selectedAnalyticsConfig.id)} disabled={statusLoading} title="Refresh delivery status" aria-label="Refresh delivery status" className="p-2 border border-neutral-200 rounded-lg disabled:opacity-50">
            {statusLoading ? <Loader2 className="animate-spin" size={16} /> : <RefreshCw size={16} />}
          </button>
        </header>
        <div className="grid grid-cols-2 gap-3 p-5 sm:grid-cols-3 xl:grid-cols-5">
          {[
            ["Sent", selectedAnalytics?.sent ?? 0, "text-primary-700"],
            ["Delivered", selectedAnalytics?.delivered ?? 0, "text-green-700"],
            ["Failed", selectedAnalytics?.failed ?? 0, "text-red-700"],
            ["Bounced", selectedAnalytics?.bounced ?? 0, "text-red-700"],
            ["Pending", selectedAnalytics?.pending ?? 0, "text-amber-700"],
          ].map(([label, value, color]) => <div key={label} className="border border-neutral-200 rounded-lg p-4">
            <p className="text-xs text-neutral-500">{label}</p><p className={`mt-1 text-2xl font-semibold ${color}`}>{Number(value).toLocaleString()}</p>
          </div>)}
        </div>
        <div className="grid sm:grid-cols-2 gap-3 px-5 pb-5">
          <div className="border border-neutral-200 rounded-lg p-4">
            <p className="text-xs text-neutral-500">Adaptive send rate</p>
            <p className="mt-1 text-lg font-semibold">{rateState ? `${rateState.messages_per_minute} messages/minute` : "Initial rate: 1 message/minute"}</p>
            <p className="mt-1 text-xs text-neutral-500">{rateState ? `${rateState.attempts_this_minute} attempts in current window` : "Rate increases after successful sends and backs off on provider throttling."}</p>
          </div>
          <div className="border border-neutral-200 rounded-lg p-4">
            <p className="text-xs text-neutral-500">Provider response</p>
            {rateState?.paused_until && new Date(rateState.paused_until) > new Date()
              ? <p className="mt-1 flex items-center gap-1.5 text-sm font-medium text-amber-700"><Clock size={15} />Paused until {new Date(rateState.paused_until).toLocaleString()}</p>
              : <p className="mt-1 text-sm font-medium text-green-700">Ready for adaptive dispatch</p>}
            {rateState?.last_provider_response && <p className="mt-1 text-xs text-neutral-500 break-words">{rateState.last_provider_response}</p>}
          </div>
        </div>
        <div className="border-t border-neutral-200">
          <h3 className="px-5 py-3 text-sm font-medium">Recent delivery attempts · {selectedAnalyticsConfig.from_email}</h3>
          {recentAttempts.length ? <div className="divide-y divide-neutral-100">{recentAttempts.map((attempt) => <article key={attempt.id} className="px-5 py-3 flex flex-wrap items-center justify-between gap-2 text-sm">
            <span className="min-w-0 truncate font-mono text-xs">{attempt.recipient}</span>
            <span className={`text-xs font-medium ${attempt.outcome === "sent" ? "text-green-700" : attempt.outcome === "throttled" ? "text-amber-700" : "text-red-700"}`}>{attempt.outcome}</span>
            <time className="text-xs text-neutral-500">{new Date(attempt.created_at).toLocaleString()}</time>
          </article>)}</div> : <p className="px-5 pb-5 text-sm text-neutral-500">No delivery attempts recorded yet.</p>}
        </div>
      </section>}
    </div>
  );
}