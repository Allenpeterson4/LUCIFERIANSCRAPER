// @deno-types="npm:@types/nodemailer@6.4.17"
import nodemailer from "npm:nodemailer@6.10.1";
import type { SendMailOptions, Transporter } from "npm:@types/nodemailer@6.4.17";
import { normalizeSmtpRecipient } from "./smtp-message.ts";
import { normalizeSmtpHostname } from "./smtp-host.ts";

export interface SmtpTransportConfig {
  host: string;
  port: number;
  encryption: string;
  username: string;
  password: string;
  from_email: string;
}

export interface SmtpOutgoingMessage {
  date: string;
  from: string;
  to: string;
  replyTo?: string;
  subject: string;
  text: string;
  html?: string;
  messageId: string;
  inReplyTo?: string;
  references?: string;
  headers?: Record<string, string>;
  attachments?: Array<{
    filename: string;
    contentType: string;
    content: string;
    encoding: "base64";
    contentID?: string;
  }>;
}

export function createSmtpTransport(config: SmtpTransportConfig): Transporter {
  const encryption = config.encryption.toLowerCase();
  if (!["ssl", "tls", "none"].includes(encryption)) {
    throw new Error("SMTP encryption must be SSL/TLS, STARTTLS, or explicitly disabled.");
  }
  const senderDomain = normalizeSmtpRecipient(config.from_email).split("@").at(-1);
  if (!senderDomain) throw new Error("SMTP sender address does not include a valid sending domain.");

  return nodemailer.createTransport({
    host: normalizeSmtpHostname(config.host),
    port: config.port,
    name: senderDomain,
    secure: encryption === "ssl",
    requireTLS: encryption === "tls",
    ignoreTLS: encryption === "none",
    auth: { user: config.username, pass: config.password },
    pool: true,
    maxConnections: 1,
    maxMessages: 100,
    connectionTimeout: 30_000,
    greetingTimeout: 30_000,
    socketTimeout: 60_000,
  });
}

export function toSmtpMailOptions(
  message: SmtpOutgoingMessage,
): SendMailOptions & { newline: "windows" } {
  return {
    date: message.date,
    from: message.from,
    to: message.to,
    replyTo: message.replyTo,
    subject: message.subject,
    text: message.text,
    ...(message.html ? { html: message.html } : {}),
    messageId: message.messageId,
    inReplyTo: message.inReplyTo,
    references: message.references,
    headers: message.headers,
    encoding: "quoted-printable",
    textEncoding: "quoted-printable",
    newline: "windows",
    disableFileAccess: true,
    disableUrlAccess: true,
    attachments: message.attachments?.map((attachment) => ({
      filename: attachment.filename,
      contentType: attachment.contentType,
      content: attachment.content,
      encoding: attachment.encoding,
      ...(attachment.contentID ? { cid: attachment.contentID } : {}),
    })),
  };
}

export async function sendSmtpMessage(
  transport: Transporter,
  message: SmtpOutgoingMessage,
): Promise<void> {
  await transport.sendMail(toSmtpMailOptions(message));
}
