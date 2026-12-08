// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AdminAnalyticsReport,
  AdminAuditSessionsPage,
  AdminConversationsPage,
  AdminDiagnosticBundle,
  AdminSessionTreeResponse,
} from "@clew/capture-contracts";

const mockWebsiteApi = vi.fn();

vi.mock("../auth/website-session", () => ({
  websiteApi: (...args: unknown[]) => mockWebsiteApi(...args),
}));

vi.mock("../auth/WebsiteSession", () => ({
  useWebsiteAccount: () => ({
    user: { id: "admin-1", email: "admin@example.com", guest: false, emailAvailable: true, role: "admin" },
    leave: vi.fn(),
    refresh: vi.fn(),
  }),
}));

import { WebsiteAdminPage } from "./WebsiteAdminPage";
import { WebsiteAnalyticsAdmin } from "./WebsiteAnalyticsAdmin";
import { WebsiteConversationsAdmin } from "./WebsiteConversationsAdmin";
import { WebsiteUsageAdmin } from "./WebsiteUsageAdmin";

afterEach(() => {
  cleanup();
  mockWebsiteApi.mockReset();
});

const SAMPLE_ANALYTICS: AdminAnalyticsReport = {
  days: 30,
  range: "30d",
  granularity: "day",
  earliestDataDate: "2025-06-01",
  from: "2026-11-05T00:00:00.000Z",
  to: "2026-12-04T15:00:00.000Z",
  funnel: {
    totalAccounts: 20,
    estimatedUniqueDevices: 14,
    activeQuestionUsers: 9,
    multiTurnUsers: 5,
    emailOrPersonalKeyUsers: 4,
    emailUsers: 3,
    personalKeyUsers: 2,
  },
  engagement: {
    dau: 4,
    wau: 10,
    mau: 16,
    dauMauRatio: 0.25,
    windowActiveUsers: 10,
    singleTurnUsers: 4,
    totalQuestionUsersInWindow: 9,
    singleTurnBounceRate: 4 / 9,
    nextDayRetention: { cohortUsers: 6, retainedUsers: 3, rate: 0.5 },
    day7Retention: { cohortUsers: 4, retainedUsers: 1, rate: 0.25 },
    day30Retention: { cohortUsers: 5, retainedUsers: 2, rate: 0.4 },
    exhaustedToPersonalKey: { exhaustedUsers: 4, convertedUsers: 2, rate: 0.5 },
  },
  dailySeries: [
    { date: "2026-12-03", dau: 3, newAccounts: 4, turns: 12 },
    { date: "2026-12-04", dau: 4, newAccounts: 2, turns: 15 },
  ],
  series: [
    {
      bucket: "2026-12-03",
      label: "2026-12-03",
      dau: 3,
      newAccounts: 4,
      newEmailAccounts: 1,
      newGuestAccounts: 3,
      turns: 12,
      anomalyTurns: 1,
      d1Rate: 0.5,
      d7Rate: 0.25,
    },
    {
      bucket: "2026-12-04",
      label: "2026-12-04",
      dau: 4,
      newAccounts: 2,
      newEmailAccounts: 1,
      newGuestAccounts: 1,
      turns: 15,
      anomalyTurns: 0,
      d1Rate: 0.5,
      d7Rate: 0.25,
    },
  ],
  featureAdoption: [
    { eventType: "direct_chat", users: 9, events: 27, adoptionRate: 0.9 },
    { eventType: "visualization", users: 3, events: 5, adoptionRate: 0.3 },
  ],
  antiAbuseDecisions: [
    { decision: "granted", count: 12, grantedCny: 24 },
    { decision: "duplicate_fingerprint", count: 3, grantedCny: 0 },
  ],
  callStatusBreakdown: [
    { status: "completed", reasonCode: null, count: 42 },
    { status: "local_rejected", reasonCode: "quota_exhausted", count: 5 },
  ],
};

