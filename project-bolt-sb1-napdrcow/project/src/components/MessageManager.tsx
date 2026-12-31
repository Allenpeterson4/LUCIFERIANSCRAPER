import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, AlignCenter, AlignLeft, AlignRight, ArrowLeft, Bold, Check, CheckCircle2, Clock, Copy, Edit2, Eye, FileText, Filter, FolderOpen, Inbox, Italic, Link2, List, ListOrdered, Loader2, Mail, MessageSquare, Monitor, Paperclip, Plus, RefreshCw, RemoveFormatting, Search, Send, Smartphone, Tag, Trash2, Underline, Users, X, Zap } from "lucide-react";
import { supabase } from "@/lib/supabase";
import { useAuth } from "@/lib/auth";
import { NetvantagePreloader } from "@/components/NetvantagePreloader";
import { deleteConversationReply, processQueueBatch, retryConversationReply, sendConversationReply, sendEmailsNow } from "@/lib/smtp";
import { cleanReplyHtml, cleanReplyText } from "@/lib/email-reply-content";
import type { CampaignQueueItem, EmailMessage, EmailMessageEvent, EmailMessageReply, EmailMessageThread } from "@/lib/smtp-types";
import type { ScrapeCampaignBatch } from "@/lib/types";

interface SavedList { id: string; name: string }
interface SmtpSummary { id: string; from_email: string; imap_host: string | null }
interface MessageSmtpAccount { id: string; host: string; from_email: string; from_name: string | null; imap_host: string | null; baseline_hourly_limit: number; hourly_limit: number; is_active: boolean }
interface SavedContact { id: string; email: string; domain: string | null; last_seen_at: string | null; last_sent_at: string | null }
interface ContactProfile { email: string; domain: string | null }
interface ReplyAttachment {
  id: string;
  name: string;
  contentType: string;
  size: number;
  base64: string;
  inline: boolean;
  previewUrl: string | null;
}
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
  body_html: string | null;
  attachments: StoredAttachment[];
  received_at: string;
}
interface StoredAttachment {
  name: string;
  contentType: string;
  size: number;
  inline: boolean;
  storagePath: string;
  contentId?: string;
  signedUrl?: string;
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
  outcome: "sent" | "failed" | "throttled" | "retrying";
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
  hourly_limit: number;
  provider_ceiling: number;
  baseline_hourly_limit: number;
  hourly_attempts: number;
  hourly_window_started_at: string | null;
  pause_reason: string | null;
  connection_failure_count: number;
  send_lock_until: string | null;
  last_adjustment: string;
  health_score: number;
  quarantined_until: string | null;
}
type Audience = "all" | "all_lists" | "today" | "list" | "batch" | "reminder";
type MessageSection = "conversations" | "reminders" | "bounces" | "contacts" | "saved" | "templates" | "campaigns";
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
  campaignQueueId: string | null;
  outcome: "failed" | "bounced";
  failureCount: number;
  reason: string;
  lastFailedAt: string;
  bounceEntry: BounceEntry | null;
}

interface DeliveryMetrics {
  sent: number;
  failed: number;
  throttled: number;
  bounces: number;
  replied: number;
  queued: number;
}

interface MessagePageCache {
  version: 1;
  userId: string;
  messages: EmailMessage[];
  lists: SavedList[];
  config: SmtpSummary | null;
  smtpAccounts: MessageSmtpAccount[];
  providerThrottles: ProviderThrottle[];
  queue: CampaignQueueItem[];
  campaigns: CampaignQueueItem[];
  threads: EmailMessageThread[];
  mailboxMessages: ImapMessage[];
  mailboxFolders: ImapFolder[];
  mailboxHasMore: boolean;
  mailboxLoadedCount: number;
  selectedMailboxFolder: string;
  campaignReplyCounts: Record<string, number>;
  deletedThreadIds: string[];
  deliveryAttempts: DeliveryAttempt[];
  deliveryMetrics: DeliveryMetrics;
  bounceEntries: BounceEntry[];
  suppressedRecipients: string[];
}

interface SmtpAccountLoadResult {
  data: MessageSmtpAccount[] | null;
  error: { message: string; code?: string } | null;
  usingLegacyBaseline: boolean;
}

async function loadMessageSmtpAccounts(offset = 0): Promise<SmtpAccountLoadResult> {
  const current = await supabase.from("smtp_configs")
    .select("id,host,from_email,from_name,imap_host,baseline_hourly_limit,hourly_limit,is_active")
    .order("created_at", { ascending: false })
    .range(offset, offset + 999);
  if (!current.error) {
    return { data: current.data as MessageSmtpAccount[], error: null, usingLegacyBaseline: false };
  }
  if (current.error.code !== "42703" || !/baseline_hourly_limit/i.test(current.error.message)) {
    return { data: null, error: current.error, usingLegacyBaseline: false };
  }

  const legacy = await supabase.from("smtp_configs")
    .select("id,host,from_email,from_name,imap_host,hourly_limit,is_active")
    .order("created_at", { ascending: false })
    .range(offset, offset + 999);
  if (legacy.error) return { data: null, error: legacy.error, usingLegacyBaseline: false };
  return {
    data: (legacy.data ?? []).map((account) => ({
      ...account,
      baseline_hourly_limit: Math.min(account.hourly_limit, 20),
    })) as MessageSmtpAccount[],
    error: null,
    usingLegacyBaseline: true,
  };
}

const MESSAGE_PAGE_CACHE_VERSION = 1;

function messagePageCacheKey(userId: string): string {
  return `netvantage-message-page-v${MESSAGE_PAGE_CACHE_VERSION}:${userId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNullableString(value: unknown): value is string | null {
  return value === null || isString(value);
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isArrayOf<T>(value: unknown, isItem: (item: unknown) => item is T): value is T[] {
  return Array.isArray(value) && value.every(isItem);
}

function isEmailMessage(value: unknown): value is EmailMessage {
  return isRecord(value) && isString(value.id) && isString(value.subject) && isString(value.body);
}

function isSavedList(value: unknown): value is SavedList {
  return isRecord(value) && isString(value.id) && isString(value.name);
}

function isSmtpSummary(value: unknown): value is SmtpSummary {
  return isRecord(value) && isString(value.id) && isString(value.from_email) && isNullableString(value.imap_host);
}

function isMessageSmtpAccount(value: unknown): value is MessageSmtpAccount {
  return isRecord(value) && isString(value.id) && isString(value.host) &&
    isString(value.from_email) && isNullableString(value.from_name) &&
    isNullableString(value.imap_host) && isNumber(value.hourly_limit) &&
    isNumber(value.baseline_hourly_limit) &&
    typeof value.is_active === "boolean";
}

function isProviderThrottle(value: unknown): value is ProviderThrottle {
  return isRecord(value) && isString(value.id) && isString(value.host) &&
    isString(value.from_email) && isNumber(value.messages_per_minute) &&
    isNumber(value.attempts_this_minute) && isNullableString(value.paused_until) &&
    isNumber(value.hourly_limit) && isNumber(value.hourly_attempts) &&
    isNumber(value.provider_ceiling) && isNumber(value.baseline_hourly_limit) &&
    isNullableString(value.hourly_window_started_at) && isNullableString(value.pause_reason) &&
    isNumber(value.connection_failure_count) && isNullableString(value.send_lock_until) &&
    isString(value.last_adjustment) && isNumber(value.health_score) &&
    isNullableString(value.quarantined_until);
}

function isCampaignQueueItem(value: unknown): value is CampaignQueueItem {
  return isRecord(value) && isString(value.id) && isString(value.status) &&
    Array.isArray(value.recipients) && value.recipients.every(isString) &&
    isNumber(value.total_sent) && isNumber(value.total_failed);
}

function isEmailMessageThread(value: unknown): value is EmailMessageThread {
  return isRecord(value) && isString(value.id) && isString(value.recipient_email) &&
    isString(value.subject) && isString(value.status) && isString(value.last_activity_at);
}

function isStoredAttachment(value: unknown): value is StoredAttachment {
  return isRecord(value) && isString(value.name) && isString(value.contentType) &&
    isNumber(value.size) && typeof value.inline === "boolean" &&
    isString(value.storagePath) &&
    (value.contentId === undefined || isString(value.contentId)) &&
    (value.signedUrl === undefined || isString(value.signedUrl));
}

function isImapMessage(value: unknown): value is ImapMessage {
  return isRecord(value) && isString(value.id) && isString(value.smtp_config_id) &&
    isNullableString(value.thread_id) && isString(value.folder_path) &&
    isString(value.sender_email) && isString(value.recipient_email) &&
    isString(value.subject) && isString(value.body_text) &&
    isNullableString(value.body_html) && isArrayOf(value.attachments, isStoredAttachment) &&
    isString(value.received_at);
}

function isImapFolder(value: unknown): value is ImapFolder {
  return isRecord(value) && isString(value.path) && isNullableString(value.specialUse);
}

function isDeliveryAttempt(value: unknown): value is DeliveryAttempt {
  return isRecord(value) && isNumber(value.id) && isNullableString(value.message_id) &&
    isNullableString(value.campaign_queue_id) && isString(value.recipient) &&
    ["sent", "failed", "throttled", "retrying"].includes(String(value.outcome)) &&
    isNullableString(value.provider_response) && isString(value.created_at);
}

function isBounceEntry(value: unknown): value is BounceEntry {
  return isRecord(value) && isNumber(value.id) && isString(value.campaign_queue_id) &&
    isString(value.message_id) && isString(value.recipient) && isString(value.failure_reason) &&
    isNumber(value.failure_count) && (value.status === "new" || value.status === "reviewed") &&
    isString(value.first_failed_at) && isString(value.last_failed_at);
}

function isDeliveryMetrics(value: unknown): value is DeliveryMetrics {
  return isRecord(value) &&
    ["sent", "failed", "throttled", "bounces", "replied", "queued"].every((key) => isNumber(value[key]));
}

function readMessagePageCache(userId: string | undefined): MessagePageCache | null {
  if (!userId) return null;
  try {
    const raw = localStorage.getItem(messagePageCacheKey(userId));
    if (!raw) return null;
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value) || value.version !== MESSAGE_PAGE_CACHE_VERSION || value.userId !== userId) return null;
    const metrics = value.deliveryMetrics;
    if (
      !isArrayOf(value.messages, isEmailMessage) ||
      !isArrayOf(value.lists, isSavedList) ||
      (value.config !== null && !isSmtpSummary(value.config)) ||
      !isArrayOf(value.smtpAccounts, isMessageSmtpAccount) ||
      !isArrayOf(value.providerThrottles, isProviderThrottle) ||
      !isArrayOf(value.queue, isCampaignQueueItem) ||
      !isArrayOf(value.campaigns, isCampaignQueueItem) ||
      !isArrayOf(value.threads, isEmailMessageThread) ||
      (value.mailboxMessages !== undefined && !isArrayOf(value.mailboxMessages, isImapMessage)) ||
      (value.mailboxFolders !== undefined && !isArrayOf(value.mailboxFolders, isImapFolder)) ||
      (value.mailboxHasMore !== undefined && typeof value.mailboxHasMore !== "boolean") ||
      (value.mailboxLoadedCount !== undefined && !isNumber(value.mailboxLoadedCount)) ||
      (value.selectedMailboxFolder !== undefined && !isString(value.selectedMailboxFolder)) ||
      !isRecord(value.campaignReplyCounts) ||
      !Object.values(value.campaignReplyCounts).every(isNumber) ||
      !isArrayOf(value.deletedThreadIds, isString) ||
      !isArrayOf(value.deliveryAttempts, isDeliveryAttempt) ||
      !isDeliveryMetrics(metrics) ||
      !isArrayOf(value.bounceEntries, isBounceEntry) ||
      !isArrayOf(value.suppressedRecipients, isString)
    ) return null;

    return {
      version: MESSAGE_PAGE_CACHE_VERSION,
      userId,
      messages: value.messages,
      lists: value.lists,
      config: value.config,
      smtpAccounts: value.smtpAccounts,
      providerThrottles: value.providerThrottles,
      queue: value.queue,
      campaigns: value.campaigns,
      threads: value.threads,
      mailboxMessages: (value.mailboxMessages as ImapMessage[] | undefined) ?? [],
      mailboxFolders: (value.mailboxFolders as ImapFolder[] | undefined) ?? [{ path: "INBOX", specialUse: "\\Inbox" }],
      mailboxHasMore: (value.mailboxHasMore as boolean | undefined) ?? false,
      mailboxLoadedCount: (value.mailboxLoadedCount as number | undefined) ?? 0,
      selectedMailboxFolder: (value.selectedMailboxFolder as string | undefined) ?? "INBOX",
      campaignReplyCounts: value.campaignReplyCounts as Record<string, number>,
      deletedThreadIds: value.deletedThreadIds,
      deliveryAttempts: value.deliveryAttempts,
      deliveryMetrics: metrics,
      bounceEntries: value.bounceEntries,
      suppressedRecipients: value.suppressedRecipients,
    };
  } catch {
    return null;
  }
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

  attempts.forEach((attempt) => {
    const key = keyFor(attempt.campaign_queue_id, attempt.message_id, attempt.recipient, `attempt-${attempt.id}`);
    const record = records.get(key) ?? { recipient: attempt.recipient, attemptCount: 0, latestAttempt: null, bounceEntry: null };
    if (attempt.outcome !== "sent") record.attemptCount += 1;
    if (!record.latestAttempt || attempt.created_at > record.latestAttempt.created_at) record.latestAttempt = attempt;
    records.set(key, record);
  });

  bounces.forEach((entry) => {
    const key = keyFor(entry.campaign_queue_id, entry.message_id, entry.recipient, `bounce-${entry.id}`);
    const record = records.get(key) ?? { recipient: entry.recipient, attemptCount: 0, latestAttempt: null, bounceEntry: null };
    record.bounceEntry = entry;
    records.set(key, record);
  });

  return [...records.entries()].filter(([, record]) =>
    Boolean(record.bounceEntry) || (record.latestAttempt && record.latestAttempt.outcome !== "sent")
  ).map(([key, record]) => {
    const lastFailedAt = record.bounceEntry?.last_failed_at ?? record.latestAttempt?.created_at ?? "";
    return {
      key,
      recipient: record.recipient,
      campaignQueueId: record.bounceEntry?.campaign_queue_id ?? record.latestAttempt?.campaign_queue_id ?? null,
      outcome: record.bounceEntry ? "bounced" as const : "failed" as const,
      failureCount: Math.max(record.attemptCount, record.bounceEntry?.failure_count ?? 0),
      reason: record.bounceEntry?.failure_reason ?? record.latestAttempt?.provider_response ?? "The SMTP provider did not include a diagnostic response.",
      lastFailedAt,
      bounceEntry: record.bounceEntry,
    };
  }).sort((left, right) => right.lastFailedAt.localeCompare(left.lastFailedAt));
}

function isHardBounceFailure(record: FailureRecord): boolean {
  return Boolean(record.bounceEntry) ||
    /\b(?:invalid recipient|user unknown|no such user|mailbox (?:not found|unavailable)|recipient (?:address )?rejected|address rejected|550\s+5\.1\.\d|550\s+5\.2\.\d|domain (?:not found|does not exist))\b/i.test(record.reason);
}

async function signedAttachments(value: unknown): Promise<StoredAttachment[]> {
  if (!Array.isArray(value)) return [];
  return Promise.all(value.flatMap((item): Promise<StoredAttachment>[] => {
    if (!item || typeof item !== "object") return [];
    const attachment = item as Partial<StoredAttachment>;
    if (typeof attachment.storagePath !== "string" || typeof attachment.name !== "string" ||
        typeof attachment.contentType !== "string") return [];
    const storagePath = attachment.storagePath;
    const name = attachment.name;
    const contentType = attachment.contentType;
    const contentId = attachment.contentId;
    return [supabase.storage.from("message-attachments")
      .createSignedUrl(storagePath, 60 * 60)
      .then(({ data, error }) => {
        if (error) throw new Error(`Could not load attachment ${name}: ${error.message}`);
        return {
          name,
          contentType,
          size: typeof attachment.size === "number" ? attachment.size : 0,
          inline: attachment.inline === true,
          storagePath,
          ...(typeof contentId === "string" ? { contentId } : {}),
          signedUrl: data.signedUrl,
        };
      })];
  }));
}

function htmlWithInlineAttachmentUrls(html: string, attachments: StoredAttachment[]): string {
  return attachments.reduce((output, attachment) => {
    if (!attachment.inline || !attachment.contentId || !attachment.signedUrl) return output;
    const contentId = attachment.contentId.replace(/^<|>$/g, "");
    const escapedContentId = contentId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return output.replace(new RegExp(`cid:${escapedContentId}`, "gi"), attachment.signedUrl);
  }, html);
}

function AttachmentCards({ attachments }: { attachments: StoredAttachment[] }) {
  if (!attachments.length) return null;
  return <div className="mt-3 flex min-w-0 flex-wrap gap-2" aria-label="Message attachments">
    {attachments.map((attachment) => attachment.signedUrl && (
      attachment.contentType.startsWith("image/") ? (
        <a key={attachment.storagePath} href={attachment.signedUrl} target="_blank" rel="noreferrer" className="block max-w-full">
          <img src={attachment.signedUrl} alt={attachment.name} loading="lazy" className="max-h-56 max-w-full rounded-lg border border-neutral-200 object-contain" />
          <span className="mt-1 block max-w-56 truncate text-[10px] text-neutral-500">{attachment.name}</span>
        </a>
      ) : (
        <a key={attachment.storagePath} href={attachment.signedUrl} target="_blank" rel="noreferrer" className="inline-flex max-w-full items-center gap-2 rounded-lg border border-neutral-200 bg-white px-3 py-2 text-xs text-neutral-700 hover:border-primary-300">
          <FileText size={14} className="shrink-0 text-primary-600" />
          <span className="max-w-48 truncate">{attachment.name}</span>
          {attachment.contentType === "application/pdf" && <span className="shrink-0 rounded bg-red-50 px-1.5 py-0.5 text-[9px] font-medium text-red-700">PDF</span>}
        </a>
      )
    ))}
  </div>;
}

function localDateTimeValue(value: Date): string {
  return new Date(value.getTime() - value.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function displayNameForEmail(email: string): string {
  const localPart = email.split("@")[0] ?? email;
  const name = localPart.replace(/[._+-]+/g, " ").trim();
  return name.replace(/\b\w/g, (letter) => letter.toUpperCase()) || email;
}

function initialsForEmail(email: string): string {
  const name = displayNameForEmail(email).split(/\s+/).filter(Boolean);
  return `${name[0]?.[0] ?? "?"}${name.length > 1 ? name[name.length - 1][0] : ""}`.toUpperCase();
}

function emailDomain(email: string): string {
  const parts = email.split("@");
  return parts[parts.length - 1]?.toLowerCase() ?? "";
}

function countdownText(until: string | null, now: number): string {
  if (!until) return "less than a minute";
  const seconds = Math.max(0, Math.ceil((new Date(until).getTime() - now) / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainingSeconds = seconds % 60;
  return [
    ...(hours ? [`${hours}h`] : []),
    ...(minutes || hours ? [`${minutes}m`] : []),
    `${remainingSeconds}s`,
  ].join(" ");
}

function companyForDomain(domain: string): string {
  if (["gmail.com", "yahoo.com", "outlook.com", "hotmail.com", "icloud.com", "proton.me", "protonmail.com"].includes(domain.toLowerCase())) return "";
  const firstLabel = domain.replace(/^www\./i, "").split(".")[0] ?? "";
  return firstLabel.replace(/[-_]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;",
  })[character] ?? character);
}

function sanitizeReplyComposerHtml(html: string): string {
  const parsed = new DOMParser().parseFromString(html, "text/html");
  const tags = new Set(["A", "B", "BLOCKQUOTE", "BR", "DIV", "EM", "H1", "H2", "H3", "HR", "I", "IMG", "LI", "OL", "P", "SPAN", "STRONG", "U", "UL"]);
  const clean = (parent: Node) => {
    [...parent.childNodes].forEach((child) => {
      if (child instanceof HTMLElement && !tags.has(child.tagName)) {
        clean(child);
        child.replaceWith(...child.childNodes);
        return;
      }
      if (child instanceof HTMLElement) {
        [...child.attributes].forEach((attribute) => {
          const name = attribute.name.toLowerCase();
          if (name === "title" || name === "alt") return;
          if (name === "href" && child.tagName === "A" && /^(https?:|mailto:)/i.test(attribute.value)) return;
          if (name === "src" && child.tagName === "IMG" && /^(https?:|cid:[a-f0-9]{32})/i.test(attribute.value)) return;
          if (name === "style" && child.tagName === "IMG") {
            child.setAttribute("style", "max-width:100%;height:auto");
            return;
          }
          if (name === "style" && /^(P|DIV|H1|H2|H3)$/.test(child.tagName)) {
            const alignment = attribute.value.match(/text-align\s*:\s*(left|center|right|justify)/i)?.[1];
            child.removeAttribute("style");
            if (alignment) child.setAttribute("style", `text-align:${alignment.toLowerCase()}`);
            return;
          }
          child.removeAttribute(attribute.name);
        });
        if (child.tagName === "A" && !child.hasAttribute("href")) child.removeAttribute("target");
        if (child.tagName === "IMG" && !child.hasAttribute("src")) {
          child.remove();
          return;
        }
      }
      clean(child);
    });
  };
  clean(parsed.body);
  return parsed.body.innerHTML;
}

function emailPreviewDocument(html: string): string {
  const protections = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; connect-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; img-src https: http: data:; style-src 'unsafe-inline' https: http:; font-src https: http: data:"><style>html,body{background:#fff;}</style>`;
  const headOpen = /<head\b[^>]*>/i;
  const htmlOpen = /<html\b[^>]*>/i;
  if (headOpen.test(html)) return html.replace(headOpen, (opening) => `${opening}${protections}`);
  if (htmlOpen.test(html)) return html.replace(htmlOpen, (opening) => `${opening}<head>${protections}</head>`);
  return `<!doctype html><html><head>${protections}</head><body>${html}</body></html>`;
}

