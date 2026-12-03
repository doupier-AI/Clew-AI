import type { ResearchSelectionAnchor, ResearchStableLocation } from "@clew/capture-contracts";
import { deriveMessageBlocks, normalizeBodyContent, researchBodyVersionId, RESEARCH_SELECTION_CONTEXT_CHARACTERS } from "@clew/capture-contracts";
import { markdownStableVisibleText, projectMarkdownDocument, projectMarkdownSourceRange, resolveMarkdownVisibleRange, type MarkdownProjectionNode } from "@clew/markdown-projection";

/** 选区捕获需要的 Range 最小子集；可注入真实 Range 或测试替身。 */
export interface RangeLike {
  collapsed: boolean;
  startContainer: Node;
  startOffset: number;
  endContainer: Node;
  endOffset: number;
  toString(): string;
}

/** 捕获容器（data-content-kind）描述的内容上下文。 */
export interface SelectionContentContext {
  kind: "message" | "snapshot";
  messageId?: string;
  /** 正式聊天的当前源码，用于把 DOM 选区确定性映射为版本化来源。 */
  messageSource?: string;
  contentSnapshotId?: string;
  /** 容器内块 id，按 DOM 顺序，与 blockTexts 一一对应。 */
  blockIds: string[];
  /** 各显示块的正文文本，排除复制按钮、来源角标和行号等装饰。 */
  blockTexts: string[];
  /** 显示块的源码与格式，用于映射渲染后的选区；代码可合并多个原始段落。 */
  blockSources?: string[];
  blockFormats?: string[];
  blockSourceStarts?: number[];
}

/** 以块内偏移表达的选区范围；与真实 DOM Selection 解耦，可纯函数单测。 */
export interface BlockSelectionRange {
  startBlockId: string;
  endBlockId: string;
  /** 分别相对起始块和结束块的可见文本偏移。 */
  startOffset: number;
  endOffset: number;
  /** 选区原文（已去首尾空白）。 */
  text: string;
  /** 跨越的块数；大于 1 即跨块。 */
  blockCount: number;
}

export interface CapturedSelection {
  range: BlockSelectionRange;
  /** 同源且可确定性映射到原文时生成完整锚点。 */
  anchor?: ResearchSelectionAnchor;
}

/** 读取捕获容器的内容上下文；标记不完整时返回 undefined。 */
export function readContentContext(container: Element): SelectionContentContext | undefined {
  const kind = container.getAttribute("data-content-kind");
  if (kind !== "message" && kind !== "snapshot") return undefined;
  const messageId = container.getAttribute("data-message-id") ?? undefined;
  const contentSnapshotId = container.getAttribute("data-content-snapshot-id") ?? undefined;
  if (kind === "message" && !messageId) return undefined;
  if (kind === "snapshot" && !contentSnapshotId) return undefined;
  const blocks = Array.from(container.querySelectorAll<HTMLElement>("[data-block-id]")).filter(block => !block.hidden);
  return {
    kind,
    messageId,
    ...(kind === "message" && container.hasAttribute("data-message-source")
      ? { messageSource: container.getAttribute("data-message-source")! } : {}),
    contentSnapshotId,
    blockIds: blocks.map((block) => block.getAttribute("data-block-id") ?? ""),
    ...(blocks.every(block => block.hasAttribute("data-block-source")) ? {
      blockSources: blocks.map(block => block.getAttribute("data-block-source")!),
      blockFormats: blocks.map(block => block.getAttribute("data-block-format") ?? "text"),
    } : {}),
    ...(blocks.every(block => block.hasAttribute("data-block-start")) ? {
      blockSourceStarts: blocks.map(block => Number(block.getAttribute("data-block-start"))),
    } : {}),
    blockTexts: blocks.map((block) => {
      const textElement = block.matches("[data-block-text]") ? block : block.querySelector<HTMLElement>("[data-block-text]");
      return selectableText(textElement ?? block);
    }),
  };
}

/**
 * 把 DOM Range 折算为块内偏移范围。
 * 端点必须落在同一容器的 data-block-text 文本元素内；折叠、纯空白或
 * 落在说明性文本（如阅读页行号标注）上的选区返回 undefined。
 */
