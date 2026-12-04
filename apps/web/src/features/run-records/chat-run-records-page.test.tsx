import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type {
  AnswerUsageReceipt as AnswerUsageReceiptData,
  TokenUsageCallItem,
  TokenUsageDailyBucket,
  TokenUsageLedgerPage,
  TokenUsageOverviewResponse,
} from "@clew/capture-contracts";
import type { ApiClient } from "../../api/client";
import { ServicesProvider, type AppServices } from "../../app/services";
import { AnswerUsageReceipt } from "./AnswerUsageReceipt";
import { ChatRunRecordsPage } from "./ChatRunRecordsPage";

function buildDaily(): TokenUsageDailyBucket[] {
  const days: TokenUsageDailyBucket[] = [];
  for (let i = 29; i >= 0; i -= 1) {
    const d = new Date(Date.UTC(2026, 10, 28 - i)).toISOString().slice(0, 10);
    days.push({
      date: d,
      totalTokens: i === 0 ? 14_200 : 0,
      settledCny: i === 0 ? 0.03 : 0,
      estimatedUsd: 0,
      callCount: i === 0 ? 3 : 0,
      byCategory: {
        chat: i === 0 ? 10_000 : 0,
        explanation: i === 0 ? 2_200 : 0,
        weak_marker: i === 0 ? 2_000 : 0,
        translation: 0,
        knowledge: 0,
        other: 0,
      },
      byCategoryCny: {
        chat: i === 0 ? 0.025 : 0,
        explanation: i === 0 ? 0.005 : 0,
        weak_marker: 0,
        translation: 0,
        knowledge: 0,
        other: 0,
      },
      byCategoryCalls: {
        chat: i === 0 ? 1 : 0,
        explanation: i === 0 ? 1 : 0,
        weak_marker: i === 0 ? 1 : 0,
        translation: 0,
        knowledge: 0,
        other: 0,
      },
    });
  }
  return days;
}

const sampleWebsiteOverview: TokenUsageOverviewResponse = {
  mode: "website",
  generatedAt: "2026-11-28T08:00:00.000Z",
  today: {
    inputTokens: 12_400,
    cacheHitTokens: 3_200,
    outputTokens: 1_800,
    totalTokens: 14_200,
    callCount: 3,
    settledCny: 0.03,
    settledCallCount: 1,
    estimatedUsd: 0,
    estimatedCallCount: 0,
    subscriptionCallCount: 1,
    unknownAmountCallCount: 1,
  },
  last7Days: {
    inputTokens: 12_400,
    cacheHitTokens: 3_200,
    outputTokens: 1_800,
    totalTokens: 14_200,
    callCount: 3,
    settledCny: 0.03,
    settledCallCount: 1,
    estimatedUsd: 0,
    estimatedCallCount: 0,
    subscriptionCallCount: 1,
    unknownAmountCallCount: 1,
  },
  last30Days: {
    inputTokens: 12_400,
    cacheHitTokens: 3_200,
    outputTokens: 1_800,
    totalTokens: 14_200,
    callCount: 3,
    settledCny: 0.03,
    settledCallCount: 1,
    estimatedUsd: 0,
    estimatedCallCount: 0,
    subscriptionCallCount: 1,
    unknownAmountCallCount: 1,
  },
  quota: {
    grantedCny: 5,
    spentCny: 0.42,
    reservedCny: 0.05,
    availableCny: 4.53,
    reconciliationPending: false,
    platformAvailable: true,
  },
  daily: buildDaily(),
};

