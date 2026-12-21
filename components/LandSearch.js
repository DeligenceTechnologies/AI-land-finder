import { useEffect, useMemo, useRef, useState } from "react";
import { LAND_TYPES, parcelLinks } from "@/lib/landSearch";
import { EmptyState, Icon, Spinner } from "@/components/ui";
import { CHANNELS, listedOn, mergeListings } from "@/lib/listingMerge";
import { ResultCard, SkeletonCard, clampScore } from "@/components/SiteCard";
import { parseAcres, parseMinAcres, roundAcres, withMinAcres } from "@/lib/landSize";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Apify runs are capped at 150 s on their side; stop waiting a little after.
const SCRAPER_WAIT_MS = 180000;
const CHECK_EVERY_MS = 5000;
// Listings scored per AI request; batches run at the same time.
const SCORE_BATCH = 10;
const failure = (e) => (e instanceof TypeError ? "The connection dropped" : e.message || "Search failed");
// A finished search is saved in the browser and reused for the same place and
// land types (listings) or the same criteria (scores) for 30 minutes, because
// the listing sites answer differently on every search.
const REUSE_MS = 30 * 60 * 1000;
const STORE_PREFIX = "landfinder:";
const storeKey = (...parts) => STORE_PREFIX + parts.map((p) => String(p ?? "").trim().toLowerCase()).join("|");

function readSaved(key) {
  try {
    const saved = JSON.parse(localStorage.getItem(key));
    if (saved && Date.now() - saved.at < REUSE_MS) return saved;
  } catch {
    // Unreadable or unavailable storage: search as normal.
  }
  return null;
}

function save(key, value) {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k?.startsWith(STORE_PREFIX) && k !== key && !readSaved(k)) localStorage.removeItem(k);
    }
    localStorage.setItem(key, JSON.stringify({ at: Date.now(), value }));
  } catch {
    // Storage full or blocked: the search still works, it just is not reused.
  }
}

// "v3": scores saved before the score breakdown (notes, caps) are not reused.
const scoresKey = (c) => storeKey("scores-v3", c.place, c.purpose, c.preferences);
// Only the best sites are shown; the rest are counted.
const SHOW_TOP = 10;

// Rows can share a site, link and title (search-page rows that differ only in
// price), so the id adds price and size, then a counter for exact repeats.
function withIds(rows) {
  const seen = new Map();
  return rows.map((l) => {
    const base = [l.channel, l.url, l.title, l.price, l.size].join("|");
    const n = (seen.get(base) || 0) + 1;
    seen.set(base, n);
    return { ...l, id: n > 1 ? `${base}#${n}` : base };
  });
}

// Example searches that match well: specific uses with numeric, checkable
// criteria (size range, zoning, road type).
const EXAMPLES = [
  {
    label: "Drive-thru restaurant",
    purpose: "a drive-thru fast food restaurant",
    preferences: "1 to 3 acres, commercial zoning, frontage on a busy main road or highway, corner or easy turn-in access",
    types: ["vacant", "commercial"],
  },
  {
    label: "Gas station",
    purpose: "a gas station with a convenience store",
    preferences: "1 to 3 acres, commercial zoning, corner lot at a major intersection or near an interstate exit, high traffic",
    types: ["vacant", "commercial"],
  },
  {
    label: "Warehouse",
    purpose: "a warehouse and distribution center",
    preferences: "5+ acres, industrial zoning, flat land, close to interstate access for trucks",
    types: ["vacant", "industrial"],
  },
  {
    label: "Self-storage",
    purpose: "a self-storage facility",
    preferences: "2 to 6 acres, commercial or industrial zoning, visible from a main road, near residential neighborhoods",
    types: ["vacant", "commercial", "industrial"],
  },
  {
    label: "Retail strip",
    purpose: "a small retail strip center",
    preferences: "2 to 5 acres, commercial zoning, frontage on a main road with high traffic, near homes",
    types: ["vacant", "commercial"],
  },
];

const INPUT_CLASS =
  "w-full rounded-lg border border-line bg-surface px-3.5 py-2.5 text-[15px] text-ink placeholder:text-ink-faint outline-none transition focus:border-primary focus:ring-4 focus:ring-primary/20";