function HtmlEmailPreview({ html, subject }: { html: string; subject: string }) {
  const [viewport, setViewport] = useState<"desktop" | "mobile">("desktop");
  const hasHtml = Boolean(html.trim());

  return (
    <section aria-label="Rendered email preview" className="space-y-3">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-semibold uppercase tracking-wide text-neutral-500">Recipient preview</p>
          <p className="mt-1 truncate text-sm font-medium text-neutral-800" title={subject}>
            Subject: {subject.trim() || "No subject"}
          </p>
        </div>
        <div role="group" aria-label="Preview width" className="inline-flex shrink-0 rounded-lg border border-neutral-200 bg-white p-1">
          <button type="button" onClick={() => setViewport("desktop")} aria-pressed={viewport === "desktop"} className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium ${viewport === "desktop" ? "bg-primary-50 text-primary-700" : "text-neutral-600 hover:bg-neutral-50"}`}>
            <Monitor size={14} />Desktop
          </button>
          <button type="button" onClick={() => setViewport("mobile")} aria-pressed={viewport === "mobile"} className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium ${viewport === "mobile" ? "bg-primary-50 text-primary-700" : "text-neutral-600 hover:bg-neutral-50"}`}>
            <Smartphone size={14} />Mobile
          </button>
        </div>
      </header>
      <div className="email-template-preview-canvas mx-auto w-full overflow-hidden rounded-xl border border-neutral-200 bg-white shadow-sm transition-[max-width] duration-300" style={{ maxWidth: viewport === "mobile" ? "375px" : "100%" }}>
        {hasHtml ? (
          <iframe
            title={`Email preview: ${subject.trim() || "Untitled template"}`}
            sandbox=""
            referrerPolicy="no-referrer"
            srcDoc={emailPreviewDocument(html)}
            className="email-template-preview-canvas block h-[560px] w-full border-0 bg-white sm:h-[640px]"
          />
        ) : (
          <div className="email-template-preview-canvas flex min-h-[360px] items-center justify-center px-6 py-10 text-center text-sm text-neutral-600">
            Paste HTML code to preview how your email will look in a recipient&apos;s inbox.
          </div>
        )}
      </div>
    </section>
  );
}

