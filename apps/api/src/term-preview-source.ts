import {
  deriveMessageBlocks,
  normalizeBodyContent,
  resolveResearchStableLocation,
  researchTermPreviewMarkerKey,
  type ResearchNodeRecord,
  researchBodyVersionId,
  researchBodyVersionIsContentPrefix,
  type ResearchMessageBodyRecord,
  type ResearchSelectionRecord,
  type ResearchTermPreviewRecord,
  type TermMarker,
} from "@clew/capture-contracts";
import { markdownStableVisibleText, projectMarkdownDocument, projectMarkdownSourceRange, resolveMarkdownVisibleRange } from "@clew/markdown-projection";
import type { DeepResearchStore } from "./store.js";
import { validateTermMarkers } from "./term-detection.js";

/** 按保存的版本与范围解析精确来源，创建事务可传入尚未落库的选区。 */
export function resolveTermPreviewSource(
  store: TermPositionStore,
  preview: ResearchTermPreviewRecord,
  allowAppendOnly = false,
  selection = store.getResearchSelection(preview.selectionId),
): { message: ResearchMessageBodyRecord; marker: TermMarker; selection: ResearchSelectionRecord } | undefined {
  const message = store.getResearchMessageBody(preview.messageId);
  if (!message || !selection || message.role !== "assistant" || message.status === "failed"
    || selection.id !== preview.selectionId
    || message.sessionId !== preview.sessionId || message.nodeId !== preview.nodeId
    || selection.sessionId !== preview.sessionId || (selection.nodeId ?? selection.sessionId) !== preview.nodeId
    || selection.status !== "active" || selection.anchor.kind !== "message") return undefined;
  const { anchor } = selection;
  const marker = preview.marker;
  if (preview.sourceKind === "selection") {
    const resolved = resolveExplanationSelectionSource(store, selection);
    return resolved && researchTermPreviewMarkerKey(message.id, resolved.marker) === preview.markerKey
      ? { ...resolved, selection } : undefined;
  }
  if (anchor.messageId !== message.id || anchor.blockOrdinal !== marker.blockOrdinal) return undefined;
  const sameSourceRange = anchor.startOffset === marker.startOffset && anchor.endOffset === marker.endOffset
    && anchor.exact === marker.text && selection.text === marker.text;
  if (!sameSourceRange) {
    const selectedMarker = resolveSelectionTermMarker(store, selection);
    if (!selectedMarker || researchTermPreviewMarkerKey(message.id, selectedMarker) !== researchTermPreviewMarkerKey(message.id, marker)
      || !validateTermMarkers(message.content, [marker]).length) return undefined;
    return { message, marker, selection };
  }
  // 没有任何版本事实的旧来源无法证明仍属于当前正文；其节点和解释仍独立保留。
  const locations = [marker.location, anchor.location].filter((location) => location !== undefined);
  if (!locations.length) return undefined;
  const bodyVersionId = researchBodyVersionId(message.id, message.content);
  for (const location of locations) {
    if (location.contentId !== message.id
      || (location.bodyVersionId !== bodyVersionId && (!allowAppendOnly || !researchBodyVersionIsContentPrefix(
        message.id, location.bodyVersionId, message.content, location.sourceRange.endOffset,
      )))
      || !validateTermMarkers(normalizeBodyContent(message.content), [{ ...marker, location: { ...location, bodyVersionId } }]).length) return undefined;
  }
  return { message, selection, marker: { ...marker, location: { ...locations[0]!, bodyVersionId } } };
}

type TermPositionStore = Pick<DeepResearchStore,
  "getResearchMessageBody" | "getResearchSelection" | "getResearchTermMarkerTaskByMessage" | "listChildNodes">;

export function sameExplanationPosition(message: ResearchMessageBodyRecord, left: TermMarker, right: TermMarker): boolean {
  if (!left.location || !right.location || left.location.bodyVersionId !== right.location.bodyVersionId
    || left.location.contentId !== message.id || right.location.contentId !== message.id) return false;
  const projection = projectMarkdownDocument(normalizeBodyContent(message.content));
  const project = (marker: TermMarker) => projectMarkdownSourceRange(projection, {
    start: marker.location!.sourceRange.startOffset, end: marker.location!.sourceRange.endOffset,
  });
  const a = project(left), b = project(right);
  return Boolean(a && b && a.exact === b.exact && a.visibleRange.start === b.visibleRange.start && a.visibleRange.end === b.visibleRange.end);
}

