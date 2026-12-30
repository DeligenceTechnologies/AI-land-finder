import { parseAcres } from "./landSize";

// Shared by the server and the browser: the listing sites we search, and how
// rows from different sites are combined into one list.

// listing: what the path of a single listing's page looks like, for sites read
// through OpenAI's web search (see webListings.js). tavily: also searched, or
// searched instead, through Tavily. countries: where the site has listings.
// main: read in every search, once each, because a site read through OpenAI
// costs about 10,000 tokens. The others gave the fewest good matches and are not
// searched; add main to one to include it.
export const CHANNELS = [
  { id: "loopnet", main: true, name: "LoopNet", domain: "loopnet.com", tavily: true, countries: ["us", "ca"] },
  { id: "crexi", main: true, name: "Crexi", domain: "crexi.com", tavily: true, listing: /\/properties\/\d+/, countries: ["us"] },
  { id: "propertyshark", main: true, name: "PropertyShark", domain: "propertyshark.com", listing: /\/cre\/commercial-property\/us\/[a-z]{2}\/[^/]+\/[^/]*\d*[^/]*$/, countries: ["us"] },
  { id: "landwatch", name: "LandWatch", domain: "landwatch.com", tavily: true, listing: /\/pid\/\d+/, countries: ["us"] },
  { id: "landandfarm", name: "LandAndFarm", domain: "landandfarm.com", listing: /\/property\/./, countries: ["us"] },
  { id: "landsearch", main: true, name: "LandSearch", domain: "landsearch.com", tavily: true, listing: /\/properties\/[^/]+\/\d+/, countries: ["us"] },
  { id: "compass", main: true, name: "Compass", domain: "compass.com", listing: /\/homedetails\/./, countries: ["us"] },
  { id: "redfin", name: "Redfin", domain: "redfin.com", listing: /\/home\/\d+/, countries: ["us"] },
  { id: "zillow", main: true, name: "Zillow", domain: "zillow.com", tavily: true, countries: ["us", "ca"] },
  { id: "realtorca", main: true, name: "Realtor.ca", domain: "realtor.ca", tavily: true, listing: /\/real-estate\/\d+/, countries: ["ca"] },
  { id: "spacelist", main: true, name: "Spacelist", domain: "spacelist.ca", listing: /\/listings\/\d+/, countries: ["ca"] },
];

// The sites a search reads.
export const channelsIn = (country) => CHANNELS.filter((c) => c.main && c.countries.includes(country === "ca" ? "ca" : "us"));

const digits = (s) => String(s || "").replace(/\D/g, "");
const squash = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const COUNTY_ONLY = /^[A-Za-z .]+ County(, [A-Z]{2})?$/i;
// "2.9 Acres of Improved Commercial Land for Sale in Franklin": a size, not an address.
const UNNAMED = /^[\d.,]+\s*(?:acres?|ac)\s+of\b/i;
const titleKey = (l) => `${squash(l.title).slice(0, 30)}|${digits(l.price)}`;

// Street words written differently on each site ("Street" / "St", "Highway" / "Hwy").
const STREET_WORDS = {
  street: "st", avenue: "ave", av: "ave", road: "rd", drive: "dr", boulevard: "blvd", highway: "hwy",
  parkway: "pkwy", pky: "pkwy", lane: "ln", court: "ct", place: "pl", terrace: "ter", circle: "cir",
  pike: "pike", turnpike: "tpke", route: "rte", rt: "rte", north: "n", south: "s", east: "e", west: "w",
  northeast: "ne", northwest: "nw", southeast: "se", southwest: "sw",
};

