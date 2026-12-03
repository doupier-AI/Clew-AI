import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  researchContentIsMarkdown,
  type ResearchContentBlock,
  type ResearchContentSnapshotRecord,
  type ResearchSelectionRecord,
} from "@clew/capture-contracts";
import { markdownStableVisibleText, projectMarkdownDocument, projectMarkdownSourceRange } from "@clew/markdown-projection";
import { Icon } from "../../components/ui";
import type { DocumentDisplayMode } from "./DocumentReadingPane";

export interface DocumentOriginHint {
  key: string;
  selection: ResearchSelectionRecord;
}

export interface DocumentOriginPeekProps {
  originHint: DocumentOriginHint | null;
  displaySnapshot: ResearchContentSnapshotRecord | undefined;
  currentContent: ResearchContentSnapshotRecord | undefined;
  originalContent: ResearchContentSnapshotRecord | undefined;
  effectiveDisplayMode: DocumentDisplayMode;
  readingRef: RefObject<HTMLDivElement | null>;
  articleRef: RefObject<HTMLElement | null>;
  effectivelyHidden: boolean;
  dismissed: boolean;
  onDismiss: () => void;
  onLocateSameSnapshot: (selection: ResearchSelectionRecord) => void;
  onSwitchLanguageAndLocate: (mode: "translated" | "original", selection: ResearchSelectionRecord) => void;
  onOpenHistoricalSnapshot: (snapshotId: string, selectionId: string) => void;
  onArrivalInView: (hintKey: string) => void;
}

type OriginRelation =
  | { kind: "same"; blockId: string; sourceBlock?: ResearchContentBlock }
  | {
      kind: "cross-language";
      targetMode: "translated" | "original";
      observeBlockId?: string;
      sourceBlock?: ResearchContentBlock;
    }
  | { kind: "historical"; snapshotId: string };

type ObservedPosition = "hidden" | "above" | "below" | "in-view";

const EDGE_SHOW_TOLERANCE_PX = 4;
const EDGE_HIDE_HYSTERESIS_PX = 36;
const OBSERVER_THRESHOLDS = [0, 0.05, 0.15, 0.35, 0.6, 1];

