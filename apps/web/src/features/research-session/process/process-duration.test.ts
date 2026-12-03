import { describe, expect, it } from "vitest";
import type { MessageProcessStep } from "@clew/capture-contracts";
import {
  computeActiveProcessDurationMs,
  computeStepDurationMs,
  formatElapsedSeconds,
  formatStepDuration,
  unionIntervalsDurationMs,
  type DurationTaskSnapshot,
} from "./process-duration";

const T0 = "2026-10-01T00:00:00.000Z";
const at = (offsetMs: number) => new Date(Date.parse(T0) + offsetMs).toISOString();
const msAt = (offsetMs: number) => Date.parse(T0) + offsetMs;

function makeTask(overrides: Partial<DurationTaskSnapshot> = {}): DurationTaskSnapshot {
  return {
    status: "completed",
    createdAt: T0,
    startedAt: T0,
    updatedAt: at(10_000),
    completedAt: at(10_000),
    ...overrides,
  };
}

describe("process-duration", () => {
  it("computes single-step duration accurately for completed and running steps", () => {
    const completedReasoning: MessageProcessStep = {
      id: "s-0",
      seq: 0,
      kind: "reasoning",
      reasoningKind: "reasoning_content",
      text: "分析中",
      status: "completed",
      startedAt: at(1_000),
      completedAt: at(5_500),
    };
    expect(computeActiveProcessDurationMs([completedReasoning], makeTask())).toBe(4_500);
    expect(computeStepDurationMs(at(1_000), at(5_500))).toBe(4_500);

    const runningReasoning: MessageProcessStep = {
      id: "s-1",
      seq: 0,
      kind: "reasoning",
      reasoningKind: "reasoning_content",
      text: "思考中",
      status: "running",
      startedAt: at(1_000),
    };
    expect(
      computeActiveProcessDurationMs(
        [runningReasoning],
        makeTask({ status: "streaming", completedAt: undefined }),
        msAt(7_250),
      ),
    ).toBe(6_250);
  });

  it("does not double-count identical tool_call and tool_result intervals", () => {
    const steps: MessageProcessStep[] = [
      {
        id: "call-1",
        seq: 0,
        kind: "tool_call",
        toolCallId: "tc-1",
        toolName: "web_search",
        label: "联网检索",
        status: "completed",
        startedAt: at(2_000),
        completedAt: at(5_000),
      },
      {
        id: "res-1",
        seq: 1,
        kind: "tool_result",
        toolCallId: "tc-1",
        toolName: "web_search",
        summary: "已检索到 3 条网页来源",
        itemCount: 3,
        status: "completed",
        startedAt: at(2_000),
        completedAt: at(5_000),
      },
    ];

    expect(computeActiveProcessDurationMs(steps, makeTask())).toBe(3_000);
  });

  it("uses interval union for 3 concurrent overlapping tools", () => {
    const steps: MessageProcessStep[] = [
      // Tool A: [1.0s, 3.0s] (2.0s)
      {
        id: "c-a",
        seq: 0,
        kind: "tool_call",
        toolCallId: "a",
        toolName: "web_search",
        label: "联网检索",
        status: "completed",
        startedAt: at(1_000),
        completedAt: at(3_000),
      },
      {
        id: "r-a",
        seq: 1,
        kind: "tool_result",
        toolCallId: "a",
        toolName: "web_search",
        summary: "A",
        status: "completed",
        startedAt: at(1_000),
        completedAt: at(3_000),
      },
      // Tool B: [1.2s, 4.5s] (3.3s)
      {
        id: "c-b",
        seq: 2,
        kind: "tool_call",
        toolCallId: "b",
        toolName: "web_search",
        label: "联网检索",
        status: "completed",
        startedAt: at(1_200),
        completedAt: at(4_500),
      },
      {
        id: "r-b",
        seq: 3,
        kind: "tool_result",
        toolCallId: "b",
        toolName: "web_search",
        summary: "B",
        status: "completed",
        startedAt: at(1_200),
        completedAt: at(4_500),
      },
      // Tool C: [2.0s, 3.5s] (1.5s, strictly nested)
      {
        id: "c-c",
        seq: 4,
        kind: "tool_call",
        toolCallId: "c",
        toolName: "search_my_knowledge",
        label: "查阅脑云",
        status: "completed",
        startedAt: at(2_000),
        completedAt: at(3_500),
      },
      {
        id: "r-c",
        seq: 5,
        kind: "tool_result",
        toolCallId: "c",
        toolName: "search_my_knowledge",
        summary: "C",
        status: "completed",
        startedAt: at(2_000),
        completedAt: at(3_500),
      },
    ];

    // Union of [1000,3000], [1200,4500], [2000,3500] = [1000,4500] = 3500ms (naive sum would be 13600ms!)
    expect(computeActiveProcessDurationMs(steps, makeTask())).toBe(3_500);
  });

  it("excludes inter-hop idle gaps and final-body streaming time across multiple hops", () => {
    const steps: MessageProcessStep[] = [
      // Hop 1 reasoning: [0s, 4s] -> 4s
      {
        id: "s-0",
        seq: 0,
        kind: "reasoning",
        reasoningKind: "reasoning_content",
        text: "第一跳思考",
        status: "completed",
        startedAt: at(0),
        completedAt: at(4_000),
      },
      // Gap [4s, 6.5s] (2.5s idle / network round-trip)
      // Hop 1 tool: [6.5s, 9.5s] -> 3s
      {
        id: "s-1",
        seq: 1,
        kind: "tool_call",
        toolCallId: "tc-1",
        toolName: "web_search",
        label: "联网检索",
        status: "completed",
        startedAt: at(6_500),
        completedAt: at(9_500),
      },
      {
        id: "s-2",
        seq: 2,
        kind: "tool_result",
        toolCallId: "tc-1",
        toolName: "web_search",
        summary: "找到 2 条",
        status: "completed",
        startedAt: at(6_500),
        completedAt: at(9_500),
      },
      // Gap [9.5s, 11s]
      // Hop 2 reasoning finalized before body delta: [11s, 16s] -> 5s
      {
        id: "s-3",
        seq: 3,
        kind: "reasoning",
        reasoningKind: "reasoning_content",
        text: "第二跳汇总",
        status: "completed",
        startedAt: at(11_000),
        completedAt: at(16_000),
      },
      // Body streams from 16s to 46s (30s) — MUST NOT be counted!
    ];

    const streamingBodyTask = makeTask({
      status: "streaming",
      completedAt: undefined,
      updatedAt: at(46_000),
    });
    const finishedTask = makeTask({
      status: "completed",
      completedAt: at(46_000),
      updatedAt: at(46_000),
    });

    // Frozen at 4s + 3s + 5s = 12s both while body streams and after completion / refresh.
    expect(computeActiveProcessDurationMs(steps, streamingBodyTask, msAt(30_000))).toBe(12_000);
    expect(computeActiveProcessDurationMs(steps, finishedTask, msAt(99_000))).toBe(12_000);
  });

  it("handles waiting tasks with no steps and freezes paused or terminal tasks", () => {
    const waitingTask = makeTask({
      status: "running",
      startedAt: at(2_000),
      completedAt: undefined,
    });
    expect(computeActiveProcessDurationMs([], waitingTask, msAt(5_500))).toBe(3_500);

    const queuedTask = makeTask({
      status: "queued",
      startedAt: undefined,
      createdAt: at(1_000),
      completedAt: undefined,
    });
    expect(computeActiveProcessDurationMs([], queuedTask, msAt(4_000))).toBe(3_000);

    expect(computeActiveProcessDurationMs([], makeTask({ status: "paused" }), msAt(20_000))).toBeUndefined();
    expect(computeActiveProcessDurationMs([], makeTask({ status: "completed" }), msAt(20_000))).toBeUndefined();

    // Defensive: if a paused/stopped task has a step missing completedAt, freeze at task updatedAt rather than nowMs.
    const unclosedStep: MessageProcessStep = {
      id: "s-unclosed",
      seq: 0,
      kind: "reasoning",
      reasoningKind: "reasoning_content",
      text: "partial",
      status: "running",
      startedAt: at(1_000),
    };
    expect(
      computeActiveProcessDurationMs(
        [unclosedStep],
        makeTask({ status: "paused", completedAt: undefined, updatedAt: at(6_000) }),
        msAt(90_000),
      ),
    ).toBe(5_000);
  });

  it("formats elapsed seconds and step durations cleanly", () => {
    expect(formatElapsedSeconds(0)).toBe("0s");
    expect(formatElapsedSeconds(-100)).toBe("0s");
    expect(formatElapsedSeconds(450)).toBe("<1s");
    expect(formatElapsedSeconds(1_000)).toBe("1s");
    expect(formatElapsedSeconds(25_900)).toBe("25s");
    expect(formatElapsedSeconds(60_000)).toBe("1m");
    expect(formatElapsedSeconds(72_000)).toBe("1m 12s");
    expect(formatElapsedSeconds(3_665_000)).toBe("1h 1m 5s");

    expect(formatStepDuration(0)).toBe("0ms");
    expect(formatStepDuration(420)).toBe("420ms");
    expect(formatStepDuration(1_000)).toBe("1s");
    expect(formatStepDuration(1_460)).toBe("1.5s");
    expect(formatStepDuration(72_000)).toBe("1m 12s");

    expect(unionIntervalsDurationMs([])).toBe(0);
    expect(unionIntervalsDurationMs([[100, 50], [200, 300]])).toBe(100);
  });
});
