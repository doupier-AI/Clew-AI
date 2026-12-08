import { useCallback, useEffect, useRef, useState } from "react";
import { websiteApi } from "../auth/website-session";
import { Icon, StatusBadge } from "../../components/ui";
import { getTrialGrantDecisionMeta } from "../settings/usage-labels";
import { AdminPagination } from "./AdminPagination";
import {
  formatCny,
  formatDateShort,
  type AdminAccountRow,
  type AdminNavigateFn,
} from "./admin-types";

type AccountSortField = "createdAt" | "lastActiveAt" | "requestCount" | "spentCny" | "availableCny";

const STATUS_OPTIONS = [
  { value: "all", label: "全部状态" },
  { value: "active", label: "正常" },
  { value: "disabled", label: "已停用" },
  { value: "deleted", label: "已注销" },
] as const;

const TYPE_OPTIONS = [
  { value: "all", label: "全部类型" },
  { value: "email", label: "邮箱" },
  { value: "guest", label: "访客" },
] as const;

const ACTIVITY_OPTIONS = [
  { value: "all", label: "全部活跃度" },
  { value: "active_only", label: "有调用" },
  { value: "zero_only", label: "0 调用" },
] as const;

const PERSONAL_KEY_OPTIONS = [
  { value: "all", label: "个人 Key：全部" },
  { value: "yes", label: "已配个人 Key" },
  { value: "no", label: "未配个人 Key" },
] as const;

const TRIAL_DECISION_OPTIONS = [
  { value: "", label: "全部体验额决策" },
  { value: "granted", label: "已发体验额" },
  { value: "invite_granted", label: "邀请链接赠额" },
  { value: "duplicate_device", label: "重复设备" },
  { value: "duplicate_fingerprint", label: "重复指纹" },
  { value: "ip_rate_limited", label: "IP 窗口限额" },
  { value: "subnet_rate_limited", label: "网段窗口限额" },
  { value: "pow_invalid", label: "PoW 未通过" },
  { value: "disabled_or_zero", label: "未开放赠送" },
] as const;

export interface AdminAccountsSectionProps {
  currentAdminUserId: string;
  initialQuery?: string;
  busy?: boolean;
  refreshSignal?: number;
  onNavigate: AdminNavigateFn;
  onOpenQuota: (user: AdminAccountRow) => void;
  onToggleStatus: (user: AdminAccountRow) => void;
}

