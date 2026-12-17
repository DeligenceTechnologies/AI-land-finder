// Land-for-sale listings from Apify scrapers, which read the listing sites
// directly and return structured rows (price, acres, link) instead of page text.
// Actor IDs can be swapped through env vars if a scraper stops working.

const LANDWATCH_ACTOR = process.env.APIFY_LANDWATCH_ACTOR || "scrapersdelight~landwatch-land-scraper";
const CRE_ACTOR = process.env.APIFY_CRE_ACTOR || "tristana~cre-loopnet-crexi-scraper";
const MAX_RESULTS = Number(process.env.APIFY_MAX_RESULTS) || 100;
// Keeps the whole search, with its Tavily fallbacks, well inside Vercel's limit.
const RUN_TIMEOUT_SECS = 90;

// Channels these scrapers cover; the rest still come from the Tavily search.
export const APIFY_CHANNELS = ["LandWatch", "LoopNet", "Crexi"];

async function runActor(actor, input) {
  const url = `https://api.apify.com/v2/acts/${actor}/run-sync-get-dataset-items?timeout=${RUN_TIMEOUT_SECS}&clean=true`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.APIFY_API_TOKEN}` },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout((RUN_TIMEOUT_SECS + 15) * 1000),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error?.message || `Apify run failed (${res.status})`);
  return Array.isArray(data) ? data : [];
}

// Case-insensitive lookup of the first present field, for scrapers whose
// output field names are not documented.
function pick(item, names) {
  const keys = Object.keys(item);
  for (const name of names) {
    const k = keys.find((key) => key.toLowerCase() === name.toLowerCase());
    if (k && item[k] !== null && item[k] !== undefined && item[k] !== "") return item[k];
  }
  return null;
}

function toNumber(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const m = String(v ?? "").replace(/,/g, "").match(/\d+(?:\.\d+)?/);
  return m ? parseFloat(m[0]) : null;
}

function formatPrice(v) {
  if (v === null) return null;
  if (typeof v === "string" && v.includes("$")) return v.trim();
  const n = toNumber(v);
  return n ? `$${Math.round(n).toLocaleString("en-US")}` : null;
}

function row({ title, price, size, zoning, channel, url }) {
  const shownPrice = formatPrice(price);
  return {
    title: String(title).trim(),
    price: shownPrice,
    priceValue: shownPrice ? toNumber(shownPrice) : null,
    size: size ? String(size).trim() : null,
    zoning: zoning ? String(zoning).trim() : null,
    channel,
    url,
    exactLink: true,
  };
}

async function landwatch(where) {
  const items = await runActor(LANDWATCH_ACTOR, {
    locations: [where],
    availability: ["available"],
    maxResults: MAX_RESULTS,
  });
  return items
    .filter((i) => i.recordType !== "agent" && i.url && (!i.status || i.status === "available"))
    .map((i) => {
      const address = [i.address, i.city, i.stateCode].filter(Boolean).join(", ");
      return row({
        title: address && i.address ? address : i.title || address,
        price: i.price,
        size: i.acres ? `${i.acres} acres` : null,
        zoning: null,
        channel: "LandWatch",
        url: i.url,
      });
    });
}

const LAND_WORDS = /\b(land|lot|lots|acre|acres|acreage|parcel|vacant|pad site|development site)\b/i;

async function loopnetCrexi(place, state) {
  const items = await runActor(CRE_ACTOR, {
    city: place,
    state,
    sources: "loopnet,crexi",
    useProxy: true,
    maxListings: MAX_RESULTS,
  });
  return items.flatMap((i) => {
    const url = pick(i, ["url", "listingUrl", "link", "propertyUrl", "detailUrl"]);
    const title = pick(i, ["address", "fullAddress", "title", "name", "propertyName"]);
    if (!url || !title) return [];
    // The scraper has no property-type filter, so keep only land rows.
    const type = pick(i, ["propertyType", "type", "assetType", "category", "propertyTypes"]);
    if (!LAND_WORDS.test(type ? JSON.stringify(type) : `${title} ${url}`)) return [];
    const status = String(pick(i, ["status", "listingStatus", "listingType", "saleType"]) || "");
    if (/sold|lease|off.?market/i.test(status)) return [];
    const source = String(pick(i, ["source", "platform", "site"]) || url);
    const acres = pick(i, ["acres", "lotSizeAcres", "landAcres"]);
    return [row({
      title,
      price: pick(i, ["price", "askingPrice", "listPrice", "salePrice", "priceText"]),
      size: acres ? `${toNumber(acres)} acres` : pick(i, ["lotSize", "landArea", "size", "lotSizeText"]),
      zoning: pick(i, ["zoning", "zoningCode", "zoningDescription"]),
      channel: /crexi/i.test(source) ? "Crexi" : "LoopNet",
      url,
    })];
  });
}

// Returns one entry per channel; a failed scraper gives an error instead of throwing.
// An empty result also counts as an error: these sites often block scrapers
// (the run still "succeeds"), and the caller then falls back to Tavily.
export async function findApifyListings({ place, state }) {
  const where = state ? `${place}, ${state}` : place;
  const [lw, cre] = await Promise.allSettled([landwatch(where), loopnetCrexi(place, state)]);
  const entry = (channel, result, only) => {
    if (result.status === "rejected") return { channel, listings: [], error: result.reason.message };
    const listings = only ? result.value.filter((l) => l.channel === only) : result.value;
    return { channel, listings, error: listings.length ? null : "Scraper returned no listings" };
  };
  return [entry("LandWatch", lw), entry("LoopNet", cre, "LoopNet"), entry("Crexi", cre, "Crexi")];
}
