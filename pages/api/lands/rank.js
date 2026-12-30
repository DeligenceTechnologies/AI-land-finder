import OpenAI from "openai";
import { parseAcres, parseMinAcres, roundAcres, sizeNote } from "@/lib/landSize";

// Scores land listings (found by /api/lands/listings) against the user's
// intended use and site criteria. The browser sends listings in small batches
// so each request stays well under Vercel's time limit, in two steps:
//   { step: "score" }     a score and four checks for every listing (few tokens)
//   { step: "explain" }   the written reasons, only for listings on screen;
//                         each listing carries the score and checks it was given
export const config = { maxDuration: 60 };

const MAX_LISTINGS = 30;
const CHECKS = ["size", "zoning", "location", "price"];
const VERDICTS = ["good", "unclear", "poor"];

const readChecks = (checks) => Object.fromEntries(CHECKS.map((k) => [k, VERDICTS.includes(checks?.[k]) ? checks[k] : "unclear"]));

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

function brief({ purpose, preferences, place }) {
  return `You are a commercial real estate site-selection analyst screening land for a client.

Intended use: ${purpose}
Client's site criteria: ${preferences}${place ? `\nArea searched: ${place}` : ""}`;
}

// Scored without the area searched: far-away sites are already left out by
// distance, and naming the area made the model mark down good sites in the towns
// around it, by up to 60 points.
const scorePrompt = ({ purpose, preferences }, rows) => `
${brief({ purpose, preferences })}

Step 1 (think, do not output): work out what a good site for this use normally needs: typical lot size range, suitable zoning or land type, road frontage / visibility / access, and anything that rules a site out (e.g. a residential homesite or farmland for a drive-thru).
Step 2: judge EVERY listing below on four checks, using its title/address, size, price, zoning, type, details and link:
  - size: does the lot size suit the use and the client's minimum? A lot that meets the client's minimum is good, however large, unless it is over a maximum they gave. Only if they gave no size at all can a lot be too large for the use.
  - zoning: does the zoning, or failing that the property type / link, suit the use?
  - location: does the address suggest a suitable road or area (major road, highway, interstate, pike, boulevard, commercial corridor vs. a quiet residential street or rural road)?
  - price: is the asking price reasonable for the size and use? "unclear" if no price.
  Each check is "good", "unclear" or "poor".
Step 3: score 0-100:
  - 80-100: size and zoning/type are good, location good, nothing rules it out.
  - 60-79: no check is poor, but one or two are unclear.
  - 40-59: one check is poor but the site could still work, or most checks are unclear.
  - 1-39: fails a hard requirement from the client's criteria (e.g. under the minimum size) or the land type clearly does not suit the use. Grade inside this band too:
      25-39 misses narrowly or on one point (e.g. 0.8 acres against a 1-acre minimum, commercial zoning, main road),
      10-24 misses clearly but has something going for it (right zoning, good road, fair price),
      1-9 fails on almost everything (e.g. a tiny residential lot on a side street).
  Never give 0. Spread the scores: rank sites against each other honestly, even when none fit well; do not give most sites the same score.

Base everything on the data given; never invent traffic counts, zoning or facts.

Listings:
${JSON.stringify(rows)}

Return ONLY JSON:
{"scores":[{"id":"","score":"<integer 1-100>","checks":{"size":"good","zoning":"unclear","location":"good","price":"unclear"}}]}
`;

const explainPrompt = (search, rows) => `
${brief(search)}

Each listing below has already been given a score out of 100 and four checks ("good", "unclear" or "poor"). Explain them; do not re-score, and do not contradict a check.

For each listing write:
  - notes: for zoning, location and price, at most 6 words giving the fact behind the check (e.g. zoning "residential homesite", location "quiet side street", price "$249,900, fair for size").
  - summary: 2-3 specific sentences on why it does or does not suit THIS use, naming the actual size, zoning, road and price. No generic filler.
  - pros: up to 3 short points that fit (e.g. "2.06 acres suits a drive-thru pad").
  - concerns: up to 3 short points that are poor or must be verified (e.g. "Zoning not stated; check it allows a drive-thru").
Base everything on the data given. Say "likely" or "appears" for inferences from the address; never invent traffic counts, zoning or facts.

Listings:
${JSON.stringify(rows)}

Return ONLY JSON:
{"sites":[{"id":"","notes":{"zoning":"","location":"","price":""},"summary":"","pros":[],"concerns":[]}]}
`;

