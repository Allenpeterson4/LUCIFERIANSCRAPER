import assert from "node:assert/strict";
import test from "node:test";
import {
  cleanSmtpHeader,
  createSmtpMessageId,
  formatSmtpDate,
  formatSmtpFromHeader,
  formatSmtpMessageId,
  formatSmtpReferences,
  htmlToSmtpPlainText,
  smtpDeliveryChecklist,
  smtpMessageIdMatchesSender,
} from "./smtp-message.ts";

test("SMTP metadata helpers retain the sender domain and remove header newlines", () => {
  assert.equal(createSmtpMessageId("unique-id", "sender@example.com"), "<unique-id@example.com>");
  assert.equal(formatSmtpFromHeader("sender@example.com", "Example Mail"), '"Example Mail" <sender@example.com>');
  assert.equal(formatSmtpFromHeader("sender@example.com"), "sender@example.com");
  assert.equal(cleanSmtpHeader("subject\r\nBcc: attacker@example.com"), "subject Bcc: attacker@example.com");
  assert.equal(formatSmtpDate(new Date("2027-01-02T03:04:05.000Z")), "Sat, 02 Jan 2027 03:04:05 +0000");
  assert.throws(() => createSmtpMessageId("invalid id", "sender@example.com"), /valid Message-ID/);
  assert.equal(formatSmtpMessageId("message@example.com"), "<message@example.com>");
  assert.equal(formatSmtpMessageId("bad message id"), null);
  assert.equal(formatSmtpReferences(["message@example.com <reply@example.com>", "<reply@example.com>"]), "<message@example.com> <reply@example.com>");
  assert.equal(smtpMessageIdMatchesSender("<message@example.com>", "sender@example.com"), true);
  assert.equal(smtpMessageIdMatchesSender("<message@elsewhere.example>", "sender@example.com"), false);
});

test("HTML fallback preserves readable link targets, images, and paragraph spacing", () => {
  assert.equal(
    htmlToSmtpPlainText('<p>Hello&nbsp;there</p><p><a href="https://example.com/page">Read more</a></p><p><img alt="Company logo" src="https://example.com/logo.png"></p>'),
    "Hello there\n\nRead more (https://example.com/page)\n\nCompany logo",
  );
});

test("delivery checklist identifies matching sender and non-empty text", () => {
  assert.deepEqual(smtpDeliveryChecklist(
    "sender@example.com",
    "sender@example.com",
    "<message@example.com>",
    "Readable body",
    true,
  ), {
    fromMatchesAuthUser: true,
    multipartAlternativePresent: true,
    plainTextLength: 13,
    messageIdDomainValid: true,
    senderDnsAuthenticationReminder: "Verify SPF, DKIM, and DMARC for the sending domain.",
  });
});
