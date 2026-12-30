import { useEffect, useRef, useState } from "react";
import PinMap from "@/components/PinMap";
import { askAi, ErrorBox, failure, INPUT_CLASS, savedSite } from "@/components/LandSearch";
import { ResultCard, SkeletonCard } from "@/components/SiteCard";
import { EmptyState, Icon, Spinner } from "@/components/ui";
import { parseMinAcres, tooSmall } from "@/lib/landSize";
import { townOf, zipIn } from "@/lib/listingMerge";
import { zoningsDiffer } from "@/lib/zoning";

async function getJson(url, options) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({ error: `The server returned an error (${res.status})` }));
  if (!res.ok || data.error) throw new Error(data.error || "Lookup failed");
  return data;
}

const Field = ({ label, required, children }) => (
  <label className="mt-4 block">
    <span className="mb-1.5 block text-sm font-semibold text-ink">
      {label} {required && <span className="text-rose-500">*</span>}
    </span>
    {children}
  </label>
);

const PRICE_LABELS = { asking: "Asking price", estimate: "Estimated value", assessed: "Assessed value", sold: "Last sold for" };
const FACTS = { price: "Price", size: "Size", zoning: "Zoning" };

// Which of the values shared with the Find sites tab still have to be asked for.
const emptyIn = (p) => ({ purpose: !p.purpose.trim(), preferences: !p.preferences.trim() });

