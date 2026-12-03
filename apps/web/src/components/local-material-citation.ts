import type { LocalMaterialCitation } from "@clew/capture-contracts";
import { stableNodePath } from "../app/paths";

/** A material citation keeps its own identity and never enters the web-source model. */
export type RenderedLocalMaterialCitation = LocalMaterialCitation & {
  renderedStartOffset: number;
  renderedEndOffset: number;
  displayIndex?: number;
};

export type RenderedLocalCitation = RenderedLocalMaterialCitation;

/**
 * The path owns the host node identity; the query opens AttachmentSplitReader on
 * `previewSnapshot` and carries the frozen run identity needed to re-check the
 * sidecar citation before highlighting any source text.
 */
export function localMaterialCitationHref(
  nodeOrSessionId: string,
  citation: RenderedLocalCitation,
): string {
  const params = new URLSearchParams({
    previewSnapshot: citation.contentSnapshotId,
    materialTask: citation.taskId,
    materialAttempt: String(citation.generationAttempt),
    materialCitation: citation.id,
  });
  return `${stableNodePath(nodeOrSessionId)}?${params.toString()}`;
}