export function resolveBlockRange(range: RangeLike, context: SelectionContentContext): BlockSelectionRange | undefined {
  if (range.collapsed) return undefined;
  const start = resolveEndpoint(range.startContainer, range.startOffset);
  const end = resolveEndpoint(range.endContainer, range.endOffset);
  if (!start || !end) return undefined;
  if (start.container !== end.container) return undefined;
  const startIndex = context.blockIds.indexOf(start.blockId);
  const endIndex = context.blockIds.indexOf(end.blockId);
  if (startIndex < 0 || endIndex < 0 || endIndex < startIndex) return undefined;
  const blockCount = endIndex - startIndex + 1;

  if (blockCount === 1) {
    const blockText = context.blockTexts[startIndex] ?? "";
    const rawStart = Math.min(start.offset, blockText.length);
    const rawEnd = Math.min(end.offset, blockText.length);
    if (rawEnd <= rawStart) return undefined;
    const raw = blockText.slice(rawStart, rawEnd);
    const leading = raw.length - raw.trimStart().length;
    const text = raw.trim();
    if (!text) return undefined;
    return {
      startBlockId: start.blockId,
      endBlockId: end.blockId,
      startOffset: rawStart + leading,
      endOffset: rawStart + leading + text.length,
      text,
      blockCount: 1,
    };
  }

  // DOM Range.toString() also includes reading-page captions and citation UI.
  // Only selected body text participates, with explicit paragraph boundaries.
  const pieces = context.blockTexts.slice(startIndex, endIndex + 1).map((text, index) =>
    text.slice(index === 0 ? start.offset : 0, index === blockCount - 1 ? end.offset : undefined));
  let first = 0, last = pieces.length - 1;
  while (first <= last && !pieces[first]!.trim()) first++;
  while (last >= first && !pieces[last]!.trim()) last--;
  if (first > last) return undefined;
  const leading = pieces[first]!.length - pieces[first]!.trimStart().length;
  const trailing = pieces[last]!.length - pieces[last]!.trimEnd().length;
  const text = pieces.slice(first, last + 1).join("\n\n").trim();
  return {
    startBlockId: context.blockIds[startIndex + first]!,
    endBlockId: context.blockIds[startIndex + last]!,
    startOffset: (first === 0 ? start.offset : 0) + leading,
    endOffset: (last === blockCount - 1 ? end.offset : context.blockTexts[startIndex + last]!.length) - trailing,
    text,
    blockCount: last - first + 1,
  };
}

/**
 * 依据块内范围与内容上下文生成捕获结果。
 * 同一来源内生成版本化锚点；跨块保留完整连续范围与真实起止块。
 */
export function captureSelection(blockRange: BlockSelectionRange, context: SelectionContentContext): CapturedSelection {
  const index = context.blockIds.indexOf(blockRange.startBlockId);
  const endIndex = context.blockIds.indexOf(blockRange.endBlockId);
  if (index < 0 || endIndex < index || blockRange.blockCount !== endIndex - index + 1) return { range: blockRange };
  const blockText = context.blockTexts[index] ?? "";
  const endText = context.blockTexts[endIndex] ?? "";
  const renderedExact = context.blockTexts.slice(index, endIndex + 1).map((text, ordinal) =>
    text.slice(ordinal === 0 ? blockRange.startOffset : 0, index + ordinal === endIndex ? blockRange.endOffset : undefined)).join("\n\n");
  if (!renderedExact) return { range: blockRange };
  const prefix = blockText.slice(Math.max(0, blockRange.startOffset - RESEARCH_SELECTION_CONTEXT_CHARACTERS), blockRange.startOffset) || undefined;
  const suffix = endText.slice(blockRange.endOffset, blockRange.endOffset + RESEARCH_SELECTION_CONTEXT_CHARACTERS) || undefined;
  const versioned = context.messageSource !== undefined || context.blockSources !== undefined;
  const location = versioned ? selectionLocation(context, index, endIndex, blockRange) : undefined;
  if ((versioned && !location) || (!versioned && blockRange.blockCount > 1)) return { range: blockRange };
  const sourceBlock = location && context.kind === "message" ? deriveMessageBlocks(context.messageSource!).find(block =>
    block.startOffset <= location.sourceRange.startOffset && block.startOffset + block.text.length > location.sourceRange.startOffset) : undefined;
  if (location && context.kind === "message" && !sourceBlock) return { range: blockRange };
  const exact = location?.exact ?? renderedExact;
  const anchor: ResearchSelectionAnchor =
    context.kind === "message"
      ? {
          kind: "message",
          messageId: context.messageId ?? "",
          blockOrdinal: sourceBlock?.ordinal ?? index,
          startOffset: location ? location.sourceRange.startOffset - sourceBlock!.startOffset : blockRange.startOffset,
          endOffset: location ? location.sourceRange.endOffset - sourceBlock!.startOffset : blockRange.endOffset,
          exact,
          ...(location ? { location } : {}),
          ...(prefix ? { prefix } : {}),
          ...(suffix ? { suffix } : {}),
        }
      : {
          kind: "snapshot",
          contentSnapshotId: context.contentSnapshotId ?? "",
          blockId: blockRange.startBlockId,
          ...(index !== endIndex ? { endBlockId: blockRange.endBlockId } : {}),
          startOffset: location?.sourceRange.startOffset ?? blockRange.startOffset,
          endOffset: location?.sourceRange.endOffset ?? blockRange.endOffset,
          exact,
          ...(location ? { location } : {}),
          ...(prefix ? { prefix } : {}),
          ...(suffix ? { suffix } : {}),
        };
  return { range: exact === blockRange.text ? blockRange : { ...blockRange, text: exact }, anchor };
}

