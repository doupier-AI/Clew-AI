import { deriveMessageBlocks, type TermMarker } from "@clew/capture-contracts";
import { projectMarkdownDocument, type MarkdownProjectionNode } from "@clew/markdown-projection";

type MessageBlock = ReturnType<typeof deriveMessageBlocks>[number];
export type MessageRenderChunk = { kind: "block"; block: MessageBlock } | { kind: "fence"; blocks: MessageBlock[]; text: string; startOffset: number };

export function termsForChunk(terms: readonly TermMarker[], chunk: Extract<MessageRenderChunk, { kind: "fence" }>) {
  const blockOrdinals = new Set(chunk.blocks.map((block) => block.ordinal));
  const blockStarts = new Map(chunk.blocks.map((block) => [block.ordinal, block.startOffset]));
  return terms.filter((term) => blockOrdinals.has(term.blockOrdinal)).map((term) => ({
    ...term,
    renderedStartOffset: blockStarts.get(term.blockOrdinal)! + term.startOffset - chunk.startOffset,
    renderedEndOffset: blockStarts.get(term.blockOrdinal)! + term.endOffset - chunk.startOffset,
  }));
}

/** Use the shared parser's code ranges, including unclosed fences and closing lines
 * sharing a paragraph with code. Paragraph identities remain the selection contract. */
export function messageRenderChunks(content: string, blocks: MessageBlock[]): MessageRenderChunk[] {
  const normalized = content.replace(/\r\n?/g, "\n");
  const projection = projectMarkdownDocument(normalized);
  const groups = new Map<number, { end: number; startOffset: number }>();
  const groupSpan = (start: number, end: number) => {
    const covered = blocks.filter((block) => block.startOffset < end
      && block.startOffset + block.text.length > start);
    if (covered.length > 1 || (covered[0] && start < covered[0].startOffset)) {
      const first = covered[0]!;
      const previous = groups.get(first.ordinal);
      groups.set(first.ordinal, {
        end: Math.max(previous?.end ?? 0, covered.at(-1)!.ordinal),
        startOffset: Math.min(previous?.startOffset ?? first.startOffset, start),
      });
    }
  };
  const visit = (node: MarkdownProjectionNode) => {
    if (node.tagName === "pre") {
      groupSpan(node.sourceRange.start, node.sourceRange.end);
    }
    node.children.forEach(visit);
  };
  visit(projection.root);
  for (const diagnostic of projection.diagnostics) {
    if (diagnostic.code === "raw-html-removed") {
      groupSpan(diagnostic.sourceRange.start, diagnostic.sourceRange.end);
    }
  }
  const chunks: MessageRenderChunk[] = [];
  for (let index = 0; index < blocks.length;) {
    const group = groups.get(index);
    let end = group?.end ?? index;
    for (let cursor = index + 1; cursor <= end; cursor++) end = Math.max(end, groups.get(cursor)?.end ?? cursor);
    if (!group && end === index) {
      chunks.push({ kind: "block", block: blocks[index]! });
    } else {
      const grouped = blocks.slice(index, end + 1);
      const startOffset = group?.startOffset ?? grouped[0]!.startOffset;
      const last = grouped.at(-1)!;
      chunks.push({ kind: "fence", blocks: grouped, startOffset, text: normalized.slice(startOffset, last.startOffset + last.text.length) });
    }
    index = end + 1;
  }
  return chunks;
}
