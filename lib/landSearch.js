// Land search backed by free OpenStreetMap services (no API key):
//  - Nominatim for location search (city / county / area)
//  - Overpass for land polygons tagged with a landuse inside that area
// Both services ask for a descriptive User-Agent and light usage.

const USER_AGENT = "offeringmemo-analysis-land-search/0.1";
const NOMINATIM_URL = "https://nominatim.openstreetmap.org/search";
// Public Overpass instances, asked at the same time; the first good answer
// wins (set OVERPASS_URL to use your own). overpass-api.de's z and lz4 servers
// are separate machines with their own load. kumi.systems and private.coffee
// were dropped: in December 2026 both answered every query with a database error.
const OVERPASS_URLS = process.env.OVERPASS_URL
  ? [process.env.OVERPASS_URL]
  : [
      "https://overpass-api.de/api/interpreter",
      "https://z.overpass-api.de/api/interpreter",
      "https://lz4.overpass-api.de/api/interpreter",
      "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
    ];

export const LAND_TYPES = {
  vacant: { label: "Vacant / undeveloped", tags: ["brownfield", "greenfield", "vacant"] },
  commercial: { label: "Commercial / retail", tags: ["commercial", "retail"] },
  industrial: { label: "Industrial", tags: ["industrial"] },
  residential: { label: "Residential", tags: ["residential"] },
  agricultural: { label: "Agricultural", tags: ["farmland", "meadow", "orchard"] },
  construction: { label: "Under construction", tags: ["construction"] },
};

// Only places in the USA and Canada can be searched.
const COUNTRIES = ["us", "ca"];

// bbox: [south, north, west, east] of a place whose results should come first.
export async function searchLocations(query, bbox) {
  const params = new URLSearchParams({
    q: query,
    format: "jsonv2",
    addressdetails: "1",
    countrycodes: COUNTRIES.join(","),
    limit: "8",
  });
  if (bbox) params.set("viewbox", [bbox[2], bbox[1], bbox[3], bbox[0]].join(","));
  const res = await fetch(`${NOMINATIM_URL}?${params}`, {
    headers: { "User-Agent": USER_AGENT, "Accept-Language": "en" },
  });
  if (!res.ok) throw new Error(`Location search failed (${res.status})`);
  const rows = await res.json();
  return rows
    .filter((r) => r.osm_type === "relation" || r.boundingbox)
    .map((r) => ({
      id: `${r.osm_type}:${r.osm_id}`,
      osmType: r.osm_type,
      osmId: Number(r.osm_id),
      name: r.display_name,
      kind: r.addresstype || r.type,
      lat: Number(r.lat),
      lon: Number(r.lon),
      bbox: r.boundingbox.map(Number), // [south, north, west, east]
      city: r.address?.city || r.address?.town || r.address?.village || null,
      county: r.address?.county || null,
      state: r.address?.state || null,
      stateCode: (r.address?.["ISO3166-2-lvl4"] || "").split("-")[1] || null,
      country: r.address?.country_code || null,
      address: postalAddress(r.address),
    }));
}

// "6916 River Road Pike, Nashville, TN 37209" from Nominatim's address parts,
// or null for a place without a street.
function postalAddress(a = {}) {
  if (!a.road) return null;
  const state = (a["ISO3166-2-lvl4"] || "").split("-")[1] || a.state;
  return [
    [a.house_number, a.road].filter(Boolean).join(" "),
    a.city || a.town || a.village || a.county,
    [state, a.postcode].filter(Boolean).join(" "),
  ].filter(Boolean).join(", ");
}

// How OpenStreetMap classes roads, in words the AI scoring understands.
const ROAD_KINDS = {
  motorway: "interstate / freeway",
  trunk: "major highway",
  primary: "major road",
  secondary: "main road",
  tertiary: "connecting road",
  residential: "residential street",
  living_street: "residential street",
  unclassified: "minor road",
  service: "service road or driveway",
};

