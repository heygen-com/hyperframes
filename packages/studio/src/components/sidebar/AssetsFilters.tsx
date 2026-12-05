import { useStudioI18n } from "../../i18n/StudioI18n";
import { FILTER_ORDER, type MediaCategory } from "./assetHelpers";
import type { UsageFilter } from "./AssetsTab";

function filterTone(selected: boolean): string {
  return selected
    ? "bg-panel-accent/15 text-accent-ink"
    : "bg-panel-input text-panel-text-3 hover:text-panel-text-1";
}

export function AssetsFilters({
  counts,
  activeFilter,
  onFilterChange,
  usageFilter,
  onUsageFilterChange,
  usageCounts,
}: {
  counts: Record<string, number>;
  activeFilter: MediaCategory | "all";
  onFilterChange: (filter: MediaCategory | "all") => void;
  usageFilter: UsageFilter;
  onUsageFilterChange: (filter: UsageFilter) => void;
  usageCounts: { used: number; unused: number };
}) {
  const { t } = useStudioI18n();
  return (
    <div className="flex gap-1.5 flex-wrap">
      <button
        onClick={() => onFilterChange("all")}
        aria-pressed={activeFilter === "all"}
        className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors active:scale-[0.98] ${filterTone(
          activeFilter === "all",
        )}`}
      >
        {t("common.all")} {counts.all}
      </button>
      {FILTER_ORDER.map((cat) =>
        counts[cat] > 0 ? (
          <button
            key={cat}
            onClick={() => onFilterChange(activeFilter === cat ? "all" : cat)}
            aria-pressed={activeFilter === cat}
            className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors active:scale-[0.98] ${filterTone(
              activeFilter === cat,
            )}`}
          >
            {t(`assets.${cat}`)} {counts[cat]}
          </button>
        ) : null,
      )}
      {usageCounts.used > 0 && usageCounts.unused > 0 && (
        <>
          <span className="w-px self-stretch bg-panel-input mx-0.5" aria-hidden="true" />
          <button
            onClick={() => onUsageFilterChange(usageFilter === "used" ? "all" : "used")}
            className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors ${filterTone(
              usageFilter === "used",
            )}`}
          >
            {t("assets.used", { count: usageCounts.used })}
          </button>
          <button
            onClick={() => onUsageFilterChange(usageFilter === "unused" ? "all" : "unused")}
            className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors ${filterTone(
              usageFilter === "unused",
            )}`}
          >
            {t("assets.unused", { count: usageCounts.unused })}
          </button>
        </>
      )}
    </div>
  );
}
