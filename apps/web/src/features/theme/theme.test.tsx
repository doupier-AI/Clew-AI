import { afterEach, describe, expect, it } from "vitest";
import {
  THEME_STORAGE_KEY,
  applyThemePreference,
  initializeThemePreference,
  readThemePreference,
} from "./theme";

afterEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.theme;
});

describe("主题偏好（阶段二单浅色工作区）", () => {
  it("忽略旧存储中的深色偏好并固定初始化为浅色", () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");

    expect(readThemePreference()).toBe("light");
    expect(initializeThemePreference()).toBe("light");
    expect(document.documentElement).toHaveAttribute("data-theme", "light");
  });

  it("applyThemePreference 始终写入 light", () => {
    applyThemePreference("dark");
    expect(document.documentElement).toHaveAttribute("data-theme", "light");
  });
});
