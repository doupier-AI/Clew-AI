import { isIsoDateList, type WebsitePrices } from "./pricing.js";

/**
 * Verified official China State Council statutory holidays and compensatory workdays:
 * - 2026: 国办发明电〔2025〕7号 (https://www.beijing.gov.cn/zhengce/zhengcefagui/202511/t20251104_4258873.html)
 * - 2027: 国办发明电〔2026〕10号
 * - DeepSeek pricing: https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
 * Future years require explicit configuration via CLEW_DEEPSEEK_CALENDAR_JSON or a new release, never guessed dates.
 */
const DEFAULT_YEARS = [2026, 2027] as const;

function expandYearRanges(year: number, ranges: ReadonlyArray<readonly [number, number, number]>): string[] {
  return ranges.flatMap(([month, first, last]) =>
    Array.from({ length: last - first + 1 }, (_, i) =>
      `${year}-${String(month).padStart(2, "0")}-${String(first + i).padStart(2, "0")}`),
  );
}

const DEFAULT_HOLIDAYS: readonly string[] = [
  ...expandYearRanges(2026, [[1, 1, 3], [2, 15, 23], [4, 4, 6], [5, 1, 5], [6, 19, 21], [9, 25, 27], [10, 1, 7]]),
  ...expandYearRanges(2027, [[1, 1, 3], [2, 5, 13], [4, 3, 5], [5, 1, 5], [6, 9, 9], [9, 15, 15], [10, 1, 7]]),
];

const DEFAULT_WORKDAYS: readonly string[] = [
  "2026-01-04", "2026-02-14", "2026-02-28", "2026-05-09", "2026-09-20", "2026-10-10",
  "2027-01-31", "2027-02-14", "2027-05-08", "2027-09-26", "2027-10-09",
];

function resolveCalendar(): { years: number[]; holidays: string[]; workdays: string[] } {
  const raw = process.env.CLEW_DEEPSEEK_CALENDAR_JSON?.trim();
  if (!raw) {
    return { years: [...DEFAULT_YEARS], holidays: [...DEFAULT_HOLIDAYS], workdays: [...DEFAULT_WORKDAYS] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("CLEW_DEEPSEEK_CALENDAR_JSON must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("CLEW_DEEPSEEK_CALENDAR_JSON must be an object");
  }
  const { years, holidays, workdays } = parsed as { years?: unknown; holidays?: unknown; workdays?: unknown };
  if (!Array.isArray(years) || years.length === 0 || !years.every((y) => Number.isSafeInteger(y) && y >= 2000 && y <= 9999)) {
    throw new Error("CLEW_DEEPSEEK_CALENDAR_JSON.years must be a non-empty array of integer years");
  }
  if (holidays !== undefined && !isIsoDateList(holidays)) {
    throw new Error("CLEW_DEEPSEEK_CALENDAR_JSON.holidays must be valid YYYY-MM-DD dates");
  }
  if (workdays !== undefined && !isIsoDateList(workdays)) {
    throw new Error("CLEW_DEEPSEEK_CALENDAR_JSON.workdays must be valid YYYY-MM-DD dates");
  }
  return {
    years: [...new Set([...DEFAULT_YEARS, ...(years as number[])])].sort((a, b) => a - b),
    holidays: [...new Set([...DEFAULT_HOLIDAYS, ...((holidays as string[] | undefined) ?? [])])],
    workdays: [...new Set([...DEFAULT_WORKDAYS, ...((workdays as string[] | undefined) ?? [])])],
  };
}

export function officialDeepSeekPrices(baseUrl: string, model: string, at = new Date().toISOString()): WebsitePrices | undefined {
  let url: URL; try { url = new URL(baseUrl); } catch { return undefined; }
  if (url.hostname !== "api.deepseek.com" || url.protocol !== "https:" || url.port || !["", "/", "/v1", "/v1/", "/anthropic", "/anthropic/"].includes(url.pathname)) return undefined;
  const date = new Date(new Date(at).getTime() + 8 * 3600_000);
  if (!Number.isFinite(date.getTime()) || at < "2026-11-18T04:00:00.000Z") return undefined;
  const calendar = resolveCalendar();
  if (!calendar.years.includes(date.getUTCFullYear())) return undefined;
  const flash = ["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp"].includes(model);
  if (!flash && model !== "deepseek-v4-pro") return undefined;
  return {
    input: flash ? "2" : "9",
    cachedInput: flash ? "0.04" : "0.30",
    output: flash ? "8" : "27",
    search: "0.005",
    currency: "CNY",
    tools: { web_search: "0", web_search_requests: "0", web_fetch_requests: "0" },
    effectiveFrom: "2026-11-18T04:00:00.000Z",
    schedule: { kind: "deepseek", years: calendar.years, holidays: calendar.holidays, workdays: calendar.workdays },
  };
}
