import { isValidElement, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Icon } from "./ui";
import { ErrorBoundary } from "./ErrorBoundary";
import {
  renderMarkdownVisibleHighlights,
  useMarkdownRenderContext,
  type MarkdownVisibleHighlight,
} from "./markdown-projection";
import { exportMermaidPng, exportMermaidSvg } from "./viz/export-image";
import { VizBlock } from "./viz/VizBlock";
import { VizModal } from "./viz/VizModal";

const SUPPORTED_LANGUAGES = new Set([
  "javascript", "js", "jsx", "mjs", "cjs",
  "typescript", "ts", "tsx", "mts", "cts",
  "json", "jsonc", "json5",
  "python", "py",
  "shell", "sh", "bash", "zsh", "powershell", "ps1", "pwsh",
  "sql",
  "css", "scss", "less",
  "html", "xml", "svg",
  "markdown", "md",
  "yaml", "yml",
  "go", "golang",
  "rust", "rs",
  "java", "kotlin", "kt",
  "c", "h",
  "cpp", "c++", "cc", "cxx", "hpp", "hh", "hxx",
  "csharp", "c#", "cs",
  "dockerfile", "docker",
  "toml", "ini", "conf",
]);
const HIGHLIGHT_MAX_SOURCE_CHARS = 100_000;
const MERMAID_MAX_CHARACTERS = 20_000;
const MERMAID_MAX_LINES = 300;
const MERMAID_UNSAFE_DIRECTIVE = /(?:javascript:|data:|https?:\/\/|url\s*\(\s*['"]?\s*\/\/|@import\b|%%\s*\{\s*init|(?:^|\n)\s*click\s+)/i;
const MERMAID_SAFE_BR = /<br\s*\/?>/gi;
const MERMAID_HTML_TAG = /<\/?\s*(?:a|audio|b|body|br|button|canvas|div|em|embed|foreignobject|form|frame|h[1-6]|html|i|iframe|img|image|input|link|math|meta|object|option|p|script|select|source|span|strong|style|svg|table|tbody|td|textarea|tfoot|th|thead|tr|u|video)\b/i;
let mermaidRenderSequence = 0;
let mermaidRenderQueue: Promise<void> = Promise.resolve();
const MERMAID_HEIGHT_CACHE_LIMIT = 128;
const mermaidHeightCache = new Map<string, number>();
interface MermaidNaturalSize {
  width: number;
  height: number;
}

interface MermaidCachedEntry {
  template: string;
  naturalSize?: MermaidNaturalSize;
}

const MAX_MERMAID_SVG_CACHE_ENTRIES = 64;
const MERMAID_SVG_ID_PLACEHOLDER = "__CLEW_MERMAID_ID__";
const mermaidSvgTemplateCache = new Map<string, MermaidCachedEntry>();
let initializedMermaidScheme: MermaidColorScheme | undefined;

function writeMermaidCachedHeight(cacheKey: string, height: number): void {
  if (!Number.isFinite(height) || height <= 0) return;
  const rounded = Math.round(height);
  if (rounded <= 0) return;
  if (mermaidHeightCache.has(cacheKey)) {
    mermaidHeightCache.delete(cacheKey);
  } else if (mermaidHeightCache.size >= MERMAID_HEIGHT_CACHE_LIMIT) {
    const oldestKey = mermaidHeightCache.keys().next().value;
    if (oldestKey !== undefined) mermaidHeightCache.delete(oldestKey);
  }
  mermaidHeightCache.set(cacheKey, rounded);
}

function mermaidSvgCacheKey(source: string, scheme: MermaidColorScheme): string {
  return `${scheme}:${source.trim()}`;
}

function readMermaidSvgTemplate(cacheKey: string): MermaidCachedEntry | undefined {
  const cached = mermaidSvgTemplateCache.get(cacheKey);
  if (cached === undefined) return undefined;
  mermaidSvgTemplateCache.delete(cacheKey);
  mermaidSvgTemplateCache.set(cacheKey, cached);
  return cached;
}

function writeMermaidSvgTemplate(cacheKey: string, entry: MermaidCachedEntry): void {
  if (mermaidSvgTemplateCache.has(cacheKey)) {
    mermaidSvgTemplateCache.delete(cacheKey);
  } else if (mermaidSvgTemplateCache.size >= MAX_MERMAID_SVG_CACHE_ENTRIES) {
    const oldestKey = mermaidSvgTemplateCache.keys().next().value;
    if (oldestKey !== undefined) mermaidSvgTemplateCache.delete(oldestKey);
  }
  mermaidSvgTemplateCache.set(cacheKey, entry);
}

function instantiateMermaidSvg(template: string): string {
  const id = `clew-mermaid-${++mermaidRenderSequence}`;
  return template.replaceAll(MERMAID_SVG_ID_PLACEHOLDER, id);
}

/** 仅用于测试重置 Mermaid SVG 模板与主题初始化缓存，保留高度缓存以便验证骨架占位。 */
export function clearMermaidSvgCacheForTests(): void {
  mermaidSvgTemplateCache.clear();
  initializedMermaidScheme = undefined;
}

function nodeText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join("");
  if (!isValidElement<{ children?: ReactNode }>(node)) return "";
  return nodeText(node.props.children);
}

function flattenChildren(node: ReactNode): ReactNode[] {
  if (Array.isArray(node)) return node.flatMap(flattenChildren);
  return node === null || node === undefined || typeof node === "boolean" ? [] : [node];
}

function extractCodeAndTrailing(children: ReactNode): { codeNode: ReactNode; trailing: ReactNode[] } {
  const items = flattenChildren(children);
  const codeIndex = items.findIndex((item) => isValidElement(item) && item.type === "code");
  if (codeIndex >= 0) {
    const codeNode = items[codeIndex]!;
    const trailing = items.filter((item, index) => index !== codeIndex && !(typeof item === "string" && !item.trim()));
    return { codeNode, trailing };
  }
  const langIndex = items.findIndex(
    (item) => isValidElement<{ className?: string }>(item) && /(?:^|\s)language-([^\s]+)/.test(item.props.className ?? ""),
  );
  if (langIndex >= 0) {
    const codeNode = items[langIndex]!;
    const trailing = items.filter((item, index) => index !== langIndex && !(typeof item === "string" && !item.trim()));
    return { codeNode, trailing };
  }
  return { codeNode: children, trailing: [] };
}

function languageFrom(node: ReactNode): string {
  if (Array.isArray(node)) {
    const { codeNode } = extractCodeAndTrailing(node);
    if (codeNode !== node) return languageFrom(codeNode);
    return "text";
  }
  if (!isValidElement<{ className?: string }>(node)) return "text";
  return node.props.className?.match(/(?:^|\s)language-([^\s]+)/)?.[1]?.toLowerCase() ?? "text";
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function CopyButton({ text, label = "复制代码" }: { text: string; label?: string }) {
  const [feedback, setFeedback] = useState<"idle" | "copied" | "failed">("idle");
  const accessibleLabel = feedback === "copied" ? "已复制" : feedback === "failed" ? "复制失败" : label;
  return (
    <button
      type="button"
      className="markdown-code-action"
      aria-label={accessibleLabel}
      title={accessibleLabel}
      data-feedback={feedback}
      onClick={() => void copyText(text).then((ok) => {
        setFeedback(ok ? "copied" : "failed");
        window.setTimeout(() => setFeedback("idle"), 1_500);
      })}
    >
      {feedback === "copied" ? <Icon name="check" size={15} /> : <Icon name="copy" size={15} />}
    </button>
  );
}

const SYNTAX_HIGHLIGHT_PATTERN =
  /(\/\/[^\n]*|#\s*(?:include|define|ifdef|ifndef|endif|elif|else|if|pragma|undef)\b|#[^\n]*|--[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:const|let|var|function|return|class|interface|type|import|export|from|if|else|for|while|do|switch|case|default|break|continue|try|catch|finally|throw|new|async|await|yield|of|in|as|extends|implements|typeof|instanceof|void|def|lambda|elif|pass|with|raise|except|global|nonlocal|and|or|not|is|package|func|struct|map|chan|go|defer|range|select|fallthrough|goto|fn|mut|pub|mod|use|crate|super|self|Self|impl|trait|enum|match|loop|move|ref|unsafe|where|dyn|public|private|protected|static|final|abstract|synchronized|volatile|transient|throws|boolean|byte|short|int|long|float|double|char|string|decimal|object|namespace|using|readonly|sealed|override|virtual|record|internal|out|auto|extern|register|signed|unsigned|sizeof|typedef|union|consteval|constexpr|constinit|decltype|explicit|friend|inline|mutable|noexcept|nullptr|operator|template|typename|bool|wchar_t|SELECT|FROM|WHERE|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|DROP|ALTER|TABLE|INDEX|JOIN|LEFT|RIGHT|INNER|ON|GROUP|BY|ORDER|LIMIT|AS|AND|OR|NOT|NULL|PRIMARY|KEY|RUN|CMD|ENTRYPOINT|COPY|ADD|ENV|ARG|WORKDIR|EXPOSE|VOLUME|USER|LABEL|SHELL|HEALTHCHECK|ONBUILD|STOPSIGNAL|true|false|True|False|null|nil|None|undefined|Some|Ok|Err|iota)\b|\b(?:0x[0-9a-fA-F_]+|0b[01_]+|0o[0-7_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?)\b)/g;

function highlightedSource(source: string, language: string): ReactNode {
  if (!SUPPORTED_LANGUAGES.has(language) || source.length > HIGHLIGHT_MAX_SOURCE_CHARS) return source;
  const pieces: ReactNode[] = [];
  let cursor = 0;
  try {
    for (const match of source.matchAll(SYNTAX_HIGHLIGHT_PATTERN)) {
      const start = match.index ?? 0;
      if (start > cursor) pieces.push(source.slice(cursor, start));
      const value = match[0];
      const kind = /^(?:#\s*(?:include|define|ifdef|ifndef|endif|elif|else|if|pragma|undef)\b)/.test(value) ? "keyword"
        : /^(?:\/\/|#|--|\/\*)/.test(value) ? "comment"
          : /^(?:"|'|`)/.test(value) ? "string"
            : /^\d/.test(value) ? "number" : "keyword";
      pieces.push(<span className={`syntax-token syntax-token--${kind}`} key={`${start}-${kind}`}>{value}</span>);
      cursor = start + value.length;
    }
  } catch {
    return source;
  }
  if (cursor < source.length) pieces.push(source.slice(cursor));
  return pieces;
}

type MarkdownPreProps = React.HTMLAttributes<HTMLPreElement> & {
  "data-fence-unclosed"?: string | boolean;
};

export function MarkdownPre({
  children,
  className,
  "data-fence-unclosed": fenceUnclosedProp,
  ...props
}: MarkdownPreProps) {
  // The shared Markdown projection uses a semantic <pre> wrapper for malformed
  // display math. Preserve that node instead of decorating it as a fenced code
  // block so its stable source/fallback contract remains observable.
  if (className?.split(/\s+/).includes("math-source-fallback")) {
    return <pre {...props} className={className}>{children}</pre>;
  }
  const { codeNode, trailing } = extractCodeAndTrailing(children);
  const language = languageFrom(codeNode);
  const source = nodeText(codeNode).replace(/\n$/, "");
  const unclosed = fenceUnclosedProp === "true" || fenceUnclosedProp === true;
  if (language === "mermaid") {
    return (
      <ErrorBoundary variant="block" resetKey={source} title="Mermaid 图表渲染异常">
        <MermaidBlock source={source} unclosed={unclosed} trailing={trailing} />
      </ErrorBoundary>
    );
  }
  if (language === "viz") {
    return (
      <ErrorBoundary variant="block" resetKey={source} title="可视化区块渲染异常">
        <VizBlock source={source} unclosed={unclosed} trailing={trailing} />
      </ErrorBoundary>
    );
  }
  // Syntax colouring replaces the parser's code children. Carry their exact
  // selection marks across that replacement without changing copyable text.
  const highlights: MarkdownVisibleHighlight[] = [];
  let offset = 0;
  const collect = (node: ReactNode): void => {
    if (typeof node === "string" || typeof node === "number") { offset += String(node).length; return; }
    if (Array.isArray(node)) { node.forEach(collect); return; }
    if (!isValidElement<{ children?: ReactNode; "data-selection-mark"?: string }>(node)) return;
    if (node.props["data-selection-mark"] !== undefined) {
      const end = Math.min(source.length, offset + nodeText(node).length);
      if (end > offset) highlights.push({ start: offset, end, exact: source.slice(offset, end) });
      offset += nodeText(node).length;
    } else collect(node.props.children);
  };
  collect(codeNode);
  const block = (
    <div className="markdown-code-block" data-language={language || "text"}>
      <div className="markdown-code-toolbar" data-markdown-decoration="true">
        <span className="markdown-code-language">{language || "text"}</span>
        <CopyButton text={source} />
      </div>
      <pre tabIndex={0}><code className={language === "text" ? undefined : `language-${language}`}>{renderMarkdownVisibleHighlights(highlightedSource(source, language), highlights)}</code></pre>
    </div>
  );
  return trailing.length > 0 ? <>{block}{trailing}</> : block;
}

function hasUnsafeMermaidFrontmatter(source: string): boolean {
  const lines = source.split("\n");
  if (lines[0]?.trim() !== "---") return false;
  for (let i = 1; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed === "---") return false;
    if (/^(?:config|themeCSS|securityLevel|secure|htmlLabels)\s*:/i.test(trimmed)) return true;
  }
  return false;
}

function validateMermaid(source: string): string | undefined {
  if (!source.trim()) return "图表源码为空";
  if (source.length > MERMAID_MAX_CHARACTERS) return "图表源码过长";
  if (source.split("\n").length > MERMAID_MAX_LINES) return "图表复杂度超过限制";
  const htmlCheckCopy = source.replace(MERMAID_SAFE_BR, " ");
  if (hasUnsafeMermaidFrontmatter(source) || MERMAID_UNSAFE_DIRECTIVE.test(source) || MERMAID_HTML_TAG.test(htmlCheckCopy)) {
    return "图表包含不允许的 HTML、链接、点击或外部资源指令";
  }
  return undefined;
}

/**
 * Mermaid 的部分 beta 语法比模型常见输出更严格。这里只规范交给渲染器的副本：
 * 已保存正文、查看源码与复制内容仍保持供应商原文。
 */
interface RenderableMermaidSource {
  source: string;
  labelReplacements: ReadonlyMap<string, string>;
}

function renderableMermaidSource(source: string): RenderableMermaidSource {
  const diagramType = source.split("\n").find((line) => line.trim())?.trim().toLowerCase();
  if (diagramType === "sankey-beta") {
    const labels = new Map<string, string>();
    const replacements = new Map<string, string>();
    const tokenFor = (rawLabel: string) => {
      const label = unquoteSankeyLabel(rawLabel.trim());
      const existing = labels.get(label);
      if (existing) return existing;
      const token = `clew_sankey_${labels.size + 1}`;
      labels.set(label, token);
      replacements.set(token, label);
      return token;
    };
    const lines = source.split("\n").filter((line) => line.trim());
    const normalized = lines.map((line, index) => {
      if (index === 0) return line.trim();
      const fields = splitCommaSeparated(line);
      if (fields.length !== 3) return line;
      return `${tokenFor(fields[0]!)},${tokenFor(fields[1]!)},${fields[2]!.trim()}`;
    });
    return { source: normalized.join("\n"), labelReplacements: replacements };
  }
  if (diagramType !== "xychart-beta") return { source, labelReplacements: new Map() };
  const normalized = source.split("\n").map((line) => {
    const xAxis = line.match(/^(\s*x-axis\s*)\[(.*)\](\s*)$/i);
    if (xAxis) {
      const categories = splitCommaSeparated(xAxis[2]!).map((item) => {
        const trimmed = item.trim();
        if (!trimmed || /^[-+]?\d+(?:\.\d+)?$/.test(trimmed) || /^"(?:[^"\\]|\\.)*"$/.test(trimmed)) return trimmed;
        return JSON.stringify(trimmed.replace(/^'(.*)'$/, "$1"));
      });
      return `${xAxis[1]}[${categories.join(", ")}]${xAxis[3]}`;
    }
    return line.replace(/^(\s*(?:bar|line)\s+)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\s+(\[[^\n]*\]\s*)$/i, "$1$2");
  }).join("\n");
  return { source: normalized, labelReplacements: new Map() };
}

function unquoteSankeyLabel(value: string): string {
  if (value.startsWith('"') && value.endsWith('"')) return value.slice(1, -1).replace(/""/g, '"');
  return value;
}

function splitCommaSeparated(value: string): string[] {
  const items: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;
  for (const character of value) {
    if (escaped) {
      current += character;
      escaped = false;
      continue;
    }
    if (character === "\\" && quote) {
      current += character;
      escaped = true;
      continue;
    }
    if (character === "'" || character === '"') {
      if (!quote) quote = character;
      else if (quote === character) quote = undefined;
      current += character;
      continue;
    }
    if (character === "," && !quote) {
      items.push(current);
      current = "";
      continue;
    }
    current += character;
  }
  items.push(current);
  return items;
}

interface MermaidDiagramMeta {
  title?: string;
  kindLabel: string;
}

function stripOuterQuotes(raw: string): string {
  const trimmed = raw.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function extractMermaidMeta(source: string): MermaidDiagramMeta {
  const lines = source.split("\n");
  let title: string | undefined;
  let cursor = 0;

  if (lines[0]?.trim() === "---") {
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i]!.trim();
      if (line === "---") {
        cursor = i + 1;
        break;
      }
      const match = line.match(/^title\s*:\s*(.+)$/i);
      if (match && !title) {
        const candidate = stripOuterQuotes(match[1]!);
        if (candidate) title = candidate;
      }
    }
  }

  let firstDirective = "";
  for (let i = cursor; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (!line || line.startsWith("%%")) continue;
    if (!firstDirective) firstDirective = line;
    if (!title) {
      const pieTitle = line.match(/^pie(?:\s+showData)?\s+title\s+(.+)$/i);
      if (pieTitle) {
        const candidate = stripOuterQuotes(pieTitle[1]!);
        if (candidate) title = candidate;
        continue;
      }
      const titleLine = line.match(/^(?:title|accTitle\s*:)\s+(.+)$/i);
      if (titleLine) {
        const candidate = stripOuterQuotes(titleLine[1]!);
        if (candidate) title = candidate;
      }
    }
  }

  const normalized = firstDirective.toLowerCase();
  const kindLabel =
    normalized.startsWith("flowchart") || normalized.startsWith("graph") ? "流程图"
      : normalized.startsWith("sequencediagram") ? "时序图"
        : normalized.startsWith("statediagram") ? "状态图"
          : normalized.startsWith("classdiagram") ? "类图"
            : normalized.startsWith("erdiagram") ? "ER 图"
              : normalized.startsWith("gantt") ? "甘特图"
                : normalized.startsWith("pie") ? "饼图"
                  : normalized.startsWith("mindmap") ? "思维导图"
                    : normalized.startsWith("timeline") ? "时间线"
                      : normalized.startsWith("gitgraph") ? "分支图"
                        : normalized.startsWith("sankey") ? "桑基图"
                          : normalized.startsWith("xychart") ? "统计图"
                            : normalized.startsWith("quadrantchart") ? "象限图"
                              : normalized.startsWith("architecture") ? "架构图"
                                : "图表";

  return { title, kindLabel };
}

function parsePositiveSvgNumber(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.endsWith("%")) return undefined;
  const value = Number.parseFloat(trimmed);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function extractSvgNaturalSize(root: Element): MermaidNaturalSize | undefined {
  const viewBox = root.getAttribute("viewBox");
  if (viewBox) {
    const parts = viewBox
      .trim()
      .split(/[\s,]+/)
      .map((part) => Number.parseFloat(part));
    if (parts.length === 4 && Number.isFinite(parts[2]) && Number.isFinite(parts[3]) && parts[2]! > 0 && parts[3]! > 0) {
      return { width: Math.ceil(parts[2]!), height: Math.ceil(parts[3]!) };
    }
  }
  const width = parsePositiveSvgNumber(root.getAttribute("width"));
  const height = parsePositiveSvgNumber(root.getAttribute("height"));
  if (width && height) {
    return { width: Math.ceil(width), height: Math.ceil(height) };
  }
  return undefined;
}

function hasZeroOrMissingRadius(rect: Element): boolean {
  const rx = rect.getAttribute("rx");
  if (!rx) return true;
  const parsed = Number.parseFloat(rx);
  return !Number.isFinite(parsed) || parsed <= 0;
}

function sanitizeMermaidSvg(
  svg: string,
  labelReplacements: ReadonlyMap<string, string> = new Map(),
): { svg: string; naturalSize?: MermaidNaturalSize } | undefined {
  const documentNode = new DOMParser().parseFromString(svg, "image/svg+xml");
  if (documentNode.querySelector("parsererror")) return undefined;
  documentNode.querySelectorAll("script, foreignObject, a, image, feImage, use, animate, set, iframe, object, embed").forEach((node) => node.remove());
  for (const style of documentNode.querySelectorAll("style")) {
    if (/(?:@import|javascript:|expression\s*\(|url\s*\(\s*['"]?\s*(?:https?:|\/\/|data:))/i.test(style.textContent ?? "")) {
      style.remove();
    }
  }
  for (const element of documentNode.querySelectorAll("*")) {
    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase();
      const value = attribute.value.trim().toLowerCase();
      if (
        name.startsWith("on")
        || name === "href"
        || name === "xlink:href"
        || value.includes("javascript:")
        || value.includes("expression(")
        || /url\s*\(\s*['"]?\s*(?:https?:|\/\/|data:)/i.test(value)
      ) {
        element.removeAttribute(attribute.name);
      }
    }
  }
  if (labelReplacements.size > 0) {
    for (const element of documentNode.querySelectorAll("text, tspan")) {
      for (const child of element.childNodes) {
        if (child.nodeType !== Node.TEXT_NODE || !child.nodeValue) continue;
        let value = child.nodeValue;
        for (const [token, label] of labelReplacements) value = value.replaceAll(token, label);
        child.nodeValue = value;
      }
    }
  }
  // 温和圆角化节点卡片、分组框、时序图角色框与连线标签胶囊（不覆盖显式已带圆角或非卡片柱形图）
  for (const rect of documentNode.querySelectorAll(".node rect")) {
    if (rect.classList.contains("background")) continue;
    if (hasZeroOrMissingRadius(rect)) {
      rect.setAttribute("rx", "8");
      rect.setAttribute("ry", "8");
    }
  }
  for (const rect of documentNode.querySelectorAll(".cluster rect")) {
    if (hasZeroOrMissingRadius(rect)) {
      rect.setAttribute("rx", "10");
      rect.setAttribute("ry", "10");
    }
  }
  for (const rect of documentNode.querySelectorAll("rect.actor")) {
    if (hasZeroOrMissingRadius(rect)) {
      rect.setAttribute("rx", "6");
      rect.setAttribute("ry", "6");
    }
  }
  for (const rect of documentNode.querySelectorAll(".edgeLabel rect")) {
    rect.setAttribute("rx", "4");
    rect.setAttribute("ry", "4");
  }

  const root = documentNode.documentElement;
  const naturalSize = extractSvgNaturalSize(root);
  if (naturalSize) {
    root.setAttribute("width", String(naturalSize.width));
    root.setAttribute("height", String(naturalSize.height));
  }
  root.setAttribute("role", "img");
  root.setAttribute("aria-label", "Mermaid 图表");
  root.removeAttribute("style");
  return {
    svg: new XMLSerializer().serializeToString(root),
    naturalSize,
  };
}

type MermaidColorScheme = "light" | "dark";

function resolvedMermaidColorScheme(): MermaidColorScheme {
  const preference = document.documentElement.dataset.theme;
  if (preference === "dark" || preference === "light") return preference;
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function useMermaidColorScheme(): MermaidColorScheme {
  const [scheme, setScheme] = useState<MermaidColorScheme>(resolvedMermaidColorScheme);
  useEffect(() => {
    const update = () => setScheme(resolvedMermaidColorScheme());
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    const media = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : undefined;
    media?.addEventListener?.("change", update);
    return () => {
      observer.disconnect();
      media?.removeEventListener?.("change", update);
    };
  }, []);
  return scheme;
}

const DEFAULT_MERMAID_FONT =
  '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';

function mermaidThemeVariables(scheme: MermaidColorScheme) {
  const styles = getComputedStyle(document.documentElement);
  const token = (name: string, fallback: string) => styles.getPropertyValue(name).trim() || fallback;
  const dark = scheme === "dark";
  const fontFamily = token("--font-sans", DEFAULT_MERMAID_FONT);
  const canvas = dark ? token("--space-bg", "#202426") : token("--canvas", "#f3f5f6");
  const surface = dark ? token("--space-surface", "#272c2f") : token("--surface", "#ffffff");
  const nodeFill = dark ? "#2c3236" : token("--surface-parent", "#f7f9fa");
  const nodeBorder = dark ? token("--space-line-strong", "#474f54") : "#cdd4d8";
  const secondaryFill = dark ? "#263038" : "#f2f6f9";
  const secondaryBorder = dark ? token("--space-fork-accent-line", "#6f9cb8") : token("--fork-accent-line", "#b9cdd9");
  const clusterBorder = dark ? token("--space-line", "#383e42") : token("--line-strong", "#dce1e4");
  const ink = dark ? token("--space-ink", "#eceff1") : token("--ink", "#23282a");
  const muted = dark ? token("--space-muted", "#a2a8ac") : token("--muted", "#6e7172");
  const line = dark ? token("--space-meta", "#8e9599") : "#8c9398";
  const arrowhead = dark ? token("--space-muted", "#a2a8ac") : "#7d8488";
  const accent = dark ? token("--space-accent-ink", "#f39c68") : token("--accent", "#e7793b");
  const accentInk = dark ? token("--space-accent-ink", "#f39c68") : token("--accent-ink", "#a34b1d");
  const accentFill = dark ? "#3a2c24" : token("--selection", "#fce9dc");
  const secondaryAccent = dark ? token("--space-fork-accent", "#82afc9") : token("--fork-accent", "#4b7088");
  return {
    darkMode: dark,
    fontFamily,
    fontSize: "14px",
    background: "transparent",
    primaryColor: nodeFill,
    primaryTextColor: ink,
    primaryBorderColor: nodeBorder,
    secondaryColor: secondaryFill,
    secondaryTextColor: ink,
    secondaryBorderColor: secondaryBorder,
    tertiaryColor: accentFill,
    tertiaryTextColor: accentInk,
    tertiaryBorderColor: accent,
    lineColor: line,
    arrowheadColor: arrowhead,
    textColor: ink,
    mainBkg: nodeFill,
    nodeBorder,
    nodeTextColor: ink,
    clusterBkg: canvas,
    clusterBorder,
    edgeLabelBackground: surface,
    titleColor: ink,
    actorBkg: nodeFill,
    actorBorder: nodeBorder,
    actorTextColor: ink,
    actorLineColor: nodeBorder,
    signalColor: arrowhead,
    signalTextColor: ink,
    noteBkgColor: accentFill,
    noteBorderColor: accent,
    noteTextColor: accentInk,
    taskTextColor: ink,
    activeTaskBkgColor: secondaryFill,
    activeTaskBorderColor: accent,
    gridColor: clusterBorder,
    xyChart: {
      backgroundColor: "transparent",
      plotColorPalette: `${accent},${secondaryAccent},${muted}`,
    },
  };
}

function mermaidThemeCss(scheme: MermaidColorScheme): string {
  const styles = getComputedStyle(document.documentElement);
  const token = (name: string, fallback: string) => styles.getPropertyValue(name).trim() || fallback;
  const dark = scheme === "dark";
  const ink = dark ? token("--space-ink", "#eceff1") : token("--ink", "#23282a");
  const muted = dark ? token("--space-muted", "#a2a8ac") : token("--muted", "#6e7172");
  const decisionFill = dark ? "#352b25" : "#fdf5ee";
  const decisionBorder = dark ? "#b9774d" : "#e3a276";
  const decisionInk = dark ? "#f3b187" : "#8c4319";

  return [
    ".node rect, .node circle, .node ellipse, .node polygon, .node path { stroke-width: 1.35px; }",
    `.node polygon { fill: ${decisionFill}; stroke: ${decisionBorder}; stroke-linejoin: round; }`,
    `.node polygon ~ .label text, .node polygon ~ .label tspan { fill: ${decisionInk}; }`,
    ".cluster rect { stroke-width: 1.2px; }",
    ".flowchart-link, .edgePaths .path { stroke-width: 1.5px; stroke-linecap: round; stroke-linejoin: round; }",
    ".edge-pattern-dashed { stroke-dasharray: 5 4; }",
    ".edge-pattern-dotted { stroke-dasharray: 2.5 3.5; stroke-linecap: round; }",
    ".edgeLabel rect { opacity: 0.96; }",
    `.edgeLabel text, .edgeLabel tspan { fill: ${muted}; font-size: 12px; font-weight: 500; }`,
    ".node .label text, .node .label tspan { font-weight: 500; }",
    `.node .label text tspan.text-outer-tspan:first-child:not(:last-child), .node .label text tspan.text-outer-tspan:first-child:not(:last-child) tspan { font-weight: 600; fill: ${ink}; }`,
    `.node .label text tspan.text-outer-tspan:not(:first-child), .node .label text tspan.text-outer-tspan:not(:first-child) tspan { font-size: 0.86em; font-weight: 400; fill: ${muted}; }`,
    `.cluster-label text, .cluster-label tspan { font-weight: 600; fill: ${muted}; }`,
  ].join("\n");
}

interface MermaidRenderResult {
  svg: string;
  template: string;
  naturalSize?: MermaidNaturalSize;
}

function queueMermaidRender(source: string, scheme: MermaidColorScheme): Promise<MermaidRenderResult> {
  const cacheKey = mermaidSvgCacheKey(source, scheme);
  const job = mermaidRenderQueue.then(async () => {
    const cached = readMermaidSvgTemplate(cacheKey);
    if (cached) {
      return {
        svg: instantiateMermaidSvg(cached.template),
        template: cached.template,
        naturalSize: cached.naturalSize,
      };
    }
    const { default: mermaid } = await import("mermaid");
    if (!initializedMermaidScheme || initializedMermaidScheme !== scheme) {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        secure: ["secure", "securityLevel", "startOnLoad", "maxTextSize", "htmlLabels", "themeCSS", "themeVariables", "flowchart"],
        htmlLabels: false,
        theme: "base",
        themeVariables: mermaidThemeVariables(scheme),
        themeCSS: mermaidThemeCss(scheme),
        maxTextSize: MERMAID_MAX_CHARACTERS,
        flowchart: {
          htmlLabels: false,
          useMaxWidth: false,
          padding: 18,
          nodeSpacing: 48,
          rankSpacing: 54,
          curve: "basis",
          diagramPadding: 16,
        },
        sequence: { useMaxWidth: false, actorMargin: 52, messageMargin: 38, boxMargin: 12 },
        state: { useMaxWidth: false },
        class: { useMaxWidth: false },
        er: { useMaxWidth: false },
        gantt: { useMaxWidth: false },
        mindmap: { useMaxWidth: false },
      });
      initializedMermaidScheme = scheme;
    }
    const id = `clew-mermaid-${++mermaidRenderSequence}`;
    const renderable = renderableMermaidSource(source);
    const rendered = await mermaid.render(id, renderable.source);
    const sanitized = sanitizeMermaidSvg(rendered.svg, renderable.labelReplacements);
    if (!sanitized) throw new Error("unsafe_svg");
    const template = sanitized.svg.replaceAll(id, MERMAID_SVG_ID_PLACEHOLDER);
    writeMermaidSvgTemplate(cacheKey, { template, naturalSize: sanitized.naturalSize });
    return { svg: sanitized.svg, template, naturalSize: sanitized.naturalSize };
  });
  mermaidRenderQueue = job.then(() => undefined, () => undefined);
  return job;
}

function MermaidBlock({
  source,
  unclosed = false,
  trailing = [],
}: {
  source: string;
  unclosed?: boolean;
  trailing?: readonly ReactNode[];
}) {
  const { isStreaming, compact } = useMarkdownRenderContext();
  const waitingForFenceClose = Boolean(isStreaming && unclosed);
  const validationError = useMemo(() => (waitingForFenceClose ? undefined : validateMermaid(source)), [source, waitingForFenceClose]);
  const meta = useMemo(() => extractMermaidMeta(source), [source]);
  const colorScheme = useMermaidColorScheme();
  const cacheKey = useMemo(() => mermaidSvgCacheKey(source, colorScheme), [colorScheme, source]);
  const syncSvgEntry = useMemo<{ cacheKey: string; svg: string; template: string; naturalSize?: MermaidNaturalSize } | undefined>(() => {
    if (waitingForFenceClose || validationError) return undefined;
    const cached = readMermaidSvgTemplate(cacheKey);
    if (!cached) return undefined;
    return {
      cacheKey,
      svg: instantiateMermaidSvg(cached.template),
      template: cached.template,
      naturalSize: cached.naturalSize,
    };
  }, [cacheKey, validationError, waitingForFenceClose]);
  const [asyncSvgEntry, setAsyncSvgEntry] = useState<{ cacheKey: string; svg: string; template: string; naturalSize?: MermaidNaturalSize }>();
  const [asyncError, setAsyncError] = useState<{ cacheKey: string; message: string }>();
  const [nearViewport, setNearViewport] = useState<boolean>(() => typeof IntersectionObserver === "undefined");
  const [showSource, setShowSource] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [exportingPng, setExportingPng] = useState(false);
  const figureRef = useRef<HTMLElement>(null);
  const diagramRef = useRef<HTMLDivElement>(null);
  const heightCacheKey = useMemo(
    () => (compact ? `compact:${source.trim()}` : source.trim()),
    [compact, source],
  );

  const activeSvgEntry = syncSvgEntry ?? (asyncSvgEntry?.cacheKey === cacheKey ? asyncSvgEntry : undefined);
  const svg = waitingForFenceClose || validationError ? undefined : activeSvgEntry?.svg;
  const renderError = waitingForFenceClose
    ? undefined
    : validationError ?? (asyncError?.cacheKey === cacheKey ? asyncError.message : undefined);

  const modalSvg = useMemo(() => {
    if (!modalOpen || !activeSvgEntry) return undefined;
    return instantiateMermaidSvg(activeSvgEntry.template);
  }, [activeSvgEntry, modalOpen]);

  useEffect(() => {
    if (waitingForFenceClose || renderError || activeSvgEntry || nearViewport) return;
    if (typeof IntersectionObserver === "undefined") {
      setNearViewport(true);
      return;
    }
    const element = figureRef.current;
    if (!element) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setNearViewport(true);
          observer.disconnect();
        }
      },
      { rootMargin: "600px 0px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [activeSvgEntry, nearViewport, renderError, waitingForFenceClose]);

  useEffect(() => {
    if (waitingForFenceClose || validationError || syncSvgEntry || !nearViewport) return;
    let cancelled = false;
    void queueMermaidRender(source, colorScheme).then((result) => {
      if (!cancelled) {
        setAsyncError((prev) => (prev?.cacheKey === cacheKey ? undefined : prev));
        setAsyncSvgEntry({ cacheKey, ...result });
      }
    }).catch(() => {
      if (!cancelled) {
        setAsyncError({ cacheKey, message: "图表语法无效或渲染失败" });
      }
    });
    return () => { cancelled = true; };
  }, [cacheKey, colorScheme, nearViewport, source, syncSvgEntry, validationError, waitingForFenceClose]);

  useLayoutEffect(() => {
    if (!svg || showSource) return;
    const element = diagramRef.current;
    if (!element) return;
    const measured = element.getBoundingClientRect().height;
    if (measured > 0) {
      writeMermaidCachedHeight(heightCacheKey, measured);
    }
  }, [heightCacheKey, showSource, svg]);

  const handleExportSvg = () => {
    if (!svg) return;
    exportMermaidSvg(svg, "clew-diagram.svg");
  };

  const handleExportPng = () => {
    if (!svg || exportingPng) return;
    setExportingPng(true);
    const styles = getComputedStyle(document.documentElement);
    const background = colorScheme === "dark"
      ? styles.getPropertyValue("--space-surface").trim() || "#272c2f"
      : styles.getPropertyValue("--surface").trim() || "#ffffff";
    void exportMermaidPng(svg, { filename: "clew-diagram.png", scale: 2, background }).finally(() => {
      setExportingPng(false);
    });
  };

  if (waitingForFenceClose) {
    const streamingCard = (
      <div className="markdown-mermaid markdown-mermaid--streaming" role="status" aria-live="polite">
        <div className="markdown-mermaid__streaming-bar" data-markdown-decoration="true">
          <span className="markdown-mermaid__streaming-summary">
            <span className="markdown-mermaid__pulse" aria-hidden="true" />
            <span>正在绘制图表…</span>
          </span>
          <div className="markdown-mermaid__actions">
            <button
              type="button"
              className="markdown-mermaid__action-btn"
              aria-expanded={showSource}
              onClick={() => setShowSource((value) => !value)}
            >
              {showSource ? "收起源码" : "查看源码"}
            </button>
            <CopyButton text={source} label="复制 Mermaid 源码" />
          </div>
        </div>
        {showSource ? (
          <pre tabIndex={0}><code className="language-mermaid">{source}</code></pre>
        ) : (
          <span className="markdown-mermaid__source-truth" aria-hidden="true">{source}</span>
        )}
      </div>
    );
    return trailing.length > 0 ? <>{streamingCard}{trailing}</> : streamingCard;
  }

  if (renderError) {
    const fallbackCard = (
      <div className="markdown-mermaid markdown-mermaid--fallback" data-expanded={showSource ? "true" : "false"}>
        <div className="markdown-mermaid__fallback-bar" data-markdown-decoration="true">
          <span className="markdown-mermaid__fallback-summary">
            <Icon name="alert" size={14} />
            <span className="markdown-mermaid__error">{renderError}</span>
          </span>
          <div className="markdown-mermaid__actions">
            <button
              type="button"
              className="markdown-mermaid__action-btn"
              aria-expanded={showSource}
              onClick={() => setShowSource((value) => !value)}
            >
              {showSource ? "收起源码" : "查看源码"}
            </button>
            <CopyButton text={source} label="复制 Mermaid 源码" />
          </div>
        </div>
        {showSource ? (
          <pre tabIndex={0}><code className="language-mermaid">{source}</code></pre>
        ) : (
          <span className="markdown-mermaid__source-truth" aria-hidden="true">{source}</span>
        )}
      </div>
    );
    return trailing.length > 0 ? <>{fallbackCard}{trailing}</> : fallbackCard;
  }

  const cachedHeight = !svg ? mermaidHeightCache.get(heightCacheKey) : undefined;
  const diagramStyle = cachedHeight ? { minHeight: `${Math.round(cachedHeight)}px` } : undefined;

  const figure = (
    <figure ref={figureRef} className={`markdown-mermaid${compact ? " markdown-mermaid--compact" : ""}`}>
      <div className="markdown-mermaid__toolbar" data-markdown-decoration="true">
        <span className="markdown-mermaid__title-group">
          <span className="markdown-mermaid__badge">Mermaid</span>
          <span className="markdown-mermaid__title">{meta.title || meta.kindLabel}</span>
        </span>
        <div className="markdown-mermaid__actions">
          <button
            type="button"
            className="markdown-mermaid__action-btn"
            onClick={() => setShowSource((value) => !value)}
            aria-expanded={showSource}
          >
            {showSource ? "查看图表" : "查看源码"}
          </button>
          <button
            type="button"
            className="markdown-code-action"
            aria-label="放大查看"
            title="放大查看"
            disabled={!svg}
            onClick={() => setModalOpen(true)}
          >
            <Icon name="expand" size={14} />
          </button>
          {!compact ? (
            <>
              <button
                type="button"
                className="markdown-mermaid__action-btn"
                aria-label="导出 SVG"
                title="导出 SVG"
                disabled={!svg}
                onClick={handleExportSvg}
              >
                SVG
              </button>
              <button
                type="button"
                className="markdown-mermaid__action-btn"
                aria-label="导出 PNG"
                title="导出 PNG"
                disabled={!svg || exportingPng}
                onClick={handleExportPng}
              >
                PNG
              </button>
            </>
          ) : null}
          <CopyButton text={source} label="复制 Mermaid 源码" />
        </div>
      </div>
      {showSource ? <pre tabIndex={0}><code className="language-mermaid">{source}</code></pre> : null}
      <div
        ref={diagramRef}
        className="markdown-mermaid__diagram"
        data-markdown-decoration="true"
        aria-busy={!svg}
        hidden={showSource}
        style={diagramStyle}
        // SVG is generated from locally parsed source, then stripped of active/external nodes and attributes.
        dangerouslySetInnerHTML={{ __html: svg ?? "" }}
      />
      {!showSource ? <span className="markdown-mermaid__source-truth" aria-hidden="true">{source}</span> : null}
      <VizModal
        open={modalOpen && Boolean(svg)}
        onClose={() => setModalOpen(false)}
        badge="Mermaid"
        title={meta.title || "图表预览"}
        panZoom
        contentSize={activeSvgEntry?.naturalSize}
        toolbarActions={
          <>
            <button
              type="button"
              className="viz-modal__tool-btn"
              aria-label="导出 SVG"
              title="导出 SVG"
              onClick={handleExportSvg}
            >
              <Icon name="download" size={13} />
              <span>SVG</span>
            </button>
            <button
              type="button"
              className="viz-modal__tool-btn"
              aria-label="导出 PNG"
              title="导出 PNG"
              disabled={exportingPng}
              onClick={handleExportPng}
            >
              <Icon name="download" size={13} />
              <span>PNG</span>
            </button>
            <CopyButton text={source} label="复制 Mermaid 源码" />
          </>
        }
      >
        <div
          className="viz-modal__mermaid"
          // Sanitized SVG instantiated with its own unique element ID so it never collides with the inline diagram.
          dangerouslySetInnerHTML={{ __html: modalSvg ?? "" }}
        />
      </VizModal>
    </figure>
  );

  return trailing.length > 0 ? <>{figure}{trailing}</> : figure;
}

export function MarkdownTable({ children, ...props }: React.TableHTMLAttributes<HTMLTableElement>) {
  return (
    <div className="markdown-table-scroll" role="region" aria-label="可横向滚动的表格" tabIndex={0}>
      <table {...props}>{children}</table>
    </div>
  );
}

export function MarkdownCell({ children, ...props }: React.TdHTMLAttributes<HTMLTableCellElement>) {
  const numeric = /^\s*[+-]?(?:\d[\d,.]*)(?:%|[a-zA-Z¥€£元])?\s*$/.test(nodeText(children));
  return <td {...props} className={`${props.className ?? ""}${numeric ? " markdown-table__numeric" : ""}`.trim()}>{children}</td>;
}
