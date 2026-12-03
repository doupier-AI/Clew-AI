import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";

export const DOC_SPLIT_RATIO_STORAGE_KEY = "clew.web.doc-split-ratio";
export const DOC_SPLIT_DEFAULT_RATIO = 0.5;
export const DOC_SPLIT_MIN_PANE_PX = 380;
export const DOC_SPLIT_DIVIDER_PX = 1;
export const DOC_SPLIT_KEYBOARD_STEP = 0.04;

export function getDocSplitBounds(stageWidthPx: number): { min: number; max: number } {
  if (!Number.isFinite(stageWidthPx) || stageWidthPx <= 0) {
    return { min: 0.35, max: 0.65 };
  }
  const usable = stageWidthPx - DOC_SPLIT_DIVIDER_PX;
  if (usable <= DOC_SPLIT_MIN_PANE_PX * 2) {
    return { min: 0.5, max: 0.5 };
  }
  const min = DOC_SPLIT_MIN_PANE_PX / usable;
  return { min, max: 1 - min };
}

export function clampDocSplitRatio(ratio: number, stageWidthPx: number): number {
  if (!Number.isFinite(ratio)) return DOC_SPLIT_DEFAULT_RATIO;
  const { min, max } = getDocSplitBounds(stageWidthPx);
  return Math.max(min, Math.min(max, ratio));
}

export function loadDocSplitRatio(): number {
  if (typeof window === "undefined") return DOC_SPLIT_DEFAULT_RATIO;
  try {
    const raw = window.localStorage.getItem(DOC_SPLIT_RATIO_STORAGE_KEY);
    if (!raw) return DOC_SPLIT_DEFAULT_RATIO;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return DOC_SPLIT_DEFAULT_RATIO;
    return Math.max(0.2, Math.min(0.8, parsed));
  } catch {
    return DOC_SPLIT_DEFAULT_RATIO;
  }
}

export function saveDocSplitRatio(ratio: number): void {
  if (typeof window === "undefined") return;
  try {
    const safe = Number.isFinite(ratio) ? Math.max(0.2, Math.min(0.8, ratio)) : DOC_SPLIT_DEFAULT_RATIO;
    window.localStorage.setItem(DOC_SPLIT_RATIO_STORAGE_KEY, safe.toFixed(4));
  } catch {
    // Ignore optional localStorage persistence failure.
  }
}

interface ActiveSplitDrag {
  stageLeft: number;
  stageWidth: number;
  pendingRatio: number;
  moved: boolean;
}

/**
 * Dual-column split ratio drag & keyboard controller with strict 380px bilateral minimum guardrails.
 * Writes `--doc-split-ratio` directly inside `requestAnimationFrame` during pointer drag
 * (zero per-frame React re-renders) and commits once on release / double-click / keyboard step.
 */
