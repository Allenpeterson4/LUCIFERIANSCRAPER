import type { SmtpSendResponse, QueueProcessResponse } from "@/lib/smtp-types";

async function callSmtpFunction(
  payload: Record<string, unknown>,
  accessToken: string
): Promise<Response> {
  const url = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/smtp-send`;
  try {
    return await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
        apikey: import.meta.env.VITE_SUPABASE_ANON_KEY as string,
      },
      body: JSON.stringify(payload),
    });
  } catch (error) {
    const detail = error instanceof Error ? ` ${error.message}` : "";
    if (payload.action === "process_queue") {
      throw new Error(`Could not reach the SMTP dispatch service.${detail} Accepted campaigns remain queued for server-side dispatch and will retry automatically.`);
    }
    if (payload.action === "send") {
      throw new Error(`Could not confirm campaign queueing.${detail} Check the campaign list before retrying to avoid duplicate sends.`);
    }
    throw new Error(`Could not connect to the SMTP service.${detail} Check your connection and try again.`);
  }
}

export async function testSmtpConnection(
  accessToken: string,
  configId?: string,
  testRecipient?: string
): Promise<SmtpSendResponse> {
  const res = await callSmtpFunction({
    action: "test",
    account_id: configId,
    ...(testRecipient ? { test_recipient: testRecipient } : {}),
  }, accessToken);
  const data = await res.json();
  if (!res.ok) {
    return { success: false, message: data.error || `Test failed (${res.status})` };
  }
  return data as SmtpSendResponse;
}

export async function sendEmailsNow(
  accessToken: string,
  messageId: string,
  recipients: string[],
  configId?: string,
  options?: { sourceBatchId?: string | null; batchLabel?: string | null; scheduledAt?: string | null }
): Promise<SmtpSendResponse> {
  const res = await callSmtpFunction(
    { action: "send", message_id: messageId, recipients, account_id: configId, ...options },
    accessToken
  );
  const data = await res.json();
  if (!res.ok) {
    return { success: false, message: data.error || `Send failed (${res.status})` };
  }
  return data as SmtpSendResponse;
}

export async function processQueueBatch(
  accessToken: string
): Promise<QueueProcessResponse> {
  const res = await callSmtpFunction({ action: "process_queue" }, accessToken);
  const data = await res.json();
  if (!res.ok) {
    return { success: false, message: data.error || `Queue processing failed (${res.status})` };
  }
  return data as QueueProcessResponse;
}

export async function sendConversationReply(
  accessToken: string,
  threadId: string,
  body: string,
  options?: {
    html?: string;
    html_style_id?: string | null;
    attachments?: Array<{
      id: string;
      name: string;
      contentType: string;
      base64: string;
      inline: boolean;
    }>;
  },
): Promise<SmtpSendResponse> {
  const res = await callSmtpFunction({ action: "reply", thread_id: threadId, body, ...options }, accessToken);
  const data = await res.json();
  if (!res.ok) {
    return { success: false, message: data.error || `Reply failed (${res.status})` };
  }
  return data as SmtpSendResponse;
}

export async function retryConversationReply(accessToken: string, replyId: string): Promise<SmtpSendResponse> {
  const res = await callSmtpFunction({ action: "retry_reply", reply_id: replyId }, accessToken);
  const data = await res.json();
  if (!res.ok) return { success: false, message: data.error || `Reply retry failed (${res.status})` };
  return data as SmtpSendResponse;
}

export async function deleteConversationReply(accessToken: string, replyId: string): Promise<SmtpSendResponse> {
  const res = await callSmtpFunction({ action: "delete_reply", reply_id: replyId }, accessToken);
  const data = await res.json();
  if (!res.ok) return { success: false, message: data.error || `Reply deletion failed (${res.status})` };
  return data as SmtpSendResponse;
}
