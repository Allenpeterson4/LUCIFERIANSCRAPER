import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, AlignCenter, AlignLeft, AlignRight, ArrowLeft, Bold, Check, CheckCircle2, ChevronDown, Clock, Copy, Edit2, Eye, FileText, Filter, FolderOpen, Inbox, Italic, Link2, List, ListOrdered, Loader2, Mail, Menu as MenuIcon, MessageSquare, Monitor, Paperclip, Plus, RefreshCw, RemoveFormatting, Search, Send, Smartphone, Sparkles, Tag, Trash2, Underline, Upload, X, Zap } from "lucide-react";
import { supabase } from "@/lib/supabase";
import { formatImapSyncInvocationError } from "@/lib/imap-sync-errors";
import { useAuth } from "@/lib/auth";
import { NetvantagePreloader } from "@/components/NetvantagePreloader";
import { loadEmailListContactCounts } from "@/lib/email-list-counts";
import { deleteConversationReply, processQueueBatch, retryConversationReply, sendConversationReply, sendEmailsNow } from "@/lib/smtp";
import { cleanReplyHtml, cleanReplyText, HTML_REPLY_BODY_SLOT_END, HTML_REPLY_BODY_SLOT_START, replyHtmlTextMatchesDraft, resolveHtmlReplyTemplate } from "@/lib/email-reply-content";
import type { CampaignQueueItem, EmailMessage, EmailMessageEvent, EmailMessageReply, EmailMessageThread } from "@/lib/smtp-types";
import type { ScrapeCampaignBatch } from "@/lib/types";

interface SavedList { id: string; name: string }
interface SmtpSummary { id: string; from_email: string; imap_host: string | null }
interface MessageSmtpAccount { id: string; host: string; from_email: string; from_name: string | null; imap_host: string | null; baseline_hourly_limit: number; hourly_limit: number; is_active: boolean; inbound_webhook_enabled?: boolean }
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
const HTML_EMAIL_STYLES = [
  { id: "executive-clean", name: "Executive Clean" },
  { id: "dark-obsidian", name: "Obsidian Tech" },
  { id: "gradient-hero", name: "Gradient Hero Banner" },
  { id: "minimalist-editorial", name: "Minimalist Editorial" },
  { id: "social-footer", name: "Social Card" },
  { id: "compact-notice", name: "Compact Notice" },
  { id: "warm-newsletter", name: "Warm Newsletter" },
  { id: "split-feature", name: "Split Feature" },
  { id: "invoice-receipt", name: "Invoice / Receipt" },
  { id: "announcement-banner", name: "Announcement Banner" },
] as const;
type HtmlEmailStyleId = typeof HTML_EMAIL_STYLES[number]["id"];
interface HtmlEmailSample { id: HtmlEmailStyleId; name: string; html: string }
interface ReplyHtmlPreviewDraft {
  previewKey: number;
  threadId: string;
  subject: string;
  sender: string;
  recipient: string;
  bodyText: string;
  html: string;
  styleId: HtmlEmailStyleId | null;
  inlineImages: Array<Pick<ReplyAttachment, "id" | "contentType" | "base64">>;
}
type HtmlSocialLinks = Record<string, string>;
interface HtmlEmailBranding {
  logoUrl?: string | null;
  socialLinks?: HtmlSocialLinks;
  signatureText?: string | null;
  footerLinkLabel?: string | null;
  footerLinkUrl?: string | null;
  headerTitle?: string | null;
}

const MESSAGE_LIST_PAGE_SIZE = 50;

function paginateItems<T>(items: readonly T[], requestedPageIndex: number) {
  const pageCount = Math.max(1, Math.ceil(items.length / MESSAGE_LIST_PAGE_SIZE));
  const pageIndex = Math.min(requestedPageIndex, pageCount - 1);
  const startIndex = pageIndex * MESSAGE_LIST_PAGE_SIZE;
  return {
    items: items.slice(startIndex, startIndex + MESSAGE_LIST_PAGE_SIZE),
    pageIndex,
    pageCount,
  };
}

function ListPagination({
  pageIndex,
  totalItems,
  onPageChange,
  label,
}: {
  pageIndex: number;
  totalItems: number;
  onPageChange: (pageIndex: number) => void;
  label: string;
}) {
  const pageCount = Math.max(1, Math.ceil(totalItems / MESSAGE_LIST_PAGE_SIZE));
  const firstItem = totalItems === 0 ? 0 : pageIndex * MESSAGE_LIST_PAGE_SIZE + 1;
  const lastItem = Math.min((pageIndex + 1) * MESSAGE_LIST_PAGE_SIZE, totalItems);
  return <nav aria-label={`${label} pagination`} className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-t border-neutral-200 px-2 py-1.5 text-[10px] text-neutral-500">
    <span>{firstItem}–{lastItem} of {totalItems.toLocaleString()}</span>
    <div className="flex items-center gap-1">
      <button type="button" onClick={() => onPageChange(Math.max(0, pageIndex - 1))} disabled={pageIndex === 0} className="inline-flex min-h-9 items-center rounded border border-neutral-200 px-2 font-medium text-neutral-700 disabled:opacity-40">Previous</button>
      <span className="whitespace-nowrap px-1">Page {pageIndex + 1} of {pageCount}</span>
      <button type="button" onClick={() => onPageChange(Math.min(pageCount - 1, pageIndex + 1))} disabled={pageIndex >= pageCount - 1} className="inline-flex min-h-9 items-center rounded border border-neutral-200 px-2 font-medium text-neutral-700 disabled:opacity-40">Next</button>
    </div>
  </nav>;
}

const HTML_CTA_THEMES: Record<HtmlEmailStyleId, { background: string; hover: string }> = {
  "executive-clean": { background: "#2563eb", hover: "#1d4ed8" },
  "dark-obsidian": { background: "#7657d5", hover: "#5b3fc4" },
  "gradient-hero": { background: "#4f46e5", hover: "#3730a3" },
  "minimalist-editorial": { background: "#20242b", hover: "#090b14" },
  "social-footer": { background: "#087e8b", hover: "#065f69" },
  "compact-notice": { background: "#1f2937", hover: "#111827" },
  "warm-newsletter": { background: "#9a5d34", hover: "#784b32" },
  "split-feature": { background: "#3730a3", hover: "#312e81" },
  "invoice-receipt": { background: "#0f766e", hover: "#115e59" },
  "announcement-banner": { background: "#6d28d9", hover: "#5b21b6" },
};

const HTML_SOCIAL_PLATFORMS = [
  { id: "facebook", label: "Facebook", icon: "f", hosts: ["facebook.com"] },
  { id: "youtube", label: "YouTube", icon: "▶", hosts: ["youtube.com", "youtu.be"] },
  { id: "instagram", label: "Instagram", icon: "◎", hosts: ["instagram.com"] },
  { id: "linkedin", label: "LinkedIn", icon: "in", hosts: ["linkedin.com"] },
  { id: "x", label: "X / Twitter", icon: "X", hosts: ["x.com", "twitter.com"] },
  { id: "tiktok", label: "TikTok", icon: "♪", hosts: ["tiktok.com"] },
  { id: "whatsapp", label: "WhatsApp", icon: "WA", hosts: ["whatsapp.com", "wa.me"] },
  { id: "telegram", label: "Telegram", icon: "TG", hosts: ["t.me", "telegram.org"] },
  { id: "pinterest", label: "Pinterest", icon: "P", hosts: ["pinterest.com"] },
  { id: "threads", label: "Threads", icon: "@", hosts: ["threads.net"] },
] as const;

function isHtmlEmailStyleId(value: unknown): value is HtmlEmailStyleId {
  return HTML_EMAIL_STYLES.some((style) => style.id === value);
}

function inferHtmlEmailStyleId(html: string): HtmlEmailStyleId | null {
  const normalized = html.toLowerCase().replace(/\s+/g, "");
  const signatures: Array<[HtmlEmailStyleId, string[]]> = [
    ["executive-clean", ["#e8ebef", "#f4f6f8", "height:5px;background:#2563eb"]],
    ["dark-obsidian", ["#090b14", "#141827", "#23d5e8"]],
    ["gradient-hero", ["linear-gradient(120deg,#4f46e5,#0891b2)"]],
    ["minimalist-editorial", ["font-family:georgia,serif", "#20242b"]],
    ["social-footer", ["#087e8b", "#edf3f7"]],
    ["compact-notice", ["please keep this message for your records.", "#f3f4f6"]],
    ["warm-newsletter", ["#fbf5eb", "#c17745"]],
    ["split-feature", ["#3730a3", "#eef2ff"]],
    ["invoice-receipt", ["#0f766e", "#f0fdfa"]],
    ["announcement-banner", ["#6d28d9", "#f5f3ff"]],
  ];
  return signatures.find(([, markers]) => markers.every((marker) => normalized.includes(marker)))?.[0] ?? null;
}

function isHtmlEmailContent(value: string): boolean {
  return /<(?:!doctype\s+html|html|head|body|table|div|p|a|img|style|span|td|tr|ul|ol|li|h[1-6]|br|strong|em|b|i)\b/i.test(value);
}

function resolveOriginalHtmlTemplate(
  thread: EmailMessageThread,
  sourceMessage: EmailMessage | undefined,
): string | null {
  const candidates = [
    thread.original_html_template,
    thread.format === "html" ? thread.body : null,
    thread.body,
    sourceMessage?.format === "html" ? sourceMessage.body : null,
    sourceMessage?.body,
  ];
  return candidates.find((candidate): candidate is string =>
    typeof candidate === "string" && isHtmlEmailContent(candidate)
  ) ?? null;
}

function compileReplyWithOriginalTemplate(
  templateHtml: string | null,
  sourceText: string | null | undefined,
  replyMarkup: string,
): ReturnType<typeof resolveHtmlReplyTemplate> {
  return templateHtml ? resolveHtmlReplyTemplate(templateHtml, sourceText, replyMarkup) : null;
}

function inheritedHtmlStyleId(
  thread: EmailMessageThread,
  sourceMessage: EmailMessage | undefined,
): HtmlEmailStyleId | null {
  const savedStyle = [thread.html_style_id, sourceMessage?.html_style_id].find(isHtmlEmailStyleId);
  return savedStyle ?? inferHtmlEmailStyleId(thread.original_html_template ?? thread.body) ??
    (sourceMessage ? inferHtmlEmailStyleId(sourceMessage.body) : null);
}

function isHtmlOriginThread(thread: EmailMessageThread, sourceMessage: EmailMessage | undefined): boolean {
  return Boolean(thread.original_html_template) ||
    thread.format === "html" ||
    sourceMessage?.format === "html" ||
    isHtmlEmailStyleId(thread.html_style_id) ||
    isHtmlEmailStyleId(sourceMessage?.html_style_id) ||
    isHtmlEmailContent(thread.body) ||
    isHtmlEmailContent(sourceMessage?.body ?? "");
}

