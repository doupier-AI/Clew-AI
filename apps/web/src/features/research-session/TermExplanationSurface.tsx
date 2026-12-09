import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import type { ResearchTermPreviewInput, ResearchTermPreviewRecord, TermMarker } from "@clew/capture-contracts";
import { webSearchCitationProjection } from "./native-web-citations";
import { Icon } from "../../components/ui";
import { MarkdownContent } from "../../components/MarkdownContent";
import { computeAnchoredOverlayPosition, type AnchoredOverlayPosition } from "../../utils/anchored-overlay-position";
import { termPreviewClientKey } from "./useTermPreviews";
import { useFeatureGuides } from "../guides";
import type { SelectionRect } from "../selection/useSelection";
import type { ExplanationEntry } from "./explanation-entries";

export interface SelectedExplanation {
  marker: TermMarker;
  rect: SelectionRect;
}

interface ExplanationView
  extends Partial<
    Pick<
      ResearchTermPreviewRecord,
      "id" | "updatedAt" | "webSearch" | "searchStatus" | "activeToolLabel" | "mode" | "reasoning" | "expanding" | "expansionError" | "error"
    >
  > {
  status: "queued" | "running" | "completed" | "failed";
  content: string;
  retryable: boolean;
  conceptNodeId?: string;
}
interface TermExplanationSurfaceProps<T extends ExplanationView> {
  children: ReactNode;
  contentId: string;
  terms: readonly TermMarker[];
  explanations?: readonly ExplanationEntry[];
  previews: Record<string, T>;
  requestErrors?: Record<string, string>;
  /** 只读态（如已归档文档）禁止点击未解释弱标记发起新解释请求，但仍允许查看已有解释。 */
  readOnly?: boolean;
  onStart?: (contentId: string, marker: TermMarker) => void;
  selectedExplanation?: SelectedExplanation;
  onDismissSelection?: () => void;
  onRetrySelection?: (marker: TermMarker) => void;
  onRetry?: (preview: T) => void;
  /** 单向「深度展开」：将未生长子节点的紧凑解释升级为完整详讲。 */
  onExpand?: (preview: T) => void;
  /** 预留透传给内部 MarkdownContent 的流式状态（复用于流式解释弹窗的 Mermaid 围栏防闪错）。 */
  isStreaming?: boolean;
  /** 将已完成的解释显式保存为子节点。 */
  onGrow?: (preview: T, mention?: ResearchTermPreviewInput) => Promise<boolean>;
  /** 研究页的标记生长入口也仅由浮窗内的显式操作调用。 */
  onGrowMarker?: (contentId: string, marker: TermMarker) => Promise<boolean>;
}

interface ActiveTerm {
  anchor: HTMLElement;
  marker: TermMarker;
  selectionRect?: SelectionRect;
  explanationKey?: string;
}

interface MarkerPointerGesture {
  anchor: HTMLElement;
  pointerId: number;
  startX: number;
  startY: number;
  moved: boolean;
  tabIndex: string | null;
}

const CATEGORY_LABELS: Record<string, string> = { abbreviation: "缩写", concept: "概念", entity: "对象", notation: "符号" };

function termMentionKey(marker: TermMarker): string {
  return `${marker.location?.bodyVersionId ?? "legacy"}:${marker.mentionId ?? ""}:${marker.blockOrdinal}:${marker.startOffset}:${marker.endOffset}:${marker.text}`;
}

