import type { ReactNode } from "react";

export type StatusBadgeTone = "neutral" | "accent" | "success" | "danger" | "muted";

export interface StatusBadgeProps {
  tone?: StatusBadgeTone;
  dot?: boolean;
  className?: string;
  children: ReactNode;
}

export function StatusBadge({ tone = "neutral", dot = false, className, children }: StatusBadgeProps) {
  return (
    <span className={["clew-ui-badge", `clew-ui-badge--${tone}`, className].filter(Boolean).join(" ")}>
      {dot ? <span className="clew-ui-badge__dot" aria-hidden="true" /> : null}
      <span>{children}</span>
    </span>
  );
}
