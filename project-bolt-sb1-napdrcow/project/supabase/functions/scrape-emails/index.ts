import { createClient } from "npm:@supabase/supabase-js@2.57.4";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

const EMAIL_REGEX = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const DOMAIN_TIMEOUT_MS = 12_000;
const PAGE_FETCH_TIMEOUT_MS = 4_000;
const EMAIL_SCRIPT_TIMEOUT_MS = 1_500;
const MAX_EMAIL_SCRIPT_FILES = 3;
const MAX_EMAIL_SCRIPT_BYTES = 512_000;
const MAX_DOMAIN_PAGES = 24;
const MAX_JOB_ATTEMPTS = 5;

const JUNK_EMAILS = new Set([
  "sentry@weave.com", "noreply@github.com", "noreply@vercel.com",
  "example@example.com", "test@test.com", "user@example.com",
  "name@example.com", "email@example.com", "you@example.com",
  "your@email.com", "noreply@example.com",
]);

const SERVICE_EMAIL_DOMAIN_SUFFIXES = [
  "sentry.wixpress.com",
  "sentry-next.wixpress.com",
  "sentry.io",
];

const IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".ico", ".bmp", ".tif", ".tiff", ".avif"];
const NON_PAGE_EXTENSIONS = [".css", ".js", ".mjs", ".map", ".woff", ".woff2", ".ttf", ".eot", ".mp4", ".webm"];

const BUSINESS_CATEGORIES: Record<string, string[]> = {
  Construction: ["construction", "builder", "contractor", "building", "infrastructure", "architect"],
  Education: ["education", "school", "university", "college", "academy", "institute", "training", "learning"],
  Healthcare: ["healthcare", "medical", "clinic", "hospital", "pharma", "biotech"],
  Manufacturing: ["manufacturing", "manufacturer", "factory", "industrial", "production", "machinery"],
  Technology: ["technology", "software", "digital", "cloud", "saas", "information technology"],
  Agriculture: ["agriculture", "agricultural", "farming", "farm", "crop", "livestock"],
  "Food & Beverage": ["food", "beverage", "restaurant", "catering", "wine", "drink"],
  "Fashion & Apparel": ["fashion", "apparel", "clothing", "textile", "garment", "footwear", "shoes"],
  Automotive: ["automotive", "vehicle", "mobility", "transport", "car"],
  Energy: ["energy", "solar", "wind", "renewable", "electric", "battery"],
  Finance: ["finance", "bank", "insurance", "fintech", "payment"],
  Logistics: ["logistics", "shipping", "freight", "cargo", "warehouse"],
  "Real Estate": ["real estate", "property", "realtor", "housing"],
  "Marketing & Media": ["marketing", "media", "advertising", "publishing", "broadcast"],
  Chemicals: ["chemical", "chemicals", "plastic", "polymer", "coating"],
};

function categoryFromText(text: string): string {
  const normalized = ` ${text.toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim()} `;
  return Object.entries(BUSINESS_CATEGORIES).find(([, terms]) => terms.some((term) => {
    const normalizedTerm = ` ${term.toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim()} `;
    return normalized.includes(normalizedTerm);
  }))?.[0] ?? "Other";
}

function inferIndustryIntent(text: string): string {
  const normalized = ` ${text.toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim()} `;
  return Object.entries(BUSINESS_CATEGORIES)
    .filter(([, terms]) => terms.some((term) => {
      const normalizedTerm = ` ${term.toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim()} `;
      return normalized.includes(normalizedTerm);
    }))
    .map(([category]) => category)
    .join(" ");
}

function extractPageText(html: string): string {
  return html.replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<[^>]*>/g, " ").replace(/&nbsp;|&#160;/gi, " ").replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ").trim();
}

function companyMetadata(html: string, domain: string) {
  const metaTags = html.match(/<meta\b[^>]*>/gi) ?? [];
  const readMeta = (names: string[]) => {
    for (const tag of metaTags) {
      const key = tag.match(/(?:name|property)=["']([^"']+)["']/i)?.[1]?.toLowerCase();
      if (!key || !names.includes(key)) continue;
      const content = tag.match(/content=["']([^"']*)["']/i)?.[1];
      if (content) return content.replace(/&amp;/gi, "&").replace(/&nbsp;|&#160;/gi, " ").trim();
    }
    return "";
  };
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]
    ?.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim() ?? "";
  const businessName = readMeta(["og:site_name", "application-name"]) || title.split(/\s[|–—-]\s/)[0] || domain;
  const serviceSummary = readMeta(["description", "og:description", "twitter:description"])
    .slice(0, 240) || "Core services not listed in source.";
  return { business_name: businessName.slice(0, 120), service_summary: serviceSummary, category: categoryFromText(`${businessName} ${serviceSummary}`) };
}

function isJunkEmail(email: string): boolean {
  const e = email.toLowerCase();
  const [localPart, rawDomain] = e.split("@");
  const domain = rawDomain?.replace(/\.$/, "") ?? "";
  if (
    !/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(e) ||
    !localPart ||
    localPart.startsWith(".") ||
    localPart.endsWith(".") ||
    localPart.includes("..") ||
    domain.startsWith(".") ||
    domain.endsWith(".") ||
    domain.includes("..")
  ) return true;
  if (JUNK_EMAILS.has(e)) return true;
  if (
    ["example.com", "example.org", "example.net", "test.com", "invalid", "localhost"]
      .some((reserved) => domain === reserved || domain.endsWith(`.${reserved}`))
  ) return true;
  if (SERVICE_EMAIL_DOMAIN_SUFFIXES.some((suffix) => domain === suffix || domain.endsWith(`.${suffix}`))) return true;
  if (IMAGE_EXTENSIONS.some((ext) => e.endsWith(ext))) return true;
  if (e.startsWith("noreply@") || e.startsWith("no-reply@")) return true;
  if (e.startsWith("donotreply@")) return true;
  return false;
}

function decodeEmailMarkup(value: string): string {
  let decoded = value;
  for (let pass = 0; pass < 2; pass += 1) {
    decoded = decoded
      .replace(/&amp;/gi, "&")
      .replace(/&(?:#x([0-9a-f]+);?|#(\d+);?|commat;|period;|dot;)/gi, (entity, hex, decimal) => {
        if (hex) {
          const codePoint = Number.parseInt(hex, 16);
          return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : entity;
        }
        if (decimal) {
          const codePoint = Number.parseInt(decimal, 10);
          return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : entity;
        }
        if (/commat;/i.test(entity)) return "@";
        if (/period;|dot;/i.test(entity)) return ".";
        return entity;
      });
  }
  return decoded
    .replace(/\\u(?:00)?40/gi, "@")
    .replace(/\\u(?:00)?2e/gi, ".")
    .replace(/\\x40/gi, "@")
    .replace(/\\x2e/gi, ".")
    .replace(/%40/gi, "@")
    .replace(/%2e/gi, ".");
}

