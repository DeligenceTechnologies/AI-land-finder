import OpenAI from "openai";
import { parseAcres, parseMinAcres, roundAcres } from "@/lib/landSize";

// Scores land listings (found by /api/lands/listings) against the user's
// intended use and site criteria. The browser sends listings in small batches
// so each request stays well under Vercel's time limit.
export const config = { maxDuration: 60 };

const MAX_LISTINGS = 30;
const CHECK_NAMES = { size: "size", zoning: "zoning", location: "location", price: "price" };

function extractJson(text) {
  try {
    const cleaned = String(text || "").replace(/```json/g, "").replace(/```/g, "").trim();
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start === -1 || end === -1) return null;
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Only POST allowed" });

  const purpose = String(req.body?.purpose || "").trim();
  const preferences = String(req.body?.preferences || "").trim();
  const place = String(req.body?.place || "").trim();
  const listings = (Array.isArray(req.body?.listings) ? req.body.listings : []).slice(0, MAX_LISTINGS);

  if (!purpose) return res.status(400).json({ error: "Intended use is required" });
  if (!preferences) return res.status(400).json({ error: "Site criteria are required" });
  if (!listings.length) return res.status(200).json({ scores: [] });
  if (!process.env.OPENAI_API_KEY) return res.status(500).json({ error: "OPENAI_API_KEY missing" });

  const rows = listings.map((l) => ({
    id: String(l.id),
    title: String(l.title || "").slice(0, 200),
    price: l.price || "",
    size: l.size || "",
    zoning: l.zoning || "",
    type: l.type || "",
    details: String(l.details || "").slice(0, 400),
    // Link paths often name the property type ("homesite-for-sale", "/commercial/").
    link: String(l.url || "").replace(/^https?:\/\/(www\.)?/, "").slice(0, 160),
    source: l.channel || "",
  }));

  const prompt = `
You are a commercial real estate site-selection analyst screening land for a client.

Intended use: ${purpose}
Client's site criteria: ${preferences}
Area searched: ${place || "not given"}

Step 1 (think, do not output): work out what a good site for this use normally needs: typical lot size range, suitable zoning or land type, road frontage / visibility / access, and anything that rules a site out (e.g. a residential homesite or farmland for a drive-thru).
Step 2: judge EVERY listing below on four checks, using its title/address, size, price, zoning, type, details and link:
  - size: does the lot size suit the use and the client's minimum? (also too large can be poor: paying for land the use does not need)
  - zoning: does the zoning, or failing that the property type / link, suit the use?
  - location: does the address suggest a suitable road or area (major road, highway, interstate, pike, boulevard, commercial corridor vs. a quiet residential street or rural road)?
  - price: is the asking price reasonable for the size and use? "unclear" if no price.
  Each check is "good", "unclear" or "poor", with a note of at most 6 words giving the fact behind it (e.g. size "0.09 acres, wants 1", zoning "residential homesite", location "quiet side street", price "$249,900, fair for size").
Step 3: score 0-100:
  - 80-100: size and zoning/type are good, location good, nothing rules it out.
  - 60-79: no check is poor, but one or two are unclear.
  - 40-59: one check is poor but the site could still work, or most checks are unclear.
  - 1-39: fails a hard requirement from the client's criteria (e.g. under the minimum size) or the land type clearly does not suit the use. Grade inside this band too:
      25-39 misses narrowly or on one point (e.g. 0.8 acres against a 1-acre minimum, commercial zoning, main road),
      10-24 misses clearly but has something going for it (right zoning, good road, fair price),
      1-9 fails on almost everything (e.g. a tiny residential lot on a side street).
  Never give 0. Spread the scores: rank sites against each other honestly, even when none fit well; do not give most sites the same score.

For each listing write:
  - summary: 2-3 specific sentences on why it does or does not suit THIS use, naming the actual size, zoning, road and price. No generic filler.
  - pros: up to 3 short points that fit (e.g. "2.06 acres suits a drive-thru pad").
  - concerns: up to 3 short points that are poor or must be verified (e.g. "Zoning not stated; check it allows a drive-thru").
Base everything on the data given. Say "likely" or "appears" for inferences from the address; never invent traffic counts, zoning or facts.

Listings:
${JSON.stringify(rows)}

Return ONLY JSON:
{"scores":[{"id":"","score":"<integer 1-100>","checks":{"size":"good","zoning":"unclear","location":"good","price":"unclear"},"notes":{"size":"","zoning":"","location":"","price":""},"summary":"","pros":[],"concerns":[]}]}
`;

  try {
    const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
    const completion = await openai.chat.completions.create({
      model: process.env.OPENAI_MODEL || "gpt-4.1-mini",
      messages: [{ role: "user", content: prompt }],
      temperature: 0.2,
      response_format: { type: "json_object" },
    });
    const parsed = extractJson(completion.choices?.[0]?.message?.content);
    if (!parsed?.scores) return res.status(502).json({ error: "Could not read the AI's answer" });

    const minAcres = parseMinAcres(preferences);
    const known = new Map(rows.map((r) => [r.id, r]));
    const scores = parsed.scores
      .filter((s) => known.has(String(s.id)))
      .map((s) => {
        let score = Math.max(0, Math.min(100, Math.round(parseFloat(s.score) || 0)));
        let why = String(s.summary || s.whyItMayFit || "").trim();
        const list = (v) => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean).slice(0, 3) : []);
        const concerns = list(s.concerns);
        const checks = Object.fromEntries(
          ["size", "zoning", "location", "price"].map((k) => [k, ["good", "unclear", "poor"].includes(s.checks?.[k]) ? s.checks[k] : "unclear"])
        );
        const notes = Object.fromEntries(
          ["size", "zoning", "location", "price"].map((k) => [k, String(s.notes?.[k] || "").trim().slice(0, 60)])
        );
        // Size is known exactly when the listing gives it, so state it plainly.
        const acres = parseAcres(known.get(String(s.id)).size);
        if (acres !== null) notes.size = minAcres ? `${roundAcres(acres)} of ${minAcres} acre${minAcres === 1 ? "" : "s"} wanted` : `${roundAcres(acres)} acres`;
        // Why a score was held down, shown on the card.
        let capped = "";
        // The model sometimes rates undersized lots highly, so enforce the minimum here.
        if (minAcres && acres !== null && acres < minAcres) {
          checks.size = "poor";
          if (score > 45) {
            score = 45;
            capped = `Capped at 45: below your ${minAcres}-acre minimum`;
            concerns.unshift(`Below the ${minAcres}-acre minimum (${roundAcres(acres)} acres listed)`);
          }
        }
        // The model can still give every weak site 0, which ranks nothing. Keep a
        // floor from the four checks (good 10, unclear 5, poor 0 each), so a
        // weak site with good zoning and price still ranks above one with none.
        const floor = Object.values(checks).reduce((n, c) => n + (c === "good" ? 10 : c === "unclear" ? 5 : 0), 0);
        score = Math.max(score, floor, 1);
        // Keep the score in line with the checks: a poor check cannot be a strong fit.
        const poor = Object.keys(checks).filter((k) => checks[k] === "poor");
        if (poor.length && score > 59) {
          score = 59;
          capped = `Capped at 59: ${poor.map((k) => CHECK_NAMES[k]).join(" and ")} marked poor`;
        }
        return { id: String(s.id), score, whyItMayFit: why, pros: list(s.pros), concerns: concerns.slice(0, 3), checks, notes, capped, acres };
      });

    const usage = completion.usage || {};
    return res.status(200).json({
      scores,
      tokenUsage: { inputTokens: usage.prompt_tokens || 0, outputTokens: usage.completion_tokens || 0, totalTokens: usage.total_tokens || 0 },
    });
  } catch (err) {
    return res.status(502).json({ error: err.message || "AI scoring failed" });
  }
}

