import OpenAI from "openai";

// Land listings from one site through OpenAI's web search. It needs neither
// Tavily nor Apify, and works on sites whose pages those cannot read. The model
// only reports what the search returned, so a row is kept only if its link is
// one of the pages the search really opened.

const MAX_ROWS = 25;

// The same page with and without tracking parameters, "www." or a final slash.
export const plain = (link) => {
  try {
    const u = new URL(link);
    return `${u.hostname.replace(/^www\./, "")}${u.pathname.replace(/\/$/, "")}`.toLowerCase();
  } catch {
    return null;
  }
};

// The model sometimes writes a link as markdown: "([site](https://...))".
export const urlIn = (v) => String(v || "").match(/https?:\/\/[^\s)\]]+/)?.[0] || "";

// Without the source links the model sometimes adds to a value.
export const text = (v, max) => String(v || "").replace(/\(?\[[^\]]*\]\([^)]*\)\)?/g, " ").replace(/\s+/g, " ").replace(/^["\s]+|["\s]+$/g, "").slice(0, max) || null;

export async function webListings({ channel, where, near, words, use, size, focus }) {
  const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY, timeout: 45000, maxRetries: 0 });
  const response = await openai.responses.create({
    model: process.env.OPENAI_SEARCH_MODEL || process.env.OPENAI_MODEL || "gpt-4.1-mini",
    tools: [{ type: "web_search", search_context_size: "high" }],
    tool_choice: "required",
    // Each search is billed as about 8,000 tokens, so the model gets only one.
    max_tool_calls: 1,
    include: ["web_search_call.action.sources"],
    input: `Find individual ${words ? `${words} ` : ""}land parcels currently for sale in ${where}${near ? `, or nearby in ${near}` : ""}.
${[use && `Intended use: ${use}`, size && `Lot size wanted: ${size}`, focus && `Site criteria: ${focus}`].filter(Boolean).join("\n")}
Search only ${channel.domain}. Open its search-result pages for this area and list every separate parcel you can see there, up to ${MAX_ROWS}. Put the parcels that suit the use and criteria best first${near ? `, and include those in ${where} and in the nearby counties` : ""}.

Rules:
- Copy values exactly as shown. Use "" when not shown. Never guess or compute.
- title: the street address with town and state, or the listing name.
- price: the asking price, e.g. "$1,250,000". size: the lot size with its unit, e.g. "2.5 acres".
- A price or size must be stated for that same address. If it could belong to a neighbouring listing, use "".
- zoning: only a zoning code or description that is stated. type: the property type stated.
- link: the plain URL of the listing's own page, or else the search-result page it was on.
- details: up to 2 sentences about this parcel only: frontage, traffic, access, utilities, permitted uses.
- Skip houses and other buildings, leases, and anything sold, pending or outside ${near ? "these areas" : "the area"}.

Return only JSON: {"listings":[{"title":"","price":"","size":"","zoning":"","type":"","link":"","details":""}]}`,
  });

  const opened = new Set(
    response.output.flatMap((o) => (o.type === "web_search_call" ? (o.action?.sources || []).map((s) => plain(s.url)) : []))
  );
  const answer = response.output_text || "";
  let rows = [];
  try {
    rows = JSON.parse(answer.slice(answer.indexOf("{"), answer.lastIndexOf("}") + 1)).listings || [];
  } catch {
    // No readable list: treated as no listings.
  }

  const listings = rows.flatMap((l) => {
    const link = urlIn(l.link);
    const page = plain(link);
    const title = text(l.title, 200);
    if (!title || !page || !opened.has(page)) return [];
    if (!page.split("/")[0].endsWith(channel.domain)) return [];
    const price = text(l.price, 40);
    return [{
      title,
      price: price && /\$\s?\d/.test(price) ? price : null,
      size: /\d/.test(l.size || "") ? text(l.size, 40) : null,
      zoning: text(l.zoning, 120),
      type: text(l.type, 60),
      details: text(l.details, 400),
      channel: channel.name,
      url: link.replace(/[?&]utm_source=openai$/, ""),
      exactLink: channel.listing.test(page),
    }];
  });
  return { listings, tokens: response.usage?.total_tokens || 0 };
}
