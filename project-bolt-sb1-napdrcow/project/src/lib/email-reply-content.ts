export const HTML_REPLY_BODY_SLOT_START = "<!--NETVANTAGE_REPLY_BODY_SLOT_START-->";
export const HTML_REPLY_BODY_SLOT_END = "<!--NETVANTAGE_REPLY_BODY_SLOT_END-->";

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

function escapeHtmlText(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;",
  })[character] ?? character);
}

export function replyHtmlTextMatchesDraft(renderedText: string, draftText: string): boolean {
  const normalize = (value: string) => value
    .replace(/[\u2022\u25e6\u25aa]\s*/g, "")
    .replace(/^\s*\d+[.)]\s*/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  return normalize(renderedText) === normalize(draftText);
}

export function appendReplySignature(
  replyHtml: string,
  originalSourceText: string | null | undefined,
  signatureText?: string | null,
): string {
  const signature = signatureText?.trim() || originalSourceText?.match(
    /(?:^|\n)((?:--\s*|(?:best|kind|warm)?\s*regards|sincerely|thank you|thanks|cheers)[,!]?\s*\n[\s\S]*)$/im,
  )?.[1]?.trim();
  if (!signature) return replyHtml;
  const signatureHtml = signature.split(/\r?\n/).map((line) => `<p>${escapeHtmlText(line) || "&nbsp;"}</p>`).join("");
  return `${replyHtml}<div class="email-signature">${signatureHtml}</div>`;
}

function findSourceTextRange(templateHtml: string, originalSourceText: string | null | undefined): [number, number] | null {
  const source = originalSourceText?.trim();
  if (!templateHtml || !source) return null;
  const signatureMatch = /(?:^|\n)((?:--\s*|(?:best|kind|warm)?\s*regards|sincerely|thank you|thanks|cheers)[,!]?\s*\n[\s\S]*)$/im.exec(source);
  const contentText = signatureMatch ? source.slice(0, signatureMatch.index).trim() : source;
  const escapedContent = escapeHtmlText(contentText);
  const exactIndex = templateHtml.indexOf(escapedContent);
  if (exactIndex >= 0) return [exactIndex, exactIndex + escapedContent.length];

  const contentTokens = contentText.match(/\S+/g) ?? [];
  const sourceTokens = contentTokens;
  if (!sourceTokens.length) return null;
  let cursor = 0;
  let firstIndex = -1;
  let lastEnd = -1;
  for (const token of sourceTokens) {
    const candidates = [...new Set([escapeHtmlText(token), token])];
    let tokenIndex = -1;
    let tokenValue = "";
    for (const candidate of candidates) {
      const candidateIndex = templateHtml.indexOf(candidate, cursor);
      if (candidateIndex < 0) continue;
      const lastTagOpen = templateHtml.lastIndexOf("<", candidateIndex);
      const lastTagClose = templateHtml.lastIndexOf(">", candidateIndex);
      if (lastTagOpen > lastTagClose) continue;
      if (tokenIndex < 0 || candidateIndex < tokenIndex) {
        tokenIndex = candidateIndex;
        tokenValue = candidate;
      }
    }
    if (tokenIndex < 0) return null;
    if (firstIndex < 0) firstIndex = tokenIndex;
    cursor = tokenIndex + tokenValue.length;
    lastEnd = cursor;
  }
  return firstIndex >= 0 && lastEnd >= firstIndex ? [firstIndex, lastEnd] : null;
}

export function replaceHtmlTemplateContent(
  templateHtml: string,
  originalSourceText: string | null | undefined,
  replacementHtml: string,
): string | null {
  const slotStart = templateHtml.indexOf(HTML_REPLY_BODY_SLOT_START);
  const slotEnd = templateHtml.indexOf(HTML_REPLY_BODY_SLOT_END, slotStart + HTML_REPLY_BODY_SLOT_START.length);
  if (slotStart >= 0 && slotEnd >= 0) {
    return `${templateHtml.slice(0, slotStart)}${replacementHtml}${templateHtml.slice(slotEnd + HTML_REPLY_BODY_SLOT_END.length)}`;
  }

  const range = findSourceTextRange(templateHtml, originalSourceText);
  return range
    ? `${templateHtml.slice(0, range[0])}${replacementHtml}${templateHtml.slice(range[1])}`
    : null;
}

