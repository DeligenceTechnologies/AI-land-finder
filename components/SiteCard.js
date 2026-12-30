import { useState } from "react";
import { Icon, Spinner } from "@/components/ui";
import { pricePerSqft } from "@/lib/siteSort";

export function clampScore(score) {
  return Math.max(0, Math.min(100, Math.round(Number(score) || 0)));
}

export function fitLevel(score) {
  if (score >= 75) {
    return {
      label: "Strong fit",
      heading: "Top recommendation",
      stripe: "bg-emerald-500",
      bar: "bg-emerald-500",
      chip: "bg-emerald-50 text-emerald-700 ring-emerald-600/20",
      score: "text-emerald-600",
    };
  }
  if (score >= 50) {
    return {
      label: "Possible fit",
      heading: "Best match",
      stripe: "bg-amber-400",
      bar: "bg-amber-400",
      chip: "bg-amber-50 text-amber-800 ring-amber-600/20",
      score: "text-orange-500",
    };
  }
  // No label: the score speaks for itself.
  return {
    stripe: "bg-rose-500",
    bar: "bg-rose-500",
    score: "text-rose-500",
  };
}

// Stylised site plan used in place of listing photography.
function SitePlan({ seed = 0, className = "" }) {
  const parcels = [
    "M112 30 L248 24 L250 136 L118 138 Z",
    "M98 40 L250 40 L250 136 L172 136 L172 96 L98 96 Z",
    "M140 22 L250 34 L248 136 L128 130 Z",
    "M104 28 L250 28 L250 92 L206 136 L104 136 Z",
  ];
  const d = parcels[seed % parcels.length];
  const id = `hatch-${seed}`;
  return (
    <svg viewBox="0 0 360 180" preserveAspectRatio="xMidYMid slice" className={className} aria-hidden="true">
      <defs>
        <pattern id={id} width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <line x1="0" y1="0" x2="0" y2="7" stroke="var(--primary)" strokeOpacity="0.35" strokeWidth="2" />
        </pattern>
      </defs>
      <rect width="360" height="180" fill="var(--map)" />
      <g fill="var(--map-block)">
        <rect x="0" y="0" width="80" height="66" rx="3" />
        <rect x="0" y="78" width="80" height="62" rx="3" />
        <rect x="290" y="0" width="70" height="140" rx="3" />
      </g>
      <g fill="var(--map-tree)">
        <circle cx="34" cy="112" r="13" />
        <circle cx="322" cy="44" r="17" />
        <circle cx="54" cy="26" r="9" />
      </g>
      <path d="M0 156 H360" stroke="var(--map-road)" strokeWidth="20" />
      <path d="M272 0 V180" stroke="var(--map-road)" strokeWidth="18" />
      <path d="M0 156 H360 M272 0 V180" stroke="var(--map-block)" strokeWidth="1" strokeDasharray="6 6" />
      <path d={d} fill="var(--primary)" fillOpacity="0.18" stroke="var(--primary)" strokeWidth="2" strokeLinejoin="round" />
      <path d={d} fill={`url(#${id})`} />
    </svg>
  );
}

const CHECK_LABELS = { size: "Size", zoning: "Zoning / type", location: "Location", price: "Price" };
const CHECK_TONES = {
  good: { mark: "✓", cls: "bg-emerald-50 text-emerald-700 ring-emerald-600/20" },
  unclear: { mark: "?", cls: "bg-muted text-ink-soft ring-line" },
  poor: { mark: "✕", cls: "bg-rose-50 text-rose-700 ring-rose-600/20" },
};

