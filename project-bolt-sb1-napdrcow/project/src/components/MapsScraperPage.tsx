import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronLeft, ChevronUp, ExternalLink, Globe, History, Loader2, MapPin, Search, X } from "lucide-react";
import { supabase } from "@/lib/supabase";
import { NetvantagePreloader } from "@/components/NetvantagePreloader";
import { useAuth } from "@/lib/auth";
import { scrapeDomains } from "@/lib/scrape";
import { HistoryView } from "@/components/HistoryView";
import type { CompanyRecord, ScrapeCampaignBatch } from "@/lib/types";

interface PlaceResult extends CompanyRecord {
  id: string;
  name: string;
  address: string;
  website: string | null;
  location?: { latitude: number; longitude: number };
}

interface SearchHistoryEntry {
  id: string;
  query: string;
}

const SEARCH_HISTORY_CACHE_VERSION = 1;

function searchHistoryStorageKey(userId: string): string {
  return `netvantage-maps-search-history-v${SEARCH_HISTORY_CACHE_VERSION}:${userId}`;
}

function getPlaceDomain(website: string | null): string | null {
  if (!website) return null;
  try {
    const url = new URL(website);
    if (!["http:", "https:"].includes(url.protocol)) return null;
    const domain = url.hostname.toLowerCase().replace(/^www\./, "");
    return domain.includes(".") ? domain : null;
  } catch {
    return null;
  }
}

function readSearchHistory(userId: string): { history: SearchHistoryEntry[]; error: string | null } {
  try {
    const stored = localStorage.getItem(searchHistoryStorageKey(userId));
    if (!stored) return { history: [], error: null };
    const parsed: unknown = JSON.parse(stored);
    if (!Array.isArray(parsed)) return { history: [], error: "Saved Maps search history was invalid and will be refreshed." };
    const history = parsed.filter((item): item is SearchHistoryEntry =>
      typeof item === "object" &&
      item !== null &&
      typeof (item as SearchHistoryEntry).id === "string" &&
      typeof (item as SearchHistoryEntry).query === "string"
    );
    if (history.length !== parsed.length) return { history: [], error: "Saved Maps search history was invalid and will be refreshed." };
    return { history, error: null };
  } catch (error) {
    return {
      history: [],
      error: error instanceof Error ? `Could not read saved Maps search history: ${error.message}` : "Could not read saved Maps search history.",
    };
  }
}

interface MapsScraperPageProps {
  onSendCampaign?: (batch: ScrapeCampaignBatch) => void;
  onSendDomainsToScraper?: (domains: string[]) => void;
}

