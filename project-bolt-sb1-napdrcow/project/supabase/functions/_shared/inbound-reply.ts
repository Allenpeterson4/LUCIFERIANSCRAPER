import type { SupabaseClient } from "npm:@supabase/supabase-js@2.57.4";
import { cleanReplyContent } from "../../../src/lib/email-reply-content.ts";
import { sendReplyAlert } from "./send-reply-alert.ts";
import { normalizeEmailMessageId, normalizeEmailSubject } from "./message-id.ts";

export interface InboundReplyConfig {
  id: string;
  user_id: string;
  from_email: string;
}

export interface InboundEmail {
  senderEmail: string;
  senderName?: string;
  recipientEmails?: string[];
  subject: string;
  bodyText: string;
  bodyHtml: string | null;
  attachments?: Array<{
    name: string;
    contentType: string;
    size: number;
    inline: boolean;
    storagePath: string;
    contentId?: string;
  }>;
  providerMessageId: string;
  inReplyTo: string[];
  references: string[];
}

export type InboundReplyResult =
  | { status: "unmatched" }
  | { status: "sender_mismatch" }
  | { status: "ambiguous" }
  | { status: "conflict" }
  | { status: "stored"; threadId: string; duplicate: boolean };

function normalizedEmail(value: string): string {
  return value.trim().toLowerCase();
}

function threadRoutesToConfig(thread: Record<string, unknown>, config: InboundReplyConfig): boolean {
  return thread.smtp_config_id === config.id ||
    normalizedEmail(String(thread.reply_to_address ?? "")) === normalizedEmail(config.from_email);
}

