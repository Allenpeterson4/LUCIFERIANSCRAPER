import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2.57.4";
import { ImapFlow } from "npm:imapflow@1.2.10";
import { simpleParser } from "npm:mailparser@3.9.0";
import { storeInboundReply } from "../_shared/inbound-reply.ts";

interface SmtpConfig {
  id: string;
  user_id: string;
  host: string;
  port: number;
  username: string;
  password: string;
  from_email: string;
  imap_host: string;
  imap_port: number;
  imap_encryption: "ssl" | "tls";
  imap_username: string | null;
  imap_password: string | null;
}

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function messageIds(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(messageIds);
  if (typeof value !== "string") return [];
  const found = value.match(/<[^<>]+>/g);
  return (found ?? [value]).map((id) => id.trim()).filter(Boolean);
}

function createImapClient(config: SmtpConfig): ImapFlow {
  return new ImapFlow({
    host: config.imap_host,
    port: config.imap_port,
    secure: config.imap_encryption === "ssl",
    doSTARTTLS: config.imap_encryption === "tls",
    auth: {
      user: config.imap_username?.trim() || config.username,
      pass: config.imap_password || config.password,
    },
    logger: false,
    socketTimeout: 20000,
  });
}

async function connectToMailbox(config: SmtpConfig) {
  const candidates: Array<{ port: number; encryption: SmtpConfig["imap_encryption"] }> = [
    { port: config.imap_port, encryption: config.imap_encryption },
    { port: 993, encryption: "ssl" },
    { port: 143, encryption: "tls" },
  ];
  const uniqueCandidates = candidates.filter((candidate, index, all) =>
    all.findIndex((other) => other.port === candidate.port && other.encryption === candidate.encryption) === index
  );
  const failures: string[] = [];

  for (const candidate of uniqueCandidates) {
    const client = createImapClient({ ...config, imap_port: candidate.port, imap_encryption: candidate.encryption });
    let lock: Awaited<ReturnType<typeof client.getMailboxLock>> | null = null;
    try {
      await client.connect();
      lock = await client.getMailboxLock("INBOX");
      const mailbox = client.mailbox;
      if (!mailbox) throw new Error("IMAP INBOX could not be opened.");
      return { client, lock, mailbox, ...candidate };
    } catch (error) {
      lock?.release();
      try { await client.logout(); } catch { /* ignore connection cleanup */ }
      const detail = error instanceof Error ? error.message : "Unknown connection error.";
      failures.push(`${candidate.encryption.toUpperCase()} port ${candidate.port}: ${detail}`);
    }
  }
  throw new Error(`Could not connect to the IMAP inbox. ${failures.join(" | ")}`);
}

async function testMailbox(config: SmtpConfig): Promise<{ count: number; port: number; encryption: string }> {
  const connection = await connectToMailbox(config);
  try {
    return { count: connection.mailbox.exists, port: connection.port, encryption: connection.encryption };
  } finally {
    connection.lock.release();
    try { await connection.client.logout(); } catch { /* ignore connection cleanup */ }
  }
}

async function processMessage(
  supabase: SupabaseClient<any, any, any, any, any>,
  config: SmtpConfig,
  uidValidity: number,
  message: { uid: number; source: Uint8Array },
): Promise<void> {
  const parsed = await simpleParser(message.source);
  const sender = parsed.from?.value?.[0]?.address;
  if (!sender) return;
  await storeInboundReply(supabase, config, {
    senderEmail: sender,
    subject: parsed.subject ?? "",
    bodyText: parsed.text ?? "",
    bodyHtml: typeof parsed.html === "string" ? parsed.html : null,
    providerMessageId: parsed.messageId?.trim() || `imap:${config.id}:${uidValidity}:${message.uid}`,
    inReplyTo: messageIds(parsed.inReplyTo),
    references: messageIds(parsed.references).reverse(),
  });
}

