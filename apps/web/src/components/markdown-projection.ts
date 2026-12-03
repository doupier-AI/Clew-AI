import { cloneElement, createContext, createElement, isValidElement, useContext, type ComponentType, type ReactNode } from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import type { Element, Root, RootContent, Text } from "hast";
import {
  markdownStableVisibleText,
  projectMarkdownDocument,
  projectMarkdownSourceRange,
  type MarkdownDocumentProjection,
  type MarkdownProjectionNode,
} from "@clew/markdown-projection";

export interface MarkdownRenderContextValue {
  isStreaming: boolean;
  compact: boolean;
}

const DEFAULT_MARKDOWN_RENDER_CONTEXT: MarkdownRenderContextValue = Object.freeze({
  isStreaming: false,
  compact: false,
});

export const MarkdownRenderContext = createContext<MarkdownRenderContextValue>(DEFAULT_MARKDOWN_RENDER_CONTEXT);

export function useMarkdownRenderContext(): MarkdownRenderContextValue {
  return useContext(MarkdownRenderContext);
}

export interface MarkdownVisibleProjection {
  /** 与 MarkdownContent 实际 DOM textContent 一致、但不包含零文本来源角标的正文。 */
  text: string;
  /** 来源角标在可见正文空间中的零宽位置；高亮不得跨过这些位置。 */
  citationBoundaries: number[];
}

export interface MarkdownVisibleHighlight {
  start: number;
  end: number;
  exact: string;
  explanationKey?: string;
  explanationStatus?: string;
  explanationTail?: boolean;
}

export interface MarkdownVisibleTerm {
  start: number;
  end: number;
  text: string;
  category: string;
  markerKind?: "concept" | "insight";
  hasNode?: boolean;
  explanationStatus?: "pending" | "completed" | "failed";
  blockOrdinal: number;
  sourceStartOffset: number;
  sourceEndOffset: number;
}

export interface MarkdownReactProjection {
  tree: ReactNode;
  visible: MarkdownVisibleProjection;
}

const TABLE_ELEMENTS = new Set(["table", "tbody", "thead", "tfoot", "tr"]);
const HTML_WHITESPACE_ONLY = /^[ \t\n\f\r]*$/;

/** 从已计算的安全文档投影直接提取可见纯文本，避免重复解析或构建 React/HAST 树。 */
export function projectMarkdownVisibleTextFromProjection(
  projection: MarkdownDocumentProjection,
): MarkdownVisibleProjection {
  let text = "";
  const citationBoundaries: number[] = [];
  const visit = (node: MarkdownProjectionNode, parentTagName?: string): void => {
    if (node.kind === "text") {
      const value = node.value ?? "";
      // 与 hast-util-to-jsx-runtime 对齐：表格结构节点间的纯 ASCII 空白文本不进入 React DOM。
      if (parentTagName && TABLE_ELEMENTS.has(parentTagName) && HTML_WHITESPACE_ONLY.test(value)) {
        return;
      }
      text += value;
      return;
    }
    if (node.kind !== "element" || !node.tagName) return;
    for (const child of node.children) {
      visit(child, node.tagName);
    }
  };
  for (const child of projection.root.children) {
    visit(child);
  }
  return { text, citationBoundaries };
}

/** 把共享安全文档投影适配为 React，供复用单次解析结果的调用方共享投影。 */
export function projectMarkdownReactFromProjection(
  projection: MarkdownDocumentProjection,
  components: Record<string, ComponentType<any>> = {},
  headingAnchors?: ReadonlyMap<number, string>,
): MarkdownReactProjection {
  const hast = projectionToHast(projection.root, headingAnchors, projection.source);
  const tree = toJsxRuntime(hast, {
    Fragment,
    jsx,
    jsxs,
    passKeys: true,
    components,
  });
  return { tree, visible: projectMarkdownVisibleTextFromProjection(projection) };
}

/** 把共享安全投影适配为 React；解析、范围和渲染不再各自维护 Markdown 解释器。 */
export function projectMarkdownReact(
  source: string,
  components: Record<string, ComponentType<any>> = {},
  headingAnchors?: ReadonlyMap<number, string>,
): MarkdownReactProjection {
  return projectMarkdownReactFromProjection(projectMarkdownDocument(source), components, headingAnchors);
}