function updateKnownHtmlBodySlot(
  templateHtml: string,
  replacementHtml: string,
  markExistingContent: boolean,
): string | null {
  const replacementFor = (start: number, end: number) => markExistingContent
    ? `${HTML_REPLY_BODY_SLOT_START}${templateHtml.slice(start, end)}${HTML_REPLY_BODY_SLOT_END}`
    : replacementHtml;
  const findElementContentEnd = (tagName: string, startIndex: number): number => {
    const tagPattern = new RegExp(`<\\/?${tagName}\\b[^>]*>`, "gi");
    tagPattern.lastIndex = startIndex;
    let depth = 1;
    let match: RegExpExecArray | null;
    while ((match = tagPattern.exec(templateHtml))) {
      if (new RegExp(`^<\\/${tagName}\\b`, "i").test(match[0])) {
        depth -= 1;
        if (depth === 0) return match.index;
      } else if (!/\/\s*>$/.test(match[0])) {
        depth += 1;
      }
    }
    return -1;
  };
  const styledElements = /<div\b[^>]*\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi;
  let styledElement: RegExpExecArray | null;
  while ((styledElement = styledElements.exec(templateHtml))) {
    const style = (styledElement[1] ?? styledElement[2] ?? "").toLowerCase().replace(/\s+/g, "");
    const isMessageBody = (/font-size:16px/.test(style) && /line-height:\d(?:\.\d+)?/.test(style)) ||
      (/font-family:georgia,serif/.test(style) && /font-size:17px/.test(style));
    if (!isMessageBody) continue;
    const contentStart = styledElements.lastIndex;
    const contentEnd = findElementContentEnd("div", contentStart);
    if (contentEnd >= contentStart) {
      return `${templateHtml.slice(0, contentStart)}${replacementFor(contentStart, contentEnd)}${templateHtml.slice(contentEnd)}`;
    }
  }

  const contentCells = /<td\b[^>]*\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi;
  let contentCell: RegExpExecArray | null;
  while ((contentCell = contentCells.exec(templateHtml))) {
    const style = (contentCell[1] ?? contentCell[2] ?? "").toLowerCase().replace(/\s+/g, "");
    if (!/font-size:14px/.test(style) || !/line-height:\d(?:\.\d+)?/.test(style) || !/padding:\d+px/.test(style)) continue;
    const contentStart = contentCells.lastIndex;
    const cellEnd = findElementContentEnd("td", contentStart);
    if (cellEnd < contentStart) continue;
    const cellContent = templateHtml.slice(contentStart, cellEnd);
    const signatureMatch = /<table\b[^>]*\bstyle\s*=\s*(?:"margin:22px 0 0;border-collapse:collapse"|'margin:22px 0 0;border-collapse:collapse')[^>]*>/i.exec(cellContent);
    const contentEnd = signatureMatch ? contentStart + signatureMatch.index : cellEnd;
    return `${templateHtml.slice(0, contentStart)}${replacementFor(contentStart, contentEnd)}${templateHtml.slice(contentEnd)}`;
  }
  return null;
}

export function replaceKnownHtmlBodySlot(templateHtml: string, replacementHtml: string): string | null {
  return updateKnownHtmlBodySlot(templateHtml, replacementHtml, false);
}

export function markKnownHtmlBodySlot(templateHtml: string): string | null {
  return updateKnownHtmlBodySlot(templateHtml, "", true);
}

