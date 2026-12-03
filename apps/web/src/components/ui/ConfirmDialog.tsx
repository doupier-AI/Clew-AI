import { useId, useRef } from "react";
import { Button } from "./Button";
import { Dialog } from "./Dialog";

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel?: string;
  tone?: "danger" | "primary";
  busy?: boolean;
  error?: string;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * 共享危险/重要操作二次确认弹窗（替代浏览器原生确认框）。
 * 危险确认按钮使用 --danger 砖红实底白字，仅出现在确认弹窗内。
 */
export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel = "取消",
  tone = "danger",
  busy = false,
  error,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const descId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);

  return (
    <Dialog
      open={open}
      onClose={busy ? undefined : onCancel}
      dismissible={!busy}
      role="alertdialog"
      size="sm"
      title={title}
      ariaDescribedBy={descId}
      initialFocusRef={cancelRef}
      className="clew-ui-confirm"
    >
      <p id={descId} className="clew-ui-confirm__desc">{description}</p>
      {error ? <p className="clew-ui-confirm__error" role="alert">{error}</p> : null}
      <div className="clew-ui-confirm__foot">
        <Button ref={cancelRef} variant="secondary" disabled={busy} onClick={onCancel}>
          {cancelLabel}
        </Button>
        <Button variant={tone === "danger" ? "danger" : "primary"} disabled={busy} onClick={onConfirm}>
          {busy ? "处理中…" : confirmLabel}
        </Button>
      </div>
    </Dialog>
  );
}