async function syncMailbox(
  supabase: SupabaseClient<any, any, any, any, any>,
  config: SmtpConfig,
): Promise<number> {
  const connection = await connectToMailbox(config);
  const { client, lock, mailbox } = connection;
  try {
    const uidValidity = Number(mailbox.uidValidity);
    const latestUid = Math.max(0, Number(mailbox.uidNext ?? 1) - 1);
    if (!Number.isSafeInteger(uidValidity) || uidValidity < 1) throw new Error("IMAP returned an invalid UIDVALIDITY.");

    const { data: state, error: stateError } = await supabase.from("smtp_imap_sync_state")
      .select("uid_validity,last_uid")
      .eq("smtp_config_id", config.id)
      .maybeSingle();
    if (stateError) throw new Error(`Could not read the IMAP sync cursor: ${stateError.message}`);

    const sameMailbox = state && Number(state.uid_validity) === uidValidity;
    const startUid = sameMailbox
      ? Number(state.last_uid) + 1
      : Math.max(1, latestUid - 99);
    let lastUid = sameMailbox ? Number(state.last_uid) : startUid - 1;
    const endUid = Math.min(latestUid, startUid + 49);

    if (startUid <= endUid) {
      for await (const message of client.fetch(`${startUid}:${endUid}`, { source: true }, { uid: true })) {
        const uid = Number(message.uid);
        if (!Number.isSafeInteger(uid) || uid <= lastUid) continue;
        if (!message.source) throw new Error(`IMAP message ${uid} has no message source.`);
        await processMessage(supabase, config, uidValidity, {
          uid,
          source: message.source,
        });
        lastUid = uid;
      }
      lastUid = Math.max(lastUid, endUid);
    } else if (!sameMailbox) {
      lastUid = latestUid;
    }

    const { error: saveStateError } = await supabase.from("smtp_imap_sync_state").upsert({
      smtp_config_id: config.id,
      uid_validity: uidValidity,
      last_uid: lastUid,
      updated_at: new Date().toISOString(),
    }, { onConflict: "smtp_config_id" });
    if (saveStateError) throw new Error(`Could not save the IMAP sync cursor: ${saveStateError.message}`);
    return Math.max(0, lastUid - (sameMailbox ? Number(state.last_uid) : startUid - 1));
  } finally {
    lock.release();
    try { await client.logout(); } catch { /* ignore connection cleanup */ }
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ error: "Method not allowed." }, 405);

  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const dispatcherSecret = Deno.env.get("SCRAPE_DISPATCHER_SECRET");
  if (!serviceRoleKey || !supabaseUrl || !dispatcherSecret) return jsonResponse({ error: "IMAP reply service is not configured." }, 503);
  const supabase = createClient(supabaseUrl, serviceRoleKey);
  const authorization = req.headers.get("authorization") ?? "";
  const isServiceCall = req.headers.get("X-Imap-Dispatcher-Secret") === dispatcherSecret;
  let payload: Record<string, unknown>;
  try {
    const body = await req.json();
    payload = body && typeof body === "object" ? body as Record<string, unknown> : {};
  } catch {
    return jsonResponse({ error: "Invalid request body." }, 400);
  }

  if (payload.action === "test" && !isServiceCall) {
    const accessToken = authorization.replace(/^Bearer\s+/i, "");
    if (!accessToken || accessToken === authorization) return jsonResponse({ error: "Sign in to test the IMAP inbox." }, 401);
    const { data: userData, error: userError } = await supabase.auth.getUser(accessToken);
    if (userError || !userData.user) return jsonResponse({ error: "Your session is no longer valid." }, 401);
    const configId = typeof payload.config_id === "string" ? payload.config_id : "";
    if (!configId) return jsonResponse({ error: "Save an SMTP account before testing its IMAP inbox." }, 400);
    const { data: configData, error: configError } = await supabase.from("smtp_configs")
      .select("id,user_id,host,port,username,password,from_email,imap_host,imap_port,imap_encryption,imap_username,imap_password")
      .eq("id", configId)
      .eq("user_id", userData.user.id)
      .maybeSingle();
    if (configError || !configData) return jsonResponse({ error: "Could not load this SMTP account." }, 404);
    const config = configData as SmtpConfig;
    if (!config.imap_host?.trim()) return jsonResponse({ error: "Enter an IMAP host and save the account first." }, 400);
    try {
      const mailbox = await testMailbox(config);
      return jsonResponse({
        success: true,
        message: `Connected to IMAP INBOX using ${mailbox.encryption.toUpperCase()} on port ${mailbox.port} (${mailbox.count} messages).`,
        port: mailbox.port,
        encryption: mailbox.encryption,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : "IMAP connection failed.";
      return jsonResponse({ error: `Could not connect to IMAP INBOX: ${detail}` }, 502);
    }
  }

  if (payload.action === "sync_account" && !isServiceCall) {
    const accessToken = authorization.replace(/^Bearer\s+/i, "");
    if (!accessToken || accessToken === authorization) return jsonResponse({ error: "Sign in to sync this inbox." }, 401);
    const { data: userData, error: userError } = await supabase.auth.getUser(accessToken);
    if (userError || !userData.user) return jsonResponse({ error: "Your session is no longer valid." }, 401);
    const configId = typeof payload.config_id === "string" ? payload.config_id : "";
    if (!configId) return jsonResponse({ error: "Choose an SMTP account to sync." }, 400);
    const { data: configData, error: configError } = await supabase.from("smtp_configs")
      .select("id,user_id,host,port,username,password,from_email,imap_host,imap_port,imap_encryption,imap_username,imap_password")
      .eq("id", configId)
      .eq("user_id", userData.user.id)
      .maybeSingle();
    if (configError || !configData) return jsonResponse({ error: "Could not load this SMTP account." }, 404);
    const config = configData as SmtpConfig;
    if (!config.imap_host?.trim()) return jsonResponse({ error: "Configure an IMAP host before syncing replies." }, 400);
    try {
      const messagesChecked = await syncMailbox(supabase, config);
      return jsonResponse({ success: true, messages_checked: messagesChecked });
    } catch (error) {
      const detail = error instanceof Error ? error.message : "IMAP synchronization failed.";
      return jsonResponse({ error: `Could not sync IMAP replies: ${detail}` }, 502);
    }
  }

  if (!isServiceCall || payload.action !== "sync") {
    return jsonResponse({ error: "Service authorization is required." }, 401);
  }

  const { data: configs, error: configError } = await supabase.from("smtp_configs")
    .select("id,user_id,host,port,username,password,from_email,imap_host,imap_port,imap_encryption,imap_username,imap_password")
    .not("imap_host", "is", null)
    .limit(50);
  if (configError) return jsonResponse({ error: "Could not load configured IMAP accounts." }, 500);

  let messagesChecked = 0;
  const failures: string[] = [];
  for (const row of configs ?? []) {
    const config = row as SmtpConfig;
    if (!config.imap_host.trim()) continue;
    try {
      messagesChecked += await syncMailbox(supabase, config);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Unknown IMAP sync error.";
      console.error(`IMAP sync failed for SMTP config ${config.id}:`, detail);
      failures.push(config.id);
    }
  }

  return jsonResponse({ success: failures.length === 0, accounts_checked: configs?.length ?? 0, messages_checked: messagesChecked, failed_account_ids: failures });
});