async function reverse(lat, lon, zoom) {
  const params = new URLSearchParams({ lat: lat.toFixed(6), lon: lon.toFixed(6), zoom, format: "jsonv2", addressdetails: "1" });
  const res = await fetch(`https://nominatim.openstreetmap.org/reverse?${params}`, {
    headers: { "User-Agent": USER_AGENT, "Accept-Language": "en" },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`Could not look up this spot (${res.status})`);
  return res.json();
}

// The nearest address and road at a pin. The address has a street number only
// if the map has one close by, and that can still be a neighbour's.
export async function describePoint(lat, lon) {
  const r = await reverse(lat, lon, "17");
  const a = r.address || {};
  if (!COUNTRIES.includes(a.country_code)) throw new Error("Only places in the USA and Canada are covered");
  // The map service allows one lookup a second.
  await new Promise((done) => setTimeout(done, 1100));
  const near = await reverse(lat, lon, "18").catch(() => null);
  const { house_number, ...street } = a;
  const kind = r.category === "highway" ? ROAD_KINDS[String(r.type).replace(/_link$/, "")] : null;
  return {
    address: (near?.address?.house_number && postalAddress(near.address)) || postalAddress(street) || r.display_name,
    country: a.country_code,
    road: kind ? `${a.road || "unnamed road"} (${kind})` : null,
  };
}

// Points to look up around a place: distance in km and compass direction. Two
// distances, so small counties next to a city are not stepped over.
const NEARBY_POINTS = [[20, 45], [20, 135], [20, 225], [20, 315], [35, 0], [35, 90], [35, 180], [35, 270]];
const nearbyCache = new Map();

// The counties found around a point, as
// [{ county, state }] with the most often found first. Can include the county
// the point itself is in.
export async function nearbyCounties(lat, lon) {
  const cacheKey = `${lat.toFixed(2)},${lon.toFixed(2)}`;
  if (nearbyCache.has(cacheKey)) return nearbyCache.get(cacheKey);
  const found = new Map();
  let answered = 0;
  for (const [i, [km, degrees]] of NEARBY_POINTS.entries()) {
    if (i) await new Promise((r) => setTimeout(r, 1100));
    const angle = (degrees * Math.PI) / 180;
    const params = new URLSearchParams({
      lat: (lat + (km / 111) * Math.cos(angle)).toFixed(4),
      lon: (lon + (km / (111 * Math.cos((lat * Math.PI) / 180))) * Math.sin(angle)).toFixed(4),
      zoom: "8",
      format: "jsonv2",
      addressdetails: "1",
    });
    const res = await fetch(`https://nominatim.openstreetmap.org/reverse?${params}`, {
      headers: { "User-Agent": USER_AGENT, "Accept-Language": "en" },
      signal: AbortSignal.timeout(6000),
    }).catch(() => null);
    const data = res?.ok ? await res.json().catch(() => null) : null;
    if (!data) continue;
    answered += 1;
    // Points at sea or across another border have no usable county.
    const a = data.address || {};
    if (!a.county || !COUNTRIES.includes(a.country_code)) continue;
    const state = (a["ISO3166-2-lvl4"] || "").split("-")[1] || a.state || "";
    const key = `${a.county}|${state}`;
    found.set(key, { county: a.county, state, n: (found.get(key)?.n || 0) + 1 });
  }
  if (!answered) throw new Error("Could not look up nearby counties");
  const counties = [...found.values()].sort((x, y) => y.n - x.n).map(({ county, state }) => ({ county, state }));
  nearbyCache.set(cacheKey, counties);
  return counties;
}

const townCache = new Map();

// How far towns ("Dimsdale, AB") are from a point, in miles, as { town: miles }.
// A town the map service does not know, or fails on, is left out.
export async function townDistances(lat, lon, towns) {
  const rad = Math.PI / 180;
  const miles = (p) => {
    const h = Math.sin(((p.lat - lat) * rad) / 2) ** 2 + Math.cos(lat * rad) * Math.cos(p.lat * rad) * Math.sin(((p.lon - lon) * rad) / 2) ** 2;
    return 3959 * 2 * Math.asin(Math.sqrt(h));
  };
  const distances = {};
  let asked = 0;
  for (const town of towns) {
    if (!townCache.has(town)) {
      if (asked++) await new Promise((r) => setTimeout(r, 1100));
      const params = new URLSearchParams({ q: town, format: "jsonv2", limit: "1", countrycodes: COUNTRIES.join(",") });
      const res = await fetch(`${NOMINATIM_URL}?${params}`, {
        headers: { "User-Agent": USER_AGENT, "Accept-Language": "en" },
        signal: AbortSignal.timeout(5000),
      }).catch(() => null);
      const rows = res?.ok ? await res.json().catch(() => null) : null;
      if (!rows) continue;
      townCache.set(town, rows[0] ? { lat: Number(rows[0].lat), lon: Number(rows[0].lon) } : null);
    }
    const found = townCache.get(town);
    if (found) distances[town] = Math.round(miles(found));
  }
  return distances;
}

// Per-parcel links for checking zoning and value at the exact spot.
// Regrid's map ignores coordinates in the URL, but its search page lists the
// tax parcels at a lat/long, each linking to the parcel's own page.
export function parcelLinks(land) {
  if (land.lat == null) return [];
  const point = `${land.lat.toFixed(6)},${land.lon.toFixed(6)}`;
  return [
    { name: "Regrid", note: "Zoning & assessed value", url: `https://app.regrid.com/search?query=${encodeURIComponent(point)}&context=%2Fus` },
    { name: "Google Maps", note: "Map", url: `https://www.google.com/maps/search/?api=1&query=${land.lat},${land.lon}` },
  ];
}

function buildQuery({ osmType, osmId, bbox, types, limit }) {
  const tags = types.flatMap((t) => LAND_TYPES[t]?.tags || []);
  const regex = `^(${tags.join("|")})$`;
  let scope;
  let header = "";
  if (osmType === "relation") {
    header = `area(${3600000000 + osmId})->.a;`;
    scope = "(area.a)";
  } else {
    const [s, n, w, e] = bbox;
    scope = `(${s},${w},${n},${e})`;
  }
  return `[out:json][timeout:40];${header}(way["landuse"~"${regex}"]${scope};relation["landuse"~"${regex}"]${scope};);out tags center geom ${limit};`;
}

// Approximate polygon area in square metres (spherical shoelace).
function polygonArea(geometry) {
  if (!geometry || geometry.length < 3) return 0;
  const R = 6378137;
  const rad = Math.PI / 180;
  let sum = 0;
  for (let i = 0; i < geometry.length; i++) {
    const a = geometry[i];
    const b = geometry[(i + 1) % geometry.length];
    sum += (b.lon - a.lon) * rad * (2 + Math.sin(a.lat * rad) + Math.sin(b.lat * rad));
  }
  return Math.abs((sum * R * R) / 2);
}

function areaOf(el) {
  if (el.geometry) return polygonArea(el.geometry);
  if (el.members) {
    return el.members.reduce((acc, m) => {
      const a = polygonArea(m.geometry);
      return m.role === "inner" ? acc - a : acc + a;
    }, 0);
  }
  return 0;
}

function typeFor(landuse) {
  return Object.keys(LAND_TYPES).find((k) => LAND_TYPES[k].tags.includes(landuse)) || "other";
}

// Land use changes slowly, so keep results for a day: repeat searches then
// skip the public Overpass servers, which are often at capacity.
const LANDS_CACHE_MS = 24 * 60 * 60 * 1000;
const landsCache = new Map();
// How long to keep retrying busy servers before giving up; stays under the
// API route's maxDuration.
const OVERPASS_BUDGET_MS = 100 * 1000;
const BUSY = [429, 502, 503, 504];

// One Overpass request; rejects unless the server answers with JSON (broken
// mirrors answer 200 with an HTML error page).
async function overpassAt(url, query, signal) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "User-Agent": USER_AGENT, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ data: query }),
    signal,
  });
  const text = await res.text();
  if (!res.ok) throw Object.assign(new Error(`Overpass ${res.status}`), { status: res.status });
  return JSON.parse(text);
}

