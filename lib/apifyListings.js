// Land-for-sale listings from Apify scrapers, which read the listing sites
// directly and return structured rows (price, acres, link) instead of page text.
// A run takes longer than Vercel lets a function live, so the browser starts the
// runs, then asks every few seconds whether each has finished.
// Actor IDs can be swapped through env vars if a scraper stops working.

const LANDWATCH_ACTOR = process.env.APIFY_LANDWATCH_ACTOR || "scrapersdelight~landwatch-land-scraper";
const CRE_ACTOR = process.env.APIFY_CRE_ACTOR || "tristana~cre-loopnet-crexi-scraper";
const MAX_RESULTS = Number(process.env.APIFY_MAX_RESULTS) || 100;
const RUN_TIMEOUT_SECS = 150;
const API = "https://api.apify.com/v2";

// Channels these scrapers cover; the rest still come from the Tavily search.
export const APIFY_CHANNELS = ["LandWatch", "LoopNet", "Crexi"];

async function apify(path, options = {}) {
  const res = await fetch(`${API}${path}`, {
    ...options,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.APIFY_API_TOKEN}` },
    signal: AbortSignal.timeout(20000),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error?.message || `Apify request failed (${res.status})`);
  return data;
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

const text = (v, max) => {
  if (v == null || v === "") return null;
  const s = (Array.isArray(v) ? v.join(", ") : typeof v === "object" ? Object.values(v).join(", ") : String(v)).replace(/\s+/g, " ").trim();
  return s ? s.slice(0, max) : null;
};

function row({ title, price, size, zoning, channel, url, type, details }) {
  const shownPrice = formatPrice(price);
  return {
    title: String(title).trim(),
    price: shownPrice,
    priceValue: shownPrice ? toNumber(shownPrice) : null,
    size: size ? String(size).trim() : null,
    zoning: zoning ? String(zoning).trim() : null,
    type: text(type, 60),
    details: text(details, 400),
    channel,
    url,
    exactLink: true,
  };
}

function parseLandwatch(items) {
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
        type: pick(i, ["types", "propertyTypes", "type", "category"]),
        details: pick(i, ["description", "summary", "shortDescription", "title"]),
      });
    });
}

const LAND_WORDS = /\b(land|lot|lots|acre|acres|acreage|parcel|vacant|pad site|development site)\b/i;

function parseLoopnetCrexi(items) {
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
      type,
      details: pick(i, ["description", "summary", "highlights", "shortDescription", "subtitle"]),
    })];
  });
}

const SCRAPERS = {
  landwatch: {
    actor: LANDWATCH_ACTOR,
    channels: ["LandWatch"],
    input: (place, state) => ({ locations: [state ? `${place}, ${state}` : place], availability: ["available"], maxResults: MAX_RESULTS }),
    parse: parseLandwatch,
  },
  cre: {
    actor: CRE_ACTOR,
    channels: ["LoopNet", "Crexi"],
    input: (place, state) => ({ city: place, state, sources: "loopnet,crexi", useProxy: true, maxListings: MAX_RESULTS }),
    parse: parseLoopnetCrexi,
  },
};

const failed = (channels, error) => channels.map((channel) => ({ channel, listings: [], error }));

// Starts every scraper without waiting for it. Returns the runs to check on,
// and an entry with an error for each channel whose scraper could not start.
export async function startApifyRuns({ place, state }) {
  const started = await Promise.all(
    Object.entries(SCRAPERS).map(async ([scraper, s]) => {
      try {
        const { data } = await apify(`/acts/${s.actor}/runs?timeout=${RUN_TIMEOUT_SECS}`, {
          method: "POST",
          body: JSON.stringify(s.input(place, state)),
        });
        return { run: { scraper, runId: data.id, channels: s.channels } };
      } catch (err) {
        return { entries: failed(s.channels, err.message) };
      }
    })
  );
  return { runs: started.filter((x) => x.run).map((x) => x.run), entries: started.flatMap((x) => x.entries || []) };
}

// Checks one run. While it runs, returns { done: false }; once it ends, one entry
// per channel. An empty result also counts as an error: these sites often block
// scrapers (the run still "succeeds"), and the browser then falls back to Tavily.
export async function checkApifyRun({ scraper, runId }) {
  const s = SCRAPERS[scraper];
  if (!s || !/^[A-Za-z0-9]{8,32}$/.test(String(runId))) throw new Error("Unknown scraper run");
  const { data: run } = await apify(`/actor-runs/${runId}`);
  if (["READY", "RUNNING"].includes(run.status)) return { done: false };
  if (run.status !== "SUCCEEDED") return { done: true, entries: failed(s.channels, `Scraper ${run.status.toLowerCase()}`) };

  const items = await apify(`/datasets/${run.defaultDatasetId}/items?clean=true&limit=${MAX_RESULTS * 2}`);
  const rows = s.parse(Array.isArray(items) ? items : []);
  return {
    done: true,
    entries: s.channels.map((channel) => {
      const listings = rows.filter((l) => l.channel === channel);
      return { channel, listings, error: listings.length ? null : "Scraper returned no listings" };
    }),
  };
}
