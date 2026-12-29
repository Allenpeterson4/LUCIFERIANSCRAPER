import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, ArrowLeft, BarChart3, Check, CheckCircle2, Clock, Edit2, FileText, Inbox, Loader2, MessageSquare, Plus, RefreshCw, Send, Trash2, X, Zap } from "lucide-react";
import { supabase } from "@/lib/supabase";
import { useAuth } from "@/lib/auth";
import { processQueueBatch, sendConversationReply, sendEmailsNow } from "@/lib/smtp";
import type { CampaignQueueItem, EmailMessage, EmailMessageEvent, EmailMessageReply, EmailMessageThread } from "@/lib/smtp-types";
import type { ScrapeCampaignBatch } from "@/lib/types";

interface SavedList { id: string; name: string }
interface SmtpSummary { id: string; from_email: string; imap_host: string | null }
interface DeliveryAttempt {
  id: number;
  message_id: string | null;
  recipient: string;
  outcome: "sent" | "failed" | "throttled";
  provider_response: string | null;
  created_at: string;
}
interface BounceEntry {
  id: number;
  recipient: string;
  failure_reason: string;
  failure_count: number;
  status: "new" | "reviewed";
  first_failed_at: string;
  last_failed_at: string;
}
interface ProviderThrottle {
  id: string;
  host: string;
  from_email: string;
  messages_per_minute: number;
  attempts_this_minute: number;
  paused_until: string | null;
}
type Audience = "all" | "all_lists" | "today" | "list" | "batch" | "reminder";
type MessageSection = "dashboard" | "saved" | "create" | "conversations";

