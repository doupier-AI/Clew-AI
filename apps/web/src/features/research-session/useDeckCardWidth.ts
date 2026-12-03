import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import {
  CARD_WIDTH_MIN,
  clampCardWidthToStage,
  loadCardWidth,
  resolveCardWidthBounds,
  saveCardWidth,
} from "./folder-deck-utils";

export type DeckResizeSide = "left" | "right";

export const CARD_WIDTH_KEYBOARD_STEP = 40;
const KEYBOARD_BADGE_DURATION_MS = 900;

export interface LiveCardWidthSnapshot {
  widthPx: number;
  visible: boolean;
}

export interface LiveCardWidthStore {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => LiveCardWidthSnapshot;
}

interface ActiveDragState {
  side: DeckResizeSide;
  startX: number;
  startW: number;
  availableStageWidth: number;
  pendingW: number;
  moved: boolean;
}

/**
 * Shared bilateral symmetric card-width drag & keyboard controller for chat and document decks.
 * Writes `--deck-card-width` directly inside `requestAnimationFrame` during pointer drag
 * (zero per-pixel React re-renders or localStorage writes) and commits once on release.
 */
export function useDeckCardWidth({
  clusterRef,
  disabled = false,
  onCommit,
}: {
  clusterRef: RefObject<HTMLDivElement | null>;
  disabled?: boolean;
  onCommit?: (widthPx: number) => void;
}) {
  const [preferredWidthPx, setPreferredWidthPx] = useState<number>(() => loadCardWidth());
  const [stageAvailableWidth, setStageAvailableWidth] = useState<number>(0);
  const [resizingWidth, setResizingWidth] = useState(false);

  const bounds = resolveCardWidthBounds(stageAvailableWidth);
  const cardWidthPx = clampCardWidthToStage(preferredWidthPx, stageAvailableWidth);
  const canResize = bounds.max > bounds.min;

  const stageWidthRef = useRef(stageAvailableWidth);
  stageWidthRef.current = stageAvailableWidth;
  const cardWidthRef = useRef(cardWidthPx);
  cardWidthRef.current = cardWidthPx;
  const resizingRef = useRef(false);
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;

  const dragRef = useRef<ActiveDragState | null>(null);
  const rafRef = useRef<number | null>(null);
  const hintTimerRef = useRef<number | null>(null);

  const listenersRef = useRef(new Set<() => void>());
  const snapshotRef = useRef<LiveCardWidthSnapshot>({ widthPx: cardWidthPx, visible: false });
  if (!resizingRef.current && hintTimerRef.current === null && snapshotRef.current.widthPx !== cardWidthPx) {
    snapshotRef.current = { widthPx: cardWidthPx, visible: snapshotRef.current.visible };
  }

  const emitSnapshot = useCallback((next: LiveCardWidthSnapshot) => {
    const prev = snapshotRef.current;
    if (prev.widthPx === next.widthPx && prev.visible === next.visible) return;
    snapshotRef.current = next;
    for (const listener of listenersRef.current) listener();
  }, []);

  const widthStoreRef = useRef<LiveCardWidthStore | null>(null);
  if (!widthStoreRef.current) {
    widthStoreRef.current = {
      subscribe: (listener) => {
        listenersRef.current.add(listener);
        return () => {
          listenersRef.current.delete(listener);
        };
      },
      getSnapshot: () => snapshotRef.current,
    };
  }

  const measureStageAvailableWidth = useCallback(() => {
    const parent = clusterRef.current?.parentElement;
    const available = parent && Number.isFinite(parent.clientWidth) ? Math.floor(parent.clientWidth) : 0;
    const normalized = available > 0 ? available : 0;
    stageWidthRef.current = normalized;
    setStageAvailableWidth((current) => (current === normalized ? current : normalized));
    return normalized;
  }, [clusterRef]);

  useLayoutEffect(() => {
    measureStageAvailableWidth();
  }, [measureStageAvailableWidth, disabled]);

  useEffect(() => {
    const parent = clusterRef.current?.parentElement;
    if (typeof window === "undefined" || !parent) return;
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => measureStageAvailableWidth());
      observer.observe(parent);
    }
    window.addEventListener("resize", measureStageAvailableWidth);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measureStageAvailableWidth);
    };
  }, [clusterRef, measureStageAvailableWidth, disabled]);

  const clearHintTimer = useCallback(() => {
    if (hintTimerRef.current !== null) {
      window.clearTimeout(hintTimerRef.current);
      hintTimerRef.current = null;
    }
  }, []);

  const persistIfWideStage = useCallback((clampedWidth: number, availableWidth: number) => {
    const activeBounds = resolveCardWidthBounds(availableWidth);
    if (activeBounds.max >= CARD_WIDTH_MIN) {
      saveCardWidth(clampedWidth);
    }
  }, []);

  const commitDiscreteWidth = useCallback(
    (nextPx: number) => {
      const available = measureStageAvailableWidth();
      const clamped = clampCardWidthToStage(nextPx, available);
      clusterRef.current?.style.setProperty("--deck-card-width", `${clamped}px`);
      cardWidthRef.current = clamped;
      setPreferredWidthPx(clamped);
      persistIfWideStage(clamped, available);
      emitSnapshot({ widthPx: clamped, visible: true });
      clearHintTimer();
      hintTimerRef.current = window.setTimeout(() => {
        hintTimerRef.current = null;
        emitSnapshot({ widthPx: cardWidthRef.current, visible: false });
      }, KEYBOARD_BADGE_DURATION_MS);
      onCommitRef.current?.(clamped);
    },
    [clearHintTimer, clusterRef, emitSnapshot, measureStageAvailableWidth, persistIfWideStage],
  );

  const handleResizePointerDown = useCallback(
    (side: DeckResizeSide, event: ReactPointerEvent<HTMLDivElement>) => {
      if (disabled || event.button !== 0 || !clusterRef.current) return;
      event.preventDefault();
      clearHintTimer();
      const available = measureStageAvailableWidth();
      const activeBounds = resolveCardWidthBounds(available);
      if (activeBounds.max <= activeBounds.min) return;
      const rectW = clusterRef.current.getBoundingClientRect().width;
      const startW = clampCardWidthToStage(rectW > 0 ? rectW : cardWidthRef.current, available);
      dragRef.current = {
        side,
        startX: event.clientX,
        startW,
        availableStageWidth: available,
        pendingW: startW,
        moved: false,
      };
      resizingRef.current = true;
      setResizingWidth(true);
      emitSnapshot({ widthPx: startW, visible: true });
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Optional pointer capture in synthetic browsers.
      }
    },
    [clearHintTimer, clusterRef, disabled, emitSnapshot, measureStageAvailableWidth],
  );

  const handleResizePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag) return;
      const delta = event.clientX - drag.startX;
      const signedDelta = drag.side === "left" ? -delta : delta;
      const nextW = clampCardWidthToStage(drag.startW + signedDelta * 2, drag.availableStageWidth);
      if (delta !== 0) drag.moved = true;
      drag.pendingW = nextW;
      if (rafRef.current === null) {
        rafRef.current = window.requestAnimationFrame(() => {
          rafRef.current = null;
          const active = dragRef.current;
          if (!active) return;
          const w = active.pendingW;
          clusterRef.current?.style.setProperty("--deck-card-width", `${w}px`);
          emitSnapshot({ widthPx: w, visible: true });
        });
      }
    },
    [clusterRef, emitSnapshot],
  );

  const handleResizePointerEnd = useCallback(() => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    resizingRef.current = false;
    setResizingWidth(false);
    if (drag.moved) {
      const finalW = drag.pendingW;
      clusterRef.current?.style.setProperty("--deck-card-width", `${finalW}px`);
      cardWidthRef.current = finalW;
      setPreferredWidthPx(finalW);
      persistIfWideStage(finalW, drag.availableStageWidth);
      emitSnapshot({ widthPx: finalW, visible: false });
      onCommitRef.current?.(finalW);
    } else {
      emitSnapshot({ widthPx: cardWidthRef.current, visible: false });
    }
  }, [clusterRef, emitSnapshot, persistIfWideStage]);

  const handleResizeKeyDown = useCallback(
    (side: DeckResizeSide, event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (disabled) return;
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home") return;
      event.preventDefault();
      const available = measureStageAvailableWidth();
      const activeBounds = resolveCardWidthBounds(available);
      if (event.key === "Home") {
        commitDiscreteWidth(activeBounds.defaultWidth);
        return;
      }
      if (activeBounds.max <= activeBounds.min) return;
      const rectW = clusterRef.current?.getBoundingClientRect().width ?? 0;
      const currentW = clampCardWidthToStage(rectW > 0 ? rectW : cardWidthRef.current, available);
      const step =
        event.key === "ArrowLeft"
          ? side === "left"
            ? CARD_WIDTH_KEYBOARD_STEP
            : -CARD_WIDTH_KEYBOARD_STEP
          : side === "left"
            ? -CARD_WIDTH_KEYBOARD_STEP
            : CARD_WIDTH_KEYBOARD_STEP;
      commitDiscreteWidth(currentW + step);
    },
    [clusterRef, commitDiscreteWidth, disabled, measureStageAvailableWidth],
  );

  const handleResizeDoubleClick = useCallback(() => {
    if (disabled) return;
    const available = measureStageAvailableWidth();
    commitDiscreteWidth(resolveCardWidthBounds(available).defaultWidth);
  }, [commitDiscreteWidth, disabled, measureStageAvailableWidth]);

  const resetCardWidth = useCallback(() => {
    const available = measureStageAvailableWidth();
    commitDiscreteWidth(resolveCardWidthBounds(available).defaultWidth);
  }, [commitDiscreteWidth, measureStageAvailableWidth]);

  useEffect(() => {
    if (disabled && dragRef.current) {
      handleResizePointerEnd();
    }
  }, [disabled, handleResizePointerEnd]);

  useEffect(
    () => () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      clearHintTimer();
    },
    [clearHintTimer],
  );

  return {
    cardWidthPx,
    minWidthPx: bounds.min,
    maxWidthPx: bounds.max,
    canResize,
    resizingWidth,
    resizingRef,
    widthStore: widthStoreRef.current,
    handleResizePointerDown,
    handleResizePointerMove,
    handleResizePointerEnd,
    handleResizeKeyDown,
    handleResizeDoubleClick,
    resetCardWidth,
  };
}
