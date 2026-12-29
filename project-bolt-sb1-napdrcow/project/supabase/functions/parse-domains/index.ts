import { createClient } from "npm:@supabase/supabase-js@2.57.4";
import { filterRelevantCompanies } from "../_shared/company-intent.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey, X-Domain-Parse-Dispatcher-Secret",
};

const EXHIBITION_LISTING_MARKERS = [
  "exhibitor list", "exhibitor directory", "exhibitor catalogue", "exhibitor catalog",
  "our exhibitors", "meet the exhibitors", "exhibiting companies", "list of exhibitors",
  "participant list", "participants list", "participant directory", "participants directory",
  "list of participants", "exhibition directory", "exhibitor search results",
];

const DISTRIBUTOR_LISTING_MARKERS = [
  "supplier directory", "supplier list", "vendor directory", "vendor list",
  "seller directory", "seller list", "distributor directory", "distributor list",
  "manufacturer directory", "manufacturer list", "wholesale directory",
  "marketplace sellers", "authorized distributors", "supplier search results",
  "vendor search results", "seller search results",
];

const TARGET_URL_ENTITIES = [
  "exhibitor", "exhibitors", "participant", "participants", "supplier", "suppliers",
  "vendor", "vendors", "seller", "sellers", "manufacturer", "manufacturers",
  "distributor", "distributors",
];

const TARGET_URL_DIRECTORY_MARKERS = [
  "directory", "directories", "list", "lists", "catalog", "catalogue", "catalogues",
  "companies", "results", "exhibitor", "exhibitors", "participant", "participants",
  "supplier", "suppliers", "vendor", "vendors", "seller", "sellers", "distributor",
  "distributors", "manufacturer", "manufacturers",
];

const BLOCKED_URL_SEGMENTS = new Set([
  "affiliate", "affiliates", "career", "careers", "cookie", "cookies", "job", "jobs",
  "legal", "partner", "partners", "partnership", "partnerships", "policy", "policies",
  "privacy", "terms",
]);

const LISTING_ELEMENT_MARKERS = /(?:^|[-_\s])(?:card|item|listing|result|company|profile|entry|record)(?:$|[-_\s])/i;
const LISTING_WRAPPER_MARKERS = /(?:^|[-_\s])(?:description|wrapper|container|main|grid|pagination|category|categories|filters|header|footer|navigation|body)(?:$|[-_\s])/i;
const NON_PROFILE_ACTION_MARKERS = /(?:^|[/\s_-])(?:application|apply|stand|ticket|registration|register|enquiry|enquire|sponsor|sponsorship)(?:$|[/\s_-])/i;
const GENERIC_LINK_LABELS = new Set(["website", "visit", "visit website", "details", "more", "learn more", "view", "click here"]);
const WEBSITE_LINK_LABELS = /(?:website|web site|homepage|home page|official site|company site|visit site)/i;
const PROFILE_PATH_MARKERS = /(?:company|profile|exhibitor|participant|supplier|vendor|seller|distributor|manufacturer|about|contact|team|organization|organisation)/i;
const MAX_DIRECTORY_PAGES = 100;
const PROFILE_FETCH_BATCH_SIZE = 4;
const MAX_PROFILE_PAGES_PER_EXHIBITOR = 10;
const MAX_EXTERNAL_HREFS_PER_EXHIBITOR = 20;
const MAX_EXTERNAL_REDIRECTS = 5;
const MAX_EXHIBITOR_PROCESSING_MS = 25000;

const CATEGORY_KEYWORDS: Record<string, string[]> = {
  "Technology & IT": ["tech", "technology", "software", "it", "digital", "cloud", "data", "ai", "cyber", "saas", "app"],
  "Manufacturing": ["manufact", "factory", "industrial", "production", "machinery", "equipment"],
  "Energy": ["energy", "solar", "wind", "power", "renewable", "electric", "battery"],
  "Healthcare": ["health", "medical", "pharma", "biotech", "clinic", "hospital", "med"],
  "Food & Beverage": ["food", "beverage", "drink", "catering", "restaurant", "gastronomy", "wine"],
  "Construction": ["construct", "building", "architect", "engineering", "infra"],
  "Automotive": ["auto", "car", "vehicle", "mobility", "transport"],
  "Fashion & Apparel": ["fashion", "apparel", "clothing", "textile", "garment", "wear"],
  "Finance": ["finance", "bank", "insurance", "invest", "fintech", "payment"],
  "Education": ["education", "learn", "school", "academy", "training", "course"],
  "Agriculture": ["agri", "farm", "crop", "livestock", "garden"],
  "Logistics": ["logistic", "shipping", "freight", "cargo", "supply chain", "warehouse"],
  "Real Estate": ["real estate", "property", "realtor", "housing"],
  "Marketing & Media": ["marketing", "media", "advertis", "publish", "broadcast", "pr "],
  "Chemicals": ["chem", "plastic", "polymer", "coating"],
};

const COMMON_PUBLIC_SUFFIXES = new Set([
  "com", "org", "net", "io", "co", "eu", "de", "fr", "uk", "us",
  "info", "biz", "shop", "store", "online", "site", "tech", "app",
  "dev", "ai", "cloud", "agency", "world", "hub", "group", "global",
  "inc", "ltd", "industries", "systems", "solutions", "services",
]);

function categorize(text: string): string {
  const lower = (text || "").toLowerCase();
  for (const [category, keywords] of Object.entries(CATEGORY_KEYWORDS)) {
    if (keywords.some((k) => lower.includes(k))) return category;
  }
  return "Other";
}

