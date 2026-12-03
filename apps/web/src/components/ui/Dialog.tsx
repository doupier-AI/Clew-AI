import { useEffect, useId, useRef, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { IconButton } from "./IconButton";

export interface DialogProps {
  open: boolean;
  onClose?: () => void;
  /** 默认可关闭（Esc / 遮罩 / ×）；首次引导弹窗设为 false 时不可关闭 */
  dismissible?: boolean;
  role?: "dialog" | "alertdialog";
  size?: "sm" | "md" | "lg";
  ariaLabel?: string;
  ariaLabelledBy?: string;
  ariaDescribedBy?: string;
  title?: string;
  initialFocusRef?: RefObject<HTMLElement | null>;
  returnFocusTo?: RefObject<HTMLElement | null>;
  className?: string;
  children: ReactNode;
}

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

function focusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => !el.hasAttribute("disabled") && el.getAttribute("aria-hidden") !== "true",
  );
}

/**
 * 全站共享居中弹窗原语：
 * 统一遮罩（--scrim）、白纸浮层（--shadow-popover）、键盘焦点圈定、
 * 以及 dismissible={false} 不可关闭模式（拦截 Esc 与遮罩点击）。
 */
export function Dialog({
  open,
  onClose,
  dismissible = true,
  role = "dialog",
  size = "md",
  ariaLabel,
  ariaLabelledBy,
  ariaDescribedBy,
  title,
  initialFocusRef,
  returnFocusTo,
  className,
  children,
}: DialogProps) {
  const autoTitleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const resolvedLabelledBy = ariaLabelledBy ?? (title ? autoTitleId : undefined);

  useEffect(() => {
    if (!open) return;
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const frame = requestAnimationFrame(() => {
      const target = initialFocusRef?.current ?? (panelRef.current ? focusableElements(panelRef.current)[0] : undefined) ?? panelRef.current;
      target?.focus();
    });

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (panelRef.current?.querySelector('[role="listbox"]')) return;
        event.preventDefault();
        event.stopPropagation();
        if (dismissible) onClose?.();
        return;
      }
      if (event.key !== "Tab" || !panelRef.current) return;
      const items = focusableElements(panelRef.current);
      if (items.length === 0) {
        event.preventDefault();
        panelRef.current.focus();
        return;
      }
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !panelRef.current.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !panelRef.current.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("keydown", onKeyDown, true);
      const restoreTarget = returnFocusTo?.current ?? previousFocusRef.current;
      if (restoreTarget && restoreTarget.isConnected) {
        restoreTarget.focus();
      }
    };
  }, [dismissible, initialFocusRef, onClose, open, returnFocusTo]);

  if (!open) return null;

  const content = (
    <div
      className="clew-ui-dialog-scrim"
      data-clew-modal-layer="true"
      role="presentation"
      onMouseDown={(event) => {
        if (dismissible && event.target === event.currentTarget) {
          onClose?.();
        }
      }}
    >
      <div
        ref={panelRef}
        role={role}
        aria-modal="true"
        aria-label={resolvedLabelledBy ? undefined : ariaLabel}
        aria-labelledby={resolvedLabelledBy}
        aria-describedby={ariaDescribedBy}
        tabIndex={-1}
        className={["clew-ui-dialog", `clew-ui-dialog--${size}`, className].filter(Boolean).join(" ")}
      >
        {title ? (
          <div className="clew-ui-dialog__head">
            <h2 id={autoTitleId} className="clew-ui-dialog__title">{title}</h2>
            {dismissible && onClose ? (
              <IconButton icon="close" size="sm" aria-label="关闭弹窗" onClick={onClose} />
            ) : null}
          </div>
        ) : null}
        {children}
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
}
