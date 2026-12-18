import OpenAI from "openai";

// Scores land listings (found by /api/lands/listings) against the user's
// intended use and site criteria. The browser sends listings in small batches
// so each request stays well under Vercel's time limit.
export const config = { maxDuration: 60 };

const MAX_LISTINGS = 30;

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

// Reads a minimum lot size from criteria such as "2+ acres" or "at least 1 acre".
function parseMinAcres(preferences) {
  const text = preferences.toLowerCase();
  const patterns = [
    /(\d+(?:\.\d+)?)\s*\+\s*(?:acres?|ac)\b/,
    /(?:at least|minimum(?: of)?|min\.?)\s*(\d+(?:\.\d+)?)\s*(?:acres?|ac)\b/,
    /(\d+(?:\.\d+)?)\s*(?:acres?|ac)\s*(?:or more|plus|minimum)/,
    /(\d+(?:\.\d+)?)\s*(?:to|-)\s*\d+(?:\.\d+)?\s*(?:acres?|ac)\b/,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match) return parseFloat(match[1]);
  }
  return null;
}

function parseAcres(size) {
  const text = String(size || "");
  const acres = text.match(/(\d[\d,]*(?:\.\d+)?)\+?\s*(?:acres?|ac)\b/i);
  if (acres) return parseFloat(acres[1].replace(/,/g, ""));
  const sqft = text.match(/(\d[\d,]*(?:\.\d+)?)\s*(?:sq\.?\s*ft|sf|square feet)\b/i);
  return sqft ? parseFloat(sqft[1].replace(/,/g, "")) / 43560 : null;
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
  Each check is "good", "unclear" or "poor".
Step 3: score 0-100:
  - 80-100: size and zoning/type are good, location good, nothing rules it out.
  - 60-79: no check is poor, but one or two are unclear.
  - 40-59: one check is poor but the site could still work, or most checks are unclear.
  - 0-39: fails a hard requirement from the client's criteria (e.g. under the minimum size) or the land type clearly does not suit the use.
  Spread the scores: rank sites against each other honestly; do not give most sites the same score.

For each listing write:
  - summary: 2-3 specific sentences on why it does or does not suit THIS use, naming the actual size, zoning, road and price. No generic filler.
  - pros: up to 3 short points that fit (e.g. "2.06 acres suits a drive-thru pad").
  - concerns: up to 3 short points that are poor or must be verified (e.g. "Zoning not stated; check it allows a drive-thru").
Base everything on the data given. Say "likely" or "appears" for inferences from the address; never invent traffic counts, zoning or facts.

Listings:
${JSON.stringify(rows)}

Return ONLY JSON:
{"scores":[{"id":"","score":0,"checks":{"size":"good","zoning":"unclear","location":"good","price":"unclear"},"summary":"","pros":[],"concerns":[]}]}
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
        let score = Math.max(0, Math.min(100, Math.round(Number(s.score) || 0)));
        let why = String(s.summary || s.whyItMayFit || "").trim();
        const list = (v) => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean).slice(0, 3) : []);
        const concerns = list(s.concerns);
        const checks = Object.fromEntries(
          ["size", "zoning", "location", "price"].map((k) => [k, ["good", "unclear", "poor"].includes(s.checks?.[k]) ? s.checks[k] : "unclear"])
        );
        // The model sometimes rates undersized lots highly, so enforce the minimum here.
        const acres = parseAcres(known.get(String(s.id)).size);
        if (minAcres && acres !== null && acres < minAcres && score > 45) {
          score = 45;
          concerns.unshift(`Below the ${minAcres}-acre minimum (${Math.round(acres * 100) / 100} acres listed)`);
          checks.size = "poor";
        }
        // Keep the score in line with the checks: a poor check cannot be a strong fit.
        if (Object.values(checks).includes("poor")) score = Math.min(score, 59);
        return { id: String(s.id), score, whyItMayFit: why, pros: list(s.pros), concerns: concerns.slice(0, 3), checks };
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