function stripNonContentHtml(html: string): string {
  return html
    .replace(/<!--([\s\S]*?)-->/g, " ")
    .replace(/<(script|style|noscript|nav|header|footer|aside)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
}

function detectSourceType(html: string): string {
  const content = html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").toLowerCase();
  if (EXHIBITION_LISTING_MARKERS.some((marker) => content.includes(marker))) return "exhibition";
  if (DISTRIBUTOR_LISTING_MARKERS.some((marker) => content.includes(marker))) return "b2b";
  return "generic";
}

function isDesignatedTargetUrl(url: URL): boolean {
  const pathTokens = `${url.pathname} ${url.search}`.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (pathTokens.some((token) => BLOCKED_URL_SEGMENTS.has(token))) return false;
  const tokens = `${url.hostname} ${url.pathname}`.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const hasTargetEntity = TARGET_URL_ENTITIES.some((marker) => tokens.includes(marker));
  const hasDirectoryMarker = TARGET_URL_DIRECTORY_MARKERS.some((marker) => tokens.includes(marker));
  return hasTargetEntity && hasDirectoryMarker;
}

function extractRootDomain(host: string): string {
  const parts = host.split(".");
  if (parts.length <= 2) return host;
  const twoPartTlds = ["co.uk", "co.jp", "com.au", "com.br", "co.nz", "com.cn", "co.in"];
  const lastTwo = parts.slice(-2).join(".");
  if (twoPartTlds.includes(lastTwo)) {
    return parts.slice(-3).join(".");
  }
  return parts.slice(-2).join(".");
}

interface ExtractedDomain {
  domain: string | null;
  name: string | null;
  business_name: string;
  service_summary: string;
  category: string;
  source: "exhibition" | "b2b";
  source_page_url: string | null;
  directory_href: string | null;
  directory_hrefs: string[];
  intermediate_hrefs: string[];
  source_page_number: number;
}

const SOCIAL_UTILITY_DOMAINS = [
  "facebook.com", "twitter.com", "x.com", "instagram.com", "linkedin.com",
  "youtube.com", "tiktok.com", "pinterest.com", "snapchat.com", "reddit.com",
  "whatsapp.com", "telegram.org", "github.com", "gitlab.com",
  "google.com", "googleapis.com", "gstatic.com", "google-analytics.com",
  "w3.org", "schema.org", "jquery.com", "cdn.jsdelivr.net",
  "unpkg.com", "cloudflare.com", "cloudfront.net", "jsdelivr.net",
  "bootstrapcdn.com", "fontawesome.com",
  "wordpress.com", "wp.com", "gravatar.com", "addtoany.com",
  "addthis.com", "sharethis.com",
];

function isSocialOrUtility(host: string): boolean {
  return SOCIAL_UTILITY_DOMAINS.some((s) => host === s || host.endsWith("." + s));
}

function isCommonPublicSuffix(domain: string): boolean {
  return COMMON_PUBLIC_SUFFIXES.has(domain);
}

interface HrefLink {
  href: string;
  url: URL | null;
  label: string;
  tag_name: string;
  preferred_website: boolean;
}

interface DirectoryEntry {
  name: string;
  service_summary: string;
  directory_href: string | null;
  directory_hrefs: string[];
  source_page_url: string;
  source_page_number: number;
  profile_url: URL | null;
  href_links: HrefLink[];
}

interface StoredDirectoryEntry extends Omit<DirectoryEntry, "profile_url" | "href_links"> {
  profile_url: string | null;
  href_links: Array<Omit<HrefLink, "url"> & { url: string | null }>;
}

function storeDirectoryEntry(entry: DirectoryEntry): StoredDirectoryEntry {
  return {
    ...entry,
    profile_url: entry.profile_url?.toString() ?? null,
    href_links: entry.href_links.map((link) => ({
      ...link,
      url: link.url?.toString() ?? null,
    })),
  };
}

function isStoredDirectoryEntry(value: unknown): value is StoredDirectoryEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.name === "string" &&
    typeof entry.service_summary === "string" &&
    (typeof entry.directory_href === "string" || entry.directory_href === null) &&
    Array.isArray(entry.directory_hrefs) &&
    entry.directory_hrefs.every((href) => typeof href === "string") &&
    typeof entry.source_page_url === "string" &&
    typeof entry.source_page_number === "number" &&
    (typeof entry.profile_url === "string" || entry.profile_url === null) &&
    Array.isArray(entry.href_links) &&
    entry.href_links.every((value) => {
      if (!value || typeof value !== "object") return false;
      const link = value as Record<string, unknown>;
      return typeof link.href === "string" &&
        (typeof link.url === "string" || link.url === null) &&
        typeof link.label === "string" &&
        typeof link.tag_name === "string" &&
        typeof link.preferred_website === "boolean";
    });
}

function restoreDirectoryEntry(entry: StoredDirectoryEntry): DirectoryEntry {
  const sourceUrl = new URL(entry.source_page_url);
  return {
    ...entry,
    profile_url: entry.profile_url ? resolveHref(entry.profile_url, sourceUrl) : null,
    href_links: entry.href_links.map((link) => ({
      ...link,
      url: link.url ? resolveHref(link.url, sourceUrl) : null,
    })),
  };
}

function isExtractedDomain(value: unknown): value is ExtractedDomain {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return (typeof entry.domain === "string" || entry.domain === null) &&
    (typeof entry.name === "string" || entry.name === null) &&
    typeof entry.business_name === "string" &&
    typeof entry.service_summary === "string" &&
    typeof entry.category === "string" &&
    (entry.source === "exhibition" || entry.source === "b2b") &&
    (typeof entry.source_page_url === "string" || entry.source_page_url === null) &&
    (typeof entry.directory_href === "string" || entry.directory_href === null) &&
    Array.isArray(entry.directory_hrefs) &&
    Array.isArray(entry.intermediate_hrefs) &&
    typeof entry.source_page_number === "number";
}

function getAttributeValue(attributes: string, name: string): string | null {
  const match = attributes.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'<>\\x60]+))`, "i"));
  const value = match?.[1] ?? match?.[2] ?? match?.[3];
  return value === undefined ? null : value.replace(/&(#x[\da-f]+|#\d+|amp|quot|apos|lt|gt);/gi, (entity, reference: string) => {
    const normalizedReference = reference.toLowerCase();
    if (!normalizedReference.startsWith("#")) {
      const namedEntities: Record<string, string> = {
        amp: "&",
        quot: '"',
        apos: "'",
        lt: "<",
        gt: ">",
      };
      return namedEntities[normalizedReference] ?? entity;
    }

    const codePoint = normalizedReference.startsWith("#x")
      ? Number.parseInt(normalizedReference.slice(2), 16)
      : Number.parseInt(normalizedReference.slice(1), 10);
    return Number.isInteger(codePoint) && codePoint > 0 && codePoint <= 0x10ffff
      ? String.fromCodePoint(codePoint)
      : "\uFFFD";
  });
}

function cleanHtmlText(html: string): string {
  return html.replace(/<[^>]*>/g, " ").replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&").replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, " ").trim();
}

