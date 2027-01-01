import { useCallback, useEffect, useState } from "react";
import { AlertCircle, Activity, Check, CheckCircle2, Clock, Edit2, Loader2, Plus, RefreshCw, Server, Trash2, Zap } from "lucide-react";
import { supabase } from "@/lib/supabase";
import { useAuth } from "@/lib/auth";
import { NetvantagePreloader } from "@/components/NetvantagePreloader";
import { testSmtpConnection } from "@/lib/smtp";
import { formatImapSyncInvocationError } from "@/lib/imap-sync-errors";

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
  baseline_hourly_limit: number;
  hourly_limit: number;
  is_active: boolean;
}

interface SmtpRateState {
  messages_per_minute: number;
  attempts_this_minute: number;
  minute_started_at: string;
  hourly_attempts: number;
  hourly_window_started_at: string;
  paused_until: string | null;
  pause_reason: string | null;
  last_provider_response: string | null;
  adaptive_hourly_limit: number;
  baseline_hourly_limit: number;
  health_score: number;
  last_adjustment: "up" | "held" | "throttled_down" | "quarantined";
  last_adjustment_reason: string;
  last_provider_code: number | null;
  last_provider_response_at: string | null;
  cooldown_until: string | null;
  last_latency_ms: number | null;
}

interface SmtpAttempt {
  id: number;
  recipient: string;
  outcome: "sent" | "failed" | "throttled" | "retrying";
  provider_response: string | null;
  provider_code: number | null;
  response_category: string | null;
  latency_ms: number | null;
  created_at: string;
}

interface SmtpAnalytics {
  sent: number;
  delivered: number;
  failed: number;
  bounced: number;
  pending: number;
  acceptanceRate: number;
  throughputMinute: number;
  throughputHour: number;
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

function countdownText(value: string | null | undefined, now: number): string {
  if (!value) return "soon";
  const seconds = Math.max(0, Math.ceil((new Date(value).getTime() - now) / 1000));
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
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
    (typeof config.hourly_limit === "number" || config.hourly_limit === undefined) &&
    (typeof config.baseline_hourly_limit === "number" || config.baseline_hourly_limit === undefined) &&
    typeof config.is_active === "boolean";
}

function isSmtpAnalytics(value: unknown): value is SmtpAnalytics {
  if (!value || typeof value !== "object") return false;
  const analytics = value as Partial<SmtpAnalytics>;
  const validCounters = ["sent", "delivered", "failed", "bounced", "pending"].every((key) =>
    typeof analytics[key as keyof SmtpAnalytics] === "number"
  ) && typeof analytics.acceptanceRate === "number" &&
    typeof analytics.throughputMinute === "number" &&
    typeof analytics.throughputHour === "number";
  const validAttempts = Array.isArray(analytics.recentAttempts) && analytics.recentAttempts.every((attempt) =>
    Boolean(attempt) &&
    typeof attempt.id === "number" &&
    typeof attempt.recipient === "string" &&
    typeof attempt.outcome === "string" &&
    (typeof attempt.provider_code === "number" || attempt.provider_code === null) &&
    (typeof attempt.response_category === "string" || attempt.response_category === null) &&
    (typeof attempt.latency_ms === "number" || attempt.latency_ms === null) &&
    typeof attempt.created_at === "string"
  );
  const rate = analytics.rateState;
  const validRate = rate === null || Boolean(rate && typeof rate === "object" &&
    typeof rate.messages_per_minute === "number" &&
    typeof rate.attempts_this_minute === "number" &&
    typeof rate.adaptive_hourly_limit === "number" &&
    typeof rate.health_score === "number");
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
      configs: Array.isArray(cache.configs) ? cache.configs.filter(isSmtpSettings).map((item) => ({
        ...item,
        hourly_limit: item.hourly_limit ?? 100,
        baseline_hourly_limit: item.baseline_hourly_limit ?? 20,
      })) : [],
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
  const [hourlyLimit, setHourlyLimit] = useState(100);
  const [baselineHourlyLimit, setBaselineHourlyLimit] = useState(20);
  const [imapHost, setImapHost] = useState("");
  const [imapPort, setImapPort] = useState(993);
  const [imapEncryption, setImapEncryption] = useState("ssl");
  const [imapUsername, setImapUsername] = useState("");
  const [imapPassword, setImapPassword] = useState("");
  const [inboundWebhookToken, setInboundWebhookToken] = useState("");
  const [loading, setLoading] = useState(() => (readSmtpCache(user?.id)?.configs.length ?? 0) === 0);
  const [saving, setSaving] = useState(false);
  const [savingImap, setSavingImap] = useState(false);
  const [savingWebhook, setSavingWebhook] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testingImap, setTestingImap] = useState(false);
  const [statusLoading, setStatusLoading] = useState(false);
  const [feedback, setFeedback] = useState<{ success: boolean; message: string } | null>(null);
  const [clockNow, setClockNow] = useState(() => Date.now());

