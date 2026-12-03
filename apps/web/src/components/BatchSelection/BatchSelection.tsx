import type { PropsWithChildren } from "react";
import { Button } from "../ui";

function joinClassNames(base: string, className?: string): string {
  return className ? `${base} ${className}` : base;
}

function Row({ children, className }: PropsWithChildren<{ className?: string }>) {
  return <div className={joinClassNames("batch-selection__row", className)}>{children}</div>;
}

function Content({ children, className }: PropsWithChildren<{ className?: string }>) {
  return <div className={joinClassNames("batch-selection__content", className)}>{children}</div>;
}

function Control({
  label,
  selected,
  onToggle,
  disabled = false,
}: {
  label: string;
  selected: boolean;
  onToggle: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      className="batch-selection__control"
      aria-label={label}
      aria-pressed={selected}
      disabled={disabled}
      onClick={onToggle}
    >
      <span className={`batch-selection__checkbox${selected ? " batch-selection__checkbox--checked" : ""}`} aria-hidden="true">
        {selected ? "✓" : ""}
      </span>
    </button>
  );
}

function Bar({ children, count, className }: PropsWithChildren<{ count: number; className?: string }>) {
  return (
    <div className={joinClassNames("batch-selection__bar", className)} role="region" aria-label="批量操作">
      <span className="batch-selection__count">已选 {count} 项</span>
      {children}
    </div>
  );
}

function Actions({ children }: PropsWithChildren) {
  return <div className="batch-selection__actions">{children}</div>;
}

function SelectAll({
  selected,
  onToggle,
  disabled = false,
}: {
  selected: boolean;
  onToggle: () => void;
  disabled?: boolean;
}) {
  return (
    <Button
      variant="ghost"
      size="sm"
      disabled={disabled}
      aria-pressed={selected}
      onClick={onToggle}
    >
      {selected ? "取消全选" : "全选"}
    </Button>
  );
}

export const BatchSelection = {
  Actions,
  Bar,
  Content,
  Control,
  Row,
  SelectAll,
};