function localDateTimeValue(value: Date): string {
  return new Date(value.getTime() - value.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export function MessageManager({ initialBatch = null, onBatchConsumed }: {
  initialBatch?: ScrapeCampaignBatch | null;
  onBatchConsumed?: () => void;
}) {
  const { session } = useAuth();
  const [messages, setMessages] = useState<EmailMessage[]>([]);
  const [lists, setLists] = useState<SavedList[]>([]);
  const [config, setConfig] = useState<SmtpSummary | null>(null);
  const [smtpAccounts, setSmtpAccounts] = useState<Array<{ id: string; host: string; from_email: string; from_name: string | null; imap_host: string | null; is_active: boolean }>>([]);
  const [providerThrottles, setProviderThrottles] = useState<ProviderThrottle[]>([]);
  const [showThrottleDetails, setShowThrottleDetails] = useState(false);
  const [queue, setQueue] = useState<CampaignQueueItem[]>([]);
  const [threads, setThreads] = useState<EmailMessageThread[]>([]);
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [threadReplies, setThreadReplies] = useState<EmailMessageReply[]>([]);
  const [threadEvents, setThreadEvents] = useState<EmailMessageEvent[]>([]);
  const [replyDraft, setReplyDraft] = useState("");
  const [sendingReply, setSendingReply] = useState(false);
  const [section, setSection] = useState<MessageSection>("dashboard");
  const [deliveryAttempts, setDeliveryAttempts] = useState<DeliveryAttempt[]>([]);
  const [deliveryMetrics, setDeliveryMetrics] = useState({ sent: 0, failed: 0, throttled: 0, bounces: 0 });
  const [bounceEntries, setBounceEntries] = useState<BounceEntry[]>([]);
  const [messageId, setMessageId] = useState("");
  const [editing, setEditing] = useState<EmailMessage | null>(null);
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [format, setFormat] = useState<"text" | "html">("text");
  const [audience, setAudience] = useState<Audience>("all");
  const [listId, setListId] = useState("");
  const [batchRecipients, setBatchRecipients] = useState<string[]>([]);
  const [batchRunId, setBatchRunId] = useState("");
  const [batchLabel, setBatchLabel] = useState("");
  const [isReminder, setIsReminder] = useState(false);
  const [sendTiming, setSendTiming] = useState<"now" | "scheduled">("now");
  const [scheduledAt, setScheduledAt] = useState(() => localDateTimeValue(new Date(Date.now() + 5 * 60_000)));
  const [reminderRecipients, setReminderRecipients] = useState<string[]>([]);
  const [reminderLabel, setReminderLabel] = useState("");
  const [reminderSubject, setReminderSubject] = useState("");
  const [reminderBody, setReminderBody] = useState("");
  const [loadingReminderId, setLoadingReminderId] = useState("");
  const [previewCount, setPreviewCount] = useState<number | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [processingQueue, setProcessingQueue] = useState(false);
  const [syncingReplies, setSyncingReplies] = useState(false);
  const [feedback, setFeedback] = useState<{ success: boolean; message: string } | null>(null);
  const handledBatchId = useRef<string | null>(null);

  const loadData = useCallback(async (showLoading = true) => {
    if (showLoading) setLoading(true);
    const [messageResult, listResult, configResult, queueResult, attemptsResult, sentCount, failedCount, throttledCount, bounceResult, bounceCount, threadResult] = await Promise.all([
      supabase.from("email_messages").select("*").order("updated_at", { ascending: false }),
      supabase.from("email_lists").select("id,name").order("name"),
      supabase.from("smtp_configs").select("id,host,from_email,from_name,imap_host,is_active").order("created_at", { ascending: false }),
      supabase.from("campaign_queue").select("*").order("created_at", { ascending: false }).limit(25),
      supabase.from("smtp_dispatch_attempts").select("id,message_id,recipient,outcome,provider_response,created_at").order("created_at", { ascending: false }).limit(100),
      supabase.from("smtp_dispatch_attempts").select("id", { count: "exact", head: true }).eq("outcome", "sent"),
      supabase.from("smtp_dispatch_attempts").select("id", { count: "exact", head: true }).eq("outcome", "failed"),
      supabase.from("smtp_dispatch_attempts").select("id", { count: "exact", head: true }).eq("outcome", "throttled"),
      supabase.from("smtp_bounce_entries").select("id,recipient,failure_reason,failure_count,status,first_failed_at,last_failed_at").order("last_failed_at", { ascending: false }).limit(100),
      supabase.from("smtp_bounce_entries").select("id", { count: "exact", head: true }),
      supabase.from("email_message_threads").select("*").order("last_activity_at", { ascending: false }).limit(200),
    ]);
    const smtpRows = (configResult.data as Array<{ id: string; host: string; from_email: string; from_name: string | null; imap_host: string | null; is_active: boolean }> | null) ?? [];
    const activeSmtpRows = smtpRows.filter((row) => row.is_active);
    const rateResult = activeSmtpRows.length
      ? await supabase.from("smtp_provider_rate_state")
        .select("smtp_config_id,messages_per_minute,attempts_this_minute,paused_until")
        .in("smtp_config_id", activeSmtpRows.map((row) => row.id))
      : { data: [] };
    setProviderThrottles(activeSmtpRows.map((account) => {
      const state = rateResult.data?.find((row) => row.smtp_config_id === account.id);
      return {
        id: account.id,
        host: account.host,
        from_email: account.from_email,
        messages_per_minute: state?.messages_per_minute ?? 1,
        attempts_this_minute: state?.attempts_this_minute ?? 0,
        paused_until: state?.paused_until ?? null,
      };
    }));
    setMessages((messageResult.data as EmailMessage[]) ?? []);
    setLists((listResult.data as SavedList[]) ?? []);
    setSmtpAccounts(smtpRows);
    const saved = smtpRows.find((row) => row.is_active) ?? smtpRows[0] ?? null;
    setConfig(saved ? { id: saved.id, from_email: saved.from_email, imap_host: saved.imap_host } : null);
    setQueue((queueResult.data as CampaignQueueItem[]) ?? []);
    if (threadResult.error) {
      setFeedback({ success: false, message: threadResult.error.message });
    } else {
      setThreads((threadResult.data as EmailMessageThread[]) ?? []);
    }
    setDeliveryAttempts((attemptsResult.data as DeliveryAttempt[]) ?? []);
    setDeliveryMetrics({ sent: sentCount.count ?? 0, failed: failedCount.count ?? 0, throttled: throttledCount.count ?? 0, bounces: bounceCount.count ?? 0 });
    setBounceEntries((bounceResult.data as BounceEntry[]) ?? []);
    if (showLoading) setLoading(false);
  }, []);

  const loadThreadReplies = useCallback(async (threadId: string) => {
    const { data: markedRead, error: readError } = await supabase.from("email_message_replies")
      .update({ read_at: new Date().toISOString() })
      .eq("thread_id", threadId)
      .eq("direction", "inbound")
      .is("read_at", null)
      .select("id");
    if (readError) {
      setFeedback({ success: false, message: `Could not mark conversation replies as read: ${readError.message}` });
    } else if (markedRead?.length) {
      window.dispatchEvent(new Event("unread-messages-changed"));
    }

    const [repliesResult, eventsResult] = await Promise.all([
      supabase.from("email_message_replies").select("*").eq("thread_id", threadId).order("created_at", { ascending: true }),
      supabase.from("email_message_events").select("id,thread_id,event_type,detail,occurred_at").eq("thread_id", threadId).order("occurred_at", { ascending: true }),
    ]);
    if (repliesResult.error || eventsResult.error) {
      setFeedback({ success: false, message: repliesResult.error?.message ?? eventsResult.error?.message ?? "Could not load conversation history." });
      return;
    }
    setThreadReplies((repliesResult.data as EmailMessageReply[]) ?? []);
    setThreadEvents((eventsResult.data as EmailMessageEvent[]) ?? []);
  }, []);

  useEffect(() => {
    void loadData();
    const refresh = () => {
      if (document.visibilityState === "visible") {
        void loadData(false);
        if (selectedThreadId) void loadThreadReplies(selectedThreadId);
      }
    };
    const timer = window.setInterval(refresh, 10000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [loadData, loadThreadReplies, selectedThreadId]);

  const selectThread = (threadId: string) => {
    setSelectedThreadId(threadId);
    setThreadReplies([]);
    setThreadEvents([]);
    void loadThreadReplies(threadId);
  };

  const sendReply = async () => {
    if (!session || !selectedThreadId || !replyDraft.trim()) return;
    setSendingReply(true);
    const result = await sendConversationReply(session.access_token, selectedThreadId, replyDraft.trim());
    setSendingReply(false);
    if (!result.success) {
      setFeedback({ success: false, message: result.message });
      return;
    }
    setReplyDraft("");
    setFeedback({ success: true, message: result.message });
    await Promise.all([loadData(), loadThreadReplies(selectedThreadId)]);
  };

  useEffect(() => {
    if (!initialBatch || loading || handledBatchId.current === initialBatch.runId) return;
    handledBatchId.current = initialBatch.runId;
    setBatchRecipients(initialBatch.emails);
    setBatchRunId(initialBatch.runId);
    setBatchLabel(initialBatch.batchLabel);
    setAudience("batch");
    setSendTiming("now");
    setScheduledAt(localDateTimeValue(new Date(Date.now() + 5 * 60_000)));
    setPreviewCount(initialBatch.emails.length);
    setMessageId(messages[0]?.id ?? "");
    setFeedback(null);
    setModalOpen(true);
    onBatchConsumed?.();
  }, [initialBatch, loading, messages, onBatchConsumed]);

  const saveTemplate = async () => {
    setFeedback(null);
    if (!subject.trim() || !body.trim()) {
      setFeedback({ success: false, message: "Add a subject and message body first." });
      return;
    }
    setBusy(true);
    const payload = { subject: subject.trim(), body: body.trim(), format, updated_at: new Date().toISOString() };
    const result = editing
      ? await supabase.from("email_messages").update(payload).eq("id", editing.id)
      : await supabase.from("email_messages").insert(payload);
    setBusy(false);
    if (result.error) {
      setFeedback({ success: false, message: result.error.message });
      return;
    }
    setEditing(null);
    setSubject("");
    setBody("");
    setFormat("text");
    await loadData();
  };

  const editTemplate = (message: EmailMessage) => {
    setEditing(message);
    setSubject(message.subject);
    setBody(message.body);
    setFormat(message.format ?? "text");
    setSection("create");
  };

  const cancelEdit = () => { setEditing(null); setSubject(""); setBody(""); setFormat("text"); };

  const deleteTemplate = async (id: string) => {
    const { error } = await supabase.from("email_messages").delete().eq("id", id);
    if (error) setFeedback({ success: false, message: error.message });
    else await loadData();
  };

  const markBounceReviewed = async (entry: BounceEntry) => {
    const { error } = await supabase.from("smtp_bounce_entries")
      .update({ status: entry.status === "new" ? "reviewed" : "new" }).eq("id", entry.id);
    if (error) setFeedback({ success: false, message: error.message });
    else await loadData();
  };

  const deleteBounce = async (id: number) => {
    const { error } = await supabase.from("smtp_bounce_entries").delete().eq("id", id);
    if (error) setFeedback({ success: false, message: error.message });
    else await loadData();
  };

  const getRecipients = async () => {
    const pageSize = 1000;
    const rows: Array<{ email: string }> = [];
    if (audience === "reminder") {
      for (let offset = 0; offset < reminderRecipients.length; offset += 200) {
        const { data, error } = await supabase.from("email_contacts").select("email")
          .in("email", reminderRecipients.slice(offset, offset + 200))
          .is("replied_at", null)
          .is("suppressed_at", null);
        if (error) throw error;
        rows.push(...(data ?? []));
      }
    } else if (audience === "batch") {
      for (let offset = 0; offset < batchRecipients.length; offset += 200) {
        const { data, error } = await supabase.from("email_contacts").select("email")
          .in("email", batchRecipients.slice(offset, offset + 200))
          .is("last_sent_at", null)
          .is("suppressed_at", null);
        if (error) throw error;
        rows.push(...(data ?? []));
      }
    } else if (audience === "list" || audience === "all_lists") {
      if (audience === "list" && !listId) throw new Error("Choose a saved list.");
      const contactIds: string[] = [];
      for (let offset = 0; ; offset += pageSize) {
        let query = supabase.from("email_list_contacts").select("contact_id");
        if (audience === "list") query = query.eq("list_id", listId);
        const { data, error } = await query.order("contact_id").range(offset, offset + pageSize - 1);
        if (error) throw error;
        const batch = data ?? [];
        contactIds.push(...batch.map((row) => row.contact_id));
        if (batch.length < pageSize) break;
      }
      for (let offset = 0; offset < contactIds.length; offset += 200) {
        const query = supabase.from("email_contacts").select("id,email").in("id", contactIds.slice(offset, offset + 200)).is("last_sent_at", null).is("suppressed_at", null);
        const { data, error } = await query;
        if (error) throw error;
        rows.push(...(data ?? []));
      }
    } else {
      for (let offset = 0; ; offset += pageSize) {
        let query = supabase.from("email_contacts").select("email").is("last_sent_at", null).is("suppressed_at", null);
        if (audience === "today") {
          const start = new Date();
          start.setHours(0, 0, 0, 0);
          query = query.gte("last_seen_at", start.toISOString()).lte("last_seen_at", new Date().toISOString());
        }
        const { data, error } = await query.order("email").range(offset, offset + pageSize - 1);
        if (error) throw error;
        rows.push(...(data ?? []));
        if ((data ?? []).length < pageSize) break;
      }
    }
    const queuedEmails = new Set<string>();
    for (let offset = 0; ; offset += pageSize) {
      const { data, error } = await supabase.from("campaign_queue")
        .select("recipients")
        .in("status", ["queued", "sending"])
        .order("created_at")
        .range(offset, offset + pageSize - 1);
      if (error) throw error;
      const batch = data ?? [];
      batch.forEach((item: { recipients: string[] }) => item.recipients.forEach((email: string) => queuedEmails.add(email.toLowerCase())));
      if (batch.length < pageSize) break;
    }
    return [...new Set(rows.map((row) => row.email))].filter((email) => !queuedEmails.has(email.toLowerCase()));
  };

  const previewRecipients = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const recipients = await getRecipients();
      setPreviewCount(recipients.length);
    } catch (error) {
      setFeedback({ success: false, message: error instanceof Error ? error.message : "Could not load contacts." });
    }
    setBusy(false);
  };

  const openDispatch = (id?: string) => {
    setIsReminder(false);
    setSendTiming("now");
    setScheduledAt(localDateTimeValue(new Date(Date.now() + 5 * 60_000)));
    setReminderRecipients([]);
    setReminderLabel("");
    setReminderSubject("");
    setReminderBody("");
    setMessageId(id ?? messages[0]?.id ?? "");
    setAudience("list");
    setListId("");
    setPreviewCount(null);
    setFeedback(null);
    setModalOpen(true);
  };

  const openReminder = async (item: CampaignQueueItem) => {
    if (!session) return;
    setLoadingReminderId(item.id);
    setFeedback(null);
    const sentRecipients = new Set<string>();
    try {
      for (let offset = 0; ; offset += 1000) {
        const { data, error } = await supabase.from("email_message_threads").select("recipient_email")
          .eq("campaign_queue_id", item.id).in("status", ["sent", "delivered"])
          .order("recipient_email", { ascending: true }).range(offset, offset + 999);
        if (error) throw error;
        const batch = data ?? [];
        batch.forEach((thread) => sentRecipients.add(thread.recipient_email.toLowerCase()));
        if (batch.length < 1000) break;
      }
      if (sentRecipients.size === 0) throw new Error("This campaign has no sent recipients without a recorded reply.");
      const originalMessage = messages.find((message) => message.id === item.message_id);
      setIsReminder(true);
      setReminderRecipients([...sentRecipients]);
      setReminderLabel(originalMessage?.subject ?? "previous campaign");
      setReminderSubject(originalMessage ? `Reminder: ${originalMessage.subject}` : "A quick follow-up");
      setReminderBody("");
      setAudience("reminder");
      setSendTiming("now");
      setScheduledAt(localDateTimeValue(new Date(Date.now() + 5 * 60_000)));
      setMessageId("");
      setPreviewCount(null);
      setModalOpen(true);
    } catch (error) {
      setFeedback({ success: false, message: error instanceof Error ? error.message : "Could not load reminder recipients." });
    }
    setLoadingReminderId("");
  };

  const dispatch = async () => {
    if (!session || !config || (!isReminder && !messageId) || (isReminder && (!reminderSubject.trim() || !reminderBody.trim()))) {
      setFeedback({ success: false, message: "Configure and test SMTP settings before sending." });
      return;
    }
    let scheduledAtIso: string | null = null;
    if (sendTiming === "scheduled") {
      const selectedTime = new Date(scheduledAt);
      if (!Number.isFinite(selectedTime.getTime()) || selectedTime.getTime() <= Date.now()) {
        setFeedback({ success: false, message: "Choose a future date and time for scheduled delivery." });
        return;
      }
      scheduledAtIso = selectedTime.toISOString();
    }
    setBusy(true);
    setFeedback(null);
    let temporaryReminderMessageId: string | null = null;
    try {
      const recipients = await getRecipients();
      if (recipients.length === 0) throw new Error("No eligible contacts match this audience.");
      const activeConfigId = config?.id ?? smtpAccounts[0]?.id ?? null;
      if (!activeConfigId) throw new Error("Choose or save an SMTP account before dispatch.");
      let dispatchMessageId = messageId;
      if (isReminder) {
        const { data: reminderMessage, error: saveError } = await supabase.from("email_messages").insert({
          user_id: session.user.id,
          subject: reminderSubject.trim(),
          body: reminderBody.trim(),
          format: "text",
        }).select("id").single();
        if (saveError || !reminderMessage) throw new Error(saveError?.message ?? "Could not save the reminder message.");
        dispatchMessageId = reminderMessage.id;
        temporaryReminderMessageId = reminderMessage.id;
      }
      const result = await sendEmailsNow(session.access_token, dispatchMessageId, recipients, activeConfigId, {
        sourceBatchId: audience === "batch" ? batchRunId : null,
        batchLabel: isReminder ? `Reminder: ${reminderLabel}` : audience === "batch" ? batchLabel : null,
        scheduledAt: scheduledAtIso,
      });
      if (!result.success) throw new Error(result.message);
      temporaryReminderMessageId = null;
      if (sendTiming === "now") {
        try {
          const firstBatch = await processQueueBatch(session.access_token);
          setFeedback({
            success: firstBatch.success,
            message: firstBatch.success
              ? `${result.message} ${firstBatch.message}`
              : `${result.message} The campaign remains queued; the first batch could not start yet: ${firstBatch.message}`,
          });
        } catch (error) {
          setFeedback({
            success: false,
            message: `${result.message} The campaign remains queued, but immediate dispatch could not start: ${error instanceof Error ? error.message : "unknown error"}`,
          });
        }
      } else {
        setFeedback({ success: true, message: result.message });
      }
      await loadData();
    } catch (error) {
      if (temporaryReminderMessageId) {
        await supabase.from("email_messages").delete().eq("id", temporaryReminderMessageId);
      }
      setFeedback({ success: false, message: error instanceof Error ? error.message : "Dispatch failed." });
    }
    setBusy(false);
  };

  const processNextBatch = async () => {
    if (!session) return;
    setProcessingQueue(true);
    const result = await processQueueBatch(session.access_token);
    setProcessingQueue(false);
    setFeedback({ success: result.success, message: result.message });
    await loadData();
  };

  const syncRepliesNow = async () => {
    if (!session || !config?.imap_host) return;
    setSyncingReplies(true);
    setFeedback(null);
    const { data, error } = await supabase.functions.invoke<{
      success?: boolean;
      messages_checked?: number;
      error?: string;
    }>("email-imap-sync", { body: { action: "sync_account", config_id: config.id } });
    setSyncingReplies(false);
    if (error || !data?.success) {
      setFeedback({ success: false, message: error?.message ?? data?.error ?? "Could not sync inbox replies." });
      return;
    }
    setFeedback({ success: true, message: `Inbox checked; ${data.messages_checked ?? 0} new messages processed.` });
    await Promise.all([
      loadData(false),
      selectedThreadId ? loadThreadReplies(selectedThreadId) : Promise.resolve(),
    ]);
  };

  const selectedMessage = messages.find((message) => message.id === messageId);

  return (
    <div className="message-manager mx-auto max-w-6xl space-y-6 px-4 py-8 sm:px-6 lg:px-8">
      <header className="flex flex-wrap items-end justify-between gap-4 rounded-2xl border border-neutral-200 bg-white p-6 shadow-sm">
        <div>
          <p className="mb-2 text-xs uppercase tracking-wider text-neutral-500">Communications</p>
          <h1 className="mb-2 text-3xl font-bold">Message delivery</h1>
          <p className="text-neutral-600">Monitor delivery performance, manage saved content, and create email templates.</p>
        </div>
        <button onClick={() => openDispatch()} className="inline-flex items-center gap-2 rounded-xl bg-primary-600 px-5 py-3 text-sm font-semibold text-white shadow-md transition hover:bg-primary-700 hover:shadow-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-600"><Send size={17} />Send Message</button>
      </header>

      {feedback && !modalOpen && <p role={feedback.success ? "status" : "alert"} className={`rounded-xl border p-4 text-sm shadow-sm ${feedback.success ? "border-green-300 bg-green-50 text-green-800" : "border-red-300 bg-red-50 text-red-700"}`}>{feedback.message}</p>}
      <nav aria-label="Message sections" className="flex flex-wrap gap-1.5 rounded-xl border border-neutral-200 bg-white p-2 shadow-sm">
        {([
          ["dashboard", "Delivery Dashboard", <BarChart3 size={16} />],
          ["conversations", "Conversations", <MessageSquare size={16} />],
          ["saved", "Saved Content", <Inbox size={16} />],
          ["create", "Create Template", <Plus size={16} />],
        ] as const).map(([target, label, icon]) => <button
          key={target}
          onClick={() => setSection(target)}
          aria-current={section === target ? "page" : undefined}
          className={`message-section-tab inline-flex items-center gap-2 rounded-lg px-4 py-2.5 text-sm font-medium transition-colors ${section === target ? "is-active bg-primary-50 text-primary-700 shadow-sm" : "text-neutral-500 hover:bg-neutral-50 hover:text-neutral-800"}`}
        >{icon}{label}</button>)}
      </nav>
      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
        <section className="space-y-6">
          {section === "create" && (
          <div className="message-card rounded-2xl border border-neutral-200 bg-white p-6 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-3 mb-4"><h2 className="font-semibold flex items-center gap-2"><FileText size={17} />{editing ? "Edit template" : "New template"}</h2><div className="inline-flex rounded-lg bg-neutral-100 p-1" role="group" aria-label="Message format">
              <button onClick={() => setFormat("text")} aria-pressed={format === "text"} className={`px-3 py-1.5 rounded-md text-xs font-medium ${format === "text" ? "bg-white text-primary-700 shadow-sm" : "text-neutral-500"}`}>Plain text</button>
              <button onClick={() => setFormat("html")} aria-pressed={format === "html"} className={`px-3 py-1.5 rounded-md text-xs font-medium ${format === "html" ? "bg-white text-primary-700 shadow-sm" : "text-neutral-500"}`}>HTML</button>
            </div>{editing && <button onClick={cancelEdit} title="Cancel editing" aria-label="Cancel editing"><X size={17} /></button>}</div>
            <div className="space-y-3">
              <label className="block text-sm font-medium">Subject<input value={subject} onChange={(event) => setSubject(event.target.value)} className="mt-1.5 w-full px-3 py-2.5 border border-neutral-200 rounded-lg text-sm" /></label>
              <label className="block text-sm font-medium">{format === "html" ? "HTML code" : "Message body"}<textarea name={format === "html" ? "htmlCode" : "messageBody"} aria-label={format === "html" ? "HTML code" : "Message body"} spellCheck={format !== "html"} placeholder={format === "html" ? "<!doctype html>\n<html>\n  <body>\n    <p>Your message</p>\n  </body>\n</html>" : "Write your message"} rows={format === "html" ? 14 : 7} value={body} onChange={(event) => setBody(event.target.value)} className={`mt-1.5 w-full px-3 py-2.5 border border-neutral-200 rounded-lg text-sm resize-y ${format === "html" ? "font-mono" : ""}`} /></label>
              <button onClick={saveTemplate} disabled={busy} className="inline-flex items-center gap-2 px-4 py-2.5 bg-primary-600 text-white rounded-lg text-sm font-medium disabled:opacity-50">{busy ? <Loader2 className="animate-spin" size={16} /> : editing ? <Check size={16} /> : <Plus size={16} />}{editing ? "Save changes" : "Save template"}</button>
            </div>
          </div>
          )}

          {section === "saved" && (
          <div className="message-card overflow-hidden rounded-2xl border border-neutral-200 bg-white shadow-sm">
            <div className="flex items-center justify-between p-5 border-b border-neutral-200"><h2 className="font-semibold">Saved templates</h2><button onClick={() => void loadData()} title="Refresh templates" aria-label="Refresh templates" className="p-2 rounded hover:bg-neutral-100"><RefreshCw size={16} /></button></div>
            {loading ? <div className="p-8 text-center text-neutral-500"><Loader2 className="animate-spin mx-auto mb-2" size={20} />Loading templates</div> : messages.length === 0 ? <p className="p-8 text-sm text-neutral-500">Save a template to start a campaign.</p> : <div className="divide-y divide-neutral-100">
              {messages.map((message) => <article key={message.id} className="p-5">
                <div className="flex items-start justify-between gap-4"><div className="min-w-0"><div className="flex items-center gap-2"><h3 className="font-medium truncate">{message.subject}</h3><span className="shrink-0 rounded bg-neutral-100 px-2 py-0.5 text-[10px] uppercase text-neutral-500">{message.format ?? "text"}</span></div><p className="mt-1 text-sm text-neutral-500 line-clamp-3 whitespace-pre-wrap">{message.body}</p><p className="mt-2 text-xs text-neutral-400">Updated {new Date(message.updated_at).toLocaleString()}</p></div><div className="flex gap-1"><button onClick={() => editTemplate(message)} aria-label="Edit template" title="Edit template" className="p-2 text-neutral-500 hover:text-primary-600"><Edit2 size={16} /></button><button onClick={() => void deleteTemplate(message.id)} aria-label="Delete template" title="Delete template" className="p-2 text-neutral-500 hover:text-red-600"><Trash2 size={16} /></button></div></div>
                <button onClick={() => openDispatch(message.id)} className="mt-4 inline-flex items-center gap-2 px-3.5 py-2 bg-primary-600 text-white rounded-lg text-sm font-medium"><Send size={15} />Send message</button>
              </article>)}
            </div>}
          </div>
          )}

          {section === "dashboard" && <div className="space-y-5">
            <section className="grid grid-cols-2 xl:grid-cols-4 gap-3">
              {[ ["Sent", deliveryMetrics.sent, "text-green-700"], ["Failed", deliveryMetrics.failed, "text-red-700"], ["Bounce entries", deliveryMetrics.bounces, "text-neutral-800"]].map(([label, count, color]) => <div key={label} className="message-card rounded-xl border border-neutral-200 bg-white p-4 shadow-sm">
                <p className="text-xs text-neutral-500">{label}</p><p className={`mt-2 text-2xl font-semibold ${color}`}>{Number(count).toLocaleString()}</p>
              </div>)}
              <button type="button" aria-expanded={showThrottleDetails} onClick={() => setShowThrottleDetails((open) => !open)} className="message-card rounded-xl border border-neutral-200 bg-white p-4 text-left shadow-sm transition hover:border-primary-300">
                <p className="text-xs text-neutral-500">Provider throttles</p>
                <p className="mt-2 text-2xl font-semibold text-amber-700">{deliveryMetrics.throttled.toLocaleString()}</p>
                <span className="mt-1 block text-xs font-medium text-primary-700">{showThrottleDetails ? "Hide provider limits" : "View active provider limits"}</span>
              </button>
            </section>
            {showThrottleDetails && <section aria-label="Active SMTP provider throttle limits" className="message-card rounded-2xl border border-neutral-200 bg-white px-5 shadow-sm">
              <h3 className="py-4 text-sm font-semibold">Active SMTP provider limits</h3>
              {providerThrottles.length === 0 ? <p className="border-t border-neutral-100 py-4 text-sm text-neutral-500">No active SMTP providers.</p> : <div className="divide-y divide-neutral-100">
                {providerThrottles.map((provider) => {
                  const paused = provider.paused_until && new Date(provider.paused_until) > new Date();
                  return <article key={provider.id} className="flex flex-wrap items-center justify-between gap-3 border-t border-neutral-100 py-4">
                    <div className="min-w-0"><p className="truncate text-sm font-medium text-neutral-800">{provider.from_email}</p><p className="mt-1 truncate text-xs text-neutral-500">{provider.host}</p></div>
                    <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-neutral-600">
                      <span><strong className="text-neutral-800">{provider.messages_per_minute}</strong> messages/min</span>
                      <span>{provider.attempts_this_minute} attempts this minute</span>
                      <span className={paused ? "font-medium text-amber-700" : "font-medium text-green-700"}>{paused ? `Paused until ${new Date(provider.paused_until!).toLocaleTimeString()}` : "Ready"}</span>
                    </div>
                  </article>;
                })}
              </div>}
            </section>}
            <section className="message-card overflow-hidden rounded-2xl border border-neutral-200 bg-white shadow-sm">
              <header className="flex items-center justify-between gap-3 p-5 border-b border-neutral-200"><h2 className="font-semibold">Recent delivery attempts</h2><button onClick={() => void loadData()} title="Refresh delivery log" aria-label="Refresh delivery log" className="p-2 border border-neutral-200 rounded-lg"><RefreshCw size={16} /></button></header>
              {loading ? <p className="p-6 text-sm text-neutral-500">Loading delivery log...</p> : deliveryAttempts.length === 0 ? <p className="p-6 text-sm text-neutral-500">No delivery attempts recorded yet.</p> : <div className="overflow-x-auto"><table className="w-full text-sm text-left">
                <thead className="bg-neutral-50 text-neutral-500"><tr><th className="p-3">Message</th><th className="p-3">Recipient</th><th className="p-3">Result</th><th className="p-3">Provider response</th><th className="p-3">Time</th></tr></thead>
                <tbody className="divide-y divide-neutral-100">{deliveryAttempts.map((attempt) => <tr key={attempt.id}>
                  <td className="p-3 max-w-48 truncate">{messages.find((message) => message.id === attempt.message_id)?.subject ?? "SMTP test"}</td>
                  <td className="p-3 font-mono text-xs">{attempt.recipient}</td>
                  <td className={`p-3 text-xs font-medium ${attempt.outcome === "sent" ? "text-green-700" : attempt.outcome === "throttled" ? "text-amber-700" : "text-red-700"}`}>{attempt.outcome}</td>
                  <td className="p-3 max-w-xs truncate text-xs text-neutral-500" title={attempt.provider_response ?? undefined}>{attempt.provider_response ?? "-"}</td>
                  <td className="p-3 whitespace-nowrap text-xs text-neutral-500">{new Date(attempt.created_at).toLocaleString()}</td>
                </tr>)}</tbody>
              </table></div>}
              <p className="px-5 py-3 border-t border-neutral-200 text-xs text-neutral-500">Showing the latest {deliveryAttempts.length} of {deliveryMetrics.sent + deliveryMetrics.failed + deliveryMetrics.throttled} recorded attempts.</p>
            </section>
            <section className="message-card overflow-hidden rounded-2xl border border-neutral-200 bg-white shadow-sm">
              <header className="p-5 border-b border-neutral-200"><h2 className="font-semibold">Bounce review list</h2><p className="mt-1 text-xs text-neutral-500">Failed recipients are isolated here; recording them does not pause campaign dispatch.</p></header>
              {bounceEntries.length === 0 ? <p className="p-6 text-sm text-neutral-500">No failed deliveries need review.</p> : <div className="divide-y divide-neutral-100">{bounceEntries.map((entry) => <article key={entry.id} className="p-4">
                <div className="flex flex-wrap items-start justify-between gap-3"><div className="min-w-0"><p className="font-mono text-sm break-all">{entry.recipient}</p><p className="mt-1 text-xs text-neutral-500">{entry.failure_reason}</p><p className="mt-1 text-xs text-neutral-400">{entry.failure_count} failure{entry.failure_count === 1 ? "" : "s"} · Last {new Date(entry.last_failed_at).toLocaleString()}</p></div>
                  <div className="flex shrink-0 items-center gap-1"><span className={`mr-1 text-xs font-medium ${entry.status === "new" ? "text-amber-700" : "text-green-700"}`}>{entry.status}</span><button onClick={() => void markBounceReviewed(entry)} title={entry.status === "new" ? "Mark reviewed" : "Mark unreviewed"} aria-label={entry.status === "new" ? "Mark bounce reviewed" : "Mark bounce unreviewed"} className="p-2 text-neutral-500 hover:text-primary-700">{entry.status === "new" ? <CheckCircle2 size={16} /> : <Clock size={16} />}</button><button onClick={() => void deleteBounce(entry.id)} title="Delete bounce entry" aria-label="Delete bounce entry" className="p-2 text-neutral-500 hover:text-red-700"><Trash2 size={16} /></button></div>
                </div>
              </article>)}</div>}
              {deliveryMetrics.bounces > bounceEntries.length && <p className="px-5 py-3 border-t border-neutral-200 text-xs text-neutral-500">Showing the latest {bounceEntries.length} of {deliveryMetrics.bounces} entries.</p>}
            </section>
          </div>}

          {section === "conversations" && <section className="message-card overflow-hidden rounded-2xl border border-neutral-200 bg-white shadow-sm">
            {!selectedThreadId ? <>
              <header className="flex items-center justify-between gap-3 border-b border-neutral-200 p-5">
                <div><h2 className="font-semibold">Message conversations</h2><p className="mt-1 text-xs text-neutral-500">Recipient-specific send history and inbound replies. Status refreshes automatically.</p></div>
                <div className="flex items-center gap-2">
                  {config?.imap_host && <button onClick={() => void syncRepliesNow()} disabled={syncingReplies} className="inline-flex items-center gap-2 rounded-lg border border-neutral-200 px-3 py-2 text-xs font-medium disabled:opacity-50">{syncingReplies ? <Loader2 className="animate-spin" size={14} /> : <RefreshCw size={14} />}Sync inbox</button>}
                  <button onClick={() => void loadData(false)} title="Refresh conversations" aria-label="Refresh conversations" className="rounded-lg border border-neutral-200 p-2"><RefreshCw size={16} /></button>
                </div>
              </header>
              {!config?.imap_host && <p role="status" className="border-b border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">Incoming replies cannot sync yet because this SMTP account has no IMAP inbox configured. Add its IMAP host in SMTP settings, or configure the internal webhook if your mail host supports HTTP forwarding.</p>}
              {threads.length === 0 ? <p className="p-8 text-center text-sm text-neutral-500">Sent recipient conversations will appear here.</p> : <div className="divide-y divide-neutral-100">
                {threads.map((thread) => <button key={thread.id} onClick={() => selectThread(thread.id)} className="flex w-full items-start justify-between gap-4 p-4 text-left hover:bg-neutral-50">
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-2"><span className="truncate text-sm font-medium text-neutral-800">{thread.subject}</span><span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${thread.status === "delivered" ? "bg-green-50 text-green-700" : thread.status === "failed" || thread.status === "bounced" || thread.status === "complained" ? "bg-red-50 text-red-700" : thread.status === "replied" ? "bg-primary-50 text-primary-700" : "bg-neutral-100 text-neutral-600"}`}>{thread.status}</span></span>
                    <span className="mt-1 block truncate font-mono text-xs text-neutral-500">{thread.recipient_email}</span>
                    <span className="mt-1 block truncate text-xs text-neutral-500">{thread.body.replace(/<[^>]*>/g, " ").slice(0, 180)}</span>
                  </span>
                  <time className="shrink-0 text-right text-[11px] text-neutral-400">{new Date(thread.last_activity_at).toLocaleString()}</time>
                </button>)}
              </div>}
            </> : (() => {
              const thread = threads.find((item) => item.id === selectedThreadId);
              if (!thread) return <p className="p-5 text-sm text-neutral-500">Conversation not found. Refresh the history and try again.</p>;
              return <>
                <header className="flex items-center gap-3 border-b border-neutral-200 p-5">
                  <button onClick={() => setSelectedThreadId(null)} aria-label="Back to conversations" className="rounded-lg border border-neutral-200 p-2"><ArrowLeft size={16} /></button>
                  <div className="min-w-0 flex-1"><h2 className="truncate font-semibold">{thread.subject}</h2><p className="mt-1 truncate font-mono text-xs text-neutral-500">{thread.recipient_email}</p></div>
                  <span className="rounded-full bg-neutral-100 px-2.5 py-1 text-xs font-medium text-neutral-700">{thread.status}</span>
                </header>
                <div className="max-h-[55vh] space-y-4 overflow-y-auto p-5">
                  <article className="rounded-xl border border-primary-100 bg-primary-50/50 p-5 shadow-sm">
                    <div className="flex flex-wrap justify-between gap-2 text-xs text-neutral-500"><span>Sent from {thread.sender_email}</span><time>{thread.sent_at ? new Date(thread.sent_at).toLocaleString() : "Send pending"}</time></div>
                    <h3 className="mt-2 text-sm font-semibold text-neutral-800">{thread.subject}</h3>
                    <pre className="mt-2 whitespace-pre-wrap break-words font-sans text-sm text-neutral-700">{thread.body}</pre>
                    <p className="mt-3 break-all font-mono text-[10px] text-neutral-400">Message ID: {thread.provider_message_id ?? thread.id}</p>
                  </article>
                  {threadReplies.map((reply) => <article key={reply.id} className={`rounded-xl border p-5 shadow-sm ${reply.direction === "inbound" ? "border-neutral-200 bg-white" : "ml-4 border-accent-100 bg-accent-50/40"}`}>
                    <div className="flex flex-wrap justify-between gap-2 text-xs text-neutral-500"><span>{reply.direction === "inbound" ? `Lead: ${reply.sender_email}` : `You: ${reply.sender_email}`}</span><time>{new Date(reply.created_at).toLocaleString()}</time></div>
                    {reply.subject && <h3 className="mt-2 text-sm font-semibold text-neutral-800">{reply.subject}</h3>}
                    <pre className="mt-2 whitespace-pre-wrap break-words font-sans text-sm text-neutral-700">{reply.body_text}</pre>
                    {reply.status === "failed" && <p className="mt-2 text-xs text-red-700">Reply delivery failed. You can try sending again.</p>}
                    {reply.notification_error && <p className="mt-2 text-xs text-amber-700">The email alert could not be sent: {reply.notification_error}</p>}
                  </article>)}
                  {threadEvents.map((event) => <p key={event.id} className="text-center text-xs text-neutral-500">
                    {event.event_type} · {new Date(event.occurred_at).toLocaleString()}{event.detail ? ` · ${event.detail}` : ""}
                  </p>)}
                </div>
                <form onSubmit={(event) => { event.preventDefault(); void sendReply(); }} className="border-t border-neutral-200 p-4">
                  <label className="block text-sm font-medium text-neutral-700">Reply to {thread.recipient_email}
                    <textarea value={replyDraft} onChange={(event) => setReplyDraft(event.target.value)} rows={4} maxLength={20000} placeholder="Write a reply..." className="mt-2 w-full resize-y rounded-lg border border-neutral-200 px-3 py-2.5 text-sm" />
                  </label>
                  <div className="mt-3 flex items-center justify-between gap-3"><p className="text-xs text-neutral-500">Replies use your SMTP account and are logged in this conversation.</p><button disabled={sendingReply || !replyDraft.trim()} className="inline-flex items-center gap-2 rounded-lg bg-primary-600 px-4 py-2.5 text-sm font-medium text-white disabled:opacity-50">{sendingReply ? <Loader2 className="animate-spin" size={15} /> : <Send size={15} />}Send reply</button></div>
                </form>
              </>;
            })()}
          </section>}
        </section>

        <aside className="message-card rounded-2xl border border-neutral-200 bg-white p-5 shadow-sm">
          <div className="flex items-center justify-between gap-3 mb-4"><h2 className="font-semibold flex items-center gap-2"><Clock size={17} />Dispatch queue</h2><button onClick={processNextBatch} disabled={processingQueue} title="Process next batch" aria-label="Process next batch" className="p-2 border border-neutral-200 rounded-lg disabled:opacity-50">{processingQueue ? <Loader2 className="animate-spin" size={16} /> : <Zap size={16} />}</button></div>
          {!config && <p className="mb-4 p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-900">Configure SMTP before dispatching a campaign.</p>}
          <div className="space-y-3">
            {queue.map((item) => <div key={item.id} className="p-3 border border-neutral-200 rounded-lg">
              <div className="flex justify-between gap-2"><span className="text-sm font-medium">{item.status}</span><span className="text-xs text-neutral-500">{item.total_sent}/{item.recipients.length}</span></div>
              <div className="h-1.5 bg-neutral-100 rounded-full mt-2 overflow-hidden"><div className="h-full bg-primary-600" style={{ width: `${item.recipients.length ? Math.min(100, (item.total_sent + item.total_failed) / item.recipients.length * 100) : 0}%` }} /></div>
              {item.error && <p className="mt-2 text-xs text-red-600">{item.error}</p>}
              {item.status === "completed" && item.total_sent > 0 && <button onClick={() => void openReminder(item)} disabled={busy || loadingReminderId === item.id} className="mt-3 inline-flex items-center gap-1.5 rounded border border-neutral-200 px-2.5 py-1.5 text-xs font-medium text-neutral-700 hover:border-primary-300 hover:text-primary-700 disabled:opacity-50">{loadingReminderId === item.id ? <Loader2 size={13} className="animate-spin" /> : <Send size={13} />}Send a reminder</button>}
            </div>)}
            {queue.length === 0 && <p className="text-sm text-neutral-500">No queued campaigns.</p>}
          </div>
          <p className="mt-4 text-xs text-neutral-400">Queued campaigns dispatch automatically. Provider throttling pauses and resumes delivery as limits allow.</p>
        </aside>
      </div>

      {modalOpen && <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
        <button aria-label="Close send dialog" className="absolute inset-0 bg-black/70" onClick={() => setModalOpen(false)} />
        <section role="dialog" aria-modal="true" aria-labelledby="dispatch-title" className="relative max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-2xl border border-neutral-200 bg-white shadow-2xl">
          <header className="flex items-center justify-between p-5 border-b border-neutral-200"><div><p className="text-xs uppercase tracking-wide text-neutral-500">{isReminder ? "Campaign follow-up" : "Audience review"}</p><h2 id="dispatch-title" className="font-semibold mt-1">{isReminder ? "Send a reminder" : selectedMessage?.subject ?? "Send message"}</h2></div><button onClick={() => setModalOpen(false)} aria-label="Close" className="p-2"><X size={18} /></button></header>
          <div className="p-5 space-y-4">
            <label className="block text-sm font-medium">SMTP account<select value={config?.id ?? ""} onChange={(event) => { const account = smtpAccounts.find((item) => item.id === event.target.value); setConfig(account ? { id: account.id, from_email: account.from_email, imap_host: account.imap_host } : null); }} className="mt-1.5 w-full px-3 py-2.5 bg-white border border-neutral-200 rounded-lg"><option value="">Choose a saved SMTP account</option>{smtpAccounts.map((account) => <option key={account.id} value={account.id}>{account.from_email || account.host} {account.is_active ? "● active" : ""}</option>)}</select></label>
            {config && <p className="text-xs text-neutral-500">{config.imap_host
              ? `Messages send through your SMTP server. Replies go to ${config.from_email} and are collected from its IMAP inbox.`
              : `Messages send through your SMTP server. Replies go to ${config.from_email}; configure IMAP to sync them into conversations.`}</p>}
            {isReminder ? <>
              <label className="block text-sm font-medium">Reminder subject<input value={reminderSubject} onChange={(event) => setReminderSubject(event.target.value)} maxLength={200} className="mt-1.5 w-full px-3 py-2.5 border border-neutral-200 rounded-lg" /></label>
              <label className="block text-sm font-medium">Reminder message<textarea value={reminderBody} onChange={(event) => setReminderBody(event.target.value)} rows={7} maxLength={20000} placeholder="Write a concise follow-up message" className="mt-1.5 w-full resize-y rounded-lg border border-neutral-200 px-3 py-2.5 text-sm" /></label>
              <div className="rounded-lg border border-neutral-200 bg-neutral-50 p-3 text-sm"><p className="font-medium">Original campaign: {reminderLabel}</p><p className="mt-1 text-xs text-neutral-500">Only successfully sent recipients with no recorded reply are eligible.</p></div>
            </> : <>
              <label className="block text-sm font-medium">Message template<select value={messageId} onChange={(event) => setMessageId(event.target.value)} className="mt-1.5 w-full px-3 py-2.5 bg-white border border-neutral-200 rounded-lg"><option value="">Choose a template</option>{messages.map((message) => <option key={message.id} value={message.id}>{message.subject}</option>)}</select></label>
              <label className="block text-sm font-medium">Recipient source<select value={audience} onChange={(event) => { setAudience(event.target.value as Audience); setPreviewCount(null); }} className="mt-1.5 w-full px-3 py-2.5 bg-white border border-neutral-200 rounded-lg">
                <option value="all">All unsent contacts</option><option value="all_lists">All email lists</option><option value="today">Scraped today</option><option value="list">Specific email list</option>
                {batchRecipients.length > 0 && <option value="batch">Selected batch: {batchLabel}</option>}
              </select></label>
            </>}
            {!isReminder && <>
            {audience === "batch" && <p className="p-3 bg-neutral-50 border border-neutral-200 rounded-lg text-sm">Batch: {batchLabel} · {batchRecipients.length.toLocaleString()} extracted contacts</p>}
            {(audience === "list" || audience === "all_lists") && <label className="block text-sm font-medium">Email list<select value={listId} onChange={(event) => { setListId(event.target.value); setPreviewCount(null); }} disabled={audience === "all_lists"} className="mt-1.5 w-full px-3 py-2.5 bg-white border border-neutral-200 rounded-lg disabled:opacity-50"><option value="">{audience === "all_lists" ? "All saved lists" : "Choose a list"}</option>{lists.map((list) => <option key={list.id} value={list.id}>{list.name}</option>)}</select></label>}
            </>}
            <button onClick={previewRecipients} disabled={busy || (audience === "list" && !listId) || (isReminder && reminderRecipients.length === 0)} className="px-3 py-2 border border-neutral-200 rounded-lg text-sm disabled:opacity-50">{busy ? "Loading audience..." : isReminder ? "Review recipients without replies" : "Review eligible contacts"}</button>
            {previewCount !== null && <div className="p-3 bg-neutral-50 border border-neutral-200 rounded-lg"><p className="text-sm font-medium">{previewCount.toLocaleString()} eligible contacts</p><p className="text-xs text-neutral-500 mt-1">{isReminder ? "Recipients with a recorded reply are excluded." : "Previously sent and suppressed contacts are excluded."}</p></div>}
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium">When to send</legend>
              <div className="flex flex-wrap gap-4 text-sm">
                <label className="inline-flex items-center gap-2"><input type="radio" name="send-timing" value="now" checked={sendTiming === "now"} onChange={() => setSendTiming("now")} />Send now</label>
                <label className="inline-flex items-center gap-2"><input type="radio" name="send-timing" value="scheduled" checked={sendTiming === "scheduled"} onChange={() => setSendTiming("scheduled")} />Schedule for later</label>
              </div>
              {sendTiming === "scheduled" && <label className="block text-sm font-medium">Send at<input type="datetime-local" value={scheduledAt} min={localDateTimeValue(new Date())} onChange={(event) => setScheduledAt(event.target.value)} className="mt-1.5 w-full px-3 py-2.5 bg-white border border-neutral-200 rounded-lg" /></label>}
            </fieldset>
            {feedback && <div role={feedback.success ? "status" : "alert"} className={`flex gap-2 p-3 rounded-lg text-sm ${feedback.success ? "bg-green-50 text-green-800" : "bg-red-50 text-red-700"}`}><AlertCircle size={16} className="shrink-0 mt-0.5" />{feedback.message}</div>}
            <p className="text-xs text-neutral-500">Delivery follows the selected SMTP provider’s adaptive sending limits and pauses when credits are unavailable.</p>
            <footer className="flex flex-wrap gap-2 pt-2"><button onClick={() => void dispatch()} disabled={busy || !config || previewCount === null || (sendTiming === "scheduled" && (!scheduledAt || new Date(scheduledAt).getTime() <= Date.now())) || (isReminder && (!reminderSubject.trim() || !reminderBody.trim()))} className="inline-flex items-center gap-2 px-4 py-2.5 bg-primary-600 text-white rounded-lg text-sm font-medium disabled:opacity-50">{sendTiming === "now" ? <Send size={15} /> : <Clock size={15} />}{sendTiming === "now" ? (isReminder ? "Send reminder now" : "Send now") : (isReminder ? "Schedule reminder" : "Schedule email")}</button></footer>
          </div>
        </section>
      </div>}
    </div>
  );
}