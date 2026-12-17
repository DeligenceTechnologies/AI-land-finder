import { findListings } from "@/lib/landListings";

export const config = { maxDuration: 300 };

// The search can take a couple of minutes. Networks and proxies drop a request
// that sends nothing for that long (the browser then reports "Failed to fetch"),
// so the status and headers go out at once and a space every few seconds keeps
// the connection alive. Leading spaces are valid JSON, so the client still
// parses the body with res.json(); a failure is sent as { error } in it.
const KEEPALIVE_MS = 5000;

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Only POST allowed" });

  const place = String(req.body?.place || "").trim();
  const state = String(req.body?.state || "").trim();
  const types = Array.isArray(req.body?.types) ? req.body.types.map(String) : [];
  if (!place) return res.status(400).json({ error: "Pick a location" });

  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Accel-Buffering": "no",
  });
  res.write(" ");
  const keepAlive = setInterval(() => res.write(" "), KEEPALIVE_MS);

  let body;
  try {
    body = await findListings({ place, state, types });
  } catch (err) {
    body = { error: err.message || "Listing search failed" };
  } finally {
    clearInterval(keepAlive);
  }
  res.end(JSON.stringify(body));
}