const SAMPLE_SESSIONS: AdminAuditSessionsPage = {
  items: [
    {
      sessionId: "sess-1",
      userId: "user-1234567890",
      accountLabel: "al***@example.com",
      accountType: "email",
      title: "量子纠缠研究",
      turnCount: 2,
      directChatCount: 1,
      explanationCount: 1,
      nodeCount: 2,
      anomalyCount: 1,
      anomalies: ["regenerated"],
      models: ["deepseek-chat"],
      fundingSources: ["personal"],
      firstSubmittedAt: "2026-12-04T12:00:00.000Z",
      lastSubmittedAt: "2026-12-04T12:05:00.000Z",
      latestPromptPreview: "解释一下量子纠缠",
      hasLiveWorkspace: true,
      source: "telemetry",
    },
  ],
  total: 1,
  page: 1,
  pageSize: 20,
  totalPages: 1,
};

const SAMPLE_TREE: AdminSessionTreeResponse = {
  sessionId: "sess-1",
  userId: "user-1234567890",
  accountLabel: "al***@example.com",
  accountType: "email",
  title: "量子纠缠研究",
  sessionStatus: "active",
  source: "workspace_live",
  hasDocument: false,
  createdAt: "2026-12-04T12:00:00.000Z",
  updatedAt: "2026-12-04T12:05:00.000Z",
  nodes: [
    {
      nodeId: "node-root",
      parentNodeId: null,
      nodeKind: "root",
      title: "主线讨论",
      status: "active",
      createdAt: "2026-12-04T12:00:00.000Z",
      updatedAt: "2026-12-04T12:05:00.000Z",
      turnCount: 1,
      explanationCount: 1,
      anomalyCount: 0,
      anomalies: [],
    },
    {
      nodeId: "node-child",
      parentNodeId: "node-root",
      nodeKind: "focus",
      title: "贝尔不等式深挖",
      status: "active",
      createdAt: "2026-12-04T12:03:00.000Z",
      updatedAt: "2026-12-04T12:05:00.000Z",
      originSelectionText: "贝尔不等式",
      turnCount: 0,
      explanationCount: 0,
      anomalyCount: 0,
      anomalies: [],
    },
  ],
  turnsByNode: {
    "node-root": [
      {
        id: "task-1:2",
        taskId: "task-1",
        nodeId: "node-root",
        inputMessageId: "m-in-1",
        outputMessageId: "m-out-1",
        generationAttempt: 2,
        purpose: "direct_chat",
        fundingSource: "personal",
        model: "deepseek-chat",
        status: "completed",
        submittedAt: "2026-12-04T12:00:00.000Z",
        completedAt: "2026-12-04T12:00:05.000Z",
        ttftMs: 1000,
        latencyMs: 5000,
        promptText: "解释一下量子纠缠",
        promptTruncated: false,
        responseText: "## 核心结论\n\n量子纠缠是指两个或多个粒子之间的量子态相互关联。",
        responseTruncated: false,
        anomalies: ["regenerated"],
        physicalRequestIds: ["req-abc-123"],
        explanations: [
          {
            id: "tp-1",
            taskId: "task-tp-1",
            kind: "term_preview",
            nodeId: "node-root",
            messageId: "m-out-1",
            markerText: "贝尔不等式",
            questionText: null,
            content: "贝尔不等式用于检验局域隐变量理论。",
            contentTruncated: false,
            status: "completed",
            model: "deepseek-flash",
            fundingSource: "platform",
            submittedAt: "2026-12-04T12:01:00.000Z",
            completedAt: "2026-12-04T12:01:02.000Z",
            ttftMs: 300,
            latencyMs: 2000,
            grownNodeId: "node-child",
            anomalies: [],
            physicalRequestIds: [],
          },
        ],
      },
    ],
    "node-child": [],
  },
  nodeExplanationsByNode: {},
};