// Testing: one property the user already has in mind, given by address or by a
// pin on the map, scored like a search result and shown on the same card. The
// intended use and criteria come from the Find sites tab, and the price, size and
// zoning from the web; the user is asked only for what is missing. A property for
// sale is scored on the same data as in Find sites, and one that a recent search
// there already scored keeps that score, so the two tabs agree.
export default function PropertyCheck({ project, active }) {
  const { purpose, setPurpose, preferences, setPreferences, location } = project;
  // Decided when the tab opens, so a field does not vanish while it is typed in.
  const [asking, setAsking] = useState(() => emptyIn(project));
  const [address, setAddress] = useState("");
  const [extra, setExtra] = useState({ price: "", size: "", zoning: "" });
  const [pin, setPin] = useState(null);
  const [spot, setSpot] = useState(null); // { road, country } at the pin
  const [locating, setLocating] = useState(false);
  const [locError, setLocError] = useState("");
  const [suggestions, setSuggestions] = useState(null);
  const [stage, setStage] = useState("");
  const [result, setResult] = useState(null); // the property, its facts, card item and tokens (see check)
  const [error, setError] = useState("");
  const pinRun = useRef(0);
  const checkRun = useRef(0);
  // The address last filled in by us, which needs no suggestions.
  const filled = useRef("");
  const results = useRef(null);

  useEffect(() => {
    if (active) setAsking(emptyIn(project));
  }, [active]);

  useEffect(() => {
    setSuggestions(null);
    const q = address.trim();
    if (q.length < 4 || address === filled.current) return;
    let stale = false;
    // Debounce: Nominatim allows about one request per second.
    const wait = setTimeout(async () => {
      setLocError("");
      try {
        const { locations } = await getJson(`/api/lands/locations?q=${encodeURIComponent(q)}${location ? `&near=${location.bbox.join(",")}` : ""}`);
        if (!stale) setSuggestions(locations);
      } catch (e) {
        if (!stale) setLocError(failure(e));
      }
    }, 700);
    return () => {
      stale = true;
      clearTimeout(wait);
    };
  }, [address]);

  function fillAddress(address) {
    filled.current = address;
    setAddress(address);
    setSuggestions(null);
  }

  // Looks up the road at the pin. A pin dropped on the map also gives the address.
  async function place(next, { fill }) {
    const run = ++pinRun.current;
    setPin(next);
    setSpot(null);
    setLocError("");
    setLocating(true);
    try {
      const found = await getJson(`/api/lands/property?lat=${next.lat}&lon=${next.lon}`);
      if (run !== pinRun.current) return;
      setSpot(found);
      if (fill) fillAddress(found.address);
    } catch (e) {
      if (run !== pinRun.current) return;
      setLocError(failure(e));
      if (fill) fillAddress("");
    } finally {
      if (run === pinRun.current) setLocating(false);
    }
  }

  function pickAddress(s) {
    const typed = address.trim();
    const wantsNumber = /^\d/.test(typed);
    const streetOnly = wantsNumber && !/^\d/.test(s.address || "");
    // Keep a full address as typed: the map may name another town for the same ZIP,
    // or only know the street.
    fillAddress(streetOnly || (typed.includes(",") && zipIn(typed)) ? typed : s.address || s.name);
    place({ lat: s.lat, lon: s.lon, streetOnly }, { fill: false });
  }

  function typeAddress(e) {
    setAddress(e.target.value);
    // A pin that came from another address no longer applies.
    if (pin && !pin.dropped) {
      pinRun.current += 1;
      setPin(null);
      setSpot(null);
      setLocating(false);
    }
  }

  const checking = Boolean(stage);
  const numbered = /^[1-9]/.test(address.trim());
  const findable = numbered || Boolean(zipIn(address));
  const ready = Boolean(pin && spot && address.trim() && purpose.trim() && preferences.trim() && !checking);

  // Finds the property's figures online, then scores it.
  async function check(e) {
    e.preventDefault();
    if (!ready) return;
    const run = ++checkRun.current;
    setError("");
    setResult(null);
    setExtra({ price: "", size: "", zoning: "" });
    requestAnimationFrame(() => results.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }));

    const place = address.trim();
    const base = {
      address: place,
      spot,
      criteria: { purpose: purpose.trim(), preferences: preferences.trim(), place },
      mapUrl: `https://www.google.com/maps/search/?api=1&query=${pin.lat},${pin.lon}`,
      facts: {},
      url: null,
      note: "",
      listed: false,
      otherZonings: [],
      tokens: { lookup: 0, score: 0, explain: 0 },
    };
    if (findable) {
      setStage("Finding the price, size and zoning…");
      try {
        const found = await getJson("/api/lands/property", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ address: place }),
        });
        base.facts = found.facts;
        base.listed = found.listed;
        base.url = found.url;
        base.tokens.lookup = found.tokens;
        base.otherZonings = found.otherZonings || [];
        if (!numbered && found.url) {
          base.note = "Matched on the street and ZIP, because the address has no street number. Check that the linked page is the lot you mean.";
        }
        if (found.otherSizes?.length) {
          base.note = `Other pages give this address a different size (${found.otherSizes.join(", ")}), so it may be several lots. Check that the linked page is the lot you mean.`;
        }
      } catch (err) {
        base.note = `The online lookup failed (${failure(err)}).`;
      }
    } else {
      base.note = "Price, size and zoning were not looked up, because the address has no street number or ZIP code.";
    }
    if (run !== checkRun.current) return;
    const saved = savedSite(place, base.criteria);
    if (saved) showSaved(base, saved);
    // An address alone would get a low score that says nothing about the site.
    else if (!Object.keys(FACTS).some((k) => base.facts[k])) {
      setResult({ ...base, item: null });
      setStage("");
    }
    else await score(base, run);
  }

  // The listing and score from Find sites as they are. The pages just read only
  // show whether another one gives a different zoning.
  function showSaved(base, { listing, score }) {
    const fact = (key) => (listing[key] ? { value: listing[key], source: listing.channel, url: listing.url } : null);
    const facts = { price: fact("price"), size: fact("size"), zoning: fact("zoning"), type: fact("type"), details: fact("details") };
    if (facts.price) facts.price.kind = "asking";
    const next = {
      ...base,
      facts,
      url: listing.url,
      listed: true,
      reused: true,
      note: "Same listing and score as in your recent Find sites search.",
      otherZonings: listing.zoning ? [base.facts.zoning, ...base.otherZonings].filter((z) => z && zoningsDiffer(z.value, listing.zoning)) : [],
      item: { ...listing, ...score, id: "1", exactLink: true },
    };
    setResult(next);
    setStage("");
    if (!score.explained) explain(next);
  }

  // Scores again with the figures the user filled in for those not found.
  function addMissing(e) {
    e.preventDefault();
    const given = {
      price: Number(extra.price) > 0 && { value: `${result.spot.country === "ca" ? "C$" : "$"}${Number(extra.price).toLocaleString("en-US")}`, kind: "asking" },
      size: Number(extra.size) > 0 && { value: `${Number(extra.size)} acres` },
      zoning: extra.zoning.trim() && { value: extra.zoning.trim() },
    };
    const facts = { ...result.facts };
    for (const k of Object.keys(given)) if (given[k]) facts[k] = { ...given[k], source: "you" };
    setError("");
    setExtra({ price: "", size: "", zoning: "" });
    score({ ...result, reused: false, note: "", facts, tokens: { ...result.tokens } }, ++checkRun.current);
  }

  async function score(base, run) {
    const { address, spot, criteria, facts, tokens, otherZonings, listed } = base;
    const live = () => run === checkRun.current;
    setStage("Scoring it against your criteria…");
    const kind = facts.price?.kind;
    // A listing is scored on what it says, as in Find sites.
    const notes = listed ? [facts.details?.value].filter(Boolean) : [
      otherZonings.length > 0 && `Zoning is disputed: other pages say ${otherZonings.map((z) => `"${z.value}"`).join(", ")}`,
      kind && kind !== "asking" && `Not listed for sale; the price is ${{ estimate: "an online estimate", assessed: "the tax-assessed value", sold: "a past sale price" }[kind]}`,
      spot.road && `Nearest road on the map: ${spot.road}`,
      facts.details?.value,
    ].filter(Boolean);
    const item = {
      id: "1",
      title: address,
      url: base.url || base.mapUrl,
      exactLink: true,
      channel: facts.price?.source === "you" || !facts.price ? "Your property" : facts.price.source,
      price: facts.price?.value || null,
      priceLabel: PRICE_LABELS[kind] || "Price",
      size: facts.size?.value || null,
      zoning: facts.zoning?.value || null,
      type: facts.type?.value || null,
      details: notes.join(". "),
      detailsFrom: "Used for this score",
    };
    try {
      let scored = tooSmall(item.size, parseMinAcres(criteria.preferences));
      if (!scored) {
        const { answers, tokens: used } = await askAi("score", criteria, [item]);
        tokens.score += used;
        if (!answers[0]) throw new Error("The AI did not return a score");
        scored = answers[0];
      }
      if (!live()) return;
      const next = { ...base, tokens, item: { ...item, ...scored } };
      setResult(next);
      if (!scored.explained) explain(next);
    } catch (err) {
      if (live()) setError(failure(err));
    } finally {
      if (live()) setStage("");
    }
  }

  async function explain({ item, criteria }) {
    const run = checkRun.current;
    const update = (changes, used = 0) =>
      run === checkRun.current &&
      setResult((r) => r && { ...r, tokens: { ...r.tokens, explain: r.tokens.explain + used }, item: { ...r.item, ...changes } });
    update({ explainFailed: false });
    try {
      const { answers, tokens } = await askAi("explain", criteria, [item]);
      update(answers[0] ? { ...answers[0], explained: true } : { explainFailed: true }, tokens);
    } catch {
      update({ explainFailed: true });
    }
  }

  const known = [
    ["purpose", "Intended use", purpose],
    ["preferences", "Site criteria", preferences],
  ].filter(([key]) => !asking[key]);
  const missing = result ? Object.keys(FACTS).filter((k) => !result.facts[k]) : [];

  return (
    <div className="flex flex-1 flex-col lg:flex-row">
      <aside className="border-b border-line [background:var(--sidebar)] lg:sticky lg:top-14 lg:h-[calc(100vh-3.5rem)] lg:w-[380px] lg:shrink-0 lg:overflow-y-auto lg:border-b-0 lg:border-r">
        <form onSubmit={check} className="flex min-h-full flex-col p-5 sm:p-6">
          <label className="block text-sm font-semibold text-ink" htmlFor="property-address">
            Property address <span className="text-rose-500">*</span>
          </label>
          <div className="relative mt-1.5">
            <input id="property-address" value={address} onChange={typeAddress} autoComplete="off" placeholder="Type an address, or click the map" className={INPUT_CLASS} />
            {locating && <Spinner className="absolute right-3 top-3.5 h-4 w-4 text-ink-faint" />}
            {suggestions?.length > 0 && (
              <ul className="absolute inset-x-0 top-full z-10 mt-1 max-h-72 overflow-y-auto rounded-lg border border-line bg-surface p-1 shadow-lg">
                {suggestions.map((s) => (
                  <li key={s.id}>
                    <button type="button" onClick={() => pickAddress(s)} className="w-full rounded-md px-3 py-2 text-left text-sm hover:bg-primary-soft">
                      {s.name}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          {locError ? (
            <p className="mt-1.5 text-xs text-rose-600">{locError}</p>
          ) : (
            <p className="mt-1.5 text-xs text-ink-faint">
              {!pin && suggestions?.length === 0
                ? "Address not found. Click the property on the map instead."
                : !pin
                  ? "Choose a suggestion, or click the property on the map. USA and Canada only."
                  : pin.streetOnly
                    ? "Only the street was found. Drag the pin to the exact property."
                    : pin.dropped
                      ? numbered
                        ? "Nearest address to the pin. Correct it if this is not the property."
                        : "Add the street number if it has one, so the right lot is found."
                      : "Drag the pin if it is not on the right spot."}
            </p>
          )}

          {known.length > 0 && (
            <dl className="mt-5 rounded-lg border border-line bg-surface p-3.5 text-sm">
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-xs font-medium text-ink-faint">From Find sites</span>
                <button type="button" onClick={() => setAsking({ purpose: true, preferences: true })} className="text-xs font-semibold text-primary-ink hover:underline">
                  Edit
                </button>
              </div>
              {known.map(([key, label, value]) => (
                <div key={key} className="mt-2">
                  <dt className="font-semibold text-ink">{label}</dt>
                  <dd className="break-words text-ink-soft">{value}</dd>
                </div>
              ))}
            </dl>
          )}

          {asking.purpose && (
            <Field label="Intended use" required>
              <input value={purpose} onChange={(e) => setPurpose(e.target.value)} placeholder="e.g. a drive-thru coffee shop" className={INPUT_CLASS} />
            </Field>
          )}
          {asking.preferences && (
            <Field label="Site criteria" required>
              <textarea rows={3} value={preferences} onChange={(e) => setPreferences(e.target.value)} placeholder="e.g. 1 to 3 acres, commercial zoning, frontage on a busy main road" className={`${INPUT_CLASS} resize-y leading-relaxed`} />
            </Field>
          )}

          <div className="mt-6 lg:mt-auto lg:pt-6">
            <button
              type="submit"
              disabled={!ready}
              className="inline-flex w-full items-center justify-center gap-2 rounded-lg [background:var(--cta)] px-5 py-3 text-[15px] font-semibold text-on-primary shadow-md shadow-primary/25 transition hover:brightness-110 focus:outline-none focus:ring-4 focus:ring-primary/25 disabled:cursor-not-allowed disabled:[background:var(--line)] disabled:text-ink-faint disabled:shadow-none"
            >
              {checking ? <Spinner className="h-4 w-4" /> : <Icon name="search" />} {checking ? "Checking…" : "Check this property"}
            </button>
            <p className="mt-2 text-center text-xs text-ink-faint">Price, size and zoning are looked up online for you.</p>
          </div>
        </form>
      </aside>

      <main className="min-w-0 flex-1 p-4 sm:p-6 lg:p-8">
        <PinMap pin={pin} bbox={location?.bbox} onPin={(p) => place({ ...p, dropped: true }, { fill: true })} />
        <div ref={results} aria-live="polite" className="mt-5 scroll-mt-20">
          {checking && (
            <>
              <div className="mb-3 flex items-center gap-2.5 text-sm font-semibold text-primary-ink">
                <Spinner className="h-4 w-4 text-primary" /> {stage}
              </div>
              <SkeletonCard />
            </>
          )}
          {error && <ErrorBox title="The property could not be checked" message={error} />}
          {result && !checking && (
            <>
              {result.item ? (
                <ResultCard item={result.item} index={0} place={townOf(result.address)} onExplain={() => explain(result)} />
              ) : (
                <div role="note" className="rounded-xl border border-line bg-surface p-4">
                  <div className="text-sm font-semibold text-ink">Not enough information to score {result.address}</div>
                  <p className="mt-0.5 text-sm text-ink-soft">No price, size or zoning was found for it, so a score would be a guess.</p>
                </div>
              )}

              {result.otherZonings.length > 0 && (
                <div role="note" className="mt-3 flex gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
                  <Icon name="alert" className="mt-0.5 h-4 w-4 shrink-0" />
                  <div>
                    <div className="font-semibold">Pages disagree on the zoning</div>
                    <p className="mt-0.5">
                      Scored as {result.facts.zoning.value} ({result.facts.zoning.source}), but{" "}
                      {result.otherZonings.map((z, i) => (
                        <span key={z.url}>
                          {i > 0 && ", "}
                          <a href={z.url} target="_blank" rel="noreferrer" className="font-medium underline">{z.source}</a> says “{z.value}”
                        </span>
                      ))}
                      . Confirm it with the local planning office.
                    </p>
                  </div>
                </div>
              )}

              {missing.length > 0 && (
                <form onSubmit={addMissing} className="mt-3 rounded-xl border border-line bg-surface p-4">
                  <div className="text-sm font-semibold text-ink">{result.reused ? "Not in the listing" : "Not found online"}: {missing.map((k) => FACTS[k].toLowerCase()).join(", ")}</div>
                  <p className="mt-0.5 text-xs text-ink-faint">If you know {missing.length > 1 ? "any of these" : "it"}, add it {result.item ? "for a more accurate score" : "to get a score"}.</p>
                  <div className="mt-3 flex flex-wrap items-end gap-3">
                    {missing.map((k) => (
                      <label key={k} className="min-w-36 flex-1 text-xs font-medium text-ink-soft">
                        {{ price: `Price (${result.spot.country === "ca" ? "C$" : "$"})`, size: "Size (acres)", zoning: "Zoning" }[k]}
                        <input
                          {...(k === "zoning" ? { maxLength: 120 } : { type: "number", min: "0", step: "any" })}
                          value={extra[k]}
                          onChange={(e) => setExtra((x) => ({ ...x, [k]: e.target.value }))}
                          className={`${INPUT_CLASS} mt-1`}
                        />
                      </label>
                    ))}
                    <button
                      type="submit"
                      disabled={!missing.some((k) => (k === "zoning" ? extra[k].trim() : Number(extra[k]) > 0))}
                      className="rounded-lg bg-primary px-4 py-3 text-sm font-semibold text-on-primary hover:bg-primary-strong disabled:cursor-not-allowed disabled:bg-line disabled:text-ink-faint"
                    >
                      Update score
                    </button>
                  </div>
                </form>
              )}

              <TokenUse tokens={result.tokens} />

              <div className="mt-3 space-y-1 text-xs text-ink-faint">
                <p>
                  {Object.keys(FACTS).map((k, i) => {
                    const fact = result.facts[k];
                    return (
                      <span key={k}>
                        {i > 0 && " · "}
                        {FACTS[k]}: {!fact ? "not found" : fact.url ? <a href={fact.url} target="_blank" rel="noreferrer" className="text-primary-ink hover:underline">{fact.source} ↗</a> : `from ${fact.source}`}
                      </span>
                    );
                  })}
                </p>
                {result.note && <p>{result.note}</p>}
                <p>Preliminary AI screen for {result.criteria.purpose}. Confirm price, size and zoning before acting.</p>
              </div>
            </>
          )}
          {!checking && !error && !result && (
            <EmptyState title="No property checked yet" body="Enter an address or drop a pin, then select Check this property. Its price, size and zoning are looked up for you." />
          )}
        </div>
      </main>
    </div>
  );
}

// AI tokens spent on this property, by step.
function TokenUse({ tokens }) {
  const steps = [
    ["Price, size and zoning lookup", tokens.lookup],
    ["Score", tokens.score],
    ["Explanation", tokens.explain],
    ["Total tokens used", tokens.lookup + tokens.score + tokens.explain],
  ];
  return (
    <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-3 rounded-xl border border-line bg-surface px-4 py-3 sm:grid-cols-4">
      {steps.map(([label, n], i) => (
        <div key={label}>
          <dt className="text-xs text-ink-faint">{label}</dt>
          <dd className={`mt-0.5 text-base font-bold tabular-nums ${i === 3 ? "text-primary-ink" : "text-ink"}`}>{n.toLocaleString("en-US")}</dd>
        </div>
      ))}
    </dl>
  );
}
