import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import type { ResearchMessageRecord, ResearchTaskRecord, TermDetectionResult } from "@clew/capture-contracts";
import { useServices } from "../../app/services";
import { isCurrentTermDetection } from "./term-marker-view";

/** Mounted per answer version. Transport failures stay local to this optional action. */
export function TermDetectionFeedback({ nodeId, message, task, detection, archived, onDetection }: {
  nodeId: string;
  message: ResearchMessageRecord;
  task?: ResearchTaskRecord;
  detection?: TermDetectionResult;
  archived: boolean;
  onDetection: (detection: TermDetectionResult) => void;
}) {
  const { api } = useServices();
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState<string>();
  const inFlight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  if (!isCurrentTermDetection(message, task, detection)) return null;
  if (detection?.status === "pending" && !archived) {
    return <p className="direct-message__status" role="status">正在识别可探索内容…</p>;
  }
  if (detection?.status !== "failed" || !detection.error) return null;

  const retry = async () => {
    if (inFlight.current || archived || !detection.canRetry || !detection.taskId || !detection.bodyVersionId
      || detection.generationAttempt === undefined || detection.extractionAttempt === undefined) return;
    inFlight.current = true;
    setSubmitting(true);
    setNotice(undefined);
    try {
      const next = await api.retryTermDetection(detection.taskId, { bodyVersionId: detection.bodyVersionId,
        generationAttempt: detection.generationAttempt, extractionAttempt: detection.extractionAttempt });
      if (mounted.current) onDetection(next);
    } catch {
      // The POST may have succeeded even if its response was lost. Read before offering another click.
      let synchronized = false;
      try {
        const view = await api.getResearchNodeView(nodeId);
        const next = view.termDetections?.[message.id];
        if (mounted.current && next) { onDetection(next); synchronized = true; }
      } catch { /* Keep the same attempt token for a later request replay. */ }
      if (mounted.current && !synchronized) setNotice("未能确认识别状态，请稍后重试。");
    } finally {
      inFlight.current = false;
      if (mounted.current) setSubmitting(false);
    }
  };

  return <div className="direct-message__status" role="status">
    <span>{detection.error.message}</span>{" "}
    {detection.error.settingsRequired ? <><Link to="/settings/ai-model">模型设置</Link>{" "}</> : null}
    {!archived && detection.canRetry ? <button type="button" className="direct-message__action" disabled={submitting}
      onClick={() => void retry()}>{submitting ? "正在提交…" : "重新识别"}</button> : null}
    {notice ? <p>{notice}</p> : null}
  </div>;
}
