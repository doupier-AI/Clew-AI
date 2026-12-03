import { memo, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { CARD_WIDTH_MAX, CARD_WIDTH_MIN, cardWidthPercent } from "./folder-deck-utils";
import type { DeckResizeSide, LiveCardWidthSnapshot, LiveCardWidthStore } from "./useDeckCardWidth";

const NOOP_SUBSCRIBE = () => () => {};
const DEFAULT_SNAPSHOT: LiveCardWidthSnapshot = { widthPx: CARD_WIDTH_MIN, visible: false };
const GET_DEFAULT_SNAPSHOT = () => DEFAULT_SNAPSHOT;

export interface DeckResizeHandlesProps {
  cardWidthPx: number;
  minWidthPx?: number;
  maxWidthPx?: number;
  hidden?: boolean;
  onPointerDown: (side: DeckResizeSide, event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerEnd: () => void;
  onKeyDown: (side: DeckResizeSide, event: ReactKeyboardEvent<HTMLDivElement>) => void;
  onDoubleClick: () => void;
}

/**
 * Bilateral symmetric external hairline resize handles placed outside `.deck-cluster`
 * left and right edges. Supports pointer dragging, ArrowLeft/ArrowRight (40px step),
 * and Home / double-click reset to default width.
 */
export const DeckResizeHandles = memo(function DeckResizeHandles({
  cardWidthPx,
  minWidthPx = CARD_WIDTH_MIN,
  maxWidthPx = CARD_WIDTH_MAX,
  hidden = false,
  onPointerDown,
  onPointerMove,
  onPointerEnd,
  onKeyDown,
  onDoubleClick,
}: DeckResizeHandlesProps) {
  if (hidden || maxWidthPx <= minWidthPx) return null;
  const valueText = `${cardWidthPercent(cardWidthPx)}%（${cardWidthPx}px）`;
  const sides: ReadonlyArray<{ side: DeckResizeSide; label: string }> = [
    { side: "left", label: "左侧拉宽手柄：左右拖拽或方向键调整卡片宽度，Home 或双击恢复默认宽度" },
    { side: "right", label: "右侧拉宽手柄：左右拖拽或方向键调整卡片宽度，Home 或双击恢复默认宽度" },
  ];
  return (
    <>
      {sides.map(({ side, label }) => (
        <div
          key={side}
          className={`deck-resize-handle deck-resize-handle--${side}`}
          data-resize-side={side}
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-valuemin={minWidthPx}
          aria-valuemax={maxWidthPx}
          aria-valuenow={cardWidthPx}
          aria-valuetext={valueText}
          aria-label={label}
          title={`拖拽或方向键调整卡片宽度（${minWidthPx}px – ${maxWidthPx}px，Home 或双击恢复默认宽度）`}
          onPointerDown={(event) => onPointerDown(side, event)}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerEnd}
          onKeyDown={(event) => onKeyDown(side, event)}
          onDoubleClick={onDoubleClick}
        />
      ))}
    </>
  );
});

/**
 * Read-only header depth & node-count pill (`层级 X · Y/N`), softly revealing live
 * width percentage only while dragging or keyboard-resizing and fading out on release.
 */
export const DeckMetaPill = memo(function DeckMetaPill({
  depth,
  nodeIndex,
  totalNodes,
  widthStore,
}: {
  depth: number;
  nodeIndex: number;
  totalNodes: number;
  widthStore?: LiveCardWidthStore;
}) {
  const live = useSyncExternalStore(
    widthStore?.subscribe ?? NOOP_SUBSCRIBE,
    widthStore?.getSnapshot ?? GET_DEFAULT_SNAPSHOT,
    widthStore?.getSnapshot ?? GET_DEFAULT_SNAPSHOT,
  );
  return (
    <span className="meta-pill deck-meta-pill" data-testid="deck-meta-pill">
      <span>层级 {depth + 1}</span>
      <span className="deck-meta-pill__sep" aria-hidden="true">·</span>
      <span>
        {nodeIndex}/{totalNodes}
      </span>
      <span
        className={`deck-meta-pill__width${live.visible ? " is-visible" : ""}`}
        aria-hidden={!live.visible}
        data-testid="deck-meta-width"
      >
        <span className="deck-meta-pill__sep" aria-hidden="true">·</span>
        <span>{cardWidthPercent(live.widthPx)}%</span>
      </span>
    </span>
  );
});