function safeEmailLink(value: string): string | null {
  try {
    const url = new URL(/^www\./i.test(value) ? `https://${value}` : value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function validateHtmlLogoUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const normalized = safeEmailLink(trimmed);
  if (!normalized || !normalized.startsWith("https://")) {
    throw new Error("Custom logo URLs must use HTTPS and be a valid image URL.");
  }
  return normalized;
}

function validateHtmlSocialLinks(links: HtmlSocialLinks): HtmlSocialLinks {
  const validated: HtmlSocialLinks = {};
  for (const platform of HTML_SOCIAL_PLATFORMS) {
    const rawUrl = links[platform.id]?.trim();
    if (!rawUrl) continue;
    const normalized = safeEmailLink(rawUrl);
    if (!normalized || !normalized.startsWith("https://")) {
      throw new Error(`${platform.label} links must be valid HTTPS URLs.`);
    }
    const hostname = new URL(normalized).hostname.toLowerCase();
    if (!platform.hosts.some((host) => hostname === host || hostname.endsWith(`.${host}`))) {
      throw new Error(`Use a ${platform.label} URL in the ${platform.label} field.`);
    }
    validated[platform.id] = normalized;
  }
  return validated;
}

function validateHtmlFooterLink(enabled: boolean, value: string): string | null {
  if (!enabled) return null;
  const normalized = safeEmailLink(value.trim());
  if (!normalized || !normalized.startsWith("https://") || normalized.length > 2048) {
    throw new Error("The optional footer link must be a valid HTTPS URL no longer than 2,048 characters.");
  }
  return normalized;
}

function emailBodyMarkup(text: string, ctaTheme: { background: string; hover: string } = HTML_CTA_THEMES["executive-clean"]): string {
  const linkify = (line: string) => {
    const pattern = /https?:\/\/[^\s<>"']+|www\.[^\s<>"']+/gi;
    let output = "";
    let cursor = 0;
    let firstHref: string | null = null;
    for (const match of line.matchAll(pattern)) {
      const start = match.index ?? 0;
      const rawUrl = match[0];
      const trailing = rawUrl.match(/[),.!?;:]+$/)?.[0] ?? "";
      const visibleUrl = trailing ? rawUrl.slice(0, -trailing.length) : rawUrl;
      const href = safeEmailLink(visibleUrl);
      if (!href) continue;
      output += escapeHtml(line.slice(cursor, start));
      output += `<a class="email-link" href="${escapeHtml(href)}" style="color:${ctaTheme.background};text-decoration:underline;text-underline-offset:2px">${escapeHtml(visibleUrl)}</a>${escapeHtml(trailing)}`;
      firstHref ??= href;
      cursor = start + rawUrl.length;
    }
    output += escapeHtml(line.slice(cursor));
    if (firstHref && /^(?:https?:\/\/|www\.)\S+$/i.test(line.trim())) {
      return `<a class="email-cta" href="${escapeHtml(firstHref)}" style="display:inline-block;margin:6px 2px;padding:11px 18px;border-radius:6px;background:${ctaTheme.background};color:#ffffff;font-weight:700;text-decoration:underline">${escapeHtml("Open link")} →</a>`;
    }
    if (firstHref) {
      output = output.replace(/\b(click here|click to activate|click activate|activate now|learn more|read more|view details|confirm|subscribe|register|sign up|get started|book now|download|shop now)\b/i, (phrase) =>
        `<a class="email-cta" href="${escapeHtml(firstHref!)}" style="display:inline-block;margin:4px 2px;padding:10px 16px;border-radius:6px;background:${ctaTheme.background};color:#ffffff;font-weight:700;text-decoration:underline">${escapeHtml(phrase)}</a>`
      );
    }
    return output;
  };
  return text.replace(/\r\n?/g, "\n").split("\n").map((line) => {
    const heading = line.match(/^#{1,3}\s+(.+)$/);
    if (heading) return `<h2 style="margin:24px 0 12px;font-size:21px;line-height:1.35;font-weight:700;color:#182230">${linkify(heading[1])}</h2>`;
    const boldDirective = line.match(/^\s*\*\*(.+)\*\*\s*$/);
    if (boldDirective) return `<p style="margin:0 0 14px"><strong style="font-weight:700;color:#182230">${linkify(boldDirective[1])}</strong></p>`;
    const content = linkify(line);
    const hasEmphasisCue = /[A-Z]{5,}/.test(line) && line === line.toUpperCase();
    const isDirective = hasEmphasisCue || /\b(?:important|action required|please confirm|must|deadline|urgent|do not|remember|click here|activate now|learn more|read more|view details|confirm|subscribe|register|sign up|get started|book now|download|shop now)\b/i.test(line);
    return `<p style="margin:0 0 14px;line-height:1.75${isDirective ? ";font-weight:700" : ""}">${line ? content : "&nbsp;"}</p>`;
  }).join("");
}

function replyBodyMarkup(
  htmlDraft: string,
  textDraft: string,
  ctaTheme: { background: string; hover: string } = HTML_CTA_THEMES["executive-clean"],
): string {
  const trimmedHtml = htmlDraft.trim();
  const hasHtml = /<\/?[a-z][^>]*>/i.test(trimmedHtml);
  const hasInlineImage = /<img\b/i.test(trimmedHtml);
  const draftTextMatches = replyHtmlTextMatchesDraft(plainTextFromHtml(trimmedHtml), textDraft);
  return hasHtml && ((textDraft.trim() && draftTextMatches) || (!textDraft.trim() && hasInlineImage))
    ? trimmedHtml
    : emailBodyMarkup(textDraft, ctaTheme);
}

function htmlEmailVariation(contentHtml: string, styleId: HtmlEmailStyleId, branding: HtmlEmailBranding = {}): string {
  const logoUrl = branding.logoUrl ? safeEmailLink(branding.logoUrl) : null;
  const logo = logoUrl && new URL(logoUrl).protocol === "https:"
    ? `<img src="${escapeHtml(logoUrl)}" alt="Email logo" width="180" style="display:block;width:auto;max-width:180px;max-height:72px;height:auto">`
    : "";
  const headerTitle = escapeHtml(branding.headerTitle?.trim() || "A message for you");
  const header = (color: string, font = "Arial,sans-serif", align = "left") => logo
    ? `<div style="margin-bottom:16px">${logo}</div>`
    : `<div style="font-family:${font};font-size:21px;font-weight:700;line-height:1.3;text-align:${align};color:${color}">${headerTitle}</div>`;
  const signature = branding.signatureText?.trim()
    ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:22px 0 0;border-collapse:collapse"><tr><td style="border-top:1px solid #d5dbe3;padding-top:14px;font-size:14px;line-height:1.65;color:#263244">${emailBodyMarkup(branding.signatureText)}</td></tr></table>`
    : "";
  const socialMarkup = HTML_SOCIAL_PLATFORMS.flatMap((platform) => {
    const rawUrl = branding.socialLinks?.[platform.id];
    if (!rawUrl) return [];
    const href = safeEmailLink(rawUrl);
    if (!href || !href.startsWith("https://")) return [];
    const hostname = new URL(href).hostname.toLowerCase();
    if (!platform.hosts.some((host) => hostname === host || hostname.endsWith(`.${host}`))) return [];
    return [`<td align="center" style="padding:4px"><a class="email-social-link" href="${escapeHtml(href)}" aria-label="${platform.label}" style="display:inline-block;min-width:32px;padding:8px 7px;border-radius:18px;background:#263244;color:#ffffff;font-family:Arial,sans-serif;font-size:12px;font-weight:700;line-height:16px;text-align:center;text-decoration:none;transition:background-color .2s ease,transform .2s ease">${platform.icon}</a></td>`];
  }).join("");
  const socialFooter = socialMarkup
    ? `<table role="presentation" cellspacing="0" cellpadding="0" border="0" align="center" style="margin:24px auto 0;border-collapse:collapse"><tr>${socialMarkup}</tr></table>`
    : "";
  const footerLinkUrl = branding.footerLinkUrl ? safeEmailLink(branding.footerLinkUrl) : null;
  const footerLink = footerLinkUrl?.startsWith("https://")
    ? `<p style="margin:14px 0 0;font-size:12px;line-height:1.5;text-align:center"><a href="${escapeHtml(footerLinkUrl)}" style="color:#475569;text-decoration:underline">${escapeHtml(branding.footerLinkLabel?.trim() || "Unsubscribe")}</a></p>`
    : "";
  const ctaTheme = HTML_CTA_THEMES[styleId];
  const replyBodyContent = `${HTML_REPLY_BODY_SLOT_START}${contentHtml}${HTML_REPLY_BODY_SLOT_END}`;
  const footer = (textColor: string, borderColor: string, background = "transparent", alignment = "center") =>
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin-top:24px;border-collapse:collapse;background:${background}"><tr><td align="${alignment}" style="border-top:1px solid ${borderColor};padding:18px 20px 8px;color:${textColor};font-family:Arial,sans-serif;font-size:12px;line-height:1.5;text-align:${alignment}">Thanks for staying in touch.${socialFooter}${footerLink}</td></tr></table>`;
  const hoverStyles = `<style>.email-cta:hover{background-color:${ctaTheme.hover}!important;transform:translateY(-2px);text-decoration:underline!important}.email-cta:focus{outline:3px solid #111827;outline-offset:3px}.email-link:hover{color:${ctaTheme.hover}!important}.email-social-link:hover{background-color:${ctaTheme.hover}!important;transform:translateY(-2px)}.email-social-link:focus{outline:3px solid #111827;outline-offset:3px}</style>`;
  const shell = (background: string, card: string, contents: string, extra = "") =>
    `<!doctype html><html><head>${hoverStyles}</head><body style="margin:0;padding:24px;background:${background};font-family:Arial,Helvetica,sans-serif;color:#182230"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="${background}" style="width:100%;border-collapse:collapse;background:${background}"><tr><td align="center" bgcolor="${background}" style="padding:24px 12px;background:${background}"><table role="presentation" width="640" cellspacing="0" cellpadding="0" border="0" style="width:100%;max-width:640px;border-collapse:collapse;background:${card};${extra}"><tr><td>${contents}</td></tr></table></td></tr></table></body></html>`;
  const body = `<div style="font-size:16px;line-height:1.7">${replyBodyContent}</div>`;
  switch (styleId) {
    case "dark-obsidian":
      return shell("#090b14", "#141827",
        `<div style="height:5px;background:#23d5e8"></div><div style="padding:36px 34px;border:1px solid #7657d5;box-shadow:0 0 20px rgba(34,211,238,.18),0 0 36px rgba(139,92,246,.14);color:#f3f4f6">${header("#e5e7eb") }<div style="font-size:16px;line-height:1.8;color:#e5e7eb">${replyBodyContent}</div>${signature}${footer("#aeb8cc","#39435a","#141827")}</div>`);
    case "gradient-hero":
      return shell("#f2f5fb", "#ffffff",
        `<div style="padding:30px 32px;background-color:#4f46e5;background-image:linear-gradient(120deg,#4f46e5,#0891b2);color:#ffffff">${logo ? `${logo}<div style="font-size:26px;font-weight:bold">${headerTitle}</div>` : `<div style="font-size:26px;font-weight:bold">${headerTitle}</div>`}</div><div style="padding:32px;color:#253047">${body}${signature}${footer("#667085","#e5e7eb","#ffffff")}</div>`);
    case "minimalist-editorial":
      return shell("#ffffff", "#ffffff",
        `<div style="padding:46px 42px;color:#20242b">${header("#20242b","Georgia,serif")}<div style="height:1px;background:#cfd3d8;margin:24px 0 30px"></div><div style="font-family:Georgia,serif;font-size:17px;line-height:1.9">${replyBodyContent}</div>${signature}<div style="height:1px;background:#cfd3d8;margin:32px 0 0"></div>${footer("#667085","#cfd3d8","#ffffff")}</div>`);
    case "social-footer":
      return shell("#edf3f7", "#ffffff",
        `<div style="height:7px;background:#087e8b"></div><div style="padding:30px 32px;color:#243746">${header("#087e8b")}${body}${signature}<div style="height:1px;background:#d9e3e8;margin:28px 0 0"></div>${footer("#526777","#d9e3e8","#f8fbfc")}</div>`);
    case "compact-notice":
      return shell("#f3f4f6", "#ffffff",
        `<div style="padding:20px 24px;background:#1f2937">${logo || header("#f9fafb")}</div><div style="padding:22px 24px"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;border:1px solid #e5e7eb"><tr><td style="padding:18px 20px;font-size:14px;line-height:1.65;color:#263244">${replyBodyContent}${signature}</td></tr></table><div style="padding-top:16px;font-size:11px;color:#667085">Please keep this message for your records.</div>${footer("#667085","#e5e7eb","#f9fafb")}</div>`);
    case "warm-newsletter":
      return shell("#fbf5eb", "#fffdf9",
        `<div style="padding:34px 36px;color:#3e332a"><div style="height:4px;background:#c17745"></div><div style="margin:24px 0">${logo}</div><h1 style="margin:0 0 20px;font-family:Georgia,serif;font-size:28px;font-weight:500;color:#784b32">${headerTitle}</h1><div style="font-size:16px;line-height:1.85">${replyBodyContent}</div>${signature}${footer("#7d6859","#eadcc9","#fffdf9")}</div>`);
    case "split-feature":
      return shell("#eef2ff", "#ffffff",
        `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse"><tr><td width="34%" valign="top" style="padding:30px 20px;background:#3730a3;color:#fff">${logo || header("#ffffff","Arial,sans-serif","left")}</td><td valign="top" style="padding:34px 30px;color:#263244">${body}${signature}${footer("#526077","#d9dded","#f8f9ff","left")}</td></tr></table>`);
    case "invoice-receipt":
      return shell("#f1f5f9", "#ffffff",
        `<div style="padding:28px 30px;border-top:5px solid #0f766e;color:#253244">${header("#0f766e")}<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse"><tr><td style="padding:14px;background:#f0fdfa;border:1px solid #ccfbf1;font-size:14px;line-height:1.7">${replyBodyContent}${signature}</td></tr></table><p style="margin:18px 0 0;color:#64748b;font-size:12px">Keep this message for your records.</p>${footer("#64748b","#ccfbf1","#f0fdfa")}</div>`);
    case "announcement-banner":
      return shell("#f5f3ff", "#ffffff",
        `<div style="padding:0 0 26px;color:#29243c"><div style="padding:20px 30px;background:#6d28d9;color:#fff">${logo || header("#ffffff")}</div><div style="padding:30px">${body}${signature}${footer("#625a75","#e6e1f1","#faf9ff")}</div></div>`);
    case "executive-clean":
    default:
      return shell("#f4f6f8", "#ffffff",
        `<div style="height:5px;background:#2563eb"></div><div style="padding:34px 36px;color:#263244">${header("#2563eb")}${body}${signature}${footer("#667085","#e8ebef","#f8fafc")}</div>`);
  }
}

function createHtmlEmailSamples(sourceText: string, branding: HtmlEmailBranding = {}): HtmlEmailSample[] {
  return HTML_EMAIL_STYLES.map((style) => ({
    ...style,
    html: htmlEmailVariation(emailBodyMarkup(sourceText, HTML_CTA_THEMES[style.id]), style.id, branding),
  }));
}
interface SavedReminder {
  id: string;
  messageId: string;
  subject: string;
  body: string;
  format?: "text" | "html";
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
}
type Audience = "all" | "all_lists" | "today" | "list" | "batch" | "reminder";
type MessageSection = "replyInbox" | "conversations" | "reminders" | "bounces" | "saved" | "templates";
type LibraryKind = "snippet" | "template";
type PersistedActionKind = "reply" | "send" | "schedule" | "campaign_send" | "campaign_schedule" | "sync" | "save_draft";
interface PersistedAction {
  kind: PersistedActionKind;
  startedAt: string;
}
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
  messageId: string | null;
  attemptIds: number[];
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
  const normalizeRows = (
    rows: Array<Record<string, unknown>>,
    baselineFallback: boolean,
  ): MessageSmtpAccount[] => rows.map((row) => {
    const { inbound_webhook_token: webhookToken, baseline_hourly_limit: baseline, ...account } = row;
    return {
      ...account,
      baseline_hourly_limit: baselineFallback
        ? Math.min(Number(row.hourly_limit), 20)
        : Number(baseline),
      inbound_webhook_enabled: typeof webhookToken === "string" && Boolean(webhookToken.trim()),
    } as MessageSmtpAccount;
  });
  const current = await supabase.from("smtp_configs")
    .select("id,host,from_email,from_name,imap_host,baseline_hourly_limit,hourly_limit,is_active,inbound_webhook_token")
    .order("created_at", { ascending: false })
    .range(offset, offset + 999);
  if (!current.error) {
    return { data: normalizeRows(current.data ?? [], false), error: null, usingLegacyBaseline: false };
  }
  if (current.error.code !== "42703" || !/baseline_hourly_limit|inbound_webhook_token/i.test(current.error.message)) {
    return { data: null, error: current.error, usingLegacyBaseline: false };
  }

  const legacy = await supabase.from("smtp_configs")
    .select("id,host,from_email,from_name,imap_host,hourly_limit,is_active,inbound_webhook_token")
    .order("created_at", { ascending: false })
    .range(offset, offset + 999);
  if (!legacy.error) {
    return { data: normalizeRows(legacy.data ?? [], true), error: null, usingLegacyBaseline: true };
  }
  if (legacy.error.code !== "42703" || !/inbound_webhook_token/i.test(legacy.error.message)) {
    return { data: null, error: legacy.error, usingLegacyBaseline: false };
  }

  const withoutWebhookStatus = await supabase.from("smtp_configs")
    .select("id,host,from_email,from_name,imap_host,hourly_limit,is_active")
    .order("created_at", { ascending: false })
    .range(offset, offset + 999);
  if (withoutWebhookStatus.error) return { data: null, error: withoutWebhookStatus.error, usingLegacyBaseline: false };
  return {
    data: (withoutWebhookStatus.data ?? []).map((row) => ({
      ...row,
      baseline_hourly_limit: Math.min(row.hourly_limit, 20),
      inbound_webhook_enabled: false,
    })) as MessageSmtpAccount[],
    error: null,
    usingLegacyBaseline: true,
  };
}

const MESSAGE_PAGE_CACHE_VERSION = 1;

function messagePageCacheKey(userId: string): string {
  return `netvantage-message-page-v${MESSAGE_PAGE_CACHE_VERSION}:${userId}`;
}

const MESSAGE_UI_STATE_VERSION = 1;

function messageUiStateKey(userId: string): string {
  return `netvantage-message-ui-v${MESSAGE_UI_STATE_VERSION}:${userId}`;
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

function isMessageSection(value: unknown): value is MessageSection {
  return ["replyInbox", "conversations", "reminders", "bounces", "saved", "templates"].includes(String(value));
}

function isAudience(value: unknown): value is Audience {
  return ["all", "all_lists", "today", "list", "batch", "reminder"].includes(String(value));
}

function isLibraryKind(value: unknown): value is LibraryKind {
  return value === "snippet" || value === "template";
}

function isConversationView(value: unknown): value is "threads" | "mailbox" {
  return value === "threads" || value === "mailbox";
}

function isMessageFormat(value: unknown): value is "text" | "html" {
  return value === "text" || value === "html";
}

function isSendTiming(value: unknown): value is "now" | "scheduled" {
  return value === "now" || value === "scheduled";
}

function isCampaignStatusFilter(value: unknown): value is "all" | "outbound" | "active" | "draft" {
  return value === "all" || value === "outbound" || value === "active" || value === "draft";
}

function isStringArray(value: unknown): value is string[] {
  return isArrayOf(value, isString);
}

function isHtmlSocialLinks(value: unknown): value is HtmlSocialLinks {
  return isRecord(value) && Object.values(value).every(isString);
}

function isPersistedAction(value: unknown): value is PersistedAction {
  return isRecord(value) &&
    ["reply", "send", "schedule", "campaign_send", "campaign_schedule", "sync", "save_draft"].includes(String(value.kind)) &&
    isString(value.startedAt);
}

function readMessageManagerUiState(userId: string): Record<string, unknown> | null {
  try {
    const raw = sessionStorage.getItem(messageUiStateKey(userId));
    if (!raw) return null;
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value) || value.version !== MESSAGE_UI_STATE_VERSION || value.userId !== userId) return null;
    return value;
  } catch (error) {
    console.warn("Could not restore the saved message composer state.", error);
    return null;
  }
}

function restoredValue<T>(
  state: Record<string, unknown> | null,
  key: string,
  guard: (value: unknown) => value is T,
): T | undefined {
  const value = state?.[key];
  return guard(value) ? value : undefined;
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
    (value.inbound_webhook_enabled === undefined || typeof value.inbound_webhook_enabled === "boolean") &&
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
    isString(value.last_adjustment) && isNumber(value.health_score);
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
  return messages.find((message) => message.recipient_type !== "campaign" && message.recipient_type !== "reminder" &&
    (organizations[message.id] ?? defaultMessageOrganization()).kind === "template")?.id ?? "";
}

function buildFailureRecords(attempts: DeliveryAttempt[], bounces: BounceEntry[]): FailureRecord[] {
  const records = new Map<string, {
    recipient: string;
    messageId: string | null;
    attemptIds: number[];
    attemptCount: number;
    latestAttempt: DeliveryAttempt | null;
    bounceEntry: BounceEntry | null;
  }>();
  const keyFor = (campaignId: string | null, messageId: string | null, recipient: string, fallback: string) =>
    `${campaignId ?? messageId ?? fallback}:${recipient.toLowerCase()}`;

  attempts.forEach((attempt) => {
    const key = keyFor(attempt.campaign_queue_id, attempt.message_id, attempt.recipient, `attempt-${attempt.id}`);
    const record = records.get(key) ?? { recipient: attempt.recipient, messageId: attempt.message_id, attemptIds: [], attemptCount: 0, latestAttempt: null, bounceEntry: null };
    if (attempt.outcome !== "sent") {
      record.attemptCount += 1;
      record.attemptIds.push(attempt.id);
    }
    if (!record.latestAttempt || attempt.created_at > record.latestAttempt.created_at) record.latestAttempt = attempt;
    records.set(key, record);
  });

  bounces.forEach((entry) => {
    const key = keyFor(entry.campaign_queue_id, entry.message_id, entry.recipient, `bounce-${entry.id}`);
    const record = records.get(key) ?? { recipient: entry.recipient, messageId: entry.message_id, attemptIds: [], attemptCount: 0, latestAttempt: null, bounceEntry: null };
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
      messageId: record.bounceEntry?.message_id ?? record.latestAttempt?.message_id ?? record.messageId,
      attemptIds: record.attemptIds,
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

function cleanReplyInboxPreview(body: string, senderName: string, senderEmail: string): string {
  const previewText = /<\/?[a-z][\s\S]*>/i.test(body) ? plainTextFromHtml(body) : body;
  const lines = previewText.replace(/\r\n?/g, "\n").split("\n");
  const quotedAttributionIndex = lines.findIndex((line) => {
    const trimmed = line.trim();
    return trimmed.startsWith(">") ||
      /^On\b.*(?:\bwrote:|<[^>]*@[^>]*>|\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2}\b|\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b|\b\d{4}-\d{2}-\d{2}\b)/i.test(trimmed) ||
      /^[-_]{2,}\s*(?:original|forwarded) message\s*[-_]{2,}$/i.test(trimmed);
  });
  const contentLines = quotedAttributionIndex >= 0 ? lines.slice(0, quotedAttributionIndex) : lines;
  const identities = new Set([senderName, senderEmail, `${senderName} <${senderEmail}>`]
    .map((identity) => identity.trim().replace(/[<>]/g, "").toLowerCase()));
  const cleaned = contentLines
    .filter((line) => !identities.has(line.trim().replace(/[<>]/g, "").replace(/[\s:.,;]+$/g, "").toLowerCase()))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > 180 ? `${cleaned.slice(0, 177).trimEnd()}…` : cleaned;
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

function plainTextFromHtml(html: string): string {
  if (typeof DOMParser === "undefined") {
    return html
      .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
      .replace(/<\/(p|div|li|h[1-6]|tr)\s*>/gi, "\n")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, "\"")
      .replace(/&#39;/gi, "'")
      .replace(/[\t ]+/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }
  const parsed = new DOMParser().parseFromString(html, "text/html");
  return (parsed.body.innerText || parsed.body.textContent || "")
    .replace(/\u00a0/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function sanitizeReplyComposerHtml(html: string): string {
  if (typeof DOMParser === "undefined") {
    const tags = new Set(["a", "b", "blockquote", "br", "div", "em", "h1", "h2", "h3", "hr", "i", "img", "li", "ol", "p", "span", "strong", "u", "ul"]);
    const voidTags = new Set(["br", "hr", "img"]);
    return html.replace(/<!--[\s\S]*?-->/g, "").replace(/<\/?([a-z][\w:-]*)\b([^>]*)>/gi, (tag, rawName: string, rawAttributes: string) => {
      const name = rawName.toLowerCase();
      if (!tags.has(name)) return "";
      if (tag.startsWith("</")) return voidTags.has(name) ? "" : `</${name}>`;
      const attributes: string[] = [];
      const attributePattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
      for (const match of rawAttributes.matchAll(attributePattern)) {
        const attribute = match[1].toLowerCase();
        const value = match[2] ?? match[3] ?? match[4] ?? "";
        if (attribute === "title" || attribute === "alt") {
          attributes.push(`${attribute}="${escapeHtml(value)}"`);
        } else if (attribute === "href" && name === "a" && /^(https?:|mailto:)/i.test(value)) {
          attributes.push(`href="${escapeHtml(value)}"`);
        } else if (attribute === "src" && name === "img" && /^(https?:|cid:[a-f0-9]{32})/i.test(value)) {
          attributes.push(`src="${escapeHtml(value)}"`);
        } else if (attribute === "style" && name === "img") {
          attributes.push('style="max-width:100%;height:auto"');
        } else if (attribute === "style" && /^(p|div|h1|h2|h3)$/.test(name)) {
          const alignment = value.match(/text-align\s*:\s*(left|center|right|justify)/i)?.[1];
          if (alignment) attributes.push(`style="text-align:${alignment.toLowerCase()}"`);
        }
      }
      if (name === "img" && !attributes.some((attribute) => attribute.startsWith("src="))) return "";
      return `<${name}${attributes.length ? ` ${attributes.join(" ")}` : ""}>`;
    });
  }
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

function emailPreviewDocument(html: string, fitContent = false): string {
  const responsiveStyle = fitContent
    ? "<style>html,body{height:auto!important;min-height:0!important;width:100%!important;max-width:100%!important;overflow-x:hidden!important;overflow-y:visible!important;margin:0!important}img,table,video,iframe{max-width:100%!important}td,th{overflow-wrap:anywhere!important}</style>"
    : "";
  const protections = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; connect-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; img-src https: http: data:; style-src 'unsafe-inline' https: http:; font-src https: http: data:"><style>html,body{background:#fff;}</style>${responsiveStyle}`;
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

function htmlWithInlineReplyImages(
  html: string,
  inlineImages: readonly Pick<ReplyAttachment, "id" | "contentType" | "base64">[] = [],
): string {
  return inlineImages.reduce((previewHtml, image) => {
    const cidSource = new RegExp(`(src\\s*=\\s*["'])cid:${image.id}(["'])`, "gi");
    return previewHtml.replace(
      cidSource,
      (_match, prefix: string, suffix: string) => `${prefix}data:${image.contentType};base64,${image.base64}${suffix}`,
    );
  }, html);
}

function ThreadHtmlPreview({
  html,
  subject,
  className,
  inlineImages,
  fitContent = false,
}: {
  html: string;
  subject: string;
  className?: string;
  inlineImages?: readonly Pick<ReplyAttachment, "id" | "contentType" | "base64">[];
  fitContent?: boolean;
}) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const frameHeightRef = useRef(160);
  const [frameHeight, setFrameHeight] = useState(160);
  const updateFrameHeight = useCallback(() => {
    const frameDocument = iframeRef.current?.contentDocument;
    if (!frameDocument) return;
    const measuredHeight = Math.ceil(Math.max(
      frameDocument.documentElement?.scrollHeight ?? 0,
      frameDocument.body?.scrollHeight ?? 0,
    ));
    const nextHeight = measuredHeight;
    if (nextHeight > 0 && nextHeight !== frameHeightRef.current) {
      frameHeightRef.current = nextHeight;
      setFrameHeight(nextHeight);
    }
  }, []);
  const handleFrameLoad = useCallback(() => {
    if (!fitContent) return;
    resizeObserverRef.current?.disconnect();
    const frameDocument = iframeRef.current?.contentDocument;
    if (!frameDocument) return;
    const observer = new ResizeObserver(updateFrameHeight);
    if (frameDocument.documentElement) observer.observe(frameDocument.documentElement);
    if (frameDocument.body) observer.observe(frameDocument.body);
    resizeObserverRef.current = observer;
    updateFrameHeight();
  }, [fitContent, updateFrameHeight]);

  useEffect(() => () => resizeObserverRef.current?.disconnect(), []);

  return (
    <iframe
      ref={iframeRef}
      onLoad={handleFrameLoad}
      title={`HTML message preview: ${subject || "Email"}`}
      sandbox={fitContent ? "allow-same-origin" : ""}
      referrerPolicy="no-referrer"
      scrolling={fitContent ? "no" : undefined}
      srcDoc={emailPreviewDocument(htmlWithInlineReplyImages(html, inlineImages), fitContent)}
      style={fitContent ? { height: frameHeight } : undefined}
      className={`${fitContent ? "mt-1" : "mt-2"} block w-full max-w-full rounded-lg border border-neutral-200 bg-white ${className ?? (fitContent ? "" : "h-72")}`}
    />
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
  const eligibility = new Map<string, { suppressed_at: string | null }>();
  for (let offset = 0; offset < emails.length; offset += 200) {
    const { data, error } = await supabase.from("email_contacts").select("email,suppressed_at")
      .in("email", emails.slice(offset, offset + 200).map((email) => email.toLowerCase()));
    if (error) throw error;
    (data ?? []).forEach((contact) => eligibility.set(contact.email.toLowerCase(), {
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
    if (knownContact?.suppressed_at) return false;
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
  const [initialUiState] = useState(() => session?.user.id ? readMessageManagerUiState(session.user.id) : null);
  const restoredSmtpConfigId = restoredValue(initialUiState, "smtpConfigId", isString);
  const [messages, setMessages] = useState<EmailMessage[]>(initialCache?.messages ?? []);
  const [lists, setLists] = useState<SavedList[]>(initialCache?.lists ?? []);
  const [listContactCounts, setListContactCounts] = useState<Record<string, number>>({});
  const listIdsKey = useMemo(() => lists.map((list) => list.id).sort().join("|"), [lists]);
  const [config, setConfig] = useState<SmtpSummary | null>(() => {
    const configId = restoredValue(initialUiState, "smtpConfigId", isString);
    const account = configId ? initialCache?.smtpAccounts.find((item) => item.id === configId) : undefined;
    return account
      ? { id: account.id, from_email: account.from_email, imap_host: account.imap_host }
      : initialCache?.config ?? null;
  });
  const [smtpSchemaWarning, setSmtpSchemaWarning] = useState(false);
  const [smtpAccounts, setSmtpAccounts] = useState<MessagePageCache["smtpAccounts"]>(initialCache?.smtpAccounts ?? []);
  const [providerThrottles, setProviderThrottles] = useState<ProviderThrottle[]>(initialCache?.providerThrottles ?? []);
  const [showThrottleDetails, setShowThrottleDetails] = useState(false);
  const [clockNow, setClockNow] = useState(() => Date.now());
  const [queue, setQueue] = useState<CampaignQueueItem[]>(initialCache?.queue ?? []);
  const [campaigns, setCampaigns] = useState<CampaignQueueItem[]>(initialCache?.campaigns ?? []);
  const [threads, setThreads] = useState<EmailMessageThread[]>(initialCache?.threads ?? []);
  const [campaignReplyCounts, setCampaignReplyCounts] = useState<Record<string, number>>(initialCache?.campaignReplyCounts ?? {});
  const [unreadReplyCounts, setUnreadReplyCounts] = useState<Record<string, number>>({});
  const [latestReplySnippets, setLatestReplySnippets] = useState<Record<string, string>>({});
  const [latestReplyDirections, setLatestReplyDirections] = useState<Record<string, "inbound" | "outbound">>({});
  const previousUnreadReplyTotalRef = useRef<number | null>(null);
  const [selectedReplyThreadIds, setSelectedReplyThreadIds] = useState<Set<string>>(() => new Set());
  const [deletedThreadIds, setDeletedThreadIds] = useState<Set<string>>(() => new Set(initialCache?.deletedThreadIds ?? []));
  const [mailboxMessages, setMailboxMessages] = useState<ImapMessage[]>(initialCache?.mailboxMessages ?? []);
  const [mailboxHasMore, setMailboxHasMore] = useState(initialCache?.mailboxHasMore ?? false);
  const [mailboxLoadedCount, setMailboxLoadedCount] = useState(initialCache?.mailboxLoadedCount ?? initialCache?.mailboxMessages.length ?? 0);
  const [loadingOlderMailboxMessages, setLoadingOlderMailboxMessages] = useState(false);
  const [mailboxFolders, setMailboxFolders] = useState<ImapFolder[]>(initialCache?.mailboxFolders ?? [{ path: "INBOX", specialUse: "\\Inbox" }]);
  const [selectedMailboxFolder, setSelectedMailboxFolder] = useState(() =>
    restoredValue(initialUiState, "selectedMailboxFolder", isString) ?? initialCache?.selectedMailboxFolder ?? "INBOX",
  );
  const [selectedMailboxMessageId, setSelectedMailboxMessageId] = useState<string | null>(() =>
    restoredValue(initialUiState, "selectedMailboxMessageId", isNullableString) ?? null,
  );
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(() =>
    restoredValue(initialUiState, "selectedThreadId", isNullableString) ?? null,
  );
  const [replyComposerOpen, setReplyComposerOpen] = useState(() =>
    restoredValue(initialUiState, "replyComposerOpen", (value): value is boolean => typeof value === "boolean") ?? false,
  );
  const suppressDesktopThreadAutoSelectRef = useRef(false);
  const replyInboxListRef = useRef<HTMLDivElement>(null);
  const campaignsListRef = useRef<HTMLDivElement>(null);
  const campaignThreadsListRef = useRef<HTMLDivElement>(null);
  const activeConversationsListRef = useRef<HTMLDivElement>(null);
  const [selectedCampaignId, setSelectedCampaignId] = useState<string | null>(() =>
    restoredValue(initialUiState, "selectedCampaignId", isNullableString) ?? null,
  );
  const [isMobileViewport, setIsMobileViewport] = useState(() => typeof window !== "undefined" && window.matchMedia("(max-width: 1023px)").matches);
  const [mobileMessageMenuOpen, setMobileMessageMenuOpen] = useState(() =>
    restoredValue(initialUiState, "mobileMessageMenuOpen", (value): value is boolean => typeof value === "boolean") ?? false,
  );
  const [conversationView, setConversationView] = useState<"threads" | "mailbox">(() =>
    restoredValue(initialUiState, "conversationView", isConversationView) ?? "threads",
  );
  const isMobileThreadFocus = isMobileViewport && selectedThreadId !== null;
  const isMobileMailboxMessageFocus = isMobileViewport &&
    conversationView === "mailbox" && selectedMailboxMessageId !== null;
  const isMobileConversationFocus = isMobileThreadFocus || isMobileMailboxMessageFocus;
  const [threadReplies, setThreadReplies] = useState<EmailMessageReply[]>([]);
  const [threadEvents, setThreadEvents] = useState<EmailMessageEvent[]>([]);
  const [deliveryLogOpen, setDeliveryLogOpen] = useState(() =>
    restoredValue(initialUiState, "deliveryLogOpen", (value): value is boolean => typeof value === "boolean") ?? false,
  );
  const [replyDraft, setReplyDraft] = useState(() => restoredValue(initialUiState, "replyDraft", isString) ?? "");
  const [replyDraftHtml, setReplyDraftHtml] = useState(() =>
    sanitizeReplyComposerHtml(restoredValue(initialUiState, "replyDraftHtml", isString) ?? ""),
  );
  const [replyPreview, setReplyPreview] = useState<ReplyHtmlPreviewDraft | null>(null);
  const [replyPreviewError, setReplyPreviewError] = useState("");
  const [generatingReplyPreview, setGeneratingReplyPreview] = useState(false);
  const [showReplyInboxFilters, setShowReplyInboxFilters] = useState(false);
  const [replyInboxPageIndex, setReplyInboxPageIndex] = useState(0);
  const [campaignPageIndex, setCampaignPageIndex] = useState(0);
  const [campaignThreadsPageIndex, setCampaignThreadsPageIndex] = useState(0);
  const [activeConversationsPageIndex, setActiveConversationsPageIndex] = useState(0);
  const [replyAttachments, setReplyAttachments] = useState<ReplyAttachment[]>([]);
  const [replyTemplateId, setReplyTemplateId] = useState(() => restoredValue(initialUiState, "replyTemplateId", isString) ?? "");
  const [threadSearch, setThreadSearch] = useState(() => restoredValue(initialUiState, "threadSearch", isString) ?? "");
  const [contactProfiles, setContactProfiles] = useState<Record<string, ContactProfile>>({});
  const [campaignSearch, setCampaignSearch] = useState(() => restoredValue(initialUiState, "campaignSearch", isString) ?? "");
  const [campaignStatusFilter, setCampaignStatusFilter] = useState<"all" | "outbound" | "active" | "draft">(() =>
    restoredValue(initialUiState, "campaignStatusFilter", isCampaignStatusFilter) ?? "all",
  );
  const [sendingReply, setSendingReply] = useState(false);
  const [replyActionId, setReplyActionId] = useState<string | null>(null);
  const [section, setSection] = useState<MessageSection>(() =>
    restoredValue(initialUiState, "section", isMessageSection) ?? "replyInbox",
  );
  const [deliveryAttempts, setDeliveryAttempts] = useState<DeliveryAttempt[]>(initialCache?.deliveryAttempts ?? []);
  const [deliveryMetrics, setDeliveryMetrics] = useState<DeliveryMetrics>(initialCache?.deliveryMetrics ?? {
    sent: 0, failed: 0, throttled: 0, bounces: 0, replied: 0, queued: 0,
  });
  const [bounceEntries, setBounceEntries] = useState<BounceEntry[]>(initialCache?.bounceEntries ?? []);
  const [suppressedRecipients, setSuppressedRecipients] = useState<Set<string>>(() => new Set(initialCache?.suppressedRecipients ?? []));
  const [messageOrganizations, setMessageOrganizations] = useState<MessageOrganizations>({});
  const [organizationMetadataReady, setOrganizationMetadataReady] = useState(false);
  const [contentSearch, setContentSearch] = useState(() => restoredValue(initialUiState, "contentSearch", isString) ?? "");
  const [contentCategoryFilter, setContentCategoryFilter] = useState(() => restoredValue(initialUiState, "contentCategoryFilter", isString) ?? "all");
  const [messageId, setMessageId] = useState(() => restoredValue(initialUiState, "messageId", isString) ?? "");
  const [editing, setEditing] = useState<EmailMessage | null>(() => {
    const editingId = restoredValue(initialUiState, "editingId", isString);
    return initialCache?.messages.find((message) => message.id === editingId) ?? null;
  });
  const [editorOpen, setEditorOpen] = useState(() =>
    restoredValue(initialUiState, "editorOpen", (value): value is boolean => typeof value === "boolean") ?? false,
  );
  const [contentKind, setContentKind] = useState<LibraryKind>(() =>
    restoredValue(initialUiState, "contentKind", isLibraryKind) ?? "template",
  );
  const [category, setCategory] = useState(() => restoredValue(initialUiState, "category", isString) ?? "");
  const [tagInput, setTagInput] = useState(() => restoredValue(initialUiState, "tagInput", isString) ?? "");
  const [htmlPreviewMode, setHtmlPreviewMode] = useState<"code" | "preview">(() =>
    restoredValue(initialUiState, "htmlPreviewMode", (value): value is "code" | "preview" => value === "code" || value === "preview") ?? "code",
  );
  const [previewSavedTemplate, setPreviewSavedTemplate] = useState<EmailMessage | null>(null);
  const [htmlGeneratorSource, setHtmlGeneratorSource] = useState(() => restoredValue(initialUiState, "htmlGeneratorSource", isString) ?? "");
  const [htmlStyleId, setHtmlStyleId] = useState<HtmlEmailStyleId | null>(() =>
    restoredValue(initialUiState, "htmlStyleId", isHtmlEmailStyleId) ?? null,
  );
  const [htmlSourceText, setHtmlSourceText] = useState(() => restoredValue(initialUiState, "htmlSourceText", isString) ?? "");
  const [htmlLogoUrl, setHtmlLogoUrl] = useState(() => restoredValue(initialUiState, "htmlLogoUrl", isString) ?? "");
  const [htmlSocialLinks, setHtmlSocialLinks] = useState<HtmlSocialLinks>(() =>
    restoredValue(initialUiState, "htmlSocialLinks", isHtmlSocialLinks) ?? {},
  );
  const [htmlSignatureText, setHtmlSignatureText] = useState(() => restoredValue(initialUiState, "htmlSignatureText", isString) ?? "");
  const [htmlFooterLinkEnabled, setHtmlFooterLinkEnabled] = useState(() =>
    restoredValue(initialUiState, "htmlFooterLinkEnabled", (value): value is boolean => typeof value === "boolean") ?? false,
  );
  const [htmlFooterLinkLabel, setHtmlFooterLinkLabel] = useState(() => restoredValue(initialUiState, "htmlFooterLinkLabel", isString) ?? "Unsubscribe");
  const [htmlFooterLinkUrl, setHtmlFooterLinkUrl] = useState(() => restoredValue(initialUiState, "htmlFooterLinkUrl", isString) ?? "");
  const [htmlLogoUploading, setHtmlLogoUploading] = useState(false);
  const [htmlLogoUploadError, setHtmlLogoUploadError] = useState<string | null>(null);
  const [htmlSamples, setHtmlSamples] = useState<HtmlEmailSample[]>([]);
  const [htmlSampleIndex, setHtmlSampleIndex] = useState(0);
  const [htmlSampleSource, setHtmlSampleSource] = useState("");
  const [htmlSampleSubject, setHtmlSampleSubject] = useState("");
  const [htmlSampleLogoUrl, setHtmlSampleLogoUrl] = useState("");
  const [htmlSampleSocialLinks, setHtmlSampleSocialLinks] = useState<HtmlSocialLinks>({});
  const [htmlSampleSignatureText, setHtmlSampleSignatureText] = useState("");
  const [htmlSampleFooterLinkLabel, setHtmlSampleFooterLinkLabel] = useState("Unsubscribe");
  const [htmlSampleFooterLinkUrl, setHtmlSampleFooterLinkUrl] = useState<string | null>(null);
  const [previewingSavedHtml, setPreviewingSavedHtml] = useState(false);
  const [subject, setSubject] = useState(() => restoredValue(initialUiState, "subject", isString) ?? "");
  const [body, setBody] = useState(() => restoredValue(initialUiState, "body", isString) ?? "");
  const [format, setFormat] = useState<"text" | "html">(() =>
    restoredValue(initialUiState, "format", isMessageFormat) ?? "text",
  );
  const [audience, setAudience] = useState<Audience>(() =>
    restoredValue(initialUiState, "audience", isAudience) ?? "all",
  );
  const [listId, setListId] = useState(() => restoredValue(initialUiState, "listId", isString) ?? "");
  const [batchRecipients, setBatchRecipients] = useState<string[]>(() =>
    restoredValue(initialUiState, "batchRecipients", isStringArray) ?? [],
  );
  const [batchRecipientListId, setBatchRecipientListId] = useState(() => restoredValue(initialUiState, "batchRecipientListId", isString) ?? "");
  const [batchSourceRunId, setBatchSourceRunId] = useState<string | null>(() =>
    restoredValue(initialUiState, "batchSourceRunId", isNullableString) ?? null,
  );
  const [batchRecipientMode, setBatchRecipientMode] = useState<"scraped" | "verified">(() =>
    restoredValue(initialUiState, "batchRecipientMode", (value): value is "scraped" | "verified" => value === "scraped" || value === "verified") ?? "scraped",
  );
  const [batchLabel, setBatchLabel] = useState(() => restoredValue(initialUiState, "batchLabel", isString) ?? "");
  const [batchSaveOpen, setBatchSaveOpen] = useState(() =>
    restoredValue(initialUiState, "batchSaveOpen", (value): value is boolean => typeof value === "boolean") ?? false,
  );
  const [batchListTarget, setBatchListTarget] = useState(() => restoredValue(initialUiState, "batchListTarget", isString) ?? "");
  const [newBatchListName, setNewBatchListName] = useState(() => restoredValue(initialUiState, "newBatchListName", isString) ?? "");
  const [isReminder, setIsReminder] = useState(() =>
    restoredValue(initialUiState, "isReminder", (value): value is boolean => typeof value === "boolean") ?? false,
  );
  const [sendTiming, setSendTiming] = useState<"now" | "scheduled">(() =>
    restoredValue(initialUiState, "sendTiming", isSendTiming) ?? "now",
  );
  const [scheduledAt, setScheduledAt] = useState(() =>
    restoredValue(initialUiState, "scheduledAt", isString) ?? localDateTimeValue(new Date(Date.now() + 5 * 60_000)),
  );
  const [reminderRecipients, setReminderRecipients] = useState<string[]>(() =>
    restoredValue(initialUiState, "reminderRecipients", isStringArray) ?? [],
  );
  const [reminderLabel, setReminderLabel] = useState(() => restoredValue(initialUiState, "reminderLabel", isString) ?? "");
  const [reminderSubject, setReminderSubject] = useState(() => restoredValue(initialUiState, "reminderSubject", isString) ?? "");
  const [reminderBody, setReminderBody] = useState(() => restoredValue(initialUiState, "reminderBody", isString) ?? "");
  const [reminderFormat, setReminderFormat] = useState<"text" | "html">(() =>
    restoredValue(initialUiState, "reminderFormat", isMessageFormat) ?? "text",
  );
  const [reminderCampaignId, setReminderCampaignId] = useState<string | null>(() =>
    restoredValue(initialUiState, "reminderCampaignId", isNullableString) ?? null,
  );
  const [reminderCampaignTotal, setReminderCampaignTotal] = useState(() =>
    restoredValue(initialUiState, "reminderCampaignTotal", isNumber) ?? 0,
  );
  const [reminderRepliedExcluded, setReminderRepliedExcluded] = useState(() =>
    restoredValue(initialUiState, "reminderRepliedExcluded", isNumber) ?? 0,
  );
  const [reminderSourceId, setReminderSourceId] = useState(() => restoredValue(initialUiState, "reminderSourceId", isString) ?? "");
  const [reminderSaveAs, setReminderSaveAs] = useState<"none" | "template" | "snippet">(() =>
    restoredValue(initialUiState, "reminderSaveAs", (value): value is "none" | "template" | "snippet" => value === "none" || value === "template" || value === "snippet") ?? "none",
  );
  const [savedReminders, setSavedReminders] = useState<SavedReminder[]>(() => {
    try {
      return session?.user.id ? readSavedReminders(session.user.id) : [];
    } catch {
      return [];
    }
  });
  const [selectedReminderId, setSelectedReminderId] = useState(() => restoredValue(initialUiState, "selectedReminderId", isString) ?? "");
  const [loadingReminderId, setLoadingReminderId] = useState("");
  const [previewCount, setPreviewCount] = useState<number | null>(() =>
    restoredValue(initialUiState, "previewCount", isNumber) ?? null,
  );
  const recipientPreviewRequestRef = useRef(0);
  const [modalOpen, setModalOpen] = useState(() =>
    restoredValue(initialUiState, "modalOpen", (value): value is boolean => typeof value === "boolean") ?? false,
  );
  const [campaignComposerOpen, setCampaignComposerOpen] = useState(() =>
    restoredValue(initialUiState, "campaignComposerOpen", (value): value is boolean => typeof value === "boolean") ?? false,
  );
  const [editingCampaignId, setEditingCampaignId] = useState<string | null>(() =>
    restoredValue(initialUiState, "editingCampaignId", isNullableString) ?? null,
  );
  const [campaignComposerResend, setCampaignComposerResend] = useState(() =>
    restoredValue(initialUiState, "campaignComposerResend", (value): value is boolean => typeof value === "boolean") ?? false,
  );
  const [campaignComposerSubject, setCampaignComposerSubject] = useState(() => restoredValue(initialUiState, "campaignComposerSubject", isString) ?? "");
  const [campaignComposerBody, setCampaignComposerBody] = useState(() => restoredValue(initialUiState, "campaignComposerBody", isString) ?? "");
  const [campaignComposerFormat, setCampaignComposerFormat] = useState<"text" | "html">(() =>
    restoredValue(initialUiState, "campaignComposerFormat", isMessageFormat) ?? "text",
  );
  const [campaignComposerHtmlStyleId, setCampaignComposerHtmlStyleId] = useState<HtmlEmailStyleId | null>(() =>
    restoredValue(initialUiState, "campaignComposerHtmlStyleId", isHtmlEmailStyleId) ?? null,
  );
  const [campaignComposerHtmlSourceText, setCampaignComposerHtmlSourceText] = useState(() => restoredValue(initialUiState, "campaignComposerHtmlSourceText", isString) ?? "");
  const [campaignComposerHtmlLogoUrl, setCampaignComposerHtmlLogoUrl] = useState(() => restoredValue(initialUiState, "campaignComposerHtmlLogoUrl", isString) ?? "");
  const [campaignComposerHtmlSocialLinks, setCampaignComposerHtmlSocialLinks] = useState<HtmlSocialLinks>(() =>
    restoredValue(initialUiState, "campaignComposerHtmlSocialLinks", isHtmlSocialLinks) ?? {},
  );
  const [campaignComposerHtmlSignatureText, setCampaignComposerHtmlSignatureText] = useState(() => restoredValue(initialUiState, "campaignComposerHtmlSignatureText", isString) ?? "");
  const [campaignComposerHtmlFooterLinkLabel, setCampaignComposerHtmlFooterLinkLabel] = useState<string | null>(() =>
    restoredValue(initialUiState, "campaignComposerHtmlFooterLinkLabel", isNullableString) ?? null,
  );
  const [campaignComposerHtmlFooterLinkUrl, setCampaignComposerHtmlFooterLinkUrl] = useState<string | null>(() =>
    restoredValue(initialUiState, "campaignComposerHtmlFooterLinkUrl", isNullableString) ?? null,
  );
  const [campaignComposerCategory, setCampaignComposerCategory] = useState(() => restoredValue(initialUiState, "campaignComposerCategory", isString) ?? "");
  const [campaignComposerListId, setCampaignComposerListId] = useState(() => restoredValue(initialUiState, "campaignComposerListId", isString) ?? "");
  const [campaignComposerRecipients, setCampaignComposerRecipients] = useState<string[]>(() =>
    restoredValue(initialUiState, "campaignComposerRecipients", isStringArray) ?? [],
  );
  const [campaignComposerSmtpId, setCampaignComposerSmtpId] = useState(() => restoredValue(initialUiState, "campaignComposerSmtpId", isString) ?? "");
  const [campaignComposerUsingSnapshot, setCampaignComposerUsingSnapshot] = useState(() =>
    restoredValue(initialUiState, "campaignComposerUsingSnapshot", (value): value is boolean => typeof value === "boolean") ?? false,
  );
  const [campaignComposerPreviewed, setCampaignComposerPreviewed] = useState(false);
  const [deleteConfirmCampaignId, setDeleteConfirmCampaignId] = useState<string | null>(null);
  const [loading, setLoading] = useState(!initialCache);
  const [cacheReady, setCacheReady] = useState(Boolean(initialCache));
  const [busy, setBusy] = useState(false);
  const [purgingBounces, setPurgingBounces] = useState(false);
  const [failureDeleteConfirmation, setFailureDeleteConfirmation] = useState<"all-bounced" | "all-soft" | null>(null);
  const [resumingFailures, setResumingFailures] = useState(false);
  const [syncingReplies, setSyncingReplies] = useState(false);
  const [feedback, setFeedback] = useState<{ success: boolean; message: string } | null>(() => {
    const action = restoredValue(initialUiState, "pendingAction", isPersistedAction);
    const actionLabel = action?.kind.includes("schedule") || action?.kind === "schedule"
      ? "A scheduled send"
      : action?.kind === "send" || action?.kind === "campaign_send"
        ? "A send"
        : action?.kind === "reply"
          ? "A reply"
          : action?.kind === "sync"
            ? "An inbox sync"
            : action?.kind === "save_draft" ? "A draft save" : null;
    const attachments = restoredValue(initialUiState, "replyAttachmentNames", isStringArray) ?? [];
    const notices = [
      actionLabel ? `${actionLabel} was in progress when this page was refreshed. It was not restarted; check the thread or campaign queue before retrying.` : "",
      attachments.length ? `Reply text was restored, but reattach these files before sending: ${attachments.join(", ")}.` : "",
    ].filter(Boolean);
    return notices.length ? { success: false, message: notices.join(" ") } : null;
  });
  const [mailboxNotice, setMailboxNotice] = useState<{ success: boolean; message: string } | null>(null);
  const syncInProgressRef = useRef(false);
  const queueWorkerRef = useRef(false);
  const mailboxPagingInitializedRef = useRef(Boolean(initialCache));
  const replyEditorRef = useRef<HTMLDivElement>(null);
  const replyPreviewSequenceRef = useRef(0);
  const replyImageInputRef = useRef<HTMLInputElement>(null);
  const replyFileInputRef = useRef<HTMLInputElement>(null);
  const lastBackgroundSyncErrorRef = useRef("");
  const handledBatchId = useRef<string | null>(null);
  const handledReminderId = useRef<string | null>(null);
  const restoreEditingIdRef = useRef<string | null>(
    restoredValue(initialUiState, "editorOpen", (value): value is boolean => typeof value === "boolean") === true
      ? restoredValue(initialUiState, "editingId", isString) ?? null
      : null,
  );
  const restoreSmtpSelectionRef = useRef(initialUiState?.modalOpen === true);
  const [pendingAction, setPendingAction] = useState<PersistedAction | null>(null);
  const persistenceWarningShownRef = useRef(false);
  const persistedUiState = useMemo(() => ({
    version: MESSAGE_UI_STATE_VERSION,
    userId: session?.user.id ?? "",
    section,
    selectedThreadId,
    replyMessageId: threads.find((thread) => thread.id === selectedThreadId)?.provider_message_id ?? null,
    selectedCampaignId,
    selectedMailboxMessageId,
    conversationView,
    selectedMailboxFolder,
    mobileMessageMenuOpen,
    deliveryLogOpen,
    replyComposerOpen,
    replyDraft,
    replyDraftHtml,
    replyTemplateId,
    replyAttachmentNames: replyAttachments.map((attachment) => attachment.name),
    threadSearch,
    campaignSearch,
    campaignStatusFilter,
    contentSearch,
    contentCategoryFilter,
    messageId,
    editingId: editing?.id ?? null,
    editorOpen,
    contentKind,
    category,
    tagInput,
    htmlPreviewMode,
    htmlGeneratorSource,
    htmlStyleId,
    htmlSourceText,
    htmlLogoUrl,
    htmlSocialLinks,
    htmlSignatureText,
    htmlFooterLinkEnabled,
    htmlFooterLinkLabel,
    htmlFooterLinkUrl,
    subject,
    body,
    format,
    audience,
    listId,
    batchRecipients,
    batchRecipientListId,
    batchSourceRunId,
    batchRecipientMode,
    batchLabel,
    batchSaveOpen,
    batchListTarget,
    newBatchListName,
    isReminder,
    sendTiming,
    scheduledAt,
    reminderRecipients,
    reminderLabel,
    reminderSubject,
    reminderBody,
    reminderFormat,
    reminderCampaignId,
    reminderCampaignTotal,
    reminderRepliedExcluded,
    reminderSourceId,
    reminderSaveAs,
    selectedReminderId,
    previewCount,
    modalOpen,
    smtpConfigId: config?.id ?? null,
    campaignComposerOpen,
    editingCampaignId,
    campaignComposerResend,
    campaignComposerSubject,
    campaignComposerBody,
    campaignComposerFormat,
    campaignComposerHtmlStyleId,
    campaignComposerHtmlSourceText,
    campaignComposerHtmlLogoUrl,
    campaignComposerHtmlSocialLinks,
    campaignComposerHtmlSignatureText,
    campaignComposerHtmlFooterLinkLabel,
    campaignComposerHtmlFooterLinkUrl,
    campaignComposerCategory,
    campaignComposerListId,
    campaignComposerRecipients,
    campaignComposerSmtpId,
    campaignComposerUsingSnapshot,
    pendingAction,
  }), [
    audience,
    batchLabel,
    batchListTarget,
    batchRecipientListId,
    batchRecipientMode,
    batchRecipients,
    batchSaveOpen,
    batchSourceRunId,
    body,
    campaignComposerBody,
    campaignComposerCategory,
    campaignComposerFormat,
    campaignComposerHtmlFooterLinkLabel,
    campaignComposerHtmlFooterLinkUrl,
    campaignComposerHtmlLogoUrl,
    campaignComposerHtmlSignatureText,
    campaignComposerHtmlSocialLinks,
    campaignComposerHtmlSourceText,
    campaignComposerHtmlStyleId,
    campaignComposerListId,
    campaignComposerOpen,
    campaignComposerRecipients,
    campaignComposerResend,
    campaignComposerSmtpId,
    campaignComposerSubject,
    campaignComposerUsingSnapshot,
    campaignSearch,
    campaignStatusFilter,
    category,
    config?.id,
    contentCategoryFilter,
    contentKind,
    contentSearch,
    conversationView,
    deliveryLogOpen,
    editing?.id,
    editingCampaignId,
    editorOpen,
    format,
    htmlFooterLinkEnabled,
    htmlFooterLinkLabel,
    htmlFooterLinkUrl,
    htmlGeneratorSource,
    htmlLogoUrl,
    htmlSignatureText,
    htmlSocialLinks,
    htmlSourceText,
    htmlStyleId,
    htmlPreviewMode,
    isReminder,
    listId,
    messageId,
    mobileMessageMenuOpen,
    modalOpen,
    newBatchListName,
    pendingAction,
    previewCount,
    reminderBody,
    reminderCampaignId,
    reminderCampaignTotal,
    reminderFormat,
    reminderLabel,
    reminderRecipients,
    reminderRepliedExcluded,
    reminderSaveAs,
    reminderSourceId,
    reminderSubject,
    replyAttachments,
    replyComposerOpen,
    replyDraft,
    replyDraftHtml,
    replyTemplateId,
    scheduledAt,
    section,
    selectedCampaignId,
    selectedMailboxFolder,
    selectedMailboxMessageId,
    selectedReminderId,
    selectedThreadId,
    sendTiming,
    session?.user.id,
    subject,
    tagInput,
    threads,
    threadSearch,
  ]);
  const persistedUiStateRef = useRef(persistedUiState);
  persistedUiStateRef.current = persistedUiState;

  const writePersistedUiState = useCallback((state: Record<string, unknown>) => {
    if (!session?.user.id) return;
    try {
      sessionStorage.setItem(messageUiStateKey(session.user.id), JSON.stringify(state));
    } catch (error) {
      console.warn("Could not persist the message composer state.", error);
      if (!persistenceWarningShownRef.current) {
        persistenceWarningShownRef.current = true;
        setFeedback({
          success: false,
          message: error instanceof Error
            ? `This browser could not save the current message draft for reload recovery: ${error.message}`
            : "This browser could not save the current message draft for reload recovery.",
        });
      }
    }
  }, [session?.user.id]);

  const markPendingAction = useCallback((kind: PersistedActionKind) => {
    const action = { kind, startedAt: new Date().toISOString() };
    writePersistedUiState({ ...persistedUiStateRef.current, pendingAction: action });
    setPendingAction(action);
  }, [writePersistedUiState]);

  const clearPendingAction = useCallback(() => setPendingAction(null), []);

  useEffect(() => {
    if (!session?.user.id) return;
    writePersistedUiState(persistedUiState);
  }, [persistedUiState, session?.user.id, writePersistedUiState]);

  useEffect(() => {
    const timer = window.setInterval(() => setClockNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    const editingId = restoreEditingIdRef.current;
    if (!editingId || loading) return;
    restoreEditingIdRef.current = null;
    const savedMessage = messages.find((message) => message.id === editingId);
    if (savedMessage) {
      setEditing(savedMessage);
    } else {
      setEditorOpen(false);
      setFeedback({
        success: false,
        message: "The saved content being edited could not be restored. It may have been deleted; reopen a saved item before editing.",
      });
    }
  }, [loading, messages]);

  useEffect(() => {
    if (!restoreSmtpSelectionRef.current || loading) return;
    restoreSmtpSelectionRef.current = false;
    const account = smtpAccounts.find((item) => item.id === restoredSmtpConfigId && item.is_active);
    setConfig(account ? { id: account.id, from_email: account.from_email, imap_host: account.imap_host } : null);
  }, [loading, restoredSmtpConfigId, smtpAccounts]);

  useEffect(() => {
    const listIds = listIdsKey ? listIdsKey.split("|") : [];
    if (listIds.length === 0) {
      setListContactCounts({});
      return;
    }
    let active = true;
    void loadEmailListContactCounts(listIds).then((counts) => {
      if (active) setListContactCounts(counts);
    }).catch((countError: unknown) => {
      if (active) setFeedback({
        success: false,
        message: countError instanceof Error ? countError.message : "Could not load saved-list contact counts.",
      });
    });
    return () => { active = false; };
  }, [listIdsKey]);

  useEffect(() => {
    const openReplyInbox = () => {
      setSection("replyInbox");
      setThreadSearch("");
      setReplyInboxPageIndex(0);
      setSelectedThreadId(null);
      setSelectedCampaignId(null);
      setSelectedMailboxMessageId(null);
      setConversationView("threads");
    };
    window.addEventListener("open-reply-inbox", openReplyInbox);
    return () => window.removeEventListener("open-reply-inbox", openReplyInbox);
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
    const unreadCounts: Record<string, number> = {};
    const latestReplySnippets: Record<string, string> = {};
    const latestReplyDirections: Record<string, "inbound" | "outbound"> = {};
    let replyCountLoadFailed = false;
    for (let offset = 0; offset < threadIds.length; offset += 200) {
      threadIds.slice(offset, offset + 200).forEach((threadId) => {
        replyCounts[threadId] = 0;
        unreadCounts[threadId] = 0;
      });
      for (let replyOffset = 0; ; replyOffset += 1000) {
        const { data: replyRows, error: replyCountError } = await supabase.from("email_message_replies")
          .select("thread_id,read_at,body_text,direction,created_at")
          .in("thread_id", threadIds.slice(offset, offset + 200))
          .order("created_at", { ascending: true })
          .order("id", { ascending: true })
          .range(replyOffset, replyOffset + 999);
        if (replyCountError) {
          setFeedback({ success: false, message: `Could not load campaign reply counts: ${replyCountError.message}` });
          replyCountLoadFailed = true;
          break;
        }
        (replyRows ?? []).forEach((reply) => {
          if (reply.direction === "inbound") {
            replyCounts[reply.thread_id] = (replyCounts[reply.thread_id] ?? 0) + 1;
            if (!reply.read_at) unreadCounts[reply.thread_id] = (unreadCounts[reply.thread_id] ?? 0) + 1;
          }
          if (reply.direction === "inbound" || reply.direction === "outbound") {
            latestReplyDirections[reply.thread_id] = reply.direction;
          }
          const snippet = (reply.body_text ?? "").trim();
          if (snippet) latestReplySnippets[reply.thread_id] = snippet;
        });
        if ((replyRows ?? []).length < 1000) break;
      }
      if (replyCountLoadFailed) break;
    }
    if (!replyCountLoadFailed) {
      if (refreshCampaignHistory) setCampaignReplyCounts(replyCounts);
      else setCampaignReplyCounts((current) => ({ ...current, ...replyCounts }));
      if (refreshCampaignHistory) setUnreadReplyCounts(unreadCounts);
      else setUnreadReplyCounts((current) => ({ ...current, ...unreadCounts }));
      if (refreshCampaignHistory) setLatestReplySnippets(latestReplySnippets);
      else setLatestReplySnippets((current) => ({ ...current, ...latestReplySnippets }));
      if (refreshCampaignHistory) setLatestReplyDirections(latestReplyDirections);
      else setLatestReplyDirections((current) => ({ ...current, ...latestReplyDirections }));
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
        .select("smtp_config_id,messages_per_minute,attempts_this_minute,paused_until,hourly_attempts,hourly_window_started_at,pause_reason,connection_failure_count,send_lock_until,adaptive_hourly_limit,health_score,last_adjustment")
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
      item.inbound_webhook_enabled === smtpRows[index]?.inbound_webhook_enabled &&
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
      setUnreadReplyCounts((current) => ({ ...current, [threadId]: 0 }));
      setSelectedReplyThreadIds((current) => {
        const next = new Set(current);
        next.delete(threadId);
        return next;
      });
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

  const markSelectedRepliesRead = async () => {
    if (!session?.user.id || selectedReplyThreadIds.size === 0) return;
    const threadIds = [...selectedReplyThreadIds];
    const { error } = await supabase.from("email_message_replies")
      .update({ read_at: new Date().toISOString() })
      .eq("user_id", session.user.id)
      .eq("direction", "inbound")
      .is("read_at", null)
      .in("thread_id", threadIds);
    if (error) {
      setFeedback({ success: false, message: `Could not mark selected replies as read: ${error.message}` });
      return;
    }
    setUnreadReplyCounts((current) => {
      const next = { ...current };
      threadIds.forEach((threadId) => { next[threadId] = 0; });
      return next;
    });
    setSelectedReplyThreadIds(new Set());
    window.dispatchEvent(new Event("unread-messages-changed"));
  };

  const markAllRepliesRead = async () => {
    if (!session?.user.id || unreadReplyTotal === 0) return;
    const { error } = await supabase.from("email_message_replies")
      .update({ read_at: new Date().toISOString() })
      .eq("user_id", session.user.id)
      .eq("direction", "inbound")
      .is("read_at", null);
    if (error) {
      setFeedback({ success: false, message: `Could not mark all replies as read: ${error.message}` });
      return;
    }
    setUnreadReplyCounts((current) => Object.fromEntries(Object.keys(current).map((threadId) => [threadId, 0])));
    setSelectedReplyThreadIds(new Set());
    window.dispatchEvent(new Event("unread-messages-changed"));
  };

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

  useEffect(() => {
    if (!session?.user.id) return;
    let refreshTimer: number | null = null;
    const scheduleRefresh = () => {
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
      refreshTimer = window.setTimeout(() => {
        refreshTimer = null;
        void loadData(false, false);
        if (selectedThreadId) void loadThreadReplies(selectedThreadId);
      }, 250);
    };
    const channel = supabase.channel(`reply-inbox:${session.user.id}`)
      .on("postgres_changes", {
        event: "INSERT",
        schema: "public",
        table: "email_message_replies",
        filter: `user_id=eq.${session.user.id}`,
      }, (payload) => {
        const insertedReply = payload.new as { direction?: unknown };
        if (insertedReply.direction === "inbound") scheduleRefresh();
      })
      .on("postgres_changes", {
        event: "UPDATE",
        schema: "public",
        table: "email_message_threads",
        filter: `user_id=eq.${session.user.id}`,
      }, (payload) => {
        const updatedThread = payload.new as { status?: unknown };
        if (updatedThread.status === "replied") scheduleRefresh();
      })
      .subscribe((status) => {
        if (status === "SUBSCRIBED") {
          setMailboxNotice((current) => current?.message.startsWith("Real-time reply updates are unavailable") ? null : current);
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
          setMailboxNotice({
            success: false,
            message: "Real-time reply updates are unavailable; periodic inbox refresh will continue.",
          });
        }
      });
    return () => {
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
      void supabase.removeChannel(channel);
    };
  }, [loadData, loadThreadReplies, selectedThreadId, session?.user.id]);

  const selectThread = useCallback((threadId: string) => {
    suppressDesktopThreadAutoSelectRef.current = false;
    if (selectedThreadId === threadId) return;
    replyAttachments.forEach((attachment) => {
      if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
    });
    setSelectedThreadId(threadId);
    setReplyComposerOpen(false);
    setThreadReplies([]);
    setThreadEvents([]);
    setReplyDraft("");
    setReplyDraftHtml("");
    setReplyPreview(null);
    setReplyPreviewError("");
    setReplyAttachments([]);
    setReplyTemplateId("");
    setDeliveryLogOpen(false);
  }, [replyAttachments, selectedThreadId]);

  useEffect(() => {
    if (selectedThreadId) void loadThreadReplies(selectedThreadId);
  }, [loadThreadReplies, selectedThreadId]);

  useEffect(() => {
    const mediaQuery = window.matchMedia("(max-width: 1023px)");
    const updateViewport = () => setIsMobileViewport(mediaQuery.matches);
    updateViewport();
    mediaQuery.addEventListener("change", updateViewport);
    return () => mediaQuery.removeEventListener("change", updateViewport);
  }, []);

  useEffect(() => {
    if (loading) return;
    let campaignId = selectedCampaignId;
    if (campaignId && !campaigns.some((campaign) => campaign.id === campaignId)) {
      campaignId = null;
      setSelectedCampaignId(null);
    }
    if (section !== "conversations" || conversationView !== "threads") return;
    if (!campaignId && campaigns.length && !isMobileViewport) {
      campaignId = campaigns[0].id;
      setSelectedCampaignId(campaignId);
    }
    if (!campaignId) return;
    const campaignThreadList = threads
      .filter((thread) => thread.campaign_queue_id === campaignId && !deletedThreadIds.has(thread.id))
      .sort((left, right) => right.last_activity_at.localeCompare(left.last_activity_at));
    if (!isMobileViewport && campaignThreadList.length && !campaignThreadList.some((thread) => thread.id === selectedThreadId)) {
      if (!suppressDesktopThreadAutoSelectRef.current) {
        selectThread(campaignThreadList[0].id);
        return;
      }
    }
    if (!campaignThreadList.length && selectedThreadId && threads.some((thread) => thread.id === selectedThreadId)) {
      setSelectedThreadId(null);
      setThreadReplies([]);
      setThreadEvents([]);
    }
  }, [campaigns, conversationView, deletedThreadIds, isMobileViewport, loading, section, selectThread, selectedCampaignId, selectedThreadId, threads]);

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

  const openReplyHtmlPreview = async (
    thread: EmailMessageThread,
    styleId: HtmlEmailStyleId | null,
    branding: HtmlEmailBranding = {},
  ) => {
    if (generatingReplyPreview) return;
    setReplyPreviewError("");
    setGeneratingReplyPreview(true);
    try {
      const editor = replyEditorRef.current;
      const bodyText = (editor ? editor.innerText : replyDraft).trim();
      const draftHtml = editor ? sanitizeReplyComposerHtml(editor.innerHTML) : replyDraftHtml;
      if (!bodyText && !/<img\b/i.test(draftHtml)) {
        setReplyPreviewError("Write a reply before generating its HTML preview.");
        return;
      }
      if (editor) {
        setReplyDraft(bodyText);
        setReplyDraftHtml(draftHtml);
      }
      const sourceMessage = thread.message_id
        ? messages.find((message) => message.id === thread.message_id)
        : undefined;
      const sourceText = thread.html_source_text ?? sourceMessage?.html_source_text;
      const replyMarkup = replyBodyMarkup(draftHtml, bodyText, styleId ? HTML_CTA_THEMES[styleId] : undefined);
      const signatureText = branding.signatureText ?? thread.html_signature_text ?? sourceMessage?.html_signature_text;
      const originalHtml = resolveOriginalHtmlTemplate(thread, sourceMessage);
      const originalTemplateReply = compileReplyWithOriginalTemplate(originalHtml, sourceText, replyMarkup);
      const effectiveStyleId = styleId ?? inheritedHtmlStyleId(thread, sourceMessage) ?? "executive-clean";
      const hasHtmlOutbound = thread.format === "html" || sourceMessage?.format === "html" || Boolean(originalHtml);
      const html = originalTemplateReply?.html ?? (!hasHtmlOutbound
        ? htmlEmailVariation(replyMarkup, effectiveStyleId, {
            logoUrl: branding.logoUrl ?? thread.html_logo_url ?? sourceMessage?.html_logo_url,
            socialLinks: branding.socialLinks ?? thread.html_social_links ?? sourceMessage?.html_social_links ?? {},
            signatureText,
            footerLinkLabel: branding.footerLinkLabel ?? thread.html_footer_link_label ?? sourceMessage?.html_footer_link_label,
            footerLinkUrl: branding.footerLinkUrl ?? thread.html_footer_link_url ?? sourceMessage?.html_footer_link_url,
            headerTitle: branding.headerTitle ?? thread.subject,
          })
        : "");
      if (hasHtmlOutbound && !originalTemplateReply) {
        setReplyPreviewError(!originalHtml
          ? "The original outbound HTML could not be loaded for this thread."
          : "The saved HTML template could not be safely updated with this reply.");
        return;
      }
      const inlineImages = replyAttachments
        .filter((attachment) => attachment.inline)
        .map(({ id, contentType, base64 }) => ({ id, contentType, base64 }));
      const subject = /^re\s*:/i.test(thread.subject) ? thread.subject : `Re: ${thread.subject}`;
      setReplyPreview({
        previewKey: ++replyPreviewSequenceRef.current,
        threadId: thread.id,
        subject,
        sender: thread.sender_email,
        recipient: thread.recipient_email,
        bodyText,
        html,
        styleId: originalTemplateReply ? styleId : hasHtmlOutbound ? styleId : effectiveStyleId,
        inlineImages,
      });
      if (originalTemplateReply && originalTemplateReply.templateWithReplySlot !== originalHtml && session?.user.id) {
        setThreads((current) => current.map((item) => item.id === thread.id
          ? { ...item, original_html_template: originalTemplateReply.templateWithReplySlot }
          : item));
        void (async () => {
          try {
            const { data, error } = await supabase.from("email_message_threads")
              .update({ original_html_template: originalTemplateReply.templateWithReplySlot })
              .eq("id", thread.id)
              .eq("user_id", session.user.id)
              .select("id")
              .maybeSingle();
            if (error) throw new Error(error.message);
            if (!data) throw new Error("The thread could not be updated.");
          } catch (error) {
            setFeedback({
              success: false,
              message: `Preview is ready, but the reply slot could not be saved for future replies: ${error instanceof Error ? error.message : "unknown database error"}`,
            });
          }
        })();
      }
    } catch (error) {
      setReplyPreviewError(error instanceof Error ? error.message : "Could not generate the HTML reply preview.");
    } finally {
      setGeneratingReplyPreview(false);
    }
  };

  const sendReply = async (preview?: ReplyHtmlPreviewDraft) => {
    const targetThreadId = preview?.threadId ?? selectedThreadId;
    const bodyText = preview?.bodyText ?? replyDraft.trim();
    if (!session || !targetThreadId || (!bodyText && !replyAttachments.length)) return;
    if (preview && preview.threadId !== selectedThreadId) return;
    setSendingReply(true);
    markPendingAction("reply");
    if (preview) setReplyPreviewError("");
    try {
      const sourceThread = threads.find((thread) => thread.id === targetThreadId);
      const sourceMessage = sourceThread?.message_id
        ? messages.find((message) => message.id === sourceThread.message_id)
        : undefined;
      const inheritedStyle = sourceThread ? inheritedHtmlStyleId(sourceThread, sourceMessage) : null;
      const sourceText = sourceThread?.html_source_text ?? sourceMessage?.html_source_text;
      const originalHtml = sourceThread ? resolveOriginalHtmlTemplate(sourceThread, sourceMessage) : null;
      const compiledOriginalReply = preview
        ? null
        : compileReplyWithOriginalTemplate(
            originalHtml,
            sourceText,
            replyBodyMarkup(replyDraftHtml, replyDraft.trim(), inheritedStyle ? HTML_CTA_THEMES[inheritedStyle] : undefined),
          );
      const hasHtmlOutbound = Boolean(sourceThread && (
        sourceThread.format === "html" || sourceMessage?.format === "html" || originalHtml
      ));
      if (preview && !preview.html) {
        setFeedback({ success: false, message: "The reply preview has no compiled HTML. Reopen the preview before sending." });
        return;
      }
      if (!preview && hasHtmlOutbound && !compiledOriginalReply) {
        const message = "Could not compile this reply from the original campaign HTML. Open Preview HTML Reply before sending.";
        setFeedback({ success: false, message });
        setReplyPreviewError(message);
        return;
      }
      const replyHtml = preview?.html ?? (hasHtmlOutbound
        ? compiledOriginalReply?.html ?? undefined
        : replyDraftHtml.trim() || undefined);
      const result = await sendConversationReply(session.access_token, targetThreadId, bodyText, {
        html: replyHtml,
        html_style_id: preview?.styleId ?? inheritedStyle,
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
        if (preview) setReplyPreviewError(result.message);
        await loadThreadReplies(targetThreadId);
        await loadData(false, false);
        return;
      }
      setReplyDraft("");
      setReplyDraftHtml("");
      setReplyPreview(null);
      setReplyPreviewError("");
      replyAttachments.forEach((attachment) => {
        if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
      });
      setReplyAttachments([]);
      setFeedback({ success: true, message: result.message });
      await Promise.all([loadData(), loadThreadReplies(targetThreadId)]);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not send this reply.";
      setFeedback({ success: false, message });
      if (preview) setReplyPreviewError(message);
      await loadThreadReplies(targetThreadId);
    } finally {
      setSendingReply(false);
      clearPendingAction();
    }
  };

  const discardReplyDraft = () => {
    replyAttachments.forEach((attachment) => {
      if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
    });
    setReplyDraft("");
    setReplyDraftHtml("");
    setReplyAttachments([]);
    setReplyPreview(null);
    setReplyPreviewError("");
    setReplyTemplateId("");
    setReplyComposerOpen(false);
    if (feedback?.message.includes("reattach these files")) setFeedback(null);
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
    if (editor.innerText.trim()) setReplyPreviewError("");
  };

  useEffect(() => {
    const editor = replyEditorRef.current;
    if (editor && editor.innerHTML !== replyDraftHtml) editor.innerHTML = replyDraftHtml;
  }, [replyComposerOpen, replyDraftHtml]);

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
    }
    if (additions.length) {
      setReplyAttachments((current) => [...current, ...additions]);
      if (feedback?.message.includes("reattach these files")) setFeedback(null);
      const inlineImages = additions.filter((attachment) => attachment.inline);
      if (inlineImages.length) {
        appendReplyHtml(inlineImages.map((attachment) =>
          `<p><img src="cid:${attachment.id}" alt="${escapeHtml(attachment.name)}" style="max-width:100%;height:auto"></p>`
        ).join(""));
      }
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
      let listCountWarning = "";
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
      try {
        const counts = await loadEmailListContactCounts([targetListId]);
        setListContactCounts((current) => ({ ...current, ...counts }));
      } catch (countError) {
        listCountWarning = countError instanceof Error
          ? ` The contacts were saved, but the list count could not be refreshed: ${countError.message}`
          : " The contacts were saved, but the list count could not be refreshed.";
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
        success: !linkCacheWarning && !listCountWarning,
        message: `Saved ${emails.length.toLocaleString()} email addresses to ${targetList.name}.${linkCacheWarning}${listCountWarning}`,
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
    setReminderFormat("text");
    setReminderCampaignId(null);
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

  const openHtmlSamples = (sourceText: string, target: EmailMessage | null = null) => {
    const source = sourceText.trim() || (target ? plainTextFromHtml(target.body) : "");
    if (!source) {
      setFeedback({ success: false, message: "Add plain-text message content before generating HTML samples." });
      return;
    }
    try {
      const logoUrl = validateHtmlLogoUrl(target ? target.html_logo_url ?? "" : htmlLogoUrl);
      const socialLinks = validateHtmlSocialLinks(target ? target.html_social_links ?? {} : htmlSocialLinks);
      const signatureText = target?.html_signature_text ?? htmlSignatureText;
      const footerLinkEnabled = target ? Boolean(target.html_footer_link_url) : htmlFooterLinkEnabled;
      const footerLinkLabel = target?.html_footer_link_label ?? htmlFooterLinkLabel;
      const footerLinkUrl = validateHtmlFooterLink(
        footerLinkEnabled,
        target?.html_footer_link_url ?? htmlFooterLinkUrl,
      );
      setHtmlSamples(createHtmlEmailSamples(source, {
        logoUrl,
        socialLinks,
        signatureText,
        footerLinkLabel: footerLinkUrl ? footerLinkLabel : null,
        footerLinkUrl,
        headerTitle: target?.subject ?? subject,
      }));
      setHtmlSampleIndex(Math.max(0, HTML_EMAIL_STYLES.findIndex((style) => style.id === target?.html_style_id)));
      setHtmlSampleSource(source);
      setHtmlSampleSubject(target?.subject ?? subject);
      setHtmlSampleLogoUrl(logoUrl ?? "");
      setHtmlSampleSocialLinks(socialLinks);
      setHtmlSampleSignatureText(signatureText);
      setHtmlSampleFooterLinkLabel(footerLinkLabel);
      setHtmlSampleFooterLinkUrl(footerLinkUrl);
      if (target) {
        setHtmlLogoUrl(logoUrl ?? "");
        setHtmlSocialLinks(socialLinks);
        setHtmlSignatureText(signatureText);
        setHtmlFooterLinkEnabled(footerLinkEnabled);
        setHtmlFooterLinkLabel(footerLinkLabel);
        setHtmlFooterLinkUrl(footerLinkUrl ?? "");
      }
      setPreviewSavedTemplate(target);
      setPreviewingSavedHtml(Boolean(target));
      setFeedback(null);
    } catch (error) {
      setFeedback({ success: false, message: error instanceof Error ? error.message : "Check the custom logo and social URLs." });
    }
  };

  const uploadHtmlLogo = async (file: File | null) => {
    if (!file) return;
    if (!session?.user.id) {
      setHtmlLogoUploadError("Sign in again before uploading a custom email logo.");
      return;
    }
    if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(file.type)) {
      setHtmlLogoUploadError("Upload a PNG, JPEG, WebP, or GIF logo.");
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      setHtmlLogoUploadError("Custom email logos must be 2 MB or smaller.");
      return;
    }
    setHtmlLogoUploading(true);
    setHtmlLogoUploadError(null);
    try {
      const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "-").slice(-100) || "email-logo";
      const assetPath = `${session.user.id}/${crypto.randomUUID()}-${safeName}`;
      const { error: uploadError } = await supabase.storage.from("email-template-assets").upload(assetPath, file, {
        cacheControl: "31536000",
        contentType: file.type,
        upsert: false,
      });
      if (uploadError) throw uploadError;
      const { data } = supabase.storage.from("email-template-assets").getPublicUrl(assetPath);
      const uploadedUrl = validateHtmlLogoUrl(data.publicUrl);
      if (!uploadedUrl) throw new Error("The uploaded logo URL could not be created.");
      setHtmlLogoUrl(uploadedUrl);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not upload the custom email logo.";
      setHtmlLogoUploadError(/bucket not found/i.test(message)
        ? 'The Supabase Storage bucket "email-template-assets" is missing. Apply migration 20270101210000_ensure_email_template_assets_bucket.sql to the live project. You can use the HTTPS image URL below in the meantime.'
        : message);
    } finally {
      setHtmlLogoUploading(false);
    }
  };

  const saveTemplate = async (override?: {
    subject?: string;
    body?: string;
    format?: "text" | "html";
    htmlStyleId?: HtmlEmailStyleId | null;
    htmlSourceText?: string | null;
    htmlLogoUrl?: string | null;
    htmlSocialLinks?: HtmlSocialLinks;
    htmlSignatureText?: string | null;
    htmlFooterLinkLabel?: string | null;
    htmlFooterLinkUrl?: string | null;
  }): Promise<string | null> => {
    setFeedback(null);
    const savedSubject = (override?.subject ?? subject).trim();
    const savedBody = (override?.body ?? body).trim();
    const savedFormat = contentKind === "snippet" ? "text" : override?.format ?? format;
    const savedStyleId = savedFormat === "html"
      ? override && "htmlStyleId" in override ? override.htmlStyleId ?? null : htmlStyleId
      : null;
    const savedSourceText = savedStyleId
      ? override && "htmlSourceText" in override ? override.htmlSourceText ?? null : htmlSourceText
      : null;
    let savedLogoUrl: string | null = null;
    let savedSocialLinks: HtmlSocialLinks = {};
    let savedFooterLinkUrl: string | null = null;
    try {
      savedLogoUrl = savedStyleId
        ? validateHtmlLogoUrl(override && "htmlLogoUrl" in override ? override.htmlLogoUrl ?? "" : htmlLogoUrl)
        : null;
      savedSocialLinks = savedStyleId
        ? validateHtmlSocialLinks(override && "htmlSocialLinks" in override ? override.htmlSocialLinks ?? {} : htmlSocialLinks)
        : {};
      savedFooterLinkUrl = savedStyleId
        ? validateHtmlFooterLink(
            Boolean(override && "htmlFooterLinkUrl" in override
              ? override.htmlFooterLinkUrl
              : htmlFooterLinkEnabled ? htmlFooterLinkUrl : ""),
            override && "htmlFooterLinkUrl" in override
              ? override.htmlFooterLinkUrl ?? ""
              : htmlFooterLinkUrl,
          )
        : null;
    } catch (error) {
      setFeedback({ success: false, message: error instanceof Error ? error.message : "Check the custom logo and social URLs." });
      return null;
    }
    if (!savedSubject || !savedBody) {
      setFeedback({ success: false, message: "Add a name and content first." });
      return null;
    }
    setBusy(true);
    const payload = {
      subject: savedSubject,
      body: savedBody,
      format: savedFormat,
      html_style_id: savedStyleId,
      html_source_text: savedSourceText,
      html_logo_url: savedLogoUrl,
      html_social_links: savedSocialLinks,
      html_signature_text: savedStyleId
        ? override && "htmlSignatureText" in override ? override.htmlSignatureText ?? null : htmlSignatureText.trim() || null
        : null,
      html_footer_link_label: savedFooterLinkUrl
        ? override && "htmlFooterLinkLabel" in override ? override.htmlFooterLinkLabel ?? "Unsubscribe" : htmlFooterLinkLabel
        : null,
      html_footer_link_url: savedFooterLinkUrl,
      updated_at: new Date().toISOString(),
    };
    let savedMessageId = editing?.id ?? "";
    if (editing) {
      const { error } = await supabase.from("email_messages").update(payload).eq("id", editing.id);
      if (error) {
        setBusy(false);
        setFeedback({ success: false, message: error.message });
        return null;
      }
    } else {
      const { data, error } = await supabase.from("email_messages").insert(payload).select("id").single();
      if (error) {
        setBusy(false);
        setFeedback({ success: false, message: error.message });
        return null;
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
    setHtmlStyleId(null);
    setHtmlSourceText("");
    setHtmlLogoUrl("");
    setHtmlSocialLinks({});
    setHtmlSignatureText("");
    setHtmlFooterLinkEnabled(false);
    setHtmlFooterLinkLabel("Unsubscribe");
    setHtmlFooterLinkUrl("");
    setHtmlLogoUploadError(null);
    setHtmlGeneratorSource("");
    setHtmlPreviewMode("code");
    setCategory("");
    setTagInput("");
    await loadData();
    return savedMessageId;
  };

  const saveHtmlSample = async (sendDirectly = false) => {
    if (previewingSavedHtml && previewSavedTemplate) {
      const currentId = previewSavedTemplate.id;
      setHtmlSamples([]);
      setPreviewSavedTemplate(null);
      setPreviewingSavedHtml(false);
      if (sendDirectly) openDispatch(currentId);
      return;
    }
    const sample = htmlSamples[htmlSampleIndex];
    const title = htmlSampleSubject.trim() || subject.trim() || previewSavedTemplate?.subject.trim() || "";
    if (!session?.user.id) {
      setFeedback({ success: false, message: "Your session is unavailable. Sign in again before saving this design." });
      return;
    }
    if (!sample || !title) {
      setFeedback({ success: false, message: "Add a message subject before saving or sending this HTML design." });
      return;
    }

    let savedId: string | null = null;
    if (previewSavedTemplate) {
      setBusy(true);
      setFeedback(null);
      const { data: updatedMessage, error } = await supabase.from("email_messages").update({
        subject: title,
        body: sample.html,
        format: "html",
        html_style_id: sample.id,
        html_source_text: htmlSampleSource,
        html_logo_url: htmlSampleLogoUrl || null,
        html_social_links: htmlSampleSocialLinks,
        html_signature_text: htmlSampleSignatureText.trim() || null,
        html_footer_link_label: htmlSampleFooterLinkUrl ? htmlSampleFooterLinkLabel : null,
        html_footer_link_url: htmlSampleFooterLinkUrl,
        updated_at: new Date().toISOString(),
      }).eq("id", previewSavedTemplate.id).eq("user_id", session.user.id).select("id").maybeSingle();
      setBusy(false);
      if (error) {
        setFeedback({ success: false, message: `Could not save this HTML design: ${error.message}` });
        return;
      }
      if (!updatedMessage) {
        setFeedback({ success: false, message: "This template is no longer available. Refresh the Templates screen and try again." });
        return;
      }
      savedId = previewSavedTemplate.id;
      await loadData();
    } else {
      savedId = await saveTemplate({
        subject: title,
        body: sample.html,
        format: "html",
        htmlStyleId: sample.id,
        htmlSourceText: htmlSampleSource,
        htmlLogoUrl: htmlSampleLogoUrl || null,
        htmlSocialLinks: htmlSampleSocialLinks,
        htmlSignatureText: htmlSampleSignatureText.trim() || null,
        htmlFooterLinkLabel: htmlSampleFooterLinkUrl ? htmlSampleFooterLinkLabel : null,
        htmlFooterLinkUrl: htmlSampleFooterLinkUrl,
      });
      if (!savedId) return;
    }

    setHtmlSamples([]);
    setPreviewSavedTemplate(null);
    setPreviewingSavedHtml(false);
    if (sendDirectly && savedId) openDispatch(savedId);
  };

  const startContentEditor = (kind: LibraryKind) => {
    setEditing(null);
    setContentKind(kind);
    setSubject("");
    setBody("");
    setFormat("text");
    setHtmlStyleId(null);
    setHtmlSourceText("");
    setHtmlLogoUrl("");
    setHtmlSocialLinks({});
    setHtmlSignatureText("");
    setHtmlFooterLinkEnabled(false);
    setHtmlFooterLinkLabel("Unsubscribe");
    setHtmlFooterLinkUrl("");
    setHtmlLogoUploadError(null);
    setHtmlGeneratorSource("");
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
    setHtmlStyleId(isHtmlEmailStyleId(message.html_style_id) ? message.html_style_id : null);
    setHtmlSourceText(message.html_source_text ?? "");
    setHtmlLogoUrl(message.html_logo_url ?? "");
    setHtmlSocialLinks(message.html_social_links ?? {});
    setHtmlSignatureText(message.html_signature_text ?? "");
    setHtmlFooterLinkEnabled(Boolean(message.html_footer_link_url));
    setHtmlFooterLinkLabel(message.html_footer_link_label ?? "Unsubscribe");
    setHtmlFooterLinkUrl(message.html_footer_link_url ?? "");
    setHtmlLogoUploadError(null);
    setHtmlGeneratorSource(message.html_source_text ?? (message.format === "html" ? plainTextFromHtml(message.body) : ""));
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
    setHtmlStyleId(null);
    setHtmlSourceText("");
    setHtmlLogoUrl("");
    setHtmlSocialLinks({});
    setHtmlSignatureText("");
    setHtmlFooterLinkEnabled(false);
    setHtmlFooterLinkLabel("Unsubscribe");
    setHtmlFooterLinkUrl("");
    setHtmlLogoUploadError(null);
    setHtmlGeneratorSource("");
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

  const applyFailureDiagnosticsRemoval = (records: FailureRecord[], removeBounces: boolean) => {
    const attemptIds = new Set(records.flatMap((record) => record.attemptIds));
    setDeliveryAttempts((current) => current.filter((attempt) => !attemptIds.has(attempt.id)));
    if (removeBounces) {
      const bounceIds = new Set(records.flatMap((record) => record.bounceEntry ? [record.bounceEntry.id] : []));
      setBounceEntries((current) => current.filter((entry) => !bounceIds.has(entry.id)));
      setDeliveryMetrics((current) => ({
        ...current,
        bounces: Math.max(0, current.bounces - bounceIds.size),
      }));
    }
  };

  const deleteFailureDiagnostic = async (record: FailureRecord) => {
    if (!session || purgingBounces) return;
    setPurgingBounces(true);
    try {
      const { error } = await supabase.rpc("delete_my_smtp_failure_diagnostics", {
        p_mode: "single",
        p_campaign_queue_id: record.campaignQueueId,
        p_message_id: record.messageId,
        p_recipient: record.recipient,
        p_bounce_entry_id: record.bounceEntry?.id ?? null,
        p_attempt_ids: record.attemptIds,
      });
      if (error) {
        setFeedback({ success: false, message: `Could not delete this failure entry: ${error.message}` });
        return;
      }
      applyFailureDiagnosticsRemoval([record], Boolean(record.bounceEntry));
      await loadData(false, false);
      setFeedback({ success: true, message: `Removed failure diagnostics for ${record.recipient}. Related contacts, campaigns, and conversations were preserved.` });
    } catch (error) {
      setFeedback({ success: false, message: error instanceof Error ? error.message : "Could not delete this failure entry." });
    } finally {
      setPurgingBounces(false);
    }
  };

  const deleteAllFailureDiagnostics = async (mode: "soft" | "bounced") => {
    if (!session || purgingBounces) return;
    setPurgingBounces(true);
    try {
      const { error } = await supabase.rpc("delete_my_smtp_failure_diagnostics", {
        p_mode: mode,
      });
      if (error) {
        setFeedback({ success: false, message: `Could not delete ${mode === "soft" ? "soft failure" : "bounce"} diagnostics: ${error.message}` });
        return;
      }
      const records = mode === "soft" ? softFailureRecords : hardBounceRecords;
      applyFailureDiagnosticsRemoval(records, mode === "bounced");
      if (mode === "bounced") {
        setBounceEntries([]);
        setDeliveryMetrics((current) => ({ ...current, bounces: 0 }));
      }
      setFailureDeleteConfirmation(null);
      await loadData(false, false);
      setFeedback({
        success: true,
        message: mode === "soft"
          ? "Removed all soft-failure diagnostics. Campaigns, contacts, conversations, and sending queues were preserved."
          : "Removed all hard-bounce diagnostics. Campaigns, contacts, conversations, and sending queues were preserved.",
      });
    } catch (error) {
      setFeedback({ success: false, message: error instanceof Error ? error.message : "Could not delete failure diagnostics." });
    } finally {
      setPurgingBounces(false);
    }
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

  const getRecipients = async (selection: { audience?: Audience; listId?: string } = {}) => {
    const pageSize = 1000;
    const rows: Array<{ email: string }> = [];
    const selectedAudience = selection.audience ?? audience;
    const selectedListId = selection.listId ?? listId;
    if (selectedAudience === "reminder") {
      rows.push(...(await fetchReminderRecipients(reminderRecipients)).map((email) => ({ email })));
    } else if (selectedAudience === "batch") {
      return fetchBatchRecipients(batchRecipients, batchRecipientMode === "verified");
    } else if (selectedAudience === "list" || selectedAudience === "all_lists") {
      if (selectedAudience === "list" && !selectedListId) throw new Error("Choose a saved list.");
      const contactIds: string[] = [];
      for (let offset = 0; ; offset += pageSize) {
        let query = supabase.from("email_list_contacts").select("contact_id");
        if (selectedAudience === "list") query = query.eq("list_id", selectedListId);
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
        if (isReminder) query = query.is("replied_at", null);
        const { data, error } = await query;
        if (error) throw error;
        rows.push(...(data ?? []));
      }
    } else {
      for (let offset = 0; ; offset += pageSize) {
        let query = supabase.from("email_contacts").select("email").is("suppressed_at", null);
        if (selectedAudience === "today") {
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

  const previewRecipients = async (selectedAudience: Audience = audience, selectedListId = listId) => {
    const requestId = ++recipientPreviewRequestRef.current;
    setBusy(true);
    setFeedback(null);
    setPreviewCount(null);
    try {
      const recipients = await getRecipients({ audience: selectedAudience, listId: selectedListId });
      if (requestId === recipientPreviewRequestRef.current) setPreviewCount(recipients.length);
    } catch (error) {
      if (requestId === recipientPreviewRequestRef.current) {
        setFeedback({ success: false, message: error instanceof Error ? error.message : "Could not load contacts." });
      }
    } finally {
      if (requestId === recipientPreviewRequestRef.current) setBusy(false);
    }
  };

  const openDispatch = (id?: string) => {
    const enabledAccounts = smtpAccounts.filter((account) => account.is_active);
    setConfig((current) => {
      const selected = enabledAccounts.find((account) => account.id === current?.id) ?? enabledAccounts[0];
      return selected ? { id: selected.id, from_email: selected.from_email, imap_host: selected.imap_host } : null;
    });
    setIsReminder(false);
    setReminderCampaignId(null);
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

  const resetDispatchDraft = () => {
    setModalOpen(false);
    setIsReminder(false);
    setReminderCampaignId(null);
    setSelectedReminderId("");
    setReminderRecipients([]);
    setReminderLabel("");
    setReminderSubject("");
    setReminderBody("");
    setReminderFormat("text");
    setReminderCampaignTotal(0);
    setReminderRepliedExcluded(0);
    setReminderSourceId("");
    setReminderSaveAs("none");
    setMessageId("");
    setAudience("all");
    setListId("");
    setBatchRecipients([]);
    setBatchRecipientListId("");
    setBatchSourceRunId(null);
    setBatchRecipientMode("scraped");
    setBatchLabel("");
    setBatchSaveOpen(false);
    setBatchListTarget("");
    setNewBatchListName("");
    setSendTiming("now");
    setScheduledAt(localDateTimeValue(new Date(Date.now() + 5 * 60_000)));
    setPreviewCount(null);
  };

  const openCampaignComposer = (campaign?: CampaignQueueItem, resend = false) => {
    const message = campaign ? messages.find((item) => item.id === campaign.message_id) : null;
    const organization = message ? messageOrganizations[message.id] ?? defaultMessageOrganization() : null;
    const isDraft = campaign?.status.toLowerCase() === "draft" && !resend;
    setEditingCampaignId(isDraft ? campaign.id : null);
    setCampaignComposerResend(resend);
    setCampaignComposerSubject(message?.subject ?? "");
    setCampaignComposerBody(message?.body ?? "");
    setCampaignComposerFormat(message?.format === "html" ? "html" : "text");
    setCampaignComposerHtmlStyleId(message?.format === "html" && isHtmlEmailStyleId(message.html_style_id) ? message.html_style_id : null);
    setCampaignComposerHtmlSourceText(message?.html_source_text ?? "");
    setCampaignComposerHtmlLogoUrl(message?.html_logo_url ?? "");
    setCampaignComposerHtmlSocialLinks(message?.html_social_links ?? {});
    setCampaignComposerHtmlSignatureText(message?.html_signature_text ?? "");
    setCampaignComposerHtmlFooterLinkLabel(message?.html_footer_link_label ?? null);
    setCampaignComposerHtmlFooterLinkUrl(message?.html_footer_link_url ?? null);
    setCampaignComposerCategory(organization?.category ?? "");
    setCampaignComposerListId("");
    setCampaignComposerRecipients(campaign?.recipients ?? []);
    setCampaignComposerUsingSnapshot(Boolean(campaign));
    setCampaignComposerSmtpId(campaign?.smtp_config_id ?? smtpAccounts.find((account) => account.is_active)?.id ?? "");
    setCampaignComposerPreviewed(false);
    setSendTiming("now");
    setFeedback(null);
    setCampaignComposerOpen(true);
  };

  const resetCampaignComposerDraft = () => {
    setCampaignComposerOpen(false);
    setEditingCampaignId(null);
    setCampaignComposerResend(false);
    setCampaignComposerSubject("");
    setCampaignComposerBody("");
    setCampaignComposerFormat("text");
    setCampaignComposerHtmlStyleId(null);
    setCampaignComposerHtmlSourceText("");
    setCampaignComposerHtmlLogoUrl("");
    setCampaignComposerHtmlSocialLinks({});
    setCampaignComposerHtmlSignatureText("");
    setCampaignComposerHtmlFooterLinkLabel(null);
    setCampaignComposerHtmlFooterLinkUrl(null);
    setCampaignComposerCategory("");
    setCampaignComposerListId("");
    setCampaignComposerRecipients([]);
    setCampaignComposerSmtpId("");
    setCampaignComposerUsingSnapshot(false);
    setCampaignComposerPreviewed(false);
  };

  const getCampaignComposerRecipients = async () => {
    if (campaignComposerUsingSnapshot) {
      const recipients = [...new Set(campaignComposerRecipients.map((email) => email.trim().toLowerCase()).filter(Boolean))];
      const suppressed = new Set<string>();
      for (let offset = 0; offset < recipients.length; offset += 200) {
        const { data, error } = await supabase.from("email_contacts").select("email")
          .eq("user_id", session?.user.id ?? "")
          .not("suppressed_at", "is", null)
          .in("email", recipients.slice(offset, offset + 200));
        if (error) throw error;
        (data ?? []).forEach((contact) => suppressed.add(contact.email.toLowerCase()));
      }
      return recipients.filter((email) => !suppressed.has(email));
    }

    if (!campaignComposerListId) throw new Error("Choose an email list.");
    const contactIds: string[] = [];
    for (let offset = 0; ; offset += 1000) {
      const { data, error } = await supabase.from("email_list_contacts").select("contact_id")
        .eq("list_id", campaignComposerListId)
        .order("contact_id")
        .range(offset, offset + 999);
      if (error) throw error;
      const page = data ?? [];
      contactIds.push(...page.map((row) => row.contact_id));
      if (page.length < 1000) break;
    }
    const recipients: string[] = [];
    for (let offset = 0; offset < contactIds.length; offset += 200) {
      const { data, error } = await supabase.from("email_contacts").select("email")
        .eq("user_id", session?.user.id ?? "")
        .in("id", contactIds.slice(offset, offset + 200))
        .is("suppressed_at", null);
      if (error) throw error;
      recipients.push(...(data ?? []).map((contact) => contact.email));
    }
    return [...new Set(recipients.map((email) => email.toLowerCase()))];
  };

  const persistCampaignMessage = async () => {
    if (!session?.user.id || !campaignComposerSubject.trim() || !campaignComposerBody.trim()) {
      throw new Error("Add a message subject and body before saving the campaign.");
    }
    const payload = {
      subject: campaignComposerSubject.trim(),
      body: campaignComposerBody,
      format: campaignComposerFormat,
      html_style_id: campaignComposerFormat === "html" ? campaignComposerHtmlStyleId : null,
      html_source_text: campaignComposerFormat === "html" && campaignComposerHtmlStyleId ? campaignComposerHtmlSourceText : null,
      html_logo_url: campaignComposerFormat === "html" && campaignComposerHtmlStyleId ? campaignComposerHtmlLogoUrl || null : null,
      html_social_links: campaignComposerFormat === "html" && campaignComposerHtmlStyleId ? campaignComposerHtmlSocialLinks : {},
      html_signature_text: campaignComposerFormat === "html" ? campaignComposerHtmlSignatureText.trim() || null : null,
      html_footer_link_label: campaignComposerFormat === "html" ? campaignComposerHtmlFooterLinkLabel : null,
      html_footer_link_url: campaignComposerFormat === "html" ? campaignComposerHtmlFooterLinkUrl : null,
      recipient_type: "campaign",
      updated_at: new Date().toISOString(),
    };
    const existingId = editingCampaignId
      ? campaigns.find((campaign) => campaign.id === editingCampaignId)?.message_id
      : null;
    if (existingId) {
      const { data, error } = await supabase.from("email_messages").update(payload)
        .eq("id", existingId)
        .eq("user_id", session.user.id)
        .select("id")
        .maybeSingle();
      if (error || !data) throw new Error(error?.message ?? "The campaign draft message could not be updated.");
      return data.id;
    }
    const { data, error } = await supabase.from("email_messages").insert({
      user_id: session.user.id,
      ...payload,
    }).select("id").single();
    if (error || !data) throw new Error(error?.message ?? "Could not save the campaign message.");
    return data.id;
  };

  const saveCampaignDraft = async () => {
    if (!session?.user.id || !smtpAccounts.some((account) => account.id === campaignComposerSmtpId && account.is_active)) {
      setFeedback({ success: false, message: "Choose an enabled SMTP account before saving the campaign." });
      return;
    }
    setBusy(true);
    setFeedback(null);
    markPendingAction("save_draft");
    try {
      const recipients = await getCampaignComposerRecipients();
      if (!recipients.length) throw new Error("No eligible recipients match this campaign.");
      const messageId = await persistCampaignMessage();
      const updatedAt = new Date().toISOString();
      if (editingCampaignId) {
        const { error } = await supabase.from("campaign_queue").update({
          message_id: messageId,
          smtp_config_id: campaignComposerSmtpId,
          recipients,
          status: "draft",
          updated_at: updatedAt,
        }).eq("id", editingCampaignId).eq("user_id", session.user.id);
        if (error) throw error;
      } else {
        const { error } = await supabase.from("campaign_queue").insert({
          user_id: session.user.id,
          message_id: messageId,
          smtp_config_id: campaignComposerSmtpId,
          recipients,
          status: "draft",
        });
        if (error) throw error;
      }
      setMessageOrganizations((current) => ({
        ...current,
        [messageId]: { kind: "template", category: campaignComposerCategory.trim() || "Uncategorized", tags: [] },
      }));
      await loadData();
      resetCampaignComposerDraft();
      setFeedback({ success: true, message: "Campaign saved to Draft in Conversations." });
    } catch (error) {
      setFeedback({ success: false, message: error instanceof Error ? error.message : "Could not save the campaign draft." });
    } finally {
      setBusy(false);
      clearPendingAction();
    }
  };

  const launchCampaign = async () => {
    if (!session?.access_token || !smtpAccounts.some((account) => account.id === campaignComposerSmtpId && account.is_active)) {
      setFeedback({ success: false, message: "Choose an enabled SMTP account before sending." });
      return;
    }
    setBusy(true);
    setFeedback(null);
    markPendingAction("campaign_send");
    try {
      const recipients = await getCampaignComposerRecipients();
      if (!recipients.length) throw new Error("No eligible recipients match this campaign.");
      const messageId = await persistCampaignMessage();
      const result = await sendEmailsNow(session.access_token, messageId, recipients, campaignComposerSmtpId);
      if (!result.success) throw new Error(result.message);
      if (editingCampaignId) {
        const { error } = await supabase.from("campaign_queue").delete()
          .eq("id", editingCampaignId)
          .eq("user_id", session.user.id);
        if (error) throw error;
      }
      setMessageOrganizations((current) => ({
        ...current,
        [messageId]: { kind: "template", category: campaignComposerCategory.trim() || "Uncategorized", tags: [] },
      }));
      if (sendTiming === "now") {
        try {
          const firstBatch = await processQueueBatch(session.access_token);
          setFeedback({ success: firstBatch.success, message: firstBatch.success ? `${result.message} ${firstBatch.message}` : `${result.message} The campaign remains queued; the first batch could not start yet: ${firstBatch.message}` });
        } catch (error) {
          setFeedback({ success: false, message: `${result.message} The campaign remains queued, but immediate dispatch could not start: ${error instanceof Error ? error.message : "unknown error"}` });
        }
      } else {
        setFeedback({ success: true, message: result.message });
      }
      await loadData();
      resetCampaignComposerDraft();
    } catch (error) {
      setFeedback({ success: false, message: error instanceof Error ? error.message : "Campaign dispatch failed." });
    } finally {
      setBusy(false);
      clearPendingAction();
    }
  };

  const deleteCampaignDraft = async (campaign: CampaignQueueItem) => {
    if (!session?.user.id) {
      setFeedback({ success: false, message: "Your session is unavailable. Sign in again before deleting this draft." });
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      const { data: deletedDraft, error } = await supabase.from("campaign_queue").delete()
        .eq("id", campaign.id)
        .eq("user_id", session.user.id)
        .eq("status", "draft")
        .select("id")
        .maybeSingle();
      if (error) throw error;
      if (!deletedDraft) throw new Error("This draft is no longer available. Refresh Conversations and try again.");

      setCampaigns((current) => current.filter((item) => item.id !== campaign.id));
      setQueue((current) => current.filter((item) => item.id !== campaign.id));
      if (selectedCampaignId === campaign.id) setSelectedCampaignId(null);
      setDeleteConfirmCampaignId(null);

      const messageIsShared = campaigns.some((item) => item.id !== campaign.id && item.message_id === campaign.message_id);
      if (!messageIsShared) {
        const { error: messageError } = await supabase.from("email_messages").delete()
          .eq("id", campaign.message_id)
          .eq("user_id", session.user.id);
        if (messageError) throw new Error(`Draft deleted, but its unused message could not be removed: ${messageError.message}`);
      }
      setMessages((current) => current.filter((message) => message.id !== campaign.message_id || messageIsShared));
      setFeedback({ success: true, message: "Campaign draft deleted." });
    } catch (error) {
      setFeedback({ success: false, message: error instanceof Error ? error.message : "Could not delete the campaign draft." });
    } finally {
      setBusy(false);
    }
  };

  const getCampaignReminderAudience = async (campaign: CampaignQueueItem) => {
    const campaignRecipients = [...new Set(campaign.recipients.map((email) => email.trim().toLowerCase()).filter(Boolean))];
    const repliedThreadIds = new Set<string>();
    const campaignThreadIds: string[] = [];
    const sentEmails = new Set<string>();
    for (let offset = 0; ; offset += 1000) {
      const { data, error } = await supabase.from("email_message_threads")
        .select("id,recipient_email,status,sent_at")
        .eq("campaign_queue_id", campaign.id)
        .order("id")
        .range(offset, offset + 999);
      if (error) throw new Error(`Could not check campaign replies: ${error.message}`);
      const page = data ?? [];
      page.forEach((thread) => {
        campaignThreadIds.push(thread.id);
        if (thread.sent_at || ["sent", "delivered", "opened", "clicked", "replied"].includes(thread.status.toLowerCase())) {
          sentEmails.add(thread.recipient_email.toLowerCase());
        }
        if (thread.status.toLowerCase() === "replied" || (campaignReplyCounts[thread.id] ?? 0) > 0) {
          repliedThreadIds.add(thread.id);
        }
      });
      if (page.length < 1000) break;
    }

    for (let offset = 0; ; offset += 1000) {
      const { data, error } = await supabase.from("smtp_dispatch_attempts")
        .select("recipient")
        .eq("campaign_queue_id", campaign.id)
        .eq("outcome", "sent")
        .order("id")
        .range(offset, offset + 999);
      if (error) throw new Error(`Could not check campaign delivery records: ${error.message}`);
      const page = data ?? [];
      page.forEach((attempt) => sentEmails.add(attempt.recipient.toLowerCase()));
      if (page.length < 1000) break;
    }

    for (let offset = 0; offset < campaignThreadIds.length; offset += 200) {
      const threadIds = campaignThreadIds.slice(offset, offset + 200);
      for (let replyOffset = 0; ; replyOffset += 1000) {
        const { data, error } = await supabase.from("email_message_replies")
          .select("thread_id")
          .in("thread_id", threadIds)
          .eq("direction", "inbound")
          .range(replyOffset, replyOffset + 999);
        if (error) throw new Error(`Could not check inbound campaign replies: ${error.message}`);
        const page = data ?? [];
        page.forEach((reply) => repliedThreadIds.add(reply.thread_id));
        if (page.length < 1000) break;
      }
    }

    const repliedEmails = new Set<string>();
    for (let offset = 0; offset < campaignThreadIds.length; offset += 200) {
      const threadIds = campaignThreadIds.slice(offset, offset + 200);
      if (!threadIds.some((threadId) => repliedThreadIds.has(threadId))) continue;
      const { data, error } = await supabase.from("email_message_threads")
        .select("id,recipient_email")
        .in("id", threadIds.filter((threadId) => repliedThreadIds.has(threadId)));
      if (error) throw new Error(`Could not identify replied campaign recipients: ${error.message}`);
      (data ?? []).forEach((thread) => repliedEmails.add(thread.recipient_email.toLowerCase()));
    }

    const sentRecipients = sentEmails.size
      ? campaignRecipients.filter((email) => sentEmails.has(email))
      : campaignRecipients;
    const repliedExcluded = sentRecipients.filter((email) => repliedEmails.has(email)).length;
    const notReplied = sentRecipients.filter((email) => !repliedEmails.has(email));
    const eligibleRecipients = await fetchReminderRecipients(notReplied);
    return {
      total: sentRecipients.length,
      repliedExcluded,
      eligibleRecipients,
      additionallyExcluded: notReplied.length - eligibleRecipients.length,
    };
  };

  const startReminderDraft = (campaignLabel = "", switchToInbox = true) => {
    setIsReminder(true);
    setSelectedReminderId("");
    setReminderCampaignId(null);
    setReminderCampaignTotal(0);
    setReminderRepliedExcluded(0);
    setReminderSourceId("");
    setReminderSaveAs("none");
    setReminderRecipients([]);
    setReminderLabel(campaignLabel);
    setReminderSubject(campaignLabel ? `Reminder: ${campaignLabel}` : "");
    setReminderBody("");
    setReminderFormat("text");
    setAudience("list");
    setListId("");
    setConfig(smtpAccounts.find((account) => account.is_active) ?? smtpAccounts[0] ?? null);
    setSendTiming("now");
    setScheduledAt(localDateTimeValue(new Date(Date.now() + 5 * 60_000)));
    setPreviewCount(null);
    setFeedback(null);
    if (switchToInbox) setSection("reminders");
    setModalOpen(true);
  };

  const openSavedReminder = (reminder: SavedReminder) => {
    setIsReminder(true);
    setReminderCampaignId(null);
    setReminderCampaignTotal(0);
    setReminderRepliedExcluded(0);
    setReminderSourceId("");
    setSelectedReminderId(reminder.id);
    setReminderRecipients([]);
    setReminderLabel(reminder.campaignLabel);
    setReminderSubject(reminder.subject);
    setReminderBody(reminder.body);
    setReminderFormat(reminder.format ?? "text");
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
      format: reminderFormat,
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
      format: reminderFormat,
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

  const saveReminderContent = async () => {
    if (!session?.user.id || !reminderSubject.trim() || !reminderBody.trim()) {
      setFeedback({ success: false, message: "Add a reminder subject and body before saving reusable content." });
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      const { data, error } = await supabase.from("email_messages").insert({
        user_id: session.user.id,
        subject: reminderSubject.trim(),
        body: reminderBody,
        format: reminderFormat,
      }).select("id").single();
      if (error || !data) throw new Error(error?.message ?? "Could not save this reusable reminder.");
      const nextOrganizations = {
        ...messageOrganizations,
        [data.id]: {
          kind: reminderSaveAs,
          category: "Reminder",
          tags: [],
        },
      };
      localStorage.setItem(messageOrganizationKey(session.user.id), JSON.stringify(nextOrganizations));
      setMessageOrganizations(nextOrganizations);
      await loadData(false);
      setFeedback({ success: true, message: `Reminder saved to ${reminderSaveAs === "template" ? "Templates" : "Saved Content"}.` });
      setReminderSaveAs("none");
    } catch (error) {
      setFeedback({ success: false, message: error instanceof Error ? error.message : "Could not save this reusable reminder." });
    } finally {
      setBusy(false);
    }
  };

  const openReminder = async (item: CampaignQueueItem) => {
    const originalMessage = messages.find((message) => message.id === item.message_id);
    setIsReminder(true);
    setSelectedReminderId("");
    setReminderCampaignId(item.id);
    setReminderCampaignTotal(item.recipients.length);
    setReminderRepliedExcluded(0);
    setReminderSourceId("");
    setReminderSaveAs("none");
    setReminderRecipients([]);
    setReminderLabel(originalMessage?.subject ?? "previous campaign");
    setReminderSubject(originalMessage ? `Reminder: ${originalMessage.subject}` : "Reminder");
    setReminderBody("");
    setReminderFormat("text");
    setAudience("reminder");
    setListId("");
    const account = smtpAccounts.find((smtp) => smtp.id === item.smtp_config_id);
    setConfig(account ? { id: account.id, from_email: account.from_email, imap_host: account.imap_host } : null);
    setSendTiming("now");
    setScheduledAt(localDateTimeValue(new Date(Date.now() + 5 * 60_000)));
    setPreviewCount(null);
    setFeedback(null);
    setModalOpen(true);
    setLoadingReminderId(item.id);
    setBusy(true);
    try {
      const audience = await getCampaignReminderAudience(item);
      setReminderRecipients(audience.eligibleRecipients);
      setReminderCampaignTotal(audience.total);
      setReminderRepliedExcluded(audience.repliedExcluded);
      setPreviewCount(audience.eligibleRecipients.length);
      if (audience.additionallyExcluded > 0) {
        setFeedback({ success: true, message: `${audience.additionallyExcluded} additional recipient${audience.additionallyExcluded === 1 ? " was" : "s were"} suppressed or no longer eligible.` });
      }
    } catch (error) {
      setFeedback({ success: false, message: error instanceof Error ? error.message : "Could not check campaign replies before reminder." });
    } finally {
      setLoadingReminderId("");
      setBusy(false);
    }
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
    markPendingAction(sendTiming === "scheduled" ? "schedule" : "send");
    let temporaryReminderMessageId: string | null = null;
    try {
      let recipients = await getRecipients();
      if (isReminder && reminderCampaignId) {
        const campaign = campaigns.find((item) => item.id === reminderCampaignId);
        if (!campaign) throw new Error("The source campaign is no longer available. Refresh Conversations and try again.");
        const reminderAudience = await getCampaignReminderAudience(campaign);
        recipients = reminderAudience.eligibleRecipients;
        setReminderRecipients(recipients);
        setReminderCampaignTotal(reminderAudience.total);
        setReminderRepliedExcluded(reminderAudience.repliedExcluded);
        setPreviewCount(recipients.length);
        if (recipients.length === 0) throw new Error("No non-replied, eligible recipients remain for this campaign reminder.");
      }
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
            format: reminderFormat,
            recipient_type: "reminder",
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
      resetDispatchDraft();
      await loadData();
    } catch (error) {
      if (temporaryReminderMessageId) {
        await supabase.from("email_messages").delete().eq("id", temporaryReminderMessageId);
      }
      setFeedback({ success: false, message: error instanceof Error ? error.message : "Dispatch failed." });
    }
    setBusy(false);
    clearPendingAction();
  };

  const processNextBatch = async () => {
    if (!session || queueWorkerRef.current) return;
    queueWorkerRef.current = true;
    try {
      const result = await processQueueBatch(session.access_token);
      setFeedback({ success: result.success, message: result.message });
      await loadData(false, false);
    } catch (error) {
      setFeedback({ success: false, message: error instanceof Error ? error.message : "Could not process the next SMTP queue item." });
    } finally {
      queueWorkerRef.current = false;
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
    if (manual) markPendingAction("sync");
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
        }>("email-imap-sync", { body: { action: "sync_account", account_id: account.id } });
        if (error || !data?.success) {
          const accountError = data?.errors?.join("; ") ?? data?.error;
          if (accountError) {
            failures.push(`${account.from_email}: ${accountError}`);
          } else if (error) {
            const normalizedError = formatImapSyncInvocationError(error);
            failures.push(normalizedError.serviceUnreachable
              ? normalizedError.message
              : `${account.from_email}: ${normalizedError.message}`);
          } else {
            failures.push(`${account.from_email}: Could not sync this inbox.`);
          }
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
        const message = `${manual ? "Inbox sync failed" : "Background inbox sync is retrying"}: ${[...new Set(failures)].join(" · ")}`;
        if (manual || lastBackgroundSyncErrorRef.current !== message) {
          setMailboxNotice({ success: false, message });
        }
        lastBackgroundSyncErrorRef.current = message;
        return false;
      }
      lastBackgroundSyncErrorRef.current = "";
      if (manual) setMailboxNotice({ success: true, message: `Inbox checked; ${messagesChecked.toLocaleString()} new messages processed.` });
      else setMailboxNotice((current) => current?.message.startsWith("Background inbox sync is retrying") ? null : current);
      if (messagesChecked > 0 || manual) {
        await Promise.all([
          loadData(false),
          selectedThreadId ? loadThreadReplies(selectedThreadId) : Promise.resolve(),
        ]);
      }
      return true;
    } catch (error) {
      const detail = formatImapSyncInvocationError(error).message;
      const message = `${manual ? "Inbox sync failed" : "Background inbox sync is retrying"}: ${detail}`;
      setMailboxNotice({ success: false, message });
      lastBackgroundSyncErrorRef.current = message;
      return false;
    } finally {
      syncInProgressRef.current = false;
      setSyncingReplies(false);
      if (manual) clearPendingAction();
    }
  }, [clearPendingAction, loadData, loadThreadReplies, markPendingAction, selectedThreadId, session?.user.id, smtpAccounts]);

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
    message.recipient_type !== "reminder" && message.recipient_type !== "campaign" &&
    (messageOrganizations[message.id] ?? defaultMessageOrganization()).kind === "template");
  const reminderReusableMessages = messages.filter((message) =>
    message.recipient_type !== "reminder" && message.recipient_type !== "campaign");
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
    if (message.recipient_type === "reminder" || message.recipient_type === "campaign") return false;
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
  const mobileMenuFolders = visibleFolders.filter((folder, index, folders) => {
    const label = folderLabel(folder);
    if (label === "Main Inbox") return false;
    return label !== "Spam / Junk" || folders.findIndex((candidate) => folderLabel(candidate) === label) === index;
  });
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
    if (campaignStatusFilter === "outbound" && status === "draft") return false;
    if (campaignStatusFilter === "active" && ["draft", "completed", "failed", "cancelled", "stopped"].includes(status)) return false;
    if (campaignStatusFilter === "draft" && status !== "draft") return false;
    const message = messages.find((item) => item.id === campaign.message_id);
    const query = campaignSearch.trim().toLowerCase();
    return !query || [message?.subject ?? "", campaign.status]
      .some((value) => value.toLowerCase().includes(query));
  }).sort((left, right) => right.created_at.localeCompare(left.created_at));
  const campaignReplyCount = selectedCampaignThreads.reduce(
    (total, thread) => total + (campaignReplyCounts[thread.id] ?? 0),
    0,
  );
  const visibleMailboxMessages = mailboxMessages.filter((message) =>
    selectedMailboxFolder === "all" || message.folder_path === selectedMailboxFolder
  );
  const imapConfigured = smtpAccounts.some((account) => account.imap_host?.trim());
  const activeSmtpAccountCount = smtpAccounts.filter((account) => account.is_active).length;
  const activeAccountsWithoutReplyCollection = smtpAccounts.filter((account) =>
    account.is_active && !account.imap_host?.trim() && !account.inbound_webhook_enabled
  );
  const activeConversationThreads = campaignThreads
    .filter((thread) => ["sent", "delivered", "replied", "opened", "clicked"].includes(thread.status.toLowerCase()))
    .filter((thread) => {
      const query = threadSearch.trim().toLowerCase();
      return !query || [thread.subject, thread.recipient_email, thread.body]
        .some((value) => value.toLowerCase().includes(query));
    })
    .sort((left, right) => right.last_activity_at.localeCompare(left.last_activity_at));
  const replyInboxThreads = campaignThreads
    .filter((thread) => (campaignReplyCounts[thread.id] ?? 0) > 0)
    .filter((thread) => {
      const query = threadSearch.trim().toLowerCase();
      const campaignName = messages.find((message) => message.id === thread.message_id)?.subject ?? "";
      return !query || [thread.recipient_email, thread.subject, campaignName, thread.body]
        .some((value) => value.toLowerCase().includes(query));
    })
    .sort((left, right) => right.last_activity_at.localeCompare(left.last_activity_at));
  const replyInboxPage = paginateItems(replyInboxThreads, replyInboxPageIndex);
  const visibleReplyInboxThreads = replyInboxPage.items;
  const campaignPage = paginateItems(visibleCampaigns, campaignPageIndex);
  const visibleCampaignPage = campaignPage.items;
  const campaignThreadsPage = paginateItems(visibleCampaignThreads, campaignThreadsPageIndex);
  const visibleCampaignThreadPage = campaignThreadsPage.items;
  const activeConversationsPage = paginateItems(activeConversationThreads, activeConversationsPageIndex);
  const visibleActiveConversationPage = activeConversationsPage.items;
  useLayoutEffect(() => {
    replyInboxListRef.current?.scrollTo({ top: 0, behavior: "auto" });
    campaignsListRef.current?.scrollTo({ top: 0, behavior: "auto" });
    campaignThreadsListRef.current?.scrollTo({ top: 0, behavior: "auto" });
    activeConversationsListRef.current?.scrollTo({ top: 0, behavior: "auto" });
  }, [replyInboxPageIndex, campaignPageIndex, campaignThreadsPageIndex, activeConversationsPageIndex]);
  const unreadReplyTotal = campaignThreads.reduce((total, thread) => total + (unreadReplyCounts[thread.id] ?? 0), 0);
  useEffect(() => {
    const previousUnreadTotal = previousUnreadReplyTotalRef.current;
    previousUnreadReplyTotalRef.current = unreadReplyTotal;
    if (previousUnreadTotal !== null && previousUnreadTotal !== unreadReplyTotal) {
      window.dispatchEvent(new Event("unread-messages-changed"));
    }
  }, [unreadReplyTotal]);
  const visibleUnreadReplyThreadIds = replyInboxThreads
    .filter((thread) => (unreadReplyCounts[thread.id] ?? 0) > 0)
    .map((thread) => thread.id);
  const allVisibleUnreadRepliesSelected = visibleUnreadReplyThreadIds.length > 0 &&
    visibleUnreadReplyThreadIds.every((threadId) => selectedReplyThreadIds.has(threadId));
  const threadCountByRecipient = campaignThreads.reduce<Record<string, number>>((counts, thread) => {
    const email = thread.recipient_email.toLowerCase();
    counts[email] = (counts[email] ?? 0) + 1;
    return counts;
  }, {});
  const unreadConversationCount = campaignThreads.reduce(
    (count, thread) => count + ((unreadReplyCounts[thread.id] ?? 0) > 0 ? 1 : 0),
    0,
  );
  const topSections: Array<{ id: MessageSection; label: string; icon: React.ReactNode; count?: number }> = [
    { id: "replyInbox", label: "Reply Inbox", icon: <Mail size={14} />, count: unreadReplyTotal || undefined },
    { id: "conversations", label: "Conversations", icon: <MessageSquare size={14} />, count: campaignThreads.length },
    { id: "reminders", label: "Reminder Inbox", icon: <Inbox size={14} />, count: savedReminders.length },
    { id: "bounces", label: "Bounces & Failures", icon: <AlertCircle size={14} />, count: failureRecords.length },
    { id: "saved", label: "Saved Content", icon: <Inbox size={14} /> },
    { id: "templates", label: "Templates", icon: <FileText size={14} />, count: templateMessages.length },
  ];
  const selectMessageSection = (id: MessageSection) => {
    suppressDesktopThreadAutoSelectRef.current = false;
    setSection(id);
    if (id === "replyInbox") {
      setThreadSearch("");
      setReplyInboxPageIndex(0);
    }
    setCampaignPageIndex(0);
    setCampaignThreadsPageIndex(0);
    setActiveConversationsPageIndex(0);
    setSelectedThreadId(null);
    setSelectedCampaignId(null);
    setSelectedMailboxMessageId(null);
    setMobileMessageMenuOpen(false);
    if (id === "conversations" || id === "replyInbox") setConversationView("threads");
  };
  const selectCampaignFilter = (filter: "all" | "outbound" | "active" | "draft") => {
    suppressDesktopThreadAutoSelectRef.current = false;
    setSection("conversations");
    setConversationView("threads");
    setCampaignStatusFilter(filter);
    setCampaignSearch("");
    setThreadSearch("");
    setCampaignPageIndex(0);
    setCampaignThreadsPageIndex(0);
    setActiveConversationsPageIndex(0);
    setSelectedThreadId(null);
    setSelectedCampaignId(null);
    setSelectedMailboxMessageId(null);
    setMobileMessageMenuOpen(false);
  };
  const selectMailboxFolder = (folderPath: string) => {
    setSection("conversations");
    setConversationView("mailbox");
    setSelectedMailboxFolder(folderPath);
    setSelectedThreadId(null);
    setSelectedCampaignId(null);
    setSelectedMailboxMessageId(null);
    setMobileMessageMenuOpen(false);
  };
  const previewLogoUrl = safeEmailLink(htmlLogoUrl);
  const isConversationThreadView = section === "conversations" && conversationView === "threads";
  const isSelectedReplyInboxThread = section === "replyInbox" && selectedThreadId !== null;
  const isActiveThreadView = selectedThreadId !== null &&
    (section === "replyInbox" || (section === "conversations" && conversationView === "threads"));
  const isDesktopThreadFocus = !isMobileViewport && isActiveThreadView;
  const isThreadReaderFocus = isActiveThreadView && !replyComposerOpen;
  const hideMessageChrome = isMobileConversationFocus || isDesktopThreadFocus;
  const useDesktopConversationSplit = isConversationThreadView || isSelectedReplyInboxThread;
  const useDesktopMessageViewport = useDesktopConversationSplit || section === "replyInbox";

  return (
    <div className={`message-manager w-full min-w-0 ${isMobileConversationFocus
      ? "h-[calc(100dvh-4rem)] min-h-0 space-y-0 overflow-hidden p-0"
      : `space-y-3 px-3 py-4 sm:px-5 lg:px-6 ${useDesktopMessageViewport ? `lg:flex lg:h-[calc(100dvh-4rem)] lg:min-h-0 lg:flex-col lg:overflow-hidden lg:space-y-0 lg:px-6 ${isDesktopThreadFocus ? "lg:gap-0 lg:py-0" : "lg:gap-2 lg:py-2"}` : ""}`}`}>
      <header className={`${hideMessageChrome ? "hidden" : "flex flex-col gap-3 border-b border-neutral-200 pb-3 lg:shrink-0 lg:flex-row lg:items-center lg:justify-between"}`}>
        <div className="min-w-0">
          <p className="text-[9px] uppercase tracking-[0.14em] text-neutral-500">Communications</p>
          <h1 className="mt-0.5 text-xl font-bold leading-tight">Messages</h1>
          <p className="mt-1 text-xs text-neutral-500">Manage conversations, delivery health, and reusable templates.</p>
        </div>
        <div className="flex w-full min-w-0 items-center gap-2 lg:w-auto">
          <button onClick={() => openDispatch()} className="inline-flex min-h-11 min-w-0 flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-md bg-primary-600 px-2 py-2 text-[10px] font-semibold text-white shadow-sm transition hover:bg-primary-700 sm:text-xs lg:flex-none lg:gap-2 lg:px-3"><Send size={13} />Send Message</button>
          <button type="button" onClick={() => selectMessageSection("templates")} className="inline-flex min-h-11 min-w-0 flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-neutral-200 px-2 py-2 text-[10px] font-medium text-neutral-700 hover:bg-neutral-50 sm:text-xs lg:flex-none lg:gap-2 lg:px-3"><FileText size={13} />Templates</button>
          <button type="button" onClick={() => setMobileMessageMenuOpen(true)} aria-haspopup="dialog" aria-expanded={mobileMessageMenuOpen} aria-label="Open Messages menu" className="inline-flex min-h-11 shrink-0 items-center justify-center gap-1 rounded-md border border-neutral-200 px-2.5 py-2 text-xs font-medium text-neutral-700 hover:bg-neutral-50 lg:hidden"><MenuIcon size={15} />Menu<ChevronDown size={13} /></button>
        </div>
      </header>

      {!isMobileConversationFocus && isMobileViewport && <nav aria-label="Messages conversations" className="grid grid-cols-2 gap-1 rounded-lg border border-neutral-200 bg-white p-1 lg:hidden">
        {([
          { id: "replyInbox" as const, label: "Reply Inbox", count: unreadReplyTotal, icon: <Mail size={14} /> },
          { id: "conversations" as const, label: "Conversations", count: unreadConversationCount, icon: <MessageSquare size={14} /> },
        ]).map(({ id, label, count, icon }) => <button
          key={id}
          type="button"
          onClick={() => selectMessageSection(id)}
          aria-pressed={section === id}
          className={`inline-flex min-h-11 min-w-0 items-center justify-center gap-1.5 rounded-md px-2 text-xs font-medium ${section === id ? "bg-primary-50 text-primary-800" : "text-neutral-600 hover:bg-neutral-50"}`}
        >
          {icon}<span className="truncate">{label}</span><span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] ${section === id ? "bg-white/80" : "bg-neutral-100"}`}>{count.toLocaleString()}</span>
        </button>)}
      </nav>}

      {mobileMessageMenuOpen && <div className="fixed inset-0 z-[100] bg-black/45 lg:hidden" onClick={() => setMobileMessageMenuOpen(false)}>
        <aside role="dialog" aria-modal="true" aria-label="Messages navigation" className="absolute inset-y-0 right-0 flex w-[min(90vw,380px)] flex-col border-l border-neutral-200 bg-white shadow-2xl" onClick={(event) => event.stopPropagation()}>
          <header className="flex min-h-14 items-center justify-between border-b border-neutral-200 px-4">
            <h2 className="text-sm font-semibold">Messages Menu</h2>
            <button type="button" onClick={() => setMobileMessageMenuOpen(false)} aria-label="Close Messages menu" className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-neutral-200"><X size={16} /></button>
          </header>
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3">
            <section aria-label="Core views">
              <h3 className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wide text-neutral-500">Core Views</h3>
              <div className="space-y-0.5">
                {topSections.map(({ id, label, icon, count }) => <button key={id} type="button" onClick={() => selectMessageSection(id)} aria-current={section === id ? "page" : undefined} className={`flex min-h-11 w-full items-center gap-3 rounded-lg px-3 text-left text-sm ${section === id ? "bg-primary-50 font-semibold text-primary-800" : "text-neutral-700 hover:bg-neutral-50"}`}>
                  <span className="shrink-0">{icon}</span><span className="min-w-0 flex-1">{label}</span>
                  {typeof count === "number" && <span className="shrink-0 rounded-full bg-neutral-100 px-2 py-0.5 text-xs text-neutral-600">{count.toLocaleString()}</span>}
                </button>)}
              </div>
            </section>
            <section aria-label="Campaign filters">
              <h3 className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wide text-neutral-500">Campaigns</h3>
              <div className="space-y-0.5">
                {([
                  ["all", "All Campaigns"],
                  ["outbound", "Outbound"],
                  ["active", "Active"],
                  ["draft", "Draft"],
                ] as const).map(([filter, label]) => <button key={filter} type="button" onClick={() => selectCampaignFilter(filter)} aria-pressed={section === "conversations" && conversationView === "threads" && campaignStatusFilter === filter} className={`flex min-h-11 w-full items-center justify-between rounded-lg px-3 text-left text-sm ${section === "conversations" && conversationView === "threads" && campaignStatusFilter === filter ? "bg-primary-50 font-semibold text-primary-800" : "text-neutral-700 hover:bg-neutral-50"}`}>
                  <span>{label}</span>{section === "conversations" && conversationView === "threads" && campaignStatusFilter === filter && <Check size={14} />}
                </button>)}
              </div>
            </section>
            <section aria-label="IMAP folders">
              <h3 className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wide text-neutral-500">Main IMAP Inbox &amp; Folders</h3>
              <div className="space-y-0.5">
                <button type="button" onClick={() => selectMailboxFolder("all")} aria-pressed={section === "conversations" && conversationView === "mailbox" && selectedMailboxFolder === "all"} className={`flex min-h-11 w-full items-center gap-3 rounded-lg px-3 text-left text-sm ${section === "conversations" && conversationView === "mailbox" && selectedMailboxFolder === "all" ? "bg-primary-50 font-semibold text-primary-800" : "text-neutral-700 hover:bg-neutral-50"}`}>
                  <FolderOpen size={15} /><span className="min-w-0 flex-1">Main Inbox / All folders</span>
                </button>
                {mobileMenuFolders.map((folder) => <button key={folder.path} type="button" onClick={() => selectMailboxFolder(folder.path)} aria-pressed={section === "conversations" && conversationView === "mailbox" && selectedMailboxFolder === folder.path} className={`flex min-h-11 w-full items-center gap-3 rounded-lg px-3 text-left text-sm ${section === "conversations" && conversationView === "mailbox" && selectedMailboxFolder === folder.path ? "bg-primary-50 font-semibold text-primary-800" : "text-neutral-700 hover:bg-neutral-50"}`}>
                  <Inbox size={15} /><span className="min-w-0 flex-1 break-words">{folderLabel(folder)}</span>
                </button>)}
                {mobileMenuFolders.length === 0 && <p className="px-3 py-2 text-xs text-neutral-500">No additional IMAP folders are synced.</p>}
              </div>
            </section>
          </div>
        </aside>
      </div>}

      <section aria-label="Campaign health" className={`message-card grid min-w-0 grid-cols-3 gap-1 rounded-lg border border-neutral-200 bg-white px-2 py-1.5 sm:flex sm:flex-wrap sm:items-center lg:shrink-0 ${hideMessageChrome ? "hidden" : ""}`}>
        <h2 className="col-span-3 whitespace-nowrap text-[9px] font-semibold sm:mr-1 sm:text-[10px]">Campaign Health</h2>
        {([
          ["Sent", deliveryMetrics.sent, "blue"],
          ["Replies", deliveryMetrics.replied, "green"],
          ["Queued", deliveryMetrics.queued, "neutral"],
          ["Bounced", deliveryMetrics.bounces, "red"],
        ] as const).map(([label, count, tone]) => {
          const toneClasses = tone === "blue" ? "border-blue-300 bg-blue-50 text-blue-800"
            : tone === "red" ? "border-red-300 bg-red-50 text-red-800"
              : tone === "green" ? "border-green-300 bg-green-50 text-green-800"
                : "border-neutral-200 bg-neutral-50 text-neutral-600";
          const onClick = label === "Sent" ? () => {
            suppressDesktopThreadAutoSelectRef.current = false;
            setSection("conversations");
            setConversationView("threads");
            setSelectedThreadId(null);
            setSelectedCampaignId(null);
            setCampaignStatusFilter("outbound");
            setCampaignPageIndex(0);
          }
            : label === "Replies" ? () => {
              setSection("replyInbox");
              setThreadSearch("");
              setReplyInboxPageIndex(0);
              setSelectedThreadId(null);
              setSelectedCampaignId(null);
            }
              : () => setSection("bounces");
          const metricContent = <>
            {label === "Sent" ? <Check size={10} /> : label === "Bounced" ? <AlertCircle size={10} /> : label === "Replies" ? <MessageSquare size={10} /> : label === "Queued" ? <Clock size={10} /> : <Zap size={10} />}
            <span>{label}: {count.toLocaleString()}</span>
          </>;
          const metricClassName = `message-health-${tone} inline-flex w-full min-w-0 items-center justify-center gap-1 whitespace-nowrap rounded-full border px-1 py-1 text-[9px] sm:w-auto sm:shrink-0 sm:justify-start sm:px-2 sm:text-[10px] ${toneClasses}`;
          if (label === "Queued") {
            return <span key={label} role="status" aria-label={`${count.toLocaleString()} emails queued`} className={`${metricClassName} cursor-default`}>
              {metricContent}
            </span>;
          }
          return <button key={label} type="button" onClick={onClick}
            className={`${metricClassName} cursor-pointer hover:brightness-95`}>
            {metricContent}
          </button>;
        })}
        <button type="button" onClick={() => setShowThrottleDetails((show) => !show)} aria-expanded={showThrottleDetails} aria-controls="smtp-throttle-details" className={`inline-flex min-h-7 w-full min-w-0 items-center justify-center gap-1 rounded-full border px-1 py-1 text-[9px] font-medium hover:brightness-95 sm:w-auto sm:shrink-0 sm:justify-start sm:px-2 sm:text-[10px] ${activeSmtpAccountCount > 0 ? "border-green-200 bg-green-50 text-green-800" : "border-neutral-200 bg-neutral-50 text-neutral-600"}`} title={`${activeSmtpAccountCount} active SMTP account${activeSmtpAccountCount === 1 ? "" : "s"}; view hourly limits`}>
          <Zap size={10} />SMTP: {activeSmtpAccountCount > 0 ? `${activeSmtpAccountCount} active` : smtpAccounts.length > 0 ? "No active account" : "Not configured"}
        </button>
      </section>

      {!hideMessageChrome && showThrottleDetails && <section id="smtp-throttle-details" aria-label="Active SMTP provider throttle limits" className="message-card rounded-2xl border border-neutral-200 bg-white px-5 shadow-sm lg:max-h-[22dvh] lg:shrink-0 lg:overflow-y-auto">
        <h3 className="py-4 text-sm font-semibold">SMTP hourly limits and dispatch status</h3>
        {providerThrottles.length === 0 ? <p className="border-t border-neutral-100 py-4 text-sm text-neutral-500">No active SMTP providers.</p> : <div className="divide-y divide-neutral-100">
          {providerThrottles.map((provider) => {
            const paused = provider.pause_reason !== "account_quarantined" &&
              provider.paused_until && new Date(provider.paused_until) > new Date();
            const lastAdjustment = provider.last_adjustment === "quarantined" ? "held" : provider.last_adjustment;
            const waitingCount = queue
              .filter((item) => item.smtp_config_id === provider.id && ["queued", "sending"].includes(item.status.toLowerCase()))
              .reduce((total, item) => total + Math.max(0, item.recipients.length - item.total_sent - item.total_failed), 0);
            const pauseMessage = provider.pause_reason === "hourly_limit"
              ? `Hourly limit reached (${provider.hourly_attempts}/${provider.hourly_limit}). Throttled to protect your SMTP — automatically resuming in ${countdownText(provider.paused_until, clockNow)}.`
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
                <span>Health {Math.round(provider.health_score)}% · {lastAdjustment.replace("_", " ")}</span>
                <span className={paused ? "font-medium text-amber-700" : lastAdjustment === "throttled_down" ? "font-medium text-red-700" : "font-medium text-green-700"}>{paused ? `Paused until ${new Date(provider.paused_until!).toLocaleTimeString()}` : lastAdjustment === "throttled_down" ? "Needs attention" : "Ready"}</span>
              </div>
              {paused && pauseMessage && <p role="status" className="w-full rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">{pauseMessage}</p>}
            </article>;
          })}
        </div>}
      </section>}

      {!hideMessageChrome && smtpSchemaWarning && <p role="status" className="shrink-0 rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 shadow-sm">
        SMTP accounts loaded with a conservative warm-up baseline because the database migration is pending. Apply the adaptive SMTP migration to enable saved baseline limits.
      </p>}
      {!hideMessageChrome && feedback && !modalOpen && <p role={feedback.success ? "status" : "alert"} className={`shrink-0 rounded-xl border p-4 text-sm shadow-sm ${feedback.success ? "border-green-300 bg-green-50 text-green-800" : "border-red-300 bg-red-50 text-red-700"}`}>{feedback.message}</p>}
      {!hideMessageChrome && <nav aria-label="Message views" className="message-card hidden min-w-0 flex-wrap gap-1 rounded-lg border border-neutral-200 bg-white p-1.5 lg:flex lg:shrink-0">
        {topSections.map(({ id, label, icon, count }) => <button
            key={id}
            type="button"
            onClick={() => selectMessageSection(id)}
            aria-current={section === id ? "page" : undefined}
            className={`message-section-tab flex min-h-11 min-w-0 items-center justify-center gap-1 rounded-md px-1 py-2 text-[9px] font-medium leading-tight transition-colors sm:shrink-0 sm:justify-start sm:gap-2 sm:px-3 sm:text-[11px] sm:leading-normal ${section === id ? "is-active bg-primary-50 text-primary-700" : "text-neutral-500 hover:bg-neutral-50 hover:text-neutral-800"}`}
          >
            <span className="shrink-0">{icon}</span><span className="min-w-0 flex-1 text-center sm:flex-none sm:truncate sm:text-left">{label}</span>
            {typeof count === "number" && <span className="shrink-0 rounded-full bg-neutral-100 px-1 py-0.5 text-[9px] text-neutral-500 sm:px-1.5">{count.toLocaleString()}</span>}
          </button>)}
      </nav>}
      {section === "replyInbox" && !selectedThreadId && <section className="message-card flex h-[calc(100dvh-16rem)] min-h-[320px] min-w-0 flex-col overflow-hidden rounded-lg border border-neutral-200 bg-white lg:h-full lg:min-h-0 lg:flex-1">
        <header className="sticky top-0 z-10 shrink-0 border-b border-neutral-200 bg-white p-2">
          <h2 className="sr-only">Reply Inbox</h2>
          <div className="flex min-w-0 items-center gap-1.5">
            {imapConfigured && <button type="button" onClick={() => void syncRepliesNow()} disabled={syncingReplies} className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-lg border border-neutral-200 px-2 text-[11px] font-medium disabled:opacity-50">
              {syncingReplies ? <Loader2 className="animate-spin" size={13} /> : <RefreshCw size={13} />}<span>Sync inbox</span>
            </button>}
            <label className="relative min-w-0 flex-1">
              <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-neutral-400" />
              <input value={threadSearch} onChange={(event) => { setThreadSearch(event.target.value); setReplyInboxPageIndex(0); }} aria-label="Search Reply Inbox" placeholder="Search sender or campaign" className="min-h-11 w-full min-w-0 rounded-lg border border-neutral-200 py-2 pl-8 pr-2 text-xs" />
            </label>
            <button type="button" onClick={() => setShowReplyInboxFilters((show) => !show)} aria-expanded={showReplyInboxFilters} className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-lg border border-neutral-200 px-2 text-[11px] font-medium text-neutral-700 lg:hidden">
              <Filter size={13} />Filters
            </button>
          </div>
          <div className={`mt-2 flex-wrap items-center justify-between gap-1.5 ${showReplyInboxFilters ? "flex" : "hidden lg:flex"}`}>
            <label className="inline-flex min-h-11 items-center gap-2 rounded-lg px-1 text-[11px] text-neutral-600">
              <input type="checkbox" checked={allVisibleUnreadRepliesSelected} disabled={visibleUnreadReplyThreadIds.length === 0} onChange={(event) => setSelectedReplyThreadIds((current) => {
                const next = new Set(current);
                visibleUnreadReplyThreadIds.forEach((threadId) => event.target.checked ? next.add(threadId) : next.delete(threadId));
                return next;
              })} />
              Select unread ({visibleUnreadReplyThreadIds.length})
            </label>
            <button type="button" onClick={() => void markSelectedRepliesRead()} disabled={selectedReplyThreadIds.size === 0} className="inline-flex min-h-11 items-center rounded-lg border border-neutral-200 px-2 text-[10px] font-medium text-neutral-700 disabled:cursor-not-allowed disabled:opacity-50">
              Mark Selected as Read ({selectedReplyThreadIds.size})
            </button>
            <button type="button" onClick={() => void markAllRepliesRead()} disabled={unreadReplyTotal === 0} className="inline-flex min-h-11 items-center rounded-lg border border-neutral-200 px-2 text-[10px] font-medium text-neutral-700 disabled:cursor-not-allowed disabled:opacity-50">
              Mark All as Read
            </button>
          </div>
        </header>
        {mailboxNotice && <p role={mailboxNotice.success ? "status" : "alert"} className={`mx-4 mt-4 rounded-lg border p-3 text-sm sm:mx-5 ${mailboxNotice.success ? "border-green-200 bg-green-50 text-green-800" : "border-amber-300 bg-amber-50 text-amber-900"}`}>{mailboxNotice.message}</p>}
        {activeAccountsWithoutReplyCollection.length > 0 && <p role="status" className="mx-4 mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 sm:mx-5">
          Reply collection is not configured for {activeAccountsWithoutReplyCollection.map((account) => account.from_email).join(", ")}. Open SMTPs → the account to save or update IMAP settings (recommended for automatic reply fetching); optionally generate a webhook token if your provider can POST incoming messages.
        </p>}
        {loading ? <div className="min-h-0 flex-1"><NetvantagePreloader statusText="Loading Reply Inbox..." /></div>
          : replyInboxThreads.length === 0 ? <p className="flex min-h-0 flex-1 items-center justify-center p-8 text-center text-sm text-neutral-500">{campaignThreads.some((thread) => (campaignReplyCounts[thread.id] ?? 0) > 0) ? "No replies match this search." : "Incoming campaign replies will appear here."}</p>
            : <div ref={replyInboxListRef} className="min-h-0 flex-1 divide-y divide-neutral-100 overflow-y-auto overscroll-y-contain">
              {visibleReplyInboxThreads.map((thread) => {
                const replyCount = campaignReplyCounts[thread.id] ?? 0;
                const unreadCount = unreadReplyCounts[thread.id] ?? 0;
                const campaignName = messages.find((message) => message.id === thread.message_id)?.subject ?? thread.subject ?? "Campaign";
                const senderName = displayNameForEmail(thread.recipient_email);
                const preview = cleanReplyInboxPreview(
                  latestReplySnippets[thread.id] ?? plainTextFromHtml(thread.body),
                  senderName,
                  thread.recipient_email,
                ) || "No message preview available.";
                const directionLabel = latestReplyDirections[thread.id] === "outbound" ? "You sent" : "Recipient replied";
                return <article key={thread.id} className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-1 border-b border-neutral-100 px-2 py-1.5 sm:gap-2 sm:px-3">
                  {unreadCount > 0 && <input
                    type="checkbox"
                    aria-label={`Select unread replies from ${thread.recipient_email}`}
                    checked={selectedReplyThreadIds.has(thread.id)}
                    onChange={(event) => setSelectedReplyThreadIds((current) => {
                      const next = new Set(current);
                      if (event.target.checked) next.add(thread.id);
                      else next.delete(thread.id);
                      return next;
                    })}
                  />}
                  <button type="button" onClick={() => {
                    setConversationView("threads");
                    setSelectedCampaignId(null);
                    selectThread(thread.id);
                  }} aria-label={`Open ${replyCount} ${replyCount === 1 ? "reply" : "replies"} from ${thread.recipient_email} for ${campaignName}`} className="flex min-h-11 min-w-0 flex-1 items-start gap-2 rounded-lg p-1.5 text-left transition-colors hover:bg-neutral-50 sm:gap-3 sm:p-2">
                    <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary-100 text-[10px] font-semibold text-primary-800">{initialsForEmail(thread.recipient_email)}</span>
                    <span className="min-w-0 flex-1">
                      <span className="flex min-w-0 items-start justify-between gap-2">
                        <span className="min-w-0">
                          <span className="block truncate text-xs font-semibold text-neutral-800">{senderName}</span>
                          <span className="block truncate font-mono text-[10px] text-neutral-500">{thread.recipient_email}</span>
                        </span>
                        <span className="flex shrink-0 flex-col items-end gap-0.5 pt-0.5">
                          {unreadCount > 0 && <ReplyCountBadge count={unreadCount} />}
                          <span className="whitespace-nowrap text-[9px] text-neutral-500">{replyCount} {replyCount === 1 ? "reply" : "replies"}</span>
                          <time className="whitespace-nowrap text-[9px] text-neutral-400">{new Date(thread.last_activity_at).toLocaleDateString()}</time>
                        </span>
                      </span>
                      <span className="mt-1 inline-flex max-w-full items-center rounded-full bg-primary-50 px-1.5 py-0.5 text-[9px] font-medium text-primary-700"><span className="truncate">Campaign: {campaignName}</span></span>
                      <span className="mt-1 block line-clamp-2 break-words text-[11px] leading-snug text-neutral-600 [overflow-wrap:anywhere]">{preview}</span>
                      <span className="mt-1 block text-[9px] font-medium text-neutral-500">{directionLabel}</span>
                    </span>
                  </button>
                </article>;
              })}
            </div>}
        {!loading && <ListPagination pageIndex={replyInboxPage.pageIndex} totalItems={replyInboxThreads.length} onPageChange={setReplyInboxPageIndex} label="Reply Inbox" />}
      </section>}
      <div className={`min-w-0 ${isMobileConversationFocus ? "h-full min-h-0" : ""} ${useDesktopConversationSplit
        ? isConversationThreadView
          ? "lg:grid lg:h-full lg:min-h-0 lg:flex-1 lg:grid-cols-[minmax(250px,0.8fr)_minmax(290px,1fr)_minmax(380px,1.35fr)] lg:items-stretch lg:gap-3 lg:overflow-hidden"
          : "lg:grid lg:h-full lg:min-h-0 lg:flex-1 lg:grid-cols-[minmax(300px,340px)_minmax(0,1fr)] lg:items-stretch lg:gap-3 lg:overflow-hidden"
        : ""}`}>
        {isSelectedReplyInboxThread && <aside className="message-card hidden min-h-0 flex-col overflow-hidden rounded-lg border border-neutral-200 bg-white lg:flex lg:h-full">
          <header className="shrink-0 space-y-2 border-b border-neutral-200 p-3">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0"><h2 className="text-xs font-semibold">Reply Inbox</h2><p className="text-[10px] text-neutral-500">{replyInboxThreads.length} conversation{replyInboxThreads.length === 1 ? "" : "s"}</p></div>
              <button type="button" onClick={() => void markAllRepliesRead()} disabled={unreadReplyTotal === 0} className="shrink-0 rounded border border-neutral-200 px-2 py-1.5 text-[10px] font-medium text-neutral-700 disabled:opacity-50">Mark all read</button>
            </div>
            <label className="relative block">
              <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-neutral-400" />
              <input value={threadSearch} onChange={(event) => { setThreadSearch(event.target.value); setReplyInboxPageIndex(0); }} aria-label="Search Reply Inbox" placeholder="Search sender or campaign" className="w-full rounded-md border border-neutral-200 py-2 pl-8 pr-2 text-[10px]" />
            </label>
            <div className="flex items-center justify-between gap-2">
              <label className="inline-flex items-center gap-1.5 text-[10px] text-neutral-600">
                <input type="checkbox" checked={allVisibleUnreadRepliesSelected} disabled={visibleUnreadReplyThreadIds.length === 0} onChange={(event) => setSelectedReplyThreadIds((current) => {
                  const next = new Set(current);
                  visibleUnreadReplyThreadIds.forEach((threadId) => event.target.checked ? next.add(threadId) : next.delete(threadId));
                  return next;
                })} />
                Select unread
              </label>
              <button type="button" onClick={() => void markSelectedRepliesRead()} disabled={selectedReplyThreadIds.size === 0} className="rounded border border-neutral-200 px-2 py-1 text-[10px] text-neutral-700 disabled:opacity-50">Mark selected read</button>
            </div>
          </header>
          <div ref={replyInboxListRef} className="min-h-0 flex-1 divide-y divide-neutral-100 overflow-y-auto">
            {visibleReplyInboxThreads.map((thread) => {
              const replyCount = campaignReplyCounts[thread.id] ?? 0;
              const unreadCount = unreadReplyCounts[thread.id] ?? 0;
              const campaignName = messages.find((message) => message.id === thread.message_id)?.subject ?? thread.subject ?? "Campaign";
              const senderName = displayNameForEmail(thread.recipient_email);
              const snippet = cleanReplyInboxPreview(
                latestReplySnippets[thread.id] ?? plainTextFromHtml(thread.body),
                senderName,
                thread.recipient_email,
              ) || "No message preview available.";
              const directionLabel = latestReplyDirections[thread.id] === "outbound" ? "You sent" : "Recipient replied";
              return <article key={thread.id} className="flex min-w-0 items-start gap-2 border-b border-neutral-100 p-2">
                {unreadCount > 0 && <input type="checkbox" aria-label={`Select unread replies from ${thread.recipient_email}`} checked={selectedReplyThreadIds.has(thread.id)} onChange={(event) => setSelectedReplyThreadIds((current) => {
                  const next = new Set(current);
                  if (event.target.checked) next.add(thread.id);
                  else next.delete(thread.id);
                  return next;
                })} />}
                <button type="button" onClick={() => selectThread(thread.id)} aria-current={thread.id === selectedThreadId ? "true" : undefined} className={`flex min-h-11 min-w-0 flex-1 items-start gap-2 rounded-md border-l-2 p-2 text-left hover:bg-neutral-50 ${thread.id === selectedThreadId ? "border-l-primary-500 bg-primary-50" : "border-l-transparent"}`}>
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary-100 text-[10px] font-semibold text-primary-800">{initialsForEmail(thread.recipient_email)}</span>
                  <span className="min-w-0 flex-1">
                    <span className="flex min-w-0 items-start justify-between gap-2">
                      <span className="min-w-0">
                        <span className="block truncate text-[10px] font-semibold">{senderName}</span>
                        <span className="block truncate font-mono text-[9px] text-neutral-500">{thread.recipient_email}</span>
                      </span>
                      <span className="flex shrink-0 flex-col items-end gap-0.5">
                        {unreadCount > 0 && <ReplyCountBadge count={unreadCount} />}
                        <span className="whitespace-nowrap text-[9px] text-neutral-500">{replyCount} {replyCount === 1 ? "reply" : "replies"}</span>
                        <time className="whitespace-nowrap text-[9px] text-neutral-400">{new Date(thread.last_activity_at).toLocaleDateString()}</time>
                      </span>
                    </span>
                    <span className="mt-1 inline-flex max-w-full items-center rounded-full bg-primary-50 px-1.5 py-0.5 text-[9px] text-primary-700"><span className="truncate">Campaign: {campaignName}</span></span>
                    <span className="mt-1 block line-clamp-2 break-words text-[9px] leading-snug text-neutral-600 [overflow-wrap:anywhere]">{snippet}</span>
                    <span className="mt-1 block text-[9px] font-medium text-neutral-500">{directionLabel}</span>
                  </span>
                </button>
              </article>;
            })}
          </div>
          <ListPagination pageIndex={replyInboxPage.pageIndex} totalItems={replyInboxThreads.length} onPageChange={setReplyInboxPageIndex} label="Reply Inbox" />
        </aside>}
        <section className={isConversationThreadView
          ? `${isMobileThreadFocus ? "grid h-full min-h-0 min-w-0 grid-rows-[minmax(0,1fr)] items-stretch gap-2" : "grid min-w-0 items-stretch gap-2"} lg:contents`
          : isSelectedReplyInboxThread || isMobileMailboxMessageFocus ? "h-full min-h-0 min-w-0" : "min-w-0 space-y-6"}>
          {section === "conversations" && conversationView === "threads" && <aside className={`message-card ${selectedThreadId || (isMobileViewport && selectedCampaignId) ? "hidden lg:flex" : "flex"} h-[calc(100dvh-16rem)] min-h-[320px] min-w-0 flex-col overflow-hidden rounded-lg border border-neutral-200 bg-white lg:h-full lg:min-h-0`}>
            <header className="shrink-0 border-b border-neutral-200 p-3">
              <div className="flex items-center gap-2">
                <h2 className="text-xs font-semibold">Campaigns ({campaigns.length.toLocaleString()})</h2>
              </div>
              <div className="mt-2 flex gap-1">
                <label className="relative min-w-0 flex-1">
                  <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-neutral-400" />
                  <input value={campaignSearch} onChange={(event) => { setCampaignSearch(event.target.value); setCampaignPageIndex(0); }} aria-label="Search campaigns" placeholder="Search campaigns..." className="w-full rounded-md border border-neutral-200 py-2 pl-8 pr-2 text-[10px]" />
                </label>
                <button type="button" onClick={() => { setCampaignSearch(""); setCampaignStatusFilter("all"); setCampaignPageIndex(0); }} aria-label="Reset campaign filters" title="Reset filters" className="rounded-md border border-neutral-200 px-2 text-neutral-500 hover:bg-neutral-50"><Filter size={13} /></button>
              </div>
              <div className="mt-2 hidden grid-cols-2 gap-1 rounded-md bg-neutral-100 p-0.5 lg:grid">
                {([
                  ["all", "All Campaigns"],
                  ["outbound", "Outbound"],
                  ["active", "Active"],
                  ["draft", "Draft"],
                ] as const).map(([filter, label]) => <button key={filter} type="button" onClick={() => { setCampaignStatusFilter(filter); setCampaignPageIndex(0); }} aria-pressed={campaignStatusFilter === filter} className={`min-h-10 rounded px-2 py-1.5 text-[9px] ${campaignStatusFilter === filter ? "bg-white font-medium text-neutral-800 shadow-sm" : "text-neutral-500"}`}>{label}</button>)}
              </div>
                <button
                  type="button"
                  onClick={() => { setConversationView("mailbox"); setSelectedThreadId(null); setSelectedCampaignId(null); }}
                  aria-label="Open Main IMAP Inbox"
                  title="Main IMAP Inbox"
                  className={`mt-2 hidden w-full items-center justify-between gap-2 rounded-md border px-2.5 py-2 text-left transition lg:flex ${
                    imapConfigured
                      ? "border-primary-300 bg-primary-50 text-primary-900 hover:bg-primary-100"
                      : "border-neutral-200 bg-neutral-50 text-neutral-800 hover:bg-neutral-100"
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <Inbox size={16} className="shrink-0" />
                    <span className="min-w-0">
                      <span className="block text-[11px] font-semibold">Main IMAP Inbox</span>
                      <span className="block truncate text-[9px] font-normal opacity-75">
                        {imapConfigured ? "Open synced mailbox" : "IMAP not configured"}
                      </span>
                    </span>
                  </span>
                  {imapConfigured && <span className="shrink-0 rounded-full bg-green-100 px-1.5 py-0.5 text-[8px] font-semibold text-green-800">IMAP</span>}
                </button>
                <p className="mt-2 hidden border-t border-neutral-100 pt-2 text-[10px] leading-4 text-neutral-500 lg:block">{campaignThreads.reduce((total, thread) => total + (campaignReplyCounts[thread.id] ?? 0), 0).toLocaleString()} replies routed to Reply Inbox</p>
            </header>
            <div ref={campaignsListRef} className="min-h-0 flex-1 divide-y divide-neutral-100 overflow-y-auto">
              {visibleCampaigns.length === 0 ? <p className="p-4 text-[10px] text-neutral-500">{campaigns.length ? "No campaigns match these filters." : "Campaigns will appear here after messages are queued."}</p>
                  : visibleCampaignPage.map((campaign) => {
                    const campaignThreadsForSummary = campaignThreads.filter((thread) => thread.campaign_queue_id === campaign.id);
                    const campaignMessage = messages.find((message) => message.id === campaign.message_id);
                    const replies = campaignThreadsForSummary.reduce((total, thread) => total + (campaignReplyCounts[thread.id] ?? 0), 0);
                    const title = campaignMessage?.subject ?? campaignThreadsForSummary[0]?.subject ?? "Untitled campaign";
                    const latestActivity = campaignThreadsForSummary[0]?.last_activity_at ?? campaign.updated_at;
                    const active = ["queued", "sending", "processing"].includes(campaign.status.toLowerCase());
                    return <article key={campaign.id} className={`border-l-2 p-4 transition-colors ${campaign.id === selectedCampaignId ? "border-l-primary-500 bg-primary-50" : "border-l-transparent hover:bg-neutral-50"}`}>
                      <button type="button" onClick={() => { suppressDesktopThreadAutoSelectRef.current = false; setSelectedCampaignId(campaign.id); setThreadSearch(""); setCampaignThreadsPageIndex(0); }} aria-current={campaign.id === selectedCampaignId ? "true" : undefined} className="block w-full min-w-0 text-left">
                        <span className="flex items-start justify-between gap-2"><span className="min-w-0 flex-1 truncate text-xs font-semibold">{title}</span><span className={`shrink-0 rounded-full px-2 py-0.5 text-[9px] font-medium ${active ? "bg-green-50 text-green-700" : campaign.status === "failed" ? "bg-red-50 text-red-700" : "bg-neutral-100 text-neutral-500"}`}>{active ? "Active" : campaign.status}</span></span>
                        <span className="mt-1 block truncate text-[10px] text-neutral-500">{campaign.total_sent.toLocaleString()} sent · {replies.toLocaleString()} replies · {campaign.total_failed.toLocaleString()} failed</span>
                        <span className="mt-1 block text-right text-[10px] text-neutral-400">Latest: {new Date(latestActivity).toLocaleString()}</span>
                      </button>
                      {campaignStatusFilter === "draft" ? <div className="mt-2 flex flex-wrap gap-1">
                        <button type="button" onClick={() => openCampaignComposer(campaign)} className="inline-flex items-center gap-1 rounded border border-primary-200 px-2 py-1 text-[9px] font-medium text-primary-700 hover:bg-primary-50"><Edit2 size={11} />Edit</button>
                        <button type="button" onClick={() => setDeleteConfirmCampaignId(campaign.id)} disabled={busy} className="inline-flex items-center gap-1 rounded border border-red-200 px-2 py-1 text-[9px] font-medium text-red-700 hover:bg-red-50 disabled:opacity-50"><Trash2 size={11} />Delete</button>
                      </div> : campaignStatusFilter === "outbound" && campaign.total_sent > 0 && <div className="mt-2 flex flex-wrap gap-1">
                        <button type="button" onClick={() => openCampaignComposer(campaign, true)} className="inline-flex items-center gap-1 rounded border border-neutral-200 px-2 py-1 text-[9px] font-medium text-neutral-700 hover:border-primary-300"><RefreshCw size={11} />Resend Outbound</button>
                        <button type="button" onClick={() => void openReminder(campaign)} disabled={busy || loadingReminderId === campaign.id} className="inline-flex items-center gap-1 rounded border border-primary-200 px-2 py-1 text-[9px] font-medium text-primary-700 hover:bg-primary-50 disabled:opacity-50">{loadingReminderId === campaign.id ? <Loader2 size={11} className="animate-spin" /> : <Send size={11} />}Send Reminder</button>
                      </div>}
                      {campaignStatusFilter === "draft" && deleteConfirmCampaignId === campaign.id && <div className="mt-2 rounded border border-red-200 bg-red-50 p-2">
                        <p className="text-[9px] font-medium text-red-800">Delete this saved draft?</p>
                        <div className="mt-1.5 flex gap-1.5">
                          <button type="button" onClick={() => setDeleteConfirmCampaignId(null)} disabled={busy} className="rounded border border-neutral-200 bg-white px-2 py-1 text-[9px] text-neutral-600 disabled:opacity-50">Cancel</button>
                          <button type="button" onClick={() => void deleteCampaignDraft(campaign)} disabled={busy} className="rounded bg-red-600 px-2 py-1 text-[9px] font-medium text-white disabled:opacity-50">{busy ? "Deleting..." : "Confirm delete"}</button>
                        </div>
                      </div>}
                    </article>;
                  })}
            </div>
            <ListPagination pageIndex={campaignPage.pageIndex} totalItems={visibleCampaigns.length} onPageChange={setCampaignPageIndex} label="Campaigns" />
          </aside>}
          {section === "conversations" && conversationView === "threads" && <section className={`message-card ${selectedThreadId || (isMobileViewport && !selectedCampaignId) ? "hidden lg:flex" : "flex"} h-[calc(100dvh-16rem)] min-h-[320px] min-w-0 flex-col overflow-hidden rounded-lg border border-neutral-200 bg-white lg:h-full lg:min-h-0`}>
            <header className="shrink-0 border-b border-neutral-200 p-3">
              <div className="flex items-center gap-2">
                {isMobileViewport && selectedCampaign && <button type="button" onClick={() => { setSelectedCampaignId(null); setSelectedThreadId(null); }} aria-label="Back to campaigns" className="shrink-0 rounded border border-neutral-200 p-1.5"><ArrowLeft size={13} /></button>}
                <h2 className="truncate text-xs font-semibold">{selectedCampaign ? `${messages.find((message) => message.id === selectedCampaign.message_id)?.subject ?? "Campaign"} — Campaign Threads (${new Set(selectedCampaignThreads.map((thread) => thread.recipient_email.toLowerCase())).size} Contacts)` : "Campaign Threads"}</h2>
              </div>
              <p className="mt-1 truncate text-[9px] text-neutral-500">{selectedCampaign ? `${selectedCampaign.status} · ${campaignReplyCount.toLocaleString()} Replies · ${selectedCampaign.total_sent.toLocaleString()} Sent` : "Select a campaign to view its contacts."}</p>
              {selectedCampaign && <div className="mt-2 flex flex-wrap gap-1.5">
                {selectedCampaign.status.toLowerCase() === "draft"
                  ? <button type="button" onClick={() => openCampaignComposer(selectedCampaign)} className="rounded border border-primary-200 px-2 py-1 text-[9px] font-medium text-primary-700 hover:bg-primary-50"><Edit2 size={11} className="mr-1 inline" />Edit draft</button>
                  : <button type="button" onClick={() => openCampaignComposer(selectedCampaign, true)} className="rounded border border-neutral-200 px-2 py-1 text-[9px] font-medium text-neutral-700 hover:border-primary-300"><RefreshCw size={11} className="mr-1 inline" />Resend Outbound</button>}
                {selectedCampaign.total_sent > 0 && <button type="button" onClick={() => void openReminder(selectedCampaign)} disabled={busy || loadingReminderId === selectedCampaign.id} className="rounded border border-neutral-200 px-2 py-1 text-[9px] font-medium text-neutral-700 hover:border-primary-300 disabled:opacity-50"><Send size={11} className="mr-1 inline" />Send Reminder</button>}
              </div>}
              <label className="relative mt-2 block">
                <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-neutral-400" />
                <input value={threadSearch} onChange={(event) => { setThreadSearch(event.target.value); setCampaignThreadsPageIndex(0); }} aria-label="Search campaign contacts" placeholder={`Search contacts${selectedCampaign ? ` in ${messages.find((message) => message.id === selectedCampaign.message_id)?.subject ?? "campaign"}` : ""}...`} className="w-full rounded-md border border-neutral-200 py-2 pl-8 pr-2 text-[10px]" />
              </label>
            </header>
            <div ref={campaignThreadsListRef} className="min-h-0 flex-1 divide-y divide-neutral-100 overflow-y-auto">
              {!selectedCampaign ? <p className="p-4 text-[10px] text-neutral-500">Choose a campaign to view contacts.</p>
                  : visibleCampaignThreads.length === 0 ? <p className="p-4 text-[10px] text-neutral-500">{selectedCampaignThreads.length ? "No contacts match this search." : "This campaign has no recipient conversations yet."}</p>
                    : visibleCampaignThreadPage.map((thread) => {
                      const email = thread.recipient_email.toLowerCase();
                      const domain = contactProfiles[email]?.domain ?? emailDomain(thread.recipient_email);
                      const company = companyForDomain(domain);
                      const replies = campaignReplyCounts[thread.id] ?? 0;
                      const unreadCount = unreadReplyCounts[thread.id] ?? 0;
                      const rawPreview = latestReplySnippets[thread.id] ?? plainTextFromHtml(thread.body);
                      const preview = campaignStatusFilter === "outbound" ? rawPreview : cleanReplyInboxPreview(
                        rawPreview,
                        displayNameForEmail(thread.recipient_email),
                        thread.recipient_email,
                      );
                      const campaignName = messages.find((message) => message.id === selectedCampaign?.message_id)?.subject ?? "Campaign";
                      return <button key={thread.id} type="button" onClick={() => selectThread(thread.id)} aria-current={thread.id === selectedThreadId ? "true" : undefined} className={`flex w-full items-start gap-2 border-l-2 p-2.5 text-left transition-colors ${thread.id === selectedThreadId ? "border-l-primary-500 bg-primary-50" : "border-l-transparent hover:bg-neutral-50"}`}>
                        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary-100 text-[10px] font-semibold text-primary-800">{initialsForEmail(thread.recipient_email)}</span>
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center justify-between gap-2"><span className="truncate text-[10px] font-semibold">{displayNameForEmail(thread.recipient_email)}</span><time className="shrink-0 text-[9px] text-neutral-400">{new Date(thread.last_activity_at).toLocaleDateString()}</time></span>
                          <span className="mt-0.5 block truncate font-mono text-[9px] text-neutral-500">{thread.recipient_email}</span>
                          <span className="mt-1 block truncate text-[9px] text-neutral-600">{preview || (company ? `${company} · ${domain}` : domain)}</span>
                          <span className="mt-1 flex min-w-0 items-center justify-between gap-2">
                            <span className="min-w-0 truncate rounded-full bg-primary-50 px-1.5 py-0.5 text-[9px] text-primary-700">{campaignName}</span>
                            <span className="flex shrink-0 items-center gap-1"><ReplyCountBadge count={unreadCount} /><span className={`rounded-full px-1.5 py-0.5 text-[9px] ${replies ? "bg-green-50 text-green-700" : "bg-neutral-100 text-neutral-500"}`}>{replies ? `${replies} replies` : "No reply"}</span></span>
                          </span>
                        </span>
                      </button>;
                    })}
            </div>
            <ListPagination pageIndex={campaignThreadsPage.pageIndex} totalItems={visibleCampaignThreads.length} onPageChange={setCampaignThreadsPageIndex} label="Campaign conversations" />
          </section>}
          {(section === "templates" || section === "saved") && editorOpen && (
          <div className="message-card rounded-2xl border border-neutral-200 bg-white p-6 shadow-sm">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3"><h2 className="flex items-center gap-2 font-semibold"><FileText size={17} />{editing ? `Edit ${contentKind === "snippet" ? "saved content" : "template"}` : `New ${contentKind === "snippet" ? "saved content" : "template"}`}</h2>{contentKind === "template" && <div className="inline-flex rounded-lg bg-neutral-100 p-1" role="group" aria-label="Message format">
              <button onClick={() => { setFormat("text"); setHtmlStyleId(null); setHtmlSourceText(""); setHtmlPreviewMode("code"); }} aria-pressed={format === "text"} className={`rounded-md px-3 py-1.5 text-xs font-medium ${format === "text" ? "bg-white text-primary-700 shadow-sm" : "text-neutral-500"}`}>Plain text</button>
              <button onClick={() => { setFormat("html"); setHtmlPreviewMode("code"); }} aria-pressed={format === "html"} className={`rounded-md px-3 py-1.5 text-xs font-medium ${format === "html" ? "bg-white text-primary-700 shadow-sm" : "text-neutral-500"}`}>HTML</button>
            </div>}{editing && <button onClick={cancelEdit} title="Cancel editing" aria-label="Cancel editing"><X size={17} /></button>}</div>
            <div className="space-y-3">
              <label className="block text-sm font-medium">{contentKind === "snippet" ? "Content name" : "Message subject"}<input value={subject} onChange={(event) => setSubject(event.target.value)} className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2.5 text-sm" /></label>
              <label className="block text-sm font-medium">Category<input value={category} onChange={(event) => setCategory(event.target.value)} placeholder="e.g. Follow-up, Introduction, Product update" className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2.5 text-sm" /></label>
              <label className="block text-sm font-medium">Tags<input value={tagInput} onChange={(event) => setTagInput(event.target.value)} placeholder="Comma-separated tags" className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2.5 text-sm" /></label>
              {contentKind === "template" && format === "html" ? (
                <div className="space-y-3">
                  <section className="space-y-2 rounded-xl border border-primary-100 bg-primary-50 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div><h3 className="text-sm font-semibold">Modern HTML generator</h3><p className="mt-1 text-xs text-neutral-600">Paste plain text once, then explore ten email-safe designs.</p></div>
                      <button type="button" onClick={() => openHtmlSamples(htmlGeneratorSource)} disabled={!htmlGeneratorSource.trim()} className="inline-flex items-center gap-2 rounded-lg bg-primary-600 px-3 py-2 text-xs font-semibold text-white disabled:opacity-50"><Sparkles size={14} />Generate HTML</button>
                    </div>
                    <label className="block text-xs font-medium text-neutral-700">Plain-text message
                      <textarea value={htmlGeneratorSource} onChange={(event) => setHtmlGeneratorSource(event.target.value)} rows={4} placeholder="Write or paste the message content to place into each HTML design." className="mt-1.5 w-full resize-y rounded-lg border border-neutral-200 bg-white px-3 py-2.5 text-sm" />
                    </label>
                    <section className="grid gap-3 rounded-lg border border-neutral-200 bg-white p-3 sm:grid-cols-2">
                      <div className="space-y-2">
                        <h4 className="text-xs font-semibold text-neutral-700">Custom logo / image (optional)</h4>
                        <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-neutral-200 px-3 py-2 text-xs font-medium text-neutral-700 hover:border-primary-300">
                          {htmlLogoUploading ? <Loader2 className="animate-spin" size={14} /> : <Upload size={14} />}
                          {htmlLogoUploading ? "Uploading..." : "Upload logo"}
                          <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="sr-only" disabled={htmlLogoUploading} onChange={(event) => {
                            void uploadHtmlLogo(event.currentTarget.files?.[0] ?? null);
                            event.currentTarget.value = "";
                          }} />
                        </label>
                        <label className="block text-xs font-medium text-neutral-600">Or use an HTTPS image URL
                          <input type="url" inputMode="url" value={htmlLogoUrl} onChange={(event) => { setHtmlLogoUrl(event.target.value); setHtmlLogoUploadError(null); }} placeholder="https://example.com/logo.png" className="mt-1 w-full rounded-lg border border-neutral-200 px-3 py-2 text-xs" />
                        </label>
                        {previewLogoUrl?.startsWith("https://") && <div className="flex items-center gap-2"><img src={previewLogoUrl} alt="Custom email logo preview" className="max-h-10 max-w-36 object-contain" /><button type="button" onClick={() => setHtmlLogoUrl("")} className="text-xs text-neutral-500 underline">Remove</button></div>}
                        {htmlLogoUploadError && <p role="alert" className="text-xs text-red-700">{htmlLogoUploadError}</p>}
                        <p className="text-[11px] text-neutral-500">No custom image means no logo or brand mark is added.</p>
                      </div>
                      <div className="space-y-2">
                        <h4 className="text-xs font-semibold text-neutral-700">Social links (optional)</h4>
                        <div className="grid gap-2 sm:grid-cols-2">
                          {HTML_SOCIAL_PLATFORMS.map((platform) => (
                            <label key={platform.id} className="block text-[11px] font-medium text-neutral-600">{platform.label}
                              <input type="url" inputMode="url" value={htmlSocialLinks[platform.id] ?? ""} onChange={(event) => setHtmlSocialLinks((current) => ({ ...current, [platform.id]: event.target.value }))} placeholder={`https://${platform.hosts[0]}/...`} className="mt-1 w-full rounded-lg border border-neutral-200 px-2.5 py-2 text-xs" />
                            </label>
                          ))}
                        </div>
                        <p className="text-[11px] text-neutral-500">Only provided, valid platform links become clickable email-safe icons.</p>
                      </div>
                    </section>
                    <section className="grid gap-3 rounded-lg border border-neutral-200 bg-white p-3 sm:grid-cols-2">
                      <label className="block text-xs font-medium text-neutral-700">Signature block (optional)
                        <textarea value={htmlSignatureText} onChange={(event) => setHtmlSignatureText(event.target.value)} rows={4} maxLength={2000} placeholder={"Best regards,\nYour name\nRole / company"} className="mt-1.5 w-full resize-y rounded-lg border border-neutral-200 px-3 py-2.5 text-sm" />
                      </label>
                      <div className="space-y-2">
                        <label className="flex items-center gap-2 text-xs font-semibold text-neutral-700">
                          <input type="checkbox" checked={htmlFooterLinkEnabled} onChange={(event) => setHtmlFooterLinkEnabled(event.target.checked)} />
                          Include an optional footer link
                        </label>
                        {htmlFooterLinkEnabled && <>
                          <label className="block text-xs font-medium text-neutral-600">Link label
                            <select value={htmlFooterLinkLabel} onChange={(event) => setHtmlFooterLinkLabel(event.target.value)} className="mt-1 w-full rounded-lg border border-neutral-200 bg-white px-3 py-2 text-xs">
                              <option value="Unsubscribe">Unsubscribe</option>
                              <option value="Subscribe">Subscribe</option>
                            </select>
                          </label>
                          <label className="block text-xs font-medium text-neutral-600">HTTPS destination
                            <input type="url" inputMode="url" value={htmlFooterLinkUrl} onChange={(event) => setHtmlFooterLinkUrl(event.target.value)} placeholder="https://example.com/preferences" className="mt-1 w-full rounded-lg border border-neutral-200 px-3 py-2 text-xs" />
                          </label>
                        </>}
                        <p className="text-[11px] text-neutral-500">The link is included only when enabled and a valid HTTPS destination is provided.</p>
                      </div>
                    </section>
                    {htmlStyleId && <p className="text-xs text-primary-700">Selected design: {HTML_EMAIL_STYLES.find((style) => style.id === htmlStyleId)?.name}</p>}
                  </section>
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
                    <textarea id="template-html-code" name="htmlCode" aria-label="HTML code" spellCheck={false} placeholder={"<!doctype html>\n<html>\n  <body>\n    <p>Your message</p>\n  </body>\n</html>"} rows={14} value={body} onChange={(event) => {
                      setBody(event.target.value);
                      setHtmlStyleId(null);
                      setHtmlSourceText("");
                    }} className="w-full resize-y rounded-lg border border-neutral-200 px-3 py-2.5 font-mono text-sm" />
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
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-200 p-5"><div><h2 className="font-semibold">Saved Content</h2><p className="mt-1 text-xs text-neutral-500">Reusable copy snippets organized by category and tags.</p></div><div className="flex items-center gap-2"><button onClick={() => void loadData()} title="Refresh saved content" aria-label="Refresh saved content" className="rounded p-2 hover:bg-neutral-100"><RefreshCw size={16} /></button><button onClick={() => startContentEditor("snippet")} className="inline-flex items-center gap-2 rounded-lg bg-primary-600 px-3 py-2 text-sm font-medium text-white"><Plus size={15} />New content</button></div></div>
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
                    {message.format?.toLowerCase() === "html" && <button type="button" onClick={() => openHtmlSamples(message.html_source_text ?? plainTextFromHtml(message.body), message)} aria-label={`Preview template ${message.subject || "without a subject"}`} title="Preview template" className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-200 px-2.5 py-2 text-xs font-medium text-neutral-700 hover:border-primary-300 hover:text-primary-700"><Eye size={14} />Preview</button>}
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

          {section === "bounces" && <section className="bounce-failures-panel message-card overflow-hidden rounded-2xl border border-neutral-200 bg-white shadow-sm">
            <header className="flex flex-wrap items-center justify-between gap-4 border-b border-neutral-200 p-5">
              <div>
                <h2 className="font-semibold">Bounces &amp; Failures</h2>
                <p className="mt-1 text-sm text-neutral-500">Permanent recipient bounces are separated from temporary SMTP and network failures.</p>
                <div className="mt-3 flex flex-wrap gap-2 text-xs"><span className="rounded-full bg-red-50 px-3 py-1.5 font-medium text-red-700">Hard bounces: {hardBounceRecords.length.toLocaleString()}</span><span className="rounded-full bg-amber-50 px-3 py-1.5 font-medium text-amber-800">Soft failures: {softFailureRecords.length.toLocaleString()}</span><span className="rounded-full bg-neutral-100 px-3 py-1.5 font-medium text-neutral-700">All bounce entries: {deliveryMetrics.bounces.toLocaleString()}</span></div>
                <p className="mt-2 text-xs text-neutral-400">Soft failures use the latest 100 SMTP attempts; all hard-bounce records are listed.</p>
              </div>
              <div className="flex flex-wrap gap-2">
                {failureDeleteConfirmation === "all-bounced" ? <div role="group" aria-label="Confirm bulk bounce deletion" className="flex flex-wrap items-center gap-2 rounded-lg border border-red-200 bg-red-50 p-2">
                  <span className="text-xs font-medium text-red-800">Delete all bounce diagnostics only?</span>
                  <button type="button" onClick={() => void deleteAllFailureDiagnostics("bounced")} disabled={purgingBounces} className="inline-flex items-center gap-1.5 rounded-lg bg-red-700 px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">{purgingBounces && <Loader2 className="animate-spin" size={13} />}Confirm Delete</button>
                  <button type="button" onClick={() => setFailureDeleteConfirmation(null)} disabled={purgingBounces} className="rounded-lg border border-neutral-200 px-3 py-2 text-xs font-medium">Cancel</button>
                </div> : <button type="button" onClick={() => setFailureDeleteConfirmation("all-bounced")} disabled={purgingBounces || hardBounceRecords.length === 0} className="inline-flex items-center gap-2 rounded-lg border border-red-200 px-3 py-2 text-xs font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50">
                  <Trash2 size={14} />Delete All Bounced
                </button>}
                {failureDeleteConfirmation === "all-soft" ? <div role="group" aria-label="Confirm bulk soft failure deletion" className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 p-2">
                  <span className="text-xs font-medium text-amber-900">Delete all soft-failure diagnostics only?</span>
                  <button type="button" onClick={() => void deleteAllFailureDiagnostics("soft")} disabled={purgingBounces} className="inline-flex items-center gap-1.5 rounded-lg bg-amber-700 px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">{purgingBounces && <Loader2 className="animate-spin" size={13} />}Confirm Delete</button>
                  <button type="button" onClick={() => setFailureDeleteConfirmation(null)} disabled={purgingBounces} className="rounded-lg border border-neutral-200 px-3 py-2 text-xs font-medium">Cancel</button>
                </div> : <button type="button" onClick={() => setFailureDeleteConfirmation("all-soft")} disabled={purgingBounces || softFailureRecords.length === 0} className="inline-flex items-center gap-2 rounded-lg border border-amber-200 px-3 py-2 text-xs font-semibold text-amber-800 hover:bg-amber-50 disabled:opacity-50">
                  <Trash2 size={14} />Delete All Soft Failures
                </button>}
                <button type="button" onClick={() => void resumeSoftFailures(null)} disabled={resumingFailures || softFailureRecords.length === 0} className="inline-flex items-center gap-2 rounded-lg bg-primary-600 px-3 py-2 text-xs font-semibold text-white hover:bg-primary-700 disabled:opacity-50">
                  {resumingFailures ? <Loader2 className="animate-spin" size={14} /> : <RefreshCw size={14} />}Continue Sending
                </button>
              </div>
            </header>
            {loading ? <NetvantagePreloader statusText="Loading delivery diagnostics..." /> : <>
              <section aria-labelledby="hard-bounces-heading" className="border-b border-neutral-200">
                <header className="bounce-failure-group-header border-b border-neutral-100 bg-white px-5 py-3"><h3 id="hard-bounces-heading" className="text-sm font-semibold text-red-800">Hard Bounces <span className="text-xs font-normal text-red-700">({hardBounceRecords.length})</span></h3><p className="mt-1 text-xs text-red-700">Invalid, inactive, or unreachable addresses. Removing one purges only your account’s matching records.</p></header>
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
                        </>}
                        <button type="button" onClick={() => void deleteFailureDiagnostic(record)} disabled={purgingBounces} title="Delete this failure diagnostic only" aria-label={`Delete hard bounce diagnostic for ${record.recipient}`} className="inline-flex items-center gap-1.5 rounded-lg border border-red-200 px-3 py-2 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50"><Trash2 size={14} />Delete</button>
                        {!suppressed && <button onClick={() => void suppressRecipient(record.recipient)} className="inline-flex items-center gap-1.5 rounded-lg border border-neutral-200 px-3 py-2 text-xs font-medium text-neutral-700 hover:border-red-300"><X size={14} />Suppress</button>}
                      </div>
                    </article>;
                  })}
                </div>}
              </section>
              <section aria-labelledby="soft-failures-heading">
                <header className="bounce-failure-group-header border-b border-neutral-100 bg-white px-5 py-3"><h3 id="soft-failures-heading" className="text-sm font-semibold text-amber-900">Soft Failures <span className="text-xs font-normal text-amber-800">({softFailureRecords.length})</span></h3><p className="mt-1 text-xs text-amber-800">Temporary SMTP errors, timeouts, and throttling remain in the queue and can be resumed safely.</p></header>
                {softFailureRecords.length === 0 ? <p className="p-5 text-sm text-neutral-500">No retryable soft failures recorded.</p> : <div className="divide-y divide-neutral-100">
                  {softFailureRecords.map((record) => <article key={record.key} className="flex flex-col gap-3 p-5 sm:flex-row sm:items-start sm:justify-between">
                    <div className="min-w-0 flex-1">
                      <p className="break-all font-mono text-sm font-medium">{record.recipient}</p>
                      <p className="mt-2 break-words text-sm text-neutral-700">{record.reason}</p>
                      <p className="mt-2 text-xs text-neutral-500">{record.failureCount} recorded attempt{record.failureCount === 1 ? "" : "s"} · Last {record.lastFailedAt ? new Date(record.lastFailedAt).toLocaleString() : "time unavailable"}</p>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      <button type="button" onClick={() => void resumeSoftFailures(record.campaignQueueId)} disabled={resumingFailures || !record.campaignQueueId} className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-primary-200 px-3 py-2 text-xs font-semibold text-primary-700 hover:bg-primary-50 disabled:opacity-50">
                        {resumingFailures ? <Loader2 className="animate-spin" size={14} /> : <RefreshCw size={14} />}Resend
                      </button>
                      <button type="button" onClick={() => void deleteFailureDiagnostic(record)} disabled={purgingBounces} title="Delete this failure diagnostic only" aria-label={`Delete soft failure diagnostic for ${record.recipient}`} className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-red-200 px-3 py-2 text-xs font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50"><Trash2 size={14} />Delete</button>
                    </div>
                  </article>)}
                </div>}
              </section>
            </>}
          </section>}

          {(section === "conversations" || (section === "replyInbox" && selectedThreadId !== null)) && (conversationView === "mailbox" || conversationView === "threads") && <section className={`message-card min-w-0 rounded-lg border border-neutral-200 bg-white shadow-sm ${conversationView === "threads" ? `${isMobileViewport && !selectedThreadId ? "hidden lg:flex" : "flex"} ${isMobileThreadFocus ? "fixed inset-x-0 top-16 bottom-0 z-30 h-auto min-h-0 rounded-none border-x-0 border-b-0" : "h-[calc(100dvh-16rem)] min-h-[320px]"} flex-col overflow-hidden lg:h-full lg:min-h-0` : isMobileMailboxMessageFocus ? "fixed inset-x-0 top-16 bottom-0 z-30 flex min-h-0 flex-col overflow-hidden rounded-none border-x-0 border-b-0" : "min-h-[calc(100dvh-16rem)] overflow-hidden"}`}>
            {selectedThreadId ? (() => {
              const thread = threads.find((item) => item.id === selectedThreadId);
              if (!thread) return <p className="p-5 text-sm text-neutral-500">Conversation not found. Refresh the history and try again.</p>;
              const threadAttempts = attemptsForThread(thread);
              const threadReplyCount = campaignReplyCounts[thread.id] ?? 0;
              const providerMessageId = thread.provider_message_id ?? thread.id;
              const sourceMessage = thread.message_id
                ? messages.find((message) => message.id === thread.message_id)
                : undefined;
              const isHtmlOrigin = isHtmlOriginThread(thread, sourceMessage);
              const inheritedReplyStyleId = inheritedHtmlStyleId(thread, sourceMessage);
              const replyLogoUrl = thread.html_logo_url ?? sourceMessage?.html_logo_url;
              const replySocialLinks = thread.html_social_links ?? sourceMessage?.html_social_links ?? {};
              const replySignatureText = thread.html_signature_text ?? sourceMessage?.html_signature_text;
              const replyFooterLinkLabel = thread.html_footer_link_label ?? sourceMessage?.html_footer_link_label;
              const replyFooterLinkUrl = thread.html_footer_link_url ?? sourceMessage?.html_footer_link_url;
              const replyBranding: HtmlEmailBranding = {
                logoUrl: replyLogoUrl,
                socialLinks: replySocialLinks,
                signatureText: replySignatureText,
                footerLinkLabel: replyFooterLinkLabel,
                footerLinkUrl: replyFooterLinkUrl,
                headerTitle: thread.subject,
              };
              const originalHtmlBody = thread.original_html_template && isHtmlEmailContent(thread.original_html_template)
                ? thread.original_html_template
                : isHtmlEmailContent(thread.body)
                ? thread.body
                : sourceMessage?.body ?? thread.body;
              const liveReplyHtml = inheritedReplyStyleId && replyDraft.trim()
                ? htmlEmailVariation(
                    replyBodyMarkup(replyDraftHtml, replyDraft.trim(), HTML_CTA_THEMES[inheritedReplyStyleId]),
                    inheritedReplyStyleId,
                    replyBranding,
                  )
                : "";
              const originalMessageBody = isHtmlOrigin
                ? <ThreadHtmlPreview html={originalHtmlBody} subject={thread.subject} fitContent />
                : <div className="message-thread-copy mt-1 min-w-0 max-w-full overflow-x-hidden"><pre className="max-w-full whitespace-pre-wrap break-words font-sans text-sm text-neutral-700 [overflow-wrap:anywhere]">{thread.body}</pre></div>;
              const originalMessageCard = <article key={`original-${thread.id}`} className="message-thread-sent ml-auto min-w-0 max-w-full rounded-xl border border-primary-200 border-l-4 border-l-primary-600 bg-primary-50 p-1.5 sm:max-w-[96%] sm:p-3 lg:p-2">
                <div className="flex min-w-0 items-center justify-between gap-2 rounded-md bg-primary-100/70 px-2 py-1 text-[11px] font-semibold text-primary-800 sm:text-xs">
                  <span className="truncate">Your Sent Email</span>
                  <time className="shrink-0 text-[10px] font-medium text-neutral-600">{thread.status} · {thread.sent_at ? new Date(thread.sent_at).toLocaleString() : "Send pending"}</time>
                </div>
                <div className="mt-1">{originalMessageBody}</div>
                <details className="mt-2 hidden border-t border-primary-200/70 pt-2 text-xs lg:block">
                  <summary className="cursor-pointer select-none text-neutral-500 hover:text-neutral-700">Technical details</summary>
                  <div className="mt-2 flex min-w-0 items-center gap-2">
                    <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-neutral-500" title={providerMessageId}>Message-ID: {providerMessageId}</span>
                    <button type="button" onClick={() => void copyMessageId(providerMessageId)} className="inline-flex shrink-0 items-center gap-1 rounded-md border border-neutral-200 px-2 py-1 text-[10px] font-medium text-neutral-600 hover:text-primary-700"><Copy size={12} />Copy</button>
                  </div>
                </details>
              </article>;
              const threadReplyCards = threadReplies.map((reply) => {
                const replySubject = reply.subject?.trim() || thread.subject;
                const replyToEmail = reply.direction === "inbound"
                  ? (reply.received_at_address || reply.reply_to_address || reply.recipient_email).trim()
                  : "";
                const replyMessageBody = reply.body_html && reply.direction === "outbound" && (isHtmlOrigin || isHtmlEmailContent(reply.body_html))
                  ? <ThreadHtmlPreview html={htmlWithInlineAttachmentUrls(cleanReplyHtml(reply.body_html), reply.attachments ?? [])} subject={replySubject} fitContent />
                  : reply.body_html
                    ? <div className="message-thread-copy mt-1 min-w-0 max-w-full overflow-x-hidden break-words text-sm text-neutral-700 [overflow-wrap:anywhere]" dangerouslySetInnerHTML={{ __html: sanitizeReplyComposerHtml(htmlWithInlineAttachmentUrls(cleanReplyHtml(reply.body_html), reply.attachments ?? [])) }} />
                    : <div className="message-thread-copy mt-1 min-w-0 max-w-full overflow-x-hidden"><pre className="max-w-full whitespace-pre-wrap break-words font-sans text-sm text-neutral-700 [overflow-wrap:anywhere]">{cleanReplyText(reply.body_text)}</pre></div>;
                return <article key={reply.id} className={`message-thread-${reply.direction === "inbound" ? "reply" : "sent"} min-w-0 max-w-full rounded-xl border border-l-4 p-1.5 shadow-sm sm:max-w-[96%] sm:p-3 lg:p-2 ${reply.direction === "inbound" ? "mr-auto border-green-200 border-l-green-600 bg-green-50" : "ml-auto border-primary-200 border-l-primary-600 bg-primary-50"}`}>
                <div className={`flex min-w-0 items-center justify-between gap-2 rounded-md px-2 py-1 text-[11px] font-semibold sm:text-xs ${reply.direction === "inbound" ? "reply-pill-header-inbound border border-green-200/80 bg-green-100/70 text-green-800" : "bg-primary-100/70 text-primary-800"}`}>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{reply.direction === "inbound" ? "Recipient Reply" : "Your Sent Reply"}</span>
                    {replyToEmail && <span className="block truncate text-[10px] font-normal opacity-80 sm:inline sm:pl-2 sm:text-[11px]" title={`Reply received at ${replyToEmail}`}>To: {replyToEmail}</span>}
                  </span>
                  <time className="shrink-0 text-[10px] font-medium text-neutral-600">{reply.direction === "inbound" ? "Replied" : reply.status} · {new Date(reply.created_at).toLocaleString()}</time>
                </div>
                <div className="mt-1">{replyMessageBody}<AttachmentCards attachments={reply.attachments ?? []} /></div>
                {reply.direction === "inbound" && <details className="mt-2 hidden border-t border-green-200/70 pt-2 text-xs lg:block">
                  <summary className="cursor-pointer select-none text-neutral-500 hover:text-neutral-700">Technical details</summary>
                  <div className="mt-2 space-y-1 break-all font-mono text-[10px] text-neutral-500">
                    <p>Message-ID: {reply.provider_message_id ?? "Unavailable"}</p>
                    {(reply.in_reply_to_ids ?? []).map((id, index) => <p key={`in-reply-to-${index}`}>In-Reply-To: {id}</p>)}
                    {(reply.references_ids ?? []).map((id, index) => <p key={`reference-${index}`}>References: {id}</p>)}
                  </div>
                </details>}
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
                </article>;
              });
              const threadTimeline = [
                ...[
                  { createdAt: thread.sent_at ?? thread.created_at, card: originalMessageCard },
                  ...threadReplies.map((reply, index) => ({
                    createdAt: reply.created_at,
                    card: threadReplyCards[index],
                  })),
                ].sort((left, right) => right.createdAt.localeCompare(left.createdAt))
                  .map((message) => ({ type: "message" as const, ...message })),
                ...threadEvents.map((event) => ({
                  type: "event" as const,
                  createdAt: event.occurred_at,
                  event,
                })),
              ];
              return <>
                <header className={`flex min-w-0 shrink-0 flex-col gap-1 border-b border-neutral-200 p-1.5 sm:flex-row sm:items-center sm:justify-between lg:gap-2 lg:p-3 ${isThreadReaderFocus ? "lg:p-2" : ""}`}>
                  <div className="flex min-w-0 items-center gap-2">
                    <button onClick={() => { suppressDesktopThreadAutoSelectRef.current = section === "conversations" && conversationView === "threads"; setReplyComposerOpen(false); setDeliveryLogOpen(false); setSelectedThreadId(null); }} aria-label={section === "replyInbox" ? "Back to Reply Inbox" : "Back to conversations"} className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-lg border border-neutral-200 px-1.5 text-[11px] font-medium"><ArrowLeft size={14} /><span className="lg:hidden">Back</span></button>
                    <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary-100 text-[11px] font-semibold text-primary-800">{initialsForEmail(thread.recipient_email)}</div>
                    <div className="min-w-0 flex-1">
                      <h2 className="truncate text-sm font-semibold">{displayNameForEmail(thread.recipient_email)}</h2>
                      <p className="truncate font-mono text-[10px] text-neutral-500 sm:text-xs">{thread.recipient_email}</p>
                      <p className="mt-0.5 hidden truncate text-[10px] text-neutral-400 sm:block lg:hidden">{contactProfiles[thread.recipient_email.toLowerCase()]?.domain ?? emailDomain(thread.recipient_email)} · {threadCountByRecipient[thread.recipient_email.toLowerCase()] ?? 1} prior thread{(threadCountByRecipient[thread.recipient_email.toLowerCase()] ?? 1) === 1 ? "" : "s"}</p>
                    </div>
                  </div>
                  <div className="flex min-w-0 flex-nowrap items-center gap-1.5 overflow-x-auto pb-0.5 sm:flex-wrap sm:overflow-visible sm:pb-0">
                    <a href={`mailto:${thread.recipient_email}`} aria-label={`Email ${thread.recipient_email}`} title="Open email" className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded border border-neutral-200 text-neutral-500 hover:text-primary-700"><Mail size={13} /></a>
                    <ReplyCountBadge count={threadReplyCount} />
                    <span className="shrink-0 rounded-full bg-neutral-100 px-2 py-1 text-[10px] font-medium text-neutral-700">{thread.status}</span>
                    {threadAttempts.length > 0 && <button
                      type="button"
                      onClick={() => setDeliveryLogOpen((open) => !open)}
                      aria-expanded={deliveryLogOpen}
                      aria-controls={`delivery-log-${thread.id}`}
                      className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-full border border-neutral-200 px-2 py-1 text-[10px] font-medium text-neutral-700 hover:border-primary-300 hover:text-primary-700"
                    ><Clock size={13} />Delivery log ({threadAttempts.length})</button>}
                    <button type="button" onClick={() => void deleteConversation(thread)} aria-label={`Delete conversation with ${thread.recipient_email}`} title="Delete conversation" className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-neutral-200 text-neutral-500 hover:border-red-300 hover:text-red-700"><Trash2 size={14} /></button>
                  </div>
                </header>
                {threadAttempts.length > 0 && <section id={`delivery-log-${thread.id}`} aria-label="Delivery log" hidden={!deliveryLogOpen} className="max-h-[22dvh] shrink-0 overflow-y-auto border-b border-neutral-200 bg-neutral-50 p-4 sm:px-5">
                  <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-neutral-600">Delivery attempt history</h3>
                  <div className="space-y-2">
                    {threadAttempts.map((attempt) => <article key={attempt.id} className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-neutral-200 bg-white p-3 text-xs">
                      <span className={`font-medium ${attempt.outcome === "sent" ? "text-green-700" : attempt.outcome === "failed" ? "text-red-700" : "text-amber-700"}`}>{attempt.outcome}</span>
                      <time className="text-neutral-500">{new Date(attempt.created_at).toLocaleString()}</time>
                      {attempt.provider_response && <p className="w-full break-words text-neutral-700">{attempt.provider_response}</p>}
                    </article>)}
                  </div>
                </section>}
                {!isThreadReaderFocus && <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-neutral-200 px-2 py-1.5 text-[9px] lg:py-1">
                  <span className="rounded-full bg-primary-50 px-2 py-1 font-medium text-primary-700">Campaign: {messages.find((message) => message.id === thread.message_id)?.subject ?? "Campaign"}</span>
                  {threadReplyCount > 0 && <span className="rounded-full bg-green-50 px-2 py-1 font-medium text-green-700">Reply received</span>}
                </div>}
                <div
                  key={thread.id}
                  className="flex min-h-0 min-w-0 flex-1 flex-col-reverse gap-y-1.5 overflow-x-clip overflow-y-auto overscroll-y-contain p-1.5 [overflow-anchor:auto] sm:gap-y-2 sm:p-3 lg:p-2"
                >
                  {threadTimeline.map((item) => item.type === "message"
                    ? item.card
                    : <p key={item.event.id} className="min-w-0 break-words text-center text-xs text-neutral-500 [overflow-wrap:anywhere]">
                      {item.event.event_type} · {new Date(item.event.occurred_at).toLocaleString()}{item.event.detail ? ` · ${item.event.detail}` : ""}
                    </p>)}
                </div>
                {isThreadReaderFocus ? <div className="message-reply-composer flex min-h-11 shrink-0 items-center justify-between gap-3 border-t border-neutral-200 bg-white px-3 py-1.5">
                  <span className="text-xs text-neutral-500">Composer minimized for reading</span>
                  <button type="button" onClick={() => setReplyComposerOpen(true)} className="inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-lg bg-primary-600 px-3 text-xs font-medium text-white hover:bg-primary-700">
                    <Edit2 size={13} />Compose reply
                  </button>
                </div> : <form onSubmit={(event) => {
                  event.preventDefault();
                  if (generatingReplyPreview) return;
                  if (isHtmlOrigin) void openReplyHtmlPreview(thread, inheritedReplyStyleId, replyBranding);
                  else void sendReply();
                }} className="message-reply-composer relative z-10 min-w-0 shrink-0 border-t border-neutral-200 bg-white p-1.5 lg:p-2">
                  <div className="mb-1 flex min-w-0 flex-nowrap items-center gap-1 overflow-x-auto">
                    <div className="flex min-w-max flex-none items-center gap-1 sm:contents">
                    <div className="min-w-max flex-none">
                    <div className="flex w-max flex-nowrap items-center gap-0 rounded-lg border border-neutral-200 p-0.5 sm:max-w-none sm:gap-0.5" role="toolbar" aria-label="Reply formatting">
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
                    </div>
                    <select aria-label="Insert email template" title="Insert saved template" value={replyTemplateId} onChange={(event) => {
                      const id = event.target.value;
                      setReplyTemplateId(id);
                      if (id) insertTemplateIntoReply(id);
                    }} className="min-h-8 w-20 shrink-0 truncate rounded-lg border border-neutral-200 bg-white px-1 py-1 text-[9px] sm:min-h-9 sm:min-w-24 sm:flex-1 sm:w-auto sm:px-2 sm:py-1.5 sm:text-[10px]">
                      <option value="">Insert saved template…</option>
                      {templateMessages.map((template) => <option key={template.id} value={template.id}>{template.subject}</option>)}
                    </select>
                    </div>
                    <div className="flex min-w-max flex-none items-center gap-1.5 sm:contents">
                    {replyTemplateId && templateMessages.find((template) => template.id === replyTemplateId)?.format === "html" && <button type="button" onClick={() => {
                      const template = templateMessages.find((item) => item.id === replyTemplateId);
                      if (template) openHtmlSamples(template.html_source_text ?? plainTextFromHtml(template.body), template);
                    }} className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-lg border border-neutral-200 px-2 py-1.5 text-[10px]"><Eye size={12} /><span className="hidden sm:inline">Preview</span></button>}
                    <button type="button" onClick={() => replyImageInputRef.current?.click()} aria-label="Add image attachment" title="Add image attachment" className="inline-flex min-h-8 min-w-7 shrink-0 items-center justify-center gap-1 rounded-lg border border-neutral-200 px-1 py-1.5 text-[10px] sm:min-h-9 sm:min-w-9 sm:px-2"><Plus size={12} /><span className="hidden sm:inline">Image</span></button>
                    <button type="button" onClick={() => replyFileInputRef.current?.click()} aria-label="Add file attachment" title="Add file attachment" className="inline-flex min-h-8 min-w-7 shrink-0 items-center justify-center gap-1 rounded-lg border border-neutral-200 px-1 py-1.5 text-[10px] sm:min-h-9 sm:min-w-9 sm:px-2"><Paperclip size={12} /><span className="hidden sm:inline">File</span></button>
                    </div>
                    <input ref={replyImageInputRef} type="file" accept="image/jpeg,image/png,image/gif,image/webp" multiple hidden onChange={(event) => { void uploadReplyFiles(event.target.files, true); event.target.value = ""; }} />
                    <input ref={replyFileInputRef} type="file" accept=".pdf,.txt,.csv,.doc,.docx,.xlsx,image/jpeg,image/png,image/gif,image/webp" multiple hidden onChange={(event) => { void uploadReplyFiles(event.target.files, false); event.target.value = ""; }} />
                    {(replyDraft.trim() || replyDraftHtml.trim() || replyAttachments.length > 0) && <button type="button" onClick={discardReplyDraft} disabled={sendingReply} className="inline-flex min-h-8 shrink-0 items-center rounded-lg border border-red-200 px-2 text-[10px] font-medium text-red-700 hover:bg-red-50 disabled:opacity-50">Discard draft</button>}
                    {isActiveThreadView && <button type="button" onClick={() => setReplyComposerOpen(false)} className="inline-flex min-h-8 shrink-0 items-center rounded-lg border border-neutral-200 px-2 text-[10px] font-medium text-neutral-600 hover:bg-neutral-50">Reading view</button>}
                  </div>
                  <div
                    ref={replyEditorRef}
                    contentEditable
                    role="textbox"
                    aria-label={`Reply to ${thread.recipient_email}`}
                    aria-multiline="true"
                    suppressContentEditableWarning
                    onInput={syncReplyEditorState}
                    className="min-h-[52px] max-h-[96px] w-full overflow-y-auto rounded-lg border border-neutral-200 bg-white px-2 py-1.5 text-sm outline-none focus:border-primary-400 focus:ring-2 focus:ring-primary-100 lg:min-h-[48px] lg:max-h-[96px] lg:px-2 lg:py-1.5"
                    data-placeholder="Write a reply..."
                  />
                  {liveReplyHtml && <details className="mt-1.5 max-h-24 overflow-y-auto overscroll-y-contain rounded-lg border border-primary-100 bg-primary-50 p-2 lg:mt-2">
                    <summary className="cursor-pointer text-xs font-medium text-primary-700">Live preview · inherited {HTML_EMAIL_STYLES.find((style) => style.id === inheritedReplyStyleId)?.name} style</summary>
                    <ThreadHtmlPreview
                      html={liveReplyHtml}
                      subject={thread.subject}
                      inlineImages={replyAttachments.filter((attachment) => attachment.inline)}
                      fitContent
                    />
                  </details>}
                  {replyAttachments.length > 0 && <div className="mt-1.5 flex max-h-20 min-w-0 max-w-full flex-wrap gap-2 overflow-y-auto overscroll-y-contain lg:mt-2" aria-label="Reply attachments">
                    {replyAttachments.map((attachment) => <div key={attachment.id} className="flex min-w-0 max-w-full items-center gap-2 rounded-lg border border-neutral-200 bg-neutral-50 p-2">
                      {attachment.previewUrl ? <img src={attachment.previewUrl} alt={`Preview of ${attachment.name}`} className="h-10 w-10 rounded object-cover" /> : <FileText size={17} className="text-neutral-500" />}
                      <span className="min-w-0 max-w-full flex-1 break-all text-xs [overflow-wrap:anywhere]">{attachment.name}</span>
                      <button type="button" onClick={() => removeReplyAttachment(attachment)} aria-label={`Remove ${attachment.name}`} className="rounded p-1 text-neutral-500 hover:text-red-600"><X size={14} /></button>
                    </div>)}
                  </div>}
                  <div className="mt-1.5 min-w-0 space-y-1.5">
                    <p className="hidden w-full text-[10px] leading-snug text-neutral-500 sm:block lg:hidden">Replies use your SMTP account and are logged in this conversation.</p>
                    <div className={`grid min-w-0 gap-2 ${isHtmlOrigin ? "grid-cols-2" : "grid-cols-1 sm:flex sm:justify-end"}`}>
                      {isHtmlOrigin && <button type="button" onClick={() => void openReplyHtmlPreview(thread, inheritedReplyStyleId, replyBranding)} disabled={sendingReply || generatingReplyPreview} aria-busy={generatingReplyPreview} className="inline-flex min-h-11 min-w-0 w-full items-center justify-center gap-1 rounded-lg border border-primary-200 px-2 py-1.5 text-[11px] font-medium text-primary-700 hover:bg-primary-50 disabled:opacity-50 sm:gap-2 sm:px-3 sm:text-xs">{generatingReplyPreview ? <Loader2 className="animate-spin" size={13} /> : <Eye size={13} />}{generatingReplyPreview ? "Generating preview…" : "Preview HTML Reply"}</button>}
                      <button disabled={sendingReply || (!replyDraft.trim() && !replyAttachments.length)} className={`inline-flex min-h-11 min-w-0 items-center justify-center gap-1 rounded-lg bg-primary-600 px-2 py-1.5 text-[11px] font-medium text-white disabled:opacity-50 sm:gap-2 sm:px-3 sm:text-xs ${isHtmlOrigin ? "w-full" : "w-full sm:w-auto"}`}>{sendingReply ? <Loader2 className="animate-spin" size={13} /> : <Send size={13} />}Send reply</button>
                    </div>
                  </div>
                  {isHtmlOrigin && replyPreviewError && !replyPreview && <p role="alert" className="mt-2 rounded-lg border border-amber-200 bg-amber-50 p-2 text-xs text-amber-800">{replyPreviewError}</p>}
                </form>}
              </>;
            })() : conversationView === "mailbox" ? selectedMailboxMessageId ? (() => {
              const message = mailboxMessages.find((item) => item.id === selectedMailboxMessageId);
              if (!message) return <p className="p-5 text-sm text-neutral-500">Inbox message not found. Refresh the mailbox and try again.</p>;
              const linkedThread = message.thread_id ? threads.find((thread) => thread.id === message.thread_id) : null;
              return <>
                <header className={`flex min-w-0 items-center gap-2 border-b border-neutral-200 ${isMobileMailboxMessageFocus ? "shrink-0 p-2" : "p-5"}`}>
                  <button onClick={() => setSelectedMailboxMessageId(null)} aria-label="Back to mailbox messages" className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-lg border border-neutral-200 px-1.5 text-[11px] font-medium"><ArrowLeft size={14} /><span className="lg:hidden">Back</span></button>
                  <div className="min-w-0 flex-1"><h2 className="truncate text-sm font-semibold">{message.subject || "(No subject)"}</h2><p className="truncate font-mono text-[10px] text-neutral-500">{message.sender_email || "Unknown sender"}</p></div>
                  <span className="shrink-0 rounded-full bg-neutral-100 px-2 py-1 text-[9px] font-medium text-neutral-700">{folderLabel(visibleFolders.find((folder) => folder.path === message.folder_path) ?? { path: message.folder_path, specialUse: null })}</span>
                  <button type="button" onClick={() => void deleteMailboxMessage(message)} aria-label="Delete inbox message" title="Delete inbox message" className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-neutral-200 text-neutral-500 hover:border-red-300 hover:text-red-700"><Trash2 size={14} /></button>
                </header>
                <article className={`min-w-0 space-y-3 ${isMobileMailboxMessageFocus ? "min-h-0 flex-1 overflow-y-auto p-3" : "p-5 sm:space-y-4"}`}>
                  <div className="grid gap-2 text-sm sm:grid-cols-2">
                    <p><span className="font-medium">From:</span> {message.sender_email || "Unknown sender"}</p>
                    <p><span className="font-medium">To:</span> {message.recipient_email || "Not specified"}</p>
                    <p className="sm:col-span-2"><span className="font-medium">Received:</span> {new Date(message.received_at).toLocaleString()}</p>
                  </div>
                  {message.body_html
                    ? <div className="rounded-xl border border-neutral-200 bg-neutral-50 p-3 text-sm text-neutral-700 sm:p-5" dangerouslySetInnerHTML={{ __html: sanitizeReplyComposerHtml(htmlWithInlineAttachmentUrls(cleanReplyHtml(message.body_html), message.attachments)) }} />
                    : <pre className="whitespace-pre-wrap break-words rounded-xl border border-neutral-200 bg-neutral-50 p-3 font-sans text-sm text-neutral-700 sm:p-5">{cleanReplyText(message.body_text) || "No plain-text body is available for this message."}</pre>}
                  <AttachmentCards attachments={message.attachments} />
                </article>
                {linkedThread && <footer className={`shrink-0 border-t border-neutral-200 ${isMobileMailboxMessageFocus ? "p-2" : "p-5 pt-0"}`}>
                  <button type="button" onClick={() => { setConversationView("threads"); setSelectedMailboxMessageId(null); setSelectedCampaignId(null); selectThread(linkedThread.id); }} className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-primary-200 px-3 py-2 text-sm font-medium text-primary-700 hover:bg-primary-50"><MessageSquare size={15} />Open campaign conversation</button>
                </footer>}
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
              {!smtpAccounts.some((account) => account.imap_host?.trim()) && <p role="status" className="mx-4 mt-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 sm:mx-5">Incoming replies cannot sync yet because no SMTP account has an IMAP inbox configured. Add the IMAP host and credentials in SMTP settings to enable automatic mailbox polling.</p>}
              <nav aria-label="Inbox folders" className="hidden flex-wrap gap-2 border-b border-neutral-200 p-3 lg:flex">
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
              <header className="shrink-0 flex flex-wrap items-center justify-between gap-3 border-b border-neutral-200 p-4 sm:p-5">
                <div><h2 className="font-semibold">Active conversations</h2><p className="mt-1 text-xs text-neutral-500">{activeConversationThreads.length.toLocaleString()} sent and replied threads.</p></div>
                <label className="relative min-w-0 flex-1 sm:max-w-sm">
                  <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-neutral-400" />
                  <input value={threadSearch} onChange={(event) => { setThreadSearch(event.target.value); setActiveConversationsPageIndex(0); }} aria-label="Search conversations" placeholder="Search recipients or messages" className="w-full rounded-lg border border-neutral-200 py-2.5 pl-9 pr-3 text-sm" />
                </label>
              </header>
              {activeConversationThreads.length === 0 ? <p className="min-h-0 flex-1 p-8 text-center text-sm text-neutral-500">{campaignThreads.length ? "No conversations match this search." : "Sent campaign conversations will appear here."}</p>
                : <div ref={activeConversationsListRef} className="min-h-0 flex-1 divide-y divide-neutral-100 overflow-y-auto overscroll-y-contain">
                  {visibleActiveConversationPage.map((thread) => {
                    const email = thread.recipient_email.toLowerCase();
                    const profile = contactProfiles[email];
                    const rawPreview = latestReplySnippets[thread.id] ?? plainTextFromHtml(thread.body);
                    const preview = campaignStatusFilter === "outbound" ? rawPreview : cleanReplyInboxPreview(
                      rawPreview,
                      displayNameForEmail(thread.recipient_email),
                      thread.recipient_email,
                    );
                    return <article key={thread.id} className="flex items-center gap-2 p-3 sm:p-4">
                      <button type="button" onClick={() => selectThread(thread.id)} className="flex min-w-0 flex-1 items-center gap-3 text-left hover:text-primary-700">
                        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary-100 text-xs font-semibold text-primary-800">{initialsForEmail(thread.recipient_email)}</span>
                        <span className="min-w-0 flex-1">
                          <span className="flex flex-wrap items-center gap-2"><span className="truncate text-sm font-semibold">{displayNameForEmail(thread.recipient_email)}</span><ReplyCountBadge count={campaignReplyCounts[thread.id] ?? 0} /><span className="rounded-full bg-neutral-100 px-2 py-0.5 text-[10px] capitalize text-neutral-600">{thread.status}</span></span>
                          <span className="mt-1 block truncate text-xs text-neutral-500">{thread.subject} · {companyForDomain(profile?.domain ?? emailDomain(thread.recipient_email)) ? `${companyForDomain(profile?.domain ?? emailDomain(thread.recipient_email))} · ` : ""}{profile?.domain ?? emailDomain(thread.recipient_email)} · {threadCountByRecipient[email] ?? 1} thread{(threadCountByRecipient[email] ?? 1) === 1 ? "" : "s"}</span>
                          <span className="mt-1 block truncate text-xs text-neutral-400">{preview}</span>
                        </span>
                        <time className="hidden shrink-0 text-right text-[11px] text-neutral-400 sm:block">{new Date(thread.last_activity_at).toLocaleDateString()}</time>
                      </button>
                      <button type="button" onClick={() => void deleteConversation(thread)} aria-label={`Delete conversation with ${thread.recipient_email}`} className="shrink-0 rounded-lg border border-neutral-200 p-2 text-neutral-500 hover:border-red-300 hover:text-red-700"><Trash2 size={15} /></button>
                    </article>;
                  })}
                </div>}
              <ListPagination pageIndex={activeConversationsPage.pageIndex} totalItems={activeConversationThreads.length} onPageChange={setActiveConversationsPageIndex} label="Conversations" />
            </> : selectedCampaignId ? <>
              <header className="shrink-0 flex flex-wrap items-center gap-3 border-b border-neutral-200 p-5">
                <button type="button" onClick={() => setSelectedCampaignId(null)} aria-label="Back to campaigns" className="rounded-lg border border-neutral-200 p-2"><ArrowLeft size={16} /></button>
                <div className="min-w-0 flex-1"><h2 className="truncate font-semibold">{messages.find((message) => message.id === selectedCampaign?.message_id)?.subject ?? selectedCampaignThreads[0]?.subject ?? "Campaign conversations"}</h2><p className="mt-1 text-xs text-neutral-500">{selectedCampaign ? new Date(selectedCampaign.created_at).toLocaleString() : ""} · {selectedCampaign?.total_sent ?? 0} sent</p></div>
                <ReplyCountBadge count={campaignReplyCount} />
                {selectedCampaign && <span className="rounded-full bg-neutral-100 px-2.5 py-1 text-xs font-medium capitalize text-neutral-700">{selectedCampaign.status}</span>}
              </header>
              {!selectedCampaign ? <p className="min-h-0 flex-1 p-8 text-center text-sm text-neutral-500">Campaign not found. Refresh the campaign list and try again.</p> : selectedCampaignThreads.length === 0 ? <p className="min-h-0 flex-1 p-8 text-center text-sm text-neutral-500">{selectedCampaign.total_sent > 0 ? "Recipient conversation records for this campaign are not available yet." : "This campaign has no sent recipient conversations yet."}</p> : <div className="min-h-0 flex-1 divide-y divide-neutral-100 overflow-y-auto overscroll-y-contain">
                {visibleCampaignThreadPage.map((thread) => {
                  const latestAttempt = latestAttemptForThread(thread);
                  const preview = cleanReplyInboxPreview(
                    latestReplySnippets[thread.id] ?? plainTextFromHtml(thread.body),
                    displayNameForEmail(thread.recipient_email),
                    thread.recipient_email,
                  );
                  return <article key={thread.id} className="flex items-center gap-2 p-4">
                    <button type="button" onClick={() => selectThread(thread.id)} className="flex min-w-0 flex-1 items-start justify-between gap-4 text-left hover:text-primary-700">
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-2"><span className="truncate text-sm font-medium text-neutral-800">{thread.subject}</span><ReplyCountBadge count={campaignReplyCounts[thread.id] ?? 0} /><span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${thread.status === "delivered" ? "bg-green-50 text-green-700" : thread.status === "failed" || thread.status === "bounced" || thread.status === "complained" ? "bg-red-50 text-red-700" : thread.status === "replied" ? "bg-primary-50 text-primary-700" : "bg-neutral-100 text-neutral-600"}`}>{thread.status}</span>{latestAttempt && <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${latestAttempt.outcome === "sent" ? "bg-green-50 text-green-700" : latestAttempt.outcome === "failed" ? "bg-red-50 text-red-700" : "bg-amber-50 text-amber-800"}`}>Latest attempt: {latestAttempt.outcome}</span>}</span>
                        <span className="mt-1 block truncate font-mono text-xs text-neutral-500">{thread.recipient_email}</span>
                        <span className="mt-1 block truncate text-xs text-neutral-500">{preview}</span>
                      </span>
                      <time className="shrink-0 text-right text-[11px] text-neutral-400">{new Date(thread.last_activity_at).toLocaleString()}</time>
                    </button>
                    <button type="button" onClick={() => void deleteConversation(thread)} aria-label={`Delete conversation with ${thread.recipient_email}`} title="Delete conversation" className="shrink-0 rounded-lg border border-neutral-200 p-2 text-neutral-500 hover:border-red-300 hover:text-red-700"><Trash2 size={15} /></button>
                  </article>;
                })}
              </div>}
              {selectedCampaign && <ListPagination pageIndex={campaignThreadsPage.pageIndex} totalItems={visibleCampaignThreads.length} onPageChange={setCampaignThreadsPageIndex} label="Campaign conversations" />}
            </> : <>
              <header className="shrink-0 flex flex-wrap items-center justify-between gap-3 border-b border-neutral-200 p-5">
                <div><h2 className="font-semibold">Campaign Conversations</h2><p className="mt-1 text-xs text-neutral-500">Campaign delivery and recipient threads stay separate from general mailbox mail.</p></div>
                <button type="button" onClick={() => void loadData(false)} title="Refresh campaigns" aria-label="Refresh campaigns" className="rounded-lg border border-neutral-200 p-2"><RefreshCw size={16} /></button>
              </header>
              {campaigns.length === 0 ? <p className="min-h-0 flex-1 p-8 text-center text-sm text-neutral-500">Campaigns will appear here after messages are queued.</p> : <div className="min-h-0 flex-1 divide-y divide-neutral-100 overflow-y-auto overscroll-y-contain">
                {visibleCampaignPage.map((campaign) => {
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
              <ListPagination pageIndex={campaignPage.pageIndex} totalItems={visibleCampaigns.length} onPageChange={setCampaignPageIndex} label="Campaigns" />
            </>}
          </section>}
        </section>

      </div>

      {replyPreview && <div className="fixed inset-0 z-[70] flex items-center justify-center p-3 sm:p-5">
        <button type="button" aria-label="Close HTML reply preview and return to edit" className="absolute inset-0 bg-black/70" onClick={() => { setReplyPreview(null); setReplyPreviewError(""); }} />
        <section role="dialog" aria-modal="true" aria-labelledby="reply-preview-title" className="relative flex max-h-[94vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-neutral-200 bg-white shadow-2xl">
          <header className="flex items-center justify-between gap-3 border-b border-neutral-200 p-4 sm:p-5">
            <div className="min-w-0">
              <p className="text-xs font-medium uppercase tracking-wide text-neutral-500">Reply preview · {HTML_EMAIL_STYLES.find((style) => style.id === replyPreview.styleId)?.name ?? "Original campaign design"}</p>
              <h2 id="reply-preview-title" className="mt-1 truncate font-semibold">Review HTML reply</h2>
            </div>
            <button type="button" onClick={() => { setReplyPreview(null); setReplyPreviewError(""); }} aria-label="Back to edit" className="shrink-0 rounded-lg p-2 hover:bg-neutral-100"><X size={18} /></button>
          </header>
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 sm:p-5">
            <dl className="grid gap-2 rounded-lg border border-neutral-200 bg-neutral-50 p-3 text-sm sm:grid-cols-2">
              <div className="min-w-0 sm:col-span-2"><dt className="font-semibold">Subject</dt><dd className="break-words">{replyPreview.subject}</dd></div>
              <div className="min-w-0"><dt className="font-semibold">From</dt><dd className="break-all">{replyPreview.sender}</dd></div>
              <div className="min-w-0"><dt className="font-semibold">To</dt><dd className="break-all">{replyPreview.recipient}</dd></div>
            </dl>
            <ThreadHtmlPreview
              key={replyPreview.previewKey}
              html={replyPreview.html}
              subject={replyPreview.subject}
              inlineImages={replyPreview.inlineImages}
              className="h-[55vh] min-h-[280px] max-h-[640px]"
            />
            {replyPreviewError && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">{replyPreviewError}</p>}
          </div>
          <footer className="flex flex-wrap justify-end gap-2 border-t border-neutral-200 p-4">
            <button type="button" onClick={() => { setReplyPreview(null); setReplyPreviewError(""); }} disabled={sendingReply} className="inline-flex min-h-10 items-center justify-center rounded-lg border border-neutral-200 px-4 py-2 text-sm font-medium disabled:opacity-50">Back to Edit</button>
            <button type="button" onClick={() => void sendReply(replyPreview)} disabled={sendingReply || !replyPreview.html} className="inline-flex min-h-10 items-center justify-center gap-2 rounded-lg bg-primary-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">{sendingReply ? <Loader2 className="animate-spin" size={15} /> : <Send size={15} />}Confirm &amp; Send</button>
          </footer>
        </section>
      </div>}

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
                {lists.map((list) => <option key={list.id} value={list.id}>{list.name} ({listContactCounts[list.id] === undefined ? "count loading" : `${listContactCounts[list.id].toLocaleString()} emails`})</option>)}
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
            <label className="block text-sm font-medium">SMTP account<select value={config?.id ?? ""} onChange={(event) => { const account = smtpAccounts.find((item) => item.id === event.target.value && item.is_active); setConfig(account ? { id: account.id, from_email: account.from_email, imap_host: account.imap_host } : null); }} className="mt-1.5 w-full px-3 py-2.5 bg-white border border-neutral-200 rounded-lg"><option value="">Choose an enabled SMTP account</option>{smtpAccounts.filter((account) => account.is_active).map((account) => <option key={account.id} value={account.id}>{account.from_email || account.host}</option>)}</select></label>
            {config && <p className="text-xs text-neutral-500">{config.imap_host
              ? `Messages send through your SMTP server. Replies go to ${config.from_email} and are collected from its IMAP inbox.`
              : `Messages send through your SMTP server. Replies go to ${config.from_email}; configure IMAP to sync them into conversations.`}</p>}
            {!config && <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">No SMTP account is configured. Add an account in SMTP settings before sending.</p>}
            {isReminder ? <>
              {reminderCampaignId ? <label className="block text-sm font-medium">Start from a saved reminder, template, or Saved Content
                <select value={reminderSourceId} onChange={(event) => {
                  const sourceId = event.target.value;
                  setReminderSourceId(sourceId);
                  if (sourceId.startsWith("saved:")) {
                    const saved = savedReminders.find((item) => item.id === sourceId.slice(6));
                    if (saved) {
                      setReminderSubject(saved.subject);
                      setReminderBody(saved.body);
                      setReminderFormat(saved.format ?? "text");
                    }
                  } else if (sourceId.startsWith("message:")) {
                    const reusable = reminderReusableMessages.find((item) => item.id === sourceId.slice(8));
                    if (reusable) {
                      setReminderSubject(reusable.subject);
                      setReminderBody(reusable.body);
                      setReminderFormat(reusable.format === "html" ? "html" : "text");
                    }
                  }
                }} className="mt-1.5 w-full rounded-lg border border-neutral-200 bg-white px-3 py-2.5">
                  <option value="">Compose a new reminder</option>
                  {savedReminders.length > 0 && <optgroup label="Reminder Inbox">{savedReminders.map((reminder) => <option key={`saved-${reminder.id}`} value={`saved:${reminder.id}`}>{reminder.subject}</option>)}</optgroup>}
                  {reminderReusableMessages.length > 0 && <optgroup label="Templates and Saved Content">{reminderReusableMessages.map((message) => <option key={`message-${message.id}`} value={`message:${message.id}`}>{message.subject} · {organizationFor(message).kind === "snippet" ? "Saved Content" : "Template"}</option>)}</optgroup>}
                </select>
              </label> : <label className="block text-sm font-medium">Reminder Inbox draft
                <select value={selectedReminderId} onChange={(event) => {
                  const reminder = savedReminders.find((item) => item.id === event.target.value);
                  if (reminder) openSavedReminder(reminder);
                  else startReminderDraft(reminderLabel);
                }} className="mt-1.5 w-full rounded-lg border border-neutral-200 bg-white px-3 py-2.5">
                  <option value="">New reminder draft</option>
                  {savedReminders.map((reminder) => <option key={reminder.id} value={reminder.id}>{reminder.subject}</option>)}
                </select>
              </label>}
              <label className="block text-sm font-medium">Reminder subject<input value={reminderSubject} onChange={(event) => setReminderSubject(event.target.value)} maxLength={200} className="mt-1.5 w-full px-3 py-2.5 border border-neutral-200 rounded-lg" /></label>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-medium">Message format</span>
                <div className="inline-flex rounded-lg bg-neutral-100 p-1" role="group" aria-label="Reminder message format">
                  <button type="button" onClick={() => setReminderFormat("text")} aria-pressed={reminderFormat === "text"} className={`rounded-md px-3 py-1.5 text-xs font-medium ${reminderFormat === "text" ? "bg-white text-primary-700 shadow-sm" : "text-neutral-500"}`}>Plain Text</button>
                  <button type="button" onClick={() => setReminderFormat("html")} aria-pressed={reminderFormat === "html"} className={`rounded-md px-3 py-1.5 text-xs font-medium ${reminderFormat === "html" ? "bg-white text-primary-700 shadow-sm" : "text-neutral-500"}`}>HTML</button>
                </div>
              </div>
              <label className="block text-sm font-medium">Reminder message<textarea value={reminderBody} onChange={(event) => setReminderBody(event.target.value)} rows={7} maxLength={20000} placeholder="Write a concise follow-up message" className="mt-1.5 w-full resize-y rounded-lg border border-neutral-200 px-3 py-2.5 text-sm" /></label>
              {reminderCampaignId ? <div className="rounded-lg border border-primary-200 bg-primary-50 p-3 text-sm text-primary-900" aria-live="polite">
                {previewCount === null
                  ? "Checking campaign replies and eligible recipients..."
                  : <>Reminder will send to <strong>{previewCount.toLocaleString()}</strong> of <strong>{reminderCampaignTotal.toLocaleString()}</strong> campaign recipients · <strong>{reminderRepliedExcluded.toLocaleString()}</strong> replied excluded{reminderCampaignTotal - reminderRepliedExcluded - previewCount > 0 ? ` · ${reminderCampaignTotal - reminderRepliedExcluded - previewCount} suppressed or otherwise ineligible` : ""}.</>}
                <button type="button" onClick={async () => {
                  const campaign = campaigns.find((item) => item.id === reminderCampaignId);
                  if (!campaign) return;
                  setBusy(true);
                  setFeedback(null);
                  try {
                    const nextAudience = await getCampaignReminderAudience(campaign);
                    setReminderRecipients(nextAudience.eligibleRecipients);
                    setReminderCampaignTotal(nextAudience.total);
                    setReminderRepliedExcluded(nextAudience.repliedExcluded);
                    setPreviewCount(nextAudience.eligibleRecipients.length);
                  } catch (error) {
                    setFeedback({ success: false, message: error instanceof Error ? error.message : "Could not refresh campaign replies." });
                  } finally {
                    setBusy(false);
                  }
                }} disabled={busy} className="ml-2 text-xs font-semibold underline disabled:opacity-50">Refresh count</button>
              </div> : <>
                {audience === "list" ? <label className="block text-sm font-medium">Target email list
                  <select value={listId} onChange={(event) => { setListId(event.target.value); setPreviewCount(null); }} className="mt-1.5 w-full rounded-lg border border-neutral-200 bg-white px-3 py-2.5">
                    <option value="">Choose a saved list</option>
                    {lists.map((list) => <option key={list.id} value={list.id}>{list.name} ({listContactCounts[list.id] === undefined ? "count loading" : `${listContactCounts[list.id].toLocaleString()} emails`})</option>)}
                  </select>
                </label> : <div className="rounded-lg border border-neutral-200 bg-neutral-50 p-3 text-sm"><p className="font-medium">Original batch: {reminderLabel}</p><p className="mt-1 text-xs text-neutral-500">Recipients with a recorded reply or suppression are excluded.</p><button type="button" onClick={() => { setAudience("list"); setPreviewCount(null); }} className="mt-2 text-xs font-medium text-primary-700 hover:underline">Choose a saved email list instead</button></div>}
                {audience === "list" && <button type="button" onClick={() => void saveReminderDraft()} disabled={busy || !listId || !config || !reminderSubject.trim() || !reminderBody.trim()} className="inline-flex items-center gap-2 rounded-lg border border-primary-200 px-3 py-2 text-sm font-medium text-primary-700 disabled:opacity-50"><Check size={15} />{selectedReminderId ? "Save reminder changes" : "Save to Reminder Inbox"}</button>}
              </>}
              {reminderCampaignId && <div className="flex flex-wrap items-end gap-2">
                <label className="block text-sm font-medium">Also save as reusable content
                  <select value={reminderSaveAs} onChange={(event) => setReminderSaveAs(event.target.value as "none" | "template" | "snippet")} className="mt-1.5 block rounded-lg border border-neutral-200 bg-white px-3 py-2">
                    <option value="none">Don't save</option>
                    <option value="template">Template</option>
                    <option value="snippet">Saved Content</option>
                  </select>
                </label>
                {reminderSaveAs !== "none" && <button type="button" onClick={() => void saveReminderContent()} disabled={busy || !reminderSubject.trim() || !reminderBody.trim()} className="rounded-lg border border-neutral-200 px-3 py-2 text-sm font-medium disabled:opacity-50">Save reusable copy</button>}
              </div>}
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
              <label className="block text-sm font-medium">Recipient source<select value={audience} onChange={(event) => {
                const nextAudience = event.target.value as Audience;
                recipientPreviewRequestRef.current += 1;
                setAudience(nextAudience);
                setPreviewCount(null);
                setBusy(false);
                if (nextAudience === "batch" || (nextAudience === "list" && listId)) {
                  void previewRecipients(nextAudience, listId);
                }
              }} className="mt-1.5 w-full px-3 py-2.5 bg-white border border-neutral-200 rounded-lg">
                <option value="all">All unsent contacts</option><option value="all_lists">All email lists</option><option value="today">Scraped today</option><option value="list">Specific email list</option>
                {batchRecipients.length > 0 && <option value="batch">Selected batch: {batchLabel}</option>}
              </select></label>
            </>}
            {!isReminder && <>
            {audience === "batch" && <p className="break-words rounded-lg border border-neutral-200 bg-neutral-50 p-3 text-sm">Batch: {batchLabel} · {batchRecipients.length.toLocaleString()} {batchRecipientMode === "verified" ? "verified addresses" : "extracted contacts"}</p>}
            {batchRecipientListId && batchRecipients.length > 0 && <p className="break-words rounded-lg border border-green-200 bg-green-50 p-3 text-sm text-green-800">This batch is linked to {lists.find((list) => list.id === batchRecipientListId)?.name ?? "a saved contact list"}.</p>}
            {(audience === "list" || audience === "all_lists") && <label className="block text-sm font-medium">Email list<select value={listId} onChange={(event) => {
              const nextListId = event.target.value;
              recipientPreviewRequestRef.current += 1;
              setListId(nextListId);
              setPreviewCount(null);
              setBusy(false);
              if (nextListId) void previewRecipients(audience, nextListId);
            }} disabled={audience === "all_lists"} className="mt-1.5 w-full px-3 py-2.5 bg-white border border-neutral-200 rounded-lg disabled:opacity-50"><option value="">{audience === "all_lists" ? "All saved lists" : "Choose a list"}</option>{lists.map((list) => <option key={list.id} value={list.id}>{list.name} ({listContactCounts[list.id] === undefined ? "count loading" : `${listContactCounts[list.id].toLocaleString()} emails`})</option>)}</select></label>}
            </>}
            {!reminderCampaignId && <button onClick={() => void previewRecipients()} disabled={busy || (audience === "list" && !listId) || (isReminder && audience === "reminder" && reminderRecipients.length === 0)} className="px-3 py-2 border border-neutral-200 rounded-lg text-sm disabled:opacity-50">{busy ? "Loading audience..." : isReminder ? "Review reminder recipients" : "Review eligible contacts"}</button>}
            {previewCount !== null && !reminderCampaignId && <div className="p-3 bg-neutral-50 border border-neutral-200 rounded-lg"><p className="text-sm font-medium">{previewCount.toLocaleString()} eligible contacts</p><p className="text-xs text-neutral-500 mt-1">{isReminder ? "Suppressed contacts and contacts with a recorded reply are excluded." : "Suppressed contacts are excluded; contacts sent before remain eligible."}</p></div>}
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
            <footer className="flex flex-wrap gap-2 pt-2">
              <button type="button" onClick={() => {
                if (window.confirm("Discard this unsent send setup? Saved email content and existing campaigns will not be deleted.")) resetDispatchDraft();
              }} disabled={busy} className="mr-auto inline-flex items-center gap-2 rounded-lg border border-red-200 px-4 py-2.5 text-sm font-medium text-red-700 disabled:opacity-50"><Trash2 size={15} />Discard setup</button>
              <button onClick={() => void dispatch()} disabled={busy || !config || previewCount === null || previewCount === 0 || (sendTiming === "scheduled" && (!scheduledAt || new Date(scheduledAt).getTime() <= Date.now())) || (isReminder && (!reminderSubject.trim() || !reminderBody.trim()))} className="inline-flex items-center gap-2 px-4 py-2.5 bg-primary-600 text-white rounded-lg text-sm font-medium disabled:opacity-50">{sendTiming === "now" ? <Send size={15} /> : <Clock size={15} />}{sendTiming === "now" ? (isReminder ? "Send reminder now" : "Send now") : (isReminder ? "Schedule reminder" : "Schedule email")}</button>
            </footer>
          </div>
        </section>
      </div>}
      {campaignComposerOpen && <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5">
        <button type="button" aria-label="Close campaign composer" className="absolute inset-0 bg-black/70" onClick={() => setCampaignComposerOpen(false)} />
        <section role="dialog" aria-modal="true" aria-labelledby="campaign-composer-title" className="relative max-h-[94vh] w-full max-w-3xl overflow-y-auto rounded-2xl border border-neutral-200 bg-white shadow-2xl">
          <header className="flex items-center justify-between gap-3 border-b border-neutral-200 p-4 sm:p-5">
            <div className="min-w-0">
              <p className="text-xs uppercase tracking-wide text-neutral-500">{campaignComposerResend ? "Outbound resend" : editingCampaignId ? "Campaign draft" : "Campaign setup"}</p>
              <h2 id="campaign-composer-title" className="mt-1 font-semibold">{campaignComposerResend ? "Resend Outbound" : editingCampaignId ? "Edit campaign draft" : "New Campaign Composer"}</h2>
            </div>
            <button type="button" onClick={() => setCampaignComposerOpen(false)} aria-label="Close campaign composer" className="rounded-lg p-2 hover:bg-neutral-100"><X size={18} /></button>
          </header>
          <div className="space-y-4 p-4 sm:p-5">
            {campaignComposerResend && <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">This creates a new outbound dispatch to the original recipients. Suppressed contacts are excluded; sending requires your confirmation below.</p>}
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block text-sm font-medium">SMTP account
                <select value={campaignComposerSmtpId} onChange={(event) => setCampaignComposerSmtpId(event.target.value)} className="mt-1.5 w-full rounded-lg border border-neutral-200 bg-white px-3 py-2.5">
                  <option value="">Choose an enabled SMTP account</option>
                  {campaignComposerSmtpId && !smtpAccounts.some((account) => account.id === campaignComposerSmtpId && account.is_active) &&
                    <option value={campaignComposerSmtpId} disabled>Selected account is disabled — enable it in SMTP settings</option>}
                  {smtpAccounts.filter((account) => account.is_active).map((account) => <option key={account.id} value={account.id}>{account.from_email || account.host}</option>)}
                </select>
              </label>
              <label className="block text-sm font-medium">Recipients / email list
                <select value={campaignComposerUsingSnapshot ? "__snapshot__" : campaignComposerListId} onChange={(event) => {
                  const value = event.target.value;
                  setCampaignComposerUsingSnapshot(value === "__snapshot__");
                  setCampaignComposerListId(value === "__snapshot__" ? "" : value);
                  setCampaignComposerPreviewed(false);
                }} className="mt-1.5 w-full rounded-lg border border-neutral-200 bg-white px-3 py-2.5">
                  {campaignComposerRecipients.length > 0 && <option value="__snapshot__">{campaignComposerResend ? "Original campaign recipients" : "Saved draft recipients"} ({campaignComposerRecipients.length.toLocaleString()})</option>}
                  <option value="">Choose an email list</option>
                  {lists.map((list) => <option key={list.id} value={list.id}>{list.name} ({listContactCounts[list.id] === undefined ? "count loading" : `${listContactCounts[list.id].toLocaleString()} emails`})</option>)}
                </select>
              </label>
            </div>
            <section aria-label="Template builder" className="space-y-3 rounded-xl border border-neutral-200 p-3 sm:p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold">Templates / message builder</h3>
                <div className="inline-flex rounded-lg bg-neutral-100 p-1" role="group" aria-label="Message format">
                  <button type="button" onClick={() => setCampaignComposerFormat("html")} aria-pressed={campaignComposerFormat === "html"} className={`rounded-md px-3 py-1.5 text-xs font-medium ${campaignComposerFormat === "html" ? "bg-white text-primary-700 shadow-sm" : "text-neutral-500"}`}>HTML</button>
                  <button type="button" onClick={() => { setCampaignComposerFormat("text"); setCampaignComposerHtmlStyleId(null); setCampaignComposerHtmlSourceText(""); }} aria-pressed={campaignComposerFormat === "text"} className={`rounded-md px-3 py-1.5 text-xs font-medium ${campaignComposerFormat === "text" ? "bg-white text-primary-700 shadow-sm" : "text-neutral-500"}`}>Plain Text</button>
                </div>
              </div>
              <label className="block text-sm font-medium">Use a saved template
                <select value="" onChange={(event) => {
                  const template = templateMessages.find((item) => item.id === event.target.value);
                  if (!template) return;
                  setCampaignComposerSubject(template.subject);
                  setCampaignComposerBody(template.body);
                  setCampaignComposerFormat(template.format === "html" ? "html" : "text");
                  setCampaignComposerHtmlStyleId(template.format === "html" && isHtmlEmailStyleId(template.html_style_id) ? template.html_style_id : null);
                  setCampaignComposerHtmlSourceText(template.html_source_text ?? "");
                  setCampaignComposerHtmlLogoUrl(template.html_logo_url ?? "");
                  setCampaignComposerHtmlSocialLinks(template.html_social_links ?? {});
                  setCampaignComposerHtmlSignatureText(template.html_signature_text ?? "");
                  setCampaignComposerHtmlFooterLinkLabel(template.html_footer_link_label ?? null);
                  setCampaignComposerHtmlFooterLinkUrl(template.html_footer_link_url ?? null);
                  setCampaignComposerCategory(organizationFor(template).category);
                }} className="mt-1.5 w-full rounded-lg border border-neutral-200 bg-white px-3 py-2.5">
                  <option value="">Start from scratch or select a template</option>
                  {templateMessages.map((template) => <option key={template.id} value={template.id}>{template.subject}</option>)}
                </select>
              </label>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block text-sm font-medium">Message Subject
                  <input value={campaignComposerSubject} onChange={(event) => setCampaignComposerSubject(event.target.value)} maxLength={200} className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2.5" />
                </label>
                <label className="block text-sm font-medium">Category
                  <input value={campaignComposerCategory} onChange={(event) => setCampaignComposerCategory(event.target.value)} maxLength={80} placeholder="e.g. Health, Gym" className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2.5" />
                </label>
              </div>
              <label className="block text-sm font-medium">Message Body
                <textarea value={campaignComposerBody} onChange={(event) => {
                  setCampaignComposerBody(event.target.value);
                  setCampaignComposerHtmlStyleId(null);
                  setCampaignComposerHtmlSourceText("");
                }} rows={9} className="mt-1.5 w-full resize-y rounded-lg border border-neutral-200 px-3 py-2.5 font-mono text-sm" />
              </label>
            </section>
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" onClick={async () => {
                setBusy(true);
                setFeedback(null);
                try {
                  const recipients = await getCampaignComposerRecipients();
                  setCampaignComposerRecipients(recipients);
                  setCampaignComposerPreviewed(true);
                } catch (error) {
                  setFeedback({ success: false, message: error instanceof Error ? error.message : "Could not load campaign recipients." });
                } finally {
                  setBusy(false);
                }
              }} disabled={busy || (!campaignComposerUsingSnapshot && !campaignComposerListId)} className="rounded-lg border border-neutral-200 px-3 py-2 text-sm disabled:opacity-50">
                {busy ? "Loading recipients..." : "Review recipients"}
              </button>
              {campaignComposerPreviewed && <span className="text-sm text-neutral-600">{campaignComposerRecipients.length.toLocaleString()} eligible recipients</span>}
            </div>
            {feedback && <p role={feedback.success ? "status" : "alert"} className={`rounded-lg p-3 text-sm ${feedback.success ? "bg-green-50 text-green-800" : "bg-red-50 text-red-700"}`}>{feedback.message}</p>}
            <footer className="flex flex-wrap justify-end gap-2 border-t border-neutral-100 pt-4">
              <button type="button" onClick={() => {
                if (window.confirm("Discard these unsaved campaign changes? Any existing saved campaign draft will be kept.")) resetCampaignComposerDraft();
              }} disabled={busy} className="mr-auto inline-flex items-center gap-2 rounded-lg border border-red-200 px-4 py-2.5 text-sm font-medium text-red-700 disabled:opacity-50"><Trash2 size={15} />Discard changes</button>
              <button type="button" onClick={() => void saveCampaignDraft()} disabled={busy || !campaignComposerSmtpId || !campaignComposerSubject.trim() || !campaignComposerBody.trim()} className="inline-flex items-center gap-2 rounded-lg border border-neutral-200 px-4 py-2.5 text-sm font-medium disabled:opacity-50"><Check size={15} />Save to Draft</button>
              <button type="button" onClick={() => void launchCampaign()} disabled={busy || !campaignComposerSmtpId || !campaignComposerPreviewed || campaignComposerRecipients.length === 0 || !campaignComposerSubject.trim() || !campaignComposerBody.trim()} className="inline-flex items-center gap-2 rounded-lg bg-primary-600 px-4 py-2.5 text-sm font-medium text-white disabled:opacity-50"><Send size={15} />Send / Launch Campaign</button>
            </footer>
          </div>
        </section>
      </div>}
      {htmlSamples.length > 0 && <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-6" onClick={() => { setHtmlSamples([]); setPreviewSavedTemplate(null); setPreviewingSavedHtml(false); }}>
        <button type="button" aria-label="Close HTML sample preview" className="absolute inset-0 bg-black/70" onClick={() => { setHtmlSamples([]); setPreviewSavedTemplate(null); setPreviewingSavedHtml(false); }} />
        <section role="dialog" aria-modal="true" aria-labelledby="saved-template-preview-title" className="relative max-h-[94vh] w-full max-w-5xl overflow-y-auto rounded-2xl border border-neutral-200 bg-white p-4 shadow-2xl sm:p-6" onClick={(event) => event.stopPropagation()}>
          <header className="mb-4 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs font-semibold uppercase tracking-wide text-neutral-500">HTML sample preview · same message, ten styles</p>
              <h2 id="saved-template-preview-title" className="mt-1 truncate text-lg font-semibold">{previewingSavedHtml ? "Current saved HTML" : htmlSamples[htmlSampleIndex]?.name ?? "HTML template"}</h2>
            </div>
            <button type="button" onClick={() => { setHtmlSamples([]); setPreviewSavedTemplate(null); setPreviewingSavedHtml(false); }} aria-label="Close template preview" className="shrink-0 rounded-lg border border-neutral-200 p-2 text-neutral-600 hover:bg-neutral-100"><X size={17} /></button>
          </header>
          <div className="mb-4 grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto]">
            <label className="block text-sm font-medium">Message subject
              <input value={htmlSampleSubject} onChange={(event) => {
                const nextSubject = event.target.value;
                setHtmlSampleSubject(nextSubject);
                if (!previewingSavedHtml) {
                  setHtmlSamples(createHtmlEmailSamples(htmlSampleSource, {
                    logoUrl: htmlSampleLogoUrl,
                    socialLinks: htmlSampleSocialLinks,
                    signatureText: htmlSampleSignatureText,
                    footerLinkLabel: htmlSampleFooterLinkLabel,
                    footerLinkUrl: htmlSampleFooterLinkUrl,
                    headerTitle: nextSubject,
                  }));
                }
              }} maxLength={200} className="mt-1.5 w-full rounded-lg border border-neutral-200 px-3 py-2.5" />
            </label>
            <label className="block text-sm font-medium">Jump to style (1 / 10)
              <select value={previewingSavedHtml ? "__current__" : htmlSamples[htmlSampleIndex]?.id ?? ""} onChange={(event) => {
                if (event.target.value === "__current__") setPreviewingSavedHtml(true);
                else {
                  setHtmlSampleIndex(Math.max(0, htmlSamples.findIndex((sample) => sample.id === event.target.value)));
                  setPreviewingSavedHtml(false);
                }
              }} className="mt-1.5 w-full rounded-lg border border-neutral-200 bg-white px-3 py-2.5">
                {previewSavedTemplate && <option value="__current__">Current saved HTML</option>}
                {htmlSamples.map((sample, index) => <option key={sample.id} value={sample.id}>{index + 1} / {htmlSamples.length} · {sample.name}</option>)}
              </select>
            </label>
          </div>
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-neutral-600">Style {htmlSampleIndex + 1} / {htmlSamples.length}</span>
            <div className="flex items-center gap-2">
              <button type="button" onClick={() => {
                setHtmlSampleIndex((index) => (index - 1 + htmlSamples.length) % htmlSamples.length);
                setPreviewingSavedHtml(false);
              }} className="rounded-lg border border-neutral-200 px-3 py-2 text-xs font-medium text-neutral-700 hover:border-primary-300">Previous Template</button>
              <button type="button" onClick={() => {
                setHtmlSampleIndex((index) => (index + 1) % htmlSamples.length);
                setPreviewingSavedHtml(false);
              }} className="rounded-lg border border-neutral-200 px-3 py-2 text-xs font-medium text-neutral-700 hover:border-primary-300">Next Template</button>
            </div>
          </div>
          {previewingSavedHtml && previewSavedTemplate
            ? <HtmlEmailPreview html={previewSavedTemplate.body} subject={htmlSampleSubject} />
            : htmlSamples[htmlSampleIndex] && <HtmlEmailPreview html={htmlSamples[htmlSampleIndex].html} subject={htmlSampleSubject} />}
          {feedback && !feedback.success && <p role="alert" className="mt-3 rounded-lg bg-red-50 p-3 text-sm text-red-700">{feedback.message}</p>}
          <footer className="mt-5 flex flex-wrap justify-end gap-2 border-t border-neutral-100 pt-4">
            <button type="button" onClick={() => void saveHtmlSample()} disabled={busy || !htmlSampleSubject.trim()} className="inline-flex items-center gap-2 rounded-lg border border-neutral-200 px-4 py-2.5 text-sm font-medium disabled:opacity-50"><Check size={15} />{previewingSavedHtml ? "Keep Current HTML" : busy ? "Saving..." : "Select & Save"}</button>
            <button type="button" onClick={() => void saveHtmlSample(true)} disabled={busy || !htmlSampleSubject.trim()} className="inline-flex items-center gap-2 rounded-lg bg-primary-600 px-4 py-2.5 text-sm font-medium text-white disabled:opacity-50"><Send size={15} />{previewingSavedHtml ? "Send Current HTML" : "Save & Send"}</button>
          </footer>
        </section>
      </div>}
    </div>
  );
}