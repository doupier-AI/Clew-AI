import type { ProcessStepCategory } from "@clew/capture-contracts";
import type { IconName } from "../../../components/ui/Icon";

/**
 * 与 `apps/web/src/components/ui/Icon.tsx` 的 `IconName` 保持编译期同步的只读白名单。
 * `Icon.tsx` 的 `renderPaths` 无 default 分支，绝不可将未经校验的外部字符串直接传入 `<Icon />`。
 */
const ICON_NAME_WHITELIST: Readonly<Record<IconName, true>> = Object.freeze({
  alert: true,
  archive: true,
  "arrow-left": true,
  "bar-chart": true,
  bookmark: true,
  check: true,
  "chevron-down": true,
  close: true,
  copy: true,
  cpu: true,
  "dock-left": true,
  "dock-right": true,
  download: true,
  edit: true,
  expand: true,
  "external-link": true,
  eye: true,
  "eye-off": true,
  "file-text": true,
  filter: true,
  fork: true,
  globe: true,
  image: true,
  info: true,
  key: true,
  layers: true,
  lightbulb: true,
  list: true,
  "map-graph": true,
  "more-horizontal": true,
  paperclip: true,
  pause: true,
  play: true,
  plus: true,
  quote: true,
  receipt: true,
  refresh: true,
  restore: true,
  search: true,
  seed: true,
  server: true,
  shield: true,
  shrink: true,
  sliders: true,
  sparkles: true,
  sprout: true,
  translate: true,
  trash: true,
  user: true,
  users: true,
});

export const CATEGORY_FALLBACK_ICONS: Readonly<Record<ProcessStepCategory, IconName>> = Object.freeze({
  thinking: "lightbulb",
  lookup: "search",
  knowledge: "sparkles",
  plan: "list",
  verify: "shield",
  compute: "cpu",
  commentary: "quote",
  custom: "layers",
});

export function isValidProcessIconName(value: string): value is IconName {
  return Object.prototype.hasOwnProperty.call(ICON_NAME_WHITELIST, value);
}

/**
 * 运行时安全图标解析器：优先匹配白名单内的自描述 `display.icon`，
 * 缺失或不在白名单内时按 `ProcessStepCategory` 降级，最终兜底为 `"layers"`。
 */
export function resolveProcessIconName(
  key?: string,
  category?: ProcessStepCategory,
): IconName {
  const normalized = typeof key === "string" ? key.trim() : "";
  if (normalized && isValidProcessIconName(normalized)) {
    return normalized;
  }
  if (category && Object.prototype.hasOwnProperty.call(CATEGORY_FALLBACK_ICONS, category)) {
    return CATEGORY_FALLBACK_ICONS[category];
  }
  return "layers";
}
