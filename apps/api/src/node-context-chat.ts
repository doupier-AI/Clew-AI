import {
  COGNITIVE_DOMAIN_TREE,
  deriveImportRuleChapters,
  normalizeBodyContent,
  parsePersonalizationPreferences,
  researchBodyVersionId,
  researchContentIsMarkdown,
  researchContentText,
  resolvePersonalizationDomains,
  resolveResearchNodeKind,
  resolveResearchStableLocation,
  snapshotSelectionSource,
  type CognitiveDomainLevels,
  type PersonalizationEducationLevel,
  type PersonalizationPreferences,
  type ResearchContentSnapshotRecord,
  type ResearchDocumentRecord,
  type ResearchMessageBodyRecord,
  type ResearchNodeKind,
  type ResearchNodeRecord,
  type ResearchSelectionRecord,
} from "@clew/capture-contracts";
import { markdownStableVisibleText, projectMarkdownDocument, projectMarkdownSourceRange } from "@clew/markdown-projection";
import {
  escapePromptUserText,
  renderNormalizedPersonalizationSection,
} from "./direct-chat-prompt.js";
import type { LearningMemoryService } from "./learning-memory.js";
import { referenceReadingContext } from "./node-context-reference.js";
import { DEFAULT_RESEARCH_SESSION_TITLE } from "./session-titling.js";
import type { ClewStore } from "./store.js";

export interface DocumentSelectionLocalContext {
  selectionId: string;
  contentSnapshotId: string;
  originalSnapshotId?: string;
  attachmentId: string;
  blockId: string;
  title: string;
  locationLabel: string;
  section?: string;
  tableHeaders?: string[];
  original?: string;
  selectedText: string;
  paragraph: string;
  readingContext: string;
}

export interface FrozenParentRoundEntry {
  entry: number;
  nodeId: string;
  messageId: string;
  title: string;
  createdAt: string;
  isOriginRound?: boolean;
}

export interface FrozenDocumentSectionEntry {
  index: number;
  title: string;
  startBlockIndex: number;
  endBlockIndex: number;
}

export interface NodePreamblePersonalization {
  educationLevel?: PersonalizationEducationLevel;
  domains?: string[];
  otherBackground?: string;
  domainLevels?: CognitiveDomainLevels;
  style?: "friendly" | "professional";
  detail?: "concise" | "detailed";
}

export interface NodePreambleRecord {
  version: 3;
  nodeId: string;
  nodeKind: ResearchNodeKind;
  frozenAt: string;
  brainCloudDirectory: string[];
  personalization?: NodePreamblePersonalization;
  focusOrigin?: {
    kind: "chat" | "document";
    selectedText: string;
    readingContext: string;
    sourceQuestion?: string;
    document?: {
      title: string;
      locationLabel: string;
      section?: string;
      tableHeaders?: string[];
      original?: string;
      contentSnapshotId: string;
      originalSnapshotId?: string;
    };
  };
  parentRoundsDirectory?: FrozenParentRoundEntry[];
  documentBinding?: {
    contentSnapshotId: string;
    originalSnapshotId?: string;
    title: string;
    sections: FrozenDocumentSectionEntry[];
  };
  divergentHint?: {
    parentNodeLabel: string;
  };
  renderedText: string;
}

export interface ReadParentRoundsResult {
  text: string;
  items: Array<{ entry: number; nodeId: string; messageId: string; title: string }>;
}

export interface ReadDocumentSectionsResult {
  text: string;
  items: Array<{ title: string; sectionTitle: string }>;
}

export type PreviewToolAnchor =
  | { kind: "message"; nodeId: string; messageId: string; selectedText?: string }
  | { kind: "document"; documentId: string; snapshotId: string; selectedText?: string; currentBlockOrdinal?: number };

export interface PreviewPriorMentions {
  readonly rounds?: readonly number[];
  readonly sections?: readonly string[];
}

export interface PreviewToolContext {
  readonly documentDirectoryText?: string;
  readonly parentRoundsDirectoryText?: string;
  readonly priorMentions?: PreviewPriorMentions;
  readParentRounds(requestedEntries: readonly number[], maxChars?: number): ReadParentRoundsResult;
  readDocumentSections(requestedSections: readonly string[], maxChars?: number): ReadDocumentSectionsResult;
}

const MAX_PARENT_ROUNDS_DIRECTORY = 40;
const MAX_SECTION_CHARS = 8_000;
const MAX_PARENT_ROUND_CHARS = 8_000;
const PARENT_ROUND_TRUNCATION_NOTE = "\n…（父链轮次内容过长已截断）";
const SECTION_TRUNCATION_NOTE = "\n…（章节过长已截断）";
const MIN_SHARED_READ_REMAINING_CHARS = PARENT_ROUND_TRUNCATION_NOTE.length + 60;
const MAX_PRIOR_MENTION_COORDINATES = 3;

interface CandidateRound {
  nodeId: string;
  messageId: string;
  title: string;
  createdAt: string;
  isOriginRound: boolean;
  ancestorDepth: number;
  orderInNode: number;
  canonicalId: string;
}

function isEligibleAssistantMessage(msg: ResearchMessageBodyRecord): boolean {
  return msg.role === "assistant"
    && (msg.status === "completed" || msg.status === "stopped")
    && Boolean(msg.content)
    && msg.contextEligible !== false;
}

function buildPriorMentionMatcher(rawSelectedText?: string): ((text: string) => boolean) | undefined {
  const needle = rawSelectedText?.trim() ?? "";
  if (!needle || /^[\p{P}\p{S}\p{N}\s]+$/u.test(needle)) return undefined;
  const hasCjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(needle);
  const minLength = hasCjk ? 2 : 3;
  if ([...needle].length < minLength) return undefined;
  if (hasCjk) {
    const lowerNeedle = needle.toLocaleLowerCase();
    return (text: string) => text.toLocaleLowerCase().includes(lowerNeedle);
  }
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const startBoundary = /^[A-Za-z0-9_]/u.test(needle) ? "(?<![A-Za-z0-9_])" : "";
  const endBoundary = /[A-Za-z0-9_]$/u.test(needle) ? "(?![A-Za-z0-9_])" : "";
  const regex = new RegExp(`${startBoundary}${escaped}${endBoundary}`, "iu");
  return (text: string) => regex.test(text);
}

function renderParentRoundsDirectorySection(
  directory: readonly FrozenParentRoundEntry[],
  heading: string,
  originSuffix: string,
): string {
  const dirLines = directory.map(
    (item) => `- [${item.entry}] ${escapePreambleUserText(item.title)}${item.isOriginRound ? originSuffix : ""}`,
  );
  return `${heading}\n${dirLines.join("\n")}`;
}

function renderDocumentDirectorySection(
  binding: NonNullable<NodePreambleRecord["documentBinding"]>,
): string {
  const tocLines = binding.sections.map((sec) => `- [${sec.index}] ${escapePreambleUserText(sec.title)}`);
  return `【当前关联文档章节目录：${escapePreambleUserText(binding.title)}（需要查阅其他章节时调用 read_document_sections）】\n${tocLines.join("\n")}`;
}

