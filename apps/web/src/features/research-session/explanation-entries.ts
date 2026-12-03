import { researchBodyVersionId, type ResearchMessageRecord, type ResearchTermPreviewRecord, type TermMarker } from "@clew/capture-contracts";
import type { MarkdownVisibleHighlight } from "../../components/markdown-projection";
import { markdownSourceHighlightRanges } from "../selection/selection-highlight";
import { termPreviewClientKey, type SelectionExplanationRequest } from "./useTermPreviews";

export interface ExplanationEntry {
  key: string;
  marker: TermMarker;
  status: ResearchTermPreviewRecord["status"] | "requesting";
}

export function explanationStatusLabel(status: ExplanationEntry["status"]): string {
  return status === "completed" ? "解释已完成" : status === "failed" ? "解释生成失败"
    : status === "requesting" ? "正在提交解释" : "解释生成中";
}

export function explanationEntriesForMessage(message: ResearchMessageRecord,
  previews: Record<string, ResearchTermPreviewRecord>, requests: Record<string, SelectionExplanationRequest>, errors: Record<string, string>): ExplanationEntry[] {
  const version = researchBodyVersionId(message.id, message.content);
  const entries = new Map<string, ExplanationEntry>();
  const positionKey = (marker: TermMarker) => {
    const location = marker.location;
    return location?.contentId === message.id && location.bodyVersionId === version
      ? `${location.sourceRange.startOffset}:${location.sourceRange.endOffset}` : undefined;
  };
  for (const [key, request] of Object.entries(requests)) {
    if (request.anchor.messageId !== message.id || previews[key]) continue;
    const position = positionKey(request.marker);
    if (position) entries.set(position, { key, marker: request.marker, status: errors[key] ? "failed" : "requesting" });
  }
  for (const preview of Object.values(previews)) {
    if (preview.messageId !== message.id) continue;
    const position = positionKey(preview.marker);
    if (position) entries.set(position, { key: termPreviewClientKey(message.id, preview.marker), marker: preview.marker, status: preview.status });
  }
  return [...entries.values()].sort((a, b) => a.marker.location!.sourceRange.startOffset - b.marker.location!.sourceRange.startOffset);
}

export function explanationHighlights(
  entries: readonly ExplanationEntry[],
  source: string,
  sourceStart: number,
  skipRanges?: readonly { startOffset: number; endOffset: number }[],
): MarkdownVisibleHighlight[] {
  return entries.flatMap((entry) => {
    const range = entry.marker.location!.sourceRange;
    if (skipRanges?.some((skip) => skip.startOffset === range.startOffset && skip.endOffset === range.endOffset)) {
      return [];
    }
    const relStart = Math.max(0, range.startOffset - sourceStart);
    const relEnd = Math.min(source.length, range.endOffset - sourceStart);
    if (relEnd <= relStart) return [];
    const segments = markdownSourceHighlightRanges(source, relStart, relEnd);
    const containsEnd = range.endOffset <= sourceStart + source.length || source.slice(relEnd).trim().length === 0;
    const status = explanationStatusLabel(entry.status);
    return segments.map((highlight, index) => ({
      ...highlight,
      explanationKey: entry.key,
      explanationStatus: status,
      explanationTail: containsEnd && index === segments.length - 1,
    }));
  });
}
