import katex, { type KatexOptions } from "katex";
import rehypeKatex from "rehype-katex";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import { remarkLatexMath } from "./remark-latex-math.js";
import { remarkSafeHtmlFlow } from "./remark-safe-html-flow.js";

export interface MarkdownRange {
  /** UTF-16 code-unit offset, matching JavaScript string offsets and browser selections. */
  start: number;
  /** Exclusive UTF-16 code-unit offset. */
  end: number;
}

export interface MarkdownProjectionNode {
  /** Stable within this projection; callers must not persist it as content identity. */
  id: string;
  kind: "root" | "element" | "text";
  /** Sanitized HTML tag name for element nodes. */
  tagName?: string;
  /** Sanitized renderer data (for example href, checked, or language class). */
  properties?: Readonly<Record<string, unknown>>;
  /** Text contributed to visibleText by text nodes. */
  value?: string;
  sourceRange: MarkdownRange;
  visibleRange: MarkdownRange;
  /** Top-level block identity shared by all descendants of that block. */
  blockId?: string;
  /** True for structural whitespace inserted by the Markdown pipeline. */
  generated?: boolean;
  children: MarkdownProjectionNode[];
}

export interface MarkdownProjectionBlock {
  id: string;
  ordinal: number;
  sourceRange: MarkdownRange;
  visibleRange: MarkdownRange;
  nodeId: string;
}

export interface MarkdownParseDiagnostic {
  severity: "warning" | "error";
  code: "raw-html-removed" | "unsafe-url-removed" | "math-render-failed" | "parse-failed";
  message: string;
  sourceRange: MarkdownRange;
}

export interface MarkdownDocumentProjection {
  source: string;
  visibleText: string;
  root: MarkdownProjectionNode;
  blocks: MarkdownProjectionBlock[];
  diagnostics: MarkdownParseDiagnostic[];
}

export interface MarkdownStableRangeProjection {
  sourceRange: MarkdownRange;
  visibleRange: MarkdownRange;
  exact: string;
}

/** One versioned policy for every Node/browser projection consumer. */
export const MARKDOWN_PROJECTION_CONFIG = Object.freeze({
  version: 1,
  dialect: "gfm" as const,
  softBreaks: "line-break" as const,
  rawHtml: "remove" as const,
  mdx: false,
  math: "katex" as const,
  sanitizeSchema: "github-safe-v1" as const,
});

const IGNORED_KATEX_STRICT_CODES = new Set([
  "unicodeTextInMathMode",
  "newLineInDisplayMode",
  "commentAtEndOfLine",
  "mathVsTextUnits",
]);

/** Explicit limits for untrusted formula input; shared by projection and Web rendering. */
export const MARKDOWN_MATH_OPTIONS = Object.freeze({
  output: "htmlAndMathml",
  throwOnError: false,
  // KaTeX can render Unicode text or benign TeX formatting warnings cleanly;
  // keep every other strict diagnostic (including unknownSymbol) as an error.
  strict: (code) => IGNORED_KATEX_STRICT_CODES.has(code) ? "ignore" : "error",
  // Use known glyph metrics for Unicode units and paper footnote symbols in math and text mode.
  // KaTeX may write \gdef into this map, so each render must get a fresh dictionary.
  get macros() {
    return {
      "℃": "\\TextOrMath{\\textdegree C}{{}^{\\circ}\\mathrm{C}}",
      "∗": "\\TextOrMath{$\\ast$}{\\ast}",
      "†": "\\TextOrMath{\\textdagger}{\\dagger}",
      "‡": "\\TextOrMath{\\textdaggerdbl}{\\ddagger}",
      "§": "\\S",
      "¶": "\\P",
    };
  },
  trust: false,
  maxExpand: 1_000,
  maxSize: 20,
} satisfies KatexOptions);

/** Sanitize untrusted Markdown before KaTeX expands its trusted renderer output. */
export const MARKDOWN_SANITIZE_SCHEMA = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    code: [["className", /^language-./, "math-inline", "math-display"]],
  },
} as typeof defaultSchema;

type PositionedNode = {
  type: string;
  value?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: PositionedNode[];
  position?: { start?: { offset?: number }; end?: { offset?: number } };
};

type MarkdownSourcePoint = { line: number; column: number; offset: number };
type MarkdownSourcePointAt = (offset: number) => MarkdownSourcePoint;

function createMarkdownProcessor() {
  return unified()
    .use(remarkParse)
    .use(remarkSafeHtmlFlow)
    .use(remarkGfm)
    .use(remarkMath)
    .use(remarkLatexMath)
    .use(remarkRehype, { allowDangerousHtml: false })
    .use(rehypeSanitize, MARKDOWN_SANITIZE_SCHEMA)
    .use(rehypeMathSourceFallback)
    .use(rehypeKatexWithSourcePositions);
}

let cachedProcessor: ReturnType<typeof createMarkdownProcessor> | undefined;

function markdownProcessor() {
  cachedProcessor ??= createMarkdownProcessor();
  return cachedProcessor;
}

const MAX_PROJECTION_CACHE_ENTRIES = 32;
const MAX_PROJECTION_CACHE_SOURCE_LENGTH = 100_000;
const projectionCache = new Map<string, MarkdownDocumentProjection>();

/**
 * Parse Markdown without I/O or code execution and project one sanitized document model.
 * The function is deterministic and uses browser-compatible dependencies only.
 */
