import { parseAcres } from "./landSize";

// Shared by the server and the browser: the listing sites we search, and how
// rows from different sites are combined into one list.

export const CHANNELS = [
  { id: "loopnet", name: "LoopNet", domain: "loopnet.com" },
  { id: "crexi", name: "Crexi", domain: "crexi.com" },
  { id: "landwatch", name: "LandWatch", domain: "landwatch.com" },
  { id: "landsearch", name: "LandSearch", domain: "landsearch.com" },
  { id: "zillow", name: "Zillow", domain: "zillow.com" },
];

const digits = (s) => String(s || "").replace(/\D/g, "");
const squash = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const COUNTY_ONLY = /^[A-Za-z .]+ County(, [A-Z]{2})?$/i;
const titleKey = (l) => `${squash(l.title).slice(0, 30)}|${digits(l.price)}`;

// Street words written differently on each site ("Street" / "St", "Highway" / "Hwy").
const STREET_WORDS = {
  street: "st", avenue: "ave", av: "ave", road: "rd", drive: "dr", boulevard: "blvd", highway: "hwy",
  parkway: "pkwy", pky: "pkwy", lane: "ln", court: "ct", place: "pl", terrace: "ter", circle: "cir",
  pike: "pike", turnpike: "tpke", route: "rte", rt: "rte", north: "n", south: "s", east: "e", west: "w",
};

// "0 Haley Street, Boston, MA 02131" and "0 Haley St, Boston" both give
// "0 haley st". Only titles that start with a street number have one.
function streetAddress(title) {
  const street = String(title || "").split(",")[0].toLowerCase().replace(/[.#]/g, " ").trim();
  const m = street.match(/^(\d+[a-z]?(?:\s*-\s*\d+)?)\s+(.+)$/);
  if (!m) return null;
  const words = m[2].split(/\s+/).filter(Boolean).map((w) => STREET_WORDS[w] || w);
  return words.length ? `${m[1].replace(/\s+/g, "")} ${words.join(" ")}` : null;
}

const close = (a, b, within) => a == null || b == null || Math.abs(a - b) <= within * Math.max(a, b);
const priceOf = (l) => (digits(l.price) ? Number(digits(l.price)) : null);

// The same site on two portals: same street address, and price and size agree
// (within 5%) where both portals give them. "0 Main St" style addresses are
// common for vacant land, so those also need a price or size to agree on.
function sameSite(a, b) {
  const addr = streetAddress(a.title);
  if (!addr || addr !== streetAddress(b.title)) return false;
  const pa = priceOf(a), pb = priceOf(b), sa = parseAcres(a.size), sb = parseAcres(b.size);
  if (!close(pa, pb, 0.05) || !close(sa, sb, 0.05)) return false;
  if (/^0\b/.test(addr)) return (pa != null && pb != null) || (sa != null && sb != null);
  return true;
}

// perChannel: [{ channel, listings, error }]. Combines the same site listed on
// several portals into one row (alsoOn lists the other portals and links),
// filling in details one portal left out, then puts rows with a price, then
// with zoning, first.
export function mergeListings(perChannel) {
  const seen = new Set();
  const kept = [];
  for (const l of perChannel.flatMap((c) => c.listings || [])) {
    if (COUNTY_ONLY.test(l.title)) continue;
    const k = titleKey(l);
    if (seen.has(k)) continue;
    seen.add(k);
    const twin = kept.find((m) => m.channel !== l.channel && !m.alsoOn.some((o) => o.channel === l.channel) && sameSite(m, l));
    if (!twin) {
      kept.push({ ...l, alsoOn: [] });
      continue;
    }
    twin.alsoOn.push({ channel: l.channel, url: l.url });
    for (const f of ["price", "size", "zoning", "type", "details"]) if (!twin[f] && l[f]) twin[f] = l[f];
  }
  return kept.sort(
    (a, b) => Number(Boolean(b.price)) - Number(Boolean(a.price)) || Number(Boolean(b.zoning)) - Number(Boolean(a.zoning))
  );
}

// True if the row is listed on that portal, directly or as a duplicate.
export const listedOn = (l, channel) => l.channel === channel || (l.alsoOn || []).some((o) => o.channel === channel);