function markDetectedHtmlBodySlot(
  templateHtml: string,
  originalSourceText: string | null | undefined,
): string | null {
  if (typeof DOMParser === "undefined") return null;
  const parsed = new DOMParser().parseFromString(templateHtml, "text/html");
  const sourceWords = [...new Set(
    (cleanReplyText(originalSourceText ?? "").toLocaleLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []),
  )];
  const excludedClass = /(?:header|footer|signature|social|navigation|masthead|logo|unsubscribe)/i;
  const candidates = [...parsed.body.querySelectorAll("main,article,section,div,td,p")]
    .filter((element) => !element.closest("header,footer,nav,aside"))
    .map((element) => {
      const label = `${element.id} ${element.className}`;
      const text = (element.textContent ?? "").replace(/\s+/g, " ").trim();
      const words = new Set(text.toLocaleLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
      const sourceMatches = sourceWords.reduce((count, word) => count + Number(words.has(word)), 0);
      return {
        element,
        textLength: text.length,
        sourceCoverage: sourceWords.length ? sourceMatches / sourceWords.length : 0,
        semanticBody: /(?:email|message|main|content|copy|body|text)/i.test(label) && !excludedClass.test(label),
      };
    })
    .filter(({ element, textLength, semanticBody }) =>
      textLength >= 16 &&
      !excludedClass.test(`${element.id} ${element.className}`) &&
      (textLength >= 32 || semanticBody)
    );

  const matchingCandidates = sourceWords.length >= 3
    ? candidates.filter(({ sourceCoverage }) => sourceCoverage >= 0.65)
    : [];
  let target = matchingCandidates
    .sort((left, right) =>
      right.sourceCoverage - left.sourceCoverage ||
      left.textLength - right.textLength ||
      Number(right.semanticBody) - Number(left.semanticBody)
    )[0]?.element;

  if (!target) {
    const semanticCandidates = candidates.filter(({ semanticBody }) => semanticBody);
    if (semanticCandidates.length) {
      target = semanticCandidates.sort((left, right) => left.textLength - right.textLength)[0].element;
    } else {
      const longestText = Math.max(...candidates.map(({ textLength }) => textLength), 0);
      const plausibleCandidates = candidates.filter(({ textLength }) =>
        textLength >= Math.max(24, longestText * 0.65)
      );
      target = plausibleCandidates.sort((left, right) => left.textLength - right.textLength)[0]?.element;
    }
  }

  if (!target?.innerHTML.trim()) return null;
  target.innerHTML = `${HTML_REPLY_BODY_SLOT_START}${target.innerHTML}${HTML_REPLY_BODY_SLOT_END}`;
  const doctype = /^\s*<!doctype[^>]*>/i.exec(templateHtml)?.[0] ?? "";
  return `${doctype}${parsed.documentElement.outerHTML}`;
}

export interface HtmlReplyTemplateResolution {
  html: string;
  templateWithReplySlot: string;
  strategy: "saved-marker" | "source-text" | "structure";
}

export function resolveHtmlReplyTemplate(
  templateHtml: string,
  originalSourceText: string | null | undefined,
  replacementHtml: string,
): HtmlReplyTemplateResolution | null {
  if (!templateHtml.trim()) return null;
  const hasSavedMarkers = templateHtml.includes(HTML_REPLY_BODY_SLOT_START) &&
    templateHtml.includes(HTML_REPLY_BODY_SLOT_END);
  if (hasSavedMarkers) {
    const html = replaceHtmlTemplateContent(templateHtml, originalSourceText, replacementHtml);
    return html ? { html, templateWithReplySlot: templateHtml, strategy: "saved-marker" } : null;
  }

  const markedStructure = markKnownHtmlBodySlot(templateHtml);
  if (markedStructure) {
    const html = replaceHtmlTemplateContent(markedStructure, originalSourceText, replacementHtml);
    if (html) return { html, templateWithReplySlot: markedStructure, strategy: "structure" };
  }

  const sourceRange = findSourceTextRange(templateHtml, originalSourceText);
  if (sourceRange) {
    const templateWithReplySlot = `${templateHtml.slice(0, sourceRange[0])}${HTML_REPLY_BODY_SLOT_START}${templateHtml.slice(sourceRange[0], sourceRange[1])}${HTML_REPLY_BODY_SLOT_END}${templateHtml.slice(sourceRange[1])}`;
    const html = replaceHtmlTemplateContent(templateWithReplySlot, originalSourceText, replacementHtml);
    if (html) return { html, templateWithReplySlot, strategy: "source-text" };
  }

  const detectedTemplate = markDetectedHtmlBodySlot(templateHtml, originalSourceText);
  if (detectedTemplate) {
    const html = replaceHtmlTemplateContent(detectedTemplate, originalSourceText, replacementHtml);
    if (html) return { html, templateWithReplySlot: detectedTemplate, strategy: "structure" };
  }

  return null;
}

function cleanReplyHtmlWithoutDom(value: string): string {
  let html = decodeQuotedPrintable(value);
  const quoteStart = /<(?:blockquote\b|div\b[^>]*(?:gmail_quote|yahoo_quoted|moz-cite-prefix|divRplyFwdMsg|data-quoted\s*=\s*['"]?true)[^>]*)>/i.exec(html);
  const markerStart = /<(?:p|div)\b[^>]*>\s*(?:On .{3,300}wrote:|[-_]{2,}\s*(?:Original Message|Forwarded message)\s*[-_]{2,}|Begin forwarded message:)/i.exec(html);
  const cutAt = [quoteStart?.index, markerStart?.index].filter((index): index is number => index !== undefined)
    .reduce((earliest, index) => Math.min(earliest, index), html.length);
  html = html.slice(0, cutAt);
  return html.replace(/<(p|div|span)\b[^>]*>\s*(?:[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:From|Sent|Date|To|Subject):\s*[^<]+|(?:\w{3},?\s+)?\w+\s+\d{1,2},?\s+\d{4}(?:\s+at\s+[^<]+)?|\d{4}-\d{2}-\d{2}(?:\s+[^<]+)?)\s*<\/\1>/gi, "").trim();
}

export function cleanReplyHtml(value: string): string {
  if (typeof DOMParser === "undefined") return cleanReplyHtmlWithoutDom(value);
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
