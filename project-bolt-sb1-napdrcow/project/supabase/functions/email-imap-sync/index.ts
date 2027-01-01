import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2.57.4";
import { ImapFlow } from "npm:imapflow@1.2.10";
import { simpleParser } from "npm:mailparser@3.9.0";
import { cleanReplyContent } from "../../../src/lib/email-reply-content.ts";
import { storeInboundReply } from "../_shared/inbound-reply.ts";
import { parseEmailMessageIds } from "../_shared/message-id.ts";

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
  "Access-Control-Allow-Headers": "Authorization, X-Client-Info, Apikey, Content-Type, Cache-Control, X-Supabase-Api-Version",
  "Access-Control-Max-Age": "600",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function requestedAccountId(payload: Record<string, unknown>): string {
  for (const value of [payload.account_id, payload.config_id]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function htmlAsText(value: string): string {
  return value
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\b[^>]*>|<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#(\d+);/g, (_match, code: string) => {
      const value = Number(code);
      return value >= 0 && value <= 0x10ffff ? String.fromCodePoint(value) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_match, code: string) => {
      const value = Number.parseInt(code, 16);
      return value >= 0 && value <= 0x10ffff ? String.fromCodePoint(value) : "";
    })
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

function stripAttachmentPlaceholders(body: string, filenames: string[]): string {
  return filenames.reduce((text, filename) => {
    const escaped = filename.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return text
      .replace(new RegExp(`\\[(?:image|attachment)(?:\\s*:\\s*|\\s+)${escaped}\\]`, "gi"), "")
      .replace(new RegExp(`\\[${escaped}\\]`, "gi"), "");
  }, body).replace(/\n{3,}/g, "\n\n").trim();
}

function safeAttachmentName(value: string | undefined, index: number): string {
  return (value ?? `attachment-${index + 1}`)
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120) || `attachment-${index + 1}`;
}

