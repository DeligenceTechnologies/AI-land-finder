// Reads the lots on Zillow's search pages with patterns instead of AI: the pages
// always look the same, and writing 20 lots out took the AI longer than the time
// limit. It costs no tokens, and prices are copied exactly.

const SIZE = String.raw`([\d.,]+ (?:acres?|sqft)) lot`;
const ADDRESS = String.raw`([^$|·;]{3,70}?, [A-Z]{2} \d{5})`;

const LAYOUTS = [
  // $389,900 10 acres lot Lot / Land for sale 0 Hester Rd, Nashville, TN 37221 More Hilltop property Save
  {
    re: new RegExp(String.raw`(?:(\$[\d,]+)\+? )?${SIZE} Lot / Land for sale ${ADDRESS}(?: More (.{0,120}?) Save\b)?`, "g"),
    read: (m) => ({ price: m[1], size: m[2], title: m[3], note: m[4] }),
  },
  // $395,900. 24.31 acres lot · 5332 Old Hickory Blvd, Nashville, TN 37218 ;
  {
    re: new RegExp(String.raw`(\$[\d,]+)\+?\. ${SIZE} · ${ADDRESS}`, "g"),
    read: (m) => ({ price: m[1], size: m[2], title: m[3] }),
  },
  // **2.2 acres lot** [2030 Plymouth St, East Bridgewater, MA 02333](https://...) BROKER (no price given)
  {
    re: new RegExp(String.raw`\*\*${SIZE}\*\* \[${ADDRESS}\]\((https:\/\/www\.zillow\.com\/homedetails\/[^)\s]+)\)`, "g"),
    read: (m) => ({ size: m[1], title: m[2], url: m[3] }),
  },
];

// "207 days on Zillow", "Price cut: $10,000 (12/1)": about the advert, not the land.
const NOT_ABOUT_LAND = /on Zillow|price (?:cut|increase)|\bago\b|showcase|open house|3D tour/i;

// results: Tavily's rows, [{ url, content, raw_content }].
export function zillowLots(results) {
  const lots = new Map();
  for (const r of results) {
    const text = `${r.raw_content || ""}\n${r.content || ""}`.replace(/\s+/g, " ");
    for (const { re, read } of LAYOUTS) {
      for (const m of text.matchAll(re)) {
        const { price, size, title, note, url } = read(m);
        const key = title.toLowerCase();
        const had = lots.get(key);
        // The same lot can be on several pages, not always with its price.
        if (had) {
          had.price ||= price || null;
          if (url) Object.assign(had, { url, exactLink: true });
          continue;
        }
        lots.set(key, {
          title: title.trim(),
          price: price || null,
          size: parseFloat(size.replace(/,/g, "")) > 0 ? size : null,
          zoning: note?.match(/\bzoned\s+([A-Za-z]{1,4}[-\d]{0,4})\b/i)?.[1].toUpperCase() || null,
          type: "Lot / Land",
          details: note && !NOT_ABOUT_LAND.test(note) && !/^Loading/.test(note) ? note.trim() : null,
          channel: "Zillow",
          url: url || r.url,
          exactLink: Boolean(url),
        });
      }
    }
  }
  return [...lots.values()];
}
