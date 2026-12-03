import {
  deriveMessageBlocks,
  normalizeBodyContent,
  researchBodyVersionId,
  researchBodyVersionIsContentPrefix,
  type ResearchMessageRecord,
  type ResearchTaskRecord,
  type ResearchNodeView,
  type TermDetectionResult,
  type TermMarker,
} from "@clew/capture-contracts";

/**
 * 只把独立抽取 sidecar 中、仍精确指向当前正文的范围交给交互层。
 * 历史词法检测结果没有稳定正文位置，不再作为弱标记展示来源。
 */
export function currentBodyTermMarkers(
  message: ResearchMessageRecord,
  markers: readonly TermMarker[],
  currentBodyVersionId?: string,
): TermMarker[] {
  if (message.role !== "assistant" || message.status === "failed" || !markers.length) return [];
  const expectedVersionId = researchBodyVersionId(message.id, message.content);
  if (message.status === "completed" && currentBodyVersionId && currentBodyVersionId !== expectedVersionId) return [];
  const blocks = deriveMessageBlocks(message.content);

  return markers.filter((marker) => {
    const block = blocks[marker.blockOrdinal];
    const location = marker.location;
    if (!block || !location || location.contentId !== message.id || location.exact !== marker.text) return false;
    const absoluteStart = block.startOffset + marker.startOffset;
    const absoluteEnd = block.startOffset + marker.endOffset;
    if (location.sourceRange.startOffset !== absoluteStart
      || location.sourceRange.endOffset !== absoluteEnd
      || normalizeBodyContent(message.content).slice(absoluteStart, absoluteEnd) !== marker.text) return false;
    if (location.bodyVersionId === expectedVersionId) return true;
    return message.status === "streaming" && researchBodyVersionIsContentPrefix(
      message.id,
      location.bodyVersionId,
      message.content,
      absoluteEnd,
    );
  });
}

/** All feedback belongs to a completed answer's current persisted extraction attempt. */
export function isCurrentTermDetection(
  message: ResearchMessageRecord,
  task: ResearchTaskRecord | undefined,
  detection: TermDetectionResult | undefined,
): boolean {
  return message.role === "assistant" && message.status === "completed"
    && task?.status === "completed" && task.outputMessageId === message.id
    && detection?.policy === "bounded_ai"
    && detection.messageId === message.id
    && detection.bodyVersionId === researchBodyVersionId(message.id, message.content)
    && detection.generationAttempt === (task.generationAttempt ?? 1);
}

export function isTermDetectionPending(message: ResearchMessageRecord, task: ResearchTaskRecord | undefined, detection: TermDetectionResult | undefined): boolean {
  return isCurrentTermDetection(message, task, detection) && detection?.status === "pending";
}

/** Merge only the sidecar; an in-flight retry cannot replace chat messages or another extraction attempt. */
export function mergeTermDetection(view: ResearchNodeView, detection: TermDetectionResult): ResearchNodeView {
  const message = view.messages.find(message => message.id === detection.messageId);
  const task = view.tasks.find(task => task.outputMessageId === detection.messageId);
  const previous = view.termDetections?.[detection.messageId];
  if (!message || !isCurrentTermDetection(message, task, detection)
    || (previous?.extractionAttempt ?? 0) > (detection.extractionAttempt ?? 0)) return view;
  return { ...view, termDetections: { ...view.termDetections, [detection.messageId]: detection } };
}