/** Validate a user-selected visible range without requiring an extracted marker. */
export function resolveExplanationSelectionSource(store: TermPositionStore, selection: ResearchSelectionRecord): { message: ResearchMessageBodyRecord; marker: TermMarker } | undefined {
  if (selection.status !== "active" || selection.anchor.kind !== "message") return undefined;
  const anchor = selection.anchor;
  const message = store.getResearchMessageBody(anchor.messageId);
  const location = anchor.location;
  if (!message || message.role !== "assistant" || message.status !== "completed" || !location
    || message.sessionId !== selection.sessionId || message.nodeId !== (selection.nodeId ?? selection.sessionId)
    || anchor.exact !== selection.text || location.exact !== selection.text) return undefined;
  const source = normalizeBodyContent(message.content);
  const bodyVersionId = researchBodyVersionId(message.id, source);
  const projection = projectMarkdownDocument(source);
  const project = (start: number, end: number) => projectMarkdownSourceRange(projection, { start, end });
  const resolved = resolveResearchStableLocation(location, {
    contentId: message.id, bodyVersionId, source, visibleText: markdownStableVisibleText(projection),
    projectSourceRange: range => {
      const mapped = project(range.startOffset, range.endOffset);
      return mapped ? { startOffset: mapped.visibleRange.start, endOffset: mapped.visibleRange.end } : undefined;
    },
  });
  if (resolved.kind !== "found") return undefined;
  const mapped = project(location.sourceRange.startOffset, location.sourceRange.endOffset);
  if (!mapped || mapped.exact !== selection.text) return undefined;
  // Both entrances resolve the same visible range back through the same tree,
  // including selections spanning several inline formats.
  const canonical = resolveMarkdownVisibleRange(projection, mapped.visibleRange, selection.text);
  if (!canonical) return undefined;
  const { start, end } = canonical.sourceRange;
  const block = deriveMessageBlocks(source).find(block => block.startOffset <= start && start < block.startOffset + block.text.length);
  if (!block) return undefined;
  return { message, marker: { text: selection.text, category: "concept", blockOrdinal: block.ordinal,
    startOffset: start - block.startOffset, endOffset: end - block.startOffset,
    location: { ...location, bodyVersionId, sourceRange: { startOffset: start, endOffset: end },
      visibleRange: { startOffset: mapped.visibleRange.start, endOffset: mapped.visibleRange.end } } } };
}

/** Only an exact, versioned visible range can join a selection to a saved marker. */
export function resolveSelectionTermMarker(store: TermPositionStore, selection: ResearchSelectionRecord): TermMarker | undefined {
  if (selection.status !== "active" || selection.anchor.kind !== "message") return undefined;
  const { anchor } = selection;
  const location = anchor.location;
  const message = store.getResearchMessageBody(anchor.messageId);
  if (!location || !message || message.role !== "assistant" || message.status === "failed"
    || message.sessionId !== selection.sessionId || message.nodeId !== (selection.nodeId ?? selection.sessionId)
    || anchor.exact !== selection.text || location.exact !== selection.text) return undefined;
  const bodyVersionId = researchBodyVersionId(message.id, message.content);
  const task = store.getResearchTermMarkerTaskByMessage(message.id);
  const block = deriveMessageBlocks(message.content)[anchor.blockOrdinal];
  if (!task || task.bodyVersionId !== bodyVersionId || !block
    || block.startOffset + anchor.startOffset !== location.sourceRange.startOffset
    || block.startOffset + anchor.endOffset !== location.sourceRange.endOffset) return undefined;
  const projection = projectMarkdownDocument(normalizeBodyContent(message.content));
  const resolved = resolveResearchStableLocation(location, {
    contentId: message.id, bodyVersionId, source: normalizeBodyContent(message.content),
    visibleText: markdownStableVisibleText(projection),
    projectSourceRange: (range) => {
      const mapped = projectMarkdownSourceRange(projection, { start: range.startOffset, end: range.endOffset });
      return mapped ? { startOffset: mapped.visibleRange.start, endOffset: mapped.visibleRange.end } : undefined;
    },
  });
  if (resolved.kind !== "found") return undefined;
  const selected = projectMarkdownSourceRange(projection, {
    start: location.sourceRange.startOffset, end: location.sourceRange.endOffset,
  });
  if (!selected) return undefined;
  const matches = validateTermMarkers(message.content, task.markers).filter((marker) => {
    if (marker.blockOrdinal !== anchor.blockOrdinal || marker.location?.bodyVersionId !== bodyVersionId) return false;
    const mapped = projectMarkdownSourceRange(projection, {
      start: marker.location.sourceRange.startOffset, end: marker.location.sourceRange.endOffset,
    });
    return mapped?.visibleRange.start === selected.visibleRange.start
      && mapped.visibleRange.end === selected.visibleRange.end && mapped.exact === selected.exact;
  });
  return matches.length === 1 ? matches[0] : undefined;
}

/** Resolve ownership through saved source positions, including a selection-created empty child. */
export function findTermMarkerChild(store: TermPositionStore, nodeId: string, messageId: string, marker: TermMarker): ResearchNodeRecord | undefined {
  const key = researchTermPreviewMarkerKey(messageId, marker);
  return store.listChildNodes(nodeId).find((child) => {
    const selection = child.originSelectionId ? store.getResearchSelection(child.originSelectionId) : undefined;
    if (!selection || selection.anchor.kind !== "message" || selection.anchor.messageId !== messageId) return false;
    const source = resolveSelectionTermMarker(store, selection) ?? resolveExplanationSelectionSource(store, selection)?.marker;
    const message = store.getResearchMessageBody(messageId);
    return source !== undefined && (researchTermPreviewMarkerKey(messageId, source) === key
      || Boolean(message && sameExplanationPosition(message, source, marker)));
  });
}