function resolveHref(href: string, baseUrl: URL): URL | null {
  try {
    const url = new URL(href.replace(/&amp;/gi, "&"), baseUrl);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

function extractHrefLinks(html: string, baseUrl: URL): HrefLink[] {
  const links: HrefLink[] = [];
  const tagPattern = /<([a-z][a-z0-9:-]*)\b([^>]*)>/gi;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = tagPattern.exec(html)) !== null) {
    const tagName = tagMatch[1].toLowerCase();
    const attributes = tagMatch[2];
    const href = getAttributeValue(attributes, "href");
    if (href === null) continue;
    let label = getAttributeValue(attributes, "aria-label") ||
      getAttributeValue(attributes, "title") || getAttributeValue(attributes, "alt") || "";
    let imageAlt = "";
    if (tagName === "a") {
      const contentStart = tagPattern.lastIndex;
      const closingAnchor = html.toLowerCase().indexOf("</a", contentStart);
      const nextAnchorMatch = /<a\b/i.exec(html.slice(contentStart));
      const nextAnchor = nextAnchorMatch ? contentStart + nextAnchorMatch.index : -1;
      const contentEnd = closingAnchor >= 0 && (nextAnchor < 0 || closingAnchor < nextAnchor)
        ? closingAnchor
        : nextAnchor >= 0 ? nextAnchor : contentStart;
      const anchorHtml = html.slice(contentStart, contentEnd);
      const imageAttributes = anchorHtml.match(/<img\b([^>]*)>/i)?.[1] ?? "";
      imageAlt = getAttributeValue(imageAttributes, "alt") ?? "";
      label = cleanHtmlText(anchorHtml) || imageAlt || label;
    }
    const linkMetadata = [
      label,
      getAttributeValue(attributes, "aria-label") ?? "",
      getAttributeValue(attributes, "title") ?? "",
      getAttributeValue(attributes, "class") ?? "",
      getAttributeValue(attributes, "rel") ?? "",
      imageAlt,
    ].join(" ");
    links.push({
      href,
      url: resolveHref(href, baseUrl),
      label,
      tag_name: tagName,
      preferred_website: WEBSITE_LINK_LABELS.test(linkMetadata) || /logo/i.test(linkMetadata),
    });
  }
  return links;
}

function extractDirectoryEntriesFromHtml(html: string, sourceUrl: URL, pageNumber: number): DirectoryEntry[] {
  const entries = new Map<string, DirectoryEntry>();
  const recordPattern = /<(tr|li)\b[^>]*>[\s\S]*?<\/\1\s*>|<div\b[^>]*(?:class|id)=["'][^"']*["'][^>]*>[\s\S]*?<\/div\s*>|<a\b[^>]*>[\s\S]*?<\/a\s*>/gi;
  let recordMatch: RegExpExecArray | null;
  while ((recordMatch = recordPattern.exec(html)) !== null) {
    const record = recordMatch[0];
    const openingTag = record.slice(0, record.indexOf(">") + 1);
    const isListRecord = /<(tr|li)\b/i.test(openingTag);
    const containerMarker = getAttributeValue(openingTag, "class") ?? getAttributeValue(openingTag, "id") ?? "";
    const isMarkedContainer = /^<div\b/i.test(openingTag) &&
      LISTING_ELEMENT_MARKERS.test(containerMarker) &&
      !LISTING_WRAPPER_MARKERS.test(containerMarker);
    const anchorHref = /^<a\b/i.test(openingTag) ? getAttributeValue(openingTag, "href") : null;
    const anchorUrl = anchorHref ? resolveHref(anchorHref, sourceUrl) : null;
    const isProfileAnchor = /^<a\b/i.test(openingTag) && anchorUrl !== null &&
      isSameSite(anchorUrl, sourceUrl.hostname) && !isSamePagePath(anchorUrl, sourceUrl) &&
      PROFILE_PATH_MARKERS.test(anchorUrl.pathname);
    if (!isListRecord && !isMarkedContainer && !isProfileAnchor) continue;
    const hrefLinks = extractHrefLinks(record, sourceUrl);
    if (hrefLinks.length === 0) continue;
    const internalLinks = hrefLinks.filter((link) =>
      (link.tag_name === "a" || link.tag_name === "area") &&
      link.url && isSameSite(link.url, sourceUrl.hostname) &&
      !isSamePagePath(link.url, sourceUrl)
    );
    const hasPotentialCompanyLink = internalLinks.some((link) =>
      !NON_PROFILE_ACTION_MARKERS.test(`${link.url!.pathname} ${link.label}`)
    ) || hrefLinks.some((link) =>
      (link.tag_name === "a" || link.tag_name === "area") &&
      link.url && !isSameSite(link.url, sourceUrl.hostname) &&
      !NON_PROFILE_ACTION_MARKERS.test(`${link.url.pathname} ${link.label}`)
    );
    if (isListRecord && !hasPotentialCompanyLink) continue;
    const profileLink = internalLinks.find((link) =>
      PROFILE_PATH_MARKERS.test(link.url!.pathname) &&
      !NON_PROFILE_ACTION_MARKERS.test(`${link.url!.pathname} ${link.label}`)
    ) ?? internalLinks.find((link) =>
      PROFILE_PATH_MARKERS.test(link.label) &&
      !NON_PROFILE_ACTION_MARKERS.test(`${link.url!.pathname} ${link.label}`)
    ) ?? internalLinks.find((link) =>
      !GENERIC_LINK_LABELS.has(link.label.toLowerCase()) &&
      !NON_PROFILE_ACTION_MARKERS.test(`${link.url!.pathname} ${link.label}`)
    ) ?? null;
    const name = (profileLink?.label && !GENERIC_LINK_LABELS.has(profileLink.label.toLowerCase())
      ? profileLink.label
      : hrefLinks.find((link) => link.label && !GENERIC_LINK_LABELS.has(link.label.toLowerCase()))?.label)
      || cleanHtmlText(record.match(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]\s*>/i)?.[1] ?? "")
      || "Unnamed exhibitor";
    const recordText = cleanHtmlText(record);
    const serviceSummary = recordText.replace(name, "").trim().slice(0, 240) || "Core services not listed in source.";
    const rawHrefs = hrefLinks.map((link) => link.href);
    const key = `${profileLink?.url?.toString() ?? ""}|${name}|${rawHrefs.join("|")}`;
    if (!entries.has(key)) {
      entries.set(key, {
        name: name.slice(0, 120),
        service_summary: serviceSummary,
        directory_href: profileLink?.href ?? null,
        directory_hrefs: rawHrefs,
        source_page_url: sourceUrl.toString(),
        source_page_number: pageNumber,
        profile_url: profileLink?.url ?? null,
        href_links: hrefLinks,
      });
    }
  }
  return Array.from(entries.values());
}

function isSafePublicWebUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) return false;
  if (!host.includes(".") || host.includes(":") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return false;
  return !/(?:^|\.)(?:localhost|local|internal|test|invalid|onion|lan|home|corp|intranet|private)$/.test(host);
}

function looksLikeRedirectUrl(url: URL): boolean {
  return /(?:^|\/)(?:redirect|track|click|outbound|short|visit|go)(?:\/|$)/i.test(url.pathname) ||
    Array.from(url.searchParams.keys()).some((key) => /^(?:url|target|dest|destination|redirect|redirect_url|to)$/i.test(key));
}