function findDocumentSectionPriorMentions(
  snapshot: ResearchContentSnapshotRecord,
  originalSnapshot: ResearchContentSnapshotRecord | undefined,
  binding: NonNullable<NodePreambleRecord["documentBinding"]>,
  matcher: (text: string) => boolean,
  currentBlockOrdinal?: number,
): string[] | undefined {
  const currentBlockIndex = currentBlockOrdinal !== undefined
    ? snapshot.blocks.findIndex((blk) => blk.ordinal === currentBlockOrdinal)
    : -1;
  const matched: string[] = [];
  for (const sec of binding.sections) {
    if (currentBlockIndex >= 0 && currentBlockIndex >= sec.startBlockIndex && currentBlockIndex <= sec.endBlockIndex) {
      continue;
    }
    const sectionText = researchContentText(snapshot.blocks.slice(sec.startBlockIndex, sec.endBlockIndex + 1));
    const matchedCurrent = Boolean(sectionText) && matcher(sectionText);
    let matchedOriginal = false;
    if (!matchedCurrent && originalSnapshot) {
      const origText = researchContentText(originalSnapshot.blocks.slice(sec.startBlockIndex, sec.endBlockIndex + 1));
      matchedOriginal = Boolean(origText) && matcher(origText);
    }
    if (matchedCurrent || matchedOriginal) {
      matched.push(String(sec.index));
      if (matched.length > MAX_PRIOR_MENTION_COORDINATES) {
        return undefined;
      }
    }
  }
  return matched.length ? matched : undefined;
}

function compareTimestamps(a: string, b: string): number {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
    return ta - tb;
  }
  return a.localeCompare(b);
}

/**
 * Shared local-context extractor for BOTH document popups (`document-reading.ts`)
 * and grown document focus nodes (`node-context-chat.ts`).
 * Preserves `section` (nearest heading), `tableHeaders`, and `original` (when reading a translation).
 */
export function resolveDocumentSelectionLocalContext(
  store: Pick<ClewStore, "getResearchContentSnapshot" | "getResearchDocumentBySession">,
  selection: ResearchSelectionRecord,
  documentOverride?: ResearchDocumentRecord,
): DocumentSelectionLocalContext {
  const anchor = selection.anchor;
  if (anchor.kind !== "snapshot" || selection.status !== "active") {
    throw new Error("node_context_origin_unavailable");
  }
  const snapshot = store.getResearchContentSnapshot(anchor.contentSnapshotId);
  const block = snapshot?.blocks.find((candidate) => candidate.id === anchor.blockId);
  if (!snapshot || snapshot.sessionId !== selection.sessionId || !block) {
    throw new Error("node_context_origin_unavailable");
  }
  const selected = snapshotSelectionSource(snapshot.blocks, anchor);
  if (!selected) throw new Error("node_context_origin_unavailable");

  const location = anchor.location;
  let startOffset = anchor.startOffset;
  let endOffset = anchor.endOffset;
  if (location) {
    if (location.exact !== selection.text || anchor.exact !== selection.text) {
      throw new Error("node_context_origin_unavailable");
    }
    const projection = researchContentIsMarkdown(block) ? projectMarkdownDocument(selected.source) : undefined;
    const resolved = resolveResearchStableLocation(location, {
      contentId: block.id,
      bodyVersionId: snapshot.id,
      source: selected.source,
      ...(projection
        ? {
            visibleText: markdownStableVisibleText(projection),
            projectSourceRange: (range: { startOffset: number; endOffset: number }) => {
              const projected = projectMarkdownSourceRange(projection, { start: range.startOffset, end: range.endOffset });
              return projected ? { startOffset: projected.visibleRange.start, endOffset: projected.visibleRange.end } : undefined;
            },
          }
        : {}),
    });
    if (resolved.kind !== "found") throw new Error("node_context_origin_text_mismatch");
    startOffset = location.sourceRange.startOffset;
    endOffset = location.sourceRange.endOffset;
  } else if (selected.source.slice(startOffset, endOffset) !== selection.text) {
    throw new Error("node_context_origin_text_mismatch");
  }

  const source = block.anchor;
  const locationLabel = source.kind === "pdf"
    ? `第 ${source.pageNumber} 页`
    : source.kind === "docx"
      ? `段落 ${source.paragraphIndex + 1}`
      : source.startLine === source.endLine
        ? `第 ${source.startLine} 行`
        : `第 ${source.startLine}–${source.endLine} 行`;

  const tables = new Set(selected.blocks.map(({ block: item }) => item.tableCell?.tableId).filter(Boolean));
  const tableHeaders = tables.size
    ? snapshot.blocks
        .filter((item, index) => (index < selected.first || index > selected.last)
          && item.tableCell?.header && tables.has(item.tableCell.tableId))
        .map((item) => item.text.trim())
        .filter(Boolean)
    : [];

  const headingBlock = snapshot.blocks
    .slice(0, selected.first)
    .reverse()
    .find((item) => item.structureKind === "heading"
      || ((item.anchor.kind === "markdown" || item.anchor.kind === "docx") && item.anchor.blockType === "heading"));
  const section = headingBlock?.text.trim() || undefined;

  const doc = documentOverride ?? store.getResearchDocumentBySession?.(selection.sessionId);
  const originalSnapshot = doc?.originalSnapshotId && doc.originalSnapshotId !== snapshot.id
    ? store.getResearchContentSnapshot(doc.originalSnapshotId)
    : undefined;
  const originalSource = originalSnapshot ? snapshotSelectionSource(originalSnapshot.blocks, anchor)?.source : undefined;
  const original = originalSource && originalSource.trim() && originalSource !== selected.source
    ? originalSource
    : undefined;

  const blockIndex = snapshot.blocks.findIndex((candidate) => candidate.id === block.id);
  const neighbourhood = snapshot.blocks.slice(Math.max(0, blockIndex - 1), selected.last + 2);
  const neighbourhoodText = neighbourhood.map((candidate) => candidate.text).join("\n\n");
  const beforeLen = neighbourhood
    .slice(0, neighbourhood.findIndex((candidate) => candidate.id === block.id))
    .map((candidate) => `${candidate.text}\n\n`)
    .join("").length;

  let readingContext = neighbourhoodText;
  try {
    readingContext = referenceReadingContext(neighbourhoodText, beforeLen + startOffset, beforeLen + endOffset);
  } catch {
    readingContext = neighbourhoodText || selected.source;
  }

  return {
    selectionId: selection.id,
    contentSnapshotId: snapshot.id,
    ...(originalSnapshot ? { originalSnapshotId: originalSnapshot.id } : {}),
    attachmentId: snapshot.attachmentId,
    blockId: block.id,
    title: snapshot.title,
    locationLabel,
    ...(section ? { section } : {}),
    ...(tableHeaders.length ? { tableHeaders } : {}),
    ...(original ? { original } : {}),
    selectedText: selection.text,
    paragraph: selected.source,
    readingContext,
  };
}