function createImapClient(config: SmtpConfig): ImapFlow {
  const client = new ImapFlow({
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
  client.on("error", (error: Error) => {
    console.error(`IMAP connection error: ${error.message}`);
  });
  return client;
}

async function connectToMailbox(config: SmtpConfig, mailboxPath = "INBOX") {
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
      lock = await client.getMailboxLock(mailboxPath);
      const mailbox = client.mailbox;
      if (!mailbox) throw new Error(`IMAP folder ${mailboxPath} could not be opened.`);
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
  supabase: SupabaseClient,
  config: SmtpConfig,
  uidValidity: number,
  mailboxPath: string,
  message: { uid: number; source: Uint8Array },
): Promise<void> {
  const parsed = await simpleParser(message.source);
  const sender = parsed.from?.value?.[0]?.address ?? "";
  const recipientAddresses = (Array.isArray(parsed.to) ? parsed.to : parsed.to ? [parsed.to] : [])
    .flatMap((addressGroup) => addressGroup.value.map((address) => address.address))
    .filter((address): address is string => Boolean(address));
  const fallbackMessageId = mailboxPath.toUpperCase() === "INBOX"
    ? `imap:${config.id}:${uidValidity}:${message.uid}`
    : `imap:${config.id}:${encodeURIComponent(mailboxPath)}:${uidValidity}:${message.uid}`;
  const providerMessageId = parsed.messageId?.trim() || fallbackMessageId;
  const receivedAt = parsed.date && Number.isFinite(parsed.date.getTime()) ? parsed.date.toISOString() : new Date().toISOString();
  const attachmentNames = (parsed.attachments ?? []).map((attachment, index) => safeAttachmentName(attachment.filename, index));
  const cleanedBody = cleanReplyContent({
    bodyText: stripAttachmentPlaceholders(parsed.text || (typeof parsed.html === "string" ? htmlAsText(parsed.html) : ""), attachmentNames),
    bodyHtml: typeof parsed.html === "string" ? parsed.html : null,
  });
  const bodyText = cleanedBody.bodyText;
  const supportedTypes = new Set([
    "image/jpeg", "image/png", "image/gif", "image/webp",
    "application/pdf", "text/plain", "text/csv", "application/msword",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ]);
  const attachmentMetadata: Array<{
    name: string;
    contentType: string;
    size: number;
    inline: boolean;
    storagePath: string;
    contentId?: string;
  }> = [];
  let totalAttachmentBytes = 0;
  for (const [index, attachment] of (parsed.attachments ?? []).entries()) {
    const contentType = attachment.contentType.toLowerCase();
    const size = attachment.content.byteLength;
    if (!supportedTypes.has(contentType) || size === 0 || size > 4 * 1024 * 1024 || totalAttachmentBytes + size > 6 * 1024 * 1024) continue;
    totalAttachmentBytes += size;
    const storagePath = `${config.user_id}/imap/${config.id}/${encodeURIComponent(mailboxPath)}/${uidValidity}-${message.uid}/${index}`;
    const { error: uploadError } = await supabase.storage.from("message-attachments").upload(
      storagePath,
      attachment.content,
      { contentType, upsert: true },
    );
    if (uploadError) throw new Error(`Could not store inbox attachment ${attachmentNames[index]}: ${uploadError.message}`);
    attachmentMetadata.push({
      name: attachmentNames[index],
      contentType,
      size,
      inline: Boolean(attachment.related || attachment.contentId),
      storagePath,
      ...(attachment.contentId ? { contentId: attachment.contentId } : {}),
    });
  }
  const { error: messageError } = await supabase.from("email_imap_messages").upsert({
    user_id: config.user_id,
    smtp_config_id: config.id,
    folder_path: mailboxPath,
    uid_validity: uidValidity,
    uid: message.uid,
    provider_message_id: providerMessageId,
    sender_email: sender.trim().slice(0, 320),
    recipient_email: recipientAddresses.join(", ").slice(0, 1000),
    subject: (parsed.subject ?? "").slice(0, 1000),
    body_text: bodyText.slice(0, 200000),
    body_html: cleanedBody.bodyHtml?.slice(0, 500000) ?? null,
    attachments: attachmentMetadata,
    received_at: receivedAt,
  }, { onConflict: "smtp_config_id,folder_path,uid_validity,uid", ignoreDuplicates: true });
  if (messageError) throw new Error(`Could not store IMAP message ${message.uid} from ${mailboxPath}: ${messageError.message}`);

  if (sender) {
    const stored = await storeInboundReply(supabase, config, {
      senderEmail: sender,
      recipientEmails: recipientAddresses,
      subject: parsed.subject ?? "",
      bodyText,
      bodyHtml: cleanedBody.bodyHtml,
      attachments: attachmentMetadata,
      providerMessageId,
      inReplyTo: parseEmailMessageIds(parsed.inReplyTo),
      references: parseEmailMessageIds(parsed.references).reverse(),
    });
    if (stored.status === "stored") {
      const { error: threadError } = await supabase.from("email_imap_messages")
        .update({ thread_id: stored.threadId })
        .eq("smtp_config_id", config.id)
        .eq("folder_path", mailboxPath)
        .eq("uid_validity", uidValidity)
        .eq("uid", message.uid);
      if (threadError) throw new Error(`IMAP message was stored, but its conversation link could not be saved: ${threadError.message}`);

      const { error } = await supabase.from("email_message_events").upsert({
        thread_id: stored.threadId,
        user_id: config.user_id,
        provider_event_id: `imap-folder:${config.id}:${encodeURIComponent(providerMessageId)}`,
        event_type: "imap_folder",
        detail: JSON.stringify({ folder: mailboxPath, providerMessageId }),
        occurred_at: new Date().toISOString(),
      }, { onConflict: "provider_event_id" });
      if (error) throw new Error(`Reply was stored, but its IMAP folder could not be recorded: ${error.message}`);
    }
  }
}

async function syncMailbox(
  supabase: SupabaseClient,
  config: SmtpConfig,
  mailboxPath: string,
): Promise<number> {
  const connection = await connectToMailbox(config, mailboxPath);
  const { client, lock, mailbox } = connection;
  try {
    const uidValidity = Number(mailbox.uidValidity);
    const latestUid = Math.max(0, Number(mailbox.uidNext ?? 1) - 1);
    if (!Number.isSafeInteger(uidValidity) || uidValidity < 1) throw new Error("IMAP returned an invalid UIDVALIDITY.");

    const isInbox = mailboxPath.toUpperCase() === "INBOX";
    const { data: state, error: stateError } = isInbox
      ? await supabase.from("smtp_imap_sync_state")
        .select("uid_validity,last_uid")
        .eq("smtp_config_id", config.id)
        .maybeSingle()
      : await supabase.from("smtp_imap_folder_sync_state")
        .select("uid_validity,last_uid")
        .eq("smtp_config_id", config.id)
        .eq("folder_path", mailboxPath)
        .maybeSingle();
    if (stateError) throw new Error(`Could not read the IMAP sync cursor: ${stateError.message}`);

    const previousUidValidity = Number(state?.uid_validity);
    const previousUid = Number(state?.last_uid);
    const sameMailbox = Boolean(state) && previousUidValidity === uidValidity;
    const startUid = sameMailbox
      ? previousUid + 1
      : Math.max(1, latestUid - 99);
    let lastUid = sameMailbox ? previousUid : startUid - 1;
    const endUid = Math.min(latestUid, startUid + 49);

    if (startUid <= endUid) {
      for await (const message of client.fetch(`${startUid}:${endUid}`, { source: true }, { uid: true })) {
        const uid = Number(message.uid);
        if (!Number.isSafeInteger(uid) || uid <= lastUid) continue;
        if (!message.source) throw new Error(`IMAP message ${uid} has no message source.`);
        await processMessage(supabase, config, uidValidity, mailboxPath, {
          uid,
          source: message.source,
        });
        lastUid = uid;
      }
      lastUid = Math.max(lastUid, endUid);
    } else if (!sameMailbox) {
      lastUid = latestUid;
    }

    if (isInbox) {
      const { error: saveStateError } = await supabase.from("smtp_imap_sync_state").upsert({
        smtp_config_id: config.id,
        uid_validity: uidValidity,
        last_uid: lastUid,
        updated_at: new Date().toISOString(),
      }, { onConflict: "smtp_config_id" });
      if (saveStateError) throw new Error(`Could not save the IMAP sync cursor: ${saveStateError.message}`);
    } else {
      const { error: cursorError } = await supabase.from("smtp_imap_folder_sync_state").upsert({
        smtp_config_id: config.id,
        folder_path: mailboxPath,
        uid_validity: uidValidity,
        last_uid: lastUid,
        updated_at: new Date().toISOString(),
      }, { onConflict: "smtp_config_id,folder_path" });
      if (cursorError) {
        throw new Error(`Could not save the ${mailboxPath} IMAP sync cursor: ${cursorError.message}`);
      }
    }
    return Math.max(0, lastUid - (sameMailbox ? previousUid : startUid - 1));
  } finally {
    lock.release();
    try { await client.logout(); } catch { /* ignore connection cleanup */ }
  }
}

async function syncAccount(
  supabase: SupabaseClient,
  config: SmtpConfig,
): Promise<{ messagesChecked: number; folders: Array<{ path: string; specialUse: string | null }>; failures: string[] }> {
  const connection = await connectToMailbox(config, "INBOX");
  let folders: Array<{ path: string; specialUse: string | null }>;
  try {
    const listed = await connection.client.list();
    folders = [...new Map([
      { path: "INBOX", specialUse: "\\Inbox" },
      ...listed.map((folder) => ({
        path: folder.path,
        specialUse: folder.specialUse ?? null,
      })),
    ].map((folder) => [folder.path, folder])).values()];
  } finally {
    connection.lock.release();
    try { await connection.client.logout(); } catch { /* ignore connection cleanup */ }
  }

  let messagesChecked = 0;
  const failures: string[] = [];
  for (const folder of folders) {
    try {
      messagesChecked += await syncMailbox(supabase, config, folder.path);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Unknown folder sync error.";
      console.error(`IMAP folder sync failed for SMTP config ${config.id}, folder ${folder.path}:`, detail);
      failures.push(`${folder.path}: ${detail}`);
    }
  }
  return { messagesChecked, folders, failures };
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
    const configId = requestedAccountId(payload);
    if (!configId) return jsonResponse({ error: "Save an SMTP account before testing its IMAP inbox." }, 400);
    const { data: configData, error: configError } = await supabase.from("smtp_configs")
      .select("id,user_id,host,port,username,password,from_email,imap_host,imap_port,imap_encryption,imap_username,imap_password")
      .eq("id", configId)
      .eq("user_id", userData.user.id)
      .maybeSingle();
    if (configError) return jsonResponse({ error: `Could not load this SMTP account: ${configError.message}` }, 500);
    if (!configData) return jsonResponse({ error: "This SMTP account was not found for the signed-in user." }, 404);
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

  if (payload.action === "delete_thread" && !isServiceCall) {
    const accessToken = authorization.replace(/^Bearer\s+/i, "");
    if (!accessToken || accessToken === authorization) return jsonResponse({ error: "Sign in to delete this conversation." }, 401);
    const { data: userData, error: userError } = await supabase.auth.getUser(accessToken);
    if (userError || !userData.user) return jsonResponse({ error: "Your session is no longer valid." }, 401);
    const threadId = typeof payload.thread_id === "string" ? payload.thread_id : "";
    if (!threadId) return jsonResponse({ error: "Choose a conversation to delete." }, 400);
    const { data: thread, error: threadError } = await supabase.from("email_message_threads")
      .select("id")
      .eq("id", threadId)
      .eq("user_id", userData.user.id)
      .maybeSingle();
    if (threadError || !thread) return jsonResponse({ error: "Could not find this conversation." }, 404);
    const { error: markerError } = await supabase.from("email_message_events").upsert({
      thread_id: threadId,
      user_id: userData.user.id,
      provider_event_id: `user-deleted-thread:${threadId}`,
      event_type: "user_deleted_thread",
      detail: "Conversation deleted by its owner.",
      occurred_at: new Date().toISOString(),
    }, { onConflict: "provider_event_id", ignoreDuplicates: true });
    if (markerError) return jsonResponse({ error: `Could not delete this conversation: ${markerError.message}` }, 500);
    return jsonResponse({ success: true });
  }

  if (payload.action === "delete_message" && !isServiceCall) {
    const accessToken = authorization.replace(/^Bearer\s+/i, "");
    if (!accessToken || accessToken === authorization) return jsonResponse({ error: "Sign in to delete this inbox message." }, 401);
    const { data: userData, error: userError } = await supabase.auth.getUser(accessToken);
    if (userError || !userData.user) return jsonResponse({ error: "Your session is no longer valid." }, 401);
    const messageId = typeof payload.message_id === "string" ? payload.message_id : "";
    if (!messageId) return jsonResponse({ error: "Choose an inbox message to delete." }, 400);
    const { data: message, error: messageError } = await supabase.from("email_imap_messages")
      .update({ deleted_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq("id", messageId)
      .eq("user_id", userData.user.id)
      .is("deleted_at", null)
      .select("id")
      .maybeSingle();
    if (messageError || !message) return jsonResponse({ error: messageError?.message ?? "Could not find this inbox message." }, 404);
    return jsonResponse({ success: true });
  }

  if (payload.action === "sync_account" && !isServiceCall) {
    const accessToken = authorization.replace(/^Bearer\s+/i, "");
    if (!accessToken || accessToken === authorization) return jsonResponse({ error: "Sign in to sync this inbox." }, 401);
    const { data: userData, error: userError } = await supabase.auth.getUser(accessToken);
    if (userError || !userData.user) return jsonResponse({ error: "Your session is no longer valid." }, 401);
    const configId = requestedAccountId(payload);
    if (!configId) return jsonResponse({ error: "Choose an SMTP account to sync." }, 400);
    const { data: configData, error: configError } = await supabase.from("smtp_configs")
      .select("id,user_id,host,port,username,password,from_email,imap_host,imap_port,imap_encryption,imap_username,imap_password")
      .eq("id", configId)
      .eq("user_id", userData.user.id)
      .maybeSingle();
    if (configError) return jsonResponse({ error: `Could not load this SMTP account: ${configError.message}` }, 500);
    if (!configData) return jsonResponse({ error: "This SMTP account was not found for the signed-in user." }, 404);
    const config = configData as SmtpConfig;
    if (!config.imap_host?.trim()) return jsonResponse({ error: "Configure an IMAP host before syncing replies." }, 400);
    try {
      const result = await syncAccount(supabase, config);
      return jsonResponse({
        success: result.failures.length === 0,
        messages_checked: result.messagesChecked,
        folders: result.folders,
        errors: result.failures,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : "IMAP synchronization failed.";
      return jsonResponse({ error: `Could not sync IMAP replies: ${detail}` }, 502);
    }
  }

  if (!isServiceCall || payload.action !== "sync") {
    return jsonResponse({ error: "Service authorization is required." }, 401);
  }

  let messagesChecked = 0;
  const failures: string[] = [];
  let accountsChecked = 0;
  for (let offset = 0; ; offset += 1000) {
    const { data: configs, error: configError } = await supabase.from("smtp_configs")
      .select("id,user_id,host,port,username,password,from_email,imap_host,imap_port,imap_encryption,imap_username,imap_password")
      .not("imap_host", "is", null)
      .order("created_at", { ascending: true })
      .range(offset, offset + 999);
    if (configError) return jsonResponse({ error: "Could not load configured IMAP accounts." }, 500);
    if (!configs?.length) break;

    for (const row of configs) {
      const config = row as SmtpConfig;
      if (!config.imap_host.trim()) continue;
      accountsChecked += 1;
      try {
        const result = await syncAccount(supabase, config);
        messagesChecked += result.messagesChecked;
        if (result.failures.length) failures.push(config.id);
      } catch (error) {
        const detail = error instanceof Error ? error.message : "Unknown IMAP sync error.";
        console.error(`IMAP sync failed for SMTP config ${config.id}:`, detail);
        failures.push(config.id);
      }
    }
    if (configs.length < 1000) break;
  }

  return jsonResponse({ success: failures.length === 0, accounts_checked: accountsChecked, messages_checked: messagesChecked, failed_account_ids: failures });
});
