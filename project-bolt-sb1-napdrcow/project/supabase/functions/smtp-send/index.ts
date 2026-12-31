import { createClient } from "npm:@supabase/supabase-js@2.57.4";
import { SMTPClient } from "https://deno.land/x/denomailer@1.6.0/mod.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

const HTML_EMAIL_STYLE_IDS = new Set([
  "executive-clean", "dark-obsidian", "gradient-hero", "minimalist-editorial", "social-footer",
  "compact-notice", "warm-newsletter", "split-feature", "invoice-receipt", "announcement-banner",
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

function htmlToPlainText(html: string): string {
  return html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<\/(p|div|li|h[1-6]|tr)\s*>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[\t ]+/g, " ")
    .replace(/\n\s*\n+/g, "\n\n")
    .trim();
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

function textEmailHtml(text: string): string {
  return `<div><pre style="font-family:Arial,sans-serif;white-space:pre-wrap">${escapeHtmlAttribute(text)}</pre></div>`;
}

function cleanHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function formatFromHeader(config: SmtpConfig): string {
  const email = cleanHeaderValue(config.from_email).replace(/[<>]/g, "");
  const name = config.from_name ? cleanHeaderValue(config.from_name).replace(/\\/g, "\\\\").replace(/"/g, "\\\"") : "";
  return name ? `"${name}" <${email}>` : email;
}

function createMessageId(id: string, fromEmail: string): string {
  const candidateDomain = cleanHeaderValue(fromEmail).toLowerCase().split("@").at(-1) ?? "";
  const domain = candidateDomain.includes(".") && /^[a-z0-9.-]+$/.test(candidateDomain)
    ? candidateDomain
    : "netvantage.local";
  return `<${id}@${domain}>`;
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
  const doctype = html.match(/<!doctype\b[^>]*>/i)?.[0] ?? "";
  const safeStylesheet = (style: string) => style
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/@import\b[^;]*(?:;|$)/gi, "")
    .replace(/expression\s*\([^)]*\)/gi, "")
    .replace(/url\s*\(\s*(['"]?)\s*javascript:[^)]*\)/gi, "none")
    .replace(/(?:behavior|-moz-binding)\s*:[^;}]+;?/gi, "")
    .replace(/<\/style/gi, "");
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
        if (name === "href" && (tagName !== "a" || !/^(https?:|mailto:)/i.test(value))) continue;
        if (name === "src" && (tagName !== "img" || (!/^cid:[a-f0-9]{32}$/i.test(value) && !/^https:\/\/[^<>\s]+$/i.test(value)))) continue;
        attributes.push(`${name}="${escapeHtmlAttribute(value)}"`);
      }
    }
    if (tagName === "img" && !attributes.some((attribute) => attribute.startsWith("src="))) return null;
    return attributes;
  };
  const sanitizedBody = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi, (_tag, style: string) => {
      const safeStyle = safeStylesheet(style);
      return safeStyle ? `<style>${safeStyle}</style>` : "";
    })
    .replace(/<!doctype\b[^>]*>/gi, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "")
    .replace(/<\/?([a-z][\w:-]*)\b([^>]*)>/gi, (tag, rawName: string, rawAttributes: string) => {
      const name = rawName.toLowerCase();
      if (!allowedTags.has(name)) return "";
      if (tag.startsWith("</")) return voidTags.has(name) ? "" : `</${name}>`;
      const attributes = attributesFor(name, rawAttributes);
      if (!attributes) return "";
      return `<${name}${attributes.length ? ` ${attributes.join(" ")}` : ""}>`;
    });
  return `${doctype}${sanitizedBody}`;
}

