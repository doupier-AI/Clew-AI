import { useState } from "react";
import { Icon, StatusBadge } from "../../components/ui";
import { formatCny, formatDateShort, formatTimeShort, type SystemHealthSnapshot } from "./admin-types";

export interface AdminHealthPageProps {
  systemHealth: SystemHealthSnapshot | null;
  error?: string;
  onRefresh: () => Promise<void>;
}

function categoryTone(category: string): "danger" | "accent" | "neutral" {
  if (category === "http_5xx" || category === "uncaught_error") return "danger";
  if (category === "upstream_error" || category === "sqlite_busy") return "accent";
  return "neutral";
}

export function AdminHealthPage({ systemHealth, error: loadError, onRefresh }: AdminHealthPageProps) {
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("all");

  if (!systemHealth) {
    if (loadError) {
      return (
        <section className="adm-card" role="alert">
          <div className="settings-banner settings-banner--error" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", flexWrap: "wrap" }}>
            <span>{loadError}</span>
            <button type="button" className="clew-ui-btn clew-ui-btn--secondary" onClick={() => void onRefresh()}>
              重试采集
            </button>
          </div>
        </section>
      );
    }
    return (
      <section className="adm-card" role="status">
        <p className="settings-note">正在采集系统运行状态、磁盘与在线热备摘要…</p>
      </section>
    );
  }

  const events = categoryFilter === "all"
    ? systemHealth.recentEvents
    : systemHealth.recentEvents.filter((ev) => ev.category === categoryFilter);

  const backupHealthy = Boolean(systemHealth.backup?.ok);

  return (
    <div className="settings-stack">
      <section className="adm-card" aria-label="系统健康与线上体检">
        <div className="adm-card__head">
          <div>
            <h2 className="adm-card__title">系统运行态、磁盘与热备巡检</h2>
            <p className="adm-card__desc">
              实时采集节点内存、活跃用户 Runtime、数据盘剩余空间、最近在线热备与脱敏异常事件（不含任何密钥与用户正文）。采集时间 {formatTimeShort(systemHealth.generatedAt)}。
            </p>
          </div>
          <div className="settings-row__inline" style={{ gap: "8px", flexWrap: "wrap" }}>
            <button
              type="button"
              className="clew-ui-btn clew-ui-btn--secondary"
              onClick={() => {
                void (async () => {
                  try {
                    await navigator.clipboard.writeText(JSON.stringify(systemHealth.checkupBundle, null, 2));
                    setNotice("已复制脱敏 AI 线上体检包（JSON）到剪贴板。");
                    setError("");
                  } catch {
                    setError("浏览器剪贴板权限受限，请展开下方 JSON 预览手动复制。");
                  }
                })();
              }}
            >
              <Icon name="copy" size={14} />
              <span>一键复制 AI 线上体检包（JSON）</span>
            </button>
            <button
              type="button"
              className="clew-ui-btn clew-ui-btn--ghost"
              onClick={() => void onRefresh()}
            >
              <Icon name="refresh" size={14} />
              <span>立即采集</span>
            </button>
          </div>
        </div>

        {notice ? <p className="settings-banner settings-banner--ok" role="status">{notice}</p> : null}
        {error ? <p className="settings-banner settings-banner--error" role="alert">{error}</p> : null}

        {systemHealth.proxyHealth && systemHealth.proxyHealth.untrustedForwardedCount > 0 ? (
          <div className="settings-banner settings-banner--error" role="alert">
            检测到 {systemHealth.proxyHealth.untrustedForwardedCount} 次含 X-Forwarded-For 的请求未命中 CLEW_TRUSTED_PROXIES 白名单（最近 {formatDateShort(systemHealth.proxyHealth.lastUntrustedForwardedAt)}）。请核对生产环境反代网段配置，避免所有访客共享同一代理 IP 桶。
          </div>
        ) : null}

        <div className="adm-kpi-grid">
          <div className="adm-kpi-card">
            <span className="adm-kpi-card__label">进程内存（RSS）</span>
            <span className="adm-kpi-card__value">{systemHealth.memory.rssMb} MB</span>
            <span className="adm-kpi-card__sub">
              堆已用 {systemHealth.memory.heapUsedMb} / {systemHealth.memory.heapTotalMb} MB · 运行 {Math.floor(systemHealth.process.uptimeSec / 60)} 分钟
            </span>
          </div>

          <div className="adm-kpi-card">
            <span className="adm-kpi-card__label">活跃用户 Runtime（LRU）</span>
            <span className="adm-kpi-card__value">
              {systemHealth.runtimes.active} / {systemHealth.runtimes.max}
            </span>
            <span className="adm-kpi-card__sub">
              版本 {systemHealth.process.releaseSha.slice(0, 12)} · {systemHealth.process.nodeVersion} · PID {systemHealth.process.pid}
            </span>
          </div>

          <div className="adm-kpi-card">
            <span className="adm-kpi-card__label">数据盘空间</span>
            <span className="adm-kpi-card__value">
              {systemHealth.disk
                ? `${(systemHealth.disk.availableBytes / (1024 ** 3)).toFixed(2)} GB`
                : "无法读取"}
            </span>
            <span className="adm-kpi-card__sub">
              {systemHealth.disk
                ? `总 ${(systemHealth.disk.totalBytes / (1024 ** 3)).toFixed(2)} GB · 已用 ${systemHealth.disk.usedPercent}%`
                : "statfs 未返回磁盘指标"}
            </span>
          </div>

          <div className="adm-kpi-card">
            <span className="adm-kpi-card__label">
              <span>最近在线热备</span>
              {systemHealth.backup ? (
                <StatusBadge tone={backupHealthy ? "success" : "danger"} dot>
                  {backupHealthy ? "正常" : systemHealth.backup.skipped ? "跳过" : "失败"}
                </StatusBadge>
              ) : null}
            </span>
            <span className="adm-kpi-card__value">
              {systemHealth.backup
                ? !systemHealth.backup.ok
                  ? systemHealth.backup.skipped
                    ? "已跳过"
                    : "失败"
                  : systemHealth.backup.ageHours !== null
                    ? `${systemHealth.backup.ageHours} 小时前`
                    : "时间异常"
                : "尚无记录"}
            </span>
            <span className="adm-kpi-card__sub">
              {systemHealth.backup
                ? !systemHealth.backup.ok && systemHealth.backup.error
                  ? `${systemHealth.backup.mode} · ${systemHealth.backup.error}`
                  : `${systemHealth.backup.mode} · ${systemHealth.backup.databaseCount} 库 · ${systemHealth.backup.durationMs}ms`
                : "等待宿主机首次写入 backup-status.json"}
            </span>
          </div>
        </div>

        <div className="adm-summary-strip">
          <span>账本预算剩余 <strong>¥{formatCny(systemHealth.billing.globalAvailableCny, 4)}</strong></span>
          <span>累计已耗 <strong>¥{formatCny(systemHealth.billing.spentCny, 4)}</strong></span>
          <span>保守估算结清 <strong>¥{formatCny(systemHealth.billing.estimatedSettledCny, 4)}</strong></span>
          <span>待核对挂账 <strong>{systemHealth.billing.unknownCount}</strong> 笔</span>
          <span>
            反代白名单 <strong>{systemHealth.proxyHealth?.trustedProxiesConfigured ? "已配置" : "未配置"}</strong>
          </span>
        </div>
      </section>

      <section className="adm-card" aria-label="近期脱敏异常事件表">
        <div className="adm-card__head">
          <div>
            <h2 className="adm-card__title">近期脱敏异常事件流</h2>
            <p className="adm-card__desc">
              环形缓冲 {systemHealth.eventStats.bufferSize} / {systemHealth.eventStats.maxBufferSize}（进程启动累计 {systemHealth.eventStats.totalEvents} 条）
            </p>
          </div>
          <div className="adm-seg-group" role="radiogroup" aria-label="异常类别筛选">
            {[
              { id: "all", label: `全部 (${systemHealth.recentEvents.length})` },
              { id: "http_5xx", label: `HTTP 5xx (${systemHealth.eventStats.byCategory.http_5xx ?? 0})` },
              { id: "upstream_error", label: `上游异常 (${systemHealth.eventStats.byCategory.upstream_error ?? 0})` },
              { id: "sqlite_busy", label: `SQLITE_BUSY (${systemHealth.eventStats.byCategory.sqlite_busy ?? 0})` },
              { id: "uncaught_error", label: `未捕获 (${systemHealth.eventStats.byCategory.uncaught_error ?? 0})` },
            ].map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="radio"
                aria-checked={categoryFilter === tab.id}
                className={`adm-seg-btn${categoryFilter === tab.id ? " is-active" : ""}`}
                onClick={() => setCategoryFilter(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        <div className="admin-table-wrap">
          <table className="admin-table">
            <thead>
              <tr>
                <th>时间</th>
                <th>类别</th>
                <th>错误码 / 状态码</th>
                <th>路由</th>
                <th>脱敏消息</th>
              </tr>
            </thead>
            <tbody>
              {events.length === 0 ? (
                <tr><td colSpan={5}>当前类别下无异常事件记录。</td></tr>
              ) : (
                events.map((ev) => (
                    <tr key={ev.id}>
                      <td style={{ whiteSpace: "nowrap" }}>{formatTimeShort(ev.at)}</td>
                      <td><StatusBadge tone={categoryTone(ev.category)}>{ev.category}</StatusBadge></td>
                      <td className="adm-mono">
                        {ev.code}{ev.statusCode ? ` (${ev.statusCode})` : ""}
                      </td>
                      <td className="adm-mono">{ev.route ?? "—"}</td>
                      <td style={{ maxWidth: "420px", wordBreak: "break-word" }}>{ev.message}</td>
                    </tr>
                  ))
              )}
            </tbody>
          </table>
        </div>

        <details className="admin-advanced-details">
          <summary>展开完整脱敏体检包 JSON（可直接喂给 AI 排查）</summary>
          <pre className="admin-code-block">{JSON.stringify(systemHealth.checkupBundle, null, 2)}</pre>
        </details>
      </section>
    </div>
  );
}
