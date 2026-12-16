import { findLands, LAND_TYPES } from "@/lib/landSearch";

// The map search retries busy servers for up to 90 seconds.
export const config = { maxDuration: 120 };

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Only POST allowed" });

  const { osmType, osmId, bbox, types } = req.body || {};
  const validTypes = (Array.isArray(types) ? types : []).filter((t) => LAND_TYPES[t]);
  if (!validTypes.length) return res.status(400).json({ error: "Pick at least one land type" });
  if (!["relation", "way", "node"].includes(osmType) || !Number.isFinite(Number(osmId))) {
    return res.status(400).json({ error: "Invalid location" });
  }
  if (!Array.isArray(bbox) || bbox.length !== 4 || !bbox.every((n) => Number.isFinite(Number(n)))) {
    return res.status(400).json({ error: "Invalid location bounds" });
  }

  try {
    const lands = await findLands({ osmType, osmId: Number(osmId), bbox: bbox.map(Number), types: validTypes });
    return res.status(200).json({ lands });
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
}