export interface PlainContextExcerpt {
  before: string;
  match: string;
  after: string;
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/**
 * Extract a clean 3-4 line plain-text excerpt around the target selection.
 * Strictly avoids cloning Markdown, KaTeX, or weak-marker DOM nodes (G12).
 */
export function buildPlainContextExcerpt(
  selection: ResearchSelectionRecord,
  block?: ResearchContentBlock,
): PlainContextExcerpt {
  const exact = normalizeWhitespace(selection.text);
  const anchor = selection.anchor;

  if (!block) {
    const prefix = selection.contextBefore ? normalizeWhitespace(selection.contextBefore) : "";
    const suffix = selection.contextAfter ? normalizeWhitespace(selection.contextAfter) : "";
    return {
      before: prefix ? (prefix.length > 56 ? `…${prefix.slice(-56)}` : prefix) : "",
      match: exact || selection.text.trim(),
      after: suffix ? (suffix.length > 84 ? `${suffix.slice(0, 84)}…` : suffix) : "",
    };
  }

  let plainText: string;
  let matchStart = -1;
  let matchEnd = -1;

  if (researchContentIsMarkdown(block)) {
    const projection = projectMarkdownDocument(block.text);
    plainText = markdownStableVisibleText(projection);
    if (anchor.kind === "snapshot") {
      const srcRange = anchor.location?.sourceRange ?? {
        startOffset: anchor.startOffset,
        endOffset: anchor.endOffset,
      };
      const projected = projectMarkdownSourceRange(projection, {
        start: Math.max(0, srcRange.startOffset),
        end: Math.min(block.text.length, srcRange.endOffset),
      });
      if (
        projected &&
        projected.visibleRange.end > projected.visibleRange.start &&
        (!exact || normalizeWhitespace(plainText.slice(projected.visibleRange.start, projected.visibleRange.end)) === exact)
      ) {
        matchStart = projected.visibleRange.start;
        matchEnd = projected.visibleRange.end;
      }
    }
  } else {
    plainText = block.text;
    if (
      anchor.kind === "snapshot" &&
      anchor.startOffset >= 0 &&
      anchor.endOffset > anchor.startOffset &&
      anchor.endOffset <= plainText.length &&
      normalizeWhitespace(plainText.slice(anchor.startOffset, anchor.endOffset)) === exact
    ) {
      matchStart = anchor.startOffset;
      matchEnd = anchor.endOffset;
    }
  }

  if (matchStart < 0 && exact) {
    const idx = plainText.indexOf(selection.text);
    if (idx >= 0) {
      matchStart = idx;
      matchEnd = idx + selection.text.length;
    } else {
      const collapsed = normalizeWhitespace(plainText);
      const collapsedIdx = collapsed.indexOf(exact);
      if (collapsedIdx >= 0) {
        plainText = collapsed;
        matchStart = collapsedIdx;
        matchEnd = collapsedIdx + exact.length;
      }
    }
  }

  if (matchStart < 0 || matchEnd <= matchStart) {
    const fallbackText = normalizeWhitespace(plainText);
    const trimmed = fallbackText.length > 150 ? `${fallbackText.slice(0, 150)}…` : fallbackText;
    return { before: "", match: exact || trimmed, after: exact && trimmed !== exact ? ` · ${trimmed}` : "" };
  }

  const rawBefore = plainText.slice(0, matchStart).replace(/\s+/g, " ");
  const rawMatch = plainText.slice(matchStart, matchEnd).replace(/\s+/g, " ").trim() || exact;
  const rawAfter = plainText.slice(matchEnd).replace(/\s+/g, " ");

  const MAX_BEFORE = 54;
  const MAX_AFTER = 96;
  const trimmedBefore = rawBefore.trimStart();
  const trimmedAfter = rawAfter.trimEnd();

  const before =
    trimmedBefore.length > MAX_BEFORE ? `…${trimmedBefore.slice(trimmedBefore.length - MAX_BEFORE)}` : trimmedBefore;
  const after = trimmedAfter.length > MAX_AFTER ? `${trimmedAfter.slice(0, MAX_AFTER)}…` : trimmedAfter;

  return { before, match: rawMatch, after };
}

/**
 * Evaluate block position relative to the scroll root with asymmetric edge hysteresis
 * so rapid scrolling near viewport edges never causes 60fps show/hide flicker.
 * Rejects hidden zero-size rects cleanly (G12).
 */
export function evaluateBlockPositionWithHysteresis(
  targetRect: Pick<DOMRectReadOnly, "top" | "bottom" | "width" | "height">,
  rootRect: Pick<DOMRectReadOnly, "top" | "bottom" | "width" | "height">,
  previous: ObservedPosition,
): ObservedPosition {
  if (rootRect.height <= 0 || rootRect.width <= 0) return "hidden";
  if (targetRect.height <= 0 && targetRect.width <= 0) return "hidden";

  const clearlyAbove = targetRect.bottom <= rootRect.top + EDGE_SHOW_TOLERANCE_PX;
  const clearlyBelow = targetRect.top >= rootRect.bottom - EDGE_SHOW_TOLERANCE_PX;

  if (clearlyAbove) return "above";
  if (clearlyBelow) return "below";

  const visibleTop = Math.max(targetRect.top, rootRect.top);
  const visibleBottom = Math.min(targetRect.bottom, rootRect.bottom);
  const overlapPx = Math.max(0, visibleBottom - visibleTop);
  const requiredRevealPx = Math.min(targetRect.height, EDGE_HIDE_HYSTERESIS_PX, Math.max(12, targetRect.height * 0.55));

  if (previous === "above") {
    return overlapPx >= requiredRevealPx ? "in-view" : "above";
  }
  if (previous === "below") {
    return overlapPx >= requiredRevealPx ? "in-view" : "below";
  }

  return "in-view";
}

/**
 * Directional plain-text context peek anchored to the top or bottom edge of the left
 * reading pane whenever an intra-session node transition references a document block
 * outside the current reading viewport (D5 / G11 / G12).
 */
export function DocumentOriginPeek({
  originHint,
  displaySnapshot,
  currentContent,
  originalContent,
  effectiveDisplayMode,
  readingRef,
  articleRef,
  effectivelyHidden,
  dismissed,
  onDismiss,
  onLocateSameSnapshot,
  onSwitchLanguageAndLocate,
  onOpenHistoricalSnapshot,
  onArrivalInView,
}: DocumentOriginPeekProps) {
  const [observedPos, setObservedPos] = useState<ObservedPosition>("hidden");
  const [locatingLocked, setLocatingLocked] = useState(false);

  const observedPosRef = useRef<ObservedPosition>("hidden");
  const arrivalHandledKeyRef = useRef<string | null>(null);
  const locateTimerRef = useRef<number | null>(null);

  const clearLocateTimer = useCallback(() => {
    if (locateTimerRef.current !== null) {
      window.clearTimeout(locateTimerRef.current);
      locateTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => clearLocateTimer(), [clearLocateTimer]);

  // Reset transient positioning lock on a fresh navigation arrival.
  useEffect(() => {
    clearLocateTimer();
    setLocatingLocked(false);
    observedPosRef.current = "hidden";
    setObservedPos("hidden");
  }, [clearLocateTimer, originHint?.key]);

  const relation = useMemo<OriginRelation | null>(() => {
    if (!originHint || !displaySnapshot) return null;
    const anchor = originHint.selection.anchor;
    if (anchor.kind !== "snapshot") return null;

    if (anchor.contentSnapshotId === displaySnapshot.id) {
      const sourceBlock = displaySnapshot.blocks.find((block) => block.id === anchor.blockId);
      return { kind: "same", blockId: anchor.blockId, sourceBlock };
    }

    if (effectiveDisplayMode === "original" && currentContent && anchor.contentSnapshotId === currentContent.id) {
      const sourceBlock = currentContent.blocks.find((block) => block.id === anchor.blockId);
      const counterpart = sourceBlock
        ? displaySnapshot.blocks.find((block) => block.ordinal === sourceBlock.ordinal)
        : undefined;
      return {
        kind: "cross-language",
        targetMode: "translated",
        observeBlockId: counterpart?.id,
        sourceBlock,
      };
    }

    if (effectiveDisplayMode !== "original" && originalContent && anchor.contentSnapshotId === originalContent.id) {
      const sourceBlock = originalContent.blocks.find((block) => block.id === anchor.blockId);
      const counterpart = sourceBlock
        ? displaySnapshot.blocks.find((block) => block.ordinal === sourceBlock.ordinal)
        : undefined;
      return {
        kind: "cross-language",
        targetMode: "original",
        observeBlockId: counterpart?.id,
        sourceBlock,
      };
    }

    return { kind: "historical", snapshotId: anchor.contentSnapshotId };
  }, [currentContent, displaySnapshot, effectiveDisplayMode, originHint, originalContent]);

  const observeBlockId =
    relation?.kind === "same"
      ? relation.blockId
      : relation?.kind === "cross-language"
        ? relation.observeBlockId
        : undefined;

  useEffect(() => {
    if (effectivelyHidden || dismissed || !originHint || !relation) {
      observedPosRef.current = "hidden";
      setObservedPos("hidden");
      return;
    }

    if (relation.kind === "historical" || !observeBlockId) {
      observedPosRef.current = "above";
      setObservedPos("above");
      return;
    }

    const scroller = readingRef.current;
    const article = articleRef.current;
    if (!scroller || !article) {
      observedPosRef.current = "hidden";
      setObservedPos("hidden");
      return;
    }

    const targetEl = article.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(observeBlockId)}"]`);
    if (!targetEl) {
      observedPosRef.current = "hidden";
      setObservedPos("hidden");
      return;
    }

    const applyRects = (
      targetRect: Pick<DOMRectReadOnly, "top" | "bottom" | "width" | "height">,
      rootRect: Pick<DOMRectReadOnly, "top" | "bottom" | "width" | "height">,
    ) => {
      const next = evaluateBlockPositionWithHysteresis(targetRect, rootRect, observedPosRef.current);
      if (next !== observedPosRef.current) {
        observedPosRef.current = next;
        setObservedPos(next);
      }
      if (next === "in-view") {
        setLocatingLocked(false);
        clearLocateTimer();
      }
      if (
        relation.kind === "same" &&
        next !== "hidden" &&
        arrivalHandledKeyRef.current !== originHint.key
      ) {
        arrivalHandledKeyRef.current = originHint.key;
        if (next === "in-view") {
          onArrivalInView(originHint.key);
        }
      }
    };

    if (typeof IntersectionObserver !== "undefined") {
      let settleTimer: number | null = null;
      const observer = new IntersectionObserver(
        (entries) => {
          const entry = entries[entries.length - 1];
          if (!entry) return;
          const rootRect = entry.rootBounds ?? scroller.getBoundingClientRect();
          applyRects(entry.boundingClientRect, rootRect);
        },
        {
          root: scroller,
          rootMargin: `-${EDGE_SHOW_TOLERANCE_PX}px 0px -${EDGE_SHOW_TOLERANCE_PX}px 0px`,
          threshold: OBSERVER_THRESHOLDS,
        },
      );
      observer.observe(targetEl);
      // Debounced idle re-check handles 0->0 fast jumps (e.g. chapter jump past target from above straight to below)
      // without performing any per-frame layout reads during active scrolling.
      const onScrollIdle = () => {
        if (settleTimer !== null) window.clearTimeout(settleTimer);
        settleTimer = window.setTimeout(() => {
          settleTimer = null;
          if (!targetEl.isConnected || !scroller.isConnected) return;
          applyRects(targetEl.getBoundingClientRect(), scroller.getBoundingClientRect());
        }, 120);
      };
      scroller.addEventListener("scroll", onScrollIdle, { passive: true });
      return () => {
        observer.disconnect();
        scroller.removeEventListener("scroll", onScrollIdle);
        if (settleTimer !== null) window.clearTimeout(settleTimer);
      };
    }

    applyRects(targetEl.getBoundingClientRect(), scroller.getBoundingClientRect());
    return undefined;
  }, [
    articleRef,
    clearLocateTimer,
    dismissed,
    effectivelyHidden,
    observeBlockId,
    onArrivalInView,
    originHint,
    readingRef,
    relation,
  ]);

  const excerpt = useMemo(() => {
    if (!originHint || !relation) return null;
    return buildPlainContextExcerpt(
      originHint.selection,
      relation.kind === "historical" ? undefined : relation.sourceBlock,
    );
  }, [originHint, relation]);

  if (effectivelyHidden || dismissed || locatingLocked || !originHint || !relation || !excerpt) {
    return null;
  }

  // Same-snapshot targets already in viewport never pop a floating peek (only pulse-highlight in place).
  if (relation.kind === "same" && (observedPos === "hidden" || observedPos === "in-view")) {
    return null;
  }

  // Cross-language targets stay available even when the counterpart paragraph is near viewport
  // so users can opt into switching language without forcing an unsolicited displayMode flip.
  if (relation.kind === "cross-language" && observedPos === "hidden") {
    return null;
  }

  const placement: "top" | "bottom" =
    relation.kind === "historical"
      ? "top"
      : observedPos === "above"
        ? "top"
        : "bottom";
  const isCrossLanguageInView = relation.kind === "cross-language" && observedPos === "in-view";
  const directionAttr = isCrossLanguageInView ? "switch" : placement === "top" ? "up" : "down";
  const arrowGlyph = isCrossLanguageInView ? "⇄" : placement === "top" ? "↑" : "↓";

  const label =
    relation.kind === "same"
      ? "原文出处"
      : relation.kind === "cross-language"
        ? relation.targetMode === "translated"
          ? "源自译文，点击切换并定位"
          : "源自原文，点击切换并定位"
        : "源自早期正文版本，点击查看快照";

  const handleJump = () => {
    if (relation.kind === "same") {
      setLocatingLocked(true);
      clearLocateTimer();
      locateTimerRef.current = window.setTimeout(() => {
        locateTimerRef.current = null;
        setLocatingLocked(false);
      }, 1500);
      onLocateSameSnapshot(originHint.selection);
      return;
    }
    if (relation.kind === "cross-language") {
      setLocatingLocked(true);
      clearLocateTimer();
      locateTimerRef.current = window.setTimeout(() => {
        locateTimerRef.current = null;
        setLocatingLocked(false);
      }, 1500);
      onSwitchLanguageAndLocate(relation.targetMode, originHint.selection);
      return;
    }
    onOpenHistoricalSnapshot(relation.snapshotId, originHint.selection.id);
    onDismiss();
  };

  return (
    <aside
      className={`doc-origin-peek doc-origin-peek--${placement}`}
      data-testid="doc-origin-peek"
      data-peek-direction={directionAttr}
      data-peek-kind={relation.kind}
      aria-label="原文出处上下文"
    >
      <button
        type="button"
        className="doc-origin-peek__body"
        onClick={handleJump}
        title={label}
      >
        <span className="doc-origin-peek__meta">
          <span className="doc-origin-peek__arrow" aria-hidden="true">
            {arrowGlyph}
          </span>
          <span className="doc-origin-peek__label">{label}</span>
        </span>
        <span className="doc-origin-peek__excerpt">
          {excerpt.before ? <span>{excerpt.before}</span> : null}
          <mark className="doc-origin-peek__mark">{excerpt.match}</mark>
          {excerpt.after ? <span>{excerpt.after}</span> : null}
        </span>
      </button>
      <button
        type="button"
        className="doc-origin-peek__close"
        aria-label="关闭原文出处提示"
        title="暂时关闭"
        onClick={(event) => {
          event.stopPropagation();
          onDismiss();
        }}
      >
        <Icon name="close" size={12} />
      </button>
    </aside>
  );
}