// Asks every server at once and keeps the first good answer; busy servers are
// asked again after a short wait, until the time budget runs out.
async function overpass(query) {
  const started = Date.now();
  const done = new AbortController();
  let lastStatus = null;
  const tryServer = async (url) => {
    for (let round = 0; ; round++) {
      const left = OVERPASS_BUDGET_MS - (Date.now() - started);
      if (left < 5000) throw new Error("out of time");
      try {
        return await overpassAt(url, query, AbortSignal.any([done.signal, AbortSignal.timeout(Math.min(60000, left))]));
      } catch (err) {
        if (done.signal.aborted) throw err;
        lastStatus = err.status ?? lastStatus;
        // A database error or bad JSON will not fix itself on retry.
        if (err instanceof SyntaxError) throw err;
      }
      const wait = [3000, 6000, 10000][Math.min(round, 2)];
      if (Date.now() - started + wait > OVERPASS_BUDGET_MS - 5000) throw new Error("out of time");
      await new Promise((r) => setTimeout(r, wait));
    }
  };
  try {
    return await Promise.any(OVERPASS_URLS.map(tryServer));
  } catch {
    throw new Error(
      lastStatus === null || BUSY.includes(lastStatus)
        ? "The map data service is busy right now. Try again in a minute, or pick a smaller area or fewer land types."
        : `Land search failed (${lastStatus})`
    );
  } finally {
    done.abort();
  }
}

export async function findLands({ osmType, osmId, bbox, types, limit = 200 }) {
  const query = buildQuery({ osmType, osmId, bbox, types, limit });
  const hit = landsCache.get(query);
  if (hit && Date.now() - hit.at < LANDS_CACHE_MS) return hit.lands;
  const data = await overpass(query);
  const lands = data.elements
    .map((el) => {
      const sqm = areaOf(el);
      const t = el.tags || {};
      const center = el.center || (el.bounds && {
        lat: (el.bounds.minlat + el.bounds.maxlat) / 2,
        lon: (el.bounds.minlon + el.bounds.maxlon) / 2,
      });
      const address = [t["addr:housenumber"], t["addr:street"], t["addr:city"]].filter(Boolean).join(" ");
      return {
        id: `${el.type}/${el.id}`,
        name: t.name || null,
        landuse: t.landuse,
        type: typeFor(t.landuse),
        address: address || null,
        owner: t.owner || t.operator || null,
        acres: sqm ? +(sqm / 4046.856).toFixed(2) : null,
        sqft: sqm ? Math.round(sqm * 10.7639) : null,
        lat: center?.lat ?? null,
        lon: center?.lon ?? null,
        osmUrl: `https://www.openstreetmap.org/${el.type}/${el.id}`,
      };
    })
    .sort((a, b) => (b.acres || 0) - (a.acres || 0));
  landsCache.set(query, { at: Date.now(), lands });
  return lands;
}
