import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MessageProcessStep, ResearchTaskRecord } from "@clew/capture-contracts";
import { normalizeProcessTimeline } from "./process-normalizer";
import {
  buildCollapsedSummary,
  deriveProcessHeaderModel,
  useStabilizedSecondaryDetail,
} from "./process-state-machine";

const T0 = "2026-10-01T00:00:00.000Z";
const at = (offsetMs: number) => new Date(Date.parse(T0) + offsetMs).toISOString();
const msAt = (offsetMs: number) => Date.parse(T0) + offsetMs;

function makeTask(overrides: Partial<ResearchTaskRecord> = {}): ResearchTaskRecord {
  return {
    id: "task-1",
    sessionId: "sess-1",
    nodeId: "node-1",
    inputMessageId: "m-in",
    outputMessageId: "m-out",
    idempotencyKey: "idem-1",
    status: "streaming",
    generationAttempt: 1,
    retryable: false,
    promptVersion: "direct-chat-v23-static-prefix",
    createdAt: T0,
    startedAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("normalizeProcessTimeline", () => {
  it("merges matching tool_call and tool_result into one action entry preserving first seq and id", () => {
    const steps: MessageProcessStep[] = [
      {
        id: "step-0",
        seq: 0,
        kind: "reasoning",
        reasoningKind: "reasoning_content",
        text: "先思考一下",
        status: "completed",
        startedAt: at(0),
        completedAt: at(2_000),
      },
      {
        id: "step-2",
        seq: 2,
        kind: "tool_result",
        toolCallId: "tc-1",
        toolName: "web_search",
        summary: "已检索到 2 条网页来源",
        itemCount: 2,
        references: [
          { title: "Doc A", url: "https://example.com/a" },
          { title: "Doc B", url: "https://example.com/b" },
        ],
        display: {
          category: "lookup",
          icon: "globe",
          activeLabel: "联网检索",
          completedLabel: "联网检索",
          unit: "条",
        },
        status: "completed",
        startedAt: at(2_000),
        completedAt: at(5_000),
      },
      // Deliberately unsorted in input to test sorting by seq
      {
        id: "step-1",
        seq: 1,
        kind: "tool_call",
        toolCallId: "tc-1",
        toolName: "web_search",
        label: "联网检索",
        summary: "interval union duration",
        display: {
          category: "lookup",
          icon: "globe",
          activeLabel: "联网检索",
          completedLabel: "联网检索",
          detail: "interval union duration",
          unit: "条",
        },
        status: "completed",
        startedAt: at(2_000),
        completedAt: at(5_000),
      },
    ];

    const snapshotCopy = steps.slice();
    const timeline = normalizeProcessTimeline(steps);

    // Input is never mutated
    expect(steps).toEqual(snapshotCopy);
    expect(timeline).toHaveLength(2);
    expect(timeline[0]).toMatchObject({ kind: "reasoning", seq: 0 });
    expect(timeline[1]).toMatchObject({
      id: "step-1",
      seq: 1,
      kind: "action",
      toolCallId: "tc-1",
      toolName: "web_search",
      label: "联网检索",
      completedLabel: "联网检索",
      argSummary: "interval union duration",
      resultSummary: "已检索到 2 条网页来源",
      status: "completed",
      itemCount: 2,
      category: "lookup",
    });
    if (timeline[1]?.kind === "action") {
      expect(timeline[1].references).toHaveLength(2);
    }
  });

  it("handles orphan tool_result and unreturned tool_call gracefully", () => {
    const steps: MessageProcessStep[] = [
      {
        id: "orphan-res",
        seq: 0,
        kind: "tool_result",
        toolCallId: "tc-orphan",
        toolName: "search_my_knowledge",
        summary: "关联 1 条脑云知识",
        itemCount: 1,
        display: {
          category: "knowledge",
          icon: "sparkles",
          activeLabel: "查阅脑云",
          completedLabel: "查阅脑云",
          unit: "条",
        },
        status: "completed",
        startedAt: at(0),
        completedAt: at(1_000),
      },
      {
        id: "pending-call",
        seq: 1,
        kind: "tool_call",
        toolCallId: "tc-running",
        toolName: "web_search",
        label: "联网检索",
        summary: "Clew architecture",
        status: "running",
        startedAt: at(1_500),
      },
    ];

    const timeline = normalizeProcessTimeline(steps);
    expect(timeline).toHaveLength(2);
    expect(timeline[0]).toMatchObject({
      kind: "action",
      id: "orphan-res",
      label: "查阅脑云",
      resultSummary: "关联 1 条脑云知识",
      status: "completed",
    });
    expect(timeline[1]).toMatchObject({
      kind: "action",
      id: "pending-call",
      label: "联网检索",
      argSummary: "Clew architecture",
      status: "running",
    });
    if (timeline[1]?.kind === "action") {
      expect(timeline[1].resultSummary).toBeUndefined();
    }
  });
});

describe("deriveProcessHeaderModel", () => {
  it("transitions across waiting, live reasoning, single tool, concurrent tools, inter-hop thinking/organizing, and settled", () => {
    // 1. Initial waiting (no steps yet)
    const waiting = deriveProcessHeaderModel({
      steps: [],
      task: makeTask({
        status: "streaming",
        executionIntent: {
          thinking: { requested: true, applied: true },
        } as ResearchTaskRecord["executionIntent"],
      }),
      hasBodyContent: false,
      nowMs: msAt(2_000),
    });
    expect(waiting).toMatchObject({
      phase: "waiting",
      icon: { kind: "spinner" },
      shimmer: true,
      primaryLabel: "等待开始",
      secondaryDetail: "思考已开启",
      elapsedMs: 2_000,
      hasActiveStep: false,
    });

    // 2. Live reasoning with closed heading vs pure prose
    const liveReasoningStep: MessageProcessStep = {
      id: "r-1",
      seq: 0,
      kind: "reasoning",
      reasoningKind: "reasoning_content",
      text: "### 拆解问题维度\n先从底层协议开始分析",
      status: "running",
      startedAt: at(0),
    };
    const activeReasoning = deriveProcessHeaderModel({
      steps: [liveReasoningStep],
      task: makeTask({ status: "streaming" }),
      hasBodyContent: false,
      nowMs: msAt(5_000),
    });
    expect(activeReasoning).toMatchObject({
      phase: "active",
      icon: { kind: "spinner" },
      shimmer: true,
      primaryLabel: "思考中",
      secondaryDetail: "拆解问题维度",
      elapsedMs: 5_000,
      hasActiveStep: true,
    });

    const pureProseReasoning = deriveProcessHeaderModel({
      steps: [{ ...liveReasoningStep, text: "纯散文内容没有任何标题标记\n继续推演细节" }],
      task: makeTask({ status: "streaming" }),
      hasBodyContent: false,
      nowMs: msAt(5_000),
    });
    expect(pureProseReasoning.secondaryDetail).toBeUndefined();

    // 3. Single running tool call switches icon & primaryLabel
    const singleToolSteps: MessageProcessStep[] = [
      { ...liveReasoningStep, status: "completed", completedAt: at(5_000) },
      {
        id: "tc-1",
        seq: 1,
        kind: "tool_call",
        toolCallId: "call-1",
        toolName: "web_search",
        label: "联网检索",
        summary: "React 19 transitions",
        display: {
          category: "lookup",
          icon: "globe",
          activeLabel: "联网检索",
          completedLabel: "联网检索",
          detail: "React 19 transitions",
          unit: "条",
        },
        status: "running",
        startedAt: at(5_000),
      },
    ];
    const singleTool = deriveProcessHeaderModel({
      steps: singleToolSteps,
      task: makeTask({ status: "streaming" }),
      hasBodyContent: false,
      nowMs: msAt(8_000),
    });
    expect(singleTool).toMatchObject({
      phase: "active",
      icon: { kind: "icon", name: "globe" },
      shimmer: true,
      primaryLabel: "联网检索",
      secondaryDetail: "React 19 transitions",
      elapsedMs: 8_000,
      hasActiveStep: true,
    });

    // 4. Concurrent multi-tool hop aggregates secondaryDetail
    const concurrentSteps: MessageProcessStep[] = [
      ...singleToolSteps,
      {
        id: "tc-2",
        seq: 2,
        kind: "tool_call",
        toolCallId: "call-2",
        toolName: "web_search",
        label: "联网检索",
        summary: "CSS mask-image gradient",
        display: {
          category: "lookup",
          icon: "globe",
          activeLabel: "联网检索",
          completedLabel: "联网检索",
          detail: "CSS mask-image gradient",
          unit: "条",
        },
        status: "running",
        startedAt: at(5_000),
      },
      {
        id: "tc-3",
        seq: 3,
        kind: "tool_call",
        toolCallId: "call-3",
        toolName: "search_my_knowledge",
        label: "查阅脑云",
        summary: "状态机",
        display: {
          category: "knowledge",
          icon: "sparkles",
          activeLabel: "查阅脑云",
          completedLabel: "查阅脑云",
          detail: "状态机",
          unit: "条",
        },
        status: "running",
        startedAt: at(5_000),
      },
    ];
    const concurrent = deriveProcessHeaderModel({
      steps: concurrentSteps,
      task: makeTask({ status: "streaming" }),
      hasBodyContent: false,
      nowMs: msAt(8_500),
    });
    expect(concurrent).toMatchObject({
      phase: "active",
      icon: { kind: "icon", name: "globe" },
      primaryLabel: "联网检索",
      secondaryDetail: "React 19 transitions 等 3 项",
      hasActiveStep: true,
    });

    // 5. Inter-hop after tool completes when thinking is DISABLED -> honestly shows 整理中
    const toolOnlyDone: MessageProcessStep[] = [
      {
        id: "c-1",
        seq: 0,
        kind: "tool_call",
        toolCallId: "call-1",
        toolName: "web_search",
        label: "联网检索",
        display: {
          category: "lookup",
          icon: "globe",
          activeLabel: "联网检索",
          completedLabel: "联网检索",
          unit: "条",
        },
        status: "completed",
        startedAt: at(0),
        completedAt: at(4_000),
      },
      {
        id: "r-1",
        seq: 1,
        kind: "tool_result",
        toolCallId: "call-1",
        toolName: "web_search",
        summary: "已检索到 3 条网页来源",
        itemCount: 3,
        display: {
          category: "lookup",
          icon: "globe",
          activeLabel: "联网检索",
          completedLabel: "联网检索",
          unit: "条",
        },
        status: "completed",
        startedAt: at(0),
        completedAt: at(4_000),
      },
    ];
    const interHopNoThinking = deriveProcessHeaderModel({
      steps: toolOnlyDone,
      task: makeTask({
        status: "streaming",
        thinkingEnabled: false,
        executionIntent: {
          thinking: { requested: false, applied: false },
        } as ResearchTaskRecord["executionIntent"],
      }),
      hasBodyContent: false,
      nowMs: msAt(5_500),
    });
    expect(interHopNoThinking).toMatchObject({
      phase: "active",
      icon: { kind: "spinner" },
      shimmer: true,
      primaryLabel: "整理中",
      hasActiveStep: false,
    });

    // Inter-hop when thinking IS enabled -> shows 思考中
    const interHopWithThinking = deriveProcessHeaderModel({
      steps: toolOnlyDone,
      task: makeTask({
        status: "streaming",
        executionIntent: {
          thinking: { requested: true, applied: true },
        } as ResearchTaskRecord["executionIntent"],
      }),
      hasBodyContent: false,
      nowMs: msAt(5_500),
    });
    expect(interHopWithThinking.primaryLabel).toBe("思考中");

    // 6. Settled once body starts streaming (pure tools without thinking -> "联网检索 3 条 · 4s")
    const settledPureTools = deriveProcessHeaderModel({
      steps: toolOnlyDone,
      task: makeTask({ status: "streaming" }),
      hasBodyContent: true,
      nowMs: msAt(20_000),
    });
    expect(settledPureTools).toMatchObject({
      phase: "settled",
      shimmer: false,
      collapsedSummary: "联网检索 3 条 · 4s",
      primaryLabel: "联网检索 3 条 · 4s",
      elapsedMs: 4_000,
      hasActiveStep: false,
    });
  });

  it("formats settled summaries for reasoning+tools, terminal states, unknown tools, and open stage primitives", () => {
    const richSteps: MessageProcessStep[] = [
      {
        id: "s-0",
        seq: 0,
        kind: "reasoning",
        reasoningKind: "reasoning_content",
        text: "深度分析",
        status: "completed",
        startedAt: at(0),
        completedAt: at(10_000),
      },
      {
        id: "s-1",
        seq: 1,
        kind: "tool_call",
        toolCallId: "tc-w",
        toolName: "web_search",
        label: "联网检索",
        display: {
          category: "lookup",
          icon: "globe",
          activeLabel: "联网检索",
          completedLabel: "联网检索",
          unit: "条",
        },
        status: "completed",
        startedAt: at(10_000),
        completedAt: at(14_000),
      },
      {
        id: "s-2",
        seq: 2,
        kind: "tool_result",
        toolCallId: "tc-w",
        toolName: "web_search",
        summary: "找到 3 条",
        itemCount: 3,
        display: {
          category: "lookup",
          icon: "globe",
          activeLabel: "联网检索",
          completedLabel: "联网检索",
          unit: "条",
        },
        status: "completed",
        startedAt: at(10_000),
        completedAt: at(14_000),
      },
      {
        id: "s-3",
        seq: 3,
        kind: "tool_call",
        toolCallId: "tc-k",
        toolName: "search_my_knowledge",
        label: "查阅脑云",
        display: {
          category: "knowledge",
          icon: "sparkles",
          activeLabel: "查阅脑云",
          completedLabel: "查阅脑云",
          unit: "条",
        },
        status: "completed",
        startedAt: at(14_000),
        completedAt: at(18_000),
      },
      {
        id: "s-4",
        seq: 4,
        kind: "tool_result",
        toolCallId: "tc-k",
        toolName: "search_my_knowledge",
        summary: "关联 2 条",
        itemCount: 2,
        display: {
          category: "knowledge",
          icon: "sparkles",
          activeLabel: "查阅脑云",
          completedLabel: "查阅脑云",
          unit: "条",
        },
        status: "completed",
        startedAt: at(14_000),
        completedAt: at(18_000),
      },
    ];

    const completedHeader = deriveProcessHeaderModel({
      steps: richSteps,
      task: makeTask({ status: "completed", completedAt: at(40_000) }),
      hasBodyContent: true,
    });
    expect(completedHeader.collapsedSummary).toBe("已思考 18s · 联网检索 3 条 · 查阅脑云 2 条");
    expect(completedHeader.icon).toEqual({ kind: "icon", name: "lightbulb" });

    // Stopped / paused / failed append status suffix
    expect(
      buildCollapsedSummary(normalizeProcessTimeline(richSteps), 18_000, "stopped"),
    ).toBe("已思考 18s · 联网检索 3 条 · 查阅脑云 2 条 · 已停止");
    expect(
      buildCollapsedSummary(normalizeProcessTimeline(richSteps), 18_000, "paused"),
    ).toBe("已思考 18s · 联网检索 3 条 · 查阅脑云 2 条 · 已暂停");
    const failedHeader = deriveProcessHeaderModel({
      steps: richSteps,
      task: makeTask({ status: "failed" }),
      hasBodyContent: false,
    });
    expect(failedHeader.collapsedSummary).toBe("已思考 18s · 联网检索 3 条 · 查阅脑云 2 条 · 失败");
    expect(failedHeader.icon).toEqual({ kind: "icon", name: "alert" });

    // Self-describing unknown custom tool + open `stage` primitive
    const extensibleSteps: MessageProcessStep[] = [
      {
        id: "u-1",
        seq: 0,
        kind: "tool_call",
        toolCallId: "tc-py",
        toolName: "python_sandbox",
        label: "代码验算",
        summary: "matrix_eigenvalues.py",
        display: {
          category: "compute",
          icon: "cpu",
          activeLabel: "代码验算",
          completedLabel: "代码验算",
          detail: "matrix_eigenvalues.py",
          unit: "次",
        },
        status: "running",
        startedAt: at(0),
      },
    ];
    const runningCustom = deriveProcessHeaderModel({
      steps: extensibleSteps,
      task: makeTask({ status: "streaming" }),
      hasBodyContent: false,
      nowMs: msAt(2_000),
    });
    expect(runningCustom).toMatchObject({
      phase: "active",
      icon: { kind: "icon", name: "cpu" },
      primaryLabel: "代码验算",
      secondaryDetail: "matrix_eigenvalues.py",
    });

    const stageStep: MessageProcessStep = {
      id: "st-1",
      seq: 1,
      kind: "stage",
      stageKey: "fact_verify",
      title: "交叉核验关键数据",
      summary: "核对 3 条引用口径",
      status: "running",
      items: [
        { label: "核对年份", status: "completed" },
        { label: "核对样本量", status: "running" },
      ],
      display: {
        category: "verify",
        icon: "shield",
        activeLabel: "交叉核验",
        completedLabel: "交叉核验",
        progress: { current: 2, total: 3 },
      },
      startedAt: at(2_000),
    };
    const runningStage = deriveProcessHeaderModel({
      steps: [stageStep],
      task: makeTask({ status: "streaming" }),
      hasBodyContent: false,
      nowMs: msAt(6_000),
    });
    expect(runningStage).toMatchObject({
      phase: "active",
      icon: { kind: "icon", name: "shield" },
      primaryLabel: "交叉核验",
      secondaryDetail: "核对样本量 (2/3)",
    });

    const settledStage = deriveProcessHeaderModel({
      steps: [{ ...stageStep, status: "completed", completedAt: at(7_000) }],
      task: makeTask({ status: "completed" }),
      hasBodyContent: true,
    });
    expect(settledStage.collapsedSummary).toBe("交叉核验 · 5s");
  });

  it("re-enters active phase after body_demoted_to_commentary clears body", () => {
    const stepsAfterDemotion: MessageProcessStep[] = [
      {
        id: "c-0",
        seq: 0,
        kind: "commentary",
        text: "我先查一下最新数据再给出结论。",
        status: "completed",
        startedAt: at(0),
        completedAt: at(1_500),
      },
    ];
    const header = deriveProcessHeaderModel({
      steps: stepsAfterDemotion,
      task: makeTask({ status: "streaming" }),
      hasBodyContent: false,
      nowMs: msAt(2_000),
    });
    expect(header.phase).toBe("active");
    expect(header.primaryLabel).toBe("整理中");
  });
});

describe("useStabilizedSecondaryDetail", () => {
  it("shows first detail immediately, holds for minHoldMs during rapid updates, and clears immediately", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(T0));

    const { result, rerender } = renderHook(
      ({ detail }: { detail: string | undefined }) => useStabilizedSecondaryDetail(detail, 450),
      { initialProps: { detail: undefined as string | undefined } },
    );

    expect(result.current).toBeUndefined();

    // Appears immediately when transitioning from undefined
    rerender({ detail: "第一步 理解背景" });
    expect(result.current).toBe("第一步 理解背景");

    // Rapid updates within 450ms hold the previous heading and coalesce to the latest
    act(() => {
      vi.advanceTimersByTime(150);
    });
    rerender({ detail: "第二步 中间跳变" });
    expect(result.current).toBe("第一步 理解背景");

    act(() => {
      vi.advanceTimersByTime(100);
    });
    rerender({ detail: "第三步 最终焦点" });
    expect(result.current).toBe("第一步 理解背景");

    // Once remaining 200ms elapses (total 450ms), settles on the latest value
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(result.current).toBe("第三步 最终焦点");

    // Clearing to undefined takes effect immediately without lingering
    rerender({ detail: undefined });
    expect(result.current).toBeUndefined();
  });
});
