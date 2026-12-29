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

const LISTING_ELEMENT_MARKERS = /(?:exhibitor|participant|supplier|vendor|seller|distributor|manufacturer|company|listing|directory|result|card)/i;
const GENERIC_LINK_LABELS = new Set(["website", "visit", "visit website", "details", "more", "learn more", "view", "click here"]);
const WEBSITE_LINK_LABELS = /(?:website|web site|homepage|home page|official site|company site|visit site)/i;
const PROFILE_PATH_MARKERS = /(?:company|profile|exhibitor|participant|supplier|vendor|seller|distributor|manufacturer|about|contact|team|organization|organisation)/i;
const MAX_DIRECTORY_PAGES = 100;
const PROFILE_FETCH_BATCH_SIZE = 8;
const MAX_PROFILE_PAGES_PER_EXHIBITOR = 10;
const MAX_EXTERNAL_HREFS_PER_EXHIBITOR = 20;
const MAX_EXTERNAL_REDIRECTS = 5;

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

function getAttributeValue(attributes: string, name: string): string | null {
  const match = attributes.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\\x60]+))`, "i"));
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? null;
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
    const isMarkedContainer = /^<div\b/i.test(openingTag) && LISTING_ELEMENT_MARKERS.test(containerMarker);
    const anchorHref = /^<a\b/i.test(openingTag) ? getAttributeValue(openingTag, "href") : null;
    const anchorUrl = anchorHref ? resolveHref(anchorHref, sourceUrl) : null;
    const isProfileAnchor = /^<a\b/i.test(openingTag) && anchorUrl !== null &&
      isSameSite(anchorUrl, sourceUrl.hostname) && PROFILE_PATH_MARKERS.test(anchorUrl.pathname);
    if (!isListRecord && !isMarkedContainer && !isProfileAnchor) continue;
    const hrefLinks = extractHrefLinks(record, sourceUrl);
    if (hrefLinks.length === 0) continue;
    const internalLinks = hrefLinks.filter((link) =>
      (link.tag_name === "a" || link.tag_name === "area") &&
      link.url && isSameSite(link.url, sourceUrl.hostname) &&
      link.url.toString() !== sourceUrl.toString()
    );
    const profileLink = internalLinks.find((link) => PROFILE_PATH_MARKERS.test(link.url!.pathname)) ??
      internalLinks.find((link) => !GENERIC_LINK_LABELS.has(link.label.toLowerCase())) ??
      internalLinks[0] ?? null;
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

async function followPublicRedirects(url: URL, intermediateHrefs: Set<string>): Promise<URL | null> {
  let currentUrl = new URL(url.toString());
  for (let redirectCount = 0; redirectCount <= MAX_EXTERNAL_REDIRECTS; redirectCount++) {
    if (!isSafePublicWebUrl(currentUrl)) return null;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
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
    link.url.toString() !== baseUrl.toString() &&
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
    throw new Error(`Exhibitor ${entry.name} has more than ${MAX_EXTERNAL_HREFS_PER_EXHIBITOR} outbound links to inspect.`);
  }

  for (const link of candidates) {
    const candidateUrl = link.url!;
    if (isSocialOrUtility(candidateUrl.hostname.toLowerCase())) continue;
    intermediateHrefs.add(link.href);
    let destination = await followPublicRedirects(candidateUrl, intermediateHrefs);
    if (!destination && !looksLikeRedirectUrl(candidateUrl) && isSafePublicWebUrl(candidateUrl)) {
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

async function extractEntryDomain(entry: DirectoryEntry, sourceType: string): Promise<ExtractedDomain | null> {
  const intermediateHrefs = new Set<string>();
  const visitedPages = new Set<string>();
  const pendingPages: URL[] = [];
  const socialLinks: HrefLink[] = [];
  const outboundLinks: HrefLink[] = [];
  const listingUrl = new URL(entry.source_page_url);
  const profileLinks = entry.href_links.filter((link) =>
    (link.tag_name === "a" || link.tag_name === "area") &&
    link.url && isSameSite(link.url, listingUrl.hostname) &&
    link.url.toString() !== listingUrl.toString() &&
    (link.url.toString() === entry.profile_url?.toString() ||
      PROFILE_PATH_MARKERS.test(link.url.pathname) ||
      PROFILE_PATH_MARKERS.test(link.label) ||
    (!!link.label.trim() && !GENERIC_LINK_LABELS.has(link.label.toLowerCase())))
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

  while (pendingPages.length > 0 && visitedPages.size < MAX_PROFILE_PAGES_PER_EXHIBITOR) {
    const pageUrl = pendingPages.shift()!;
    const pageKey = pageUrl.toString();
    if (visitedPages.has(pageKey)) continue;
    visitedPages.add(pageKey);
    const html = await fetchPage(pageUrl);
    if (!html) {
      throw new Error(`Could not load exhibitor profile at ${pageKey}; no partial extraction was saved.`);
    }
    const links = extractHrefLinks(stripNonContentHtml(html), pageUrl);
    for (const link of links) intermediateHrefs.add(link.href);
    const visibleDomain = extractVisibleCompanyDomain(html, entry, sourceType);
    if (visibleDomain) {
      visibleDomain.intermediate_hrefs = Array.from(intermediateHrefs);
      return visibleDomain;
    }
    const companyDomain = await resolveCompanyHref(links, entry, sourceType, intermediateHrefs, true);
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

  if (pendingPages.some((pageUrl) => !visitedPages.has(pageUrl.toString()))) {
    throw new Error(`Exhibitor ${entry.name} has more than ${MAX_PROFILE_PAGES_PER_EXHIBITOR} profile pages to inspect.`);
  }

  const cardDomain = await resolveCompanyHref(entry.href_links, entry, sourceType, intermediateHrefs, true);
  if (cardDomain) return cardDomain;
  const outboundDomain = await resolveCompanyHref(outboundLinks, entry, sourceType, intermediateHrefs);
  if (outboundDomain) return outboundDomain;
  const cardOutboundDomain = await resolveCompanyHref(entry.href_links, entry, sourceType, intermediateHrefs);
  if (cardOutboundDomain) return cardOutboundDomain;

  const socialCandidates = [...socialLinks, ...entry.href_links.filter((link) =>
    (link.tag_name === "a" || link.tag_name === "area") &&
    link.url && isSocialOrUtility(link.url.hostname.toLowerCase())
  )].slice(0, 3);
  for (const socialLink of socialCandidates) {
    if (!socialLink.url || !isSafePublicWebUrl(socialLink.url)) continue;
    intermediateHrefs.add(socialLink.href);
    const html = await fetchPage(socialLink.url);
    if (!html) continue;
    const socialPageLinks = extractHrefLinks(stripNonContentHtml(html), socialLink.url);
    for (const link of socialPageLinks) intermediateHrefs.add(link.href);
    const websiteLinks = socialPageLinks.filter((link) =>
      link.url && !isSocialOrUtility(link.url.hostname.toLowerCase())
    );
    const socialDomain = await resolveCompanyHref(websiteLinks, entry, sourceType, intermediateHrefs);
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
  domains: ExtractedDomain[];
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

async function fetchPage(url: URL): Promise<string | null> {
  const html = await fetchWithTimeout(url.toString());
  if (html) return html;
  if (url.protocol !== "https:") return null;
  const httpUrl = new URL(url.toString());
  httpUrl.protocol = "http:";
  return await fetchWithTimeout(httpUrl.toString());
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
  const entriesWithDomains: ExtractedDomain[] = [];
  for (let offset = 0; offset < entries.length; offset += PROFILE_FETCH_BATCH_SIZE) {
    const batch = entries.slice(offset, offset + PROFILE_FETCH_BATCH_SIZE);
    const resolved = await Promise.all(batch.map((entry) => extractEntryDomain(entry, sourceType)));
    entriesWithDomains.push(...resolved);
  }
  if (entriesWithDomains.length === 0) return null;
  const resolvedDomains = entriesWithDomains.filter(
    (entry): entry is ExtractedDomain & { domain: string } => entry.domain !== null,
  );
  const relevantDomains = await filterRelevantCompanies(intent, resolvedDomains);
  const relevantKeys = new Set(relevantDomains.map((entry) =>
    `${entry.source_page_number}|${entry.directory_href ?? ""}|${entry.name ?? ""}|${entry.domain}`
  ));
  const domains = entriesWithDomains.filter((entry) =>
    entry.domain === null || relevantKeys.has(
      `${entry.source_page_number}|${entry.directory_href ?? ""}|${entry.name ?? ""}|${entry.domain}`
    )
  );
  return { source_url: url.toString(), source_type: sourceType, intent, domains };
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
  run: { id: string; user_id: string; preview_id: string; processed_listings: number },
) {
  const { data: preview, error: previewError } = await supabase.from("domain_parse_previews")
    .select("domains")
    .eq("id", run.preview_id)
    .eq("user_id", run.user_id)
    .maybeSingle();
  if (previewError || !preview) throw previewError ?? new Error("The queued directory preview is no longer available.");
  if (!Array.isArray(preview.domains)) throw new Error("The queued directory data is invalid.");

  const entries = preview.domains as ExtractedDomain[];
  const chunkSize = 20;
  let offset = Math.max(0, run.processed_listings);
  if (offset > entries.length) throw new Error("The directory run progress is inconsistent.");

  while (offset < entries.length) {
    const chunk = entries.slice(offset, offset + chunkSize);
    const resultRows = chunk.map((entry, index) => ({
      run_id: run.id,
      user_id: run.user_id,
      ordinal: offset + index + 1,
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
    const { error: resultError } = await supabase.from("domain_parse_results")
      .upsert(resultRows, { onConflict: "run_id,ordinal" });
    if (resultError) throw resultError;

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
    chunk.forEach((entry, index) => {
      const ordinal = offset + index + 1;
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

    offset += chunk.length;
    const lastEntry = chunk[chunk.length - 1];
    const { error: progressError } = await supabase.from("domain_parsing_runs").update({
      processed_listings: offset,
      current_page: lastEntry.source_page_number,
      current_item: lastEntry.business_name || lastEntry.name || "Unnamed listing",
      updated_at: new Date().toISOString(),
      locked_until: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    }).eq("id", run.id);
    if (progressError) throw progressError;
  }

  const { error: finishError } = await supabase.from("domain_parsing_runs").update({
    status: "completed",
    processed_listings: entries.length,
    current_item: null,
    completed_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    locked_until: null,
    error: null,
  }).eq("id", run.id);
  if (finishError) throw finishError;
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
      const run = (runs as Array<{ id: string; user_id: string; preview_id: string; processed_listings: number }> | null)?.[0];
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
        domains: directory.domains,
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
