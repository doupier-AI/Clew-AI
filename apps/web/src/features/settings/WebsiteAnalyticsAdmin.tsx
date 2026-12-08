import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AdminAnalyticsReport, AdminAnalyticsSeriesPoint } from "@clew/capture-contracts";
import type { EChartsCoreOption } from "echarts/core";
import { websiteApi } from "../auth/website-session";
import { Icon, StatusBadge } from "../../components/ui";
import {
  formatTelemetryEvent,
  getCallStatusMeta,
  getTrialGrantDecisionMeta,
} from "./usage-labels";
import { ADMIN_CHART_PALETTE, AdminEChart } from "../admin/AdminEChart";
import {
  AdminTimeRangeBar,
  buildTimeRangeQuery,
  type AdminTimeRangeValue,
} from "../admin/AdminTimeRangeBar";
import { formatCny, formatPercent } from "../admin/admin-types";

export function WebsiteAnalyticsAdmin({ refreshSignal = 0 }: { refreshSignal?: number } = {}) {
  const [timeRange, setTimeRange] = useState<AdminTimeRangeValue>({
    range: "30d",
    granularity: "auto",
    from: "",
    to: "",
  });
  const [report, setReport] = useState<AdminAnalyticsReport>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const seqRef = useRef(0);

  const load = useCallback(async () => {
    if (timeRange.range === "custom" && (!timeRange.from || !timeRange.to)) return;
    const seq = ++seqRef.current;
    setLoading(true);
    setError("");
    try {
      const qs = buildTimeRangeQuery(timeRange);
      const data = await websiteApi<AdminAnalyticsReport>(`/v1/admin/analytics?${qs.toString()}`);
      if (seqRef.current !== seq) return;
      setReport(data);
    } catch (cause) {
      if (seqRef.current !== seq) return;
      setError(cause instanceof Error ? cause.message : "读取运营分析数据失败。");
    } finally {
      if (seqRef.current === seq) setLoading(false);
    }
  }, [timeRange]);

  useEffect(() => {
    void load();
  }, [load, refreshSignal]);

  const series: AdminAnalyticsSeriesPoint[] = useMemo(() => {
    if (!report) return [];
    if (report.series && report.series.length > 0) return report.series;
    return report.dailySeries.map((d) => ({
      bucket: d.date,
      label: d.date,
      dau: d.dau,
      newAccounts: d.newAccounts,
      newEmailAccounts: 0,
      newGuestAccounts: d.newAccounts,
      turns: d.turns,
      anomalyTurns: 0,
      d1Rate: null,
      d7Rate: null,
    }));
  }, [report]);

  const growthChartOption: EChartsCoreOption = useMemo(() => {
    const labels = series.map((p) => p.label);
    const hasEmailSplit = series.some((p) => p.newEmailAccounts > 0);
    const showZoom = series.length > 24;
    return {
      animationDuration: 280,
      tooltip: {
        trigger: "axis",
        backgroundColor: "#202426",
        borderColor: "#333637",
        textStyle: { color: "#eceff1", fontSize: 12 },
      },
      legend: {
        top: 0,
        left: 0,
        itemWidth: 12,
        itemHeight: 8,
        textStyle: { color: ADMIN_CHART_PALETTE.muted, fontSize: 11.5 },
      },
      grid: {
        top: 56,
        left: 42,
        right: 46,
        bottom: showZoom ? 54 : 26,
      },
      xAxis: {
        type: "category",
        data: labels,
        axisLine: { lineStyle: { color: ADMIN_CHART_PALETTE.line } },
        axisLabel: { color: ADMIN_CHART_PALETTE.muted, fontSize: 11 },
      },
      yAxis: [
        {
          type: "value",
          name: "人数",
          nameGap: 14,
          nameTextStyle: { color: ADMIN_CHART_PALETTE.muted, fontSize: 11 },
          splitLine: { lineStyle: { color: ADMIN_CHART_PALETTE.line, type: "dashed" } },
          axisLabel: { color: ADMIN_CHART_PALETTE.muted, fontSize: 11 },
        },
        {
          type: "value",
          name: "问答轮次",
          nameGap: 14,
          nameTextStyle: { color: ADMIN_CHART_PALETTE.muted, fontSize: 11 },
          splitLine: { show: false },
          axisLabel: { color: ADMIN_CHART_PALETTE.muted, fontSize: 11 },
        },
      ],
      dataZoom: showZoom
        ? [
            { type: "inside", start: Math.max(0, 100 - Math.round((30 / series.length) * 100)), end: 100 },
            { type: "slider", height: 18, bottom: 6, borderColor: ADMIN_CHART_PALETTE.line },
          ]
        : [],
      series: [
        ...(hasEmailSplit
          ? [
              {
                name: "新建邮箱号",
                type: "bar",
                stack: "new_accounts",
                barMaxWidth: 20,
                itemStyle: { color: ADMIN_CHART_PALETTE.accent, borderRadius: [0, 0, 0, 0] },
                data: series.map((p) => p.newEmailAccounts),
              },
              {
                name: "新建访客号",
                type: "bar",
                stack: "new_accounts",
                barMaxWidth: 20,
                itemStyle: { color: ADMIN_CHART_PALETTE.forkSoft, borderColor: ADMIN_CHART_PALETTE.fork, borderWidth: 1 },
                data: series.map((p) => p.newGuestAccounts),
              },
            ]
          : [
              {
                name: "新建账号",
                type: "bar",
                barMaxWidth: 20,
                itemStyle: { color: ADMIN_CHART_PALETTE.forkSoft, borderColor: ADMIN_CHART_PALETTE.fork, borderWidth: 1 },
                data: series.map((p) => p.newAccounts),
              },
            ]),
        {
          name: "活跃用户 (DAU)",
          type: "line",
          smooth: 0.2,
          symbolSize: 5,
          lineStyle: { width: 2.2, color: ADMIN_CHART_PALETTE.ink },
          itemStyle: { color: ADMIN_CHART_PALETTE.ink },
          data: series.map((p) => p.dau),
        },
        {
          name: "问答轮次",
          type: "line",
          yAxisIndex: 1,
          smooth: 0.2,
          symbolSize: 5,
          lineStyle: { width: 2, color: ADMIN_CHART_PALETTE.success, type: "dashed" },
          itemStyle: { color: ADMIN_CHART_PALETTE.success },
          data: series.map((p) => p.turns),
        },
      ],
    };
  }, [series]);

  const retentionAndAnomalyOption: EChartsCoreOption = useMemo(() => {
    const labels = series.map((p) => p.label);
    const showZoom = series.length > 24;
    return {
      animationDuration: 280,
      tooltip: {
        trigger: "axis",
        backgroundColor: "#202426",
        borderColor: "#333637",
        textStyle: { color: "#eceff1", fontSize: 12 },
      },
      legend: {
        top: 0,
        left: 0,
        itemWidth: 12,
        itemHeight: 8,
        textStyle: { color: ADMIN_CHART_PALETTE.muted, fontSize: 11.5 },
      },
      grid: {
        top: 56,
        left: 44,
        right: 44,
        bottom: showZoom ? 54 : 26,
      },
      xAxis: {
        type: "category",
        data: labels,
        axisLine: { lineStyle: { color: ADMIN_CHART_PALETTE.line } },
        axisLabel: { color: ADMIN_CHART_PALETTE.muted, fontSize: 11 },
      },
      yAxis: [
        {
          type: "value",
          name: "留存率 %",
          nameGap: 14,
          min: 0,
          max: 100,
          nameTextStyle: { color: ADMIN_CHART_PALETTE.muted, fontSize: 11 },
          splitLine: { lineStyle: { color: ADMIN_CHART_PALETTE.line, type: "dashed" } },
          axisLabel: { color: ADMIN_CHART_PALETTE.muted, fontSize: 11, formatter: "{value}%" },
        },
        {
          type: "value",
          name: "异常轮次",
          nameGap: 14,
          nameTextStyle: { color: ADMIN_CHART_PALETTE.muted, fontSize: 11 },
          splitLine: { show: false },
          axisLabel: { color: ADMIN_CHART_PALETTE.muted, fontSize: 11 },
        },
      ],
      dataZoom: showZoom
        ? [
            { type: "inside", start: Math.max(0, 100 - Math.round((30 / series.length) * 100)), end: 100 },
            { type: "slider", height: 18, bottom: 6, borderColor: ADMIN_CHART_PALETTE.line },
          ]
        : [],
      series: [
        {
          name: "次日留存 D1 (%)",
          type: "line",
          smooth: 0.2,
          connectNulls: true,
          symbolSize: 5,
          lineStyle: { width: 2.2, color: ADMIN_CHART_PALETTE.accent },
          itemStyle: { color: ADMIN_CHART_PALETTE.accent },
          data: series.map((p) => (p.d1Rate !== null ? Number((p.d1Rate * 100).toFixed(1)) : null)),
        },
        {
          name: "7 日留存 D7 (%)",
          type: "line",
          smooth: 0.2,
          connectNulls: true,
          symbolSize: 5,
          lineStyle: { width: 2.2, color: ADMIN_CHART_PALETTE.fork },
          itemStyle: { color: ADMIN_CHART_PALETTE.fork },
          data: series.map((p) => (p.d7Rate !== null ? Number((p.d7Rate * 100).toFixed(1)) : null)),
        },
        {
          name: "异常问答轮次",
          type: "bar",
          yAxisIndex: 1,
          barMaxWidth: 16,
          itemStyle: { color: "rgba(178, 73, 60, 0.35)", borderColor: ADMIN_CHART_PALETTE.danger, borderWidth: 1 },
          data: series.map((p) => p.anomalyTurns),
        },
      ],
    };
  }, [series]);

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
      {/* 顶部时间窗口控制器 */}
      <section className="adm-card" aria-label="运营分析时间区间控制">
        <div className="adm-card__head">
          <div>
            <h2 className="adm-card__title">长周期运营观测与留存分析</h2>
            <p className="adm-card__desc">
              结合永久日级滚动汇总表与历史调用回溯，支持跨季度、跨年及全历史运营趋势分析；自动切换按日/按周/按月聚合，保持图表清晰可读。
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

        <AdminTimeRangeBar
          value={timeRange}
          resolvedGranularity={report?.granularity}
          earliestDataDate={report?.earliestDataDate}
          ariaLabel="运营分析时间区间"
          onChange={setTimeRange}
        />

        {error ? <p className="settings-banner settings-banner--error" role="alert">{error}</p> : null}
      </section>

      {!report ? (
        <section className="adm-card" role="status">
          <p className="settings-note">正在汇总多年运营漏斗、留存曲线与防白嫖统计…</p>
        </section>
      ) : (
        <>
          {/* 核心活跃与留存 KPI */}
          <div className="adm-kpi-grid adm-kpi-grid--5">
            <div className="adm-kpi-card">
              <span className="adm-kpi-card__label">DAU / WAU / MAU</span>
              <span className="adm-kpi-card__value">
                {report.engagement.dau} / {report.engagement.wau} / {report.engagement.mau ?? "—"}
              </span>
              <span className="adm-kpi-card__sub">
                粘性 DAU/MAU {formatPercent(report.engagement.dauMauRatio)} · 区间活跃 {report.engagement.windowActiveUsers} 人
              </span>
            </div>

            <div className="adm-kpi-card">
              <span className="adm-kpi-card__label">单轮即走率</span>
              <span className="adm-kpi-card__value">
                {formatPercent(report.engagement.singleTurnBounceRate)}
              </span>
              <span className="adm-kpi-card__sub">
                仅问 1 次 {report.engagement.singleTurnUsers} / 提问用户 {report.engagement.totalQuestionUsersInWindow}
              </span>
            </div>

            <div className="adm-kpi-card">
              <span className="adm-kpi-card__label">次日留存（D1）</span>
              <span className="adm-kpi-card__value">
                {formatPercent(report.engagement.nextDayRetention.rate)}
              </span>
              <span className="adm-kpi-card__sub">
                留存 {report.engagement.nextDayRetention.retainedUsers} / 队列 {report.engagement.nextDayRetention.cohortUsers}
              </span>
            </div>

            <div className="adm-kpi-card">
              <span className="adm-kpi-card__label">7 日 / 30 日留存</span>
              <span className="adm-kpi-card__value">
                {formatPercent(report.engagement.day7Retention.rate)} / {formatPercent(report.engagement.day30Retention?.rate ?? null)}
              </span>
              <span className="adm-kpi-card__sub">
                D7 {report.engagement.day7Retention.retainedUsers}/{report.engagement.day7Retention.cohortUsers}
                {report.engagement.day30Retention
                  ? ` · D30 ${report.engagement.day30Retention.retainedUsers}/${report.engagement.day30Retention.cohortUsers}`
                  : ""}
              </span>
            </div>

            <div className="adm-kpi-card">
              <span className="adm-kpi-card__label">耗尽 → 个人 Key 转化</span>
              <span className="adm-kpi-card__value">
                {formatPercent(report.engagement.exhaustedToPersonalKey.rate)}
              </span>
              <span className="adm-kpi-card__sub">
                已配个人 Key {report.engagement.exhaustedToPersonalKey.convertedUsers} / 耗尽 {report.engagement.exhaustedToPersonalKey.exhaustedUsers}
              </span>
            </div>
          </div>

          {/* 交互式趋势看板（ECharts + DataZoom） */}
          <div className="adm-grid-2">
            <section className="adm-card" aria-label="活跃用户、新增账号与问答趋势图">
              <div className="adm-card__head">
                <div>
                  <h3 className="adm-card__title">活跃用户（DAU）、新增账号与问答轮次趋势</h3>
                  <p className="adm-card__desc">支持鼠标滚轮/底部滑块缩放任意时间区间，对比邮箱注册与访客增长结构。</p>
                </div>
              </div>
              <AdminEChart
                option={growthChartOption}
                height={300}
                empty={series.length === 0}
                ariaLabel="活跃用户、新增账号与问答轮次趋势图"
              />
            </section>

            <section className="adm-card" aria-label="留存曲线与异常轮次监控">
              <div className="adm-card__head">
                <div>
                  <h3 className="adm-card__title">D1 / D7 留存曲线与异常问答趋势</h3>
                  <p className="adm-card__desc">同步观测长期留存健康度与异常问答波动（失败/慢响应/截断/工具降级）。</p>
                </div>
              </div>
              <AdminEChart
                option={retentionAndAnomalyOption}
                height={300}
                empty={series.length === 0}
                ariaLabel="留存曲线与异常问答趋势图"
              />
            </section>
          </div>

          {/* 5 层运营去噪漏斗 + 核心功能采用率 */}
          <div className="adm-grid-2">
            <section className="adm-card" aria-label="运营去噪漏斗">
              <div className="adm-card__head">
                <div>
                  <h2 className="adm-card__title">5 层运营去噪漏斗</h2>
                  <p className="adm-card__desc">
                    自动剔除同设备多游客号噪音，衡量真实访客到深度留存与绑定的转化效率。
                  </p>
                </div>
              </div>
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
                          <strong>{step.value.toLocaleString("zh-CN")}</strong>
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
            </section>

            <section className="adm-card" aria-label="核心功能采用率">
              <div className="adm-card__head">
                <div>
                  <h2 className="adm-card__title">核心功能采用率</h2>
                  <p className="adm-card__desc">
                    按区间内活跃用户数（{report.engagement.windowActiveUsers} 人）计算各核心产品能力触达率。
                  </p>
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
                    {report.featureAdoption.length === 0 ? (
                      <tr><td colSpan={4}>区间内暂无功能使用记录。</td></tr>
                    ) : (
                      report.featureAdoption.map((row) => (
                        <tr key={row.eventType}>
                          <td>{formatTelemetryEvent(row.eventType)}</td>
                          <td className="adm-num">{row.users}</td>
                          <td className="adm-num">{row.events}</td>
                          <td className="adm-num"><strong>{formatPercent(row.adoptionRate)}</strong></td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          </div>

          {/* 新增隐藏数据透出：防白嫖决策分布 + 调用终态与拦截码分布 */}
          <div className="adm-grid-2">
            <section className="adm-card" aria-label="防白嫖决策分布">
              <div className="adm-card__head">
                <div>
                  <h2 className="adm-card__title">防白嫖与体验额发放决策分布</h2>
                  <p className="adm-card__desc">
                    来自 <code>website_trial_grants</code> 审计表，量化去重拦截、PoW 校验、限流与邀请直通的真实占比。
                  </p>
                </div>
              </div>
              <div className="admin-table-wrap">
                <table className="admin-table">
                  <thead>
                    <tr>
                      <th>决策结果</th>
                      <th>命中次数</th>
                      <th>发放金额</th>
                    </tr>
                  </thead>
                  <tbody>
                    {!report.antiAbuseDecisions || report.antiAbuseDecisions.length === 0 ? (
                      <tr><td colSpan={3}>区间内暂无体验额发放/拦截决策记录。</td></tr>
                    ) : (
                      report.antiAbuseDecisions.map((item) => {
                        const meta = getTrialGrantDecisionMeta(item.decision);
                        return (
                          <tr key={item.decision}>
                            <td>
                              {meta ? (
                                <StatusBadge tone={meta.tone}>{meta.label}</StatusBadge>
                              ) : (
                                <span className="adm-mono">{item.decision}</span>
                              )}
                            </td>
                            <td className="adm-num"><strong>{item.count.toLocaleString("zh-CN")}</strong></td>
                            <td className="adm-num">¥{formatCny(item.grantedCny, 4)}</td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </section>

            <section className="adm-card" aria-label="调用终态与拦截原因分布">
              <div className="adm-card__head">
                <div>
                  <h2 className="adm-card__title">调用终态与拦截原因码分布</h2>
                  <p className="adm-card__desc">
                    来自 <code>usage_requests</code> 全量正式调用统计，快速定位上游报错、额度截断与本地拦截热点。
                  </p>
                </div>
              </div>
              <div className="admin-table-wrap">
                <table className="admin-table">
                  <thead>
                    <tr>
                      <th>终态</th>
                      <th>原因码 (reasonCode)</th>
                      <th>次数</th>
                    </tr>
                  </thead>
                  <tbody>
                    {!report.callStatusBreakdown || report.callStatusBreakdown.length === 0 ? (
                      <tr><td colSpan={3}>区间内暂无正式调用终态记录。</td></tr>
                    ) : (
                      report.callStatusBreakdown.map((item, idx) => {
                        const meta = getCallStatusMeta(item.status);
                        return (
                          <tr key={`${item.status}:${item.reasonCode ?? ""}:${idx}`}>
                            <td><StatusBadge tone={meta.tone}>{meta.label}</StatusBadge></td>
                            <td className="adm-mono">{item.reasonCode ?? "—"}</td>
                            <td className="adm-num"><strong>{item.count.toLocaleString("zh-CN")}</strong></td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        </>
      )}
    </div>
  );
}
