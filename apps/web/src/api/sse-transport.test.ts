import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyIdempotentTextDelta,
  type ResearchDocumentExplanationRecord,
  type ResearchSessionView,
  type ResearchTermPreviewRecord,
} from "@clew/capture-contracts";
import { ApiRequestError } from "./errors";
import { connectImportEvents } from "./import-events";
import { connectSseTransport } from "./sse-transport";
import { connectTaskEvents } from "./task-events";
import {
  applyDocumentExplanationEvent,
  applyTermPreviewEvent,
  connectDocumentExplanationEvents,
  connectTermPreviewEvents,
} from "./term-preview-events";
import { applyTaskEventWithGap } from "../features/research-session/session-view";
import { FakeEventSource, makeAttachment, makeImportTask, makeMessage, makeSession, makeTask } from "../test/fakes";

function makePreview(overrides: Partial<ResearchTermPreviewRecord> = {}): ResearchTermPreviewRecord {
  return {
    id: "preview-1",
    sessionId: "session-1",
    nodeId: "node-1",
    messageId: "msg-1",
    marker: { text: "Attention", category: "concept", blockOrdinal: 0, startOffset: 0, endOffset: 9 },
    markerKey: "marker-1",
    idempotencyKey: "idem-1",
    selectionId: "sel-1",
    mode: "compact",
    status: "running",
    content: "",
    retryable: false,
    promptVersion: "term-preview-v1",
    createdAt: "2026-12-03T00:00:00.000Z",
    updatedAt: "2026-12-03T00:00:00.000Z",
    ...overrides,
  };
}

function makeDocExplanation(
  overrides: Partial<ResearchDocumentExplanationRecord> = {},
): ResearchDocumentExplanationRecord {
  return {
    id: "doc-exp-1",
    documentId: "doc-1",
    sessionId: "session-1",
    nodeId: "node-1",
    snapshotId: "snap-1",
    selectionId: "sel-1",
    markerKey: "doc-key-1",
    marker: { text: "KV Cache", category: "concept", blockOrdinal: 0, startOffset: 0, endOffset: 8 },
    mode: "detailed",
    status: "running",
    content: "",
    retryable: false,
    model: {
      purpose: "chat",
      provider: "test",
      model: "model",
      apiMode: "openai_chat_completions",
      configurationSource: "purpose_route",
      configurationVersion: 1,
    },
    createdAt: "2026-12-03T00:00:00.000Z",
    updatedAt: "2026-12-03T00:00:00.000Z",
    ...overrides,
  };
}

