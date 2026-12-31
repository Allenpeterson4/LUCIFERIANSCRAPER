import type { SupabaseClient } from "npm:@supabase/supabase-js@2.57.4";
import { cleanReplyContent } from "../../../src/lib/email-reply-content.ts";
import { sendReplyAlert } from "./send-reply-alert.ts";

export interface InboundReplyConfig {
  id: string;
  user_id: string;
  from_email: string;
}

export interface InboundEmail {
  senderEmail: string;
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
  | { status: "conflict" }
  | { status: "stored"; threadId: string; duplicate: boolean };

function normalizedEmail(value: string): string {
  return value.trim().toLowerCase();
}

export async function storeInboundReply(
  supabase: SupabaseClient<any, any, any, any, any>,
  config: InboundReplyConfig,
  email: InboundEmail,
): Promise<InboundReplyResult> {
  email = cleanReplyContent(email);
  const candidateIds = [...new Set([...email.inReplyTo, ...email.references])];
  if (candidateIds.length === 0) return { status: "unmatched" };

  let thread: Record<string, unknown> | null = null;
  for (const id of candidateIds) {
    const { data, error } = await supabase.from("email_message_threads")
      .select("*")
      .eq("smtp_config_id", config.id)
      .eq("provider_message_id", id)
      .in("status", ["sent", "delivered", "replied"])
      .maybeSingle();
    if (error) throw new Error(`Could not match the reply to its conversation: ${error.message}`);
    if (data) {
      thread = data as Record<string, unknown>;
      break;
    }

    const { data: sentReply, error: sentReplyError } = await supabase.from("email_message_replies")
      .select("thread_id")
      .eq("user_id", config.user_id)
      .eq("direction", "outbound")
      .eq("provider_message_id", id)
      .maybeSingle();
    if (sentReplyError) throw new Error(`Could not match the reply to its conversation: ${sentReplyError.message}`);
    if (!sentReply) continue;

    const { data: parentThread, error: parentError } = await supabase.from("email_message_threads")
      .select("*")
      .eq("id", sentReply.thread_id)
      .eq("smtp_config_id", config.id)
      .in("status", ["sent", "delivered", "replied"])
      .maybeSingle();
    if (parentError) throw new Error(`Could not load the reply conversation: ${parentError.message}`);
    if (parentThread) {
      thread = parentThread as Record<string, unknown>;
      break;
    }
  }
  if (!thread) return { status: "unmatched" };
  if (normalizedEmail(email.senderEmail) !== normalizedEmail(String(thread.recipient_email ?? ""))) {
    return { status: "sender_mismatch" };
  }

  const providerMessageId = email.providerMessageId.trim();
  if (!providerMessageId) throw new Error("The inbound reply has no message identifier.");
  const { data: existingReply, error: existingError } = await supabase.from("email_message_replies")
    .select("id,thread_id,notification_sent_at,created_at,sender_email,subject,body_text")
    .eq("provider_message_id", providerMessageId)
    .eq("direction", "inbound")
    .maybeSingle();
  if (existingError) throw new Error(`Could not check for duplicate reply: ${existingError.message}`);
  if (existingReply && existingReply.thread_id !== thread.id) return { status: "conflict" };

  const receivedAt = new Date().toISOString();
  let reply = existingReply as Record<string, unknown> | null;
  let duplicate = Boolean(existingReply);
  if (!reply) {
    const { data, error } = await supabase.from("email_message_replies").insert({
      thread_id: thread.id,
      user_id: config.user_id,
      direction: "inbound",
      status: "received",
      sender_email: email.senderEmail.trim().slice(0, 320),
      recipient_email: String(thread.sender_email ?? config.from_email).trim().slice(0, 320),
      subject: email.subject.trim().slice(0, 200) || String(thread.subject ?? ""),
      body_text: email.bodyText.slice(0, 20000),
      body_html: email.bodyHtml?.slice(0, 50000) ?? null,
      attachments: email.attachments ?? [],
      provider_message_id: providerMessageId,
      created_at: receivedAt,
    }).select("id,thread_id,notification_sent_at,created_at,sender_email,subject,body_text").single();
    if (error?.code === "23505") {
      const { data: concurrentReply, error: concurrentError } = await supabase.from("email_message_replies")
        .select("id,thread_id,notification_sent_at,created_at,sender_email,subject,body_text")
        .eq("provider_message_id", providerMessageId)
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

    const { error: threadError } = await supabase.from("email_message_threads").update({
      status: "replied",
      last_activity_at: receivedAt,
      updated_at: receivedAt,
    }).eq("id", thread.id);
    if (threadError) throw new Error(`Reply stored, but conversation status could not be updated: ${threadError.message}`);

    if (typeof thread.contact_id === "string" && thread.contact_id) {
      const { error: contactError } = await supabase.from("email_contacts")
        .update({ replied_at: receivedAt, updated_at: receivedAt })
        .eq("id", thread.contact_id)
        .eq("user_id", config.user_id);
      if (contactError) throw new Error(`Reply stored, but contact status could not be updated: ${contactError.message}`);
    }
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
