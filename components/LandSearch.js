import { useEffect, useMemo, useRef, useState } from "react";
import { LAND_TYPES, parcelLinks } from "@/lib/landSearch";
import { EmptyState, Icon, Spinner } from "@/components/ui";
import { CHANNELS, channelsIn, listedOn, mergeListings, sameAddress, townOf } from "@/lib/listingMerge";
import { ResultCard, SkeletonCard, clampScore } from "@/components/SiteCard";
import { parseAcres, parseMaxAcres, parseMinAcres, roundAcres, tooSmall, withMinAcres } from "@/lib/landSize";
import { SORTS, sortSites } from "@/lib/siteSort";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Apify runs are capped at 150 s on their side; stop waiting a little after.
const SCRAPER_WAIT_MS = 180000;
const CHECK_EVERY_MS = 5000;
// Listings scored per AI request; batches run at the same time.
const SCORE_BATCH = 10;
// Explanations are long, so smaller batches appear sooner.
const EXPLAIN_BATCH = 5;
export const failure = (e) => (e instanceof TypeError ? "The connection dropped" : e.message || "Search failed");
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

function save(key, value, at = Date.now()) {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k?.startsWith(STORE_PREFIX) && k !== key && !readSaved(k)) localStorage.removeItem(k);
    }
    localStorage.setItem(key, JSON.stringify({ at, value }));
  } catch {
    // Storage full or blocked: the search still works, it just is not reused.
  }
}

// "v5": scores saved before the area was left out of the scoring are not reused.
const SCORES = "scores-v5";
const LISTINGS = "listings-v6";
const scoresKey = (c) => storeKey(SCORES, c.place, c.purpose, c.preferences);
// A property already found by a search with the same use and criteria that is
// still saved: { listing, score }, newest search first, or null. "Check a
// property" shows it as it is, so both tabs give the same score.
export function savedSite(address, { purpose, preferences }) {
  const newest = (name) => {
    const [start, end] = [`${storeKey(name)}|`, `|${storeKey(purpose, preferences).slice(STORE_PREFIX.length)}`];
    const found = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key.startsWith(start) && key.endsWith(end)) found.push(readSaved(key));
      }
    } catch {
      // Storage is blocked: nothing is saved.
    }
    return found.filter(Boolean).sort((a, b) => b.at - a.at).map((s) => s.value);
  };
  const scores = newest(SCORES);
  for (const { listings } of newest(LISTINGS)) {
    for (const listing of withIds(listings)) {
      const score = sameAddress(listing.title, address) && scores.find((s) => s[listing.id])?.[listing.id];
      if (score) return { listing, score };
    }
  }
  return null;
}
// Wait this long before explaining the sites on screen, so flicking through the
// sort orders does not pay for each one.
const EXPLAIN_DELAY_MS = 700;

// One AI request about some listings. Sends short ids, because the model copies
// "1".."10" back reliably and long URLs not; returns the answers in batch order.
export async function askAi(step, criteria, batch) {
  const res = await fetch("/api/lands/rank", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...criteria, step, listings: batch.map((l, n) => ({ ...l, id: String(n + 1) })) }),
  });
  const data = await res.json().catch(() => ({ error: `The server returned an error (${res.status})` }));
  if (!res.ok || data.error) throw new Error(data.error || "AI scoring failed");
  const got = new Map((data.scores || data.sites).map(({ id, ...rest }) => [id, rest]));
  return { answers: batch.map((_, n) => got.get(String(n + 1)) || null), tokens: data.tokenUsage?.totalTokens || 0 };
}

// Only this many of the best sites are shown.
const SHOW_TOP = 10;
// Below this score a site is not even a possible fit (see fitLevel).
const POSSIBLE_FIT = 50;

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

// Rates every row that has no score yet and returns all the scores by id. A batch
// that fails is tried once more; rows still without a score are left out.
async function rateAll(rows, criteria, known, { onProgress, onTokens }) {
  const min = parseMinAcres(criteria.preferences);
  const scores = { ...known };
  for (const l of rows) {
    const small = !scores[l.id] && tooSmall(l.size, min);
    if (small) scores[l.id] = small;
  }
  let error = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const ask = rows.filter((l) => !scores[l.id]);
    const batches = [];
    for (let i = 0; i < ask.length; i += SCORE_BATCH) batches.push(ask.slice(i, i + SCORE_BATCH));
    await Promise.all(
      batches.map(async (batch) => {
        try {
          const { answers, tokens } = await askAi("score", criteria, batch);
          batch.forEach((l, n) => answers[n] && (scores[l.id] = answers[n]));
          onTokens(tokens);
        } catch (e) {
          error = failure(e);
        }
        onProgress(rows.filter((l) => scores[l.id]).length);
      })
    );
  }
  const missing = rows.filter((l) => !scores[l.id]).length;
  return { scores, error: missing ? `${missing} of ${rows.length} sites could not be rated. ${error}`.trim() : "" };
}