export function projectMarkdownDocument(source: string): MarkdownDocumentProjection {
  const canCache = source.length <= MAX_PROJECTION_CACHE_SOURCE_LENGTH;
  if (canCache) {
    const cached = projectionCache.get(source);
    if (cached) {
      projectionCache.delete(source);
      projectionCache.set(source, cached);
      return cached;
    }
  }
  const projection = computeMarkdownDocumentProjection(source);
  if (canCache) {
    projectionCache.set(source, projection);
    if (projectionCache.size > MAX_PROJECTION_CACHE_ENTRIES) {
      const oldestKey = projectionCache.keys().next().value;
      if (oldestKey !== undefined) projectionCache.delete(oldestKey);
    }
  }
  return projection;
}

function computeMarkdownDocumentProjection(source: string): MarkdownDocumentProjection {
  try {
    const processor = markdownProcessor();
    const parsed = processor.parse(source);
    const diagnostics = collectDiagnostics(parsed as unknown as PositionedNode, source);
    applySourcePreservingBreaks(parsed as unknown as PositionedNode, source, createSourcePointResolver(source));
    pruneInlineRawHtmlArtifacts(parsed as unknown as PositionedNode);
    const sanitized = processor.runSync(parsed) as unknown as PositionedNode;
    collectRenderedDiagnostics(sanitized, source, diagnostics);
    return projectSanitizedTree(source, sanitized, diagnostics);
  } catch (error) {
    const range = { start: 0, end: source.length };
    const textNode: MarkdownProjectionNode = {
      id: "node:0",
      kind: "text",
      value: source,
      sourceRange: range,
      visibleRange: range,
      children: [],
    };
    return {
      source,
      visibleText: source,
      root: {
        id: "root",
        kind: "root",
        sourceRange: range,
        visibleRange: range,
        children: [textNode],
      },
      blocks: source ? [{ id: "block:0", ordinal: 0, sourceRange: range, visibleRange: range, nodeId: textNode.id }] : [],
      diagnostics: [{
        severity: "error",
        code: "parse-failed",
        message: error instanceof Error ? error.message : "Markdown parsing failed",
        sourceRange: range,
      }],
    };
  }
}

/**
 * Resolve a visible selection to one exact source range using the shared tree.
 * Generated formulas map only as complete source units; partial glyph selections
 * are not guessed back into source coordinates.
 */
export function resolveMarkdownVisibleRange(
  projection: MarkdownDocumentProjection,
  visibleRange: MarkdownRange,
  exact: string,
): MarkdownStableRangeProjection | undefined {
  const { characters, visibleText } = getMarkdownLocationIndex(projection);
  if (!validMarkdownRange(visibleRange, characters.length)
    || visibleText.slice(visibleRange.start, visibleRange.end) !== exact) return undefined;
  const selected = characters.slice(visibleRange.start, visibleRange.end);
  const first = selected[0];
  const last = selected.at(-1);
  if (!first?.sourceRange || !last?.sourceRange || first.structural || last.structural
    || selected.some((character) => !character.sourceRange)
    || (first.atomicRange && visibleRange.start !== first.atomicRange.start)
    || (last.atomicRange && visibleRange.end !== last.atomicRange.end)) return undefined;
  return {
    sourceRange: { start: first.sourceRange.start, end: last.sourceRange.end },
    visibleRange: { ...visibleRange },
    exact,
  };
}

/** Project one canonical source range to the exact visible range it currently owns. */
export function projectMarkdownSourceRange(
  projection: MarkdownDocumentProjection,
  sourceRange: MarkdownRange,
): MarkdownStableRangeProjection | undefined {
  if (!validMarkdownRange(sourceRange, projection.source.length)) return undefined;
  const locationIndex = getMarkdownLocationIndex(projection);
  const entries = locationIndex.isMonotonic ? locationIndex.indexed : locationIndex.sortedByStart!;
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (entries[mid]!.character.sourceRange.start < sourceRange.start) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  const included: IndexedMarkdownLocationCharacter[] = [];
  for (let i = low; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const characterSourceRange = entry.character.sourceRange;
    // Preserve <= so zero-width structural whitespace at sourceRange.end is visited before predicate filtering.
    if (characterSourceRange.start > sourceRange.end) break;
    const matches = entry.character.structural
      ? characterSourceRange.start >= sourceRange.start && characterSourceRange.start < sourceRange.end
      : characterSourceRange.start >= sourceRange.start && characterSourceRange.end <= sourceRange.end;
    if (matches) included.push(entry);
  }
  if (!locationIndex.isMonotonic && included.length > 1) {
    included.sort((a, b) => a.index - b.index);
  }
  const first = included[0];
  const last = included.at(-1);
  if (!first || !last) return undefined;
  if (included.every(({ character }) => character.structural)) return undefined;
  if (first.character.sourceRange.start < sourceRange.start || last.character.sourceRange.end > sourceRange.end) return undefined;
  for (let index = 1; index < included.length; index += 1) {
    if (included[index]!.index !== included[index - 1]!.index + 1) return undefined;
  }
  return {
    sourceRange: { ...sourceRange },
    visibleRange: { start: first.index, end: last.index + 1 },
    exact: included.map(({ character }) => character.value).join(""),
  };
}

