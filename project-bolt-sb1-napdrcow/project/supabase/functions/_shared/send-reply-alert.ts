import type { SupabaseClient } from "npm:@supabase/supabase-js@2.57.4";
import {
  cleanSmtpHeader,
  createSmtpMessageId,
  formatSmtpDate,
  formatSmtpFromHeader,
  normalizeSmtpRecipient,
  smtpDeliveryChecklist,
} from "./smtp-message.ts";
import { createSmtpTransport, sendSmtpMessage } from "./smtp-transport.ts";

function stringValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  return "";
}

interface SmtpConfig {
  host: string;
  port: number;
  encryption: string;
  username: string;
  password: string;
  from_email: string;
  from_name: string | null;
}

export async function sendReplyAlert(
  supabase: SupabaseClient,
  thread: Record<string, unknown>,
  reply: Record<string, unknown>,
): Promise<void> {
  const userId = stringValue(thread.user_id);
  const smtpConfigId = stringValue(reply.smtp_config_id) || stringValue(thread.smtp_config_id);
  let query = supabase.from("smtp_configs").select("*").eq("user_id", userId);
  if (smtpConfigId) query = query.eq("id", smtpConfigId);
  else query = query.eq("is_active", true).order("updated_at", { ascending: false }).limit(1);
  const initialResult = await query.maybeSingle();
  const config = initialResult.data as SmtpConfig | null;
  if (initialResult.error) throw new Error(`Could not load the SMTP account for the reply alert: ${initialResult.error.message}`);
  if (!config) {
    throw new Error(smtpConfigId
      ? "The SMTP account linked to this reply is unavailable for reply alerts."
      : "No active SMTP configuration is available for reply alerts.");
  }

  const appUrl = Deno.env.get("APP_URL")?.trim().replace(/\/+$/, "");
  const link = appUrl ? `\n\nOpen the conversation: ${appUrl}/messages` : "\n\nOpen NetVantage and visit Messages to respond.";
  const subject = `New lead reply: ${stringValue(thread.subject) || "(no subject)"}`;
  const content = [
    `A lead replied to your message.`,
    ``,
    `From: ${stringValue(reply.sender_email)}`,
    `To: ${stringValue(thread.sender_email)}`,
    `Subject: ${stringValue(reply.subject) || stringValue(thread.subject)}`,
    `Received: ${new Date(stringValue(reply.created_at)).toLocaleString()}`,
    ``,
    stringValue(reply.body_text).slice(0, 10000),
    link,
  ].join("\n");
  const messageId = createSmtpMessageId(crypto.randomUUID(), config.from_email);
  const client = createSmtpTransport(config);
  try {
    console.debug("SMTP sender deliverability checklist:", smtpDeliveryChecklist(
      config.from_email,
      config.username,
      messageId,
      content,
      false,
    ));
    await sendSmtpMessage(client, {
      date: formatSmtpDate(),
      from: formatSmtpFromHeader(config.from_email, config.from_name),
      to: normalizeSmtpRecipient(stringValue(thread.sender_email)),
      replyTo: normalizeSmtpRecipient(config.from_email),
      subject: cleanSmtpHeader(subject),
      text: content,
      messageId,
      headers: {
        "X-NetVantage-Thread-ID": cleanSmtpHeader(stringValue(thread.id)),
      },
    });
  } finally {
    try {
      await client.close();
    } catch (error) {
      console.warn("Could not close SMTP connection after reply alert:", error instanceof Error ? error.message : String(error));
    }
  }
}
