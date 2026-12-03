/** 本机会话恢复后，通知侧栏等常驻区域重新读取数据。 */
export const SESSION_READY_EVENT = "clew:session-ready";

export function notifySessionReady(): void {
  window.dispatchEvent(new Event(SESSION_READY_EVENT));
}