// Waits for a scraper run to end; null if it takes too long or cannot be reached.
async function waitForRun(post, run, live) {
  const giveUp = Date.now() + SCRAPER_WAIT_MS;
  let misses = 0;
  while (live() && Date.now() < giveUp && misses < 3) {
    await sleep(CHECK_EVERY_MS);
    try {
      const r = await post({ action: "check", run });
      if (r.done) return r;
    } catch {
      misses += 1;
    }
  }
  return null;
}

// The counties a search covers besides the place itself: its own and up to three
// around it, as "Williamson County, TN". Empty if they cannot be looked up.
async function countiesAround(loc) {
  const name = (c) => [c.county, c.state].filter(Boolean).join(", ");
  const own = loc.county ? name({ county: loc.county, state: loc.stateCode || loc.state }) : null;
  const nearby = await fetch(`/api/lands/nearby?lat=${loc.lat}&lon=${loc.lon}`)
    .then((res) => (res.ok ? res.json() : { counties: [] }))
    .then((d) => d.counties.map(name))
    .catch(() => []);
  // A county search already covers its own county.
  return [...(own && loc.city ? [own] : []), ...nearby.filter((c) => c !== own).slice(0, 3)];
}

// Lots in towns further than this from the searched place are left out.
const MAX_MILES = 75;

// The towns, out of these, that are too far away. known holds the towns already
// looked up. A failed lookup drops nothing.
async function farTowns(loc, towns, known) {
  const ask = [...new Set(towns)].filter((t) => t && !(t in known));
  if (ask.length) {
    const distances = await fetch("/api/lands/distances", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lat: loc.lat, lon: loc.lon, towns: ask }),
    })
      .then((res) => (res.ok ? res.json() : { distances: {} }))
      .then((d) => d.distances)
      .catch(() => ({}));
    for (const t of ask) known[t] = distances[t] ?? null;
  }
  return towns.filter((t) => known[t] > MAX_MILES);
}

const unreadIn = (entries) => entries.filter((e) => e.error).map((e) => ({ channel: e.channel, error: e.error }));

const listNames = (names) => names.join(", ").replace(/, ([^,]*)$/, " and $1");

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

export const INPUT_CLASS =
  "w-full rounded-lg border border-line bg-surface px-3.5 py-2.5 text-[15px] text-ink placeholder:text-ink-faint outline-none transition focus:border-primary focus:ring-4 focus:ring-primary/20";

