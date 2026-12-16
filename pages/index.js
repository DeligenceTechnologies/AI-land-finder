import { useRouter } from "next/router";
import { useEffect, useState } from "react";
import CitySearch from "@/components/CitySearch";
import DescribeSearch from "@/components/DescribeSearch";
import { Icon } from "@/components/ui";

const MODES = [
  { id: "describe", label: "Describe a site", icon: "spark" },
  { id: "city", label: "Search by city", icon: "pin" },
];

function ModeTabs({ mode, onChange }) {
  return (
    <div role="tablist" aria-label="Search mode" className="grid grid-cols-2 gap-1 rounded-xl border border-line bg-muted p-1">
      {MODES.map((m) => (
        <button
          key={m.id}
          type="button"
          role="tab"
          aria-selected={mode === m.id}
          onClick={() => onChange(m.id)}
          className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-2 py-2 text-[13px] font-semibold transition ${
            mode === m.id ? "bg-surface text-primary-ink shadow-sm ring-1 ring-line" : "text-ink-soft hover:text-ink"
          }`}
        >
          <Icon name={m.icon} className="h-4 w-4" />
          {m.label}
        </button>
      ))}
    </div>
  );
}

// Both search modes stay mounted, so switching keeps each one's inputs and results.
export default function Home() {
  const router = useRouter();
  const [mode, setMode] = useState("describe");

  useEffect(() => {
    if (router.isReady) setMode(router.query.mode === "city" ? "city" : "describe");
  }, [router.isReady, router.query.mode]);

  const changeMode = (next) => {
    setMode(next);
    router.replace(next === "city" ? "/?mode=city" : "/", undefined, { shallow: true, scroll: false });
  };

  const tabs = <ModeTabs mode={mode} onChange={changeMode} />;

  return (
    <div className="flex min-h-screen flex-col text-ink">
      {/* App bar */}
      <header className="sticky top-0 z-20 [background:var(--header)] shadow-sm">
        <div className="flex h-14 items-center justify-between px-4 sm:px-6">
          <div className="flex shrink-0 items-center gap-3">
            <span className="grid h-8 w-8 place-items-center rounded-lg bg-white/20 text-white shadow-sm ring-1 ring-white/30">
              <Icon name="layers" />
            </span>
            <span className="whitespace-nowrap text-[15px] font-semibold text-white">AI Land Finder</span>
            {mode === "describe" && (
              <>
                <span className="hidden h-5 w-px bg-white/30 sm:block" />
                <span className="hidden items-center gap-1.5 rounded-md bg-white/15 px-2.5 py-1 text-xs font-medium text-white ring-1 ring-white/20 sm:inline-flex">
                  <Icon name="pin" className="h-3.5 w-3.5 text-accent" /> Nashville, TN
                </span>
              </>
            )}
          </div>
        </div>
      </header>

      <DescribeSearch tabs={tabs} hidden={mode !== "describe"} />
      <CitySearch tabs={tabs} hidden={mode !== "city"} />
    </div>
  );
}
