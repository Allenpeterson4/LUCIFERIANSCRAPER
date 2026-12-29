import type { SupabaseClient } from "npm:@supabase/supabase-js@2.57.4";
import { SMTPClient } from "https://deno.land/x/denomailer@1.6.0/mod.ts";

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
  supabase: SupabaseClient<any, any, any, any, any>,
  thread: Record<string, unknown>,
  reply: Record<string, unknown>,
): Promise<void> {
  const userId = stringValue(thread.user_id);
  const smtpConfigId = stringValue(thread.smtp_config_id);
  let query = supabase.from("smtp_configs").select("*").eq("user_id", userId);
  if (smtpConfigId) query = query.eq("id", smtpConfigId);
  else query = query.eq("is_active", true);
  let { data: configData, error } = await query.maybeSingle();
  let config = configData as SmtpConfig | null;
  if ((!config || error) && smtpConfigId) {
    const fallback = await supabase.from("smtp_configs").select("*").eq("user_id", userId).eq("is_active", true).maybeSingle();
    config = fallback.data as SmtpConfig | null;
    error = fallback.error;
  }
  if (error || !config) throw new Error("No SMTP configuration is available for reply alerts.");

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
  const client = new SMTPClient({
    connection: {
      hostname: config.host,
      port: config.port,
      tls: String(config.encryption).toLowerCase() === "ssl",
      auth: { username: config.username, password: config.password },
    },
    debug: { noStartTLS: String(config.encryption).toLowerCase() === "none" },
  });
  try {
    await client.send({
      from: config.from_name ? `${config.from_name} <${config.from_email}>` : config.from_email,
      to: stringValue(thread.sender_email),
      subject,
      content,
      headers: { "X-NetVantage-Thread-ID": stringValue(thread.id) },
    });
  } finally {
    try { await client.close(); } catch { /* ignore */ }
  }
}
