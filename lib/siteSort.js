import { parseAcres } from "./landSize";

// Price, size and price per square foot of a listing as numbers, and the orders
// the results can be shown in.

const SQFT_PER_ACRE = 43560;

// "$1,250,000" -> 1250000, "$1.2M" -> 1200000, or null. A range gives its lower
// end. A rate such as "$25,000/acre" is not the price of the site, so it is null.
export function parsePrice(price) {
  const text = String(price || "");
  if (/(?:\/|\bper\b)\s*(?:sq|sf|ac|month|mo\b|yr|year)/i.test(text)) return null;
  const m = text.match(/(\d[\d,]*(?:\.\d+)?)\s*(?:(million|m|k)\b)?/i);
  if (!m) return null;
  const unit = (m[2] || "").toLowerCase();
  const value = parseFloat(m[1].replace(/,/g, "")) * (unit === "k" ? 1e3 : unit ? 1e6 : 1);
  return value > 0 ? value : null;
}

export function pricePerSqft(l) {
  const price = parsePrice(l.price);
  const acres = parseAcres(l.size);
  return price && acres ? price / (acres * SQFT_PER_ACRE) : null;
}

export const SORTS = {
  match: { label: "Best match" },
  priceAsc: { label: "Price: low to high", noun: "price", value: (l) => parsePrice(l.price), dir: 1 },
  priceDesc: { label: "Price: high to low", noun: "price", value: (l) => parsePrice(l.price), dir: -1 },
  sizeDesc: { label: "Land size: largest first", noun: "size", value: (l) => parseAcres(l.size), dir: -1 },
  sizeAsc: { label: "Land size: smallest first", noun: "size", value: (l) => parseAcres(l.size), dir: 1 },
  ppsfAsc: { label: "Price per sq ft: low to high", noun: "price or size", value: pricePerSqft, dir: 1 },
  ppsfDesc: { label: "Price per sq ft: high to low", noun: "price or size", value: pricePerSqft, dir: -1 },
};

// rows arrive best match first; ties keep that order. Sites whose listing does
// not give the figure go last in both directions.
export function sortSites(rows, key) {
  const { value, dir } = SORTS[key] || SORTS.match;
  if (!value) return rows;
  return rows
    .map((row) => ({ row, v: value(row) }))
    .sort((a, b) => (a.v == null) - (b.v == null) || (a.v == null ? 0 : (a.v - b.v) * dir))
    .map((x) => x.row);
}
