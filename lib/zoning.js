// Reading and comparing the zoning and property type that web pages state.

const LABELLED = /^\W*zoning(?:\s+(?:code|district|class(?:ification)?))?\s*:\s*(.{1,60})$/i;
const NOT_STATED = /^(?:n\/?a|none|unknown|see|yes|no|other|call|tbd|unzoned)\b/i;

// The value of a page's own "Zoning:" field ("| Zoning: | LB |" -> "LB"), or null.
export function labelledZoning(lines) {
  for (const line of lines) {
    const value = line.replace(/[*|]/g, " ").replace(/\s+/g, " ").trim().match(LABELLED)?.[1].trim();
    if (value && /[a-z]/i.test(value) && !value.includes(":") && !NOT_STATED.test(value)) return value;
  }
  return null;
}

// "LB", "C-2", "R1A": a district code says more than a word such as "residential".
export const isZoningCode = (v) => /^(?=.*[A-Z])[A-Z0-9]{1,5}(?:[-./ ][A-Z0-9]{1,4}){0,2}$/.test(String(v || "").trim());

const FAMILIES = [
  // "RC", "res/comm", "commercial or residential"
  ["mixed", /mixed|\bres\w*\W+(?:(?:and|or)\W+)?(?:comm|bus)|\b(?:comm|bus)\w*\W+(?:(?:and|or)\W+)?res/i, /^(?:RC|MU|MX)/],
  ["residential", /residen|single[- ]family|multi[- ]?family|\bhome|\bhouse|condo|townho/i, /^R/],
  ["commercial", /commerc|business|retail|office/i, /^(?:C|B)/],
  ["industrial", /industr|manufactur|warehouse/i, /^(?:I|M)/],
  ["agricultural", /agricult|farm|ranch/i, /^A/],
];

// The broad use a zoning or type names, or null when it is not clear (e.g. "LB").
export function useFamily(value) {
  const v = String(value || "").trim();
  const code = isZoningCode(v);
  return FAMILIES.find(([, words, codes]) => words.test(v) || (code && codes.test(v)))?.[0] || null;
}

const same = (a, b) => a.toLowerCase().replace(/[^a-z0-9]/g, "") === b.toLowerCase().replace(/[^a-z0-9]/g, "");

// Two zonings that cannot be two ways of writing the same one. "R-1" and
// "residential" agree; "LB" and "residential", or "R-1" and "R-2", do not.
export function zoningsDiffer(first, second) {
  const [a, b] = [first, second].map((v) => v.replace(/\bzon(?:ed|ing)\b/gi, " ").replace(/\s+/g, " ").trim());
  if (same(a, b)) return false;
  // "B3" and "Business 3 General Shopping (B3)"
  const names = (long, code) => isZoningCode(code) && long.split(/[^A-Za-z0-9.-]+/).some((w) => same(w, code));
  if (names(a, b) || names(b, a)) return false;
  if (isZoningCode(a) && isZoningCode(b)) return true;
  const family = useFamily(a);
  return !family || family !== useFamily(b);
}