/** 明确激活标记后流式查看解释，再由浮窗内的操作单向深度展开或创建/打开节点。 */
export function TermExplanationSurface<T extends ExplanationView = ResearchTermPreviewRecord>({
  children,
  contentId,
  terms,
  explanations = [],
  previews,
  requestErrors = {},
  readOnly = false,
  onStart,
  selectedExplanation,
  onDismissSelection,
  onRetrySelection,
  onRetry,
  onExpand,
  isStreaming,
  onGrow,
  onGrowMarker,
}: TermExplanationSurfaceProps<T>) {
  const rootRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const focusOnOpenRef = useRef(false);
  const pointerGestureRef = useRef<MarkerPointerGesture | null>(null);
  const suppressPointerClickRef = useRef(false);
  const termsRef = useRef(terms);
  const [active, setActive] = useState<ActiveTerm | null>(null);
  const [position, setPosition] = useState<AnchoredOverlayPosition | null>(null);
  const [growing, setGrowingState] = useState(false);
  const [copied, setCopied] = useState(false);
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const [progressWidth, setProgressWidth] = useState(14);
  const growingRef = useRef(false);
  const popoverId = `term-explanation-${useId().replace(/:/g, "")}`;
  termsRef.current = terms;
  const dismissSelectionRef = useRef(onDismissSelection);
  dismissSelectionRef.current = onDismissSelection;
  const { triggerGuide } = useFeatureGuides();
  const pendingWeakMarkGuideRef = useRef(false);
  const guidedSelectionRef = useRef<SelectedExplanation | null>(null);

  const close = useCallback(() => {
    pendingWeakMarkGuideRef.current = false;
    dismissSelectionRef.current?.();
    setActive(null);
    setPosition(null);
    setCopied(false);
    setThinkingOpen(false);
  }, []);
  const start = (next: ActiveTerm) => {
    const existingPreview = previews[termPreviewClientKey(contentId, next.marker)];
    if (readOnly && !next.explanationKey && !existingPreview) return;
    dismissSelectionRef.current?.();
    pendingWeakMarkGuideRef.current = !next.explanationKey;
    focusOnOpenRef.current = true;
    setPosition(null);
    setCopied(false);
    setThinkingOpen(false);
    setActive(next);
    if (!next.explanationKey && !existingPreview) onStart?.(contentId, next.marker);
  };

  useLayoutEffect(() => {
    if (!selectedExplanation || !rootRef.current) {
      setActive(current => current?.selectionRect ? null : current);
      return;
    }
    const anchor = rootRef.current;
    const origin = anchor.getBoundingClientRect();
    const rect = selectedExplanation.rect;
    focusOnOpenRef.current = true;
    setPosition(null);
    setThinkingOpen(false);
    setActive({ anchor, marker: selectedExplanation.marker, selectionRect: {
      top: rect.top - origin.top, bottom: rect.bottom - origin.top,
      left: rect.left - origin.left, right: rect.right - origin.left,
    } });
  }, [selectedExplanation]);

  // 等待解释浮层完成定位并聚焦 popoverRef 后再弹出首次引导，确保关闭引导时 Dialog 将焦点归还至解释浮层而非外部容器。
  useEffect(() => {
    if (!active || !position) return;
    if (active.selectionRect && selectedExplanation) {
      if (guidedSelectionRef.current === selectedExplanation) return;
      guidedSelectionRef.current = selectedExplanation;
      triggerGuide("weak_marks");
      return;
    }
    if (pendingWeakMarkGuideRef.current && !active.explanationKey) {
      pendingWeakMarkGuideRef.current = false;
      triggerGuide("weak_marks");
    }
  }, [active, position, selectedExplanation, triggerGuide]);

  const updatePosition = useCallback(() => {
    if (!active?.anchor.isConnected || !popoverRef.current) return;
    const origin = active.anchor.getBoundingClientRect();
    const rect = active.selectionRect;
    setPosition(computeAnchoredOverlayPosition(
      rect ? { top: origin.top + rect.top, bottom: origin.top + rect.bottom,
        left: origin.left + rect.left, right: origin.left + rect.right } : origin,
      { width: popoverRef.current.offsetWidth, height: popoverRef.current.offsetHeight },
      { width: window.innerWidth, height: window.innerHeight },
      { preferredPlacement: "bottom", crossAxisAlignment: "center", gap: 10, margin: 12 },
    ));
  }, [active]);

  const preview = active ? previews[termPreviewClientKey(contentId, active.marker)] : undefined;
  const selected = Boolean(active?.selectionRect || active?.explanationKey);
  const isExpanding = preview?.expanding?.status === "queued" || preview?.expanding?.status === "running";
  const showingExpandedStream = Boolean(isExpanding && preview?.expanding?.content);
  const displayedContent = showingExpandedStream ? preview!.expanding!.content : (preview?.content ?? "");
  const displayedReasoning = isExpanding ? (preview?.expanding?.reasoning ?? "") : (preview?.reasoning ?? "");
  const effectiveMode = isExpanding ? "detailed" : (preview?.mode ?? "compact");
  const activeSearchStatus = isExpanding ? preview?.expanding?.searchStatus : preview?.searchStatus;
  const activeToolLabel = (isExpanding ? preview?.expanding?.activeToolLabel : preview?.activeToolLabel)?.trim() || undefined;
  const bodyNotStreamingYet = isExpanding ? !showingExpandedStream : !displayedContent;
  const streamingHint = activeToolLabel && bodyNotStreamingYet
    ? `正在${activeToolLabel}${isExpanding ? "并深度展开" : ""}，关闭弹窗会继续生成…`
    : isExpanding
      ? (activeSearchStatus === "searching" && !showingExpandedStream
          ? "正在搜索网页并深度展开，关闭弹窗会继续生成…"
          : "正在深度展开完整解释，关闭弹窗会继续生成…")
      : (activeSearchStatus === "searching" && !displayedContent
          ? "正在搜索网页，关闭弹窗会继续生成…"
          : "正在生成解释，关闭弹窗会继续生成…");
  const evidence = !showingExpandedStream && preview?.id && preview.updatedAt && preview.webSearch
    ? webSearchCitationProjection({ id: preview.id, content: preview.content, updatedAt: preview.updatedAt, webSearch: preview.webSearch })
    : undefined;
  const requestError = active ? requestErrors[termPreviewClientKey(contentId, active.marker)] : undefined;
  const isCompleted = preview?.status === "completed" && Boolean(preview.content);
  const isInitialPending = Boolean(active && !requestError && preview?.status !== "failed" && preview?.status !== "completed");
  const isActivelyStreaming = isInitialPending || isExpanding;
  const isPending = isActivelyStreaming;
  const canShowBody = Boolean(displayedContent) && !requestError;
  const showSkeleton = isInitialPending && !displayedContent && !displayedReasoning;
  const canExpand = Boolean(
    isCompleted
    && !preview?.conceptNodeId
    && (preview?.mode ?? "compact") === "compact"
    && onExpand,
  );

  useEffect(() => {
    if (!showSkeleton) {
      setProgressWidth(100);
      return;
    }
    setProgressWidth(18);
    const frame = window.requestAnimationFrame(() => setProgressWidth(82));
    return () => window.cancelAnimationFrame(frame);
  }, [showSkeleton, active?.marker.text, active?.marker.startOffset]);

  function copyExplanation(): void {
    const text = (evidence?.content ?? displayedContent).trim();
    if (!text) return;
    void navigator.clipboard?.writeText(text).catch(() => {});
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  }

  const growFromExplanation = () => {
    if (!active || growingRef.current || isExpanding || preview?.status !== "completed" || !preview.content.trim()) return;
    growingRef.current = true;
    setGrowingState(true);
    const run = onGrow
      ? onGrow(preview, selected ? undefined : { messageId: contentId, marker: active.marker })
      : onGrowMarker?.(contentId, active.marker);
    void run?.then((success) => { if (success) close(); }).finally(() => {
      growingRef.current = false;
      setGrowingState(false);
    });
  };

  const resolveMarkerElement = useCallback((marker: TermMarker): HTMLElement | undefined => {
    const root = rootRef.current;
    if (!root) return undefined;
    return Array.from(root.querySelectorAll<HTMLElement>(
      `[data-term-marker][data-term-block-ordinal="${marker.blockOrdinal}"][data-term-start-offset="${marker.startOffset}"][data-term-end-offset="${marker.endOffset}"]`,
    )).find((element) => (element.dataset.termText ?? element.textContent) === marker.text);
  }, []);

  const dismiss = useCallback(() => {
    if (!active) return;
    const anchor = resolveMarkerElement(active.marker) ?? active.anchor;
    close();
    anchor.focus({ preventScroll: true });
  }, [active, close, resolveMarkerElement]);

  const explanationAnchor = useCallback((key: string) => Array.from(rootRef.current?.querySelectorAll<HTMLElement>("mark[data-explanation-key]") ?? [])
    .find(element => element.dataset.explanationKey === key), []);

  // 流式渲染会替换标记 DOM；按稳定提及身份重新绑定锚点，找不到时关闭浮窗。
  useLayoutEffect(() => {
    if (!active || active.selectionRect) return;
    if (active.explanationKey) {
      const replacement = active.anchor.isConnected ? active.anchor : explanationAnchor(active.explanationKey);
      if (!replacement) close();
      else if (replacement !== active.anchor) setActive({ ...active, anchor: replacement });
      return;
    }
    const currentMarker = terms.find((marker) => termMentionKey(marker) === termMentionKey(active.marker));
    if (!currentMarker) {
      close();
      return;
    }
    const replacement = active.anchor.isConnected ? active.anchor : resolveMarkerElement(currentMarker);
    if (!replacement) {
      close();
      return;
    }
    if (currentMarker !== active.marker || replacement !== active.anchor) {
      setActive({ anchor: replacement, marker: currentMarker });
    }
  }, [active, close, explanationAnchor, explanations, resolveMarkerElement, terms]);

  useLayoutEffect(() => {
    if (active) updatePosition();
  }, [
    active,
    displayedContent,
    displayedReasoning,
    streamingHint,
    preview?.status,
    preview?.expanding?.status,
    preview?.expansionError,
    thinkingOpen,
    requestError,
    updatePosition,
  ]);

  // 内容流式增长、思考折叠展开或图表异步渲染改变浮层尺寸时实时重算防溢位置。
  useEffect(() => {
    if (!active || typeof ResizeObserver === "undefined") return;
    const el = popoverRef.current;
    if (!el) return;
    let frameId: number | null = null;
    const observer = new ResizeObserver(() => {
      if (frameId !== null) window.cancelAnimationFrame(frameId);
      frameId = window.requestAnimationFrame(() => {
        frameId = null;
        updatePosition();
      });
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      if (frameId !== null) window.cancelAnimationFrame(frameId);
    };
  }, [active, updatePosition]);

  useLayoutEffect(() => {
    if (!active || !position || !focusOnOpenRef.current || !popoverRef.current) return;
    focusOnOpenRef.current = false;
    popoverRef.current.focus({ preventScroll: true });
  }, [active, position]);

  useEffect(() => {
    if (!active) return;
    const anchor = active.anchor;
    if (!active.selectionRect) {
      anchor.setAttribute("aria-expanded", "true");
      anchor.setAttribute("aria-controls", popoverId);
    }
    const reposition = () => updatePosition();
    const repositionOnScroll = (event: Event) => {
      if (event.target !== window && !(event.target instanceof Node && event.target.contains(anchor))) {
        return;
      }
      updatePosition();
    };
    const hasActiveModalLayer = () => Boolean(document.querySelector('[data-clew-modal-layer="true"]'));
    const isInsideModalLayer = (target: Node) =>
      target instanceof Element
        ? Boolean(target.closest('[data-clew-modal-layer="true"]'))
        : Boolean(target.parentElement?.closest('[data-clew-modal-layer="true"]'));
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (hasActiveModalLayer()) return;
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    };
    const closeOutside = (event: Event) => {
      if (!(event.target instanceof Node)) return;
      if (hasActiveModalLayer() || isInsideModalLayer(event.target)) return;
      if ((!active.selectionRect && anchor.contains(event.target)) || popoverRef.current?.contains(event.target)) return;
      close();
    };
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", repositionOnScroll, true);
    document.addEventListener("keydown", escape, true);
    document.addEventListener("pointerdown", closeOutside, true);
    document.addEventListener("focusin", closeOutside);
    return () => {
      if (!active.selectionRect) {
        anchor.setAttribute("aria-expanded", "false");
        anchor.removeAttribute("aria-controls");
      }
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", repositionOnScroll, true);
      document.removeEventListener("keydown", escape, true);
      document.removeEventListener("pointerdown", closeOutside, true);
      document.removeEventListener("focusin", closeOutside);
    };
  }, [active, close, dismiss, popoverId, updatePosition]);

  useEffect(() => {
    const restoreMarker = () => {
      const gesture = pointerGestureRef.current;
      if (!gesture) return;
      if (gesture.tabIndex !== null) gesture.anchor.setAttribute("tabindex", gesture.tabIndex);
      suppressPointerClickRef.current = gesture.moved;
      pointerGestureRef.current = null;
    };
    const move = (event: PointerEvent) => {
      const gesture = pointerGestureRef.current;
      if (gesture?.pointerId !== event.pointerId) return;
      gesture.moved ||= Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY) > 3;
    };
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", restoreMarker, true);
    document.addEventListener("pointercancel", restoreMarker, true);
    window.addEventListener("blur", restoreMarker);
    return () => {
      restoreMarker();
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", restoreMarker, true);
      document.removeEventListener("pointercancel", restoreMarker, true);
      window.removeEventListener("blur", restoreMarker);
    };
  }, []);

  const findTerm = (target: EventTarget | null): ActiveTerm | null => {
    if (!(target instanceof Element) || !rootRef.current) return null;
    // 取 DOM 中最内层的命中目标，避免跨弱标记的手动解释 <mark data-explanation-key> 被外层弱标记抢走点击。
    const closest = target.closest<HTMLElement>("[data-explanation-key], [data-term-marker]");
    if (!closest || !rootRef.current.contains(closest)) return null;
    if (closest.hasAttribute("data-explanation-key")) {
      if (closest.closest("a")) return null;
      const entry = explanations.find((item) => item.key === closest.dataset.explanationKey);
      if (entry) return { anchor: closest, marker: entry.marker, explanationKey: entry.key };
    }
    const anchor = closest.hasAttribute("data-term-marker")
      ? closest
      : target.closest<HTMLElement>("[data-term-marker]");
    if (!anchor || !rootRef.current.contains(anchor)) return null;
    const marker = termsRef.current.find((candidate) => candidate.text === (anchor.dataset.termText ?? anchor.textContent)
      && candidate.blockOrdinal === Number(anchor.dataset.termBlockOrdinal)
      && candidate.startOffset === Number(anchor.dataset.termStartOffset)
      && candidate.endOffset === Number(anchor.dataset.termEndOffset));
    return marker ? { anchor, marker } : null;
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    suppressPointerClickRef.current = false;
    if (event.button !== 0) return;
    const found = findTerm(event.target);
    // 无论拖选起点是否在弱标记内部，均记录手势位移；只要拖出 >3px 就抑制后续 click，避免拖选误触弱标记弹窗。
    const anchor = found?.anchor ?? rootRef.current;
    if (!anchor) return;
    // Chromium 不允许从可聚焦 span 内部开始原生拖选；鼠标手势期间临时移除 tabindex。
    const tabIndex = found && event.pointerType === "mouse" && found.anchor.tagName !== "BUTTON"
      ? found.anchor.getAttribute("tabindex") : null;
    pointerGestureRef.current = { anchor, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, moved: false, tabIndex };
    if (found && tabIndex !== null) found.anchor.removeAttribute("tabindex");
  };
  const handleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    const found = findTerm(event.target);
    if (!found || window.getSelection()?.isCollapsed === false || suppressPointerClickRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    start(found);
  };
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const found = findTerm(event.target);
    if (!found) return;
    if (event.key === "Tab" && !event.shiftKey && active?.anchor === found.anchor) {
      const button = popoverRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)");
      if (button) {
        event.preventDefault();
        button.focus();
      }
      return;
    }
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    event.stopPropagation();
    start(found);
  };

  return <>
    <div
      ref={rootRef}
      className="term-preview-surface"
      tabIndex={-1}
      onPointerDown={handlePointerDown}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
    >
      {children}
    </div>
    {active && typeof document !== "undefined" ? createPortal(
      <div
        ref={popoverRef}
        id={popoverId}
        className="term-preview-popover explain-popover"
        data-testid="term-preview-popover"
        data-mode={effectiveMode}
        role="dialog"
        aria-label={selected ? "所选内容的解释" : `术语 ${active.marker.canonicalName ?? active.marker.text} 的解释`}
        tabIndex={-1}
        data-placement={position?.placement}
        style={{ left: position?.left ?? 0, top: position?.top ?? 0, visibility: position ? "visible" : "hidden" }}
        onKeyDown={(event) => {
          const firstButton = popoverRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)");
          if (event.key === "Tab" && event.shiftKey && (event.target === firstButton || event.target === event.currentTarget)) {
            event.preventDefault();
            active.anchor.focus({ preventScroll: true });
          }
        }}
      >
        <header className="term-preview-popover__header explain-popover__head">
          <div className="explain-popover__title-wrap">
            <strong className="term-preview-popover__term explain-popover__term">
              {selected ? active.marker.location?.exact ?? active.marker.text : active.marker.canonicalName ?? active.marker.text}
            </strong>
            <span className="explain-popover__kind">
              {active.marker.markerKind === "insight" ? "洞察" : CATEGORY_LABELS[active.marker.category] ?? "概念"}
            </span>
          </div>
          <button type="button" className="icon-btn term-preview-popover__close" aria-label="关闭解释" onClick={dismiss}>×</button>
        </header>
        <div className="term-preview-popover__content explain-popover__body" aria-live="polite" aria-busy={isPending}>
          {displayedReasoning && !requestError ? (
            <div className={`explain-thinking${thinkingOpen ? " is-open" : ""}`} data-testid="explain-thinking">
              <button
                type="button"
                className="explain-thinking__toggle"
                aria-expanded={thinkingOpen}
                aria-controls={`${popoverId}-thinking`}
                onClick={() => setThinkingOpen((open) => !open)}
              >
                <Icon name="chevron-down" size={12} className="explain-thinking__chevron" />
                <span>{isActivelyStreaming && !activeToolLabel && (!displayedContent || (isExpanding && !showingExpandedStream)) ? "正在思考…" : "思考过程"}</span>
              </button>
              {thinkingOpen ? (
                <div id={`${popoverId}-thinking`} className="explain-thinking__body">
                  {displayedReasoning}
                </div>
              ) : null}
            </div>
          ) : null}
          {canShowBody ? (
            <div className="explain-content">
              <MarkdownContent
                text={evidence?.content ?? displayedContent}
                sources={evidence?.sources}
                citations={evidence?.citations}
                variant="insight"
                isStreaming={isStreaming ?? isActivelyStreaming}
              />
              {!isActivelyStreaming && (preview?.searchStatus === "cited" || preview?.searchStatus === "unverified") ? (
                <p className="explain-content__context">
                  {preview.searchStatus === "cited" ? "已搜索 · 含来源引用" : "未能核实"}
                </p>
              ) : null}
            </div>
          ) : null}
          {isActivelyStreaming && !showSkeleton ? (
            <p className="explain-popover__streaming-hint term-preview-popover__status" role="status">
              {streamingHint}
            </p>
          ) : null}
          {!isExpanding && preview?.expansionError && isCompleted ? (
            <p className="explain-popover__expand-error" role="alert">
              {preview.expansionError.message}
            </p>
          ) : null}
          {requestError ? (
            <div className="explain-popover__error">
              <p className="term-preview-popover__error">{requestError.trim() || "解释暂时无法生成，请稍后重试。"}</p>
              {selected ? onRetrySelection ? <button type="button" className="btn-ghost btn-ghost--sm" onClick={() => onRetrySelection(active.marker)}>重试</button> : null
                : onStart ? <button type="button" className="btn-ghost btn-ghost--sm" onClick={() => onStart(contentId, active.marker)}>重试</button> : null}
            </div>
          ) : preview?.status === "failed" ? (
            <div className="explain-popover__error">
              <p className="term-preview-popover__error">
                {preview.error?.message?.trim() || "解释生成失败；术语和已生成内容已保留，可以稍后重试。"}
              </p>
              {preview.retryable && onRetry ? <button type="button" className="btn-ghost btn-ghost--sm" onClick={() => onRetry(preview)}>重试</button> : null}
            </div>
          ) : showSkeleton ? (
            <div className="explain-skeleton" role="status">
              <div className="explain-skeleton__line" style={{ width: "92%" }} />
              <div className="explain-skeleton__line" style={{ width: "86%" }} />
              <div className="explain-skeleton__line" style={{ width: "64%" }} />
              <div className="explain-progress" aria-hidden="true">
                <div className="explain-progress__bar" style={{ width: `${progressWidth}%` }} />
              </div>
              <p className="explain-skeleton__hint term-preview-popover__status">
                {streamingHint}
              </p>
            </div>
          ) : null}
        </div>
        {isCompleted ? (
          <footer className="explain-popover__foot">
            <div className="explain-popover__secondary">
              {canExpand ? (
                <button
                  type="button"
                  className="explain-popover__expand-btn"
                  data-testid="term-preview-expand"
                  disabled={isExpanding}
                  aria-busy={isExpanding || undefined}
                  title="单向展开为完整详讲（可展示思考过程）"
                  onClick={() => onExpand!(preview!)}
                >
                  <Icon name="expand" size={13} />
                  <span>{isExpanding ? "正在展开…" : "深度展开"}</span>
                </button>
              ) : null}
              <button
                type="button"
                className={`icon-btn explain-popover__icon-btn${copied ? " is-copied" : ""}`}
                aria-label={copied ? "已复制" : "复制"}
                title={copied ? "已复制" : "复制解释"}
                onClick={copyExplanation}
              >
                {copied ? <Icon name="check" size={14} /> : <Icon name="copy" size={14} />}
              </button>
            </div>
            {onGrow || onGrowMarker ? (
              <button
                type="button"
                className={`explain-popover__node-btn${preview!.conceptNodeId ? " is-grown" : ""}`}
                data-testid="term-preview-grow"
                aria-label={growing ? "正在进入…" : preview!.conceptNodeId ? "打开已有节点" : "生成子节点"}
                title={growing ? "正在进入…" : preview!.conceptNodeId ? "打开已有子节点" : "生成子节点"}
                disabled={growing || isExpanding}
                onClick={growFromExplanation}
              >
                {preview!.conceptNodeId ? <Icon name="sprout" size={15} /> : <Icon name="seed" size={15} />}
              </button>
            ) : null}
          </footer>
        ) : null}
      </div>,
      rootRef.current?.closest("dialog") ?? document.body,
    ) : null}
  </>;
}