// "0 Haley Street, Boston, MA 02131" and "0 Haley St, Boston" both give
// "0 haley st"; "1101/1105 Laut Ave" counts as 1101. Only titles that start with a street number have one.
export function streetAddress(title) {
  const street = String(title || "").split(",")[0].toLowerCase().replace(/[.#]/g, " ").trim();
  const m = street.match(/^(\d+[a-z]?(?:\s*-\s*\d+)?)(?:\s*\/\s*\d+)?\s+(.+)$/);
  if (!m) return null;
  const words = m[2].split(/\s+/).filter(Boolean).map((w) => STREET_WORDS[w] || w);
  return words.length ? `${m[1].replace(/\s+/g, "")} ${words.join(" ")}` : null;
}

const close = (a, b, within) => a == null || b == null || Math.abs(a - b) <= within * Math.max(a, b);
const priceOf = (l) => (digits(l.price) ? Number(digits(l.price)) : null);

// The street address in a listing's own link, as slug words:
// ".../3201-carl-rd-franklin-tn-37064/4976408" -> "3201 carl rd franklin tn 37064".
function linkAddress(l) {
  if (!l.exactLink) return null;
  const slug = l.url.toLowerCase().split(/[?#]/)[0].split("/").find((s) => /^\d+-.*-[a-z]{2}-\d{5}$/.test(s));
  return slug ? slug.split("-").map((w) => STREET_WORDS[w] || w).join(" ") : null;
}

// The listing's own page, without tracking parameters; null for a row that only
// links to the search page it was read from.
const ownPage = (l) => (l.exactLink ? l.url.split(/[?#]/)[0].replace(/\/$/, "").toLowerCase() : null);

// A row that gives neither price nor size.
const blank = (l) => priceOf(l) == null && parseAcres(l.size) == null;

// True if two rows are the same site:
//  - they link to the same listing page, or
//  - they have the same street address, and price and size agree (within 5%)
//    where both give them. "0 Main St" style addresses are common for vacant
//    land, so those also need a price or size to agree on, unless one row gives
//    neither, or
//  - on different portals, one has no address ("2 Acres of Commercial Land"),
//    but price and size are the same.
function sameSite(a, b) {
  if (ownPage(a) && ownPage(a) === ownPage(b)) return true;
  const pa = priceOf(a), pb = priceOf(b), sa = parseAcres(a.size), sb = parseAcres(b.size);
  if (!close(pa, pb, 0.05) || !close(sa, sb, 0.05)) return false;
  const both = (pa != null && pb != null) || (sa != null && sb != null);
  const addrA = streetAddress(a.title), addrB = streetAddress(b.title);
  if (addrA && addrB && !UNNAMED.test(a.title) && !UNNAMED.test(b.title)) return addrA === addrB && (both || !/^0\b/.test(addrA) || blank(a) || blank(b));

  if (a.channel === b.channel || UNNAMED.test(a.title) === UNNAMED.test(b.title)) return false;
  if (pa == null || pa !== pb || sa == null || !close(sa, sb, 0.01) || sb == null) return false;
  const [unnamed, named] = UNNAMED.test(a.title) ? [a, b] : [b, a];
  const link = linkAddress(unnamed), addr = streetAddress(named.title);
  return !link || Boolean(addr && link.startsWith(`${addr} `));
}

// perChannel: [{ channel, listings, error }]. Combines rows for the same site
// into one (alsoOn lists the other portals and links), filling in details one
// row left out, then puts rows with a price, then with zoning, first.
export function mergeListings(perChannel) {
  const seen = new Set();
  const kept = [];
  for (const l of perChannel.flatMap((c) => c.listings || [])) {
    if (COUNTY_ONLY.test(l.title)) continue;
    const twin = kept.find((m) => sameSite(m, l));
    if (!twin) {
      // Nothing to rate it on: no price, size, zoning or description.
      if (blank(l) && !l.zoning && !l.details) continue;
      const k = titleKey(l);
      if (seen.has(k)) continue;
      seen.add(k);
      kept.push({ ...l, alsoOn: [...(l.alsoOn || [])] });
      continue;
    }
    // l may itself be a row merged earlier (alsoOn is kept).
    for (const o of [{ channel: l.channel, url: l.url }, ...(l.alsoOn || [])]) {
      if (o.channel !== twin.channel && !twin.alsoOn.some((x) => x.channel === o.channel)) twin.alsoOn.push(o);
    }
    for (const f of ["price", "size", "zoning", "type", "details"]) if (!twin[f] && l[f]) twin[f] = l[f];
  }
  return kept.sort(
    (a, b) => Number(Boolean(b.price)) - Number(Boolean(a.price)) || Number(Boolean(b.zoning)) - Number(Boolean(a.zoning))
  );
}

export const zipIn = (s) => String(s || "").match(/\b(\d{5})(?:-\d{4})?\s*$|\b([a-z]\d[a-z])\s?\d[a-z]\d\s*$/i)?.slice(1).find(Boolean)?.toLowerCase();

// Vacant land often has no street number: "State Rd, Bourne" or "0 State Road,
// Bourne" -> ["state", "rd"]; null for an address with a number.
export function unnumberedStreet(title) {
  const words = String(title || "").split(",")[0].toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().replace(/^0+ /, "").split(" ");
  return words.length > 1 && !/^\d+[a-z]?$/.test(words[0]) ? words.map((w) => STREET_WORDS[w] || w) : null;
}

// Whether a link or title is about land on that street without a number, in that ZIP.
export function onStreet(text, words, zip) {
  const spellings = (w) => [w, ...Object.keys(STREET_WORDS).filter((k) => STREET_WORDS[k] === w)].join("|");
  const street = words.map((w) => `(?:${spellings(w)})`).join("[^a-z0-9]+");
  const s = String(text || "").toLowerCase();
  return s.replace(/\s/g, "").includes(zip) && new RegExp(`(?:^|[^a-z0-9\\s-]\\s*)(?:0+[^a-z0-9]+)?${street}(?![a-z0-9])`).test(s);
}

// True if two titles give the same street address in the same town. Without a
// street number they must also give the same ZIP.
export function sameAddress(a, b) {
  const [open, other] = [unnumberedStreet(a), unnumberedStreet(b)];
  if (open || other) return Boolean(open && other && zipIn(a)) && zipIn(a) === zipIn(b) && open.join(" ") === other.join(" ");
  const street = streetAddress(a);
  if (!street || street !== streetAddress(b)) return false;
  if (zipIn(a) && zipIn(b)) return zipIn(a) === zipIn(b);
  const town = (t) => townOf(t)?.split(",")[0].toLowerCase();
  return Boolean(town(a)) && town(a) === town(b);
}

// True if the row is listed on that portal, directly or as a duplicate.
export const listedOn = (l, channel) => l.channel === channel || (l.alsoOn || []).some((o) => o.channel === channel);

// The town in a listing's address, as "Dimsdale, AB"; null if it has none.
// "25 Range Road 72A, Dimsdale, AB T0H 1S0", "4 Elm St, Stow, Massachusetts 01775".
export function townOf(title) {
  const parts = String(title || "").split(",").map((p) => p.trim());
  for (let i = parts.length - 1; i > 0; i--) {
    const state = parts[i].replace(/\s+(\d{5}(-\d{4})?|[A-Z]\d[A-Z]\s?\d[A-Z]\d)$/i, "");
    if (!/^([A-Z]{2}|[A-Z][a-z]+( [A-Z][a-z]+){0,2})$/.test(state) || /^(US|USA|Canada|United States)$/.test(state)) continue;
    const town = parts[i - 1].replace(/^Rural\s+/i, "");
    return !town || /\d/.test(town) ? null : `${town}, ${state}`;
  }
  return null;
}
