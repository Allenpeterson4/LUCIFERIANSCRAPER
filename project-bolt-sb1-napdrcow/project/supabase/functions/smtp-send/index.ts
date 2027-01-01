import { createClient } from "npm:@supabase/supabase-js@2.57.4";
import {
  cleanSmtpHeader,
  createSmtpMessageId,
  formatSmtpFromHeader,
  formatSmtpDate,
  formatSmtpMessageId,
  formatSmtpReferences,
  htmlToSmtpPlainText,
  normalizeSmtpRecipient,
  sanitizeSmtpFilename,
  smtpDeliveryChecklist,
  smtpMessageIdMatchesSender,
} from "../_shared/smtp-message.ts";
import { createSmtpTransport, sendSmtpMessage } from "../_shared/smtp-transport.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

const HTML_EMAIL_STYLE_IDS = new Set([
  "executive-clean", "dark-obsidian", "gradient-hero", "minimalist-editorial", "social-footer",
  "compact-notice", "warm-newsletter", "split-feature", "invoice-receipt", "announcement-banner",
]);

const REPLY_ATTACHMENT_TYPES = new Set([
  "image/jpeg", "image/png", "image/gif", "image/webp",
  "application/pdf", "text/plain", "text/csv", "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
]);

interface SmtpConfig {
  id: string;
  host: string;
  port: number;
  username: string;
  password: string;
  encryption: string;
  from_email: string;
  from_name: string | null;
  is_active: boolean;
  imap_host?: string | null;
  imap_port?: number | null;
  imap_encryption?: string | null;
  imap_username?: string | null;
  imap_password?: string | null;
  hourly_limit: number;
}

interface SendSlot {
  allowed: boolean;
  retry_at: string | null;
  current_rate: number;
  hourly_used: number;
  hourly_limit: number;
  pause_reason: string | null;
}

interface DispatchCampaign {
  id: string;
  user_id: string;
  smtp_config_id: string;
  message_id: string;
  recipients: string[] | null;
  total_sent: number;
  total_failed: number;
  last_batch_at: string | null;
}

interface DispatchMessage {
  id: string;
  subject: string;
  body: string;
  format: "text" | "html";
  html_style_id?: string | null;
  html_source_text?: string | null;
  html_logo_url?: string | null;
  html_social_links?: Record<string, string> | null;
  html_signature_text?: string | null;
  html_footer_link_label?: string | null;
  html_footer_link_url?: string | null;
}

interface StoredReply {
  id: string;
  thread_id: string;
  user_id: string;
  direction: "outbound";
  status: string;
  sender_email: string;
  recipient_email: string;
  subject: string | null;
  body_text: string;
  body_html: string | null;
  html_style_id?: string | null;
  provider_message_id: string | null;
  attachments: Array<{
    name: string;
    contentType: string;
    inline: boolean;
    storagePath: string;
    contentId?: string;
  }> | null;
  smtp_config_id: string | null;
  reply_to_address?: string | null;
  scheduled_send_at: string | null;
  credit_consumed: boolean;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const detail = error as Error & {
      code?: unknown;
      response?: unknown;
      responseCode?: unknown;
      status?: unknown;
      statusCode?: unknown;
    };
    const diagnostics = [
      detail.code,
      detail.responseCode,
      detail.statusCode ?? detail.status,
      detail.response,
    ].filter((value) => typeof value === "string" || typeof value === "number");
    return [error.message, ...diagnostics.map(String)].filter(Boolean).join(" · ");
  }
  if (typeof error === "string") return error;
  try { return JSON.stringify(error); } catch { return String(error); }
}

function isProviderThrottle(error: unknown): boolean {
  return /(?:\b4\d{2}\b|4\.7\.\d|too many|rate.?limit|throttl|quota exceeded|try again later)/i.test(errorMessage(error));
}

function isDnsResolutionFailure(error: unknown): boolean {
  return /(?:ENOTFOUND|EAI_AGAIN|name or service not known|failed to lookup address|DNS lookup|could not resolve)/i.test(errorMessage(error));
}

function isAccountConfigurationFailure(error: unknown): boolean {
  return isDnsResolutionFailure(error) ||
    /\b(?:530|535|538|553)\b/.test(errorMessage(error)) ||
    /(?:authentication failed|invalid credentials|auth(?:entication)? (?:failed|error|rejected)|sender (?:address )?rejected|not authorized|account blocked|sender blocked)/i.test(errorMessage(error));
}

function isTemporaryDeliveryFailure(error: unknown): boolean {
  return isProviderThrottle(error) || /(?:\b4\d{2}\b|temporar|timeout|timed out|econn|network|socket|connection (?:reset|refused|closed|aborted|timed out|timeout)|could not connect|failed to connect|dns|name resolution|unreachable|broken pipe|starttls|tls handshake|certificate|ehlo|smtp banner)/i.test(errorMessage(error));
}

function retryAfterSeconds(error: unknown): number | null {
  const match = errorMessage(error).match(/retry(?:-after| after)?[:=]?\s*(\d+)\s*(?:s|sec|seconds)?/i);
  return match ? Math.min(86400, Number(match[1])) : null;
}

function requestedAccountId(payload: Record<string, unknown>): string | undefined {
  for (const value of [payload.account_id, payload.config_id]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function nextUtcCreditReset(): string {
  const reset = new Date();
  reset.setUTCHours(24, 0, 0, 0);
  return reset.toISOString();
}

function nextUtcHour(): string {
  const reset = new Date();
  reset.setUTCHours(reset.getUTCHours() + 1, 0, 0, 0);
  return reset.toISOString();
}

function campaignMimeContent(message: DispatchMessage) {
  if (!message.body.trim()) throw new Error("Email message body cannot be empty.");
  if (message.format === "text") {
    return { text: message.body, isHtml: false };
  }
  const html = sanitizeReplyHtml(message.body);
  const text = htmlToSmtpPlainText(html);
  if (!text.trim()) {
    throw new Error("HTML email needs readable text or descriptive image alt text for its plain-text alternative.");
  }
  return { text, html, isHtml: true };
}

function escapeHtmlAttribute(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;",
  })[character] ?? character);
}

