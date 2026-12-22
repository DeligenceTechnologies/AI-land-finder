import { siteListings } from "@/lib/landListings";
import { checkApifyRun, startApifyRuns, startNearbyRun } from "@/lib/apifyListings";

// Vercel stops a function after about a minute, and a full listing search takes
// longer, so the browser runs it in short steps:
//   { action: "start", channels }   starts the Apify scrapers for these sites, if configured
//   { action: "check", run }        whether one scraper run has finished
//   { action: "nearby", counties } starts one LandWatch scraper run over several counties
//   { action: "site", channel }     one listing site through web search
export const config = { maxDuration: 60 };

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Only POST allowed" });

  const { action, channel, run, focus, use, near } = req.body || {};
  const place = String(req.body?.place || "").trim();
  const state = String(req.body?.state || "").trim();
  const types = Array.isArray(req.body?.types) ? req.body.types.map(String) : [];

  try {
    if (action === "check") return res.status(200).json(await checkApifyRun(run || {}));
    if (action === "nearby") {
      const counties = (Array.isArray(req.body.counties) ? req.body.counties : [])
        .slice(0, 5)
        .map((c) => ({ county: String(c?.county || "").slice(0, 80), state: String(c?.state || "").slice(0, 40) }))
        .filter((c) => c.county);
      if (!process.env.APIFY_API_TOKEN || !counties.length) return res.status(200).json({ run: null });
      const acres = (v) => (Number(v) > 0 ? Number(v) : null);
      return res.status(200).json({ run: await startNearbyRun({ counties, types, minAcres: acres(req.body.minAcres), maxAcres: acres(req.body.maxAcres) }) });
    }
    if (!place) return res.status(400).json({ error: "Pick a location" });
    if (action === "start") {
      if (!process.env.APIFY_API_TOKEN) return res.status(200).json({ runs: [], entries: [], apify: false });
      return res.status(200).json({ ...(await startApifyRuns({ place, state, channels: Array.isArray(req.body.channels) ? req.body.channels.map(String) : [] })), apify: true });
    }
    if (action === "site") return res.status(200).json(await siteListings({ place, state, types, channel: String(channel || ""), use: String(use || ""), focus: String(focus || ""), near: (Array.isArray(near) ? near : []).slice(0, 4).map((n) => String(n).slice(0, 80)) }));
    return res.status(400).json({ error: "Unknown action" });
  } catch (err) {
    return res.status(502).json({ error: err.message || "Listing search failed" });
  }
}
