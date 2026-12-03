export const THEME_STORAGE_KEY = "clew:theme-preference:v1";

export type ThemePreference = "light" | "dark" | "system";

export function readThemePreference(_storage?: Pick<Storage, "getItem">): ThemePreference {
  return "light";
}

export function applyThemePreference(
  _preference: ThemePreference = "light",
  root: HTMLElement = document.documentElement,
): void {
  root.dataset.theme = "light";
}

/** 阶段二浅色单一工作区：固定写回浅色主题，防止旧存储或暗色媒体查询影响渲染。 */
export function initializeThemePreference(): ThemePreference {
  applyThemePreference("light");
  return "light";
}