async function followPublicRedirects(url: URL, intermediateHrefs: Set<string>, deadline?: number): Promise<URL | null> {
  let currentUrl = new URL(url.toString());
  for (let redirectCount = 0; redirectCount <= MAX_EXTERNAL_REDIRECTS; redirectCount++) {
    const remainingMs = deadline === undefined ? 8000 : deadline - Date.now();
    if (remainingMs <= 0) return null;
    if (!isSafePublicWebUrl(currentUrl)) return null;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), Math.min(8000, remainingMs));
    let response: Response;
    try {
      response = await fetch(currentUrl.toString(), {
        signal: controller.signal,
        headers: { "User-Agent": "Mozilla/5.0 (compatible; MailHarvestDomainParser/1.0; +https://mailharvest.app/bot)", Accept: "text/html,application/xhtml+xml" },
        redirect: "manual",
      });
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
    }

    if (response.status < 300 || response.status >= 400) {
      await response.body?.cancel();
      return currentUrl;
    }
    const location = response.headers.get("Location");
    await response.body?.cancel();
    if (!location || redirectCount === MAX_EXTERNAL_REDIRECTS) return null;
    intermediateHrefs.add(location);
    const nextUrl = resolveHref(location, currentUrl);
    if (!nextUrl || !isSafePublicWebUrl(nextUrl)) return null;
    currentUrl = nextUrl;
  }
  return null;
}

function isRelevantInternalLink(link: HrefLink, baseUrl: URL): boolean {
  return (link.tag_name === "a" || link.tag_name === "area") &&
    !!link.url && isSameSite(link.url, baseUrl.hostname) &&
    !isSamePagePath(link.url, baseUrl) &&
    (PROFILE_PATH_MARKERS.test(link.url.pathname) || PROFILE_PATH_MARKERS.test(link.label));
}

function extractVisibleCompanyDomain(html: string, entry: DirectoryEntry, sourceType: string): ExtractedDomain | null {
  const content = cleanHtmlText(stripNonContentHtml(html));
  const match = content.match(/(?:website|web\s*site|homepage|home\s*page|official\s+site)\s*[:-]?\s*((?:https?:\/\/|www\.)?[a-z0-9][a-z0-9.-]*\.[a-z]{2,}(?:\/[^\s,;)]*)?)/i);
  if (!match) return null;
  const sourceUrl = new URL(entry.source_page_url);
  const visibleUrl = resolveHref(/^https?:\/\//i.test(match[1]) ? match[1] : `https://${match[1]}`, sourceUrl);
  if (!visibleUrl || !isSafePublicWebUrl(visibleUrl) ||
    isSameSite(visibleUrl, sourceUrl.hostname) ||
    isSocialOrUtility(visibleUrl.hostname.toLowerCase())) return null;
  const domain = extractRootDomain(visibleUrl.hostname.toLowerCase().replace(/^www\./, ""));
  if (isCommonPublicSuffix(domain)) return null;
  return {
    domain,
    name: entry.name,
    business_name: entry.name,
    service_summary: entry.service_summary,
    category: categorize(`${entry.name} ${entry.service_summary} ${domain}`),
    source: sourceType === "exhibition" ? "exhibition" : "b2b",
    source_page_url: entry.source_page_url,
    directory_href: entry.directory_href,
    directory_hrefs: entry.directory_hrefs,
    intermediate_hrefs: [],
    source_page_number: entry.source_page_number,
  };
}

async function resolveCompanyHref(
  links: HrefLink[],
  entry: DirectoryEntry,
  sourceType: string,
  intermediateHrefs: Set<string>,
  preferredOnly = false,
  deadline?: number,
): Promise<ExtractedDomain | null> {
  const sourceUrl = new URL(entry.source_page_url);
  const candidates = links
    .filter((link) =>
      (link.tag_name === "a" || link.tag_name === "area") &&
      link.url && (!isSameSite(link.url, sourceUrl.hostname) || looksLikeRedirectUrl(link.url)) &&
      (!preferredOnly || link.preferred_website)
    )
    .sort((left, right) =>
      Number(right.preferred_website) - Number(left.preferred_website)
    );
  if (candidates.length > MAX_EXTERNAL_HREFS_PER_EXHIBITOR) {
    console.warn(`Inspecting only the first ${MAX_EXTERNAL_HREFS_PER_EXHIBITOR} outbound links for exhibitor:`, entry.name);
    candidates.length = MAX_EXTERNAL_HREFS_PER_EXHIBITOR;
  }

  for (const link of candidates) {
    if (deadline !== undefined && Date.now() >= deadline) break;
    const candidateUrl = link.url!;
    if (isSocialOrUtility(candidateUrl.hostname.toLowerCase())) continue;
    intermediateHrefs.add(link.href);
    let destination = await followPublicRedirects(candidateUrl, intermediateHrefs, deadline);
    if (!destination && (!deadline || Date.now() < deadline) &&
      !looksLikeRedirectUrl(candidateUrl) && isSafePublicWebUrl(candidateUrl)) {
      destination = candidateUrl;
    }
    if (!destination || isSameSite(destination, sourceUrl.hostname) || isSocialOrUtility(destination.hostname.toLowerCase())) continue;
    const domain = extractRootDomain(destination.hostname.toLowerCase().replace(/^www\./, ""));
    if (isCommonPublicSuffix(domain)) continue;
    return {
      domain,
      name: entry.name,
      business_name: entry.name,
      service_summary: entry.service_summary,
      category: categorize(`${entry.name} ${entry.service_summary} ${domain}`),
      source: sourceType === "exhibition" ? "exhibition" : "b2b",
      source_page_url: entry.source_page_url,
      directory_href: entry.directory_href,
      directory_hrefs: entry.directory_hrefs,
      intermediate_hrefs: Array.from(intermediateHrefs),
      source_page_number: entry.source_page_number,
    };
  }
  return null;
}

