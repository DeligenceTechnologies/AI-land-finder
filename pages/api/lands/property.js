import { describePoint } from "@/lib/landSearch";
import { propertyFacts } from "@/lib/propertyFacts";

// For the "Check a property" tab (testing):
//   GET ?lat&lon       the nearest address and road at a pin
//   POST { address }   its price, size and zoning, as far as they are online
export const config = { maxDuration: 60 };

export default async function handler(req, res) {
  try {
    if (req.method === "GET") {
      const lat = Number(req.query.lat);
      const lon = Number(req.query.lon);
      if (!req.query.lat || !req.query.lon || !(Math.abs(lat) <= 90) || !(Math.abs(lon) <= 180)) return res.status(400).json({ error: "Invalid location" });
      return res.status(200).json(await describePoint(lat, lon));
    }
    if (req.method === "POST") {
      const address = String(req.body?.address || "").trim().slice(0, 200);
      if (!address) return res.status(400).json({ error: "An address is required" });
      if (!process.env.OPENAI_API_KEY) return res.status(500).json({ error: "OPENAI_API_KEY missing" });
      return res.status(200).json(await propertyFacts(address));
    }
    return res.status(405).json({ error: "Only GET and POST allowed" });
  } catch (err) {
    return res.status(502).json({ error: err.message || "Property lookup failed" });
  }
}