const SAMPLE_CONVERSATIONS: AdminConversationsPage = {
  items: [
    {
      id: "task-1:2",
      userId: "user-1234567890",
      accountLabel: "al***@example.com",
      accountType: "email",
      sessionId: "sess-1",
      nodeId: "node-root",
      taskId: "task-1",
      generationAttempt: 2,
      purpose: "direct_chat",
      fundingSource: "personal",
      model: "deepseek-chat",
      submittedAt: "2026-12-04T12:00:00.000Z",
      firstByteAt: "2026-12-04T12:00:01.000Z",
      completedAt: "2026-12-04T12:00:05.000Z",
      latencyMs: 5000,
      ttftMs: 1000,
      status: "completed",
      promptText: "解释一下量子纠缠",
      promptTruncated: false,
      responseText: "量子纠缠是指两个或多个粒子之间的量子态相互关联。",
      responseTruncated: false,
      anomalies: ["regenerated", "tools_degraded"],
    },
  ],
  total: 1,
  nextCursor: null,
  hasMore: false,
  page: 1,
  pageSize: 20,
  totalPages: 1,
};

const SAMPLE_DIAGNOSTIC: AdminDiagnosticBundle = {
  schemaVersion: 1,
  generatedAt: "2026-12-04T12:05:00.000Z",
  lookup: { userId: "user-1234567890", taskId: "task-1", physicalRequestId: null },
  account: {
    userId: "user-1234567890",
    accountLabel: "al***@example.com",
    accountType: "email",
    status: "active",
    hasPersonalProvider: true,
  },
  telemetryTurn: null,
  timeline: {
    submittedAt: "2026-12-04T12:00:00.000Z",
    startedAt: "2026-12-04T12:00:00.000Z",
    firstByteAt: "2026-12-04T12:00:01.000Z",
    firstContentAt: "2026-12-04T12:00:01.200Z",
    completedAt: "2026-12-04T12:00:05.000Z",
    ttftMs: 1000,
    totalLatencyMs: 5000,
  },
  userDatabaseAvailable: true,
  executionSnapshot: null,
  physicalRequests: [],
};