async function createSmtpClient(config: SmtpConfig): Promise<SMTPClient> {
  const client = new SMTPClient({
    connection: {
      hostname: config.host,
      port: config.port,
      tls: config.encryption.toLowerCase() === "ssl",
      auth: { username: config.username, password: config.password },
    },
    debug: { noStartTLS: config.encryption.toLowerCase() === "none" },
  });
  return client;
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

    // Fetch the user's active SMTP config
    const fetchConfig = async (configId?: string, ownerId = userId) => {
      let query = supabase.from("smtp_configs").select("*");
      if (ownerId) query = query.eq("user_id", ownerId);
      if (configId) {
        query = query.eq("id", configId);
      } else {
        query = query.eq("is_active", true);
      }
      const { data, error } = await query.maybeSingle();
      if (error || !data) return null;
      return data as SmtpConfig;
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
          const { data, error } = await supabase.storage.from("message-attachments").download(attachment.storagePath);
          if (error || !data) throw new Error(`Could not load reply attachment ${attachment.name}: ${error?.message ?? "No file returned."}`);
          const bytes = new Uint8Array(await data.arrayBuffer());
          let binary = "";
          for (let offset = 0; offset < bytes.length; offset += 0x8000) {
            binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 0x8000, bytes.length)));
          }
          outboundAttachments.push({
            filename: attachment.name,
            contentType: attachment.contentType,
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

      const messageId = reply.provider_message_id ?? createMessageId(reply.id, config.from_email);
      if (!reply.provider_message_id) await persist({ provider_message_id: messageId, smtp_config_id: config.id });
      let client: SMTPClient | null = null;
      const startedAt = Date.now();
      try {
        client = await createSmtpClient(config);
        await client.send({
          from: formatFromHeader(config),
          to: reply.recipient_email,
          replyTo: cleanHeaderValue(String(thread.reply_to_address ?? config.from_email)),
          subject: reply.subject ?? `Re: ${String(thread.subject ?? "")}`,
          content: reply.body_text,
          html: reply.body_html ? sanitizeReplyHtml(reply.body_html) : textEmailHtml(reply.body_text),
          ...(outboundAttachments.length ? { attachments: outboundAttachments } : {}),
          inReplyTo: (latestReplyId ?? String(thread.provider_message_id ?? "")) || undefined,
          references: [String(thread.provider_message_id ?? ""), latestReplyId ?? ""].filter(Boolean).join(" ") || undefined,
          headers: {
            "Message-ID": messageId,
            "Date": new Date().toUTCString(),
            "MIME-Version": "1.0",
            "X-NetVantage-Thread-ID": reply.thread_id,
          },
        });
      } catch (error) {
        const detail = errorMessage(error);
        const throttled = isProviderThrottle(error);
        let retryAt: string | null = null;
        try {
          const result = await recordDispatchAttempt(
            config.id,
            reply.user_id,
            typeof thread.campaign_queue_id === "string" ? thread.campaign_queue_id : null,
            reply.recipient_email,
            throttled ? "throttled" : isTemporaryDeliveryFailure(error) ? "retrying" : "failed",
            detail,
            retryAfterSeconds(error),
            typeof thread.message_id === "string" ? thread.message_id : null,
            Date.now() - startedAt,
          );
          retryAt = typeof result === "string" ? result : null;
        } catch (loggingError) {
          console.error("Could not record outbound reply delivery attempt:", errorMessage(loggingError));
        }
        if (throttled) {
          retryAt ??= new Date(Date.now() + 60_000).toISOString();
          const statusMessage = "Queued — SMTP provider throttled delivery.";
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
          try { await client.close(); } catch { /* SMTP send outcome is already recorded. */ }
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
          "Conversation reply accepted by SMTP relay.",
          null,
          typeof thread.message_id === "string" ? thread.message_id : null,
          Date.now() - startedAt,
        );
      } catch (loggingError) {
        console.error("SMTP reply succeeded but delivery attempt logging failed:", errorMessage(loggingError));
      }
      return { status: "sent", message: "Reply sent." };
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
      const normalizedRecipient = recipient.trim().toLowerCase();
      const { data: existingThread, error: existingThreadError } = await supabase.from("email_message_threads")
        .select("id,reply_to_address,provider_message_id,original_html_template,body,format")
        .eq("campaign_queue_id", item.id)
        .eq("recipient_email", normalizedRecipient)
        .maybeSingle();
      if (existingThreadError) throw new Error(`Could not load the recipient message thread: ${existingThreadError.message}`);
      if (existingThread) {
        const providerMessageId = existingThread.provider_message_id || createMessageId(existingThread.id, config.from_email);
        const { error: updateError } = await supabase.from("email_message_threads")
          .update({
            status: "sending",
            provider_message_id: providerMessageId,
            original_html_template: existingThread.original_html_template ??
              (existingThread.format === "html" ? existingThread.body : null),
            updated_at: new Date().toISOString(),
          })
          .eq("id", existingThread.id);
        if (updateError) throw new Error(`Could not update the recipient message thread: ${updateError.message}`);
        return { address: existingThread.reply_to_address, threadId: existingThread.id, messageId: providerMessageId };
      }

      const address = config.from_email.trim().toLowerCase();
      const { data: contact, error: contactError } = await supabase.from("email_contacts")
        .select("id").eq("user_id", ownerId).eq("email", normalizedRecipient).maybeSingle();
      if (contactError) throw new Error(`Could not prepare reply tracking for this recipient: ${contactError.message}`);
      const threadId = crypto.randomUUID();
      const providerMessageId = createMessageId(threadId, config.from_email);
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
      const htmlText = replyHtml ? htmlToPlainText(replyHtml) : "";
      if (!rawText && htmlText.length > 20000) {
        return new Response(JSON.stringify({ error: "Reply text exceeds the 20,000-character limit." }), {
          status: 413, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const replyBody = rawText || htmlText;
      const rawAttachments = Array.isArray(body.attachments) ? body.attachments : [];
      const supportedTypes = new Set([
        "image/jpeg", "image/png", "image/gif", "image/webp",
        "application/pdf", "text/plain", "text/csv", "application/msword",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      ]);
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
        if (!supportedTypes.has(contentType) || !/^[a-f0-9]{32}$/i.test(id) ||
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
      const config = await fetchConfig(thread.smtp_config_id, userId) ?? await fetchConfig(undefined, userId);
      if (!config) {
        return new Response(JSON.stringify({ error: "Configure an active SMTP account before replying." }), {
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
      const { data: savedReply, error: saveReplyError } = await supabase.from("email_message_replies").insert({
        id: replyId,
        thread_id: thread.id,
        user_id: userId,
        direction: "outbound",
        status: "sending",
        smtp_config_id: config.id,
        dispatch_lock_until: new Date(Date.now() + 5 * 60_000).toISOString(),
        sender_email: config.from_email,
        recipient_email: thread.recipient_email,
        subject: replySubject,
        body_text: replyBody,
        body_html: replyHtml || null,
        html_style_id: requestedHtmlStyleId ?? (typeof thread.html_style_id === "string" ? thread.html_style_id : null),
        attachments: attachmentMetadata,
        credit_consumed: false,
      }).select("*").single();
      if (saveReplyError || !savedReply) {
        if (uploadedAttachmentPaths.length) {
          const { error: cleanupError } = await supabase.storage.from("message-attachments").remove(uploadedAttachmentPaths);
          if (cleanupError) console.error("Could not clean up attachments after saving the reply failed:", cleanupError.message);
        }
        return new Response(JSON.stringify({ error: "Could not save your reply before sending." }), {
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
      const config = await fetchConfig(undefined, userId) ?? await fetchConfig(failedReply.smtp_config_id, userId);
      if (!config) {
        return new Response(JSON.stringify({ error: "Configure an active SMTP account before resending." }), {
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
      const config = await fetchConfig(reply.smtp_config_id ?? undefined, reply.user_id) ??
        await fetchConfig(undefined, reply.user_id);
      if (!config) {
        const detail = "No active SMTP account is available for this queued reply.";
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
      let client: SMTPClient | null = null;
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
            const messageDate = new Date();
            await client.send({
              from: formatFromHeader(config),
              replyTo: cleanHeaderValue(replyTracking.address),
              to: recipient,
              subject: message.subject,
              content: message.format === "html" ? htmlToPlainText(message.body) : message.body,
              html: message.format === "html" ? message.body : textEmailHtml(message.body),
              headers: {
                "Message-ID": replyTracking.messageId,
                "Date": messageDate.toUTCString(),
                "MIME-Version": "1.0",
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
                ? `SMTP hostname lookup failed. Verify the configured host’s A/AAAA records and sender-domain MX/SPF before retrying at ${new Date(nextBatchAt).toLocaleString()}.`
                : `SMTP authentication or sender policy rejected this account. It is quarantined after repeated errors and will retry at ${new Date(nextBatchAt).toLocaleString()}.`;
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
            await recordDispatchAttempt(config.id, ownerId, item.id, recipient, "sent", "SMTP relay accepted the message.", null, message.id, latencyMs);
          } catch (error) {
            console.error("SMTP delivery succeeded but its attempt record failed:", errorMessage(error));
            bookkeepingWarnings.push(`${recipient}: SMTP accepted the message, but its per-recipient delivery attempt could not be recorded.`);
          }
          try {
            await recordContactDelivery(recipient, ownerId, message.id, "sent");
          } catch (error) {
            console.error("SMTP delivery succeeded but contact history failed:", errorMessage(error));
            bookkeepingWarnings.push(`${recipient}: SMTP accepted the message, but contact delivery history could not be updated.`);
          }
        }
      } catch (error) {
        dispatchError = errorMessage(error);
        nextBatchAt = new Date(Date.now() + 60_000).toISOString();
      } finally {
        if (client) {
          try { await client.close(); } catch { /* ignore */ }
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
        message: dispatchError ?? `Adaptive dispatch: ${sent} sent, ${failed} failed${isComplete ? ". Campaign complete." : ". Next attempt scheduled automatically."}`,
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
      const config = await fetchConfig(body.config_id);
      if (!config) {
        return new Response(JSON.stringify({ error: "No SMTP configuration found. Please save your settings first." }), {
          status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" },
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

      let client: SMTPClient | null = null;
      const testSendStartedAt = Date.now();
      try {
        client = await createSmtpClient(config);
        // deno-mailer connects lazily; sending a no-op won't work, so we just try connecting
        // We'll send a test email to the from address itself
        await client.send({
          from: config.from_name ? `${config.from_name} <${config.from_email}>` : config.from_email,
          to: config.from_email,
          subject: "NetVantage SMTP Test",
          content: "This is a test message from NetVantage. Your SMTP configuration is working correctly.",
        });
        await recordDispatchAttempt(config.id, ownerId, null, config.from_email, "sent", "SMTP relay accepted the test email.", null, null, Date.now() - testSendStartedAt);
        await client.close();
        return new Response(JSON.stringify({ success: true, message: "Test email sent successfully to " + config.from_email }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      } catch (err) {
        const providerMessage = errorMessage(err);
        await recordDispatchAttempt(
          config.id,
          ownerId,
          null,
          config.from_email,
          isProviderThrottle(err) ? "throttled" : isTemporaryDeliveryFailure(err) ? "retrying" : "failed",
          providerMessage,
          retryAfterSeconds(err),
          null,
          Date.now() - testSendStartedAt,
        );
        if (client) { try { await client.close(); } catch { /* ignore */ } }
        return new Response(JSON.stringify({ error: `SMTP connection failed: ${errorMessage(err)}` }), {
          status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
    }

    // Queue all campaigns so the adaptive dispatcher regulates every recipient.
    if (action === "send") {
      const config = await fetchConfig(body.config_id);
      if (!config) {
        return new Response(JSON.stringify({ error: "No active SMTP configuration found." }), {
          status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const message = await fetchMessage(body.message_id);
      if (!message) {
        return new Response(JSON.stringify({ error: "Email message not found." }), {
          status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const recipients: string[] = body.recipients || [];
      if (recipients.length === 0) {
        return new Response(JSON.stringify({ error: "No recipients provided." }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const ownerId = userId!;
      const uniqueRecipients = [...new Set(recipients.map((recipient) => recipient.trim().toLowerCase()).filter(Boolean))];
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
