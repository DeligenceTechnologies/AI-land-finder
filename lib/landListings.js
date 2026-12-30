// Land-for-sale listings (price, size, zoning) from one listing site. Most sites
// are read through OpenAI's web search (webListings.js); LoopNet and Zillow, and
// sites where that finds nothing, through Tavily search with OpenAI pulling out
// each listing. LandWatch comes from an Apify scraper first when APIFY_API_TOKEN
// is set (apifyListings.js). The browser runs each site as its own short
// request, because Vercel stops a function after about a minute.
// For Tavily pages, every price, zoning code and link we return must appear in
// the source page text, so the model cannot invent them; anything unverified is dropped.

import OpenAI from "openai";
import { CHANNELS } from "@/lib/listingMerge";
import { webListings } from "@/lib/webListings";
import { zillowLots } from "@/lib/zillowPages";
import { parseAcres, parseMaxAcres, parseMinAcres } from "@/lib/landSize";

const TYPE_WORDS = {
  vacant: "vacant",
  commercial: "commercial",
  industrial: "industrial",
  residential: "residential",
  agricultural: "farm",
  construction: "development",
};

const MAX_SOURCE_CHARS = 8000;
const PAGES_PER_SITE = 6;
// Vercel stops a request after 60 seconds; reading pages must be done by then.
const REQUEST_MS = 52000;
const CACHE_MS = 60 * 60 * 1000;
const cache = new Map();

// domain: search only this site, or these if it is a list; null for the whole web.
export async function tavily(query, domain, max = PAGES_PER_SITE) {
  const res = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.TAVILY_API_KEY}` },
    body: JSON.stringify({
      query,
      ...(domain && { include_domains: [domain].flat() }),
      search_depth: "advanced",
      max_results: max,
      include_raw_content: true,
    }),
    signal: AbortSignal.timeout(20000),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 432) throw new Error("the Tavily search limit for this month is used up");
  if (!res.ok) throw new Error(data?.detail?.error || data?.error || `Search failed (${res.status})`);
  return data.results || [];
}

// Strip images and long runs of whitespace so the useful text fits the budget.
function pageText(r) {
  const raw = (r.raw_content || "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[\s*\]\([^)]*\)/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{2,}/g, "\n");
  const text = [r.title, r.content, raw].filter(Boolean).join("\n");
  return text.slice(0, MAX_SOURCE_CHARS);
}

const digits = (s) => String(s || "").replace(/\D/g, "");
const squash = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

// "$1,250,000" must appear on the page as "$1,250,000" (commas/spaces aside).
function priceIn(price, text) {
  const d = digits(price);
  return d.length >= 4 && text.replace(/[,\s]/g, "").includes(`$${d}`);
}

// Resolves a link the model copied from a page and checks it is really there.
// Checks the full page, not just the trimmed text: on search pages the listing
// links often sit past the trim.
function verifiedUrl(link, page) {
  if (!link) return null;
  try {
    const url = new URL(link, page.url);
    if (url.hostname !== new URL(page.url).hostname) return null;
    const full = `${page.text}\n${page.raw}`;
    if (!full.includes(link) && !full.includes(url.pathname)) return null;
    return isListingUrl(url.toString()) ? url.toString() : null;
  } catch {
    return null;
  }
}

// A single listing's page has a numeric listing id in its path:
// /properties/2757421/..., /Listing/.../40391862, /pid/425823170, /460910594_zpid.
// Search pages (/properties/nashville-tn, /nashville-tn/land/7_p) do not.
function isListingUrl(link) {
  try {
    return new URL(link).pathname.split("/").some((s) => /^\d{5,}(_zpid)?$/.test(s));
  } catch {
    return false;
  }
}

// "6916 River Road Pike, Nashville, TN 37209" -> "6916river": the street number
// and first street word, which survive "Road"/"Rd" style differences.
function streetKey(title) {
  const m = String(title || "").match(/^\s*(\d+[a-z]?)(?:\s*[-&]\s*\d+)?\s+([A-Za-z0-9]+)/i);
  return m ? squash(m[1] + m[2]) : null;
}

const zipOf = (s) => String(s || "").match(/\b\d{5}\b(?!.*\b\d{5}\b)/)?.[0] || null;

// Every link to a single listing in a page's markdown, with its link text
// ("$550,000 8.19 acres Davidson County", image alt text, ...).
function pageListingLinks(page) {
  const byUrl = new Map();
  const re = /\[((?:[^[\]]|\[[^\]]*\])*)\]\(([^)\s]+)\)/g;
  for (const m of (page.raw || "").matchAll(re)) {
    let url;
    try {
      url = new URL(m[2], page.url);
    } catch {
      continue;
    }
    url.hash = "";
    const href = url.toString();
    if (url.hostname !== new URL(page.url).hostname || !isListingUrl(href)) continue;
    const text = m[1].replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
    byUrl.set(href, `${byUrl.get(href) || ""} ${text}`);
  }
  return [...byUrl].map(([url, text]) => ({ url, text }));
}

// How well a link matches a listing: the street in the URL or link text, plus
// the price and size in the link text.
function linkScore(listing, link) {
  const street = streetKey(listing.title);
  const slug = squash(decodeURIComponent(new URL(link.url).pathname));
  const text = squash(link.text);
  let score = 0;
  if (street && (slug.includes(street) || text.includes(street))) score += 3;
  else if (!street && squash(listing.title).length >= 12 && (slug + text).includes(squash(listing.title).slice(0, 24))) score += 3;
  const price = digits(listing.price);
  if (price.length >= 4 && link.text.replace(/[,\s]/g, "").includes(`$${price}`)) score += 2;
  const size = parseNumber(listing.size);
  if (size && link.text.replace(/,/g, "").includes(String(size))) score += 1;
  return score;
}

// Picks the one link on the listing's page that clearly belongs to it.
function matchPageLink(listing, links) {
  const scored = links.map((l) => ({ url: l.url, score: linkScore(listing, l) })).sort((a, b) => b.score - a.score);
  const [best, next] = scored;
  if (!best || best.score < 2 || (next && next.score === best.score)) return null;
  return best.url;
}

// "308 Polk Ave, Nashville, TN 37210" -> zillow.com/homes/308-Polk-Ave,-Nashville,-TN-37210_rb/,
// which Zillow redirects to that property's own page.
function zillowAddressUrl(title) {
  const address = String(title).replace(/\s+/g, " ").trim().replace(/[^A-Za-z0-9 ,#.-]/g, "").replace(/ /g, "-");
  return `https://www.zillow.com/homes/${encodeURIComponent(address).replace(/%2C/g, ",")}_rb/`;
}