export function MapsScraperPage({ onSendCampaign, onSendDomainsToScraper }: MapsScraperPageProps) {
  const { user, session } = useAuth();
  const [query, setQuery] = useState("");
  const [resultsQuery, setResultsQuery] = useState("");
  const [places, setPlaces] = useState<PlaceResult[]>([]);
  const [selectedPlace, setSelectedPlace] = useState<PlaceResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [scraping, setScraping] = useState<string | null>(null);
  const [bulkScraping, setBulkScraping] = useState(false);
  const [showAllPlaces, setShowAllPlaces] = useState(false);
  const [error, setError] = useState("");
  const [scrapeMessage, setScrapeMessage] = useState("");
  const cachedSearchHistory = useMemo(
    () => user?.id ? readSearchHistory(user.id) : { history: [], error: null },
    [user?.id],
  );
  const [history, setHistory] = useState<SearchHistoryEntry[]>(cachedSearchHistory.history);
  const [historyOwnerId, setHistoryOwnerId] = useState(user?.id ?? null);
  const visibleHistory = historyOwnerId === (user?.id ?? null) ? history : cachedSearchHistory.history;
  const matchingHistory = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    return visibleHistory
      .map((item, index) => {
        const normalizedItem = item.query.toLowerCase();
        const score = !normalizedQuery || normalizedItem === normalizedQuery
          ? 0
          : normalizedItem.startsWith(normalizedQuery) ? 1
            : normalizedItem.includes(normalizedQuery) ? 2 : 3;
        return { item, index, score };
      })
      .filter(({ score }) => !normalizedQuery || score < 3)
      .sort((left, right) => left.score - right.score || left.index - right.index)
      .map(({ item }) => item);
  }, [query, visibleHistory]);
  const [historyError, setHistoryError] = useState("");
  const [scrapeHistoryOpen, setScrapeHistoryOpen] = useState(false);
  const [searchHistoryOpen, setSearchHistoryOpen] = useState(false);
  const [resultsOpen, setResultsOpen] = useState(true);
  const [panelOpen, setPanelOpen] = useState(false);
  const scrapeHistorySectionRef = useRef<HTMLElement>(null);
  const embedKey = import.meta.env.VITE_GOOGLE_MAPS_EMBED_KEY as string | undefined;

  const loadHistory = useCallback(async () => {
    if (!user?.id) return;
    const { data, error: loadError } = await supabase.from("discovery_searches").select("id,query")
      .eq("user_id", user.id)
      .eq("provider", "places")
      .order("created_at", { ascending: false })
      .limit(6);
    if (loadError) {
      setHistoryError(`Could not load Maps search history: ${loadError.message}`);
      return;
    }
    const nextHistory = (data ?? []) as SearchHistoryEntry[];
    setHistory(nextHistory);
    setHistoryOwnerId(user.id);
    setHistoryError("");
    try {
      localStorage.setItem(searchHistoryStorageKey(user.id), JSON.stringify(nextHistory));
    } catch (cacheError) {
      setHistoryError(cacheError instanceof Error
        ? `Search history loaded, but could not be cached for immediate display: ${cacheError.message}`
        : "Search history loaded, but could not be cached for immediate display.");
    }
  }, [user?.id]);

  useEffect(() => {
    if (!user?.id) {
      setHistory([]);
      setHistoryOwnerId(null);
      return;
    }
    setHistory(cachedSearchHistory.history);
    setHistoryOwnerId(user.id);
    setHistoryError(cachedSearchHistory.error ?? "");
    void loadHistory();
  }, [cachedSearchHistory, loadHistory, user?.id]);

  useEffect(() => {
    if (scrapeHistoryOpen) {
      scrapeHistorySectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [scrapeHistoryOpen]);

  const search = async (value = query) => {
    const normalized = value.trim();
    if (!normalized) return;
    setSearchHistoryOpen(false);
    setPanelOpen(true);
    setResultsOpen(true);
    setResultsQuery(normalized);
    setLoading(true);
    setError("");
    setScrapeMessage("");
    setPlaces([]);
    setShowAllPlaces(false);
    const { data, error: invokeError } = await supabase.functions.invoke("discovery-search", {
      body: { provider: "places", query: normalized },
    });
    setLoading(false);
    if (invokeError || data?.error) {
      setError(data?.error ?? invokeError?.message ?? "Maps search is unavailable.");
      return;
    }
    const found = (data?.results ?? []) as PlaceResult[];
    setPlaces(found);
    setSelectedPlace(found[0] ?? null);
    if (user) {
      const nextHistory = [
        { id: `local:${Date.now()}`, query: normalized },
        ...visibleHistory.filter((item) => item.query.toLowerCase() !== normalized.toLowerCase()),
      ].slice(0, 6);
      setHistory(nextHistory);
      setHistoryOwnerId(user.id);
      try {
        localStorage.setItem(searchHistoryStorageKey(user.id), JSON.stringify(nextHistory));
      } catch (cacheError) {
        setHistoryError(cacheError instanceof Error
          ? `Search completed, but could not cache this query: ${cacheError.message}`
          : "Search completed, but could not cache this query.");
      }
      const { error: saveError } = await supabase.from("discovery_searches")
        .insert({ user_id: user.id, provider: "places", query: normalized, result_count: found.length });
      if (saveError) setHistoryError(`Search completed, but could not save this query: ${saveError.message}`);
      else await loadHistory();
    }
  };

  const scrapePlace = async (place: PlaceResult) => {
    const domain = getPlaceDomain(place.website);
    if (!session || !domain) return;
    setScraping(place.id);
    setScrapeMessage("");
    try {
      const queued = await scrapeDomains([domain], session.access_token, {
        sourceType: "maps",
        sourceQuery: resultsQuery,
        batchLabel: `${resultsQuery}: ${place.name}`,
      });
      window.dispatchEvent(new Event("credits-updated"));
      setScrapeMessage(`${place.name}: ${queued.total_domains} domain${queued.total_domains === 1 ? "" : "s"} queued on the server. Progress and results will appear in Maps scrape history.`);
      setScrapeHistoryOpen(true);
      setPanelOpen(true);
    } catch (scrapeError) {
      setScrapeMessage(scrapeError instanceof Error ? scrapeError.message : "Could not scrape this website.");
    }
    setScraping(null);
  };

  const scrapeAllPlaces = async () => {
    if (!session || bulkScraping || places.length === 0) return;
    const businessesWithDomains = places.flatMap((place) => {
      const domain = getPlaceDomain(place.website);
      return domain ? [domain] : [];
    });
    const noOfficialDomainCount = places.length - businessesWithDomains.length;
    if (businessesWithDomains.length === 0) {
      setScrapeMessage(`No websites were listed for these ${places.length} businesses.`);
      return;
    }

    const uniqueDomainCount = new Set(businessesWithDomains).size;
    const batchLabel = `maps-bulk:v1:${places.length}:${noOfficialDomainCount}:${businessesWithDomains.length}:${uniqueDomainCount}|${resultsQuery.slice(0, 55)}`;
    setBulkScraping(true);
    setScrapeMessage("");
    try {
      const queued = await scrapeDomains(businessesWithDomains, session.access_token, {
        sourceType: "maps",
        sourceQuery: resultsQuery,
        batchLabel,
      });
      window.dispatchEvent(new Event("credits-updated"));
      setScrapeMessage(
        `Queued ${queued.valid_domains} website${queued.valid_domains === 1 ? "" : "s"} from ${places.length} businesses. ${noOfficialDomainCount} had no official website listed; progress and results are in Maps Scrape History.`,
      );
      setScrapeHistoryOpen(true);
      setPanelOpen(true);
    } catch (scrapeError) {
      setScrapeMessage(scrapeError instanceof Error ? scrapeError.message : "Could not queue these websites for scraping.");
    } finally {
      setBulkScraping(false);
    }
  };

  const reopenScrapedArea = (areaQuery: string) => {
    setQuery(areaQuery);
    setSelectedPlace(null);
    setPanelOpen(true);
    window.scrollTo({ top: 0, behavior: "smooth" });
    void search(areaQuery);
  };

  const mapQuery = selectedPlace?.location
    ? `${selectedPlace.location.latitude},${selectedPlace.location.longitude}`
    : resultsQuery || query || "World";
  const isWorldView = mapQuery === "World";
  const mapSrc = embedKey
    ? isWorldView
      ? `https://www.google.com/maps/embed/v1/view?key=${encodeURIComponent(embedKey)}&center=20,0&zoom=2&maptype=roadmap`
      : `https://www.google.com/maps/embed/v1/search?key=${encodeURIComponent(embedKey)}&q=${encodeURIComponent(mapQuery)}`
    : isWorldView
      ? "https://maps.google.com/maps?q=World&z=2&output=embed"
      : `https://maps.google.com/maps?q=${encodeURIComponent(mapQuery)}&z=12&output=embed`;
  const displayedPlaces = showAllPlaces ? places : places.slice(0, 5);
  const hasSearchState = Boolean(resultsQuery || loading || error || scrapeMessage || scraping || bulkScraping);

  return (
    <div className="maps-scraper-page w-full">
      <div className="relative isolate h-[calc(100vh-4rem)] min-h-[360px] w-full overflow-hidden bg-neutral-100" style={{ height: "calc(100dvh - 4rem)" }}>
      <iframe
        title={isWorldView ? "World map" : "Google Maps search results"}
        src={mapSrc}
        className="absolute inset-0 h-full w-full border-0"
        loading="lazy"
        referrerPolicy="no-referrer-when-downgrade"
      />

      <div className="absolute left-3 right-3 top-3 z-30 flex gap-2 sm:left-4 sm:right-4 lg:right-auto lg:w-[min(42rem,calc(100vw-2rem))]">
        <div
          className="relative min-w-0 flex-1"
          onBlur={(event) => {
            if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
            setSearchHistoryOpen(false);
          }}
        >
          <form
            onSubmit={(event) => { event.preventDefault(); void search(); }}
            role="search"
            aria-label="Search places on the map"
            className="flex min-w-0 items-center gap-1 rounded-xl border border-neutral-200 bg-white px-2 py-1.5 text-neutral-800 shadow-lg ring-1 ring-black/5 transition focus-within:ring-2 focus-within:ring-primary-500"
          >
            <MapPin size={19} aria-hidden="true" className="ml-1 shrink-0 text-neutral-500" />
            <input
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                if (visibleHistory.length > 0) setSearchHistoryOpen(true);
              }}
              onFocus={() => {
                if (visibleHistory.length > 0) setSearchHistoryOpen(true);
              }}
              onClick={() => {
                if (visibleHistory.length > 0) setSearchHistoryOpen(true);
              }}
              maxLength={200}
              placeholder="Business type and location, e.g. bookstores in Lagos"
              aria-label="Business type and location"
              aria-autocomplete="list"
              aria-expanded={searchHistoryOpen && visibleHistory.length > 0}
              aria-controls="maps-search-history"
              className="min-w-0 flex-1 bg-transparent px-2 py-2 text-sm text-neutral-900 outline-none placeholder:text-neutral-500"
            />
            {query && <button type="button" onClick={() => setQuery("")} aria-label="Clear search" title="Clear search" className="rounded-full p-2 text-neutral-500 hover:bg-neutral-100 hover:text-neutral-900"><X size={16} /></button>}
            <button
              type="submit"
              disabled={loading || !query.trim()}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-primary-600 px-3 py-2.5 text-sm font-medium text-white transition-colors hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-60 sm:px-4"
            >
              {loading ? <Loader2 className="animate-spin" size={16} /> : <Search size={16} />}
              <span className="hidden min-[380px]:inline">Search</span>
            </button>
          </form>
          {searchHistoryOpen && visibleHistory.length > 0 && (
            <div id="maps-search-history" role="listbox" aria-label="Recent Maps searches" className="absolute left-0 right-0 top-full z-50 mt-2 max-h-72 overflow-y-auto rounded-xl border border-neutral-200 bg-white py-1 text-neutral-900 shadow-xl">
              {matchingHistory.length > 0
                ? matchingHistory.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected="false"
                    onClick={() => {
                      setQuery(item.query);
                      setSearchHistoryOpen(false);
                      void search(item.query);
                    }}
                    className="flex w-full items-center gap-3 px-4 py-2.5 text-left text-sm hover:bg-neutral-50"
                  >
                    <Search size={15} aria-hidden="true" className="shrink-0 text-neutral-400" />
                    <span className="min-w-0 flex-1 truncate">{item.query}</span>
                  </button>
                ))
                : <p className="px-4 py-3 text-sm text-neutral-500">No matching recent searches.</p>}
            </div>
          )}
        </div>
        {hasSearchState && (
          <button
            type="button"
            onClick={() => setPanelOpen((open) => !open)}
            aria-label={panelOpen ? "Collapse map results panel" : "Expand map results panel"}
            aria-expanded={panelOpen}
            title={panelOpen ? "Collapse results panel" : "Expand results panel"}
            className="hidden shrink-0 items-center justify-center rounded-xl border border-neutral-200 bg-white p-3 text-neutral-700 shadow-lg hover:bg-neutral-50 lg:flex"
          >
            {panelOpen ? <ChevronLeft size={18} /> : <ChevronDown size={18} />}
          </button>
        )}
      </div>

      {hasSearchState && <aside
        aria-label="Map search results"
        className={`absolute z-20 flex flex-col overflow-hidden border border-neutral-200 bg-white shadow-xl backdrop-blur-md transition-[height,transform] duration-200 ${
          panelOpen
            ? "inset-x-0 bottom-0 h-[min(65dvh,580px)] rounded-t-2xl lg:top-20 lg:bottom-4 lg:left-4 lg:right-auto lg:h-auto lg:w-[390px] lg:rounded-2xl"
            : "inset-x-0 bottom-0 h-14 rounded-t-2xl lg:bottom-auto lg:left-4 lg:right-auto lg:top-20 lg:h-14 lg:w-[390px] lg:rounded-xl"
        }`}
      >
        <header className="flex min-h-14 shrink-0 items-center justify-between gap-3 border-b border-neutral-200 px-4">
          <div className="min-w-0">
            <h1 className="truncate text-sm font-semibold text-neutral-900">{loading ? "Searching places" : "Map results"}</h1>
            <p className="truncate text-xs text-neutral-500">
              {places.length ? `${places.length} places found` : error ? "Search unavailable" : "No places found"}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setPanelOpen((open) => !open)}
            aria-label={panelOpen ? "Collapse results and history" : "Expand results and history"}
            aria-expanded={panelOpen}
            className="shrink-0 rounded-lg p-2 text-neutral-600 hover:bg-neutral-100 lg:hidden"
          >
            {panelOpen ? <ChevronDown size={18} /> : <ChevronUp size={18} />}
          </button>
          <button
            type="button"
            onClick={() => setPanelOpen((open) => !open)}
            aria-label={panelOpen ? "Collapse results and history" : "Expand results and history"}
            aria-expanded={panelOpen}
            className="hidden shrink-0 rounded-lg p-2 text-neutral-600 hover:bg-neutral-100 lg:block"
          >
            {panelOpen ? <ChevronLeft size={18} /> : <ChevronDown size={18} />}
          </button>
        </header>

        {panelOpen && <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
          {(error || historyError || scrapeMessage || scraping) && <div className="space-y-2">
            {error && <div role="alert" className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950">
              <p className="font-semibold">Maps search is unavailable</p>
              <p className="mt-1">{error}</p>
              <p className="mt-2 text-[11px]">Configure GOOGLE_MAPS_API_KEY as a Supabase function secret and deploy the discovery-search function.</p>
            </div>}
            {historyError && <p role="alert" className="rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-xs text-amber-900">{historyError}</p>}
            {scrapeMessage && <p role="status" className="rounded-lg border border-neutral-200 bg-neutral-50 p-2.5 text-xs text-neutral-700">{scrapeMessage}</p>}
            {(scraping || bulkScraping) && <p role="status" aria-live="polite" className="flex items-center gap-2 rounded-lg border border-primary-200 bg-primary-50/70 p-2.5 text-xs text-primary-800">
              <Loader2 size={14} className="shrink-0 animate-spin" />{bulkScraping ? `Queueing domain scraping for ${places.length} businesses` : `Starting email scraping for ${places.find((place) => place.id === scraping)?.domain}`}
            </p>}
          </div>}

          <section className="overflow-hidden rounded-xl border border-neutral-200">
            <button type="button" onClick={() => setResultsOpen((open) => !open)} aria-expanded={resultsOpen} className="flex w-full items-center justify-between gap-2 bg-neutral-50 px-3 py-3 text-left">
              <span className="text-sm font-semibold text-neutral-900">Search results <span className="ml-1 text-xs font-normal text-neutral-500">{places.length}</span></span>
              {resultsOpen ? <ChevronDown size={16} /> : <ChevronUp size={16} />}
            </button>
            {resultsOpen && <>
              {!loading && places.length > 0 && <div className="flex flex-wrap items-center justify-between gap-2 border-b border-neutral-100 bg-white p-3">
                <p className="text-xs font-medium text-neutral-600">{places.length} places detected</p>
                <div className="flex flex-wrap items-center gap-2">
                  {places.length > 5 && <button
                    type="button"
                    onClick={() => setShowAllPlaces((show) => !show)}
                    aria-expanded={showAllPlaces}
                    className="min-h-8 rounded-lg border border-neutral-200 px-2.5 text-xs font-semibold text-neutral-700 hover:bg-neutral-50"
                  >
                    {showAllPlaces ? "Show fewer" : `Show all (${places.length} places)`}
                  </button>}
                  <button
                    type="button"
                    onClick={() => void scrapeAllPlaces()}
                    disabled={bulkScraping || !session}
                    className="inline-flex min-h-8 items-center gap-1.5 rounded-lg bg-primary-600 px-2.5 text-xs font-semibold text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {bulkScraping ? <Loader2 size={13} className="animate-spin" /> : <Globe size={13} />}
                    Scrape all list
                  </button>
                </div>
              </div>}
              <div className="divide-y divide-neutral-100">
              {loading && <NetvantagePreloader statusText="Searching Maps for matching places..." />}
              {!loading && displayedPlaces.map((place) => <article key={place.id} className={`p-3 transition-colors ${selectedPlace?.id === place.id ? "bg-primary-50/60" : "bg-white"}`}>
                <button type="button" onClick={() => setSelectedPlace(place)} className="w-full text-left">
                  <span className="block truncate text-sm font-semibold text-neutral-900">{place.business_name || place.name}</span>
                  <span className="mt-0.5 block truncate text-xs text-neutral-600">{place.address}</span>
                  <span className="mt-1 block truncate text-xs text-neutral-500">{place.domain || place.category || "Website not listed"}</span>
                  {place.service_summary && <span className="mt-2 line-clamp-2 block text-xs text-neutral-600">{place.service_summary}</span>}
                </button>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  {place.website
                    ? <>
                      <a href={place.website} target="_blank" rel="noreferrer" className="inline-flex min-h-8 items-center gap-1 rounded-lg border border-neutral-200 px-2.5 text-xs font-medium text-neutral-700 hover:bg-neutral-50">Website <ExternalLink size={12} /></a>
                      <button type="button" onClick={() => void scrapePlace(place)} disabled={scraping === place.id} className="inline-flex min-h-8 items-center gap-1 rounded-lg bg-primary-600 px-2.5 text-xs font-medium text-white hover:bg-primary-700 disabled:opacity-60">
                        {scraping === place.id ? <Loader2 size={12} className="animate-spin" /> : <Globe size={12} />}Scrape website
                      </button>
                    </>
                    : <span className="text-xs text-neutral-500">No website listed</span>}
                  {place.location && <a href={`https://www.google.com/maps/search/?api=1&query=${place.location.latitude},${place.location.longitude}`} target="_blank" rel="noreferrer" className="inline-flex min-h-8 items-center gap-1 rounded-lg px-2 text-xs font-medium text-primary-700 hover:bg-primary-50">Open in Maps <ExternalLink size={12} /></a>}
                </div>
              </article>)}
              {!loading && places.length === 0 && <p className="p-4 text-xs text-neutral-500">Search a business type and area to see places here.</p>}
              </div>
            </>}
          </section>
        </div>}
      </aside>
      }
      </div>

      <section ref={scrapeHistorySectionRef} aria-labelledby="maps-scrape-history-title" className="scroll-mt-20 border-t border-neutral-200 bg-neutral-50 px-4 py-4 sm:px-6 lg:px-8">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 id="maps-scrape-history-title" className="text-base font-semibold text-neutral-900">Map Scraping History</h2>
            <p className="mt-1 text-sm text-neutral-500">Queued runs, progress, results, and activity logs.</p>
          </div>
          <button
            type="button"
            onClick={() => setScrapeHistoryOpen((open) => !open)}
            aria-expanded={scrapeHistoryOpen}
            aria-controls="maps-scrape-history-content"
            className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-neutral-300 bg-white px-4 py-2.5 text-sm font-semibold text-neutral-800 shadow-sm transition hover:border-primary-300 hover:bg-primary-50"
          >
            <History size={17} />
            <span>{scrapeHistoryOpen ? "Hide Map Scraping History" : "Map Scraping History"}</span>
            {scrapeHistoryOpen ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
          </button>
        </div>
        <div id="maps-scrape-history-content" className={`mt-5 ${scrapeHistoryOpen ? "" : "hidden"}`}>
          <HistoryView
            sourceType="maps"
            compact
            onSendCampaign={onSendCampaign}
            onOpenMapQuery={reopenScrapedArea}
            onSendDomainsToScraper={onSendDomainsToScraper}
          />
        </div>
      </section>
    </div>
  );
}