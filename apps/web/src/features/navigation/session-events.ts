/**
 * 会话/项目变更通知：改名、移动、归档、软删/恢复发生在会话页或侧栏菜单，
 * 而列表（侧栏分组树、回收站页）各自独立取数，二者借此模块事件解耦刷新，
 * 与会话恢复刷新、标记（later-event）同一模式。
 */
export const SESSIONS_CHANGED_EVENT = "clew:sessions-changed";

export interface SessionsChangedDetail {
  sessionIds?: string[];
  kind?: "updated" | "archived" | "unarchived" | "trashed" | "restored" | "deleted";
}

export function notifySessionsChanged(detail?: SessionsChangedDetail): void {
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(SESSIONS_CHANGED_EVENT, { detail }));
}