async function extractEntryDomain(entry: DirectoryEntry, sourceType: string): Promise<ExtractedDomain> {
  const deadline = Date.now() + MAX_EXHIBITOR_PROCESSING_MS;
  const intermediateHrefs = new Set<string>();
  const visitedPages = new Set<string>();
  const pendingPages: URL[] = [];
  const socialLinks: HrefLink[] = [];
  const outboundLinks: HrefLink[] = [];
  const listingUrl = new URL(entry.source_page_url);
  const profileLinks = entry.href_links.filter((link) =>
    (link.tag_name === "a" || link.tag_name === "area") &&
    link.url && isSameSite(link.url, listingUrl.hostname) &&
    !isSamePagePath(link.url, listingUrl) &&
    (link.url.toString() === entry.profile_url?.toString() ||
      PROFILE_PATH_MARKERS.test(link.url.pathname) ||
      PROFILE_PATH_MARKERS.test(link.label))
  );
  profileLinks.sort((left, right) =>
    Number(right.url?.toString() === entry.profile_url?.toString()) -
    Number(left.url?.toString() === entry.profile_url?.toString())
  );
  for (const link of profileLinks) {
    if (link.url && !pendingPages.some((pageUrl) => pageUrl.toString() === link.url?.toString())) {
      pendingPages.push(link.url);
    }
  }

  while (pendingPages.length > 0 && visitedPages.size < MAX_PROFILE_PAGES_PER_EXHIBITOR &&
    Date.now() < deadline) {
    const pageUrl = pendingPages.shift()!;
    const pageKey = pageUrl.toString();
    if (visitedPages.has(pageKey)) continue;
    visitedPages.add(pageKey);
    const html = await fetchPage(pageUrl, deadline);
    if (!html) {
      if (Date.now() >= deadline) break;
      console.warn(`Skipping unavailable exhibitor profile: ${pageKey}`);
      continue;
    }
    const links = extractHrefLinks(stripNonContentHtml(html), pageUrl);
    for (const link of links) intermediateHrefs.add(link.href);
    const visibleDomain = extractVisibleCompanyDomain(html, entry, sourceType);
    if (visibleDomain) {
      visibleDomain.intermediate_hrefs = Array.from(intermediateHrefs);
      return visibleDomain;
    }
    const companyDomain = await resolveCompanyHref(links, entry, sourceType, intermediateHrefs, true, deadline);
    if (companyDomain) return companyDomain;

    for (const link of links) {
      if (!link.url) continue;
      if (isSameSite(link.url, pageUrl.hostname)) {
        if (isRelevantInternalLink(link, pageUrl) && !visitedPages.has(link.url.toString())) {
          pendingPages.push(link.url);
        }
      } else if ((link.tag_name === "a" || link.tag_name === "area") && isSocialOrUtility(link.url.hostname.toLowerCase())) {
        socialLinks.push(link);
      } else if (link.tag_name === "a" || link.tag_name === "area") {
        outboundLinks.push(link);
      }
    }
  }

  if (Date.now() >= deadline) {
    console.warn(`Reached the processing time limit for exhibitor:`, entry.name);
  } else if (pendingPages.some((pageUrl) => !visitedPages.has(pageUrl.toString()))) {
    console.warn(`Reached the profile page limit for exhibitor:`, entry.name);
  }

  const cardDomain = await resolveCompanyHref(entry.href_links, entry, sourceType, intermediateHrefs, true, deadline);
  if (cardDomain) return cardDomain;
  const outboundDomain = await resolveCompanyHref(outboundLinks, entry, sourceType, intermediateHrefs, false, deadline);
  if (outboundDomain) return outboundDomain;
  const cardOutboundDomain = await resolveCompanyHref(entry.href_links, entry, sourceType, intermediateHrefs, false, deadline);
  if (cardOutboundDomain) return cardOutboundDomain;

  const socialCandidates = [...socialLinks, ...entry.href_links.filter((link) =>
    (link.tag_name === "a" || link.tag_name === "area") &&
    link.url && isSocialOrUtility(link.url.hostname.toLowerCase())
  )].slice(0, 3);
  for (const socialLink of socialCandidates) {
    if (Date.now() >= deadline) break;
    if (!socialLink.url || !isSafePublicWebUrl(socialLink.url)) continue;
    intermediateHrefs.add(socialLink.href);
    const html = await fetchPage(socialLink.url, deadline);
    if (!html) continue;
    const socialPageLinks = extractHrefLinks(stripNonContentHtml(html), socialLink.url);
    for (const link of socialPageLinks) intermediateHrefs.add(link.href);
    const websiteLinks = socialPageLinks.filter((link) =>
      link.url && !isSocialOrUtility(link.url.hostname.toLowerCase())
    );
    const socialDomain = await resolveCompanyHref(websiteLinks, entry, sourceType, intermediateHrefs, false, deadline);
    if (socialDomain) return socialDomain;
  }
  return {
    domain: null,
    name: entry.name,
    business_name: entry.name,
    service_summary: entry.service_summary,
    category: categorize(`${entry.name} ${entry.service_summary}`),
    source: sourceType === "exhibition" ? "exhibition" : "b2b",
    source_page_url: entry.source_page_url,
    directory_href: entry.directory_href,
    directory_hrefs: entry.directory_hrefs,
    intermediate_hrefs: Array.from(intermediateHrefs),
    source_page_number: entry.source_page_number,
  };
}

function findNextPageUrl(html: string, currentUrl: URL): URL | null {
  const linkTagPattern = /<link\b([^>]*)>/gi;
  let linkTagMatch: RegExpExecArray | null;
  while ((linkTagMatch = linkTagPattern.exec(html)) !== null) {
    const attributes = linkTagMatch[1];
    if (!/\bnext\b/i.test(getAttributeValue(attributes, "rel") ?? "")) continue;
    const href = getAttributeValue(attributes, "href");
    const nextUrl = href ? resolveHref(href, currentUrl) : null;
    if (nextUrl && isSameSite(nextUrl, currentUrl.hostname) && nextUrl.toString() !== currentUrl.toString()) {
      return nextUrl;
    }
  }

  const linkPattern = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let linkMatch: RegExpExecArray | null;
  while ((linkMatch = linkPattern.exec(html)) !== null) {
    const attributes = linkMatch[1];
    const href = getAttributeValue(attributes, "href");
    if (!href || getAttributeValue(attributes, "aria-disabled")?.toLowerCase() === "true" || /(?:^|\s)disabled(?:\s|$)/i.test(attributes)) continue;
    const text = linkMatch[2].replace(/<[^>]*>/g, " ").replace(/&nbsp;|&#160;/gi, " ")
      .replace(/&raquo;|&#187;/gi, "»").replace(/&rsaquo;|&#8250;/gi, "›")
      .replace(/\s+/g, " ").trim().toLowerCase();
    const rel = getAttributeValue(attributes, "rel") ?? "";
    const label = getAttributeValue(attributes, "aria-label") ?? getAttributeValue(attributes, "title") ?? "";
    const className = getAttributeValue(attributes, "class") ?? "";
    const isNext = /(?:^|\s)next(?:\s|$)/i.test(rel)
      || /^(?:next|next page|›|»|→)$/.test(text)
      || /^(?:next|next page)$/i.test(label.trim())
      || /(?:^|[\s_-])next(?:$|[\s_-])/i.test(className);
    if (!isNext) continue;

    try {
      const nextUrl = resolveHref(href, currentUrl);
      if (!nextUrl || !isSameSite(nextUrl, currentUrl.hostname)) continue;
      nextUrl.hash = "";
      if (nextUrl.toString() !== currentUrl.toString()) return nextUrl;
    } catch { /* ignore invalid pagination links */ }
  }
  return null;
}

async function fetchWithTimeout(url: string, timeoutMs = 12000): Promise<string | null> {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { "User-Agent": "Mozilla/5.0 (compatible; MailHarvestDomainParser/1.0; +https://mailharvest.app/bot)", Accept: "text/html,application/xhtml+xml" },
      redirect: "follow",
    });
    if (!res.ok) return null;
    const requestedHost = new URL(url).hostname.toLowerCase();
    const finalHost = new URL(res.url).hostname.toLowerCase();
    if (finalHost !== requestedHost && !finalHost.endsWith(`.${requestedHost}`)) return null;
    return await res.text();
  } catch { return null; } finally { clearTimeout(t); }
}

