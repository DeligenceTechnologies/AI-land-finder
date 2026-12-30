import { useState } from "react";
import LandSearch from "@/components/LandSearch";
import PropertyCheck from "@/components/PropertyCheck";
import { Icon } from "@/components/ui";

const TABS = [
  { id: "find", label: "Find sites" },
  { id: "check", label: "Check a property", badge: "Test" },
];

export default function Home() {
  const [tab, setTab] = useState("find");
  // What the user is looking for, shared by both tabs.
  const [purpose, setPurpose] = useState("");
  const [preferences, setPreferences] = useState("");
  const [location, setLocation] = useState(null);
  const [types, setTypes] = useState(["vacant", "commercial", "industrial"]);
  const project = { purpose, setPurpose, preferences, setPreferences, location, setLocation, types, setTypes };
  // Tabs stay mounted once opened, so switching keeps the form and results.
  const [checkOpened, setCheckOpened] = useState(false);

  function open(id) {
    setTab(id);
    if (id === "check") setCheckOpened(true);
  }

  const panel = (id) => ({ role: "tabpanel", id: `panel-${id}`, "aria-labelledby": `tab-${id}`, className: tab === id ? "flex flex-1 flex-col" : "hidden" });

  return (
    <div className="flex min-h-screen flex-col text-ink">
      {/* App bar */}
      <header className="sticky top-0 z-20 [background:var(--header)] shadow-sm">
        <div className="flex h-14 items-center gap-4 px-4 sm:gap-8 sm:px-6">
          <div className="flex shrink-0 items-center gap-3">
            <span className="grid h-8 w-8 place-items-center rounded-lg bg-white/20 text-white shadow-sm ring-1 ring-white/30">
              <Icon name="layers" />
            </span>
            <span className="hidden whitespace-nowrap text-[15px] font-semibold text-white sm:inline">AI Land Finder</span>
          </div>
          <div role="tablist" aria-label="Mode" className="flex gap-1">
            {TABS.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                id={`tab-${t.id}`}
                aria-selected={tab === t.id}
                aria-controls={`panel-${t.id}`}
                onClick={() => open(t.id)}
                className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1.5 text-sm font-semibold text-white transition ${tab === t.id ? "bg-white/20" : "hover:bg-white/10"}`}
              >
                {t.label}
                {t.badge && <span className="rounded bg-accent px-1.5 py-0.5 text-[11px] text-on-accent">{t.badge}</span>}
              </button>
            ))}
          </div>
        </div>
      </header>

      <div {...panel("find")}>
        <LandSearch project={project} />
      </div>
      <div {...panel("check")}>{checkOpened && <PropertyCheck project={project} active={tab === "check"} />}</div>
    </div>
  );
}
