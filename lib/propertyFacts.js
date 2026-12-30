import OpenAI from "openai";
import { tavily } from "@/lib/landListings";
import { parseAcres, withUnit } from "@/lib/landSize";
import { CHANNELS, channelsIn, onStreet, unnumberedStreet, zipIn } from "@/lib/listingMerge";
import { plain, text, urlIn } from "@/lib/webListings";
import { isZoningCode, labelledZoning, useFamily, zoningsDiffer } from "@/lib/zoning";

// The price, size and zoning of one street address, from its listing or, if it
// is not for sale, from property-record pages. Pages come from Tavily, whose
// text every value is checked against; OpenAI's web search, which costs about
// 9,000 tokens, is used only for what is still missing. A page counts only if
// its link or title has the same street number and name, so a neighbour's
// figures are not used. Land without a number is matched on its street and ZIP.
// Pages of the sites that Find sites reads come first, so
// that both score a property on the same listing.

const KEYS = ["price", "size", "zoning", "type", "details"];
const NEEDED = ["price", "size", "zoning"];
const onPortal = (url) => CHANNELS.some((c) => c.main && plain(url)?.split("/")[0].endsWith(c.domain));
// "Calgary, AB T2P 1J9". The search returns fewer of the right pages if it is
// also given the other country's sites.
const CANADIAN = /\b[A-Z]\d[A-Z]\s?\d[A-Z]\d\b|,\s*(?:AB|BC|MB|NB|NL|NS|NT|NU|ON|PE|QC|SK|YT)\b/i;
const portalsFor = (address) => channelsIn(CANADIAN.test(address) ? "ca" : "us").map((c) => c.domain);
const PRICE_KINDS = ["asking", "estimate", "assessed", "sold"];
const MAX_PAGE_CHARS = 2500;
// "$340,000/AC", "$12 per sq ft", "$5,000/mo": not the price of the property.
const UNIT_PRICE = /(?:\/|\bper\b)\s*(?:ac|sf|sq|mo|yr|month|year|unit)/i;
const squash = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

const RULES = `- Copy values exactly as shown on that page. Use "" when not shown. Never guess, estimate or compute.
- Skip pages about neighbouring properties, and about one condo, unit or suite inside the property.
- priceKind: "asking" if it is for sale now, "estimate" for the site's own value estimate, "assessed" for a tax value, "sold" for a past sale price. price: the current one after any price drop, in full, not a monthly payment, a rent or a price per acre.
- size: the lot size with its unit, not the building size.
- zoning: only a zoning code or description that is stated as the zoning, from the "Zoning" field if there is one. Never copy the property type into it. type: the property type stated.
- details: up to 2 sentences on frontage, traffic, access, utilities, permitted uses.`;

const FIELDS = `"priceKind":"","price":"","size":"","zoning":"","type":"","details":""`;

function readPages(answer) {
  try {
    const { pages } = JSON.parse(answer.slice(answer.indexOf("{"), answer.lastIndexOf("}") + 1));
    return Array.isArray(pages) ? pages : [];
  } catch {
    return [];
  }
}

function toPage(row, url) {
  const host = plain(url).split("/")[0];
  const price = text(row.price, 40);
  return {
    price: price && /\$\s?\d/.test(price) && !UNIT_PRICE.test(price) && PRICE_KINDS.includes(row.priceKind) ? price : null,
    kind: row.priceKind,
    size: /\d/.test(row.size || "") ? text(row.size, 40) : null,
    zoning: text(row.zoning, 120),
    type: text(row.type, 60),
    details: text(row.details, 300),
    source: CHANNELS.find((c) => host.endsWith(c.domain))?.name || host,
    url: url.replace(/[?&]utm_source=openai$/, ""),
  };
}

const USEFUL = /zon|acre|lot size|\$\s?\d|for sale|sold|off market|assess|frontage|utilit/i;

// The lines of a page that can hold a price, size or zoning (a value is often
// on the line after its label), and what it says about zoning.
function readSource(r) {
  const raw = (r.raw_content || "").replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1");
  const lines = raw.split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
  const kept = lines.filter((l, i) => USEFUL.test(l) || USEFUL.test(lines[i - 1] || "")).map((l) => l.slice(0, 300));
  const all = [...(r.content || "").split("\n"), ...lines];
  return {
    url: r.url,
    text: [r.title, r.content, ...new Set(kept)].join("\n").slice(0, MAX_PAGE_CHARS),
    zoning: labelledZoning(all),
    zoningText: squash(all.filter((l, i) => /zon/i.test(l) || /zon/i.test(all[i - 1] || "")).join(" ")),
  };
}

