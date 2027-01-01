// @deno-types="npm:@types/nodemailer@6.4.17"
import nodemailer from "npm:nodemailer@6.10.1";
import assert from "node:assert/strict";
import { toSmtpMailOptions, type SmtpOutgoingMessage } from "./smtp-transport.ts";

function qpPayloads(message: string): string[][] {
  const lines = message.split("\r\n");
  const payloads: string[][] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!/^Content-Transfer-Encoding:\s*quoted-printable$/i.test(lines[index])) continue;
    let start = index + 1;
    if (lines[start] === "") start += 1;
    let end = start;
    while (end < lines.length && !lines[end].startsWith("--")) end += 1;
    payloads.push(lines.slice(start, end).filter(Boolean));
  }
  return payloads;
}

const baseMessage: SmtpOutgoingMessage = {
  date: "Sat, 02 Jan 2027 03:04:05 +0000",
  from: '"NetVantage" <sender@example.com>',
  to: "recipient@example.net",
  replyTo: "sender@example.com",
  subject: "Réplica — test",
  text: "Hello,\nThis is the readable plain-text alternative.",
  html: "<!DOCTYPE html><html><head><meta charset=\"UTF-8\"></head><body><p>Hello,</p><p>This is the HTML alternative.</p></body></html>",
  messageId: "<message-id@example.com>",
  inReplyTo: "<parent@example.com>",
  references: "<parent@example.com>",
  headers: { "X-NetVantage-Thread-ID": "thread-id" },
};

Deno.test("Nodemailer emits RFC-formatted alternative MIME with CRLF and quoted-printable bodies", async () => {
  const transport = nodemailer.createTransport({ streamTransport: true, buffer: true });
  try {
    const { message } = await transport.sendMail(toSmtpMailOptions(baseMessage));
    const wire = message.toString("utf8");

    assert.match(wire, /Content-Type: multipart\/alternative;\r\n boundary=/i);
    assert.match(wire, /Content-Type: text\/plain; charset=utf-8/i);
    assert.match(wire, /Content-Type: text\/html; charset=utf-8/i);
    assert.match(wire, /Content-Transfer-Encoding: quoted-printable/i);
    assert.match(wire, /Subject: =\?UTF-8\?[QB]\?/i);
    assert.match(wire, /From: NetVantage <sender@example\.com>/i);
    assert.match(wire, /To: recipient@example\.net/i);
    assert.match(wire, /Reply-To: sender@example\.com/i);
    assert.match(wire, /MIME-Version: 1\.0/i);
    assert.match(wire, /Date: Sat, 02 Jan 2027 03:04:05 \+0000/i);
    assert.match(wire, /Message-ID: <message-id@example\.com>/i);
    assert.match(wire, /In-Reply-To: <parent@example\.com>/i);
    assert.match(wire, /References: <parent@example\.com>/i);
    assert.doesNotMatch(wire, /X-Priority|X-MSMail-Priority|Importance|X-Mailer/i);
    assert.equal(wire.replace(/\r\n/g, "").includes("\n"), false);
    assert.equal(wire.replace(/\r\n/g, "").includes("\r"), false);

    const payloads = qpPayloads(wire);
    assert.equal(payloads.length, 2);
    for (const lines of payloads) {
      assert.equal(lines.every((line) => line.length <= 76 && !/[ \t]$/.test(line)), true);
    }
  } finally {
    transport.close();
  }
});

Deno.test("plain-text-only sends contain no HTML or multipart wrappers", async () => {
  const transport = nodemailer.createTransport({ streamTransport: true, buffer: true });
  try {
    const { message } = await transport.sendMail(toSmtpMailOptions({
      ...baseMessage,
      html: undefined,
      text: "Plain-only body",
    }));
    const wire = message.toString("utf8");

    assert.match(wire, /Content-Type: text\/plain; charset=utf-8/i);
    assert.match(wire, /Content-Transfer-Encoding: quoted-printable/i);
    assert.doesNotMatch(wire, /multipart\/|text\/html|<html|<p>/i);
    assert.equal(wire.replace(/\r\n/g, "").includes("\n"), false);
    assert.equal(qpPayloads(wire).length, 1);
  } finally {
    transport.close();
  }
});

Deno.test("inline image attachments retain their content ID in related MIME", async () => {
  const transport = nodemailer.createTransport({ streamTransport: true, buffer: true });
  const contentId = "a".repeat(32);
  try {
    const { message } = await transport.sendMail(toSmtpMailOptions({
      ...baseMessage,
      html: `<p><img alt="Logo" src="cid:${contentId}"></p>`,
      attachments: [{
        filename: "logo.png",
        contentType: "image/png",
        content: "aGVsbG8=",
        encoding: "base64",
        contentID: contentId,
      }],
    }));
    const wire = message.toString("utf8");

    assert.match(wire, /multipart\/related/i);
    assert.match(wire, new RegExp(`Content-ID: <${contentId}>`, "i"));
    assert.match(wire, /Content-Transfer-Encoding: base64/i);
    assert.equal(wire.replace(/\r\n/g, "").includes("\n"), false);
  } finally {
    transport.close();
  }
});