const sampleCalls: TokenUsageCallItem[] = [
  {
    id: "call-1",
    createdAt: "2026-11-28T07:50:00.000Z",
    completedAt: "2026-11-28T07:50:02.000Z",
    category: "chat",
    purpose: "direct_chat",
    model: "deepseek-chat",
    provider: "deepseek",
    status: "completed",
    fundingSource: "platform",
    inputTokens: 8_400,
    cacheHitTokens: 3_200,
    outputTokens: 1_200,
    totalTokens: 9_600,
    amountStatus: "settled",
    amountCny: 0.03,
    node: {
      nodeId: "node-1",
      sessionId: "node-1",
      title: "谱滤波推导节点",
      sessionState: "active",
      navigable: true,
    },
    runMeta: {
      durationMs: 2000,
      generationAttempt: 1,
      webSearchRoute: "disabled",
      usedFallback: false,
      searchCallCount: 0,
      sourceCount: 0,
      latestStage: "generating_answer",
      activity: [{
        stage: "generating_answer",
        status: "completed",
        elapsedMs: 2000,
        route: "disabled",
        usedFallback: false,
        searchCallCount: 0,
        sourceCount: 0,
      }],
    },
  },
  {
    id: "call-2",
    createdAt: "2026-11-28T07:45:00.000Z",
    category: "translation",
    purpose: "document_translation",
    model: "gpt-5.3-codex",
    provider: "openai-codex-subscription",
    status: "completed",
    fundingSource: "subscription",
    inputTokens: 2_000,
    cacheHitTokens: 0,
    outputTokens: 400,
    totalTokens: 2_400,
    amountStatus: "subscription",
    node: {
      nodeId: "doc-root",
      sessionId: "doc-root",
      documentId: "doc-1",
      title: "Spectral_Regularization.pdf",
      sessionState: "active",
      navigable: true,
    },
  },
  {
    id: "call-3",
    createdAt: "2026-11-28T07:40:00.000Z",
    category: "weak_marker",
    purpose: "term_marker_extraction",
    model: "custom-model",
    status: "completed",
    fundingSource: "personal",
    inputTokens: 2_000,
    cacheHitTokens: 0,
    outputTokens: 200,
    totalTokens: 2_200,
    amountStatus: "unknown",
  },
];

function renderPage(apiOverrides: Partial<ApiClient>, path = "/run-records") {
  const api = {
    getTokenUsageOverview: async () => sampleWebsiteOverview,
    listTokenUsageCalls: async (): Promise<TokenUsageLedgerPage> => ({
      items: sampleCalls,
      totalCount: sampleCalls.length,
    }),
    exportTokenUsageRecords: vi.fn(),
    ...apiOverrides,
  } as unknown as ApiClient;
  const services = { api, connectTaskEvents: vi.fn() } as unknown as AppServices;
  return render(
    <ServicesProvider services={services}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/run-records" element={<ChatRunRecordsPage />} />
          <Route path="/run-records/:runId" element={<ChatRunRecordsPage />} />
        </Routes>
      </MemoryRouter>
    </ServicesProvider>,
  );
}