export function AdminAccountsSection({
  currentAdminUserId,
  initialQuery = "",
  busy = false,
  refreshSignal = 0,
  onNavigate,
  onOpenQuota,
  onToggleStatus,
}: AdminAccountsSectionProps) {
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "disabled" | "deleted">("all");
  const [accountType, setAccountType] = useState<"all" | "email" | "guest">("all");
  const [activity, setActivity] = useState<"all" | "active_only" | "zero_only">("all");
  const [hasPersonalKey, setHasPersonalKey] = useState<"all" | "yes" | "no">("all");
  const [trialDecision, setTrialDecision] = useState("");
  const [queryInput, setQueryInput] = useState(initialQuery);
  const [debouncedQuery, setDebouncedQuery] = useState(initialQuery);
  const [sortBy, setSortBy] = useState<AccountSortField>("createdAt");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);

  const [rows, setRows] = useState<AdminAccountRow[]>([]);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const seqRef = useRef(0);
  const prevInitialQueryRef = useRef(initialQuery);

  useEffect(() => {
    if (prevInitialQueryRef.current === initialQuery) return;
    prevInitialQueryRef.current = initialQuery;
    setQueryInput(initialQuery);
    setDebouncedQuery(initialQuery);
    setPage(1);
  }, [initialQuery]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(queryInput.trim());
      setPage(1);
    }, 240);
    return () => window.clearTimeout(timer);
  }, [queryInput]);

  const load = useCallback(async () => {
    const seq = ++seqRef.current;
    setLoading(true);
    setError("");
    try {
      const qs = new URLSearchParams({
        page: String(page),
        pageSize: String(pageSize),
        sortBy,
        sortDir,
      });
      if (statusFilter !== "all") qs.set("status", statusFilter);
      if (accountType !== "all") qs.set("accountType", accountType);
      if (activity !== "all") qs.set("activity", activity);
      if (hasPersonalKey !== "all") qs.set("hasPersonalProvider", hasPersonalKey);
      if (trialDecision) qs.set("trialDecision", trialDecision);
      if (debouncedQuery) qs.set("query", debouncedQuery);

      const res = await websiteApi<{
        accounts: AdminAccountRow[];
        total: number;
        page: number;
        pageSize: number;
        totalPages: number;
      }>(`/v1/admin/accounts?${qs.toString()}`);
      if (seqRef.current !== seq) return;
      setRows(res.accounts);
      setTotal(res.total);
      setTotalPages(Math.max(1, res.totalPages ?? Math.ceil(res.total / pageSize)));
    } catch (cause) {
      if (seqRef.current !== seq) return;
      setError(cause instanceof Error ? cause.message : "读取账号列表失败。");
    } finally {
      if (seqRef.current === seq) setLoading(false);
    }
  }, [page, pageSize, sortBy, sortDir, statusFilter, accountType, activity, hasPersonalKey, trialDecision, debouncedQuery, refreshSignal]);

  useEffect(() => {
    void load();
  }, [load]);

  function toggleSort(field: AccountSortField) {
    if (sortBy === field) {
      setSortDir((prev) => (prev === "desc" ? "asc" : "desc"));
    } else {
      setSortBy(field);
      setSortDir("desc");
    }
    setPage(1);
  }

  function sortIndicator(field: AccountSortField): string {
    if (sortBy !== field) return "↕";
    return sortDir === "desc" ? "↓" : "↑";
  }

  function resetFilters() {
    setStatusFilter("all");
    setAccountType("all");
    setActivity("all");
    setHasPersonalKey("all");
    setTrialDecision("");
    setQueryInput("");
    setDebouncedQuery("");
    setSortBy("createdAt");
    setSortDir("desc");
    setPage(1);
  }

  return (
    <section className="adm-card" aria-label="账号管理">
      <div className="adm-card__head">
        <div>
          <h2 className="adm-card__title">网站账号管理（含已注销全口径）</h2>
          <p className="adm-card__desc">
            支持按邮箱、userId、taskId、requestId、设备码与浏览器指纹统一检索；点击任意行进入该账号的 360° 单用户档案。
          </p>
        </div>
        <button
          type="button"
          className="clew-ui-btn clew-ui-btn--ghost"
          disabled={loading}
          onClick={() => void load()}
        >
          <Icon name="refresh" size={14} />
          <span>刷新</span>
        </button>
      </div>

      {error ? <p className="settings-banner settings-banner--error" role="alert">{error}</p> : null}

      <div className="adm-filter-row">
        <div className="adm-search-input-wrap">
          <Icon name="search" size={14} className="adm-search-input-wrap__icon" />
          <input
            type="search"
            className="adm-search-input-wrap__input"
            aria-label="跨 ID 搜索账号"
            placeholder="搜索邮箱 / userId / taskId / requestId / 设备码 / 指纹码…"
            value={queryInput}
            onChange={(event) => setQueryInput(event.target.value)}
          />
        </div>

        <div className="adm-seg-group" role="radiogroup" aria-label="账号状态筛选">
          {STATUS_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={statusFilter === opt.value}
              className={`adm-seg-btn${statusFilter === opt.value ? " is-active" : ""}`}
              onClick={() => { setStatusFilter(opt.value); setPage(1); }}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <select
          className="adm-compact-select"
          aria-label="账号类型筛选"
          value={accountType}
          onChange={(event) => { setAccountType(event.target.value as "all" | "email" | "guest"); setPage(1); }}
        >
          {TYPE_OPTIONS.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
        </select>

        <select
          className="adm-compact-select"
          aria-label="活跃度筛选"
          value={activity}
          onChange={(event) => { setActivity(event.target.value as "all" | "active_only" | "zero_only"); setPage(1); }}
        >
          {ACTIVITY_OPTIONS.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
        </select>

        <select
          className="adm-compact-select"
          aria-label="个人 Key 状态筛选"
          value={hasPersonalKey}
          onChange={(event) => { setHasPersonalKey(event.target.value as "all" | "yes" | "no"); setPage(1); }}
        >
          {PERSONAL_KEY_OPTIONS.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
        </select>

        <select
          className="adm-compact-select"
          aria-label="体验额防白嫖决策筛选"
          value={trialDecision}
          onChange={(event) => { setTrialDecision(event.target.value); setPage(1); }}
        >
          {TRIAL_DECISION_OPTIONS.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
        </select>

        <button type="button" className="clew-ui-btn clew-ui-btn--ghost" onClick={resetFilters}>
          重置
        </button>
      </div>

      <div className="admin-table-wrap">
        <table className="admin-table">
          <thead>
            <tr>
              <th>账号</th>
              <th>类型 / 防白嫖与设备指纹</th>
              <th>角色 / 个人 Key</th>
              <th>
                <button type="button" className="adm-sort-btn" onClick={() => toggleSort("createdAt")}>
                  <span>创建</span>
                  <span>{sortIndicator("createdAt")}</span>
                </button>
                {" / "}
                <button type="button" className="adm-sort-btn" onClick={() => toggleSort("lastActiveAt")}>
                  <span>最近活跃</span>
                  <span>{sortIndicator("lastActiveAt")}</span>
                </button>
              </th>
              <th>
                <button type="button" className="adm-sort-btn" onClick={() => toggleSort("requestCount")}>
                  <span>调用次</span>
                  <span>{sortIndicator("requestCount")}</span>
                </button>
              </th>
              <th>状态</th>
              <th>
                <button type="button" className="adm-sort-btn" onClick={() => toggleSort("spentCny")}>
                  <span>已用</span>
                  <span>{sortIndicator("spentCny")}</span>
                </button>
                {" / "}
                <button type="button" className="adm-sort-btn" onClick={() => toggleSort("availableCny")}>
                  <span>剩余额度</span>
                  <span>{sortIndicator("availableCny")}</span>
                </button>
              </th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={8}>{loading ? "正在加载账号数据…" : "暂无符合条件的账号记录。"}</td>
              </tr>
            ) : (
              rows.map((user) => {
                const isDeleted = user.status === "deleted" || user.status === "deleting";
                const grantMeta = getTrialGrantDecisionMeta(user.trialGrantDecision);
                return (
                  <tr
                    key={user.userId}
                    className="adm-clickable-row"
                    onClick={() => onNavigate({ tab: "user", userId: user.userId })}
                  >
                    <td>
                      <div style={{ fontWeight: 600 }}>
                        {isDeleted
                          ? `已注销 ${user.userId.slice(0, 12)}`
                          : user.email ?? `访客 ${user.userId.slice(0, 12)}`}
                      </div>
                      <div className="adm-mono">{user.userId}</div>
                    </td>
                    <td>
                      <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                        <StatusBadge tone={user.accountType === "email" ? "accent" : "neutral"}>
                          {user.accountType === "email" ? "邮箱" : user.accountType === "deleted" ? "已注销" : "访客"}
                        </StatusBadge>
                        {grantMeta ? <StatusBadge tone={grantMeta.tone}>{grantMeta.label}</StatusBadge> : null}
                      </div>
                      {user.deviceTag || user.fingerprintTag ? (
                        <div
                          className="adm-mono"
                          style={{ marginTop: "4px" }}
                          title="不可逆 HMAC 前 6 位，相同代表同一浏览器存储/设备指纹"
                        >
                          设备 {user.deviceTag ?? "—"} · 指纹 {user.fingerprintTag ?? "—"}
                        </div>
                      ) : null}
                    </td>
                    <td>
                      <div>{user.role === "admin" ? "管理员" : "普通用户"}</div>
                      <div className="settings-note">
                        {user.hasPersonalProvider ? "已配个人 Key" : "未配个人 Key"}
                      </div>
                    </td>
                    <td style={{ whiteSpace: "nowrap" }}>
                      <div>创建 {formatDateShort(user.createdAt)}</div>
                      <div className="settings-note">
                        活跃 {user.lastActiveAt ? formatDateShort(user.lastActiveAt) : "暂无调用"}
                      </div>
                    </td>
                    <td className="adm-num"><strong>{user.requestCount ?? 0}</strong></td>
                    <td>
                      <StatusBadge
                        tone={user.status === "active" ? "success" : isDeleted ? "neutral" : "danger"}
                        dot={user.status === "active"}
                      >
                        {user.status === "active"
                          ? "正常"
                          : user.status === "disabled"
                            ? "已停用"
                            : user.status === "deleting"
                              ? "注销中"
                              : "已注销"}
                      </StatusBadge>
                    </td>
                    <td className="adm-num">
                      {user.wallet ? (
                        <>
                          <div>
                            已用 ¥{formatCny(user.wallet.spentCny, 4)} / 赠 ¥{formatCny(user.wallet.grantedCny, 4)}
                          </div>
                          <div className="settings-note">
                            剩余 ¥{formatCny(user.wallet.availableCny, 4)}
                            {user.wallet.reservedCny > 0 ? ` · 预留 ¥${formatCny(user.wallet.reservedCny, 4)}` : ""}
                          </div>
                        </>
                      ) : "—"}
                    </td>
                    <td onClick={(event) => event.stopPropagation()}>
                      <div className="settings-row__inline" style={{ gap: "6px" }}>
                        <button
                          type="button"
                          className="clew-ui-btn clew-ui-btn--secondary clew-ui-btn--sm"
                          onClick={() => onNavigate({ tab: "user", userId: user.userId })}
                        >
                          档案
                        </button>
                        <button
                          type="button"
                          className="clew-ui-btn clew-ui-btn--secondary clew-ui-btn--sm"
                          disabled={busy || isDeleted}
                          title={isDeleted ? "已注销账号不可调额" : "调整该账号免费额度"}
                          onClick={() => onOpenQuota(user)}
                        >
                          调额
                        </button>
                        <button
                          type="button"
                          className={`clew-ui-btn clew-ui-btn--sm ${user.status === "active" ? "clew-ui-btn--danger-outline" : "clew-ui-btn--secondary"}`}
                          disabled={busy || isDeleted || user.userId === currentAdminUserId}
                          onClick={() => onToggleStatus(user)}
                        >
                          {user.status === "active" ? "停用" : "恢复"}
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      <AdminPagination
        page={page}
        pageSize={pageSize}
        total={total}
        totalPages={totalPages}
        busy={loading}
        onPageChange={setPage}
        onPageSizeChange={(nextSize) => {
          setPageSize(nextSize);
          setPage(1);
        }}
      />
    </section>
  );
}