// Each lookup costs a Tavily credit.
const MAX_LOOKUPS = Number(process.env.LISTING_LOOKUPS_PER_SITE) || 3;

// Finds a listing's own page by searching the site for its address. Only
// accepts a listing page whose URL or text has the same street and ZIP (or city).
async function lookupListing(listing, channel, place) {
  const street = streetKey(listing.title);
  if (!street) return null;
  const zip = zipOf(listing.title);
  const area = zip || squash(place.split(",")[0]);
  const res = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.TAVILY_API_KEY}` },
    body: JSON.stringify({ query: listing.title, include_domains: [channel.domain], search_depth: "basic", max_results: 5 }),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) return null;
  const { results = [] } = await res.json().catch(() => ({}));
  const hit = results.find((r) => {
    if (!r.url || !isListingUrl(r.url) || /\/(sold|off-market|lease)\b/i.test(r.url)) return false;
    const hay = squash(`${decodeURIComponent(r.url)} ${r.title} ${r.content}`);
    return hay.includes(street) && hay.includes(area);
  });
  return hit?.url || null;
}

// Gives search-page rows the link to their own listing: first from the links
// on the page itself, then by looking the address up on the site.
// Address lookups are skipped once this much of the request's time is used.
const LOOKUP_CUTOFF_MS = 35000;

async function resolveListingLinks(listings, pages, channel, place, startedAt) {
  const linksByPage = new Map(pages.map((p) => [p.url, pageListingLinks(p)]));
  const allLinks = [...linksByPage.values()].flat();
  const taken = new Set(listings.filter((l) => l.exactLink).map((l) => l.url));
  const resolved = listings.map((l) => {
    if (l.exactLink) return l;
    const url = matchPageLink(l, linksByPage.get(l.url) || []) || matchPageLink(l, allLinks);
    if (!url || taken.has(url)) return l;
    taken.add(url);
    return { ...l, url, exactLink: true };
  });

  // Zillow opens a property straight from its address, no lookup needed.
  if (channel.id === "zillow") {
    return resolved.map((l) => (l.exactLink || !streetKey(l.title) ? l : { ...l, url: zillowAddressUrl(l.title), exactLink: true }));
  }

  if (!process.env.TAVILY_API_KEY || Date.now() - startedAt > LOOKUP_CUTOFF_MS) return resolved;
  const pending = resolved.filter((l) => !l.exactLink && streetKey(l.title)).slice(0, MAX_LOOKUPS);
  const found = await Promise.all(pending.map((l) => lookupListing(l, channel, place).catch(() => null)));
  const urls = new Map(pending.map((l, i) => [l, found[i]]));
  return resolved.map((l) => {
    const url = urls.get(l);
    if (!url || taken.has(url)) return l;
    taken.add(url);
    return { ...l, url, exactLink: true };
  });
}

function parseNumber(s) {
  const m = String(s || "").replace(/,/g, "").match(/\d+(?:\.\d+)?/);
  return m ? parseFloat(m[0]) : null;
}

async function extract(openai, channel, pages, place) {
  if (!pages.length) return { listings: [], tokens: 0 };
  const sources = pages.map((p, i) => `### SOURCE ${i}\nURL: ${p.url}\n${p.text}`).join("\n\n");
  const prompt = `Below are pages from ${channel.name}. List every individual land/lot property for sale in or near ${place} that the pages show.

Rules:
- Copy values exactly as written on the page. Never guess or compute.
- price: the asking price as written (e.g. "$1,250,000"), or "" if not shown (e.g. "Price Upon Request").
- size: the lot size as written (e.g. "4.02 AC", "1.5 acres", "6,098 sqft"), or "".
- zoning: the zoning code or zoning description as written (e.g. "CS", "Zoned C-2", "RS5 and CL"), or "" if the page does not state it. Land-use words like "Commercial Land" are NOT zoning.
- link: the listing's own link exactly as it appears in the page (absolute or relative path), or "" if the listing has no link on the page.
- title: the address or listing name.
- type: the property type as the page states it (e.g. "Commercial Land", "Homesite", "Farm", "Industrial"), or "".
- details: up to 2 sentences copied or closely summarised from the page about this property only: road frontage, corner, traffic, access, utilities, current use, nearby businesses, permitted uses. "" if the page says nothing specific.
- Skip sold, leased, or off-market properties and anything that is not land.

Return only JSON: {"listings":[{"source":0,"title":"","price":"","size":"","zoning":"","link":"","type":"","details":""}]}

${sources}`;

  const completion = await openai.chat.completions.create({
    model: process.env.OPENAI_MODEL || "gpt-4.1-mini",
    messages: [{ role: "user", content: prompt }],
    temperature: 0,
    response_format: { type: "json_object" },
  });
  const tokens = completion.usage?.total_tokens || 0;
  let parsed;
  try {
    parsed = JSON.parse(completion.choices?.[0]?.message?.content || "{}");
  } catch {
    return { listings: [], tokens };
  }

  const listings = (parsed.listings || []).flatMap((l) => {
    const page = pages[Number(l.source)];
    if (!page || !l.title) return [];
    const text = page.text;
    const price = l.price && priceIn(l.price, text) ? l.price.trim() : null;
    const zoning = l.zoning && squash(text).includes(squash(l.zoning)) ? l.zoning.trim() : null;
    const size = l.size && text.replace(/,/g, "").includes(String(parseNumber(l.size))) ? l.size.trim() : null;
    const listingUrl = verifiedUrl(l.link, page);
    const isListingPage = isListingUrl(page.url);
    return [{
      title: String(l.title).trim(),
      price,
      priceValue: price ? parseNumber(price) : null,
      size,
      zoning,
      type: l.type ? String(l.type).trim().slice(0, 60) : null,
      details: l.details ? String(l.details).trim().slice(0, 400) : null,
      channel: channel.name,
      url: listingUrl || page.url,
      exactLink: Boolean(listingUrl) || isListingPage,
    }];
  });
  return { listings, tokens };
}

