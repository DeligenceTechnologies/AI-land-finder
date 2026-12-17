import { siteListings } from "@/lib/landListings";
import { checkApifyRun, startApifyRuns } from "@/lib/apifyListings";

// Vercel stops a function after about a minute, and a full listing search takes
// longer, so the browser runs it in short steps:
//   { action: "start" }             starts the Apify scrapers, if configured
//   { action: "check", run }        whether one scraper run has finished
//   { action: "site", channel }     one listing site through Tavily search
export const config = { maxDuration: 60 };

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Only POST allowed" });

  const { action, channel, run } = req.body || {};
  const place = String(req.body?.place || "").trim();
  const state = String(req.body?.state || "").trim();
  const types = Array.isArray(req.body?.types) ? req.body.types.map(String) : [];

  try {
    if (action === "check") return res.status(200).json(await checkApifyRun(run || {}));
    if (!place) return res.status(400).json({ error: "Pick a location" });
    if (action === "start") {
      if (!process.env.APIFY_API_TOKEN) return res.status(200).json({ runs: [], entries: [], apify: false });
      return res.status(200).json({ ...(await startApifyRuns({ place, state })), apify: true });
    }
    if (action === "site") return res.status(200).json(await siteListings({ place, state, types, channel: String(channel || "") }));
    return res.status(400).json({ error: "Unknown action" });
  } catch (err) {
    return res.status(502).json({ error: err.message || "Listing search failed" });
  }
}
