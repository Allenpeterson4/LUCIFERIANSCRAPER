import { createClient } from "npm:@supabase/supabase-js@2.57.4";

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

const ASSOCIATION_LISTING_MARKERS = [
  "association members", "members directory", "member directory", "member list",
  "membership directory", "find a member", "find a supplier", "professional directory",
  "industry association", "trade association", "chamber of commerce", "chamber members",
  "registered members", "our members", "member companies",
];

const REGISTRY_LISTING_MARKERS = [
  "commercial registry", "business registry", "company register", "business register",
  "registered companies", "registered businesses", "company records", "registry search",
  "corporate registry", "public register", "official register",
];

const GENERAL_DIRECTORY_MARKERS = [
  "business directory", "company directory", "business listings", "company listings",
  "local businesses", "business search", "company search", "directory of businesses",
  "directory of companies", "resource directory", "service providers",
];

const TARGET_URL_DIRECTORY_MARKERS = [
  "directory", "directories", "list", "lists", "catalog", "catalogue", "catalogues",
  "companies", "results", "member", "members", "registry", "registries", "register",
  "registers", "associations", "chambers", "dealers", "partners", "agencies", "sponsors",
  "professionals", "providers", "resources", "exhibitors", "participants", "suppliers",
  "vendors", "sellers", "distributors", "manufacturers",
];

const LISTING_ELEMENT_MARKERS = /(?:^|[-_\s])(?:card|item|listing|result|company|profile|entry|record)(?:$|[-_\s])/i;
const LISTING_WRAPPER_MARKERS = /(?:^|[-_\s])(?:description|wrapper|container|main|grid|pagination|category|categories|filters|header|footer|navigation|body)(?:$|[-_\s])/i;
const NON_PROFILE_ACTION_MARKERS = /(?:^|[/\s_-])(?:application|apply|stand|ticket|registration|register|enquiry|enquire)(?:$|[/\s_-])/i;
const GENERIC_LINK_LABELS = new Set([
  "website", "web site", "homepage", "home page", "official website", "company website",
  "visit", "visit website", "details", "more", "learn more", "view", "click here",
]);
const WEBSITE_LINK_LABELS = /(?:website|web site|homepage|home page|official site|company site|visit site)/i;
const PROFILE_PATH_MARKERS = /(?:company|profile|exhibitor|participant|supplier|vendor|seller|distributor|manufacturer|member|business|dealer|partner|agency|sponsor|professional|organization|organisation)/i;
const MAX_DIRECTORY_PAGES = 10_000;
const MAX_DIRECTORY_ENTRIES = 5000;
const SITE_CRAWL_BATCH_SIZE = 4;
const PREVIEW_CRAWL_BATCH_TIMEOUT_MS = 9000;
const MAX_STORED_CRAWL_FAILURES = 50;
const PROFILE_FETCH_BATCH_SIZE = 4;
const MAX_PROFILE_PAGES_PER_EXHIBITOR = 10;
const MAX_EXTERNAL_REDIRECTS = 5;
const MAX_LISTING_PROCESSING_MS = 9000;
const NON_PAGE_EXTENSIONS = /\.(?:css|js|mjs|map|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|eot|pdf|zip|mp4|webm)$/i;

const CATEGORY_KEYWORDS: Record<string, string[]> = {
  "Technology & IT": ["tech", "technology", "software", "it", "digital", "cloud", "data", "ai", "cyber", "saas", "app"],
  "Manufacturing": ["manufact", "factory", "industrial", "production", "machinery", "equipment"],
  "Energy": ["energy", "solar", "wind", "power", "renewable", "electric", "battery"],
  "Healthcare": ["health", "medical", "pharma", "biotech", "clinic", "hospital", "med"],
  "Food & Beverage": ["food", "beverage", "drink", "catering", "restaurant", "gastronomy", "wine"],
  "Plumbing": ["plumb", "pipefitter", "drain cleaning", "sewer service"],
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
  "co.uk", "org.uk", "com.au", "net.au", "org.au", "com.br", "com.cn", "com.hk",
  "com.sg", "co.in", "co.jp", "co.za", "com.mx", "com.tr", "com.tw", "co.kr",
  "com.kr", "co.nz", "co.id", "co.th", "co.ke", "com.ng", "com.pk", "com.ph",
  "com.ar", "com.co", "com.ua", "co.il", "com.sa",
]);

function categorize(text: string): string {
  const lower = (text || "").toLowerCase();
  for (const [category, keywords] of Object.entries(CATEGORY_KEYWORDS)) {
    if (keywords.some((k) => lower.includes(k))) return category;
  }
  return "General";
}