interface MarkdownLocationCharacter {
  value: string;
  sourceRange?: MarkdownRange;
  structural?: boolean;
  /** Generated formula text can only be selected as a whole source unit. */
  atomicRange?: MarkdownRange;
}

type IndexedMarkdownLocationCharacter = {
  character: MarkdownLocationCharacter & { sourceRange: MarkdownRange };
  index: number;
};

interface MarkdownLocationIndex {
  characters: MarkdownLocationCharacter[];
  visibleText: string;
  indexed: IndexedMarkdownLocationCharacter[];
  isMonotonic: boolean;
  sortedByStart?: IndexedMarkdownLocationCharacter[];
}

const markdownLocationIndexCache = new WeakMap<MarkdownDocumentProjection, MarkdownLocationIndex>();

function getMarkdownLocationIndex(projection: MarkdownDocumentProjection): MarkdownLocationIndex {
  const cached = markdownLocationIndexCache.get(projection);
  if (cached) return cached;
  const characters = markdownLocationCharacters(projection);
  let visibleText = "";
  const indexed: IndexedMarkdownLocationCharacter[] = [];
  let isMonotonic = true;
  let prevStart: number | undefined;
  for (let index = 0; index < characters.length; index += 1) {
    const character = characters[index]!;
    visibleText += character.value;
    if (character.sourceRange !== undefined) {
      if (prevStart !== undefined && character.sourceRange.start < prevStart) {
        isMonotonic = false;
      }
      prevStart = character.sourceRange.start;
      indexed.push({
        character: character as MarkdownLocationCharacter & { sourceRange: MarkdownRange },
        index,
      });
    }
  }
  const sortedByStart = isMonotonic
    ? undefined
    : [...indexed].sort((a, b) => (a.character.sourceRange.start - b.character.sourceRange.start) || (a.index - b.index));
  const built: MarkdownLocationIndex = { characters, visibleText, indexed, isMonotonic, sortedByStart };
  markdownLocationIndexCache.set(projection, built);
  return built;
}

function markdownLocationCharacters(projection: MarkdownDocumentProjection): MarkdownLocationCharacter[] {
  const result: MarkdownLocationCharacter[] = [];
  let precedingBreak: MarkdownRange | undefined;
  const visit = (node: MarkdownProjectionNode, insideTable = false, codeSourceRange?: MarkdownRange): void => {
    if (node.tagName === "br") precedingBreak = node.sourceRange;
    const tableContext = insideTable || node.tagName === "table";
    const classNames = Array.isArray(node.properties?.className) ? node.properties.className : [];
    if (!node.generated && (classNames.includes("katex") || classNames.includes("katex-display"))) {
      const value = projection.visibleText.slice(node.visibleRange.start, node.visibleRange.end);
      const atomicRange = { start: result.length, end: result.length + value.length };
      for (let index = 0; index < value.length; index += 1) {
        result.push({ value: value[index]!, sourceRange: node.sourceRange, atomicRange });
      }
      return;
    }
    const isSourceCode = node.tagName === "code"
      && !classNames.includes("language-math")
      && !classNames.includes("math-inline")
      && !classNames.includes("math-display");
    const codeContext = isSourceCode && !node.generated ? node.sourceRange : codeSourceRange;
    if (node.kind === "text" && node.value) {
      if (tableContext && node.generated && node.value.trim() === "") return;
      // br 后的可见换行属于真实换行源码，不能借零宽位置附着到下一段名称上。
      const whitespaceRange = precedingBreak?.end === node.sourceRange.start ? precedingBreak : node.sourceRange;
      const mapped = node.generated && codeContext
        ? mapRenderedCharacters(
            node.value,
            projection.source.slice(codeContext.start, codeContext.end),
            codeContext.start,
            true,
          )
        : node.generated
        ? Array.from({ length: node.value.length }, (_, index) => ({
            value: node.value![index]!,
            ...(node.value!.trim() === "" ? { sourceRange: { ...whitespaceRange }, structural: true } : {}),
          }))
        : mapRenderedCharacters(node.value, projection.source.slice(node.sourceRange.start, node.sourceRange.end), node.sourceRange.start);
      if (mapped) result.push(...mapped);
      precedingBreak = undefined;
      return;
    }
    node.children.forEach((child) => visit(child, tableContext, codeContext));
  };
  visit(projection.root);
  return result;
}

/** Visible text used by stable locations: renderer output minus zero-width citation annotations. */
export function markdownStableVisibleText(projection: MarkdownDocumentProjection): string {
  return getMarkdownLocationIndex(projection).visibleText;
}

