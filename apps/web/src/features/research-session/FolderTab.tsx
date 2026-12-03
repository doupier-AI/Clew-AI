import type { CSSProperties } from "react";
import type { ResearchNodeKind } from "@clew/capture-contracts";
import type { TabLayout } from "./folder-deck-utils";

export interface FolderTabProps {
  role: "active" | "parent" | "riffle";
  label: string;
  depth: number;
  layout: TabLayout;
  nodeKind?: ResearchNodeKind;
  compact?: boolean;
  onClick?: () => void;
  onPrefetch?: () => void;
}

function TrapezoidWings({ compact = false, children }: { compact?: boolean; children: React.ReactNode }) {
  const wingWidth = compact ? 16 : 30;
  const leftFill = compact ? "M 0 30 L 15.5 0.5 L 16 0.5 L 16 30 Z" : "M 0 30 L 29.5 0.5 L 30 0.5 L 30 30 Z";
  const leftStroke = compact ? "M 0 29.5 L 15.5 0.5 L 16 0.5" : "M 0 29.5 L 29.5 0.5 L 30 0.5";
  const rightFill = compact ? "M 0 0.5 L 0.5 0.5 L 16 30 L 0 30 Z" : "M 0 0.5 L 0.5 0.5 L 30 30 L 0 30 Z";
  const rightStroke = compact ? "M 0 0.5 L 0.5 0.5 L 16 29.5" : "M 0 0.5 L 0.5 0.5 L 30 29.5";
  return (
    <>
      <svg
        className="folder-tab__wing folder-tab__wing--left"
        width={wingWidth}
        height="30"
        viewBox={`0 0 ${wingWidth} 30`}
        aria-hidden="true"
      >
        <path className="folder-tab__wing-fill" d={leftFill} />
        <path className="folder-tab__wing-stroke" d={leftStroke} fill="none" />
      </svg>
      <span className="folder-tab__core">{children}</span>
      <svg
        className="folder-tab__wing folder-tab__wing--right"
        width={wingWidth}
        height="30"
        viewBox={`0 0 ${wingWidth} 30`}
        aria-hidden="true"
      >
        <path className="folder-tab__wing-fill" d={rightFill} />
        <path className="folder-tab__wing-stroke" d={rightStroke} fill="none" />
      </svg>
    </>
  );
}

/**
 * Die-cut trapezoidal archival paper tab shared by the active card, peeking
 * parent card, and lightweight riffle animation sheets.
 */
export function FolderTab({ role, label, depth, layout, nodeKind, compact = false, onClick, onPrefetch }: FolderTabProps) {
  const isChild = depth >= 1;
  const isFork = nodeKind === "fork";
  const tabClassName = `folder-tab${isFork ? " folder-tab--fork" : ""}${compact ? " folder-tab--compact" : ""}`;
  const style = {
    "--tab-left": `${layout.left}px`,
    "--tab-max-w": `${layout.maxWidth}px`,
  } as CSSProperties;

  const core = (
    <TrapezoidWings compact={compact}>
      {role === "parent" ? (
        <span className="folder-tab__back-arrow" aria-hidden="true">
          ↖
        </span>
      ) : role === "active" ? (
        isFork ? (
          <span className="folder-tab__fork-glyph" aria-hidden="true">⑂</span>
        ) : (
          <span className="folder-tab__dot" aria-hidden="true" />
        )
      ) : null}
      {isFork ? (
        <span className="folder-tab__depth folder-tab__depth--fork">分支</span>
      ) : isChild ? (
        <span className="folder-tab__depth">L{depth + 1}</span>
      ) : null}
      {isChild && !isFork && !compact ? <span className="folder-tab__prefix">from ·</span> : null}
      <span className="folder-tab__text">{label}</span>
    </TrapezoidWings>
  );

  if (role === "parent" && onClick) {
    return (
      <div className="folder-tab-row">
        <button
          type="button"
          className={tabClassName}
          data-node-kind={nodeKind}
          style={style}
          title={`返回父节点（L${depth + 1}）：${label}`}
          aria-label={`返回父节点 ${label}`}
          onClick={onClick}
          onPointerEnter={onPrefetch}
          onFocus={onPrefetch}
        >
          {core}
        </button>
      </div>
    );
  }

  return (
    <div className="folder-tab-row">
      <div className={tabClassName} data-node-kind={nodeKind} style={style}>
        {core}
      </div>
    </div>
  );
}
