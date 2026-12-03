import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { MessageProcessStep, ResearchMessageRecord, ResearchTaskRecord } from "@clew/capture-contracts";
import { Icon } from "../../components/ui";
import {
  DEFAULT_PROCESS_RENDERER_REGISTRY,
  deriveProcessHeaderModel,
  formatElapsedSeconds,
  isTaskActiveStatus,
  normalizeProcessTimeline,
  PREVIEW_REASONING_MAX_CHARS,
  useStabilizedSecondaryDetail,
  type ProcessIconSpec,
  type ProcessStepRendererRegistry,
  type ProcessTimelineEntry,
} from "./process";

export interface AnswerProcessDisclosureProps {
  message: ResearchMessageRecord;
  task?: ResearchTaskRecord;
  onRead?: () => void;
  onStop?: () => void;
  registry?: ProcessStepRendererRegistry;
}

type DisclosureMode = "preview" | "collapsed" | "expanded";

const EMPTY_STEPS: readonly MessageProcessStep[] = [];
const PREVIEW_TEXT_THROTTLE_MS = 110;
const PREVIEW_BOTTOM_STICK_THRESHOLD_PX = 12;

const SPINNER_DOTS: ReadonlyArray<{ cx: number; cy: number; opacity: number }> = Array.from(
  { length: 10 },
  (_, index) => {
    const angle = -(index / 10) * Math.PI * 2 - Math.PI / 2;
    const radius = 5.4;
    return {
      cx: Number((8 + Math.cos(angle) * radius).toFixed(2)),
      cy: Number((8 + Math.sin(angle) * radius).toFixed(2)),
      opacity: Number((1 - index * 0.085).toFixed(3)),
    };
  },
);

function DottedRingSpinner() {
  return (
    <svg
      className="answer-process__spinner"
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
    >
      {SPINNER_DOTS.map((dot, idx) => (
        <circle key={idx} cx={dot.cx} cy={dot.cy} r="1" opacity={dot.opacity} />
      ))}
    </svg>
  );
}

function ProcessStatusIcon({ spec }: { spec: ProcessIconSpec }) {
  return (
    <span className="answer-process__status-icon" aria-hidden="true">
      {spec.kind === "spinner" ? <DottedRingSpinner /> : <Icon name={spec.name} size={13} />}
    </span>
  );
}

function timelineStructureKey(timeline: readonly ProcessTimelineEntry[]): string {
  return timeline
    .map((entry) => {
      if (entry.kind === "action") {
        return `${entry.id}:${entry.kind}:${entry.status}:${entry.resultSummary ?? ""}:${entry.references.length}:${entry.artifacts.length}`;
      }
      if (entry.kind === "stage") {
        return `${entry.id}:${entry.kind}:${entry.status}:${entry.summary ?? ""}:${entry.items.length}:${entry.references.length}:${entry.artifacts.length}`;
      }
      return `${entry.id}:${entry.kind}:${entry.status}`;
    })
    .join("|");
}

function hasLongStreamingProse(timeline: readonly ProcessTimelineEntry[]): boolean {
  return timeline.some(
    (entry) =>
      entry.status === "running"
      && (entry.kind === "reasoning" || entry.kind === "stage")
      && (entry.text?.length ?? 0) > PREVIEW_REASONING_MAX_CHARS,
  );
}

/**
 * 预览态流式长思考 110ms 节流：
 * - 结构变化（新增步骤、状态切换、工具返回）与短文本零延迟直通；
 * - 仅在运行中长思考（> PREVIEW_REASONING_MAX_CHARS）高频增量时做 110ms 节流，
 *   配合 `ReasoningStepView` 尾部轻量视窗彻底避免 60Hz 布局抖动与卡顿。
 */
function usePreviewTimeline(
  timeline: readonly ProcessTimelineEntry[],
  activePreview: boolean,
): readonly ProcessTimelineEntry[] {
  const [rendered, setRendered] = useState<readonly ProcessTimelineEntry[]>(timeline);
  const lastStructureRef = useRef<string>(timelineStructureKey(timeline));
  const lastCommitAtRef = useRef<number>(Date.now());

  useEffect(() => {
    const nextStructure = timelineStructureKey(timeline);
    const structureChanged = nextStructure !== lastStructureRef.current;

    if (!activePreview || structureChanged || !hasLongStreamingProse(timeline)) {
      lastStructureRef.current = nextStructure;
      lastCommitAtRef.current = Date.now();
      setRendered(timeline);
      return;
    }

    const elapsed = Date.now() - lastCommitAtRef.current;
    if (elapsed >= PREVIEW_TEXT_THROTTLE_MS) {
      lastStructureRef.current = nextStructure;
      lastCommitAtRef.current = Date.now();
      setRendered(timeline);
      return;
    }

    const timerId = window.setTimeout(() => {
      lastStructureRef.current = timelineStructureKey(timeline);
      lastCommitAtRef.current = Date.now();
      setRendered(timeline);
    }, PREVIEW_TEXT_THROTTLE_MS - elapsed);

    return () => {
      window.clearTimeout(timerId);
    };
  }, [timeline, activePreview]);

  return activePreview ? rendered : timeline;
}