// One search: land for sale in a place (from listing sites), each listing
// scored by AI against the intended use and site criteria, plus land of the
// chosen types mapped in OpenStreetMap (which may not be for sale).
export default function LandSearch() {
  const [purpose, setPurpose] = useState("");
  const [preferences, setPreferences] = useState("");
  const [criteria, setCriteria] = useState(null);
  const [scores, setScores] = useState({});
  const [scoreError, setScoreError] = useState("");
  const [tokens, setTokens] = useState(0);
  const scoreRun = useRef(0);
  const scoringIds = useRef(new Set());
  const [query, setQuery] = useState("");
  const [suggestions, setSuggestions] = useState([]);
  const [searching, setSearching] = useState(false);
  const [locError, setLocError] = useState("");
  const [location, setLocation] = useState(null);
  const [types, setTypes] = useState(["vacant", "commercial", "industrial"]);
  const [lands, setLands] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [minAcres, setMinAcres] = useState("");
  const [listings, setListings] = useState(null);
  const [listingsLoading, setListingsLoading] = useState(false);
  const [listingsError, setListingsError] = useState("");
  const [channel, setChannel] = useState("all");
  const [view, setView] = useState("sale");
  const [searchedPlace, setSearchedPlace] = useState("");
  const [mappedSearch, setMappedSearch] = useState(null);
  const [listingsSearch, setListingsSearch] = useState(null);
  const timer = useRef(null);
  const listingsRun = useRef(0);

  useEffect(() => {
    clearTimeout(timer.current);
    if (location && query === location.name) return;
    if (query.trim().length < 2) {
      setSuggestions([]);
      return;
    }
    // Debounce: Nominatim allows about one request per second.
    timer.current = setTimeout(async () => {
      setSearching(true);
      setLocError("");
      try {
        const res = await fetch(`/api/lands/locations?q=${encodeURIComponent(query)}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error);
        setSuggestions(data.locations);
      } catch (e) {
        setLocError(e.message || "Location search failed");
      } finally {
        setSearching(false);
      }
    }, 600);
    return () => clearTimeout(timer.current);
  }, [query, location]);

  function pick(loc) {
    setLocation(loc);
    setQuery(loc.name);
    setSuggestions([]);
    setLocError("");
  }

  const toggleType = (t) => setTypes((cur) => (cur.includes(t) ? cur.filter((x) => x !== t) : [...cur, t]));

  async function findLands(e) {
    e?.preventDefault();
    if (!canSearch) return;
    startSearch(location, types, preferences);
  }

  // A one-click change from the "why nothing fits" banner: update the form to
  // match, then search again.
  function refine({ loc = listingsSearch.loc, landTypes = listingsSearch.landTypes, prefs = criteria.preferences }) {
    setLocation(loc);
    setQuery(loc.name);
    setSuggestions([]);
    setTypes(landTypes);
    setPreferences(prefs);
    startSearch(loc, landTypes, prefs);
  }

  function startSearch(location, types, preferences) {
    const place = location.name.split(",")[0];
    setSearchedPlace(place);
    setView("sale");
    // A new search: forget earlier scores, even for the same listings.
    scoreRun.current += 1;
    scoringIds.current = new Set();
    const next = { purpose: purpose.trim(), preferences: preferences.trim(), place: location.name };
    // Same criteria within 30 minutes: start from the scores given last time.
    setScores(readSaved(scoresKey(next))?.value || {});
    setScoreError("");
    setTokens(0);
    setCriteria(next);
    loadListings(location, types);
    // Other matching land (OpenStreetMap) is turned off for now.
    // loadMapped({ ...location, types });
  }

  // Scores every listing not yet scored, once the site searches are done (and
  // again for rows a scraper adds later).
  useEffect(() => {
    if (!criteria || listingsLoading || !listings?.listings?.length) return;
    const run = scoreRun.current;
    const todo = withIds(listings.listings).filter((l) => !(l.id in scores) && !scoringIds.current.has(l.id));
    if (!todo.length) return;
    todo.forEach((l) => scoringIds.current.add(l.id));

    for (let i = 0; i < todo.length; i += SCORE_BATCH) {
      const batch = todo.slice(i, i + SCORE_BATCH);
      fetch("/api/lands/rank", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Short ids: the model copies "1".."10" back reliably, long URLs not.
        body: JSON.stringify({ ...criteria, listings: batch.map((l, n) => ({ ...l, id: String(n + 1) })) }),
      })
        .then(async (res) => {
          const data = await res.json().catch(() => ({ error: `The server returned an error (${res.status})` }));
          if (!res.ok || data.error) throw new Error(data.error || "AI scoring failed");
          return data;
        })
        .then((data) => {
          if (run !== scoreRun.current) return;
          const got = Object.fromEntries(data.scores.map((s) => [s.id, s]));
          setScores((cur) => ({ ...cur, ...Object.fromEntries(batch.map((l, n) => {
            const g = got[String(n + 1)];
            return [l.id, g ? { score: g.score, whyItMayFit: g.whyItMayFit, pros: g.pros, concerns: g.concerns, checks: g.checks, notes: g.notes, capped: g.capped } : { failed: true }];
          })) }));
          setTokens((t) => t + (data.tokenUsage?.totalTokens || 0));
        })
        .catch((err) => {
          if (run !== scoreRun.current) return;
          setScoreError(failure(err));
          setScores((cur) => ({ ...cur, ...Object.fromEntries(batch.map((l) => [l.id, { failed: true }])) }));
        });
    }
  }, [criteria, listings, listingsLoading, scores]);

  // Keep the scores given so far, so a repeat search shows the same ones.
  useEffect(() => {
    if (!criteria) return;
    const good = Object.fromEntries(Object.entries(scores).filter(([, s]) => !s.failed));
    if (Object.keys(good).length) save(scoresKey(criteria), good);
  }, [criteria, scores]);

  // The map search alone, so it can be retried without redoing the listings.
  async function loadMapped(search) {
    setMappedSearch(search);
    setLoading(true);
    setError("");
    setLands(null);
    try {
      const res = await fetch("/api/lands/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(search),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setLands(data.lands);
    } catch (e) {
      setError(e.message || "Land search failed");
    } finally {
      setLoading(false);
    }
  }

  // Vercel stops a request after about a minute and the whole search takes
  // longer, so it runs as short requests. Every listing site is searched at
  // once (5-10 s each) and rows show as each answers. Apify scrapers run beside
  // them (often 1-2 min); when one finishes with rows, they replace the search
  // rows for its sites, but the search does not wait for them.
  async function loadListings(loc = location, landTypes = types, { fresh = false } = {}) {
    const run = ++listingsRun.current;
    const live = () => run === listingsRun.current;
    setListingsSearch({ loc, landTypes });
    setListingsError("");
    setListings(null);
    setChannel("all");

    const base = {
      place: loc.city || loc.county || loc.name.split(",")[0],
      state: loc.stateCode || loc.state || "",
      types: landTypes,
    };
    const savedKey = storeKey("listings", base.place, base.state, [...landTypes].sort().join(","));
    const saved = !fresh && readSaved(savedKey);
    if (saved) {
      setListings({ ...saved.value, pending: [], scraping: [], savedAt: saved.at });
      setListingsLoading(false);
      return;
    }
    setListingsLoading(true);
    const post = async (body) => {
      const res = await fetch("/api/lands/listings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...base, ...body }),
      });
      const data = await res.json().catch(() => ({ error: `The server returned an error (${res.status})` }));
      if (!res.ok || data.error) throw new Error(data.error || "Listing search failed");
      return data;
    };

    const results = new Map();
    const pending = new Set(CHANNELS.map((c) => c.name));
    const scraping = new Set();
    let aiError = null;
    const snapshot = () => {
      const entries = [...results.values()];
      const merged = mergeListings(entries);
      return {
        listings: merged,
        // Counted after merging, so a site on two portals counts once per portal.
        channels: entries.map((e) => ({ channel: e.channel, count: merged.filter((l) => listedOn(l, e.channel)).length, error: e.error })),
        aiError,
      };
    };
    const publish = () => {
      if (!live()) return;
      setListings({ ...snapshot(), pending: [...pending], scraping: [...scraping] });
    };
    const settle = (entry) => {
      pending.delete(entry.channel);
      if (entry.aiError) aiError = entry.aiError;
      // Scraped rows are more complete; keep them over search rows.
      if (!results.get(entry.channel)?.scraped || entry.scraped) results.set(entry.channel, entry);
      publish();
    };
    const searchSite = (channel) =>
      post({ action: "site", channel })
        .catch((e) => ({ channel, listings: [], error: failure(e) }))
        .then(settle);

    // Waits for one scraper run and swaps in its rows for each site it found any on.
    const watch = async (scraperRun) => {
      scraperRun.channels.forEach((c) => scraping.add(c));
      publish();
      const giveUp = Date.now() + SCRAPER_WAIT_MS;
      let misses = 0;
      try {
        while (Date.now() < giveUp && misses < 3) {
          await sleep(CHECK_EVERY_MS);
          if (!live()) return;
          try {
            const r = await post({ action: "check", run: scraperRun });
            if (!r.done) continue;
            r.entries.filter((e) => !e.error && e.listings.length).forEach((e) => settle({ ...e, scraped: true }));
            return;
          } catch {
            misses += 1;
          }
        }
      } finally {
        scraperRun.channels.forEach((c) => scraping.delete(c));
        publish();
      }
    };

    const failedAll = () => {
      const entries = [...results.values()];
      if (!live() || scraping.size || !entries.length || !entries.every((e) => e.error)) return;
      setListings(null);
      setListingsError(`No listing site answered: ${[...new Set(entries.map((e) => e.error))].join("; ")}`);
    };

    const scrapers = post({ action: "start" })
      .then((start) => Promise.all(start.runs.map(watch)))
      .catch(() => {});
    try {
      await Promise.all(CHANNELS.map((c) => searchSite(c.name)));
      failedAll();
    } finally {
      if (live()) setListingsLoading(false);
    }
    await scrapers;
    failedAll();
    // Save only a finished search with listings, so a repeat shows the full set.
    const done = snapshot();
    if (live() && done.listings.length) save(savedKey, done);
  }

  const busy = loading || listingsLoading;
  const started = busy || lands || listings || error || listingsError;
  const min = parseFloat(minAcres);
  const shown = (lands || []).filter((l) => !min || (l.acres || 0) >= min);
  // Nothing mapped here: drop the "Other matching land" tab and card. A failed
  // search, or results hidden by Min acres, still show so the user can act.
  const noMapped = !loading && !error && lands?.length === 0;
  const activeView = noMapped ? "sale" : view;
  const saleCount = listings?.listings?.length || 0;
  const canSearch = Boolean(location && types.length && purpose.trim() && preferences.trim() && !busy);

  // Listings with their AI score, best first; unscored ones last.
  const ranked = useMemo(
    () =>
      withIds(listings?.listings || [])
        .map((l) => ({ ...l, ...scores[l.id] }))
        .sort((a, b) => (b.score == null ? -1 : clampScore(b.score)) - (a.score == null ? -1 : clampScore(a.score))),
    [listings, scores]
  );
  const scoredRows = ranked.filter((r) => r.score != null);
  const topScore = scoredRows.length ? clampScore(scoredRows[0].score) : null;
  const scoring = Boolean(criteria) && ranked.some((r) => !(r.id in scores));
  // Every site scored and none is even a possible fit: explain why.
  const weak = !listingsLoading && !scoring && scoredRows.length > 0 && topScore < 50;

  return (
    <div className="flex flex-1 flex-col lg:flex-row">
      {/* Search panel */}
      <aside className="border-b border-line [background:var(--sidebar)] lg:sticky lg:top-14 lg:h-[calc(100vh-3.5rem)] lg:w-[380px] lg:shrink-0 lg:overflow-y-auto lg:border-b-0 lg:border-r">
        <form onSubmit={findLands} className="flex h-full flex-col p-5 sm:p-6">
          {/* <div>
            <h1 className="text-base font-semibold text-ink">New site search</h1>
            <p className="mt-1 text-sm text-ink-faint">
              Describe the project, then pick where to look. Fields marked <span className="text-rose-500">*</span> are required.
            </p>
          </div> */}

          {/* <div className="mt-5">
            <span className="block text-xs font-semibold uppercase tracking-wider text-ink-faint">Try an example</span>
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {EXAMPLES.map((ex) => (
                <button
                  key={ex.label}
                  type="button"
                  onClick={() => {
                    setPurpose(ex.purpose);
                    setPreferences(ex.preferences);
                    setTypes(ex.types);
                  }}
                  aria-pressed={purpose === ex.purpose && preferences === ex.preferences}
                  className={`rounded-full border px-2.5 py-1 text-xs font-medium transition ${
                    purpose === ex.purpose && preferences === ex.preferences
                      ? "border-primary bg-primary-soft text-primary-ink"
                      : "border-line bg-surface text-ink-soft hover:border-primary"
                  }`}
                >
                  {ex.label}
                </button>
              ))}
            </div>
          </div> */}

          <label className="mt-5 block">
            <span className="mb-1.5 block text-sm font-semibold text-ink">
              Intended use <span className="text-rose-500">*</span>
            </span>
            <input type="text" value={purpose} onChange={(e) => setPurpose(e.target.value)} placeholder="e.g. a drive-thru coffee shop" className={INPUT_CLASS} />
          </label>

          <label className="mt-4 block">
            <span className="mb-1.5 block text-sm font-semibold text-ink">
              Site criteria <span className="text-rose-500">*</span>
            </span>
            <textarea
              rows={4}
              value={preferences}
              onChange={(e) => setPreferences(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && (e.metaKey || e.ctrlKey) && findLands(e)}
              placeholder="e.g. 1 to 3 acres, commercial zoning, frontage on a busy main road"
              className={`${INPUT_CLASS} resize-y leading-relaxed`}
            />
          </label>

          <label className="mt-4 block text-sm font-semibold text-ink" htmlFor="city-location">
            Location <span className="text-rose-500">*</span>
          </label>
          <div className="relative mt-1.5">
            <input
              id="city-location"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setLocation(null);
              }}
              autoComplete="off"
              placeholder="e.g. Nashville, TN or Maricopa County"
              className={INPUT_CLASS}
            />
            {searching && <Spinner className="absolute right-3 top-3.5 h-4 w-4 text-ink-faint" />}
            {suggestions.length > 0 && (
              <ul className="absolute inset-x-0 top-full z-10 mt-1 max-h-72 overflow-y-auto rounded-lg border border-line bg-surface p-1 shadow-lg">
                {suggestions.map((s) => (
                  <li key={s.id}>
                    <button type="button" onClick={() => pick(s)} className="flex w-full justify-between gap-3 rounded-md px-3 py-2 text-left text-sm hover:bg-primary-soft">
                      <span>{s.name}</span>
                      <span className="h-fit whitespace-nowrap rounded bg-muted px-1.5 py-0.5 text-xs text-ink-soft">{s.kind}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          {locError && <p className="mt-1.5 text-xs text-rose-600">{locError}</p>}
          {!locError && query && !location && !searching && suggestions.length === 0 && query.trim().length >= 2 && (
            <p className="mt-1.5 text-xs text-ink-faint">Choose a place from the suggestions.</p>
          )}

          <div className="mt-5">
            <span className="block text-sm font-semibold text-ink">
              Land types <span className="text-rose-500">*</span>
            </span>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {Object.entries(LAND_TYPES).map(([key, t]) => (
                <button
                  type="button"
                  key={key}
                  onClick={() => toggleType(key)}
                  aria-pressed={types.includes(key)}
                  className={`rounded-full border px-3 py-1 text-[13px] transition ${
                    types.includes(key) ? "border-primary bg-primary text-on-primary" : "border-line bg-surface text-ink-soft hover:border-primary"
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>

          <div className="mt-6 lg:mt-auto lg:pt-6">
            <button
              type="submit"
              disabled={!canSearch}
              className="inline-flex w-full items-center justify-center gap-2 rounded-lg [background:var(--cta)] px-5 py-3 text-[15px] font-semibold text-on-primary shadow-md shadow-primary/25 transition hover:brightness-110 focus:outline-none focus:ring-4 focus:ring-primary/25 disabled:cursor-not-allowed disabled:[background:var(--line)] disabled:text-ink-faint disabled:shadow-none"
            >
              {busy ? (
                <>
                  <Spinner className="h-4 w-4" /> Finding land…
                </>
              ) : (
                <>
                  <Icon name="search" /> Find sites
                </>
              )}
            </button>
            <p className="mt-2 text-center text-xs text-ink-faint">Checks listing sites, then scores each one; can take a couple of minutes.</p>
          </div>
        </form>
      </aside>

      {/* Results */}
      <main className="min-w-0 flex-1 p-4 sm:p-6 lg:p-8">
        {!started && (
          <EmptyState title="No search yet" body="Describe the intended use and site criteria, pick a location and land types, then select Find sites. Ranked sites for sale will appear here." />
        )}

        {started && (
          <div aria-live="polite">
            <div className="mb-5 grid grid-cols-3 gap-3">
              {[
                ["Sites found", listingsLoading && !saleCount ? null : listingsError ? "—" : saleCount, "text-ink"],
                ["Best score", topScore ?? (scoring || (listingsLoading && !saleCount) ? null : "—"), "text-primary-ink"],
                ["Strong fits", (scoring || listingsLoading) && !scoredRows.length ? null : listingsError ? "—" : scoredRows.filter((r) => clampScore(r.score) >= 75).length, "text-emerald-600"],
              ].map(([label, value, tone]) => (
                <div key={label} className="rounded-xl border border-line bg-surface px-4 py-3">
                  <div className="truncate text-xs font-medium text-ink-faint">{label}</div>
                  <div className={`mt-0.5 flex items-baseline gap-2 text-2xl font-bold tabular-nums ${tone}`}>
                    {value === null ? <Spinner className="mt-1.5 h-5 w-5 text-ink-faint" /> : value}
                    {label === "Strong fits" && value === 0 && weak && (
                      <a href="#why" className="text-xs font-semibold text-primary-ink hover:underline">
                        See why
                      </a>
                    )}
                  </div>
                </div>
              ))}
            </div>

            {/* The "Best fits" / "Other matching land" tabs and the other-land list are
                turned off for now; only the ranked sites for sale are shown.
            <div role="tablist" aria-label="Result type" className="mb-4 flex gap-1 border-b border-line">
              {[
                { id: "sale", label: "Best fits", icon: "list", count: saleCount, pending: listingsLoading || scoring, failed: Boolean(listingsError) },
                !noMapped && { id: "mapped", label: "Other matching land", short: "Other land", icon: "map", count: shown.length, pending: loading, failed: Boolean(error) },
              ].filter(Boolean).map((t) => (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  aria-selected={activeView === t.id}
                  onClick={() => setView(t.id)}
                  className={`-mb-px inline-flex items-center gap-2 whitespace-nowrap border-b-2 px-3 py-2.5 text-sm font-semibold transition ${
                    activeView === t.id ? "border-primary text-primary-ink" : "border-transparent text-ink-soft hover:text-ink"
                  }`}
                >
                  <Icon name={t.icon} />
                  {t.short ? (
                    <>
                      <span className="sm:hidden">{t.short}</span>
                      <span className="hidden sm:inline">{t.label}</span>
                    </>
                  ) : (
                    t.label
                  )}
                  {t.pending ? (
                    <Spinner className="h-3.5 w-3.5" />
                  ) : t.failed ? (
                    <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-ink-soft">failed</span>
                  ) : (
                    <span className="rounded-full bg-muted px-2 py-0.5 text-xs tabular-nums text-ink-soft">{t.count}</span>
                  )}
                </button>
              ))}
            </div>

            {activeView === "mapped" && (
              <MappedPanel
                lands={lands}
                shown={shown}
                loading={loading}
                error={error}
                onRetry={() => loadMapped(mappedSearch)}
                placeName={searchedPlace}
                minAcres={minAcres}
                setMinAcres={setMinAcres}
              />
            )}
            */}

            <BestFitsPanel
              data={listings}
              ranked={ranked}
              scoring={scoring}
              scoreError={scoreError}
              tokens={tokens}
              criteria={criteria}
              loading={listingsLoading}
              error={listingsError}
              onRetry={() => loadListings(listingsSearch.loc, listingsSearch.landTypes, { fresh: true })}
              placeName={searchedPlace}
              channel={channel}
              setChannel={setChannel}
              why={weak && <WhyNoFit rows={scoredRows} criteria={criteria} search={listingsSearch} placeName={searchedPlace} onRefine={refine} />}
            />
          </div>
        )}
      </main>
    </div>
  );
}

function Loading({ text }) {
  return (
    <div className="rounded-xl border border-primary-muted bg-primary-soft p-4">
      <div className="flex items-center gap-2.5 text-sm font-semibold text-primary-ink">
        <Spinner className="h-4 w-4 text-primary" />
        {text}
      </div>
    </div>
  );
}

function ErrorBox({ title, message, onRetry }) {
  return (
    <div role="alert" className="flex gap-3 rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800">
      <Icon name="alert" className="mt-0.5 h-4 w-4 shrink-0" />
      <div>
        <div className="font-semibold">{title}</div>
        <div className="mt-0.5 break-words">{message}</div>
        {onRetry && (
          <button type="button" onClick={onRetry} className="mt-2 rounded-lg border border-rose-300 bg-white px-3 py-1 font-semibold text-rose-800 hover:bg-rose-100">
            Try again
          </button>
        )}
      </div>
    </div>
  );
}

const Faint = ({ children }) => <span className="text-ink-faint">{children}</span>;

const LOADING_STEPS = ["Searching land listing sites", "Reading listing details", "Evaluating sites against your criteria", "Ranking the shortlist"];

function BestFitsPanel({ data, ranked, scoring, scoreError, tokens, criteria, loading, error, onRetry, placeName, channel, setChannel, why }) {
  const savedMins = data?.savedAt ? Math.max(1, Math.round((Date.now() - data.savedAt) / 60000)) : null;
  const all = data?.listings || [];
  const channels = (data?.channels || []).filter((c) => c.count > 0);
  const rows = channel === "all" ? ranked : ranked.filter((l) => listedOn(l, channel));
  const anyScored = ranked.some((r) => r.score != null);

  const waiting = data?.pending?.length ? data.pending : CHANNELS.map((c) => c.name);
  const waitingText = `Checking ${waiting.join(", ").replace(/, ([^,]*)$/, " and $1")} for land in ${placeName}…`;
  if (error) return <ErrorBox title="Listing search failed" message={error} onRetry={onRetry} />;
  if (!data && !loading) return null;

  // Until the first scores arrive, show progress and placeholder cards.
  if (all.length === 0 && loading) return <Progress step={0} text={`${waitingText} This can take a couple of minutes.`} />;
  if (all.length > 0 && !anyScored && (loading || scoring)) {
    return <Progress step={loading ? 1 : 2} text={loading ? waitingText : `Evaluating ${all.length} sites against your criteria…`} />;
  }

  return (
    <section>
      <p className="text-sm text-ink-soft">
        Land for sale in <span className="font-semibold text-ink">{placeName}</span>, ranked for{" "}
        <span className="font-semibold text-ink">{criteria?.purpose || "your project"}</span>. Select a site name to open its listing.
      </p>

      {channels.length > 1 && (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {[{ channel: "all", count: all.length }, ...channels].map((c) => (
            <button
              key={c.channel}
              type="button"
              onClick={() => setChannel(c.channel)}
              aria-pressed={channel === c.channel}
              className={`rounded-full border px-3 py-1 text-xs font-medium ${
                channel === c.channel ? "border-primary bg-primary text-on-primary" : "border-line bg-surface text-ink-soft hover:border-primary"
              }`}
            >
              {c.channel === "all" ? "All sources" : c.channel} · {c.count}
            </button>
          ))}
        </div>
      )}

      {savedMins && (
        <p className="mt-2 text-xs text-ink-faint">
          Same listings as your search {savedMins} min ago.{" "}
          <button type="button" onClick={onRetry} className="font-semibold text-primary-ink hover:underline">
            Search the sites again
          </button>
        </p>
      )}

      {loading ? (
        <p className="mt-2 flex items-center gap-2 text-xs text-ink-faint">
          <Spinner className="h-3.5 w-3.5" /> Still {waitingText.charAt(0).toLowerCase() + waitingText.slice(1)}
        </p>
      ) : scoring ? (
        <p className="mt-2 flex items-center gap-2 text-xs text-ink-faint">
          <Spinner className="h-3.5 w-3.5" /> Scoring new sites against your criteria; the order will update.
        </p>
      ) : data?.scraping?.length > 0 && (
        <p className="mt-2 flex items-center gap-2 text-xs text-ink-faint">
          <Spinner className="h-3.5 w-3.5" /> Looking for more on {data.scraping.join(" and ")}; this list will update.
        </p>
      )}

      {why}

      {scoreError && (
        <div className="mt-3">
          <ErrorBox title="Some sites could not be scored" message={scoreError} />
        </div>
      )}

      {all.length === 0 ? (
        <div className="mt-4">
          <EmptyState title="No sites found" body="None of the listing sites returned land here. Try the city name or a nearby larger city." />
        </div>
      ) : (
        <div className="mt-4 grid gap-3">
          {rows.slice(0, SHOW_TOP).map((item, i) => {
            const scored = item.score != null;
            return (
              <ResultCard
                key={item.id}
                item={item}
                index={i}
                rank={scored ? ranked.indexOf(item) + 1 : null}
                top={scored && ranked[0] === item}
                place={placeName}
                status={item.failed ? "failed" : "scoring"}
              />
            );
          })}
        </div>
      )}

      {rows.length > SHOW_TOP && (
        <p className="mt-3 text-center text-xs text-ink-faint">
          Showing the top {SHOW_TOP} of {rows.length} sites{channel === "all" ? "" : ` on ${channel}`}.
        </p>
      )}

      <div className="mt-6 flex flex-col gap-2 text-xs text-ink-faint sm:flex-row sm:items-center sm:justify-between">
        <span>
          Preliminary AI screen from each listing site&apos;s price, size and zoning, which can be out of date. Confirm with the listing broker before acting.
          {data?.aiError && " AI extraction is unavailable right now, so only single-listing pages are shown."}
        </span>
        {tokens > 0 && <span className="whitespace-nowrap tabular-nums">{tokens.toLocaleString()} tokens</span>}
      </div>
    </section>
  );
}

const median = (xs) => {
  const v = [...xs].sort((a, b) => a - b);
  return v.length ? v[Math.floor(v.length / 2)] : null;
};

// Shown when every site is scored and the best is under 50: the main reasons,
// counted from each site's checks, and searches likely to do better.
function WhyNoFit({ rows, criteria, search, placeName, onRefine }) {
  const n = rows.length;
  const min = parseMinAcres(criteria.preferences);
  const sizes = rows.map((r) => r.acres ?? parseAcres(r.size)).filter((a) => a != null);
  const small = min ? sizes.filter((a) => a < min).length : 0;
  const poor = (k) => rows.filter((r) => r.checks?.[k] === "poor").length;
  const unclearLocation = rows.filter((r) => r.checks?.location === "unclear").length;
  const typical = median(sizes);

  const reasons = [
    min && small && {
      count: small,
      text: `${small === n ? "All" : small} of ${n} are under your ${min}-acre minimum${typical != null ? `; the typical site is ${roundAcres(typical)} acres` : ""}.`,
    },
    { count: poor("zoning"), text: `${poor("zoning")} have zoning or a land type that does not suit ${criteria.purpose}, often homesites.` },
    { count: poor("location"), text: `${poor("location")} are on roads that look wrong for this use, such as quiet side streets.` },
    { count: poor("price"), text: `${poor("price")} look expensive for their size.` },
    {
      count: unclearLocation > n / 2 ? unclearLocation : 0,
      text: `For ${unclearLocation}, the listing says too little about the road or traffic to judge the location.`,
    },
  ]
    .filter((r) => r && r.count > 0)
    .sort((a, b) => b.count - a.count)
    .slice(0, 3);

  const headline =
    min && small === n
      ? `None of the ${n} sites meets your ${min}-acre minimum.`
      : `None of the ${n} sites is a good fit for ${criteria.purpose} in ${placeName}.`;

  const loc = search?.loc;
  const fixes = [];
  if (loc?.city && loc.county && loc.county !== loc.city) {
    fixes.push({
      label: `Search all of ${loc.county}`,
      run: () => onRefine({ loc: { ...loc, city: null, kind: "county", name: [loc.county, loc.state, "United States"].filter(Boolean).join(", ") } }),
    });
  }
  if (min && small >= n / 2) {
    const half = roundAcres(min / 2);
    const prefs = withMinAcres(criteria.preferences, min, half);
    if (prefs) fixes.push({ label: `Try ${half}+ acres`, run: () => onRefine({ prefs }) });
  }
  if (search && !search.landTypes.includes("commercial")) {
    fixes.push({ label: `Include ${LAND_TYPES.commercial.label}`, run: () => onRefine({ landTypes: [...search.landTypes, "commercial"] }) });
  }

  return (
    <div id="why" className="mt-4 scroll-mt-20 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
      <div className="flex gap-2.5">
        <Icon name="alert" className="mt-0.5 h-4 w-4 shrink-0" />
        <div className="min-w-0">
          <div className="font-semibold">{headline}</div>
          {reasons.length > 0 && (
            <ul className="mt-1.5 list-disc space-y-0.5 pl-4">
              {reasons.map((r) => (
                <li key={r.text}>{r.text}</li>
              ))}
            </ul>
          )}
          <p className="mt-1.5 text-amber-800">The sites below are the closest matches, not recommendations.</p>
          {fixes.length > 0 && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold uppercase tracking-wider text-amber-800">Try instead</span>
              {fixes.map((f) => (
                <button
                  key={f.label}
                  type="button"
                  onClick={f.run}
                  className="rounded-full border border-amber-300 bg-white px-3 py-1 text-xs font-semibold text-amber-900 hover:border-amber-500 hover:bg-amber-100"
                >
                  {f.label}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function Progress({ step, text }) {
  return (
    <div>
      <div className="mb-5 rounded-xl border border-primary-muted bg-primary-soft p-4">
        <div className="flex items-center gap-2.5 text-sm font-semibold text-primary-ink">
          <Spinner className="h-4 w-4 text-primary" />
          {text}
        </div>
        <div className="mt-3 grid grid-cols-4 gap-1.5">
          {LOADING_STEPS.map((s, i) => (
            <div key={s} title={s} className={`h-1.5 rounded-full transition-colors duration-500 ${i <= step ? "bg-primary" : "bg-primary-muted"}`} />
          ))}
        </div>
      </div>
      <div className="grid gap-3">
        <SkeletonCard />
        <SkeletonCard />
        <SkeletonCard />
      </div>
    </div>
  );
}

function MappedPanel({ lands, shown, loading, error, onRetry, placeName, minAcres, setMinAcres }) {
  if (loading) return <Loading text={`Finding land of these types mapped in ${placeName}… The map service can be slow; this may take up to a minute and a half.`} />;
  if (error) return <ErrorBox title="Map search failed" message={error} onRetry={onRetry} />;
  if (!lands) return null;

  return (
    <section>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <p className="max-w-xl text-sm text-ink-soft">
          Land of the chosen types on the map in <span className="font-semibold text-ink">{placeName}</span>. It may not be for sale and has no asking
          price; use Regrid to check zoning and assessed value.
          {lands.length >= 200 && <span className="text-ink-faint"> Showing the first 200 found; narrow the area for more.</span>}
        </p>
        <label className="flex items-center gap-2 text-sm text-ink-soft">
          Min acres
          <input
            type="number"
            min="0"
            step="0.1"
            value={minAcres}
            onChange={(e) => setMinAcres(e.target.value)}
            className="w-24 rounded-lg border border-line bg-surface px-2.5 py-1.5 text-ink outline-none focus:border-primary focus:ring-4 focus:ring-primary/20"
          />
        </label>
      </div>

      {shown.length === 0 ? (
        <div className="mt-4">
          <EmptyState
            title="All land is under the minimum size"
            body={`${lands.length} ${lands.length === 1 ? "plot is" : "plots are"} mapped here, but none is at least ${minAcres} acres. Lower or clear Min acres to see them.`}
          />
        </div>
      ) : (
        <div className="mt-4 overflow-hidden rounded-xl border border-line bg-surface">
          <table className="hidden w-full text-sm sm:table lg:hidden xl:table">
            <thead className="bg-muted text-left text-xs text-ink-soft">
              <tr>
                <th className="px-4 py-2.5 font-semibold">Area</th>
                <th className="px-4 py-2.5 font-semibold">Type</th>
                <th className="w-px whitespace-nowrap px-4 py-2.5 text-right font-semibold">Acres</th>
                <th className="w-px whitespace-nowrap px-4 py-2.5 text-right font-semibold">Sq ft</th>
                <th className="w-px whitespace-nowrap px-4 py-2.5 font-semibold">Zoning & value</th>
                <th className="w-px whitespace-nowrap px-4 py-2.5 font-semibold">Map</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((l) => {
                const links = Object.fromEntries(parcelLinks(l).map((x) => [x.name, x]));
                return (
                  <tr key={l.id} className="border-t border-line align-top hover:bg-primary-soft/50">
                    <td className="px-4 py-3">
                      <div className="font-medium text-ink">{l.name || "Unnamed area"}</div>
                      {(l.address || l.owner) && <div className="text-xs text-ink-faint">{[l.address, l.owner].filter(Boolean).join(" · ")}</div>}
                    </td>
                    <td className="px-4 py-3">
                      {LAND_TYPES[l.type]?.label || l.landuse} <Faint>({l.landuse})</Faint>
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums">{l.acres?.toLocaleString() ?? "–"}</td>
                    <td className="px-4 py-3 text-right tabular-nums">{l.sqft?.toLocaleString() ?? "–"}</td>
                    <td className="whitespace-nowrap px-4 py-3">
                      {links.Regrid && (
                        <a href={links.Regrid.url} target="_blank" rel="noreferrer" title={links.Regrid.note} className="font-medium text-primary-ink hover:underline">
                          Check on Regrid ↗
                        </a>
                      )}
                    </td>
                    <td className="space-x-2 whitespace-nowrap px-4 py-3">
                      {links["Google Maps"] && (
                        <a href={links["Google Maps"].url} target="_blank" rel="noreferrer" className="text-primary-ink hover:underline">
                          Google
                        </a>
                      )}
                      <a href={l.osmUrl} target="_blank" rel="noreferrer" className="text-primary-ink hover:underline">
                        OSM
                      </a>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <ul className="divide-y divide-line sm:hidden lg:block xl:hidden">
            {shown.map((l) => {
              const links = Object.fromEntries(parcelLinks(l).map((x) => [x.name, x]));
              return (
                <li key={l.id} className="p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="font-medium text-ink">{l.name || "Unnamed area"}</div>
                    <div className="whitespace-nowrap font-semibold tabular-nums">{l.acres != null ? `${l.acres.toLocaleString()} ac` : "–"}</div>
                  </div>
                  <div className="mt-1 text-xs text-ink-soft">{LAND_TYPES[l.type]?.label || l.landuse}</div>
                  <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-xs font-medium">
                    {links.Regrid && (
                      <a href={links.Regrid.url} target="_blank" rel="noreferrer" className="text-primary-ink">
                        Regrid ↗
                      </a>
                    )}
                    {links["Google Maps"] && (
                      <a href={links["Google Maps"].url} target="_blank" rel="noreferrer" className="text-primary-ink">
                        Google ↗
                      </a>
                    )}
                    <a href={l.osmUrl} target="_blank" rel="noreferrer" className="text-primary-ink">
                      OSM ↗
                    </a>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      <p className="mt-3 text-xs text-ink-faint">
        Land data © OpenStreetMap contributors. Areas are approximate mapped land-use areas, not official tax parcels.
      </p>
    </section>
  );
}
