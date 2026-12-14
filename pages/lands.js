import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { LAND_TYPES, listingLinks, parcelLinks } from "@/lib/landSearch";

export default function LandsPage() {
  const [query, setQuery] = useState("");
  const [suggestions, setSuggestions] = useState([]);
  const [searching, setSearching] = useState(false);
  const [location, setLocation] = useState(null);
  const [types, setTypes] = useState(["vacant", "commercial", "industrial"]);
  const [lands, setLands] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [minAcres, setMinAcres] = useState("");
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
      try {
        const res = await fetch(`/api/lands/locations?q=${encodeURIComponent(query)}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error);
        setSuggestions(data.locations);
      } catch (e) {
        setError(e.message || "Location search failed");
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
    setLands(null);
    setError("");
  }

  const toggleType = (t) => setTypes((cur) => (cur.includes(t) ? cur.filter((x) => x !== t) : [...cur, t]));

  async function findLands(e) {
    e?.preventDefault();
    if (!location) return;
    setLoading(true);
    setError("");
    setLands(null);
    try {
      const res = await fetch("/api/lands/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...location, types }),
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

  const min = parseFloat(minAcres);
  const shown = (lands || []).filter((l) => !min || (l.acres || 0) >= min);
  const sources = listingLinks(location);
  const placeName = location?.name.split(",")[0];

  return (
    <div className="flex min-h-screen flex-col text-ink">
      <header className="sticky top-0 z-20 [background:var(--header)] shadow-sm">
        <div className="flex h-14 items-center justify-between px-4 sm:px-6">
          <span className="text-[15px] font-semibold text-white">AI Land Finder</span>
          <nav className="flex gap-4 text-sm font-medium text-white/90">
            <Link href="/" className="hover:text-white">AI site search</Link>
            <Link href="/lands" className="text-white underline underline-offset-4">Land by location</Link>
          </nav>
        </div>
      </header>

      <main className="mx-auto w-full max-w-5xl flex-1 space-y-5 p-4 sm:p-6">
        <form onSubmit={findLands} className="rounded-xl border border-line bg-surface p-5 shadow-sm sm:p-6">
          <h1 className="text-lg font-semibold">Find land by location</h1>
          <p className="mt-1 text-sm text-ink-faint">
            Search for a city, county or area, choose land types, and list the land parcels mapped there.
          </p>

          <label className="mt-5 block text-sm font-medium text-ink-soft">Location</label>
          <div className="relative mt-1.5">
            <input
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setLocation(null);
              }}
              placeholder="e.g. Nashville, Tennessee or Maricopa County"
              className="w-full rounded-lg border border-line bg-surface px-3 py-2.5 text-[15px] outline-none focus:border-primary focus:ring-2 focus:ring-primary-muted"
            />
            {searching && <span className="absolute right-3 top-3 text-xs text-ink-faint">Searching…</span>}
            {suggestions.length > 0 && (
              <ul className="absolute inset-x-0 top-full z-10 mt-1 rounded-lg border border-line bg-surface p-1 shadow-lg">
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

          {sources.length > 0 && (
            <div className="mt-4 rounded-lg border border-line bg-primary-soft p-3">
              <div className="text-sm font-medium">Price &amp; zoning for land in {placeName}</div>
              <div className="mt-2 flex flex-wrap gap-2">
                {sources.map((l) => (
                  <a key={l.name} href={l.url} target="_blank" rel="noreferrer" className="rounded-md border border-line bg-surface px-2.5 py-1.5 text-sm text-primary-ink hover:border-primary">
                    {l.name} <span className="text-ink-faint">· {l.note}</span> ↗
                  </a>
                ))}
              </div>
              <p className="mt-2 text-xs text-ink-faint">Asking prices and zoning come from these sites; they open in a new tab.</p>
            </div>
          )}

          <label className="mt-5 block text-sm font-medium text-ink-soft">Land types</label>
          <div className="mt-1.5 flex flex-wrap gap-2">
            {Object.entries(LAND_TYPES).map(([key, t]) => (
              <button
                type="button"
                key={key}
                onClick={() => toggleType(key)}
                aria-pressed={types.includes(key)}
                className={`rounded-full border px-3 py-1.5 text-sm ${types.includes(key) ? "border-primary bg-primary text-on-primary" : "border-line bg-surface text-ink-soft hover:border-primary"}`}
              >
                {t.label}
              </button>
            ))}
          </div>

          <button
            type="submit"
            disabled={!location || !types.length || loading}
            className="mt-5 rounded-lg px-5 py-2.5 text-sm font-semibold text-white shadow-sm [background:var(--cta)] disabled:opacity-50"
          >
            {loading ? "Finding land… (can take up to a minute)" : "Find land"}
          </button>
          {error && <p className="mt-3 text-sm text-rose-600">{error}</p>}
        </form>

        {lands && (
          <section className="rounded-xl border border-line bg-surface p-5 shadow-sm sm:p-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="font-semibold">
                {shown.length} parcel{shown.length === 1 ? "" : "s"} in {placeName}
                {lands.length >= 200 && <span className="ml-1 text-xs font-normal text-ink-faint">(first 200 found; narrow the area for more)</span>}
              </h2>
              <label className="text-sm text-ink-soft">
                Min acres{" "}
                <input type="number" min="0" step="0.1" value={minAcres} onChange={(e) => setMinAcres(e.target.value)} className="ml-1 w-24 rounded-md border border-line px-2 py-1" />
              </label>
            </div>

            {shown.length === 0 ? (
              <p className="mt-3 text-sm text-ink-soft">No land of these types is mapped here. Try other land types or a nearby area.</p>
            ) : (
              <div className="mt-3 overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-ink-soft">
                      <th className="px-2.5 py-2 font-medium">Parcel</th>
                      <th className="px-2.5 py-2 font-medium">Type</th>
                      <th className="px-2.5 py-2 text-right font-medium">Acres</th>
                      <th className="px-2.5 py-2 text-right font-medium">Sq ft</th>
                      <th className="px-2.5 py-2 font-medium">Price &amp; zoning</th>
                      <th className="px-2.5 py-2 font-medium">Map</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shown.map((l) => {
                      const links = Object.fromEntries(parcelLinks(l).map((x) => [x.name, x]));
                      return (
                        <tr key={l.id} className="border-t border-line align-top">
                          <td className="px-2.5 py-2.5">
                            <div className="font-medium">{l.name || "Unnamed parcel"}</div>
                            {(l.address || l.owner) && <div className="text-xs text-ink-faint">{[l.address, l.owner].filter(Boolean).join(" · ")}</div>}
                          </td>
                          <td className="px-2.5 py-2.5">
                            {LAND_TYPES[l.type]?.label || l.landuse} <span className="text-ink-faint">({l.landuse})</span>
                          </td>
                          <td className="px-2.5 py-2.5 text-right">{l.acres?.toLocaleString() ?? "–"}</td>
                          <td className="px-2.5 py-2.5 text-right">{l.sqft?.toLocaleString() ?? "–"}</td>
                          <td className="px-2.5 py-2.5">
                            {links.Regrid && (
                              <a href={links.Regrid.url} target="_blank" rel="noreferrer" title={links.Regrid.note} className="text-primary-ink hover:underline">
                                Check on Regrid ↗
                              </a>
                            )}
                          </td>
                          <td className="space-x-2 px-2.5 py-2.5">
                            {links["Google Maps"] && <a href={links["Google Maps"].url} target="_blank" rel="noreferrer" className="text-primary-ink hover:underline">Google</a>}
                            <a href={l.osmUrl} target="_blank" rel="noreferrer" className="text-primary-ink hover:underline">OSM</a>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            <p className="mt-3 text-xs text-ink-faint">
              Land data © OpenStreetMap contributors. Areas are approximate and parcels are mapped land-use areas, not official tax parcels.
              Price and zoning are shown on the linked sites (LoopNet, Crexi, Zillow, LandWatch, Regrid), not by this app.
            </p>
          </section>
        )}
      </main>
    </div>
  );
}