describe("applyIdempotentTextDelta & S11 SSE transport", () => {
  afterEach(() => {
    vi.useRealTimers();
    FakeEventSource.reset();
  });

  it("applyIdempotentTextDelta 覆盖空增量、精确追加、重叠切片、全量重放与缺口检测", () => {
    expect(applyIdempotentTextDelta("hello", 5, "")).toEqual({ text: "hello", changed: false, gap: false });
    expect(applyIdempotentTextDelta("hello", 5, " world")).toEqual({
      text: "hello world",
      changed: true,
      gap: false,
    });
    expect(applyIdempotentTextDelta("hello wor", 5, " world")).toEqual({
      text: "hello world",
      changed: true,
      gap: false,
    });
    expect(applyIdempotentTextDelta("hello world", 0, "hello")).toEqual({
      text: "hello world",
      changed: false,
      gap: false,
    });
    expect(applyIdempotentTextDelta("hello world", 6, "world")).toEqual({
      text: "hello world",
      changed: false,
      gap: false,
    });
    expect(applyIdempotentTextDelta("hello", 6, "world")).toEqual({
      text: "hello",
      changed: false,
      gap: true,
    });
  });

  it("applyTermPreviewEvent 与 applyDocumentExplanationEvent 支持 primary/expanding 偏移幂等归约、缺口检测与权威覆盖", () => {
    let preview: ResearchTermPreviewRecord | undefined = makePreview({ status: "queued", content: "" });

    // primary delta 0 -> "AB", 重复片段 -> 忽略, 重叠 -> 追加 "C"
    let res = applyTermPreviewEvent(preview, {
      id: 1,
      type: "delta",
      previewId: "preview-1",
      target: "primary",
      delta: "AB",
      offset: 0,
      updatedAt: "2026-12-03T00:00:01.000Z",
      createdAt: "2026-12-03T00:00:01.000Z",
    });
    expect(res.gap).toBe(false);
    expect(res.record?.status).toBe("running");
    expect(res.record?.content).toBe("AB");
    preview = res.record;

    res = applyTermPreviewEvent(preview, {
      id: 2,
      type: "delta",
      previewId: "preview-1",
      target: "primary",
      delta: "BC",
      offset: 1,
      updatedAt: "2026-12-03T00:00:02.000Z",
      createdAt: "2026-12-03T00:00:02.000Z",
    });
    expect(res.gap).toBe(false);
    expect(res.record?.content).toBe("ABC");
    preview = res.record;

    // 缺口 offset=5 > 3 -> gap: true
    res = applyTermPreviewEvent(preview, {
      id: 3,
      type: "delta",
      previewId: "preview-1",
      target: "primary",
      delta: "F",
      offset: 5,
      updatedAt: "2026-12-03T00:00:03.000Z",
      createdAt: "2026-12-03T00:00:03.000Z",
    });
    expect(res.gap).toBe(true);
    expect(res.record).toBe(preview);

    // expanding thinking_delta & delta
    let doc: ResearchDocumentExplanationRecord | undefined = makeDocExplanation({
      content: "基础说明",
      expanding: { status: "queued", content: "", updatedAt: "2026-12-03T00:00:00.000Z" },
    });
    let docRes = applyDocumentExplanationEvent(doc, {
      id: 1,
      type: "thinking_delta",
      explanationId: "doc-exp-1",
      target: "expanding",
      delta: "思考中",
      offset: 0,
      updatedAt: "2026-12-03T00:00:01.000Z",
      createdAt: "2026-12-03T00:00:01.000Z",
    });
    expect(docRes.gap).toBe(false);
    expect(docRes.record?.expanding?.status).toBe("running");
    expect(docRes.record?.expanding?.reasoning).toBe("思考中");
    doc = docRes.record;

    docRes = applyDocumentExplanationEvent(doc, {
      id: 2,
      type: "delta",
      explanationId: "doc-exp-1",
      target: "expanding",
      delta: "深入解析",
      offset: 0,
      updatedAt: "2026-12-03T00:00:02.000Z",
      createdAt: "2026-12-03T00:00:02.000Z",
    });
    expect(docRes.gap).toBe(false);
    expect(docRes.record?.expanding?.content).toBe("深入解析");
    doc = docRes.record;

    // 权威 reset_body 整包覆盖
    const resetDoc = makeDocExplanation({ id: "doc-exp-1", content: "", status: "running" });
    docRes = applyDocumentExplanationEvent(doc, {
      id: 3,
      type: "reset_body",
      explanation: resetDoc,
      createdAt: "2026-12-03T00:00:03.000Z",
    });
    expect(docRes.gap).toBe(false);
    expect(docRes.record).toBe(resetDoc);

    // 终态后忽略迟到 delta
    const completedDoc = makeDocExplanation({ id: "doc-exp-1", content: "终态正文", status: "completed" });
    const postTerminal = applyDocumentExplanationEvent(completedDoc, {
      id: 4,
      type: "delta",
      explanationId: "doc-exp-1",
      target: "primary",
      delta: "迟到碎片",
      offset: 4,
      updatedAt: "2026-12-03T00:00:04.000Z",
      createdAt: "2026-12-03T00:00:04.000Z",
    });
    expect(postTerminal.gap).toBe(false);
    expect(postTerminal.record).toBe(completedDoc);
  });

  it("connectImportEvents 依据 snapshotSeq 推进游标，已终态 snapshot 立即收口且不触发重连提示或轮询", async () => {
    vi.useFakeTimers();
    const attachment = makeAttachment({ status: "ready" });
    const completedImport = makeImportTask({ status: "completed", progress: { phase: "completed", completedUnits: 1, totalUnits: 1 } });
    const getTask = vi.fn().mockResolvedValue(completedImport);
    const onTask = vi.fn();
    const onReconnecting = vi.fn();
    const onFallbackToPolling = vi.fn();
    const onError = vi.fn();

    const stream = connectImportEvents({
      sessionId: completedImport.sessionId,
      taskId: completedImport.id,
      createEventSource: (url) => new FakeEventSource(url),
      getTask,
      onEvent: vi.fn(),
      onTask,
      onReconnecting,
      onFallbackToPolling,
      onError,
    });

    FakeEventSource.instances[0]!.emitOpen();
    FakeEventSource.instances[0]!.emit("snapshot", {
      type: "snapshot",
      snapshotSeq: 9,
      task: completedImport,
      attachment,
      createdAt: completedImport.updatedAt,
    });

    await vi.advanceTimersByTimeAsync(10_000);
    expect(stream.lastEventId).toBe(9);
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(FakeEventSource.instances[0]!.readyState).toBe(2);
    expect(getTask).toHaveBeenCalledTimes(1);
    expect(onTask).toHaveBeenCalledWith(completedImport);
    expect(onReconnecting).not.toHaveBeenCalled();
    expect(onFallbackToPolling).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    stream.close();
  });

  it("保留 S2 核心保障：reconnect 静默换连、ping 刷新看门狗、2.5s 宽限取消、15s 探针自愈、404 致命停止与 syncNow", async () => {
    vi.useFakeTimers();
    const taskRunning = { id: "t-1", status: "running" };
    const getTask = vi.fn().mockResolvedValue(taskRunning);
    const onConnected = vi.fn();
    const onReconnecting = vi.fn();
    const onFallbackToPolling = vi.fn();
    const onError = vi.fn();

    const stream = connectSseTransport<typeof taskRunning, { id?: number; type: string; snapshotSeq?: number }>({
      taskId: "t-1",
      eventTypes: ["snapshot", "progress"],
      eventsUrl: (after) => (after > 0 ? `/events?after=${after}` : "/events"),
      parseEvent: (raw) => JSON.parse((raw as MessageEvent<string>).data),
      isTerminalEvent: () => false,
      isTerminalTask: (t) => t.status === "completed",
      createEventSource: (url) => new FakeEventSource(url),
      getTask,
      onEvent: vi.fn(),
      onTask: vi.fn(),
      onConnected,
      onReconnecting,
      onFallbackToPolling,
      onError,
      maxReconnectAttempts: 2,
      reconnectNoticeDelayMs: 2500,
      watchdogTimeoutMs: 40_000,
      sseRetryIntervalMs: 15_000,
      healthyActivityWindowMs: 20_000,
      reconnectDelayMs: () => 50,
      pollIntervalMs: 500,
    });

    FakeEventSource.instances[0]!.emitOpen();
    FakeEventSource.instances[0]!.emit("snapshot", { type: "snapshot", snapshotSeq: 4 });
    expect(stream.lastEventId).toBe(4);

    // 30s 无活动先收到 ping，不应触发 watchdog 到 40s
    await vi.advanceTimersByTimeAsync(30_000);
    FakeEventSource.instances[0]!.emit("ping", {});
    await vi.advanceTimersByTimeAsync(20_000);
    expect(FakeEventSource.instances).toHaveLength(1);

    // 服务端主动 reconnect 事件：静默重连并携带 ?after=4，不通知 onReconnecting
    FakeEventSource.instances[0]!.emit("reconnect", {});
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(FakeEventSource.instances[1]!.url).toBe("/events?after=4");
    FakeEventSource.instances[1]!.emitOpen();
    expect(onReconnecting).not.toHaveBeenCalled();

    // 2.5s 宽限期内恢复不触发 onReconnecting
    FakeEventSource.instances[1]!.emitError(2);
    await vi.advanceTimersByTimeAsync(60);
    expect(FakeEventSource.instances).toHaveLength(3);
    FakeEventSource.instances[2]!.emitOpen();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(onReconnecting).not.toHaveBeenCalled();

    // 连续失败进入 polling，并在 15s 后通过静默探针恢复流式
    FakeEventSource.instances[2]!.emitError(2);
    await vi.advanceTimersByTimeAsync(60);
    FakeEventSource.instances[3]!.emitError(2);
    expect(stream.mode).toBe("polling");
    expect(onFallbackToPolling).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(FakeEventSource.instances).toHaveLength(5);
    FakeEventSource.instances[4]!.emitOpen();
    expect(stream.mode).toBe("streaming");

    // 活动窗口内 syncNow({ force: false }) 跳过重连，syncNow() 无参立即重连
    stream.syncNow({ force: false });
    expect(FakeEventSource.instances).toHaveLength(5);
    stream.syncNow();
    expect(FakeEventSource.instances).toHaveLength(6);

    // 404 致命错误在轮询期间立即彻底关闭，不再循环请求
    FakeEventSource.instances[5]!.emitError(2);
    await vi.advanceTimersByTimeAsync(60);
    FakeEventSource.instances[6]!.emitError(2);
    getTask.mockRejectedValueOnce(new ApiRequestError(404, "not_found", "Not found"));
    await vi.advanceTimersByTimeAsync(600);
    expect(stream.mode).toBe("closed");
    expect(onError).toHaveBeenCalled();
    const pollsBeforeIdle = getTask.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(getTask).toHaveBeenCalledTimes(pollsBeforeIdle);
    expect(onConnected).toHaveBeenCalled();
  });

  it("100 次强制断线与重叠/重放重连下正文与解读流零重复、零丢字", async () => {
    vi.useFakeTimers();

    // 1) 主对话流 (connectTaskEvents + applyTaskEventWithGap): 100 次断线/重连（含重叠 delta 与周期 snapshot）
    const session = makeSession({ id: "s-100" });
    const userMsg = makeMessage({ id: "m-in", sessionId: session.id, role: "user", content: "hi" });
    const outMsg = makeMessage({ id: "m-out", sessionId: session.id, role: "assistant", status: "streaming", content: "" });
    const task = makeTask({
      id: "task-100",
      sessionId: session.id,
      inputMessageId: userMsg.id,
      outputMessageId: outMsg.id,
      status: "streaming",
    });
    let view: ResearchSessionView = {
      session,
      messages: [userMsg, outMsg],
      tasks: [task],
      branches: [],
    };
    const expectedChunks = Array.from({ length: 100 }, (_, i) => `[块${String(i).padStart(2, "0")}]`);
    const expectedText = expectedChunks.join("");

    const taskStream = connectTaskEvents({
      taskId: task.id,
      createEventSource: (url) => new FakeEventSource(url),
      getTask: vi.fn().mockResolvedValue({ ...task, status: "streaming" }),
      reconnectDelayMs: () => 5,
      maxReconnectAttempts: 1000,
      onEvent: (event) => {
        const applied = applyTaskEventWithGap(view, event);
        expect(applied.gap).toBe(false);
        view = applied.view;
      },
      onTask: vi.fn(),
    });

    let eventId = 1;
    let offset = 0;
    FakeEventSource.instances[0]!.emitOpen();
    FakeEventSource.instances[0]!.emit("snapshot", {
      type: "snapshot",
      snapshotSeq: 0,
      task,
      message: outMsg,
      createdAt: outMsg.updatedAt,
    });

    for (let i = 0; i < 100; i += 1) {
      const source = FakeEventSource.instances.at(-1)!;
      const chunk = expectedChunks[i]!;
      const overlap = i > 0 ? expectedChunks[i - 1]!.slice(-2) : "";
      const deltaOffset = i > 0 ? offset - overlap.length : offset;
      const deltaPayload = overlap + chunk;

      source.emit("delta", {
        id: eventId,
        type: "delta",
        taskId: task.id,
        messageId: outMsg.id,
        delta: deltaPayload,
        offset: deltaOffset,
        updatedAt: `2026-12-03T00:00:${String(i % 60).padStart(2, "0")}.000Z`,
        createdAt: `2026-12-03T00:00:${String(i % 60).padStart(2, "0")}.000Z`,
      });
      // 重放同一事件 id 必须被 transport 幂等去重
      source.emit("delta", {
        id: eventId,
        type: "delta",
        taskId: task.id,
        messageId: outMsg.id,
        delta: deltaPayload,
        offset: deltaOffset,
        updatedAt: `2026-12-03T00:00:${String(i % 60).padStart(2, "0")}.000Z`,
        createdAt: `2026-12-03T00:00:${String(i % 60).padStart(2, "0")}.000Z`,
      });
      offset += chunk.length;
      eventId += 1;

      source.emitError(2);
      await vi.advanceTimersByTimeAsync(10);
      const reconnected = FakeEventSource.instances.at(-1)!;
      expect(reconnected.url).toBe(`/v1/research-tasks/${task.id}/events?after=${eventId - 1}`);
      reconnected.emitOpen();
      // 周期性下发追平 snapshot，snapshotSeq 不高于已知 lastEventId 且内容已对齐
      if (i % 10 === 0) {
        reconnected.emit("snapshot", {
          type: "snapshot",
          snapshotSeq: eventId - 1,
          task,
          message: { ...outMsg, content: expectedText.slice(0, offset) },
          createdAt: outMsg.updatedAt,
        });
      }
    }

    expect(FakeEventSource.instances).toHaveLength(101);
    expect(view.messages.find((m) => m.id === outMsg.id)?.content).toBe(expectedText);
    taskStream.close();
    FakeEventSource.reset();

    // 2) 文档划词解读流 (connectDocumentExplanationEvents + applyDocumentExplanationEvent): 100 次断线/重连
    let doc: ResearchDocumentExplanationRecord | undefined = makeDocExplanation({ status: "running", content: "", reasoning: "" });
    const docStream = connectDocumentExplanationEvents({
      taskId: doc.id,
      createEventSource: (url) => new FakeEventSource(url),
      getTask: vi.fn().mockResolvedValue({ ...doc, status: "running" }),
      reconnectDelayMs: () => 5,
      maxReconnectAttempts: 1000,
      onEvent: (event) => {
        const applied = applyDocumentExplanationEvent(doc, event);
        expect(applied.gap).toBe(false);
        doc = applied.record;
      },
      onTask: vi.fn(),
    });

    FakeEventSource.instances[0]!.emitOpen();
    FakeEventSource.instances[0]!.emit("snapshot", {
      type: "snapshot",
      snapshotSeq: 0,
      explanation: doc,
      createdAt: doc.updatedAt,
    });

    let thinkOffset = 0;
    let bodyOffset = 0;
    let seq = 1;
    let expectedReasoning = "";
    let expectedBody = "";
    for (let i = 0; i < 100; i += 1) {
      const source = FakeEventSource.instances.at(-1)!;
      const thinkChunk = `思${i}|`;
      const bodyChunk = `文${i}|`;
      expectedReasoning += thinkChunk;
      expectedBody += bodyChunk;

      source.emit("thinking_delta", {
        id: seq,
        type: "thinking_delta",
        explanationId: doc.id,
        target: "primary",
        delta: thinkChunk,
        offset: thinkOffset,
        updatedAt: doc.updatedAt,
        createdAt: doc.updatedAt,
      });
      thinkOffset += thinkChunk.length;
      seq += 1;

      source.emit("delta", {
        id: seq,
        type: "delta",
        explanationId: doc.id,
        target: "primary",
        delta: bodyChunk,
        offset: bodyOffset,
        updatedAt: doc.updatedAt,
        createdAt: doc.updatedAt,
      });
      bodyOffset += bodyChunk.length;
      seq += 1;

      source.emitError(2);
      await vi.advanceTimersByTimeAsync(10);
      FakeEventSource.instances.at(-1)!.emitOpen();
    }

    expect(FakeEventSource.instances).toHaveLength(101);
    expect(doc?.reasoning).toBe(expectedReasoning);
    expect(doc?.content).toBe(expectedBody);
    docStream.close();
  });

  it("检测到 delta 偏移缺口时单次合并触发 syncNow({ force: true }) 并通过追平 snapshot 恢复", () => {
    vi.useFakeTimers();
    const session = makeSession({ id: "s-gap" });
    const outMsg = makeMessage({ id: "m-gap", sessionId: session.id, role: "assistant", status: "streaming", content: "A" });
    const task = makeTask({ id: "task-gap", sessionId: session.id, outputMessageId: outMsg.id, status: "streaming" });
    let view: ResearchSessionView = { session, messages: [outMsg], tasks: [task], branches: [] };
    let gapSyncing = false;
    let streamRef: ReturnType<typeof connectTaskEvents> | undefined;

    streamRef = connectTaskEvents({
      taskId: task.id,
      createEventSource: (url) => new FakeEventSource(url),
      getTask: vi.fn().mockResolvedValue({ ...task, status: "completed" }),
      onConnected: () => {
        gapSyncing = false;
      },
      onEvent: (event) => {
        if (event.type === "snapshot") gapSyncing = false;
        const applied = applyTaskEventWithGap(view, event);
        view = applied.view;
        if (applied.gap && !gapSyncing) {
          gapSyncing = true;
          streamRef?.syncNow({ force: true });
        }
      },
      onTask: vi.fn(),
    });
    const syncSpy = vi.spyOn(streamRef, "syncNow");

    FakeEventSource.instances[0]!.emitOpen();
    FakeEventSource.instances[0]!.emit("snapshot", {
      type: "snapshot",
      snapshotSeq: 1,
      task,
      message: outMsg,
      createdAt: outMsg.updatedAt,
    });
    // 连续两条缺口增量到达时，只允许合并触发 1 次 syncNow({ force: true })
    FakeEventSource.instances[0]!.emit("delta", {
      id: 3,
      type: "delta",
      taskId: task.id,
      messageId: outMsg.id,
      delta: "CD",
      offset: 2,
      updatedAt: "2026-12-03T00:00:02.000Z",
      createdAt: "2026-12-03T00:00:02.000Z",
    });
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(syncSpy).toHaveBeenCalledWith({ force: true });
    expect(FakeEventSource.instances).toHaveLength(2);

    // 追平 snapshot 下发后清除缺口并续接后续增量
    FakeEventSource.instances[1]!.emitOpen();
    FakeEventSource.instances[1]!.emit("snapshot", {
      type: "snapshot",
      snapshotSeq: 3,
      task,
      message: { ...outMsg, content: "ABCD" },
      createdAt: "2026-12-03T00:00:03.000Z",
    });
    FakeEventSource.instances[1]!.emit("delta", {
      id: 4,
      type: "delta",
      taskId: task.id,
      messageId: outMsg.id,
      delta: "E",
      offset: 4,
      updatedAt: "2026-12-03T00:00:04.000Z",
      createdAt: "2026-12-03T00:00:04.000Z",
    });

    expect(view.messages.find((m) => m.id === outMsg.id)?.content).toBe("ABCDE");
    streamRef.close();
  });
});