function selectionLocation(context: SelectionContentContext, first: number, last: number, range: BlockSelectionRange): ResearchStableLocation | undefined {
  const message = context.kind === "message";
  const blocks = context.blockSources?.map((text, ordinal) => ({ text, ordinal })) ?? deriveMessageBlocks(context.messageSource!);
  const selectedBlocks = blocks.slice(first, last + 1);
  if (selectedBlocks.length !== range.blockCount) return undefined;
  const parts = selectedBlocks.map((block, index) => {
    const ordinal = first + index;
    const rendered = context.blockTexts[ordinal]!;
    const start = ordinal === first ? range.startOffset : 0;
    const end = ordinal === last ? range.endOffset : rendered.length;
    if (!message && context.blockFormats?.[ordinal] !== "markdown") {
      return rendered === block.text && start >= 0 && end <= rendered.length && start < end
        ? { start, end, containsFormula: false } : undefined;
    }
    return renderedSourceRange(block.text, rendered, start, end, range.blockCount > 1);
  });
  if (parts.some(part => !part)) return undefined;
  const source = message ? normalizeBodyContent(context.messageSource!) : selectedBlocks.map(block => block.text).join("\n\n");
  const messageStarts = message ? context.blockSourceStarts ?? deriveMessageBlocks(source).map(block => block.startOffset) : [];
  if (message && selectedBlocks.some((block, index) => {
    const offset = messageStarts[first + index];
    return offset === undefined || source.slice(offset, offset + block.text.length) !== block.text;
  })) return undefined;
  const firstStart = message ? messageStarts[first]! : 0;
  const lastStart = message ? messageStarts[last]! : selectedBlocks.slice(0, -1).reduce((n, block) => n + block.text.length + 2, 0);
  const sourceRange = { startOffset: firstStart + parts[0]!.start, endOffset: lastStart + parts.at(-1)!.end };
  const markdown = message || context.blockFormats?.[first] === "markdown";
  const visible = markdown ? projectMarkdownSourceRange(projectMarkdownDocument(source), { start: sourceRange.startOffset, end: sourceRange.endOffset }) : undefined;
  if (markdown && !visible) return undefined;
  const containsFormula = parts.some(part => part!.containsFormula);
  const exact = containsFormula || !markdown ? source.slice(sourceRange.startOffset, sourceRange.endOffset) : visible!.exact;
  return { contentId: message ? context.messageId! : context.blockIds[first]!,
    bodyVersionId: message ? researchBodyVersionId(context.messageId!, source) : context.contentSnapshotId!,
    sourceRange, exact,
    ...(!containsFormula && visible ? { visibleRange: { startOffset: visible.visibleRange.start, endOffset: visible.visibleRange.end } } : {}) };
}

