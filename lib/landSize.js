// Shared by the server and the browser: reading lot sizes from listings and
// the minimum size from the user's site criteria.

// "2.06 acres", "1+ ac", "17,859 sqft lot" -> acres, or null.
export function parseAcres(size) {
  const text = String(size || "");
  const acres = text.match(/(\d[\d,]*(?:\.\d+)?)\+?\s*(?:acres?|ac)\b/i);
  if (acres) return parseFloat(acres[1].replace(/,/g, ""));
  const sqft = text.match(/(\d[\d,]*(?:\.\d+)?)\s*(?:sq\.?\s*ft|sf|square feet)\b/i);
  return sqft ? parseFloat(sqft[1].replace(/,/g, "")) / 43560 : null;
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

// Rewrites the minimum in the criteria to a smaller one:
// "1 acre" -> "0.5 acre", "2+ acres" -> "1+ acres", "1 to 3 acres" -> "0.5 to 3 acres".
export function withMinAcres(preferences, from, to) {
  const num = String(from).replace(".", "\\.");
  const re = new RegExp(`(^|[^\\d.])${num}(?:\\.0+)?(?=\\s*(?:\\+|acres?\\b|ac\\b|to\\b|-|or more))`, "i");
  return re.test(preferences) ? preferences.replace(re, `$1${to}`) : null;
}

export const roundAcres = (a) => (a >= 10 ? Math.round(a) : a >= 1 ? Math.round(a * 10) / 10 : Math.round(a * 100) / 100);
