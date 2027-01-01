export function normalizeEmailMessageId(value: string): string {
  return value
    .replace(/(?:\r\n|\r|\n)[\t ]+/g, " ")
    .replace(/[<>\s]/g, "")
    .toLowerCase();
}

export function parseEmailMessageIds(value: unknown): string[] {
  if (Array.isArray(value)) return [...new Set(value.flatMap(parseEmailMessageIds))];
  if (typeof value !== "string") return [];

  const unfolded = value.replace(/(?:\r\n|\r|\n)[\t ]+/g, " ");
  const bracketed = unfolded.match(/<[^<>]+>/g);
  const values = bracketed ?? unfolded.split(/[,\s]+/);
  return [...new Set(values.map((item) => item.trim()).filter((item) => normalizeEmailMessageId(item)))];
}

export function normalizeEmailSubject(value: string): string {
  return value
    .normalize("NFKC")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:(?:re|fw|fwd)\s*:\s*)+/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}