export function useDocSplitRatio({
  splitStageRef,
  disabled = false,
  onCommit,
}: {
  splitStageRef: RefObject<HTMLDivElement | null>;
  disabled?: boolean;
  onCommit?: (ratio: number) => void;
}) {
  const [splitRatio, setSplitRatio] = useState<number>(() => loadDocSplitRatio());
  const [dragging, setDragging] = useState(false);
  const [bounds, setBounds] = useState<{ min: number; max: number }>(() => getDocSplitBounds(0));

  const ratioRef = useRef(splitRatio);
  ratioRef.current = splitRatio;
  const draggingRef = useRef(false);
  const dragRef = useRef<ActiveSplitDrag | null>(null);
  const rafRef = useRef<number | null>(null);
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;

  const measureStageWidth = useCallback(() => {
    const el = splitStageRef.current;
    if (!el) return 0;
    const rectW = el.getBoundingClientRect().width;
    return rectW > 0 ? rectW : el.clientWidth;
  }, [splitStageRef]);

  useEffect(() => {
    if (disabled) return;
    const syncBounds = () => {
      const next = getDocSplitBounds(measureStageWidth());
      setBounds((current) =>
        Math.abs(current.min - next.min) < 0.001 && Math.abs(current.max - next.max) < 0.001 ? current : next,
      );
    };
    syncBounds();
    const el = splitStageRef.current;
    let observer: ResizeObserver | undefined;
    if (el && typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(syncBounds);
      observer.observe(el);
    }
    window.addEventListener("resize", syncBounds);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", syncBounds);
    };
  }, [disabled, measureStageWidth, splitStageRef]);

  const commitRatio = useCallback(
    (nextRatio: number) => {
      const stageWidth = measureStageWidth();
      const clamped = clampDocSplitRatio(nextRatio, stageWidth);
      splitStageRef.current?.style.setProperty("--doc-split-ratio", clamped.toFixed(4));
      ratioRef.current = clamped;
      setSplitRatio(clamped);
      saveDocSplitRatio(clamped);
      onCommitRef.current?.(clamped);
    },
    [measureStageWidth, splitStageRef],
  );

  const handleDividerPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (disabled || event.button !== 0 || !splitStageRef.current) return;
      event.preventDefault();
      const rect = splitStageRef.current.getBoundingClientRect();
      const stageWidth = rect.width > 0 ? rect.width : splitStageRef.current.clientWidth;
      const startRatio = clampDocSplitRatio(ratioRef.current, stageWidth);
      dragRef.current = {
        stageLeft: rect.left,
        stageWidth,
        pendingRatio: startRatio,
        moved: false,
      };
      draggingRef.current = true;
      setDragging(true);
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Optional pointer capture in synthetic browsers.
      }
    },
    [disabled, splitStageRef],
  );

  const handleDividerPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag) return;
      const usable = drag.stageWidth > 0 ? Math.max(1, drag.stageWidth - DOC_SPLIT_DIVIDER_PX) : 1000;
      const rawRatio = drag.stageWidth > 0 ? (event.clientX - drag.stageLeft) / usable : event.clientX / usable;
      const clamped = clampDocSplitRatio(rawRatio, drag.stageWidth);
      drag.pendingRatio = clamped;
      drag.moved = true;
      if (rafRef.current === null) {
        rafRef.current = window.requestAnimationFrame(() => {
          rafRef.current = null;
          const active = dragRef.current;
          if (!active) return;
          splitStageRef.current?.style.setProperty("--doc-split-ratio", active.pendingRatio.toFixed(4));
        });
      }
    },
    [splitStageRef],
  );

  const handleDividerPointerEnd = useCallback(() => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    draggingRef.current = false;
    setDragging(false);
    if (drag.moved) {
      const finalRatio = drag.pendingRatio;
      splitStageRef.current?.style.setProperty("--doc-split-ratio", finalRatio.toFixed(4));
      ratioRef.current = finalRatio;
      setSplitRatio(finalRatio);
      saveDocSplitRatio(finalRatio);
      onCommitRef.current?.(finalRatio);
    }
  }, [splitStageRef]);

  const handleDividerKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (disabled) return;
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home") return;
      event.preventDefault();
      if (event.key === "Home") {
        commitRatio(DOC_SPLIT_DEFAULT_RATIO);
        return;
      }
      const delta = event.key === "ArrowLeft" ? -DOC_SPLIT_KEYBOARD_STEP : DOC_SPLIT_KEYBOARD_STEP;
      const baseRatio = clampDocSplitRatio(ratioRef.current, measureStageWidth());
      commitRatio(baseRatio + delta);
    },
    [commitRatio, disabled, measureStageWidth],
  );

  const handleDividerDoubleClick = useCallback(() => {
    if (disabled) return;
    commitRatio(DOC_SPLIT_DEFAULT_RATIO);
  }, [commitRatio, disabled]);

  useEffect(() => {
    if (disabled && dragRef.current) {
      handleDividerPointerEnd();
    }
  }, [disabled, handleDividerPointerEnd]);

  useEffect(
    () => () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    },
    [],
  );

  const clampedSplitRatio = Math.max(bounds.min, Math.min(bounds.max, splitRatio));

  return {
    splitRatio: clampedSplitRatio,
    bounds,
    dragging,
    draggingRef,
    handleDividerPointerDown,
    handleDividerPointerMove,
    handleDividerPointerEnd,
    handleDividerKeyDown,
    handleDividerDoubleClick,
  };
}