interface ListingInspection {
  source_url: string;
  source_type: string;
  intent: string;
  domains: DirectoryEntry[];
}

function inferDirectoryIntent(html: string, sourceUrl?: URL): string {
  const metadata = [
    html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1],
    html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i)?.[1],
    html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1],
  ].filter(Boolean).join(" ").replace(/<[^>]*>/g, " ").toLowerCase();
  const urlContext = sourceUrl ? `${sourceUrl.hostname} ${sourceUrl.pathname} ${sourceUrl.search}`.toLowerCase() : "";
  const context = ` ${`${urlContext} ${metadata}`.replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim()} `;
  return Object.entries(CATEGORY_KEYWORDS)
    .filter(([, keywords]) => keywords.some((keyword) => {
      const normalizedKeyword = ` ${keyword.toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim()} `;
      return context.includes(normalizedKeyword);
    }))
    .map(([category]) => category)
    .join(" ");
}

function isSameSite(url: URL, siteHost: string): boolean {
  return url.hostname === siteHost || url.hostname.endsWith(`.${siteHost}`);
}

function isSamePagePath(url: URL, baseUrl: URL): boolean {
  const normalizedPath = (value: URL) => value.pathname.replace(/\/+$/, "") || "/";
  return url.origin === baseUrl.origin && normalizedPath(url) === normalizedPath(baseUrl);
}

function findDirectoryLinks(html: string, siteUrl: URL): URL[] {
  const found = new Map<string, URL>();
  for (const candidate of extractHrefLinks(html, siteUrl)) {
    const link = candidate.url;
    if ((candidate.tag_name !== "a" && candidate.tag_name !== "area") ||
      !link || !isSameSite(link, siteUrl.hostname) || !isDesignatedTargetUrl(link)) continue;
    link.hash = "";
    found.set(link.toString(), link);
  }
  return Array.from(found.values());
}

async function fetchPage(url: URL, deadline?: number): Promise<string | null> {
  const remainingMs = deadline === undefined ? 12000 : deadline - Date.now();
  if (remainingMs <= 0) return null;
  const timeoutMs = Math.min(12000, remainingMs);
  const html = await fetchWithTimeout(url.toString(), timeoutMs);
  if (html) return html;
  if (url.protocol !== "https:" || (deadline !== undefined && Date.now() >= deadline)) return null;
  const httpUrl = new URL(url.toString());
  httpUrl.protocol = "http:";
  return await fetchWithTimeout(
    httpUrl.toString(),
    deadline === undefined ? 12000 : Math.min(12000, deadline - Date.now()),
  );
}

async function inspectListing(url: URL, requestedIntent = "", allowContentDetection = false): Promise<ListingInspection | null> {
  if (!allowContentDetection && !isDesignatedTargetUrl(url)) return null;
  const firstHtml = await fetchPage(url);
  if (!firstHtml) return null;
  const firstListingHtml = stripNonContentHtml(firstHtml);
  const sourceType = detectSourceType(firstListingHtml);
  if (sourceType === "generic") return null;
  const intent = requestedIntent.trim().slice(0, 200) || inferDirectoryIntent(firstListingHtml, url);
  const pages = new Map<string, { url: URL; html: string; page_number: number }>();
  const visited = new Set<string>();
  let currentUrl = new URL(url.toString());
  let currentHtml = firstHtml;
  let pageNumber = 1;
  while (true) {
    currentUrl.hash = "";
    const currentKey = currentUrl.toString();
    if (visited.has(currentKey)) break;
    visited.add(currentKey);
    pages.set(currentKey, { url: currentUrl, html: currentHtml, page_number: pageNumber });

    const nextUrl = findNextPageUrl(currentHtml, currentUrl);
    if (!nextUrl || visited.has(nextUrl.toString())) break;
    if (pages.size >= MAX_DIRECTORY_PAGES) {
      throw new Error(`The directory has more than ${MAX_DIRECTORY_PAGES} pages; no partial extraction was saved.`);
    }
    const nextHtml = await fetchPage(nextUrl);
    if (!nextHtml) {
      throw new Error(`Could not load the next directory page at ${nextUrl.toString()}; no partial extraction was saved.`);
    }
    currentUrl = nextUrl;
    currentHtml = nextHtml;
    pageNumber++;
  }

  const entries: DirectoryEntry[] = [];
  const seenEntries = new Set<string>();
  for (const { url: pageUrl, html, page_number: sourcePageNumber } of pages.values()) {
    const listingHtml = stripNonContentHtml(html);
    for (const entry of extractDirectoryEntriesFromHtml(listingHtml, pageUrl, sourcePageNumber)) {
      const identity = entry.profile_url?.toString() ?? `${entry.name}|${entry.directory_hrefs.join("|")}`;
      if (seenEntries.has(identity)) continue;
      seenEntries.add(identity);
      entries.push(entry);
    }
  }
  if (entries.length === 0) return null;
  return { source_url: url.toString(), source_type: sourceType, intent, domains: entries };
}

async function locateDirectories(inputUrl: URL, intent: string): Promise<ListingInspection[]> {
  const candidates = new Map<string, URL>();
  const inferredIntent = intent || inferDirectoryIntent("", inputUrl);
  let directInspection: ListingInspection | null = null;
  if (isDesignatedTargetUrl(inputUrl)) {
    inputUrl.hash = "";
    candidates.set(inputUrl.toString(), inputUrl);
  } else {
    const siteUrl = new URL("/", inputUrl.origin);
    const discoveryPages = new Map([[siteUrl.toString(), siteUrl]]);
    if (inputUrl.pathname !== "/") discoveryPages.set(inputUrl.toString(), inputUrl);
    const discoveryResults = await Promise.all(Array.from(discoveryPages.values()).map(async (page) => ({
      page,
      html: await fetchPage(page),
    })));
    for (const { page, html } of discoveryResults) {
      if (!html) continue;
      for (const link of findDirectoryLinks(stripNonContentHtml(html), page)) {
        candidates.set(link.toString(), link);
      }
    }
    if (inputUrl.pathname !== "/") directInspection = await inspectListing(inputUrl, inferredIntent, true);

    const knownPaths = [
      "/exhibitors", "/exhibitor-list", "/exhibitor-directory", "/participants",
      "/participant-list", "/vendors", "/vendor-directory", "/sellers",
      "/seller-directory", "/suppliers", "/supplier-directory", "/distributors",
      "/distributor-directory",
    ];
    for (const path of knownPaths) {
      const candidate = new URL(path, siteUrl);
      if (isDesignatedTargetUrl(candidate)) candidates.set(candidate.toString(), candidate);
    }
  }

  const inspections = await Promise.all(
    Array.from(candidates.values()).slice(0, 16).map((candidate) => inspectListing(candidate, inferredIntent))
  );
  return [...(directInspection ? [directInspection] : []), ...inspections]
    .filter((inspection): inspection is ListingInspection => inspection !== null)
    .sort((left, right) => right.domains.length - left.domains.length);
}

