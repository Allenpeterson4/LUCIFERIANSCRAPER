import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, ArrowLeft, BarChart3, Check, CheckCircle2, Clock, Edit2, FileText, FolderOpen, Inbox, Loader2, MessageSquare, Plus, RefreshCw, Send, Tag, Trash2, X, Zap } from "lucide-react";
import { supabase } from "@/lib/supabase";
import { useAuth } from "@/lib/auth";
import { processQueueBatch, sendConversationReply, sendEmailsNow } from "@/lib/smtp";
import type { CampaignQueueItem, EmailMessage, EmailMessageEvent, EmailMessageReply, EmailMessageThread } from "@/lib/smtp-types";
import type { ScrapeCampaignBatch } from "@/lib/types";

interface SavedList { id: string; name: string }
interface SmtpSummary { id: string; from_email: string; imap_host: string | null }
interface ImapFolder { path: string; specialUse: string | null }
interface ImapMessage {
  id: string;
  smtp_config_id: string;
  thread_id: string | null;
  folder_path: string;
  sender_email: string;
  recipient_email: string;
  subject: string;
  body_text: string;
  received_at: string;
}
interface SavedReminder {
  id: string;
  messageId: string;
  subject: string;
  body: string;
  listId: string;
  listName: string;
  smtpConfigId: string;
  smtpLabel: string;
  campaignLabel: string;
  updatedAt: string;
}
interface DeliveryAttempt {
  id: number;
  message_id: string | null;
  campaign_queue_id: string | null;
  recipient: string;
  outcome: "sent" | "failed" | "throttled";
  provider_response: string | null;
  created_at: string;
}
interface BounceEntry {
  id: number;
  campaign_queue_id: string;
  message_id: string;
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
type MessageSection = "conversations" | "reminders" | "bounces" | "saved" | "templates";
type LibraryKind = "snippet" | "template";
const IMAP_MAILBOX_PAGE_SIZE = 500;
interface MessageOrganization {
  kind: LibraryKind;
  category: string;
  tags: string[];
}
type MessageOrganizations = Record<string, MessageOrganization>;
interface FailureRecord {
  key: string;
  recipient: string;
  outcome: "failed" | "bounced";
  failureCount: number;
  reason: string;
  lastFailedAt: string;
  bounceEntry: BounceEntry | null;
}

function messageOrganizationKey(userId: string): string {
  return `netvantage-message-library-v1:${userId}`;
}

function reminderStorageKey(userId: string): string {
  return `netvantage-reminder-inbox-v1:${userId}`;
}

function batchListAssignmentsStorageKey(userId: string): string {
  return `netvantage-batch-list-assignments-v1:${userId}`;
}

function readSavedReminders(userId: string): SavedReminder[] {
  const stored = localStorage.getItem(reminderStorageKey(userId));
  if (!stored) return [];
  const parsed: unknown = JSON.parse(stored);
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((value): SavedReminder[] => {
    if (!value || typeof value !== "object") return [];
    const reminder = value as Partial<SavedReminder>;
    if (
      typeof reminder.id !== "string" ||
      typeof reminder.messageId !== "string" ||
      typeof reminder.subject !== "string" ||
      typeof reminder.body !== "string" ||
      typeof reminder.listId !== "string" ||
      typeof reminder.smtpConfigId !== "string" ||
      typeof reminder.updatedAt !== "string"
    ) return [];
    return [{
      id: reminder.id,
      messageId: reminder.messageId,
      subject: reminder.subject,
      body: reminder.body,
      listId: reminder.listId,
      listName: typeof reminder.listName === "string" ? reminder.listName : "",
      smtpConfigId: reminder.smtpConfigId,
      smtpLabel: typeof reminder.smtpLabel === "string" ? reminder.smtpLabel : "",
      campaignLabel: typeof reminder.campaignLabel === "string" ? reminder.campaignLabel : "",
      updatedAt: reminder.updatedAt,
    }];
  });
}

function readMessageOrganizations(userId: string): MessageOrganizations {
  const stored = localStorage.getItem(messageOrganizationKey(userId));
  if (!stored) return {};
  const parsed: unknown = JSON.parse(stored);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  return Object.fromEntries(Object.entries(parsed).flatMap(([id, value]) => {
    if (!value || typeof value !== "object") return [];
    const organization = value as Partial<MessageOrganization>;
    if (organization.kind !== "snippet" && organization.kind !== "template") return [];
    return [[id, {
      kind: organization.kind,
      category: typeof organization.category === "string" ? organization.category : "Uncategorized",
      tags: Array.isArray(organization.tags)
        ? organization.tags.filter((tag): tag is string => typeof tag === "string")
        : [],
    }]];
  }));
}

function defaultMessageOrganization(): MessageOrganization {
  return { kind: "template", category: "Uncategorized", tags: [] };
}

function firstTemplateMessageId(messages: EmailMessage[], organizations: MessageOrganizations): string {
  return messages.find((message) => (organizations[message.id] ?? defaultMessageOrganization()).kind === "template")?.id ?? "";
}

function buildFailureRecords(attempts: DeliveryAttempt[], bounces: BounceEntry[]): FailureRecord[] {
  const records = new Map<string, {
    recipient: string;
    attemptCount: number;
    latestAttempt: DeliveryAttempt | null;
    bounceEntry: BounceEntry | null;
  }>();
  const keyFor = (campaignId: string | null, messageId: string | null, recipient: string, fallback: string) =>
    `${campaignId ?? messageId ?? fallback}:${recipient.toLowerCase()}`;

  attempts.filter((attempt) => attempt.outcome === "failed").forEach((attempt) => {
    const key = keyFor(attempt.campaign_queue_id, attempt.message_id, attempt.recipient, `attempt-${attempt.id}`);
    const record = records.get(key) ?? { recipient: attempt.recipient, attemptCount: 0, latestAttempt: null, bounceEntry: null };
    record.attemptCount += 1;
    if (!record.latestAttempt || attempt.created_at > record.latestAttempt.created_at) record.latestAttempt = attempt;
    records.set(key, record);
  });

  bounces.forEach((entry) => {
    const key = keyFor(entry.campaign_queue_id, entry.message_id, entry.recipient, `bounce-${entry.id}`);
    const record = records.get(key) ?? { recipient: entry.recipient, attemptCount: 0, latestAttempt: null, bounceEntry: null };
    record.bounceEntry = entry;
    records.set(key, record);
  });

  return [...records.entries()].map(([key, record]) => {
    const lastFailedAt = record.bounceEntry?.last_failed_at ?? record.latestAttempt?.created_at ?? "";
    return {
      key,
      recipient: record.recipient,
      outcome: record.bounceEntry ? "bounced" as const : "failed" as const,
      failureCount: Math.max(record.attemptCount, record.bounceEntry?.failure_count ?? 0),
      reason: record.bounceEntry?.failure_reason ?? record.latestAttempt?.provider_response ?? "The SMTP provider did not include a diagnostic response.",
      lastFailedAt,
      bounceEntry: record.bounceEntry,
    };
  }).sort((left, right) => right.lastFailedAt.localeCompare(left.lastFailedAt));
}

function localDateTimeValue(value: Date): string {
  return new Date(value.getTime() - value.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

async function fetchBatchRecipients(emails: string[], includeUnregistered: boolean): Promise<string[]> {
  const pageSize = 1000;
  const eligibility = new Map<string, { last_sent_at: string | null; suppressed_at: string | null }>();
  for (let offset = 0; offset < emails.length; offset += 200) {
    const { data, error } = await supabase.from("email_contacts").select("email,last_sent_at,suppressed_at")
      .in("email", emails.slice(offset, offset + 200).map((email) => email.toLowerCase()));
    if (error) throw error;
    (data ?? []).forEach((contact) => eligibility.set(contact.email.toLowerCase(), {
      last_sent_at: contact.last_sent_at,
      suppressed_at: contact.suppressed_at,
    }));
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

  return [...new Set(emails)].filter((email) => {
    const knownContact = eligibility.get(email.toLowerCase());
    if (!includeUnregistered && !knownContact) return false;
    if (knownContact && (knownContact.last_sent_at || knownContact.suppressed_at)) return false;
    return !queuedEmails.has(email.toLowerCase());
  });
}

async function fetchReminderRecipients(emails: string[]): Promise<string[]> {
  const eligible = new Set<string>();
  for (let offset = 0; offset < emails.length; offset += 200) {
    const { data, error } = await supabase.from("email_contacts").select("email")
      .in("email", emails.slice(offset, offset + 200).map((email) => email.toLowerCase()))
      .is("replied_at", null)
      .is("suppressed_at", null);
    if (error) throw error;
    (data ?? []).forEach((contact) => eligible.add(contact.email.toLowerCase()));
  }
  return [...eligible];
}

export function MessageManager({ initialBatch = null, onBatchConsumed, initialReminder = null, onReminderConsumed }: {
  initialBatch?: ScrapeCampaignBatch | null;
  onBatchConsumed?: () => void;
  initialReminder?: ScrapeCampaignBatch | null;
  onReminderConsumed?: () => void;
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
  const [threadFolders, setThreadFolders] = useState<Record<string, string>>({});
  const [deletedThreadIds, setDeletedThreadIds] = useState<Set<string>>(new Set());
  const [mailboxMessages, setMailboxMessages] = useState<ImapMessage[]>([]);
  const [mailboxHasMore, setMailboxHasMore] = useState(false);
  const [loadingOlderMailboxMessages, setLoadingOlderMailboxMessages] = useState(false);
  const [mailboxFolders, setMailboxFolders] = useState<ImapFolder[]>([{ path: "INBOX", specialUse: "\\Inbox" }]);
  const [selectedMailboxFolder, setSelectedMailboxFolder] = useState("INBOX");
  const [selectedMailboxMessageId, setSelectedMailboxMessageId] = useState<string | null>(null);
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [threadReplies, setThreadReplies] = useState<EmailMessageReply[]>([]);
  const [threadEvents, setThreadEvents] = useState<EmailMessageEvent[]>([]);
  const [replyDraft, setReplyDraft] = useState("");
  const [sendingReply, setSendingReply] = useState(false);
  const [section, setSection] = useState<MessageSection>("conversations");
  const [deliveryAttempts, setDeliveryAttempts] = useState<DeliveryAttempt[]>([]);
  const [deliveryMetrics, setDeliveryMetrics] = useState({ sent: 0, failed: 0, throttled: 0, bounces: 0 });
  const [bounceEntries, setBounceEntries] = useState<BounceEntry[]>([]);
  const [suppressedRecipients, setSuppressedRecipients] = useState<Set<string>>(new Set());
  const [messageOrganizations, setMessageOrganizations] = useState<MessageOrganizations>({});
  const [organizationMetadataReady, setOrganizationMetadataReady] = useState(false);
  const [contentSearch, setContentSearch] = useState("");
  const [contentCategoryFilter, setContentCategoryFilter] = useState("all");
  const [messageId, setMessageId] = useState("");
  const [editing, setEditing] = useState<EmailMessage | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [contentKind, setContentKind] = useState<LibraryKind>("template");
  const [category, setCategory] = useState("");
  const [tagInput, setTagInput] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [format, setFormat] = useState<"text" | "html">("text");
  const [audience, setAudience] = useState<Audience>("all");
  const [listId, setListId] = useState("");
  const [batchRecipients, setBatchRecipients] = useState<string[]>([]);
  const [batchRecipientListId, setBatchRecipientListId] = useState("");
  const [batchSourceRunId, setBatchSourceRunId] = useState<string | null>(null);
  const [batchRecipientMode, setBatchRecipientMode] = useState<"scraped" | "verified">("scraped");
  const [batchLabel, setBatchLabel] = useState("");
  const [batchSaveOpen, setBatchSaveOpen] = useState(false);
  const [batchListTarget, setBatchListTarget] = useState("");
  const [newBatchListName, setNewBatchListName] = useState("");
  const [isReminder, setIsReminder] = useState(false);
  const [sendTiming, setSendTiming] = useState<"now" | "scheduled">("now");
  const [scheduledAt, setScheduledAt] = useState(() => localDateTimeValue(new Date(Date.now() + 5 * 60_000)));
  const [reminderRecipients, setReminderRecipients] = useState<string[]>([]);
  const [reminderLabel, setReminderLabel] = useState("");
  const [reminderSubject, setReminderSubject] = useState("");
  const [reminderBody, setReminderBody] = useState("");
  const [savedReminders, setSavedReminders] = useState<SavedReminder[]>(() => {
    try {
      return session?.user.id ? readSavedReminders(session.user.id) : [];
    } catch {
      return [];
    }
  });
  const [selectedReminderId, setSelectedReminderId] = useState("");
  const [loadingReminderId, setLoadingReminderId] = useState("");
  const [previewCount, setPreviewCount] = useState<number | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [processingQueue, setProcessingQueue] = useState(false);
  const [syncingReplies, setSyncingReplies] = useState(false);
  const [feedback, setFeedback] = useState<{ success: boolean; message: string } | null>(null);
  const syncInProgressRef = useRef(false);
  const lastBackgroundSyncErrorRef = useRef("");
  const handledBatchId = useRef<string | null>(null);
  const handledReminderId = useRef<string | null>(null);

  const loadData = useCallback(async (showLoading = true) => {
    if (showLoading) setLoading(true);
    const [messageResult, listResult, configResult, queueResult, attemptsResult, sentCount, failedCount, throttledCount, bounceResult, bounceCount, threadResult, mailboxMessageResult] = await Promise.all([
      supabase.from("email_messages").select("*").order("updated_at", { ascending: false }),
      supabase.from("email_lists").select("id,name").order("name"),
      supabase.from("smtp_configs").select("id,host,from_email,from_name,imap_host,is_active").order("created_at", { ascending: false }),
      supabase.from("campaign_queue").select("*").order("created_at", { ascending: false }).limit(25),
      supabase.from("smtp_dispatch_attempts").select("id,message_id,campaign_queue_id,recipient,outcome,provider_response,created_at").order("created_at", { ascending: false }).limit(100),
      supabase.from("smtp_dispatch_attempts").select("id", { count: "exact", head: true }).eq("outcome", "sent"),
      supabase.from("smtp_dispatch_attempts").select("id", { count: "exact", head: true }).eq("outcome", "failed"),
      supabase.from("smtp_dispatch_attempts").select("id", { count: "exact", head: true }).eq("outcome", "throttled"),
      supabase.from("smtp_bounce_entries").select("id,campaign_queue_id,message_id,recipient,failure_reason,failure_count,status,first_failed_at,last_failed_at").order("last_failed_at", { ascending: false }).limit(100),
      supabase.from("smtp_bounce_entries").select("id", { count: "exact", head: true }),
      supabase.from("email_message_threads").select("*").order("last_activity_at", { ascending: false }).limit(200),
      supabase.from("email_imap_messages")
        .select("id,smtp_config_id,thread_id,folder_path,sender_email,recipient_email,subject,body_text,received_at")
        .is("deleted_at", null)
        .order("received_at", { ascending: false })
        .order("id", { ascending: true })
        .range(0, IMAP_MAILBOX_PAGE_SIZE - 1),
    ]);
    const threadRows = (threadResult.data as EmailMessageThread[] | null) ?? [];
    const threadIds = threadRows.map((thread) => thread.id);
    const mailboxEventResult = threadIds.length
      ? await supabase.from("email_message_events")
        .select("thread_id,event_type,detail,occurred_at")
        .in("thread_id", threadIds)
        .in("event_type", ["imap_folder", "user_deleted_thread"])
        .order("occurred_at", { ascending: false })
      : { data: [], error: null };
    const mailboxRows = (mailboxMessageResult.data as ImapMessage[] | null) ?? [];
    const foldersByPath = new Map<string, ImapFolder>([["INBOX", { path: "INBOX", specialUse: "\\Inbox" }]]);
    if (configResult.error) {
      setFeedback({ success: false, message: `Could not load SMTP accounts: ${configResult.error.message}` });
    }
    if (mailboxMessageResult.error) {
      setFeedback({ success: false, message: `Could not load IMAP mailbox messages: ${mailboxMessageResult.error.message}. Apply the latest IMAP folder migration and refresh.` });
    } else {
      setMailboxHasMore(mailboxRows.length === IMAP_MAILBOX_PAGE_SIZE);
      setMailboxMessages((current) => {
        const merged = new Map(current.map((message) => [message.id, message]));
        mailboxRows.forEach((message) => merged.set(message.id, message));
        return [...merged.values()].sort((left, right) => right.received_at.localeCompare(left.received_at));
      });
      mailboxRows.forEach((message) => {
        if (!foldersByPath.has(message.folder_path)) {
          foldersByPath.set(message.folder_path, { path: message.folder_path, specialUse: null });
        }
      });
    }
    const smtpRows = ((configResult.data as Array<{ id: string; host: string; from_email: string; from_name: string | null; imap_host: string | null; is_active: boolean }> | null) ?? []);
    for (let offset = 1000; smtpRows.length === offset; offset += 1000) {
      const { data: nextPage, error: pageError } = await supabase.from("smtp_configs")
        .select("id,host,from_email,from_name,imap_host,is_active")
        .order("created_at", { ascending: false })
        .range(offset, offset + 999);
      if (pageError) {
        setFeedback({ success: false, message: `Could not load all SMTP accounts: ${pageError.message}` });
        break;
      }
      smtpRows.push(...(nextPage ?? []));
      if ((nextPage ?? []).length < 1000) break;
    }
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
    setSmtpAccounts((current) => current.length === smtpRows.length && current.every((item, index) =>
      item.id === smtpRows[index]?.id &&
      item.host === smtpRows[index]?.host &&
      item.from_email === smtpRows[index]?.from_email &&
      item.imap_host === smtpRows[index]?.imap_host &&
      item.is_active === smtpRows[index]?.is_active
    ) ? current : smtpRows);
    const saved = smtpRows.find((row) => row.is_active) ?? smtpRows[0] ?? null;
    setConfig(saved ? { id: saved.id, from_email: saved.from_email, imap_host: saved.imap_host } : null);
    setQueue((queueResult.data as CampaignQueueItem[]) ?? []);
    if (threadResult.error) {
      setFeedback({ success: false, message: threadResult.error.message });
    } else {
      setThreads(threadRows);
    }
    if (mailboxEventResult.error) {
      setFeedback({ success: false, message: `Could not load inbox folder and deletion state: ${mailboxEventResult.error.message}` });
    } else {
      const folderByThread: Record<string, string> = {};
      const deletedIds = new Set<string>();
      for (const event of mailboxEventResult.data ?? []) {
        if (event.event_type === "user_deleted_thread") {
          deletedIds.add(event.thread_id);
        } else if (event.event_type === "imap_folder" && !folderByThread[event.thread_id]) {
          try {
            const detail = JSON.parse(event.detail ?? "{}") as { folder?: unknown };
            if (typeof detail.folder === "string" && detail.folder.trim()) {
              folderByThread[event.thread_id] = detail.folder;
              foldersByPath.set(detail.folder, { path: detail.folder, specialUse: null });
            }
          } catch {
            setFeedback({ success: false, message: "An inbox folder record could not be read. Refresh after checking the inbox sync configuration." });
          }
        }
      }
      setThreadFolders(folderByThread);
      setDeletedThreadIds(deletedIds);
    }
    setMailboxFolders((current) => {
      const merged = new Map(current.map((folder) => [folder.path, folder]));
      foldersByPath.forEach((folder, path) => {
        const existing = merged.get(path);
        merged.set(path, existing?.specialUse && !folder.specialUse ? { ...folder, specialUse: existing.specialUse } : folder);
      });
      return [...merged.values()];
    });
    setDeliveryAttempts((attemptsResult.data as DeliveryAttempt[]) ?? []);
    setDeliveryMetrics({ sent: sentCount.count ?? 0, failed: failedCount.count ?? 0, throttled: throttledCount.count ?? 0, bounces: bounceCount.count ?? 0 });
    const latestBounces = (bounceResult.data as BounceEntry[]) ?? [];
    setBounceEntries(latestBounces);
    const failureEmails = [...new Set([
      ...((attemptsResult.data as DeliveryAttempt[] | null) ?? [])
        .filter((attempt) => attempt.outcome === "failed")
        .map((attempt) => attempt.recipient.toLowerCase()),
      ...latestBounces.map((entry) => entry.recipient.toLowerCase()),
    ])];
    if (failureEmails.length > 0) {
      const { data: contacts, error: contactsError } = await supabase.from("email_contacts")
        .select("email,suppressed_at")
        .in("email", failureEmails)
        .not("suppressed_at", "is", null);
      if (contactsError) {
        setSuppressedRecipients(new Set());
        setFeedback({ success: false, message: `Could not load failed-recipient suppression status: ${contactsError.message}` });
      } else {
        setSuppressedRecipients(new Set((contacts ?? []).map((contact) => contact.email.toLowerCase())));
      }
    } else {
      setSuppressedRecipients(new Set());
    }
    if (showLoading) setLoading(false);
  }, []);

  useEffect(() => {
    if (!session?.user.id) {
      setMessageOrganizations({});
      setSavedReminders([]);
      setOrganizationMetadataReady(true);
      return;
    }
    setOrganizationMetadataReady(false);
    try {
      setMessageOrganizations(readMessageOrganizations(session.user.id));
    } catch (error) {
      setMessageOrganizations({});
      setFeedback({
        success: false,
        message: error instanceof Error ? `Could not load this browser's saved content categories and tags: ${error.message}` : "Could not load saved content categories and tags.",
      });
    } finally {
      setOrganizationMetadataReady(true);
    }
    try {
      setSavedReminders(readSavedReminders(session.user.id));
    } catch (error) {
      setSavedReminders([]);
      setFeedback({
        success: false,
        message: error instanceof Error ? `Could not load saved Reminder Inbox drafts: ${error.message}` : "Could not load saved Reminder Inbox drafts.",
      });
    }
  }, [session?.user.id]);

  useEffect(() => {
    if (!session?.user.id) return;
    try {
      localStorage.setItem(reminderStorageKey(session.user.id), JSON.stringify(savedReminders));
    } catch (error) {
      setFeedback({
        success: false,
        message: error instanceof Error ? `Could not persist Reminder Inbox drafts: ${error.message}` : "Could not persist Reminder Inbox drafts.",
      });
    }
  }, [savedReminders, session?.user.id]);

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
    setThreadEvents(((eventsResult.data as EmailMessageEvent[]) ?? []).filter((event) =>
      !["imap_folder", "imap_sync_cursor", "user_deleted_thread"].includes(event.event_type)
    ));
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

  const deleteConversation = async (thread: EmailMessageThread) => {
    if (!window.confirm(`Delete the conversation with ${thread.recipient_email}?`)) return;
    const { data, error } = await supabase.functions.invoke<{ success?: boolean; error?: string }>("email-imap-sync", {
      body: { action: "delete_thread", thread_id: thread.id },
    });
    if (error || !data?.success) {
      setFeedback({ success: false, message: error?.message ?? data?.error ?? "Could not delete this conversation." });
      return;
    }
    setDeletedThreadIds((current) => new Set([...current, thread.id]));
    setThreads((current) => current.filter((item) => item.id !== thread.id));
    setSelectedThreadId(null);
    setThreadReplies([]);
    setThreadEvents([]);
    setFeedback({ success: true, message: "Conversation deleted from the inbox." });
  };

  const deleteMailboxMessage = async (message: ImapMessage) => {
    if (!window.confirm(`Delete "${message.subject || "Untitled message"}" from ${message.folder_path}?`)) return;
    const { data, error } = await supabase.functions.invoke<{ success?: boolean; error?: string }>("email-imap-sync", {
      body: { action: "delete_message", message_id: message.id },
    });
    if (error || !data?.success) {
      setFeedback({ success: false, message: error?.message ?? data?.error ?? "Could not delete this inbox message." });
      return;
    }
    setMailboxMessages((current) => current.filter((item) => item.id !== message.id));
    setSelectedMailboxMessageId(null);
    setFeedback({ success: true, message: "Inbox message deleted." });
  };

  const loadOlderMailboxMessages = async () => {
    setLoadingOlderMailboxMessages(true);
    const offset = mailboxMessages.length;
    const { data, error } = await supabase.from("email_imap_messages")
      .select("id,smtp_config_id,thread_id,folder_path,sender_email,recipient_email,subject,body_text,received_at")
      .is("deleted_at", null)
      .order("received_at", { ascending: false })
      .order("id", { ascending: true })
      .range(offset, offset + IMAP_MAILBOX_PAGE_SIZE - 1);
    setLoadingOlderMailboxMessages(false);
    if (error) {
      setFeedback({ success: false, message: `Could not load older inbox messages: ${error.message}` });
      return;
    }
    const rows = (data as ImapMessage[]) ?? [];
    setMailboxMessages((current) => {
      const merged = new Map(current.map((message) => [message.id, message]));
      rows.forEach((message) => merged.set(message.id, message));
      return [...merged.values()].sort((left, right) => right.received_at.localeCompare(left.received_at));
    });
    setMailboxHasMore(rows.length === IMAP_MAILBOX_PAGE_SIZE);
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

  const saveBatchToContactList = async () => {
    if (!session?.user.id) {
      setFeedback({ success: false, message: "Sign in before saving this batch to a contact list." });
      return;
    }
    const emails = [...new Set(batchRecipients.map((email) => email.trim().toLowerCase())
      .filter((email) => email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)))];
    if (emails.length === 0) {
      setFeedback({ success: false, message: "This batch does not contain any valid email addresses to save." });
      return;
    }

    setBusy(true);
    setFeedback(null);
    try {
      let linkCacheWarning = "";
      let targetListId = batchListTarget;
      let targetList = lists.find((item) => item.id === targetListId);
      if (batchListTarget === "__new__") {
        if (!newBatchListName.trim()) throw new Error("Enter a name for the new contact list.");
        const { data, error } = await supabase.from("email_lists")
          .insert({ user_id: session.user.id, name: newBatchListName.trim(), description: "General" })
          .select("id,name")
          .single();
        if (error) throw new Error(`Could not create the contact list: ${error.message}`);
        targetListId = data.id;
        targetList = { id: data.id, name: data.name };
        setLists((current) => [...current, targetList!].sort((left, right) => left.name.localeCompare(right.name)));
      }
      if (!targetListId || !targetList) throw new Error("Choose a saved contact list or create a new one.");

      const now = new Date().toISOString();
      const contactIds: string[] = [];
      for (let offset = 0; offset < emails.length; offset += 200) {
        const emailPage = emails.slice(offset, offset + 200);
        const { error: contactError } = await supabase.from("email_contacts").upsert(
          emailPage.map((email) => ({
            user_id: session.user.id,
            email,
            domain: email.slice(email.lastIndexOf("@") + 1),
            first_seen_at: now,
            last_seen_at: now,
            source_run_id: batchSourceRunId,
          })),
          { onConflict: "user_id,email", ignoreDuplicates: true },
        );
        if (contactError) throw new Error(`Could not save batch contacts: ${contactError.message}`);
        const { data, error } = await supabase.from("email_contacts")
          .select("id,email")
          .eq("user_id", session.user.id)
          .in("email", emailPage);
        if (error) throw new Error(`Could not load saved batch contacts: ${error.message}`);
        contactIds.push(...((data ?? []).map((contact) => contact.id)));
      }
      if (contactIds.length !== emails.length) throw new Error("Some batch contacts could not be loaded after saving.");

      for (let offset = 0; offset < contactIds.length; offset += 500) {
        const { error } = await supabase.from("email_list_contacts").upsert(
          contactIds.slice(offset, offset + 500).map((contact_id) => ({
            user_id: session.user.id,
            list_id: targetListId,
            contact_id,
          })),
          { onConflict: "list_id,contact_id", ignoreDuplicates: true },
        );
        if (error) throw new Error(`Contacts were saved, but could not be added to the list: ${error.message}`);
      }

      const sourceRunId = batchSourceRunId ?? initialBatch?.runId ?? "";
      if (sourceRunId) {
        try {
          const key = batchListAssignmentsStorageKey(session.user.id);
          const stored: unknown = JSON.parse(localStorage.getItem(key) ?? "{}");
          const assignments = stored && typeof stored === "object" && !Array.isArray(stored)
            ? stored as Record<string, unknown>
            : {};
          localStorage.setItem(key, JSON.stringify({ ...assignments, [sourceRunId]: targetListId }));
        } catch (error) {
          linkCacheWarning = error instanceof Error
            ? ` The contacts were saved, but the batch-to-list link could not be cached: ${error.message}`
            : " The contacts were saved, but the batch-to-list link could not be cached.";
        }
      }

      setBatchRecipientListId(targetListId);
      setListId(targetListId);
      setAudience("list");
      setIsReminder(false);
      setBatchSaveOpen(false);
      setPreviewCount(emails.length);
      setModalOpen(true);
      setFeedback({
        success: !linkCacheWarning,
        message: `Saved ${emails.length.toLocaleString()} email addresses to ${targetList.name}.${linkCacheWarning}`,
      });
    } catch (error) {
      setFeedback({ success: false, message: error instanceof Error ? error.message : "Could not save this batch to a contact list." });
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!initialBatch || loading || !organizationMetadataReady || handledBatchId.current === initialBatch.runId) return;
    handledBatchId.current = initialBatch.runId;
    setBatchRecipients(initialBatch.emails);
    setBatchSourceRunId(initialBatch.sourceRunId === undefined ? initialBatch.runId : initialBatch.sourceRunId);
    setBatchRecipientMode(initialBatch.recipientMode ?? "scraped");
    setBatchLabel(initialBatch.batchLabel);
    const linkedListId = lists.some((item) => item.id === initialBatch.recipientListId)
      ? initialBatch.recipientListId!
      : "";
    setBatchRecipientListId(linkedListId);
    setBatchListTarget(linkedListId || lists[0]?.id || "__new__");
    setNewBatchListName("");
    setAudience(linkedListId ? "list" : "batch");
    setListId(linkedListId);
    setSendTiming("now");
    setScheduledAt(localDateTimeValue(new Date(Date.now() + 5 * 60_000)));
    setPreviewCount(initialBatch.emails.length);
    setMessageId(firstTemplateMessageId(messages, messageOrganizations));
    setFeedback(null);
    setBatchSaveOpen(!linkedListId);
    setModalOpen(Boolean(linkedListId));
    setBusy(true);
    void fetchBatchRecipients(initialBatch.emails, initialBatch.recipientMode === "verified")
      .then((recipients) => setPreviewCount(recipients.length))
      .catch((error: unknown) => setFeedback({
        success: false,
        message: error instanceof Error ? error.message : "Could not load eligible recipients for this batch.",
      }))
      .finally(() => setBusy(false));
    onBatchConsumed?.();
  }, [initialBatch, lists, loading, messageOrganizations, messages, onBatchConsumed, organizationMetadataReady]);

  useEffect(() => {
    if (!initialReminder || loading || handledReminderId.current === initialReminder.runId) return;
    handledReminderId.current = initialReminder.runId;
    setIsReminder(true);
    setReminderRecipients(initialReminder.emails);
    setReminderLabel(initialReminder.batchLabel);
    setReminderSubject(initialReminder.reminderSubject?.trim() || `Reminder: ${initialReminder.batchLabel}`);
    setReminderBody(initialReminder.reminderBody ?? "");
    setAudience("reminder");
    setSendTiming("now");
    setScheduledAt(localDateTimeValue(new Date(Date.now() + 5 * 60_000)));
    setBatchSourceRunId(initialReminder.sourceRunId === undefined ? initialReminder.runId : initialReminder.sourceRunId);
    setMessageId("");
    setPreviewCount(null);
    setFeedback(null);
    setModalOpen(true);
    setBusy(true);
    void fetchReminderRecipients(initialReminder.emails)
       .then((recipients) => setPreviewCount(recipients.length))
       .catch((error: unknown) => setFeedback({
         success: false,
         message: error instanceof Error ? error.message : "Could not load eligible reminder recipients.",
       }))
       .finally(() => setBusy(false));
    onReminderConsumed?.();
  }, [initialReminder, loading, onReminderConsumed]);

  const saveTemplate = async () => {
    setFeedback(null);
    if (!subject.trim() || !body.trim()) {
      setFeedback({ success: false, message: "Add a name and content first." });
      return;
    }
    setBusy(true);
    const payload = {
      subject: subject.trim(),
      body: body.trim(),
      format: contentKind === "snippet" ? "text" : format,
      updated_at: new Date().toISOString(),
    };
    let savedMessageId = editing?.id ?? "";
    if (editing) {
      const { error } = await supabase.from("email_messages").update(payload).eq("id", editing.id);
      if (error) {
        setBusy(false);
        setFeedback({ success: false, message: error.message });
        return;
      }
    } else {
      const { data, error } = await supabase.from("email_messages").insert(payload).select("id").single();
      if (error) {
        setBusy(false);
        setFeedback({ success: false, message: error.message });
        return;
      }
      savedMessageId = data.id;
    }
    const organization: MessageOrganization = {
      kind: contentKind,
      category: category.trim() || "Uncategorized",
      tags: [...new Set(tagInput.split(",").map((tag) => tag.trim()).filter(Boolean))],
    };
    const nextOrganizations = { ...messageOrganizations, [savedMessageId]: organization };
    try {
      if (!session?.user.id) throw new Error("Your session is unavailable.");
      localStorage.setItem(messageOrganizationKey(session.user.id), JSON.stringify(nextOrganizations));
      setMessageOrganizations(nextOrganizations);
    } catch (error) {
      setFeedback({
        success: false,
        message: error instanceof Error
          ? `Saved successfully, but this browser could not save the category and tags: ${error.message}`
          : "Saved successfully, but this browser could not save the category and tags.",
      });
    }
    setBusy(false);
    setEditing(null);
    setEditorOpen(false);
    setSubject("");
    setBody("");
    setFormat("text");
    setCategory("");
    setTagInput("");
    await loadData();
  };

  const startContentEditor = (kind: LibraryKind) => {
    setEditing(null);
    setContentKind(kind);
    setSubject("");
    setBody("");
    setFormat("text");
    setCategory("");
    setTagInput("");
    setEditorOpen(true);
    setSection(kind === "snippet" ? "saved" : "templates");
  };

  const editTemplate = (message: EmailMessage) => {
    const organization = messageOrganizations[message.id] ?? defaultMessageOrganization();
    setEditing(message);
    setContentKind(organization.kind);
    setSubject(message.subject);
    setBody(message.body);
    setFormat(message.format ?? "text");
    setCategory(organization.category === "Uncategorized" ? "" : organization.category);
    setTagInput(organization.tags.join(", "));
    setEditorOpen(true);
    setSection(organization.kind === "snippet" ? "saved" : "templates");
  };

  const cancelEdit = () => {
    setEditing(null);
    setEditorOpen(false);
    setSubject("");
    setBody("");
    setFormat("text");
    setCategory("");
    setTagInput("");
  };

  const deleteTemplate = async (id: string) => {
    const { error } = await supabase.from("email_messages").delete().eq("id", id);
    if (error) {
      setFeedback({ success: false, message: error.message });
      return;
    }
    if (session?.user.id) {
      const nextOrganizations = { ...messageOrganizations };
      delete nextOrganizations[id];
      try {
        localStorage.setItem(messageOrganizationKey(session.user.id), JSON.stringify(nextOrganizations));
        setMessageOrganizations(nextOrganizations);
      } catch (storageError) {
        setFeedback({
          success: false,
          message: storageError instanceof Error ? `Deleted successfully, but category metadata could not be updated: ${storageError.message}` : "Deleted successfully, but category metadata could not be updated.",
        });
      }
    }
    await loadData();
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

  const suppressRecipient = async (recipient: string) => {
    if (!session?.user.id) {
      setFeedback({ success: false, message: "Your session is unavailable; the contact was not suppressed." });
      return;
    }
    const email = recipient.trim().toLowerCase();
    const now = new Date().toISOString();
    const { data, error } = await supabase.from("email_contacts")
      .update({ suppressed_at: now, updated_at: now })
      .eq("user_id", session.user.id)
      .eq("email", email)
      .is("suppressed_at", null)
      .select("email");
    if (error) {
      setFeedback({ success: false, message: `Could not suppress ${email}: ${error.message}` });
      return;
    }
    if (!data?.length) {
      setFeedback({ success: false, message: `No active saved contact matched ${email}.` });
      return;
    }
    setSuppressedRecipients((current) => new Set([...current, email]));
    setFeedback({ success: true, message: `${email} is suppressed from future sends using saved contacts.` });
  };

  const insertSnippetIntoTemplate = (message: EmailMessage) => {
    const organization = messageOrganizations[message.id] ?? defaultMessageOrganization();
    setEditing(null);
    setContentKind("template");
    setSubject(message.subject);
    setBody(message.body);
    setFormat("text");
    setCategory(organization.category);
    setTagInput(organization.tags.join(", "));
    setEditorOpen(true);
    setSection("templates");
  };

  const getRecipients = async () => {
    const pageSize = 1000;
    const rows: Array<{ email: string }> = [];
    if (audience === "reminder") {
      rows.push(...(await fetchReminderRecipients(reminderRecipients)).map((email) => ({ email })));
    } else if (audience === "batch") {
      return fetchBatchRecipients(batchRecipients, batchRecipientMode === "verified");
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
        let query = supabase.from("email_contacts")
          .select("id,email")
          .in("id", contactIds.slice(offset, offset + 200))
          .is("suppressed_at", null);
        if (!isReminder) query = query.is("last_sent_at", null);
        else query = query.is("replied_at", null);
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
    setSelectedReminderId("");
    setSendTiming("now");
    setScheduledAt(localDateTimeValue(new Date(Date.now() + 5 * 60_000)));
    setReminderRecipients([]);
    setReminderLabel("");
    setReminderSubject("");
    setReminderBody("");
    setMessageId(id ?? firstTemplateMessageId(messages, messageOrganizations));
    setAudience("list");
    setListId("");
    setPreviewCount(null);
    setFeedback(null);
    setModalOpen(true);
  };

  const startReminderDraft = (campaignLabel = "") => {
    setIsReminder(true);
    setSelectedReminderId("");
    setReminderRecipients([]);
    setReminderLabel(campaignLabel);
    setReminderSubject(campaignLabel ? `Reminder: ${campaignLabel}` : "");
    setReminderBody("");
    setAudience("list");
    setListId("");
    setConfig(smtpAccounts.find((account) => account.is_active) ?? smtpAccounts[0] ?? null);
    setSendTiming("now");
    setScheduledAt(localDateTimeValue(new Date(Date.now() + 5 * 60_000)));
    setPreviewCount(null);
    setFeedback(null);
    setSection("reminders");
    setModalOpen(true);
  };

  const openSavedReminder = (reminder: SavedReminder) => {
    setIsReminder(true);
    setSelectedReminderId(reminder.id);
    setReminderRecipients([]);
    setReminderLabel(reminder.campaignLabel);
    setReminderSubject(reminder.subject);
    setReminderBody(reminder.body);
    setAudience("list");
    setListId(reminder.listId);
    const account = smtpAccounts.find((item) => item.id === reminder.smtpConfigId);
    setConfig(account ? { id: account.id, from_email: account.from_email, imap_host: account.imap_host } : null);
    setSendTiming("now");
    setScheduledAt(localDateTimeValue(new Date(Date.now() + 5 * 60_000)));
    setPreviewCount(null);
    setFeedback(null);
    setModalOpen(true);
  };

  const persistReminderDraft = async (): Promise<string> => {
    if (!session?.user.id || !reminderSubject.trim() || !reminderBody.trim() || !listId || !config?.id) {
      throw new Error("Choose an email list and SMTP account, then add a reminder subject and message.");
    }
    const payload = {
      subject: reminderSubject.trim(),
      body: reminderBody.trim(),
      format: "text",
      updated_at: new Date().toISOString(),
    };
    let savedMessageId = selectedReminderId;
    if (savedMessageId) {
      const { data, error } = await supabase.from("email_messages").update(payload)
        .eq("id", savedMessageId)
        .eq("user_id", session.user.id)
        .select("id")
        .maybeSingle();
      if (error || !data) throw new Error(error?.message ?? "The saved reminder no longer exists. Create a new draft.");
    } else {
      const { data, error } = await supabase.from("email_messages").insert({
        user_id: session.user.id,
        ...payload,
        recipient_type: "reminder",
      }).select("id").single();
      if (error || !data) throw new Error(error?.message ?? "Could not save this reminder.");
      savedMessageId = data.id;
    }
    const savedReminder: SavedReminder = {
      id: savedMessageId,
      messageId: savedMessageId,
      subject: reminderSubject.trim(),
      body: reminderBody.trim(),
      listId,
      listName: lists.find((item) => item.id === listId)?.name ?? "Saved list",
      smtpConfigId: config.id,
      smtpLabel: smtpAccounts.find((item) => item.id === config.id)?.from_email ?? config.from_email,
      campaignLabel: reminderLabel,
      updatedAt: new Date().toISOString(),
    };
    setSavedReminders((current) => [savedReminder, ...current.filter((reminder) => reminder.id !== savedMessageId)]);
    setSelectedReminderId(savedMessageId);
    await loadData(false);
    return savedMessageId;
  };

  const saveReminderDraft = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      await persistReminderDraft();
      setFeedback({ success: true, message: "Reminder saved to the Reminder Inbox." });
    } catch (error) {
      setFeedback({ success: false, message: error instanceof Error ? error.message : "Could not save this reminder." });
    } finally {
      setBusy(false);
    }
  };

  const openReminder = (item: CampaignQueueItem) => {
    const originalMessage = messages.find((message) => message.id === item.message_id);
    setLoadingReminderId(item.id);
    startReminderDraft(originalMessage?.subject ?? "previous campaign");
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
        if (audience === "list") {
          dispatchMessageId = await persistReminderDraft();
        } else {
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
      }
      const result = await sendEmailsNow(session.access_token, dispatchMessageId, recipients, activeConfigId, {
        sourceBatchId: audience === "batch" && batchRecipientMode === "scraped" ? batchSourceRunId : null,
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

  const syncConfiguredAccounts = useCallback(async (manual: boolean): Promise<boolean> => {
    if (!session?.user.id || syncInProgressRef.current) return true;
    const accounts = smtpAccounts.filter((account) => account.imap_host?.trim());
    if (!accounts.length) return true;
    syncInProgressRef.current = true;
    setSyncingReplies(true);
    if (manual) setFeedback(null);
    let messagesChecked = 0;
    const failures: string[] = [];
    const discoveredFolders = new Map<string, ImapFolder>();
    try {
      for (const account of accounts) {
        const { data, error } = await supabase.functions.invoke<{
          success?: boolean;
          messages_checked?: number;
          folders?: ImapFolder[];
          errors?: string[];
          error?: string;
        }>("email-imap-sync", { body: { action: "sync_account", config_id: account.id } });
        if (error || !data?.success) {
          failures.push(`${account.from_email}: ${error?.message ?? data?.errors?.join("; ") ?? data?.error ?? "Could not sync this inbox."}`);
          continue;
        }
        messagesChecked += data.messages_checked ?? 0;
        for (const folder of data.folders ?? []) discoveredFolders.set(folder.path, folder);
      }
      setMailboxFolders((current) => {
        const merged = new Map(current.map((folder) => [folder.path, folder]));
        discoveredFolders.forEach((folder, path) => {
          const existing = merged.get(path);
          merged.set(path, existing?.specialUse && !folder.specialUse ? { ...folder, specialUse: existing.specialUse } : folder);
        });
        const next = [...merged.values()];
        return next.length === current.length && next.every((folder, index) =>
          folder.path === current[index]?.path && folder.specialUse === current[index]?.specialUse
        ) ? current : next;
      });
      if (failures.length) {
        const message = `${manual ? "Inbox sync failed" : "Background inbox sync is retrying"}: ${failures.join(" · ")}`;
        if (manual || lastBackgroundSyncErrorRef.current !== message) {
          setFeedback({ success: false, message });
        }
        lastBackgroundSyncErrorRef.current = message;
        return false;
      }
      lastBackgroundSyncErrorRef.current = "";
      if (manual) setFeedback({ success: true, message: `Inbox checked; ${messagesChecked.toLocaleString()} new messages processed.` });
      else setFeedback((current) => current?.message.startsWith("Background inbox sync is retrying") ? null : current);
      if (messagesChecked > 0) {
        await Promise.all([
          loadData(false),
          selectedThreadId ? loadThreadReplies(selectedThreadId) : Promise.resolve(),
        ]);
      }
      return true;
    } catch (error) {
      const detail = error instanceof Error ? error.message : "An unexpected inbox sync error occurred.";
      const message = `${manual ? "Inbox sync failed" : "Background inbox sync is retrying"}: ${detail}`;
      setFeedback({ success: false, message });
      lastBackgroundSyncErrorRef.current = message;
      return false;
    } finally {
      syncInProgressRef.current = false;
      setSyncingReplies(false);
    }
  }, [loadData, loadThreadReplies, selectedThreadId, session?.user.id, smtpAccounts]);

  const syncRepliesNow = () => syncConfiguredAccounts(true);
  useEffect(() => {
    const receiveBackgroundSync = (event: Event) => {
      const detail = (event as CustomEvent<{
        success: boolean;
        messagesChecked: number;
        folders: ImapFolder[];
        errors: string[];
      }>).detail;
      setMailboxFolders((current) => {
        const merged = new Map(current.map((folder) => [folder.path, folder]));
        detail.folders.forEach((folder) => {
          const existing = merged.get(folder.path);
          merged.set(folder.path, existing?.specialUse && !folder.specialUse ? { ...folder, specialUse: existing.specialUse } : folder);
        });
        const next = [...merged.values()];
        return next.length === current.length && next.every((folder, index) =>
          folder.path === current[index]?.path && folder.specialUse === current[index]?.specialUse
        ) ? current : next;
      });
      if (!detail.success) {
        const message = `Background inbox sync is retrying: ${detail.errors.join(" · ")}`;
        if (lastBackgroundSyncErrorRef.current !== message) setFeedback({ success: false, message });
        lastBackgroundSyncErrorRef.current = message;
        return;
      }
      lastBackgroundSyncErrorRef.current = "";
      setFeedback((current) => current?.message.startsWith("Background inbox sync is retrying") ? null : current);
      if (detail.messagesChecked > 0) {
        void Promise.all([
          loadData(false),
          selectedThreadId ? loadThreadReplies(selectedThreadId) : Promise.resolve(),
        ]);
      }
    };
    window.addEventListener("netvantage-imap-sync", receiveBackgroundSync);
    return () => {
      window.removeEventListener("netvantage-imap-sync", receiveBackgroundSync);
    };
  }, [loadData, loadThreadReplies, selectedThreadId]);

  const templateMessages = messages.filter((message) =>
    message.recipient_type !== "reminder" &&
    (messageOrganizations[message.id] ?? defaultMessageOrganization()).kind === "template");
  const selectedMessage = templateMessages.find((message) => message.id === messageId);
  const failureRecords = buildFailureRecords(deliveryAttempts, bounceEntries);
  const contentKindForSection: LibraryKind = section === "saved" ? "snippet" : "template";
  const organizationFor = (message: EmailMessage) => messageOrganizations[message.id] ?? defaultMessageOrganization();
  const attemptsForThread = (thread: EmailMessageThread) => {
    if (!thread.message_id) return [];
    return deliveryAttempts.filter((attempt) =>
      attempt.message_id === thread.message_id &&
      (!thread.campaign_queue_id || attempt.campaign_queue_id === thread.campaign_queue_id) &&
      attempt.recipient.toLowerCase() === thread.recipient_email.toLowerCase());
  };
  const latestAttemptForThread = (thread: EmailMessageThread) => attemptsForThread(thread)[0];
  const moduleCategories = [...new Set(messages
    .filter((message) => organizationFor(message).kind === contentKindForSection)
    .map((message) => organizationFor(message).category))]
    .sort((left, right) => left.localeCompare(right));
  const moduleMessages = messages.filter((message) => {
    if (message.recipient_type === "reminder") return false;
    const organization = organizationFor(message);
    if (organization.kind !== contentKindForSection) return false;
    if (contentCategoryFilter !== "all" && organization.category !== contentCategoryFilter) return false;
    const query = contentSearch.trim().toLowerCase();
    return !query || [message.subject, message.body, organization.category, ...organization.tags]
      .some((value) => value.toLowerCase().includes(query));
  });
  const folderLabel = (folder: ImapFolder) => {
    const path = folder.path.toLowerCase();
    const usage = folder.specialUse?.toLowerCase() ?? "";
    if (path === "inbox" || usage.includes("inbox")) return "Main Inbox";
    if (path.includes("spam") || path.includes("junk") || usage.includes("junk")) return "Spam / Junk";
    return folder.path;
  };
  const visibleFolders = [...new Map(mailboxFolders.map((folder) => [folder.path, folder])).values()];
  const visibleThreads = threads.filter((thread) =>
    !deletedThreadIds.has(thread.id) &&
    (selectedMailboxFolder === "all" || (threadFolders[thread.id] ?? "INBOX") === selectedMailboxFolder)
  );
  const visibleMailboxMessages = mailboxMessages.filter((message) =>
    selectedMailboxFolder === "all" || message.folder_path === selectedMailboxFolder
  );

  return (
    <div className="message-manager w-full min-w-0 space-y-6 px-4 py-8 sm:px-6 lg:px-8">
      <header className="rounded-2xl border border-neutral-200 bg-white p-4 shadow-sm sm:p-6">
        <div>
          <p className="mb-2 text-xs uppercase tracking-wider text-neutral-500">Communications</p>
          <h1 className="mb-2 text-3xl font-bold">Messages</h1>
          <p className="text-neutral-600">Manage conversations, delivery health, reusable content, and email templates.</p>
        </div>
      </header>

      <section aria-label="Delivery dashboard" className="message-card rounded-2xl border border-neutral-200 bg-white p-4 shadow-sm sm:p-6">
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <div><p className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-primary-700"><BarChart3 size={14} />Delivery Dashboard</p><h2 className="mt-1 text-lg font-semibold">Campaign health at a glance</h2></div>
          <button onClick={() => openDispatch()} className="inline-flex items-center gap-2 rounded-xl bg-primary-600 px-5 py-3 text-sm font-semibold text-white shadow-md transition hover:bg-primary-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-600"><Send size={17} />Send Message</button>
        </div>
        <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
          {[
            ["Sent", deliveryMetrics.sent, "text-green-700"],
            ["Failed", deliveryMetrics.failed, "text-red-700"],
            ["Bounce entries", deliveryMetrics.bounces, "text-neutral-800"],
            ["Provider throttles", deliveryMetrics.throttled, "text-amber-700"],
          ].map(([label, count, color]) => <div key={label} className="rounded-xl border border-neutral-200 bg-neutral-50 p-4">
            <p className="text-xs text-neutral-500">{label}</p><p className={`mt-2 text-2xl font-semibold ${color}`}>{Number(count).toLocaleString()}</p>
            {label === "Provider throttles" && <button type="button" aria-expanded={showThrottleDetails} onClick={() => setShowThrottleDetails((open) => !open)} className="mt-1 text-left text-xs font-medium text-primary-700 hover:underline">{showThrottleDetails ? "Hide provider limits" : "View active provider limits"}</button>}
          </div>)}
        </div>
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

      {feedback && !modalOpen && <p role={feedback.success ? "status" : "alert"} className={`rounded-xl border p-4 text-sm shadow-sm ${feedback.success ? "border-green-300 bg-green-50 text-green-800" : "border-red-300 bg-red-50 text-red-700"}`}>{feedback.message}</p>}
      <nav aria-label="Message sections" className="flex flex-wrap gap-1.5 rounded-xl border border-neutral-200 bg-white p-2 shadow-sm">
        {([
          ["conversations", "Conversations", <MessageSquare size={16} />],
          ["reminders", "Reminder Inbox", <Inbox size={16} />],
          ["bounces", "Bounces & Failures", <AlertCircle size={16} />],
          ["saved", "Saved Content", <Inbox size={16} />],
          ["templates", "Templates", <FileText size={16} />],
        ] as const).map(([target, label, icon]) => <button
          key={target}
          onClick={() => setSection(target)}
          aria-current={section === target ? "page" : undefined}
          className={`message-section-tab inline-flex items-center gap-2 rounded-lg px-4 py-2.5 text-sm font-medium transition-colors ${section === target ? "is-active bg-primary-50 text-primary-700 shadow-sm" : "text-neutral-500 hover:bg-neutral-50 hover:text-neutral-800"}`}
        >{icon}{label}</button>)}
      </nav>
      <div className="grid min-w-0 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
        <section className="min-w-0 space-y-6">
          {(section === "templates" || section === "saved") && editorOpen && (
          <div className="message-card rounded-2xl border border-neutral-200 bg-white p-6 shadow-sm">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3"><h2 className="flex items-center gap-2 font-semibold"><FileText size={17} />{editing ? `Edit ${contentKind === "snippet" ? "saved content" : "template"}` : `New ${contentKind === "snippet" ? "saved content" : "template"}`}</h2>{contentKind === "template" && <div className="inline-flex rounded-lg bg-neutral-100 p-1" role="group" aria-label="Message format">
              <button onClick={() => setFormat("text")} aria-pressed={format === "text"} className={`rounded-md px-3 py-1.5 text-xs font-medium ${format === "text" ? "bg-white text-primary-700 shadow-sm" : "text-neutral-500"}`}>Plain text</button>
              <button onClick={() => setFormat("html")} aria-pressed={format === "html"} className={`rounded-md px-3 py-1.5 text-xs font-medium ${format === "html" ? "bg-white text-primary-700 shadow-sm" : "text-neutral-500"}`}>HTML</button>
            </div>}{editing && <button onClick={cancelEdit} title="Cancel editing" aria-label="Cancel editing"><X size={17} /></button>}</div>
            <div className="space-y-3">
              <label className="block text-sm font-medium">{contentKind === "snippet" ? "Content name" : "Template name"}<input value={subject} onChange={(event) => setSubject(event.target.value)} className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2.5 text-sm" /></label>
              <label className="block text-sm font-medium">Category<input value={category} onChange={(event) => setCategory(event.target.value)} placeholder="e.g. Follow-up, Introduction, Product update" className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2.5 text-sm" /></label>
              <label className="block text-sm font-medium">Tags<input value={tagInput} onChange={(event) => setTagInput(event.target.value)} placeholder="Comma-separated tags" className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2.5 text-sm" /></label>
              <label className="block text-sm font-medium">{contentKind === "snippet" ? "Reusable content" : format === "html" ? "HTML code" : "Message body"}<textarea name={format === "html" && contentKind === "template" ? "htmlCode" : "messageBody"} aria-label={format === "html" && contentKind === "template" ? "HTML code" : contentKind === "snippet" ? "Reusable content" : "Message body"} spellCheck={format !== "html" || contentKind === "snippet"} placeholder={format === "html" && contentKind === "template" ? "<!doctype html>\n<html>\n  <body>\n    <p>Your message</p>\n  </body>\n</html>" : contentKind === "snippet" ? "Write reusable text content" : "Write your message"} rows={format === "html" && contentKind === "template" ? 14 : 7} value={body} onChange={(event) => setBody(event.target.value)} className={`mt-1.5 w-full resize-y rounded-lg border border-neutral-200 px-3 py-2.5 text-sm ${format === "html" && contentKind === "template" ? "font-mono" : ""}`} /></label>
              <button onClick={() => void saveTemplate()} disabled={busy} className="inline-flex items-center gap-2 rounded-lg bg-primary-600 px-4 py-2.5 text-sm font-medium text-white disabled:opacity-50">{busy ? <Loader2 className="animate-spin" size={16} /> : editing ? <Check size={16} /> : <Plus size={16} />}{editing ? "Save changes" : `Save ${contentKind === "snippet" ? "content" : "template"}`}</button>
            </div>
          </div>
          )}

          {section === "saved" && (
          <div className="message-card overflow-hidden rounded-2xl border border-neutral-200 bg-white shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-200 p-5"><div><h2 className="font-semibold">Saved Content</h2><p className="mt-1 text-xs text-neutral-500">Reusable copy snippets organized by category and tags.</p></div><div className="flex items-center gap-2"><button onClick={() => void loadData()} title="Refresh saved content" aria-label="Refresh saved content" className="rounded p-2 hover:bg-neutral-100"><RefreshCw size={16} /></button><button onClick={() => startContentEditor("snippet")} className="inline-flex items-center gap-2 rounded-lg bg-primary-600 px-3 py-2 text-sm font-medium text-white"><Plus size={15} />New content</button></div></div>
            <div className="flex flex-wrap gap-3 border-b border-neutral-200 p-4">
              <input value={contentSearch} onChange={(event) => setContentSearch(event.target.value)} placeholder="Search saved content, categories, and tags" aria-label="Search saved content" className="min-w-52 flex-1 rounded-lg border border-neutral-200 px-3 py-2 text-sm" />
              <select value={contentCategoryFilter} onChange={(event) => setContentCategoryFilter(event.target.value)} aria-label="Filter saved content by category" className="rounded-lg border border-neutral-200 bg-white px-3 py-2 text-sm"><option value="all">All categories</option>{moduleCategories.map((value) => <option key={value} value={value}>{value}</option>)}</select>
            </div>
            <p className="border-b border-neutral-100 px-5 py-3 text-xs text-neutral-500">Category and tag organization is saved in this browser; message content remains in your existing account library.</p>
            {loading ? <div className="p-8 text-center text-neutral-500"><Loader2 className="mx-auto mb-2 animate-spin" size={20} />Loading saved content</div> : moduleMessages.length === 0 ? <p className="p-8 text-sm text-neutral-500">{messages.length ? "No saved content matches this filter yet." : "Save reusable content to build your library."}</p> : <div className="divide-y divide-neutral-100">
              {moduleMessages.map((message) => {
                const organization = organizationFor(message);
                return <article key={message.id} className="p-5">
                  <div className="flex items-start justify-between gap-4"><div className="min-w-0"><div className="flex flex-wrap items-center gap-2"><h3 className="truncate font-medium">{message.subject}</h3><span className="shrink-0 rounded bg-neutral-100 px-2 py-0.5 text-[10px] uppercase text-neutral-500">Reusable content</span><span className="inline-flex items-center gap-1 rounded-full bg-primary-50 px-2 py-0.5 text-[10px] font-medium text-primary-700"><Tag size={11} />{organization.category}</span></div><p className="mt-2 line-clamp-3 whitespace-pre-wrap text-sm text-neutral-500">{message.body}</p><div className="mt-2 flex flex-wrap gap-1.5">{organization.tags.map((tag) => <span key={tag} className="rounded-full border border-neutral-200 px-2 py-0.5 text-[10px] text-neutral-500">{tag}</span>)}</div><p className="mt-2 text-xs text-neutral-400">Updated {new Date(message.updated_at).toLocaleString()}</p></div><div className="flex gap-1"><button onClick={() => editTemplate(message)} aria-label="Edit saved content" title="Edit saved content" className="p-2 text-neutral-500 hover:text-primary-600"><Edit2 size={16} /></button><button onClick={() => void deleteTemplate(message.id)} aria-label="Delete saved content" title="Delete saved content" className="p-2 text-neutral-500 hover:text-red-600"><Trash2 size={16} /></button></div></div>
                  <button onClick={() => insertSnippetIntoTemplate(message)} className="mt-4 inline-flex items-center gap-2 rounded-lg border border-primary-200 px-3.5 py-2 text-sm font-medium text-primary-700 hover:bg-primary-50"><FileText size={15} />Use in template</button>
                </article>;
              })}
            </div>}
          </div>
          )}

          {section === "templates" && <section className="message-card overflow-hidden rounded-2xl border border-neutral-200 bg-white shadow-sm">
            <header className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-200 p-5"><div><h2 className="font-semibold">Templates</h2><p className="mt-1 text-xs text-neutral-500">Full email layouts ready to send, organized by category and tags.</p></div><div className="flex items-center gap-2"><button onClick={() => void loadData()} title="Refresh templates" aria-label="Refresh templates" className="rounded p-2 hover:bg-neutral-100"><RefreshCw size={16} /></button><button onClick={() => startContentEditor("template")} className="inline-flex items-center gap-2 rounded-lg bg-primary-600 px-3 py-2 text-sm font-medium text-white"><Plus size={15} />New template</button></div></header>
            <div className="flex flex-wrap gap-3 border-b border-neutral-200 p-4">
              <input value={contentSearch} onChange={(event) => setContentSearch(event.target.value)} placeholder="Search templates, categories, and tags" aria-label="Search templates" className="min-w-52 flex-1 rounded-lg border border-neutral-200 px-3 py-2 text-sm" />
              <select value={contentCategoryFilter} onChange={(event) => setContentCategoryFilter(event.target.value)} aria-label="Filter templates by category" className="rounded-lg border border-neutral-200 bg-white px-3 py-2 text-sm"><option value="all">All categories</option>{moduleCategories.map((value) => <option key={value} value={value}>{value}</option>)}</select>
            </div>
            <p className="border-b border-neutral-100 px-5 py-3 text-xs text-neutral-500">Category and tag organization is saved in this browser; message content remains in your existing account library.</p>
            {loading ? <p className="p-8 text-center text-sm text-neutral-500">Loading templates...</p> : moduleMessages.length === 0 ? <p className="p-8 text-sm text-neutral-500">{messages.length ? "No templates match this filter." : "Create a template to start a campaign."}</p> : <div className="divide-y divide-neutral-100">
              {moduleMessages.map((message) => {
                const organization = organizationFor(message);
                return <article key={message.id} className="p-5">
                  <div className="flex items-start justify-between gap-4"><div className="min-w-0"><div className="flex flex-wrap items-center gap-2"><h3 className="truncate font-medium">{message.subject}</h3><span className="shrink-0 rounded bg-neutral-100 px-2 py-0.5 text-[10px] uppercase text-neutral-500">{message.format ?? "text"}</span><span className="inline-flex items-center gap-1 rounded-full bg-primary-50 px-2 py-0.5 text-[10px] font-medium text-primary-700"><Tag size={11} />{organization.category}</span></div><p className="mt-2 line-clamp-3 whitespace-pre-wrap text-sm text-neutral-500">{message.body}</p><div className="mt-2 flex flex-wrap gap-1.5">{organization.tags.map((tag) => <span key={tag} className="rounded-full border border-neutral-200 px-2 py-0.5 text-[10px] text-neutral-500">{tag}</span>)}</div><p className="mt-2 text-xs text-neutral-400">Updated {new Date(message.updated_at).toLocaleString()}</p></div><div className="flex gap-1"><button onClick={() => editTemplate(message)} aria-label="Edit template" title="Edit template" className="p-2 text-neutral-500 hover:text-primary-600"><Edit2 size={16} /></button><button onClick={() => void deleteTemplate(message.id)} aria-label="Delete template" title="Delete template" className="p-2 text-neutral-500 hover:text-red-600"><Trash2 size={16} /></button></div></div>
                  <button onClick={() => openDispatch(message.id)} className="mt-4 inline-flex items-center gap-2 rounded-lg bg-primary-600 px-3.5 py-2 text-sm font-medium text-white"><Send size={15} />Send message</button>
                </article>;
              })}
            </div>}
          </section>}

          {section === "reminders" && <section className="message-card overflow-hidden rounded-2xl border border-neutral-200 bg-white shadow-sm">
            <header className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-200 p-5">
              <div><h2 className="font-semibold">Reminder Inbox</h2><p className="mt-1 text-sm text-neutral-500">Saved reminder drafts with their audience and sending account.</p></div>
              <button type="button" onClick={() => startReminderDraft()} className="inline-flex items-center gap-2 rounded-lg bg-primary-600 px-3.5 py-2 text-sm font-medium text-white"><Plus size={15} />New reminder</button>
            </header>
            {savedReminders.length === 0 ? <div className="p-8 text-center"><p className="text-sm text-neutral-600">No saved reminders yet.</p><p className="mt-1 text-xs text-neutral-500">Draft a reminder, select an email list and SMTP account, then save it here for reuse.</p></div> : <div className="divide-y divide-neutral-100">
              {savedReminders.map((reminder) => {
                const list = lists.find((item) => item.id === reminder.listId);
                const smtp = smtpAccounts.find((item) => item.id === reminder.smtpConfigId);
                return <article key={reminder.id} className="flex flex-col gap-4 p-5 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <h3 className="truncate text-sm font-semibold">{reminder.subject}</h3>
                    <p className="mt-1 line-clamp-2 whitespace-pre-wrap text-sm text-neutral-600">{reminder.body}</p>
                    <p className="mt-2 text-xs text-neutral-500">
                      List: {list?.name ?? reminder.listName ?? "Saved list unavailable"} · SMTP: {smtp?.from_email ?? reminder.smtpLabel ?? "Saved account unavailable"}
                      {reminder.campaignLabel ? ` · Campaign: ${reminder.campaignLabel}` : ""}
                    </p>
                    <p className="mt-1 text-xs text-neutral-400">Updated {new Date(reminder.updatedAt).toLocaleString()}</p>
                  </div>
                  <button type="button" onClick={() => openSavedReminder(reminder)} className="inline-flex shrink-0 items-center justify-center gap-2 rounded-lg border border-primary-200 px-3.5 py-2 text-sm font-medium text-primary-700 hover:bg-primary-50"><Edit2 size={15} />Edit and send</button>
                </article>;
              })}
            </div>}
          </section>}

          {section === "bounces" && <section className="message-card overflow-hidden rounded-2xl border border-neutral-200 bg-white shadow-sm">
            <header className="border-b border-neutral-200 p-5">
              <h2 className="font-semibold">Bounces &amp; Failures</h2>
              <p className="mt-1 text-sm text-neutral-500">Review provider diagnostics and suppress known-bad saved contacts before future campaigns. Failure logging does not interrupt dispatch.</p>
              <div className="mt-4 flex flex-wrap gap-3 text-xs"><span className="rounded-full bg-red-50 px-3 py-1.5 font-medium text-red-700">{failureRecords.length.toLocaleString()} recent recipient records</span><span className="rounded-full bg-neutral-100 px-3 py-1.5 font-medium text-neutral-700">{deliveryMetrics.bounces.toLocaleString()} total bounce entries</span></div>
              <p className="mt-2 text-xs text-neutral-400">Recipient rows combine up to 100 recent failed attempts with up to 100 recent bounce entries; summary totals above are account-wide.</p>
            </header>
            {loading ? <p className="p-6 text-sm text-neutral-500">Loading delivery diagnostics...</p> : failureRecords.length === 0 ? <p className="p-8 text-center text-sm text-neutral-500">No failed or bounced deliveries are recorded.</p> : <div className="divide-y divide-neutral-100">
              {failureRecords.map((record) => {
                const suppressed = suppressedRecipients.has(record.recipient.toLowerCase());
                return <article key={record.key} className="flex flex-col gap-4 p-5 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2"><p className="break-all font-mono text-sm font-medium">{record.recipient}</p><span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${record.outcome === "bounced" ? "bg-red-50 text-red-700" : "bg-amber-50 text-amber-800"}`}>{record.outcome}</span>{record.bounceEntry && <span className={`text-xs font-medium ${record.bounceEntry.status === "new" ? "text-amber-700" : "text-green-700"}`}>{record.bounceEntry.status}</span>}</div>
                    <p className="mt-2 break-words text-sm text-neutral-700">{record.reason}</p>
                    <p className="mt-2 text-xs text-neutral-500">{record.failureCount} recorded failure{record.failureCount === 1 ? "" : "s"} · Last {record.lastFailedAt ? new Date(record.lastFailedAt).toLocaleString() : "time unavailable"}</p>
                    {suppressed && <p className="mt-2 text-xs font-medium text-green-700">Saved contact is suppressed from future sends.</p>}
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    {record.bounceEntry && <>
                      <button onClick={() => void markBounceReviewed(record.bounceEntry!)} title={record.bounceEntry.status === "new" ? "Mark reviewed" : "Mark unreviewed"} className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-200 px-3 py-2 text-xs font-medium hover:border-primary-300">{record.bounceEntry.status === "new" ? <CheckCircle2 size={14} /> : <Clock size={14} />}{record.bounceEntry.status === "new" ? "Mark reviewed" : "Reviewed"}</button>
                      <button onClick={() => void deleteBounce(record.bounceEntry!.id)} title="Delete bounce entry" aria-label="Delete bounce entry" className="rounded-lg border border-neutral-200 p-2 text-neutral-500 hover:border-red-300 hover:text-red-700"><Trash2 size={15} /></button>
                    </>}
                    {!suppressed && <button onClick={() => void suppressRecipient(record.recipient)} className="inline-flex items-center gap-1.5 rounded-lg border border-red-200 px-3 py-2 text-xs font-medium text-red-700 hover:bg-red-50"><X size={14} />Suppress saved contact</button>}
                  </div>
                </article>;
              })}
            </div>}
            {deliveryMetrics.bounces > bounceEntries.length && <p className="border-t border-neutral-200 px-5 py-3 text-xs text-neutral-500">Showing the latest {bounceEntries.length} of {deliveryMetrics.bounces} bounce records.</p>}
          </section>}

          {section === "conversations" && <section className="message-card overflow-hidden rounded-2xl border border-neutral-200 bg-white shadow-sm">
            {!selectedThreadId && !selectedMailboxMessageId ? <>
              <header className="flex items-center justify-between gap-3 border-b border-neutral-200 p-5">
                <div><h2 className="font-semibold">Message conversations</h2><p className="mt-1 text-xs text-neutral-500">Campaign-linked replies are synced automatically across configured IMAP folders.</p></div>
                <div className="flex items-center gap-2">
                  {smtpAccounts.some((account) => account.imap_host?.trim()) && <button onClick={() => void syncRepliesNow()} disabled={syncingReplies} className="inline-flex items-center gap-2 rounded-lg border border-neutral-200 px-3 py-2 text-xs font-medium disabled:opacity-50">{syncingReplies ? <Loader2 className="animate-spin" size={14} /> : <RefreshCw size={14} />}Sync inbox</button>}
                  <button onClick={() => void loadData(false)} title="Refresh conversations" aria-label="Refresh conversations" className="rounded-lg border border-neutral-200 p-2"><RefreshCw size={16} /></button>
                </div>
              </header>
              {!smtpAccounts.some((account) => account.imap_host?.trim()) && <p role="status" className="border-b border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">Incoming replies cannot sync yet because no SMTP account has an IMAP inbox configured. Add an IMAP host in SMTP settings, or configure the internal webhook if your mail host supports HTTP forwarding.</p>}
              <nav aria-label="Inbox folders" className="flex flex-wrap gap-2 border-b border-neutral-200 p-3">
                <button type="button" onClick={() => setSelectedMailboxFolder("all")} aria-pressed={selectedMailboxFolder === "all"} className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium ${selectedMailboxFolder === "all" ? "bg-primary-100 text-primary-800" : "bg-neutral-100 text-neutral-600"}`}><FolderOpen size={13} />All folders</button>
                {visibleFolders.map((folder) => <button key={folder.path} type="button" onClick={() => setSelectedMailboxFolder(folder.path)} aria-pressed={selectedMailboxFolder === folder.path} className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium ${selectedMailboxFolder === folder.path ? "bg-primary-100 text-primary-800" : "bg-neutral-100 text-neutral-600"}`}><Inbox size={13} />{folderLabel(folder)}</button>)}
              </nav>
              <section aria-label="IMAP mailbox messages">
                <header className="border-b border-neutral-200 px-5 py-4"><h3 className="text-sm font-semibold">Mailbox messages <span className="text-neutral-400">({visibleMailboxMessages.length})</span></h3><p className="mt-1 text-xs text-neutral-500">Messages from the selected IMAP folder, including mail not linked to a campaign.</p></header>
                {visibleMailboxMessages.length === 0 ? <p className="border-b border-neutral-200 p-5 text-sm text-neutral-500">No synced messages in this folder yet.</p> : <div className="divide-y divide-neutral-100 border-b border-neutral-200">
                  {visibleMailboxMessages.map((message) => <article key={message.id} className="flex items-center gap-2 p-4">
                    <button type="button" onClick={() => setSelectedMailboxMessageId(message.id)} className="min-w-0 flex-1 text-left hover:text-primary-700">
                      <span className="flex flex-wrap items-center justify-between gap-2"><span className="truncate text-sm font-medium text-neutral-800">{message.subject || "(No subject)"}</span><time className="text-[11px] text-neutral-400">{new Date(message.received_at).toLocaleString()}</time></span>
                      <span className="mt-1 block truncate font-mono text-xs text-neutral-500">{message.sender_email || "Unknown sender"}{message.recipient_email ? ` → ${message.recipient_email}` : ""}</span>
                      <span className="mt-1 block truncate text-xs text-neutral-500">{message.body_text.slice(0, 180)}</span>
                    </button>
                    <button type="button" onClick={() => void deleteMailboxMessage(message)} aria-label={`Delete inbox message ${message.subject || "without a subject"}`} title="Delete inbox message" className="shrink-0 rounded-lg border border-neutral-200 p-2 text-neutral-500 hover:border-red-300 hover:text-red-700"><Trash2 size={15} /></button>
                  </article>)}
                </div>}
                {mailboxHasMore && <div className="border-b border-neutral-200 p-4 text-center"><button type="button" onClick={() => void loadOlderMailboxMessages()} disabled={loadingOlderMailboxMessages} className="inline-flex items-center gap-2 rounded-lg border border-neutral-200 px-3.5 py-2 text-sm font-medium disabled:opacity-50">{loadingOlderMailboxMessages && <Loader2 size={14} className="animate-spin" />}Load older messages</button></div>}
              </section>
              <header className="border-b border-neutral-200 px-5 py-4"><h3 className="text-sm font-semibold">Campaign conversations</h3><p className="mt-1 text-xs text-neutral-500">Recipient-specific send history, linked replies, and delivery context.</p></header>
              {visibleThreads.length === 0 ? <p className="p-8 text-center text-sm text-neutral-500">{threads.length === 0 ? "Sent recipient conversations will appear here." : `No conversations are currently assigned to ${selectedMailboxFolder === "all" ? "this folder" : folderLabel(visibleFolders.find((folder) => folder.path === selectedMailboxFolder) ?? { path: selectedMailboxFolder, specialUse: null })}.`}</p> : <div className="divide-y divide-neutral-100">
                {visibleThreads.map((thread) => {
                  const latestAttempt = latestAttemptForThread(thread);
                  return <article key={thread.id} className="flex items-center gap-2 border-b border-neutral-100 p-4 last:border-b-0">
                    <button onClick={() => selectThread(thread.id)} className="flex min-w-0 flex-1 items-start justify-between gap-4 text-left hover:text-primary-700">
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-2"><span className="truncate text-sm font-medium text-neutral-800">{thread.subject}</span><span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${thread.status === "delivered" ? "bg-green-50 text-green-700" : thread.status === "failed" || thread.status === "bounced" || thread.status === "complained" ? "bg-red-50 text-red-700" : thread.status === "replied" ? "bg-primary-50 text-primary-700" : "bg-neutral-100 text-neutral-600"}`}>{thread.status}</span><span className="rounded-full bg-neutral-100 px-2 py-0.5 text-[10px] font-medium text-neutral-600">{folderLabel(visibleFolders.find((folder) => folder.path === (threadFolders[thread.id] ?? "INBOX")) ?? { path: threadFolders[thread.id] ?? "INBOX", specialUse: null })}</span>{latestAttempt && <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${latestAttempt.outcome === "sent" ? "bg-green-50 text-green-700" : latestAttempt.outcome === "failed" ? "bg-red-50 text-red-700" : "bg-amber-50 text-amber-800"}`}>Latest attempt: {latestAttempt.outcome}</span>}</span>
                        <span className="mt-1 block truncate font-mono text-xs text-neutral-500">{thread.recipient_email}</span>
                        <span className="mt-1 block truncate text-xs text-neutral-500">{thread.body.replace(/<[^>]*>/g, " ").slice(0, 180)}</span>
                      </span>
                      <time className="shrink-0 text-right text-[11px] text-neutral-400">{new Date(thread.last_activity_at).toLocaleString()}</time>
                    </button>
                    <button type="button" onClick={() => void deleteConversation(thread)} aria-label={`Delete conversation with ${thread.recipient_email}`} title="Delete conversation" className="shrink-0 rounded-lg border border-neutral-200 p-2 text-neutral-500 hover:border-red-300 hover:text-red-700"><Trash2 size={15} /></button>
                  </article>;
                })}
              </div>}
            </> : selectedThreadId ? (() => {
              const thread = threads.find((item) => item.id === selectedThreadId);
              if (!thread) return <p className="p-5 text-sm text-neutral-500">Conversation not found. Refresh the history and try again.</p>;
              return <>
                <header className="flex items-center gap-3 border-b border-neutral-200 p-5">
                  <button onClick={() => setSelectedThreadId(null)} aria-label="Back to conversations" className="rounded-lg border border-neutral-200 p-2"><ArrowLeft size={16} /></button>
                  <div className="min-w-0 flex-1"><h2 className="truncate font-semibold">{thread.subject}</h2><p className="mt-1 truncate font-mono text-xs text-neutral-500">{thread.recipient_email}</p></div>
                  <span className="rounded-full bg-neutral-100 px-2.5 py-1 text-xs font-medium text-neutral-700">{thread.status}</span>
                  <button type="button" onClick={() => void deleteConversation(thread)} aria-label={`Delete conversation with ${thread.recipient_email}`} title="Delete conversation" className="rounded-lg border border-neutral-200 p-2 text-neutral-500 hover:border-red-300 hover:text-red-700"><Trash2 size={15} /></button>
                </header>
                <div className="max-h-[55vh] space-y-4 overflow-y-auto p-5">
                  <article className="rounded-xl border border-primary-100 bg-primary-50/50 p-5 shadow-sm">
                    <div className="flex flex-wrap justify-between gap-2 text-xs text-neutral-500"><span>Sent from {thread.sender_email}</span><time>{thread.sent_at ? new Date(thread.sent_at).toLocaleString() : "Send pending"}</time></div>
                    <h3 className="mt-2 text-sm font-semibold text-neutral-800">{thread.subject}</h3>
                    <pre className="mt-2 whitespace-pre-wrap break-words font-sans text-sm text-neutral-700">{thread.body}</pre>
                    <p className="mt-3 break-all font-mono text-[10px] text-neutral-400">Message ID: {thread.provider_message_id ?? thread.id}</p>
                  </article>
                  {attemptsForThread(thread).length > 0 && <section className="space-y-2 rounded-xl border border-neutral-200 bg-neutral-50 p-4">
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-neutral-600">Delivery attempt history</h3>
                    {attemptsForThread(thread).map((attempt) => <article key={attempt.id} className="flex flex-wrap items-start justify-between gap-2 border-t border-neutral-200 pt-2 text-xs">
                      <span className={`font-medium ${attempt.outcome === "sent" ? "text-green-700" : attempt.outcome === "failed" ? "text-red-700" : "text-amber-700"}`}>{attempt.outcome}</span>
                      <time className="text-neutral-500">{new Date(attempt.created_at).toLocaleString()}</time>
                      {attempt.provider_response && <p className="w-full break-words text-neutral-700">{attempt.provider_response}</p>}
                    </article>)}
                  </section>}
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
            })() : (() => {
              const message = mailboxMessages.find((item) => item.id === selectedMailboxMessageId);
              if (!message) return <p className="p-5 text-sm text-neutral-500">Inbox message not found. Refresh the mailbox and try again.</p>;
              const linkedThread = message.thread_id ? threads.find((thread) => thread.id === message.thread_id) : null;
              return <>
                <header className="flex items-center gap-3 border-b border-neutral-200 p-5">
                  <button onClick={() => setSelectedMailboxMessageId(null)} aria-label="Back to mailbox messages" className="rounded-lg border border-neutral-200 p-2"><ArrowLeft size={16} /></button>
                  <div className="min-w-0 flex-1"><h2 className="truncate font-semibold">{message.subject || "(No subject)"}</h2><p className="mt-1 truncate font-mono text-xs text-neutral-500">{message.sender_email || "Unknown sender"}</p></div>
                  <span className="rounded-full bg-neutral-100 px-2.5 py-1 text-xs font-medium text-neutral-700">{folderLabel(visibleFolders.find((folder) => folder.path === message.folder_path) ?? { path: message.folder_path, specialUse: null })}</span>
                  <button type="button" onClick={() => void deleteMailboxMessage(message)} aria-label="Delete inbox message" title="Delete inbox message" className="rounded-lg border border-neutral-200 p-2 text-neutral-500 hover:border-red-300 hover:text-red-700"><Trash2 size={15} /></button>
                </header>
                <article className="space-y-4 p-5">
                  <div className="grid gap-2 text-sm sm:grid-cols-2">
                    <p><span className="font-medium">From:</span> {message.sender_email || "Unknown sender"}</p>
                    <p><span className="font-medium">To:</span> {message.recipient_email || "Not specified"}</p>
                    <p className="sm:col-span-2"><span className="font-medium">Received:</span> {new Date(message.received_at).toLocaleString()}</p>
                  </div>
                  <pre className="max-h-[55vh] overflow-y-auto whitespace-pre-wrap break-words rounded-xl border border-neutral-200 bg-neutral-50 p-5 font-sans text-sm text-neutral-700">{message.body_text || "No plain-text body is available for this message."}</pre>
                  {linkedThread && <button type="button" onClick={() => { setSelectedMailboxMessageId(null); selectThread(linkedThread.id); }} className="inline-flex items-center gap-2 rounded-lg border border-primary-200 px-3 py-2 text-sm font-medium text-primary-700 hover:bg-primary-50"><MessageSquare size={15} />Open campaign conversation</button>}
                </article>
              </>;
            })()}
          </section>}
        </section>

        <aside className="message-card min-w-0 rounded-2xl border border-neutral-200 bg-white p-5 shadow-sm">
          <div className="flex items-center justify-between gap-3 mb-4"><h2 className="font-semibold flex items-center gap-2"><Clock size={17} />Dispatch queue</h2><button onClick={processNextBatch} disabled={processingQueue} title="Process next batch" aria-label="Process next batch" className="p-2 border border-neutral-200 rounded-lg disabled:opacity-50">{processingQueue ? <Loader2 className="animate-spin" size={16} /> : <Zap size={16} />}</button></div>
          {!config && <p className="mb-4 p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-900">Configure SMTP before dispatching a campaign.</p>}
          <div className="space-y-3">
            {queue.map((item) => <div key={item.id} className="p-3 border border-neutral-200 rounded-lg">
              <div className="flex justify-between gap-2"><span className="text-sm font-medium">{item.status}</span><span className="text-xs text-neutral-500">{item.total_sent}/{item.recipients.length}</span></div>
              <div className="h-1.5 bg-neutral-100 rounded-full mt-2 overflow-hidden"><div className="h-full bg-primary-600" style={{ width: `${item.recipients.length ? Math.min(100, (item.total_sent + item.total_failed) / item.recipients.length * 100) : 0}%` }} /></div>
              {item.error && <p className="mt-2 text-xs text-red-600">{item.error}</p>}
              {item.status === "completed" && <button onClick={() => openReminder(item)} disabled={busy || loadingReminderId === item.id} className="mt-3 inline-flex items-center gap-1.5 rounded border border-neutral-200 px-2.5 py-1.5 text-xs font-medium text-neutral-700 hover:border-primary-300 hover:text-primary-700 disabled:opacity-50">{loadingReminderId === item.id ? <Loader2 size={13} className="animate-spin" /> : <Send size={13} />}Send a reminder</button>}
            </div>)}
            {queue.length === 0 && <p className="text-sm text-neutral-500">No queued campaigns.</p>}
          </div>
          <p className="mt-4 text-xs text-neutral-400">Queued campaigns dispatch automatically. Provider throttling pauses and resumes delivery as limits allow.</p>
        </aside>
      </div>

      {batchSaveOpen && <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
        <button aria-label="Close save batch dialog" className="absolute inset-0 bg-black/70" onClick={() => setBatchSaveOpen(false)} />
        <section role="dialog" aria-modal="true" aria-labelledby="batch-save-title" className="relative w-full max-w-lg rounded-2xl border border-neutral-200 bg-white shadow-2xl">
          <header className="flex items-center justify-between gap-3 border-b border-neutral-200 p-5">
            <div><p className="text-xs uppercase tracking-wide text-neutral-500">Scrape batch</p><h2 id="batch-save-title" className="mt-1 font-semibold">Save contacts to an email list</h2></div>
            <button type="button" onClick={() => setBatchSaveOpen(false)} aria-label="Close" className="rounded-lg p-2 hover:bg-neutral-100"><X size={18} /></button>
          </header>
          <div className="space-y-4 p-5">
            <p className="text-sm text-neutral-600">Save <strong>{batchRecipients.length.toLocaleString()}</strong> addresses from <strong>{batchLabel}</strong> to a contact list before opening the message composer.</p>
            <label className="block text-sm font-medium">Saved contact list
              <select value={batchListTarget} onChange={(event) => setBatchListTarget(event.target.value)} className="mt-1.5 w-full rounded-lg border border-neutral-200 bg-white px-3 py-2.5">
                {lists.map((list) => <option key={list.id} value={list.id}>{list.name}</option>)}
                <option value="__new__">Create a new contact list</option>
              </select>
            </label>
            {batchListTarget === "__new__" && <label className="block text-sm font-medium">New list name
              <input value={newBatchListName} onChange={(event) => setNewBatchListName(event.target.value)} maxLength={120} placeholder="e.g. Spring campaign" className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2.5" />
            </label>}
            {feedback && <p role={feedback.success ? "status" : "alert"} className={`rounded-lg p-3 text-sm ${feedback.success ? "bg-green-50 text-green-800" : "bg-red-50 text-red-700"}`}>{feedback.message}</p>}
            <footer className="flex flex-wrap justify-end gap-2">
              <button type="button" onClick={() => setBatchSaveOpen(false)} className="rounded-lg border border-neutral-200 px-4 py-2.5 text-sm font-medium">Cancel</button>
              <button type="button" onClick={() => void saveBatchToContactList()} disabled={busy || (batchListTarget === "__new__" && !newBatchListName.trim()) || (batchListTarget !== "__new__" && !lists.some((list) => list.id === batchListTarget))} className="inline-flex items-center gap-2 rounded-lg bg-primary-600 px-4 py-2.5 text-sm font-medium text-white disabled:opacity-50">{busy && <Loader2 size={15} className="animate-spin" />}Save and continue</button>
            </footer>
          </div>
        </section>
      </div>}
      {modalOpen && <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
        <button aria-label="Close send dialog" className="absolute inset-0 bg-black/70" onClick={() => setModalOpen(false)} />
        <section role="dialog" aria-modal="true" aria-labelledby="dispatch-title" className="relative max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-2xl border border-neutral-200 bg-white shadow-2xl">
          <header className="flex items-center justify-between gap-3 border-b border-neutral-200 p-4 sm:p-5"><div className="min-w-0"><p className="text-xs uppercase tracking-wide text-neutral-500">{isReminder ? "Campaign follow-up" : "Audience review"}</p><h2 id="dispatch-title" className="mt-1 break-words font-semibold">{isReminder ? "Send a reminder" : selectedMessage?.subject ?? "Send message"}</h2></div><button onClick={() => setModalOpen(false)} aria-label="Close" className="shrink-0 rounded-lg p-2 hover:bg-neutral-100"><X size={18} /></button></header>
          <div className="space-y-4 p-4 sm:p-5">
            <label className="block text-sm font-medium">SMTP account<select value={config?.id ?? ""} onChange={(event) => { const account = smtpAccounts.find((item) => item.id === event.target.value); setConfig(account ? { id: account.id, from_email: account.from_email, imap_host: account.imap_host } : null); }} className="mt-1.5 w-full px-3 py-2.5 bg-white border border-neutral-200 rounded-lg"><option value="">Choose a saved SMTP account</option>{smtpAccounts.map((account) => <option key={account.id} value={account.id}>{account.from_email || account.host} {account.is_active ? "● active" : ""}</option>)}</select></label>
            {config && <p className="text-xs text-neutral-500">{config.imap_host
              ? `Messages send through your SMTP server. Replies go to ${config.from_email} and are collected from its IMAP inbox.`
              : `Messages send through your SMTP server. Replies go to ${config.from_email}; configure IMAP to sync them into conversations.`}</p>}
            {!config && <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">No SMTP account is configured. Add an account in SMTP settings before sending.</p>}
            {isReminder ? <>
              <label className="block text-sm font-medium">Reminder Inbox draft
                <select value={selectedReminderId} onChange={(event) => {
                  const reminder = savedReminders.find((item) => item.id === event.target.value);
                  if (reminder) openSavedReminder(reminder);
                  else startReminderDraft(reminderLabel);
                }} className="mt-1.5 w-full rounded-lg border border-neutral-200 bg-white px-3 py-2.5">
                  <option value="">New reminder draft</option>
                  {savedReminders.map((reminder) => <option key={reminder.id} value={reminder.id}>{reminder.subject}</option>)}
                </select>
              </label>
              <label className="block text-sm font-medium">Reminder subject<input value={reminderSubject} onChange={(event) => setReminderSubject(event.target.value)} maxLength={200} className="mt-1.5 w-full px-3 py-2.5 border border-neutral-200 rounded-lg" /></label>
              <label className="block text-sm font-medium">Reminder message<textarea value={reminderBody} onChange={(event) => setReminderBody(event.target.value)} rows={7} maxLength={20000} placeholder="Write a concise follow-up message" className="mt-1.5 w-full resize-y rounded-lg border border-neutral-200 px-3 py-2.5 text-sm" /></label>
              {audience === "list" ? <label className="block text-sm font-medium">Target email list
                <select value={listId} onChange={(event) => { setListId(event.target.value); setPreviewCount(null); }} className="mt-1.5 w-full rounded-lg border border-neutral-200 bg-white px-3 py-2.5">
                  <option value="">Choose a saved list</option>
                  {lists.map((list) => <option key={list.id} value={list.id}>{list.name}</option>)}
                </select>
              </label> : <div className="rounded-lg border border-neutral-200 bg-neutral-50 p-3 text-sm"><p className="font-medium">Original batch: {reminderLabel}</p><p className="mt-1 text-xs text-neutral-500">Recipients with a recorded reply or suppression are excluded.</p><button type="button" onClick={() => { setAudience("list"); setPreviewCount(null); }} className="mt-2 text-xs font-medium text-primary-700 hover:underline">Choose a saved email list instead</button></div>}
              {audience === "list" && <button type="button" onClick={() => void saveReminderDraft()} disabled={busy || !listId || !config || !reminderSubject.trim() || !reminderBody.trim()} className="inline-flex items-center gap-2 rounded-lg border border-primary-200 px-3 py-2 text-sm font-medium text-primary-700 disabled:opacity-50"><Check size={15} />{selectedReminderId ? "Save reminder changes" : "Save to Reminder Inbox"}</button>}
              {reminderLabel && <p className="rounded-lg border border-neutral-200 bg-neutral-50 p-3 text-xs text-neutral-600">Campaign context: {reminderLabel}</p>}
            </> : <>
              <label className="block text-sm font-medium">Message template<select value={selectedMessage?.id ?? ""} onChange={(event) => setMessageId(event.target.value)} className="mt-1.5 w-full rounded-lg border border-neutral-200 bg-white px-3 py-2.5"><option value="">Choose a template</option>{templateMessages.map((message) => <option key={message.id} value={message.id}>{message.subject}</option>)}</select></label>
              {selectedMessage
                ? <div className="min-w-0 rounded-lg border border-neutral-200 bg-neutral-50 p-3">
                  <p className="text-xs font-semibold uppercase tracking-wide text-neutral-500">Message content preview</p>
                  <p className="mt-2 break-words text-sm font-medium text-neutral-800">{selectedMessage.subject}</p>
                  <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words font-sans text-sm text-neutral-600">{selectedMessage.body}</pre>
                </div>
                : <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">No saved message template is available. Create and save a message before sending this batch.</p>}
              <label className="block text-sm font-medium">Recipient source<select value={audience} onChange={(event) => { setAudience(event.target.value as Audience); setPreviewCount(null); }} className="mt-1.5 w-full px-3 py-2.5 bg-white border border-neutral-200 rounded-lg">
                <option value="all">All unsent contacts</option><option value="all_lists">All email lists</option><option value="today">Scraped today</option><option value="list">Specific email list</option>
                {batchRecipients.length > 0 && <option value="batch">Selected batch: {batchLabel}</option>}
              </select></label>
            </>}
            {!isReminder && <>
            {audience === "batch" && <p className="break-words rounded-lg border border-neutral-200 bg-neutral-50 p-3 text-sm">Batch: {batchLabel} · {batchRecipients.length.toLocaleString()} {batchRecipientMode === "verified" ? "verified addresses" : "extracted contacts"}</p>}
            {batchRecipientListId && batchRecipients.length > 0 && <p className="break-words rounded-lg border border-green-200 bg-green-50 p-3 text-sm text-green-800">This batch is linked to {lists.find((list) => list.id === batchRecipientListId)?.name ?? "a saved contact list"}.</p>}
            {(audience === "list" || audience === "all_lists") && <label className="block text-sm font-medium">Email list<select value={listId} onChange={(event) => { setListId(event.target.value); setPreviewCount(null); }} disabled={audience === "all_lists"} className="mt-1.5 w-full px-3 py-2.5 bg-white border border-neutral-200 rounded-lg disabled:opacity-50"><option value="">{audience === "all_lists" ? "All saved lists" : "Choose a list"}</option>{lists.map((list) => <option key={list.id} value={list.id}>{list.name}</option>)}</select></label>}
            </>}
            <button onClick={previewRecipients} disabled={busy || (audience === "list" && !listId) || (isReminder && audience === "reminder" && reminderRecipients.length === 0)} className="px-3 py-2 border border-neutral-200 rounded-lg text-sm disabled:opacity-50">{busy ? "Loading audience..." : isReminder ? "Review reminder recipients" : "Review eligible contacts"}</button>
            {previewCount !== null && <div className="p-3 bg-neutral-50 border border-neutral-200 rounded-lg"><p className="text-sm font-medium">{previewCount.toLocaleString()} eligible contacts</p><p className="text-xs text-neutral-500 mt-1">{isReminder ? "Suppressed contacts and contacts with a recorded reply are excluded." : "Previously sent and suppressed contacts are excluded."}</p></div>}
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
            <footer className="flex flex-wrap gap-2 pt-2"><button onClick={() => void dispatch()} disabled={busy || !config || previewCount === null || previewCount === 0 || (sendTiming === "scheduled" && (!scheduledAt || new Date(scheduledAt).getTime() <= Date.now())) || (isReminder && (!reminderSubject.trim() || !reminderBody.trim()))} className="inline-flex items-center gap-2 px-4 py-2.5 bg-primary-600 text-white rounded-lg text-sm font-medium disabled:opacity-50">{sendTiming === "now" ? <Send size={15} /> : <Clock size={15} />}{sendTiming === "now" ? (isReminder ? "Send reminder now" : "Send now") : (isReminder ? "Schedule reminder" : "Schedule email")}</button></footer>
          </div>
        </section>
      </div>}
    </div>
  );
}