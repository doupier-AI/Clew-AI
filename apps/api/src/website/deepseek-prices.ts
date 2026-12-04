import type { WebsitePrices } from "./pricing.js";

/**
 * DeepSeek official reference pricing (https://api-docs.deepseek.com/zh-cn/quick_start/pricing/):
 * Weekday (Mon-Fri) 09:00-12:00 / 14:00-18:00 UTC+8 peak rate; all other hours and weekends 50% off-peak.
 */
export function officialDeepSeekPrices(baseUrl: string, model: string, at = new Date().toISOString()): WebsitePrices | undefined {
  let url: URL; try { url = new URL(baseUrl); } catch { return undefined; }
  if (url.hostname !== "api.deepseek.com" || url.protocol !== "https:" || url.port || !["", "/", "/v1", "/v1/", "/anthropic", "/anthropic/"].includes(url.pathname)) return undefined;
  const timestamp = Date.parse(at);
  if (!Number.isFinite(timestamp) || timestamp < Date.parse("2026-11-18T04:00:00.000Z")) return undefined;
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
    schedule: { kind: "deepseek" },
  };
}