function buildDocumentBinding(
  store: Pick<ClewStore, "getResearchContentSnapshot">,
  contentSnapshotId: string,
  originalSnapshotId?: string,
): NodePreambleRecord["documentBinding"] | undefined {
  const snapshot = store.getResearchContentSnapshot(contentSnapshotId);
  if (!snapshot || !snapshot.blocks.length) return undefined;
  const chapters = deriveImportRuleChapters(snapshot.blocks);
  if (!chapters.length) {
    return {
      contentSnapshotId: snapshot.id,
      ...(originalSnapshotId ? { originalSnapshotId } : {}),
      title: snapshot.title,
      sections: [{ index: 1, title: snapshot.title || "全文", startBlockIndex: 0, endBlockIndex: snapshot.blocks.length - 1 }],
    };
  }
  const blockIndexByOrdinal = new Map<number, number>();
  snapshot.blocks.forEach((blk, idx) => blockIndexByOrdinal.set(blk.ordinal, idx));
  const starts = chapters.map((chapter) => blockIndexByOrdinal.get(chapter.blockOrdinal) ?? 0);
  const sections: FrozenDocumentSectionEntry[] = chapters.map((chapter, idx) => {
    const startBlockIndex = starts[idx]!;
    const nextStart = idx + 1 < starts.length ? starts[idx + 1]! : snapshot.blocks.length;
    const endBlockIndex = Math.max(startBlockIndex, nextStart - 1);
    return { index: idx + 1, title: chapter.title, startBlockIndex, endBlockIndex };
  });
  return {
    contentSnapshotId: snapshot.id,
    ...(originalSnapshotId ? { originalSnapshotId } : {}),
    title: snapshot.title,
    sections,
  };
}