function stripNonContentHtml(html: string): string {
  return html
    .replace(/<!--([\s\S]*?)-->/g, " ")
    .replace(/<(script|style|noscript|nav|header|footer|aside)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
}

function detectSourceType(html: string, sourceUrl?: URL): string {
  const content = html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").toLowerCase();
  const location = `${sourceUrl?.hostname ?? ""} ${sourceUrl?.pathname ?? ""} ${sourceUrl?.search ?? ""}`
    .toLowerCase().replace(/[^a-z0-9]+/g, " ");
  const context = `${location} ${content}`;
  if (REGISTRY_LISTING_MARKERS.some((marker) => context.includes(marker)) || /\b(?:registry|registries|register|registers)\b/.test(location)) return "registry";
  if (ASSOCIATION_LISTING_MARKERS.some((marker) => context.includes(marker)) || /\b(?:association|associations|chamber|chambers)\b/.test(location)) return "association";
  if (/\b(?:member|members|membership)\b/.test(location) && /\b(?:directory|directories|list|lists|search)\b/.test(location)) return "association";
  if (EXHIBITION_LISTING_MARKERS.some((marker) => content.includes(marker)) || /\b(?:exhibitor|exhibitors|participant|participants)\b/.test(location)) return "exhibition";
  if (DISTRIBUTOR_LISTING_MARKERS.some((marker) => content.includes(marker))) return "b2b";
  if (GENERAL_DIRECTORY_MARKERS.some((marker) => context.includes(marker))) return "directory";
  if (sourceUrl && TARGET_URL_DIRECTORY_MARKERS.some((marker) =>
    `${sourceUrl.hostname} ${sourceUrl.pathname}`.toLowerCase().split(/[^a-z0-9]+/).includes(marker)
  )) return "general_list";
  if (/<(?:table|ul|ol|article|dl)\b/i.test(html) &&
    (html.match(/<a\b[^>]*href\s*=/gi) ?? []).length >= 2) return "general_list";
  return "generic";
}

function extractRootDomain(host: string): string {
  const parts = host.split(".");
  if (parts.length <= 2) return host;
  const twoPartTlds = [
    "co.uk", "org.uk", "com.au", "net.au", "org.au", "com.br", "com.cn", "com.hk",
    "com.sg", "co.in", "co.jp", "co.za", "com.mx", "com.tr", "com.tw", "co.kr",
    "com.kr", "co.nz", "co.id", "co.th", "co.ke", "com.ng", "com.pk", "com.ph",
    "com.ar", "com.co", "com.ua", "co.il", "com.sa",
  ];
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
  source: "exhibition" | "b2b" | "website";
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
  "bit.ly", "tinyurl.com", "t.co", "ow.ly", "buff.ly", "lnkd.in", "linktr.ee",
  "rebrand.ly", "shorturl.at", "rb.gy",
  "yelp.com", "yellowpages.com", "whitepages.com", "superpages.com", "bbb.org",
  "crunchbase.com", "zoominfo.com", "kompass.com", "europages.com", "thomasnet.com",
  "alibaba.com", "made-in-china.com", "globalsources.com", "tradeindia.com", "indiamart.com",
  "manta.com", "mapquest.com", "opencorporates.com", "dnb.com", "bloomberg.com",
  "foursquare.com", "cylex.com", "bizapedia.com", "merchantcircle.com", "yellowbook.com",
  "chamberofcommerce.com", "trustpilot.com", "tripadvisor.com", "globaltradefairs.com",
  "10times.com", "eventseye.com", "tradefairdates.com", "tradekey.com", "ec21.com",
  "ecplaza.net", "dhgate.com", "exporthub.com", "etsy.com", "ebay.com", "amazon.com",
  "stripe.com", "paypal.com", "adyen.com", "checkout.com", "klarna.com",
  "squareup.com", "braintreepayments.com", "authorize.net", "worldpay.com",
  "razorpay.com", "payoneer.com", "2checkout.com",
];

function isSocialOrUtility(host: string): boolean {
  return SOCIAL_UTILITY_DOMAINS.some((s) => host === s || host.endsWith("." + s));
}

function isCommonPublicSuffix(domain: string): boolean {
  return COMMON_PUBLIC_SUFFIXES.has(domain);
}

function getEntryCategory(entry: DirectoryEntry, additionalContext = ""): string {
  if (entry.category && entry.category !== "General") return entry.category;
  return categorize(`${entry.name} ${entry.service_summary} ${additionalContext}`);
}

function resultSourceForType(sourceType: string): ExtractedDomain["source"] {
  if (sourceType === "exhibition") return "exhibition";
  if (sourceType === "b2b") return "b2b";
  return "website";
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
  category?: string;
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
    directory_hrefs: entry.directory_hrefs.filter((href): href is string => typeof href === "string"),
    profile_url: entry.profile_url?.toString() ?? null,
    href_links: entry.href_links.map((link) => ({
      ...link,
      url: link.url?.toString() ?? null,
    })),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStoredDirectoryEntry(value: unknown): value is StoredDirectoryEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.name === "string" &&
    typeof entry.service_summary === "string" &&
    (entry.category === undefined || typeof entry.category === "string") &&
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
    (entry.source === "exhibition" || entry.source === "b2b" || entry.source === "website") &&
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
    const inlineNavigation = getAttributeValue(attributes, "onclick")
      ?.match(/(?:location(?:\.href)?\s*=|window\.open\s*\()\s*["']([^"']+)["']/i)?.[1];
    const href = getAttributeValue(attributes, "href") ?? (tagName === "button" || tagName === "form"
      ? getAttributeValue(attributes, "action") ??
        getAttributeValue(attributes, "data-href") ??
        getAttributeValue(attributes, "data-url") ??
        getAttributeValue(attributes, "data-next-url") ??
        getAttributeValue(attributes, "data-load-more-url") ??
        getAttributeValue(attributes, "data-endpoint") ??
        getAttributeValue(attributes, "data-api-url") ??
        getAttributeValue(attributes, "formaction") ??
        inlineNavigation
      : inlineNavigation);
    if (typeof href !== "string" || !href.trim()) continue;
    let label = getAttributeValue(attributes, "aria-label") ||
      getAttributeValue(attributes, "title") || getAttributeValue(attributes, "alt") || "";
    let imageAlt = "";
    if (tagName === "a" || tagName === "button") {
      const contentStart = tagPattern.lastIndex;
      const closingTag = html.toLowerCase().indexOf(`</${tagName}`, contentStart);
      const nextTagMatch = new RegExp(`<${tagName}\\b`, "i").exec(html.slice(contentStart));
      const nextTag = nextTagMatch ? contentStart + nextTagMatch.index : -1;
      const contentEnd = closingTag >= 0 && (nextTag < 0 || closingTag < nextTag)
        ? closingTag
        : nextTag >= 0 ? nextTag : contentStart;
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

interface HtmlBlock {
  tag: string;
  attributes: string;
  html: string;
}

function extractHtmlBlocks(html: string): HtmlBlock[] {
  const tagPattern = /<\/?([a-z][a-z0-9:-]*)\b([^>]*)>/gi;
  const voidTags = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
  const candidateTags = new Set(["tr", "li", "article", "dl", "div", "section"]);
  const stack: Array<{ tag: string; attributes: string; start: number }> = [];
  const blocks: HtmlBlock[] = [];
  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(html)) !== null) {
    const tag = match[1].toLowerCase();
    if (match[0][1] === "/") {
      let index = stack.length - 1;
      while (index >= 0 && stack[index].tag !== tag) index--;
      if (index < 0) continue;
      for (let frameIndex = stack.length - 1; frameIndex >= index; frameIndex--) {
        const frame = stack[frameIndex];
        if (candidateTags.has(frame.tag)) {
          blocks.push({
            tag: frame.tag,
            attributes: frame.attributes,
            html: html.slice(frame.start, tagPattern.lastIndex),
          });
        }
      }
      stack.length = index;
      continue;
    }

    if (!voidTags.has(tag) && !/\/\s*>$/.test(match[0])) {
      stack.push({ tag, attributes: match[2], start: match.index });
    }
  }
  return blocks;
}

function* walkStructuredData(value: unknown): Generator<Record<string, unknown>> {
  const pending = [value];
  while (pending.length > 0) {
    const current = pending.pop();
    if (Array.isArray(current)) {
      for (let index = current.length - 1; index >= 0; index--) pending.push(current[index]);
      continue;
    }
    if (!current || typeof current !== "object") continue;
    const record = current as Record<string, unknown>;
    yield record;
    const children = Object.values(record);
    for (let index = children.length - 1; index >= 0; index--) pending.push(children[index]);
  }
}

function extractJsonLdDirectoryEntries(html: string, sourceUrl: URL, pageNumber: number): DirectoryEntry[] {
  const entries: DirectoryEntry[] = [];
  const scripts = html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi);
  for (const script of scripts) {
    const attributes = script[1];
    const scriptType = getAttributeValue(attributes, "type")?.toLowerCase() ?? "";
    const scriptId = getAttributeValue(attributes, "id")?.toLowerCase() ?? "";
    if (scriptType !== "application/ld+json" && scriptType !== "application/json" &&
      !/(?:next_data|nuxt|initial_state|state_data)/i.test(scriptId)) continue;
    let data: unknown;
    try {
      data = JSON.parse(script[2].replace(/^\s*<!--|-->\s*$/g, "").trim());
    } catch (error) {
      console.warn("Skipping invalid JSON-LD in a directory page:", error instanceof Error ? error.message : "invalid JSON");
      continue;
    }

    for (const record of walkStructuredData(data)) {
      const item = record.item && typeof record.item === "object" ? record.item as Record<string, unknown> : record;
      const name = typeof item.name === "string" ? cleanHtmlText(item.name) : "";
      if (name) {
        const urls = [
          ...["url", "website", "websiteUrl", "homepage", "homePage", "officialWebsite"]
            .flatMap((key) => typeof item[key] === "string" ? [item[key] as string] : []),
          ...(typeof item.sameAs === "string" ? [item.sameAs] : []),
          ...(Array.isArray(item.sameAs) ? item.sameAs.filter((url): url is string => typeof url === "string") : []),
        ];
        const hrefLinks = urls.flatMap((href): HrefLink[] => {
          const url = resolveHref(href, sourceUrl);
          if (!url) return [];
          const preferredWebsite = [
            item.url, item.website, item.websiteUrl, item.homepage, item.homePage, item.officialWebsite,
          ].includes(href);
          return [{
            href,
            url,
            label: preferredWebsite ? "Official website" : "Related profile",
            tag_name: "a",
            preferred_website: preferredWebsite,
          }];
        });
        const profileUrl = hrefLinks.find((link) =>
          link.url && isSameSite(link.url, sourceUrl.hostname) && !isSamePagePath(link.url, sourceUrl)
        )?.url ?? null;
        if (hrefLinks.length > 0) {
          const description = typeof item.description === "string" ? cleanHtmlText(item.description) : "";
          const category = typeof item.category === "string" ? cleanHtmlText(item.category)
            : typeof item.industry === "string" ? cleanHtmlText(item.industry) : "";
          entries.push({
            name: name.slice(0, 120),
            service_summary: [category, description].filter(Boolean).join(" · ").slice(0, 240) || "Core services not listed in source.",
            category: category || inferDirectoryIntent(`${name} ${description}`, sourceUrl) || "General",
            directory_href: profileUrl?.toString() ?? null,
            directory_hrefs: urls,
            source_page_url: sourceUrl.toString(),
            source_page_number: pageNumber,
            profile_url: profileUrl,
            href_links: hrefLinks,
          });
        }
      }
    }
  }
  return entries;
}

function extractRawJsonDirectoryEntries(content: string, sourceUrl: URL, pageNumber: number): DirectoryEntry[] {
  const trimmed = content.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return [];
  let data: unknown;
  try {
    data = JSON.parse(trimmed);
  } catch {
    return [];
  }

  const entries: DirectoryEntry[] = [];
  for (const record of walkStructuredData(data)) {
    const firstString = (keys: string[]) => keys
      .map((key) => record[key])
      .find((candidate): candidate is string => typeof candidate === "string" && candidate.trim().length > 0)
      ?.trim() ?? "";
    const name = cleanHtmlText(firstString(["name", "companyName", "businessName", "organizationName", "title"]));
    const urlFields = [
      "url", "website", "websiteUrl", "homepage", "homePage", "officialWebsite",
      "companyUrl", "domain", "href", "website_url",
    ];
    const rawUrls = urlFields.flatMap((key) => typeof record[key] === "string" ? [record[key] as string] : []);
    const relatedUrls = [
      ...(typeof record.sameAs === "string" ? [record.sameAs] : []),
      ...(Array.isArray(record.sameAs) ? record.sameAs.filter((item): item is string => typeof item === "string") : []),
    ];
    const hrefLinks = [...rawUrls, ...relatedUrls].flatMap((rawUrl): HrefLink[] => {
      const value = rawUrl.trim();
      const candidate = /^(?:https?:\/\/|\/|\.\/|\.\.\/)/i.test(value)
        ? value
        : /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}(?:[/:?#]|$)/i.test(value)
          ? `https://${value}`
          : value;
      const url = resolveHref(candidate, sourceUrl);
      if (!url || !isSafePublicWebUrl(url)) return [];
      const preferredWebsite = urlFields.some((key) => record[key] === rawUrl);
      return [{
        href: rawUrl,
        url,
        label: preferredWebsite ? "Official website" : "Related profile",
        tag_name: "a",
        preferred_website: preferredWebsite,
      }];
    });
    const externalDomain = hrefLinks.some((link) =>
      link.url && !isSameSite(link.url, sourceUrl.hostname) && !isSocialOrUtility(link.url.hostname.toLowerCase())
    );
    const profileUrl = hrefLinks.find((link) =>
      link.url && isSameSite(link.url, sourceUrl.hostname) && !isSamePagePath(link.url, sourceUrl)
    )?.url ?? null;
    if (name && hrefLinks.length > 0 && (externalDomain || profileUrl)) {
      const category = firstString(["category", "industry", "specialty", "sector", "primaryCategory"]);
      const description = firstString(["description", "summary", "tagline"]);
      entries.push({
        name: name.slice(0, 120),
        service_summary: description.slice(0, 240) || "Core services not listed in source.",
        category: category || inferDirectoryIntent(`${name} ${description}`, sourceUrl) || "General",
        directory_href: profileUrl?.toString() ?? null,
        directory_hrefs: rawUrls,
        source_page_url: sourceUrl.toString(),
        source_page_number: pageNumber,
        profile_url: profileUrl,
        href_links: hrefLinks,
      });
    }
  }
  return entries;
}

function extractDirectoryEntriesFromHtml(html: string, sourceUrl: URL, pageNumber: number): DirectoryEntry[] {
  const entries = new Map<string, DirectoryEntry>();
  const visibleHtml = stripNonContentHtml(html);
  const linkHtml = html.replace(/<!--([\s\S]*?)-->/g, " ")
    .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
  const pageCategory = inferDirectoryIntent(visibleHtml, sourceUrl) || "General";
  const blocks = extractHtmlBlocks(visibleHtml);
  const repeatedDivClasses = new Set<string>();
  const classCounts = new Map<string, number>();
  const structureCounts = new Map<string, number>();
  const structureSignature = (value: string) =>
    Array.from(value.matchAll(/<\/?([a-z][a-z0-9:-]*)\b[^>]*>/gi), (match) => match[1].toLowerCase()).join(",");
  for (const block of blocks) {
    if (block.tag !== "div") continue;
    const className = getAttributeValue(block.attributes, "class")?.trim().toLowerCase();
    if (className) classCounts.set(className, (classCounts.get(className) ?? 0) + 1);
    if (block.html.length > 20000) continue;
    const signature = structureSignature(block.html);
    structureCounts.set(signature, (structureCounts.get(signature) ?? 0) + 1);
  }
  for (const [className, count] of classCounts) if (count > 1) repeatedDivClasses.add(className);
  const repeatedDivStructures = new Set(
    Array.from(structureCounts).filter(([, count]) => count > 1).map(([signature]) => signature),
  );

  const candidates = blocks.filter((block) => {
    if (["tr", "li", "article", "dl"].includes(block.tag)) return true;
    if (block.tag !== "div" && block.tag !== "section") return false;
    const marker = `${getAttributeValue(block.attributes, "class") ?? ""} ${getAttributeValue(block.attributes, "id") ?? ""}`;
    return LISTING_ELEMENT_MARKERS.test(marker) ||
      (!LISTING_WRAPPER_MARKERS.test(marker) && (
        repeatedDivClasses.has((getAttributeValue(block.attributes, "class") ?? "").trim().toLowerCase()) ||
        (block.html.length <= 20000 && repeatedDivStructures.has(structureSignature(block.html)))
      ));
  }).sort((left, right) => left.html.length - right.html.length);

  for (const candidate of candidates) {
    const record = candidate.html;
    const hrefLinks = extractHrefLinks(record, sourceUrl);
    const recordText = cleanHtmlText(record);
    const textDomainPattern = /(?:https?:\/\/|www\.)[a-z0-9][a-z0-9.-]*\.[a-z]{2,}(?:\/[^\s,;)]*)?|(?:^|\s)[a-z0-9][a-z0-9.-]*\.[a-z]{2,}(?:\/[^\s,;)]*)?/gi;
    for (const match of recordText.matchAll(textDomainPattern)) {
      const href = match[0].trim();
      const url = resolveHref(/^https?:\/\//i.test(href) ? href : `https://${href.replace(/^www\./i, "")}`, sourceUrl);
      if (!url || !isSafePublicWebUrl(url) || isSameSite(url, sourceUrl.hostname)) continue;
      if (hrefLinks.some((link) => link.url?.hostname.toLowerCase() === url.hostname.toLowerCase())) continue;
      hrefLinks.push({
        href,
        url,
        label: "Website",
        tag_name: "text",
        preferred_website: true,
      });
    }
    if (hrefLinks.length === 0) continue;
    const internalLinks = hrefLinks.filter((link) =>
      (link.tag_name === "a" || link.tag_name === "area") &&
      link.url && isSameSite(link.url, sourceUrl.hostname) &&
      !isSamePagePath(link.url, sourceUrl) &&
      !/(?:^|\s)(?:facebook|instagram|linkedin|twitter|x|youtube|tiktok|pinterest|yelp|social)(?:\s|$)/i.test(link.label) &&
      !/(?:^|\/)referral(?:\.aspx?)?(?:\/|$)/i.test(link.url.pathname) &&
      !Array.from(link.url.searchParams.keys()).some((key) => /^(?:url|target|dest|destination|redirect_url)$/i.test(key))
    );
    const hasPotentialCompanyLink = internalLinks.some((link) =>
      !NON_PROFILE_ACTION_MARKERS.test(`${link.url!.pathname} ${link.label}`)
    ) || hrefLinks.some((link) =>
      (link.tag_name === "a" || link.tag_name === "area") &&
      link.url && !isSameSite(link.url, sourceUrl.hostname) &&
      !NON_PROFILE_ACTION_MARKERS.test(`${link.url.pathname} ${link.label}`)
    ) || hrefLinks.some((link) =>
      link.tag_name === "text" && link.url && !isSameSite(link.url, sourceUrl.hostname)
    );
    if (!hasPotentialCompanyLink) continue;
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
    const firstTableCell = Array.from(record.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]\s*>/gi), (match) => cleanHtmlText(match[1]))
      .find((text) => text && !/^(?:https?:\/\/|www\.)/i.test(text) && !GENERIC_LINK_LABELS.has(text.toLowerCase()));
    const plainName = recordText
      .replace(/(?:https?:\/\/|www\.)\S+|(?:\b[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s]*)?/gi, "")
      .replace(/\s+/g, " ")
      .trim();
    const name = (profileLink?.label && !GENERIC_LINK_LABELS.has(profileLink.label.toLowerCase())
      ? profileLink.label
      : hrefLinks.find((link) => link.label && !GENERIC_LINK_LABELS.has(link.label.toLowerCase()))?.label)
      || cleanHtmlText(record.match(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]\s*>/i)?.[1] ?? "")
      || cleanHtmlText(record.match(/<dt\b[^>]*>([\s\S]*?)<\/dt\s*>/i)?.[1] ?? "")
      || firstTableCell
      || (candidate.tag === "a" ? cleanHtmlText(record) : "")
      || plainName.slice(0, 120)
      || "Unnamed business";
    const serviceSummary = recordText.replace(name, "").trim().slice(0, 240) || "Core services not listed in source.";
    const category = inferDirectoryIntent(record, sourceUrl) || pageCategory;
    const rawHrefs = hrefLinks.map((link) => link.href);
    const externalWebsite = hrefLinks.find((link) =>
      link.url && !isSameSite(link.url, sourceUrl.hostname) && !isSocialOrUtility(link.url.hostname.toLowerCase())
    )?.url?.hostname.toLowerCase();
    const key = `${name.toLowerCase()}|${externalWebsite ?? profileLink?.url?.toString() ?? rawHrefs.join("|")}`;
    if (!entries.has(key)) {
      entries.set(key, {
        name: name.slice(0, 120),
        service_summary: serviceSummary,
        category,
        directory_href: profileLink?.href ?? null,
        directory_hrefs: rawHrefs,
        source_page_url: sourceUrl.toString(),
        source_page_number: pageNumber,
        profile_url: profileLink?.url ?? null,
        href_links: hrefLinks,
      });
    }
  }
  for (const entry of extractJsonLdDirectoryEntries(html, sourceUrl, pageNumber)) {
    const externalWebsite = entry.href_links.find((link) =>
      link.url && !isSameSite(link.url, sourceUrl.hostname) && !isSocialOrUtility(link.url.hostname.toLowerCase())
    )?.url?.hostname.toLowerCase();
    const key = `${entry.name.toLowerCase()}|${externalWebsite ?? entry.profile_url?.toString() ?? entry.directory_hrefs.join("|")}`;
    if (!entries.has(key)) entries.set(key, entry);
  }
  for (const entry of extractRawJsonDirectoryEntries(html, sourceUrl, pageNumber)) {
    const externalWebsite = entry.href_links.find((link) =>
      link.url && !isSameSite(link.url, sourceUrl.hostname) && !isSocialOrUtility(link.url.hostname.toLowerCase())
    )?.url?.hostname.toLowerCase();
    const key = `${entry.name.toLowerCase()}|${externalWebsite ?? entry.profile_url?.toString() ?? entry.directory_hrefs.join("|")}`;
    if (!entries.has(key)) entries.set(key, entry);
  }

  for (const link of extractHrefLinks(linkHtml, sourceUrl)) {
    if (!link.url || isSameSite(link.url, sourceUrl.hostname) ||
      isSocialOrUtility(link.url.hostname.toLowerCase()) ||
      !isSafePublicWebUrl(link.url)) continue;
    const name = cleanHtmlText(link.label).slice(0, 120) || link.url.hostname.replace(/^www\./i, "");
    const key = `${name.toLowerCase()}|${link.url.hostname.toLowerCase()}`;
    if (entries.has(key)) continue;
    entries.set(key, {
      name,
      service_summary: "Listed as an external company website.",
      category: pageCategory,
      directory_href: null,
      directory_hrefs: [link.href],
      source_page_url: sourceUrl.toString(),
      source_page_number: pageNumber,
      profile_url: null,
      href_links: [link],
    });
  }
  const plainText = cleanHtmlText(linkHtml);
  const textDomainPattern = /(?:https?:\/\/|www\.)[a-z0-9][a-z0-9.-]*\.[a-z]{2,}(?:\/[^\s,;)]*)?|(?:^|\s)[a-z0-9][a-z0-9.-]*\.[a-z]{2,}(?:\/[^\s,;)]*)?/gi;
  const linkedDomains = new Set(Array.from(entries.values()).flatMap((entry) =>
    entry.href_links.flatMap((link) =>
      link.url && !isSameSite(link.url, sourceUrl.hostname)
        ? [extractRootDomain(link.url.hostname.toLowerCase())]
        : []
    )
  ));
  for (const match of plainText.matchAll(textDomainPattern)) {
    const href = match[0].trim();
    const url = resolveHref(/^https?:\/\//i.test(href) ? href : `https://${href.replace(/^www\./i, "")}`, sourceUrl);
    if (!url || !isSafePublicWebUrl(url) || isSameSite(url, sourceUrl.hostname) ||
      isSocialOrUtility(url.hostname.toLowerCase())) continue;
    const rootDomain = extractRootDomain(url.hostname.toLowerCase().replace(/^www\./i, ""));
    if (linkedDomains.has(rootDomain)) continue;
    linkedDomains.add(rootDomain);
    const name = rootDomain;
    const key = `${name.toLowerCase()}|${url.hostname.toLowerCase()}`;
    if (entries.has(key)) continue;
    const link: HrefLink = {
      href,
      url,
      label: "Referenced domain",
      tag_name: "text",
      preferred_website: true,
    };
    entries.set(key, {
      name,
      service_summary: "Referenced on the source page.",
      category: pageCategory,
      directory_href: null,
      directory_hrefs: [href],
      source_page_url: sourceUrl.toString(),
      source_page_number: pageNumber,
      profile_url: null,
      href_links: [link],
    });
  }
  return Array.from(entries.values());
}

function isSafePublicWebUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const allowedPort = !url.port ||
    (url.protocol === "https:" && url.port === "443") ||
    (url.protocol === "http:" && url.port === "80");
  if (!/^https?:$/.test(url.protocol) || !allowedPort || url.username || url.password) return false;
  if (!host.includes(".") || host.includes(":") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return false;
  return !/(?:^|\.)(?:localhost|local|internal|test|invalid|onion|lan|home|corp|intranet|private)$/.test(host);
}

function looksLikeRedirectUrl(url: URL): boolean {
  return /(?:^|\/)(?:redirect|track|click|outbound|short|visit|go)(?:\/|$)/i.test(url.pathname) ||
    Array.from(url.searchParams.keys()).some((key) => /^(?:url|target|dest|destination|redirect|redirect_url|to)$/i.test(key));
}

async function followPublicRedirects(
  url: URL,
  intermediateHrefs: Set<string>,
  deadline?: number,
  requestId = "unknown",
): Promise<URL | null> {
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
        headers: { "User-Agent": "NetVantageDomainParser/1.0", Accept: "text/html,application/xhtml+xml" },
        redirect: "manual",
      });
    } catch (error) {
      logUpstreamFailure(requestId, currentUrl, {
        status: null,
        code: error instanceof Error ? error.name : "UPSTREAM_FETCH_ERROR",
        reason: error instanceof Error ? error.message : "The upstream request failed.",
      });
      return null;
    } finally {
      clearTimeout(timeout);
    }

    if (response.status < 300 || response.status >= 400) {
      if (response.status >= 400) {
        const snippet = await responseDiagnosticSnippet(response);
        logUpstreamFailure(requestId, currentUrl, {
          status: response.status,
          code: `HTTP_${response.status}`,
          reason: response.statusText || `HTTP ${response.status}`,
          headers: {
            "content-type": response.headers.get("content-type") ?? "",
            server: response.headers.get("server") ?? "",
          },
          snippet,
        });
      } else {
        await response.body?.cancel();
      }
      if (response.status >= 400 && response.status !== 401 && response.status !== 403 && response.status !== 429) return null;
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
    category: getEntryCategory(entry, domain),
    source: resultSourceForType(sourceType),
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
  requestId = "unknown",
): Promise<ExtractedDomain | null> {
  const sourceUrl = new URL(entry.source_page_url);
  const candidates = links
    .filter((link) =>
      (link.tag_name === "a" || link.tag_name === "area" || link.tag_name === "text") &&
      link.url && (!isSameSite(link.url, sourceUrl.hostname) || looksLikeRedirectUrl(link.url)) &&
      (!preferredOnly || link.preferred_website)
    )
    .sort((left, right) =>
      Number(right.preferred_website) - Number(left.preferred_website)
    );
  for (const link of candidates) {
    if (deadline !== undefined && Date.now() >= deadline) break;
    const candidateUrl = link.url!;
    if (isSocialOrUtility(candidateUrl.hostname.toLowerCase())) continue;
    intermediateHrefs.add(link.href);
    const destination = await followPublicRedirects(candidateUrl, intermediateHrefs, deadline, requestId);
    if (!destination || isSameSite(destination, sourceUrl.hostname) || isSocialOrUtility(destination.hostname.toLowerCase())) continue;
    const domain = extractRootDomain(destination.hostname.toLowerCase().replace(/^www\./, ""));
    if (isCommonPublicSuffix(domain)) continue;
    return {
      domain,
      name: entry.name,
      business_name: entry.name,
      service_summary: entry.service_summary,
      category: getEntryCategory(entry, domain),
      source: resultSourceForType(sourceType),
      source_page_url: entry.source_page_url,
      directory_href: entry.directory_href,
      directory_hrefs: entry.directory_hrefs,
      intermediate_hrefs: Array.from(intermediateHrefs),
      source_page_number: entry.source_page_number,
    };
  }
  return null;
}

