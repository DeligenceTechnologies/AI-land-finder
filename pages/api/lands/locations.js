import { searchLocations } from "@/lib/landSearch";

export default async function handler(req, res) {
  const q = String(req.query.q || "").trim();
  if (q.length < 2) return res.status(200).json({ locations: [] });
  const near = String(req.query.near || "").split(",").map(Number);
  const bbox = near.length === 4 && near.every(Number.isFinite) ? near : undefined;
  try {
    return res.status(200).json({ locations: await searchLocations(q, bbox) });
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
}
