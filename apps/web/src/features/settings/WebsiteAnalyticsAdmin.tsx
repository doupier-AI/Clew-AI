import { useCallback, useEffect, useRef, useState } from "react";
import type { AdminAnalyticsReport } from "@clew/capture-contracts";
import { websiteApi } from "../auth/website-session";
import { Icon, SegmentedControl } from "../../components/ui";
import { formatTelemetryEvent } from "./usage-labels";

const ANALYTICS_DAYS_OPTIONS = [
  { value: "7", label: "近 7 天" },
  { value: "30", label: "近 30 天" },
] as const;

function formatPercent(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return "—";
  return `${(rate * 100).toFixed(1)}%`;
}

export function WebsiteAnalyticsAdmin() {
  const [days, setDays] = useState<"7" | "30">("7");
  const [report, setReport] = useState<AdminAnalyticsReport>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const seqRef = useRef(0);

  const load = useCallback(async () => {
    const seq = ++seqRef.current;
    setLoading(true);
    setError("");
    try {
      const data = await websiteApi<AdminAnalyticsReport>(`/v1/admin/analytics?days=${days}`);
      if (seqRef.current !== seq) return;
      setReport(data);
    } catch (cause) {
      if (seqRef.current !== seq) return;
      setError(cause instanceof Error ? cause.message : "读取运营分析数据失败。");
    } finally {
      if (seqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [days]);

  useEffect(() => {
    void load();
  }, [load]);

  const funnelSteps = report
    ? [
        {
          key: "totalAccounts",
          label: "1. 总建号数",
          value: report.funnel.totalAccounts,
          hint: "区间内新建的访客与邮箱账号总数",
        },
        {
          key: "estimatedUniqueDevices",
          label: "2. 去重设备估算",
          value: report.funnel.estimatedUniqueDevices,
          hint: "按设备标识与浏览器指纹 HMAC 去重合并",
        },
        {
          key: "activeQuestionUsers",
          label: "3. 有效提问用户",
          value: report.funnel.activeQuestionUsers,
          hint: "至少完成 1 次真实问答的建号用户",
        },
        {
          key: "multiTurnUsers",
          label: "4. 多轮留存用户",
          value: report.funnel.multiTurnUsers,
          hint: "提问 ≥ 2 次的深度使用用户",
        },
        {
          key: "emailOrPersonalKeyUsers",
          label: "5. 绑定邮箱 / 个人 Key",
          value: report.funnel.emailOrPersonalKeyUsers,
          hint: `绑定邮箱 ${report.funnel.emailUsers} · 配置个人 Key ${report.funnel.personalKeyUsers}`,
        },
      ]
    : [];

  const funnelMax = Math.max(1, report?.funnel.totalAccounts ?? 0);

  return (
    <div className="settings-stack">
      <section className="settings-card" aria-label="运营去噪漏斗">
        <div className="settings-card__head">
          <div>
            <h2 className="settings-card__title">5 层运营去噪漏斗</h2>
            <p className="settings-card__desc">
              基于中央账本与轻量遥测库统计，不打开任何单用户内容数据库；自动去重同设备多游客号噪音。
            </p>
          </div>
          <div className="settings-row__inline" style={{ gap: "8px", flexWrap: "wrap" }}>
            <SegmentedControl
              value={days}
              options={ANALYTICS_DAYS_OPTIONS}
              ariaLabel="运营分析统计天数"
              onChange={setDays}
            />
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
        </div>

        {error ? <p className="settings-banner settings-banner--error" role="alert">{error}</p> : null}

        {!report ? (
          <p className="settings-note" role="status">正在汇总运营去噪漏斗与留存指标…</p>
        ) : (
          <div className="admin-funnel-list">
            {funnelSteps.map((step, index) => {
              const isLayer5 = step.key === "emailOrPersonalKeyUsers";
              const baseDenom = isLayer5
                ? report.funnel.estimatedUniqueDevices
                : index > 0
                  ? funnelSteps[index - 1]!.value
                  : step.value;
              const rateLabel = isLayer5 ? "占去重设备" : "较上层";
              const stepRate = index === 0 ? null : baseDenom > 0 ? step.value / baseDenom : null;
              const widthPct = Math.min(100, Math.round((step.value / funnelMax) * 100));
              return (
                <div key={step.key} className="admin-funnel-row">
                  <div className="admin-funnel-row__head">
                    <div>
                      <span className="admin-funnel-row__label">{step.label}</span>
                      <span className="settings-note" style={{ marginLeft: "8px" }}>{step.hint}</span>
                    </div>
                    <div className="admin-funnel-row__nums">
                      <strong>{step.value.toLocaleString()}</strong>
                      {stepRate !== null ? (
                        <span className="settings-note">（{rateLabel} {formatPercent(stepRate)}）</span>
                      ) : null}
                    </div>
                  </div>
                  <div className="admin-funnel-track" aria-hidden="true">
                    <span
                      className="admin-funnel-track__fill"
                      style={{ width: `${step.value > 0 ? Math.max(2, widthPct) : 0}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {report ? (
        <>
          <section className="settings-card" aria-label="活跃、留存与转化">
            <div className="settings-card__head">
              <div>
                <h2 className="settings-card__title">活跃、留存与个人 Key 转化</h2>
                <p className="settings-card__desc">
                  覆盖所有渠道（平台免费额度、个人 API Key 与订阅通道）的真实活跃与留存表现。
                </p>
              </div>
            </div>

            <div className="admin-kpi-grid">
              <div className="admin-kpi-card">
                <span className="admin-kpi-card__label">DAU / WAU</span>
                <span className="admin-kpi-card__value">
                  {report.engagement.dau} / {report.engagement.wau}
                </span>
                <span className="admin-kpi-card__sub">
                  近 {report.days} 天累计活跃 {report.engagement.windowActiveUsers} 人
                </span>
              </div>

              <div className="admin-kpi-card">
                <span className="admin-kpi-card__label">单轮即走率</span>
                <span className="admin-kpi-card__value">
                  {formatPercent(report.engagement.singleTurnBounceRate)}
                </span>
                <span className="admin-kpi-card__sub">
                  仅提问 1 次 {report.engagement.singleTurnUsers} / 提问用户 {report.engagement.totalQuestionUsersInWindow}
                </span>
              </div>

              <div className="admin-kpi-card">
                <span className="admin-kpi-card__label">次日留存（D1）</span>
                <span className="admin-kpi-card__value">
                  {formatPercent(report.engagement.nextDayRetention.rate)}
                </span>
                <span className="admin-kpi-card__sub">
                  留存 {report.engagement.nextDayRetention.retainedUsers} / 队列 {report.engagement.nextDayRetention.cohortUsers}
                </span>
              </div>

              <div className="admin-kpi-card">
                <span className="admin-kpi-card__label">7 日留存（D7）</span>
                <span className="admin-kpi-card__value">
                  {formatPercent(report.engagement.day7Retention.rate)}
                </span>
                <span className="admin-kpi-card__sub">
                  留存 {report.engagement.day7Retention.retainedUsers} / 队列 {report.engagement.day7Retention.cohortUsers}
                </span>
              </div>

              <div className="admin-kpi-card">
                <span className="admin-kpi-card__label">额度耗尽 → 个人 Key 转化</span>
                <span className="admin-kpi-card__value">
                  {formatPercent(report.engagement.exhaustedToPersonalKey.rate)}
                </span>
                <span className="admin-kpi-card__sub">
                  已配个人 Key {report.engagement.exhaustedToPersonalKey.convertedUsers} / 耗尽免费额 {report.engagement.exhaustedToPersonalKey.exhaustedUsers}
                </span>
              </div>
            </div>
          </section>

          <div className="admin-metrics-split">
            <section className="settings-card" aria-label="核心功能采用率">
              <div className="settings-card__head">
                <div>
                  <h2 className="settings-card__title">核心功能采用率</h2>
                  <p className="settings-card__desc">按区间内活跃用户数（{report.engagement.windowActiveUsers}）统计各功能触达比例。</p>
                </div>
              </div>
              <div className="admin-table-wrap">
                <table className="admin-table">
                  <thead>
                    <tr>
                      <th>核心功能</th>
                      <th>使用人数</th>
                      <th>触发次数</th>
                      <th>采用率</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.featureAdoption.map((row) => (
                      <tr key={row.eventType}>
                        <td>{formatTelemetryEvent(row.eventType)}</td>
                        <td>{row.users}</td>
                        <td>{row.events}</td>
                        <td>{formatPercent(row.adoptionRate)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            <section className="settings-card" aria-label="每日活跃与问答明细">
              <div className="settings-card__head">
                <div>
                  <h2 className="settings-card__title">每日活跃与问答趋势</h2>
                  <p className="settings-card__desc">按 UTC 自然日汇总新建账号、DAU 与问答总轮次（含注销匿名计数）。</p>
                </div>
              </div>
              <div className="admin-table-wrap">
                <table className="admin-table">
                  <thead>
                    <tr>
                      <th>日期</th>
                      <th>DAU</th>
                      <th>新建账号</th>
                      <th>问答轮次</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.dailySeries
                      .slice()
                      .reverse()
                      .map((day) => (
                        <tr key={day.date}>
                          <td style={{ fontFamily: "var(--font-mono)" }}>{day.date}</td>
                          <td>{day.dau}</td>
                          <td>{day.newAccounts}</td>
                          <td>{day.turns}</td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        </>
      ) : null}
    </div>
  );
}
