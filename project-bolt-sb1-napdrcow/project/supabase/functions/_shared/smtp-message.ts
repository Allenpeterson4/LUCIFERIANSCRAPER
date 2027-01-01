const SIMPLE_EMAIL_PATTERN = /^[^<>()\x5b\x5d\\,;:\s@"]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
const textEncoder = new TextEncoder();

export function cleanSmtpHeader(value: string): string {
  return value
    .replace(/[\r\n\t]+/g, " ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .trim();
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function encodeHeaderWords(value: string): string {
  const chunks: Uint8Array[] = [];
  let current: number[] = [];

  for (const character of value) {
    const bytes = textEncoder.encode(character);
    if (current.length + bytes.length > 42 && current.length > 0) {
      chunks.push(new Uint8Array(current));
      current = [];
    }
    current.push(...bytes);
  }
  if (current.length > 0) chunks.push(new Uint8Array(current));

  return chunks.map((chunk) => `=?UTF-8?B?${encodeBase64(chunk)}?=`).join(" ");
}

export function formatSmtpFromHeader(fromEmail: string, fromName?: string | null) {
  const email = normalizeSmtpRecipient(fromEmail);
  const name = cleanSmtpHeader(fromName ?? "").replace(/%20/gi, " ");
  const formattedName = name
    ? /^[\x20-\x7e]*$/.test(name) && name.length <= 60 && !name.startsWith("=?")
      ? `"${name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
      : ` ${encodeHeaderWords(name)}`
    : "";
  return formattedName ? `${formattedName.trim()} <${email}>` : email;
}

export function normalizeSmtpRecipient(value: string): string {
  const trimmed = value.trim();
  const angleAddress = trimmed.match(/^[^<>]*<\s*([^<>]+)\s*>\s*$/);
  let address = angleAddress?.[1].trim() ?? trimmed;

  if (!address.includes("@") && /%40/i.test(address)) {
    try {
      address = decodeURIComponent(address);
    } catch {
      throw new Error("Recipient address has malformed URL encoding.");
    }
  }

  if (/%20/i.test(address) || /\s/.test(address)) {
    throw new Error("Recipient address contains encoded or literal whitespace. Correct the saved email address before sending.");
  }
  if (address.length > 254 || !SIMPLE_EMAIL_PATTERN.test(address)) {
    throw new Error("Recipient must be a valid email address without a display name.");
  }

  return address.toLowerCase();
}

export function createSmtpMessageId(id: string, fromEmail: string): string {
  const domain = normalizeSmtpRecipient(fromEmail).split("@").at(-1);
  const messageId = cleanSmtpHeader(id).replace(/[<>]/g, "");
  if (!domain || !/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(messageId)) {
    throw new Error("Could not create a valid Message-ID for the configured sender.");
  }
  return `<${messageId}@${domain}>`;
}

export function formatSmtpDate(date = new Date()): string {
  return date.toUTCString().replace(/ GMT$/, " +0000");
}

export function formatSmtpMessageId(value: string): string | null {
  const unfolded = value.replace(/(?:\r\n|\r|\n)[\t ]+/g, " ").trim();
  const candidate = unfolded.match(/^<([^<>]+)>$/)?.[1] ?? unfolded;
  const separator = candidate.lastIndexOf("@");
  const localPart = candidate.slice(0, separator);
  const domain = candidate.slice(separator + 1);
  if (separator < 1 || !/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(localPart) ||
      !/^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(domain) || domain.includes("..")) {
    return null;
  }
  return `<${candidate}>`;
}

export function formatSmtpReferences(values: string[]): string {
  const formatted = values
    .flatMap((value) => value.match(/<[^<>]+>|[^\s,]+/g) ?? [])
    .map(formatSmtpMessageId)
    .filter((value): value is string => Boolean(value));
  return [...new Set(formatted)].join(" ");
}

export function smtpMessageIdMatchesSender(messageId: string, fromEmail: string): boolean {
  const formattedId = formatSmtpMessageId(messageId);
  if (!formattedId) return false;
  const messageIdDomain = formattedId.slice(formattedId.lastIndexOf("@") + 1, -1).toLowerCase();
  const senderDomain = normalizeSmtpRecipient(fromEmail).split("@").at(-1);
  return messageIdDomain === senderDomain;
}

function decodeSmtpHtmlEntities(value: string): string {
  const namedEntities: Record<string, string> = {
    amp: "&",
    apos: "'",
    copy: "©",
    gt: ">",
    hellip: "…",
    lt: "<",
    mdash: "—",
    nbsp: " ",
    ndash: "–",
    quot: "\"",
    reg: "®",
  };
  return value.replace(/&(#(?:x[0-9a-f]+|\d+)|[a-z]+);/gi, (entity, code: string) => {
    if (code[0] === "#") {
      const isHex = code[1]?.toLowerCase() === "x";
      const point = Number.parseInt(code.slice(isHex ? 2 : 1), isHex ? 16 : 10);
      if (Number.isInteger(point) && point > 0 && point <= 0x10ffff) {
        return String.fromCodePoint(point);
      }
      return entity;
    }
    return namedEntities[code.toLowerCase()] ?? entity;
  });
}

function htmlFragmentToPlainText(value: string): string {
  return decodeSmtpHtmlEntities(value
    .replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, " ")
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<img\b([^>]*)>/gi, (_tag, attributes: string) => {
      const alt = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attributes);
      return alt ? ` ${alt[1] ?? alt[2] ?? alt[3] ?? ""} ` : " ";
    })
    .replace(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi, (_tag, attributes: string, label: string) => {
      const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attributes);
      const url = href ? decodeSmtpHtmlEntities(href[1] ?? href[2] ?? href[3] ?? "") : "";
      const text = htmlFragmentToPlainText(label);
      return url && url !== text ? `${text} (${url})` : text;
    })
    .replace(/<(?:p|div|li|h[1-6]|tr|table|blockquote|ul|ol)\b[^>]*>/gi, "\n")
    .replace(/<\/(?:p|div|li|h[1-6]|tr|table|blockquote|ul|ol)\s*>/gi, "\n")
    .replace(/<br\b[^>]*\/?>/gi, "\n")
    .replace(/<hr\b[^>]*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/[\t ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim());
}

export function htmlToSmtpPlainText(html: string): string {
  return htmlFragmentToPlainText(html);
}

export function smtpDeliveryChecklist(
  fromEmail: string,
  authUsername: string,
  messageId: string,
  plainText: string,
  hasHtmlAlternative: boolean,
) {
  let fromMatchesAuthUser: boolean | null = null;
  try {
    fromMatchesAuthUser = normalizeSmtpRecipient(authUsername) === normalizeSmtpRecipient(fromEmail);
  } catch {
    // SMTP providers may use a non-email authentication username.
  }
  return {
    fromMatchesAuthUser,
    multipartAlternativePresent: hasHtmlAlternative,
    plainTextLength: plainText.trim().length,
    messageIdDomainValid: smtpMessageIdMatchesSender(messageId, fromEmail),
    senderDnsAuthenticationReminder: "Verify SPF, DKIM, and DMARC for the sending domain.",
  };
}

export function sanitizeSmtpFilename(filename: string): string {
  return filename
    .replace(/[\r\n\t]/g, " ")
    .replace(/[^A-Za-z0-9._ -]/g, "_")
    .trim()
    .slice(0, 120) || "attachment";
}
