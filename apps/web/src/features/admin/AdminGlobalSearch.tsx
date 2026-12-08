import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AdminGlobalSearchResult } from "@clew/capture-contracts";
import { websiteApi } from "../auth/website-session";
import { Icon, StatusBadge } from "../../components/ui";
import { formatCallPurpose, getCallStatusMeta } from "../settings/usage-labels";
import { formatCny, formatDateShort, type AdminNavigateFn } from "./admin-types";

export interface AdminGlobalSearchProps {
  onNavigate: AdminNavigateFn;
}

export function AdminGlobalSearch({ onNavigate }: AdminGlobalSearchProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<AdminGlobalSearchResult | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const seqRef = useRef(0);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setOpen((prev) => !prev);
      } else if (event.key === "Escape" && open) {
        event.preventDefault();
        event.stopImmediatePropagation();
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => inputRef.current?.focus(), 20);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    if (!open) {
      seqRef.current += 1;
      setLoading(false);
      return;
    }
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      seqRef.current += 1;
      setResult(null);
      setError("");
      setLoading(false);
      return;
    }
    const timer = window.setTimeout(() => {
      const seq = ++seqRef.current;
      setLoading(true);
      setError("");
      void websiteApi<AdminGlobalSearchResult>(`/v1/admin/search?q=${encodeURIComponent(trimmed)}`)
        .then((data) => {
          if (seqRef.current !== seq) return;
          setResult(data);
        })
        .catch((cause) => {
          if (seqRef.current !== seq) return;
          setError(cause instanceof Error ? cause.message : "全局检索失败。");
        })
        .finally(() => {
          if (seqRef.current === seq) setLoading(false);
        });
    }, 220);
    return () => window.clearTimeout(timer);
  }, [open, query]);

  const totalHits = result
    ? result.accounts.length + result.sessions.length + result.tasks.length + result.requests.length
    : 0;

  const jump = (fn: () => void) => {
    setOpen(false);
    setQuery("");
    fn();
  };

  return (
    <>
      <button
        type="button"
        className="adm-search-trigger"
        aria-label="全局跨 ID 快捷搜索（Ctrl+K）"
        onClick={() => setOpen(true)}
      >
        <Icon name="search" size={14} />
        <span className="adm-search-trigger__placeholder">搜索邮箱 / userId / taskId / requestId / 会话…</span>
        <kbd className="adm-kbd">Ctrl K</kbd>
      </button>

      {open && typeof document !== "undefined" ? createPortal(
        <div
          className="adm-modal-scrim"
          role="presentation"
          onClick={(event) => {
            if (event.target === event.currentTarget) setOpen(false);
          }}
        >
          <div className="adm-cmd-dialog" role="dialog" aria-modal="true" aria-label="全局跨 ID 检索">
            <div className="adm-cmd-head">
              <Icon name="search" size={16} />
              <input
                ref={inputRef}
                type="search"
                className="adm-cmd-input"
                placeholder="输入邮箱、userId、taskId、requestId、sessionId、设备码或关键词（至少 2 个字符）…"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
              <button
                type="button"
                className="clew-ui-btn clew-ui-btn--ghost"
                onClick={() => setOpen(false)}
              >
                Esc
              </button>
            </div>

            <div className="adm-cmd-body">
              {error ? <p className="settings-banner settings-banner--error">{error}</p> : null}
              {loading ? (
                <p className="adm-cmd-empty">正在跨账号、会话、任务与调用账本检索…</p>
              ) : query.trim().length < 2 ? (
                <p className="adm-cmd-empty">
                  支持任意前缀或完整 ID 一键直达：账号档案、会话节点树、问答轮次、物理请求计费抽屉。
                </p>
              ) : result && totalHits === 0 ? (
                <p className="adm-cmd-empty">未找到与「{query.trim()}」匹配的账号、会话、任务或调用记录。</p>
              ) : result ? (
                <>
                  {result.accounts.length > 0 ? (
                    <div className="adm-cmd-group">
                      <div className="adm-cmd-group__title">账号（{result.accounts.length}）→ 进入 360° 用户档案</div>
                      {result.accounts.map((acc) => (
                        <button
                          key={acc.userId}
                          type="button"
                          className="adm-cmd-item"
                          onClick={() => jump(() => onNavigate({ tab: "user", userId: acc.userId }))}
                        >
                          <div className="adm-cmd-item__main">
                            <strong>{acc.email ?? acc.accountLabel}</strong>
                            <span className="adm-mono">{acc.userId}</span>
                          </div>
                          <div className="adm-cmd-item__meta">
                            <StatusBadge tone={acc.status === "active" ? "success" : acc.status === "deleted" || acc.status === "deleting" ? "neutral" : "danger"}>
                              {acc.status === "active" ? "正常" : acc.status === "disabled" ? "已停用" : "已注销"}
                            </StatusBadge>
                            <span>{acc.requestCount} 次 · ¥{formatCny(acc.spentCny, 4)}</span>
                          </div>
                        </button>
                      ))}
                    </div>
                  ) : null}

                  {result.sessions.length > 0 ? (
                    <div className="adm-cmd-group">
                      <div className="adm-cmd-group__title">会话（{result.sessions.length}）→ 打开节点树阅读</div>
                      {result.sessions.map((s) => (
                        <button
                          key={`${s.userId}:${s.sessionId}`}
                          type="button"
                          className="adm-cmd-item"
                          onClick={() => jump(() => onNavigate({ tab: "conversations", userId: s.userId, sessionId: s.sessionId }))}
                        >
                          <div className="adm-cmd-item__main">
                            <strong>{s.title || "未命名会话"}</strong>
                            <span className="adm-mono">{s.accountLabel} · {s.sessionId.slice(0, 12)}</span>
                          </div>
                          <div className="adm-cmd-item__meta">
                            <span>{s.turnCount} 轮 · {formatDateShort(s.lastSubmittedAt)}</span>
                          </div>
                        </button>
                      ))}
                    </div>
                  ) : null}

                  {result.tasks.length > 0 ? (
                    <div className="adm-cmd-group">
                      <div className="adm-cmd-group__title">任务 taskId（{result.tasks.length}）→ 打开对应节点树</div>
                      {result.tasks.map((t) => (
                        <button
                          key={`${t.taskId}:${t.submittedAt}`}
                          type="button"
                          className="adm-cmd-item"
                          onClick={() => jump(() => onNavigate({ tab: "conversations", userId: t.userId, sessionId: t.sessionId, nodeId: t.nodeId, taskId: t.taskId }))}
                        >
                          <div className="adm-cmd-item__main">
                            <strong>{t.promptSummary || "(无提问摘要)"}</strong>
                            <span className="adm-mono">taskId: {t.taskId} · {t.accountLabel}</span>
                          </div>
                          <div className="adm-cmd-item__meta">
                            <span>{formatCallPurpose(t.purpose)}</span>
                            <span>{t.model}</span>
                          </div>
                        </button>
                      ))}
                    </div>
                  ) : null}

                  {result.requests.length > 0 ? (
                    <div className="adm-cmd-group">
                      <div className="adm-cmd-group__title">物理请求 requestId（{result.requests.length}）→ 打开费用与对账抽屉</div>
                      {result.requests.map((r) => {
                        const statusMeta = getCallStatusMeta(r.status);
                        return (
                          <button
                            key={r.physicalRequestId}
                            type="button"
                            className="adm-cmd-item"
                            onClick={() => jump(() => onNavigate({ tab: "usage", requestId: r.physicalRequestId }))}
                          >
                            <div className="adm-cmd-item__main">
                              <strong className="adm-mono">{r.physicalRequestId}</strong>
                              <span className="adm-mono">
                                {r.accountEmail ?? r.userId.slice(0, 12)}
                                {r.taskId ? ` · task ${r.taskId.slice(0, 10)}` : ""}
                              </span>
                            </div>
                            <div className="adm-cmd-item__meta">
                              <StatusBadge tone={statusMeta.tone}>{statusMeta.label}</StatusBadge>
                              <span>{r.model} · ¥{formatCny(r.userChargedCny, 4)}</span>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                </>
              ) : null}
            </div>
          </div>
        </div>,
        document.body,
      ) : null}
    </>
  );
}