async function fromTavily(address, isThis) {
  if (!process.env.TAVILY_API_KEY) return { pages: [], tokens: 0 };
  // Some pages come back only as a snippet about the question, so zoning is asked separately.
  const answers = await Promise.allSettled([tavily(`${address} for sale`, portalsFor(address), 8), tavily(`${address} property price lot size`, null, 8), tavily(`${address} zoning`, null, 8)]);
  if (answers.every((a) => a.status === "rejected")) throw answers[0].reason;
  const byPage = new Map();
  for (const r of answers.flatMap((a) => a.value || [])) {
    const page = plain(r.url);
    if (!isThis(page) && !(unnumberedStreet(address) && isThis(r.title))) continue;
    const seen = byPage.get(page);
    byPage.set(page, seen ? { ...seen, content: `${seen.content}\n${r.content}`, raw_content: seen.raw_content || r.raw_content } : r);
  }
  const sources = [...byPage.values()]
    .sort((a, b) => onPortal(b.url) - onPortal(a.url))
    .slice(0, 7)
    .map(readSource);
  if (!sources.length) return { pages: [], tokens: 0 };

  const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY, timeout: 15000, maxRetries: 0 });
  const completion = await openai.chat.completions.create({
    model: process.env.OPENAI_MODEL || "gpt-4.1-mini",
    messages: [{
      role: "user",
      content: `Below is text from web pages about the property at ${address}. Return one entry for each page, with its number.
${RULES}

${sources.map((s, i) => `PAGE ${i + 1}: ${s.url}\n${s.text}`).join("\n\n")}

Return only JSON: {"pages":[{"page":1,${FIELDS}}]}`,
    }],
    temperature: 0,
    response_format: { type: "json_object" },
  });
  const pages = readPages(completion.choices?.[0]?.message?.content || "").flatMap((row) => {
    const source = sources[Number(row.page) - 1];
    if (!source) return [];
    const page = toPage(row, source.url);
    // Drop anything that is not in the page's own text.
    const figures = source.text.replace(/[,\s]/g, "");
    if (page.price && !figures.includes(`$${page.price.replace(/[^\d.]/g, "")}`)) page.price = null;
    if (page.size && !figures.includes(page.size.replace(/,/g, "").match(/\d+(?:\.\d+)?/)[0])) page.size = null;
    page.size = withUnit(page.size, source.text);
    // The page's own zoning field wins; anything else must be said about zoning,
    // because the model sometimes gives the property type instead.
    if (source.zoning) page.zoning = source.zoning;
    else if (page.zoning && !source.zoningText.includes(squash(page.zoning))) page.zoning = null;
    return [page];
  });
  return { pages, tokens: completion.usage?.total_tokens || 0 };
}

async function fromWebSearch(address, isThis) {
  const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY, timeout: 22000, maxRetries: 0 });
  const response = await openai.responses.create({
    model: process.env.OPENAI_SEARCH_MODEL || process.env.OPENAI_MODEL || "gpt-4.1-mini",
    tools: [{ type: "web_search" }],
    tool_choice: "required",
    max_tool_calls: 1,
    include: ["web_search_call.action.sources"],
    input: `Find the price, lot size and zoning of the property at exactly this address: ${address}
Use its for-sale listing or its property record. Return one entry for each page about this exact address.
${RULES}
- title: the address as shown. link: the plain URL of the page.

Return only JSON: {"pages":[{"title":"","link":"",${FIELDS}}]}`,
  });
  const opened = new Set(
    response.output.flatMap((o) => (o.type === "web_search_call" ? (o.action?.sources || []).map((s) => plain(s.url)) : []))
  );
  const pages = readPages(response.output_text || "").flatMap((row) => {
    const link = urlIn(row.link);
    const page = plain(link);
    return page && opened.has(page) && (isThis(page) || isThis(row.title)) ? [toPage(row, link)].map((p) => ({ ...p, size: withUnit(p.size) })) : [];
  });
  return { pages, tokens: response.usage?.total_tokens || 0 };
}