describe("管理台整体重构：运营分析、会话树问答审计、抽屉式费用对账与工作台壳", () => {
  it("WebsiteAnalyticsAdmin 支持多周期与粒度切换，展示 DAU/WAU/MAU、漏斗、防白嫖决策与终态分布", async () => {
    mockWebsiteApi.mockResolvedValue(SAMPLE_ANALYTICS);
    render(<WebsiteAnalyticsAdmin />);

    await waitFor(() => {
      expect(screen.getByText("5 层运营去噪漏斗")).toBeTruthy();
      expect(screen.getByText("2. 去重设备估算")).toBeTruthy();
      expect(screen.getByText("4 / 10 / 16")).toBeTruthy();
      expect(screen.getByText("可视化产出（Viz / Mermaid）")).toBeTruthy();
      expect(screen.getByText("防白嫖与体验额发放决策分布")).toBeTruthy();
      expect(screen.getByText("重复指纹")).toBeTruthy();
      expect(screen.getByText("quota_exhausted")).toBeTruthy();
    });
    expect(mockWebsiteApi).toHaveBeenCalledWith("/v1/admin/analytics?range=30d");

    fireEvent.click(screen.getByRole("radio", { name: "近 1 年" }));
    await waitFor(() => {
      expect(mockWebsiteApi).toHaveBeenCalledWith("/v1/admin/analytics?range=1y");
    });

    fireEvent.click(screen.getByRole("radio", { name: "按月" }));
    await waitFor(() => {
      expect(mockWebsiteApi).toHaveBeenCalledWith("/v1/admin/analytics?range=1y&granularity=month");
    });
  });

  it("WebsiteConversationsAdmin 默认按会话节点树浏览（含内嵌划词解释与生长跳转），并支持按轮次复制 AI 诊断包", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    mockWebsiteApi.mockImplementation(async (url: string) => {
      if (url.startsWith("/v1/admin/conversations") && url.includes("mode=sessions")) return SAMPLE_SESSIONS;
      if (url.startsWith("/v1/admin/conversations") && url.includes("mode=turns")) return SAMPLE_CONVERSATIONS;
      if (url.startsWith("/v1/admin/sessions/tree")) return SAMPLE_TREE;
      if (url.startsWith("/v1/admin/diagnostics/export")) return SAMPLE_DIAGNOSTIC;
      throw new Error(`Unexpected URL: ${url}`);
    });

    render(<WebsiteConversationsAdmin />);

    await waitFor(() => {
      expect(screen.getByText("量子纠缠研究")).toBeTruthy();
      expect(screen.getByText("al***@example.com")).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: "补录历史数据" })).toBeNull();

    // Open session node tree modal
    fireEvent.click(screen.getByRole("button", { name: "节点树阅读" }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "会话节点树阅读器" })).toBeTruthy();
      expect(screen.getAllByText("主线讨论").length).toBeGreaterThanOrEqual(1);
      expect(screen.getByText("贝尔不等式深挖")).toBeTruthy();
      expect(screen.getByText("本轮内嵌划词 / 术语解释（1）")).toBeTruthy();
      expect(screen.getByText("贝尔不等式用于检验局域隐变量理论。")).toBeTruthy();
      expect(screen.getAllByRole("button", { name: "下载" }).length).toBeGreaterThanOrEqual(2);
    });

    // Close modal & switch to flat turns mode to verify diagnostic bundle export
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    fireEvent.click(screen.getByRole("radio", { name: "按单条轮次" }));
    await waitFor(() => {
      expect(screen.getAllByText("工具降级").length).toBeGreaterThanOrEqual(1);
    });

    fireEvent.click(screen.getByRole("button", { name: "详情" }));
    fireEvent.click(screen.getByRole("button", { name: "一键复制 AI 诊断包（JSON）" }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    expect(mockWebsiteApi).toHaveBeenCalledWith(
      "/v1/admin/diagnostics/export?userId=user-1234567890&taskId=task-1&generationAttempt=2",
    );
  });

  it("WebsiteUsageAdmin 支持分类页签、服务端分页、右侧固定详情抽屉与受保护的二次确认退款", async () => {
    const sampleRow = {
      physicalRequestId: "req-refund-001",
      instanceId: "inst-1",
      userId: "user-alice-1",
      accountEmail: "alice@example.com",
      workflowRunId: "task-alice-1",
      requestedModel: "deepseek-flash",
      purpose: "direct_chat",
      fundingSource: "platform",
      status: "completed",
      createdAt: "2026-12-07T10:00:00.000Z",
      latencyMs: 1200,
      ttftMs: 320,
      userChargedCny: 0.05,
      supplierUsageAmount: { cny: "0.05" },
      usage: { inputTokens: 1000, inputCacheHitTokens: 400, outputTokens: 200 },
    };

    mockWebsiteApi.mockImplementation(async (url: string, method?: string) => {
      if (url.startsWith("/v1/admin/usage")) {
        return {
          requests: [sampleRow],
          total: 1,
          page: 1,
          pageSize: 50,
          totalPages: 1,
          summary: {
            requests: 1,
            completedRequests: 1,
            supplierSpendCny: 0.05,
            userChargedCny: 0.05,
            platformDifferenceCny: 0,
            inputTokens: 1000,
            cacheHitTokens: 400,
            outputTokens: 200,
            pendingCount: 0,
          },
        };
      }
      if (url.startsWith("/v1/admin/billing/adjustments")) {
        return {
          items: [
            {
              id: "adj-1",
              requestId: "req-refund-001",
              userId: "user-alice-1",
              accountEmail: "alice@example.com",
              model: "deepseek-flash",
              kind: "user_refund",
              reference: "工单 #99 退回",
              amountCny: "0.05",
              createdAt: "2026-12-07T10:10:00.000Z",
            },
            {
              id: "adj-2",
              requestId: "req-bill-002",
              userId: "user-alice-1",
              accountEmail: "alice@example.com",
              model: "deepseek-flash",
              kind: "supplier_bill",
              reference: "DeepSeek 实单 #1001",
              amountCny: "0.02",
              createdAt: "2026-12-07T10:05:00.000Z",
            },
          ],
          total: 2,
          page: 1,
          pageSize: 50,
          totalPages: 1,
        };
      }
      if (url === "/v1/admin/billing/refund" && method === "POST") {
        return { ok: true };
      }
      throw new Error(`Unexpected call: ${method ?? "GET"} ${url}`);
    });

    render(<WebsiteUsageAdmin />);

    await waitFor(() => {
      expect(screen.getByText("alice@example.com")).toBeTruthy();
    });
    expect(mockWebsiteApi).toHaveBeenCalledWith(expect.stringContaining("category=all"));

    // Adjustments tab must render Chinese labels for real backend kinds (user_refund / supplier_bill)
    fireEvent.click(screen.getByRole("tab", { name: "调账与退款流水" }));
    await waitFor(() => {
      expect(screen.getByText("退款调整")).toBeTruthy();
      expect(screen.getByText("实单核对")).toBeTruthy();
    });

    // Switch to test probe tab -> verifies server-side testOnly=1
    fireEvent.click(screen.getByRole("tab", { name: "测试探针" }));
    await waitFor(() => {
      expect(mockWebsiteApi).toHaveBeenCalledWith(expect.stringContaining("testOnly=1"));
    });

    // Switch back to all formal & click row to open fixed right slide-over drawer
    fireEvent.click(screen.getByRole("tab", { name: "全部正式" }));
    await waitFor(() => {
      expect(screen.getByText("req-refund-0")).toBeTruthy();
    });

    fireEvent.click(screen.getByText("req-refund-0"));
    const drawer = await screen.findByRole("dialog", { name: "物理请求计费详情抽屉" });
    expect(drawer).toBeTruthy();

    // Refund is collapsed behind secondary trigger — cannot be triggered by a single stray click
    fireEvent.click(screen.getByRole("button", { name: "发起退款调整…" }));
    fireEvent.change(screen.getByPlaceholderText("说明核验单号与退款原因"), {
      target: { value: "工单 #99 重复扣费退回" },
    });
    fireEvent.click(screen.getByRole("button", { name: "下一步：二次确认退款" }));

    // ConfirmDialog MUST appear before POST /v1/admin/billing/refund is ever called
    await waitFor(() => {
      expect(screen.getByText("确认执行退款调整？")).toBeTruthy();
    });
    expect(mockWebsiteApi).not.toHaveBeenCalledWith("/v1/admin/billing/refund", "POST", expect.anything());

    fireEvent.click(screen.getByRole("button", { name: "确认退款" }));
    await waitFor(() => {
      expect(mockWebsiteApi).toHaveBeenCalledWith(
        "/v1/admin/billing/refund",
        "POST",
        expect.objectContaining({
          callId: "req-refund-001",
          evidence: "工单 #99 重复扣费退回",
          amountCny: "0.05",
        }),
      );
    });
  });

  it("WebsiteAdminPage 展示左侧分组导航、零滚动状态条与完整平账的网站账号卡片", async () => {
    mockWebsiteApi.mockImplementation(async (url: string) => {
      if (url === "/v1/admin/billing") {
        return {
          configured: true,
          connections: [],
          config: { trialCny: 2, totalBudgetCny: 50, enabled: true, guestAccessEnabled: true, emailBindBonusCny: 3 },
          availableCny: 42,
          spentCny: 8,
          inFlightCallsCount: 1,
          dailyTrend: [],
          accountSummary: { total: 10, active: 6, disabled: 1, deleted: 3 },
          accountBreakdown: { deleting: 0, email: 4, guest: 3, withPersonalKey: 2 },
          unknown: [],
        };
      }
      if (url.startsWith("/v1/admin/metrics/cost")) {
        return {
          days: 30,
          range: "30d",
          granularity: "day",
          earliestDataDate: "2025-06-01",
          source: "platform",
          from: "2026-11-07T00:00:00.000Z",
          to: "2026-12-06T23:59:59.999Z",
          summary: {
            requests: 12,
            completedRequests: 11,
            totalSpendCny: 1.5,
            totalUserChargedCny: 1.5,
            inputTokens: 12000,
            cacheHitTokens: 6000,
            cacheMissTokens: 6000,
            cacheWriteTokens: 0,
            outputTokens: 3000,
            weightedCacheHitRate: 0.5,
            estimatedCacheSavingsCny: 0.3,
          },
          byPurpose: [],
          byModel: [],
          daily: [],
          series: [],
          topAccounts: [],
        };
      }
      if (url === "/v1/admin/system/health") {
        return {
          generatedAt: "2026-12-06T12:00:00.000Z",
          process: { uptimeSec: 100, nodeVersion: "v24.0.0", pid: 1, releaseSha: "test" },
          memory: { rssMb: 100, heapUsedMb: 50, heapTotalMb: 80, externalMb: 5 },
          runtimes: { active: 1, max: 8 },
          disk: null,
          backup: null,
          proxyHealth: { trustedProxiesConfigured: true, untrustedForwardedCount: 0 },
          billing: { enabled: true, configured: true, globalAvailableCny: 42, spentCny: 8, estimatedSettledCny: 0, unknownCount: 0 },
          eventStats: { totalEvents: 0, bufferSize: 0, maxBufferSize: 100, byCategory: {} },
          recentEvents: [],
          checkupBundle: {},
        };
      }
      if (url === "/v1/admin/invites") return { invites: [] };
      if (url.startsWith("/v1/admin/accounts/quota?")) {
        return {
          adjustments: [
            {
              id: "qa-1",
              userId: "u-alice",
              adminUserId: "admin-1",
              deltaCny: 5,
              beforeGrantedCny: 2,
              afterGrantedCny: 7,
              reason: "内测赠送",
              createdAt: "2026-12-06T12:00:00.000Z",
            },
          ],
        };
      }
      if (url.startsWith("/v1/admin/accounts?")) {
        return {
          accounts: [
            {
              userId: "u-alice",
              email: "alice@example.com",
              role: "user",
              status: "active",
              createdAt: "2026-12-01T00:00:00.000Z",
              accountType: "email",
              wallet: { grantedCny: 7, spentCny: 1, reservedCny: 0, availableCny: 6 },
            },
          ],
          total: 1,
          page: 1,
          pageSize: 20,
          totalPages: 1,
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    render(
      <MemoryRouter>
        <WebsiteAdminPage />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText("网站账号（全状态平账）")).toBeTruthy();
      expect(screen.getByText("10")).toBeTruthy();
      expect(screen.getByText("正常 6 · 已停用 1 · 已注销 3")).toBeTruthy();
      expect(screen.getByText("邮箱 4 · 访客 3 · 个人 Key 2")).toBeTruthy();
      expect(screen.getByRole("button", { name: "策略与邀请" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "用户档案" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "调整策略与邀请 →" })).toBeTruthy();
    });

    // Switch to Accounts and open quota modal -> must call /v1/admin/accounts/quota (NOT quota-history)
    fireEvent.click(screen.getByRole("button", { name: "账号管理" }));
    await waitFor(() => {
      expect(screen.getByText("alice@example.com")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "调额" }));
    await waitFor(() => {
      expect(screen.getByText("内测赠送")).toBeTruthy();
    });
    expect(mockWebsiteApi).toHaveBeenCalledWith("/v1/admin/accounts/quota?userId=u-alice&limit=30");
  });
});
