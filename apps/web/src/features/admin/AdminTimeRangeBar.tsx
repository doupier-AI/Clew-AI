import type {
  AdminResolvedGranularity,
  AdminTimeGranularity,
  AdminTimeRangePreset,
} from "@clew/capture-contracts";
import { getGranularityLabel } from "./admin-types";

export interface AdminTimeRangeValue {
  range: AdminTimeRangePreset;
  granularity: AdminTimeGranularity;
  from: string;
  to: string;
}

const PRESET_OPTIONS: Array<{ value: AdminTimeRangePreset; label: string }> = [
  { value: "7d", label: "近 7 天" },
  { value: "30d", label: "近 30 天" },
  { value: "90d", label: "近 90 天" },
  { value: "180d", label: "近半年" },
  { value: "1y", label: "近 1 年" },
  { value: "all", label: "全部" },
  { value: "custom", label: "自定义" },
];

const GRANULARITY_OPTIONS: Array<{ value: AdminTimeGranularity; label: string }> = [
  { value: "auto", label: "自动" },
  { value: "day", label: "按日" },
  { value: "week", label: "按周" },
  { value: "month", label: "按月" },
];

export interface AdminTimeRangeBarProps {
  value: AdminTimeRangeValue;
  resolvedGranularity?: AdminResolvedGranularity;
  earliestDataDate?: string | null;
  includeToday?: boolean;
  ariaLabel?: string;
  onChange: (next: AdminTimeRangeValue) => void;
}

export function AdminTimeRangeBar({
  value,
  resolvedGranularity,
  earliestDataDate,
  includeToday = false,
  ariaLabel = "时间区间与粒度",
  onChange,
}: AdminTimeRangeBarProps) {
  const presets = includeToday
    ? [{ value: "1d" as AdminTimeRangePreset, label: "今日" }, ...PRESET_OPTIONS]
    : PRESET_OPTIONS;

  return (
    <div className="adm-range-bar" role="group" aria-label={ariaLabel}>
      <div className="adm-seg-group" role="radiogroup" aria-label="时间区间">
        {presets.map((opt) => {
          const active = value.range === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={active}
              className={`adm-seg-btn${active ? " is-active" : ""}`}
              onClick={() => onChange({ ...value, range: opt.value })}
            >
              {opt.label}
            </button>
          );
        })}
      </div>

      {value.range === "custom" ? (
        <div className="adm-range-custom">
          <input
            type="date"
            className="adm-compact-input"
            aria-label="自定义起始日期"
            value={value.from}
            onChange={(event) => onChange({ ...value, from: event.target.value })}
          />
          <span className="settings-note">至</span>
          <input
            type="date"
            className="adm-compact-input"
            aria-label="自定义截止日期"
            value={value.to}
            onChange={(event) => onChange({ ...value, to: event.target.value })}
          />
        </div>
      ) : null}

      <div className="adm-seg-group" role="radiogroup" aria-label="聚合粒度">
        {GRANULARITY_OPTIONS.map((opt) => {
          const active = value.granularity === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={active}
              className={`adm-seg-btn${active ? " is-active" : ""}`}
              onClick={() => onChange({ ...value, granularity: opt.value })}
            >
              {opt.value === "auto" && resolvedGranularity
                ? `自动(${getGranularityLabel(resolvedGranularity)})`
                : opt.label}
            </button>
          );
        })}
      </div>

      {earliestDataDate ? (
        <span className="adm-range-meta" title="历史滚动汇总表最早记录日期">
          最早数据 {earliestDataDate}
        </span>
      ) : null}
    </div>
  );
}

export function buildTimeRangeQuery(value: AdminTimeRangeValue): URLSearchParams {
  const params = new URLSearchParams();
  params.set("range", value.range);
  if (value.granularity !== "auto") params.set("granularity", value.granularity);
  if (value.range === "custom") {
    if (value.from) params.set("from", value.from);
    if (value.to) params.set("to", value.to);
  }
  return params;
}
