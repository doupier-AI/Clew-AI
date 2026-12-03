import type { VizColorToken, VizSurfaceMode } from "./types";

const VALID_COLOR_TOKENS = new Set<VizColorToken>([
  "1",
  "2",
  "3",
  "4",
  "5",
  "6",
  "accent",
  "danger",
  "warning",
  "success",
  "muted",
]);

/**
 * 2D 亮纸面语义色板（面向 `#ffffff` 纸面，教科书插图级对比度，与 Clew Graphite Newsroom 体系一致）。
 */
export const VIZ_LIGHT_PALETTE: Readonly<Record<VizColorToken, string>> = Object.freeze({
  "1": "#d96b2c",
  "2": "#25887e",
  "3": "#7b58a6",
  "4": "#b0821b",
  "5": "#3a6e96",
  "6": "#56804d",
  accent: "#e7793b",
  danger: "#b2493c",
  warning: "#c47f17",
  success: "#3f6f52",
  muted: "#6e7172",
});

/**
 * 3D `.surface-dark` 深石墨暗场语义色板（面向 `#202426`/`#272c2f` 暗场，WCAG >= 4.5:1）。
 */
export const VIZ_DARK_PALETTE: Readonly<Record<VizColorToken, string>> = Object.freeze({
  "1": "#f39c68",
  "2": "#5ec2b7",
  "3": "#b89cd4",
  "4": "#e2c269",
  "5": "#82afc9",
  "6": "#96bc84",
  accent: "#f39c68",
  danger: "#ef8b7d",
  warning: "#eab65c",
  success: "#7ec498",
  muted: "#a2a8ac",
});

/** 规范化语义色令牌；任何未知色值安全回退为 `"1"`。 */
export function normalizeVizColorToken(raw: string | number | undefined | null): VizColorToken {
  if (raw === undefined || raw === null) return "1";
  const key = String(raw).trim().toLowerCase() as VizColorToken;
  return VALID_COLOR_TOKENS.has(key) ? key : "1";
}

export function resolveVizColor(
  raw: string | number | undefined | null,
  surface: VizSurfaceMode = "light",
): string {
  const token = normalizeVizColorToken(raw);
  return surface === "dark" ? VIZ_DARK_PALETTE[token] : VIZ_LIGHT_PALETTE[token];
}

export interface VizCanvasTheme {
  readonly surface: string;
  readonly grid: string;
  readonly axis: string;
  readonly tickText: string;
  readonly labelText: string;
  readonly crosshair: string;
  readonly halo: string;
}

function readRootToken(name: string, fallback: string): string {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") return fallback;
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value || fallback;
}

export function resolveVizCanvasTheme(surface: VizSurfaceMode = "light"): VizCanvasTheme {
  if (surface === "dark") {
    return {
      surface: readRootToken("--space-surface", "#272c2f"),
      grid: readRootToken("--space-line", "#383e42"),
      axis: readRootToken("--space-graph-node-stroke", "#9aa2a7"),
      tickText: readRootToken("--space-muted", "#a2a8ac"),
      labelText: readRootToken("--space-ink", "#eceff1"),
      crosshair: readRootToken("--space-line-strong", "#474f54"),
      halo: readRootToken("--space-surface", "#272c2f"),
    };
  }
  return {
    surface: readRootToken("--surface", "#ffffff"),
    grid: readRootToken("--line", "#e4e8ea"),
    axis: readRootToken("--graph-node-stroke", "#6e7172"),
    tickText: readRootToken("--muted", "#6e7172"),
    labelText: readRootToken("--ink", "#23282a"),
    crosshair: readRootToken("--graph-edge", "#a9afb2"),
    halo: readRootToken("--surface", "#ffffff"),
  };
}
