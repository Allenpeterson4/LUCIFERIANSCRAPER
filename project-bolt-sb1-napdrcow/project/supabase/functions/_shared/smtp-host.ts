export function normalizeSmtpHostname(value: string): string {
  const authority = value.trim()
    .replace(/^(?:https?|smtps?):\/\//i, "")
    .split(/[/?#]/, 1)[0] ?? "";
  let hostname = authority;

  if (hostname.startsWith("[")) {
    const bracketEnd = hostname.indexOf("]");
    if (bracketEnd < 0) throw new Error("SMTP hostname has an unmatched IPv6 bracket.");
    const suffix = hostname.slice(bracketEnd + 1);
    if (suffix && !/^:\d+$/.test(suffix)) throw new Error("SMTP hostname has an invalid port suffix.");
    hostname = hostname.slice(1, bracketEnd);
  } else if ((hostname.match(/:/g) ?? []).length === 1 && /:\d+$/.test(hostname)) {
    hostname = hostname.replace(/:\d+$/, "");
  }

  if (!hostname || /\s/.test(hostname)) throw new Error("SMTP hostname is empty or contains whitespace.");
  return hostname;
}