// One search: land for sale in a place (from listing sites), each listing
// scored by AI against the intended use and site criteria, plus land of the
// chosen types mapped in OpenStreetMap (which may not be for sale).
// project: the form values shared with the "Check a property" tab (see pages/index.js).
export default function LandSearch({ project }) {
  const { purpose, setPurpose, preferences, setPreferences, location, setLocation, types, setTypes } = project;
  const [criteria, setCriteria] = useState(null);
  const [scores, setScores] = useState({});
  const [scoreError, setScoreError] = useState("");
  const [tokens, setTokens] = useState(0);
  const scoreRun = useRef(0);
  const explainingIds = useRef(new Set());
  const [query, setQuery] = useState("");
  const [suggestions, setSuggestions] = useState([]);
  const [searching, setSearching] = useState(false);
  const [locError, setLocError] = useState("");
  const [lands, setLands] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [minAcres, setMinAcres] = useState("");
  const [listings, setListings] = useState(null);
  const [listingsLoading, setListingsLoading] = useState(false);
  const [listingsError, setListingsError] = useState("");
  const [channel, setChannel] = useState("all");
  const [sort, setSort] = useState("match");
  const [stage, setStage] = useState({ step: 0, text: "" });
  const [view, setView] = useState("sale");
  const [searchedPlace, setSearchedPlace] = useState("");
  const [mappedSearch, setMappedSearch] = useState(null);
  const [listingsSearch, setListingsSearch] = useState(null);
  const timer = useRef(null);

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
    setSearchedPlace(location.name.split(",")[0]);
    setView("sale");
    const next = { purpose: purpose.trim(), preferences: preferences.trim(), place: location.name };
    setCriteria(next);
    runSearch(location, types, next);
    // Other matching land (OpenStreetMap) is turned off for now.
    // loadMapped({ ...location, types });
  }

  // Writes the reasons behind the scores of the given sites (those on screen).
  function explainSites(rows) {
    const todo = rows.filter((l) => !explainingIds.current.has(l.id));
    for (let i = 0; i < todo.length; i += EXPLAIN_BATCH) explainBatch(todo.slice(i, i + EXPLAIN_BATCH));
  }

  function explainBatch(batch) {
    const run = scoreRun.current;
    batch.forEach((l) => explainingIds.current.add(l.id));
    const update = (changes) =>
      setScores((cur) => ({ ...cur, ...Object.fromEntries(batch.map((l, n) => [l.id, { ...cur[l.id], ...changes(n) }])) }));
    update(() => ({ explainFailed: false }));
    askAi("explain", criteria, batch)
      .then(({ answers, tokens }) => {
        if (run !== scoreRun.current) return;
        update((n) => (answers[n] ? { ...answers[n], explained: true } : { explainFailed: true }));
        setTokens((t) => t + tokens);
      })
      .catch(() => {
        if (run === scoreRun.current) update(() => ({ explainFailed: true }));
      })
      .finally(() => {
        if (run === scoreRun.current) batch.forEach((l) => explainingIds.current.delete(l.id));
      });
  }

  // Keep the scores given so far, so a repeat search shows the same ones.
  useEffect(() => {
    if (!criteria) return;
    if (Object.keys(scores).length) save(scoresKey(criteria), scores);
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

  // One whole search: read each site once, for the place and the counties around
  // it, rate every listing, and only then show the best ones.
  async function runSearch(loc, landTypes, criteria, { fresh = false } = {}) {
    const run = ++scoreRun.current;
    const live = () => run === scoreRun.current;
    explainingIds.current = new Set();
    setListingsSearch({ loc, landTypes });
    setListingsError("");
    setScoreError("");
    setListings(null);
    setScores({});
    setTokens(0);
    setChannel("all");
    setSort("match");
    setListingsLoading(true);

    const base = {
      place: loc.city || loc.county || loc.name.split(",")[0],
      state: loc.stateCode || loc.state || "",
      types: landTypes,
    };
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
    const progress = (step, text) => live() && setStage({ step, text });
    const channels = channelsIn(loc.country);
    const spend = (n) => live() && n && setTokens((t) => t + n);
    // One site, asked for land that suits the user's use and criteria.
    const readSite = async (channel, near) => {
      const entry = await post({ action: "site", channel, use: criteria.purpose, focus: criteria.preferences, near });
      spend(entry.tokens);
      return entry;
    };

    try {
      const savedKey = storeKey(LISTINGS, base.place, base.state, [...landTypes].sort().join(","), criteria.purpose, criteria.preferences);
      const saved = !fresh && readSaved(savedKey);
      let found = saved?.value;
      if (!found) {
        progress(0, "Finding the counties around it…");
        const near = await countiesAround(loc);
        if (!live()) return;
        found = await gather({ names: channels.map((c) => c.name), near, post, readSite, progress, live });
        if (!live()) return;
      }

      // Same criteria within 30 minutes: start from the scores given last time.
      const known = {};
      let rows = withIds(found.listings);
      const rating = (n) => progress(2, `Rating every site against your criteria: ${n} of ${rows.length}…`);
      rating(0);
      const { scores, error } = await rateAll(rows, criteria, readSaved(scoresKey(criteria))?.value || {}, {
        onProgress: rating,
        onTokens: spend,
      });
      if (!live()) return;
      // Check where the best sites are, and drop those too far away, until every
      // one of the best SHOW_TOP is near enough.
      for (;;) {
        const best = rows
          .filter((l) => scores[l.id])
          .sort((a, b) => clampScore(scores[b.id].score) - clampScore(scores[a.id].score))
          .slice(0, SHOW_TOP);
        progress(2, "Checking that the best sites are close enough…");
        const far = await farTowns(loc, best.map((l) => townOf(l.title)), known);
        if (!live()) return;
        if (!far.length) break;
        found = { ...found, listings: found.listings.filter((l) => !far.includes(townOf(l.title))) };
        rows = withIds(found.listings);
      }

      if (!found.listings.length && found.unread.length === channels.length) {
        throw new Error(`No listing site answered: ${[...new Set(found.unread.map((u) => u.error))].join("; ")}`);
      }
      if (found.listings.length) {
        // Keep the time of the original search: the listings are that old.
        save(savedKey, found, saved?.at);
        if (!withIds(found.listings).some((l) => scores[l.id])) throw new Error(error);
      }
      setScores(scores);
      setScoreError(error);
      setListings({ ...found, savedAt: saved?.at });
    } catch (e) {
      if (live()) setListingsError(failure(e));
    } finally {
      if (live()) setListingsLoading(false);
    }
  }

  // Listings from every site. Vercel stops a request after about a minute, so it
  // runs as short requests. A site with an Apify scraper set up is read by that,
  // and like the others only if the scraper finds nothing.
  async function gather({ names, near, post, readSite, progress, live }) {
    const entries = [];
    const waiting = new Set(names);
    const report = () => {
      const n = entries.reduce((sum, e) => sum + e.listings.length, 0);
      progress(n ? 1 : 0, `${n ? `${n} listings so far. ` : ""}Checking ${listNames([...waiting])}…`);
    };
    const settle = (entry) => {
      waiting.delete(entry.channel);
      entries.push(entry);
      if (waiting.size) report();
    };
    const searchSite = (channel) =>
      readSite(channel, near)
        .catch((e) => ({ channel, listings: [], error: failure(e) }))
        .then(settle);

    const watch = async (scraperRun) => {
      const result = await waitForRun(post, scraperRun, live);
      if (!live()) return;
      const read = (result?.entries || []).filter((e) => names.includes(e.channel) && !e.error && e.listings.length);
      read.forEach(settle);
      const got = read.map((e) => e.channel);
      await Promise.all(scraperRun.channels.filter((n) => names.includes(n) && !got.includes(n)).map(searchSite));
    };

    report();
    const { runs } = await post({ action: "start", channels: names }).catch(() => ({ runs: [] }));
    const scraped = new Set(runs.flatMap((r) => r.channels));
    await Promise.all([...names.filter((n) => !scraped.has(n)).map(searchSite), ...runs.map(watch)]);

    // In a fixed order, so the same answers always merge the same way.
    const order = CHANNELS.map((c) => c.name);
    entries.sort((a, b) => order.indexOf(a.channel) - order.indexOf(b.channel));
    return {
      listings: mergeListings(entries),
      unread: unreadIn(entries),
      aiError: entries.find((e) => e.aiError)?.aiError || null,
    };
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

  // Rated sites, best first.
  const ranked = useMemo(
    () =>
      withIds(listings?.listings || [])
        .filter((l) => scores[l.id])
        .map((l) => ({ ...l, ...scores[l.id] }))
        .sort((a, b) => clampScore(b.score) - clampScore(a.score)),
    [listings, scores]
  );
  const topScore = ranked.length ? clampScore(ranked[0].score) : null;
  // No site is even a possible fit: explain why.
  const weak = ranked.length > 0 && topScore < POSSIBLE_FIT;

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
              placeholder="US or Canada, e.g. Nashville, TN or Calgary, AB"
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
            <p className="mt-1.5 text-xs text-ink-faint">Choose a place from the suggestions. Only places in the USA and Canada are covered.</p>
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
                ["Sites rated", listingsLoading ? null : listingsError ? "—" : ranked.length, "text-ink"],
                ["Best score", listingsLoading ? null : topScore ?? "—", "text-primary-ink"],
                ["Strong fits", listingsLoading ? null : listingsError ? "—" : ranked.filter((r) => clampScore(r.score) >= 75).length, "text-emerald-600"],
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
                { id: "sale", label: "Best fits", icon: "list", count: saleCount, pending: listingsLoading, failed: Boolean(listingsError) },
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
              stage={stage}
              scoreError={scoreError}
              tokens={tokens}
              criteria={criteria}
              loading={listingsLoading}
              error={listingsError}
              onRetry={() => runSearch(listingsSearch.loc, listingsSearch.landTypes, criteria, { fresh: true })}
              placeName={searchedPlace}
              channel={channel}
              setChannel={setChannel}
              sort={sort}
              setSort={setSort}
              onExplain={explainSites}
              why={weak && <WhyNoFit rows={ranked} criteria={criteria} search={listingsSearch} placeName={searchedPlace} onRefine={refine} />}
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

export function ErrorBox({ title, message, onRetry }) {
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

function BestFitsPanel({ data, ranked, stage, scoreError, tokens, criteria, loading, error, onRetry, placeName, channel, setChannel, sort, setSort, onExplain, why }) {
  const savedMins = data?.savedAt ? Math.max(1, Math.round((Date.now() - data.savedAt) / 60000)) : null;
  const channels = CHANNELS.map((c) => ({ channel: c.name, count: ranked.filter((l) => listedOn(l, c.name)).length })).filter((c) => c.count > 0);
  const candidates = channel === "all" ? ranked : ranked.filter((l) => listedOn(l, channel));
  // Always the best SHOW_TOP, whatever they score. They are picked first; sorting then only reorders those.
  const shownRows = sortSites(candidates.slice(0, SHOW_TOP), sort);
  const { value: sortValue, noun: sortNoun } = SORTS[sort];
  const noFigure = sortValue ? shownRows.filter((r) => sortValue(r) == null).length : 0;

  // Explain the sites on screen that need it. Failed ones wait for the user to
  // try again.
  const toExplain = loading ? [] : shownRows.filter((r) => !r.explained && !r.explainFailed);
  const explainKey = toExplain.map((r) => r.id).join("\n");
  useEffect(() => {
    if (!explainKey) return;
    const wait = setTimeout(() => onExplain(toExplain), EXPLAIN_DELAY_MS);
    return () => clearTimeout(wait);
  }, [explainKey, criteria]);

  if (error) return <ErrorBox title="Search failed" message={error} onRetry={onRetry} />;
  // Nothing is shown until every site is rated, so the list never changes.
  if (loading) return <Progress step={stage.step} text={stage.text} />;
  if (!data) return null;

  return (
    <section>
      <p className="text-sm text-ink-soft">
        Land for sale in <span className="font-semibold text-ink">{placeName}</span>, ranked for{" "}
        <span className="font-semibold text-ink">{criteria?.purpose || "your project"}</span>. Select a site name to open its listing.
      </p>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        {channels.length > 1 && (
          <div className="flex flex-wrap gap-1.5">
            {[{ channel: "all", count: ranked.length }, ...channels].map((c) => (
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
        {ranked.length > 1 && (
          <label className="flex items-center gap-2 text-xs font-medium text-ink-soft sm:ml-auto">
            Sort by
            <select
              value={sort}
              onChange={(e) => setSort(e.target.value)}
              className="rounded-lg border border-line bg-surface px-2.5 py-1.5 text-[13px] text-ink outline-none focus:border-primary focus:ring-4 focus:ring-primary/20"
            >
              {Object.entries(SORTS).map(([key, s]) => (
                <option key={key} value={key}>
                  {s.label}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      {savedMins && (
        <p className="mt-2 text-xs text-ink-faint">
          Same listings as your search {savedMins} min ago.{" "}
          <button type="button" onClick={onRetry} className="font-semibold text-primary-ink hover:underline">
            Search the sites again
          </button>
        </p>
      )}

      {why}

      {data.unread?.length > 0 && (
        <p className="mt-2 text-xs text-ink-faint">
          Could not search {listNames(data.unread.map((u) => u.channel))} this time: {[...new Set(data.unread.map((u) => u.error))].join("; ")}.
        </p>
      )}

      {scoreError && (
        <div className="mt-3">
          <ErrorBox title="Some sites are missing from this ranking" message={scoreError} />
        </div>
      )}

      {ranked.length === 0 ? (
        <div className="mt-4">
          <EmptyState title="No sites found" body="None of the listing sites returned land here. Try the city name or a nearby larger city." />
        </div>
      ) : (
        <div className="mt-4 grid gap-3">
          {shownRows.map((item, i) => (
            <ResultCard
              key={item.id}
              item={item}
              index={i}
              rank={ranked.indexOf(item) + 1}
              top={ranked[0] === item}
              place={townOf(item.title) || placeName}
              onExplain={() => onExplain([item])}
            />
          ))}
        </div>
      )}

      {candidates.length > 0 && (
        <p className="mt-3 text-center text-xs text-ink-faint">
          {candidates.length > SHOW_TOP ? `The best ${SHOW_TOP} of ${candidates.length} rated sites` : `${candidates.length} rated ${candidates.length === 1 ? "site" : "sites"}`}
          {channel === "all" ? "" : ` on ${channel}`}.
        </p>
      )}

      {noFigure > 0 && (
        <p className="mt-3 text-center text-xs text-ink-faint">
          {noFigure} {noFigure === 1 ? "site does" : "sites do"} not give a {sortNoun} and {noFigure === 1 ? "is" : "are"} listed last.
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
      run: () => onRefine({ loc: { ...loc, city: null, kind: "county", name: [loc.county, loc.state, loc.country === "ca" ? "Canada" : "United States"].filter(Boolean).join(", ") } }),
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