// The AI's verdict: its checks, then (written later, once the site is on screen)
// a summary and what fits / what to watch.
function FitDetails({ item, onExplain }) {
  const [open, setOpen] = useState(false);
  const pros = item.pros || [];
  const concerns = item.concerns || [];
  const more = pros.length + concerns.length > 0;
  return (
    <div>
      {item.checks && (
        <div className="mb-2 flex flex-wrap gap-1">
          {Object.entries(CHECK_LABELS).filter(([k]) => item.checks[k]).map(([k, label]) => {
            const tone = CHECK_TONES[item.checks[k]];
            const note = item.notes?.[k];
            return (
              <span key={k} title={`${label}: ${item.checks[k]}`} className={`rounded-md px-1.5 py-0.5 text-[11px] ring-1 ring-inset ${tone.cls}`}>
                <span className="font-semibold">
                  {tone.mark} {label}
                </span>
                {note && <span className="font-normal opacity-90"> · {note}</span>}
              </span>
            );
          })}
        </div>
      )}
      {item.capped && (
        <p className="mb-2 flex items-center gap-1.5 text-xs font-medium text-ink-faint">
          <Icon name="alert" className="h-3.5 w-3.5" /> {item.capped}
        </p>
      )}
      {!item.explained &&
        (item.explainFailed ? (
          <p className="text-sm text-ink-faint">
            The explanation could not be written.{" "}
            <button type="button" onClick={onExplain} className="font-semibold text-primary-ink hover:underline">
              Try again
            </button>
          </p>
        ) : (
          <p className="flex items-center gap-2 text-sm text-ink-faint">
            <Spinner className="h-3.5 w-3.5" /> Writing the explanation…
          </p>
        ))}
      {item.whyItMayFit && <p className="text-sm leading-relaxed text-ink-soft">{item.whyItMayFit}</p>}
      {more && open && (
        <div className="mt-2 grid gap-2 text-[13px] sm:grid-cols-2">
          {pros.length > 0 && (
            <div>
              <div className="font-semibold text-emerald-700">What fits</div>
              <ul className="mt-0.5 space-y-0.5 text-ink-soft">
                {pros.map((p) => (
                  <li key={p} className="flex gap-1.5"><span className="text-emerald-600">+</span>{p}</li>
                ))}
              </ul>
            </div>
          )}
          {concerns.length > 0 && (
            <div>
              <div className="font-semibold text-rose-700">Watch out / verify</div>
              <ul className="mt-0.5 space-y-0.5 text-ink-soft">
                {concerns.map((c) => (
                  <li key={c} className="flex gap-1.5"><span className="text-rose-600">!</span>{c}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      {more && (
        <button type="button" onClick={() => setOpen((v) => !v)} className="mt-1 text-[13px] font-semibold text-primary-ink hover:text-primary-strong">
          {open ? "Hide details" : `Show what fits and what to check (${pros.length + concerns.length})`}
        </button>
      )}
      {item.details && open && <p className="mt-2 border-l-2 border-line pl-2 text-xs italic text-ink-faint">{item.detailsFrom || "From the listing"}: {item.details}</p>}
    </div>
  );
}

// One rated listing. item: a listing row ({ title, url, exactLink, price, size,
// zoning, channel }) plus its AI result ({ score, checks }, then whyItMayFit,
// pros and concerns once explained).
export function ResultCard({ item, index, rank, top, place, onExplain }) {
  const score = clampScore(item.score);
  const fit = fitLevel(score);
  const perSqft = pricePerSqft(item);
  return (
    <article
      className={`relative overflow-hidden rounded-xl border bg-surface transition hover:shadow-md ${
        top && score >= 50 ? "border-primary-muted shadow-md ring-1 ring-primary-muted" : "border-line shadow-sm"
      }`}
    >
      <span className={`absolute inset-y-0 left-0 w-1 ${fit.stripe}`} />
      <div className="grid gap-4 p-4 pl-5 sm:grid-cols-[150px_minmax(0,1fr)_120px] sm:items-start">
        <div>
          <a href={item.url} target="_blank" rel="noreferrer" className="relative block h-28 overflow-hidden rounded-lg sm:h-24" tabIndex={-1}>
            <SitePlan seed={index} className="h-full w-full" />
            {rank && (
              <span className="absolute left-1.5 top-1.5 rounded-md bg-accent px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-on-accent shadow-sm">
                #{rank}
              </span>
            )}
          </a>
          {/* Asking price and size, under the site plan */}
          <div className="mt-2 rounded-md bg-muted px-2 py-1.5 text-center">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-ink-faint">{item.priceLabel || "Asking price"}</div>
            <div className={`text-[15px] font-bold tabular-nums ${item.price ? "text-ink" : "text-ink-faint"}`}>{item.price || "Not listed"}</div>
            {perSqft != null && (
              <div className="text-xs tabular-nums text-ink-soft">
                {/C\$|CAD/i.test(item.price) ? "C$" : "$"}
                {perSqft.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} / sq ft
              </div>
            )}
          </div>
          {item.size && (
            <div className="mt-1.5 flex items-center justify-center gap-1.5 rounded-md bg-accent-soft px-2 py-1 text-xs font-semibold text-accent-ink">
              <Icon name="area" className="h-3.5 w-3.5" />
              {item.size}
            </div>
          )}
        </div>

        <div className="min-w-0">
          {top && fit.heading && (
            <div className="mb-1 inline-flex items-center gap-1 rounded-full bg-primary px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wider text-on-primary">
              <Icon name="spark" className="h-3.5 w-3.5" /> {fit.heading}
            </div>
          )}
          <h3 className="text-[17px] font-semibold leading-snug break-words">
            <a href={item.url} target="_blank" rel="noreferrer" className="text-ink hover:text-primary-ink hover:underline">
              {item.title || "Unnamed property"}
              <span className="ml-1 text-sm text-primary-ink">↗</span>
            </a>
          </h3>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs">
            {place && (
              <span className="inline-flex items-center gap-1 text-ink-faint">
                <Icon name="pin" className="h-3.5 w-3.5" /> {place}
              </span>
            )}
            <span className="rounded-md bg-muted px-1.5 py-0.5 font-medium text-ink-soft">
              {item.channel}
              {!item.exactLink && " · search page"}
            </span>
            {item.alsoOn?.map((o) => (
              <a
                key={o.channel}
                href={o.url}
                target="_blank"
                rel="noreferrer"
                className="rounded-md bg-muted px-1.5 py-0.5 font-medium text-ink-soft hover:text-primary-ink hover:underline"
              >
                Also on {o.channel} ↗
              </a>
            ))}
            <span className="rounded-md bg-muted px-1.5 py-0.5 font-medium text-ink-soft">Zoning: {item.zoning || "not stated"}</span>
            {item.type && <span className="rounded-md bg-muted px-1.5 py-0.5 font-medium text-ink-soft">{item.type}</span>}
            {fit.label && <span className={`rounded-md px-1.5 py-0.5 font-semibold ring-1 ring-inset ${fit.chip}`}>{fit.label}</span>}
          </div>
          <div className="mt-2.5">
            <FitDetails item={item} onExplain={onExplain} />
          </div>
        </div>

        <div className="flex items-center gap-3 border-t border-line pt-3 sm:block sm:border-0 sm:pt-0 sm:text-right">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-ink-faint">Match</div>
          <div className={`text-2xl font-bold tabular-nums ${fit.score}`}>
            {score}
            <span className="text-sm font-medium text-ink-faint">/100</span>
          </div>
          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted sm:mt-2">
            <div className={`h-full rounded-full ${fit.bar} transition-all duration-700`} style={{ width: `${score}%` }} />
          </div>
        </div>
      </div>
    </article>
  );
}

export function SkeletonCard() {
  return (
    <div className="grid animate-pulse gap-4 rounded-xl border border-line bg-surface p-4 sm:grid-cols-[150px_1fr_120px]">
      <div className="h-24 rounded-lg bg-muted" />
      <div className="space-y-2.5 py-1">
        <div className="h-5 w-2/3 rounded bg-line" />
        <div className="h-3 w-1/3 rounded bg-muted" />
        <div className="h-3 w-full rounded bg-muted" />
      </div>
      <div className="hidden space-y-2 py-1 sm:block">
        <div className="ml-auto h-6 w-16 rounded bg-muted" />
        <div className="h-1.5 w-full rounded bg-muted" />
      </div>
    </div>
  );
}
