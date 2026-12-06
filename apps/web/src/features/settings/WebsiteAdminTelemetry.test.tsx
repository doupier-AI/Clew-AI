// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AdminAnalyticsReport,
  AdminConversationsPage,
  AdminDiagnosticBundle,
} from "@clew/capture-contracts";

const mockWebsiteApi = vi.fn();

vi.mock("../auth/website-session", () => ({
  websiteApi: (...args: unknown[]) => mockWebsiteApi(...args),
}));

import { WebsiteAnalyticsAdmin } from "./WebsiteAnalyticsAdmin";
import { WebsiteConversationsAdmin } from "./WebsiteConversationsAdmin";
import { WebsiteUsageAdmin } from "./WebsiteUsageAdmin";

afterEach(() => {
  cleanup();
  mockWebsiteApi.mockReset();
});

const SAMPLE_ANALYTICS: AdminAnalyticsReport = {
  days: 7,
  from: "2026-11-28T00:00:00.000Z",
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
    windowActiveUsers: 10,
    singleTurnUsers: 4,
    totalQuestionUsersInWindow: 9,
    singleTurnBounceRate: 4 / 9,
    nextDayRetention: { cohortUsers: 6, retainedUsers: 3, rate: 0.5 },
    day7Retention: { cohortUsers: 4, retainedUsers: 1, rate: 0.25 },
    exhaustedToPersonalKey: { exhaustedUsers: 4, convertedUsers: 2, rate: 0.5 },
  },
  dailySeries: [
    { date: "2026-12-03", dau: 3, newAccounts: 4, turns: 12 },
    { date: "2026-12-04", dau: 4, newAccounts: 2, turns: 15 },
  ],
  featureAdoption: [
    { eventType: "direct_chat", users: 9, events: 27, adoptionRate: 0.9 },
    { eventType: "visualization", users: 3, events: 5, adoptionRate: 0.3 },
  ],
};

const SAMPLE_CONVERSATIONS: AdminConversationsPage = {
  items: [
    {
      id: "task-1:2",
      userId: "user-1234567890",
      accountLabel: "al***@example.com",
      accountType: "email",
      sessionId: "sess-1",
      nodeId: "node-1",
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

describe("管理台「运营分析」与「问答审计」组件", () => {
  it("WebsiteAnalyticsAdmin 展示 5 层去噪漏斗、留存转化与核心功能采用率并支持天数切换", async () => {
    mockWebsiteApi.mockResolvedValue(SAMPLE_ANALYTICS);
    render(<WebsiteAnalyticsAdmin />);

    await waitFor(() => {
      expect(screen.getByText("5 层运营去噪漏斗")).toBeTruthy();
      expect(screen.getByText("2. 去重设备估算")).toBeTruthy();
      expect(screen.getByText("4 / 10")).toBeTruthy();
      expect(screen.getByText("可视化产出（Viz / Mermaid）")).toBeTruthy();
    });
    expect(mockWebsiteApi).toHaveBeenCalledWith("/v1/admin/analytics?days=7");

    fireEvent.click(screen.getByRole("radio", { name: "近 30 天" }));
    await waitFor(() => {
      expect(mockWebsiteApi).toHaveBeenCalledWith("/v1/admin/analytics?days=30");
    });
  });

  it("WebsiteConversationsAdmin 展示脱敏账号与异常标签，展开详情可一键拉取并复制脱敏 AI 诊断包", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    mockWebsiteApi.mockImplementation(async (url: string) => {
      if (url.startsWith("/v1/admin/conversations")) return SAMPLE_CONVERSATIONS;
      if (url.startsWith("/v1/admin/diagnostics/export")) return SAMPLE_DIAGNOSTIC;
      throw new Error(`Unexpected URL: ${url}`);
    });

    render(<WebsiteConversationsAdmin />);

    await waitFor(() => {
      expect(screen.getByText("al***@example.com")).toBeTruthy();
      expect(screen.getAllByText("重新生成").length).toBeGreaterThanOrEqual(2);
      expect(screen.getAllByText("工具降级").length).toBeGreaterThanOrEqual(2);
    });

    fireEvent.click(screen.getByRole("button", { name: "详情" }));
    expect(screen.getAllByText("量子纠缠是指两个或多个粒子之间的量子态相互关联。").length).toBeGreaterThanOrEqual(2);

    fireEvent.click(screen.getByRole("button", { name: "一键复制 AI 诊断包（JSON）" }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    expect(mockWebsiteApi).toHaveBeenCalledWith(
      "/v1/admin/diagnostics/export?userId=user-1234567890&taskId=task-1&generationAttempt=2",
    );
    expect(writeText.mock.calls[0]![0]).toContain('"schemaVersion": 1');
  });

  it("WebsiteUsageAdmin 将调用用途渲染为下拉项，且切换「仅测试调用」走服务端 testOnly=1 筛选", async () => {
    mockWebsiteApi.mockResolvedValue({ requests: [], total: 0, nextCursor: null, hasMore: false });
    render(<WebsiteUsageAdmin />);

    await waitFor(() => {
      expect(mockWebsiteApi).toHaveBeenCalledWith("/v1/admin/usage?limit=100");
    });
    expect(screen.getByRole("combobox", { name: "调用用途" })).toBeTruthy();

    fireEvent.click(screen.getByRole("radio", { name: "仅测试调用" }));
    await waitFor(() => {
      expect(mockWebsiteApi).toHaveBeenCalledWith("/v1/admin/usage?testOnly=1&limit=100");
    });
    expect(screen.getByText(/测试调用仅由带「测试批次号」运行的真实模型验收探针脚本产生/)).toBeTruthy();
  });
});