describe("Token 消耗视图与回答调用小票", () => {
  it("网站模式渲染 4 张概览卡、节点可跳转且详情屏蔽敏感载荷", async () => {
    const unsafeCall = {
      ...sampleCalls[0],
      prompt: "SECRET PROMPT",
      query: "SECRET QUERY",
      url: "https://secret.example",
      reasoning: "SECRET REASONING",
      toolPayload: "SECRET TOOL",
    } as unknown as TokenUsageCallItem;

    renderPage({
      listTokenUsageCalls: async () => ({ items: [unsafeCall, sampleCalls[1], sampleCalls[2]], totalCount: 3 }),
    });

    expect(await screen.findByTestId("token-kpi-quota")).toBeInTheDocument();
    expect(screen.getByTestId("token-kpi-今日")).toBeInTheDocument();
    expect(screen.getByTestId("token-kpi-近 7 天")).toBeInTheDocument();
    expect(screen.getByTestId("token-kpi-近 30 天")).toBeInTheDocument();

    expect(screen.getByRole("link", { name: "谱滤波推导节点" })).toHaveAttribute("href", "/nodes/node-1");
    expect(screen.getByRole("link", { name: "Spectral_Regularization.pdf" })).toHaveAttribute(
      "href",
      "/nodes/doc-root/documents/doc-1",
    );
    expect(screen.getByText("订阅内")).toBeInTheDocument();
    expect(screen.getByText("金额未知")).toBeInTheDocument();

    fireEvent.click(screen.getByText("主回答"));
    expect(await screen.findByTestId("token-usage-row-detail")).toBeInTheDocument();
    expect(screen.getByText(/生成正文/)).toBeInTheDocument();

    const text = document.body.textContent ?? "";
    for (const secret of ["SECRET PROMPT", "SECRET QUERY", "secret.example", "SECRET REASONING", "SECRET TOOL"]) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain("不包含正文、查询、链接、来源片段、提示词、推理或工具载荷");
  });

  it("本地单机模式只展示 3 张概览卡且不显示平台额度", async () => {
    const { quota: _omitted, ...localOverview } = sampleWebsiteOverview;
    renderPage({
      getTokenUsageOverview: async () => ({ ...localOverview, mode: "local" }),
      listTokenUsageCalls: async () => ({ items: [], totalCount: 0 }),
    });

    expect(await screen.findByTestId("token-kpi-今日")).toBeInTheDocument();
    expect(screen.queryByTestId("token-kpi-quota")).not.toBeInTheDocument();
    expect(screen.getByText("还没有模型调用记录")).toBeInTheDocument();
  });

  it("空态点击导出提示无记录且不发起下载请求", async () => {
    const exportTokenUsageRecords = vi.fn();
    renderPage({
      getTokenUsageOverview: async () => ({
        ...sampleWebsiteOverview,
        today: { ...sampleWebsiteOverview.today, callCount: 0, totalTokens: 0 },
        last7Days: { ...sampleWebsiteOverview.last7Days, callCount: 0, totalTokens: 0 },
        last30Days: { ...sampleWebsiteOverview.last30Days, callCount: 0, totalTokens: 0 },
      }),
      listTokenUsageCalls: async () => ({ items: [], totalCount: 0 }),
      exportTokenUsageRecords,
    });

    expect(await screen.findByText("还没有模型调用记录")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "导出脱敏记录" }));
    expect(await screen.findByText("当前没有可导出的用量记录。")).toBeInTheDocument();
    expect(exportTokenUsageRecords).not.toHaveBeenCalled();
  });

  it("回答调用小票渲染简洁一行并在点击时展开主调+后台明细", async () => {
    const receipt: AnswerUsageReceiptData = {
      messageId: "msg-1",
      taskId: "task-1",
      inputTokens: 12_400,
      cacheHitTokens: 3_200,
      outputTokens: 1_800,
      totalTokens: 14_200,
      amountStatus: "settled",
      amountCny: 0.03,
      primaryCallCount: 1,
      backgroundCallCount: 2,
      calls: [
        {
          id: "c1",
          category: "chat",
          purpose: "direct_chat",
          isBackground: false,
          model: "deepseek-chat",
          inputTokens: 10_000,
          cacheHitTokens: 3_200,
          outputTokens: 1_500,
          amountStatus: "settled",
          amountCny: 0.024,
          status: "completed",
        },
        {
          id: "c2",
          category: "chat",
          purpose: "web_search_query",
          isBackground: true,
          model: "deepseek-chat",
          inputTokens: 1_400,
          cacheHitTokens: 0,
          outputTokens: 180,
          amountStatus: "settled",
          amountCny: 0.004,
          status: "completed",
        },
        {
          id: "c3",
          category: "weak_marker",
          purpose: "term_marker_extraction",
          isBackground: true,
          model: "deepseek-chat",
          inputTokens: 1_000,
          cacheHitTokens: 0,
          outputTokens: 120,
          amountStatus: "settled",
          amountCny: 0.002,
          status: "completed",
        },
      ],
    };

    render(<AnswerUsageReceipt receipt={receipt} />);
    const trigger = screen.getByTestId("answer-usage-receipt");
    expect(trigger).toHaveTextContent("↑ 12.4k · ↓ 1.8k · ¥0.03");

    fireEvent.click(trigger);
    const popover = await screen.findByTestId("answer-usage-receipt-popover");
    expect(popover).toHaveTextContent("本次回答调用明细（3 次）");
    expect(popover).toHaveTextContent("主回答");
    expect(popover).toHaveTextContent("搜索词改写");
    expect(popover).toHaveTextContent("弱标记识别");
  });

  it("混合平台 CNY 与个人 Key USD 时在 KPI 卡与图表明细同时展示双币种", async () => {
    const daily = buildDaily();
    daily[daily.length - 1] = {
      ...daily[daily.length - 1]!,
      settledCny: 0.03,
      estimatedUsd: 0.02,
      byCategoryUsd: { chat: 0.015, explanation: 0.005, weak_marker: 0, translation: 0, knowledge: 0, other: 0 },
    };
    const mixedPeriod = {
      ...sampleWebsiteOverview.today,
      settledCny: 0.03,
      settledCallCount: 1,
      estimatedUsd: 0.02,
      estimatedCallCount: 1,
    };

    renderPage({
      getTokenUsageOverview: async () => ({
        ...sampleWebsiteOverview,
        today: mixedPeriod,
        last7Days: mixedPeriod,
        last30Days: mixedPeriod,
        daily,
      }),
    });

    const todayCard = await screen.findByTestId("token-kpi-今日");
    expect(todayCard).toHaveTextContent("¥0.03 + ~$0.02");

    const inspect = screen.getByTestId("token-chart-inspect");
    expect(inspect).toHaveTextContent("¥0.03");
    expect(inspect).toHaveTextContent("~$0.02");
  });

  it("本地单机模式显示 Token/金额 切换并按 USD 渲染图表坐标与汇总", async () => {
    const { quota: _omitted, ...localBase } = sampleWebsiteOverview;
    const daily = buildDaily();
    daily[daily.length - 1] = {
      ...daily[daily.length - 1]!,
      settledCny: 0,
      estimatedUsd: 0.02,
      byCategoryCny: { chat: 0, explanation: 0, weak_marker: 0, translation: 0, knowledge: 0, other: 0 },
      byCategoryUsd: { chat: 0.015, explanation: 0.005, weak_marker: 0, translation: 0, knowledge: 0, other: 0 },
    };
    const localPeriod = {
      ...localBase.today,
      settledCny: 0,
      settledCallCount: 0,
      estimatedUsd: 0.02,
      estimatedCallCount: 1,
    };

    renderPage({
      getTokenUsageOverview: async () => ({
        ...localBase,
        mode: "local",
        today: localPeriod,
        last7Days: localPeriod,
        last30Days: localPeriod,
        daily,
      }),
    });

    const todayCard = await screen.findByTestId("token-kpi-今日");
    expect(todayCard).toHaveTextContent("~$0.02");
    expect(screen.getByTestId("token-chart-inspect")).toHaveTextContent("~$0.02");

    const metricGroup = screen.getByRole("group", { name: "图表指标" });
    const amountBtn = metricGroup.querySelectorAll("button")[1]!;
    expect(amountBtn).toHaveTextContent("金额");
    fireEvent.click(amountBtn);

    const chartSvg = screen.getByRole("img", { name: /按用途堆叠用量柱状图/ });
    expect(chartSvg.textContent).toContain("~$0.02");
    expect(chartSvg.textContent).not.toContain("¥");
  });

  it("逐次调用账本正确展示 aborted_estimated（已取消（按估结算））状态", async () => {
    const abortedCall: TokenUsageCallItem = {
      ...sampleCalls[0]!,
      id: "call-aborted-est",
      status: "aborted_estimated",
      amountStatus: "settled",
      amountCny: 0.0042,
    };
    renderPage({
      listTokenUsageCalls: async () => ({
        items: [abortedCall],
        totalCount: 1,
      }),
    });
    const table = await screen.findByTestId("token-usage-ledger");
    const row = table.querySelector("tbody tr");
    expect(row).toBeTruthy();
    fireEvent.click(row!);
    const detail = await screen.findByTestId("token-usage-row-detail");
    expect(detail).toHaveTextContent("已取消（按估结算）");
  });
});
