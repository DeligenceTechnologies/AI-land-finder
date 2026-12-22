import { townDistances } from "@/lib/landSearch";

// How far listings' towns are from the searched place, because listing sites
// mix in lots from far away. The map service allows one lookup a second.
export const config = { maxDuration: 60 };

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Only POST allowed" });
  const lat = Number(req.body?.lat);
  const lon = Number(req.body?.lon);
  const towns = (Array.isArray(req.body?.towns) ? req.body.towns : []).slice(0, 10).map((t) => String(t).slice(0, 100));
  if (!lat || !lon || Math.abs(lat) > 90 || Math.abs(lon) > 180) return res.status(400).json({ error: "Invalid location" });
  return res.status(200).json({ distances: await townDistances(lat, lon, towns) });
}
