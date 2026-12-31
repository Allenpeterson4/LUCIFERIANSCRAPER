function decodeQuotedPrintable(value: string): string {
  const unfolded = value.replace(/=(?:\r\n|\n|\r)/g, "");
  return unfolded.replace(/(?:=[a-f0-9]{2})+/gi, (encoded) => {
    const bytes = Uint8Array.from(encoded.match(/[a-f0-9]{2}/gi) ?? [], (byte) => Number.parseInt(byte, 16));
    return new TextDecoder().decode(bytes);
  });
}

function isReplyQuoteStart(lines: string[], index: number): boolean {
  const line = lines[index].trim();
  if (/^(?:On .{3,300}wrote:|[-_]{2,}\s*(?:Original Message|Forwarded message)\s*[-_]{2,}|Begin forwarded message:|>)/i.test(line)) {
    return true;
  }
  if (!/^From:\s*.+/i.test(line)) return false;
  return lines.slice(index + 1, index + 7).some((nextLine) => /^(?:Sent|Date|To|Subject):\s*.+/i.test(nextLine.trim()));
}

function isTrailingMetadata(line: string): boolean {
  const value = line.trim();
  return !value ||
    /^(?:From|Sent|Date|To|Subject):\s*.+/i.test(value) ||
    /^[\w.+-]+@[\w.-]+\.[a-z]{2,}$/i.test(value) ||
    /^(?:\w{3},?\s+)?\w+\s+\d{1,2},?\s+\d{4}(?:\s+at\s+.+)?$/i.test(value) ||
    /^\d{4}-\d{2}-\d{2}(?:[ T].*)?$/.test(value);
}

export function cleanReplyText(value: string): string {
  const decoded = decodeQuotedPrintable(value)
    .replace(/^(?:MIME-Version|Content-(?:Type|Transfer-Encoding|Disposition)):\s*.*$/gim, "");
  const lines = decoded.replace(/\r\n?/g, "\n").split("\n");
  const quoteStart = lines.findIndex((_, index) => isReplyQuoteStart(lines, index));
  const bodyLines = lines.slice(0, quoteStart < 0 ? lines.length : quoteStart).filter((line) => {
    const value = line.trim();
    return !value ||
      !(/^(?:From|Sent|Date|To|Subject):\s*.+/i.test(value) ||
        /^[\w.+-]+@[\w.-]+\.[a-z]{2,}$/i.test(value) ||
        /^(?:\w{3},?\s+)?\w+\s+\d{1,2},?\s+\d{4}(?:\s+at\s+.+)?$/i.test(value) ||
        /^\d{4}-\d{2}-\d{2}(?:[ T].*)?$/.test(value));
  });
  while (bodyLines.length && isTrailingMetadata(bodyLines[bodyLines.length - 1])) bodyLines.pop();
  return bodyLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function removeFollowingSiblings(node: Element): void {
  let sibling = node.nextSibling;
  while (sibling) {
    const next = sibling.nextSibling;
    sibling.remove();
    sibling = next;
  }
  node.remove();
}

export function cleanReplyHtml(value: string): string {
  const decoded = decodeQuotedPrintable(value);
  const parsed = new DOMParser().parseFromString(decoded, "text/html");
  const quote = parsed.body.querySelector(
    "blockquote, .gmail_quote, .yahoo_quoted, .moz-cite-prefix, #divRplyFwdMsg, [data-quoted='true']",
  );
  if (quote) removeFollowingSiblings(quote);

  const marker = [...parsed.body.querySelectorAll("p, div")]
    .find((element) => /^(?:On .{3,300}wrote:|[-_]{2,}\s*(?:Original Message|Forwarded message)\s*[-_]{2,}|Begin forwarded message:)/i.test(element.textContent?.trim() ?? ""));
  if (marker) removeFollowingSiblings(marker);

  for (const element of [...parsed.body.querySelectorAll("p, div, span")]) {
    const text = element.textContent?.trim() ?? "";
    if (/^[\w.+-]+@[\w.-]+\.[a-z]{2,}$/i.test(text) ||
        /^(?:From|Sent|Date|To|Subject):\s*.+/i.test(text) ||
        /^(?:\w{3},?\s+)?\w+\s+\d{1,2},?\s+\d{4}(?:\s+at\s+.+)?$/i.test(text) ||
        /^\d{4}-\d{2}-\d{2}(?:[ T].*)?$/.test(text)) {
      element.remove();
    }
  }
  return parsed.body.innerHTML.trim();
}

export function cleanReplyContent<T extends { bodyText: string; bodyHtml: string | null }>(
  email: T,
): T {
  return {
    ...email,
    bodyText: cleanReplyText(email.bodyText),
    bodyHtml: email.bodyHtml ? cleanReplyHtml(email.bodyHtml) : null,
  };
}
