import type { ResearchSelectionRecord } from "@clew/capture-contracts";

/** Fallback banner shown when an exact selection location could not be restored. */
export function SelectionRestoreFallback({
  selection,
  caption,
}: {
  selection: ResearchSelectionRecord;
  caption?: string;
}) {
  return (
    <div className="restore-fallback" role="status" data-testid="selection-restore-fallback">
      <p className="restore-fallback__title">
        原选区位置未能精确恢复，原文已保留{caption ? `（${caption}）` : ""}。
      </p>
      <blockquote className="restore-fallback__quote">{selection.text}</blockquote>
    </div>
  );
}
