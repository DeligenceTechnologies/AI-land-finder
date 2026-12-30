// Shared by the server and the browser: reading lot sizes from listings and
// the minimum size from the user's site criteria.

// "2.06 acres", "1+ ac", "17,859 sqft lot", "1.5 hectares" -> acres, or null.
export function parseAcres(size) {
  const text = String(size || "");
  const acres = text.match(/(\d[\d,]*(?:\.\d+)?)\+?\s*(?:acres?|ac)\b/i);
  if (acres) return parseFloat(acres[1].replace(/,/g, ""));
  const sqft = text.match(/(\d[\d,]*(?:\.\d+)?)\s*(?:(?:sq\.?\s*ft|sf|square feet|ft2)\b|ft²)/i);
  if (sqft) return parseFloat(sqft[1].replace(/,/g, "")) / 43560;
  // Canadian listings often give hectares.
  const hectares = text.match(/(\d[\d,]*(?:\.\d+)?)\s*(?:hectares?|ha)\b/i);
  return hectares ? parseFloat(hectares[1].replace(/,/g, "")) * 2.47105 : null;
}

const MIN_PATTERNS = [
  /(\d+(?:\.\d+)?)\s*\+\s*(?:acres?|ac)\b/,
  /(?:at least|minimum(?: of)?|min\.?)\s*(\d+(?:\.\d+)?)\s*(?:acres?|ac)\b/,
  /(\d+(?:\.\d+)?)\s*(?:acres?|ac)\s*(?:or more|plus|minimum)/,
  /(\d+(?:\.\d+)?)\s*(?:to|-)\s*\d+(?:\.\d+)?\s*(?:acres?|ac)\b/,
];
const MAX_WORDS = /(?:under|less than|below|max(?:imum)?|up to|no more than|at most)\s*\d/;

// The minimum lot size in criteria such as "2+ acres", "at least 1 acre",
// "1 to 3 acres" or a bare "1 acre" (read as the size wanted), or null.
export function parseMinAcres(preferences) {
  const text = String(preferences || "").toLowerCase();
  for (const pattern of MIN_PATTERNS) {
    const match = text.match(pattern);
    if (match) return parseFloat(match[1]);
  }
  const bare = text.match(/(?:^|[^\d.])(\d+(?:\.\d+)?)\s*(?:acres?|ac)\b/);
  if (bare && !MAX_WORDS.test(text)) return parseFloat(bare[1]);
  return null;
}

// The maximum lot size in criteria such as "1 to 3 acres" or "up to 5 acres", or null.
export function parseMaxAcres(preferences) {
  const text = String(preferences || "").toLowerCase();
  const match =
    text.match(/\d+(?:\.\d+)?\s*(?:acres?|ac)?\s*(?:to|-)\s*(\d+(?:\.\d+)?)\s*(?:acres?|ac)\b/) ||
    text.match(/(?:under|less than|below|max(?:imum)?(?: of)?|up to|no more than|at most)\s*(\d+(?:\.\d+)?)\s*(?:acres?|ac)\b/);
  return match ? parseFloat(match[1]) : null;
}

// Rewrites the minimum in the criteria to a smaller one:
// "1 acre" -> "0.5 acre", "2+ acres" -> "1+ acres", "1 to 3 acres" -> "0.5 to 3 acres".
export function withMinAcres(preferences, from, to) {
  const num = String(from).replace(".", "\\.");
  const re = new RegExp(`(^|[^\\d.])${num}(?:\\.0+)?(?=\\s*(?:\\+|acres?\\b|ac\\b|to\\b|-|or more))`, "i");
  return re.test(preferences) ? preferences.replace(re, `$1${to}`) : null;
}

export const roundAcres = (a) => (a >= 10 ? Math.round(a) : a >= 1 ? Math.round(a * 10) / 10 : Math.round(a * 100) / 100);

export const sizeNote = (acres, min) =>
  min ? `${roundAcres(acres)} of ${min} acre${min === 1 ? "" : "s"} wanted` : `${roundAcres(acres)} acres`;

// A lot under half the minimum size cannot fit whatever else it offers, so it
// gets this result without asking the AI; null for every other lot. The score
// is under 20, higher the closer the lot is to the minimum.
export function tooSmall(size, min) {
  const acres = parseAcres(size);
  if (!min || acres === null || acres >= min / 2) return null;
  return {
    score: Math.max(1, Math.floor((acres / min) * 40)),
    checks: { size: "poor" },
    notes: { size: sizeNote(acres, min) },
    explained: true,
    whyItMayFit: `At ${roundAcres(acres)} acres, this is less than half your ${min}-acre minimum, so it was not assessed further.`,
  };
}

// A bare number ("0.57") with the unit its page gives for it ("Lot Size Acres:
// 0.57" -> "0.57 acres"), or null if the page gives none. Other sizes are kept.
export function withUnit(size, pageText) {
  const value = String(size || "").trim();
  if (!/^[\d,]*\.?\d+$/.test(value)) return value || null;
  const num = value.replace(/,/g, "").replace(".", "\\.");
  const text = String(pageText || "").replace(/(\d),(?=\d{3})/g, "$1");
  for (const [unit, words] of [["acres", "(?:acres?|ac)\\b"], ["sq ft", "(?:sq\\.?\\s*ft|square feet|sf)\\b"]]) {
    if (new RegExp(`(?:^|[^\\d.])${num}(?![\\d.]*\\d)\\s*${words}|\\b${words}[^\\w\\n]{0,8}${num}(?![\\d.]*\\d)`, "im").test(text)) return `${value} ${unit}`;
  }
  return null;
}