const HTML_NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&", AMP: "&", lt: "<", LT: "<", gt: ">", GT: ">", quot: '"', QUOT: '"', apos: "'",
  nbsp: "\u00a0", NBSP: "\u00a0", ensp: "\u2002", emsp: "\u2003", thinsp: "\u2009",
  shy: "\u00ad", ndash: "\u2013", mdash: "\u2014", lsquo: "\u2018", rsquo: "\u2019",
  sbquo: "\u201a", ldquo: "\u201c", rdquo: "\u201d", bdquo: "\u201e", hellip: "\u2026",
  bull: "\u2022", middot: "\u00b7", copy: "\u00a9", COPY: "\u00a9", reg: "\u00ae", REG: "\u00ae",
  trade: "\u2122", times: "\u00d7", divide: "\u00f7", plusmn: "\u00b1", minus: "\u2212",
  deg: "\u00b0", micro: "\u00b5", para: "\u00b6", sect: "\u00a7", dagger: "\u2020", Dagger: "\u2021",
  permil: "\u2030", prime: "\u2032", Prime: "\u2033", lsaquo: "\u2039", rsaquo: "\u203a",
  laquo: "\u00ab", raquo: "\u00bb", larr: "\u2190", uarr: "\u2191", rarr: "\u2192", darr: "\u2193",
  harr: "\u2194", lArr: "\u21d0", rArr: "\u21d2", hArr: "\u21d4",
  le: "\u2264", ge: "\u2265", ne: "\u2260", asymp: "\u2248", equiv: "\u2261", approx: "\u2248",
  infin: "\u221e", sum: "\u2211", prod: "\u220f", radic: "\u221a", part: "\u2202", nabla: "\u2207",
  forall: "\u2200", exist: "\u2203", empty: "\u2205", isin: "\u2208", notin: "\u2209", ni: "\u220b",
  cap: "\u2229", cup: "\u222a", sub: "\u2282", sup: "\u2283", nsub: "\u2284", sube: "\u2286", supe: "\u2287",
  oplus: "\u2295", otimes: "\u2297", perp: "\u22a5", sdot: "\u22c5", and: "\u2227", or: "\u2228", not: "\u00ac",
  euro: "\u20ac", pound: "\u00a3", yen: "\u00a5", cent: "\u00a2",
  frac14: "\u00bc", frac12: "\u00bd", frac34: "\u00be", iexcl: "\u00a1", iquest: "\u00bf",
  alpha: "\u03b1", beta: "\u03b2", gamma: "\u03b3", delta: "\u03b4", epsilon: "\u03b5", zeta: "\u03b6",
  eta: "\u03b7", theta: "\u03b8", iota: "\u03b9", kappa: "\u03ba", lambda: "\u03bb", mu: "\u03bc",
  nu: "\u03bd", xi: "\u03be", omicron: "\u03bf", pi: "\u03c0", rho: "\u03c1", sigmaf: "\u03c2",
  sigma: "\u03c3", tau: "\u03c4", upsilon: "\u03c5", phi: "\u03c6", chi: "\u03c7", psi: "\u03c8", omega: "\u03c9",
  Alpha: "\u0391", Beta: "\u0392", Gamma: "\u0393", Delta: "\u0394", Epsilon: "\u0395", Zeta: "\u0396",
  Eta: "\u0397", Theta: "\u0398", Iota: "\u0399", Kappa: "\u039a", Lambda: "\u039b", Mu: "\u039c",
  Nu: "\u039d", Xi: "\u039e", Omicron: "\u039f", Pi: "\u03a0", Rho: "\u03a1", Sigma: "\u03a3",
  Tau: "\u03a4", Upsilon: "\u03a5", Phi: "\u03a6", Chi: "\u03a7", Psi: "\u03a8", Omega: "\u03a9",
};

function decodeHtmlCodePoint(codePoint: number): string {
  if (!Number.isSafeInteger(codePoint) || codePoint <= 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
    return "\uFFFD";
  }
  return String.fromCodePoint(codePoint);
}

function decodeHtmlEntityAt(raw: string, rawOffset: number): { text: string; length: number } | undefined {
  if (raw[rawOffset] !== "&") return undefined;
  const slice = raw.slice(rawOffset, rawOffset + 40);
  const hex = /^&#[xX]([0-9a-fA-F]{1,6});/.exec(slice);
  if (hex) return { text: decodeHtmlCodePoint(Number.parseInt(hex[1]!, 16)), length: hex[0].length };
  const dec = /^&#(\d{1,7});/.exec(slice);
  if (dec) return { text: decodeHtmlCodePoint(Number.parseInt(dec[1]!, 10)), length: dec[0].length };
  const named = /^&([A-Za-z][A-Za-z0-9]{1,31});/.exec(slice);
  if (named) {
    const resolved = HTML_NAMED_ENTITIES[named[1]!];
    if (resolved !== undefined) return { text: resolved, length: named[0].length };
  }
  return undefined;
}