async function extractEntryDomain(entry: DirectoryEntry, sourceType: string, requestId = "unknown"): Promise<ExtractedDomain> {
  const deadline = Date.now() + MAX_LISTING_PROCESSING_MS;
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
    const html = await fetchPage(pageUrl, deadline, requestId);
    if (!html) {
      if (Date.now() >= deadline) break;
      console.warn(`Skipping unavailable company profile: ${pageKey}`);
      continue;
    }
    const links = extractHrefLinks(stripNonContentHtml(html), pageUrl);
    for (const link of links) intermediateHrefs.add(link.href);
    const visibleDomain = extractVisibleCompanyDomain(html, entry, sourceType);
    if (visibleDomain) {
      visibleDomain.intermediate_hrefs = Array.from(intermediateHrefs);
      return visibleDomain;
    }
    const companyDomain = await resolveCompanyHref(links, entry, sourceType, intermediateHrefs, true, deadline, requestId);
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
    console.warn(`Reached the processing time limit for company listing:`, entry.name);
  } else if (pendingPages.some((pageUrl) => !visitedPages.has(pageUrl.toString()))) {
    console.warn(`Reached the profile page limit for company listing:`, entry.name);
  }

  const cardDomain = await resolveCompanyHref(entry.href_links, entry, sourceType, intermediateHrefs, true, deadline, requestId);
  if (cardDomain) return cardDomain;
  const outboundDomain = await resolveCompanyHref(outboundLinks, entry, sourceType, intermediateHrefs, false, deadline, requestId);
  if (outboundDomain) return outboundDomain;
  const cardOutboundDomain = await resolveCompanyHref(entry.href_links, entry, sourceType, intermediateHrefs, false, deadline, requestId);
  if (cardOutboundDomain) return cardOutboundDomain;

  const socialCandidates = [...socialLinks, ...entry.href_links.filter((link) =>
    (link.tag_name === "a" || link.tag_name === "area") &&
    link.url && isSocialOrUtility(link.url.hostname.toLowerCase())
  )].slice(0, 3);
  for (const socialLink of socialCandidates) {
    if (Date.now() >= deadline) break;
    if (!socialLink.url || !isSafePublicWebUrl(socialLink.url)) continue;
    intermediateHrefs.add(socialLink.href);
    const html = await fetchPage(socialLink.url, deadline, requestId);
    if (!html) continue;
    const socialPageLinks = extractHrefLinks(stripNonContentHtml(html), socialLink.url);
    for (const link of socialPageLinks) intermediateHrefs.add(link.href);
    const websiteLinks = socialPageLinks.filter((link) =>
      link.url && !isSocialOrUtility(link.url.hostname.toLowerCase())
    );
    const socialDomain = await resolveCompanyHref(websiteLinks, entry, sourceType, intermediateHrefs, false, deadline, requestId);
    if (socialDomain) return socialDomain;
  }
  return {
    domain: null,
    name: entry.name,
    business_name: entry.name,
    service_summary: entry.service_summary,
    category: getEntryCategory(entry),
    source: resultSourceForType(sourceType),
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

  const linkPattern = /<(a|button)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
  let linkMatch: RegExpExecArray | null;
  while ((linkMatch = linkPattern.exec(html)) !== null) {
    const tagName = linkMatch[1].toLowerCase();
    const attributes = linkMatch[2];
    const href = getAttributeValue(attributes, "href") ?? (tagName === "button"
      ? getAttributeValue(attributes, "data-href") ??
        getAttributeValue(attributes, "data-url") ??
        getAttributeValue(attributes, "data-next-url")
      : null);
    if (!href || getAttributeValue(attributes, "aria-disabled")?.toLowerCase() === "true" || /(?:^|\s)disabled(?:\s|$)/i.test(attributes)) continue;
    const text = linkMatch[3].replace(/<[^>]*>/g, " ").replace(/&nbsp;|&#160;/gi, " ")
      .replace(/&raquo;|&#187;/gi, "»").replace(/&rsaquo;|&#8250;/gi, "›")
      .replace(/\s+/g, " ").trim().toLowerCase();
    const rel = getAttributeValue(attributes, "rel") ?? "";
    const label = getAttributeValue(attributes, "aria-label") ?? getAttributeValue(attributes, "title") ?? "";
    const className = getAttributeValue(attributes, "class") ?? "";
    const paginationContext = `${className} ${getAttributeValue(attributes, "aria-label") ?? ""} ${label}`;
    const numberedUrl = resolveHref(href, currentUrl);
    const pageParameter = ["page", "p", "pg"].find((key) =>
      currentUrl.searchParams.has(key) || numberedUrl?.searchParams.has(key)
    );
    const currentPageNumber = pageParameter ? Number(currentUrl.searchParams.get(pageParameter) ?? 1) : NaN;
    const targetPageNumber = pageParameter ? Number(numberedUrl?.searchParams.get(pageParameter)) : NaN;
    const numberedNext = Number.isInteger(currentPageNumber) && Number.isInteger(targetPageNumber) &&
      targetPageNumber === currentPageNumber + 1 && /pagination|page|pager/i.test(paginationContext);
    const isNext = /(?:^|\s)next(?:\s|$)/i.test(rel)
      || /^(?:next|next page|›|»|→)$/.test(text)
      || /^(?:next|next page)$/i.test(label.trim())
      || /(?:^|[\s_-])next(?:$|[\s_-])/i.test(className)
      || /^(?:load more|show more|more results|older entries)$/i.test(text)
      || /(?:load|show)[\s_-]?more/i.test(paginationContext)
      || numberedNext;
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

interface PageFetchResult {
  html: string | null;
  status: number | null;
  code: string | null;
  reason: string | null;
  retryable: boolean;
}

const MAX_UPSTREAM_FETCH_ATTEMPTS = 2;
const UPSTREAM_REQUEST_TIMEOUT_MS = 8000;
const MAX_HTML_RESPONSE_BYTES = 5 * 1024 * 1024;

function safeDiagnosticUrl(value: URL): string {
  return `${value.origin}${value.pathname.slice(0, 180)}`;
}

function sanitizeDiagnosticText(value: string): string {
  return value
    .replace(/<[^>]*>/g, " ")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/https?:\/\/[^\s"'<>]+/gi, (rawUrl) => {
      try {
        return safeDiagnosticUrl(new URL(rawUrl));
      } catch {
        return "[url]";
      }
    })
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[email]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted]")
    .replace(/\b(password|secret|token|api[_-]?key|authorization)\b\s*[:=]\s*["']?[^"'\s,;]+/gi, "$1=[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 280);
}

async function responseDiagnosticSnippet(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  try {
    const { value } = await reader.read();
    await reader.cancel();
    return value ? sanitizeDiagnosticText(new TextDecoder().decode(value)) : "";
  } catch {
    return "";
  } finally {
    reader.releaseLock();
  }
}

async function readHtmlResponse(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_HTML_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error(`The HTML response exceeded the ${MAX_HTML_RESPONSE_BYTES} byte scan limit.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const htmlBytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    htmlBytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(htmlBytes);
}

function logUpstreamFailure(
  requestId: string,
  target: URL,
  details: {
    status: number | null;
    code: string;
    reason: string;
    headers?: Record<string, string>;
    snippet?: string;
    attempt?: number;
  },
): void {
  console.warn("Domain parser upstream fetch failure:", JSON.stringify({
    request_id: requestId,
    target: safeDiagnosticUrl(target),
    status: details.status,
    code: details.code,
    reason: sanitizeDiagnosticText(details.reason),
    headers: details.headers,
    response_snippet: details.snippet ? sanitizeDiagnosticText(details.snippet) : undefined,
    attempt: details.attempt,
  }));
}

class DomainParseError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
    readonly retryable: boolean,
    readonly target: string,
  ) {
    super(message);
    this.name = "DomainParseError";
  }
}

function retryableFetchStatus(status: number): boolean {
  return status === 408 || status >= 500;
}

function isCloudflareChallengePage(html: string): boolean {
  const documentStart = html.slice(0, 100_000);
  return /<title\b[^>]*>\s*(?:just a moment|attention required)\b[\s\S]*?<\/title>/i.test(documentStart) ||
    /(?:cf-chl-|\/cdn-cgi\/challenge-platform)/i.test(documentStart);
}

async function fetchWithTimeout(url: string, timeoutMs = UPSTREAM_REQUEST_TIMEOUT_MS, requestId = "unknown"): Promise<PageFetchResult> {
  const originalUrl = new URL(url);
  const originalHost = originalUrl.hostname;
  let currentUrl = originalUrl;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    for (let redirectCount = 0; redirectCount <= MAX_EXTERNAL_REDIRECTS; redirectCount += 1) {
      const res = await fetch(currentUrl.toString(), {
        signal: controller.signal,
        headers: {
          "User-Agent": "NetVantageDomainParser/1.0",
          Accept: "text/html,application/xhtml+xml",
        },
        redirect: "manual",
      });
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const location = res.headers.get("Location");
        await res.body?.cancel();
        const redirectedUrl = location ? resolveHref(location, currentUrl) : null;
        if (!redirectedUrl || !isSafePublicWebUrl(redirectedUrl) ||
          !isSameSite(redirectedUrl, originalHost) || redirectCount === MAX_EXTERNAL_REDIRECTS) {
          const reason = !location ? "Redirect response did not include a destination." : "Redirect destination was not a safe same-site public URL.";
          logUpstreamFailure(requestId, currentUrl, {
            status: res.status,
            code: "UNSAFE_REDIRECT",
            reason,
            headers: { "content-type": res.headers.get("content-type") ?? "" },
          });
          return { html: null, status: res.status, code: "UNSAFE_REDIRECT", reason, retryable: false };
        }
        currentUrl = redirectedUrl;
        continue;
      }

      if (!res.ok) {
        const snippet = await responseDiagnosticSnippet(res);
        const reason = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`;
        const code = res.status === 429 ? "UPSTREAM_RATE_LIMITED" : `HTTP_${res.status}`;
        const headers = {
          "content-type": res.headers.get("content-type") ?? "",
          server: res.headers.get("server") ?? "",
          "retry-after": res.headers.get("retry-after") ?? "",
        };
        logUpstreamFailure(requestId, currentUrl, {
          status: res.status,
          code,
          reason,
          headers,
          snippet,
        });
        return {
          html: null,
          status: res.status,
          code,
          reason,
          retryable: res.status !== 429 && retryableFetchStatus(res.status),
        };
      }

      try {
        const html = await readHtmlResponse(res);
        if (isCloudflareChallengePage(html)) {
          const reason = "The site returned a Cloudflare browser-verification challenge.";
          logUpstreamFailure(requestId, currentUrl, {
            status: res.status,
            code: "UPSTREAM_ACCESS_DENIED",
            reason,
            headers: {
              "content-type": res.headers.get("content-type") ?? "",
              server: res.headers.get("server") ?? "",
            },
          });
          return { html: null, status: res.status, code: "UPSTREAM_ACCESS_DENIED", reason, retryable: false };
        }
        return { html, status: res.status, code: null, reason: null, retryable: false };
      } catch (error) {
        const timedOut = controller.signal.aborted;
        const oversized = error instanceof Error && error.message.startsWith("The HTML response exceeded");
        const code = timedOut ? "UPSTREAM_BODY_TIMEOUT" : oversized ? "UPSTREAM_RESPONSE_TOO_LARGE" : "UPSTREAM_BODY_ERROR";
        const reason = timedOut
          ? "The upstream response body timed out."
          : error instanceof Error ? error.message : "The upstream response body could not be read.";
        logUpstreamFailure(requestId, currentUrl, { status: res.status, code, reason });
        return { html: null, status: res.status, code, reason, retryable: timedOut || !oversized };
      }
    }
    return { html: null, status: null, code: "REDIRECT_LIMIT", reason: "Redirect limit reached.", retryable: false };
  } catch (error) {
    const timedOut = controller.signal.aborted;
    const code = timedOut ? "UPSTREAM_TIMEOUT" : error instanceof Error ? error.name : "UPSTREAM_FETCH_ERROR";
    const reason = timedOut ? "The upstream request timed out." :
      error instanceof Error ? error.message : "The upstream request failed.";
    logUpstreamFailure(requestId, currentUrl, { status: null, code, reason });
    return { html: null, status: null, code, reason, retryable: true };
  } finally {
    clearTimeout(t);
  }
}

interface PreviewCrawlFailure {
  url: string;
  status: number | null;
  code: string;
  reason: string;
  retryable: boolean;
}

interface PreviewCrawlState {
  source_url: string;
  source_type: string;
  intent: string;
  pending_urls: string[];
  scheduled_urls: string[];
  scanned_urls: string[];
  entries: StoredDirectoryEntry[];
  entry_keys: string[];
  fetch_failures: PreviewCrawlFailure[];
  failure_count: number;
  warnings: string[];
  page_count: number;
  page_limit_reached: boolean;
  entry_limit_reached: boolean;
}

function inferDirectoryIntent(html: string, sourceUrl?: URL): string {
  const contextHtml = html.slice(0, 20000);
  const headings = Array.from(contextHtml.matchAll(/<h[1-4]\b[^>]*>([\s\S]*?)<\/h[1-4]\s*>/gi), (match) => match[1]).slice(0, 8);
  const metadata = [
    contextHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1],
    contextHtml.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i)?.[1],
    ...headings,
    cleanHtmlText(stripNonContentHtml(contextHtml)).slice(0, 1200),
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
  const hostname = url.hostname.toLowerCase();
  const normalizedSiteHost = siteHost.toLowerCase();
  return hostname === normalizedSiteHost ||
    hostname.endsWith(`.${normalizedSiteHost}`) ||
    extractRootDomain(hostname) === extractRootDomain(normalizedSiteHost);
}

function isSamePagePath(url: URL, baseUrl: URL): boolean {
  const normalizedPath = (value: URL) => value.pathname.replace(/\/+$/, "") || "/";
  return url.origin === baseUrl.origin && normalizedPath(url) === normalizedPath(baseUrl);
}

async function fetchPageResult(url: URL, deadline?: number, requestId = "unknown"): Promise<PageFetchResult> {
  let latest: PageFetchResult = {
    html: null,
    status: null,
    code: "UPSTREAM_TIMEOUT",
    reason: "The crawl deadline expired before the request started.",
    retryable: true,
  };
  for (let attempt = 1; attempt <= MAX_UPSTREAM_FETCH_ATTEMPTS; attempt += 1) {
    const remainingMs = deadline === undefined ? UPSTREAM_REQUEST_TIMEOUT_MS : deadline - Date.now();
    if (remainingMs <= 0) break;
    latest = await fetchWithTimeout(url.toString(), Math.min(UPSTREAM_REQUEST_TIMEOUT_MS, remainingMs), requestId);
    if (latest.html || !latest.retryable || attempt === MAX_UPSTREAM_FETCH_ATTEMPTS) return latest;
    const retryDelayMs = 250 * attempt;
    if (deadline !== undefined && Date.now() + retryDelayMs >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
  }
  return latest;
}

async function fetchPage(url: URL, deadline?: number, requestId = "unknown"): Promise<string | null> {
  return (await fetchPageResult(url, deadline, requestId)).html;
}

function normalizeCrawlUrl(url: URL): URL {
  const normalized = new URL(url.toString());
  normalized.hash = "";
  for (const key of [...normalized.searchParams.keys()]) {
    if (/^(?:utm_.+|gclid|fbclid|msclkid|mc_cid|mc_eid)$/i.test(key)) normalized.searchParams.delete(key);
  }
  return normalized;
}

function extractSitemapUrls(content: string, baseUrl: URL): URL[] {
  const urls = new Map<string, URL>();
  for (const match of content.matchAll(/<loc\b[^>]*>([\s\S]*?)<\/loc\s*>/gi)) {
    const url = resolveHref(cleanHtmlText(match[1]), baseUrl);
    if (!url || !isSafePublicWebUrl(url) || !isSameSite(url, baseUrl.hostname)) continue;
    const normalized = normalizeCrawlUrl(url);
    urls.set(normalized.toString(), normalized);
  }
  return Array.from(urls.values());
}

function extractEmbeddedNavigationUrls(html: string, baseUrl: URL): URL[] {
  const urls = new Map<string, URL>();
  const patterns = [
    /fetch\s*\(\s*["'`]([^"'`]+)["'`]/gi,
    /(?:nextPage|nextUrl|loadMore|moreResults|apiUrl|endpoint|ajaxUrl)[\w]*\s*[:=]\s*["'`]([^"'`]+)["'`]/gi,
  ];
  for (const pattern of patterns) {
    for (const match of html.matchAll(pattern)) {
      const href = match[1].replace(/\\\//g, "/").replace(/&amp;/gi, "&");
      const url = resolveHref(href, baseUrl);
      if (!url || !isSafePublicWebUrl(url) || !isSameSite(url, baseUrl.hostname)) continue;
      const normalized = normalizeCrawlUrl(url);
      urls.set(normalized.toString(), normalized);
    }
  }
  return Array.from(urls.values());
}

function enqueueCrawlUrl(state: PreviewCrawlState, candidate: URL | null): void {
  if (!candidate || !isSafePublicWebUrl(candidate) || !isSameSite(candidate, new URL(state.source_url).hostname) ||
    NON_PAGE_EXTENSIONS.test(candidate.pathname)) return;
  const normalized = normalizeCrawlUrl(candidate).toString();
  if (state.scheduled_urls.includes(normalized)) return;
  if (state.scheduled_urls.length >= MAX_DIRECTORY_PAGES) {
    state.page_limit_reached = true;
    return;
  }
  state.scheduled_urls.push(normalized);
  state.pending_urls.push(normalized);
}

function createPreviewCrawlState(inputUrl: URL, requestedIntent: string): PreviewCrawlState {
  const sourceUrl = normalizeCrawlUrl(inputUrl);
  const state: PreviewCrawlState = {
    source_url: sourceUrl.toString(),
    source_type: detectSourceType("", sourceUrl),
    intent: requestedIntent.trim().slice(0, 200),
    pending_urls: [],
    scheduled_urls: [],
    scanned_urls: [],
    entries: [],
    entry_keys: [],
    fetch_failures: [],
    failure_count: 0,
    warnings: [],
    page_count: 0,
    page_limit_reached: false,
    entry_limit_reached: false,
  };
  enqueueCrawlUrl(state, sourceUrl);
  enqueueCrawlUrl(state, new URL("/", sourceUrl.origin));
  enqueueCrawlUrl(state, new URL("/sitemap.xml", sourceUrl.origin));
  enqueueCrawlUrl(state, new URL("/sitemap_index.xml", sourceUrl.origin));
  return state;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function normalizeStoredDirectoryEntryArray(value: unknown): StoredDirectoryEntry[] | null {
  if (!Array.isArray(value)) return null;
  const entries: StoredDirectoryEntry[] = [];
  for (const candidate of value) {
    if (!isRecord(candidate) || !Array.isArray(candidate.directory_hrefs)) return null;
    const normalized = {
      ...candidate,
      directory_hrefs: candidate.directory_hrefs.filter((href): href is string => typeof href === "string"),
    };
    if (!isStoredDirectoryEntry(normalized)) return null;
    entries.push(normalized);
  }
  return entries;
}

function isPreviewCrawlFailureArray(value: unknown): value is PreviewCrawlFailure[] {
  return Array.isArray(value) && value.every((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const failure = item as Record<string, unknown>;
    return typeof failure.url === "string" &&
      (typeof failure.status === "number" || failure.status === null) &&
      typeof failure.code === "string" &&
      typeof failure.reason === "string" &&
      typeof failure.retryable === "boolean";
  });
}

function restorePreviewCrawlState(value: unknown): PreviewCrawlState {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("The saved directory crawl state is invalid.");
  }
  const state = value as Record<string, unknown>;
  const entries = normalizeStoredDirectoryEntryArray(state.entries);
  if (
    typeof state.source_url !== "string" ||
    typeof state.source_type !== "string" ||
    typeof state.intent !== "string" ||
    !isStringArray(state.pending_urls) ||
    !isStringArray(state.scheduled_urls) ||
    (state.scanned_urls !== undefined && !isStringArray(state.scanned_urls)) ||
    !entries ||
    !isStringArray(state.entry_keys) ||
    !isPreviewCrawlFailureArray(state.fetch_failures) ||
    typeof state.failure_count !== "number" ||
    !isStringArray(state.warnings) ||
    typeof state.page_count !== "number" ||
    typeof state.page_limit_reached !== "boolean" ||
    typeof state.entry_limit_reached !== "boolean"
  ) {
    throw new Error("The saved directory crawl state is invalid.");
  }
  return {
    source_url: state.source_url,
    source_type: state.source_type,
    intent: state.intent,
    pending_urls: state.pending_urls,
    scheduled_urls: state.scheduled_urls,
    scanned_urls: isStringArray(state.scanned_urls) ? state.scanned_urls : [],
    entries,
    entry_keys: state.entry_keys,
    fetch_failures: state.fetch_failures,
    failure_count: state.failure_count,
    warnings: state.warnings,
    page_count: state.page_count,
    page_limit_reached: state.page_limit_reached,
    entry_limit_reached: state.entry_limit_reached,
  };
}

async function crawlPreviewBatch(state: PreviewCrawlState, requestId: string): Promise<void> {
  const deadline = Date.now() + PREVIEW_CRAWL_BATCH_TIMEOUT_MS;
  const batch = state.pending_urls.splice(0, SITE_CRAWL_BATCH_SIZE);
  const entryKeys = new Set(state.entry_keys);
  const pages = await Promise.all(batch.map(async (href) => {
    const url = new URL(href);
    try {
      return { url, result: await fetchPageResult(url, deadline, requestId) };
    } catch (error) {
      const reason = error instanceof Error ? error.message : "The page fetch failed.";
      logUpstreamFailure(requestId, url, {
        status: null,
        code: "UPSTREAM_FETCH_EXCEPTION",
        reason,
      });
      return {
        url,
        result: { html: null, status: null, code: "UPSTREAM_FETCH_EXCEPTION", reason, retryable: true } satisfies PageFetchResult,
      };
    }
  }));
  for (const { url, result } of pages) {
    if (!result.html) {
      state.failure_count += 1;
      state.fetch_failures.push({
        url: safeDiagnosticUrl(url),
        status: result.status,
        code: result.code ?? "UPSTREAM_FETCH_FAILED",
        reason: sanitizeDiagnosticText(result.reason ?? "The page could not be retrieved."),
        retryable: result.retryable,
      });
      if (state.fetch_failures.length > MAX_STORED_CRAWL_FAILURES) state.fetch_failures.shift();
      continue;
    }

    try {
      const html = result.html;
      state.page_count += 1;
      const scannedUrl = safeDiagnosticUrl(url);
      if (!state.scanned_urls.includes(scannedUrl)) state.scanned_urls.push(scannedUrl);

      try {
        for (const link of extractHrefLinks(html, url)) {
          if (
            link.tag_name !== "a" && link.tag_name !== "area" && link.tag_name !== "button" &&
            link.tag_name !== "form" && !(link.tag_name === "link" && /\.xml(?:$|\?)/i.test(link.href))
          ) continue;
          enqueueCrawlUrl(state, link.url);
        }
        enqueueCrawlUrl(state, findNextPageUrl(html, url));
        if (/<(?:urlset|sitemapindex)\b/i.test(html)) {
          for (const sitemapUrl of extractSitemapUrls(html, url)) enqueueCrawlUrl(state, sitemapUrl);
        }
        for (const embeddedUrl of extractEmbeddedNavigationUrls(html, url)) {
          enqueueCrawlUrl(state, embeddedUrl);
        }
      } catch (error) {
        console.warn("Directory page navigation discovery failed:", JSON.stringify({
          request_id: requestId,
          target: safeDiagnosticUrl(url),
          reason: sanitizeDiagnosticText(error instanceof Error ? error.message : "Unknown navigation error."),
        }));
      }

      const pageType = detectSourceType(stripNonContentHtml(html), url);
      if (pageType !== "generic" && (state.source_type === "generic" || state.source_type === "general_list")) {
        state.source_type = pageType;
      }
      if (!state.intent) state.intent = inferDirectoryIntent(html, url);

      const isKnownProfilePage = state.entries.some((entry) => {
        if (!entry.profile_url) return false;
        const profileUrl = resolveHref(entry.profile_url, url);
        return !!profileUrl && normalizeCrawlUrl(profileUrl).toString() === url.toString();
      });
      if (!isKnownProfilePage) {
        for (const entry of extractDirectoryEntriesFromHtml(html, url, state.page_count)) {
          if (state.entries.length >= MAX_DIRECTORY_ENTRIES) {
            state.entry_limit_reached = true;
            break;
          }
          const externalDomain = entry.href_links.find((link) =>
            link.url && !isSameSite(link.url, url.hostname) && !isSocialOrUtility(link.url.hostname.toLowerCase())
          )?.url?.hostname.toLowerCase();
          const identity = entry.profile_url?.toString() ??
            `${entry.name.toLowerCase()}|${externalDomain ?? entry.directory_hrefs.join("|")}`;
          if (entryKeys.has(identity)) continue;
          entryKeys.add(identity);
          state.entry_keys.push(identity);
          state.entries.push(storeDirectoryEntry(entry));
        }
      }
      if (state.entry_limit_reached) break;
    } catch (error) {
      const reason = error instanceof Error ? error.message : "The page could not be parsed.";
      console.error("Directory parser page parsing failure:", JSON.stringify({
        request_id: requestId,
        target: safeDiagnosticUrl(url),
        status: result.status,
        code: "HTML_PARSE_ERROR",
        reason: sanitizeDiagnosticText(reason),
      }));
      state.failure_count += 1;
      state.fetch_failures.push({
        url: safeDiagnosticUrl(url),
        status: result.status,
        code: "HTML_PARSE_ERROR",
        reason: sanitizeDiagnosticText(reason),
        retryable: false,
      });
      if (state.fetch_failures.length > MAX_STORED_CRAWL_FAILURES) state.fetch_failures.shift();
    }
  }

  if (state.page_limit_reached) {
    state.pending_urls = [];
    if (!state.warnings.includes(`The scan reached its ${MAX_DIRECTORY_PAGES}-page limit; reachable results found so far are included.`)) {
      state.warnings.push(`The scan reached its ${MAX_DIRECTORY_PAGES}-page limit; reachable results found so far are included.`);
    }
    if (state.entry_limit_reached) {
      state.pending_urls = [];
      if (!state.warnings.includes(`The scan reached its ${MAX_DIRECTORY_ENTRIES}-listing limit; reachable results found so far are included.`)) {
        state.warnings.push(`The scan reached its ${MAX_DIRECTORY_ENTRIES}-listing limit; reachable results found so far are included.`);
      }
    }
  }
  if (state.pending_urls.length > 0 && state.failure_count > 0 && !state.warnings.includes("Some pages were inaccessible; results may be partial.")) {
    state.warnings.push("Some pages were inaccessible; results may be partial.");
  }
  if (state.source_type === "generic") state.source_type = "general_list";
  if (!state.intent) state.intent = "General";
}

function previewJobFailure(state: PreviewCrawlState): {
  error: string;
  code: string;
  upstream_status: number | null;
  target: string;
  retryable: boolean;
} {
  const actionableFailures = state.fetch_failures.filter((failure) => failure.status !== 404);
  if (state.entries.length === 0 && actionableFailures.length > 0) {
    const failure = actionableFailures.find(({ status }) => [401, 403, 405, 429].includes(status ?? 0)) ??
      actionableFailures[0];
    const status = failure.status && failure.status >= 400
      ? failure.status
      : failure.code.includes("TIMEOUT") ? 504 : failure.status ?? 502;
    const deniedStatus = [401, 403, 405].includes(status);
    const blocked = failure.code === "UPSTREAM_ACCESS_DENIED" || deniedStatus;
    const rateLimited = failure.code === "UPSTREAM_RATE_LIMITED" || status === 429;
    const parseReason = failure.code === "HTML_PARSE_ERROR" ? sanitizeDiagnosticText(failure.reason) : "";
    const error = rateLimited
      ? "The site is rate-limiting scan requests (HTTP 429). Wait before retrying or use the site's official listing API or feed."
      : blocked
      ? `The submitted site denied automated access${deniedStatus ? ` (HTTP ${status})` : " with a browser-verification challenge"}. Use a publicly accessible listing page, an official API/feed, or ask the site owner to allow this scraper.`
      : status === 504
        ? "The site did not respond before the page timeout. Retry the scan or submit a narrower page."
        : failure.code === "HTML_PARSE_ERROR"
          ? `The site responded, but its page structure could not be parsed${parseReason ? ` (${parseReason})` : ""}. Try another listing page or retry later.`
        : `The site could not be retrieved${status ? ` (HTTP ${status})` : ""}. Retry the scan or try a different public page.`;
    return {
      error,
      code: rateLimited ? "UPSTREAM_RATE_LIMITED" : blocked ? "UPSTREAM_ACCESS_DENIED" : status === 504 ? "UPSTREAM_TIMEOUT"
        : failure.code === "HTML_PARSE_ERROR" ? failure.code : "UPSTREAM_FETCH_FAILED",
      upstream_status: failure.status,
      target: failure.url,
      retryable: rateLimited || blocked ? false : failure.retryable,
    };
  }
  return {
    error: "No external business or organization domains were found on the pages reachable from this URL. The site may require JavaScript, authentication, or access may be restricted.",
    code: "NO_DOMAINS_FOUND",
    upstream_status: null,
    target: safeDiagnosticUrl(new URL(state.source_url)),
    retryable: true,
  };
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

interface DomainPreviewJobRecord {
  id: string;
  user_id: string;
  source_url: string;
  requested_intent: string;
  crawl_state: unknown;
  failure_attempts: number;
}

async function updatePreviewJobFailure(
  supabase: ReturnType<typeof createClient>,
  job: DomainPreviewJobRecord,
  error: unknown,
): Promise<void> {
  const message = sanitizeDiagnosticText(error instanceof Error ? error.message : "The directory preview worker failed.");
  const retryable = job.failure_attempts < 3;
  const { error: updateError } = await supabase.from("domain_parse_preview_jobs").update({
    failure_attempts: job.failure_attempts + 1,
    status: retryable ? "queued" : "failed",
    error: message,
    error_code: "PREVIEW_WORKER_FAILED",
    error_retryable: retryable,
    locked_until: null,
    updated_at: new Date().toISOString(),
  }).eq("id", job.id).eq("status", "running");
  if (updateError) {
    console.error("Could not save directory preview worker failure:", JSON.stringify({
      job_id: job.id,
      retryable,
      reason: sanitizeDiagnosticText(updateError.message),
    }));
    return;
  }
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const dispatcherSecret = Deno.env.get("SCRAPE_DISPATCHER_SECRET");
  if (supabaseUrl && dispatcherSecret) await kickDirectoryParseWorker(supabaseUrl, dispatcherSecret);
}

async function finishDirectoryPreviewJob(
  supabase: ReturnType<typeof createClient>,
  job: DomainPreviewJobRecord,
  state: PreviewCrawlState,
): Promise<void> {
  const { data: currentJob, error: currentJobError } = await supabase.from("domain_parse_preview_jobs")
    .select("status")
    .eq("id", job.id)
    .maybeSingle();
  if (currentJobError) throw currentJobError;
  if (currentJob?.status !== "running") return;

  if (state.failure_count > 0 && state.entries.length > 0) {
    const failureCount = state.failure_count;
    const warning = `${failureCount} page${failureCount === 1 ? " was" : "s were"} inaccessible or malformed; reachable results are included.`;
    if (!state.warnings.includes(warning)) state.warnings.push(warning);
  }
  if (state.page_limit_reached && !state.warnings.some((warning) => warning.includes(`${MAX_DIRECTORY_PAGES}-page limit`))) {
    state.warnings.push(`The scan reached its ${MAX_DIRECTORY_PAGES}-page limit; reachable results found so far are included.`);
  }
  if (state.entries.length === 0) {
    const failure = previewJobFailure(state);
    console.error("Directory preview scan completed without listings:", JSON.stringify({
      job_id: job.id,
      target: failure.target,
      status: failure.upstream_status,
      code: failure.code,
      reason: failure.error,
      pages_processed: state.page_count,
      pages_failed: state.failure_count,
    }));
    const { error } = await supabase.from("domain_parse_preview_jobs").update({
      status: "failed",
      error: failure.error,
      error_code: failure.code,
      error_retryable: failure.retryable,
      upstream_status: failure.upstream_status,
      error_target: failure.target,
      page_count: state.page_count,
      entry_count: 0,
      pending_count: 0,
      crawl_state: state,
      locked_until: null,
      updated_at: new Date().toISOString(),
    }).eq("id", job.id).eq("status", "running");
    if (error) throw error;
    return;
  }

  const { error: expiredPreviewError } = await supabase.from("domain_parse_previews")
    .delete().eq("user_id", job.user_id).is("used_at", null).lt("expires_at", new Date().toISOString());
  if (expiredPreviewError) throw expiredPreviewError;
  const { error: previewError } = await supabase.from("domain_parse_previews").upsert({
    id: job.id,
    user_id: job.user_id,
    source_url: state.source_url,
    source_type: state.source_type,
    intent: state.intent,
    domains: state.entries,
    pages_scanned: state.page_count,
    scanned_urls: state.scanned_urls,
  }, { onConflict: "id" });
  if (previewError) throw previewError;

  const { error } = await supabase.from("domain_parse_preview_jobs").update({
    status: "completed",
    result_preview_id: job.id,
    error: null,
    error_code: null,
    error_retryable: false,
    upstream_status: null,
    error_target: null,
    page_count: state.page_count,
    entry_count: state.entries.length,
    pending_count: 0,
    crawl_state: state,
    locked_until: null,
    updated_at: new Date().toISOString(),
  }).eq("id", job.id).eq("status", "running");
  if (error) throw error;
}

async function processDirectoryPreviewJob(
  supabase: ReturnType<typeof createClient>,
  job: DomainPreviewJobRecord,
  supabaseUrl: string,
  dispatcherSecret: string,
): Promise<void> {
  try {
    const state = restorePreviewCrawlState(job.crawl_state);
    await crawlPreviewBatch(state, job.id);
    const finished = state.pending_urls.length === 0 || state.page_limit_reached;
    if (finished) {
      await finishDirectoryPreviewJob(supabase, job, state);
      await kickDirectoryParseWorker(supabaseUrl, dispatcherSecret);
      return;
    }

    const { data: savedJob, error } = await supabase.from("domain_parse_preview_jobs").update({
      status: "queued",
      crawl_state: state,
      page_count: state.page_count,
      entry_count: state.entries.length,
      pending_count: state.pending_urls.length,
      error: null,
      error_code: null,
      error_retryable: false,
      locked_until: null,
      updated_at: new Date().toISOString(),
    }).eq("id", job.id).eq("status", "running").select("id").maybeSingle();
    if (error) throw error;
    if (!savedJob) return;
    await kickDirectoryParseWorker(supabaseUrl, dispatcherSecret);
  } catch (error) {
    console.error("Directory preview worker chunk failed:", JSON.stringify({
      job_id: job.id,
      failure_attempt: job.failure_attempts + 1,
      retryable: job.failure_attempts < 3,
      reason: sanitizeDiagnosticText(error instanceof Error ? error.message : "Unknown preview worker error."),
    }));
    await updatePreviewJobFailure(supabase, job, error);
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
    .select("domains,pages_scanned,scanned_urls")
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
        needsDomainExtraction: true as const,
        entry: await extractEntryDomain(entry, run.source_type, run.id),
      };
    }
    return { ordinal, needsDomainExtraction: false as const, entry };
  }));
  const entriesToPersist = extractedChunk;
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
    pages_scanned: Number(preview.pages_scanned ?? 0),
    scanned_urls: Array.isArray(preview.scanned_urls)
      ? preview.scanned_urls.filter((url): url is string => typeof url === "string")
      : [],
    total_domains: run.total_domains + entriesToPersist.filter(({ entry, needsDomainExtraction }) =>
      needsDomainExtraction && entry.domain !== null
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
  const { data: savedRun, error: progressError } = await supabase.from("domain_parsing_runs")
    .update(runUpdate).eq("id", run.id).eq("status", "running").select("id").maybeSingle();
  if (progressError) throw progressError;
  if (!savedRun) return;
  if (nextOffset < entries.length) return;

  const { error: deletePreviewError } = await supabase.from("domain_parse_previews")
    .delete().eq("id", run.preview_id).eq("user_id", run.user_id);
  if (deletePreviewError) console.error("Could not remove completed directory preview:", deletePreviewError.message);
}

async function processDirectoryParseRunJob(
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
  supabaseUrl: string,
  dispatcherSecret: string,
): Promise<void> {
  try {
    await processDirectoryParseRun(supabase, run);
  } catch (error) {
    const message = sanitizeDiagnosticText(error instanceof Error ? error.message : "Directory extraction failed.");
    console.error("Directory extraction batch failed:", JSON.stringify({
      run_id: run.id,
      retryable: false,
      reason: message,
    }));
    const { error: updateError } = await supabase.from("domain_parsing_runs").update({
      status: "failed",
      error: message.slice(0, 1000),
      current_item: null,
      completed_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      locked_until: null,
    }).eq("id", run.id).eq("status", "running");
    if (updateError) console.error("Could not mark directory run failed:", updateError.message);
    await kickDirectoryParseWorker(supabaseUrl, dispatcherSecret);
    return;
  }
  await kickDirectoryParseWorker(supabaseUrl, dispatcherSecret);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  const requestId = crypto.randomUUID();
  let actionForLog = "unknown";
  let targetForLog = "unknown";
  const jsonResponse = (body: Record<string, unknown>, status = 200) =>
    new Response(JSON.stringify({ ...body, request_id: requestId }), {
      status,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json",
        "X-Request-ID": requestId,
        "Access-Control-Expose-Headers": "X-Request-ID",
      },
    });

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
    actionForLog = typeof body.action === "string" ? body.action : "unknown";

    if (body.action === "dispatch_due") {
      const dispatcherSecret = Deno.env.get("SCRAPE_DISPATCHER_SECRET");
      if (!dispatcherSecret || req.headers.get("x-domain-parse-dispatcher-secret") !== dispatcherSecret) {
        return jsonResponse({ error: "Dispatcher access is required." }, 401);
      }
      const { data: settings } = await supabase.from("system_settings")
        .select("maintenance_mode").eq("id", 1).maybeSingle();
      if (settings?.maintenance_mode) return jsonResponse({ success: true, paused: true });
      const { data: previewJobs, error: previewClaimError } = await supabase.rpc("claim_due_domain_parse_preview_job");
      if (previewClaimError) throw previewClaimError;
      const previewJob = (previewJobs as DomainPreviewJobRecord[] | null)?.[0];
      if (previewJob) {
        EdgeRuntime.waitUntil(processDirectoryPreviewJob(supabase, previewJob, supabaseUrl, dispatcherSecret));
      }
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
      if (!run) return jsonResponse({
        success: true,
        scheduled: Boolean(previewJob),
        preview_job_id: previewJob?.id ?? null,
        processed: 0,
      }, previewJob ? 202 : 200);
      EdgeRuntime.waitUntil(processDirectoryParseRunJob(supabase, run, supabaseUrl, dispatcherSecret));
      return jsonResponse({
        success: true,
        scheduled: true,
        preview_job_id: previewJob?.id ?? null,
        run_id: run.id,
      }, 202);
    }

    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return jsonResponse({ error: "Missing auth token" }, 401);
    const token = authHeader.replace(/^Bearer\s+/i, "");
    const { data: userData, error: userError } = await supabase.auth.getUser(token);
    if (userError || !userData.user) return jsonResponse({ error: "Invalid auth token" }, 401);
    const userId = userData.user.id;

    if (body.action === "preview_status") {
      const jobId = typeof body.job_id === "string" ? body.job_id : "";
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(jobId)) {
        return jsonResponse({ error: "The directory scan job ID is invalid.", code: "INVALID_PREVIEW_JOB_ID" }, 400);
      }
      const { data: job, error: jobError } = await supabase.from("domain_parse_preview_jobs")
        .select("id,status,page_count,entry_count,pending_count,result_preview_id,error,error_code,error_retryable,upstream_status,error_target")
        .eq("id", jobId)
        .eq("user_id", userId)
        .maybeSingle();
      if (jobError) throw jobError;
      if (!job) return jsonResponse({ error: "The directory scan job was not found.", code: "PREVIEW_JOB_NOT_FOUND" }, 404);
      if (job.status === "failed") {
        return jsonResponse({
          status: "failed",
          error: job.error ?? "The directory scan could not be completed.",
          code: job.error_code ?? "PREVIEW_SCAN_FAILED",
          retryable: job.error_retryable,
          upstream_status: job.upstream_status,
          target: job.error_target,
          request_id: job.id,
        });
      }
      if (job.status === "completed" && job.result_preview_id) {
        const { data: preview, error: previewError } = await supabase.from("domain_parse_previews")
          .select("id,source_url,source_type,intent")
          .eq("id", job.result_preview_id)
          .eq("user_id", userId)
          .maybeSingle();
        if (previewError || !preview) throw previewError ?? new Error("The completed directory preview is unavailable.");
        const { data: crawlJob, error: crawlJobError } = await supabase.from("domain_parse_preview_jobs")
          .select("crawl_state")
          .eq("id", jobId)
          .eq("user_id", userId)
          .maybeSingle();
        if (crawlJobError || !crawlJob) throw crawlJobError ?? new Error("The completed crawl details are unavailable.");
        const crawlState = isRecord(crawlJob.crawl_state) ? crawlJob.crawl_state : {};
        const warnings = Array.isArray(crawlState.warnings)
          ? crawlState.warnings.filter((warning): warning is string => typeof warning === "string")
          : [];
        return jsonResponse({
          status: "completed",
          preview: {
            preview_id: preview.id,
            directory_url: preview.source_url,
            source_type: preview.source_type,
            intent: preview.intent,
            total_listings: job.entry_count,
            pages_scanned: job.page_count,
            warnings,
          },
        });
      }
      return jsonResponse({
        status: job.status,
        pages_processed: job.page_count,
        pages_scanned: job.page_count,
        listings_found: job.entry_count,
        pages_pending: job.pending_count,
      });
    }

    if (body.action === "active_preview") {
      const { data: job, error: jobError } = await supabase.from("domain_parse_preview_jobs")
        .select("id,source_url,status,page_count,entry_count,pending_count")
        .eq("user_id", userId)
        .in("status", ["queued", "running", "paused"])
        .order("updated_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (jobError) throw jobError;
      return jsonResponse({
        job: job ? {
          job_id: job.id,
          source_url: job.source_url,
          status: job.status,
          pages_processed: job.page_count,
          listings_found: job.entry_count,
          pages_pending: job.pending_count,
        } : null,
      });
    }

    if (body.action === "pause_preview" || body.action === "resume_preview") {
      const jobId = typeof body.job_id === "string" ? body.job_id : "";
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(jobId)) {
        return jsonResponse({ error: "The directory scan job ID is invalid." }, 400);
      }
      const resuming = body.action === "resume_preview";
      const { data: updated, error: controlError } = await supabase.from("domain_parse_preview_jobs")
        .update({
          status: resuming ? "queued" : "paused",
          locked_until: null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", jobId)
        .eq("user_id", userId)
        .in("status", resuming ? ["paused"] : ["queued", "running"])
        .select("id")
        .maybeSingle();
      if (controlError) throw controlError;
      if (!updated) {
        const { data: existing, error: existingError } = await supabase.from("domain_parse_preview_jobs")
          .select("status").eq("id", jobId).eq("user_id", userId).maybeSingle();
        if (existingError) throw existingError;
        const alreadyInRequestedState = existing?.status === (resuming ? "queued" : "paused") ||
          existing?.status === "running";
        if (!alreadyInRequestedState) return jsonResponse({ error: "This directory scan can no longer be continued." }, 409);
      }
      if (resuming) {
        const dispatcherSecret = Deno.env.get("SCRAPE_DISPATCHER_SECRET");
        if (dispatcherSecret) EdgeRuntime.waitUntil(kickDirectoryParseWorker(supabaseUrl, dispatcherSecret));
      }
      return jsonResponse({ success: true });
    }

    if (body.action === "pause_run" || body.action === "resume_run") {
      const runId = typeof body.run_id === "string" ? body.run_id : "";
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(runId)) {
        return jsonResponse({ error: "The directory extraction ID is invalid." }, 400);
      }
      const resuming = body.action === "resume_run";
      const { data: updated, error: controlError } = await supabase.from("domain_parsing_runs")
        .update({
          status: resuming ? "queued" : "paused",
          locked_until: null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", runId)
        .eq("user_id", userId)
        .in("status", resuming ? ["paused"] : ["queued", "running"])
        .select("id")
        .maybeSingle();
      if (controlError) throw controlError;
      let resumedRun = updated;
      if (!resumedRun && resuming) {
        const staleBefore = new Date(Date.now() - 2 * 60 * 1000).toISOString();
        const { data: recoveredRun, error: recoveryError } = await supabase.from("domain_parsing_runs")
          .update({
            status: "queued",
            locked_until: null,
            updated_at: new Date().toISOString(),
          })
          .eq("id", runId)
          .eq("user_id", userId)
          .eq("status", "running")
          .lt("updated_at", staleBefore)
          .select("id")
          .maybeSingle();
        if (recoveryError) throw recoveryError;
        resumedRun = recoveredRun;
        if (resumedRun) {
          console.warn("Requeued stale directory extraction:", JSON.stringify({ run_id: runId }));
        }
      }
      if (!resumedRun) {
        const { data: existing, error: existingError } = await supabase.from("domain_parsing_runs")
          .select("status").eq("id", runId).eq("user_id", userId).maybeSingle();
        if (existingError) throw existingError;
        const alreadyInRequestedState = existing?.status === (resuming ? "queued" : "paused") ||
          existing?.status === "running";
        if (!alreadyInRequestedState) return jsonResponse({ error: "This directory extraction can no longer be continued." }, 409);
      }
      if (resuming) {
        const dispatcherSecret = Deno.env.get("SCRAPE_DISPATCHER_SECRET");
        if (dispatcherSecret) EdgeRuntime.waitUntil(kickDirectoryParseWorker(supabaseUrl, dispatcherSecret));
      }
      return jsonResponse({ success: true });
    }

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
    if (!source) return jsonResponse({ error: "Enter a public website domain or URL." }, 400);

    const normalizedInput = /^https?:\/\//i.test(source) ? source : `https://${source}`;
    let inputUrl: URL;
    try {
      inputUrl = new URL(normalizedInput);
    } catch {
      return jsonResponse({ error: "Enter a valid public website domain or URL." }, 400);
    }
    if (!isSafePublicWebUrl(inputUrl)) {
      return jsonResponse({ error: "Only public HTTP or HTTPS website domains are supported." }, 400);
    }
    targetForLog = safeDiagnosticUrl(inputUrl);
    const clientRequestId = typeof body.client_request_id === "string" ? body.client_request_id : "";
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(clientRequestId)) {
      return jsonResponse({ error: "A valid preview request ID is required.", code: "INVALID_PREVIEW_REQUEST_ID" }, 400);
    }
    const dispatcherSecret = Deno.env.get("SCRAPE_DISPATCHER_SECRET");
    if (!dispatcherSecret) {
      return jsonResponse({
        error: "The directory scan worker is not configured. Contact support to enable background scans.",
        code: "PREVIEW_WORKER_NOT_CONFIGURED",
        retryable: false,
      }, 503);
    }
    const { error: staleJobsError } = await supabase.from("domain_parse_preview_jobs")
      .delete()
      .eq("user_id", userId)
      .in("status", ["completed", "failed"])
      .lt("created_at", new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString());
    if (staleJobsError) throw staleJobsError;
    const responseForJob = (job: {
      id: string;
      status: string;
      page_count: number;
      entry_count: number;
      pending_count: number;
    }) => jsonResponse({
      job_id: job.id,
      status: job.status,
      pages_processed: job.page_count,
      listings_found: job.entry_count,
      pages_pending: job.pending_count,
    }, 202);
    const { data: existingJob, error: existingJobError } = await supabase.from("domain_parse_preview_jobs")
      .select("id,status,page_count,entry_count,pending_count")
      .eq("user_id", userId)
      .eq("client_request_id", clientRequestId)
      .maybeSingle();
    if (existingJobError) throw existingJobError;
    if (existingJob) {
      EdgeRuntime.waitUntil(kickDirectoryParseWorker(supabaseUrl, dispatcherSecret));
      return responseForJob(existingJob);
    }
    const crawlState = createPreviewCrawlState(inputUrl, intent);
    const { data: job, error: jobError } = await supabase.from("domain_parse_preview_jobs")
      .insert({
        user_id: userId,
        client_request_id: clientRequestId,
        source_url: normalizeCrawlUrl(inputUrl).toString(),
        requested_intent: intent,
        crawl_state: crawlState,
      })
      .select("id,status,page_count,entry_count,pending_count")
      .single();
    if (jobError?.code === "23505") {
      const { data: racedJob, error: racedJobError } = await supabase.from("domain_parse_preview_jobs")
        .select("id,status,page_count,entry_count,pending_count")
        .eq("user_id", userId)
        .eq("client_request_id", clientRequestId)
        .maybeSingle();
      if (racedJobError) throw racedJobError;
      if (racedJob) {
        EdgeRuntime.waitUntil(kickDirectoryParseWorker(supabaseUrl, dispatcherSecret));
        return responseForJob(racedJob);
      }
    }
    if (jobError || !job) throw jobError ?? new Error("Could not queue the directory scan.");
    EdgeRuntime.waitUntil(kickDirectoryParseWorker(supabaseUrl, dispatcherSecret));
    return responseForJob(job);
  } catch (err) {
    const error = err instanceof Error ? err : new Error("Unknown domain parsing error.");
    const isDomainError = err instanceof DomainParseError;
    const status = isDomainError ? err.status : 500;
    const message = sanitizeDiagnosticText(error.message) || "Domain parsing failed.";
    console.error("Domain parsing request failed:", JSON.stringify({
      request_id: requestId,
      action: actionForLog,
      target: targetForLog,
      status,
      code: isDomainError ? err.code : error.name || "INTERNAL_ERROR",
      retryable: isDomainError ? err.retryable : true,
      reason: message,
    }));
    return jsonResponse({
      error: message,
      code: isDomainError ? err.code : "INTERNAL_ERROR",
      upstream_status: isDomainError ? err.status : null,
      target: isDomainError ? err.target : targetForLog,
      retryable: isDomainError ? err.retryable : true,
    }, status);
  }
});
