import { projectMarkdownDocument } from "@clew/markdown-projection";

/** Whole Markdown blocks, including fences/tables, plus immediate neighbours. */
export function referenceReadingContext(source: string, start: number, end: number): string {
  const blocks = projectMarkdownDocument(source).blocks;
  const touched = blocks.filter(block => block.sourceRange.start < end && block.sourceRange.end > start);
  if (!touched.length) throw new Error("node_context_origin_text_mismatch");
  const first = Math.max(0, touched[0]!.ordinal - 1);
  const last = Math.min(blocks.length - 1, touched.at(-1)!.ordinal + 1);
  return source.slice(blocks[first]!.sourceRange.start, blocks[last]!.sourceRange.end);
}
