const DEFAULT_SVG_WIDTH = 800;
const DEFAULT_SVG_HEIGHT = 600;
const MAX_CANVAS_EDGE = 4096;

export interface PreparedSvgImage {
  dataUrl: string;
  svg: string;
  width: number;
  height: number;
}

export interface ExportMermaidPngOptions {
  filename?: string;
  scale?: number;
  background?: string;
}

function parsePositiveDimension(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.endsWith("%")) return undefined;
  const parsed = Number.parseFloat(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function resolveSvgDimensions(root: Element): { width: number; height: number } {
  const viewBox = root.getAttribute("viewBox");
  if (viewBox) {
    const parts = viewBox
      .trim()
      .split(/[\s,]+/)
      .map((part) => Number.parseFloat(part));
    if (parts.length === 4 && Number.isFinite(parts[2]) && Number.isFinite(parts[3]) && parts[2]! > 0 && parts[3]! > 0) {
      return { width: parts[2]!, height: parts[3]! };
    }
  }
  const attrW = parsePositiveDimension(root.getAttribute("width"));
  const attrH = parsePositiveDimension(root.getAttribute("height"));
  if (attrW && attrH) {
    return { width: attrW, height: attrH };
  }
  return { width: DEFAULT_SVG_WIDTH, height: DEFAULT_SVG_HEIGHT };
}

/**
 * 为 Mermaid SVG 补齐显式数值宽高与命名空间，并序列化为生产 CSP 兼容的 `data:image/svg+xml` URL。
 * 生产环境 `img-src 'self' data:` 不允许 `blob:` 作为 `Image.src`，此处严禁使用 `blob:`。
 */
export function prepareMermaidSvgDataUrl(svg: string): PreparedSvgImage | undefined {
  if (!svg.trim()) return undefined;
  const parsed = new DOMParser().parseFromString(svg, "image/svg+xml");
  if (parsed.querySelector("parsererror")) return undefined;
  const root = parsed.documentElement;
  if (!root || root.tagName.toLowerCase() !== "svg") return undefined;

  const { width: rawWidth, height: rawHeight } = resolveSvgDimensions(root);
  const width = Math.max(1, Math.ceil(rawWidth));
  const height = Math.max(1, Math.ceil(rawHeight));

  if (!root.getAttribute("xmlns")) {
    root.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  }
  if (!root.getAttribute("viewBox")) {
    root.setAttribute("viewBox", `0 0 ${width} ${height}`);
  }
  root.setAttribute("width", String(width));
  root.setAttribute("height", String(height));

  const serialized = new XMLSerializer().serializeToString(root);
  const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(serialized)}`;
  return { dataUrl, svg: serialized, width, height };
}

function triggerDownload(href: string, filename: string, revokeAfter = false): void {
  const link = document.createElement("a");
  link.href = href;
  link.download = filename;
  link.rel = "noopener";
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
  if (revokeAfter && typeof URL.revokeObjectURL === "function") {
    window.setTimeout(() => URL.revokeObjectURL(href), 1_000);
  }
}

export function exportMermaidSvg(svg: string, filename = "clew-diagram.svg"): boolean {
  const prepared = prepareMermaidSvgDataUrl(svg);
  if (!prepared) return false;
  if (typeof URL.createObjectURL === "function") {
    const blob = new Blob([prepared.svg], { type: "image/svg+xml;charset=utf-8" });
    triggerDownload(URL.createObjectURL(blob), filename, true);
    return true;
  }
  triggerDownload(prepared.dataUrl, filename, false);
  return true;
}

/** 供 Mermaid 栅格化与后续 V2/V3 Canvas 2× 高清 PNG 导出复用的下载助手。 */
export async function exportCanvasPng(canvas: HTMLCanvasElement, filename = "clew-viz.png"): Promise<boolean> {
  if (typeof canvas.toBlob === "function" && typeof URL.createObjectURL === "function") {
    const blob = await new Promise<Blob | null>((resolve) => {
      try {
        canvas.toBlob((result) => resolve(result), "image/png");
      } catch {
        resolve(null);
      }
    });
    if (blob) {
      triggerDownload(URL.createObjectURL(blob), filename, true);
      return true;
    }
  }
  try {
    const dataUrl = canvas.toDataURL("image/png");
    if (!dataUrl || !dataUrl.startsWith("data:image/png")) return false;
    triggerDownload(dataUrl, filename, false);
    return true;
  } catch {
    return false;
  }
}

function resolveDefaultSurfaceBackground(): string {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") return "#ffffff";
  const value = getComputedStyle(document.documentElement).getPropertyValue("--surface").trim();
  return value || "#ffffff";
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.decoding = "async";
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("svg_image_load_failed"));
    image.src = src;
  });
}

/** 将 Mermaid SVG 经 `data:image/svg+xml` 载入并绘制到 2× 纸面背景 Canvas 后导出 PNG。 */
export async function exportMermaidPng(svg: string, options: ExportMermaidPngOptions = {}): Promise<boolean> {
  const prepared = prepareMermaidSvgDataUrl(svg);
  if (!prepared) return false;
  try {
    const image = await loadImage(prepared.dataUrl);
    const requestedScale = options.scale ?? 2;
    const maxEdgeScale = MAX_CANVAS_EDGE / Math.max(prepared.width, prepared.height);
    const scale = Math.max(0.5, Math.min(requestedScale, maxEdgeScale));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.ceil(prepared.width * scale));
    canvas.height = Math.max(1, Math.ceil(prepared.height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) return false;
    ctx.fillStyle = options.background ?? resolveDefaultSurfaceBackground();
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await exportCanvasPng(canvas, options.filename ?? "clew-diagram.png");
  } catch {
    return false;
  }
}