function readScore(s, row, minAcres) {
  let score = Math.max(0, Math.min(100, Math.round(parseFloat(s.score) || 0)));
  const checks = readChecks(s.checks);
  const acres = parseAcres(row.size);
  // Why a score was held down, shown on the card.
  let capped = "";
  // The model sometimes rates undersized lots highly, so enforce the minimum here.
  if (minAcres && acres !== null && acres < minAcres) {
    checks.size = "poor";
    if (score > 45) {
      score = 45;
      capped = `Capped at 45: below your ${minAcres}-acre minimum`;
    }
  }
  // The model can still give every weak site 0, which ranks nothing. Keep a
  // floor from the four checks (good 10, unclear 5, poor 0 each), so a
  // weak site with good zoning and price still ranks above one with none.
  const floor = Object.values(checks).reduce((n, c) => n + (c === "good" ? 10 : c === "unclear" ? 5 : 0), 0);
  score = Math.max(score, floor, 1);
  // Keep the score in line with the checks: a poor check cannot be a strong fit.
  const poor = CHECKS.filter((k) => checks[k] === "poor");
  if (poor.length && score > 59) {
    score = 59;
    capped = `Capped at 59: ${poor.join(" and ")} marked poor`;
  }
  // Size is known exactly when the listing gives it, so state it plainly.
  const notes = acres === null ? {} : { size: sizeNote(acres, minAcres) };
  return { id: row.id, score, checks, notes, capped };
}

function readExplanation(s, row, minAcres) {
  const list = (v) => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean).slice(0, 3) : []);
  const notes = Object.fromEntries(CHECKS.map((k) => [k, String(s.notes?.[k] || "").trim().slice(0, 60)]));
  const acres = parseAcres(row.size);
  const concerns = list(s.concerns);
  if (acres !== null) {
    notes.size = sizeNote(acres, minAcres);
    if (minAcres && acres < minAcres) concerns.unshift(`Below the ${minAcres}-acre minimum (${roundAcres(acres)} acres listed)`);
  }
  return { id: row.id, whyItMayFit: String(s.summary || "").trim(), pros: list(s.pros), concerns: concerns.slice(0, 3), notes };
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Only POST allowed" });

  const explain = req.body?.step === "explain";
  const purpose = String(req.body?.purpose || "").trim();
  const preferences = String(req.body?.preferences || "").trim();
  const place = String(req.body?.place || "").trim();
  const listings = (Array.isArray(req.body?.listings) ? req.body.listings : []).slice(0, MAX_LISTINGS);
  const field = explain ? "sites" : "scores";

  if (!purpose) return res.status(400).json({ error: "Intended use is required" });
  if (!preferences) return res.status(400).json({ error: "Site criteria are required" });
  if (!listings.length) return res.status(200).json({ [field]: [] });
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
    ...(explain && { score: Math.round(Number(l.score) || 0), checks: readChecks(l.checks) }),
  }));

  try {
    // Results wait for every score (usually 4-9 s), so ask again rather than sit
    // out a stuck request.
    const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY, timeout: explain ? 50000 : 18000, maxRetries: explain ? 0 : 1 });
    const completion = await openai.chat.completions.create({
      model: process.env.OPENAI_MODEL || "gpt-4.1-mini",
      messages: [{ role: "user", content: (explain ? explainPrompt : scorePrompt)({ purpose, preferences, place }, rows) }],
      temperature: 0.2,
      response_format: { type: "json_object" },
    });
    const parsed = extractJson(completion.choices?.[0]?.message?.content);
    if (!Array.isArray(parsed?.[field])) return res.status(502).json({ error: "Could not read the AI's answer" });

    const minAcres = parseMinAcres(preferences);
    const known = new Map(rows.map((r) => [r.id, r]));
    const read = explain ? readExplanation : readScore;
    const usage = completion.usage || {};
    return res.status(200).json({
      [field]: parsed[field].filter((s) => known.has(String(s?.id))).map((s) => read(s, known.get(String(s.id)), minAcres)),
      tokenUsage: { inputTokens: usage.prompt_tokens || 0, outputTokens: usage.completion_tokens || 0, totalTokens: usage.total_tokens || 0 },
    });
  } catch (err) {
    return res.status(502).json({ error: err.message || "AI scoring failed" });
  }
}