function ReplyCountBadge({ count }: { count: number }) {
  if (count < 1) return null;
  return (
    <span
      className="reply-count-badge inline-flex shrink-0 items-center gap-1 rounded-full border border-green-200 bg-green-50 px-2 py-1 text-xs font-semibold text-green-800"
      aria-label={`${count} incoming ${count === 1 ? "reply" : "replies"}`}
      title={`${count} incoming ${count === 1 ? "reply" : "replies"}`}
    >
      <MessageSquare size={13} aria-hidden="true" />
      {count > 5 ? "5+" : count}
    </span>
  );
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
  const [initialCache] = useState(() => readMessagePageCache(session?.user.id));
  const [messages, setMessages] = useState<EmailMessage[]>(initialCache?.messages ?? []);
  const [lists, setLists] = useState<SavedList[]>(initialCache?.lists ?? []);
  const [config, setConfig] = useState<SmtpSummary | null>(initialCache?.config ?? null);
  const [smtpSchemaWarning, setSmtpSchemaWarning] = useState(false);
  const [smtpAccounts, setSmtpAccounts] = useState<MessagePageCache["smtpAccounts"]>(initialCache?.smtpAccounts ?? []);
  const [providerThrottles, setProviderThrottles] = useState<ProviderThrottle[]>(initialCache?.providerThrottles ?? []);
  const [showThrottleDetails, setShowThrottleDetails] = useState(false);
  const [clockNow, setClockNow] = useState(() => Date.now());
  const [queue, setQueue] = useState<CampaignQueueItem[]>(initialCache?.queue ?? []);
  const [campaigns, setCampaigns] = useState<CampaignQueueItem[]>(initialCache?.campaigns ?? []);
  const [threads, setThreads] = useState<EmailMessageThread[]>(initialCache?.threads ?? []);
  const [campaignReplyCounts, setCampaignReplyCounts] = useState<Record<string, number>>(initialCache?.campaignReplyCounts ?? {});
  const [deletedThreadIds, setDeletedThreadIds] = useState<Set<string>>(() => new Set(initialCache?.deletedThreadIds ?? []));
  const [mailboxMessages, setMailboxMessages] = useState<ImapMessage[]>(initialCache?.mailboxMessages ?? []);
  const [mailboxHasMore, setMailboxHasMore] = useState(initialCache?.mailboxHasMore ?? false);
  const [mailboxLoadedCount, setMailboxLoadedCount] = useState(initialCache?.mailboxLoadedCount ?? initialCache?.mailboxMessages.length ?? 0);
  const [loadingOlderMailboxMessages, setLoadingOlderMailboxMessages] = useState(false);
  const [mailboxFolders, setMailboxFolders] = useState<ImapFolder[]>(initialCache?.mailboxFolders ?? [{ path: "INBOX", specialUse: "\\Inbox" }]);
  const [selectedMailboxFolder, setSelectedMailboxFolder] = useState(initialCache?.selectedMailboxFolder ?? "INBOX");
  const [selectedMailboxMessageId, setSelectedMailboxMessageId] = useState<string | null>(null);
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [selectedCampaignId, setSelectedCampaignId] = useState<string | null>(null);
  const [isMobileViewport, setIsMobileViewport] = useState(() => typeof window !== "undefined" && window.matchMedia("(max-width: 1023px)").matches);
  const [mobileCampaignsOpen, setMobileCampaignsOpen] = useState(false);
  const [conversationView, setConversationView] = useState<"threads" | "mailbox">("threads");
  const [threadReplies, setThreadReplies] = useState<EmailMessageReply[]>([]);
  const [threadEvents, setThreadEvents] = useState<EmailMessageEvent[]>([]);
  const [deliveryLogOpen, setDeliveryLogOpen] = useState(false);
  const [replyDraft, setReplyDraft] = useState("");
  const [replyDraftHtml, setReplyDraftHtml] = useState("");
  const [replyAttachments, setReplyAttachments] = useState<ReplyAttachment[]>([]);
  const [replyTemplateId, setReplyTemplateId] = useState("");
  const [savedContacts, setSavedContacts] = useState<SavedContact[]>([]);
  const [savedContactCount, setSavedContactCount] = useState(0);
  const [savedContactsLoading, setSavedContactsLoading] = useState(false);
  const [savedContactsError, setSavedContactsError] = useState("");
  const [savedContactSearch, setSavedContactSearch] = useState("");
  const [savedContactPage, setSavedContactPage] = useState(0);
  const [threadSearch, setThreadSearch] = useState("");
  const [contactProfiles, setContactProfiles] = useState<Record<string, ContactProfile>>({});
  const [campaignSearch, setCampaignSearch] = useState("");
  const [campaignStatusFilter, setCampaignStatusFilter] = useState<"all" | "active" | "draft">("all");
  const [showQueueDetails, setShowQueueDetails] = useState(false);
  const [sendingReply, setSendingReply] = useState(false);
  const [replyActionId, setReplyActionId] = useState<string | null>(null);
  const [section, setSection] = useState<MessageSection>("conversations");
  const [deliveryAttempts, setDeliveryAttempts] = useState<DeliveryAttempt[]>(initialCache?.deliveryAttempts ?? []);
  const [deliveryMetrics, setDeliveryMetrics] = useState<DeliveryMetrics>(initialCache?.deliveryMetrics ?? {
    sent: 0, failed: 0, throttled: 0, bounces: 0, replied: 0, queued: 0,
  });
  const [bounceEntries, setBounceEntries] = useState<BounceEntry[]>(initialCache?.bounceEntries ?? []);
  const [suppressedRecipients, setSuppressedRecipients] = useState<Set<string>>(() => new Set(initialCache?.suppressedRecipients ?? []));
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
  const [htmlPreviewMode, setHtmlPreviewMode] = useState<"code" | "preview">("code");
  const [previewSavedTemplate, setPreviewSavedTemplate] = useState<EmailMessage | null>(null);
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
  const [loading, setLoading] = useState(!initialCache);
  const [cacheReady, setCacheReady] = useState(Boolean(initialCache));
  const [busy, setBusy] = useState(false);
  const [processingQueue, setProcessingQueue] = useState(false);
  const [purgingBounces, setPurgingBounces] = useState(false);
  const [resumingFailures, setResumingFailures] = useState(false);
  const [syncingReplies, setSyncingReplies] = useState(false);
  const [feedback, setFeedback] = useState<{ success: boolean; message: string } | null>(null);
  const [mailboxNotice, setMailboxNotice] = useState<{ success: boolean; message: string } | null>(null);
  const syncInProgressRef = useRef(false);
  const queueWorkerRef = useRef(false);
  const mailboxPagingInitializedRef = useRef(Boolean(initialCache));
  const replyEditorRef = useRef<HTMLDivElement>(null);
  const replyImageInputRef = useRef<HTMLInputElement>(null);
  const replyFileInputRef = useRef<HTMLInputElement>(null);
  const lastBackgroundSyncErrorRef = useRef("");
  const handledBatchId = useRef<string | null>(null);
  const handledReminderId = useRef<string | null>(null);

  useEffect(() => {
    const timer = window.setInterval(() => setClockNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const loadData = useCallback(async (showLoading = true, refreshCampaignHistory = true) => {
    if (showLoading) setLoading(true);
    const [messageResult, listResult, configResult, queueResult, queuedCampaignResult, queuedRepliesResult, throttledRepliesResult, attemptsResult, sentCount, failedCount, bounceResult, bounceCount, replyTotal, threadResult, mailboxMessageResult] = await Promise.all([
      supabase.from("email_messages").select("*").order("updated_at", { ascending: false }),
      supabase.from("email_lists").select("id,name").order("name"),
      loadMessageSmtpAccounts(),
      refreshCampaignHistory
        ? supabase.from("campaign_queue").select("*").order("created_at", { ascending: false }).range(0, 999)
        : supabase.from("campaign_queue").select("*").order("created_at", { ascending: false }).limit(25),
      supabase.from("campaign_queue").select("*")
        .in("status", ["queued", "sending"]).order("created_at", { ascending: false }).range(0, 999),
      supabase.from("email_message_replies").select("id", { count: "exact", head: true })
        .eq("direction", "outbound").eq("status", "queued"),
      supabase.from("email_message_replies").select("id", { count: "exact", head: true })
        .eq("direction", "outbound").eq("status", "queued")
        .or("error_detail.ilike.Queued — SMTP hourly limit reached%,error_detail.ilike.Queued — SMTP provider throttled delivery%"),
      supabase.from("smtp_dispatch_attempts").select("id,message_id,campaign_queue_id,recipient,outcome,provider_response,created_at").order("created_at", { ascending: false }).limit(100),
      supabase.from("smtp_dispatch_attempts").select("id", { count: "exact", head: true }).eq("outcome", "sent"),
      supabase.from("smtp_dispatch_attempts").select("id", { count: "exact", head: true }).eq("outcome", "failed"),
      supabase.from("smtp_bounce_entries").select("id,campaign_queue_id,message_id,recipient,failure_reason,failure_count,status,first_failed_at,last_failed_at").order("last_failed_at", { ascending: false }).range(0, 999),
      supabase.from("smtp_bounce_entries").select("id", { count: "exact", head: true }),
      supabase.from("email_message_replies").select("id", { count: "exact", head: true }).eq("direction", "inbound"),
      refreshCampaignHistory
        ? supabase.from("email_message_threads").select("*").order("last_activity_at", { ascending: false }).range(0, 999)
        : supabase.from("email_message_threads").select("*").order("last_activity_at", { ascending: false }).limit(200),
      Promise.resolve(supabase.from("email_imap_messages")
        .select("id,smtp_config_id,thread_id,folder_path,sender_email,recipient_email,subject,body_text,body_html,attachments,received_at")
        .is("deleted_at", null)
        .order("received_at", { ascending: false })
        .order("id", { ascending: true })
        .range(0, IMAP_MAILBOX_PAGE_SIZE - 1))
        .catch((error: unknown) => ({
          data: null,
          error: { message: error instanceof Error ? error.message : "The mailbox service could not be reached." },
        })),
    ]);
    const campaignRows = (queueResult.data as CampaignQueueItem[] | null) ?? [];
    for (let offset = 1000; refreshCampaignHistory && campaignRows.length === offset; offset += 1000) {
      const { data: nextPage, error: pageError } = await supabase.from("campaign_queue")
        .select("*")
        .order("created_at", { ascending: false })
        .range(offset, offset + 999);
      if (pageError) {
        setFeedback({ success: false, message: `Could not load all campaigns: ${pageError.message}` });
        break;
      }
      campaignRows.push(...(nextPage ?? []));
      if ((nextPage ?? []).length < 1000) break;
    }
    const queuedCampaignRows = queuedCampaignResult.data ?? [];
    for (let offset = 1000; queuedCampaignRows.length === offset; offset += 1000) {
      const { data: nextPage, error: pageError } = await supabase.from("campaign_queue")
        .select("*")
        .in("status", ["queued", "sending"])
        .order("created_at", { ascending: false })
        .range(offset, offset + 999);
      if (pageError) {
        setFeedback({ success: false, message: `Could not load queued message totals: ${pageError.message}` });
        break;
      }
      queuedCampaignRows.push(...(nextPage ?? []));
      if ((nextPage ?? []).length < 1000) break;
    }
    if (queuedCampaignResult.error) {
      setFeedback({ success: false, message: `Could not load queued message totals: ${queuedCampaignResult.error.message}` });
    }
    if (queuedRepliesResult.error) {
      setFeedback({ success: false, message: `Could not load queued reply totals: ${queuedRepliesResult.error.message}` });
    }
    if (throttledRepliesResult.error) {
      setFeedback({ success: false, message: `Could not load throttled reply totals: ${throttledRepliesResult.error.message}` });
    }
    if (replyTotal.error) {
      setFeedback({ success: false, message: `Could not load total reply count: ${replyTotal.error.message}` });
    }
    if (attemptsResult.error) {
      setFeedback({ success: false, message: `Could not load recent SMTP attempts: ${attemptsResult.error.message}` });
    }
    if (bounceResult.error) {
      setFeedback({ success: false, message: `Could not load bounced recipients: ${bounceResult.error.message}` });
    }
    const threadRows = (threadResult.data as EmailMessageThread[] | null) ?? [];
    for (let offset = 1000; refreshCampaignHistory && threadRows.length === offset; offset += 1000) {
      const { data: nextPage, error: pageError } = await supabase.from("email_message_threads")
        .select("*")
        .order("last_activity_at", { ascending: false })
        .range(offset, offset + 999);
      if (pageError) {
        setFeedback({ success: false, message: `Could not load all campaign conversations: ${pageError.message}` });
        break;
      }
      threadRows.push(...(nextPage ?? []));
      if ((nextPage ?? []).length < 1000) break;
    }
    const threadIds = threadRows.map((thread) => thread.id);
    const mailboxEventRows: Array<{ thread_id: string; event_type: string; detail: string | null; occurred_at: string }> = [];
    let mailboxEventError: { message: string } | null = null;
    for (let offset = 0; refreshCampaignHistory && offset < threadIds.length; offset += 200) {
      const { data: eventRows, error: eventError } = await supabase.from("email_message_events")
        .select("thread_id,event_type,detail,occurred_at")
        .in("thread_id", threadIds.slice(offset, offset + 200))
        .in("event_type", ["imap_folder", "user_deleted_thread"])
        .order("occurred_at", { ascending: false });
      if (eventError) {
        mailboxEventError = eventError;
        break;
      }
      mailboxEventRows.push(...(eventRows ?? []));
    }
    const replyCounts: Record<string, number> = {};
    let replyCountLoadFailed = false;
    for (let offset = 0; offset < threadIds.length; offset += 200) {
      threadIds.slice(offset, offset + 200).forEach((threadId) => {
        replyCounts[threadId] = 0;
      });
      for (let replyOffset = 0; ; replyOffset += 1000) {
        const { data: replyRows, error: replyCountError } = await supabase.from("email_message_replies")
          .select("thread_id")
          .in("thread_id", threadIds.slice(offset, offset + 200))
          .eq("direction", "inbound")
          .order("created_at", { ascending: true })
          .order("id", { ascending: true })
          .range(replyOffset, replyOffset + 999);
        if (replyCountError) {
          setFeedback({ success: false, message: `Could not load campaign reply counts: ${replyCountError.message}` });
          replyCountLoadFailed = true;
          break;
        }
        (replyRows ?? []).forEach((reply) => {
          replyCounts[reply.thread_id] = (replyCounts[reply.thread_id] ?? 0) + 1;
        });
        if ((replyRows ?? []).length < 1000) break;
      }
      if (replyCountLoadFailed) break;
    }
    if (!replyCountLoadFailed) {
      if (refreshCampaignHistory) setCampaignReplyCounts(replyCounts);
      else setCampaignReplyCounts((current) => ({ ...current, ...replyCounts }));
    }
    const mailboxRows = await Promise.all(((mailboxMessageResult.data as ImapMessage[] | null) ?? []).map(async (message) => {
      try {
        return { ...message, attachments: await signedAttachments(message.attachments) };
      } catch (error) {
        setFeedback({ success: false, message: error instanceof Error ? error.message : "Could not load inbox attachments." });
        return { ...message, attachments: [] };
      }
    }));
    const foldersByPath = new Map<string, ImapFolder>([["INBOX", { path: "INBOX", specialUse: "\\Inbox" }]]);
    if (configResult.error) {
      setFeedback({ success: false, message: `Could not load SMTP accounts: ${configResult.error.message}` });
    } else {
      setSmtpSchemaWarning(configResult.usingLegacyBaseline);
    }
    if (mailboxMessageResult.error) {
      setMailboxNotice({
        success: false,
        message: `Mailbox messages are temporarily unavailable: ${mailboxMessageResult.error.message}. Campaign conversations are still available. Retry from Main IMAP Inbox, and ensure the IMAP folder migration is applied if this persists.`,
      });
    } else {
      setMailboxNotice((current) => current?.message.startsWith("Mailbox messages are temporarily unavailable") ? null : current);
      setMailboxHasMore(mailboxRows.length === IMAP_MAILBOX_PAGE_SIZE);
      if (!mailboxPagingInitializedRef.current) {
        setMailboxLoadedCount(mailboxRows.length);
        mailboxPagingInitializedRef.current = true;
      } else {
        setMailboxLoadedCount((current) => Math.max(current, mailboxRows.length));
      }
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
    const smtpRows = configResult.data ?? [];
    for (let offset = 1000; smtpRows.length === offset; offset += 1000) {
      const nextPage = await loadMessageSmtpAccounts(offset);
      if (nextPage.error) {
        setFeedback({ success: false, message: `Could not load all SMTP accounts: ${nextPage.error.message}` });
        break;
      }
      if (nextPage.usingLegacyBaseline) setSmtpSchemaWarning(true);
      smtpRows.push(...(nextPage.data ?? []));
      if ((nextPage.data ?? []).length < 1000) break;
    }
    const rateResult = smtpRows.length
      ? await supabase.from("smtp_provider_rate_state")
        .select("smtp_config_id,messages_per_minute,attempts_this_minute,paused_until,hourly_attempts,hourly_window_started_at,pause_reason,connection_failure_count,send_lock_until,adaptive_hourly_limit,health_score,last_adjustment,quarantined_until")
        .in("smtp_config_id", smtpRows.map((row) => row.id))
      : null;
    if (rateResult?.error) {
      setFeedback({ success: false, message: `Could not load SMTP quota status: ${rateResult.error.message}` });
    }
    const nextProviderThrottles = smtpRows.map((account) => {
      const state = rateResult?.data?.find((row) => row.smtp_config_id === account.id);
      return {
        id: account.id,
        host: account.host,
        from_email: account.from_email,
        messages_per_minute: state?.messages_per_minute ?? 1,
        attempts_this_minute: state?.attempts_this_minute ?? 0,
        paused_until: state?.paused_until ?? null,
        hourly_limit: state?.adaptive_hourly_limit ?? account.baseline_hourly_limit,
        provider_ceiling: account.hourly_limit,
        baseline_hourly_limit: account.baseline_hourly_limit,
        hourly_attempts: state?.hourly_attempts ?? 0,
        hourly_window_started_at: state?.hourly_window_started_at ?? null,
        pause_reason: state?.pause_reason ?? null,
        connection_failure_count: state?.connection_failure_count ?? 0,
        send_lock_until: state?.send_lock_until ?? null,
        last_adjustment: state?.last_adjustment ?? "held",
        health_score: state?.health_score ?? 100,
        quarantined_until: state?.quarantined_until ?? null,
      };
    });
    setProviderThrottles(nextProviderThrottles);
    setMessages((messageResult.data as EmailMessage[]) ?? []);
    setLists((listResult.data as SavedList[]) ?? []);
    setSmtpAccounts((current) => current.length === smtpRows.length && current.every((item, index) =>
      item.id === smtpRows[index]?.id &&
      item.host === smtpRows[index]?.host &&
      item.from_email === smtpRows[index]?.from_email &&
      item.imap_host === smtpRows[index]?.imap_host &&
      item.baseline_hourly_limit === smtpRows[index]?.baseline_hourly_limit &&
      item.hourly_limit === smtpRows[index]?.hourly_limit &&
      item.is_active === smtpRows[index]?.is_active
    ) ? current : smtpRows);
    const saved = smtpRows.find((row) => row.is_active) ?? smtpRows[0] ?? null;
    setConfig(saved ? { id: saved.id, from_email: saved.from_email, imap_host: saved.imap_host } : null);
    if (queueResult.error) {
      setFeedback({ success: false, message: `Could not load campaigns: ${queueResult.error.message}` });
    } else {
      if (refreshCampaignHistory) setCampaigns(campaignRows);
      const visibleQueueRows = [...new Map([
        ...campaignRows.slice(0, 25),
        ...queuedCampaignRows,
      ].map((campaign) => [campaign.id, campaign])).values()]
        .sort((left, right) => right.created_at.localeCompare(left.created_at));
      setQueue(visibleQueueRows);
    }
    if (threadResult.error) {
      setFeedback({ success: false, message: threadResult.error.message });
    } else {
      setThreads((current) => {
        if (refreshCampaignHistory) return threadRows;
        const merged = new Map(current.map((thread) => [thread.id, thread]));
        threadRows.forEach((thread) => merged.set(thread.id, thread));
        return [...merged.values()].sort((left, right) => right.last_activity_at.localeCompare(left.last_activity_at));
      });
    }
    if (mailboxEventError) {
      setMailboxNotice({ success: false, message: `Inbox folder and deletion details are temporarily unavailable: ${mailboxEventError.message}` });
    } else {
      const deletedIds = new Set<string>();
      for (const event of mailboxEventRows) {
        if (event.event_type === "user_deleted_thread") {
          deletedIds.add(event.thread_id);
        } else if (event.event_type === "imap_folder") {
          try {
            const detail = JSON.parse(event.detail ?? "{}") as { folder?: unknown };
            if (typeof detail.folder === "string" && detail.folder.trim()) {
              foldersByPath.set(detail.folder, { path: detail.folder, specialUse: null });
            }
          } catch {
            setMailboxNotice({ success: false, message: "An inbox folder record could not be read. Refresh the Main IMAP Inbox or check the inbox sync configuration." });
          }
        }
      }
      setDeletedThreadIds((current) => refreshCampaignHistory ? deletedIds : new Set([...current, ...deletedIds]));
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
    const throttleEvaluationTime = Date.now();
    setDeliveryMetrics((current) => ({
      sent: sentCount.error ? current.sent : sentCount.count ?? 0,
      failed: failedCount.error ? current.failed : failedCount.count ?? 0,
      throttled: queuedCampaignResult.error ? current.throttled : queuedCampaignRows.reduce((total, campaign) => {
        const remaining = Math.max(0, campaign.recipients.length - campaign.total_sent - campaign.total_failed);
        const state = nextProviderThrottles.find((provider) => provider.id === campaign.smtp_config_id);
        const queueSaysThrottled = Boolean(
          campaign.next_batch_at &&
          new Date(campaign.next_batch_at).getTime() > throttleEvaluationTime &&
          (campaign.error?.startsWith("Hourly limit reached") ||
            campaign.error?.startsWith("SMTP provider rate limit reached"))
        );
        const providerIsThrottled = Boolean(
          state?.paused_until &&
          new Date(state.paused_until).getTime() > throttleEvaluationTime &&
          ["hourly_limit", "provider_throttle"].includes(state.pause_reason ?? "")
        );
        return total + (remaining && (queueSaysThrottled || providerIsThrottled) ? remaining : 0);
      }, 0) + (throttledRepliesResult.error ? 0 : throttledRepliesResult.count ?? 0),
      bounces: bounceCount.error ? current.bounces : bounceCount.count ?? 0,
      replied: replyTotal.error ? current.replied : replyTotal.count ?? 0,
      queued: queuedCampaignResult.error
        ? current.queued
        : queuedCampaignRows.reduce((total, campaign) =>
          total + Math.max(0, campaign.recipients.length - campaign.total_sent - campaign.total_failed), 0) +
            (queuedRepliesResult.error ? 0 : queuedRepliesResult.count ?? 0),
    }));
    const latestBounces = (bounceResult.data as BounceEntry[]) ?? [];
    let bouncePageLoadFailed = false;
    for (let offset = 1000; latestBounces.length === offset; offset += 1000) {
      const { data: nextPage, error: pageError } = await supabase.from("smtp_bounce_entries")
        .select("id,campaign_queue_id,message_id,recipient,failure_reason,failure_count,status,first_failed_at,last_failed_at")
        .order("last_failed_at", { ascending: false })
        .range(offset, offset + 999);
      if (pageError) {
        bouncePageLoadFailed = true;
        setFeedback({ success: false, message: `Could not load all bounced recipients: ${pageError.message}` });
        break;
      }
      latestBounces.push(...((nextPage as BounceEntry[] | null) ?? []));
      if ((nextPage ?? []).length < 1000) break;
    }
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
    if (
      !messageResult.error &&
      !listResult.error &&
      !configResult.error &&
      !queueResult.error &&
      !queuedCampaignResult.error &&
      !queuedRepliesResult.error &&
      !throttledRepliesResult.error &&
      !attemptsResult.error &&
      !sentCount.error &&
      !failedCount.error &&
      !bounceResult.error &&
      !bounceCount.error &&
      !bouncePageLoadFailed &&
      !replyTotal.error &&
      !threadResult.error
    ) setCacheReady(true);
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

  useEffect(() => {
    if (!session?.user.id || !cacheReady) return;
    const cache: MessagePageCache = {
      version: MESSAGE_PAGE_CACHE_VERSION,
      userId: session.user.id,
      messages,
      lists,
      config,
      smtpAccounts,
      providerThrottles,
      queue,
      campaigns,
      threads,
      mailboxMessages: mailboxMessages.slice(0, 50).map((message) => ({
        ...message,
        attachments: message.attachments.map(({ name, contentType, size, inline, storagePath, contentId }) => ({
          name, contentType, size, inline, storagePath, ...(contentId ? { contentId } : {}),
        })),
      })),
      mailboxFolders,
      mailboxHasMore: mailboxHasMore || mailboxMessages.length > 50,
      mailboxLoadedCount: Math.min(IMAP_MAILBOX_PAGE_SIZE, Math.max(mailboxLoadedCount, mailboxMessages.length)),
      selectedMailboxFolder,
      campaignReplyCounts,
      deletedThreadIds: [...deletedThreadIds],
      deliveryAttempts,
      deliveryMetrics,
      bounceEntries,
      suppressedRecipients: [...suppressedRecipients],
    };
    try {
      localStorage.setItem(messagePageCacheKey(session.user.id), JSON.stringify(cache));
    } catch (error) {
      setFeedback({
        success: false,
        message: error instanceof Error ? `Messages are available, but this browser could not cache them: ${error.message}` : "Messages are available, but this browser could not cache them.",
      });
    }
  }, [
    campaignReplyCounts,
    campaigns,
    config,
    deliveryAttempts,
    deliveryMetrics,
    deletedThreadIds,
    mailboxFolders,
    mailboxHasMore,
    mailboxLoadedCount,
    mailboxMessages,
    selectedMailboxFolder,
    bounceEntries,
    cacheReady,
    lists,
    messages,
    providerThrottles,
    queue,
    session?.user.id,
    smtpAccounts,
    suppressedRecipients,
    threads,
  ]);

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

    const [repliesResult, eventsResult, replyCountResult] = await Promise.all([
      supabase.from("email_message_replies").select("*").eq("thread_id", threadId).order("created_at", { ascending: true }),
      supabase.from("email_message_events").select("id,thread_id,event_type,detail,occurred_at").eq("thread_id", threadId).order("occurred_at", { ascending: true }),
      supabase.from("email_message_replies").select("id", { count: "exact", head: true }).eq("thread_id", threadId).eq("direction", "inbound"),
    ]);
    if (repliesResult.error || eventsResult.error) {
      setFeedback({ success: false, message: repliesResult.error?.message ?? eventsResult.error?.message ?? "Could not load conversation history." });
      return;
    }
    if (replyCountResult.error) {
      setFeedback({ success: false, message: `Could not refresh this conversation's reply count: ${replyCountResult.error.message}` });
    } else {
      setCampaignReplyCounts((current) => ({ ...current, [threadId]: replyCountResult.count ?? 0 }));
    }
    try {
      const replies = await Promise.all(((repliesResult.data as EmailMessageReply[]) ?? []).map(async (reply) => ({
        ...reply,
        attachments: await signedAttachments(reply.attachments),
      })));
      setThreadReplies(replies);
    } catch (error) {
      setFeedback({ success: false, message: error instanceof Error ? error.message : "Could not load conversation attachments." });
      setThreadReplies((repliesResult.data as EmailMessageReply[]) ?? []);
    }
    setThreadEvents(((eventsResult.data as EmailMessageEvent[]) ?? []).filter((event) =>
      !["imap_folder", "imap_sync_cursor", "user_deleted_thread"].includes(event.event_type)
    ));
  }, []);

  useEffect(() => {
    void loadData(!initialCache);
    const refresh = () => {
      if (document.visibilityState === "visible") {
        void loadData(false, true);
        if (selectedThreadId) void loadThreadReplies(selectedThreadId);
      }
    };
    const poll = () => {
      if (document.visibilityState === "visible") {
        void loadData(false, false);
        if (selectedThreadId) void loadThreadReplies(selectedThreadId);
      }
    };
    const timer = window.setInterval(poll, 10000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [initialCache, loadData, loadThreadReplies, selectedThreadId]);

  const selectThread = useCallback((threadId: string) => {
    if (selectedThreadId === threadId) return;
    replyAttachments.forEach((attachment) => {
      if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
    });
    setSelectedThreadId(threadId);
    setThreadReplies([]);
    setThreadEvents([]);
    setReplyDraft("");
    setReplyDraftHtml("");
    setReplyAttachments([]);
    setReplyTemplateId("");
    setDeliveryLogOpen(false);
    void loadThreadReplies(threadId);
  }, [loadThreadReplies, replyAttachments, selectedThreadId]);

  useEffect(() => {
    const mediaQuery = window.matchMedia("(max-width: 1023px)");
    const updateViewport = () => setIsMobileViewport(mediaQuery.matches);
    updateViewport();
    mediaQuery.addEventListener("change", updateViewport);
    return () => mediaQuery.removeEventListener("change", updateViewport);
  }, []);

  useEffect(() => {
    let campaignId = selectedCampaignId;
    if (campaignId && !campaigns.some((campaign) => campaign.id === campaignId)) {
      campaignId = null;
      setSelectedCampaignId(null);
    }
    if (!campaignId && campaigns.length && !isMobileViewport) {
      campaignId = campaigns[0].id;
      setSelectedCampaignId(campaignId);
    }
    if (!campaignId) return;
    const campaignThreadList = threads
      .filter((thread) => thread.campaign_queue_id === campaignId && !deletedThreadIds.has(thread.id))
      .sort((left, right) => right.last_activity_at.localeCompare(left.last_activity_at));
    if (!isMobileViewport && campaignThreadList.length && !campaignThreadList.some((thread) => thread.id === selectedThreadId)) {
      selectThread(campaignThreadList[0].id);
      return;
    }
    if (!campaignThreadList.length && selectedThreadId && threads.some((thread) => thread.id === selectedThreadId)) {
      setSelectedThreadId(null);
      setThreadReplies([]);
      setThreadEvents([]);
    }
  }, [campaigns, deletedThreadIds, isMobileViewport, selectThread, selectedCampaignId, selectedThreadId, threads]);

  const copyMessageId = async (messageId: string) => {
    try {
      await navigator.clipboard.writeText(messageId);
      setFeedback({ success: true, message: "Message ID copied." });
    } catch (error) {
      setFeedback({ success: false, message: error instanceof Error ? `Could not copy the Message ID: ${error.message}` : "Could not copy the Message ID." });
    }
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
    setDeliveryLogOpen(false);
    setFeedback({ success: true, message: "Campaign conversation deleted." });
  };

  const deleteMailboxMessage = async (message: ImapMessage) => {
    if (!window.confirm(`Delete "${message.subject || "Untitled message"}" from ${message.folder_path}?`)) return;
    const { data, error } = await supabase.functions.invoke<{ success?: boolean; error?: string }>("email-imap-sync", {
      body: { action: "delete_message", message_id: message.id },
    });
    if (error || !data?.success) {
      setMailboxNotice({ success: false, message: error?.message ?? data?.error ?? "Could not delete this inbox message." });
      return;
    }
    setMailboxMessages((current) => current.filter((item) => item.id !== message.id));
    setSelectedMailboxMessageId(null);
    setMailboxNotice({ success: true, message: "Inbox message deleted." });
  };

  const loadOlderMailboxMessages = async () => {
    setLoadingOlderMailboxMessages(true);
    const offset = mailboxLoadedCount;
    const { data, error } = await supabase.from("email_imap_messages")
      .select("id,smtp_config_id,thread_id,folder_path,sender_email,recipient_email,subject,body_text,received_at")
      .is("deleted_at", null)
      .order("received_at", { ascending: false })
      .order("id", { ascending: true })
      .range(offset, offset + IMAP_MAILBOX_PAGE_SIZE - 1);
    setLoadingOlderMailboxMessages(false);
    if (error) {
      setMailboxNotice({ success: false, message: `Could not load older inbox messages: ${error.message}` });
      return;
    }
    const rows = (data as ImapMessage[]) ?? [];
    setMailboxLoadedCount((current) => Math.max(current, offset + rows.length));
    setMailboxMessages((current) => {
      const merged = new Map(current.map((message) => [message.id, message]));
      rows.forEach((message) => merged.set(message.id, message));
      return [...merged.values()].sort((left, right) => right.received_at.localeCompare(left.received_at));
    });
    setMailboxHasMore(rows.length === IMAP_MAILBOX_PAGE_SIZE);
  };

  const sendReply = async () => {
    if (!session || !selectedThreadId || (!replyDraft.trim() && !replyAttachments.length)) return;
    setSendingReply(true);
    try {
      const result = await sendConversationReply(session.access_token, selectedThreadId, replyDraft.trim(), {
        html: replyDraftHtml.trim() || undefined,
        attachments: replyAttachments.map(({ id, name, contentType, base64, inline }) => ({
          id,
          name,
          contentType,
          base64,
          inline,
        })),
      });
      if (!result.success) {
        setFeedback({ success: false, message: result.message });
        await loadThreadReplies(selectedThreadId);
        await loadData(false, false);
        return;
      }
      setReplyDraft("");
      setReplyDraftHtml("");
      replyAttachments.forEach((attachment) => {
        if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
      });
      setReplyAttachments([]);
      setFeedback({ success: true, message: result.message });
      await Promise.all([loadData(), loadThreadReplies(selectedThreadId)]);
    } catch (error) {
      setFeedback({ success: false, message: error instanceof Error ? error.message : "Could not send this reply." });
      await loadThreadReplies(selectedThreadId);
    } finally {
      setSendingReply(false);
    }
  };

  const retryFailedReply = async (reply: EmailMessageReply) => {
    if (!session) return;
    setReplyActionId(reply.id);
    try {
      const result = await retryConversationReply(session.access_token, reply.id);
      setFeedback({ success: result.success, message: result.message });
      if (selectedThreadId) await loadThreadReplies(selectedThreadId);
      await loadData(false, false);
    } catch (error) {
      setFeedback({ success: false, message: error instanceof Error ? error.message : "Could not resend this reply." });
      if (selectedThreadId) await loadThreadReplies(selectedThreadId);
    } finally {
      setReplyActionId(null);
    }
  };

  const deleteFailedReply = async (reply: EmailMessageReply) => {
    if (!session) return;
    setReplyActionId(reply.id);
    try {
      const result = await deleteConversationReply(session.access_token, reply.id);
      setFeedback({ success: result.success, message: result.message });
      if (result.success) {
        setThreadReplies((current) => current.filter((item) => item.id !== reply.id));
        await loadData(false, false);
      } else if (selectedThreadId) {
        await loadThreadReplies(selectedThreadId);
      }
    } catch (error) {
      setFeedback({ success: false, message: error instanceof Error ? error.message : "Could not delete this reply." });
      if (selectedThreadId) await loadThreadReplies(selectedThreadId);
    } finally {
      setReplyActionId(null);
    }
  };

  const syncReplyEditorState = () => {
    const editor = replyEditorRef.current;
    if (!editor) return;
    const safeHtml = sanitizeReplyComposerHtml(editor.innerHTML);
    if (editor.innerHTML !== safeHtml) editor.innerHTML = safeHtml;
    setReplyDraftHtml(safeHtml);
    setReplyDraft(editor.innerText.trim());
  };

  useEffect(() => {
    const editor = replyEditorRef.current;
    if (editor && editor.innerHTML !== replyDraftHtml) editor.innerHTML = replyDraftHtml;
  }, [replyDraftHtml]);

  const applyReplyFormat = (command: string, value?: string) => {
    replyEditorRef.current?.focus();
    document.execCommand(command, false, value);
    syncReplyEditorState();
  };

  const appendReplyHtml = (html: string) => {
    const editor = replyEditorRef.current;
    if (!editor) return;
    editor.focus();
    document.execCommand("insertHTML", false, sanitizeReplyComposerHtml(html));
    syncReplyEditorState();
  };

  const uploadReplyFiles = async (fileList: FileList | null, inlineImages: boolean) => {
    if (!fileList?.length) return;
    const allowedTypes = new Set([
      "image/jpeg", "image/png", "image/gif", "image/webp",
      "application/pdf", "text/plain", "text/csv",
      "application/msword",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ]);
    const selected = Array.from(fileList);
    const existingBytes = replyAttachments.reduce((total, attachment) => total + attachment.size, 0);
    const additions: ReplyAttachment[] = [];
    const errors: string[] = [];
    let totalBytes = existingBytes;
    for (const file of selected) {
      if (!allowedTypes.has(file.type)) {
        errors.push(`${file.name}: unsupported file type`);
        continue;
      }
      if (file.size === 0 || file.size > 4 * 1024 * 1024 || totalBytes + file.size > 6 * 1024 * 1024) {
        errors.push(`${file.name}: attachments must be non-empty, at most 4 MB each, and 6 MB total`);
        continue;
      }
      const id = crypto.randomUUID().replace(/-/g, "");
      const bytes = new Uint8Array(await file.arrayBuffer());
      const previewUrl = file.type.startsWith("image/") ? URL.createObjectURL(file) : null;
      const attachment: ReplyAttachment = {
        id,
        name: file.name.slice(0, 120),
        contentType: file.type,
        size: file.size,
        base64: bytesToBase64(bytes),
        inline: inlineImages && Boolean(previewUrl),
        previewUrl,
      };
      additions.push(attachment);
      totalBytes += file.size;
      if (attachment.inline) {
        appendReplyHtml(`<p><img src="cid:${id}" alt="${attachment.name.replace(/[&"<>]/g, "")}" style="max-width:100%;height:auto"></p>`);
      }
    }
    if (additions.length) {
      setReplyAttachments((current) => [...current, ...additions]);
    }
    if (errors.length) setFeedback({ success: false, message: `${additions.length ? `${additions.length} attachment(s) added. ` : ""}${errors.join("; ")}` });
    else if (additions.length) setFeedback({ success: true, message: `${additions.length} attachment${additions.length === 1 ? "" : "s"} added.` });
  };

  const removeReplyAttachment = (attachment: ReplyAttachment) => {
    if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
    if (attachment.inline) {
      const editor = replyEditorRef.current;
      if (editor) {
        const image = editor.querySelector(`img[src="cid:${attachment.id}"]`);
        image?.parentElement?.remove();
        syncReplyEditorState();
      }
    }
    setReplyAttachments((current) => current.filter((item) => item.id !== attachment.id));
  };

  const insertTemplateIntoReply = (templateId: string) => {
    const template = templateMessages.find((message) => message.id === templateId);
    if (!template) return;
    const content = template.format === "html"
      ? template.body
      : `<p>${template.body.split(/\r?\n/).map((line) => escapeHtml(line) || "<br>").join("<br>")}</p>`;
    appendReplyHtml(sanitizeReplyComposerHtml(content));
    setFeedback({ success: true, message: `Inserted “${template.subject}” into the reply draft.` });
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
    setHtmlPreviewMode("code");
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
    setHtmlPreviewMode("code");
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
    setHtmlPreviewMode("code");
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
    setHtmlPreviewMode("code");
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

  const purgeBouncedRecipients = async (recipients: string[] | null) => {
    if (purgingBounces) return;
    const targetDescription = recipients?.length === 1
      ? recipients[0]
      : "all bounced recipient addresses in your account";
    if (!window.confirm(`Permanently remove ${targetDescription} from your contacts, campaign recipient lists, conversations, and email records?`)) return;
    setPurgingBounces(true);
    try {
      const { data, error } = await supabase.rpc("purge_my_bounced_recipients", {
        p_recipients: recipients,
      });
      if (error) {
        setFeedback({ success: false, message: `Could not remove bounced recipients: ${error.message}` });
        return;
      }
      const count = typeof data?.recipients === "number" ? data.recipients : recipients?.length ?? 0;
      const attachmentPaths = Array.isArray(data?.attachment_paths)
        ? data.attachment_paths.filter((path: unknown): path is string => typeof path === "string")
        : [];
      let attachmentCleanupError = "";
      for (let offset = 0; offset < attachmentPaths.length; offset += 100) {
        const { error: storageError } = await supabase.storage.from("message-attachments")
          .remove(attachmentPaths.slice(offset, offset + 100));
        if (storageError) {
          attachmentCleanupError = storageError.message;
          break;
        }
      }
      await loadData();
      setFeedback({
        success: !attachmentCleanupError,
        message: attachmentCleanupError
          ? `Removed ${count.toLocaleString()} bounced recipient${count === 1 ? "" : "s"} and their account-owned records, but some stored attachments could not be deleted: ${attachmentCleanupError}`
          : `Removed ${count.toLocaleString()} bounced recipient${count === 1 ? "" : "s"} and their account-owned contacts, campaigns, threads, attachments, verification history, and delivery records.`,
      });
    } catch (error) {
      setFeedback({ success: false, message: error instanceof Error ? error.message : "Could not remove bounced recipients." });
    } finally {
      setPurgingBounces(false);
    }
  };

  const deleteBounce = async (id: number) => {
    const entry = bounceEntries.find((item) => item.id === id);
    if (!entry) {
      setFeedback({ success: false, message: "That bounce record is no longer loaded. Refresh the delivery list and try again." });
      return;
    }
    await purgeBouncedRecipients([entry.recipient]);
  };

  const resumeSoftFailures = async (campaignQueueId: string | null) => {
    if (resumingFailures) return;
    setResumingFailures(true);
    try {
      const { data, error } = await supabase.rpc("resume_my_soft_failed_campaigns", {
        p_campaign_queue_id: campaignQueueId,
      });
      if (error) {
        setFeedback({ success: false, message: `Could not resume SMTP delivery: ${error.message}` });
      } else if (typeof data !== "number" || data === 0) {
        setFeedback({ success: false, message: "No retryable soft-failure queue is available. The campaign may already be sending or may have completed." });
      } else {
        setFeedback({ success: true, message: `Resumed ${data} queued campaign${data === 1 ? "" : "s"} through the sequential SMTP dispatcher.` });
        await loadData(false);
        if (campaignQueueId) await processNextBatch();
      }
    } catch (error) {
      setFeedback({ success: false, message: error instanceof Error ? error.message : "Could not resume SMTP delivery." });
    } finally {
      setResumingFailures(false);
    }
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
    setHtmlPreviewMode("code");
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
    if (!session || queueWorkerRef.current) return;
    queueWorkerRef.current = true;
    setProcessingQueue(true);
    try {
      const result = await processQueueBatch(session.access_token);
      setFeedback({ success: result.success, message: result.message });
      await loadData(false, false);
    } catch (error) {
      setFeedback({ success: false, message: error instanceof Error ? error.message : "Could not process the next SMTP queue item." });
    } finally {
      queueWorkerRef.current = false;
      setProcessingQueue(false);
    }
  };

  const activeQueueItems = queue.filter((item) => ["queued", "sending"].includes(item.status.toLowerCase()));
  const activeQueueSignature = activeQueueItems.map((item) => `${item.id}:${item.next_batch_at ?? ""}`).join("|");
  const activeQueueNextAt = activeQueueItems.some((item) => !item.next_batch_at)
    ? ""
    : activeQueueItems.map((item) => item.next_batch_at!).sort()[0] ?? "";

  useEffect(() => {
    if (!session?.access_token || !activeQueueSignature) return;
    let cancelled = false;
    let timer: number | undefined;
    const nextDueAt = activeQueueNextAt ? new Date(activeQueueNextAt).getTime() : Date.now();
    const initialDelay = Number.isFinite(nextDueAt) ? Math.max(0, nextDueAt - Date.now()) : 0;

    const runQueue = async () => {
      if (cancelled) return;
      if (queueWorkerRef.current) {
        timer = window.setTimeout(runQueue, 1000);
        return;
      }
      queueWorkerRef.current = true;
      setProcessingQueue(true);
      let nextDelay = 15_000;
      try {
        const result = await processQueueBatch(session.access_token);
        if (!result.success && !result.message.toLowerCase().includes("no queued batches")) {
          setFeedback({ success: false, message: result.message });
        }
        if (result.next_batch_at) {
          nextDelay = Math.max(1000, new Date(result.next_batch_at).getTime() - Date.now());
        }
        await loadData(false, false);
      } catch (error) {
        setFeedback({ success: false, message: error instanceof Error ? error.message : "Automatic SMTP dispatch could not continue." });
      } finally {
        queueWorkerRef.current = false;
        setProcessingQueue(false);
        if (!cancelled) timer = window.setTimeout(runQueue, nextDelay);
      }
    };

    timer = window.setTimeout(runQueue, initialDelay);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [activeQueueNextAt, activeQueueSignature, loadData, session?.access_token]);

  const syncConfiguredAccounts = useCallback(async (manual: boolean): Promise<boolean> => {
    if (!session?.user.id || syncInProgressRef.current) return true;
    const accounts = smtpAccounts.filter((account) => account.imap_host?.trim());
    if (!accounts.length) return true;
    syncInProgressRef.current = true;
    setSyncingReplies(true);
    if (manual) setMailboxNotice(null);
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
          setMailboxNotice({ success: false, message });
        }
        lastBackgroundSyncErrorRef.current = message;
        return false;
      }
      lastBackgroundSyncErrorRef.current = "";
      if (manual) setMailboxNotice({ success: true, message: `Inbox checked; ${messagesChecked.toLocaleString()} new messages processed.` });
      else setMailboxNotice((current) => current?.message.startsWith("Background inbox sync is retrying") ? null : current);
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
      setMailboxNotice({ success: false, message });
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
        if (lastBackgroundSyncErrorRef.current !== message) setMailboxNotice({ success: false, message });
        lastBackgroundSyncErrorRef.current = message;
        return;
      }
      lastBackgroundSyncErrorRef.current = "";
      setMailboxNotice((current) => current?.message.startsWith("Background inbox sync is retrying") ? null : current);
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

  useEffect(() => {
    if (!session?.user.id) {
      setSavedContacts([]);
      setSavedContactCount(0);
      return;
    }
    let active = true;
    const timer = window.setTimeout(async () => {
      setSavedContactsLoading(true);
      setSavedContactsError("");
      let query = supabase.from("email_contacts")
        .select("id,email,domain,last_seen_at,last_sent_at", { count: "exact" })
        .eq("user_id", session.user.id)
        .order("last_seen_at", { ascending: false, nullsFirst: false })
        .range(savedContactPage * 50, savedContactPage * 50 + 49);
      if (savedContactSearch.trim()) query = query.ilike("email", `%${savedContactSearch.trim()}%`);
      const { data, error, count } = await query;
      if (!active) return;
      setSavedContactsLoading(false);
      if (error) {
        setSavedContactsError(`Could not load saved contacts: ${error.message}`);
        return;
      }
      setSavedContacts((data as SavedContact[]) ?? []);
      setSavedContactCount(count ?? 0);
    }, section === "contacts" ? 0 : 250);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [savedContactPage, savedContactSearch, section, session?.user.id]);

  const threadProfileEmailsKey = useMemo(
    () => [...new Set(threads.map((thread) => thread.recipient_email.toLowerCase()))].sort().join(","),
    [threads],
  );
  useEffect(() => {
    if (!session?.user.id || !threadProfileEmailsKey) {
      setContactProfiles({});
      return;
    }
    let active = true;
    const loadContactProfiles = async () => {
      const emails = threadProfileEmailsKey.split(",");
      const profiles: Record<string, ContactProfile> = {};
      for (let offset = 0; offset < emails.length; offset += 200) {
        const { data, error } = await supabase.from("email_contacts")
          .select("email,domain")
          .eq("user_id", session.user.id)
          .in("email", emails.slice(offset, offset + 200));
        if (error) throw new Error(`Could not load contact profiles: ${error.message}`);
        (data ?? []).forEach((contact) => {
          profiles[contact.email.toLowerCase()] = { email: contact.email, domain: contact.domain };
        });
      }
      if (active) setContactProfiles(profiles);
    };
    void loadContactProfiles().catch((error: unknown) => {
      if (active) setFeedback({ success: false, message: error instanceof Error ? error.message : "Could not load contact profiles." });
    });
    return () => {
      active = false;
    };
  }, [session?.user.id, threadProfileEmailsKey]);

  const templateMessages = messages.filter((message) =>
    message.recipient_type !== "reminder" &&
    (messageOrganizations[message.id] ?? defaultMessageOrganization()).kind === "template");
  const selectedMessage = templateMessages.find((message) => message.id === messageId);
  const failureRecords = buildFailureRecords(deliveryAttempts, bounceEntries);
  const hardBounceRecords = failureRecords.filter(isHardBounceFailure);
  const softFailureRecords = failureRecords.filter((record) => !isHardBounceFailure(record));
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
  const campaignThreads = threads.filter((thread) => !deletedThreadIds.has(thread.id));
  const selectedCampaign = campaigns.find((campaign) => campaign.id === selectedCampaignId) ?? null;
  const selectedCampaignThreads = selectedCampaign
    ? campaignThreads.filter((thread) => thread.campaign_queue_id === selectedCampaign.id)
      .sort((left, right) => right.last_activity_at.localeCompare(left.last_activity_at))
    : [];
  const visibleCampaignThreads = selectedCampaignThreads.filter((thread) => {
    const query = threadSearch.trim().toLowerCase();
    return !query || [thread.subject, thread.recipient_email, thread.body]
      .some((value) => value.toLowerCase().includes(query));
  });
  const visibleCampaigns = campaigns.filter((campaign) => {
    const status = campaign.status.toLowerCase();
    if (campaignStatusFilter === "active" && ["completed", "failed", "cancelled", "stopped"].includes(status)) return false;
    if (campaignStatusFilter === "draft" && status !== "draft") return false;
    const message = messages.find((item) => item.id === campaign.message_id);
    const query = campaignSearch.trim().toLowerCase();
    return !query || [message?.subject ?? "", campaign.status]
      .some((value) => value.toLowerCase().includes(query));
  });
  const campaignReplyCount = selectedCampaignThreads.reduce(
    (total, thread) => total + (campaignReplyCounts[thread.id] ?? 0),
    0,
  );
  const visibleMailboxMessages = mailboxMessages.filter((message) =>
    selectedMailboxFolder === "all" || message.folder_path === selectedMailboxFolder
  );
  const activeConversationThreads = campaignThreads
    .filter((thread) => ["sent", "delivered", "replied", "opened", "clicked"].includes(thread.status.toLowerCase()))
    .filter((thread) => {
      const query = threadSearch.trim().toLowerCase();
      return !query || [thread.subject, thread.recipient_email, thread.body]
        .some((value) => value.toLowerCase().includes(query));
    });
  const threadCountByRecipient = campaignThreads.reduce<Record<string, number>>((counts, thread) => {
    const email = thread.recipient_email.toLowerCase();
    counts[email] = (counts[email] ?? 0) + 1;
    return counts;
  }, {});
  const topSections: Array<{ id: MessageSection; label: string; icon: React.ReactNode; count?: number }> = [
    { id: "conversations", label: "Conversations", icon: <MessageSquare size={14} />, count: campaignThreads.length },
    { id: "reminders", label: "Reminder Inbox", icon: <Inbox size={14} />, count: savedReminders.length },
    { id: "bounces", label: "Bounces & Failures", icon: <AlertCircle size={14} />, count: failureRecords.length },
    { id: "saved", label: "Saved Content", icon: <Inbox size={14} /> },
    { id: "templates", label: "Templates", icon: <FileText size={14} />, count: templateMessages.length },
  ];

  return (
    <div className="message-manager w-full min-w-0 space-y-3 px-3 py-4 sm:px-5 lg:px-6">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-200 pb-3">
        <div className="min-w-0">
          <p className="text-[9px] uppercase tracking-[0.14em] text-neutral-500">Communications</p>
          <h1 className="mt-0.5 text-xl font-bold leading-tight">Messages</h1>
          <p className="mt-1 text-xs text-neutral-500">Manage conversations, delivery health, and reusable templates.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button onClick={() => openDispatch()} className="inline-flex items-center gap-2 rounded-md bg-primary-600 px-3 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-primary-700"><Send size={13} />Send Message</button>
          <button onClick={() => openDispatch()} className="inline-flex items-center gap-2 rounded-md border border-neutral-200 px-3 py-2 text-xs font-medium text-neutral-700 hover:bg-neutral-50"><Plus size={13} />New Campaign</button>
        </div>
      </header>

      <section aria-label="Campaign health" className="message-card flex flex-wrap items-center gap-2 rounded-lg border border-neutral-200 bg-white px-3 py-2">
        <div className="mr-auto min-w-40">
          <h2 className="text-xs font-semibold">Campaign Health at a Glance</h2>
        </div>
        {([
          ["Sent", deliveryMetrics.sent, "blue"],
          ["Failed", deliveryMetrics.failed, "red"],
          ["Bounced", deliveryMetrics.bounces, "red"],
          ["Replies", deliveryMetrics.replied, "green"],
          ["Queued", deliveryMetrics.queued, "neutral"],
          ["Throttled", deliveryMetrics.throttled, "neutral"],
        ] as const).map(([label, count, tone]) => {
          const toneClasses = tone === "blue" ? "border-blue-300 bg-blue-50 text-blue-800"
            : tone === "red" ? "border-red-300 bg-red-50 text-red-800"
              : tone === "green" ? "border-green-300 bg-green-50 text-green-800"
                : "border-neutral-200 bg-neutral-50 text-neutral-600";
          const onClick = label === "Queued" ? () => setShowQueueDetails((show) => !show)
            : label === "Throttled" ? () => setShowThrottleDetails((show) => !show)
              : undefined;
          return <button key={label} type="button" onClick={onClick} aria-expanded={onClick ? (label === "Queued" ? showQueueDetails : showThrottleDetails) : undefined}
            className={`message-health-${tone} inline-flex items-center gap-1 rounded-full border px-2 py-1 text-[10px] ${toneClasses} ${onClick ? "cursor-pointer hover:brightness-95" : "cursor-default"}`}>
            {label === "Sent" ? <Check size={10} /> : label === "Failed" || label === "Bounced" ? <AlertCircle size={10} /> : label === "Replies" ? <MessageSquare size={10} /> : label === "Queued" ? <Clock size={10} /> : <Zap size={10} />}
            <span>{label}: {count.toLocaleString()}</span>
          </button>;
        })}
      </section>

      {showThrottleDetails && <section aria-label="Active SMTP provider throttle limits" className="message-card rounded-2xl border border-neutral-200 bg-white px-5 shadow-sm">
        <h3 className="py-4 text-sm font-semibold">SMTP hourly limits and dispatch status</h3>
        {providerThrottles.length === 0 ? <p className="border-t border-neutral-100 py-4 text-sm text-neutral-500">No active SMTP providers.</p> : <div className="divide-y divide-neutral-100">
          {providerThrottles.map((provider) => {
            const paused = provider.paused_until && new Date(provider.paused_until) > new Date();
            const waitingCount = queue
              .filter((item) => item.smtp_config_id === provider.id && ["queued", "sending"].includes(item.status.toLowerCase()))
              .reduce((total, item) => total + Math.max(0, item.recipients.length - item.total_sent - item.total_failed), 0);
            const pauseMessage = provider.pause_reason === "hourly_limit"
              ? `Hourly limit reached (${provider.hourly_attempts}/${provider.hourly_limit}). Throttled to protect your SMTP — automatically resuming in ${countdownText(provider.paused_until, clockNow)}.`
              : provider.pause_reason === "account_quarantined"
                ? `SMTP account quarantined after repeated DNS or authentication failures. ${waitingCount} queued; retrying in ${countdownText(provider.paused_until, clockNow)}.`
                : provider.pause_reason === "latency"
                  ? `SMTP response latency is high. ${waitingCount} queued; adaptive sending resumes in ${countdownText(provider.paused_until, clockNow)}.`
                    : provider.pause_reason === "provider_throttle"
                      ? `Provider rate-limit response. ${waitingCount} queued; retrying in ${countdownText(provider.paused_until, clockNow)}.`
                      : provider.pause_reason === "connection_error"
                        ? `SMTP connection error; ${waitingCount} queued. Retrying with backoff in ${countdownText(provider.paused_until, clockNow)}.`
                        : null;
            return <article key={provider.id} className="flex flex-wrap items-center justify-between gap-3 border-t border-neutral-100 py-4">
              <div className="min-w-0"><p className="truncate text-sm font-medium text-neutral-800">{provider.from_email}</p><p className="mt-1 truncate text-xs text-neutral-500">{provider.host}</p></div>
              <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-neutral-600">
                <span><strong className="text-neutral-800">{provider.hourly_attempts}/{provider.hourly_limit}</strong> adaptive attempts this UTC hour</span>
                <span>Warm-up {provider.baseline_hourly_limit} · ceiling {provider.provider_ceiling}</span>
                <span><strong className="text-neutral-800">{provider.messages_per_minute}</strong> send slots/min</span>
                <span>{provider.attempts_this_minute} attempts this minute</span>
                <span>Health {Math.round(provider.health_score)}% · {provider.last_adjustment.replace("_", " ")}</span>
                <span className={paused ? "font-medium text-amber-700" : provider.last_adjustment === "throttled_down" || provider.last_adjustment === "quarantined" ? "font-medium text-red-700" : "font-medium text-green-700"}>{paused ? `Paused until ${new Date(provider.paused_until!).toLocaleTimeString()}` : provider.last_adjustment === "throttled_down" || provider.last_adjustment === "quarantined" ? "Needs attention" : "Ready"}</span>
              </div>
              {paused && pauseMessage && <p role="status" className="w-full rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">{pauseMessage}</p>}
            </article>;
          })}
        </div>}
      </section>}

      {smtpSchemaWarning && <p role="status" className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 shadow-sm">
        SMTP accounts loaded with a conservative warm-up baseline because the database migration is pending. Apply the adaptive SMTP migration to enable saved baseline limits.
      </p>}
      {feedback && !modalOpen && <p role={feedback.success ? "status" : "alert"} className={`rounded-xl border p-4 text-sm shadow-sm ${feedback.success ? "border-green-300 bg-green-50 text-green-800" : "border-red-300 bg-red-50 text-red-700"}`}>{feedback.message}</p>}
      <nav aria-label="Message views" className="message-card grid min-w-0 grid-cols-2 gap-1 rounded-lg border border-neutral-200 bg-white p-1.5 sm:flex sm:flex-wrap">
        {topSections.map(({ id, label, icon, count }) => <button
            key={id}
            type="button"
            onClick={() => {
              setSection(id);
              setSelectedThreadId(null);
              setSelectedCampaignId(null);
              setSelectedMailboxMessageId(null);
              setMobileCampaignsOpen(false);
              if (id === "conversations") setConversationView("threads");
            }}
            aria-current={section === id || (id === "saved" && section === "contacts") ? "page" : undefined}
            className={`message-section-tab flex min-w-0 items-center justify-center gap-1.5 rounded-md px-1.5 py-2 text-[10px] font-medium transition-colors sm:shrink-0 sm:justify-start sm:gap-2 sm:px-3 sm:text-[11px] ${section === id || (id === "saved" && section === "contacts") ? "is-active bg-primary-50 text-primary-700" : "text-neutral-500 hover:bg-neutral-50 hover:text-neutral-800"}`}
          >
            <span className="shrink-0">{icon}</span><span className="truncate">{label}</span>
            {typeof count === "number" && <span className="shrink-0 rounded-full bg-neutral-100 px-1.5 py-0.5 text-[9px] text-neutral-500">{count.toLocaleString()}</span>}
          </button>)}
      </nav>
      {showQueueDetails && <section className="message-card rounded-lg border border-neutral-200 bg-white p-3">
        <div className="mb-2 flex items-center justify-between gap-3"><h2 className="text-xs font-semibold">Dispatch Queue</h2><button onClick={processNextBatch} disabled={processingQueue} title="Process next batch" aria-label="Process next batch" className="rounded border border-neutral-200 p-1.5 disabled:opacity-50">{processingQueue ? <Loader2 className="animate-spin" size={14} /> : <Zap size={14} />}</button></div>
        <div className="flex gap-2 overflow-x-auto">
          {queue.map((item) => <div key={item.id} className="min-w-44 flex-1 rounded border border-neutral-200 p-2 text-[10px]">
            {(() => {
              const total = item.recipients.length;
              const completed = Math.min(total, item.total_sent + item.total_failed);
              const percent = total ? Math.min(100, Math.round(completed / total * 100)) : 0;
              const bounced = Math.min(item.total_failed, bounceEntries.filter((entry) => entry.campaign_queue_id === item.id).length);
              const failed = Math.max(0, item.total_failed - bounced);
              const queued = Math.max(0, total - completed);
              return <>
                <div className="flex items-center justify-between gap-2"><span className="font-medium capitalize">{item.status}</span><span className="font-mono text-neutral-500">{completed} / {total}</span><span className="rounded-full bg-primary-50 px-1.5 py-0.5 font-semibold text-primary-700">{percent}%</span></div>
                <div role="progressbar" aria-label={`Campaign dispatch progress ${completed} of ${total}`} aria-valuemin={0} aria-valuemax={total || 1} aria-valuenow={completed} className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-neutral-100">
                  <div className="h-full rounded-full bg-primary-600 transition-[width] duration-500 ease-out" style={{ width: `${percent}%` }} />
                </div>
                <p className="mt-1.5 flex flex-wrap gap-x-2 text-neutral-500">
                  <span>Sent {item.total_sent}</span><span>Failed {failed}</span><span>Bounced {bounced}</span><span>Queued {queued}</span>
                </p>
              </>;
            })()}
            {item.error && <p role="status" className={`mt-1 break-words ${item.error.startsWith("Hourly limit reached") || item.error.startsWith("SMTP provider rate limit reached") ? "text-amber-700" : item.error.startsWith("SMTP connection error") ? "text-red-600" : "text-neutral-600"}`}>
              {item.error}
              {item.next_batch_at && new Date(item.next_batch_at).getTime() > clockNow && <>
                {" "}Resuming in {countdownText(item.next_batch_at, clockNow)}.
              </>}
            </p>}
            {item.status === "completed" && <button onClick={() => openReminder(item)} disabled={busy || loadingReminderId === item.id} className="mt-2 inline-flex items-center gap-1 rounded border border-neutral-200 px-2 py-1 text-[10px]">{loadingReminderId === item.id ? <Loader2 size={11} className="animate-spin" /> : <Send size={11} />}Reminder</button>}
          </div>)}
          {queue.length === 0 && <p className="text-xs text-neutral-500">No queued campaigns.</p>}
        </div>
      </section>}
      <div className="min-w-0">
        {section === "conversations" && conversationView === "threads" && <div className="mb-2 lg:hidden">
          <button type="button" onClick={() => setMobileCampaignsOpen(true)} aria-expanded={mobileCampaignsOpen} aria-controls="mobile-campaign-switcher" className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-neutral-200 bg-white px-3 py-2 text-xs font-semibold text-neutral-700 shadow-sm">
            <FolderOpen size={14} />Campaigns{selectedCampaign ? ` · ${messages.find((message) => message.id === selectedCampaign.message_id)?.subject ?? "Selected"}` : ""}
          </button>
        </div>}
        {mobileCampaignsOpen && section === "conversations" && conversationView === "threads" && <div className="fixed inset-0 z-50 bg-black/45 lg:hidden" onClick={() => setMobileCampaignsOpen(false)}>
          <aside id="mobile-campaign-switcher" role="dialog" aria-modal="true" aria-label="Choose a campaign" className="flex h-full w-[min(88vw,360px)] flex-col border-r border-neutral-200 bg-white shadow-2xl" onClick={(event) => event.stopPropagation()}>
            <header className="flex items-center justify-between gap-2 border-b border-neutral-200 p-4">
              <div><h2 className="text-sm font-semibold">Campaigns</h2><p className="mt-1 text-xs text-neutral-500">{campaigns.length.toLocaleString()} available</p></div>
              <button type="button" onClick={() => setMobileCampaignsOpen(false)} aria-label="Close campaigns" className="rounded-lg border border-neutral-200 p-2"><X size={15} /></button>
            </header>
            <div className="min-h-0 flex-1 divide-y divide-neutral-100 overflow-y-auto">
              {campaigns.map((campaign) => {
                const campaignThreadsForSummary = campaignThreads.filter((thread) => thread.campaign_queue_id === campaign.id);
                const replies = campaignThreadsForSummary.reduce((total, thread) => total + (campaignReplyCounts[thread.id] ?? 0), 0);
                const title = messages.find((message) => message.id === campaign.message_id)?.subject ?? campaignThreadsForSummary[0]?.subject ?? "Untitled campaign";
                const active = !["completed", "failed", "cancelled", "stopped"].includes(campaign.status.toLowerCase());
                return <button key={campaign.id} type="button" onClick={() => {
                  setSelectedCampaignId(campaign.id);
                  setSelectedThreadId(null);
                  setThreadSearch("");
                  setMobileCampaignsOpen(false);
                }} aria-current={campaign.id === selectedCampaignId ? "true" : undefined} className="block w-full p-3 text-left hover:bg-neutral-50">
                  <span className="flex items-start justify-between gap-2"><span className="min-w-0 flex-1 truncate text-xs font-semibold">{title}</span><span className={`shrink-0 rounded-full px-2 py-0.5 text-[9px] font-medium ${active ? "bg-green-50 text-green-700" : campaign.status === "failed" ? "bg-red-50 text-red-700" : "bg-neutral-100 text-neutral-500"}`}>{active ? "Active" : campaign.status}</span></span>
                  <span className="mt-1 block text-[10px] text-neutral-500">{campaignThreadsForSummary.length} threads · {replies} replies</span>
                </button>;
              })}
              {campaigns.length === 0 && <p className="p-4 text-xs text-neutral-500">No campaigns available yet.</p>}
            </div>
          </aside>
        </div>}
        <section className={section === "conversations" && conversationView === "threads"
          ? "grid min-w-0 items-stretch gap-2 lg:grid-cols-[minmax(210px,0.8fr)_minmax(230px,0.9fr)_minmax(0,1.35fr)]"
          : "min-w-0 space-y-6"}>
          {section === "conversations" && conversationView === "threads" && <aside className={`message-card ${selectedThreadId || (isMobileViewport && selectedCampaignId) ? "hidden lg:flex" : "flex"} h-[360px] min-w-0 flex-col overflow-hidden rounded-lg border border-neutral-200 bg-white lg:h-[min(70vh,640px)] lg:min-h-[420px]`}>
            <header className="border-b border-neutral-200 p-3">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-xs font-semibold">Campaigns ({campaigns.length.toLocaleString()})</h2>
                <div className="flex shrink-0 items-center gap-1">
                  <button type="button" onClick={() => { setSection("contacts"); setSelectedThreadId(null); }} aria-label="Open saved contacts" title="Saved contacts" className="rounded p-1.5 text-neutral-500 hover:bg-neutral-100"><Users size={13} /></button>
                  <button type="button" onClick={() => { setConversationView("mailbox"); setSelectedThreadId(null); setSelectedCampaignId(null); }} aria-label="Open main inbox" title="Main inbox" className="rounded p-1.5 text-neutral-500 hover:bg-neutral-100"><Inbox size={13} /></button>
                </div>
              </div>
              <div className="mt-2 flex gap-1">
                <label className="relative min-w-0 flex-1">
                  <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-neutral-400" />
                  <input value={campaignSearch} onChange={(event) => setCampaignSearch(event.target.value)} aria-label="Search campaigns" placeholder="Search campaigns..." className="w-full rounded-md border border-neutral-200 py-2 pl-8 pr-2 text-[10px]" />
                </label>
                <button type="button" onClick={() => { setCampaignSearch(""); setCampaignStatusFilter("all"); }} aria-label="Reset campaign filters" title="Reset filters" className="rounded-md border border-neutral-200 px-2 text-neutral-500 hover:bg-neutral-50"><Filter size={13} /></button>
              </div>
              <div className="mt-2 grid grid-cols-3 gap-1 rounded-md bg-neutral-100 p-0.5">
                {([
                  ["all", "All Campaigns"],
                  ["active", "Active"],
                  ["draft", "Draft"],
                ] as const).map(([filter, label]) => <button key={filter} type="button" onClick={() => setCampaignStatusFilter(filter)} aria-pressed={campaignStatusFilter === filter} className={`rounded px-1 py-1.5 text-[9px] ${campaignStatusFilter === filter ? "bg-white font-medium text-neutral-800 shadow-sm" : "text-neutral-500"}`}>{label}</button>)}
              </div>
            </header>
            <div className="min-h-0 flex-1 divide-y divide-neutral-100 overflow-y-auto">
              {visibleCampaigns.length === 0 ? <p className="p-4 text-[10px] text-neutral-500">{campaigns.length ? "No campaigns match these filters." : "Campaigns will appear here after messages are queued."}</p>
                  : visibleCampaigns.map((campaign) => {
                    const campaignThreadsForSummary = campaignThreads.filter((thread) => thread.campaign_queue_id === campaign.id);
                    const campaignMessage = messages.find((message) => message.id === campaign.message_id);
                    const replies = campaignThreadsForSummary.reduce((total, thread) => total + (campaignReplyCounts[thread.id] ?? 0), 0);
                    const title = campaignMessage?.subject ?? campaignThreadsForSummary[0]?.subject ?? "Untitled campaign";
                    const latestActivity = campaignThreadsForSummary[0]?.last_activity_at ?? campaign.updated_at;
                    const active = !["completed", "failed", "cancelled", "stopped"].includes(campaign.status.toLowerCase());
                    return <button key={campaign.id} type="button" onClick={() => { setSelectedCampaignId(campaign.id); setThreadSearch(""); }} aria-current={campaign.id === selectedCampaignId ? "true" : undefined} className={`block w-full border-l-2 p-2.5 text-left transition-colors ${campaign.id === selectedCampaignId ? "border-l-primary-500 bg-primary-50" : "border-l-transparent hover:bg-neutral-50"}`}>
                      <span className="flex items-start justify-between gap-2"><span className="min-w-0 flex-1 truncate text-[11px] font-semibold">{title}</span><span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[9px] font-medium ${active ? "bg-green-50 text-green-700" : campaign.status === "failed" ? "bg-red-50 text-red-700" : "bg-neutral-100 text-neutral-500"}`}>{active ? "Active" : campaign.status}</span></span>
                      <span className="mt-1 block truncate text-[9px] text-neutral-500">{campaign.total_sent.toLocaleString()} sent, {replies.toLocaleString()} replies, {campaign.total_failed.toLocaleString()} failed</span>
                      <span className="mt-1 block text-right text-[9px] text-neutral-400">Latest: {new Date(latestActivity).toLocaleString()}</span>
                    </button>;
                  })}
            </div>
          </aside>}
          {section === "conversations" && conversationView === "threads" && <section className={`message-card ${selectedThreadId || (isMobileViewport && !selectedCampaignId) ? "hidden lg:flex" : "flex"} h-[360px] min-w-0 flex-col overflow-hidden rounded-lg border border-neutral-200 bg-white lg:h-[min(70vh,640px)] lg:min-h-[420px]`}>
            <header className="border-b border-neutral-200 p-3">
              <div className="flex items-center gap-2">
                {isMobileViewport && selectedCampaign && <button type="button" onClick={() => { setSelectedCampaignId(null); setSelectedThreadId(null); }} aria-label="Back to campaigns" className="shrink-0 rounded border border-neutral-200 p-1.5"><ArrowLeft size={13} /></button>}
                <h2 className="truncate text-xs font-semibold">{selectedCampaign ? `${messages.find((message) => message.id === selectedCampaign.message_id)?.subject ?? "Campaign"} — Campaign Threads (${new Set(selectedCampaignThreads.map((thread) => thread.recipient_email.toLowerCase())).size} Contacts)` : "Campaign Threads"}</h2>
              </div>
              <p className="mt-1 truncate text-[9px] text-neutral-500">{selectedCampaign ? `${selectedCampaign.status === "completed" ? "Completed" : "Active"} · ${campaignReplyCount.toLocaleString()} Replies · ${selectedCampaign.total_sent.toLocaleString()} Sent` : "Select a campaign to view its contacts."}</p>
              <label className="relative mt-2 block">
                <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-neutral-400" />
                <input value={threadSearch} onChange={(event) => setThreadSearch(event.target.value)} aria-label="Search campaign contacts" placeholder={`Search contacts${selectedCampaign ? ` in ${messages.find((message) => message.id === selectedCampaign.message_id)?.subject ?? "campaign"}` : ""}...`} className="w-full rounded-md border border-neutral-200 py-2 pl-8 pr-2 text-[10px]" />
              </label>
            </header>
            <div className="min-h-0 flex-1 divide-y divide-neutral-100 overflow-y-auto">
              {!selectedCampaign ? <p className="p-4 text-[10px] text-neutral-500">Choose a campaign to view contacts.</p>
                  : visibleCampaignThreads.length === 0 ? <p className="p-4 text-[10px] text-neutral-500">{selectedCampaignThreads.length ? "No contacts match this search." : "This campaign has no recipient conversations yet."}</p>
                    : visibleCampaignThreads.map((thread) => {
                      const email = thread.recipient_email.toLowerCase();
                      const domain = contactProfiles[email]?.domain ?? emailDomain(thread.recipient_email);
                      const company = companyForDomain(domain);
                      const replies = campaignReplyCounts[thread.id] ?? 0;
                      return <button key={thread.id} type="button" onClick={() => selectThread(thread.id)} aria-current={thread.id === selectedThreadId ? "true" : undefined} className={`flex w-full items-start gap-2 border-l-2 p-2.5 text-left transition-colors ${thread.id === selectedThreadId ? "border-l-primary-500 bg-primary-50" : "border-l-transparent hover:bg-neutral-50"}`}>
                        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary-100 text-[10px] font-semibold text-primary-800">{initialsForEmail(thread.recipient_email)}</span>
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center justify-between gap-2"><span className="truncate text-[10px] font-semibold">{displayNameForEmail(thread.recipient_email)}</span><span className="rounded-full bg-neutral-100 px-1.5 py-0.5 text-[9px] text-neutral-500">{thread.status === "replied" ? "Replied" : "Active"}</span></span>
                          <span className="mt-0.5 block truncate text-[9px] text-neutral-500">{company ? `${company} · ` : ""}{domain}</span>
                          <span className="mt-1 block truncate text-[9px] text-neutral-500">{thread.body.replace(/<[^>]*>/g, " ").slice(0, 120)}</span>
                          <span className={`mt-1 inline-block rounded-full px-1.5 py-0.5 text-[9px] ${replies ? "bg-green-50 text-green-700" : "bg-neutral-100 text-neutral-500"}`}>{replies ? `Replied · ${replies} msg${replies === 1 ? "" : "s"}` : "No reply yet"}</span>
                        </span>
                      </button>;
                    })}
            </div>
          </section>}
          {(section === "templates" || section === "saved") && editorOpen && (
          <div className="message-card rounded-2xl border border-neutral-200 bg-white p-6 shadow-sm">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3"><h2 className="flex items-center gap-2 font-semibold"><FileText size={17} />{editing ? `Edit ${contentKind === "snippet" ? "saved content" : "template"}` : `New ${contentKind === "snippet" ? "saved content" : "template"}`}</h2>{contentKind === "template" && <div className="inline-flex rounded-lg bg-neutral-100 p-1" role="group" aria-label="Message format">
              <button onClick={() => { setFormat("text"); setHtmlPreviewMode("code"); }} aria-pressed={format === "text"} className={`rounded-md px-3 py-1.5 text-xs font-medium ${format === "text" ? "bg-white text-primary-700 shadow-sm" : "text-neutral-500"}`}>Plain text</button>
              <button onClick={() => { setFormat("html"); setHtmlPreviewMode("code"); }} aria-pressed={format === "html"} className={`rounded-md px-3 py-1.5 text-xs font-medium ${format === "html" ? "bg-white text-primary-700 shadow-sm" : "text-neutral-500"}`}>HTML</button>
            </div>}{editing && <button onClick={cancelEdit} title="Cancel editing" aria-label="Cancel editing"><X size={17} /></button>}</div>
            <div className="space-y-3">
              <label className="block text-sm font-medium">{contentKind === "snippet" ? "Content name" : "Message subject"}<input value={subject} onChange={(event) => setSubject(event.target.value)} className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2.5 text-sm" /></label>
              <label className="block text-sm font-medium">Category<input value={category} onChange={(event) => setCategory(event.target.value)} placeholder="e.g. Follow-up, Introduction, Product update" className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2.5 text-sm" /></label>
              <label className="block text-sm font-medium">Tags<input value={tagInput} onChange={(event) => setTagInput(event.target.value)} placeholder="Comma-separated tags" className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2.5 text-sm" /></label>
              {contentKind === "template" && format === "html" ? (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <label htmlFor="template-html-code" className="text-sm font-medium">HTML code</label>
                    <div role="group" aria-label="HTML template view" className="inline-flex rounded-lg border border-neutral-200 bg-white p-1">
                      <button type="button" onClick={() => setHtmlPreviewMode("code")} aria-pressed={htmlPreviewMode === "code"} className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium ${htmlPreviewMode === "code" ? "bg-primary-50 text-primary-700" : "text-neutral-600 hover:bg-neutral-50"}`}>
                        <FileText size={14} />Code / Edit
                      </button>
                      <button type="button" onClick={() => setHtmlPreviewMode("preview")} aria-pressed={htmlPreviewMode === "preview"} className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium ${htmlPreviewMode === "preview" ? "bg-primary-50 text-primary-700" : "text-neutral-600 hover:bg-neutral-50"}`}>
                        <Eye size={14} />Preview
                      </button>
                    </div>
                  </div>
                  {htmlPreviewMode === "code" ? (
                    <textarea id="template-html-code" name="htmlCode" aria-label="HTML code" spellCheck={false} placeholder={"<!doctype html>\n<html>\n  <body>\n    <p>Your message</p>\n  </body>\n</html>"} rows={14} value={body} onChange={(event) => setBody(event.target.value)} className="w-full resize-y rounded-lg border border-neutral-200 px-3 py-2.5 font-mono text-sm" />
                  ) : <HtmlEmailPreview html={body} subject={subject} />}
                </div>
              ) : (
                <label className="block text-sm font-medium">
                  {contentKind === "snippet" ? "Reusable content" : "Message body"}
                  <textarea name="messageBody" aria-label={contentKind === "snippet" ? "Reusable content" : "Message body"} spellCheck rows={7} placeholder={contentKind === "snippet" ? "Write reusable text content" : "Write your message"} value={body} onChange={(event) => setBody(event.target.value)} className="mt-1.5 w-full resize-y rounded-lg border border-neutral-200 px-3 py-2.5 text-sm" />
                </label>
              )}
              <button onClick={() => void saveTemplate()} disabled={busy} className="inline-flex items-center gap-2 rounded-lg bg-primary-600 px-4 py-2.5 text-sm font-medium text-white disabled:opacity-50">{busy ? <Loader2 className="animate-spin" size={16} /> : editing ? <Check size={16} /> : <Plus size={16} />}{editing ? "Save changes" : `Save ${contentKind === "snippet" ? "content" : "template"}`}</button>
            </div>
          </div>
          )}

          {section === "saved" && (
          <div className="message-card overflow-hidden rounded-2xl border border-neutral-200 bg-white shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-200 p-5"><div><h2 className="font-semibold">Saved Content</h2><p className="mt-1 text-xs text-neutral-500">Reusable copy snippets organized by category and tags.</p></div><div className="flex items-center gap-2"><button type="button" onClick={() => setSection("contacts")} className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-200 px-3 py-2 text-xs font-medium"><Users size={14} />Saved Contacts</button><button onClick={() => void loadData()} title="Refresh saved content" aria-label="Refresh saved content" className="rounded p-2 hover:bg-neutral-100"><RefreshCw size={16} /></button><button onClick={() => startContentEditor("snippet")} className="inline-flex items-center gap-2 rounded-lg bg-primary-600 px-3 py-2 text-sm font-medium text-white"><Plus size={15} />New content</button></div></div>
            <div className="flex flex-wrap gap-3 border-b border-neutral-200 p-4">
              <input value={contentSearch} onChange={(event) => setContentSearch(event.target.value)} placeholder="Search saved content, categories, and tags" aria-label="Search saved content" className="min-w-52 flex-1 rounded-lg border border-neutral-200 px-3 py-2 text-sm" />
              <select value={contentCategoryFilter} onChange={(event) => setContentCategoryFilter(event.target.value)} aria-label="Filter saved content by category" className="rounded-lg border border-neutral-200 bg-white px-3 py-2 text-sm"><option value="all">All categories</option>{moduleCategories.map((value) => <option key={value} value={value}>{value}</option>)}</select>
            </div>
            <p className="border-b border-neutral-100 px-5 py-3 text-xs text-neutral-500">Category and tag organization is saved in this browser; message content remains in your existing account library.</p>
            {loading ? <NetvantagePreloader statusText="Loading message templates..." /> : moduleMessages.length === 0 ? <p className="p-8 text-sm text-neutral-500">{messages.length ? "No saved content matches this filter yet." : "Save reusable content to build your library."}</p> : <div className="divide-y divide-neutral-100">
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
            {loading ? <NetvantagePreloader statusText="Loading message templates..." /> : moduleMessages.length === 0 ? <p className="p-8 text-sm text-neutral-500">{messages.length ? "No templates match this filter." : "Create a template to start a campaign."}</p> : <div className="divide-y divide-neutral-100">
              {moduleMessages.map((message) => {
                const organization = organizationFor(message);
                return <article key={message.id} className="p-5">
                  <div className="flex items-start justify-between gap-4"><div className="min-w-0"><div className="mb-1 text-[10px] font-medium uppercase tracking-wide text-neutral-400">Message subject</div><div className="flex flex-wrap items-center gap-2"><h3 className="truncate font-medium">{message.subject}</h3><span className="shrink-0 rounded bg-neutral-100 px-2 py-0.5 text-[10px] uppercase text-neutral-500">{message.format ?? "text"}</span><span className="inline-flex items-center gap-1 rounded-full bg-primary-50 px-2 py-0.5 text-[10px] font-medium text-primary-700"><Tag size={11} />{organization.category}</span></div><p className="mt-2 line-clamp-3 whitespace-pre-wrap text-sm text-neutral-500">{message.body}</p><div className="mt-2 flex flex-wrap gap-1.5">{organization.tags.map((tag) => <span key={tag} className="rounded-full border border-neutral-200 px-2 py-0.5 text-[10px] text-neutral-500">{tag}</span>)}</div><p className="mt-2 text-xs text-neutral-400">Updated {new Date(message.updated_at).toLocaleString()}</p></div><div className="flex shrink-0 flex-wrap gap-1">
                    {message.format?.toLowerCase() === "html" && <button type="button" onClick={() => setPreviewSavedTemplate(message)} aria-label={`Preview template ${message.subject || "without a subject"}`} title="Preview template" className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-200 px-2.5 py-2 text-xs font-medium text-neutral-700 hover:border-primary-300 hover:text-primary-700"><Eye size={14} />Preview</button>}
                    <button onClick={() => editTemplate(message)} aria-label="Edit template" title="Edit template" className="p-2 text-neutral-500 hover:text-primary-600"><Edit2 size={16} /></button><button onClick={() => void deleteTemplate(message.id)} aria-label="Delete template" title="Delete template" className="p-2 text-neutral-500 hover:text-red-600"><Trash2 size={16} /></button>
                  </div></div>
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
            <header className="flex flex-wrap items-center justify-between gap-4 border-b border-neutral-200 p-5">
              <div>
                <h2 className="font-semibold">Bounces &amp; Failures</h2>
                <p className="mt-1 text-sm text-neutral-500">Permanent recipient bounces are separated from temporary SMTP and network failures.</p>
                <div className="mt-3 flex flex-wrap gap-2 text-xs"><span className="rounded-full bg-red-50 px-3 py-1.5 font-medium text-red-700">Hard bounces: {hardBounceRecords.length.toLocaleString()}</span><span className="rounded-full bg-amber-50 px-3 py-1.5 font-medium text-amber-800">Soft failures: {softFailureRecords.length.toLocaleString()}</span><span className="rounded-full bg-neutral-100 px-3 py-1.5 font-medium text-neutral-700">All bounce entries: {deliveryMetrics.bounces.toLocaleString()}</span></div>
                <p className="mt-2 text-xs text-neutral-400">Soft failures use the latest 100 SMTP attempts; all hard-bounce records are listed.</p>
              </div>
              <div className="flex flex-wrap gap-2">
                <button type="button" onClick={() => void purgeBouncedRecipients(null)} disabled={purgingBounces || bounceEntries.length === 0} className="inline-flex items-center gap-2 rounded-lg border border-red-200 px-3 py-2 text-xs font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50">
                  {purgingBounces ? <Loader2 className="animate-spin" size={14} /> : <Trash2 size={14} />}Delete All Bounced
                </button>
                <button type="button" onClick={() => void resumeSoftFailures(null)} disabled={resumingFailures || softFailureRecords.length === 0} className="inline-flex items-center gap-2 rounded-lg bg-primary-600 px-3 py-2 text-xs font-semibold text-white hover:bg-primary-700 disabled:opacity-50">
                  {resumingFailures ? <Loader2 className="animate-spin" size={14} /> : <RefreshCw size={14} />}Continue Sending
                </button>
              </div>
            </header>
            {loading ? <NetvantagePreloader statusText="Loading delivery diagnostics..." /> : <>
              <section aria-labelledby="hard-bounces-heading" className="border-b border-neutral-200">
                <header className="border-b border-neutral-100 bg-red-50/50 px-5 py-3"><h3 id="hard-bounces-heading" className="text-sm font-semibold text-red-800">Hard Bounces <span className="text-xs font-normal text-red-700">({hardBounceRecords.length})</span></h3><p className="mt-1 text-xs text-red-700">Invalid, inactive, or unreachable addresses. Removing one purges only your account’s matching records.</p></header>
                {hardBounceRecords.length === 0 ? <p className="p-5 text-sm text-neutral-500">No hard bounces recorded.</p> : <div className="divide-y divide-neutral-100">
                  {hardBounceRecords.map((record) => {
                    const suppressed = suppressedRecipients.has(record.recipient.toLowerCase());
                    return <article key={record.key} className="flex flex-col gap-3 p-5 sm:flex-row sm:items-start sm:justify-between">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2"><p className="break-all font-mono text-sm font-medium">{record.recipient}</p>{record.bounceEntry && <span className={`text-xs font-medium ${record.bounceEntry.status === "new" ? "text-amber-700" : "text-green-700"}`}>{record.bounceEntry.status}</span>}</div>
                        <p className="mt-2 break-words text-sm text-neutral-700">{record.reason}</p>
                        <p className="mt-2 text-xs text-neutral-500">{record.failureCount} recorded failure{record.failureCount === 1 ? "" : "s"} · Last {record.lastFailedAt ? new Date(record.lastFailedAt).toLocaleString() : "time unavailable"}</p>
                        {suppressed && <p className="mt-2 text-xs font-medium text-green-700">Saved contact is suppressed from future sends.</p>}
                      </div>
                      <div className="flex shrink-0 flex-wrap items-center gap-2">
                        {record.bounceEntry && <>
                          <button onClick={() => void markBounceReviewed(record.bounceEntry!)} title={record.bounceEntry.status === "new" ? "Mark reviewed" : "Mark unreviewed"} className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-200 px-3 py-2 text-xs font-medium hover:border-primary-300">{record.bounceEntry.status === "new" ? <CheckCircle2 size={14} /> : <Clock size={14} />}{record.bounceEntry.status === "new" ? "Mark reviewed" : "Reviewed"}</button>
                          <button onClick={() => void deleteBounce(record.bounceEntry!.id)} disabled={purgingBounces} title="Remove bounced recipient and its account records" aria-label="Delete bounced recipient" className="inline-flex items-center gap-1.5 rounded-lg border border-red-200 px-3 py-2 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50"><Trash2 size={14} />Delete</button>
                        </>}
                        {!suppressed && <button onClick={() => void suppressRecipient(record.recipient)} className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-200 px-3 py-2 text-xs font-medium text-neutral-700 hover:border-red-300"><X size={14} />Suppress</button>}
                      </div>
                    </article>;
                  })}
                </div>}
              </section>
              <section aria-labelledby="soft-failures-heading">
                <header className="border-b border-neutral-100 bg-amber-50/50 px-5 py-3"><h3 id="soft-failures-heading" className="text-sm font-semibold text-amber-900">Soft Failures <span className="text-xs font-normal text-amber-800">({softFailureRecords.length})</span></h3><p className="mt-1 text-xs text-amber-800">Temporary SMTP errors, timeouts, and throttling remain in the queue and can be resumed safely.</p></header>
                {softFailureRecords.length === 0 ? <p className="p-5 text-sm text-neutral-500">No retryable soft failures recorded.</p> : <div className="divide-y divide-neutral-100">
                  {softFailureRecords.map((record) => <article key={record.key} className="flex flex-col gap-3 p-5 sm:flex-row sm:items-start sm:justify-between">
                    <div className="min-w-0 flex-1">
                      <p className="break-all font-mono text-sm font-medium">{record.recipient}</p>
                      <p className="mt-2 break-words text-sm text-neutral-700">{record.reason}</p>
                      <p className="mt-2 text-xs text-neutral-500">{record.failureCount} recorded attempt{record.failureCount === 1 ? "" : "s"} · Last {record.lastFailedAt ? new Date(record.lastFailedAt).toLocaleString() : "time unavailable"}</p>
                    </div>
                    <button type="button" onClick={() => void resumeSoftFailures(record.campaignQueueId)} disabled={resumingFailures || !record.campaignQueueId} className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg border border-primary-200 px-3 py-2 text-xs font-semibold text-primary-700 hover:bg-primary-50 disabled:opacity-50">
                      {resumingFailures ? <Loader2 className="animate-spin" size={14} /> : <RefreshCw size={14} />}Resend
                    </button>
                  </article>)}
                </div>}
              </section>
            </>}
          </section>}

          {section === "contacts" && <section className="message-card overflow-hidden rounded-2xl border border-neutral-200 bg-white shadow-sm">
            <header className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-200 p-5">
              <div className="flex items-center gap-2"><button type="button" onClick={() => setSection("saved")} aria-label="Back to saved content" className="rounded border border-neutral-200 p-1.5"><ArrowLeft size={14} /></button><div><h2 className="font-semibold">Saved Contacts</h2><p className="mt-1 text-xs text-neutral-500">{savedContactCount.toLocaleString()} contacts in your account.</p></div></div>
              <label className="relative min-w-0 flex-1 sm:max-w-sm">
                <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-neutral-400" />
                <input value={savedContactSearch} onChange={(event) => { setSavedContactSearch(event.target.value); setSavedContactPage(0); }} aria-label="Search saved contacts" placeholder="Search email address" className="w-full rounded-lg border border-neutral-200 py-2.5 pl-9 pr-3 text-sm" />
              </label>
            </header>
            {savedContactsError && <p role="alert" className="m-4 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">{savedContactsError}</p>}
            {savedContactsLoading ? <NetvantagePreloader statusText="Loading saved contacts..." />
              : savedContacts.length === 0 ? <p className="p-8 text-center text-sm text-neutral-500">No saved contacts match this search.</p>
              : <div className="divide-y divide-neutral-100">
                {savedContacts.map((contact) => {
                  const priorThreads = threadCountByRecipient[contact.email.toLowerCase()] ?? 0;
                  const domain = contact.domain ?? emailDomain(contact.email);
                  const company = companyForDomain(domain);
                  return <article key={contact.id} className="flex flex-wrap items-center gap-3 p-4">
                    <span aria-hidden="true" className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary-100 text-xs font-semibold text-primary-800">{initialsForEmail(contact.email)}</span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium">{displayNameForEmail(contact.email)}</p>
                      <p className="truncate font-mono text-xs text-neutral-500">{contact.email}</p>
                      <p className="mt-1 text-xs text-neutral-400">{company ? `${company} · ` : ""}{domain} · {priorThreads} prior thread{priorThreads === 1 ? "" : "s"}</p>
                    </div>
                    {campaignThreads.find((thread) => thread.recipient_email.toLowerCase() === contact.email.toLowerCase()) && <button type="button" onClick={() => {
                      const thread = campaignThreads.find((item) => item.recipient_email.toLowerCase() === contact.email.toLowerCase());
                      if (thread) { setSection("conversations"); setConversationView("threads"); selectThread(thread.id); }
                    }} className="rounded-lg border border-neutral-200 px-3 py-2 text-xs font-medium text-neutral-700 hover:border-primary-300 hover:text-primary-700">Open conversation</button>}
                  </article>;
                })}
              </div>}
            {savedContactCount > 50 && <footer className="flex items-center justify-between gap-3 border-t border-neutral-200 p-4">
              <button type="button" disabled={savedContactPage === 0} onClick={() => setSavedContactPage((page) => page - 1)} className="rounded-lg border border-neutral-200 px-3 py-2 text-sm disabled:opacity-40">Previous</button>
              <span className="text-xs text-neutral-500">Page {savedContactPage + 1} of {Math.ceil(savedContactCount / 50)}</span>
              <button type="button" disabled={(savedContactPage + 1) * 50 >= savedContactCount} onClick={() => setSavedContactPage((page) => page + 1)} className="rounded-lg border border-neutral-200 px-3 py-2 text-sm disabled:opacity-40">Next</button>
            </footer>}
          </section>}

          {section === "campaigns" && <section className="message-card overflow-hidden rounded-2xl border border-neutral-200 bg-white shadow-sm">
            <header className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-200 p-5"><div><h2 className="font-semibold">Campaigns</h2><p className="mt-1 text-xs text-neutral-500">Campaign delivery status and recipient conversation history.</p></div><button type="button" onClick={() => void loadData(false)} className="rounded-lg border border-neutral-200 p-2" aria-label="Refresh campaigns"><RefreshCw size={16} /></button></header>
            {selectedCampaignId ? <div>
              <div className="flex flex-wrap items-center gap-3 border-b border-neutral-200 p-4">
                <button type="button" onClick={() => setSelectedCampaignId(null)} className="rounded-lg border border-neutral-200 p-2" aria-label="Back to campaigns"><ArrowLeft size={16} /></button>
                <div className="min-w-0 flex-1"><h3 className="truncate text-sm font-semibold">{messages.find((message) => message.id === selectedCampaign?.message_id)?.subject ?? "Campaign recipients"}</h3><p className="text-xs text-neutral-500">{selectedCampaign?.total_sent ?? 0} sent · {selectedCampaign?.total_failed ?? 0} failed</p></div>
                <ReplyCountBadge count={campaignReplyCount} />
              </div>
              {selectedCampaignThreads.length === 0 ? <p className="p-8 text-center text-sm text-neutral-500">No recipient conversation records are available for this campaign yet.</p> : <div className="divide-y divide-neutral-100">
                {selectedCampaignThreads.map((thread) => {
                  const email = thread.recipient_email.toLowerCase();
                  const profile = contactProfiles[email];
                  return <button key={thread.id} type="button" onClick={() => { setSection("conversations"); setConversationView("threads"); selectThread(thread.id); }} className="flex w-full items-center gap-3 p-4 text-left hover:bg-neutral-50">
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary-100 text-xs font-semibold text-primary-800">{initialsForEmail(thread.recipient_email)}</span>
                    <span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium">{displayNameForEmail(thread.recipient_email)}</span><span className="block truncate text-xs text-neutral-500">{profile?.domain ?? emailDomain(thread.recipient_email)} · {threadCountByRecipient[email] ?? 1} prior thread{(threadCountByRecipient[email] ?? 1) === 1 ? "" : "s"}</span></span>
                    <ReplyCountBadge count={campaignReplyCounts[thread.id] ?? 0} />
                    <span className="rounded-full bg-neutral-100 px-2 py-1 text-[10px] capitalize text-neutral-600">{thread.status}</span>
                  </button>;
                })}
              </div>}
            </div> : campaigns.length === 0 ? <p className="p-8 text-center text-sm text-neutral-500">Campaigns will appear here after messages are queued.</p>
              : <div className="divide-y divide-neutral-100">{campaigns.map((campaign) => {
                const campaignThreadsForSummary = campaignThreads.filter((thread) => thread.campaign_queue_id === campaign.id);
                const campaignMessage = messages.find((message) => message.id === campaign.message_id);
                const replies = campaignThreadsForSummary.reduce((total, thread) => total + (campaignReplyCounts[thread.id] ?? 0), 0);
                const firstRecipient = campaignThreadsForSummary[0]?.recipient_email;
                const profile = firstRecipient ? contactProfiles[firstRecipient.toLowerCase()] : null;
                const firstRecipientDomain = firstRecipient ? (profile?.domain ?? emailDomain(firstRecipient)) : "";
                const firstRecipientCompany = firstRecipient ? companyForDomain(firstRecipientDomain) : "";
                return <button key={campaign.id} type="button" onClick={() => setSelectedCampaignId(campaign.id)} className="block w-full p-4 text-left transition-colors hover:bg-neutral-50">
                  <span className="flex flex-wrap items-start justify-between gap-3"><span className="min-w-0 flex-1"><span className="block truncate text-sm font-semibold">{campaignMessage?.subject ?? "Untitled campaign"}</span><span className="mt-1 block text-xs text-neutral-500">{new Date(campaign.created_at).toLocaleString()}</span></span><span className="rounded-full bg-neutral-100 px-2.5 py-1 text-[10px] font-semibold capitalize text-neutral-600">{campaign.status}</span></span>
                  {firstRecipient && <span className="mt-3 flex items-center gap-2 text-xs text-neutral-500"><span className="flex h-7 w-7 items-center justify-center rounded-full bg-primary-100 font-semibold text-primary-800">{initialsForEmail(firstRecipient)}</span>{displayNameForEmail(firstRecipient)} · {firstRecipientCompany ? `${firstRecipientCompany} · ` : ""}{firstRecipientDomain} · {threadCountByRecipient[firstRecipient.toLowerCase()] ?? 1} prior thread(s)</span>}
                  <span className="mt-3 flex flex-wrap gap-x-5 gap-y-2 text-xs text-neutral-600"><span><strong>{campaign.total_sent.toLocaleString()}</strong> sent</span><span>{campaign.total_failed.toLocaleString()} failed</span>{replies > 0 && <span className="inline-flex items-center gap-1"><ReplyCountBadge count={replies} /> replies</span>}</span>
                </button>;
              })}</div>}
          </section>}

          {section === "conversations" && (conversationView === "mailbox" || conversationView === "threads") && <section className={`message-card min-w-0 rounded-lg border border-neutral-200 bg-white shadow-sm ${conversationView === "threads" ? `${isMobileViewport && !selectedThreadId ? "hidden lg:flex" : "flex"} min-h-[640px] flex-col overflow-visible lg:h-[min(88vh,920px)] lg:min-h-[760px] lg:overflow-hidden` : "overflow-hidden"}`}>
            {selectedThreadId ? (() => {
              const thread = threads.find((item) => item.id === selectedThreadId);
              if (!thread) return <p className="p-5 text-sm text-neutral-500">Conversation not found. Refresh the history and try again.</p>;
              const threadAttempts = attemptsForThread(thread);
              const threadReplyCount = campaignReplyCounts[thread.id] ?? 0;
              const providerMessageId = thread.provider_message_id ?? thread.id;
              return <>
                <header className="flex flex-col gap-3 border-b border-neutral-200 p-3 sm:flex-row sm:items-center sm:justify-between sm:p-5">
                  <div className="flex min-w-0 items-center gap-3">
                    <button onClick={() => { setSelectedThreadId(null); setDeliveryLogOpen(false); }} aria-label="Back to conversations" className="shrink-0 rounded-lg border border-neutral-200 p-2"><ArrowLeft size={16} /></button>
                    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary-100 text-xs font-semibold text-primary-800">{initialsForEmail(thread.recipient_email)}</div>
                    <div className="min-w-0 flex-1">
                      <h2 className="truncate font-semibold">{displayNameForEmail(thread.recipient_email)}</h2>
                      <p className="mt-1 truncate font-mono text-xs text-neutral-500">{thread.recipient_email}</p>
                      <p className="mt-1 truncate text-xs text-neutral-400">{contactProfiles[thread.recipient_email.toLowerCase()]?.domain ?? emailDomain(thread.recipient_email)} · {threadCountByRecipient[thread.recipient_email.toLowerCase()] ?? 1} prior thread{(threadCountByRecipient[thread.recipient_email.toLowerCase()] ?? 1) === 1 ? "" : "s"}</p>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <a href={`mailto:${thread.recipient_email}`} aria-label={`Email ${thread.recipient_email}`} title="Open email" className="rounded border border-neutral-200 p-1.5 text-neutral-500 hover:text-primary-700"><Mail size={13} /></a>
                    <ReplyCountBadge count={threadReplyCount} />
                    <span className="rounded-full bg-neutral-100 px-2.5 py-1 text-xs font-medium text-neutral-700">{thread.status}</span>
                    {threadAttempts.length > 0 && <button
                      type="button"
                      onClick={() => setDeliveryLogOpen((open) => !open)}
                      aria-expanded={deliveryLogOpen}
                      aria-controls={`delivery-log-${thread.id}`}
                      className="inline-flex min-h-9 items-center gap-1.5 rounded-full border border-neutral-200 px-3 py-1 text-xs font-medium text-neutral-700 hover:border-primary-300 hover:text-primary-700"
                    ><Clock size={13} />Delivery log ({threadAttempts.length})</button>}
                    <button type="button" onClick={() => void deleteConversation(thread)} aria-label={`Delete conversation with ${thread.recipient_email}`} title="Delete conversation" className="rounded-lg border border-neutral-200 p-2 text-neutral-500 hover:border-red-300 hover:text-red-700"><Trash2 size={15} /></button>
                  </div>
                </header>
                {threadAttempts.length > 0 && <section id={`delivery-log-${thread.id}`} aria-label="Delivery log" hidden={!deliveryLogOpen} className="border-b border-neutral-200 bg-neutral-50 p-4 sm:px-5">
                  <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-neutral-600">Delivery attempt history</h3>
                  <div className="space-y-2">
                    {threadAttempts.map((attempt) => <article key={attempt.id} className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-neutral-200 bg-white p-3 text-xs">
                      <span className={`font-medium ${attempt.outcome === "sent" ? "text-green-700" : attempt.outcome === "failed" ? "text-red-700" : "text-amber-700"}`}>{attempt.outcome}</span>
                      <time className="text-neutral-500">{new Date(attempt.created_at).toLocaleString()}</time>
                      {attempt.provider_response && <p className="w-full break-words text-neutral-700">{attempt.provider_response}</p>}
                    </article>)}
                  </div>
                </section>}
                <div className="flex flex-wrap items-center gap-1.5 border-b border-neutral-200 px-3 py-2 text-[9px]">
                  <span className="rounded-full bg-primary-50 px-2 py-1 font-medium text-primary-700">Campaign: {messages.find((message) => message.id === thread.message_id)?.subject ?? "Campaign"}</span>
                  {threadReplyCount > 0 && <span className="rounded-full bg-green-50 px-2 py-1 font-medium text-green-700">Reply received</span>}
                </div>
                <div className="min-h-[520px] min-w-0 flex-1 space-y-3 overflow-visible p-3 sm:space-y-4 sm:p-4 lg:min-h-[420px] lg:overflow-y-auto">
                  <article className="message-thread-sent ml-auto min-w-0 max-w-[88%] rounded-2xl border border-primary-200 border-l-4 border-l-primary-600 bg-primary-50 p-3 shadow-sm sm:p-4">
                    <div className="flex flex-wrap justify-between gap-2 text-xs text-neutral-500"><span>Sent from {thread.sender_email}</span><time>{thread.sent_at ? new Date(thread.sent_at).toLocaleString() : "Send pending"}</time></div>
                    <h3 className="mt-2 text-sm font-semibold text-neutral-800">{thread.subject}</h3>
                    {thread.format === "html"
                      ? <div className="mt-2 min-w-0 max-w-full overflow-x-auto break-words text-sm text-neutral-700 [overflow-wrap:anywhere]" dangerouslySetInnerHTML={{ __html: sanitizeReplyComposerHtml(thread.body) }} />
                      : <div className="mt-2 min-w-0 max-w-full overflow-x-auto"><pre className="max-w-full whitespace-pre-wrap break-words font-sans text-sm text-neutral-700 [overflow-wrap:anywhere]">{thread.body}</pre></div>}
                    <details className="mt-3 border-t border-primary-200/70 pt-2 text-xs">
                      <summary className="cursor-pointer select-none text-neutral-500 hover:text-neutral-700">Technical details</summary>
                      <div className="mt-2 flex min-w-0 items-center gap-2">
                        <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-neutral-500" title={providerMessageId}>Message-ID: {providerMessageId}</span>
                        <button type="button" onClick={() => void copyMessageId(providerMessageId)} className="inline-flex shrink-0 items-center gap-1 rounded-md border border-neutral-200 px-2 py-1 text-[10px] font-medium text-neutral-600 hover:text-primary-700"><Copy size={12} />Copy</button>
                      </div>
                    </details>
                  </article>
                  {threadReplies.map((reply) => <article key={reply.id} className={`message-thread-${reply.direction === "inbound" ? "reply" : "sent"} min-w-0 max-w-[88%] rounded-2xl border border-l-4 p-3 shadow-sm sm:p-4 ${reply.direction === "inbound" ? "mr-auto border-green-200 border-l-green-600 bg-green-50" : "ml-auto border-primary-200 border-l-primary-600 bg-primary-50"}`}>
                    <div className="flex flex-wrap justify-between gap-2 text-xs text-neutral-500"><span>{reply.direction === "inbound" ? "Lead" : "You"}</span><time>{new Date(reply.created_at).toLocaleString()}</time></div>
                    {reply.subject && <h3 className="mt-2 text-sm font-semibold text-neutral-800">{reply.subject}</h3>}
                    {reply.body_html
                      ? <div className="mt-2 min-w-0 max-w-full overflow-x-auto break-words text-sm text-neutral-700 [overflow-wrap:anywhere]" dangerouslySetInnerHTML={{ __html: sanitizeReplyComposerHtml(htmlWithInlineAttachmentUrls(cleanReplyHtml(reply.body_html), reply.attachments ?? [])) }} />
                      : <div className="mt-2 min-w-0 max-w-full overflow-x-auto"><pre className="max-w-full whitespace-pre-wrap break-words font-sans text-sm text-neutral-700 [overflow-wrap:anywhere]">{cleanReplyText(reply.body_text)}</pre></div>}
                    <AttachmentCards attachments={reply.attachments ?? []} />
                    {reply.direction === "outbound" && reply.status === "queued" && <p className="mt-2 rounded-lg border border-amber-200 bg-amber-50 p-2 text-xs text-amber-800" role="status">
                      {reply.error_detail ?? "Queued — SMTP hourly limit reached."}
                      {reply.scheduled_send_at && <> Scheduled to send at {new Date(reply.scheduled_send_at).toLocaleString()}.{new Date(reply.scheduled_send_at).getTime() > clockNow && <> Resuming in {countdownText(reply.scheduled_send_at, clockNow)}.</>}</>}
                    </p>}
                    {reply.direction === "outbound" && reply.status === "sending" && <p className="mt-2 text-xs text-primary-700" role="status">Sending reply…</p>}
                    {reply.direction === "outbound" && reply.status === "failed" && <div className="mt-2 rounded-lg border border-red-200 bg-red-50 p-2.5">
                      <p className="text-xs text-red-700">{reply.error_detail ?? "Reply delivery failed. You can try sending again."}</p>
                      <div className="mt-2 flex gap-2">
                        <button type="button" onClick={() => void retryFailedReply(reply)} disabled={Boolean(replyActionId)} className="inline-flex min-h-8 items-center gap-1.5 rounded-md bg-primary-600 px-2.5 py-1.5 text-xs font-medium text-white disabled:opacity-50">
                          {replyActionId === reply.id ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}Resend
                        </button>
                        <button type="button" onClick={() => void deleteFailedReply(reply)} disabled={Boolean(replyActionId)} className="inline-flex min-h-8 items-center gap-1.5 rounded-md border border-red-200 bg-white px-2.5 py-1.5 text-xs font-medium text-red-700 disabled:opacity-50">
                          {replyActionId === reply.id ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />}Delete
                        </button>
                      </div>
                    </div>}
                    {reply.notification_error && <p className="mt-2 text-xs text-amber-700">The email alert could not be sent: {reply.notification_error}</p>}
                  </article>)}
                  {threadEvents.map((event) => <p key={event.id} className="text-center text-xs text-neutral-500">
                    {event.event_type} · {new Date(event.occurred_at).toLocaleString()}{event.detail ? ` · ${event.detail}` : ""}
                  </p>)}
                </div>
                <form onSubmit={(event) => { event.preventDefault(); void sendReply(); }} className="message-reply-composer min-w-0 shrink-0 border-t border-neutral-200 bg-white p-2">
                  <div className="mb-2 flex min-w-0 flex-wrap items-center gap-1.5">
                    <div className="flex max-w-full flex-wrap items-center gap-0.5 rounded-lg border border-neutral-200 p-0.5" role="toolbar" aria-label="Reply formatting">
                      <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => applyReplyFormat("bold")} aria-label="Bold" title="Bold" className="rounded p-1 hover:bg-neutral-100"><Bold size={13} /></button>
                      <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => applyReplyFormat("italic")} aria-label="Italic" title="Italic" className="rounded p-1 hover:bg-neutral-100"><Italic size={13} /></button>
                      <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => applyReplyFormat("underline")} aria-label="Underline" title="Underline" className="rounded p-1 hover:bg-neutral-100"><Underline size={13} /></button>
                      <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => applyReplyFormat("insertUnorderedList")} aria-label="Bulleted list" title="Bulleted list" className="rounded p-1 hover:bg-neutral-100"><List size={13} /></button>
                      <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => applyReplyFormat("insertOrderedList")} aria-label="Numbered list" title="Numbered list" className="rounded p-1 hover:bg-neutral-100"><ListOrdered size={13} /></button>
                      <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => applyReplyFormat("justifyLeft")} aria-label="Align left" title="Align left" className="rounded p-1 hover:bg-neutral-100"><AlignLeft size={13} /></button>
                      <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => applyReplyFormat("justifyCenter")} aria-label="Align center" title="Align center" className="rounded p-1 hover:bg-neutral-100"><AlignCenter size={13} /></button>
                      <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => applyReplyFormat("justifyRight")} aria-label="Align right" title="Align right" className="rounded p-1 hover:bg-neutral-100"><AlignRight size={13} /></button>
                      <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => {
                        const url = window.prompt("Enter a link URL (https:// or mailto:)");
                        if (url && /^(https?:|mailto:)/i.test(url)) applyReplyFormat("createLink", url);
                        else if (url) setFeedback({ success: false, message: "Links must use https:// or mailto:." });
                      }} aria-label="Insert link" title="Insert link" className="rounded p-1 hover:bg-neutral-100"><Link2 size={13} /></button>
                      <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => applyReplyFormat("removeFormat")} aria-label="Clear formatting" title="Clear formatting" className="rounded p-1 hover:bg-neutral-100"><RemoveFormatting size={13} /></button>
                    </div>
                    <select aria-label="Insert email template" value={replyTemplateId} onChange={(event) => {
                      const id = event.target.value;
                      setReplyTemplateId(id);
                      if (id) insertTemplateIntoReply(id);
                    }} className="min-w-24 flex-1 rounded-lg border border-neutral-200 bg-white px-2 py-1.5 text-[10px]">
                      <option value="">Insert saved template…</option>
                      {templateMessages.map((template) => <option key={template.id} value={template.id}>{template.subject}</option>)}
                    </select>
                    {replyTemplateId && templateMessages.find((template) => template.id === replyTemplateId)?.format === "html" && <button type="button" onClick={() => {
                      const template = templateMessages.find((item) => item.id === replyTemplateId);
                      if (template) setPreviewSavedTemplate(template);
                    }} className="inline-flex items-center gap-1 rounded-lg border border-neutral-200 px-2 py-1.5 text-[10px]"><Eye size={12} />Preview</button>}
                    <button type="button" onClick={() => replyImageInputRef.current?.click()} className="inline-flex items-center gap-1 rounded-lg border border-neutral-200 px-2 py-1.5 text-[10px]"><Plus size={12} />Image</button>
                    <button type="button" onClick={() => replyFileInputRef.current?.click()} className="inline-flex items-center gap-1 rounded-lg border border-neutral-200 px-2 py-1.5 text-[10px]"><Paperclip size={12} />File</button>
                    <input ref={replyImageInputRef} type="file" accept="image/jpeg,image/png,image/gif,image/webp" multiple hidden onChange={(event) => { void uploadReplyFiles(event.target.files, true); event.target.value = ""; }} />
                    <input ref={replyFileInputRef} type="file" accept=".pdf,.txt,.csv,.doc,.docx,.xlsx,image/jpeg,image/png,image/gif,image/webp" multiple hidden onChange={(event) => { void uploadReplyFiles(event.target.files, false); event.target.value = ""; }} />
                  </div>
                  <div
                    ref={replyEditorRef}
                    contentEditable
                    role="textbox"
                    aria-label={`Reply to ${thread.recipient_email}`}
                    aria-multiline="true"
                    suppressContentEditableWarning
                    onInput={syncReplyEditorState}
                    className="min-h-[76px] max-h-[180px] w-full overflow-y-auto rounded-lg border border-neutral-200 bg-white px-3 py-2 text-sm outline-none focus:border-primary-400 focus:ring-2 focus:ring-primary-100"
                    data-placeholder="Write a reply..."
                  />
                  {replyAttachments.length > 0 && <div className="mt-2 flex min-w-0 max-w-full flex-wrap gap-2" aria-label="Reply attachments">
                    {replyAttachments.map((attachment) => <div key={attachment.id} className="flex min-w-0 max-w-full items-center gap-2 rounded-lg border border-neutral-200 bg-neutral-50 p-2">
                      {attachment.previewUrl ? <img src={attachment.previewUrl} alt={`Preview of ${attachment.name}`} className="h-10 w-10 rounded object-cover" /> : <FileText size={17} className="text-neutral-500" />}
                      <span className="max-w-40 truncate text-xs">{attachment.name}</span>
                      <button type="button" onClick={() => removeReplyAttachment(attachment)} aria-label={`Remove ${attachment.name}`} className="rounded p-1 text-neutral-500 hover:text-red-600"><X size={14} /></button>
                    </div>)}
                  </div>}
                  <div className="mt-2 flex min-w-0 flex-wrap items-center justify-between gap-2">
                    <p className="min-w-0 flex-1 text-[10px] text-neutral-500">Replies use your SMTP account and are logged in this conversation.</p>
                    <button disabled={sendingReply || (!replyDraft.trim() && !replyAttachments.length)} className="inline-flex min-h-9 shrink-0 items-center justify-center gap-2 rounded-lg bg-primary-600 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50">{sendingReply ? <Loader2 className="animate-spin" size={13} /> : <Send size={13} />}Send reply</button>
                  </div>
                </form>
              </>;
            })() : conversationView === "mailbox" ? selectedMailboxMessageId ? (() => {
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
                  {message.body_html
                    ? <div className="max-h-[55vh] overflow-auto rounded-xl border border-neutral-200 bg-neutral-50 p-5 text-sm text-neutral-700" dangerouslySetInnerHTML={{ __html: sanitizeReplyComposerHtml(htmlWithInlineAttachmentUrls(cleanReplyHtml(message.body_html), message.attachments)) }} />
                    : <pre className="max-h-[55vh] overflow-y-auto whitespace-pre-wrap break-words rounded-xl border border-neutral-200 bg-neutral-50 p-5 font-sans text-sm text-neutral-700">{cleanReplyText(message.body_text) || "No plain-text body is available for this message."}</pre>}
                  <AttachmentCards attachments={message.attachments} />
                  {linkedThread && <button type="button" onClick={() => { setConversationView("threads"); setSelectedMailboxMessageId(null); setSelectedCampaignId(null); selectThread(linkedThread.id); }} className="inline-flex items-center gap-2 rounded-lg border border-primary-200 px-3 py-2 text-sm font-medium text-primary-700 hover:bg-primary-50"><MessageSquare size={15} />Open campaign conversation</button>}
                </article>
              </>;
            })() : <>
              <header className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-200 p-5">
                <div className="flex items-center gap-2"><button type="button" onClick={() => setConversationView("threads")} aria-label="Back to campaign conversations" className="rounded border border-neutral-200 p-1.5"><ArrowLeft size={14} /></button><div><h2 className="font-semibold">Main IMAP Inbox</h2><p className="mt-1 text-xs text-neutral-500">General mailbox messages across all synced folders.</p></div></div>
                <div className="flex items-center gap-2">
                  {smtpAccounts.some((account) => account.imap_host?.trim()) && <button onClick={() => void syncRepliesNow()} disabled={syncingReplies} className="inline-flex items-center gap-2 rounded-lg border border-neutral-200 px-3 py-2 text-xs font-medium disabled:opacity-50">{syncingReplies ? <Loader2 className="animate-spin" size={14} /> : <RefreshCw size={14} />}Sync inbox</button>}
                  <button onClick={() => void loadData(false)} title="Refresh inbox" aria-label="Refresh inbox" className="rounded-lg border border-neutral-200 p-2"><RefreshCw size={16} /></button>
                </div>
              </header>
              {mailboxNotice && <p role={mailboxNotice.success ? "status" : "alert"} className={`mx-4 mt-4 rounded-lg border p-3 text-sm sm:mx-5 ${mailboxNotice.success ? "border-green-200 bg-green-50 text-green-800" : "border-amber-300 bg-amber-50 text-amber-900"}`}>{mailboxNotice.message}</p>}
              {!smtpAccounts.some((account) => account.imap_host?.trim()) && <p role="status" className="mx-4 mt-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 sm:mx-5">Incoming replies cannot sync yet because no SMTP account has an IMAP inbox configured. Add an IMAP host in SMTP settings, or configure the internal webhook if your mail host supports HTTP forwarding.</p>}
              <nav aria-label="Inbox folders" className="flex flex-wrap gap-2 border-b border-neutral-200 p-3">
                <button type="button" onClick={() => setSelectedMailboxFolder("all")} aria-pressed={selectedMailboxFolder === "all"} className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium ${selectedMailboxFolder === "all" ? "bg-primary-100 text-primary-800" : "bg-neutral-100 text-neutral-600"}`}><FolderOpen size={13} />All folders</button>
                {visibleFolders.map((folder) => <button key={folder.path} type="button" onClick={() => setSelectedMailboxFolder(folder.path)} aria-pressed={selectedMailboxFolder === folder.path} className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium ${selectedMailboxFolder === folder.path ? "bg-primary-100 text-primary-800" : "bg-neutral-100 text-neutral-600"}`}><Inbox size={13} />{folderLabel(folder)}</button>)}
              </nav>
              <section aria-label="IMAP mailbox messages">
                <header className="border-b border-neutral-200 px-5 py-4"><h3 className="text-sm font-semibold">Mailbox messages <span className="text-neutral-400">({visibleMailboxMessages.length})</span></h3><p className="mt-1 text-xs text-neutral-500">Messages from the selected IMAP folder, including mail not linked to a campaign.</p></header>
                {visibleMailboxMessages.length === 0 ? <p className="border-b border-neutral-200 p-5 text-sm text-neutral-500">{mailboxNotice ? "Inbox messages could not be loaded. Retry the mailbox refresh or sync." : "No synced messages in this folder yet."}</p> : <div className="divide-y divide-neutral-100 border-b border-neutral-200">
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
            </> : conversationView === "threads" && selectedCampaign ? <div className="flex flex-1 items-center justify-center p-8 text-center">
              <div><span className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-primary-50 text-primary-700"><MessageSquare size={18} /></span><p className="mt-3 text-xs font-medium">{selectedCampaignThreads.length ? "Select a contact to open the conversation." : "No recipient conversations for this campaign yet."}</p><p className="mt-1 text-[10px] text-neutral-500">Campaign messages and replies will appear here.</p></div>
            </div> : conversationView === "threads" ? <>
              <header className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-200 p-4 sm:p-5">
                <div><h2 className="font-semibold">Active conversations</h2><p className="mt-1 text-xs text-neutral-500">{activeConversationThreads.length.toLocaleString()} sent and replied threads.</p></div>
                <label className="relative min-w-0 flex-1 sm:max-w-sm">
                  <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-neutral-400" />
                  <input value={threadSearch} onChange={(event) => setThreadSearch(event.target.value)} aria-label="Search conversations" placeholder="Search recipients or messages" className="w-full rounded-lg border border-neutral-200 py-2.5 pl-9 pr-3 text-sm" />
                </label>
              </header>
              {activeConversationThreads.length === 0 ? <p className="p-8 text-center text-sm text-neutral-500">{campaignThreads.length ? "No conversations match this search." : "Sent campaign conversations will appear here."}</p>
                : <div className="max-h-[70vh] divide-y divide-neutral-100 overflow-y-auto">
                  {activeConversationThreads.map((thread) => {
                    const email = thread.recipient_email.toLowerCase();
                    const profile = contactProfiles[email];
                    return <article key={thread.id} className="flex items-center gap-2 p-3 sm:p-4">
                      <button type="button" onClick={() => selectThread(thread.id)} className="flex min-w-0 flex-1 items-center gap-3 text-left hover:text-primary-700">
                        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary-100 text-xs font-semibold text-primary-800">{initialsForEmail(thread.recipient_email)}</span>
                        <span className="min-w-0 flex-1">
                          <span className="flex flex-wrap items-center gap-2"><span className="truncate text-sm font-semibold">{displayNameForEmail(thread.recipient_email)}</span><ReplyCountBadge count={campaignReplyCounts[thread.id] ?? 0} /><span className="rounded-full bg-neutral-100 px-2 py-0.5 text-[10px] capitalize text-neutral-600">{thread.status}</span></span>
                          <span className="mt-1 block truncate text-xs text-neutral-500">{thread.subject} · {companyForDomain(profile?.domain ?? emailDomain(thread.recipient_email)) ? `${companyForDomain(profile?.domain ?? emailDomain(thread.recipient_email))} · ` : ""}{profile?.domain ?? emailDomain(thread.recipient_email)} · {threadCountByRecipient[email] ?? 1} thread{(threadCountByRecipient[email] ?? 1) === 1 ? "" : "s"}</span>
                          <span className="mt-1 block truncate text-xs text-neutral-400">{thread.body.replace(/<[^>]*>/g, " ").slice(0, 180)}</span>
                        </span>
                        <time className="hidden shrink-0 text-right text-[11px] text-neutral-400 sm:block">{new Date(thread.last_activity_at).toLocaleDateString()}</time>
                      </button>
                      <button type="button" onClick={() => void deleteConversation(thread)} aria-label={`Delete conversation with ${thread.recipient_email}`} className="shrink-0 rounded-lg border border-neutral-200 p-2 text-neutral-500 hover:border-red-300 hover:text-red-700"><Trash2 size={15} /></button>
                    </article>;
                  })}
                </div>}
            </> : selectedCampaignId ? <>
              <header className="flex flex-wrap items-center gap-3 border-b border-neutral-200 p-5">
                <button type="button" onClick={() => setSelectedCampaignId(null)} aria-label="Back to campaigns" className="rounded-lg border border-neutral-200 p-2"><ArrowLeft size={16} /></button>
                <div className="min-w-0 flex-1"><h2 className="truncate font-semibold">{messages.find((message) => message.id === selectedCampaign?.message_id)?.subject ?? selectedCampaignThreads[0]?.subject ?? "Campaign conversations"}</h2><p className="mt-1 text-xs text-neutral-500">{selectedCampaign ? new Date(selectedCampaign.created_at).toLocaleString() : ""} · {selectedCampaign?.total_sent ?? 0} sent</p></div>
                <ReplyCountBadge count={campaignReplyCount} />
                {selectedCampaign && <span className="rounded-full bg-neutral-100 px-2.5 py-1 text-xs font-medium capitalize text-neutral-700">{selectedCampaign.status}</span>}
              </header>
              {!selectedCampaign ? <p className="p-8 text-center text-sm text-neutral-500">Campaign not found. Refresh the campaign list and try again.</p> : selectedCampaignThreads.length === 0 ? <p className="p-8 text-center text-sm text-neutral-500">{selectedCampaign.total_sent > 0 ? "Recipient conversation records for this campaign are not available yet." : "This campaign has no sent recipient conversations yet."}</p> : <div className="divide-y divide-neutral-100">
                {selectedCampaignThreads.map((thread) => {
                  const latestAttempt = latestAttemptForThread(thread);
                  return <article key={thread.id} className="flex items-center gap-2 p-4">
                    <button type="button" onClick={() => selectThread(thread.id)} className="flex min-w-0 flex-1 items-start justify-between gap-4 text-left hover:text-primary-700">
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-2"><span className="truncate text-sm font-medium text-neutral-800">{thread.subject}</span><ReplyCountBadge count={campaignReplyCounts[thread.id] ?? 0} /><span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${thread.status === "delivered" ? "bg-green-50 text-green-700" : thread.status === "failed" || thread.status === "bounced" || thread.status === "complained" ? "bg-red-50 text-red-700" : thread.status === "replied" ? "bg-primary-50 text-primary-700" : "bg-neutral-100 text-neutral-600"}`}>{thread.status}</span>{latestAttempt && <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${latestAttempt.outcome === "sent" ? "bg-green-50 text-green-700" : latestAttempt.outcome === "failed" ? "bg-red-50 text-red-700" : "bg-amber-50 text-amber-800"}`}>Latest attempt: {latestAttempt.outcome}</span>}</span>
                        <span className="mt-1 block truncate font-mono text-xs text-neutral-500">{thread.recipient_email}</span>
                        <span className="mt-1 block truncate text-xs text-neutral-500">{thread.body.replace(/<[^>]*>/g, " ").slice(0, 180)}</span>
                      </span>
                      <time className="shrink-0 text-right text-[11px] text-neutral-400">{new Date(thread.last_activity_at).toLocaleString()}</time>
                    </button>
                    <button type="button" onClick={() => void deleteConversation(thread)} aria-label={`Delete conversation with ${thread.recipient_email}`} title="Delete conversation" className="shrink-0 rounded-lg border border-neutral-200 p-2 text-neutral-500 hover:border-red-300 hover:text-red-700"><Trash2 size={15} /></button>
                  </article>;
                })}
              </div>}
            </> : <>
              <header className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-200 p-5">
                <div><h2 className="font-semibold">Campaign Conversations</h2><p className="mt-1 text-xs text-neutral-500">Campaign delivery and recipient threads stay separate from general mailbox mail.</p></div>
                <button type="button" onClick={() => void loadData(false)} title="Refresh campaigns" aria-label="Refresh campaigns" className="rounded-lg border border-neutral-200 p-2"><RefreshCw size={16} /></button>
              </header>
              {campaigns.length === 0 ? <p className="p-8 text-center text-sm text-neutral-500">Campaigns will appear here after messages are queued.</p> : <div className="divide-y divide-neutral-100">
                {campaigns.map((campaign) => {
                  const campaignThreadsForSummary = campaignThreads.filter((thread) => thread.campaign_queue_id === campaign.id);
                  const campaignMessage = messages.find((message) => message.id === campaign.message_id);
                  const replies = campaignThreadsForSummary.reduce((total, thread) => total + (campaignReplyCounts[thread.id] ?? 0), 0);
                  const latestAttempt = deliveryAttempts.find((attempt) => attempt.campaign_queue_id === campaign.id);
                  const latestStatus = latestAttempt?.outcome ?? campaignThreadsForSummary[0]?.status ?? campaign.status;
                  return <button key={campaign.id} type="button" onClick={() => setSelectedCampaignId(campaign.id)} className="block w-full border-b border-neutral-100 p-4 text-left transition-colors last:border-b-0 hover:bg-neutral-50">
                    <span className="flex flex-wrap items-start justify-between gap-3">
                      <span className="min-w-0 flex-1"><span className="block truncate text-sm font-semibold text-neutral-800">{campaignMessage?.subject ?? campaignThreadsForSummary[0]?.subject ?? "Untitled campaign"}</span><time className="mt-1 block text-xs text-neutral-500">{new Date(campaign.created_at).toLocaleString()}</time></span>
                      <span className={`rounded-full px-2.5 py-1 text-[10px] font-semibold capitalize ${latestStatus === "sent" || latestStatus === "delivered" || latestStatus === "completed" ? "bg-green-50 text-green-700" : latestStatus === "failed" || latestStatus === "bounced" ? "bg-red-50 text-red-700" : "bg-neutral-100 text-neutral-600"}`}>Latest: {latestStatus}</span>
                    </span>
                    <span className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-neutral-600"><span><strong className="text-neutral-800">{campaign.total_sent.toLocaleString()}</strong> sent</span>{replies > 0 && <span className="inline-flex items-center gap-1.5"><ReplyCountBadge count={replies} /><span>replies</span></span>}<span>{campaign.total_failed.toLocaleString()} failed</span></span>
                  </button>;
                })}
              </div>}
            </>}
          </section>}
        </section>

        {section === "campaigns" && <aside className="message-card min-w-0 rounded-2xl border border-neutral-200 bg-white p-5 shadow-sm">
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
        </aside>}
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
      {previewSavedTemplate && <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-6" onClick={() => setPreviewSavedTemplate(null)}>
        <button type="button" aria-label="Close template preview" className="absolute inset-0 bg-black/70" onClick={() => setPreviewSavedTemplate(null)} />
        <section role="dialog" aria-modal="true" aria-labelledby="saved-template-preview-title" className="relative max-h-[94vh] w-full max-w-5xl overflow-y-auto rounded-2xl border border-neutral-200 bg-white p-4 shadow-2xl sm:p-6" onClick={(event) => event.stopPropagation()}>
          <header className="mb-4 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs font-semibold uppercase tracking-wide text-neutral-500">HTML email preview</p>
              <h2 id="saved-template-preview-title" className="mt-1 truncate text-lg font-semibold">{previewSavedTemplate.subject || "Untitled template"}</h2>
            </div>
            <button type="button" onClick={() => setPreviewSavedTemplate(null)} aria-label="Close template preview" className="shrink-0 rounded-lg border border-neutral-200 p-2 text-neutral-600 hover:bg-neutral-100"><X size={17} /></button>
          </header>
          <HtmlEmailPreview html={previewSavedTemplate.body} subject={previewSavedTemplate.subject} />
        </section>
      </div>}
    </div>
  );
}