import { findListings } from "@/lib/landListings";

export const config = { maxDuration: 300 };

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Only POST allowed" });

  const place = String(req.body?.place || "").trim();
  const state = String(req.body?.state || "").trim();
  const types = Array.isArray(req.body?.types) ? req.body.types.map(String) : [];
  if (!place) return res.status(400).json({ error: "Pick a location" });

  try {
    return res.status(200).json(await findListings({ place, state, types }));
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
}