// listed: the property is for sale on a site that Find sites reads.
// { facts, listed, otherSizes, otherZonings, url, tokens }. facts: price, size, zoning, type and details, each
// { value, source, url } or null; the price also has a kind (see PRICE_KINDS).
export async function propertyFacts(address) {
  const zip = zipIn(address);
  const open = unnumberedStreet(address);
  const street = !open && address.match(/^(\d+[a-z]?)\s+(?:(?:north|south|east|west|[nsew])\.?\s+)?([a-z0-9]+)/i);
  if (!street && !(open && zip)) return { facts: {}, listed: false, otherSizes: [], otherZonings: [], url: null, tokens: 0 };
  const sameStreet = street && new RegExp(`(^|[^0-9])${street[1]}[^0-9a-z]+(?:[a-z]+[^a-z0-9]+)?${street[2]}`, "i");
  // "...-ma-01906": the same street and number in another town.
  const elsewhere = (s) => {
    const other = String(s || "").match(/\b[a-z]{2}[-\s,]+(\d{5})\b/i)?.[1];
    return Boolean(other && /^\d{5}$/.test(zip || "") && other !== zip);
  };
  const isThis = (s) => (open ? onStreet(s, open, zip) : sameStreet.test(s || "") && !elsewhere(s)) && (/\bunit\b/i.test(address) || !/\bunit\b/i.test(s));

  let pages = [];
  let tokens = 0;
  let failed = null;
  for (const read of [fromTavily, fromWebSearch]) {
    if (NEEDED.every((k) => pages.some((p) => p[k]))) break;
    try {
      const found = await read(address, isThis);
      // Without a street number, only a page with an asking price is about the lot
      // for sale; others may be about any lot on the street.
      if (open) found.pages = found.pages.filter((p) => p.price && p.kind === "asking");
      // One condo's price and size are not the whole property's.
      pages = [...pages, ...found.pages.filter((p) => /\bunit\b/i.test(address) || !/condo|co-op|apartment/i.test(`${p.type} ${p.zoning}`))];
      tokens += found.tokens;
    } catch (err) {
      failed = err;
    }
  }
  if (!pages.length && failed) throw failed;

  // A listing that Find sites would show beats every other page.
  const isListing = (p) => p.kind === "asking" && Boolean(p.price) && onPortal(p.url);
  const listed = pages.some(isListing);
  // An asking price beats an estimate, and so on. Fuller pages come first, so
  // the figures come from the same page where possible.
  const rank = (p) => (p.price ? PRICE_KINDS.indexOf(p.kind) : PRICE_KINDS.length);
  const filled = (p) => NEEDED.filter((k) => p[k]).length;
  pages.sort((a, b) => isListing(b) - isListing(a) || rank(a) - rank(b) || filled(b) - filled(a));
  const first = (key) => {
    const p = pages.find((x) => x[key]);
    return p ? { value: p[key], source: p.source, url: p.url, ...(key === "price" && { kind: p.kind }) } : null;
  };
  const facts = Object.fromEntries(KEYS.map((k) => [k, first(k)]));
  // A district code is more exact than a description, whichever page has it.
  const coded = !pages.some((p) => isListing(p) && p.zoning) && pages.find((p) => isZoningCode(p.zoning));
  if (coded) facts.zoning = { value: coded.zoning, source: coded.source, url: coded.url };
  const otherZonings = pages
    .filter((p) => p.zoning && zoningsDiffer(p.zoning, facts.zoning.value))
    .filter((p, i, all) => all.findIndex((x) => squash(x.zoning) === squash(p.zoning)) === i)
    .map((p) => ({ value: p.zoning, source: p.source, url: p.url }))
    .slice(0, 3);
  // A house on commercial land is listed as both, and the score needs to know.
  const family = useFamily(facts.type?.value);
  const otherType = !listed && pages.find((p) => family && useFamily(p.type) && useFamily(p.type) !== family);
  if (otherType) facts.type.value += ` (listed elsewhere as ${otherType.type})`;
  // Large tracts are often sold as several lots under one address.
  const used = parseAcres(facts.size?.value);
  const sizes = [...new Set(pages.map((p) => p.size).filter((s) => used && parseAcres(s) && Math.abs(parseAcres(s) / used - 1) > 0.1))];
  return { facts, listed, otherSizes: sizes.slice(0, 4), otherZonings, url: pages[0]?.url || null, tokens };
}