/** Map renderer text offsets through the parser tree, including generated table whitespace. */
function renderedSourceRange(source: string, rendered: string, start: number, end: number, wholeBlocks: boolean) {
  const projection = projectMarkdownDocument(source);
  const stableText = markdownStableVisibleText(projection);
  const isStableText = stableText === rendered || stableText.trimEnd() === rendered;
  if (!isStableText && projection.visibleText !== rendered && projection.visibleText.trimEnd() !== rendered) return undefined;
  const textNodes: MarkdownProjectionNode[] = [];
  const formulas: MarkdownProjectionNode[] = [];
  const collect = (node: MarkdownProjectionNode): void => {
    if (node.kind === "text" && !node.generated && node.value) textNodes.push(node);
    const classes = Array.isArray(node.properties?.className) ? node.properties.className : [];
    if (!node.generated && (classes.includes("katex") || classes.includes("katex-display"))) formulas.push(node);
    node.children.forEach(collect);
  };
  collect(projection.root);
  if (wholeBlocks && start === 0 && end === rendered.length) {
    return { start: 0, end: source.length, containsFormula: formulas.length > 0 };
  }
  const mappings = [
    ...textNodes.flatMap((node) => {
      const mapped = projectMarkdownSourceRange(projection, node.sourceRange);
      return mapped && mapped.exact === node.value ? [{ rendered: node.visibleRange, stable: mapped.visibleRange }] : [];
    }),
    ...formulas.flatMap((node) => {
      const mapped = projectMarkdownSourceRange(projection, node.sourceRange);
      return mapped ? [{ rendered: node.visibleRange, stable: mapped.visibleRange }] : [];
    }),
  ].sort((a, b) => a.rendered.start - b.rendered.start || a.rendered.end - b.rendered.end);
  // 表格单元格边缘或三击可能落在生成换行符上；向内夹紧到最近真实文本节点边界，确保单元格内划词可靠映射。
  const first = mappings.find((mapped) => start >= mapped.rendered.start && start < mapped.rendered.end)
    ?? mappings.find((mapped) => mapped.rendered.start >= start && mapped.rendered.start < end);
  const last = [...mappings].reverse().find((mapped) => end > mapped.rendered.start && end <= mapped.rendered.end)
    ?? [...mappings].reverse().find((mapped) => mapped.rendered.end <= end && mapped.rendered.end > start);
  if (!isStableText && ((start !== 0 && !first) || (end !== rendered.length && !last))) return undefined;
  const clampedStart = first ? Math.max(start, first.rendered.start) : start;
  const clampedEnd = last ? Math.min(end, last.rendered.end) : end;
  const visibleRange = isStableText ? { start, end } : {
    start: start === 0 ? 0 : first!.stable.start + clampedStart - first!.rendered.start,
    end: end === rendered.length ? stableText.length : last!.stable.start + clampedEnd - last!.rendered.start,
  };
  if (visibleRange.end <= visibleRange.start) return undefined;
  const selected = resolveMarkdownVisibleRange(projection, visibleRange, stableText.slice(visibleRange.start, visibleRange.end));
  if (!selected) return undefined;
  // A full formula contains hidden MathML/annotation text as well as visible glyphs.
  // Quote its original Markdown span once, using the existing source-exact location contract.
  const containsFormula = formulas.some((node) => node.sourceRange.start >= selected.sourceRange.start
    && node.sourceRange.end <= selected.sourceRange.end);
  return { ...selected.sourceRange, containsFormula };
}

interface ResolvedEndpoint {
  blockId: string;
  offset: number;
  container: Element | null;
}

function resolveEndpoint(node: Node, offset: number): ResolvedEndpoint | undefined {
  const element = node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as Element);
  if (!element || typeof element.closest !== "function") return undefined;
  const textElement = element.closest<HTMLElement>("[data-block-text]");
  if (!textElement) return undefined;
  const block = textElement.closest("[data-block-id]");
  const blockId = (block ?? textElement).getAttribute("data-block-id") ?? "";
  if (!blockId) return undefined;
  const resolved = textOffsetWithin(textElement, node, offset);
  if (resolved === undefined) return undefined;
  return { blockId, offset: resolved, container: textElement.closest("[data-content-kind]") };
}

/**
 * 计算节点偏移相对根元素纯文本的字符偏移。
 * 文本节点直接累加；元素端点按前 offset 个子节点的文本长度折算。
 */
export function textOffsetWithin(root: Node, node: Node, offset: number): number | undefined {
  if (!root.contains(node) && root !== node) return undefined;
  if (node instanceof Element && node.closest("[data-markdown-decoration]")) return undefined;
  if (node.parentElement?.closest("[data-markdown-decoration]")) return undefined;
  let result: number | undefined;
  let consumed = 0;
  const visit = (current: Node): boolean => {
    if (current instanceof Element && current.matches("[data-markdown-decoration]")) return false;
    if (current === node) {
      if (current.nodeType === Node.TEXT_NODE) consumed += Math.min(offset, current.textContent?.length ?? 0);
      else for (let index = 0; index < Math.min(offset, current.childNodes.length); index += 1) consumed += selectableText(current.childNodes.item(index)!).length;
      result = consumed;
      return true;
    }
    if (current.nodeType === Node.TEXT_NODE) {
      consumed += current.textContent?.length ?? 0;
      return false;
    }
    for (const child of [...current.childNodes]) if (visit(child)) return true;
    return false;
  };
  visit(root);
  return result;
}

function selectableText(root: Node): string {
  if (root instanceof Element && root.matches("[data-markdown-decoration]")) return "";
  if (root.nodeType === Node.TEXT_NODE) return root.textContent ?? "";
  let text = "";
  for (const child of [...root.childNodes]) text += selectableText(child);
  return text;
}
