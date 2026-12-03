import type { ReactNode } from "react";

export interface PageHeaderProps {
  eyebrow?: string;
  title: string;
  titleId?: string;
  lead?: string;
  actions?: ReactNode;
  tabs?: ReactNode;
  className?: string;
}

/**
 * 全站次级页统一页头骨架（对齐 Token 消耗页）：
 * 灰色小眉题 → 衬线 H1 → 一句说明 → 右侧动作组 → 底部 1px 发丝线。
 */
export function PageHeader({ eyebrow, title, titleId, lead, actions, tabs, className }: PageHeaderProps) {
  return (
    <header className={className ? `clew-page-header ${className}` : "clew-page-header"}>
      <div className="clew-page-header__top">
        <div className="clew-page-header__copy">
          {eyebrow ? <p className="clew-page-header__eyebrow">{eyebrow}</p> : null}
          <h1 id={titleId} className="clew-page-header__title">{title}</h1>
          {lead ? <p className="clew-page-header__lead">{lead}</p> : null}
        </div>
        {actions ? <div className="clew-page-header__actions">{actions}</div> : null}
      </div>
      {tabs ? <div className="clew-page-header__tabs">{tabs}</div> : null}
    </header>
  );
}