function conciseRoundTitle(userContent: string, assistantContent: string, fallback = "来源回答"): string {
  const source = userContent.trim() || assistantContent.trim() || fallback;
  const firstLine = source.replace(/^#+\s*/gm, "").split(/\r?\n/u).find((line) => line.trim())?.trim() ?? fallback;
  return firstLine.length > 48 ? `${firstLine.slice(0, 47)}…` : firstLine;
}

function escapePreambleUserText(value: string): string {
  return escapePromptUserText(value);
}

function normalizeNodePreamblePersonalization(
  prefs?: PersonalizationPreferences,
): NodePreamblePersonalization | undefined {
  if (!prefs) return undefined;
  const validated = parsePersonalizationPreferences(prefs);
  if (!validated) return undefined;

  const educationLevel = validated.educationLevel ?? undefined;
  const resolvedDomains = resolvePersonalizationDomains(validated);
  const domains = resolvedDomains.length ? resolvedDomains : undefined;
  const otherBackground = validated.otherBackground || undefined;

  const canonicalDomainLevels: CognitiveDomainLevels = {};
  for (const category of COGNITIVE_DOMAIN_TREE) {
    const parentLevel = validated.domainLevels[category.id];
    if (parentLevel) canonicalDomainLevels[category.id] = parentLevel;
    for (const child of category.children) {
      const childLevel = validated.domainLevels[child.id];
      if (childLevel && childLevel !== parentLevel) {
        canonicalDomainLevels[child.id] = childLevel;
      }
    }
  }
  const domainLevels = Object.keys(canonicalDomainLevels).length ? canonicalDomainLevels : undefined;
  const style = validated.style !== "default" ? validated.style : undefined;
  const detail = validated.detail !== "default" ? validated.detail : undefined;

  if (!educationLevel && !domains && !otherBackground && !domainLevels && !style && !detail) {
    return undefined;
  }
  return {
    ...(educationLevel ? { educationLevel } : {}),
    ...(domains ? { domains } : {}),
    ...(otherBackground ? { otherBackground } : {}),
    ...(domainLevels ? { domainLevels } : {}),
    ...(style ? { style } : {}),
    ...(detail ? { detail } : {}),
  };
}

function areNodePreamblePersonalizationsEqual(
  left: NodePreamblePersonalization | undefined,
  right: NodePreamblePersonalization | undefined,
): boolean {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

function renderNodePreamble(record: Omit<NodePreambleRecord, "renderedText">): string {
  const sections: string[] = [];

  const personalizationSection = renderNormalizedPersonalizationSection(record.personalization, { includeDetail: true });
  if (personalizationSection) {
    sections.push(personalizationSection);
  }

  if (record.brainCloudDirectory.length) {
    sections.push(
      `【用户脑云知识主题目录（仅短标题，相关时可用 search_my_knowledge 按需查阅）】\n${record.brainCloudDirectory.map((t) => `- ${t}`).join("\n")}`,
    );
  }

  if (record.focusOrigin) {
    const origin = record.focusOrigin;
    const lines: string[] = [];
    if (origin.kind === "document" && origin.document) {
      const doc = origin.document;
      lines.push(`来源文档：${doc.title}（${doc.locationLabel}）`);
      if (doc.section) lines.push(`所在章节：${doc.section}`);
      if (doc.tableHeaders?.length) lines.push(`表头参考：${doc.tableHeaders.join(" | ")}`);
      lines.push(`用户选中词句：${origin.selectedText}`);
      lines.push(`选中所在局部原文：\n${origin.readingContext}`);
      if (doc.original) lines.push(`对应原文语种片段：\n${doc.original}`);
    } else {
      lines.push(`用户选中词句：${origin.selectedText}`);
      if (origin.sourceQuestion) lines.push(`产生被引用回答的原问题：${origin.sourceQuestion}`);
      lines.push(`引用所在局部原文：\n${origin.readingContext}`);
    }
    lines.push("提示：私有事实与数据请严守上述原文；通用概念与原理请大方结合可靠知识讲透。如需核对父链其他轮次或文档其他章节，可按需调用对应只读工具。");
    sections.push(`【焦点节点起点背景】\n${lines.join("\n")}`);
  }

  if (record.parentRoundsDirectory?.length) {
    sections.push(
      renderParentRoundsDirectorySection(
        record.parentRoundsDirectory,
        "【可按需回查的父链轮次目录（调用 read_parent_rounds 时传入序号）】",
        "（引用所在回答的完整原文）",
      ),
    );
  }

  if (record.documentBinding) {
    sections.push(renderDocumentDirectorySection(record.documentBinding));
  }

  if (record.divergentHint) {
    sections.push(
      `【轻量来源主题提示（仅供发散弱参考，无实质关联时直接忽略并独立回答当前问题）】\n本节点从「${record.divergentHint.parentNodeLabel}」发散新建。`,
    );
  }

  if (!sections.length) return "";
  return `<clew_node_context>\n${sections.join("\n\n")}\n</clew_node_context>`;
}

/**
 * T1 Deterministic Node Preamble & Read-only Tool Context Service.
 * Freezes per-node static preamble once on first question (zero LLM calls, zero per-turn cache busting).
 */
export class NodeContextChatService {
  constructor(
    private readonly store: ClewStore,
    private readonly memory?: LearningMemoryService,
  ) {}

  async shutdown(): Promise<void> {
    // Purely synchronous / deterministic store operations; nothing to drain.
  }

  getNodePreamble(nodeId: string): NodePreambleRecord | undefined {
    const raw = this.store.getSetting(`node_preamble:${nodeId}`);
    if (!raw) return undefined;
    try {
      const parsed = JSON.parse(raw) as NodePreambleRecord;
      return parsed?.version === 3 ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Ensure a node has its frozen preamble (`node_preamble:<nodeId>`).
   * Computed once per node; reused verbatim on subsequent turns to preserve KV Cache prefix.
   * When `allowRefreshPersonalization` is true and the incoming personalization differs from the stored
   * preference block, ONLY the personalization section is rebuilt (all other frozen fields stay intact).
   */
  async ensureNodePreamble(
    nodeId: string,
    personalization?: PersonalizationPreferences,
    options?: { allowRefreshPersonalization?: boolean },
  ): Promise<NodePreambleRecord> {
    const node = this.store.getResearchNode(nodeId);
    if (!node) throw new Error("node_context_node_unavailable");
    const session = this.store.getResearchSession(node.sessionId);
    if (!session || session.trashedAt || session.status !== "active") throw new Error("node_context_node_unavailable");

    const existing = this.getNodePreamble(nodeId);
    if (existing) {
      if (options?.allowRefreshPersonalization) {
        const nextPersonalization = normalizeNodePreamblePersonalization(personalization);
        if (areNodePreamblePersonalizationsEqual(existing.personalization, nextPersonalization)) {
          return existing;
        }
        const { renderedText: _oldRendered, personalization: _oldPrefs, ...rest } = existing;
        const base: Omit<NodePreambleRecord, "renderedText"> = {
          ...rest,
          ...(nextPersonalization ? { personalization: nextPersonalization } : {}),
        };
        const updated: NodePreambleRecord = { ...base, renderedText: renderNodePreamble(base) };
        await this.store.saveSetting(`node_preamble:${nodeId}`, JSON.stringify(updated));
        return updated;
      }
      return existing;
    }

    const nodeKind = resolveResearchNodeKind(node);
    const frozenAt = new Date().toISOString();
    const brainCloudDirectory = this.memory?.clusterDirectory() ?? [];
    const frozenPersonalization = normalizeNodePreamblePersonalization(personalization);

    let focusOrigin: NodePreambleRecord["focusOrigin"];
    let parentRoundsDirectory: FrozenParentRoundEntry[] | undefined;
    let documentBinding: NodePreambleRecord["documentBinding"];
    let divergentHint: NodePreambleRecord["divergentHint"];

    // Resolve session document if this session is a document reading session.
    const sessionDoc = this.store.getResearchDocumentBySession(node.sessionId);
    if (sessionDoc) {
      const activeSnapshotId = sessionDoc.currentSnapshotId ?? sessionDoc.originalSnapshotId;
      if (activeSnapshotId) {
        documentBinding = buildDocumentBinding(
          this.store,
          activeSnapshotId,
          sessionDoc.originalSnapshotId !== activeSnapshotId ? sessionDoc.originalSnapshotId : undefined,
        );
      }
    }

    if (nodeKind === "focus" && node.parentNodeId) {
      const selection = node.originSelectionId ? this.store.getResearchSelection(node.originSelectionId) : undefined;
      if (selection?.anchor.kind === "snapshot") {
        const docLocal = resolveDocumentSelectionLocalContext(this.store, selection, sessionDoc);
        focusOrigin = {
          kind: "document",
          selectedText: docLocal.selectedText,
          readingContext: docLocal.readingContext,
          document: {
            title: docLocal.title,
            locationLabel: docLocal.locationLabel,
            ...(docLocal.section ? { section: docLocal.section } : {}),
            ...(docLocal.tableHeaders ? { tableHeaders: docLocal.tableHeaders } : {}),
            ...(docLocal.original ? { original: docLocal.original } : {}),
            contentSnapshotId: docLocal.contentSnapshotId,
            ...(docLocal.originalSnapshotId ? { originalSnapshotId: docLocal.originalSnapshotId } : {}),
          },
        };
        documentBinding = buildDocumentBinding(this.store, docLocal.contentSnapshotId, docLocal.originalSnapshotId) ?? documentBinding;
      } else if (selection?.anchor.kind === "message") {
        const originMessageId = selection.anchor.messageId;
        const parentMessages = this.store.listResearchMessageBodiesByNode(node.parentNodeId);
        const originIndex = parentMessages.findIndex((m) => m.id === originMessageId);
        const originAssistant = originIndex >= 0 ? parentMessages[originIndex] : undefined;
        const originUser = originIndex > 0
          ? parentMessages.slice(0, originIndex).reverse().find((m) => m.role === "user" && !m.termPreviewId)
          : undefined;
        if (originAssistant && originAssistant.content) {
          const source = normalizeBodyContent(originAssistant.content);
          const location = selection.anchor.location;
          let start = location?.sourceRange.startOffset ?? selection.anchor.startOffset;
          let end = location?.sourceRange.endOffset ?? selection.anchor.endOffset;
          for (const newline of originAssistant.content.matchAll(/\r\n/g)) {
            if (newline.index >= end) break;
            if (newline.index < start) start += 1;
            end += 1;
          }
          let readingContext = originAssistant.content;
          try {
            readingContext = referenceReadingContext(originAssistant.content, start, end);
          } catch {
            // Fallback to normalized slice if source offsets drifted slightly
            try {
              readingContext = referenceReadingContext(source, location?.sourceRange.startOffset ?? 0, location?.sourceRange.endOffset ?? source.length);
            } catch {
              readingContext = selection.text;
            }
          }
          focusOrigin = {
            kind: "chat",
            selectedText: selection.text,
            readingContext,
            ...(originUser?.content ? { sourceQuestion: originUser.content } : {}),
          };
          parentRoundsDirectory = this.collectParentRoundsDirectory(node, originMessageId);
        }
      }
    } else if (nodeKind === "divergent" && node.parentNodeId) {
      // Zero parent full history; only a lightweight 1-line weak topic reference.
      const parent = this.store.getResearchNode(node.parentNodeId);
      const rootSessionTitle = !parent?.parentNodeId && session.title?.trim() && session.title.trim() !== DEFAULT_RESEARCH_SESSION_TITLE
        ? session.title.trim()
        : undefined;
      const parentLabel = parent?.displayName?.trim()
        || rootSessionTitle
        || this.firstOwnUserSnippet(node.parentNodeId)
        || session.title;
      if (parentLabel) {
        divergentHint = { parentNodeLabel: parentLabel };
      }
    } else if (nodeKind === "fork" && node.forkOrigin) {
      // Fork inherits source preamble verbatim; if personalization changed on this turn, refresh only the preference block.
      const sourcePreamble = this.getNodePreamble(node.forkOrigin.sourceNodeId);
      if (sourcePreamble) {
        if (
          options?.allowRefreshPersonalization
          && !areNodePreamblePersonalizationsEqual(sourcePreamble.personalization, frozenPersonalization)
        ) {
          const { renderedText: _oldRendered, personalization: _oldPrefs, ...rest } = sourcePreamble;
          const base: Omit<NodePreambleRecord, "renderedText"> = {
            ...rest,
            nodeId: node.id,
            ...(frozenPersonalization ? { personalization: frozenPersonalization } : {}),
          };
          const refreshed: NodePreambleRecord = { ...base, renderedText: renderNodePreamble(base) };
          await this.store.saveSetting(`node_preamble:${node.id}`, JSON.stringify(refreshed));
          return refreshed;
        }
        const inherited: NodePreambleRecord = { ...sourcePreamble, nodeId: node.id };
        await this.store.saveSetting(`node_preamble:${node.id}`, JSON.stringify(inherited));
        return inherited;
      }
    }

    const base: Omit<NodePreambleRecord, "renderedText"> = {
      version: 3,
      nodeId,
      nodeKind,
      frozenAt,
      brainCloudDirectory,
      ...(frozenPersonalization ? { personalization: frozenPersonalization } : {}),
      ...(focusOrigin ? { focusOrigin } : {}),
      ...(parentRoundsDirectory?.length ? { parentRoundsDirectory } : {}),
      ...(documentBinding ? { documentBinding } : {}),
      ...(divergentHint ? { divergentHint } : {}),
    };
    const record: NodePreambleRecord = {
      ...base,
      renderedText: renderNodePreamble(base),
    };
    await this.store.saveSetting(`node_preamble:${nodeId}`, JSON.stringify(record));
    return record;
  }

  /**
   * Build an in-memory, read-only tool context anchored to a specific research message or document snapshot.
   * Never mutates `settings.node_preamble:<nodeId>` and never touches Brain Cloud (`memory`).
   */
  buildPreviewToolContext(
    anchor: PreviewToolAnchor,
    options?: { maxTotalReadChars?: number },
  ): PreviewToolContext | undefined {
    let remainingTotalChars = options?.maxTotalReadChars !== undefined
      && Number.isFinite(options.maxTotalReadChars)
      && options.maxTotalReadChars > 0
      ? Math.trunc(options.maxTotalReadChars)
      : undefined;

    const withSharedBudget = <T extends { text: string; items: unknown[] }>(
      requestedMaxChars: number,
      defaultMaxChars: number,
      run: (effectiveMaxChars: number) => T,
    ): T => {
      const perCallLimit = Number.isFinite(requestedMaxChars) && requestedMaxChars > 0
        ? Math.trunc(requestedMaxChars)
        : defaultMaxChars;
      if (remainingTotalChars !== undefined && remainingTotalChars < MIN_SHARED_READ_REMAINING_CHARS) {
        return {
          text: "本次弹窗累计读取原文已达字符上限，请基于已读取内容作答。",
          items: [],
        } as unknown as T;
      }
      const effective = remainingTotalChars !== undefined
        ? Math.min(perCallLimit, remainingTotalChars)
        : perCallLimit;
      const result = run(effective);
      if (remainingTotalChars !== undefined && result.items.length > 0) {
        remainingTotalChars = Math.max(0, remainingTotalChars - result.text.length);
      }
      return result;
    };

    const matcher = buildPriorMentionMatcher(anchor.selectedText);

    if (anchor.kind === "document") {
      const doc = this.store.getResearchDocument(anchor.documentId);
      if (!doc) return undefined;
      if (!this.isSessionActive(doc.sessionId)) return undefined;
      const snapshot = this.store.getResearchContentSnapshot(anchor.snapshotId);
      if (!snapshot || snapshot.sessionId !== doc.sessionId || !snapshot.blocks.length) return undefined;
      const rawOrig = doc.originalSnapshotId && doc.originalSnapshotId !== snapshot.id
        ? this.store.getResearchContentSnapshot(doc.originalSnapshotId)
        : undefined;
      const originalSnapshot = rawOrig && rawOrig.sessionId === doc.sessionId ? rawOrig : undefined;
      const documentBinding = buildDocumentBinding(this.store, snapshot.id, originalSnapshot?.id);
      if (!documentBinding) return undefined;

      const sections = matcher
        ? findDocumentSectionPriorMentions(snapshot, originalSnapshot, documentBinding, matcher, anchor.currentBlockOrdinal)
        : undefined;
      const priorMentions: PreviewPriorMentions | undefined = sections ? { sections } : undefined;
      const sessionId = doc.sessionId;

      return {
        documentDirectoryText: renderDocumentDirectorySection(documentBinding),
        ...(priorMentions ? { priorMentions } : {}),
        readParentRounds: () => ({
          text: "当前节点没有可回查的父链原文目录，请直接基于现有内容回答。",
          items: [],
        }),
        readDocumentSections: (requestedSections, maxChars = MAX_SECTION_CHARS) =>
          withSharedBudget(maxChars, MAX_SECTION_CHARS, (budget) =>
            this.readDocumentSectionsFromBinding(sessionId, documentBinding, requestedSections, budget)),
      };
    }

    // anchor.kind === "message"
    const node = this.store.getResearchNode(anchor.nodeId);
    if (!node || !this.isSessionActive(node.sessionId)) return undefined;
    const bodiesByNode = new Map<string, ResearchMessageBodyRecord[]>();
    const ownBodies = this.getCachedNodeBodies(node.id, bodiesByNode);
    const originIndex = ownBodies.findIndex((m) => m.id === anchor.messageId);
    if (originIndex < 0) return undefined;

    const candidates = this.collectNodeAndAncestors(node, anchor.messageId, new Set<string>(), 0, true, bodiesByNode);
    const parentRoundsDirectory = this.finalizeParentRoundsCandidates(candidates);

    const sessionDoc = this.store.getResearchDocumentBySession(node.sessionId);
    let documentBinding: NodePreambleRecord["documentBinding"];
    const existingPreamble = this.getNodePreamble(node.id);
    if (existingPreamble?.documentBinding) {
      const boundSnap = this.store.getResearchContentSnapshot(existingPreamble.documentBinding.contentSnapshotId);
      if (boundSnap && boundSnap.sessionId === node.sessionId) {
        documentBinding = existingPreamble.documentBinding;
      }
    }
    if (!documentBinding) {
      const nodeKind = resolveResearchNodeKind(node);
      if (nodeKind === "focus" && node.originSelectionId) {
        const sel = this.store.getResearchSelection(node.originSelectionId);
        if (sel?.anchor.kind === "snapshot") {
          const snap = this.store.getResearchContentSnapshot(sel.anchor.contentSnapshotId);
          if (snap && snap.sessionId === node.sessionId) {
            const origSnap = sessionDoc?.originalSnapshotId && sessionDoc.originalSnapshotId !== snap.id
              ? this.store.getResearchContentSnapshot(sessionDoc.originalSnapshotId)
              : undefined;
            documentBinding = buildDocumentBinding(
              this.store,
              snap.id,
              origSnap && origSnap.sessionId === node.sessionId ? origSnap.id : undefined,
            );
          }
        }
      }
    }
    if (!documentBinding && sessionDoc) {
      const activeSnapshotId = sessionDoc.currentSnapshotId ?? sessionDoc.originalSnapshotId;
      if (activeSnapshotId) {
        const snap = this.store.getResearchContentSnapshot(activeSnapshotId);
        if (snap && snap.sessionId === node.sessionId) {
          const origSnap = sessionDoc.originalSnapshotId && sessionDoc.originalSnapshotId !== activeSnapshotId
            ? this.store.getResearchContentSnapshot(sessionDoc.originalSnapshotId)
            : undefined;
          documentBinding = buildDocumentBinding(
            this.store,
            activeSnapshotId,
            origSnap && origSnap.sessionId === node.sessionId ? origSnap.id : undefined,
          );
        }
      }
    }

    let matchedRounds: number[] | undefined;
    let matchedSections: string[] | undefined;
    if (matcher) {
      if (parentRoundsDirectory.length) {
        const foundRounds: number[] = [];
        for (const entry of parentRoundsDirectory) {
          if (entry.isOriginRound) continue;
          const nodeBodies = this.getCachedNodeBodies(entry.nodeId, bodiesByNode);
          const idx = nodeBodies.findIndex((m) => m.id === entry.messageId);
          const assistant = idx >= 0 ? nodeBodies[idx] : undefined;
          if (!assistant || !isEligibleAssistantMessage(assistant)) continue;
          const user = idx > 0
            ? nodeBodies.slice(0, idx).reverse().find((m) => m.role === "user" && !m.termPreviewId)
            : undefined;
          if (matcher(assistant.content) || (user?.content ? matcher(user.content) : false)) {
            foundRounds.push(entry.entry);
            if (foundRounds.length > MAX_PRIOR_MENTION_COORDINATES) {
              foundRounds.length = 0;
              break;
            }
          }
        }
        if (foundRounds.length) {
          matchedRounds = foundRounds;
        }
      }
      if (documentBinding) {
        const snap = this.store.getResearchContentSnapshot(documentBinding.contentSnapshotId);
        if (snap && snap.sessionId === node.sessionId) {
          const rawOrig = documentBinding.originalSnapshotId
            ? this.store.getResearchContentSnapshot(documentBinding.originalSnapshotId)
            : undefined;
          const origSnap = rawOrig && rawOrig.sessionId === node.sessionId ? rawOrig : undefined;
          matchedSections = findDocumentSectionPriorMentions(snap, origSnap, documentBinding, matcher);
        }
      }
    }

    const priorMentions: PreviewPriorMentions | undefined = matchedRounds || matchedSections
      ? {
          ...(matchedRounds ? { rounds: matchedRounds } : {}),
          ...(matchedSections ? { sections: matchedSections } : {}),
        }
      : undefined;

    const parentRoundsDirectoryText = parentRoundsDirectory.length
      ? renderParentRoundsDirectorySection(
          parentRoundsDirectory,
          "【可按需回查的同节点前序与祖先轮次目录（调用 read_parent_rounds 时传入序号）】",
          "（当前选中所在回答的完整原文）",
        )
      : undefined;
    const documentDirectoryText = documentBinding
      ? renderDocumentDirectorySection(documentBinding)
      : undefined;
    const sessionId = node.sessionId;

    return {
      ...(documentDirectoryText ? { documentDirectoryText } : {}),
      ...(parentRoundsDirectoryText ? { parentRoundsDirectoryText } : {}),
      ...(priorMentions ? { priorMentions } : {}),
      readParentRounds: (requestedEntries, maxChars = MAX_PARENT_ROUND_CHARS) =>
        withSharedBudget(maxChars, MAX_PARENT_ROUND_CHARS, (budget) =>
          this.readParentRoundsFromDirectory(sessionId, parentRoundsDirectory, requestedEntries, budget)),
      readDocumentSections: (requestedSections, maxChars = MAX_SECTION_CHARS) =>
        withSharedBudget(maxChars, MAX_SECTION_CHARS, (budget) =>
          this.readDocumentSectionsFromBinding(sessionId, documentBinding, requestedSections, budget)),
    };
  }

  /**
   * Read full pure-body Q&A rounds requested by native tool `read_parent_rounds`.
   */
  readParentRounds(
    nodeId: string,
    requestedEntries: readonly number[],
    maxChars: number = MAX_PARENT_ROUND_CHARS,
  ): ReadParentRoundsResult {
    const node = this.store.getResearchNode(nodeId);
    if (!node || !this.isSessionActive(node.sessionId)) {
      return {
        text: "当前会话已不可用，请直接基于现有内容作答。",
        items: [],
      };
    }
    const preamble = this.getNodePreamble(nodeId);
    return this.readParentRoundsFromDirectory(node.sessionId, preamble?.parentRoundsDirectory ?? [], requestedEntries, maxChars);
  }

  /**
   * Read requested document sections for native tool `read_document_sections`.
   */
  readDocumentSections(
    nodeId: string,
    requestedSections: readonly string[],
    maxChars: number = MAX_SECTION_CHARS,
  ): ReadDocumentSectionsResult {
    const node = this.store.getResearchNode(nodeId);
    if (!node || !this.isSessionActive(node.sessionId)) {
      return {
        text: "当前会话已不可用，请直接基于现有内容作答。",
        items: [],
      };
    }
    const preamble = this.getNodePreamble(nodeId);
    return this.readDocumentSectionsFromBinding(node.sessionId, preamble?.documentBinding, requestedSections, maxChars);
  }

  private isSessionActive(sessionId: string): boolean {
    const session = this.store.getResearchSession(sessionId);
    return Boolean(session && !session.trashedAt && session.status === "active");
  }

  private getCachedNodeBodies(
    nodeId: string,
    cache: Map<string, ResearchMessageBodyRecord[]>,
  ): ResearchMessageBodyRecord[] {
    let cached = cache.get(nodeId);
    if (!cached) {
      cached = this.store.listResearchMessageBodiesByNode(nodeId);
      cache.set(nodeId, cached);
    }
    return cached;
  }

  private readParentRoundsFromDirectory(
    sessionId: string,
    directory: readonly FrozenParentRoundEntry[],
    requestedEntries: readonly number[],
    maxChars: number = MAX_PARENT_ROUND_CHARS,
  ): ReadParentRoundsResult {
    if (!this.isSessionActive(sessionId)) {
      return {
        text: "当前会话已不可用，请直接基于现有内容作答。",
        items: [],
      };
    }
    if (!directory.length) {
      return {
        text: "当前节点没有可回查的父链原文目录，请直接基于现有内容回答。",
        items: [],
      };
    }
    const uniqueEntries = [...new Set(requestedEntries.filter((n) => Number.isSafeInteger(n) && n >= 1))];
    const matched = directory.filter((item) => uniqueEntries.includes(item.entry));
    if (!matched.length) {
      return {
        text: `未找到序号为 [${uniqueEntries.join(", ")}] 的父链轮次（有效范围：1–${directory.length}）。请基于已有材料作答。`,
        items: [],
      };
    }

    let remainingChars = Number.isFinite(maxChars) && maxChars > 0 ? Math.trunc(maxChars) : MAX_PARENT_ROUND_CHARS;
    const chunks: string[] = [];
    const items: Array<{ entry: number; nodeId: string; messageId: string; title: string }> = [];
    let truncatedDueToBudget = false;
    for (const entry of matched) {
      if (remainingChars <= 0) {
        truncatedDueToBudget = true;
        break;
      }
      const entryNode = this.store.getResearchNode(entry.nodeId);
      if (!entryNode || entryNode.sessionId !== sessionId) continue;
      const nodeMessages = this.store.listResearchMessageBodiesByNode(entry.nodeId);
      const idx = nodeMessages.findIndex((m) => m.id === entry.messageId);
      const assistant = idx >= 0 ? nodeMessages[idx] : undefined;
      if (!assistant || !isEligibleAssistantMessage(assistant)) continue;
      const user = idx > 0
        ? nodeMessages.slice(0, idx).reverse().find((m) => m.role === "user" && !m.termPreviewId)
        : undefined;
      const rawChunk = [
        `### 父链轮次 [${entry.entry}]：${entry.title}（${entry.createdAt}）`,
        ...(user?.content ? [`用户问题：\n${user.content}`] : []),
        `回答原文：\n${assistant.content}`,
      ].join("\n\n");
      const separatorCost = chunks.length > 0 ? 7 : 0; // "\n\n---\n\n".length
      const budgetForChunk = remainingChars - separatorCost;
      if (chunks.length > 0 && budgetForChunk <= PARENT_ROUND_TRUNCATION_NOTE.length + 60) {
        truncatedDueToBudget = true;
        break;
      }
      let chunkText = rawChunk;
      if (chunkText.length > budgetForChunk) {
        const keep = Math.max(0, budgetForChunk - PARENT_ROUND_TRUNCATION_NOTE.length);
        chunkText = `${rawChunk.slice(0, keep)}${PARENT_ROUND_TRUNCATION_NOTE}`;
        remainingChars = 0;
      } else {
        remainingChars -= separatorCost + chunkText.length;
      }
      items.push({ entry: entry.entry, nodeId: entry.nodeId, messageId: entry.messageId, title: entry.title });
      chunks.push(chunkText);
    }

    if (!chunks.length) {
      return {
        text: "所请求的父链原文已不可用，请基于现有材料诚实作答。",
        items: [],
      };
    }
    const joined = chunks.join("\n\n---\n\n");
    const text = truncatedDueToBudget && !joined.endsWith(PARENT_ROUND_TRUNCATION_NOTE)
      ? `${joined}${PARENT_ROUND_TRUNCATION_NOTE}`
      : joined;
    return { text, items };
  }

  private readDocumentSectionsFromBinding(
    sessionId: string,
    binding: NodePreambleRecord["documentBinding"] | undefined,
    requestedSections: readonly string[],
    maxChars: number = MAX_SECTION_CHARS,
  ): ReadDocumentSectionsResult {
    if (!this.isSessionActive(sessionId)) {
      return {
        text: "当前会话已不可用，请直接基于现有内容作答。",
        items: [],
      };
    }
    if (!binding) {
      return {
        text: "当前节点未关联导入文档，无其他文档章节可读。",
        items: [],
      };
    }
    const snapshot = this.store.getResearchContentSnapshot(binding.contentSnapshotId);
    if (!snapshot || snapshot.sessionId !== sessionId || !snapshot.blocks.length) {
      return {
        text: "关联文档快照当前不可用，请基于现有片段作答。",
        items: [],
      };
    }
    const rawOriginal = binding.originalSnapshotId
      ? this.store.getResearchContentSnapshot(binding.originalSnapshotId)
      : undefined;
    const originalSnapshot = rawOriginal && rawOriginal.sessionId === sessionId ? rawOriginal : undefined;

    const matched: FrozenDocumentSectionEntry[] = [];
    const seenIdx = new Set<number>();
    for (const rawQuery of requestedSections) {
      const q = rawQuery.trim();
      if (!q) continue;
      const numMatch = /^\[?(\d+)\]?$/.exec(q);
      if (numMatch) {
        const index = Number(numMatch[1]);
        const found = binding.sections.find((sec) => sec.index === index);
        if (found && !seenIdx.has(found.index)) {
          seenIdx.add(found.index);
          matched.push(found);
          continue;
        }
      }
      const lower = q.toLocaleLowerCase();
      for (const sec of binding.sections) {
        if (!seenIdx.has(sec.index) && sec.title.toLocaleLowerCase().includes(lower)) {
          seenIdx.add(sec.index);
          matched.push(sec);
        }
      }
    }

    if (!matched.length) {
      const toc = binding.sections.map((s) => `[${s.index}] ${s.title}`).join("；");
      return {
        text: `未找到匹配的文档章节。可用章节目录：${toc}`,
        items: [],
      };
    }

    let remainingChars = Number.isFinite(maxChars) && maxChars > 0 ? Math.trunc(maxChars) : MAX_SECTION_CHARS;
    const chunks: string[] = [];
    const items: Array<{ title: string; sectionTitle: string }> = [];
    for (const sec of matched) {
      if (remainingChars <= 0) break;
      const sliceBlocks = snapshot.blocks.slice(sec.startBlockIndex, sec.endBlockIndex + 1);
      let sectionText = researchContentText(sliceBlocks);
      if (sectionText.length > remainingChars) {
        sectionText = `${sectionText.slice(0, remainingChars)}${SECTION_TRUNCATION_NOTE}`;
      }
      remainingChars -= sectionText.length;

      let origText = "";
      if (originalSnapshot && remainingChars > 400) {
        const origBlocks = originalSnapshot.blocks.slice(sec.startBlockIndex, sec.endBlockIndex + 1);
        const rawOrig = researchContentText(origBlocks);
        if (rawOrig && rawOrig !== sectionText) {
          origText = rawOrig.length > Math.min(2_000, remainingChars)
            ? `${rawOrig.slice(0, Math.min(2_000, remainingChars))}\n…`
            : rawOrig;
          remainingChars -= origText.length;
        }
      }

      items.push({ title: binding.title, sectionTitle: sec.title });
      chunks.push([
        `### 文档章节 [${sec.index}]：${sec.title}`,
        sectionText,
        ...(origText ? [`对应原文语种：\n${origText}`] : []),
      ].join("\n\n"));
    }

    return { text: chunks.join("\n\n---\n\n"), items };
  }

  private collectEligibleRoundsInNode(
    targetNode: ResearchNodeRecord,
    options: {
      bodies: readonly ResearchMessageBodyRecord[];
      maxIndexInclusive: number;
      originMessageId?: string;
      ancestorDepth: number;
    },
  ): CandidateRound[] {
    const result: CandidateRound[] = [];
    const limit = Math.min(options.maxIndexInclusive, options.bodies.length - 1);
    let pendingUser = "";
    for (let i = 0; i <= limit; i += 1) {
      const msg = options.bodies[i]!;
      if (msg.role === "user") {
        pendingUser = msg.termPreviewId ? "" : msg.content;
        continue;
      }
      if (isEligibleAssistantMessage(msg)) {
        const isOriginRound = Boolean(options.originMessageId && msg.id === options.originMessageId);
        result.push({
          nodeId: targetNode.id,
          messageId: msg.id,
          title: conciseRoundTitle(pendingUser, msg.content, targetNode.displayName ?? "来源回答"),
          createdAt: msg.createdAt,
          isOriginRound,
          ancestorDepth: options.ancestorDepth,
          orderInNode: i,
          canonicalId: msg.inheritedFrom?.messageId ?? msg.id,
        });
      }
      pendingUser = "";
    }
    return result;
  }

  private candidatesFromFrozenDirectory(
    entries: readonly FrozenParentRoundEntry[],
    depth: number,
    bodiesByNode: Map<string, ResearchMessageBodyRecord[]>,
  ): CandidateRound[] {
    return entries.map((item, idx) => {
      const bodies = this.getCachedNodeBodies(item.nodeId, bodiesByNode);
      const msg = bodies.find((m) => m.id === item.messageId);
      return {
        nodeId: item.nodeId,
        messageId: item.messageId,
        title: item.title,
        createdAt: item.createdAt,
        isOriginRound: false,
        ancestorDepth: depth,
        orderInNode: idx,
        canonicalId: msg?.inheritedFrom?.messageId ?? item.messageId,
      };
    });
  }

  /**
   * Collects eligible rounds from `targetNode` up to `anchorMessageId`, plus strictly-upper ancestors
   * following the deterministic 4-node-kind isolation rules (root/divergent/fork/focus).
   */
  private collectNodeAndAncestors(
    targetNode: ResearchNodeRecord,
    anchorMessageId: string,
    visited: Set<string>,
    depth: number,
    markOrigin: boolean,
    bodiesByNode: Map<string, ResearchMessageBodyRecord[]>,
  ): CandidateRound[] {
    if (visited.has(targetNode.id)) return [];
    visited.add(targetNode.id);

    const bodies = this.getCachedNodeBodies(targetNode.id, bodiesByNode);
    const originIndex = bodies.findIndex((m) => m.id === anchorMessageId);
    if (originIndex < 0) return [];

    const own = this.collectEligibleRoundsInNode(targetNode, {
      bodies,
      maxIndexInclusive: originIndex,
      originMessageId: markOrigin ? anchorMessageId : undefined,
      ancestorDepth: depth,
    });

    const targetKind = resolveResearchNodeKind(targetNode);
    if (targetKind === "root" || targetKind === "divergent") {
      return own;
    }

    const above = this.collectAncestorsAbove(targetNode, visited, depth + 1, bodiesByNode);
    return [...own, ...above];
  }

  /**
   * Collects strictly-upper ancestor rounds above `node` without scanning `node`'s own messages.
   */
  private collectAncestorsAbove(
    node: ResearchNodeRecord,
    visited: Set<string>,
    depth: number,
    bodiesByNode: Map<string, ResearchMessageBodyRecord[]>,
  ): CandidateRound[] {
    const nodeKind = resolveResearchNodeKind(node);
    if (nodeKind === "root" || nodeKind === "divergent") {
      return [];
    }

    const frozenPreamble = this.getNodePreamble(node.id);
    if (frozenPreamble) {
      return this.candidatesFromFrozenDirectory(frozenPreamble.parentRoundsDirectory ?? [], depth, bodiesByNode);
    }

    if (nodeKind === "fork") {
      const sourceNodeId = node.forkOrigin?.sourceNodeId;
      if (!sourceNodeId || visited.has(sourceNodeId)) return [];
      const sourceNode = this.store.getResearchNode(sourceNodeId);
      if (!sourceNode || sourceNode.sessionId !== node.sessionId) return [];
      visited.add(sourceNode.id);
      // Never scan mother node's live messages; only fetch strictly-upper ancestors above mother node.
      return this.collectAncestorsAbove(sourceNode, visited, depth + 1, bodiesByNode);
    }

    // Unfrozen `focus` node: follow `originSelectionId` deterministically (no cross-layer timestamp cutoff).
    if (!node.parentNodeId) return [];
    const selection = node.originSelectionId ? this.store.getResearchSelection(node.originSelectionId) : undefined;
    if (!selection || selection.anchor.kind !== "message") {
      return [];
    }
    const parentNode = this.store.getResearchNode(node.parentNodeId);
    if (!parentNode || parentNode.sessionId !== node.sessionId) return [];
    return this.collectNodeAndAncestors(parentNode, selection.anchor.messageId, visited, depth, false, bodiesByNode);
  }

  private finalizeParentRoundsCandidates(candidates: readonly CandidateRound[]): FrozenParentRoundEntry[] {
    const deduped: CandidateRound[] = [];
    const seenCanonicalIds = new Set<string>();
    for (const candidate of candidates) {
      if (seenCanonicalIds.has(candidate.canonicalId)) continue;
      seenCanonicalIds.add(candidate.canonicalId);
      deduped.push(candidate);
    }

    const compareChronological = (a: CandidateRound, b: CandidateRound): number =>
      compareTimestamps(a.createdAt, b.createdAt)
      || b.ancestorDepth - a.ancestorDepth
      || a.orderInNode - b.orderInNode;

    deduped.sort(compareChronological);

    let selected = deduped;
    if (deduped.length > MAX_PARENT_ROUNDS_DIRECTORY) {
      const originRounds = deduped.filter((c) => c.isOriginRound);
      const nonOriginRounds = deduped.filter((c) => !c.isOriginRound);
      const recentBudget = Math.max(0, MAX_PARENT_ROUNDS_DIRECTORY - originRounds.length);
      selected = [
        ...originRounds.slice(-MAX_PARENT_ROUNDS_DIRECTORY),
        ...nonOriginRounds.slice(-recentBudget),
      ].sort(compareChronological);
    }

    return selected.map((item, idx) => ({
      entry: idx + 1,
      nodeId: item.nodeId,
      messageId: item.messageId,
      title: item.title,
      createdAt: item.createdAt,
      ...(item.isOriginRound ? { isOriginRound: true } : {}),
    }));
  }

  private collectParentRoundsDirectory(node: ResearchNodeRecord, originMessageId?: string): FrozenParentRoundEntry[] {
    if (!node.parentNodeId || !originMessageId) return [];
    const parentNode = this.store.getResearchNode(node.parentNodeId);
    if (!parentNode || parentNode.sessionId !== node.sessionId) return [];
    const bodiesByNode = new Map<string, ResearchMessageBodyRecord[]>();
    const candidates = this.collectNodeAndAncestors(
      parentNode,
      originMessageId,
      new Set<string>([node.id]),
      0,
      true,
      bodiesByNode,
    );
    return this.finalizeParentRoundsCandidates(candidates);
  }

  private firstOwnUserSnippet(nodeId: string): string | undefined {
    const first = this.store.listResearchMessageBodiesByNode(nodeId)
      .find((m) => m.role === "user" && !m.termPreviewId && !m.isInheritedPrefix && m.content.trim());
    if (!first) return undefined;
    const line = first.content.trim().split(/\r?\n/u)[0]?.trim() ?? "";
    return line.length > 48 ? `${line.slice(0, 47)}…` : line || undefined;
  }
}

export function bodyVersionMatches(messageId: string, content: string, expectedBodyVersionId: string): boolean {
  return researchBodyVersionId(messageId, content) === expectedBodyVersionId;
}
