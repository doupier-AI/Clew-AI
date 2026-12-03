import { createHash } from "node:crypto";
import { deriveMessageBlocks, normalizeBodyContent, type ResearchTermEntityEntry, type ResearchTextRange, type TermMarker } from "@clew/capture-contracts";
import { markdownStableVisibleText, projectMarkdownDocument, projectMarkdownSourceRange, resolveMarkdownVisibleRange, type MarkdownProjectionNode } from "@clew/markdown-projection";

const NAME_CONNECTORS = /^[\s()（）,，、/／=＝]*$/;

/** Use rendered Markdown structure, including Setext and nested headings, without changing source offsets. */
export function termMarkerHeadingRanges(content: string): ResearchTextRange[] {
  const ranges: ResearchTextRange[] = [];
  const collect = (node: MarkdownProjectionNode): void => {
    if (node.kind === "element" && /^h[1-6]$/.test(node.tagName ?? "")) {
      ranges.push({ startOffset: node.sourceRange.start, endOffset: node.sourceRange.end });
    }
    node.children.forEach(collect);
  };
  collect(projectMarkdownDocument(normalizeBodyContent(content)).root);
  return ranges;
}

/** 身份由抽取及持久目录确认；只合并紧邻名称，保留各个有效位置。 */
export function selectTermEntityMentions(
  content: string,
  markers: readonly TermMarker[],
  entities: readonly ResearchTermEntityEntry[] = [],
  conflictingRanges: readonly ResearchTextRange[] = [],
): TermMarker[] {
  const source = normalizeBodyContent(content);
  const overlapsConflict = (start: number, end: number): boolean => conflictingRanges.some((range) =>
    start < range.endOffset && end > range.startOffset);
  const blocks = deriveMessageBlocks(source);
  const projection = projectMarkdownDocument(source);
  const visibleText = markdownStableVisibleText(projection);
  const nodes: MarkdownProjectionNode[] = [];
  const collect = (node: MarkdownProjectionNode): void => { nodes.push(node); node.children.forEach(collect); };
  collect(projection.root);
  // 表格渲染器插入的排版空白不属于稳定可见文字，容器和名称必须使用同一投影坐标。
  const stableNode = (node: MarkdownProjectionNode): MarkdownProjectionNode => ({ ...node,
    visibleRange: projectMarkdownSourceRange(projection, node.sourceRange)?.visibleRange ?? node.visibleRange,
  });
  const blocked = nodes.filter((node) => node.kind === "element" && /^(?:h[1-6]|a|code|pre|button)$/.test(node.tagName ?? ""));
  const containers = nodes.filter((node) => node.kind === "element" && /^(?:p|li|td|th)$/.test(node.tagName ?? ""))
    .map(stableNode).sort((a, b) => (a.sourceRange.end - a.sourceRange.start) - (b.sourceRange.end - b.sourceRange.start));
  const inline = nodes.filter((node) => node.kind === "element" && /^(?:strong|em|del)$/.test(node.tagName ?? "")).map(stableNode);
  const positions = markers.flatMap((marker) => {
    const block = blocks[marker.blockOrdinal];
    if (!block || block.text.slice(marker.startOffset, marker.endOffset) !== marker.text) return [];
    const start = block.startOffset + marker.startOffset;
    const end = block.startOffset + marker.endOffset;
    if (overlapsConflict(start, end) || blocked.some((node) => start < node.sourceRange.end && end > node.sourceRange.start)) return [];
    const mapped = projectMarkdownSourceRange(projection, { start, end });
    if (!mapped) return [];
    const container = containers.find((node) => start >= node.sourceRange.start && end <= node.sourceRange.end);
    if (!container) return [];
    return [{ marker, start, end, visible: mapped.visibleRange, container }];
  });
  // 模型可只给出一个名称位置。只在该位置紧邻处查找本实体已经确认的别名，绝不全篇匹配身份。
  const explicit = [...positions];
  for (let index = 0; index < positions.length; index += 1) {
    const position = positions[index]!;
    const entity = entities.find((entry) => entry.id === position.marker.entityId);
    if (!entity || position.marker.markerKind === "insight") continue;
    for (const alias of new Set([entity.name, ...entity.aliases])) {
      if (!alias.trim()) continue;
      const before = visibleText.slice(position.container.visibleRange.start, position.visible.start);
      const after = visibleText.slice(position.visible.end, position.container.visibleRange.end);
      const leading = after.match(/^[\s()（）,，、/／=＝]+/)?.[0];
      const trailing = before.match(/[\s()（）,，、/／=＝]+$/)?.[0];
      const ranges = [
        ...(leading && after.slice(leading.length).startsWith(alias)
          && !(/[A-Za-z0-9_]$/.test(alias) && /^[A-Za-z0-9_]/.test(after.slice(leading.length + alias.length)))
          ? [{ start: position.visible.end + leading.length, end: position.visible.end + leading.length + alias.length }] : []),
        ...(trailing && before.slice(0, -trailing.length).endsWith(alias)
          && !(/^[A-Za-z0-9_]/.test(alias) && /[A-Za-z0-9_]$/.test(before.slice(0, -trailing.length - alias.length)))
          ? [{ start: position.visible.start - trailing.length - alias.length, end: position.visible.start - trailing.length }] : []),
      ];
      for (const visible of ranges) {
        const mapped = resolveMarkdownVisibleRange(projection, visible, alias);
        if (!mapped) continue;
        const { start, end } = mapped.sourceRange;
        if (positions.some((entry) => entry.start === start && entry.end === end && entry.marker.entityId === entity.id)
          || overlapsConflict(Math.min(position.start, start), Math.max(position.end, end))
          || explicit.some((entry) => entry.marker.entityId !== entity.id && entry.start < end && entry.end > start)
          || blocked.some((node) => start < node.sourceRange.end && end > node.sourceRange.start)) continue;
        const block = blocks[position.marker.blockOrdinal]!;
        if (start < block.startOffset || end > block.startOffset + block.text.length) continue;
        const text = source.slice(start, end);
        positions.push({ ...position, start, end, visible, marker: { ...position.marker, text,
          startOffset: start - block.startOffset, endOffset: end - block.startOffset,
          ...(position.marker.location ? { location: { ...position.marker.location, exact: text,
            sourceRange: { startOffset: start, endOffset: end } } } : {}),
        } });
      }
    }
  }
  positions.sort((a, b) => a.start - b.start || b.end - a.end);

  const merged: typeof positions = [];
  for (const next of positions) {
    const prior = merged.at(-1);
    const sameIdentity = prior?.marker.entityId && prior.marker.entityId === next.marker.entityId;
    if (prior && sameIdentity && prior.marker.markerKind !== "insight" && prior.container === next.container && prior.marker.blockOrdinal === next.marker.blockOrdinal
      && next.start >= prior.end && NAME_CONNECTORS.test(visibleText.slice(prior.visible.end, next.visible.start))) {
      const combined = { ...prior, end: next.end, visible: { start: prior.visible.start, end: next.visible.end } };
      // 名称后面的配对闭括号也属于同一个交互范围；不吞掉正文中的其他文字。
      const visibleName = visibleText.slice(combined.visible.start, combined.visible.end);
      const stack: string[] = [];
      for (const char of visibleName) {
        if (char === "(" || char === "（") stack.push(char === "(" ? ")" : "）");
        else if (char === stack.at(-1)) stack.pop();
      }
      const tail = source.slice(combined.end, combined.container.sourceRange.end).match(/^[*_~\s]*([)）]+)/);
      if (stack.length && tail) {
        let closing = "";
        for (const char of tail[1]!) {
          if (char !== stack.at(-1)) break;
          stack.pop(); closing += char;
        }
        if (closing) combined.end += tail[0].indexOf(tail[1]!) + closing.length;
      }
      for (const node of inline) {
        if (node.visibleRange.start >= combined.visible.start && node.visibleRange.end <= combined.visible.end) {
          combined.start = Math.min(combined.start, node.sourceRange.start);
          combined.end = Math.max(combined.end, node.sourceRange.end);
        }
      }
      // 括号和 inline 边界补全也可能覆盖冲突；确认整个合并范围后才能替换原入口。
      if (overlapsConflict(combined.start, combined.end)) {
        merged.push({ ...next, visible: { ...next.visible } });
        continue;
      }
      const mapped = projectMarkdownSourceRange(projection, { start: combined.start, end: combined.end });
      if (mapped) combined.visible = mapped.visibleRange;
      const block = blocks[combined.marker.blockOrdinal]!;
      const text = source.slice(combined.start, combined.end);
      combined.marker = { ...combined.marker, text,
        startOffset: combined.start - block.startOffset, endOffset: combined.end - block.startOffset,
        mentionId: `mention:${createHash("sha256").update(`${combined.marker.location?.contentId}:${combined.start}:${combined.end}:${text}`).digest("hex").slice(0, 20)}`,
        ...(combined.marker.location ? { location: { ...combined.marker.location, exact: text,
          sourceRange: { startOffset: combined.start, endOffset: combined.end } } } : {}),
      };
      merged[merged.length - 1] = combined;
    } else if (!prior || next.start >= prior.end) merged.push({ ...next, visible: { ...next.visible } });
  }
  return merged.map(({ marker }) => marker);
}