  const loadAdaptiveStatus = useCallback(async (smtpConfigId: string) => {
    setStatusLoading(true);
    const now = new Date();
    const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const hourAgo = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
    const minuteAgo = new Date(now.getTime() - 60 * 1000).toISOString();
    const [stateResult, attemptsResult, sentResult, failedResult, deliveredResult, bouncedResult, pendingResult, sentDayResult, attemptsDayResult, attemptsHourResult, attemptsMinuteResult] = await Promise.all([
      supabase.from("smtp_provider_rate_state")
        .select("messages_per_minute,attempts_this_minute,minute_started_at,hourly_attempts,hourly_window_started_at,paused_until,pause_reason,last_provider_response,adaptive_hourly_limit,baseline_hourly_limit,health_score,last_adjustment,last_adjustment_reason,last_provider_code,last_provider_response_at,cooldown_until,last_latency_ms")
        .eq("smtp_config_id", smtpConfigId).maybeSingle(),
      supabase.from("smtp_dispatch_attempts")
        .select("id,recipient,outcome,provider_response,provider_code,response_category,latency_ms,created_at")
        .eq("smtp_config_id", smtpConfigId).order("created_at", { ascending: false }).limit(20),
      supabase.from("smtp_dispatch_attempts").select("id", { count: "exact", head: true }).eq("smtp_config_id", smtpConfigId).eq("outcome", "sent"),
      supabase.from("smtp_dispatch_attempts").select("id", { count: "exact", head: true }).eq("smtp_config_id", smtpConfigId).eq("outcome", "failed"),
      supabase.from("email_message_threads").select("id", { count: "exact", head: true }).eq("smtp_config_id", smtpConfigId).in("status", ["delivered", "replied"]),
      supabase.from("smtp_bounce_entries").select("id", { count: "exact", head: true }).eq("smtp_config_id", smtpConfigId),
      supabase.from("campaign_queue").select("recipients,total_sent,total_failed").eq("smtp_config_id", smtpConfigId).in("status", ["queued", "sending"]),
      supabase.from("smtp_dispatch_attempts").select("id", { count: "exact", head: true }).eq("smtp_config_id", smtpConfigId).eq("outcome", "sent").gte("created_at", dayAgo),
      supabase.from("smtp_dispatch_attempts").select("id", { count: "exact", head: true }).eq("smtp_config_id", smtpConfigId).gte("created_at", dayAgo),
      supabase.from("smtp_dispatch_attempts").select("id", { count: "exact", head: true }).eq("smtp_config_id", smtpConfigId).gte("created_at", hourAgo),
      supabase.from("smtp_dispatch_attempts").select("id", { count: "exact", head: true }).eq("smtp_config_id", smtpConfigId).gte("created_at", minuteAgo),
    ]);
    const error = stateResult.error ?? attemptsResult.error ?? sentResult.error ?? failedResult.error ?? deliveredResult.error ?? bouncedResult.error ?? pendingResult.error ?? sentDayResult.error ?? attemptsDayResult.error ?? attemptsHourResult.error ?? attemptsMinuteResult.error;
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
      acceptanceRate: attemptsDayResult.count ? Math.round((sentDayResult.count ?? 0) * 100 / attemptsDayResult.count) : 0,
      throughputMinute: attemptsMinuteResult.count ?? 0,
      throughputHour: attemptsHourResult.count ?? 0,
      recentAttempts: attempts,
      rateState: stateResult.data as SmtpRateState | null,
    };
    setAnalyticsByAccount((current) => ({ ...current, [smtpConfigId]: metrics }));
    setStatusLoading(false);
  }, []);

  useEffect(() => {
    const intervalId = window.setInterval(() => setClockNow(Date.now()), 1000);
    return () => window.clearInterval(intervalId);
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
      setHourlyLimit(100);
      setBaselineHourlyLimit(20);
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
    setHourlyLimit(saved.hourly_limit ?? 100);
    setBaselineHourlyLimit(saved.baseline_hourly_limit ?? 20);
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
          .select("id,host,port,username,encryption,from_email,from_name,imap_host,imap_port,imap_encryption,imap_username,inbound_webhook_token,hourly_limit,baseline_hourly_limit,is_active")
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

  useEffect(() => {
    if (!selectedAnalyticsId) return;
    const intervalId = window.setInterval(() => void loadAdaptiveStatus(selectedAnalyticsId), 30000);
    return () => window.clearInterval(intervalId);
  }, [loadAdaptiveStatus, selectedAnalyticsId]);

  const saveSmtpSettings = async () => {
    setFeedback(null);
    if (!host.trim() || !username.trim() || !fromEmail.trim() || (!config && !password)) {
      setFeedback({ success: false, message: "Host, username, sender email, and an initial password are required." });
      return;
    }
    if (!Number.isInteger(Number(hourlyLimit)) || Number(hourlyLimit) < 1 || Number(hourlyLimit) > 10000) {
      setFeedback({ success: false, message: "Set a provider hourly ceiling between 1 and 10,000 emails." });
      return;
    }
    if (!Number.isInteger(Number(baselineHourlyLimit)) || Number(baselineHourlyLimit) < 1 || Number(baselineHourlyLimit) > Number(hourlyLimit)) {
      setFeedback({ success: false, message: "The warm-up baseline must be between 1 and the provider hourly ceiling." });
      return;
    }
    setSaving(true);
    const payload: Record<string, unknown> = {
      host: host.trim(), port: Number(port), username: username.trim(), encryption,
      from_email: fromEmail.trim(), from_name: fromName.trim() || null,
      inbound_webhook_token: inboundWebhookToken.trim() || null,
      hourly_limit: Number(hourlyLimit),
      baseline_hourly_limit: Number(baselineHourlyLimit),
      imap_host: imapHost.trim() || null,
      imap_port: Number(imapPort) || config?.imap_port || 993,
      imap_encryption: imapEncryption,
      imap_username: imapUsername.trim() || null,
    };
    if (password) payload.password = password;
    if (imapPassword) payload.imap_password = imapPassword;
    else if (!imapHost.trim()) payload.imap_password = null;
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
        .select("id,host,port,username,encryption,from_email,from_name,imap_host,imap_port,imap_encryption,imap_username,inbound_webhook_token,hourly_limit,baseline_hourly_limit,is_active")
        .eq("id", savedId).maybeSingle();
      if (refreshed) {
        const savedConfig = refreshed as SmtpSettings;
        setConfigs((current) => [
          ...current.filter((item) => item.id !== savedId),
          savedConfig,
        ]);
        setConfig(savedConfig);
        setSelectedAnalyticsId(savedId);
      }
      setPassword("");
      setImapPassword("");
      setFeedback({
        success: true,
        message: isEdit
          ? "SMTP and paired IMAP settings updated."
          : imapHost.trim()
            ? "SMTP account and paired IMAP settings saved. Test the SMTP account to enable sending."
            : "SMTP account saved. Test it to enable sending; optional IMAP settings can be added later.",
      });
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
    const { data, error } = await supabase.from("smtp_configs").update({ is_active: true })
      .eq("id", id)
      .eq("user_id", user.id)
      .select("id")
      .maybeSingle();
    if (error || !data) {
      setFeedback({ success: false, message: error?.message ?? "SMTP account was not found." });
      return;
    }
    const next = configs.find((item) => item.id === id) ?? null;
    setConfigs((current) => current.map((item) => item.id === id ? { ...item, is_active: true } : item));
    if (next) applyConfig({ ...next, is_active: true });
    setFeedback({ success: true, message: "SMTP account enabled for sending. Other enabled accounts remain available." });
  };

  const deactivateConfig = async (id: string) => {
    if (!user) return;
    const { data, error } = await supabase.from("smtp_configs")
      .update({ is_active: false })
      .eq("id", id)
      .eq("user_id", user.id)
      .select("id")
      .maybeSingle();
    if (error || !data) {
      setFeedback({ success: false, message: error?.message ?? "SMTP account was not found." });
      return;
    }
    setConfigs((current) => current.map((item) => item.id === id ? { ...item, is_active: false } : item));
    setConfig((current) => current?.id === id ? { ...current, is_active: false } : current);
    setFeedback({ success: true, message: "SMTP account disabled. Other enabled accounts are unchanged." });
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
    let next = remaining.find((item) => item.is_active) ?? remaining[0] ?? null;
    if (deletedWasActive && next && !next.is_active) {
      const { error: activeError } = await supabase.from("smtp_configs")
        .update({ is_active: true })
        .eq("id", next.id)
        .eq("user_id", user?.id ?? "");
      if (activeError) {
        setFeedback({ success: false, message: `SMTP account was deleted, but the next account could not be activated: ${activeError.message}` });
      } else {
        const activatedNext = { ...next, is_active: true };
        next = activatedNext;
        setConfigs((current) => current.map((item) => item.id === activatedNext.id ? activatedNext : item));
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
    const result = await testSmtpConnection(session.access_token, config?.id, session.user.email ?? undefined);
    setTesting(false);
    if (result.success && config && user) {
      const { data, error } = await supabase.from("smtp_configs")
        .update({ is_active: true })
        .eq("id", config.id)
        .eq("user_id", user.id)
        .select("id")
        .maybeSingle();
      if (error || !data) {
        setFeedback({
          success: false,
          message: `SMTP test succeeded, but the account could not be enabled for sending: ${error?.message ?? "Account not found."}`,
        });
        return;
      }
      const verifiedConfig = { ...config, is_active: true };
      setConfig(verifiedConfig);
      setConfigs((current) => current.map((item) => item.id === config.id ? verifiedConfig : item));
      setFeedback({ success: true, message: `${result.message} This account is now enabled; other enabled accounts remain available.` });
    } else {
      setFeedback({ success: result.success, message: result.message });
    }
    if (config) void loadAdaptiveStatus(config.id);
  };

  const testImap = async () => {
    if (!session || !config?.imap_host) return;
    setTestingImap(true);
    setFeedback(null);
    const { data, error } = await supabase.functions.invoke<{ success?: boolean; message?: string; error?: string }>("email-imap-sync", {
      body: { action: "test", account_id: config.id },
    });
    setTestingImap(false);
    setFeedback({
      success: !error && Boolean(data?.success),
      message: data?.error ?? data?.message ?? (error ? formatImapSyncInvocationError(error).message : "Could not test the IMAP inbox."),
    });
  };

  const generateWebhookToken = () => {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    setInboundWebhookToken(Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(""));
  };

  const deleteWebhookToken = async () => {
    if (!user || !config) {
      setFeedback({ success: false, message: "Save the SMTP account before deleting its webhook token." });
      return;
    }
    if (!window.confirm("Delete this SMTP account's inbound webhook token? Its IMAP settings will not be changed.")) return;

    setSavingWebhook(true);
    setFeedback(null);
    const { error } = await supabase.from("smtp_configs")
      .update({ inbound_webhook_token: null })
      .eq("id", config.id)
      .eq("user_id", user.id)
      .select("id")
      .single();
    setSavingWebhook(false);
    if (error) {
      setFeedback({ success: false, message: `Could not delete the webhook token: ${error.message}` });
      return;
    }

    const updatedConfig = { ...config, inbound_webhook_token: null };
    setConfig(updatedConfig);
    setConfigs((current) => current.map((item) => item.id === config.id ? updatedConfig : item));
    setInboundWebhookToken("");
    setFeedback({ success: true, message: "Webhook token deleted. IMAP settings remain unchanged." });
  };

  const selectedAnalytics = selectedAnalyticsId ? analyticsByAccount[selectedAnalyticsId] : null;
  const selectedAnalyticsConfig = configs.find((item) => item.id === selectedAnalyticsId) ?? null;
  const rateState = selectedAnalytics?.rateState ?? null;
  const recentAttempts = selectedAnalytics?.recentAttempts ?? [];
  const pauseUntil = rateState?.pause_reason === "account_quarantined"
    ? null
    : rateState?.cooldown_until ?? rateState?.paused_until;
  const pauseActive = Boolean(rateState?.pause_reason !== "account_quarantined" &&
    pauseUntil && new Date(pauseUntil).getTime() > clockNow);
  const lastAdjustment = rateState?.last_adjustment === "quarantined" ? "held" : rateState?.last_adjustment;
  const dnsFailure = Boolean(rateState?.last_provider_response &&
    /ENOTFOUND|EAI_AGAIN|name or service not known|failed to lookup address|DNS lookup|could not resolve/i.test(rateState.last_provider_response));
  const handshakeFailure = Boolean(rateState?.last_provider_response &&
    /STARTTLS|TLS handshake|certificate|EHLO|SMTP banner/i.test(rateState.last_provider_response));

  return (
    <div className="w-full px-4 sm:px-6 lg:px-8 py-10 animate-fade-in">
      <header className="mb-8">
        <p className="text-xs uppercase tracking-wider text-neutral-500 mb-2">Delivery settings</p>
        <h1 className="text-3xl font-bold mb-2">SMTP configuration</h1>
        <p className="text-neutral-600">Configure and test the mail server used by your message campaigns.</p>
        <p className="mt-2 max-w-3xl text-sm text-neutral-500">For reliable delivery, configure SPF, DKIM, and DMARC for each sending domain. Clean message formatting helps, but recipient-provider policies and domain reputation determine inbox placement.</p>
      </header>

      {feedback && <div role={feedback.success ? "status" : "alert"} className={`mb-5 flex items-start gap-2 p-3 border rounded-lg text-sm ${feedback.success ? "border-green-300 bg-green-50 text-green-800" : "border-red-300 bg-red-50 text-red-700"}`}>
        {feedback.success ? <CheckCircle2 size={16} className="shrink-0 mt-0.5" /> : <AlertCircle size={16} className="shrink-0 mt-0.5" />}{feedback.message}
      </div>}
      <section className="border border-neutral-200 bg-white rounded-lg overflow-hidden">
        <header className="flex flex-wrap items-center justify-between gap-3 p-5 border-b border-neutral-200">
          <div className="flex items-center gap-3"><div className="p-2 rounded-lg bg-neutral-100"><Server size={19} /></div><div><h2 className="font-semibold">Saved SMTP accounts</h2><p className="text-xs text-neutral-500">Select a card to view its sending analytics. Every enabled account is available in campaign and message selectors.</p></div></div>
          <button onClick={configureNewAccount} className="inline-flex items-center gap-2 px-3 py-2 bg-primary-600 text-white rounded-lg text-sm font-medium"><Plus size={16} />Add SMTP account</button>
        </header>
        {configs.length === 0 ? loading ? <NetvantagePreloader statusText="Loading SMTP accounts..." /> : <div className="p-8 text-center"><p className="text-sm text-neutral-600">No SMTP accounts saved yet.</p><button onClick={configureNewAccount} className="mt-3 inline-flex items-center gap-2 px-3 py-2 border border-neutral-200 rounded-lg text-sm font-medium"><Plus size={15} />Configure your first account</button></div> : <div className="divide-y divide-neutral-100">
          {configs.map((item) => <article key={item.id} className={`flex flex-wrap items-center justify-between gap-3 p-4 transition-colors ${selectedAnalyticsId === item.id ? "bg-primary-50/60" : ""}`}>
            <button type="button" onClick={() => setSelectedAnalyticsId(item.id)} aria-pressed={selectedAnalyticsId === item.id} className="min-w-0 flex-1 text-left">
              <span className="block truncate text-sm font-medium text-neutral-800">{item.from_name || item.from_email}</span>
              <span className="mt-1 block truncate text-xs text-neutral-500">{item.host} · {item.from_email}</span>
              <span className="mt-1 block text-xs text-neutral-500">Adaptive warm-up: {item.baseline_hourly_limit.toLocaleString()} / hour · ceiling {item.hourly_limit.toLocaleString()}</span>
              <span className="mt-1 block text-xs font-medium text-primary-700">{selectedAnalyticsId === item.id ? "Viewing account analytics" : "View account analytics"}</span>
            </button>
            <div className="flex shrink-0 items-center gap-2">
              <span className={`rounded-full px-2 py-1 text-[10px] font-medium ${item.is_active ? "bg-green-100 text-green-700" : "bg-neutral-100 text-neutral-500"}`}>{item.is_active ? "Active" : "Saved"}</span>
              {item.is_active
                ? <button type="button" onClick={() => void deactivateConfig(item.id)} className="rounded border border-neutral-200 px-2.5 py-1.5 text-xs font-medium hover:border-amber-300">Disable</button>
                : <button type="button" onClick={() => void selectConfig(item.id)} className="rounded border border-neutral-200 px-2.5 py-1.5 text-xs font-medium hover:border-primary-300">Enable for sending</button>}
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
            <label className="text-sm font-medium">Provider hourly ceiling<input type="number" min={1} max={10000} step={1} value={hourlyLimit} onChange={(event) => {
              const nextCeiling = Number(event.target.value);
              setHourlyLimit(nextCeiling);
              if (Number.isFinite(nextCeiling)) setBaselineHourlyLimit((current) => Math.min(current, nextCeiling));
            }} aria-describedby="smtp-hourly-limit-help" className="mt-1.5 w-full px-3 py-2.5 border border-neutral-200 rounded-lg text-sm" /><span id="smtp-hourly-limit-help" className="mt-1 block text-xs font-normal text-neutral-500">Maximum hourly capacity for this SMTP provider. Set it at or below the provider’s documented quota.</span></label>
            <label className="text-sm font-medium">Warm-up baseline (emails/hour)<input type="number" min={1} max={hourlyLimit} step={1} value={baselineHourlyLimit} onChange={(event) => setBaselineHourlyLimit(Number(event.target.value))} aria-describedby="smtp-baseline-help" className="mt-1.5 w-full px-3 py-2.5 border border-neutral-200 rounded-lg text-sm" /><span id="smtp-baseline-help" className="mt-1 block text-xs font-normal text-neutral-500">Adaptive dispatch starts here, scales up after clean delivery, and scales down after provider errors.</span></label>
            <div className="sm:col-span-2 rounded-lg border border-neutral-200 bg-neutral-50 p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h4 className="text-sm font-semibold">SMTP account settings</h4>
                  <p className="mt-1 text-xs text-neutral-500">Save the SMTP account and any optional IMAP inbox details together. Saved accounts remain available to the shared mail services without per-account deployment.</p>
                </div>
                <button type="button" onClick={() => void saveSmtpSettings()} disabled={saving} className="inline-flex items-center gap-2 rounded-lg bg-primary-600 px-3 py-2 text-sm font-medium text-white disabled:opacity-50">
                  {saving ? <Loader2 className="animate-spin" size={16} /> : <Check size={16} />}
                  Save account settings
                </button>
              </div>
            </div>
            <div className="sm:col-span-2 rounded-lg border border-neutral-200 p-4">
              <h4 className="text-sm font-semibold">Internal reply inbox (IMAP)</h4>
              <p className="mt-1 text-xs text-neutral-500">IMAP is an optional mailbox-polling path. Use the hostname supplied by your mail provider; it may differ from the SMTP host. If the inbound webhook is working, IMAP is not required for Reply Inbox; you can enable both for redundancy, and matching Message-IDs are stored only once. NetVantage checks this account and its available folders about every 5 seconds while the application is open and visible, backing off after errors. Scheduled server sync remains available when the browser is closed. The connection automatically tries SSL/993 and STARTTLS/143. Username and password default to the SMTP account credentials if left blank.</p>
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
                {!config && <span className="text-xs text-neutral-500">IMAP settings entered here are saved with the new SMTP account above.</span>}
              </div>
            </div>
            <div className="sm:col-span-2 rounded-lg border border-neutral-200 p-4">
              <h4 className="text-sm font-semibold">Inbound reply webhook</h4>
              <p className="mt-1 text-xs text-neutral-500">The inbound webhook is an optional, immediate reply-collection path when your mail provider can POST incoming messages. IMAP can work independently as a fallback or additional mailbox path. Both may be enabled together; matching Message-IDs are deduplicated into one Reply Inbox conversation.</p>
              <p className="mt-3 break-all font-mono text-xs text-neutral-700">{`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/email-reply-webhook`}</p>
              <div className="mt-3 flex flex-wrap gap-2">
                <input aria-label="Inbound webhook token" value={inboundWebhookToken} readOnly placeholder="Generate a token to enable webhook collection" className="min-w-0 flex-1 rounded-lg border border-neutral-200 bg-neutral-50 px-3 py-2 font-mono text-xs" />
                <button type="button" onClick={generateWebhookToken} disabled={savingWebhook} className="rounded-lg border border-neutral-200 px-3 py-2 text-xs font-medium disabled:opacity-50">{inboundWebhookToken ? "Rotate token" : "Generate token"}</button>
                {inboundWebhookToken && <button type="button" onClick={() => void deleteWebhookToken()} disabled={savingWebhook || !config} className="inline-flex items-center gap-1.5 rounded-lg border border-red-200 px-3 py-2 text-xs font-medium text-red-700 disabled:opacity-50">
                  {savingWebhook ? <Loader2 className="animate-spin" size={13} /> : <Trash2 size={13} />}
                  Delete token
                </button>}
              </div>
              <p className="mt-2 text-xs text-neutral-500">Generate and save the token, then configure your provider to POST raw RFC 822 messages or JSON containing <code>from</code>, <code>subject</code>, <code>text</code>, <code>message_id</code>, and <code>in_reply_to</code>, with this token in <code>X-Email-Webhook-Token</code>. Preserve <code>Message-ID</code>, <code>In-Reply-To</code>, and <code>References</code> so the reply is matched to its exact conversation. The endpoint accepts provider deliveries as they arrive; it does not poll the mail host.</p>
            </div>
          </div>
          <div className="mt-4 rounded-lg border border-neutral-200 bg-neutral-50 p-4 text-xs text-neutral-600">
            <p className="font-semibold text-neutral-800">Reply handling</p>
            <p className="mt-1">Outgoing messages use the SMTP host configured above. Replies are addressed to the From email; either the webhook or IMAP can collect them into conversations, and both can run together. Reply alerts use this account.</p>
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
            <p className="text-xs text-neutral-500">Adaptive SMTP capacity</p>
            <p className="mt-1 text-lg font-semibold">{rateState?.hourly_attempts ?? 0} / {(rateState?.adaptive_hourly_limit ?? selectedAnalyticsConfig.baseline_hourly_limit).toLocaleString()} attempts this UTC hour</p>
            <p className="mt-1 text-xs text-neutral-500">Warm-up {selectedAnalyticsConfig.baseline_hourly_limit.toLocaleString()} · provider ceiling {selectedAnalyticsConfig.hourly_limit.toLocaleString()} · health {rateState ? `${Math.round(rateState.health_score)}%` : "not measured"}</p>
            <p className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-neutral-500">{rateState ? <>
              <span>{rateState.attempts_this_minute} of {rateState.messages_per_minute} send slots used this minute ·</span>
              <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${lastAdjustment === "up" ? "bg-green-50 text-green-700" : lastAdjustment === "throttled_down" ? "bg-amber-50 text-amber-800" : "bg-neutral-100 text-neutral-600"}`}>{lastAdjustment?.replace("_", " ")}</span>
              <span>{rateState.last_adjustment_reason.replace(/_/g, " ")}</span>
            </> : "The server reserves each send slot before connecting to the provider."}</p>
            <p className="mt-1 text-xs text-neutral-500">Throughput: {selectedAnalytics?.throughputMinute ?? 0}/min · {selectedAnalytics?.throughputHour ?? 0}/hour · 24h acceptance {selectedAnalytics?.acceptanceRate ?? 0}%</p>
          </div>
          <div className="border border-neutral-200 rounded-lg p-4">
            <p className="text-xs text-neutral-500">Provider response</p>
            {pauseActive
              ? <p className="mt-1 flex items-center gap-1.5 text-sm font-medium text-amber-700"><Clock size={15} />{rateState?.pause_reason === "hourly_limit" ? `Adaptive quota reached; resumes in ${countdownText(pauseUntil, clockNow)}` : `Temporarily paused (${rateState?.pause_reason?.replace(/_/g, " ") ?? "provider cooldown"}); retry in ${countdownText(pauseUntil, clockNow)}`}</p>
              : rateState?.last_provider_response || rateState?.last_provider_code
                ? <p className="mt-1 text-sm font-medium text-amber-700">Latest provider issue{rateState.last_provider_code ? ` · SMTP ${rateState.last_provider_code}` : ""}{rateState.last_latency_ms !== null ? ` · ${rateState.last_latency_ms} ms` : ""}</p>
                : <p className="mt-1 text-sm font-medium text-green-700">No active provider errors</p>}
            {rateState?.last_provider_response && <p className="mt-1 text-xs text-neutral-500 break-words">{rateState.last_provider_response}</p>}
            {rateState?.last_provider_response_at && <p className="mt-1 text-xs text-neutral-500">Latest response recorded {new Date(rateState.last_provider_response_at).toLocaleString()}</p>}
            {dnsFailure && <p className="mt-2 rounded-md border border-amber-200 bg-amber-50 p-2 text-xs text-amber-900">The saved SMTP hostname could not be resolved while opening the SMTP connection. Confirm the host, port, and encryption settings with your SMTP provider.</p>}
            {handshakeFailure && <p className="mt-2 rounded-md border border-amber-200 bg-amber-50 p-2 text-xs text-amber-900">Check the SMTP encryption setting against the provider’s required port and confirm its TLS certificate and EHLO policy.</p>}
          </div>
        </div>
        <div className="border-t border-neutral-200">
          <h3 className="px-5 py-3 text-sm font-medium">Recent delivery attempts · {selectedAnalyticsConfig.from_email}</h3>
          {recentAttempts.length ? <div className="divide-y divide-neutral-100">{recentAttempts.map((attempt) => <article key={attempt.id} className="px-5 py-3 flex flex-wrap items-center justify-between gap-2 text-sm">
            <span className="min-w-0 truncate font-mono text-xs">{attempt.recipient}</span>
            <span className={`text-xs font-medium ${attempt.outcome === "sent" ? "text-green-700" : attempt.outcome === "throttled" || attempt.outcome === "retrying" ? "text-amber-700" : "text-red-700"}`}>{attempt.outcome}</span>
            {attempt.provider_code && <span className="text-xs text-neutral-500">SMTP {attempt.provider_code}</span>}
            {attempt.response_category && <span className="text-xs text-neutral-500">{attempt.response_category.replace(/_/g, " ")}</span>}
            {attempt.latency_ms !== null && <span className="text-xs text-neutral-500">{attempt.latency_ms} ms</span>}
            <time className="text-xs text-neutral-500">{new Date(attempt.created_at).toLocaleString()}</time>
          </article>)}</div> : <p className="px-5 pb-5 text-sm text-neutral-500">No delivery attempts recorded yet.</p>}
        </div>
      </section>}
    </div>
  );
}