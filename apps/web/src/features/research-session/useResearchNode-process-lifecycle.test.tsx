import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { MessageProcessStep, ResearchNodeView, ResearchTaskEvent } from "@clew/capture-contracts";
import type { ApiClient } from "../../api/client";
import { ServicesProvider, type AppServices } from "../../app/services";
import { makeMessage, makeNode, makeNodeView, makeSession, makeTask } from "../../test/fakes";
import { useResearchNode } from "./useResearchNode";

function renderNode(
  api: Partial<ApiClient>,
  connectTaskEvents: AppServices["connectTaskEvents"] = vi.fn(() => ({
    close: vi.fn(),
    syncNow: vi.fn(),
    mode: "streaming" as const,
    lastEventId: 0,
  })),
) {
  const services = { api: api as ApiClient, connectTaskEvents } as unknown as AppServices;
  return renderHook(() => useResearchNode("node-1"), {
    wrapper: ({ children }) => <ServicesProvider services={services}>{children}</ServicesProvider>,
  });
}

describe("useResearchNode process lifecycle", () => {
  it("pauseTask immediately stops running processSteps with updatedAt and retires active stream", async () => {
    const runningReasoning: MessageProcessStep = {
      id: "step-r1",
      seq: 1,
      kind: "reasoning",
      reasoningKind: "reasoning_content",
      text: "正在分析问题",
      status: "running",
      startedAt: "2026-07-17T08:02:00.000Z",
    };
    const completedTool: MessageProcessStep = {
      id: "step-t1",
      seq: 2,
      kind: "tool_call",
      toolCallId: "call-1",
      toolName: "web_search",
      label: "联网检索",
      status: "completed",
      startedAt: "2026-07-17T08:02:01.000Z",
      completedAt: "2026-07-17T08:02:02.000Z",
    };
    const runningStage: MessageProcessStep = {
      id: "step-s1",
      seq: 3,
      kind: "stage",
      title: "交叉核验",
      status: "running",
      startedAt: "2026-07-17T08:02:03.000Z",
    };
    const message = makeMessage({
      id: "m-out",
      role: "assistant",
      status: "streaming",
      content: "半截正文",
      processSteps: [runningReasoning, completedTool, runningStage],
    });
    const task = makeTask({
      id: "task-1",
      nodeId: "node-1",
      outputMessageId: message.id,
      status: "streaming",
      generationAttempt: 1,
    });
    const view: ResearchNodeView = makeNodeView({
      node: makeNode({ id: "node-1", sessionId: "session-1" }),
      session: makeSession({ id: "session-1" }),
      messages: [message],
      tasks: [task],
    });
    const pausedAt = "2026-07-17T08:02:10.000Z";
    const closeStream = vi.fn();
    const connectTaskEvents = vi.fn<AppServices["connectTaskEvents"]>(() => ({
      close: closeStream,
      syncNow: vi.fn(),
      mode: "streaming" as const,
      lastEventId: 0,
    }));
    const pauseResearchTask = vi.fn().mockResolvedValue({ ...task, status: "paused", updatedAt: pausedAt });
    const { result, unmount } = renderNode(
      { getResearchNodeView: vi.fn().mockResolvedValue(view), pauseResearchTask },
      connectTaskEvents,
    );

    try {
      await waitFor(() => expect(result.current.state.kind).toBe("ready"));
      await waitFor(() => expect(connectTaskEvents).toHaveBeenCalledTimes(1));

      await act(async () => {
        await result.current.pauseTask(task);
      });

      expect(closeStream).toHaveBeenCalled();
      expect(result.current.state.kind).toBe("ready");
      if (result.current.state.kind === "ready") {
        expect(result.current.state.view.tasks[0]?.status).toBe("paused");
        const updatedMsg = result.current.state.view.messages[0]!;
        expect(updatedMsg.status).toBe("paused");
        expect(updatedMsg.content).toBe("半截正文");
        expect(updatedMsg.processSteps).toEqual([
          { ...runningReasoning, status: "stopped", completedAt: pausedAt },
          completedTool,
          { ...runningStage, status: "stopped", completedAt: pausedAt },
        ]);
        expect(updatedMsg.processSteps?.[1]).toBe(completedTool);
      }
    } finally {
      unmount();
    }
  });

  it.each([
    { action: "retryTask" as const, apiMethod: "retryResearchTask" as const, initialStatus: "failed" as const },
    { action: "resumeTask" as const, apiMethod: "resumeResearchTask" as const, initialStatus: "paused" as const },
    { action: "regenerateTask" as const, apiMethod: "regenerateResearchTask" as const, initialStatus: "completed" as const },
  ])("$action optimistically clears output message content, processSteps, and toolsDegradedNotice on a new queued attempt", async ({
    action,
    apiMethod,
    initialStatus,
  }) => {
    const oldStep: MessageProcessStep = {
      id: "step-old",
      seq: 1,
      kind: "reasoning",
      reasoningKind: "reasoning_content",
      text: "上一轮思考",
      status: "completed",
      startedAt: "2026-07-17T08:01:00.000Z",
      completedAt: "2026-07-17T08:01:05.000Z",
    };
    const otherMessage = makeMessage({ id: "m-user", role: "user", content: "原始问题" });
    const outputMessage = makeMessage({
      id: "m-out",
      role: "assistant",
      status: initialStatus === "completed" ? "completed" : initialStatus,
      content: "上一轮正文",
      processSteps: [oldStep],
      toolsDegradedNotice: "旧降级提示",
    });
    const task = makeTask({
      id: "task-1",
      nodeId: "node-1",
      inputMessageId: otherMessage.id,
      outputMessageId: outputMessage.id,
      status: initialStatus,
      retryable: initialStatus === "failed",
      generationAttempt: 1,
    });
    const view: ResearchNodeView = makeNodeView({
      node: makeNode({ id: "node-1", sessionId: "session-1" }),
      session: makeSession({ id: "session-1" }),
      messages: [otherMessage, outputMessage],
      tasks: [task],
    });
    const queuedAt = "2026-07-17T08:03:00.000Z";
    const queuedTask = { ...task, status: "queued" as const, generationAttempt: 2, updatedAt: queuedAt };
    const { result, unmount } = renderNode({
      getResearchNodeView: vi.fn().mockResolvedValue(view),
      [apiMethod]: vi.fn().mockResolvedValue(queuedTask),
    });

    try {
      await waitFor(() => expect(result.current.state.kind).toBe("ready"));
      await act(async () => {
        await result.current[action](task);
      });

      expect(result.current.state.kind).toBe("ready");
      if (result.current.state.kind === "ready") {
        expect(result.current.state.view.tasks[0]).toMatchObject({ status: "queued", generationAttempt: 2 });
        expect(result.current.state.view.messages[0]).toBe(otherMessage);
        const cleared = result.current.state.view.messages[1]!;
        expect(cleared.content).toBe("");
        expect(cleared.status).toBe("pending");
        expect(cleared.processSteps).toBeUndefined();
        expect(cleared.toolsDegradedNotice).toBeUndefined();
      }
    } finally {
      unmount();
    }
  });

  it("retryTask preserves existing output message when backend returns same generationAttempt (preserveContent)", async () => {
    const existingStep: MessageProcessStep = {
      id: "step-keep",
      seq: 1,
      kind: "reasoning",
      reasoningKind: "reasoning_content",
      text: "保留的思考",
      status: "completed",
      startedAt: "2026-07-17T08:01:00.000Z",
      completedAt: "2026-07-17T08:01:05.000Z",
    };
    const outputMessage = makeMessage({
      id: "m-out",
      role: "assistant",
      status: "failed",
      content: "已有部分正文",
      processSteps: [existingStep],
    });
    const task = makeTask({
      id: "task-1",
      nodeId: "node-1",
      outputMessageId: outputMessage.id,
      status: "failed",
      retryable: true,
      generationAttempt: 1,
    });
    const view: ResearchNodeView = makeNodeView({
      node: makeNode({ id: "node-1", sessionId: "session-1" }),
      session: makeSession({ id: "session-1" }),
      messages: [outputMessage],
      tasks: [task],
    });
    const sameAttemptQueued = { ...task, status: "queued" as const, generationAttempt: 1 };
    const { result, unmount } = renderNode({
      getResearchNodeView: vi.fn().mockResolvedValue(view),
      retryResearchTask: vi.fn().mockResolvedValue(sameAttemptQueued),
    });

    try {
      await waitFor(() => expect(result.current.state.kind).toBe("ready"));
      await act(async () => {
        await result.current.retryTask(task);
      });

      expect(result.current.state.kind).toBe("ready");
      if (result.current.state.kind === "ready") {
        expect(result.current.state.view.messages[0]).toBe(outputMessage);
        expect(result.current.state.view.messages[0]?.content).toBe("已有部分正文");
        expect(result.current.state.view.messages[0]?.processSteps).toEqual([existingStep]);
      }
    } finally {
      unmount();
    }
  });

  it("retryTask syncs node composerPreferences when backend reroutes a quota-exhausted task to a personal connection", async () => {
    const outputMessage = makeMessage({
      id: "m-out",
      role: "assistant",
      status: "failed",
      content: "",
    });
    const failedQuotaTask = makeTask({
      id: "task-quota",
      nodeId: "node-1",
      outputMessageId: outputMessage.id,
      status: "failed",
      retryable: true,
      generationAttempt: 1,
      error: { code: "quota_exhausted", message: "剩余免费体验额度不足以完成本次回答，请在账号与模型设置中配置个人 API Key。" },
      executionIntent: {
        schemaVersion: 1,
        frozenAt: "2026-12-02T00:00:00.000Z",
        taskMode: "chat",
        model: {
          purpose: "chat",
          configurationSource: "node_selection",
          configurationVersion: 1,
          providerProfileId: "website-platform",
          connectionId: "website-platform",
          modelId: "deepseek-flash",
          provider: "deepseek",
          model: "deepseek-flash",
          apiMode: "openai_chat_completions",
        },
        webSearch: { mode: "off", route: "disabled", requestedBackend: "disabled", fallbackPolicy: "disabled", availableAtSubmission: false },
        thinking: { requested: false, applied: false },
      },
    });
    const reroutedQueued = {
      ...failedQuotaTask,
      status: "queued" as const,
      retryable: false,
      generationAttempt: 2,
      error: undefined,
      provider: "openai",
      model: "gpt-4.1-mini",
      executionIntent: {
        ...failedQuotaTask.executionIntent!,
        model: {
          ...failedQuotaTask.executionIntent!.model,
          providerProfileId: "personal-openai",
          connectionId: "personal-openai",
          modelId: "gpt-4.1-mini",
          provider: "openai",
          model: "gpt-4.1-mini",
        },
      },
    };
    const view: ResearchNodeView = makeNodeView({
      node: makeNode({
        id: "node-1",
        sessionId: "session-1",
        composerPreferences: {
          webSearchMode: "off",
          thinkingEnabled: false,
          modelSelection: { connectionId: "website-platform", modelId: "deepseek-flash" },
        },
      }),
      session: makeSession({ id: "session-1" }),
      messages: [outputMessage],
      tasks: [failedQuotaTask],
    });
    const { result, unmount } = renderNode({
      getResearchNodeView: vi.fn().mockResolvedValue(view),
      retryResearchTask: vi.fn().mockResolvedValue(reroutedQueued),
    });

    try {
      await waitFor(() => expect(result.current.state.kind).toBe("ready"));
      await act(async () => {
        await result.current.retryTask(failedQuotaTask);
      });

      expect(result.current.state.kind).toBe("ready");
      if (result.current.state.kind === "ready") {
        expect(result.current.state.view.node.composerPreferences?.modelSelection).toEqual({
          connectionId: "personal-openai",
          modelId: "gpt-4.1-mini",
        });
      }
    } finally {
      unmount();
    }
  });

  it("deduplicates replayed process_step_delta events and preserves processSteps reference across body deltas", async () => {
    const initialMsg = makeMessage({ id: "m-out", role: "assistant", status: "streaming", content: "" });
    const task = makeTask({
      id: "task-1",
      nodeId: "node-1",
      outputMessageId: initialMsg.id,
      status: "streaming",
      generationAttempt: 1,
    });
    const view: ResearchNodeView = makeNodeView({
      node: makeNode({ id: "node-1", sessionId: "session-1" }),
      session: makeSession({ id: "session-1" }),
      messages: [initialMsg],
      tasks: [task],
    });

    let emitEvent!: (event: ResearchTaskEvent) => void;
    const connectTaskEvents = vi.fn<AppServices["connectTaskEvents"]>((options) => {
      emitEvent = options.onEvent;
      return { close: vi.fn(), syncNow: vi.fn(), mode: "streaming" as const, lastEventId: 0 };
    });

    const { result, unmount } = renderNode(
      { getResearchNodeView: vi.fn().mockResolvedValue(view) },
      connectTaskEvents,
    );

    try {
      await waitFor(() => expect(connectTaskEvents).toHaveBeenCalledTimes(1));

      const runningStep: MessageProcessStep = {
        id: "step-r1",
        seq: 1,
        kind: "reasoning",
        reasoningKind: "reasoning_content",
        text: "ABC",
        status: "running",
        startedAt: "2026-07-17T08:02:00.000Z",
      };
      // 1. Snapshot arrives with accumulated "ABC"
      act(() => {
        emitEvent({
          type: "snapshot",
          snapshotSeq: 0,
          task,
          message: { ...initialMsg, processSteps: [runningStep] },
          createdAt: "2026-07-17T08:02:01.000Z",
        });
      });

      // 2. Server replays historical deltas from cursor=0 plus one live delta "D"
      act(() => {
        emitEvent({
          id: 1,
          type: "process_step_delta",
          taskId: task.id,
          messageId: initialMsg.id,
          stepId: "step-r1",
          seq: 1,
          reasoningKind: "reasoning_content",
          delta: "A",
          offset: 0,
          createdAt: "2026-07-17T08:02:00.100Z",
        });
        emitEvent({
          id: 2,
          type: "process_step_delta",
          taskId: task.id,
          messageId: initialMsg.id,
          stepId: "step-r1",
          seq: 1,
          reasoningKind: "reasoning_content",
          delta: "BC",
          offset: 1,
          createdAt: "2026-07-17T08:02:00.200Z",
        });
        emitEvent({
          id: 3,
          type: "process_step_delta",
          taskId: task.id,
          messageId: initialMsg.id,
          stepId: "step-r1",
          seq: 1,
          reasoningKind: "reasoning_content",
          delta: "D",
          offset: 3,
          createdAt: "2026-07-17T08:02:01.100Z",
        });
        // Non-delta event synchronously drains buffered deltas first
        emitEvent({
          id: 4,
          type: "process_step",
          taskId: task.id,
          messageId: initialMsg.id,
          step: { ...runningStep, text: "ABCD", status: "completed", completedAt: "2026-07-17T08:02:02.000Z" },
          createdAt: "2026-07-17T08:02:02.000Z",
        });
      });

      let stepsBeforeBodyDelta: MessageProcessStep[] | undefined;
      expect(result.current.state.kind).toBe("ready");
      if (result.current.state.kind === "ready") {
        stepsBeforeBodyDelta = result.current.state.view.messages[0]?.processSteps;
        expect(stepsBeforeBodyDelta).toHaveLength(1);
        expect(stepsBeforeBodyDelta?.[0]).toMatchObject({ kind: "reasoning", text: "ABCD", status: "completed" });
      }

      // 3. Body delta arrives as lightweight { offset, delta }
      act(() => {
        emitEvent({
          id: 5,
          type: "delta",
          taskId: task.id,
          messageId: initialMsg.id,
          delta: "正文第一段",
          offset: 0,
          updatedAt: "2026-07-17T08:02:03.000Z",
          createdAt: "2026-07-17T08:02:03.000Z",
        });
      });
      await waitFor(() => {
        expect(result.current.state.kind).toBe("ready");
        if (result.current.state.kind === "ready") {
          expect(result.current.state.view.messages[0]?.content).toBe("正文第一段");
        }
      });
      if (result.current.state.kind === "ready") {
        expect(result.current.state.view.messages[0]?.processSteps).toBe(stepsBeforeBodyDelta);
      }
    } finally {
      unmount();
    }
  });

  it("onConnected / pauseTask / paused 事件清空 streamNotice，且 visibilitychange 与 online 以 { force: false } 同步", async () => {
    const message = makeMessage({ id: "m-out", role: "assistant", status: "streaming", content: "生成中" });
    const task = makeTask({ id: "task-1", nodeId: "node-1", outputMessageId: message.id, status: "streaming", generationAttempt: 1 });
    const view: ResearchNodeView = makeNodeView({
      node: makeNode({ id: "node-1", sessionId: "session-1" }),
      session: makeSession({ id: "session-1" }),
      messages: [message],
      tasks: [task],
    });
    const syncNow = vi.fn();
    const close = vi.fn();
    let streamOpts!: Parameters<AppServices["connectTaskEvents"]>[0];
    const connectTaskEvents = vi.fn<AppServices["connectTaskEvents"]>((options) => {
      streamOpts = options;
      return { close, syncNow, mode: "streaming" as const, lastEventId: 0 };
    });
    const pauseResearchTask = vi.fn().mockResolvedValue({ ...task, status: "paused", updatedAt: "2026-07-17T08:02:10.000Z" });
    const { result, unmount } = renderNode(
      { getResearchNodeView: vi.fn().mockResolvedValue(view), pauseResearchTask },
      connectTaskEvents,
    );

    try {
      await waitFor(() => expect(connectTaskEvents).toHaveBeenCalledTimes(1));

      act(() => { streamOpts.onReconnecting?.(1); });
      expect(result.current.streamNotice).toBe("reconnecting");

      act(() => { streamOpts.onConnected?.(); });
      expect(result.current.streamNotice).toBe("idle");

      act(() => { streamOpts.onFallbackToPolling?.(); });
      expect(result.current.streamNotice).toBe("polling");

      // visibilitychange(visible) & window.online call syncNow({ force: false })
      act(() => { document.dispatchEvent(new Event("visibilitychange")); });
      act(() => { window.dispatchEvent(new Event("online")); });
      expect(syncNow).toHaveBeenCalledTimes(2);
      expect(syncNow).toHaveBeenNthCalledWith(1, { force: false });
      expect(syncNow).toHaveBeenNthCalledWith(2, { force: false });

      // Paused event via onTask retires stream & clears streamNotice
      act(() => { streamOpts.onTask({ ...task, status: "paused", updatedAt: "2026-07-17T08:02:09.000Z" }); });
      expect(close).toHaveBeenCalledTimes(1);
      expect(result.current.streamNotice).toBe("idle");

      // Also verify pauseTask clears residual streamNotice
      act(() => { streamOpts.onReconnecting?.(1); });
      await act(async () => { await result.current.pauseTask(task); });
      expect(result.current.streamNotice).toBe("idle");
    } finally {
      unmount();
    }
  });

  it("检测到 delta 偏移缺口时合并触发单次 syncNow({ force: true }) 并通过追平 snapshot 清除缺口状态", async () => {
    const message = makeMessage({ id: "m-out", role: "assistant", status: "streaming", content: "A" });
    const task = makeTask({ id: "task-gap", nodeId: "node-1", outputMessageId: message.id, status: "streaming", generationAttempt: 1 });
    const view: ResearchNodeView = makeNodeView({
      node: makeNode({ id: "node-1", sessionId: "session-1" }),
      session: makeSession({ id: "session-1" }),
      messages: [message],
      tasks: [task],
    });
    let streamOpts!: Parameters<AppServices["connectTaskEvents"]>[0];
    const syncNow = vi.fn();
    const connectTaskEvents = vi.fn<AppServices["connectTaskEvents"]>((options) => {
      streamOpts = options;
      return { close: vi.fn(), syncNow, mode: "streaming", lastEventId: 0 };
    });
    const { result, unmount } = renderNode(
      { getResearchNodeView: vi.fn().mockResolvedValue(view) },
      connectTaskEvents,
    );

    try {
      await waitFor(() => expect(result.current.state.kind).toBe("ready"));
      await waitFor(() => expect(connectTaskEvents).toHaveBeenCalledTimes(1));

      // 同帧内多条缺口 delta 只触发 1 次 syncNow({ force: true })
      act(() => {
        streamOpts.onEvent({
          id: 2,
          type: "delta",
          taskId: task.id,
          messageId: message.id,
          delta: "CD",
          offset: 2,
          updatedAt: "2026-07-17T08:02:02.000Z",
          createdAt: "2026-07-17T08:02:02.000Z",
        });
        streamOpts.onEvent({
          id: 3,
          type: "delta",
          taskId: task.id,
          messageId: message.id,
          delta: "EF",
          offset: 4,
          updatedAt: "2026-07-17T08:02:03.000Z",
          createdAt: "2026-07-17T08:02:03.000Z",
        });
      });

      await waitFor(() => expect(syncNow).toHaveBeenCalledTimes(1));
      expect(syncNow).toHaveBeenCalledWith({ force: true });

      // 缺口重同步未结束前，后续新的缺口 delta 不重复触发 syncNow
      act(() => {
        streamOpts.onEvent({
          id: 4,
          type: "delta",
          taskId: task.id,
          messageId: message.id,
          delta: "GH",
          offset: 6,
          updatedAt: "2026-07-17T08:02:04.000Z",
          createdAt: "2026-07-17T08:02:04.000Z",
        });
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(syncNow).toHaveBeenCalledTimes(1);

      // 追平 snapshot 到达后恢复正文并清理 gapSyncingRef
      act(() => {
        streamOpts.onEvent({
          type: "snapshot",
          snapshotSeq: 4,
          task,
          message: { ...message, content: "ABCD" },
          createdAt: "2026-07-17T08:02:05.000Z",
        });
        streamOpts.onEvent({
          id: 5,
          type: "delta",
          taskId: task.id,
          messageId: message.id,
          delta: "E",
          offset: 4,
          updatedAt: "2026-07-17T08:02:06.000Z",
          createdAt: "2026-07-17T08:02:06.000Z",
        });
      });

      await waitFor(() => {
        expect(result.current.state.kind).toBe("ready");
        if (result.current.state.kind === "ready") {
          expect(result.current.state.view.messages[0]?.content).toBe("ABCDE");
        }
      });
    } finally {
      unmount();
    }
  });
});