interface DomainTask {
  input: string;
  domain: string;
  startUrl: string | null;
  error: string | null;
}

interface ScrapeDomainJob {
  id: string;
  run_id: string;
  user_id: string;
  ordinal: number;
  input: string;
  domain: string;
  start_url: string | null;
  intent: string;
  source_type: "website" | "maps";
  status: string;
  attempts: number;
  credit_charged: boolean;
  error: string | null;
}

interface StoredScrapeResult {
  job_id: string;
  run_id: string;
  user_id: string;
  domain: string;
  business_name: string;
  service_summary: string;
  category: string;
  emails: string[];
  status: string;
  pages_scanned: number;
  error: string | null;
  created_at?: string;
}

function parseDomainTask(input: string): DomainTask {
  const value = input.trim();
  if (!value) return { input: value, domain: "", startUrl: null, error: "Enter a domain such as example.com." };

  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) {
      return { input: value, domain: "", startUrl: null, error: "Only public HTTP or HTTPS websites are supported." };
    }
    const domain = url.hostname.toLowerCase().replace(/^www\./, "");
    const labels = domain.split(".");
    const validHostname = domain.length <= 253 && labels.length >= 2 && labels.every((label) =>
      label.length >= 1 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label)
    );
    if (!validHostname) return { input: value, domain, startUrl: null, error: "This does not look like a valid public domain." };
    return { input: value, domain, startUrl: url.toString(), error: null };
  } catch {
    return { input: value, domain: "", startUrl: null, error: "This does not look like a valid website URL or domain." };
  }
}

function parseDomainTasks(rawDomains: unknown[]): DomainTask[] {
  const tasks: DomainTask[] = [];
  for (const rawTarget of rawDomains) {
    const task = parseDomainTask(typeof rawTarget === "string" ? rawTarget : String(rawTarget ?? ""));
    if (task.input) tasks.push(task);
  }
  return tasks;
}

async function fetchWithTimeout(url: string, timeoutMs = PAGE_FETCH_TIMEOUT_MS, allowedDomain?: string): Promise<string | null> {
  const boundedTimeout = Math.min(timeoutMs, PAGE_FETCH_TIMEOUT_MS);
  if (boundedTimeout <= 0) return null;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), boundedTimeout);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "Accept-Encoding": "gzip, deflate",
        Connection: "keep-alive",
        "Upgrade-Insecure-Requests": "1",
      },
      redirect: "follow",
    });
    if (res.status >= 200 && res.status < 500) {
      const contentType = res.headers.get("content-type") ?? "";
      if (contentType && !/(?:text\/html|application\/xhtml\+xml)/i.test(contentType)) {
        await res.body?.cancel();
        return null;
      }
      const contentLength = Number(res.headers.get("content-length"));
      if (Number.isFinite(contentLength) && contentLength > 2_000_000) {
        await res.body?.cancel();
        return null;
      }
      if (allowedDomain) {
        const finalHost = new URL(res.url).hostname.toLowerCase();
        if (finalHost !== allowedDomain && !finalHost.endsWith(`.${allowedDomain}`)) return null;
      }
      return await res.text();
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

async function fetchEmailScript(url: string, timeoutMs: number, allowedDomain: string): Promise<string | null> {
  const boundedTimeout = Math.min(timeoutMs, EMAIL_SCRIPT_TIMEOUT_MS);
  if (boundedTimeout <= 0) return null;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), boundedTimeout);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; NetVantageEmailScraper/1.0)",
        Accept: "application/javascript,text/javascript,application/ecmascript,*/*;q=0.5",
      },
      redirect: "follow",
    });
    if (response.status < 200 || response.status >= 500) return null;
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType && !/(?:javascript|ecmascript|text\/plain)/i.test(contentType)) {
      await response.body?.cancel();
      return null;
    }
    const contentLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > MAX_EMAIL_SCRIPT_BYTES) {
      await response.body?.cancel();
      return null;
    }
    const finalHost = new URL(response.url).hostname.toLowerCase();
    if (finalHost !== allowedDomain && !finalHost.endsWith(`.${allowedDomain}`)) {
      await response.body?.cancel();
      return null;
    }
    if (!response.body) return null;
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.length;
      if (totalBytes > MAX_EMAIL_SCRIPT_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

function extractSameOriginScriptUrls(html: string, baseUrl: string, allowedDomain: string): string[] {
  const urls = new Set<string>();
  const scriptTagRegex = /<script\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = scriptTagRegex.exec(html)) !== null && urls.size < MAX_EMAIL_SCRIPT_FILES) {
    const srcMatch = match[0].match(/\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
    const src = srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3];
    if (!src) continue;
    try {
      const url = new URL(src, baseUrl);
      const hostname = url.hostname.toLowerCase();
      if (
        (url.protocol !== "https:" && url.protocol !== "http:") ||
        (hostname !== allowedDomain && !hostname.endsWith(`.${allowedDomain}`)) ||
        !/\.m?js$/i.test(url.pathname)
      ) continue;
      url.hash = "";
      urls.add(url.toString());
    } catch {
      continue;
    }
  }
  return [...urls];
}

async function extractEmailsFromSameOriginScripts(
  html: string,
  baseUrl: string,
  domain: string,
  deadline: number,
): Promise<string[]> {
  const scriptUrls = extractSameOriginScriptUrls(html, baseUrl, domain).slice(0, MAX_EMAIL_SCRIPT_FILES);
  const scripts = await Promise.all(scriptUrls.map((url) =>
    fetchEmailScript(url, remainingDomainTime(deadline), domain),
  ));
  return scripts.flatMap((script) => script ? extractEmailsFromHtml(script) : []);
}

function remainingDomainTime(deadline: number): number {
  return Math.max(0, deadline - Date.now());
}

