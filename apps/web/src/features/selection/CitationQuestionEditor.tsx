import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { clampOverlayToViewport } from "../../utils/anchored-overlay-position";
import type { SelectionRect } from "./useSelection";

export function CitationQuestionEditor({
  rect,
  question,
  index: _index,
  sourceTitle,
  excerpt: _excerpt,
  onRemove,
  onChange,
  onClose,
}: {
  rect: SelectionRect;
  question: string;
  index?: number;
  sourceTitle?: string;
  excerpt?: string;
  onRemove?: () => void;
  onChange(value: string): void;
  onClose(): void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const [position, setPosition] = useState({ top: rect.bottom + 8, left: rect.left });
  useLayoutEffect(() => {
    const place = () => {
      if (!container.current) return;
      const box = container.current.getBoundingClientRect();
      setPosition(
        clampOverlayToViewport(
          { top: rect.bottom + 8, left: rect.left },
          { width: box.width, height: box.height },
          { width: window.innerWidth, height: window.innerHeight },
        ),
      );
    };
    const textarea = input.current;
    if (textarea) {
      textarea.style.height = "auto";
      const clamped = Math.min(textarea.scrollHeight, 120);
      textarea.style.height = `${Math.max(36, clamped)}px`;
      textarea.style.overflowY = textarea.scrollHeight > 120 ? "auto" : "hidden";
    }
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [question, rect]);
  useEffect(() => {
    input.current?.focus({ preventScroll: true });
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !container.current?.contains(event.target)) close.current();
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, []);
  return createPortal(
    <div
      ref={container}
      className="citation-question-editor cite-popover"
      style={{ position: "fixed", ...position }}
      data-selection-ui=""
      role="dialog"
      aria-label="引用问题"
    >
      <div className="cite-popover__head">
        <div className="cite-popover__title-wrap">
          <strong className="cite-popover__title">{sourceTitle ? `来自《${sourceTitle}》` : "已加入引用卡片"}</strong>
        </div>
        <button type="button" className="icon-btn" aria-label="关闭引用问题" onClick={onClose}>
          ×
        </button>
      </div>
      <textarea
        ref={input}
        className="cite-popover__input"
        rows={1}
        aria-label="这段引用的问题"
        placeholder="针对这段内容的问题（可选）"
        value={question}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            onClose();
          } else if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            onClose();
          }
        }}
      />
      <div className="cite-popover__foot">
        {onRemove ? (
          <button
            type="button"
            className="btn-danger-ghost"
            onClick={() => {
              onRemove();
              onClose();
            }}
          >
            移除引用
          </button>
        ) : (
          <span className="cite-popover__hint">Enter 保存并收起</span>
        )}
        <button type="button" className="btn-accent btn-accent--sm" onClick={onClose}>
          完成
        </button>
      </div>
    </div>,
    document.body,
  );
}