export async function storeInboundReply(
  supabase: SupabaseClient,
  config: InboundReplyConfig,
  email: InboundEmail,
  options: { exactThreadingRequired?: boolean } = {},
): Promise<InboundReplyResult> {
  email = cleanReplyContent(email);
  const inReplyToIds = [...new Set(email.inReplyTo.map(normalizeEmailMessageId).filter(Boolean))];
  const candidateIds = [...new Set([...inReplyToIds, ...email.references.map(normalizeEmailMessageId).filter(Boolean)])];
  const providerMessageId = email.providerMessageId.trim();
  const normalizedProviderMessageId = normalizeEmailMessageId(providerMessageId);
  if (!normalizedProviderMessageId) throw new Error("The inbound reply has no message identifier.");
  const { data: existingReply, error: existingError } = await supabase.from("email_message_replies")
    .select("id,thread_id,smtp_config_id,received_at_address,notification_sent_at,created_at,sender_email,subject,body_text")
    .eq("provider_message_id_normalized", normalizedProviderMessageId)
    .eq("direction", "inbound")
    .maybeSingle();
  if (existingError) throw new Error(`Could not check for duplicate reply: ${existingError.message}`);

  let thread: Record<string, unknown> | null = null;
  if (existingReply) {
    const { data: existingThread, error } = await supabase.from("email_message_threads")
      .select("*")
      .eq("id", existingReply.thread_id)
      .eq("user_id", config.user_id)
      .maybeSingle();
    if (error) throw new Error(`Could not load the existing reply conversation: ${error.message}`);
    if (!existingThread || !threadRoutesToConfig(existingThread as Record<string, unknown>, config)) return { status: "conflict" };
    if (normalizedEmail(email.senderEmail) !== normalizedEmail(String(existingThread.recipient_email ?? ""))) {
      return { status: "sender_mismatch" };
    }
    thread = existingThread as Record<string, unknown>;
  }

  if (!thread) {
    for (const id of candidateIds) {
      const { data: threadMatches, error } = await supabase.from("email_message_threads")
        .select("*")
        .eq("user_id", config.user_id)
        .eq("provider_message_id_normalized", id)
        .in("status", ["sent", "delivered", "replied", "opened", "clicked"])
        .limit(1000);
      if (error) throw new Error(`Could not match the reply to its conversation: ${error.message}`);
      if ((threadMatches ?? []).length === 1000) return { status: "ambiguous" };
      const routedThreadMatches = (threadMatches ?? []).filter((candidate) =>
        threadRoutesToConfig(candidate as Record<string, unknown>, config)
      );
      if (routedThreadMatches.length > 1) return { status: "ambiguous" };
      if (routedThreadMatches[0]) {
        thread = routedThreadMatches[0] as Record<string, unknown>;
        break;
      }

      const { data: sentReplies, error: sentReplyError } = await supabase.from("email_message_replies")
        .select("thread_id")
        .eq("user_id", config.user_id)
        .eq("direction", "outbound")
        .eq("provider_message_id_normalized", id)
        .limit(2);
      if (sentReplyError) throw new Error(`Could not match the reply to its conversation: ${sentReplyError.message}`);
      if ((sentReplies ?? []).length > 1) return { status: "ambiguous" };
      const sentReply = sentReplies?.[0];
      if (!sentReply) continue;

      const { data: parentThread, error: parentError } = await supabase.from("email_message_threads")
        .select("*")
        .eq("id", sentReply.thread_id)
        .eq("user_id", config.user_id)
        .in("status", ["sent", "delivered", "replied", "opened", "clicked"])
        .maybeSingle();
      if (parentError) throw new Error(`Could not load the reply conversation: ${parentError.message}`);
      if (parentThread && threadRoutesToConfig(parentThread as Record<string, unknown>, config)) {
        thread = parentThread as Record<string, unknown>;
        break;
      }
    }
  }

  if (!thread && inReplyToIds.length === 0 && !options.exactThreadingRequired) {
    const normalizedSubject = normalizeEmailSubject(email.subject);
    const sender = normalizedEmail(email.senderEmail);
    if (
      normalizedSubject
    ) {
      const { data: candidates, error } = await supabase.from("email_message_threads")
        .select("*")
        .eq("user_id", config.user_id)
        .eq("recipient_email", sender)
        .in("status", ["sent", "delivered", "replied", "opened", "clicked"])
        .order("sent_at", { ascending: false })
        .limit(1000);
      if (error) throw new Error(`Could not safely match the reply by sender and subject: ${error.message}`);
      if ((candidates ?? []).length === 1000) return { status: "ambiguous" };
      const matchingThreads = (candidates ?? []).filter((candidate) =>
        threadRoutesToConfig(candidate as Record<string, unknown>, config) &&
        normalizeEmailSubject(String(candidate.subject ?? "")) === normalizedSubject
      );
      if (matchingThreads.length > 1) return { status: "ambiguous" };
      if (matchingThreads[0]) thread = matchingThreads[0] as Record<string, unknown>;
    }
  }

  if (!thread) return { status: "unmatched" };
  if (normalizedEmail(email.senderEmail) !== normalizedEmail(String(thread.recipient_email ?? ""))) {
    return { status: "sender_mismatch" };
  }

  if (existingReply && existingReply.thread_id !== thread.id) return { status: "conflict" };

  const receivedAt = new Date().toISOString();
  let reply = existingReply as Record<string, unknown> | null;
  let duplicate = Boolean(existingReply);
  if (!reply) {
    const configuredAddress = normalizedEmail(config.from_email);
    const replyToAddress = normalizedEmail(String(thread.reply_to_address ?? ""));
    const inboundRecipientAddresses = (email.recipientEmails ?? []).map(normalizedEmail).filter(Boolean);
    const receivedAtAddress = inboundRecipientAddresses.find((address) => address === configuredAddress) ??
      inboundRecipientAddresses.find((address) => address === replyToAddress) ??
      config.from_email.trim();
    const { data, error } = await supabase.from("email_message_replies").insert({
      thread_id: thread.id,
      user_id: config.user_id,
      direction: "inbound",
      status: "received",
      smtp_config_id: config.id,
      reply_to_address: String(thread.reply_to_address ?? "").trim() || null,
      received_at_address: receivedAtAddress,
      sender_email: email.senderEmail.trim().slice(0, 320),
      recipient_email: String(thread.sender_email ?? config.from_email).trim().slice(0, 320),
      sender_name: email.senderName?.trim().slice(0, 200) || null,
      subject: email.subject.trim().slice(0, 200) || String(thread.subject ?? ""),
      body_text: email.bodyText.slice(0, 20000),
      body_html: email.bodyHtml?.slice(0, 50000) ?? null,
      attachments: email.attachments ?? [],
      provider_message_id: providerMessageId,
      in_reply_to_ids: email.inReplyTo,
      references_ids: email.references,
      created_at: receivedAt,
    }).select("id,thread_id,notification_sent_at,created_at,sender_email,subject,body_text").single();
    if (error?.code === "23505") {
      const { data: concurrentReply, error: concurrentError } = await supabase.from("email_message_replies")
        .select("id,thread_id,notification_sent_at,created_at,sender_email,subject,body_text")
        .eq("provider_message_id_normalized", normalizedProviderMessageId)
        .eq("direction", "inbound")
        .maybeSingle();
      if (concurrentError) throw new Error(`Could not load a concurrently stored reply: ${concurrentError.message}`);
      if (concurrentReply?.thread_id === thread.id) {
        reply = concurrentReply as Record<string, unknown>;
        duplicate = true;
      } else if (concurrentReply) {
        return { status: "conflict" };
      }
    } else if (error || !data) {
      throw new Error(`Could not store the inbound reply: ${error?.message ?? "No reply record returned."}`);
    } else {
      reply = data as Record<string, unknown>;
    }

    if (!reply) throw new Error("Could not confirm the stored inbound reply.");
  }

  const replyActivityAt = typeof reply.created_at === "string" ? reply.created_at : receivedAt;
  const threadActivityAt = typeof thread.last_activity_at === "string" ? thread.last_activity_at : "";
  const lastActivityAt = Date.parse(replyActivityAt) > Date.parse(threadActivityAt) ? replyActivityAt : threadActivityAt || replyActivityAt;
  const { error: threadError } = await supabase.from("email_message_threads").update({
    status: "replied",
    last_activity_at: lastActivityAt,
    updated_at: new Date().toISOString(),
  }).eq("id", thread.id);
  if (threadError) throw new Error(`Reply stored, but conversation status could not be updated: ${threadError.message}`);

  if (typeof thread.contact_id === "string" && thread.contact_id) {
    const { error: contactError } = await supabase.from("email_contacts")
      .update({ replied_at: replyActivityAt, updated_at: new Date().toISOString() })
      .eq("id", thread.contact_id)
      .eq("user_id", config.user_id);
    if (contactError) throw new Error(`Reply stored, but contact status could not be updated: ${contactError.message}`);
  }

  if (!reply.notification_sent_at) {
    try {
      await sendReplyAlert(supabase, thread, reply);
      const { error } = await supabase.from("email_message_replies")
        .update({ notification_sent_at: new Date().toISOString(), notification_error: null })
        .eq("id", reply.id);
      if (error) throw error;
    } catch (error) {
      const detail = error instanceof Error ? error.message : "SMTP notification failed.";
      await supabase.from("email_message_replies")
        .update({ notification_error: detail.slice(0, 1000) })
        .eq("id", reply.id);
      throw new Error(`Reply was stored, but its alert could not be sent: ${detail}`);
    }
  }

  return { status: "stored", threadId: String(thread.id), duplicate };
}
