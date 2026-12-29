import { createClient } from "npm:@supabase/supabase-js@2.57.4";
import { simpleParser } from "npm:mailparser@3.9.0";
import { storeInboundReply, type InboundEmail } from "../_shared/inbound-reply.ts";

interface SmtpConfig {
  id: string;
  user_id: string;
  from_email: string;
  inbound_webhook_token: string;
}

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Email-Webhook-Token",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function stringValue(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number") return String(value);
  if (value && typeof value === "object") {
    const item = value as Record<string, unknown>;
    if (typeof item.address === "string") return item.address.trim();
    if (typeof item.email === "string") return item.email.trim();
  }
  return "";
}

function emailAddress(value: unknown): string {
  const source = stringValue(value);
  const bracketed = source.match(/<([^<>]+)>/);
  return (bracketed?.[1] ?? source).trim().toLowerCase();
}

function messageIds(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(messageIds);
  const source = stringValue(value);
  if (!source) return [];
  const matches = source.match(/<[^<>]+>/g);
  return (matches ?? [source]).map((id) => id.trim()).filter(Boolean);
}

async function fallbackMessageId(email: Omit<InboundEmail, "providerMessageId">): Promise<string> {
  const stableInput = JSON.stringify(email);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(stableInput));
  const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `<reply-${hex}@internal.netvantage>`;
}

async function parseRawEmail(source: Uint8Array): Promise<InboundEmail> {
  const parsed = await simpleParser(source);
  const senderEmail = emailAddress(parsed.from?.value?.[0]?.address);
  if (!senderEmail) throw new Error("The inbound message has no sender address.");
  const email: Omit<InboundEmail, "providerMessageId"> = {
    senderEmail,
    subject: parsed.subject ?? "",
    bodyText: parsed.text ?? "",
    bodyHtml: typeof parsed.html === "string" ? parsed.html : null,
    inReplyTo: messageIds(parsed.inReplyTo),
    references: messageIds(parsed.references).reverse(),
  };
  return { ...email, providerMessageId: parsed.messageId?.trim() || await fallbackMessageId(email) };
}

async function parseJsonEmail(payload: Record<string, unknown>): Promise<InboundEmail> {
  const raw = stringValue(payload.raw_email ?? payload.raw);
  if (raw) return parseRawEmail(new TextEncoder().encode(raw));
  const headers = payload.headers && typeof payload.headers === "object"
    ? payload.headers as Record<string, unknown>
    : {};
  const senderEmail = emailAddress(payload.from ?? payload.sender ?? payload.sender_email ?? payload.from_email);
  if (!senderEmail) throw new Error("The JSON message must include a sender email address.");
  const bodyHtml = stringValue(payload.html ?? payload.body_html).slice(0, 50000);
  const email: Omit<InboundEmail, "providerMessageId"> = {
    senderEmail,
    subject: stringValue(payload.subject),
    bodyText: (stringValue(payload.text ?? payload.body_text ?? payload.body)
      || bodyHtml.replace(/<[^>]*>/g, " ").replace(/&nbsp;/gi, " ")).slice(0, 20000),
    bodyHtml: bodyHtml || null,
    inReplyTo: messageIds(payload.in_reply_to ?? payload.inReplyTo ?? headers["in-reply-to"] ?? headers["In-Reply-To"]),
    references: messageIds(payload.references ?? headers.references ?? headers.References).reverse(),
  };
  const providerMessageId = stringValue(payload.message_id ?? payload.messageId ?? headers["message-id"] ?? headers["Message-ID"]);
  return { ...email, providerMessageId: providerMessageId || await fallbackMessageId(email) };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ error: "Method not allowed." }, 405);

  const token = req.headers.get("X-Email-Webhook-Token")?.trim();
  if (!token) return jsonResponse({ error: "An email webhook token is required." }, 401);
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceRoleKey) return jsonResponse({ error: "The internal reply service is not configured." }, 503);

  const contentLength = Number(req.headers.get("content-length") ?? 0);
  if (contentLength > 2_000_000) return jsonResponse({ error: "Inbound message exceeds the 2 MB limit." }, 413);

  const supabase = createClient(supabaseUrl, serviceRoleKey);
  const { data: configData, error: configError } = await supabase.from("smtp_configs")
    .select("id,user_id,from_email,inbound_webhook_token")
    .eq("inbound_webhook_token", token)
    .maybeSingle();
  if (configError) return jsonResponse({ error: "Could not verify the email webhook token." }, 503);
  if (!configData) return jsonResponse({ error: "Invalid email webhook token." }, 401);

  let email: InboundEmail;
  try {
    const contentType = req.headers.get("content-type")?.toLowerCase() ?? "";
    if (contentType.includes("message/rfc822") || contentType.startsWith("text/plain")) {
      const source = new Uint8Array(await req.arrayBuffer());
      if (source.length > 2_000_000) return jsonResponse({ error: "Inbound message exceeds the 2 MB limit." }, 413);
      email = await parseRawEmail(source);
    } else {
      const body = await req.text();
      if (new TextEncoder().encode(body).length > 2_000_000) {
        return jsonResponse({ error: "Inbound message exceeds the 2 MB limit." }, 413);
      }
      const payload = JSON.parse(body);
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        return jsonResponse({ error: "The JSON body must be an email object." }, 400);
      }
      email = await parseJsonEmail(payload as Record<string, unknown>);
    }
  } catch (error) {
    return jsonResponse({ error: error instanceof Error ? error.message : "Could not parse the inbound message." }, 400);
  }

  try {
    const result = await storeInboundReply(supabase, configData as SmtpConfig, email);
    if (result.status === "unmatched") return jsonResponse({ error: "No conversation matched the reply headers." }, 404);
    if (result.status === "sender_mismatch") return jsonResponse({ error: "The sender does not match the conversation recipient." }, 403);
    if (result.status === "conflict") return jsonResponse({ error: "The message identifier is already attached to another conversation." }, 409);
    return jsonResponse({ received: true, duplicate: result.duplicate, thread_id: result.threadId });
  } catch (error) {
    console.error("Internal email reply webhook failed:", error instanceof Error ? error.message : "Unknown error.");
    return jsonResponse({ error: "Could not store the inbound reply." }, 500);
  }
});
