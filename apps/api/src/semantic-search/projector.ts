import { createHash } from "node:crypto";
import type {
  ResearchBodyVersionRecord,
  ResearchCitationRecord,
  ResearchMessageBodyRecord,
  ResearchNodeRecord,
  ResearchSearchField,
  ResearchSearchLocator,
  ResearchSearchUnit,
  ResearchSemanticFragmentRecord,
  ResearchSessionRecord,
  ResearchSliceRecord,
} from "@clew/capture-contracts";
import { hashBodyContent, researchBodyVersionId } from "@clew/capture-contracts";
import { getOrDeriveMessageBodyArtifacts, tryResolveFragmentExcerpt } from "../body-artifacts.js";

// The lightweight BGE model truncates at 512 tokens. A conservative 400-character
// window avoids silently dropping the middle of CJK-heavy source text while overlap
// retains context on each boundary. Locators remain canonical character offsets.
const SEARCH_WINDOW_CHARACTERS = 400;
const SEARCH_WINDOW_OVERLAP = 80;

export interface CurrentSearchSourceReader {
  listResearchSessions(): ResearchSessionRecord[];
  listResearchNodes(sessionId: string): ResearchNodeRecord[];
  listResearchMessageBodies(sessionId: string): ResearchMessageBodyRecord[];
  getBodyVersionForMessage(messageId: string): ResearchBodyVersionRecord | undefined;
  listFragmentsByBodyVersion(bodyVersionId: string): ResearchSemanticFragmentRecord[];
  listSlicesByMessage(messageId: string): ResearchSliceRecord[];
  listResearchCitationsForMessages(messageIds: string[]): ResearchCitationRecord[];
}

export type ProjectedSearchUnit = ResearchSearchUnit & {
  sessionId: string;
  searchText: string;
  checksum: string;
};

/**
 * Projects only current, readable conversation content into deterministic, rebuildable
 * discovery windows. Imported materials, knowledge bases and fusion snapshots have separate
 * authorization/lifecycle contracts and never enter this index implicitly.
 * Historical generations, stopped/partial AI output, fusion nodes and trashed sessions are
 * excluded as well.
 */
export function projectCurrentSearchUnits(reader: CurrentSearchSourceReader): ProjectedSearchUnit[] {
  const units: ProjectedSearchUnit[] = [];
  for (const session of reader.listResearchSessions()) {
    if (session.trashedAt) continue;
    const nodes = reader.listResearchNodes(session.id).filter((node) => !node.isFusionNode);
    const messages = reader.listResearchMessageBodies(session.id);
    const messagesByNode = groupMessagesByNode(messages, session.id);
    for (const node of nodes) {
      const nodeMessages = messagesByNode.get(node.id) ?? [];
      const label = nodeLabel(node, session, nodeMessages);
      if (label) units.push(projectUnit(node.id, session.id, "node-title", { kind: "node-title", nodeId: node.id }, label));

      for (const message of nodeMessages) {
        if (message.role !== "user" || message.termPreviewId || message.status !== "completed" || message.isInheritedPrefix || !message.content.trim()) continue;
        for (const window of textWindows(message.content)) {
          const bodyVersionId = researchBodyVersionId(message.id, message.content);
          units.push(projectUnit(node.id, session.id, "user-question", {
            kind: "message-text-range",
            nodeId: node.id,
            messageId: message.id,
            contentHash: hashBodyContent(message.content),
            startOffset: window.startOffset,
            endOffset: window.endOffset,
            location: {
              contentId: message.id,
              bodyVersionId,
              sourceRange: { startOffset: window.startOffset, endOffset: window.endOffset },
              exact: window.text,
            },
          }, window.text));
        }
      }
      projectCompletedAssistantBodies(reader, node, session.id, nodeMessages, units);
    }
  }
  return units.sort((left, right) => left.id.localeCompare(right.id));
}

function projectCompletedAssistantBodies(
  reader: CurrentSearchSourceReader,
  node: ResearchNodeRecord,
  sessionId: string,
  messages: readonly ResearchMessageBodyRecord[],
  units: ProjectedSearchUnit[],
): void {
  for (const message of messages) {
    if (message.role !== "assistant" || message.status !== "completed" || message.isInheritedPrefix || !message.content.trim()) continue;
    const artifacts = getOrDeriveMessageBodyArtifacts(reader, {
      nodeId: node.id,
      message,
      slices: reader.listSlicesByMessage(message.id),
      citations: reader.listResearchCitationsForMessages([message.id]),
    });
    for (const fragment of artifacts.fragments) {
      const excerpt = tryResolveFragmentExcerpt(artifacts.version, fragment);
      if (!excerpt?.trim()) continue;
      for (const window of textWindows(excerpt, fragment.startOffset)) {
        units.push(projectUnit(node.id, sessionId, "ai-body", {
          kind: "message-semantic-range",
          nodeId: node.id,
          messageId: message.id,
          bodyVersionId: artifacts.version.id,
          fragmentId: fragment.id,
          startOffset: window.startOffset,
          endOffset: window.endOffset,
          location: {
            contentId: message.id,
            bodyVersionId: artifacts.version.id,
            sourceRange: { startOffset: window.startOffset, endOffset: window.endOffset },
            exact: window.text,
          },
        }, window.text));
      }
    }
  }
}

function groupMessagesByNode(messages: readonly ResearchMessageBodyRecord[], rootNodeId: string): Map<string, ResearchMessageBodyRecord[]> {
  const grouped = new Map<string, ResearchMessageBodyRecord[]>();
  for (const message of messages) {
    const nodeId = message.nodeId ?? message.branchId ?? rootNodeId;
    const values = grouped.get(nodeId) ?? [];
    values.push(message);
    grouped.set(nodeId, values);
  }
  return grouped;
}

function nodeLabel(node: ResearchNodeRecord, session: ResearchSessionRecord, messages: readonly ResearchMessageBodyRecord[]): string {
  if (node.id === session.id) return session.title.trim();
  if (node.displayName?.trim()) return node.displayName.trim();
  const firstQuestion = messages.find((message) => message.role === "user" && !message.termPreviewId && !message.isInheritedPrefix && message.content.trim())?.content.trim();
  if (firstQuestion) return firstQuestion.slice(0, 120);
  if (node.forkOrigin) return "未命名分支";
  return "子节点";
}

function projectUnit(
  nodeId: string,
  sessionId: string,
  field: ResearchSearchField,
  locator: ResearchSearchLocator,
  searchText: string,
): ProjectedSearchUnit {
  const locatorKey = JSON.stringify(locator);
  const locatorHash = createHash("sha256").update(`${field}\0${locatorKey}`).digest("hex").slice(0, 24);
  const checksum = createHash("sha256").update(searchText).digest("hex");
  return {
    id: `search-unit:${field}:${locatorHash}`,
    nodeId,
    sessionId,
    field,
    locator,
    searchText,
    checksum,
  } as ProjectedSearchUnit;
}

function textWindows(text: string, baseOffset = 0): Array<{ text: string; startOffset: number; endOffset: number }> {
  const windows: Array<{ text: string; startOffset: number; endOffset: number }> = [];
  if (!text.trim()) return windows;
  let start = 0;
  while (start < text.length) {
    const end = Math.min(text.length, start + SEARCH_WINDOW_CHARACTERS);
    const value = text.slice(start, end);
    if (value.trim()) windows.push({ text: value, startOffset: baseOffset + start, endOffset: baseOffset + end });
    if (end === text.length) break;
    start = end - SEARCH_WINDOW_OVERLAP;
  }
  return windows;
}