export function projectMarkdownVisibleText(source: string): MarkdownVisibleProjection {
  return projectMarkdownVisibleTextFromProjection(projectMarkdownDocument(source));
}

/**
 * 将 Markdown 源码偏移准确投影到 React 渲染后的 DOM 可见字符偏移空间。
 * 普通段落中稳定可见空间与 DOM 空间 1:1 一致；GFM 表格等结构会在节点间插入生成换行符，
 * 此时逐文本/公式节点映射至真实 DOM `node.visibleRange`，避免表格内弱标记、引用与高亮错位。
 */
export function projectSourceRangeToDomRanges(
  documentProjection: MarkdownDocumentProjection,
  domVisibleText: string,
  sourceStart: number,
  sourceEnd: number,
): Array<{ start: number; end: number; exact: string }> {
  if (sourceStart < 0 || sourceEnd > documentProjection.source.length || sourceStart >= sourceEnd) return [];
  const mapped = projectMarkdownSourceRange(documentProjection, { start: sourceStart, end: sourceEnd });
  if (!mapped?.exact) return [];
  const stableText = markdownStableVisibleText(documentProjection);
  if (
    (domVisibleText === stableText || stableText.trimEnd() === domVisibleText)
    && domVisibleText.slice(mapped.visibleRange.start, mapped.visibleRange.end) === mapped.exact
  ) {
    return [{ start: mapped.visibleRange.start, end: mapped.visibleRange.end, exact: mapped.exact }];
  }
  const ranges: Array<{ start: number; end: number; exact: string }> = [];
  const visit = (node: MarkdownProjectionNode): void => {
    const classes = Array.isArray(node.properties?.className) ? node.properties.className : [];
    if (!node.generated && (classes.includes("katex") || classes.includes("katex-display"))) {
      const stable = projectMarkdownSourceRange(documentProjection, node.sourceRange);
      if (
        stable
        && mapped.visibleRange.start <= stable.visibleRange.start
        && mapped.visibleRange.end >= stable.visibleRange.end
      ) {
        const domText = domVisibleText.slice(node.visibleRange.start, node.visibleRange.end);
        if (domText) {
          ranges.push({ start: node.visibleRange.start, end: node.visibleRange.end, exact: domText });
        }
      }
      return;
    }
    if (node.kind === "text" && !node.generated && node.value) {
      const stable = projectMarkdownSourceRange(documentProjection, node.sourceRange);
      if (stable?.exact === node.value) {
        const start = Math.max(mapped.visibleRange.start, stable.visibleRange.start);
        const end = Math.min(mapped.visibleRange.end, stable.visibleRange.end);
        const domStart = node.visibleRange.start + start - stable.visibleRange.start;
        const domEnd = domStart + end - start;
        const expected = node.value.slice(start - stable.visibleRange.start, end - stable.visibleRange.start);
        if (start < end && domVisibleText.slice(domStart, domEnd) === expected) {
          ranges.push({ start: domStart, end: domEnd, exact: expected });
        }
      }
      return;
    }
    node.children.forEach(visit);
  };
  visit(documentProjection.root);
  return ranges;
}

