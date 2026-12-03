import { describe, expect, it } from "vitest";
import type { MessageProcessStep, ResearchNodeView, ResearchSessionView, ResearchTaskEvent } from "@clew/capture-contracts";
import { makeMessage, makeNodeView, makeSession, makeTask } from "../../test/fakes";
import { applyNodeEvent } from "./node-view";
import {
  applyProcessStepEvent,
  applyTaskEvent,
  applyTaskEventWithGap,
  clearTaskOutputMessageForNewAttempt,
  mergeStreamingMessage,
  mergeTurn,
  pauseTaskOutputMessage,
  upsertMessage,
  upsertTask,
  viewFromTurn,
} from "./session-view";

function emptyView(): ResearchSessionView {
  return { session: makeSession({ id: "session-1" }), messages: [], tasks: [] };
}

describe("session-view 合并", () => {
  it("snapshot 整体写入任务与消息", () => {
    const task = makeTask({ id: "task-1", status: "running" });
    const message = makeMessage({ id: "m-out", role: "assistant", status: "streaming", content: "" });
    const view = applyTaskEvent(emptyView(), {
      type: "snapshot",
      snapshotSeq: 0,
      task,
      message,
      createdAt: "2026-07-17T08:02:00.000Z",
    });
    expect(view.tasks).toEqual([task]);
    expect(view.messages).toEqual([message]);
  });

  it("delta 按 offset 幂等拼接正文，重复或重叠切片不重复，缺口上报 gap", () => {
    const task = makeTask({ id: "task-1", status: "running" });
    const base = makeMessage({ id: "m-out", role: "assistant", status: "pending", content: "" });
    let view = applyTaskEvent(emptyView(), {
      type: "snapshot",
      snapshotSeq: 0,
      task,
      message: base,
      createdAt: "2026-07-17T08:02:00.000Z",
    });
    view = applyTaskEvent(view, {
      id: 1,
      type: "delta",
      taskId: task.id,
      messageId: base.id,
      delta: "你",
      offset: 0,
      updatedAt: "2026-07-17T08:02:01.000Z",
      createdAt: "2026-07-17T08:02:01.000Z",
    });
    expect(view.messages[0]?.status).toBe("streaming");
    // Exact duplicate replay at offset 0
    view = applyTaskEvent(view, {
      id: 1,
      type: "delta",
      taskId: task.id,
      messageId: base.id,
      delta: "你",
      offset: 0,
      updatedAt: "2026-07-17T08:02:01.000Z",
      createdAt: "2026-07-17T08:02:01.000Z",
    });
    // Partial overlap: offset 0, delta "你好" -> appends only "好"
    view = applyTaskEvent(view, {
      id: 2,
      type: "delta",
      taskId: task.id,
      messageId: base.id,
      delta: "你好",
      offset: 0,
      updatedAt: "2026-07-17T08:02:02.000Z",
      createdAt: "2026-07-17T08:02:02.000Z",
    });
    expect(view.messages).toHaveLength(1);
    expect(view.messages[0].content).toBe("你好");

    // Out-of-order gap: offset > current.length -> gap = true, content untouched
    const gapped = applyTaskEventWithGap(view, {
      id: 4,
      type: "delta",
      taskId: task.id,
      messageId: base.id,
      delta: "世界",
      offset: 5,
      updatedAt: "2026-07-17T08:02:04.000Z",
      createdAt: "2026-07-17T08:02:04.000Z",
    });
    expect(gapped.gap).toBe(true);
    expect(gapped.view.messages[0].content).toBe("你好");
  });

  it("completed 写入终态任务与消息，failed 保留部分内容", () => {
    const task = makeTask({ id: "task-1", status: "running" });
    const base = makeMessage({ id: "m-out", role: "assistant", status: "streaming", content: "部分" });
    let view = applyTaskEvent(emptyView(), {
      type: "snapshot",
      snapshotSeq: 0,
      task,
      message: base,
      createdAt: "2026-07-17T08:02:00.000Z",
    });

    const completedTask = makeTask({ id: "task-1", status: "completed" });
    view = applyTaskEvent(view, {
      id: 9,
      type: "completed",
      task: completedTask,
      message: { ...base, status: "completed", content: "完整回答" },
      createdAt: "2026-07-17T08:02:09.000Z",
    });
    expect(view.tasks[0].status).toBe("completed");
    expect(view.messages[0]).toMatchObject({ status: "completed", content: "完整回答" });

    const failedTask = makeTask({ id: "task-2", status: "failed", retryable: true, outputMessageId: "m-out-2" });
    const failedView = applyTaskEvent(view, {
      id: 10,
      type: "failed",
      task: failedTask,
      message: makeMessage({ id: "m-out-2", role: "assistant", status: "failed", content: "已保存的部分内容" }),
      createdAt: "2026-07-17T08:03:00.000Z",
    });
    expect(failedView.tasks).toHaveLength(2);
    expect(failedView.messages[1]).toMatchObject({ status: "failed", content: "已保存的部分内容" });
  });

  it("activity only updates the matching current attempt and de-duplicates snapshot replay", () => {
    const task = makeTask({ id: "task-1", generationAttempt: 2, status: "streaming", activityEvents: [] });
    let view: ResearchSessionView = { ...emptyView(), tasks: [task] };
    const current = { stage: "requesting_model", status: "started", generationAttempt: 2, route: "disabled", usedFallback: false, callCount: 0, sourceCount: 0, elapsedMs: 1 } as const;
    view = applyTaskEvent(view, { id: 1, type: "activity", taskId: task.id, activity: current, createdAt: "2026-07-17T08:02:00.000Z" });
    view = applyTaskEvent(view, { id: 2, type: "activity", taskId: task.id, activity: current, createdAt: "2026-07-17T08:02:01.000Z" });
    view = applyTaskEvent(view, { id: 3, type: "activity", taskId: task.id, activity: { ...current, generationAttempt: 1 }, createdAt: "2026-07-17T08:02:02.000Z" });
    expect(view.tasks[0].activityEvents).toEqual([current]);
  });

  it("same-attempt task snapshots preserve activity, while a retry starts with no inherited sidecar", () => {
    const activity = { stage: "searching_web", status: "started", generationAttempt: 1, route: "provider_native", usedFallback: false, callCount: 1, sourceCount: 0, elapsedMs: 4 } as const;
    const current = makeTask({ id: "task-1", generationAttempt: 1, activityEvents: [activity] });
    expect(upsertTask([current], makeTask({ id: "task-1", generationAttempt: 1, activityEvents: undefined }))[0]?.activityEvents).toEqual([activity]);
    expect(upsertTask([current], makeTask({ id: "task-1", generationAttempt: 2, activityEvents: undefined }))[0]?.activityEvents).toBeUndefined();
  });

  it("upsertMessage 保持既有顺序，不影响其他消息", () => {
    const first = makeMessage({ id: "m-1", content: "一" });
    const second = makeMessage({ id: "m-2", content: "二" });
    const replaced = upsertMessage([first, second], { ...first, content: "一（新）" });
    expect(replaced.map((message) => message.id)).toEqual(["m-1", "m-2"]);
    expect(replaced[0].content).toBe("一（新）");
    expect(replaced[1]).toBe(second);
  });

  it("viewFromTurn 与 mergeTurn 构造一致的首轮视图", () => {
    const turn = {
      session: makeSession({ id: "session-9", title: "新研究会话" }),
      inputMessage: makeMessage({ id: "m-in", role: "user", content: "问题" }),
      outputMessage: makeMessage({ id: "m-out", role: "assistant", status: "pending", content: "" }),
      task: makeTask({ id: "task-1", inputMessageId: "m-in", outputMessageId: "m-out" }),
    };
    const fromTurn = viewFromTurn(turn);
    const merged = mergeTurn(emptyView(), turn);
    expect(fromTurn.messages.map((message) => message.id)).toEqual(["m-in", "m-out"]);
    expect(merged.messages.map((message) => message.id)).toEqual(["m-in", "m-out"]);
    expect(merged.tasks[0].id).toBe("task-1");
  });

  it("snapshot + historical process_step_delta replay with offset causes zero duplication and appends only non-overlapping tail", () => {
    const task = makeTask({ id: "task-1", status: "running" });
    const step: MessageProcessStep = {
      id: "step-r1",
      seq: 1,
      kind: "reasoning",
      reasoningKind: "reasoning_content",
      text: "ABC",
      status: "running",
      startedAt: "2026-07-17T08:02:00.000Z",
    };
    const base = makeMessage({ id: "m-out", role: "assistant", status: "streaming", content: "", processSteps: [step] });
    let view = applyTaskEvent(emptyView(), {
      type: "snapshot",
      snapshotSeq: 0,
      task,
      message: base,
      createdAt: "2026-07-17T08:02:01.000Z",
    });

    const beforeReplay = view.messages;
    // Replay from cursor=0: offsets 0, 1, 2 are already covered by snapshot "ABC"
    view = applyTaskEvent(view, {
      id: 1,
      type: "process_step_delta",
      taskId: task.id,
      messageId: base.id,
      stepId: step.id,
      seq: 1,
      reasoningKind: "reasoning_content",
      delta: "A",
      offset: 0,
      createdAt: "2026-07-17T08:02:00.100Z",
    });
    expect(view.messages).toBe(beforeReplay);

    view = applyTaskEvent(view, {
      id: 2,
      type: "process_step_delta",
      taskId: task.id,
      messageId: base.id,
      stepId: step.id,
      seq: 1,
      reasoningKind: "reasoning_content",
      delta: "B",
      offset: 1,
      createdAt: "2026-07-17T08:02:00.200Z",
    });
    view = applyTaskEvent(view, {
      id: 3,
      type: "process_step_delta",
      taskId: task.id,
      messageId: base.id,
      stepId: step.id,
      seq: 1,
      reasoningKind: "reasoning_content",
      delta: "C",
      offset: 2,
      createdAt: "2026-07-17T08:02:00.300Z",
    });
    expect(view.messages).toBe(beforeReplay);
    expect(view.messages[0]?.processSteps?.[0]).toMatchObject({ kind: "reasoning", text: "ABC" });

    // Partial overlap: existing "ABC" (len 3), incoming offset 2 delta "CDE" -> appends only "DE"
    view = applyTaskEvent(view, {
      id: 4,
      type: "process_step_delta",
      taskId: task.id,
      messageId: base.id,
      stepId: step.id,
      seq: 1,
      reasoningKind: "reasoning_content",
      delta: "CDE",
      offset: 2,
      createdAt: "2026-07-17T08:02:01.200Z",
    });
    expect(view.messages[0]?.processSteps?.[0]).toMatchObject({ kind: "reasoning", text: "ABCDE" });

    // Contiguous live delta: offset 5 delta "F"
    view = applyTaskEvent(view, {
      id: 5,
      type: "process_step_delta",
      taskId: task.id,
      messageId: base.id,
      stepId: step.id,
      seq: 1,
      reasoningKind: "reasoning_content",
      delta: "F",
      offset: 5,
      createdAt: "2026-07-17T08:02:01.300Z",
    });
    expect(view.messages[0]?.processSteps?.[0]).toMatchObject({ kind: "reasoning", text: "ABCDEF" });
  });

  it("ignores late process_step_delta for completed or stopped reasoning steps", () => {
    const completedStep: MessageProcessStep = {
      id: "step-done",
      seq: 1,
      kind: "reasoning",
      reasoningKind: "reasoning_content",
      text: "完整思考",
      status: "completed",
      startedAt: "2026-07-17T08:02:00.000Z",
      completedAt: "2026-07-17T08:02:05.000Z",
    };
    const stoppedStep: MessageProcessStep = {
      id: "step-stopped",
      seq: 2,
      kind: "reasoning",
      reasoningKind: "reasoning_content",
      text: "中止思考",
      status: "stopped",
      startedAt: "2026-07-17T08:02:06.000Z",
      completedAt: "2026-07-17T08:02:07.000Z",
    };
    const messages = [
      makeMessage({
        id: "m-out",
        role: "assistant",
        status: "streaming",
        processSteps: [completedStep, stoppedStep],
      }),
    ];

    const afterCompletedLate = applyProcessStepEvent(messages, {
      id: 10,
      type: "process_step_delta",
      taskId: "task-1",
      messageId: "m-out",
      stepId: completedStep.id,
      seq: 1,
      reasoningKind: "reasoning_content",
      delta: "迟到碎片",
      offset: 4,
      createdAt: "2026-07-17T08:02:08.000Z",
    });
    expect(afterCompletedLate).toBe(messages);

    const afterStoppedLate = applyProcessStepEvent(messages, {
      id: 11,
      type: "process_step_delta",
      taskId: "task-1",
      messageId: "m-out",
      stepId: stoppedStep.id,
      seq: 2,
      reasoningKind: "reasoning_content",
      delta: "迟到碎片",
      createdAt: "2026-07-17T08:02:08.100Z",
    });
    expect(afterStoppedLate).toBe(messages);
  });

  it("delta and citation_candidate preserve exact processSteps reference while authoritative events replace cleanly", () => {
    const steps: MessageProcessStep[] = [
      {
        id: "step-r1",
        seq: 1,
        kind: "reasoning",
        reasoningKind: "reasoning_content",
        text: "推理完成",
        status: "completed",
        startedAt: "2026-07-17T08:02:00.000Z",
        completedAt: "2026-07-17T08:02:02.000Z",
      },
    ];
    const task = makeTask({ id: "task-1", outputMessageId: "m-out", status: "streaming" });
    const base = makeMessage({ id: "m-out", role: "assistant", status: "streaming", content: "", processSteps: steps });

    let sessionView = applyTaskEvent(emptyView(), {
      type: "snapshot",
      snapshotSeq: 0,
      task,
      message: base,
      createdAt: "2026-07-17T08:02:02.000Z",
    });
    let nodeView: ResearchNodeView = makeNodeView({ messages: [base], tasks: [task] });

    const deltaEvent: ResearchTaskEvent = {
      id: 1,
      type: "delta",
      taskId: task.id,
      messageId: base.id,
      delta: "你好",
      offset: 0,
      updatedAt: "2026-07-17T08:02:03.000Z",
      createdAt: "2026-07-17T08:02:03.000Z",
    };
    sessionView = applyTaskEvent(sessionView, deltaEvent);
    nodeView = applyNodeEvent(nodeView, deltaEvent);

    expect(sessionView.messages[0]?.content).toBe("你好");
    expect(sessionView.messages[0]?.processSteps).toBe(steps);
    expect(nodeView.messages[0]?.content).toBe("你好");
    expect(nodeView.messages[0]?.processSteps).toBe(steps);

    const citationEvent: ResearchTaskEvent = {
      id: 2,
      type: "citation_candidate",
      candidate: {
        sourceOrdinal: 1,
        startOffset: 0,
        endOffset: 2,
      },
      message: { ...base, content: "你好", processSteps: undefined },
      createdAt: "2026-07-17T08:02:04.000Z",
    };
    sessionView = applyTaskEvent(sessionView, citationEvent);
    nodeView = applyNodeEvent(nodeView, citationEvent);
    expect(sessionView.messages[0]?.processSteps).toBe(steps);
    expect(nodeView.messages[0]?.processSteps).toBe(steps);

    // Authoritative events MUST NOT inherit stale processSteps when incoming omits processSteps
    const authoritativeEvents: ResearchTaskEvent[] = [
      {
        type: "snapshot",
        snapshotSeq: 0,
        task: { ...task, status: "queued" },
        message: { ...base, content: "", status: "pending", processSteps: undefined },
        createdAt: "2026-07-17T08:02:05.000Z",
      },
      {
        id: 97,
        type: "completed",
        task: { ...task, status: "completed" },
        message: { ...base, content: "", status: "completed", processSteps: undefined },
        createdAt: "2026-07-17T08:02:05.000Z",
      },
      {
        id: 98,
        type: "failed",
        task: { ...task, status: "failed" },
        message: { ...base, content: "", status: "failed", processSteps: undefined },
        createdAt: "2026-07-17T08:02:05.000Z",
      },
      {
        id: 99,
        type: "stopped",
        task: { ...task, status: "stopped" },
        message: { ...base, content: "", status: "stopped", processSteps: undefined },
        createdAt: "2026-07-17T08:02:05.000Z",
      },
    ];
    for (const authoritativeEvent of authoritativeEvents) {
      const nextSession = applyTaskEvent(sessionView, authoritativeEvent);
      const nextNode = applyNodeEvent(nodeView, authoritativeEvent);
      expect(nextSession.messages[0]?.processSteps).toBeUndefined();
      expect(nextNode.messages[0]?.processSteps).toBeUndefined();
    }
  });

  it("mergeStreamingMessage replaces processSteps when incoming explicitly provides them", () => {
    const oldSteps: MessageProcessStep[] = [];
    const nextSteps: MessageProcessStep[] = [
      {
        id: "step-1",
        seq: 1,
        kind: "stage",
        title: "核验中",
        status: "running",
        startedAt: "2026-07-17T08:02:00.000Z",
      },
    ];
    const current = makeMessage({ id: "m-out", role: "assistant", content: "a", processSteps: oldSteps });
    const merged = mergeStreamingMessage([current], { ...current, content: "ab", processSteps: nextSteps });
    expect(merged[0]?.processSteps).toBe(nextSteps);
  });

  it("body_demoted_to_commentary clears streamed body and merges authoritative commentary step", () => {
    const reasoningStep: MessageProcessStep = {
      id: "step-r1",
      seq: 1,
      kind: "reasoning",
      reasoningKind: "reasoning_content",
      text: "先查资料",
      status: "completed",
      startedAt: "2026-07-17T08:02:00.000Z",
      completedAt: "2026-07-17T08:02:01.000Z",
    };
    const commentaryStep: Extract<MessageProcessStep, { kind: "commentary" }> = {
      id: "step-c1",
      seq: 2,
      kind: "commentary",
      text: "我先确认一下。",
      status: "completed",
      startedAt: "2026-07-17T08:02:01.000Z",
      completedAt: "2026-07-17T08:02:02.000Z",
    };
    const msg = makeMessage({
      id: "m-out",
      role: "assistant",
      status: "streaming",
      content: "我先确认一下。",
      processSteps: [reasoningStep],
    });
    const view = applyTaskEvent(
      { ...emptyView(), messages: [msg] },
      {
        id: 6,
        type: "body_demoted_to_commentary",
        taskId: "task-1",
        messageId: msg.id,
        step: commentaryStep,
        message: { ...msg, content: "", processSteps: [reasoningStep, commentaryStep] },
        createdAt: "2026-07-17T08:02:02.000Z",
      },
    );
    expect(view.messages[0]?.content).toBe("");
    expect(view.messages[0]?.processSteps).toEqual([reasoningStep, commentaryStep]);
  });

  it("pauseTaskOutputMessage and clearTaskOutputMessageForNewAttempt update target message cleanly", () => {
    const running: MessageProcessStep = {
      id: "step-r1",
      seq: 1,
      kind: "tool_call",
      toolCallId: "call-1",
      toolName: "web_search",
      label: "联网检索",
      status: "running",
      startedAt: "2026-07-17T08:02:00.000Z",
    };
    const done: MessageProcessStep = {
      id: "step-r0",
      seq: 0,
      kind: "reasoning",
      reasoningKind: "reasoning_content",
      text: "分析",
      status: "completed",
      startedAt: "2026-07-17T08:01:58.000Z",
      completedAt: "2026-07-17T08:01:59.000Z",
    };
    const msg = makeMessage({
      id: "m-out",
      role: "assistant",
      status: "streaming",
      content: "部分正文",
      processSteps: [done, running],
      toolsDegradedNotice: "旧提示",
    });

    const paused = pauseTaskOutputMessage([msg], "m-out", "2026-07-17T08:02:10.000Z");
    expect(paused[0]?.status).toBe("paused");
    expect(paused[0]?.processSteps?.[0]).toBe(done);
    expect(paused[0]?.processSteps?.[1]).toEqual({
      ...running,
      status: "stopped",
      completedAt: "2026-07-17T08:02:10.000Z",
    });

    const cleared = clearTaskOutputMessageForNewAttempt(paused, "m-out", "2026-07-17T08:02:20.000Z");
    expect(cleared[0]).toMatchObject({
      id: "m-out",
      content: "",
      status: "pending",
      processSteps: undefined,
      toolsDegradedNotice: undefined,
      updatedAt: "2026-07-17T08:02:20.000Z",
    });
  });
});