const PRICE_RE = /\$\s?\d{1,3}(?:,\d{3})+(?!\s*\/)/;
const SIZE_RE = /(\d{1,3}(?:,\d{3})*(?:\.\d+)?)[±+]?(?:-|\s*)(acres?|ac\b|sq\.?\s?ft\.? lot|sqft lot)/i;
// Zoning codes look like CS, IR, RS5, R80, IWD, C-2, A2RA (optionally "X and Y").
const CODE = String.raw`(?=[A-Z0-9-]*[A-Z])[A-Z][A-Z0-9-]{0,5}`;
const CODES = String.raw`${CODE}(?:\s*(?:and|&|\/|,)\s*${CODE})*`;
const ZONING_PATTERNS = [
  new RegExp(String.raw`\b(?:[Zz]oning(?: [Cc]ode)?|ZONING|[Zz]oned)\s*[:\-]?\s*"?(${CODES})\b(?![a-z])`), // Zoning: CS / zoned IR
  new RegExp(String.raw`\b[Zz]oned [A-Z][a-z]+(?: [A-Z][a-z]+){0,3} \((${CODE})\)`), // zoned Industrial Acreage (IR)
  new RegExp(String.raw`\b(${CODES})[ -](?:[Zz]oned|[Zz]oning|ZONING|ZONED)\b`), // R80 ZONING / CS-Zoned
];
const ADDRESS_RE = /\b\d{1,6}(?:\s*&\s*\d{1,6})? [A-Z0-9][A-Za-z0-9.' ]{2,40}, [A-Za-z .]{2,30}, [A-Z]{2},? \d{5}\b/;
// An address-like title has a number other than a leading lot size ("0.23 Acres of ...").
const looksLikeAddress = (t) => /\d/.test(t.replace(/^[\d.,]+\s+acres?\b/i, ""));

// "/properties/1918-seminole-ave-nashville-tn-37211/49876" -> "1918 Seminole Ave Nashville TN 37211"
function addressFromUrl(url) {
  const seg = new URL(url).pathname.split("/").find((s) => /^\d+-.*-[a-z]{2}-\d{5}$/i.test(s));
  if (!seg) return null;
  const words = seg.split("-");
  return words
    .map((w, i) => (i === words.length - 2 ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(" ");
}

const COUNTY_ONLY = /^[A-Za-z .]+ County(, [A-Z]{2})?$/i;
const NOT_ZONING = new Set(["TN", "THE", "FOR", "AND", "IN", "A", "AN", "OM", "MLS", "LLC", "US"]);

function zoningFrom(text) {
  for (const re of ZONING_PATTERNS) {
    for (const m of text.matchAll(new RegExp(re, "g"))) {
      if (!NOT_ZONING.has(m[1])) return m[1];
    }
  }
  return null;
}

// Used when OpenAI is unavailable: reads single-listing pages with patterns.
// Search-result pages hold many listings and are skipped here.
function extractWithRules(channel, pages) {
  return pages.flatMap((page) => {
    if (!isListingUrl(page.url)) return [];
    const text = page.text;
    if (/\b(sold|off market|leased)\b/i.test(text.slice(0, 600))) return [];
    const title = text
      .split("\n")[0]
      .replace(/\s*[|-]\s*(Crexi|LandWatch|LoopNet|Zillow|LandSearch).*$/i, "")
      .replace(/\s*\|\s*(MLS|APN).*$/i, "")
      .replace(/\s*-?\s*(Land )?For Sale\b.*$/i, "")
      .trim();
    // Generic titles ("Commercial", "0.23 Acres of Commercial"): use the street
    // address on the page, else the one in the listing URL.
    const name = looksLikeAddress(title) ? title : text.match(ADDRESS_RE)?.[0] || addressFromUrl(page.url) || title;
    if (COUNTY_ONLY.test(name) || name.split(/\s+/).length < 2) return [];
    const price = text.match(PRICE_RE)?.[0].replace(/\s/g, "") || null;
    const size = text.match(SIZE_RE);
    const zoning = zoningFrom(text);
    return [{
      title: name,
      price,
      priceValue: price ? parseNumber(price) : null,
      size: size ? `${size[1].replace(/^0+(?=\d)/, "")} ${size[2]}` : null,
      zoning,
      details: text.split("\n").slice(1).join(" ").replace(/\s+/g, " ").trim().slice(0, 400) || null,
      channel: channel.name,
      url: page.url,
      exactLink: true,
    }];
  });
}

// Listings from one site: through OpenAI's web search where that works, else (or
// if that fails) through Tavily. A search reads each site once, so near (the
// counties around the place) goes in the same request, with the intended use and
// the site criteria (focus). tokens is what reading the listings cost.
export async function siteListings({ place, state, types = [], channel: name, use = "", focus = "", near = [] }) {
  const channel = CHANNELS.find((c) => c.name === name);
  if (!channel) throw new Error("Unknown listing site");

  const where = state ? `${place}, ${state}` : place;
  const words = [...new Set(types.map((t) => TYPE_WORDS[t]).filter(Boolean))].join(" or ");
  const criteria = focus.replace(/\s+/g, " ").trim().slice(0, 200);
  const purpose = use.replace(/\s+/g, " ").trim().slice(0, 120);
  const nearby = near.join(" or ");
  // Read from the full criteria, which may give the size after the part sent.
  const min = parseMinAcres(focus);
  const max = parseMaxAcres(focus);
  const size = [min && `at least ${min} acres`, max && `at most ${max} acres`].filter(Boolean).join(", ");
  const cacheKey = [channel.id, where, nearby, words, purpose, size, criteria].join("|").toLowerCase();
  const hit = cache.get(cacheKey);
  // Tokens are not spent again on a cached answer.
  if (hit && Date.now() - hit.at < CACHE_MS) return { ...hit.value, tokens: 0 };

  const startedAt = Date.now();
  let tokens = 0;
  let error = null;
  let value = null;
  if (channel.listing && process.env.OPENAI_API_KEY) {
    try {
      const found = await webListings({ channel, where, near: nearby, words, use: purpose, size, focus: criteria });
      tokens += found.tokens;
      // Nothing found is an answer too: a second search through Tavily would cost
      // as much again and rarely finds more.
      value = { channel: channel.name, listings: found.listings, error: null, aiError: null, pages: [] };
    } catch (err) {
      error = err.message;
    }
  }
  // Vercel stops a function after a minute, so only start again with time left.
  if (!value && channel.tavily && Date.now() - startedAt < 25000) {
    const found = await tavilyListings({ channel, where, nearby, words, criteria, startedAt });
    tokens += found.tokens || 0;
    value = found;
  }
  value ??= { channel: channel.name, listings: [], error, aiError: null, pages: [] };
  if (value.listings.length && !value.aiError) cache.set(cacheKey, { at: Date.now(), value });
  return { ...value, tokens };
}

// Zillow's pages can hold 100 lots. Those far off the size asked for would only
// cost tokens to rate.
const MAX_ZILLOW_LOTS = 40;
function nearSize(size, criteria) {
  const acres = parseAcres(size);
  const min = parseMinAcres(criteria);
  const max = parseMaxAcres(criteria);
  if (acres == null) return !min && !max;
  return (!min || acres >= min / 2) && (!max || acres <= max * 2);
}

async function tavilyListings({ channel, where, nearby, words, criteria, startedAt }) {
  if (!process.env.TAVILY_API_KEY) return { channel: channel.name, listings: [], error: "TAVILY_API_KEY missing", aiError: null };
  const query = `${words ? `${words} ` : ""}land for sale in ${where}${nearby ? ` or ${nearby}` : ""} ${criteria || "price acres zoning"}`.slice(0, 400);
  let pages;
  let lots = [];
  try {
    let results = await tavily(query, channel.domain, PAGES_PER_SITE * 2);
    if (channel.id === "zillow") {
      lots = zillowLots(results.filter((r) => !/\/sold\b/i.test(r.url)))
        .filter((l) => nearSize(l.size, criteria))
        .slice(0, MAX_ZILLOW_LOTS);
      // Only the pages of single listings are left for the AI.
      results = results.filter((r) => r.url && isListingUrl(r.url));
    }
    pages = results
      .filter((r) => r.url && !/\/(sold|off-market|lease)\b/i.test(r.url))
      .slice(0, PAGES_PER_SITE)
      .map((r) => ({ url: r.url, text: pageText(r), raw: r.raw_content || "" }));
  } catch (err) {
    return { channel: channel.name, listings: [], error: err.message, aiError: null };
  }

  let listings = null;
  let tokens = 0;
  let aiError = process.env.OPENAI_API_KEY ? null : "OPENAI_API_KEY missing";
  if (!aiError) {
    try {
      const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY, timeout: Math.max(5000, Math.min(35000, REQUEST_MS - (Date.now() - startedAt))), maxRetries: 0 });
      const found = await extract(openai, channel, pages, nearby ? `${where} or ${nearby}` : where);
      tokens = found.tokens;
      listings = await resolveListingLinks(found.listings, pages, channel, where, startedAt);
    } catch (err) {
      aiError = err.message;
    }
  }
  listings ||= extractWithRules(channel, pages);
  if (lots.length) {
    listings = [...listings, ...lots.map((l) => (l.exactLink || !streetKey(l.title) ? l : { ...l, url: zillowAddressUrl(l.title), exactLink: true }))];
  }
  return { channel: channel.name, listings, error: null, aiError, pages: pages.map((p) => p.url), tokens };
}
