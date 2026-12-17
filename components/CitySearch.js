import { useEffect, useRef, useState } from "react";
import { LAND_TYPES, parcelLinks } from "@/lib/landSearch";
import { EmptyState, Icon, Spinner } from "@/components/ui";
import { CHANNELS, mergeListings } from "@/lib/listingMerge";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Apify runs are capped at 150 s on their side; stop waiting a little after.
const SCRAPER_WAIT_MS = 180000;
const CHECK_EVERY_MS = 5000;
const failure = (e) => (e instanceof TypeError ? "The connection dropped" : e.message || "Search failed");

// Search by city: land for sale from listing sites, plus land of the chosen
// types mapped in OpenStreetMap (which may not be for sale).
export default function CitySearch({ tabs, hidden }) {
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
    if (!location) return;
    setSearchedPlace(location.name.split(",")[0]);
    setView("sale");
    loadListings();
    loadMapped({ ...location, types });
  }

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
  // longer, so it runs as short requests: one per listing site, plus Apify
  // scraper runs that are started and then checked every few seconds. Rows show
  // as each site answers.
  async function loadListings(loc = location, landTypes = types) {
    const run = ++listingsRun.current;
    const live = () => run === listingsRun.current;
    setListingsSearch({ loc, landTypes });
    setListingsLoading(true);
    setListingsError("");
    setListings(null);
    setChannel("all");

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

    const results = new Map();
    const pending = new Set(CHANNELS.map((c) => c.name));
    let aiError = null;
    const settle = (entry) => {
      results.set(entry.channel, entry);
      pending.delete(entry.channel);
      if (entry.aiError) aiError = entry.aiError;
      if (!live()) return;
      const entries = [...results.values()];
      setListings({
        listings: mergeListings(entries),
        channels: entries.map((e) => ({ channel: e.channel, count: e.listings.length, error: e.error })),
        aiError,
        pending: [...pending],
      });
    };
    const searchSite = (channel) =>
      post({ action: "site", channel })
        .catch((e) => ({ channel, listings: [], error: failure(e) }))
        .then(settle);

    // Waits for one scraper run; a channel it fails on falls back to Tavily.
    const watch = async (scraperRun) => {
      const giveUp = Date.now() + SCRAPER_WAIT_MS;
      let misses = 0;
      while (Date.now() < giveUp && misses < 3) {
        await sleep(CHECK_EVERY_MS);
        if (!live()) return;
        try {
          const r = await post({ action: "check", run: scraperRun });
          if (!r.done) continue;
          await Promise.all(r.entries.map((e) => (e.error || !e.listings.length ? searchSite(e.channel) : settle(e))));
          return;
        } catch {
          misses += 1;
        }
      }
      await Promise.all(scraperRun.channels.map(searchSite));
    };

    try {
      const start = await post({ action: "start" }).catch(() => ({ runs: [] }));
      const scraped = new Set(start.runs.flatMap((r) => r.channels));
      await Promise.all([
        ...CHANNELS.filter((c) => !scraped.has(c.name)).map((c) => searchSite(c.name)),
        ...start.runs.map(watch),
      ]);
      if (!live()) return;
      const entries = [...results.values()];
      if (entries.every((e) => e.error)) {
        setListings(null);
        setListingsError(`No listing site answered: ${[...new Set(entries.map((e) => e.error))].join("; ")}`);
      }
    } finally {
      if (live()) setListingsLoading(false);
    }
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
  const priced = (listings?.listings || []).filter((l) => l.priceValue);

  return (
    <div className={`flex flex-1 flex-col lg:flex-row ${hidden ? "hidden" : ""}`}>
      {/* Search panel */}
      <aside className="border-b border-line [background:var(--sidebar)] lg:sticky lg:top-14 lg:h-[calc(100vh-3.5rem)] lg:w-[380px] lg:shrink-0 lg:overflow-y-auto lg:border-b-0 lg:border-r">
        <form onSubmit={findLands} className="flex h-full flex-col p-5 sm:p-6">
          {tabs}
          <div className="mt-5">
            <h1 className="text-base font-semibold text-ink">Land by city</h1>
            <p className="mt-1 text-sm text-ink-faint">Pick a city, county or area to see land for sale there, with price, size and zoning.</p>
          </div>

          <label className="mt-6 block text-sm font-semibold text-ink" htmlFor="city-location">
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
              className="w-full rounded-lg border border-line bg-surface px-3.5 py-2.5 text-[15px] text-ink placeholder:text-ink-faint outline-none transition focus:border-primary focus:ring-4 focus:ring-primary/20"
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
            <span className="block text-sm font-semibold text-ink">Land types</span>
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
              disabled={!location || !types.length || busy}
              className="inline-flex w-full items-center justify-center gap-2 rounded-lg [background:var(--cta)] px-5 py-3 text-[15px] font-semibold text-on-primary shadow-md shadow-primary/25 transition hover:brightness-110 focus:outline-none focus:ring-4 focus:ring-primary/25 disabled:cursor-not-allowed disabled:[background:var(--line)] disabled:text-ink-faint disabled:shadow-none"
            >
              {busy ? (
                <>
                  <Spinner className="h-4 w-4" /> Finding land…
                </>
              ) : (
                <>
                  <Icon name="search" /> Find land
                </>
              )}
            </button>
            <p className="mt-2 text-center text-xs text-ink-faint">Checks listing sites and maps; can take a couple of minutes.</p>
          </div>
        </form>
      </aside>

      {/* Results */}
      <main className="min-w-0 flex-1 p-4 sm:p-6 lg:p-8">
        {!started && (
          <EmptyState title="No search yet" body="Choose a location and land types, then select Find land. Listings for sale and other matching land will appear here." />
        )}

        {started && (
          <div aria-live="polite">
            <div className={`mb-5 grid gap-3 ${noMapped ? "grid-cols-2" : "grid-cols-3"}`}>
              {[
                ["For sale", listingsLoading && !saleCount ? null : listingsError ? "—" : saleCount, "text-ink"],
                ["With price", listingsLoading && !saleCount ? null : listingsError ? "—" : priced.length, "text-primary-ink"],
                !noMapped && ["Other land", loading ? null : error ? "—" : shown.length, "text-accent-ink"],
              ].filter(Boolean).map(([label, value, tone]) => (
                <div key={label} className="rounded-xl border border-line bg-surface px-4 py-3">
                  <div className="truncate text-xs font-medium text-ink-faint">{label}</div>
                  <div className={`mt-0.5 text-2xl font-bold tabular-nums ${tone}`}>
                    {value === null ? <Spinner className="mt-1.5 h-5 w-5 text-ink-faint" /> : value}
                  </div>
                </div>
              ))}
            </div>

            <div role="tablist" aria-label="Result type" className="mb-4 flex gap-1 border-b border-line">
              {[
                { id: "sale", label: "For sale", icon: "list", count: saleCount, pending: listingsLoading, failed: Boolean(listingsError) },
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

            {activeView === "sale" && (
              <ListingsPanel
                data={listings}
                loading={listingsLoading}
                error={listingsError}
                onRetry={() => loadListings(listingsSearch.loc, listingsSearch.landTypes)}
                placeName={searchedPlace}
                channel={channel}
                setChannel={setChannel}
              />
            )}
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

function ListingsPanel({ data, loading, error, onRetry, placeName, channel, setChannel }) {
  const all = data?.listings || [];
  const channels = (data?.channels || []).filter((c) => c.count > 0);
  const rows = channel === "all" ? all : all.filter((l) => l.channel === channel);

  const waiting = data?.pending?.length ? data.pending : CHANNELS.map((c) => c.name);
  const waitingText = `Checking ${waiting.join(", ").replace(/, ([^,]*)$/, " and $1")} for land in ${placeName}…`;
  if (error) return <ErrorBox title="Listing search failed" message={error} onRetry={onRetry} />;
  if (!data || (loading && !all.length)) return loading ? <Loading text={`${waitingText} This can take a couple of minutes.`} /> : null;

  return (
    <section>
      <p className="text-sm text-ink-soft">
        Land on the market in <span className="font-semibold text-ink">{placeName}</span>, with price, size and zoning as shown on each site.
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

      {loading && (
        <p className="mt-2 flex items-center gap-2 text-xs text-ink-faint">
          <Spinner className="h-3.5 w-3.5" /> Still {waitingText.charAt(0).toLowerCase() + waitingText.slice(1)}
        </p>
      )}

      {all.length === 0 ? (
        <div className="mt-4">
          <EmptyState title="No listings found" body="None of the listing sites returned land here. Try the city name or a nearby larger city." />
        </div>
      ) : (
        <div className="mt-4 overflow-hidden rounded-xl border border-line bg-surface">
          {/* Table when there is room; cards on phones and beside the sidebar on smaller laptops */}
          <table className="hidden w-full text-sm sm:table lg:hidden xl:table">
            <thead className="bg-muted text-left text-xs text-ink-soft">
              <tr>
                <th className="px-4 py-2.5 font-semibold">Property</th>
                <th className="w-px whitespace-nowrap px-4 py-2.5 text-right font-semibold">Price</th>
                <th className="w-px whitespace-nowrap px-4 py-2.5 font-semibold">Size</th>
                <th className="w-[20%] px-4 py-2.5 font-semibold">Zoning</th>
                <th className="w-px whitespace-nowrap px-4 py-2.5 font-semibold">Source</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((l) => (
                <tr key={`${l.channel}-${l.url}-${l.title}`} className="border-t border-line align-top hover:bg-primary-soft/50">
                  <td className="px-4 py-3 font-medium text-ink">{l.title}</td>
                  <td className="whitespace-nowrap px-4 py-3 text-right font-semibold tabular-nums">{l.price || <Faint>Not listed</Faint>}</td>
                  <td className="whitespace-nowrap px-4 py-3">{l.size || <Faint>–</Faint>}</td>
                  <td className="px-4 py-3">{l.zoning || <Faint>Not stated</Faint>}</td>
                  <td className="whitespace-nowrap px-4 py-3">
                    <a href={l.url} target="_blank" rel="noreferrer" className="font-medium text-primary-ink hover:underline">
                      {l.channel} ↗
                    </a>
                    {!l.exactLink && <div className="text-xs text-ink-faint">search page</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <ul className="divide-y divide-line sm:hidden lg:block xl:hidden">
            {rows.map((l) => (
              <li key={`${l.channel}-${l.url}-${l.title}`} className="p-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="font-medium text-ink">{l.title}</div>
                  <div className="whitespace-nowrap font-semibold tabular-nums">{l.price || <Faint>No price</Faint>}</div>
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-soft">
                  {l.size && <span>{l.size}</span>}
                  <span>Zoning: {l.zoning || "not stated"}</span>
                  <a href={l.url} target="_blank" rel="noreferrer" className="font-medium text-primary-ink">
                    {l.channel} ↗
                  </a>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      <p className="mt-3 text-xs text-ink-faint">
        Values come from each listing site and can be out of date; confirm price and zoning on the source before acting.
        {data.aiError && " AI extraction is unavailable right now, so only single-listing pages are shown."}
      </p>
    </section>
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