function sanitizeReplyHtml(html: string): string {
  const allowedTags = new Set([
    "a", "b", "blockquote", "body", "br", "caption", "div", "em", "h1", "h2", "h3", "head", "hr",
    "html", "i", "img", "li", "ol", "p", "span", "strong", "style", "table", "tbody", "tfoot", "th", "thead", "tr", "td", "u", "ul",
  ]);
  const voidTags = new Set(["br", "hr", "img"]);
  const allowedAttributes = new Set(["align", "alt", "aria-label", "bgcolor", "border", "cellpadding", "cellspacing", "class", "colspan", "dir", "height", "href", "id", "lang", "rel", "role", "rowspan", "src", "target", "title", "valign", "width"]);
  const allowedStyleProperties = new Set([
    "background", "background-color", "background-image", "background-position", "background-repeat", "background-size",
    "border", "border-bottom", "border-collapse", "border-color", "border-left", "border-radius", "border-right",
    "border-style", "border-top", "border-width", "box-shadow", "box-sizing", "color", "display", "font-family",
    "font-size", "font-style", "font-variant", "font-weight", "height", "letter-spacing", "line-height", "margin",
    "margin-bottom", "margin-left", "margin-right", "margin-top", "max-height", "max-width", "min-height", "min-width",
    "opacity", "overflow", "overflow-wrap", "padding", "padding-bottom", "padding-left", "padding-right", "padding-top",
    "text-align", "text-decoration", "text-indent", "text-transform", "text-underline-offset", "vertical-align",
    "transform", "transition", "white-space", "width", "word-break", "word-wrap",
  ]);
  const sanitizeInlineStyle = (style: string) => style.split(";").flatMap((declaration) => {
    const separator = declaration.indexOf(":");
    if (separator < 1) return [];
    const property = declaration.slice(0, separator).trim().toLowerCase();
    const value = declaration.slice(separator + 1).trim();
    if (!allowedStyleProperties.has(property) || /(?:expression|javascript|@import|[<>])/i.test(value)) return [];
    if (property === "background-image") {
      return /^linear-gradient\([#a-z0-9\s,.%-]+\)$/i.test(value) ||
        /^url\(\s*(['"]?)https:\/\/[^'")\s]+\1\s*\)$/i.test(value)
        ? [`${property}:${value}`]
        : [];
    }
    if (/url\s*\(/i.test(value) && !/^url\(\s*(['"]?)https:\/\/[^'")\s]+\1\s*\)$/i.test(value)) return [];
    return /^[#(),.%!+\w\s/'":*=-]+$/i.test(value) ? [`${property}:${value}`] : [];
  }).join(";");
  const isValidHttpsUrl = (value: string) => {
    try {
      const url = new URL(value);
      return url.protocol === "https:" && Boolean(url.hostname) && !url.username && !url.password;
    } catch {
      return false;
    }
  };
  const isValidMailtoUrl = (value: string) => {
    try {
      const url = new URL(value);
      return url.protocol === "mailto:" && url.pathname.includes("@");
    } catch {
      return false;
    }
  };
  const safeStylesheet = (style: string) => style
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/@import\b[^;]*(?:;|$)/gi, "")
    .replace(/expression\s*\([^)]*\)/gi, "")
    .replace(/url\s*\(\s*(['"]?)\s*javascript:[^)]*\)/gi, "none")
    .replace(/(?:behavior|-moz-binding)\s*:[^;}]+;?/gi, "")
    .replace(/<\/style/gi, "");
  const removeHiddenContent = (source: string) => {
    const stack: Array<{ name: string; hidden: boolean }> = [];
    let output = "";
    let cursor = 0;
    for (const match of source.matchAll(/<\/?([a-z][\w:-]*)\b([^>]*)>/gi)) {
      const index = match.index;
      const tag = match[0];
      const name = match[1].toLowerCase();
      const parentHidden = stack.some((entry) => entry.hidden);
      if (!parentHidden) output += source.slice(cursor, index);
      cursor = index + tag.length;
      if (tag.startsWith("</")) {
        const openIndex = stack.map((entry) => entry.name).lastIndexOf(name);
        if (openIndex >= 0) {
          if (!parentHidden && !stack[openIndex].hidden) output += tag;
          stack.splice(openIndex);
        } else if (!parentHidden) {
          output += tag;
        }
        continue;
      }

      const styleAttribute = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(match[2]);
      const styleValue = styleAttribute?.[1] ?? styleAttribute?.[2] ?? styleAttribute?.[3] ?? "";
      const hasWhiteTextOnWhiteBackground =
        /\bcolor\s*:\s*(?:white|#fff(?:fff)?|rgb\(\s*255\s*,\s*255\s*,\s*255\s*\))/i.test(styleValue) &&
        /\bbackground(?:-color)?\s*:\s*(?:white|#fff(?:fff)?|rgb\(\s*255\s*,\s*255\s*,\s*255\s*\))/i.test(styleValue);
      const hidden = parentHidden ||
        /(?:^|\s)hidden(?:\s|=|$)/i.test(match[2]) ||
        /\baria-hidden\s*=\s*(?:"true"|'true'|true)(?:\s|$)/i.test(match[2]) ||
        /(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|opacity\s*:\s*0(?:[;\s]|$)|font-size\s*:\s*0(?:px|em|rem|pt|%)?(?:[;\s]|$))/i.test(styleValue) ||
        hasWhiteTextOnWhiteBackground;
      if (!hidden) output += tag;
      if (!voidTags.has(name)) stack.push({ name, hidden });
    }
    if (!stack.some((entry) => entry.hidden)) output += source.slice(cursor);
    return output;
  };
  const attributesFor = (tagName: string, source: string): string[] | null => {
    const attributes: string[] = [];
    const attributePattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
    for (const match of source.matchAll(attributePattern)) {
      const name = match[1].toLowerCase();
      const value = match[2] ?? match[3] ?? match[4] ?? "";
      if (name === "style") {
        const safeStyle = sanitizeInlineStyle(value);
        if (safeStyle) attributes.push(`style="${escapeHtmlAttribute(safeStyle)}"`);
      } else if (allowedAttributes.has(name)) {
        if (name === "href" && (tagName !== "a" || (!isValidHttpsUrl(value) && !isValidMailtoUrl(value)))) continue;
        if (name === "src" && (tagName !== "img" || (!/^cid:[a-f0-9]{32}$/i.test(value) && !isValidHttpsUrl(value)))) continue;
        attributes.push(`${name}="${escapeHtmlAttribute(value)}"`);
      }
    }
    if (tagName === "img" && !attributes.some((attribute) => attribute.startsWith("src="))) return null;
    return attributes;
  };
  const activeContentRemoved = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(form|iframe|object|embed|video|audio|canvas)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "")
    .replace(/<!doctype\b[^>]*>/gi, "");
  const sanitizedBody = removeHiddenContent(activeContentRemoved)
    .replace(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi, (_tag, style: string) => {
      const safeStyle = safeStylesheet(style);
      return safeStyle ? `<style>${safeStyle}</style>` : "";
    })
    .replace(/<\/?([a-z][\w:-]*)\b([^>]*)>/gi, (tag, rawName: string, rawAttributes: string) => {
      const name = rawName.toLowerCase();
      if (!allowedTags.has(name)) return "";
      if (tag.startsWith("</")) return voidTags.has(name) ? "" : `</${name}>`;
      const attributes = attributesFor(name, rawAttributes);
      if (!attributes) return "";
      if (name === "img" && !attributes.some((attribute) => attribute.startsWith("alt="))) attributes.push('alt=""');
      return `<${name}${attributes.length ? ` ${attributes.join(" ")}` : ""}>`;
    });
  const openTags: string[] = [];
  let balancedBody = "";
  let cursor = 0;
  const closeOpenTag = (name: string) => {
    const index = openTags.lastIndexOf(name);
    if (index < 0) return "";
    let closing = "";
    while (openTags.length > index) closing += `</${openTags.pop()}>`;
    return closing;
  };
  for (const match of sanitizedBody.matchAll(/<\/?([a-z][\w:-]*)\b[^>]*>/gi)) {
    const index = match.index;
    const tag = match[0];
    const name = match[1].toLowerCase();
    balancedBody += sanitizedBody.slice(cursor, index);
    cursor = index + tag.length;
    if (voidTags.has(name)) {
      balancedBody += tag;
    } else if (tag.startsWith("</")) {
      const indexInStack = openTags.lastIndexOf(name);
      if (indexInStack < 0) continue;
      while (openTags.length > indexInStack + 1) balancedBody += `</${openTags.pop()}>`;
      openTags.pop();
      balancedBody += `</${name}>`;
    } else {
      const implicitCloseTags: Record<string, string[]> = {
        div: ["p"],
        h1: ["p"], h2: ["p"], h3: ["p"],
        li: ["li"],
        p: ["p"],
        td: ["td", "th"],
        th: ["td", "th"],
        tr: ["tr"],
      };
      for (const tagToClose of implicitCloseTags[name] ?? []) {
        balancedBody += closeOpenTag(tagToClose);
      }
      balancedBody += tag;
      openTags.push(name);
    }
  }
  balancedBody += sanitizedBody.slice(cursor);
  while (openTags.length) balancedBody += `</${openTags.pop()}>`;
  let document = balancedBody.trim();
  if (!/<html\b/i.test(document)) {
    document = /<head\b/i.test(document)
      ? `<html>${document}</html>`
      : `<html><head></head><body>${document}</body></html>`;
  }
  if (!/<head\b/i.test(document)) {
    document = document.replace(/<html\b[^>]*>/i, (openingTag) => `${openingTag}<head></head>`);
  }
  if (!/<meta\b[^>]*charset\s*=/i.test(document)) {
    document = document.replace(/<head\b[^>]*>/i, (openingTag) => `${openingTag}<meta charset="UTF-8">`);
  }
  if (!/<body\b/i.test(document)) {
    document = document.replace(/<\/head\s*>/i, "</head><body>");
    document = document.replace(/<\/html\s*>/i, "</body></html>");
  }
  return `<!DOCTYPE html>${document}`;
}

function createSmtpClient(config: SmtpConfig) {
  return createSmtpTransport(config);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, serviceKey);

    const dispatcherSecret = Deno.env.get("SMTP_DISPATCHER_SECRET");
    const isDispatcher = Boolean(dispatcherSecret && req.headers.get("X-Dispatcher-Secret") === dispatcherSecret);
    let userId: string | null = null;
    if (!isDispatcher) {
      const authHeader = req.headers.get("Authorization");
      if (!authHeader) {
        return new Response(JSON.stringify({ error: "Missing auth token" }), {
          status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const token = authHeader.replace(/^Bearer\s+/i, "");
      const { data: userData, error: userError } = await supabase.auth.getUser(token);
      if (userError || !userData.user) {
        return new Response(JSON.stringify({ error: "Invalid auth token" }), {
          status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      userId = userData.user.id;
    }

    const { data: systemSettings, error: settingsError } = await supabase.from("system_settings")
      .select("maintenance_mode").eq("id", 1).single();
    if (settingsError || !systemSettings) {
      return new Response(JSON.stringify({ error: "System settings are unavailable." }), { status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }
    if (systemSettings.maintenance_mode) {
      return new Response(JSON.stringify({ error: "The system is in maintenance mode." }), { status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    const recordContactDelivery = async (
      email: string,
      ownerId: string,
      messageId: string,
      status: "sent" | "failed",
      error?: string
    ) => {
      const normalizedEmail = email.trim().toLowerCase();
      const { data: contact, error: contactError } = await supabase.from("email_contacts")
        .select("id")
        .eq("user_id", ownerId)
        .eq("email", normalizedEmail)
        .maybeSingle();
      if (contactError) throw new Error(`Could not load contact delivery history: ${contactError.message}`);
      if (!contact) return;

      const now = new Date().toISOString();
      const { error: logError } = await supabase.from("email_delivery_log").upsert({
        user_id: ownerId,
        contact_id: contact.id,
        message_id: messageId,
        status,
        error: error ?? null,
        sent_at: now,
      }, { onConflict: "user_id,contact_id,message_id" });
      if (logError) throw new Error(`Could not record email delivery: ${logError.message}`);

      if (status === "sent") {
        const { error: updateError } = await supabase.from("email_contacts")
          .update({ last_sent_at: now, updated_at: now })
          .eq("id", contact.id)
          .eq("user_id", ownerId);
        if (updateError) console.error("Could not update contact send state:", updateError.message);
      }
    };

    const reserveSendSlot = async (smtpConfigId: string) => {
      const { data, error } = await supabase.rpc("reserve_smtp_send_slot", { p_smtp_config_id: smtpConfigId });
      if (error) throw new Error(`SMTP quota reservation failed: ${error.message}`);
      return (Array.isArray(data) ? data[0] : data) as SendSlot | null;
    };

    const releaseSendSlot = async (smtpConfigId: string, releaseReservation = false) => {
      const { error } = await supabase.rpc("release_smtp_send_slot", {
        p_smtp_config_id: smtpConfigId,
        p_release_reservation: releaseReservation,
      });
      if (error) throw new Error(`Could not release the reserved SMTP slot: ${error.message}`);
    };

    const recordDispatchAttempt = async (
      smtpConfigId: string,
      ownerId: string,
      campaignQueueId: string | null,
      recipient: string,
      outcome: "sent" | "failed" | "throttled" | "retrying",
      providerResponse?: string,
      retryAfter?: number | null,
      messageId?: string | null,
      latencyMs?: number | null,
    ) => {
      const { data, error } = await supabase.rpc("record_smtp_dispatch_attempt", {
        p_smtp_config_id: smtpConfigId,
        p_user_id: ownerId,
        p_campaign_queue_id: campaignQueueId,
        p_recipient: recipient,
        p_outcome: outcome,
        p_provider_response: providerResponse ?? null,
        p_retry_after_seconds: retryAfter ?? null,
        p_message_id: messageId ?? null,
        p_latency_ms: latencyMs ?? null,
      });
      if (error) throw new Error(`Could not record SMTP dispatch outcome: ${error.message}`);
      return data;
    };

    const recordBounceEntry = async (
      smtpConfigId: string,
      ownerId: string,
      campaignQueueId: string,
      messageId: string,
      recipient: string,
      failureReason: string,
    ) => {
      try {
        const { error } = await supabase.rpc("record_smtp_bounce_entry", {
          p_user_id: ownerId,
          p_smtp_config_id: smtpConfigId,
          p_campaign_queue_id: campaignQueueId,
          p_message_id: messageId,
          p_recipient: recipient,
          p_failure_reason: failureReason,
        });
        if (error) throw error;
      } catch (error) {
        console.error("Could not add failed delivery to bounce review list:", errorMessage(error));
      }
    };

    const body = await req.json();
    const action: string = body.action || "test";
    if (action === "dispatch_due" && !isDispatcher) {
      return new Response(JSON.stringify({ error: "Dispatcher access is required." }), {
        status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    if (isDispatcher && action !== "dispatch_due") {
      return new Response(JSON.stringify({ error: "The dispatcher may only process due campaigns." }), {
        status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Fetch an explicitly selected account, or the most recently updated enabled account for legacy requests.
    const fetchConfig = async (configId?: string, ownerId = userId) => {
      let query = supabase.from("smtp_configs").select("*");
      if (ownerId) query = query.eq("user_id", ownerId);
      if (configId) {
        query = query.eq("id", configId);
      } else {
        query = query.eq("is_active", true).order("updated_at", { ascending: false });
      }
      const { data, error } = await query.limit(1).maybeSingle();
      if (error || !data) return null;
      return data as SmtpConfig;
    };

    const findConfigIdsByAddress = async (address: string, ownerId: string) => {
      const expectedAddress = address.trim().toLowerCase();
      if (!expectedAddress) return [];
      const matches: string[] = [];
      for (let offset = 0; ; offset += 1000) {
        const { data, error } = await supabase.from("smtp_configs")
          .select("id,from_email")
          .eq("user_id", ownerId)
          .range(offset, offset + 999);
        if (error) throw new Error(`Could not resolve the reply address to an SMTP account: ${error.message}`);
        const rows = data ?? [];
        matches.push(...rows
          .filter((row) => typeof row.from_email === "string" && row.from_email.trim().toLowerCase() === expectedAddress)
          .map((row) => String(row.id)));
        if (rows.length < 1000) break;
      }
      return matches;
    };

    const processStoredReply = async (
      reply: StoredReply,
      thread: Record<string, unknown>,
      config: SmtpConfig,
    ): Promise<{ status: "sent" | "queued" | "failed"; message: string; scheduled_send_at?: string }> => {
      const persist = async (values: Record<string, unknown>) => {
        const { error } = await supabase.from("email_message_replies").update(values)
          .eq("id", reply.id).eq("user_id", reply.user_id);
        if (error) throw new Error(`Could not update reply status: ${error.message}`);
      };
      let slot: SendSlot | null;
      try {
        slot = await reserveSendSlot(config.id);
      } catch (error) {
        const detail = errorMessage(error);
        await persist({
          status: "failed",
          smtp_config_id: config.id,
          scheduled_send_at: null,
          dispatch_lock_until: null,
          error_detail: detail.slice(0, 1000),
        });
        return { status: "failed", message: detail };
      }

      if (!slot?.allowed) {
        const pauseReason = slot?.pause_reason ?? "smtp_unavailable";
        const canQueue = ["hourly_limit", "provider_throttle", "minute_rate", "send_in_progress"].includes(pauseReason);
        const scheduledAt = pauseReason === "hourly_limit"
          ? slot?.retry_at ?? nextUtcHour()
          : slot?.retry_at ?? new Date(Date.now() + 60_000).toISOString();
        const statusMessage = pauseReason === "hourly_limit"
          ? "Queued — SMTP hourly limit reached."
          : pauseReason === "provider_throttle"
            ? "Queued — SMTP provider throttled delivery."
            : "Queued — SMTP send capacity is temporarily busy.";
        await persist({
          status: canQueue ? "queued" : "failed",
          smtp_config_id: config.id,
          scheduled_send_at: canQueue ? scheduledAt : null,
          dispatch_lock_until: null,
          error_detail: statusMessage,
        });
        return {
          status: canQueue ? "queued" : "failed",
          message: canQueue ? `${statusMessage} Scheduled to send at ${scheduledAt}.` : `Reply could not be sent: ${pauseReason}.`,
          ...(canQueue ? { scheduled_send_at: scheduledAt } : {}),
        };
      }

      if (!reply.credit_consumed) {
        const { data: creditData, error: creditError } = await supabase.rpc("consume_user_credits", {
          p_user_id: reply.user_id,
          p_amount: 1,
          p_reason: "smtp_conversation_reply",
          p_reference_id: reply.thread_id,
        });
        const creditResult = Array.isArray(creditData) ? creditData[0] : creditData;
        if (creditError || !creditResult) {
          await releaseSendSlot(config.id, true);
          const detail = "Could not verify credit balance.";
          await persist({ status: "failed", scheduled_send_at: null, dispatch_lock_until: null, error_detail: detail });
          return { status: "failed", message: detail };
        }
        if (!creditResult.allowed) {
          await releaseSendSlot(config.id, true);
          const detail = "Not enough credits to send this reply.";
          await persist({ status: "failed", scheduled_send_at: null, dispatch_lock_until: null, error_detail: detail });
          return { status: "failed", message: detail };
        }
        const { error: creditStateError } = await supabase.from("email_message_replies")
          .update({ credit_consumed: true, smtp_config_id: config.id })
          .eq("id", reply.id).eq("user_id", reply.user_id);
        if (creditStateError) {
          await releaseSendSlot(config.id, true);
          const detail = `Credit was consumed, but reply state could not be saved: ${creditStateError.message}`;
          await persist({ status: "failed", scheduled_send_at: null, dispatch_lock_until: null, error_detail: detail });
          return { status: "failed", message: detail };
        }
      }

      let latestReplyId: string | null = null;
      const { data: latestReply, error: latestReplyError } = await supabase.from("email_message_replies")
        .select("provider_message_id")
        .eq("thread_id", reply.thread_id)
        .neq("id", reply.id)
        .not("provider_message_id", "is", null)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (latestReplyError) {
        await releaseSendSlot(config.id, true);
        const detail = `Could not load the latest conversation message: ${latestReplyError.message}`;
        await persist({ status: "failed", scheduled_send_at: null, dispatch_lock_until: null, error_detail: detail });
        return { status: "failed", message: detail };
      }
      latestReplyId = typeof latestReply?.provider_message_id === "string" ? latestReply.provider_message_id : null;

      const outboundAttachments: Array<{
        filename: string;
        contentType: string;
        content: string;
        encoding: "base64";
        contentID?: string;
      }> = [];
      try {
        for (const attachment of reply.attachments ?? []) {
          const contentType = attachment.contentType.toLowerCase();
          if (!REPLY_ATTACHMENT_TYPES.has(contentType)) {
            throw new Error(`Reply attachment ${attachment.name} has an unsupported content type.`);
          }
          if (attachment.inline && !/^[a-f0-9]{32}$/i.test(attachment.contentId ?? "")) {
            throw new Error(`Inline reply attachment ${attachment.name} has an invalid content ID.`);
          }
          const { data, error } = await supabase.storage.from("message-attachments").download(attachment.storagePath);
          if (error || !data) throw new Error(`Could not load reply attachment ${attachment.name}: ${error?.message ?? "No file returned."}`);
          const bytes = new Uint8Array(await data.arrayBuffer());
          let binary = "";
          for (let offset = 0; offset < bytes.length; offset += 0x8000) {
            binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 0x8000, bytes.length)));
          }
          outboundAttachments.push({
            filename: sanitizeSmtpFilename(attachment.name),
            contentType,
            content: btoa(binary),
            encoding: "base64",
            ...(attachment.inline && attachment.contentId ? { contentID: attachment.contentId } : {}),
          });
        }
      } catch (error) {
        await releaseSendSlot(config.id, true);
        const detail = errorMessage(error);
        await persist({ status: "failed", scheduled_send_at: null, dispatch_lock_until: null, error_detail: detail.slice(0, 1000) });
        return { status: "failed", message: detail };
      }

      const storedMessageId = typeof reply.provider_message_id === "string"
        ? formatSmtpMessageId(reply.provider_message_id)
        : null;
      const messageId = storedMessageId && smtpMessageIdMatchesSender(storedMessageId, config.from_email)
        ? storedMessageId
        : createSmtpMessageId(reply.id, config.from_email);
      if (messageId !== reply.provider_message_id) {
        await persist({ provider_message_id: messageId, smtp_config_id: config.id });
      }
      const sanitizedReplyHtml = reply.body_html ? sanitizeReplyHtml(reply.body_html) : "";
      const sanitizedReplyText = sanitizedReplyHtml ? htmlToSmtpPlainText(sanitizedReplyHtml) : "";
      const replyText = sanitizedReplyHtml
        ? sanitizedReplyText || (reply.attachments?.length ? "Please see the attached file(s)." : "")
        : reply.body_text.trim() || (reply.attachments?.length ? "Please see the attached file(s)." : "");
      if (!replyText.trim()) {
        await releaseSendSlot(config.id, true);
        const detail = "Reply content cannot be empty.";
        await persist({ status: "failed", scheduled_send_at: null, dispatch_lock_until: null, error_detail: detail });
        return { status: "failed", message: detail };
      }
      const threadMessageId = formatSmtpMessageId(String(thread.provider_message_id ?? ""));
      const latestReplyMessageId = formatSmtpMessageId(latestReplyId ?? "");
      const inReplyTo = latestReplyMessageId ?? threadMessageId;
      const references = formatSmtpReferences([
        threadMessageId ?? "",
        latestReplyMessageId ?? "",
      ]);
      if (!inReplyTo || !references) {
        await releaseSendSlot(config.id, true);
        const detail = "The conversation is missing a valid Message-ID, so a threaded reply cannot be sent safely.";
        await persist({ status: "failed", scheduled_send_at: null, dispatch_lock_until: null, error_detail: detail });
        return { status: "failed", message: detail };
      }
      let client: ReturnType<typeof createSmtpClient> | null = null;
      const startedAt = Date.now();
      try {
        client = await createSmtpClient(config);
        console.debug("SMTP sender deliverability checklist:", smtpDeliveryChecklist(
          config.from_email,
          config.username,
          messageId,
          replyText,
          Boolean(sanitizedReplyHtml),
        ));
        await sendSmtpMessage(client, {
          date: formatSmtpDate(),
          from: formatSmtpFromHeader(config.from_email, config.from_name),
          to: normalizeSmtpRecipient(reply.recipient_email),
          replyTo: normalizeSmtpRecipient(String(reply.reply_to_address ?? thread.reply_to_address ?? config.from_email)),
          subject: cleanSmtpHeader(reply.subject ?? `Re: ${String(thread.subject ?? "")}`),
          text: replyText,
          ...(sanitizedReplyHtml ? { html: sanitizedReplyHtml } : {}),
          messageId,
          inReplyTo,
          references,
          ...(outboundAttachments.length ? { attachments: outboundAttachments } : {}),
          headers: {
            "X-NetVantage-Thread-ID": reply.thread_id,
          },
        });
      } catch (error) {
        const detail = errorMessage(error);
        const throttled = isProviderThrottle(error);
        const temporaryFailure = isTemporaryDeliveryFailure(error);
        let retryAt: string | null = null;
        try {
          const result = await recordDispatchAttempt(
            config.id,
            reply.user_id,
            typeof thread.campaign_queue_id === "string" ? thread.campaign_queue_id : null,
            reply.recipient_email,
            throttled ? "throttled" : temporaryFailure ? "retrying" : "failed",
            detail,
            retryAfterSeconds(error),
            typeof thread.message_id === "string" ? thread.message_id : null,
            Date.now() - startedAt,
          );
          retryAt = typeof result === "string" ? result : null;
        } catch (loggingError) {
          console.error("Could not record outbound reply delivery attempt:", errorMessage(loggingError));
        }
        if (throttled || temporaryFailure) {
          retryAt ??= new Date(Date.now() + 60_000).toISOString();
          const statusMessage = throttled
            ? "Queued — SMTP provider throttled delivery."
            : `Queued — temporary SMTP failure: ${detail}`.slice(0, 1000);
          await persist({
            status: "queued",
            smtp_config_id: config.id,
            scheduled_send_at: retryAt,
            dispatch_lock_until: null,
            error_detail: statusMessage,
          });
          return { status: "queued", message: `${statusMessage} Scheduled to send at ${retryAt}.`, scheduled_send_at: retryAt };
        }
        await persist({
          status: "failed",
          smtp_config_id: config.id,
          scheduled_send_at: null,
          dispatch_lock_until: null,
          error_detail: detail.slice(0, 1000),
        });
        return { status: "failed", message: `Reply failed: ${detail}` };
      } finally {
        if (client) {
          try {
            await client.close();
          } catch (closeError) {
            console.warn("SMTP reply outcome was already recorded, but the connection did not close cleanly:", errorMessage(closeError));
          }
        }
      }

      const sentAt = new Date().toISOString();
      const { error: replyUpdateError } = await supabase.from("email_message_replies").update({
        status: "sent",
        smtp_config_id: config.id,
        scheduled_send_at: null,
        dispatch_lock_until: null,
        error_detail: null,
      }).eq("id", reply.id).eq("user_id", reply.user_id);
      if (replyUpdateError) console.error("SMTP reply succeeded but history update failed:", replyUpdateError.message);
      const { error: threadUpdateError } = await supabase.from("email_message_threads").update({
        last_activity_at: sentAt,
        updated_at: sentAt,
      }).eq("id", reply.thread_id);
      if (threadUpdateError) console.error("SMTP reply succeeded but conversation update failed:", threadUpdateError.message);
      try {
        await recordDispatchAttempt(
          config.id,
          reply.user_id,
          typeof thread.campaign_queue_id === "string" ? thread.campaign_queue_id : null,
          reply.recipient_email,
          "sent",
          "250 SMTP DATA accepted by relay.",
          null,
          typeof thread.message_id === "string" ? thread.message_id : null,
          Date.now() - startedAt,
        );
      } catch (loggingError) {
        console.error("SMTP reply succeeded but delivery attempt logging failed:", errorMessage(loggingError));
      }
      return {
        status: "sent",
        message: "SMTP relay accepted the reply; recipient inbox delivery is not confirmed.",
      };
    };

    // Fetch a message
    const fetchMessage = async (messageId: string, ownerId = userId) => {
      const { data, error } = await supabase
        .from("email_messages")
        .select("*")
        .eq("id", messageId)
        .eq("user_id", ownerId)
        .maybeSingle();
      if (error || !data) return null;
      return data as DispatchMessage;
    };

    const createReplyTracking = async (
      item: DispatchCampaign,
      ownerId: string,
      config: SmtpConfig,
      message: DispatchMessage,
      recipient: string,
    ): Promise<{ address: string; threadId: string; messageId: string }> => {
      const normalizedRecipient = normalizeSmtpRecipient(recipient);
      const { data: existingThread, error: existingThreadError } = await supabase.from("email_message_threads")
        .select("id,smtp_config_id,sender_email,reply_to_address,provider_message_id,original_html_template,body,format")
        .eq("campaign_queue_id", item.id)
        .eq("recipient_email", normalizedRecipient)
        .maybeSingle();
      if (existingThreadError) throw new Error(`Could not load the recipient message thread: ${existingThreadError.message}`);
      if (existingThread) {
        const existingMessageId = typeof existingThread.provider_message_id === "string"
          ? formatSmtpMessageId(existingThread.provider_message_id)
          : null;
        const providerMessageId = existingMessageId && smtpMessageIdMatchesSender(existingMessageId, config.from_email)
          ? existingMessageId
          : createSmtpMessageId(existingThread.id, config.from_email);
        const replyToAddress = typeof existingThread.reply_to_address === "string" && existingThread.reply_to_address.trim()
          ? existingThread.reply_to_address
          : config.from_email;
        const preservesReplyToOverride = replyToAddress.toLowerCase() !==
          String(existingThread.sender_email ?? "").trim().toLowerCase();
        const { error: updateError } = await supabase.from("email_message_threads")
          .update({
            smtp_config_id: config.id,
            sender_email: config.from_email,
            reply_to_address: preservesReplyToOverride ? replyToAddress : config.from_email,
            status: "sending",
            provider_message_id: providerMessageId,
            original_html_template: existingThread.original_html_template ??
              (existingThread.format === "html" ? existingThread.body : null),
            updated_at: new Date().toISOString(),
          })
          .eq("id", existingThread.id);
        if (updateError) throw new Error(`Could not update the recipient message thread: ${updateError.message}`);
        return {
          address: preservesReplyToOverride ? replyToAddress : config.from_email,
          threadId: existingThread.id,
          messageId: providerMessageId,
        };
      }

      const address = config.from_email.trim().toLowerCase();
      const { data: contact, error: contactError } = await supabase.from("email_contacts")
        .select("id").eq("user_id", ownerId).eq("email", normalizedRecipient).maybeSingle();
      if (contactError) throw new Error(`Could not prepare reply tracking for this recipient: ${contactError.message}`);
      const threadId = crypto.randomUUID();
      const providerMessageId = createSmtpMessageId(threadId, config.from_email);
      const { error: threadError } = await supabase.from("email_message_threads").insert({
        id: threadId,
        user_id: ownerId,
        campaign_queue_id: item.id,
        message_id: message.id,
        smtp_config_id: config.id,
        contact_id: contact?.id ?? null,
        recipient_email: normalizedRecipient,
        sender_email: config.from_email,
        subject: message.subject,
        body: message.body,
        format: message.format,
        original_html_template: message.format === "html" ? message.body : null,
        html_style_id: message.format === "html" ? message.html_style_id ?? null : null,
        html_source_text: message.format === "html" ? message.html_source_text ?? null : null,
        html_logo_url: message.format === "html" ? message.html_logo_url ?? null : null,
        html_social_links: message.format === "html" ? message.html_social_links ?? {} : {},
        html_signature_text: message.format === "html" ? message.html_signature_text ?? null : null,
        html_footer_link_label: message.format === "html" ? message.html_footer_link_label ?? null : null,
        html_footer_link_url: message.format === "html" ? message.html_footer_link_url ?? null : null,
        status: "sending",
        reply_to_address: address,
        provider_message_id: providerMessageId,
      });
      if (threadError) throw new Error(`Could not create the recipient message thread: ${threadError.message}`);
      return { address, threadId, messageId: providerMessageId };
    };

    if (action === "reply") {
      if (!userId) {
        return new Response(JSON.stringify({ error: "Authentication is required to reply." }), {
          status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const threadId = typeof body.thread_id === "string" ? body.thread_id : "";
      const rawText = typeof body.body === "string" ? body.body.trim() : "";
      const rawHtml = typeof body.html === "string" ? body.html : "";
      if (rawText.length > 20000 || rawHtml.length > 100000) {
        return new Response(JSON.stringify({ error: "Reply text or HTML exceeds the allowed size." }), {
          status: 413, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const replyHtml = rawHtml ? sanitizeReplyHtml(rawHtml) : "";
      const htmlText = replyHtml ? htmlToSmtpPlainText(replyHtml) : "";
      if (!rawText && htmlText.length > 20000) {
        return new Response(JSON.stringify({ error: "Reply text exceeds the 20,000-character limit." }), {
          status: 413, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const replyBody = rawText || htmlText;
      const rawAttachments = Array.isArray(body.attachments) ? body.attachments : [];
      const attachments: Array<{
        filename: string;
        contentType: string;
        content: string;
        encoding: "base64";
        contentID?: string;
      }> = [];
      let totalAttachmentBytes = 0;
      if (rawAttachments.length > 10) {
        return new Response(JSON.stringify({ error: "A reply can include at most 10 attachments." }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      for (const item of rawAttachments) {
        if (!item || typeof item !== "object") {
          return new Response(JSON.stringify({ error: "An attachment is malformed." }), {
            status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        const attachment = item as Record<string, unknown>;
        const contentType = typeof attachment.contentType === "string" ? attachment.contentType.toLowerCase() : "";
        const content = typeof attachment.base64 === "string" ? attachment.base64 : "";
        const id = typeof attachment.id === "string" ? attachment.id : "";
        const name = typeof attachment.name === "string" ? attachment.name : "";
        if (!REPLY_ATTACHMENT_TYPES.has(contentType) || !/^[a-f0-9]{32}$/i.test(id) ||
            !/^[A-Za-z0-9+/]*={0,2}$/.test(content) || content.length % 4 !== 0) {
          return new Response(JSON.stringify({ error: "An attachment has an unsupported type or invalid content." }), {
            status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        const estimatedBytes = Math.floor(content.length * 3 / 4) - (content.endsWith("==") ? 2 : content.endsWith("=") ? 1 : 0);
        if (estimatedBytes < 1 || estimatedBytes > 4 * 1024 * 1024 || totalAttachmentBytes + estimatedBytes > 6 * 1024 * 1024) {
          return new Response(JSON.stringify({ error: "Attachments must be no larger than 4 MB each and 6 MB total." }), {
            status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        totalAttachmentBytes += estimatedBytes;
        const filename = name.replace(/[^A-Za-z0-9._ -]/g, "_").slice(0, 120) || "attachment";
        const inline = attachment.inline === true && contentType.startsWith("image/");
        attachments.push({
          filename,
          contentType,
          content,
          encoding: "base64",
          ...(inline ? { contentID: id } : {}),
        });
      }
      if (!threadId || (!replyBody && !attachments.length)) {
        return new Response(JSON.stringify({ error: "Choose a conversation and enter a reply." }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const { data: thread, error: threadError } = await supabase.from("email_message_threads")
        .select("*").eq("id", threadId).eq("user_id", userId).maybeSingle();
      if (threadError || !thread) {
        return new Response(JSON.stringify({ error: "Conversation not found." }), {
          status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      let recipientEmail: string;
      try {
        recipientEmail = normalizeSmtpRecipient(String(thread.recipient_email ?? ""));
      } catch (error) {
        return new Response(JSON.stringify({ error: errorMessage(error) }), {
          status: 422, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const { data: latestInboundReply, error: inboundRouteError } = await supabase.from("email_message_replies")
        .select("smtp_config_id,received_at_address")
        .eq("thread_id", thread.id)
        .eq("direction", "inbound")
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (inboundRouteError) {
        return new Response(JSON.stringify({ error: `Could not resolve the SMTP account for this conversation: ${inboundRouteError.message}` }), {
          status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const threadConfigId = typeof thread.smtp_config_id === "string" ? thread.smtp_config_id : null;
      let replyConfigId = typeof latestInboundReply?.smtp_config_id === "string"
        ? latestInboundReply.smtp_config_id
        : null;
      if (!replyConfigId && typeof latestInboundReply?.received_at_address === "string") {
        const receivedAddressConfigIds = await findConfigIdsByAddress(latestInboundReply.received_at_address, userId);
        if (receivedAddressConfigIds.length > 1) {
          return new Response(JSON.stringify({ error: "Multiple SMTP accounts use the address that received the latest reply. Resolve the duplicate address before replying." }), {
            status: 409, headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        replyConfigId = receivedAddressConfigIds[0] ?? null;
        if (!replyConfigId) {
          return new Response(JSON.stringify({ error: "The SMTP account that received the latest reply is unavailable. Reconnect that account before replying." }), {
            status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
      }
      if (!replyConfigId) {
        const replyToAddress = String(thread.reply_to_address ?? "").trim();
        const routeAddress = replyToAddress || String(thread.sender_email ?? "").trim();
        if (routeAddress) {
          const replyToConfigIds = await findConfigIdsByAddress(routeAddress, userId);
          if (replyToConfigIds.length > 1) {
            return new Response(JSON.stringify({ error: "Multiple SMTP accounts use this conversation's Reply-To address. Resolve the duplicate address before replying." }), {
              status: 409, headers: { ...corsHeaders, "Content-Type": "application/json" },
            });
          }
          replyConfigId = replyToConfigIds[0] ?? null;
        }
      }
      replyConfigId ??= threadConfigId;
      if (!replyConfigId) {
        return new Response(JSON.stringify({ error: "This conversation has no identifiable SMTP route. Reconnect or associate its original SMTP account before replying." }), {
          status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const config = await fetchConfig(replyConfigId, userId);
      if (!config) {
        return new Response(JSON.stringify({
          error: replyConfigId
            ? "The SMTP account linked to this conversation or its latest reply is unavailable. Reconnect that exact account before replying."
            : "Configure an active SMTP account before replying.",
        }), {
          status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const replyId = crypto.randomUUID();
      const replySubject = /^re\s*:/i.test(thread.subject) ? thread.subject : `Re: ${thread.subject}`;
      const requestedHtmlStyleId = typeof body.html_style_id === "string" && HTML_EMAIL_STYLE_IDS.has(body.html_style_id)
        ? body.html_style_id
        : null;
      const attachmentMetadata: Array<{
        name: string;
        contentType: string;
        size: number;
        inline: boolean;
        storagePath: string;
        contentId?: string;
      }> = [];
      const uploadedAttachmentPaths: string[] = [];
      for (const [index, attachment] of attachments.entries()) {
        const binary = atob(attachment.content);
        const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
        const storagePath = `${userId}/${thread.id}/${replyId}/${index}-${crypto.randomUUID()}`;
        const { error: uploadError } = await supabase.storage.from("message-attachments").upload(
          storagePath,
          bytes,
          { contentType: attachment.contentType, upsert: false },
        );
        if (uploadError) {
          if (uploadedAttachmentPaths.length) {
            const { error: cleanupError } = await supabase.storage.from("message-attachments").remove(uploadedAttachmentPaths);
            if (cleanupError) console.error("Could not clean up partially uploaded reply attachments:", cleanupError.message);
          }
          return new Response(JSON.stringify({ error: `Could not store attachment ${attachment.filename}: ${uploadError.message}` }), {
            status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        uploadedAttachmentPaths.push(storagePath);
        attachmentMetadata.push({
          name: attachment.filename,
          contentType: attachment.contentType,
          size: bytes.byteLength,
          inline: Boolean(attachment.contentID),
          storagePath,
          ...(attachment.contentID ? { contentId: attachment.contentID } : {}),
        });
      }
      const replyRecord = {
        id: replyId,
        thread_id: thread.id,
        user_id: userId,
        direction: "outbound",
        status: "sending",
        smtp_config_id: config.id,
        reply_to_address: String(thread.reply_to_address ?? config.from_email),
        dispatch_lock_until: new Date(Date.now() + 5 * 60_000).toISOString(),
        sender_email: config.from_email,
        recipient_email: recipientEmail,
        subject: replySubject,
        body_text: replyBody,
        body_html: replyHtml || null,
        attachments: attachmentMetadata,
        credit_consumed: false,
      };
      const replyStyleId = requestedHtmlStyleId ?? (typeof thread.html_style_id === "string" ? thread.html_style_id : null);
      const insertReply = (includeStyleMetadata: boolean) => supabase.from("email_message_replies")
        .insert({
          ...replyRecord,
          ...(includeStyleMetadata ? { html_style_id: replyStyleId } : {}),
        })
        .select("*")
        .single();
      let { data: savedReply, error: saveReplyError } = await insertReply(true);
      if (saveReplyError?.code === "42703" && /html_style_id/i.test(saveReplyError.message)) {
        console.warn("Could not store reply HTML style metadata because the database column is unavailable; retrying without optional metadata.");
        ({ data: savedReply, error: saveReplyError } = await insertReply(false));
      }
      if (saveReplyError || !savedReply) {
        if (uploadedAttachmentPaths.length) {
          const { error: cleanupError } = await supabase.storage.from("message-attachments").remove(uploadedAttachmentPaths);
          if (cleanupError) console.error("Could not clean up attachments after saving the reply failed:", cleanupError.message);
        }
        const detail = saveReplyError?.message;
        return new Response(JSON.stringify({
          error: detail
            ? `Could not save your reply before sending: ${detail}`
            : "Could not save your reply before sending.",
        }), {
          status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const replyResult = await processStoredReply(savedReply as StoredReply, thread as Record<string, unknown>, config);
      if (replyResult.status === "failed") {
        return new Response(JSON.stringify({ success: false, reply_id: replyId, error: replyResult.message }), {
          status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({
        success: true,
        reply_id: replyId,
        queued: replyResult.status === "queued",
        scheduled_send_at: replyResult.scheduled_send_at,
        message: replyResult.message,
      }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    if (action === "retry_reply") {
      if (!userId) {
        return new Response(JSON.stringify({ error: "Authentication is required to resend a reply." }), {
          status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const replyId = typeof body.reply_id === "string" ? body.reply_id : "";
      const { data: failedReply, error: replyError } = await supabase.from("email_message_replies")
        .select("*")
        .eq("id", replyId)
        .eq("user_id", userId)
        .eq("direction", "outbound")
        .eq("status", "failed")
        .maybeSingle();
      if (replyError || !failedReply) {
        return new Response(JSON.stringify({ error: replyError?.message ?? "Failed reply not found or already being processed." }), {
          status: replyError ? 500 : 409, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const { data: thread, error: threadError } = await supabase.from("email_message_threads")
        .select("*").eq("id", failedReply.thread_id).eq("user_id", userId).maybeSingle();
      if (threadError || !thread) {
        return new Response(JSON.stringify({ error: threadError?.message ?? "Reply conversation not found." }), {
          status: threadError ? 500 : 404, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const replyConfigId = typeof failedReply.smtp_config_id === "string" && failedReply.smtp_config_id
        ? failedReply.smtp_config_id
        : typeof thread.smtp_config_id === "string"
          ? thread.smtp_config_id
          : null;
      let retryConfigId = replyConfigId;
      if (!retryConfigId) {
        const routeAddress = String(failedReply.reply_to_address ?? thread.reply_to_address ?? thread.sender_email ?? "").trim();
        const routeConfigIds = await findConfigIdsByAddress(routeAddress, userId);
        if (routeConfigIds.length > 1) {
          return new Response(JSON.stringify({ error: "Multiple SMTP accounts match this failed reply's route. Resolve the duplicate address before resending." }), {
            status: 409, headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        retryConfigId = routeConfigIds[0] ?? null;
      }
      if (!retryConfigId) {
        return new Response(JSON.stringify({ error: "This failed reply has no identifiable SMTP route. Reconnect or associate its original SMTP account before resending." }), {
          status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const config = await fetchConfig(retryConfigId, userId);
      if (!config) {
        return new Response(JSON.stringify({
          error: "The SMTP account used for this reply is unavailable. Reconnect that exact account before resending.",
        }), {
          status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const { data: retryReply, error: claimError } = await supabase.from("email_message_replies")
        .update({
          status: "sending",
          smtp_config_id: config.id,
          sender_email: config.from_email,
          scheduled_send_at: null,
          dispatch_lock_until: new Date(Date.now() + 5 * 60_000).toISOString(),
          error_detail: null,
        })
        .eq("id", replyId)
        .eq("user_id", userId)
        .eq("status", "failed")
        .select("*")
        .maybeSingle();
      if (claimError || !retryReply) {
        return new Response(JSON.stringify({ error: claimError?.message ?? "Reply is already being processed." }), {
          status: claimError ? 500 : 409, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const result = await processStoredReply(retryReply as StoredReply, thread as Record<string, unknown>, config);
      if (result.status === "failed") {
        return new Response(JSON.stringify({ success: false, reply_id: replyId, error: result.message }), {
          status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({
        success: true,
        reply_id: replyId,
        queued: result.status === "queued",
        scheduled_send_at: result.scheduled_send_at,
        message: result.message,
      }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    if (action === "delete_reply") {
      if (!userId) {
        return new Response(JSON.stringify({ error: "Authentication is required to delete a reply." }), {
          status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const replyId = typeof body.reply_id === "string" ? body.reply_id : "";
      const { data: reply, error: replyError } = await supabase.from("email_message_replies")
        .select("id,attachments")
        .eq("id", replyId)
        .eq("user_id", userId)
        .eq("direction", "outbound")
        .eq("status", "failed")
        .maybeSingle();
      if (replyError || !reply) {
        return new Response(JSON.stringify({ error: replyError?.message ?? "Failed reply not found or already being processed." }), {
          status: replyError ? 500 : 409, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const paths = Array.isArray(reply.attachments)
        ? reply.attachments.flatMap((attachment: { storagePath?: unknown }) =>
          typeof attachment.storagePath === "string" ? [attachment.storagePath] : [])
        : [];
      const { data: deleted, error: deleteError } = await supabase.from("email_message_replies").delete()
        .eq("id", replyId).eq("user_id", userId).eq("direction", "outbound").eq("status", "failed")
        .select("id").maybeSingle();
      if (deleteError || !deleted) {
        return new Response(JSON.stringify({ error: deleteError?.message ?? "Reply was not deleted because it is no longer failed." }), {
          status: deleteError ? 500 : 409, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      let cleanupWarning: string | null = null;
      if (paths.length) {
        const { error: storageError } = await supabase.storage.from("message-attachments").remove(paths);
        if (storageError) {
          cleanupWarning = `Reply was deleted, but attachment cleanup failed: ${storageError.message}`;
          console.error(cleanupWarning);
        }
      }
      return new Response(JSON.stringify({ success: true, reply_id: replyId, message: cleanupWarning ?? "Failed reply deleted." }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const processClaimedReply = async (reply: StoredReply) => {
      const { data: thread, error: threadError } = await supabase.from("email_message_threads")
        .select("*").eq("id", reply.thread_id).eq("user_id", reply.user_id).maybeSingle();
      if (threadError || !thread) {
        const detail = threadError?.message ?? "Reply conversation no longer exists.";
        const { error: updateError } = await supabase.from("email_message_replies").update({
          status: "failed",
          dispatch_lock_until: null,
          error_detail: detail,
        }).eq("id", reply.id).eq("user_id", reply.user_id);
        if (updateError) console.error("Could not fail an orphaned queued reply:", updateError.message);
        return { success: false, reply_id: reply.id, message: detail };
      }
      let replyConfigId = reply.smtp_config_id ??
        (typeof thread.smtp_config_id === "string" ? thread.smtp_config_id : null);
      if (!replyConfigId) {
        const routeAddress = String(reply.reply_to_address ?? thread.reply_to_address ?? thread.sender_email ?? "").trim();
        try {
          const routeConfigIds = await findConfigIdsByAddress(routeAddress, reply.user_id);
          replyConfigId = routeConfigIds.length === 1 ? routeConfigIds[0] : null;
          if (routeConfigIds.length > 1) throw new Error("Multiple SMTP accounts match this queued reply's route.");
        } catch (error) {
          const detail = errorMessage(error);
          const { error: updateError } = await supabase.from("email_message_replies").update({
            status: "failed",
            dispatch_lock_until: null,
            error_detail: detail.slice(0, 1000),
          }).eq("id", reply.id).eq("user_id", reply.user_id);
          if (updateError) console.error("Could not fail a queued reply with an ambiguous SMTP route:", updateError.message);
          return { success: false, reply_id: reply.id, message: detail };
        }
      }
      const config = replyConfigId ? await fetchConfig(replyConfigId, reply.user_id) : null;
      if (!config) {
        const detail = replyConfigId
          ? "The SMTP account linked to this queued reply is unavailable."
          : "This queued reply has no identifiable SMTP route.";
        const { error: updateError } = await supabase.from("email_message_replies").update({
          status: "failed",
          dispatch_lock_until: null,
          error_detail: detail,
        }).eq("id", reply.id).eq("user_id", reply.user_id);
        if (updateError) console.error("Could not fail a queued reply with no SMTP account:", updateError.message);
        return { success: false, reply_id: reply.id, message: detail };
      }
      try {
        const result = await processStoredReply(reply, thread as Record<string, unknown>, config);
        return { success: result.status !== "failed", reply_id: reply.id, ...result };
      } catch (error) {
        const detail = errorMessage(error);
        const { error: updateError } = await supabase.from("email_message_replies").update({
          status: "failed",
          dispatch_lock_until: null,
          scheduled_send_at: null,
          error_detail: detail.slice(0, 1000),
        }).eq("id", reply.id).eq("user_id", reply.user_id);
        if (updateError) console.error("Could not persist queued reply failure:", updateError.message);
        return { success: false, reply_id: reply.id, message: detail };
      }
    };

    const processCampaign = async (item: DispatchCampaign) => {
      const ownerId = String(item.user_id);
      const config = await fetchConfig(item.smtp_config_id, ownerId);
      if (!config) {
        await supabase.from("campaign_queue").update({ status: "failed", error: "SMTP config not found", dispatch_lock_until: null }).eq("id", item.id);
        return { success: false, message: "SMTP config not found for campaign." };
      }
      const message = await fetchMessage(item.message_id, ownerId);
      if (!message) {
        await supabase.from("campaign_queue").update({ status: "failed", error: "Message not found", dispatch_lock_until: null }).eq("id", item.id);
        return { success: false, message: "Message not found for campaign." };
      }

      const recipients: string[] = item.recipients ?? [];
      let sent = 0;
      let failed = 0;
      let attempts = 0;
      let nextBatchAt: string | null = null;
      let dispatchError: string | null = null;
      const bookkeepingWarnings: string[] = [];
      let client: ReturnType<typeof createSmtpClient> | null = null;
      const startIndex = item.total_sent + item.total_failed;
      const remaining = recipients.slice(startIndex);
      if (remaining.length === 0) {
        await supabase.from("campaign_queue").update({ status: "completed", dispatch_lock_until: null, next_batch_at: null }).eq("id", item.id);
        return { success: true, message: "Campaign completed.", is_complete: true };
      }
      try {
        for (const recipient of remaining.slice(0, 100)) {
          const { data: priorAttempt, error: priorAttemptError } = await supabase.from("smtp_dispatch_attempts")
            .select("id,outcome")
            .eq("campaign_queue_id", item.id)
            .eq("recipient", recipient)
            .order("id", { ascending: false })
            .limit(1)
            .maybeSingle();
          if (priorAttemptError) throw new Error(`Could not check prior SMTP attempts: ${priorAttemptError.message}`);
          const { data: priorThread, error: priorThreadError } = await supabase.from("email_message_threads")
            .select("status,sent_at")
            .eq("campaign_queue_id", item.id)
            .eq("recipient_email", recipient.trim().toLowerCase())
            .maybeSingle();
          if (priorThreadError) throw new Error(`Could not check recipient delivery history: ${priorThreadError.message}`);
          if (priorAttempt?.outcome === "sent" || priorThread?.sent_at || ["sent", "delivered", "replied"].includes(priorThread?.status ?? "")) {
            sent++;
            continue;
          }
          if (priorAttempt?.outcome === "failed") {
            failed++;
            continue;
          }
          const priorRetry = priorAttempt?.outcome === "retrying" || priorAttempt?.outcome === "throttled";

          const slot = await reserveSendSlot(config.id);
          if (!slot?.allowed) {
            nextBatchAt = slot?.retry_at ?? new Date(Date.now() + 60_000).toISOString();
            const retryLabel = new Date(nextBatchAt).toLocaleString();
            dispatchError = slot?.pause_reason === "hourly_limit"
              ? `Hourly limit reached (${slot.hourly_used}/${slot.hourly_limit}). Throttled to protect your SMTP — automatically resuming at ${retryLabel}.`
              : slot?.pause_reason === "provider_throttle"
                ? `SMTP provider rate limit reached. Remaining messages are throttled; retrying automatically at ${retryLabel}.`
                : slot?.pause_reason === "connection_error"
                  ? `SMTP connection is temporarily unavailable. The queued batch will retry with backoff at ${retryLabel}.`
                  : slot?.pause_reason === "send_in_progress"
                    ? `Another message is currently sending through this SMTP account. Queue will continue at ${retryLabel}.`
                    : `SMTP per-minute safety pace reached. Automatically resuming at ${retryLabel}.`;
            break;
          }

          if (!priorRetry) {
            const { data: creditData, error: creditError } = await supabase.rpc("consume_user_credits", {
              p_user_id: ownerId,
              p_amount: 1,
              p_reason: "smtp_delivery_attempt",
              p_reference_id: item.id,
            });
            const creditResult = Array.isArray(creditData) ? creditData[0] : creditData;
            if (creditError || !creditResult) {
              await releaseSendSlot(config.id, true);
              throw new Error("Could not verify credit balance.");
            }
            if (!creditResult.allowed) {
              await releaseSendSlot(config.id, true);
              nextBatchAt = nextUtcCreditReset();
              dispatchError = `Daily credits exhausted. Campaign resumes at ${new Date(nextBatchAt).toLocaleString()}.`;
              break;
            }
          }

          attempts++;
          let replyTracking: { address: string; threadId: string; messageId: string } | null = null;
          let latencyMs = 0;
          let sendStartedAt: number | null = null;
          try {
            if (!client) client = await createSmtpClient(config);
            replyTracking = await createReplyTracking(item, ownerId, config, message, recipient);
            sendStartedAt = Date.now();
            const content = campaignMimeContent(message);
            console.debug("SMTP sender deliverability checklist:", smtpDeliveryChecklist(
              config.from_email,
              config.username,
              replyTracking.messageId,
              content.text,
              content.isHtml,
            ));
            await sendSmtpMessage(client, {
              date: formatSmtpDate(),
              from: formatSmtpFromHeader(config.from_email, config.from_name),
              replyTo: normalizeSmtpRecipient(replyTracking.address),
              to: normalizeSmtpRecipient(recipient),
              subject: cleanSmtpHeader(message.subject),
              text: content.text,
              ...(content.isHtml ? { html: content.html } : {}),
              messageId: replyTracking.messageId,
              headers: {
                "X-NetVantage-Thread-ID": replyTracking.threadId,
              },
            });
            latencyMs = Date.now() - sendStartedAt;
            const sentAt = new Date().toISOString();
            const { error: threadUpdateError } = await supabase.from("email_message_threads")
              .update({ status: "sent", sent_at: sentAt, last_activity_at: sentAt, updated_at: sentAt })
              .eq("id", replyTracking.threadId);
            if (threadUpdateError) {
              console.error("Could not mark message thread as sent:", threadUpdateError.message);
              bookkeepingWarnings.push(`${recipient}: SMTP accepted the message, but its thread status could not be updated.`);
            }
            sent++;
          } catch (error) {
            if (sendStartedAt !== null) latencyMs = Math.max(0, Date.now() - sendStartedAt);
            const providerMessage = errorMessage(error);
            if (replyTracking) {
              await supabase.from("email_message_threads")
                .update({ status: "queued", updated_at: new Date().toISOString() })
                .eq("id", replyTracking.threadId);
            }
            if (isAccountConfigurationFailure(error)) {
              const retryAt = await recordDispatchAttempt(
                config.id, ownerId, item.id, recipient, "retrying", providerMessage,
                retryAfterSeconds(error), message.id, latencyMs,
              );
              nextBatchAt = typeof retryAt === "string" ? retryAt : new Date(Date.now() + 60_000).toISOString();
              dispatchError = isDnsResolutionFailure(error)
                ? `SMTP hostname lookup failed: ${providerMessage}. Retry scheduled for ${new Date(nextBatchAt).toLocaleString()}.`
                : `SMTP authentication or sender policy rejected this account: ${providerMessage}. Check the account settings before retrying at ${new Date(nextBatchAt).toLocaleString()}.`;
              break;
            }
            if (isTemporaryDeliveryFailure(error)) {
              if (isProviderThrottle(error)) {
                const pauseUntil = await recordDispatchAttempt(
                  config.id, ownerId, item.id, recipient, "throttled", providerMessage, retryAfterSeconds(error), message.id, latencyMs,
                );
                nextBatchAt = typeof pauseUntil === "string" ? pauseUntil : new Date(Date.now() + 60_000).toISOString();
                dispatchError = `Provider throttled delivery. Retry scheduled for ${new Date(nextBatchAt).toLocaleString()}.`;
              } else {
                try {
                  const pauseUntil = await recordDispatchAttempt(config.id, ownerId, item.id, recipient, "retrying", providerMessage, retryAfterSeconds(error), message.id, latencyMs);
                  nextBatchAt = typeof pauseUntil === "string" ? pauseUntil : new Date(Date.now() + 60_000).toISOString();
                  dispatchError = `SMTP connection error. The remaining queue is retained and will retry with backoff at ${new Date(nextBatchAt).toLocaleString()}.`;
                } catch (loggingError) {
                  console.error("Could not record SMTP connection retry:", errorMessage(loggingError));
                  nextBatchAt = new Date(Date.now() + 60_000).toISOString();
                  dispatchError = `SMTP connection error. The remaining queue will retry automatically at ${new Date(nextBatchAt).toLocaleString()}.`;
                }
              }
              break;
            }
            if (replyTracking) {
              const { error: threadUpdateError } = await supabase.from("email_message_threads")
                .update({ status: "failed", updated_at: new Date().toISOString() })
                .eq("id", replyTracking.threadId);
              if (threadUpdateError) console.error("Could not mark message thread as failed:", threadUpdateError.message);
            }
            try {
              await recordDispatchAttempt(config.id, ownerId, item.id, recipient, "failed", providerMessage, null, message.id, latencyMs);
            } catch (loggingError) {
              console.error("Could not record failed SMTP attempt:", errorMessage(loggingError));
            }
            try {
              await recordContactDelivery(recipient, ownerId, message.id, "failed", providerMessage);
            } catch (loggingError) {
              console.error("Could not update contact delivery status:", errorMessage(loggingError));
            }
            await recordBounceEntry(config.id, ownerId, item.id, message.id, recipient, providerMessage);
            failed++;
            continue;
          }

          try {
            await recordDispatchAttempt(config.id, ownerId, item.id, recipient, "sent", "250 SMTP DATA accepted by relay.", null, message.id, latencyMs);
          } catch (error) {
            console.error("SMTP relay accepted the message, but its attempt record failed:", errorMessage(error));
            bookkeepingWarnings.push(`${recipient}: SMTP accepted the message, but its per-recipient delivery attempt could not be recorded.`);
          }
          try {
            await recordContactDelivery(recipient, ownerId, message.id, "sent");
          } catch (error) {
            console.error("SMTP relay accepted the message, but contact history failed:", errorMessage(error));
            bookkeepingWarnings.push(`${recipient}: SMTP accepted the message, but contact delivery history could not be updated.`);
          }
        }
      } catch (error) {
        dispatchError = errorMessage(error);
        nextBatchAt = new Date(Date.now() + 60_000).toISOString();
      } finally {
        if (client) {
          try {
            await client.close();
          } catch (closeError) {
            console.warn("SMTP campaign outcome was already recorded, but the connection did not close cleanly:", errorMessage(closeError));
          }
        }
      }

      const totalSent = item.total_sent + sent;
      const totalFailed = item.total_failed + failed;
      if (bookkeepingWarnings.length > 0) {
        dispatchError ??= `SMTP relay accepted delivery, but some per-recipient history updates failed: ${bookkeepingWarnings.slice(0, 3).join(" ")}`;
      }
      const isComplete = totalSent + totalFailed >= recipients.length;
      const retryAt = isComplete ? null : nextBatchAt ?? new Date(Date.now() + 60_000).toISOString();
      const { error: progressUpdateError } = await supabase.from("campaign_queue").update({
        status: isComplete ? "completed" : "sending",
        total_sent: totalSent,
        total_failed: totalFailed,
        last_batch_at: attempts > 0 ? new Date().toISOString() : item.last_batch_at,
        next_batch_at: retryAt,
        dispatch_lock_until: null,
        error: dispatchError,
        updated_at: new Date().toISOString(),
      }).eq("id", item.id);
      if (progressUpdateError) {
        throw new Error(`Could not persist campaign queue progress: ${progressUpdateError.message}`);
      }

      return {
        success: true,
        sent,
        failed,
        total_sent: totalSent,
        total_failed: totalFailed,
        total_recipients: recipients.length,
        is_complete: isComplete,
        next_batch_at: retryAt,
        message: dispatchError ??
          `Adaptive dispatch: SMTP relay accepted ${sent} message${sent === 1 ? "" : "s"}, ${failed} failed${isComplete ? ". Campaign complete." : ". Next attempt scheduled automatically."}`,
      };
    };

    const processClaimedCampaign = async (item: DispatchCampaign) => {
      try {
        return await processCampaign(item);
      } catch (error) {
        const detail = errorMessage(error);
        const retryAt = new Date(Date.now() + 60_000).toISOString();
        const { error: unlockError } = await supabase.from("campaign_queue").update({
          status: "sending",
          next_batch_at: retryAt,
          dispatch_lock_until: null,
          error: `Dispatch recovered after an unexpected error: ${detail}`.slice(0, 1000),
          updated_at: new Date().toISOString(),
        }).eq("id", item.id).eq("user_id", item.user_id);
        if (unlockError) console.error("Could not release a failed campaign dispatch lock:", unlockError.message);
        return {
          success: false,
          message: `Campaign dispatch failed and was scheduled to retry: ${detail}`,
          next_batch_at: retryAt,
        };
      }
    };

    // --- TEST CONNECTION ---
    if (action === "test") {
      const config = await fetchConfig(requestedAccountId(body));
      if (!config) {
        return new Response(JSON.stringify({ error: "No SMTP configuration found. Please save your settings first." }), {
          status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      let testRecipient: string;
      try {
        testRecipient = normalizeSmtpRecipient(
          typeof body.test_recipient === "string" ? body.test_recipient : config.from_email,
        );
      } catch (error) {
        return new Response(JSON.stringify({ error: errorMessage(error) }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const ownerId = userId!;
      const slot = await reserveSendSlot(config.id);
      if (!slot?.allowed) {
        return new Response(JSON.stringify({ error: "SMTP provider rate limit reached.", retry_at: slot?.retry_at }), {
          status: 429, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const { data: creditData, error: creditError } = await supabase.rpc("consume_user_credits", {
        p_user_id: ownerId,
        p_amount: 1,
        p_reason: "smtp_test_email",
      });
      const creditResult = Array.isArray(creditData) ? creditData[0] : creditData;
      if (creditError || !creditResult) {
        await releaseSendSlot(config.id, true);
        return new Response(JSON.stringify({ error: "Could not verify credit balance." }), {
          status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      if (!creditResult.allowed) {
        await releaseSendSlot(config.id, true);
        return new Response(JSON.stringify({ error: "Not enough credits to send a test email.", credits_remaining: creditResult.total_remaining }), {
          status: 402, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      let client: ReturnType<typeof createSmtpClient> | null = null;
      const testSendStartedAt = Date.now();
      try {
        client = await createSmtpClient(config);
        const testContent = "This is a test message from NetVantage. The SMTP relay accepted this message; inbox delivery is not confirmed. Inbox placement also depends on recipient policy and sender-domain SPF, DKIM, DMARC, and reverse DNS.";
        const messageId = createSmtpMessageId(crypto.randomUUID(), config.from_email);
        console.debug("SMTP sender deliverability checklist:", smtpDeliveryChecklist(
          config.from_email,
          config.username,
          messageId,
          testContent,
          false,
        ));
        await sendSmtpMessage(client, {
          date: formatSmtpDate(),
          from: formatSmtpFromHeader(config.from_email, config.from_name),
          to: testRecipient,
          replyTo: normalizeSmtpRecipient(config.from_email),
          subject: "NetVantage SMTP Test",
          text: testContent,
          messageId,
        });
        const latencyMs = Date.now() - testSendStartedAt;
        let message = `SMTP relay accepted the test message to ${testRecipient}; inbox delivery is not confirmed. Verify sender-domain SPF, DKIM, DMARC, and reverse DNS for inbox placement.`;
        try {
          await recordDispatchAttempt(
            config.id,
            ownerId,
            null,
            testRecipient,
            "sent",
            "250 SMTP DATA accepted by relay.",
            null,
            null,
            latencyMs,
          );
        } catch (loggingError) {
          console.error("SMTP test message was accepted, but its attempt record failed:", errorMessage(loggingError));
          message += " The SMTP attempt history could not be updated.";
        }
        try {
          await client.close();
        } catch (closeError) {
          console.warn("SMTP test message was accepted, but its connection did not close cleanly:", errorMessage(closeError));
        }
        return new Response(JSON.stringify({ success: true, message }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      } catch (err) {
        const providerMessage = errorMessage(err);
        try {
          await recordDispatchAttempt(
            config.id,
            ownerId,
            null,
            testRecipient,
            isProviderThrottle(err) ? "throttled" : isTemporaryDeliveryFailure(err) ? "retrying" : "failed",
            providerMessage,
            retryAfterSeconds(err),
            null,
            Date.now() - testSendStartedAt,
          );
        } catch (loggingError) {
          console.error("SMTP test failed and its attempt record could not be saved:", errorMessage(loggingError));
        }
        if (client) {
          try { await client.close(); } catch (closeError) {
            console.warn("Could not close SMTP connection after test failure:", errorMessage(closeError));
          }
        }
        return new Response(JSON.stringify({ error: `SMTP connection failed: ${errorMessage(err)}` }), {
          status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    // Queue all campaigns so the adaptive dispatcher regulates every recipient.
    if (action === "send") {
      const config = await fetchConfig(requestedAccountId(body));
      if (!config) {
        return new Response(JSON.stringify({ error: "No active SMTP configuration found." }), {
          status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      if (!config.is_active) {
        return new Response(JSON.stringify({ error: "Enable this SMTP account in SMTP settings before selecting it for a new campaign." }), {
          status: 409, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const message = await fetchMessage(body.message_id);
      if (!message) {
        return new Response(JSON.stringify({ error: "Email message not found." }), {
          status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      try {
        campaignMimeContent(message);
      } catch (error) {
        return new Response(JSON.stringify({ error: errorMessage(error) }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      if (!Array.isArray(body.recipients) || body.recipients.length === 0 ||
          !body.recipients.every((recipient: unknown) => typeof recipient === "string")) {
        return new Response(JSON.stringify({ error: "No recipients provided." }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const recipients = body.recipients as string[];
      const ownerId = userId!;
      let uniqueRecipients: string[];
      try {
        uniqueRecipients = [...new Set(recipients.map(normalizeSmtpRecipient))];
      } catch (error) {
        return new Response(JSON.stringify({ error: errorMessage(error) }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      if (uniqueRecipients.length === 0) {
        return new Response(JSON.stringify({ error: "No valid recipients provided." }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      let scheduledAt: Date | null = null;
      if (body.scheduledAt !== undefined && body.scheduledAt !== null) {
        if (typeof body.scheduledAt !== "string") {
          return new Response(JSON.stringify({ error: "Scheduled send time must be a valid date and time." }), {
            status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        scheduledAt = new Date(body.scheduledAt);
        if (!Number.isFinite(scheduledAt.getTime()) || scheduledAt.getTime() <= Date.now()) {
          return new Response(JSON.stringify({ error: "Choose a future date and time for scheduled delivery." }), {
            status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
      }
      const { data: creditData, error: creditError } = await supabase.rpc("consume_user_credits", {
        p_user_id: ownerId,
        p_amount: 1,
        p_reason: "campaign_schedule",
        p_reference_id: message.id,
      });
      const creditResult = Array.isArray(creditData) ? creditData[0] : creditData;
      if (creditError || !creditResult) {
        return new Response(JSON.stringify({ error: "Could not verify credit balance." }), {
          status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      if (!creditResult.allowed) {
        return new Response(JSON.stringify({ error: "Not enough credits to schedule this campaign.", credits_remaining: creditResult.total_remaining }), {
          status: 402, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const campaignChunkSize = 20000;
      const campaignCount = Math.ceil(uniqueRecipients.length / campaignChunkSize);
      const requestedBatchLabel = typeof body.batchLabel === "string" ? body.batchLabel.trim().slice(0, 100) : "";
      const campaignRows = Array.from({ length: campaignCount }, (_, index) => {
        const chunkLabel = campaignCount > 1
          ? `${requestedBatchLabel || "Campaign"} (${index + 1}/${campaignCount})`
          : requestedBatchLabel || null;
        return {
          user_id: ownerId,
          message_id: message.id,
          smtp_config_id: config.id,
          recipients: uniqueRecipients.slice(index * campaignChunkSize, (index + 1) * campaignChunkSize),
          source_batch_id: typeof body.sourceBatchId === "string" ? body.sourceBatchId : null,
          batch_label: chunkLabel,
          status: "queued",
          batch_size: 100,
          next_batch_at: scheduledAt?.toISOString() ?? new Date().toISOString(),
        };
      });
      const { data: campaigns, error } = await supabase.from("campaign_queue").insert(campaignRows).select("id");
      if (error || !campaigns || campaigns.length !== campaignCount) {
        return new Response(JSON.stringify({ error: "Could not queue campaign for adaptive dispatch." }), {
          status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      let immediateDispatch: unknown = null;
      let dispatchWarning: string | null = null;
      if (!scheduledAt && campaigns[0]) {
        const dispatchStartedAt = new Date().toISOString();
        const { data: claimedCampaign, error: claimError } = await supabase.from("campaign_queue")
          .update({ dispatch_lock_until: new Date(Date.now() + 5 * 60_000).toISOString() })
          .eq("id", campaigns[0].id)
          .eq("user_id", ownerId)
          .eq("status", "queued")
          .lte("next_batch_at", dispatchStartedAt)
          .is("dispatch_lock_until", null)
          .select("*")
          .maybeSingle();
        if (claimError) {
          dispatchWarning = `Immediate dispatch could not claim the safely queued campaign: ${claimError.message}`;
        } else if (claimedCampaign) {
          immediateDispatch = await processClaimedCampaign(claimedCampaign as DispatchCampaign);
        }
      }
      return new Response(JSON.stringify({
        success: true,
        total: uniqueRecipients.length,
        queued_campaigns: campaignCount,
        immediate_dispatch: immediateDispatch,
        dispatch_warning: dispatchWarning,
        credits_remaining: creditResult.total_remaining,
        message: scheduledAt
          ? `Scheduled ${uniqueRecipients.length} recipients to start at ${scheduledAt.toISOString()}. Delivery will follow the selected SMTP provider's limits.`
          : dispatchWarning
            ? `Queued ${uniqueRecipients.length} recipients. ${dispatchWarning} The persistent dispatcher will retry automatically.`
            : `Queued ${uniqueRecipients.length} recipients and started adaptive dispatch immediately across ${campaignCount} queue${campaignCount === 1 ? "" : "s"}. Delivery will follow the active SMTP account’s adaptive capacity.`,
      }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    if (action === "process_queue") {
      const { data: queueItems, error } = await supabase.rpc("claim_due_smtp_campaigns", {
        p_user_id: userId!,
        p_limit: 1,
      });
      if (error) {
        return new Response(JSON.stringify({ error: "Could not claim a due campaign." }), {
          status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      if (!queueItems?.length) {
        const { data: replies, error: replyError } = await supabase.rpc("claim_due_smtp_replies", {
          p_user_id: userId!,
          p_limit: 1,
        });
        if (replyError) {
          return new Response(JSON.stringify({ error: `Could not claim a due reply: ${replyError.message}` }), {
            status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        if (replies?.length) {
          return new Response(JSON.stringify(await processClaimedReply(replies[0] as StoredReply)), {
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ success: true, message: "No queued batches to process." }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify(await processClaimedCampaign(queueItems[0])), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (action === "dispatch_due") {
      const { data: queueItems, error } = await supabase.rpc("claim_due_smtp_campaigns", {
        p_user_id: null,
        p_limit: 25,
      });
      if (error) {
        return new Response(JSON.stringify({ error: "Could not claim due campaigns." }), {
          status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const results: unknown[] = [];
      for (const item of (queueItems ?? []) as DispatchCampaign[]) {
        results.push(await processClaimedCampaign(item));
      }
      const { data: dueReplies, error: replyError } = await supabase.rpc("claim_due_smtp_replies", {
        p_user_id: null,
        p_limit: 25,
      });
      if (replyError) {
        return new Response(JSON.stringify({
          success: false,
          processed: results.length,
          results,
          reply_error: `Could not claim due SMTP replies: ${replyError.message}`,
        }), { status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
      const replyResults: unknown[] = [];
      for (const reply of (dueReplies ?? []) as StoredReply[]) {
        replyResults.push(await processClaimedReply(reply));
      }
      return new Response(JSON.stringify({
        success: true,
        processed: results.length + replyResults.length,
        campaign_results: results,
        reply_results: replyResults,
      }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    return new Response(JSON.stringify({ error: "Unknown action. Use test, send, process_queue, or dispatch_due." }), {
      status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: errorMessage(err) || "Internal server error" }), {
      status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