function canScrollVertically(el: HTMLElement): boolean {
  return el.scrollHeight > el.clientHeight + 1;
}

export function AnswerProcessDisclosure(props: AnswerProcessDisclosureProps) {
  const attempt = props.task?.generationAttempt ?? 1;
  return <AnswerProcessAttempt key={`${props.message.id}:${attempt}`} {...props} />;
}

function AnswerProcessAttempt({
  message,
  task,
  onRead,
  onStop,
  registry = DEFAULT_PROCESS_RENDERER_REGISTRY,
}: AnswerProcessDisclosureProps) {
  const attempt = task?.generationAttempt ?? 1;
  const steps = message.processSteps ?? EMPTY_STEPS;
  const degradedNotice = message.toolsDegradedNotice?.trim();
  const hasBodyContent = Boolean(message.content.trim());

  const running = isTaskActiveStatus(task?.status);
  const paused = task?.status === "paused";
  const terminal = !running && !paused;

  const timeline = useMemo(() => normalizeProcessTimeline(steps), [steps]);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const header = deriveProcessHeaderModel({
    steps,
    timeline,
    task,
    hasBodyContent,
    nowMs,
  });

  const timerActive = running && header.phase !== "settled";
  useEffect(() => {
    if (!timerActive) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => {
      window.clearInterval(id);
    };
  }, [timerActive]);

  const liveReasoningDetail =
    header.phase === "active" && header.icon.kind === "spinner"
      ? header.secondaryDetail
      : undefined;
  const stabilizedReasoningDetail = useStabilizedSecondaryDetail(liveReasoningDetail, 450);
  const stabilizedSecondary =
    header.phase === "active" && header.icon.kind === "spinner"
      ? stabilizedReasoningDetail
      : header.secondaryDetail;

  const [mode, setMode] = useState<DisclosureMode>(() =>
    timeline.length > 0 && header.phase === "active" ? "preview" : "collapsed",
  );
  const userToggledRef = useRef(false);
  const prevPhaseRef = useRef(header.phase);
  const panelId = useId();

  useEffect(() => {
    if (header.phase === "settled") {
      if (prevPhaseRef.current !== "settled") {
        userToggledRef.current = false;
        setMode("collapsed");
      }
    } else if (header.phase === "active" && timeline.length > 0) {
      if (!userToggledRef.current) {
        setMode("preview");
      }
    }
    prevPhaseRef.current = header.phase;
  }, [header.phase, timeline.length]);

  const previewViewportRef = useRef<HTMLDivElement | null>(null);
  const previewStickToBottomRef = useRef(true);
  const activePreview = mode === "preview" && header.phase === "active";
  const previewTimeline = usePreviewTimeline(timeline, activePreview);

  useEffect(() => {
    if (mode === "preview") {
      previewStickToBottomRef.current = true;
    }
  }, [mode]);

  useLayoutEffect(() => {
    if (mode !== "preview" || !previewStickToBottomRef.current) return;
    const viewport = previewViewportRef.current;
    if (!viewport) return;
    viewport.scrollTop = viewport.scrollHeight;
  }, [mode, previewTimeline]);

  if (!timeline.length) {
    if (terminal) {
      if (!degradedNotice) return null;
      return (
        <div className="answer-process__degraded" role="status" data-testid="tools-degraded-notice">
          {degradedNotice}
        </div>
      );
    }

    const waitingPrimary = hasBodyContent && running ? "生成中" : header.primaryLabel;
    const waitingSecondary = !hasBodyContent ? stabilizedSecondary : undefined;
    const waitingElapsed =
      running && !hasBodyContent && header.elapsedMs !== undefined && header.elapsedMs > 0
        ? formatElapsedSeconds(header.elapsedMs)
        : undefined;
    const waitingIcon: ProcessIconSpec = running ? { kind: "spinner" } : header.icon;

    return (
      <div
        className={`answer-process answer-process--waiting${running ? " answer-process--running" : ""}`}
        role="status"
        data-testid="answer-process-waiting"
        data-process-phase={header.phase}
      >
        <div className="answer-process__bar">
          <span className="answer-process__waiting-label">
            <ProcessStatusIcon spec={waitingIcon} />
            <span className={`answer-process__primary${running ? " answer-process__primary--shimmer" : ""}`}>
              <span key={waitingPrimary} className="answer-process__primary-text">
                {waitingPrimary}
              </span>
            </span>
            {waitingSecondary ? (
              <span key={waitingSecondary} className="answer-process__secondary">
                {waitingSecondary}
              </span>
            ) : null}
            {waitingElapsed ? <span className="answer-process__elapsed">{waitingElapsed}</span> : null}
          </span>
          {running && onStop ? (
            <button
              type="button"
              className="answer-process__stop"
              aria-label="停止生成"
              onClick={onStop}
            >
              停止
            </button>
          ) : null}
        </div>
        {degradedNotice ? (
          <div className="answer-process__degraded" role="status" data-testid="tools-degraded-notice">
            {degradedNotice}
          </div>
        ) : null}
      </div>
    );
  }

  const isExpandedPanel = mode !== "collapsed";
  const showElapsedSlot =
    header.phase !== "settled" && header.elapsedMs !== undefined && header.elapsedMs > 0;
  const liveAriaText =
    header.phase === "settled"
      ? header.collapsedSummary
      : stabilizedSecondary
        ? `${header.primaryLabel} · ${stabilizedSecondary}`
        : header.primaryLabel;
  const toggleAriaLabel = `${isExpandedPanel ? "收起" : "展开"}过程：${liveAriaText}`;

  const handleToggle = () => {
    userToggledRef.current = true;
    if (header.phase === "active") {
      setMode(mode === "collapsed" ? "preview" : "collapsed");
      return;
    }
    const next: DisclosureMode = mode === "expanded" ? "collapsed" : "expanded";
    if (next === "expanded") onRead?.();
    setMode(next);
  };

  const renderedEntries = mode === "preview" ? previewTimeline : timeline;

  return (
    <section
      className={`answer-process answer-process--${header.phase} answer-process--mode-${mode}${running ? " answer-process--running" : ""}`}
      aria-label="思考与工具过程"
      data-testid="answer-process-disclosure"
      data-process-phase={header.phase}
      data-process-mode={mode}
    >
      <div className="answer-process__bar">
        <button
          type="button"
          className="answer-process__toggle"
          aria-expanded={isExpandedPanel}
          aria-controls={panelId}
          aria-label={toggleAriaLabel}
          onClick={handleToggle}
        >
          <ProcessStatusIcon spec={header.icon} />
          <span
            className={`answer-process__primary${header.shimmer ? " answer-process__primary--shimmer" : ""}`}
          >
            <span key={header.primaryLabel} className="answer-process__primary-text">
              {header.primaryLabel}
            </span>
          </span>
          {header.phase !== "settled" && stabilizedSecondary ? (
            <span key={stabilizedSecondary} className="answer-process__secondary">
              {stabilizedSecondary}
            </span>
          ) : null}
          {showElapsedSlot ? (
            <span className="answer-process__elapsed" data-testid="answer-process-elapsed">
              {formatElapsedSeconds(header.elapsedMs!)}
            </span>
          ) : null}
          <span className="answer-process__chevron" aria-hidden="true">
            <Icon name="chevron-down" size={13} />
          </span>
        </button>

        {running && onStop ? (
          <button
            type="button"
            className="answer-process__stop"
            aria-label="停止生成"
            onClick={onStop}
          >
            停止
          </button>
        ) : null}
      </div>

      <div
        id={panelId}
        className={`answer-process__panel${mode === "preview" ? " answer-process__panel--preview" : mode === "expanded" ? " answer-process__panel--expanded" : ""}`}
        hidden={!isExpandedPanel}
      >
        {mode === "preview" ? (
          <div
            ref={previewViewportRef}
            className="answer-process__viewport"
            data-testid="answer-process-preview"
            onScroll={(event) => {
              const el = event.currentTarget;
              const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
              previewStickToBottomRef.current = distFromBottom < PREVIEW_BOTTOM_STICK_THRESHOLD_PX;
            }}
            onWheel={(event) => {
              if (canScrollVertically(event.currentTarget)) {
                event.stopPropagation();
              }
            }}
            onTouchStart={(event) => {
              if (canScrollVertically(event.currentTarget)) {
                event.stopPropagation();
              }
            }}
          >
            <ol className="answer-process__timeline answer-process__timeline--preview">
              {renderedEntries.map((entry) =>
                registry.render({
                  entry,
                  mode: "preview",
                  messageId: message.id,
                  attempt,
                  nowMs,
                }),
              )}
            </ol>
          </div>
        ) : mode === "expanded" ? (
          <ol className="answer-process__timeline answer-process__timeline--expanded">
            {renderedEntries.map((entry) =>
              registry.render({
                entry,
                mode: "expanded",
                messageId: message.id,
                attempt,
                nowMs,
              }),
            )}
          </ol>
        ) : null}
      </div>

      {degradedNotice ? (
        <div className="answer-process__degraded" role="status" data-testid="tools-degraded-notice">
          {degradedNotice}
        </div>
      ) : null}
    </section>
  );
}
