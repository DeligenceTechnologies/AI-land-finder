import LandSearch from "@/components/LandSearch";
import { Icon } from "@/components/ui";

export default function Home() {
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
          </div>
        </div>
      </header>

      <LandSearch />
    </div>
  );
}