function extractEmailsFromHtml(html: string): string[] {
  const found = new Set<string>();
  const decodedHtml = decodeEmailMarkup(html);
  const visibleText = decodedHtml.replace(/<[^>]*>/g, " ").replace(/\s*([@.])\s*/g, "$1");
  const searchableContent = `${decodedHtml}\n${visibleText}`;

  // 1. Standard email regex
  let match: RegExpExecArray | null;
  EMAIL_REGEX.lastIndex = 0;
  while ((match = EMAIL_REGEX.exec(searchableContent)) !== null) {
    const email = match[0].toLowerCase();
    if (!isJunkEmail(email)) found.add(email);
  }

  // 2. mailto: links
  const mailtoRegex = /mailto:\s*([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/gi;
  mailtoRegex.lastIndex = 0;
  while ((match = mailtoRegex.exec(searchableContent)) !== null) {
    const email = match[1].toLowerCase();
    if (!isJunkEmail(email)) found.add(email);
  }

  // 3. HTML entity encoded @ (&#64; or &commat;)
  const entityRegex = /[a-zA-Z0-9._%+-]+(?:&#64;|&commat;|&amp;#64;)[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
  entityRegex.lastIndex = 0;
  while ((match = entityRegex.exec(searchableContent)) !== null) {
    const email = match[0].replace(/&#64;|&commat;|&amp;#64;/g, "@").toLowerCase();
    if (!isJunkEmail(email)) found.add(email);
  }

  // 4. Dot/obfuscated emails: name [at] domain [dot] com, name (at) domain (dot) com
  const obfuscatedRegex = /[a-zA-Z0-9._%+-]+\s*(?:\[(?:at|@)\]|\((?:at|@)\)|\{(?:at|@)\})\s*[a-zA-Z0-9.-]+\s*(?:\[(?:dot|\.)\]|\((?:dot|\.)\)|\{(?:dot|\.)\})\s*[a-zA-Z]{2,}/gi;
  obfuscatedRegex.lastIndex = 0;
  while ((match = obfuscatedRegex.exec(searchableContent)) !== null) {
    const email = match[0]
      .replace(/\s*/g, "")
      .replace(/\[(?:at|@)\]|\((?:at|@)\)|\{(?:at|@)\}/g, "@")
      .replace(/\[(?:dot|\.)\]|\((?:dot|\.)\)|\{(?:dot|\.)\}/g, ".")
      .toLowerCase();
    if (email.includes("@") && email.includes(".") && !isJunkEmail(email)) {
      found.add(email);
    }
  }

  const atOnlyRegex = /([a-zA-Z0-9._%+-]+)\s*(?:\[(?:at|@)\]|\((?:at|@)\)|\{(?:at|@)\})\s*([a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/gi;
  atOnlyRegex.lastIndex = 0;
  while ((match = atOnlyRegex.exec(searchableContent)) !== null) {
    const email = `${match[1]}@${match[2]}`.replace(/\s/g, "").toLowerCase();
    if (!isJunkEmail(email)) found.add(email);
  }

  // 5. "name at domain dot com" plain text pattern
  const textRegex = /\b([a-zA-Z0-9._%+-]+)\s+at\s+([a-zA-Z0-9][a-zA-Z0-9.-]+)\s+dot\s+([a-zA-Z]{2,})\b/gi;
  textRegex.lastIndex = 0;
  while ((match = textRegex.exec(searchableContent)) !== null) {
    const email = `${match[1]}@${match[2]}.${match[3]}`.toLowerCase();
    if (!isJunkEmail(email)) found.add(email);
  }

  // 6. Emails in JSON-LD structured data
  const jsonLdRegex = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  jsonLdRegex.lastIndex = 0;
  while ((match = jsonLdRegex.exec(decodedHtml)) !== null) {
    try {
      const jsonStr = match[1];
      EMAIL_REGEX.lastIndex = 0;
      let m2: RegExpExecArray | null;
      while ((m2 = EMAIL_REGEX.exec(jsonStr)) !== null) {
        const email = m2[0].toLowerCase();
        if (!isJunkEmail(email)) found.add(email);
      }
    } catch {
      // ignore JSON parse errors
    }
  }

  // 7. Emails in <meta> tags (e.g. reply-to, author)
  const metaRegex = /<meta[^>]+content=["']([^"']*@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})["']/gi;
  metaRegex.lastIndex = 0;
  while ((match = metaRegex.exec(searchableContent)) !== null) {
    const inner = match[1];
    EMAIL_REGEX.lastIndex = 0;
    let m2: RegExpExecArray | null;
    while ((m2 = EMAIL_REGEX.exec(inner)) !== null) {
      const email = m2[0].toLowerCase();
      if (!isJunkEmail(email)) found.add(email);
    }
  }

  return Array.from(found);
}

function extractLinks(html: string, baseDomain: string, baseUrl = `https://${baseDomain}`): string[] {
  const links = new Set<string>();
  const linkRegex = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
  let match: RegExpExecArray | null;
  linkRegex.lastIndex = 0;
  while ((match = linkRegex.exec(html)) !== null) {
    const href = match[1] ?? match[2] ?? match[3] ?? "";
    if (!href || href.startsWith("#") || href.startsWith("mailto:") || href.startsWith("tel:") || href.startsWith("javascript:")) {
      continue;
    }
    let url: URL;
    try {
      url = new URL(href, baseUrl);
    } catch {
      continue;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") continue;
    if (url.hostname !== baseDomain && !url.hostname.endsWith(`.${baseDomain}`)) continue;
    if (NON_PAGE_EXTENSIONS.some((extension) => url.pathname.toLowerCase().endsWith(extension))) continue;
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_.+|gclid|fbclid|msclkid|mc_cid|mc_eid)$/i.test(key)) url.searchParams.delete(key);
    }
    links.add(url.toString());
  }
  return Array.from(links);
}

const CONTACT_KEYWORDS = [
  "contact", "kontakt", "contat", "contatti", "contato", "contacto", "contactez",
  "about", "team", "support", "help", "impressum", "privacy", "terms", "legal",
  "staff", "people", "sales", "info", "reach", "connect", "services", "products",
  "solutions", "capabilities", "directory", "fale-conosco", "get-in-touch",
];

const COMMON_CONTACT_PATHS = [
  "/contact", "/contact-us", "/contactus", "/about", "/about-us", "/support",
  "/help", "/impressum", "/privacy", "/terms", "/legal", "/kontakt",
  "/contacto", "/contato", "/contatti", "/contactez-nous", "/nous-contacter",
  "/fale-conosco", "/pages/contact", "/pages/contact-us", "/pages/about-us",
];

function prioritizeLinks(links: string[], intent = ""): string[] {
  const contactPages: string[] = [];
  const businessPages: string[] = [];
  const rest: string[] = [];
  const seen = new Set<string>();
  const intentTerms = intent.toLowerCase().split(/[^a-z0-9]+/).filter((term) => term.length > 2 && !["and", "for", "the", "with"].includes(term));
  const businessPageMarkers = ["about", "contact", "team", "service", "product", "solution", "capability", "expertise", "industry", "project", "portfolio", "work", "company"];
  for (const l of links) {
    if (seen.has(l)) continue;
    seen.add(l);
    const lower = l.toLowerCase();
    const matchesIntent = intentTerms.some((term) => lower.includes(term));
    const isBusinessPage = businessPageMarkers.some((marker) => lower.includes(marker));
    if (CONTACT_KEYWORDS.some((keyword) => lower.includes(keyword))) {
      contactPages.push(l);
    } else if (matchesIntent || isBusinessPage) {
      businessPages.push(l);
    } else {
      rest.push(l);
    }
  }
  return [...contactPages, ...businessPages, ...rest];
}

function getLikelyContactPageLinks(homeUrl: string): string[] {
  try {
    const origin = new URL(homeUrl).origin;
    return COMMON_CONTACT_PATHS.map((path) => new URL(path, origin).toString());
  } catch {
    return [];
  }
}

async function scrapeDomain(domain: string, intent: string, startUrl?: string): Promise<{
  business_name: string;
  emails: string[];
  service_summary: string;
  category: string;
  pagesScanned: number;
  status: string;
  error: string | null;
}> {
  const deadline = Date.now() + DOMAIN_TIMEOUT_MS;
  const candidates = [
    ...(startUrl ? [startUrl] : []),
    `https://${domain}`,
    `https://www.${domain}`,
    `http://${domain}`,
    `http://www.${domain}`,
  ];
  let homeHtml: string | null = null;
  let homeUrl = `https://${domain}`;
  for (const candidate of candidates) {
    const remaining = remainingDomainTime(deadline);
    if (remaining <= 0) break;
    homeHtml = await fetchWithTimeout(candidate, remaining, domain);
    if (homeHtml) {
      homeUrl = candidate;
      break;
    }
  }
  if (!homeHtml) {
    return {
      business_name: domain,
      emails: [],
      service_summary: "Core services not listed in source.",
      category: "Other",
      pagesScanned: 0,
      status: "failed",
      error: remainingDomainTime(deadline) <= 0
        ? "Timed out / unreachable after 12 seconds."
        : "Could not reach the domain. The site may be down, blocking automated requests, or requiring JavaScript to render.",
    };
  }

  const metadata = companyMetadata(homeHtml, domain);
  const effectiveIntent = intent || inferIndustryIntent(
    `${domain} ${extractPageText(homeHtml).slice(0, 2000)} ${metadata.business_name} ${metadata.service_summary}`,
  );
  const emails = new Set(extractEmailsFromHtml(homeHtml));
  const homepageScriptEmails = await extractEmailsFromSameOriginScripts(homeHtml, homeUrl, domain, deadline);
  homepageScriptEmails.forEach((email) => emails.add(email));
  const visitedUrls = new Set<string>([homeUrl]);
  const queuedUrls = new Set<string>();
  const pendingUrls: string[] = [];
  const addLinks = (html: string, baseUrl: string) => {
    const links = extractLinks(html, domain, baseUrl);
    if (baseUrl === homeUrl) links.push(...getLikelyContactPageLinks(homeUrl));
    for (const link of prioritizeLinks(links, effectiveIntent)) {
      if (visitedUrls.has(link) || queuedUrls.has(link)) continue;
      queuedUrls.add(link);
      pendingUrls.push(link);
    }
  };
  addLinks(homeHtml, homeUrl);
  let pagesScanned = 1;

  while (pendingUrls.length > 0 && pagesScanned < MAX_DOMAIN_PAGES && remainingDomainTime(deadline) > 0) {
    const pageBatch = pendingUrls.splice(0, Math.min(8, MAX_DOMAIN_PAGES - pagesScanned));
    const fetchedPages = await Promise.all(pageBatch.map(async (url) => ({
      url,
      html: await fetchWithTimeout(url, remainingDomainTime(deadline), domain),
    })));
    for (const page of fetchedPages) {
      queuedUrls.delete(page.url);
      visitedUrls.add(page.url);
      pagesScanned += 1;
      if (!page.html) continue;
      extractEmailsFromHtml(page.html).forEach((email) => emails.add(email));
      addLinks(page.html, page.url);
    }
  }

  return {
    business_name: metadata.business_name,
    emails: [...emails],
    service_summary: metadata.service_summary,
    category: metadata.category,
    pagesScanned,
    status: emails.size > 0 ? "completed" : pendingUrls.length > 0 && remainingDomainTime(deadline) <= 0 ? "failed" : "no_emails",
    error: pendingUrls.length > 0 && remainingDomainTime(deadline) <= 0 ? "Timed out / unreachable after 12 seconds." : null,
  };
}

const CRAWL_PAGES_PER_STEP = 8;
const SCRAPE_RESULT_SAVE_CHUNK_SIZE = 500;
const JOB_LOCK_DURATION_MS = 45 * 1000;
const terminalJobStatuses = new Set(["completed", "no_emails", "not_relevant", "failed"]);

async function enqueueCrawlPages(
  supabase: ReturnType<typeof createClient>,
  job: ScrapeDomainJob,
  urls: string[],
) {
  const uniqueUrls = [...new Set(urls)];
  const { count, error: countError } = await supabase.from("scrape_domain_crawl_pages")
    .select("id", { count: "exact", head: true })
    .eq("job_id", job.id);
  if (countError) throw countError;
  const remainingPages = Math.max(0, MAX_DOMAIN_PAGES - 1 - (count ?? 0));
  const limitedUrls = uniqueUrls.slice(0, remainingPages);
  for (let offset = 0; offset < limitedUrls.length; offset += SCRAPE_RESULT_SAVE_CHUNK_SIZE) {
    const pageRows = limitedUrls.slice(offset, offset + SCRAPE_RESULT_SAVE_CHUNK_SIZE).map((url) => ({
      job_id: job.id,
      user_id: job.user_id,
      url,
      status: "queued",
    }));
    const { error } = await supabase.from("scrape_domain_crawl_pages")
      .upsert(pageRows, { onConflict: "job_id,url", ignoreDuplicates: true });
    if (error) throw error;
  }
}

async function saveScrapeResult(
  supabase: ReturnType<typeof createClient>,
  result: StoredScrapeResult,
) {
  const { data, error } = await supabase.from("scrape_results")
    .upsert(result, { onConflict: "job_id" })
    .select("id")
    .single();
  if (error || !data) throw error ?? new Error("Could not save this domain result.");
  return data.id as string;
}

async function indexScrapedEmails(
  supabase: ReturnType<typeof createClient>,
  job: ScrapeDomainJob,
  emails: string[],
) {
  const contacts = [...new Set(emails.map((email) => email.trim().toLowerCase()).filter(Boolean))].map((email) => ({
    user_id: job.user_id,
    email,
    domain: job.domain,
    source_run_id: job.run_id,
    last_seen_at: new Date().toISOString(),
  }));
  for (let offset = 0; offset < contacts.length; offset += SCRAPE_RESULT_SAVE_CHUNK_SIZE) {
    const { error } = await supabase.from("email_contacts")
      .upsert(contacts.slice(offset, offset + SCRAPE_RESULT_SAVE_CHUNK_SIZE), { onConflict: "user_id,email" });
    if (error) {
      console.error(`Could not index queued emails for ${job.domain}:`, error.message);
      return;
    }
  }
}

async function finalizeScrapeRun(supabase: ReturnType<typeof createClient>, runId: string) {
  const { data, error } = await supabase.rpc("finalize_scrape_run", { p_run_id: runId });
  if (error || !data) throw error ?? new Error("Could not finalize the scrape batch.");
  return {
    status: data.status as string,
    totalEmails: Number(data.total_emails ?? 0),
    completed: Number(data.completed ?? 0),
    total: Number(data.total ?? 0),
  };
}

async function persistFinishedScrapeJob(
  supabase: ReturnType<typeof createClient>,
  job: ScrapeDomainJob,
  result: StoredScrapeResult,
) {
  const resultId = await saveScrapeResult(supabase, result);
  const { error } = await supabase.from("scrape_domain_jobs").update({
    status: result.status,
    result_id: resultId,
    error: result.error,
    locked_until: null,
    updated_at: new Date().toISOString(),
  }).eq("id", job.id);
  if (error) throw error;
  if (result.emails.length > 0) await indexScrapedEmails(supabase, job, result.emails);
  return { result, run: await finalizeScrapeRun(supabase, job.run_id) };
}

async function processScrapeJob(supabase: ReturnType<typeof createClient>, job: ScrapeDomainJob) {
  const { data: existingResult, error: existingResultError } = await supabase.from("scrape_results")
    .select("id,job_id,run_id,user_id,domain,business_name,service_summary,category,emails,status,pages_scanned,error,created_at")
    .eq("job_id", job.id)
    .maybeSingle();
  if (existingResultError) throw existingResultError;

  if (existingResult && terminalJobStatuses.has(existingResult.status)) {
    const { error } = await supabase.from("scrape_domain_jobs").update({
      status: existingResult.status,
      result_id: existingResult.id,
      error: existingResult.error,
      locked_until: null,
      updated_at: new Date().toISOString(),
    }).eq("id", job.id);
    if (error) throw error;
    const run = await finalizeScrapeRun(supabase, job.run_id);
    return { result: existingResult as StoredScrapeResult, run };
  }

  if (job.error) {
    return persistFinishedScrapeJob(supabase, job, {
      job_id: job.id,
      run_id: job.run_id,
      user_id: job.user_id,
      domain: job.domain || job.input,
      business_name: job.domain || job.input,
      service_summary: "This entry could not be processed as a public website.",
      category: "Other",
      emails: [],
      status: "failed",
      pages_scanned: 0,
      error: job.error,
    });
  }

  let partial: StoredScrapeResult = existingResult as StoredScrapeResult | null ?? {
    job_id: job.id,
    run_id: job.run_id,
    user_id: job.user_id,
    domain: job.domain,
    business_name: job.domain,
    service_summary: "Core services not listed in source.",
    category: "Other",
    emails: [],
    status: "processing",
    pages_scanned: 0,
    error: null,
  };
  const storedStart = existingResult?.created_at ? Date.parse(existingResult.created_at) : Number.NaN;
  const deadline = Number.isFinite(storedStart) ? storedStart + DOMAIN_TIMEOUT_MS : Date.now() + DOMAIN_TIMEOUT_MS;
  if (!existingResult) await saveScrapeResult(supabase, partial);

  if (partial.pages_scanned === 0) {
    const candidates = [
      ...(job.start_url ? [job.start_url] : []),
      `https://${job.domain}`,
      `https://www.${job.domain}`,
      `http://${job.domain}`,
      `http://www.${job.domain}`,
    ];
    let homeHtml: string | null = null;
    let homeUrl = `https://${job.domain}`;
    for (const candidate of candidates) {
      const remaining = remainingDomainTime(deadline);
      if (remaining <= 0) break;
      homeHtml = await fetchWithTimeout(candidate, remaining, job.domain);
      if (homeHtml) {
        homeUrl = candidate;
        break;
      }
    }

    if (!homeHtml) {
      const timedOut = remainingDomainTime(deadline) <= 0;
      return persistFinishedScrapeJob(supabase, job, {
        ...partial,
        status: "failed",
        error: timedOut
          ? "Timed out / unreachable after 12 seconds."
          : "Could not reach the domain. The site may be down, blocking automated requests, or requiring JavaScript to render.",
      });
    }

    const metadata = companyMetadata(homeHtml, job.domain);
    const effectiveIntent = job.intent || inferIndustryIntent(
      `${job.domain} ${extractPageText(homeHtml).slice(0, 2000)} ${metadata.business_name} ${metadata.service_summary}`,
    );
    const initialEmails = [...new Set([
      ...extractEmailsFromHtml(homeHtml),
      ...await extractEmailsFromSameOriginScripts(homeHtml, homeUrl, job.domain, deadline),
    ])];
    const initialLinks = prioritizeLinks([
      ...extractLinks(homeHtml, job.domain, homeUrl),
      ...getLikelyContactPageLinks(homeUrl),
    ], effectiveIntent)
      .slice(0, MAX_DOMAIN_PAGES - 1);
    await enqueueCrawlPages(supabase, job, initialLinks);
    partial = {
      ...partial,
      business_name: metadata.business_name,
      service_summary: metadata.service_summary,
      category: metadata.category,
      emails: initialEmails,
      status: "processing",
      pages_scanned: 1,
      error: null,
    };
    await saveScrapeResult(supabase, partial);
  }

  const now = new Date().toISOString();
  const { error: resetPagesError } = await supabase.from("scrape_domain_crawl_pages")
    .update({ status: "queued", locked_until: null })
    .eq("job_id", job.id)
    .eq("status", "processing");
  if (resetPagesError) throw resetPagesError;

  const { data: pages, error: pagesError } = await supabase.from("scrape_domain_crawl_pages")
    .select("id,url")
    .eq("job_id", job.id)
    .eq("status", "queued")
    .order("created_at")
    .order("id")
    .limit(Math.max(0, Math.min(CRAWL_PAGES_PER_STEP, MAX_DOMAIN_PAGES - (partial.pages_scanned ?? 0))));
  if (pagesError) throw pagesError;

  const currentEmails = new Set(partial.emails ?? []);
  let pagesScanned = partial.pages_scanned ?? 0;
  const claimedPages: Array<{ id: string; url: string }> = [];
  const leaseExpiry = new Date(Date.now() + JOB_LOCK_DURATION_MS).toISOString();

  for (const page of pages ?? []) {
    if (remainingDomainTime(deadline) <= 0) break;
    const { data: claimedPage, error: claimPageError } = await supabase.from("scrape_domain_crawl_pages")
      .update({ status: "processing", locked_until: leaseExpiry })
      .eq("id", page.id)
      .eq("status", "queued")
      .select("id,url")
      .maybeSingle();
    if (claimPageError) throw claimPageError;
    if (!claimedPage) continue;
    claimedPages.push(claimedPage);
  }

  const fetchedPages = await Promise.all(claimedPages.map(async (page) => ({
    ...page,
    html: await fetchWithTimeout(page.url, remainingDomainTime(deadline), job.domain),
  })));
  const discoveredLinks: string[] = [];
  for (const page of fetchedPages) {
    pagesScanned += 1;
    if (page.html) {
      extractEmailsFromHtml(page.html).forEach((email) => currentEmails.add(email));
      discoveredLinks.push(...prioritizeLinks(extractLinks(page.html, job.domain, page.url), job.intent));
    }
  }
  if (discoveredLinks.length > 0) await enqueueCrawlPages(supabase, job, discoveredLinks);

  if (claimedPages.length > 0) {
    const updatedResult: StoredScrapeResult = {
      ...partial,
      emails: [...currentEmails],
      pages_scanned: pagesScanned,
      status: "processing",
      error: null,
    };
    await saveScrapeResult(supabase, updatedResult);
    const { error: completePagesError } = await supabase.from("scrape_domain_crawl_pages")
      .update({ status: "completed", locked_until: null })
      .in("id", claimedPages.map((page) => page.id));
    if (completePagesError) throw completePagesError;
    partial = updatedResult;
  }

  const { count: remainingPages, error: remainingPagesError } = await supabase.from("scrape_domain_crawl_pages")
    .select("id", { count: "exact", head: true })
    .eq("job_id", job.id)
    .eq("status", "queued");
  if (remainingPagesError) throw remainingPagesError;

  if ((remainingPages ?? 0) > 0) {
    if (remainingDomainTime(deadline) <= 0) {
      const { error: discardPagesError } = await supabase.from("scrape_domain_crawl_pages")
        .update({ status: "completed", locked_until: null })
        .eq("job_id", job.id)
        .eq("status", "queued");
      if (discardPagesError) throw discardPagesError;
      return persistFinishedScrapeJob(supabase, job, {
        ...partial,
        emails: [...currentEmails],
        pages_scanned: pagesScanned,
        status: "failed",
        error: "Timed out / unreachable after 12 seconds.",
      });
    }
    const { error } = await supabase.from("scrape_domain_jobs").update({
      status: "queued",
      available_at: new Date().toISOString(),
      locked_until: null,
      updated_at: new Date().toISOString(),
    }).eq("id", job.id);
    if (error) throw error;
    const run = await finalizeScrapeRun(supabase, job.run_id);
    return { result: partial, run };
  }

  const finalResult: StoredScrapeResult = {
    ...partial,
    status: currentEmails.size > 0 ? "completed" : "no_emails",
    pages_scanned: pagesScanned,
    error: null,
  };
  return persistFinishedScrapeJob(supabase, job, finalResult);
}

async function recoverFailedScrapeJob(
  supabase: ReturnType<typeof createClient>,
  job: ScrapeDomainJob,
) {
  if (job.attempts < MAX_JOB_ATTEMPTS) {
    const retryDelaySeconds = Math.min(60, 5 * 2 ** Math.max(0, job.attempts - 1));
    const retryAt = new Date(Date.now() + retryDelaySeconds * 1000).toISOString();
    const { error } = await supabase.from("scrape_domain_jobs").update({
      status: "queued",
      available_at: retryAt,
      locked_until: null,
      updated_at: new Date().toISOString(),
    }).eq("id", job.id);
    if (error) throw error;
    return { status: "queued", retryAt };
  }

  const result: StoredScrapeResult = {
    job_id: job.id,
    run_id: job.run_id,
    user_id: job.user_id,
    domain: job.domain || job.input,
    business_name: job.domain || job.input,
    service_summary: "The domain could not be processed after several attempts.",
    category: "Other",
    emails: [],
    status: "failed",
    pages_scanned: 0,
    error: "The worker could not complete this domain after five attempts.",
  };
  await persistFinishedScrapeJob(supabase, job, result);
  return { status: "failed", retryAt: null };
}

async function kickScrapeWorker(supabaseUrl: string, dispatcherSecret: string) {
  try {
    const response = await fetch(`${supabaseUrl}/functions/v1/scrape-emails`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Scrape-Dispatcher-Secret": dispatcherSecret },
      body: JSON.stringify({ action: "dispatch_due" }),
    });
    if (!response.ok) console.error("Could not kick scrape worker:", response.status);
  } catch (error) {
    console.error("Could not kick scrape worker:", error instanceof Error ? error.message : "unknown error");
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, serviceKey);
    const body = await req.json();

    if (body.action === "dispatch_due") {
      const dispatcherSecret = Deno.env.get("SCRAPE_DISPATCHER_SECRET");
      if (!dispatcherSecret || req.headers.get("x-scrape-dispatcher-secret") !== dispatcherSecret) {
        return new Response(JSON.stringify({ error: "Dispatcher access is required." }), {
          status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const { data: settings } = await supabase.from("system_settings").select("maintenance_mode").eq("id", 1).maybeSingle();
      if (settings?.maintenance_mode) return new Response(JSON.stringify({ success: true, paused: true }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });

      const { data: jobs, error: claimError } = await supabase.rpc("claim_due_scrape_domain_jobs", { p_limit: 5 });
      if (claimError) {
        console.error("Could not claim a scrape job:", claimError.message);
        return new Response(JSON.stringify({ error: "Could not claim a queued domain." }), { status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
      const claimedJobs = (jobs as ScrapeDomainJob[] | null) ?? [];
      if (claimedJobs.length === 0) return new Response(JSON.stringify({ success: true, processed: 0 }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });

      const processingResults = await Promise.allSettled(claimedJobs.map((job) => processScrapeJob(supabase, job)));
      const handledJobs = [];
      for (const [index, result] of processingResults.entries()) {
        const job = claimedJobs[index];
        if (result.status === "fulfilled") {
          handledJobs.push({ job_id: job.id, status: result.value.result.status });
          continue;
        }
        console.error(`Scrape job ${job.id} failed and will be retried:`, result.reason instanceof Error ? result.reason.message : "unknown error");
        try {
          const recovery = await recoverFailedScrapeJob(supabase, job);
          handledJobs.push({ job_id: job.id, status: recovery.status, retry_at: recovery.retryAt });
        } catch (recoveryError) {
          console.error(`Could not recover scrape job ${job.id}:`, recoveryError instanceof Error ? recoveryError.message : "unknown error");
        }
      }
      const nextSecret = Deno.env.get("SCRAPE_DISPATCHER_SECRET");
      if (nextSecret) EdgeRuntime.waitUntil(kickScrapeWorker(supabaseUrl, nextSecret));
      return new Response(JSON.stringify({ success: true, processed: handledJobs.length, failed: claimedJobs.length - handledJobs.length, jobs: handledJobs }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return new Response(JSON.stringify({ error: "Missing auth token. Please sign in again." }), {
        status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const token = authHeader.replace("Bearer ", "");
    const { data: userData, error: userError } = await supabase.auth.getUser(token);
    if (userError || !userData.user) {
      return new Response(JSON.stringify({ error: "Your session has expired. Please sign in again." }), {
        status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const userId = userData.user.id;

    const { data: systemSettings, error: settingsError } = await supabase.from("system_settings")
      .select("maintenance_mode,max_domains_per_run").eq("id", 1).single();
    if (settingsError || !systemSettings) {
      return new Response(JSON.stringify({ error: "System settings are unavailable." }), { status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }
    if (systemSettings.maintenance_mode) {
      return new Response(JSON.stringify({ error: "The system is in maintenance mode." }), { status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    const requestedDomains: unknown[] = Array.isArray(body.domains)
      ? body.domains
      : [body.domain];
    const queueThreshold = Math.min(5, systemSettings.max_domains_per_run);
    const shouldQueue = body.action === "enqueue"
      || parseDomainTasks(requestedDomains).length > queueThreshold;

    if (body.action === "resume") {
      if (typeof body.run_id !== "string" || !body.run_id.trim()) {
        return new Response(JSON.stringify({ error: "A scrape batch ID is required to resume." }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const { data: resumed, error: resumeError } = await supabase.rpc("resume_scrape_run", {
        p_run_id: body.run_id,
        p_user_id: userId,
      });
      if (resumeError || !resumed) {
        const message = resumeError?.message ?? "Could not resume this scrape batch.";
        const status = /not enough credits/i.test(message) ? 402 : /not found|not paused/i.test(message) ? 409 : 503;
        return new Response(JSON.stringify({ error: message }), {
          status, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      const dispatcherSecret = Deno.env.get("SCRAPE_DISPATCHER_SECRET");
      if (dispatcherSecret) EdgeRuntime.waitUntil(kickScrapeWorker(supabaseUrl, dispatcherSecret));
      return new Response(JSON.stringify({ ...resumed, success: true }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (shouldQueue) {
      const tasks = parseDomainTasks(requestedDomains);
      if (tasks.length === 0) {
        return new Response(JSON.stringify({ error: "Enter at least one domain or website URL." }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }

      const sourceType = body.source_type === "maps" ? "maps" : "website";
      const sourceQuery = typeof body.source_query === "string" ? body.source_query.trim().slice(0, 200) : "";
      const intent = typeof body.intent === "string" ? body.intent.trim().slice(0, 200) : "";
      const batchLabel = typeof body.batch_label === "string" ? body.batch_label.trim().slice(0, 120) : "";
      const { data: queued, error: enqueueError } = await supabase.rpc("enqueue_scrape_batch", {
        p_user_id: userId,
        p_source_type: sourceType,
        p_source_query: sourceQuery || null,
        p_batch_label: batchLabel || null,
        p_intent: intent,
        p_tasks: tasks.map((task) => ({
          input: task.input,
          domain: task.domain,
          start_url: task.startUrl,
          error: task.error,
        })),
      });
      if (enqueueError || !queued) {
        const message = enqueueError?.message ?? "Could not add domains to the scrape queue.";
        const status = /not enough credits/i.test(message) ? 402 : 503;
        return new Response(JSON.stringify({ error: message }), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
      const runId = typeof queued.run_id === "string" ? queued.run_id : "";
      if (!runId) {
        return new Response(JSON.stringify({ error: "The queue did not return a scrape batch ID." }), {
          status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const { count: initialJobCount, error: initialCountError } = await supabase.from("scrape_domain_jobs")
        .select("ordinal", { count: "exact", head: true })
        .eq("run_id", runId);
      if (initialCountError) {
        return new Response(JSON.stringify({ error: `Could not verify queued domains: ${initialCountError.message}`, run_id: runId }), {
          status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      if (initialJobCount !== tasks.length) {
        const presentOrdinals = new Set<number>();
        for (let offset = 0; ; offset += 1000) {
          const { data: rows, error: ordinalsError } = await supabase.from("scrape_domain_jobs")
            .select("ordinal")
            .eq("run_id", runId)
            .order("ordinal")
            .range(offset, offset + 999);
          if (ordinalsError) {
            return new Response(JSON.stringify({ error: `Could not reconcile queued domains: ${ordinalsError.message}`, run_id: runId }), {
              status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" },
            });
          }
          (rows ?? []).forEach((row) => presentOrdinals.add(row.ordinal));
          if ((rows ?? []).length < 1000) break;
        }
        const missingJobs = tasks.flatMap((task, index) => presentOrdinals.has(index + 1) ? [] : [{
          run_id: runId,
          user_id: userId,
          ordinal: index + 1,
          input: task.input,
          domain: task.domain,
          start_url: task.startUrl,
          intent,
          source_type: sourceType,
          status: "queued",
          error: task.error,
          credit_charged: sourceType === "maps" && !task.error,
        }]);
        for (let offset = 0; offset < missingJobs.length; offset += 500) {
          const { error: repairError } = await supabase.from("scrape_domain_jobs")
            .upsert(missingJobs.slice(offset, offset + 500), { onConflict: "run_id,ordinal", ignoreDuplicates: true });
          if (repairError) {
            return new Response(JSON.stringify({ error: `Could not queue every domain: ${repairError.message}`, run_id: runId }), {
              status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" },
            });
          }
        }
      }

      const { count: confirmedJobCount, error: confirmCountError } = await supabase.from("scrape_domain_jobs")
        .select("ordinal", { count: "exact", head: true })
        .eq("run_id", runId);
      if (confirmCountError || confirmedJobCount !== tasks.length) {
        return new Response(JSON.stringify({
          error: confirmCountError?.message ?? `The queue stored ${confirmedJobCount ?? 0} of ${tasks.length} domains.`,
          run_id: runId,
        }), { status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }

      const dispatcherSecret = Deno.env.get("SCRAPE_DISPATCHER_SECRET");
      if (dispatcherSecret) EdgeRuntime.waitUntil(kickScrapeWorker(supabaseUrl, dispatcherSecret));
      return new Response(JSON.stringify({
        run_id: runId,
        queued: true,
        total_domains: confirmedJobCount,
        valid_domains: queued.valid_domains,
        credits_remaining: queued.credits_remaining,
        source_type: sourceType,
      }), { status: 202, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    const tasks = parseDomainTasks(requestedDomains);

    if (tasks.length === 0) {
      return new Response(JSON.stringify({ error: "No valid domains provided. Please enter a domain like example.com" }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const validTasks = tasks.filter((task) => !task.error);
    const domainsToProcess = validTasks.map((task) => task.domain);
    let creditsRemaining: number | null = null;

    if (validTasks.length > 0) {
      const { data: creditData, error: creditError } = await supabase.rpc("consume_user_credits", {
        p_user_id: userId,
        p_amount: validTasks.length,
        p_reason: "email_domain_scrape",
      });
      const creditResult = Array.isArray(creditData) ? creditData[0] : creditData;
      if (creditError || !creditResult) {
        return new Response(JSON.stringify({ error: "Could not verify credit balance." }), { status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
      creditsRemaining = Number(creditResult.total_remaining);
      if (!creditResult.allowed) {
        return new Response(JSON.stringify({
          error: `Not enough credits. This scrape needs ${validTasks.length} credits; ${creditResult.total_remaining} remain.`,
          credits_remaining: creditResult.total_remaining,
        }), { status: 402, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
    }

    const isBulk = tasks.length > 1;
    const primaryDomain = tasks[0].domain || tasks[0].input;
    const sourceType = body.source_type === "maps" ? "maps" : "website";
    const sourceQuery = typeof body.source_query === "string"
      ? body.source_query.trim().slice(0, 200) || null
      : null;
    const requestedIntent = typeof body.intent === "string" && body.intent.trim()
      ? body.intent.trim().slice(0, 200)
      : sourceQuery ?? "";
    const requestedLabel = typeof body.batch_label === "string"
      ? body.batch_label.trim().slice(0, 120)
      : "";

    const { data: run, error: runError } = await supabase
      .from("scraping_runs")
      .insert({
        user_id: userId,
        domain: primaryDomain,
        is_bulk: isBulk,
        status: "running",
        source_type: sourceType,
        source_query: sourceQuery,
        batch_label: requestedLabel || `${sourceType === "maps" ? "Maps" : "Website"}: ${sourceQuery || primaryDomain}`,
      })
      .select()
      .single();

    if (runError || !run) {
      return new Response(
        JSON.stringify({ error: "Failed to create scraping run in the database." }),
        { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const runId = run.id;
    type DomainResult = {
      domain: string;
      business_name: string;
      service_summary: string;
      category: string;
      source: "website" | "maps";
      emails: string[];
      status: string;
      pages_scanned: number;
      error: string | null;
    };

    const processBatch = async (emit: (event: Record<string, unknown>) => Promise<void>) => {
      const results: DomainResult[] = [];
      for (let index = 0; index < tasks.length; index += 1) {
        const task = tasks[index];
        const domain = task.domain || task.input;
        await emit({ type: "progress", current: index + 1, completed: index, total: tasks.length, domain, phase: "processing" });

        let result: DomainResult;
        if (task.error) {
          result = {
            domain,
            business_name: domain,
            service_summary: "This entry could not be processed as a public website.",
            category: "Other",
            source: sourceType,
            emails: [],
            status: "failed",
            pages_scanned: 0,
            error: task.error,
          };
        } else {
          try {
            const intent = requestedIntent || inferIndustryIntent(task.input);
            const scraped = await scrapeDomain(task.domain, intent, task.startUrl ?? undefined);
            result = {
              domain: task.domain,
              business_name: scraped.business_name,
              service_summary: scraped.service_summary,
              category: scraped.category,
              source: sourceType,
              emails: scraped.emails,
              status: scraped.status,
              pages_scanned: scraped.pagesScanned,
              error: scraped.error,
            };
          } catch (error) {
            console.error(`Domain scrape failed for ${task.domain}:`, error instanceof Error ? error.message : "unknown error");
            result = {
              domain: task.domain,
              business_name: task.domain,
              service_summary: "The website could not be processed.",
              category: "Other",
              source: sourceType,
              emails: [],
              status: "failed",
              pages_scanned: 0,
              error: "The site could not be reached or processed. Check the address and try again.",
            };
          }
        }

        try {
          const { error: resultError } = await supabase.from("scrape_results").insert({
            run_id: runId,
            user_id: userId,
            domain: result.domain,
            business_name: result.business_name,
            service_summary: result.service_summary,
            category: result.category,
            emails: result.emails,
            status: result.status,
            pages_scanned: result.pages_scanned,
            error: result.error,
          });
          if (resultError) throw resultError;
        } catch (error) {
          console.error(`Could not save scrape result for ${domain}:`, error instanceof Error ? error.message : "unknown error");
          result.status = "failed";
          result.error = "The domain was processed, but its result could not be saved to history.";
        }

        await emit({ type: "result", result });
        results.push(result);
        await emit({ type: "progress", current: index + 1, completed: index + 1, total: tasks.length, domain, phase: "completed" });
      }

      const discoveredAt = new Date().toISOString();
      const uniqueContacts = new Map<string, { user_id: string; email: string; domain: string; source_run_id: string; last_seen_at: string }>();
      for (const result of results) {
        for (const rawEmail of result.emails) {
          const email = rawEmail.trim().toLowerCase();
          if (!email) continue;
          uniqueContacts.set(email, {
            user_id: userId,
            email,
            domain: result.domain,
            source_run_id: runId,
            last_seen_at: discoveredAt,
          });
        }
      }
      if (uniqueContacts.size > 0) {
        try {
          const { error: contactIndexError } = await supabase
            .from("email_contacts")
            .upsert([...uniqueContacts.values()], { onConflict: "user_id,email" });
          if (contactIndexError) throw contactIndexError;
        } catch (error) {
          console.error("Could not update the normalized email directory:", error instanceof Error ? error.message : "unknown error");
        }
      }

      const totalEmails = results.reduce((sum, result) => sum + result.emails.length, 0);
      const overallStatus = results.every((result) => result.status === "failed") ? "failed" : "completed";
      try {
        const { error: runUpdateError } = await supabase.from("scraping_runs")
          .update({ status: overallStatus, total_emails: totalEmails }).eq("id", runId);
        if (runUpdateError) throw runUpdateError;
      } catch (error) {
        console.error("Could not finalize scrape history:", error instanceof Error ? error.message : "unknown error");
      }

      return {
        run_id: runId,
        total_emails: totalEmails,
        domains_scraped: tasks.length,
        credits_remaining: creditsRemaining,
        results,
      };
    };

    if (body.stream === true) {
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      const writer = writable.getWriter();
      const encoder = new TextEncoder();
      let writeQueue = Promise.resolve();
      const emit = (event: Record<string, unknown>) => {
        writeQueue = writeQueue.then(() => writer.write(encoder.encode(`${JSON.stringify(event)}\n`))).catch(() => undefined);
        return writeQueue;
      };
      void (async () => {
        try {
          const payload = await processBatch(emit);
          await emit({ type: "complete", ...payload });
        } catch (error) {
          await emit({ type: "error", error: error instanceof Error ? error.message : "The batch could not be completed." });
        } finally {
          await writeQueue;
          try { await writer.close(); } catch { /* client may have disconnected */ }
        }
      })();
      return new Response(readable, {
        headers: { ...corsHeaders, "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-cache" },
      });
    }

    const payload = await processBatch(async () => undefined);
    return new Response(JSON.stringify(payload), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(
      JSON.stringify({ error: err instanceof Error ? err.message : "An unexpected error occurred during scraping." }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});