function isFencedCodeBlockUnclosed(raw: string): boolean {
  const trimmedTrailingNewline = raw.replace(/(?:\r?\n)+$/, "");
  const lines = trimmedTrailingNewline.split(/\r?\n/);
  const opening = lines[0]?.match(/^(?:[ \t]*>[ \t]*)*[ \t]*(`{3,}|~{3,})/);
  if (!opening) return false;
  if (lines.length < 2) return true;
  const fence = opening[1]!;
  const fenceChar = fence[0]!;
  const fenceLen = fence.length;
  const closingLine = lines[lines.length - 1] ?? "";
  const closingPattern = new RegExp(`^(?:[ \\t]*>[ \\t]*)*[ \\t]*\\${fenceChar}{${fenceLen},}[ \\t]*$`);
  return !closingPattern.test(closingLine);
}

function projectionToHast(
  node: MarkdownProjectionNode,
  headingAnchors?: ReadonlyMap<number, string>,
  source?: string,
): Root {
  return { type: "root", children: node.children.flatMap((child) => projectionChildren(child, headingAnchors, source)) };
}

function projectionChildren(
  node: MarkdownProjectionNode,
  headingAnchors?: ReadonlyMap<number, string>,
  source?: string,
): RootContent[] {
  if (node.kind === "text") {
    const value = node.value ?? "";
    return [{ type: "text", value } satisfies Text];
  }
  if (node.kind !== "element" || !node.tagName) return [];
  const anchor = /^h[1-6]$/.test(node.tagName) ? headingAnchors?.get(node.sourceRange.start) : undefined;
  const fenceUnclosed =
    node.tagName === "pre" && source !== undefined
      ? isFencedCodeBlockUnclosed(source.slice(node.sourceRange.start, node.sourceRange.end))
      : false;
  return [{
    type: "element",
    tagName: node.tagName,
    properties: {
      ...(node.properties ?? {}),
      ...(anchor ? { id: anchor, tabIndex: -1 } : {}),
      ...(fenceUnclosed ? { "data-fence-unclosed": "true" } : {}),
    },
    children: node.children.flatMap((child) => projectionChildren(child, headingAnchors, source)),
  } as Element];
}

export interface MarkdownVisibleAnnotation {
  offset: number;
  key: string;
  node: ReactNode;
}

/**
 * 在共享 Markdown 可见文字空间的稳定边界插入零正文注解。链接、按钮和代码中的
 * 范围把注解放到整个交互/代码元素之后，避免嵌套交互控件，同时保留精确范围身份。
 */
export function renderMarkdownVisibleAnnotations(
  tree: ReactNode,
  annotations: readonly MarkdownVisibleAnnotation[],
): ReactNode {
  if (annotations.length === 0) return tree;
  const sorted = [...annotations]
    .filter((annotation) => Number.isSafeInteger(annotation.offset) && annotation.offset > 0)
    .sort((left, right) => left.offset - right.offset || left.key.localeCompare(right.key));
  const consumed = new Set<string>();
  let visibleOffset = 0;

  const annotationsWithin = (start: number, end: number): MarkdownVisibleAnnotation[] => sorted.filter((annotation) =>
    !consumed.has(annotation.key) && annotation.offset > start && annotation.offset <= end,
  );
  const annotationNodes = (items: readonly MarkdownVisibleAnnotation[]): ReactNode[] => items.map((annotation) => {
    consumed.add(annotation.key);
    return cloneElement(
      isValidElement(annotation.node) ? annotation.node : createElement(Fragment, null, annotation.node),
      { key: annotation.key },
    );
  });
  const advance = (node: ReactNode): ReactNode => {
    if (typeof node === "string" || typeof node === "number") {
      visibleOffset += String(node).length;
      return node;
    }
    if (Array.isArray(node)) return node.map(advance);
    if (!isValidElement<{ children?: ReactNode }>(node) || node.props.children === undefined) return node;
    return cloneElement(node, undefined, advance(node.props.children));
  };
  const visit = (node: ReactNode): ReactNode => {
    if (typeof node === "string" || typeof node === "number") {
      const value = String(node);
      const nodeStart = visibleOffset;
      const nodeEnd = nodeStart + value.length;
      visibleOffset = nodeEnd;
      const local = annotationsWithin(nodeStart, nodeEnd);
      if (local.length === 0) return value;
      const pieces: ReactNode[] = [];
      let cursor = 0;
      for (const offset of [...new Set(local.map((annotation) => annotation.offset))]) {
        const next = offset - nodeStart;
        if (next > cursor) pieces.push(value.slice(cursor, next));
        pieces.push(...annotationNodes(local.filter((annotation) => annotation.offset === offset)));
        cursor = next;
      }
      if (cursor < value.length) pieces.push(value.slice(cursor));
      return pieces;
    }
    if (Array.isArray(node)) return node.map(visit);
    if (!isValidElement<{ children?: ReactNode }>(node) || node.props.children === undefined) return node;
    const nodeType = typeof node.type === "string" ? node.type : undefined;
    if (nodeType === "a" || nodeType === "button" || nodeType === "code" || nodeType === "pre") {
      const start = visibleOffset;
      const advanced = cloneElement(node, undefined, advance(node.props.children));
      const trailing = annotationNodes(annotationsWithin(start, visibleOffset));
      return trailing.length ? [advanced, ...trailing] : advanced;
    }
    return cloneElement(node, undefined, visit(node.props.children));
  };

  const rendered = visit(tree);
  const trailing = annotationNodes(sorted.filter((annotation) => !consumed.has(annotation.key) && annotation.offset === visibleOffset));
  return trailing.length ? [rendered, ...trailing] : rendered;
}

/**
 * 在共享投影交给 React 之前，按同一可见文字偏移组合定位 mark 与术语按钮。
 *
 * 旧实现会在 useLayoutEffect 中用 DOM Range 搬动已经由 React 管理的标题、段落和
 * 弱标记节点；高亮到期后 React 按原树恢复时会因父子关系已被改写而崩溃。
 * 这里始终返回 React 自己拥有的节点树，格式节点与零文本引用角标都留在原位；术语在
 * 链接、按钮和代码内继续按既有规则丢弃，避免生成嵌套交互控件。
 */
export function renderMarkdownVisibleHighlights(
  tree: ReactNode,
  highlights: readonly MarkdownVisibleHighlight[],
  terms: readonly MarkdownVisibleTerm[] = [],
  termMarkerMode: "interactive" | "passive" = "interactive",
): ReactNode {
  if (highlights.length === 0 && terms.length === 0) return tree;
  // 先按源码投影的可见范围包裹术语，允许一个入口跨 strong/em 等 inline 节点。
  // 高亮继续逐文本渲染，不搬动 DOM，也不改变复制或选区文字。
  if (terms.length) return renderMarkdownVisibleHighlights(wrapVisibleTerms(tree, terms, termMarkerMode), highlights, [], termMarkerMode);
  const sorted = [...highlights].sort((left, right) => left.start - right.start || left.end - right.end);
  let visibleOffset = 0;
  let markOrdinal = 0;

  const highlightedSlice = (value: string, nodeStart: number, start: number, end: number): ReactNode => {
    const overlaps = sorted.filter((highlight) => highlight.start < nodeStart + end && highlight.end > nodeStart + start);
    if (overlaps.length === 0) return value.slice(start, end);

    const pieces: ReactNode[] = [];
    let localOffset = start;
    for (const highlight of overlaps) {
      const highlightStart = Math.max(highlight.start - nodeStart, localOffset);
      const highlightEnd = Math.min(highlight.end - nodeStart, end);
      if (highlightStart > localOffset) pieces.push(value.slice(localOffset, highlightStart));
      if (highlightEnd > highlightStart) {
        pieces.push(createElement(
          "mark",
          { className: highlight.explanationKey ? "explanation-mark" : "selection-mark",
            "data-selection-mark": highlight.explanationKey ? undefined : "",
            "data-explanation-key": highlight.explanationKey,
            "data-explanation-status": highlight.explanationStatus,
            "data-explanation-tail": highlight.explanationTail ? "true" : undefined,
            title: highlight.explanationKey ? `${highlight.explanationStatus}，点击查看` : undefined,
            tabIndex: highlight.explanationKey ? -1 : undefined,
            key: `selection-mark-${markOrdinal++}` },
          value.slice(highlightStart, highlightEnd),
        ));
      }
      localOffset = Math.max(localOffset, highlightEnd);
    }
    if (localOffset < end) pieces.push(value.slice(localOffset, end));
    return pieces;
  };

  const visit = (node: ReactNode): ReactNode => {
    if (typeof node === "string" || typeof node === "number") {
      const value = String(node);
      const start = visibleOffset;
      visibleOffset += value.length;
      return highlightedSlice(value, start, 0, value.length);
    }
    if (Array.isArray(node)) return node.map(visit);
    if (!isValidElement<{ children?: ReactNode }>(node) || node.props.children === undefined) return node;
    return cloneElement(node, undefined, visit(node.props.children));
  };

  return visit(tree);
}

function wrapVisibleTerms(tree: ReactNode, terms: readonly MarkdownVisibleTerm[], mode: "interactive" | "passive"): ReactNode {
  const length = (node: ReactNode): number => {
    if (typeof node === "string" || typeof node === "number") return String(node).length;
    if (Array.isArray(node)) return node.reduce((sum, child) => sum + length(child), 0);
    return isValidElement<{ children?: ReactNode }>(node) ? length(node.props.children) : 0;
  };
  // 同一 React 子树的切片保留格式，所有偏移仍在同一可见文字空间。
  const slice = (node: ReactNode, start: number, end: number, base: number): ReactNode => {
    const size = length(node);
    if (size === 0) return base >= start && base < end ? node : null;
    if (base >= end || base + size <= start) return null;
    if (base >= start && base + size <= end) return node;
    if (typeof node === "string" || typeof node === "number") return String(node).slice(Math.max(0, start - base), end - base);
    if (Array.isArray(node)) {
      let cursor = base;
      return node.map((child) => { const part = slice(child, start, end, cursor); cursor += length(child); return part; });
    }
    return isValidElement<{ children?: ReactNode }>(node) ? cloneElement(node, undefined, slice(node.props.children, start, end, base)) : node;
  };
  const blockedRanges: Array<{ start: number; end: number }> = [];
  const scan = (node: ReactNode, base: number): void => {
    if (Array.isArray(node)) { let cursor = base; for (const child of node) { scan(child, cursor); cursor += length(child); } return; }
    if (!isValidElement<{ children?: ReactNode }>(node)) return;
    if (typeof node.type === "string" && /^(?:a|button|code|pre)$/.test(node.type)) blockedRanges.push({ start: base, end: base + length(node) });
    scan(node.props.children, base);
  };
  scan(tree, 0);
  const valid = [...terms].sort((a, b) => a.start - b.start || a.end - b.end)
    .filter((term) => !blockedRanges.some((range) => term.start < range.end && term.end > range.start));
  let ordinal = 0;
  const wrap = (term: MarkdownVisibleTerm, children: ReactNode): ReactNode => {
    const markerKind = term.markerKind ?? "concept";
    const statusClass = term.explanationStatus === "pending"
      ? " term-marker--explaining"
      : term.explanationStatus === "completed"
        ? " term-marker--explained"
        : term.explanationStatus === "failed"
          ? " term-marker--explain-failed"
          : "";
    return createElement(mode === "passive" ? "span" : "button", {
      ...(mode === "passive" ? { tabIndex: 0, role: "button" } : { type: "button" }),
      "aria-label": `解释术语 ${term.text}`, "aria-haspopup": "dialog", "aria-expanded": false,
      className: `term-marker term-marker--${markerKind}${term.hasNode ? " term-marker--has-node" : ""}${statusClass}${mode === "passive" ? " term-marker--passive" : ""}`,
      "data-term-marker": "", "data-term-category": term.category, "data-term-kind": markerKind,
      ...(term.hasNode ? { "data-term-has-node": "true" } : {}),
      ...(term.explanationStatus ? { "data-term-explanation-status": term.explanationStatus } : {}),
      "data-term-text": term.text,
      "data-term-block-ordinal": String(term.blockOrdinal), "data-term-start-offset": String(term.sourceStartOffset),
      "data-term-end-offset": String(term.sourceEndOffset), key: `term-marker-${ordinal++}`,
    }, children);
  };
  const visit = (node: ReactNode, base: number, available: readonly MarkdownVisibleTerm[]): ReactNode => {
    if (!available.length) return node;
    const children = Array.isArray(node) ? node : isValidElement<{ children?: ReactNode }>(node) ? node.props.children : undefined;
    if (children !== undefined) {
      const items = Array.isArray(children) ? children.flat(Infinity) : [children];
      let cursor = base;
      const childRanges = items.map((child) => { const start = cursor; cursor += length(child); return { start, end: cursor }; });
      const crossing = available.filter((term) => !childRanges.some((range) => term.start >= range.start && term.end <= range.end));
      if (!crossing.length) {
        const next = items.map((child, index) => visit(child, childRanges[index]!.start,
          available.filter((term) => term.start >= childRanges[index]!.start && term.end <= childRanges[index]!.end)));
        return isValidElement(node) ? cloneElement(node, undefined, next) : next;
      }
    }
    // A crossing range is wrapped inside its common parent, never around block elements.
    if (isValidElement<{ children?: ReactNode }>(node)) return cloneElement(node, undefined, visit(node.props.children, base, available));
    const pieces: ReactNode[] = [];
    let cursor = base;
    for (const term of available) {
      if (term.start < cursor) continue;
      if (term.start > cursor) pieces.push(slice(node, cursor, term.start, base));
      pieces.push(wrap(term, slice(node, term.start, term.end, base)));
      cursor = term.end;
    }
    if (cursor < base + length(node)) pieces.push(slice(node, cursor, base + length(node), base));
    return pieces;
  };
  return visit(tree, 0, valid);
}
