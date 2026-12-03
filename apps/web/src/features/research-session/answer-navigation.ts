import { researchBodyVersionId, type ResearchMessageRecord } from "@clew/capture-contracts";
import { projectMarkdownDocument, type MarkdownProjectionNode } from "@clew/markdown-projection";
import { markdownSlug } from "../../components/MarkdownContent";
import { deriveMessageBlocks } from "@clew/capture-contracts";
import { messageRenderChunks } from "./message-render-chunks";
import type { TurnRailItem } from "./TurnRailNav";

export function answerTurnItems(messages: readonly ResearchMessageRecord[], startTurnNumber = 1): TurnRailItem[] {
  const items: TurnRailItem[] = [];
  let question: ResearchMessageRecord | undefined;
  for (const message of messages) {
    if (message.role === "user") { question = message; continue; }
    if (message.role !== "assistant") continue;
    const turnNumber = startTurnNumber + items.length;
    items.push({
      anchorMessageId: question?.id ?? message.id,
      messageId: message.id,
      excerpt: question?.content.trim() ? question.content : message.content,
      ...(startTurnNumber > 1 ? { turnNumber } : {}),
    });
    question = undefined;
  }
  return items;
}

export interface AnswerNavigationItem {
  /** React identity stays stable while the versioned navigation target changes. */
  key: string;
  id: string;
  title: string;
  level: number;
  sourceStart: number;
}

export function answerBlockNavigationId(versionId: string, ordinal: number): string { return `answer-block-${versionId}-${ordinal}`; }

/** Parse exactly the same chunks as the selectable body, including grouped code fences. */
export function answerHeadingNavigation(message: Pick<ResearchMessageRecord, "id" | "content">) {
  const versionId = researchBodyVersionId(message.id, message.content);
  const items: AnswerNavigationItem[] = [];
  const anchors = new Map<number, Map<number, string>>();
  const links = new Map<string, string>();
  for (const chunk of messageRenderChunks(message.content, deriveMessageBlocks(message.content))) {
    const text = chunk.kind === "block" ? chunk.block.text : chunk.text;
    const start = chunk.kind === "block" ? chunk.block.startOffset : chunk.startOffset;
    const projection = projectMarkdownDocument(text);
    const local = new Map<number, string>();
    const visit = (node: MarkdownProjectionNode) => {
      if (node.tagName && /^h[1-6]$/.test(node.tagName)) {
        const title = projection.visibleText.slice(node.visibleRange.start, node.visibleRange.end).trim();
        const id = `answer-heading-${versionId}-${start + node.sourceRange.start}`;
        if (title) {
          items.push({ key: `heading-${message.id}-${start + node.sourceRange.start}`, id, title, level: Number(node.tagName[1]), sourceStart: start + node.sourceRange.start });
          local.set(node.sourceRange.start, id);
          const slug = markdownSlug(title);
          if (!links.has(slug)) links.set(slug, id);
        }
      }
      node.children.forEach(visit);
    };
    visit(projection.root);
    anchors.set(start, local);
  }
  return { versionId, items, links, anchorsFor: (start: number) => anchors.get(start) };
}