async function kickDirectoryParseWorker(supabaseUrl: string, dispatcherSecret: string) {
  try {
    const response = await fetch(`${supabaseUrl}/functions/v1/parse-domains`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Domain-Parse-Dispatcher-Secret": dispatcherSecret },
      body: JSON.stringify({ action: "dispatch_due" }),
    });
    if (!response.ok) console.error("Directory parser dispatch failed with status:", response.status);
  } catch (error) {
    console.error("Could not kick directory parser:", error instanceof Error ? error.message : "unknown error");
  }
}

async function processDirectoryParseRun(
  supabase: ReturnType<typeof createClient>,
  run: {
    id: string;
    user_id: string;
    preview_id: string;
    source_type: string;
    intent: string;
    total_domains: number;
    processed_listings: number;
  },
) {
  const { data: preview, error: previewError } = await supabase.from("domain_parse_previews")
    .select("domains")
    .eq("id", run.preview_id)
    .eq("user_id", run.user_id)
    .maybeSingle();
  if (previewError || !preview) throw previewError ?? new Error("The queued directory preview is no longer available.");
  if (!Array.isArray(preview.domains)) throw new Error("The queued directory data is invalid.");

  const entries = (preview.domains as unknown[]).map((entry): DirectoryEntry | ExtractedDomain => {
    if (isStoredDirectoryEntry(entry)) return restoreDirectoryEntry(entry);
    if (isExtractedDomain(entry)) return entry;
    throw new Error("The queued directory data is invalid.");
  });
  const offset = Math.max(0, run.processed_listings);
  if (offset > entries.length) throw new Error("The directory run progress is inconsistent.");
  const chunk = entries.slice(offset, offset + PROFILE_FETCH_BATCH_SIZE);
  const extractedChunk = await Promise.all(chunk.map(async (entry, index) => {
    const ordinal = offset + index + 1;
    if ("href_links" in entry) {
      return {
        ordinal,
        needsFiltering: true as const,
        entry: await extractEntryDomain(entry, run.source_type),
      };
    }
    return { ordinal, needsFiltering: false as const, entry };
  }));
  const candidatesToFilter = extractedChunk
    .filter((item): item is typeof item & { entry: ExtractedDomain & { domain: string } } =>
      item.needsFiltering && item.entry.domain !== null
    )
    .map((item) => item.entry);
  const relevantDomains = await filterRelevantCompanies(run.intent, candidatesToFilter);
  const relevantKeys = new Set(relevantDomains.map((entry) =>
    `${entry.source_page_number}|${entry.directory_href ?? ""}|${entry.name ?? ""}|${entry.domain}`
  ));
  const entriesToPersist = extractedChunk.filter(({ entry, needsFiltering }) =>
    !needsFiltering || entry.domain === null || relevantKeys.has(
      `${entry.source_page_number}|${entry.directory_href ?? ""}|${entry.name ?? ""}|${entry.domain}`
    )
  );
  const resultRows = entriesToPersist.map(({ entry, ordinal }) => ({
    run_id: run.id,
    user_id: run.user_id,
    ordinal,
    domain: entry.domain,
    name: entry.name,
    business_name: entry.business_name,
    service_summary: entry.service_summary,
    category: entry.category,
    source_page_url: entry.source_page_url,
    directory_href: entry.directory_href,
    directory_hrefs: entry.directory_hrefs ?? [],
    intermediate_hrefs: entry.intermediate_hrefs ?? [],
    source_page_number: entry.source_page_number,
  }));
  if (resultRows.length > 0) {
    const { error: resultError } = await supabase.from("domain_parse_results")
      .upsert(resultRows, { onConflict: "run_id,ordinal" });
    if (resultError) throw resultError;
  }

  const activityRows: Array<{
    run_id: string;
    user_id: string;
    event_key: string;
    event_type: "page_processed" | "listing_extracted" | "href_traversed";
    message: string;
    href: string | null;
    page_number: number | null;
    entry_ordinal: number | null;
  }> = [];
  const loggedPages = new Set<number>();
  entriesToPersist.forEach(({ entry, ordinal }) => {
    const pageNumber = entry.source_page_number;
    if (!loggedPages.has(pageNumber)) {
      loggedPages.add(pageNumber);
      activityRows.push({
        run_id: run.id,
        user_id: run.user_id,
        event_key: `page:${pageNumber}`,
        event_type: "page_processed",
        message: `Processed directory page ${pageNumber}.`,
        href: entry.source_page_url,
        page_number: pageNumber,
        entry_ordinal: ordinal,
      });
    }
    activityRows.push({
      run_id: run.id,
      user_id: run.user_id,
      event_key: `listing:${ordinal}`,
      event_type: "listing_extracted",
      message: `${entry.business_name || entry.name || "Unnamed listing"}${entry.domain ? ` — ${entry.domain}` : " — no domain found"}`,
      href: null,
      page_number: pageNumber,
      entry_ordinal: ordinal,
    });
    const hrefs = [...new Set([
      entry.directory_href,
      ...(entry.directory_hrefs ?? []),
      ...(entry.intermediate_hrefs ?? []),
    ].filter((href): href is string => typeof href === "string" && href.length > 0))];
    hrefs.forEach((href, hrefIndex) => activityRows.push({
      run_id: run.id,
      user_id: run.user_id,
      event_key: `href:${ordinal}:${hrefIndex}`,
      event_type: "href_traversed",
      message: `Traversed link for ${entry.business_name || entry.name || "listing"}.`,
      href,
      page_number: pageNumber,
      entry_ordinal: ordinal,
    }));
  });
  for (let activityOffset = 0; activityOffset < activityRows.length; activityOffset += 200) {
    const { error: activityError } = await supabase.from("domain_parse_activity")
      .upsert(activityRows.slice(activityOffset, activityOffset + 200), {
        onConflict: "run_id,event_key",
        ignoreDuplicates: true,
      });
    if (activityError) throw activityError;
  }

  const nextOffset = offset + chunk.length;
  const lastEntry = extractedChunk[extractedChunk.length - 1]?.entry;
  const runUpdate: Record<string, unknown> = {
    processed_listings: nextOffset,
    total_domains: run.total_domains + entriesToPersist.filter(({ entry, needsFiltering }) =>
      needsFiltering && entry.domain !== null
    ).length,
    current_page: lastEntry?.source_page_number ?? null,
    current_item: lastEntry?.business_name || lastEntry?.name || null,
    updated_at: new Date().toISOString(),
  };
  if (nextOffset < entries.length) {
    runUpdate.status = "queued";
    runUpdate.locked_until = null;
  } else {
    runUpdate.status = "completed";
    runUpdate.current_item = null;
    runUpdate.completed_at = new Date().toISOString();
    runUpdate.locked_until = null;
    runUpdate.error = null;
  }
  const { error: progressError } = await supabase.from("domain_parsing_runs").update(runUpdate).eq("id", run.id);
  if (progressError) throw progressError;
  if (nextOffset < entries.length) return;

  const { error: deletePreviewError } = await supabase.from("domain_parse_previews")
    .delete().eq("id", run.preview_id).eq("user_id", run.user_id);
  if (deletePreviewError) console.error("Could not remove completed directory preview:", deletePreviewError.message);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  const jsonResponse = (body: Record<string, unknown>, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, serviceKey);
    let body: Record<string, unknown>;
    try {
      body = await req.json();
    } catch {
      return jsonResponse({ error: "The request body must be valid JSON." }, 400);
    }

    if (body.action === "dispatch_due") {
      const dispatcherSecret = Deno.env.get("SCRAPE_DISPATCHER_SECRET");
      if (!dispatcherSecret || req.headers.get("x-domain-parse-dispatcher-secret") !== dispatcherSecret) {
        return jsonResponse({ error: "Dispatcher access is required." }, 401);
      }
      const { data: settings } = await supabase.from("system_settings")
        .select("maintenance_mode").eq("id", 1).maybeSingle();
      if (settings?.maintenance_mode) return jsonResponse({ success: true, paused: true });
      const { data: runs, error: claimError } = await supabase.rpc("claim_due_domain_parsing_runs", { p_limit: 1 });
      if (claimError) throw claimError;
      const run = (runs as Array<{
        id: string;
        user_id: string;
        preview_id: string;
        source_type: string;
        intent: string;
        total_domains: number;
        processed_listings: number;
      }> | null)?.[0];
      if (!run) return jsonResponse({ success: true, processed: 0 });
      try {
        await processDirectoryParseRun(supabase, run);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Directory extraction failed.";
        const { error: updateError } = await supabase.from("domain_parsing_runs").update({
          status: "failed",
          error: message.slice(0, 1000),
          current_item: null,
          completed_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          locked_until: null,
        }).eq("id", run.id);
        if (updateError) console.error("Could not mark directory run failed:", updateError.message);
        return jsonResponse({ error: message }, 500);
      }
      EdgeRuntime.waitUntil(kickDirectoryParseWorker(supabaseUrl, dispatcherSecret));
      return jsonResponse({ success: true, processed: 1, run_id: run.id });
    }

    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return jsonResponse({ error: "Missing auth token" }, 401);
    const token = authHeader.replace(/^Bearer\s+/i, "");
    const { data: userData, error: userError } = await supabase.auth.getUser(token);
    if (userError || !userData.user) return jsonResponse({ error: "Invalid auth token" }, 401);
    const userId = userData.user.id;

    const { data: systemSettings, error: settingsError } = await supabase.from("system_settings")
      .select("maintenance_mode").eq("id", 1).single();
    if (settingsError || !systemSettings) return jsonResponse({ error: "System settings are unavailable." }, 503);
    if (systemSettings.maintenance_mode) return jsonResponse({ error: "The system is in maintenance mode." }, 503);

    if (body.action === "extract") {
      const previewId = typeof body.preview_id === "string" ? body.preview_id : "";
      if (!previewId) return jsonResponse({ error: "The directory preview is missing. Find the directory again." }, 400);
      const { data: queued, error: queueError } = await supabase.rpc("enqueue_domain_parsing_run", {
        p_user_id: userId,
        p_preview_id: previewId,
      });
      if (queueError || !queued) {
        const message = queueError?.message ?? "Could not queue directory extraction.";
        return jsonResponse({ error: message }, /not enough credits/i.test(message) ? 402 : 503);
      }
      const dispatcherSecret = Deno.env.get("SCRAPE_DISPATCHER_SECRET");
      if (dispatcherSecret) EdgeRuntime.waitUntil(kickDirectoryParseWorker(supabaseUrl, dispatcherSecret));
      return jsonResponse(queued as Record<string, unknown>, 202);
    }

    if (body.action !== "preview") return jsonResponse({ error: "Unsupported directory parsing action." }, 400);
    const intent = typeof body.intent === "string" ? body.intent.trim().slice(0, 200) : "";
    const source = typeof body.url === "string" && body.url.trim()
      ? body.url.trim()
      : typeof body.source === "string" ? body.source.trim() : "";
    if (!source) return jsonResponse({ error: "Enter a website domain or directory URL." }, 400);

    const normalizedInput = /^https?:\/\//i.test(source) ? source : `https://${source}`;
    let inputUrl: URL;
    try {
      inputUrl = new URL(normalizedInput);
    } catch {
      return jsonResponse({ error: "Enter a valid website domain or directory URL." }, 400);
    }
    if (!isSafePublicWebUrl(inputUrl)) {
      return jsonResponse({ error: "Only public HTTP or HTTPS website domains are supported." }, 400);
    }

    const inspections = await locateDirectories(inputUrl, intent);
    if (inspections.length === 0) {
      return jsonResponse({ error: "No validated exhibitor, participant, vendor, seller, supplier, or distributor directory was found on this site." }, 404);
    }
    const directory = inspections[0];
    const { error: expiredPreviewError } = await supabase.from("domain_parse_previews")
      .delete().eq("user_id", userId).is("used_at", null).lt("expires_at", new Date().toISOString());
    if (expiredPreviewError) throw expiredPreviewError;
    const { data: preview, error: previewError } = await supabase.from("domain_parse_previews")
      .insert({
        user_id: userId,
        source_url: directory.source_url,
        source_type: directory.source_type,
        intent: directory.intent,
        domains: directory.domains.map(storeDirectoryEntry),
      })
      .select("id")
      .single();
    if (previewError || !preview) throw previewError ?? new Error("Could not save the directory preview.");
    return jsonResponse({
      preview_id: preview.id,
      directory_url: directory.source_url,
      source_type: directory.source_type,
      intent: directory.intent,
      total_listings: directory.domains.length,
    });
  } catch (err) {
    console.error("Domain parsing request failed:", err instanceof Error ? err.message : "unknown error");
    return new Response(JSON.stringify({ error: err instanceof Error ? err.message : "Internal server error" }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
