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
const key = (l) => `${squash(l.title).slice(0, 30)}|${digits(l.price)}`;

// perChannel: [{ channel, listings, error }]. Drops duplicates across sites and
// puts rows with a price, then with zoning, first.
export function mergeListings(perChannel) {
  const seen = new Set();
  return perChannel
    .flatMap((c) => c.listings || [])
    .filter((l) => {
      if (COUNTY_ONLY.test(l.title)) return false;
      const k = key(l);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) => Number(Boolean(b.price)) - Number(Boolean(a.price)) || Number(Boolean(b.zoning)) - Number(Boolean(a.zoning)));
}
