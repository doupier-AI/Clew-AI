import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "../../components/ui";
import { clampOverlayToViewport } from "../../utils/anchored-overlay-position";
import { computeFloatingCapsulePlacement } from "./floating-capsule-position";
import type { FloatingPlacement } from "./floating-capsule-position";
import type { SelectionRect } from "./useSelection";

/** 未点击输入框的自动收起时限：到时判定为纯标记。 */
export const MARK_AUTO_COLLAPSE_MS = 1000;

function isCoarsePointer(): boolean {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(pointer: coarse)").matches;
}

function clampLockedToVisualViewport(
  pos: { top: number; left: number },
  size: { width: number; height: number },
): { top: number; left: number } {
  const vv = window.visualViewport;
  const width = vv && vv.width > 0 ? vv.width : window.innerWidth;
  const height = vv && vv.height > 0 ? vv.height : window.innerHeight;
  const offsetLeft = vv ? vv.offsetLeft : 0;
  const offsetTop = vv ? vv.offsetTop : 0;
  const relative = clampOverlayToViewport(
    { top: pos.top - offsetTop, left: pos.left - offsetLeft },
    size,
    { width, height },
  );
  return { top: relative.top + offsetTop, left: relative.left + offsetLeft };
}

/** 标记笔记编辑器（修订二 #12）：点击【标记】后由按钮向右拉伸展开的输入框。 */
export function MarkNoteEditor({
  rect,
  selectedText,
  existingNote,
  onAutoCollapse,
  onSaveNote,
}: {
  /** 选区包围盒（视口坐标），用于初始绝对落点。 */
  rect: SelectionRect;
  /** 选区原文：输入框浅色占位提示。 */
  selectedText: string;
  /** 既有笔记（重复标记时解析自标记记录）；用户未输入时回填。 */
  existingNote?: Promise<{ note?: string } | null>;
  /** 1 秒内未聚焦：自动收起（纯标记已保存）。 */
  onAutoCollapse: () => void;
  /** 点击编辑器以外区域：保存笔记并关闭。 */
  onSaveNote: (note: string) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [placement, setPlacement] = useState<FloatingPlacement | null>(null);
  const [locked, setLocked] = useState<{ top: number; left: number } | null>(null);
  const [note, setNote] = useState("");
  const [focused, setFocused] = useState(false);
  const [interacted, setInteracted] = useState(false);
  const touchedRef = useRef(false);
  const noteRef = useRef(note);
  noteRef.current = note;
  const finishedRef = useRef(false);
  // 以 ref 持有回调：副作用只依赖状态，不受父组件重渲染影响
  const onAutoCollapseRef = useRef(onAutoCollapse);
  onAutoCollapseRef.current = onAutoCollapse;
  const onSaveNoteRef = useRef(onSaveNote);
  onSaveNoteRef.current = onSaveNote;

  function finish(): void {
    if (finishedRef.current) return;
    finishedRef.current = true;
    onSaveNoteRef.current(noteRef.current);
  }

  // 初始落点与浮动胶囊一致：选区上方优先、空间不足翻转、横向钳制（页面绝对坐标）
  useLayoutEffect(() => {
    const element = containerRef.current;
    const size = element
      ? { width: element.offsetWidth, height: element.offsetHeight }
      : { width: 0, height: 0 };
    setPlacement(
      computeFloatingCapsulePlacement(
        rect,
        size,
        { width: window.innerWidth, height: window.innerHeight },
        { x: window.scrollX, y: window.scrollY },
      ),
    );
  }, [rect]);

  useEffect(() => {
    if (!isCoarsePointer()) inputRef.current?.focus({ preventScroll: true });
  }, []);

  // 1 秒未聚焦 → 自动收起（纯标记）。聚焦或触摸编辑器内部后计时取消
  useEffect(() => {
    if (focused || interacted) return;
    const timer = window.setTimeout(() => onAutoCollapseRef.current(), MARK_AUTO_COLLAPSE_MS);
    return () => window.clearTimeout(timer);
  }, [focused, interacted]);

  // 点击编辑器以外区域：保存笔记并关闭（触控滑动误触不关闭，仅纯轻点关闭）。
  useEffect(() => {
    let touchGesture: { pointerId: number; startX: number; startY: number; moved: boolean } | null = null;

    function handlePointerDown(event: PointerEvent): void {
      const container = containerRef.current;
      if (container && event.target instanceof Node && container.contains(event.target)) {
        touchGesture = null;
        return;
      }
      if (event.pointerType === "touch") {
        touchGesture = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          moved: false,
        };
        return;
      }
      finish();
    }

    function handlePointerMove(event: PointerEvent): void {
      if (!touchGesture || touchGesture.pointerId !== event.pointerId) return;
      if (Math.hypot(event.clientX - touchGesture.startX, event.clientY - touchGesture.startY) > 8) {
        touchGesture.moved = true;
      }
    }

    function handlePointerUp(event: PointerEvent): void {
      if (!touchGesture || touchGesture.pointerId !== event.pointerId) return;
      const gesture = touchGesture;
      touchGesture = null;
      if (gesture.moved) return;
      const container = containerRef.current;
      if (container && event.target instanceof Node && container.contains(event.target)) return;
      finish();
    }

    function handlePointerCancel(event: PointerEvent): void {
      if (touchGesture?.pointerId === event.pointerId) {
        touchGesture = null;
      }
    }

    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("pointermove", handlePointerMove, true);
    document.addEventListener("pointerup", handlePointerUp, true);
    document.addEventListener("pointercancel", handlePointerCancel, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("pointermove", handlePointerMove, true);
      document.removeEventListener("pointerup", handlePointerUp, true);
      document.removeEventListener("pointercancel", handlePointerCancel, true);
    };
  }, []);

  // 重复标记：既有笔记解析完成后回填（用户已动手输入则不覆盖）
  useEffect(() => {
    if (!existingNote) return;
    let stale = false;
    void existingNote.then((result) => {
      if (stale || touchedRef.current || !result?.note) return;
      setNote(result.note);
    });
    return () => {
      stale = true;
    };
  }, [existingNote]);

  function handleInputFocus(): void {
    if (focused) return;
    // 锁定当前视口坐标：fixed 定位，滚轮滑动页面不移动，兼容移动端软键盘 visualViewport 缩窄
    const box = containerRef.current?.getBoundingClientRect();
    if (box) setLocked(clampLockedToVisualViewport({ top: box.top, left: box.left }, { width: box.width, height: box.height }));
    setFocused(true);
  }

  useLayoutEffect(() => {
    if (!locked) return;
    const clampLockedPosition = () => {
      const box = containerRef.current?.getBoundingClientRect();
      if (!box) return;
      setLocked((current) => current
        ? clampLockedToVisualViewport(current, { width: box.width, height: box.height })
        : current);
    };
    window.addEventListener("resize", clampLockedPosition);
    const vv = window.visualViewport;
    vv?.addEventListener("resize", clampLockedPosition);
    vv?.addEventListener("scroll", clampLockedPosition);
    return () => {
      window.removeEventListener("resize", clampLockedPosition);
      vv?.removeEventListener("resize", clampLockedPosition);
      vv?.removeEventListener("scroll", clampLockedPosition);
    };
  }, [locked]);

  const style = locked
    ? { position: "fixed" as const, top: locked.top, left: locked.left }
    : placement
      ? { position: "absolute" as const, top: placement.top, left: placement.left }
      : { position: "absolute" as const, top: 0, left: 0, visibility: "hidden" as const };

  return createPortal(
    <div
      ref={containerRef}
      className={locked ? "mark-editor mark-editor--locked" : "mark-editor"}
      data-testid="mark-note-editor"
      data-selection-ui=""
      style={style}
      onPointerDownCapture={() => setInteracted(true)}
    >
      <span className="mark-editor__label" aria-hidden="true">
        已标记
      </span>
      <input
        ref={inputRef}
        type="text"
        className="mark-editor__input"
        data-testid="mark-note-input"
        aria-label="笔记"
        placeholder={selectedText}
        value={note}
        onChange={(event) => {
          touchedRef.current = true;
          setNote(event.target.value);
        }}
        onFocus={handleInputFocus}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            finish();
          }
        }}
      />
      <Button variant="primary" size="sm" onClick={finish}>保存</Button>
    </div>,
    document.body,
  );
}
