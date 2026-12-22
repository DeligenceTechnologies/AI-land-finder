import { nearbyCounties } from "@/lib/landSearch";

// Counties around a place, for when it has too few good sites of its own.
// Takes about 10 seconds: the map service allows one lookup a second.
export const config = { maxDuration: 60 };

export default async function handler(req, res) {
  const lat = Number(req.query.lat);
  const lon = Number(req.query.lon);
  if (!req.query.lat || !req.query.lon || !(Math.abs(lat) <= 90) || !(Math.abs(lon) <= 180)) return res.status(400).json({ error: "Invalid location" });
  try {
    return res.status(200).json({ counties: await nearbyCounties(lat, lon) });
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
}