function findMarkdownLinkLabelEnd(raw: string): number {
  if (!raw.startsWith("[")) return -1;
  let depth = 0;
  for (let index = 0; index < raw.length; index += 1) {
    const ch = raw[index]!;
    if (ch === "\\") { index += 1; continue; }
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function mapCodeCharacters(value: string, raw: string, baseOffset: number): MarkdownLocationCharacter[] | undefined {
  const fenceMatch = /^(?:`{3,}|~{3,})[^\r\n]*\r?\n/.exec(raw);
  if (fenceMatch) {
    return walkRenderedCharacters(value, raw, baseOffset, fenceMatch[0].length, { decodeEntities: false, unescape: false });
  }
  const tickMatch = /^(`+)/.exec(raw);
  if (tickMatch) {
    const ticks = tickMatch[1]!;
    if (raw.length >= ticks.length * 2 && raw.endsWith(ticks)) {
      let start = ticks.length;
      let end = raw.length - ticks.length;
      if (end - start >= 2 && raw[start] === " " && raw[end - 1] === " " && raw.slice(start, end).trim() !== "") {
        start += 1;
        end -= 1;
      }
      return walkRenderedCharacters(value, raw.slice(0, end), baseOffset, start, { decodeEntities: false, unescape: false });
    }
  }
  // Indented code block: each source line strips up to 4 leading spaces or 1 tab.
  const characters: MarkdownLocationCharacter[] = [];
  let rawOffset = 0;
  const consumeIndent = () => {
    if (raw[rawOffset] === "\t") { rawOffset += 1; return; }
    for (let count = 0; count < 4 && raw[rawOffset] === " "; count += 1) rawOffset += 1;
  };
  consumeIndent();
  for (let valueOffset = 0; valueOffset < value.length; valueOffset += 1) {
    const character = value[valueOffset]!;
    if (character === "\n") {
      const step = raw[rawOffset] === "\r" && raw[rawOffset + 1] === "\n" ? 2 : raw[rawOffset] === "\n" ? 1 : 0;
      if (!step) return undefined;
      characters.push({ value: "\n", sourceRange: { start: baseOffset + rawOffset, end: baseOffset + rawOffset + step } });
      rawOffset += step;
      if (valueOffset + 1 < value.length) consumeIndent();
      continue;
    }
    if (raw[rawOffset] === character) {
      characters.push({ value: character, sourceRange: { start: baseOffset + rawOffset, end: baseOffset + rawOffset + 1 } });
      rawOffset += 1;
      continue;
    }
    return undefined;
  }
  return characters;
}

function walkRenderedCharacters(
  value: string,
  raw: string,
  baseOffset: number,
  initialRawOffset = 0,
  options: { decodeEntities?: boolean; unescape?: boolean } = {},
): MarkdownLocationCharacter[] | undefined {
  const decodeEntities = options.decodeEntities !== false;
  const unescape = options.unescape !== false;
  const characters: MarkdownLocationCharacter[] = [];
  let rawOffset = initialRawOffset;
  for (let valueOffset = 0; valueOffset < value.length; valueOffset += 1) {
    const character = value[valueOffset]!;
    if (unescape && raw[rawOffset] === "\\" && raw[rawOffset + 1] === character) {
      characters.push({ value: character, sourceRange: { start: baseOffset + rawOffset, end: baseOffset + rawOffset + 2 } });
      rawOffset += 2;
      continue;
    }
    if (decodeEntities && raw[rawOffset] === "&") {
      const entity = decodeHtmlEntityAt(raw, rawOffset);
      if (entity && value.startsWith(entity.text, valueOffset)) {
        const sourceRange = { start: baseOffset + rawOffset, end: baseOffset + rawOffset + entity.length };
        for (let k = 0; k < entity.text.length; k += 1) {
          characters.push({ value: entity.text[k]!, sourceRange });
        }
        rawOffset += entity.length;
        valueOffset += entity.text.length - 1;
        continue;
      }
    }
    if (raw[rawOffset] === character) {
      characters.push({ value: character, sourceRange: { start: baseOffset + rawOffset, end: baseOffset + rawOffset + 1 } });
      rawOffset += 1;
      continue;
    }
    if (raw[rawOffset] === "\r" && raw[rawOffset + 1] === "\n" && character === "\n") {
      characters.push({ value: "\n", sourceRange: { start: baseOffset + rawOffset, end: baseOffset + rawOffset + 2 } });
      rawOffset += 2;
      continue;
    }
    return undefined;
  }
  return characters;
}

function mapRenderedCharacters(value: string, raw: string, baseOffset: number, isCode = false): MarkdownLocationCharacter[] | undefined {
  if (value === raw) {
    return Array.from({ length: value.length }, (_, index) => ({
      value: value[index]!,
      sourceRange: { start: baseOffset + index, end: baseOffset + index + 1 },
    }));
  }
  if (isCode) {
    const codeMapped = mapCodeCharacters(value, raw, baseOffset);
    if (codeMapped) return codeMapped;
  }
  if (raw.startsWith("[")) {
    const labelEnd = findMarkdownLinkLabelEnd(raw);
    if (labelEnd > 1 && (raw[labelEnd + 1] === "(" || raw[labelEnd + 1] === "[")) {
      const labelMapped = mapRenderedCharacters(value, raw.slice(1, labelEnd), baseOffset + 1, false);
      if (labelMapped) return labelMapped;
    }
  }
  const exactIndex = raw.indexOf(value);
  if (exactIndex >= 0 && raw.indexOf(value, exactIndex + value.length) < 0) {
    return Array.from({ length: value.length }, (_, index) => ({
      value: value[index]!,
      sourceRange: {
        start: baseOffset + exactIndex + index,
        end: baseOffset + exactIndex + index + 1,
      },
    }));
  }
  return walkRenderedCharacters(value, raw, baseOffset);
}

function validMarkdownRange(range: MarkdownRange, length: number): boolean {
  return Number.isSafeInteger(range.start)
    && Number.isSafeInteger(range.end)
    && range.start >= 0
    && range.end > range.start
    && range.end <= length;
}

function collectRenderedDiagnostics(
  node: PositionedNode,
  source: string,
  diagnostics: MarkdownParseDiagnostic[],
): void {
  const classNames = Array.isArray(node.properties?.className) ? node.properties.className : [];
  if (classNames.includes("math-source-fallback")) {
    diagnostics.push({
      severity: "warning",
      code: "math-render-failed",
      message: "The formula is unsupported or malformed; its source is preserved.",
      sourceRange: nodeRange(node, source.length, 0),
    });
  }
  node.children?.forEach((child) => collectRenderedDiagnostics(child, source, diagnostics));
}

/** KaTeX 0.18 CSS renamed several core structural classes to `katex-*`; normalize rehype-katex (0.16) output to match. */
const KATEX_018_CLASS_MAP: Readonly<Record<string, string>> = {
  newline: "katex-newline",
  base: "katex-base",
  strut: "katex-strut",
  vbox: "katex-vbox",
  thinbox: "katex-thinbox",
  hdashline: "katex-hdashline",
  hline: "katex-hline",
  overline: "katex-overline",
  rule: "katex-rule",
  underline: "katex-underline",
  smash: "katex-smash",
  inner: "katex-inner",
  fix: "katex-fix",
  root: "katex-root",
  sizing: "katex-sizing",
  accent: "katex-accent",
  overlay: "katex-overlay",
  stretchy: "katex-stretchy",
  sout: "katex-sout",
  tag: "katex-tag",
};

function normalizeKatexClasses(node: PositionedNode): void {
  if (Array.isArray(node.properties?.className)) {
    node.properties.className = node.properties.className.map((entry) =>
      typeof entry === "string" ? (KATEX_018_CLASS_MAP[entry] ?? entry) : entry,
    );
  }
  node.children?.forEach(normalizeKatexClasses);
}

/** Preserve each complete formula's source span without guessing individual glyph offsets. */
function rehypeKatexWithSourcePositions() {
  const render = rehypeKatex(MARKDOWN_MATH_OPTIONS);
  return (tree: Parameters<typeof render>[0], file: Parameters<typeof render>[1]): void => {
    const formulas: PositionedNode[] = [];
    const collect = (node: PositionedNode): void => {
      const classes = Array.isArray(node.properties?.className) ? node.properties.className : [];
      if (node.tagName === "code" && classes.includes("language-math")) formulas.push(node);
      else node.children?.forEach(collect);
    };
    collect(tree as unknown as PositionedNode);
    render(tree, file);
    let ordinal = 0;
    const restore = (node: PositionedNode): void => {
      const classes = Array.isArray(node.properties?.className) ? node.properties.className : [];
      if (classes.includes("katex") || classes.includes("katex-display")) {
        normalizeKatexClasses(node);
        const formula = formulas[ordinal++];
        // rehype-katex replaces formulas in traversal order. Verify the annotation
        // before attaching a source span, and keep renderer descendants generated.
        const annotation = (current: PositionedNode): string | undefined => current.tagName === "annotation"
          ? collectNodeText(current)
          : current.children?.map(annotation).find((value) => value !== undefined);
        if (formula && annotation(node)?.trim() === collectNodeText(formula).trim()) node.position = formula.position;
        return;
      }
      node.children?.forEach(restore);
    };
    restore(tree as unknown as PositionedNode);
  };
}

/**
 * Preserve the complete source for malformed, unsupported, or trust-requiring formulas.
 * This runs after sanitization and before rehype-katex, so fallback nodes are inert text.
 */
export function rehypeMathSourceFallback() {
  return (tree: PositionedNode): void => {
    replaceInvalidMathChildren(tree);
  };
}

function replaceInvalidMathChildren(parent: PositionedNode): void {
  if (!parent.children) return;
  for (let index = 0; index < parent.children.length; index += 1) {
    const child = parent.children[index]!;
    const classNames = Array.isArray(child.properties?.className) ? child.properties.className : [];
    const displayMode = classNames.includes("math-display") || (classNames.includes("language-math") && parent.tagName === "pre");
    const isMath = child.tagName === "code" && classNames.includes("language-math");
    if (isMath) {
      const source = collectNodeText(child).replace(/\n$/, "");
      if (!formulaCanRender(source, displayMode)) {
        const fallback = mathSourceFallbackNode(child, source, displayMode, parent.tagName === "pre");
        if (displayMode && parent.tagName === "pre") {
          parent.tagName = fallback.tagName;
          parent.properties = fallback.properties;
          parent.children = fallback.children;
          return;
        }
        parent.children[index] = fallback;
        continue;
      }
    }
    replaceInvalidMathChildren(child);
  }
}

function formulaCanRender(source: string, displayMode: boolean): boolean {
  if (/\\(?:href|url|includegraphics|htmlClass|htmlId|htmlStyle|htmlData)\b/.test(source)) return false;
  try {
    katex.renderToString(source, { ...MARKDOWN_MATH_OPTIONS, displayMode, throwOnError: true });
    return true;
  } catch {
    return false;
  }
}

function mathSourceFallbackNode(node: PositionedNode, source: string, displayMode: boolean, block: boolean): PositionedNode {
  const code: PositionedNode = {
    type: "element",
    tagName: "code",
    properties: { className: ["math-source-fallback__code"] },
    position: node.position,
    children: [{ type: "text", value: source, position: node.position }],
  };
  return {
    type: "element",
    tagName: block ? "pre" : "span",
    properties: { className: ["math-source-fallback", displayMode ? "math-source-fallback--display" : "math-source-fallback--inline"] },
    position: node.position,
    children: block ? [code] : code.children,
  };
}

function collectNodeText(node: PositionedNode): string {
  if (node.type === "text") return node.value ?? "";
  return (node.children ?? []).map(collectNodeText).join("");
}

/** remark-breaks semantics with original UTF-16 offsets retained on split text nodes. */
function applySourcePreservingBreaks(node: PositionedNode, source: string, pointAt: MarkdownSourcePointAt): void {
  if (!node.children) return;
  const nextChildren: PositionedNode[] = [];
  for (const child of node.children) {
    if (child.type === "text" && typeof child.value === "string" && /\r?\n|\r/.test(child.value)) {
      nextChildren.push(...splitTextAtLineBreaks(child, source, pointAt));
    } else {
      applySourcePreservingBreaks(child, source, pointAt);
      nextChildren.push(child);
    }
  }
  node.children = nextChildren;
}

function splitTextAtLineBreaks(node: PositionedNode, source: string, pointAt: MarkdownSourcePointAt): PositionedNode[] {
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return [node];
  const raw = source.slice(start!, end!);
  const valueBreaks = [...(node.value ?? "").matchAll(/\r\n|\r|\n/g)];
  const rawBreaks = [...raw.matchAll(/\r\n|\r|\n/g)];
  if (valueBreaks.length !== rawBreaks.length) return [node];

  const result: PositionedNode[] = [];
  let valueCursor = 0;
  let rawCursor = 0;
  for (let index = 0; index < valueBreaks.length; index += 1) {
    const valueBreak = valueBreaks[index]!;
    const rawBreak = rawBreaks[index]!;
    const value = (node.value ?? "").slice(valueCursor, valueBreak.index);
    if (value) {
      result.push({
        type: "text",
        value,
        position: offsetPosition(pointAt, start! + rawCursor, start! + rawBreak.index),
      });
    }
    result.push({
      type: "break",
      position: offsetPosition(pointAt, start! + rawBreak.index, start! + rawBreak.index + rawBreak[0].length),
    });
    valueCursor = valueBreak.index + valueBreak[0].length;
    rawCursor = rawBreak.index + rawBreak[0].length;
  }
  const tail = (node.value ?? "").slice(valueCursor);
  if (tail) {
    result.push({ type: "text", value: tail, position: offsetPosition(pointAt, start! + rawCursor, end!) });
  }
  return result;
}

function offsetPosition(pointAt: MarkdownSourcePointAt, start: number, end: number) {
  return { start: pointAt(start), end: pointAt(end) };
}

function isHtmlBreakOrWhitespace(node: PositionedNode): boolean {
  return (
    node.type === "html"
    || node.type === "break"
    || (node.type === "text" && (node.value ?? "").trim() === "")
  );
}

function pruneParagraphHtmlBoundaries(children: PositionedNode[]): PositionedNode[] {
  let start = 0;
  let firstNonArtifact = 0;
  while (firstNonArtifact < children.length && isHtmlBreakOrWhitespace(children[firstNonArtifact]!)) {
    firstNonArtifact += 1;
  }
  if (firstNonArtifact > 0 && children.slice(0, firstNonArtifact).some((entry) => entry.type === "html")) {
    start = firstNonArtifact;
  }

  let end = children.length;
  let lastNonArtifact = children.length;
  while (lastNonArtifact > start && isHtmlBreakOrWhitespace(children[lastNonArtifact - 1]!)) {
    lastNonArtifact -= 1;
  }
  if (lastNonArtifact < children.length && children.slice(lastNonArtifact).some((entry) => entry.type === "html")) {
    end = lastNonArtifact;
  }

  const result: PositionedNode[] = [];
  let sawHtml = false;
  for (let index = start; index < end; index += 1) {
    const child = children[index]!;
    if (child.type === "html") {
      sawHtml = true;
      continue;
    }
    if (child.type === "break" && sawHtml && result.at(-1)?.type === "break") {
      continue;
    }
    sawHtml = false;
    result.push(child);
  }
  return result;
}

/** Remove mdast html artifacts, boundary line breaks around inline html, and emptied paragraphs/blockquotes. */
function pruneInlineRawHtmlArtifacts(node: PositionedNode): boolean {
  if (!node.children) return false;
  let removedHtmlArtifact = false;
  const nextChildren: PositionedNode[] = [];

  for (const child of node.children) {
    if (child.type === "html") {
      removedHtmlArtifact = true;
      continue;
    }

    if (child.type === "paragraph" && child.children?.some((entry) => entry.type === "html")) {
      removedHtmlArtifact = true;
      if (child.children.every(isHtmlBreakOrWhitespace)) {
        continue;
      }
      const trimmed = pruneParagraphHtmlBoundaries(child.children);
      if (trimmed.length === 0) {
        continue;
      }
      child.children = trimmed;
      nextChildren.push(child);
      continue;
    }

    const childRemovedHtml = pruneInlineRawHtmlArtifacts(child);
    if (childRemovedHtml) removedHtmlArtifact = true;

    if (child.type === "blockquote" && childRemovedHtml && (child.children?.length ?? 0) === 0) {
      continue;
    }

    nextChildren.push(child);
  }

  node.children = nextChildren;
  return removedHtmlArtifact;
}

/** Build one O(n) line index, then resolve every split point in O(log lines). */
function createSourcePointResolver(source: string): MarkdownSourcePointAt {
  const lineStarts = [0];
  for (let offset = 0; offset < source.length; offset += 1) {
    if (source[offset] === "\r") {
      if (source[offset + 1] === "\n") offset += 1;
      lineStarts.push(offset + 1);
    } else if (source[offset] === "\n") {
      lineStarts.push(offset + 1);
    }
  }
  return (offset) => {
    let low = 0;
    let high = lineStarts.length;
    while (low + 1 < high) {
      const middle = Math.floor((low + high) / 2);
      if (lineStarts[middle]! <= offset) low = middle;
      else high = middle;
    }
    return { line: low + 1, column: offset - lineStarts[low]! + 1, offset };
  };
}

function projectSanitizedTree(
  source: string,
  tree: PositionedNode,
  diagnostics: MarkdownParseDiagnostic[],
): MarkdownDocumentProjection {
  let visibleText = "";
  let nodeOrdinal = 0;
  const blocks: MarkdownProjectionBlock[] = [];

  const visit = (
    node: PositionedNode,
    inheritedBlockId: string | undefined,
    fallbackSourceOffset: number,
    topLevelOrdinal?: number,
  ): MarkdownProjectionNode => {
    const sourceRange = nodeRange(node, source.length, fallbackSourceOffset);
    const blockId = topLevelOrdinal === undefined ? inheritedBlockId : `block:${topLevelOrdinal}`;
    const visibleStart = visibleText.length;
    const id = node.type === "root" ? "root" : `node:${nodeOrdinal++}`;
    const kind = node.type === "root" ? "root" : node.type === "text" ? "text" : "element";
    const generated = node.position === undefined;

    if (node.type === "text" && typeof node.value === "string") visibleText += node.value;

    const children: MarkdownProjectionNode[] = [];
    let childFallback = sourceRange.start;
    for (const child of node.children ?? []) {
      const projected = visit(child, blockId, childFallback);
      children.push(projected);
      childFallback = projected.sourceRange.end;
    }

    const projected: MarkdownProjectionNode = {
      id,
      kind,
      ...(node.tagName ? { tagName: node.tagName } : {}),
      ...(node.properties ? { properties: cloneProperties(node.properties) } : {}),
      ...(node.type === "text" && typeof node.value === "string" ? { value: node.value } : {}),
      sourceRange,
      visibleRange: { start: visibleStart, end: visibleText.length },
      ...(blockId ? { blockId } : {}),
      ...(generated ? { generated: true } : {}),
      children,
    };

    if (topLevelOrdinal !== undefined) {
      blocks.push({
        id: blockId!,
        ordinal: topLevelOrdinal,
        sourceRange,
        visibleRange: projected.visibleRange,
        nodeId: id,
      });
    }
    return projected;
  };

  const rootRange = { start: 0, end: source.length };
  const rootChildren: MarkdownProjectionNode[] = [];
  let fallbackOffset = 0;
  let blockOrdinal = 0;
  for (const child of tree.children ?? []) {
    const isGeneratedWhitespace = child.type === "text" && child.position === undefined;
    const projected = visit(child, undefined, fallbackOffset, isGeneratedWhitespace ? undefined : blockOrdinal++);
    rootChildren.push(projected);
    fallbackOffset = projected.sourceRange.end;
  }
  const root: MarkdownProjectionNode = {
    id: "root",
    kind: "root",
    sourceRange: rootRange,
    visibleRange: { start: 0, end: visibleText.length },
    children: rootChildren,
  };
  return { source, visibleText, root, blocks, diagnostics };
}

function cloneProperties(properties: Record<string, unknown>): Readonly<Record<string, unknown>> {
  return Object.fromEntries(Object.entries(properties).map(([key, value]) => [key, Array.isArray(value) ? [...value] : value]));
}

function nodeRange(node: PositionedNode, sourceLength: number, fallback: number): MarkdownRange {
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start! >= 0 && end! >= start!) {
    return { start: Math.min(start!, sourceLength), end: Math.min(end!, sourceLength) };
  }
  const offset = Math.min(Math.max(fallback, 0), sourceLength);
  return { start: offset, end: offset };
}

function collectDiagnostics(tree: PositionedNode, source: string): MarkdownParseDiagnostic[] {
  const diagnostics: MarkdownParseDiagnostic[] = [];
  const visit = (node: PositionedNode): void => {
    const sourceRange = nodeRange(node, source.length, 0);
    if (node.type === "html") {
      diagnostics.push({
        severity: "warning",
        code: "raw-html-removed",
        message: "Raw HTML is removed by the Markdown safety policy.",
        sourceRange,
      });
    }
    if ((node.type === "link" || node.type === "image") && typeof (node as PositionedNode & { url?: unknown }).url === "string") {
      const url = (node as PositionedNode & { url: string }).url;
      if (!isSafeUrl(url)) {
        diagnostics.push({
          severity: "warning",
          code: "unsafe-url-removed",
          message: "An unsafe URL is removed by the Markdown safety policy.",
          sourceRange,
        });
      }
    }
    node.children?.forEach(visit);
  };
  visit(tree);
  return diagnostics;
}

function isSafeUrl(url: string): boolean {
  const colon = url.indexOf(":");
  const boundary = [url.indexOf("/"), url.indexOf("?"), url.indexOf("#")]
    .filter((index) => index >= 0)
    .reduce((minimum, index) => Math.min(minimum, index), Number.POSITIVE_INFINITY);
  return colon < 0 || colon > boundary || /^(https?|ircs?|mailto|xmpp)$/i.test(url.slice(0, colon));
}
