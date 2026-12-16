// Land search backed by free OpenStreetMap services (no API key):
//  - Nominatim for location search (city / county / area)
//  - Overpass for land polygons tagged with a landuse inside that area
// Both services ask for a descriptive User-Agent and light usage.

const USER_AGENT = "offeringmemo-analysis-land-search/0.1";
const NOMINATIM_URL = "https://nominatim.openstreetmap.org/search";
// Public Overpass instances, tried in order (set OVERPASS_URL to use your own).
const OVERPASS_URLS = process.env.OVERPASS_URL
  ? [process.env.OVERPASS_URL]
  : [
      "https://overpass-api.de/api/interpreter",
      "https://overpass.kumi.systems/api/interpreter",
      "https://overpass.private.coffee/api/interpreter",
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

export async function searchLocations(query) {
  const params = new URLSearchParams({
    q: query,
    format: "jsonv2",
    addressdetails: "1",
    limit: "8",
  });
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
    }));
}

const slug = (s) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

// Links to listing sites where users can see asking prices and zoning for a
// location. We only link out: these sites have no public API and bar scraping.
export function listingLinks(loc) {
  if (!loc || loc.country !== "us" || !loc.stateCode) return [];
  const place = loc.city || loc.county;
  if (!place) return [];
  const st = loc.stateCode.toLowerCase();
  const p = slug(place);
  const links = [
    { name: "LoopNet", note: "Land for sale", url: `https://www.loopnet.com/search/land/${p}-${st}/for-sale/` },
    { name: "Crexi", note: "Land listings", url: `https://www.crexi.com/properties?types%5B%5D=Land&term=${encodeURIComponent(`${place}, ${loc.stateCode}`)}` },
    { name: "Zillow", note: "Lots & land", url: `https://www.zillow.com/${p}-${st}/land/` },
  ];
  if (loc.state) {
    links.push({
      name: "LandWatch",
      note: "Rural land",
      url: `https://www.landwatch.com/${slug(loc.state)}-land-for-sale/${p}`,
    });
  }
  return links;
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
// How long to keep retrying busy servers before giving up.
const OVERPASS_BUDGET_MS = 90 * 1000;
const BUSY = [429, 502, 503, 504];

async function overpass(query) {
  const started = Date.now();
  let lastStatus = null;
  for (let round = 0; ; round++) {
    for (const url of OVERPASS_URLS) {
      const left = OVERPASS_BUDGET_MS - (Date.now() - started);
      if (left < 5000) break;
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "User-Agent": USER_AGENT, "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ data: query }),
          signal: AbortSignal.timeout(Math.min(45000, left)),
        });
        lastStatus = res.status;
        // Broken mirrors answer 200 with an HTML error page, so require JSON.
        if (res.ok) return JSON.parse(await res.text());
      } catch {
        // Timeout, network error or HTML instead of JSON: try the next server.
      }
    }
    const wait = [3000, 6000, 10000, 15000][Math.min(round, 3)];
    if (Date.now() - started + wait > OVERPASS_BUDGET_MS - 5000) break;
    await new Promise((r) => setTimeout(r, wait));
  }
  throw new Error(
    lastStatus === null || BUSY.includes(lastStatus) || lastStatus === 200
      ? "The map data service is busy right now. Try again in a minute, or pick a smaller area or fewer land types."
      : `Land search failed (${lastStatus})`
  );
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
