import { afterEach, describe, expect, it, vi } from "vitest";
import type { ResearchDocumentExplanationRecord, ResearchTermPreviewRecord } from "@clew/capture-contracts";
import { ApiRequestError } from "./errors";
import { FakeEventSource } from "../test/fakes";
import {
  applyDocumentExplanationEvent,
  applyTermPreviewEvent,
  connectDocumentExplanationEvents,
  connectTermPreviewEvents,
  preserveActiveToolLabelOnHydration,
} from "./term-preview-events";

const preview: ResearchTermPreviewRecord = {
  id: "shared", sessionId: "session", nodeId: "original-node", messageId: "original-message",
  marker: { text: "REST", category: "abbreviation", blockOrdinal: 0, startOffset: 0, endOffset: 4 },
  markerKey: "key", idempotencyKey: "key", selectionId: "selection", status: "completed", content: "共享解释。",
  retryable: false, promptVersion: "term-preview-v17-dual-mode-stream", createdAt: "2026-11-04T00:00:00Z", updatedAt: "2026-11-04T00:00:01Z",
};

const docExplanation: ResearchDocumentExplanationRecord = {
  id: "doc-exp-1",
  documentId: "doc-1",
  sessionId: "session",
  nodeId: "original-node",
  snapshotId: "snap-1",
  selectionId: "sel-1",
  markerKey: "doc-key",
  marker: { text: "Attention", category: "concept", blockOrdinal: 0, startOffset: 0, endOffset: 9 },
  mode: "compact",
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
  createdAt: "2026-11-04T00:00:00Z",
  updatedAt: "2026-11-04T00:00:01Z",
};

describe("shared term task event stream", () => {
  afterEach(() => vi.useRealTimers());

  it("完成快照结束流，最终 GET 临时失败后通过轮询恢复", async () => {
    vi.useFakeTimers(); FakeEventSource.reset();
    const onTask = vi.fn(); const onError = vi.fn();
    const getTask = vi.fn().mockRejectedValueOnce(new Error("temporary read failure")).mockRejectedValueOnce(new Error("temporary poll failure")).mockResolvedValue(preview);
    const stream = connectTermPreviewEvents({ taskId: preview.id, createEventSource: (url) => new FakeEventSource(url), getTask,
      onTask, onError, onEvent: vi.fn(), pollIntervalMs: 1 });
    FakeEventSource.instances[0]!.emit("snapshot", { type: "snapshot", snapshotSeq: 0, preview, createdAt: preview.updatedAt });
    await vi.advanceTimersByTimeAsync(5);
    expect(onTask).toHaveBeenCalledWith(preview);
    expect(onError).toHaveBeenCalledTimes(2);
    expect(getTask).toHaveBeenCalledTimes(3);
    stream.close();
  });

  it("失败事件确认期间其他入口已重试时继续追踪同一共享任务", async () => {
    vi.useFakeTimers(); FakeEventSource.reset();
    const onTask = vi.fn();
    const getTask = vi.fn().mockResolvedValueOnce({ ...preview, status: "running", content: "" }).mockResolvedValue(preview);
    const stream = connectTermPreviewEvents({ taskId: preview.id, createEventSource: (url) => new FakeEventSource(url), getTask,
      onTask, onEvent: vi.fn(), pollIntervalMs: 1 });
    FakeEventSource.instances[0]!.emit("failed", { id: 4, type: "failed", preview: { ...preview, status: "failed" }, createdAt: preview.updatedAt });
    await vi.advanceTimersByTimeAsync(5);
    expect(onTask).toHaveBeenLastCalledWith(preview);
    stream.close();
  });

  it("支持 thinking_delta 与 reset_body，并在单向深度展开（expanding）期间保持连接直到展开终态", async () => {
    vi.useFakeTimers(); FakeEventSource.reset();
    const received: string[] = [];
    const onTask = vi.fn();
    const expanded: ResearchTermPreviewRecord = {
      ...preview,
      mode: "detailed",
      content: "详讲正文",
      reasoning: "深度思考",
      expanding: undefined,
    };
    const getTask = vi.fn().mockResolvedValue(expanded);
    const stream = connectTermPreviewEvents({
      taskId: preview.id,
      createEventSource: (url) => new FakeEventSource(url),
      getTask,
      onEvent: (event) => received.push(event.type),
      onTask,
    });
    const expandingBase: ResearchTermPreviewRecord = {
      ...preview,
      mode: "compact",
      status: "completed",
      content: "原紧凑版",
      expanding: { status: "running", content: "", updatedAt: preview.updatedAt },
    };
    const es = FakeEventSource.instances[0]!;
    let state: ResearchTermPreviewRecord | undefined;
    es.emit("snapshot", {
      type: "snapshot",
      snapshotSeq: 0,
      preview: expandingBase,
      createdAt: preview.updatedAt,
    });
    state = expandingBase;
    const thinkEvent = {
      id: 1,
      type: "thinking_delta" as const,
      previewId: preview.id,
      target: "expanding" as const,
      delta: "深度思考",
      offset: 0,
      updatedAt: preview.updatedAt,
      createdAt: preview.updatedAt,
    };
    es.emit("thinking_delta", thinkEvent);
    state = applyTermPreviewEvent(state, thinkEvent).record;
    const bodyEvent = {
      id: 2,
      type: "delta" as const,
      previewId: preview.id,
      target: "expanding" as const,
      delta: "过渡废话",
      offset: 0,
      updatedAt: preview.updatedAt,
      createdAt: preview.updatedAt,
    };
    es.emit("delta", bodyEvent);
    state = applyTermPreviewEvent(state, bodyEvent).record;
    const resetEvent = {
      id: 3,
      type: "reset_body" as const,
      preview: { ...expandingBase, expanding: { status: "running" as const, content: "", reasoning: "深度思考", updatedAt: preview.updatedAt } },
      createdAt: preview.updatedAt,
    };
    es.emit("reset_body", resetEvent);
    state = applyTermPreviewEvent(state, resetEvent).record;
    expect(getTask).not.toHaveBeenCalled();
    expect(received).toEqual(["snapshot", "thinking_delta", "delta", "reset_body"]);
    expect(state?.expanding?.reasoning).toBe("深度思考");
    expect(state?.expanding?.content).toBe("");

    es.emit("completed", { id: 4, type: "completed", preview: expanded, createdAt: preview.updatedAt });
    await vi.advanceTimersByTimeAsync(5);
    expect(getTask).toHaveBeenCalledTimes(1);
    expect(onTask).toHaveBeenCalledWith(expanded);
    stream.close();
  });

  it("connectDocumentExplanationEvents 同构接收文档弹窗 thinking_delta、reset_body、delta 与 completed", async () => {
    vi.useFakeTimers(); FakeEventSource.reset();
    const received: Array<{ type: string; content: string; reasoning?: string }> = [];
    const onTask = vi.fn();
    const done: ResearchDocumentExplanationRecord = {
      ...docExplanation,
      mode: "detailed",
      status: "completed",
      content: "文档最终解释",
      reasoning: "文档推理",
    };
    const getTask = vi.fn().mockResolvedValue(done);
    let currentDoc: ResearchDocumentExplanationRecord | undefined = { ...docExplanation, mode: "detailed" };
    const stream = connectDocumentExplanationEvents({
      taskId: docExplanation.id,
      createEventSource: (url) => new FakeEventSource(url),
      getTask,
      onEvent: (event) => {
        const applied = applyDocumentExplanationEvent(currentDoc, event);
        currentDoc = applied.record;
        received.push({
          type: event.type,
          content: currentDoc?.content ?? "",
          reasoning: currentDoc?.reasoning,
        });
      },
      onTask,
    });
    const es = FakeEventSource.instances[0]!;
    expect(es.url).toBe(`/v1/document-explanations/${docExplanation.id}/events`);
    es.emit("thinking_delta", {
      id: 1,
      type: "thinking_delta",
      explanationId: docExplanation.id,
      target: "primary",
      delta: "文档推理",
      offset: 0,
      updatedAt: docExplanation.updatedAt,
      createdAt: docExplanation.updatedAt,
    });
    es.emit("delta", {
      id: 2,
      type: "delta",
      explanationId: docExplanation.id,
      target: "primary",
      delta: "过渡",
      offset: 0,
      updatedAt: docExplanation.updatedAt,
      createdAt: docExplanation.updatedAt,
    });
    es.emit("reset_body", {
      id: 3,
      type: "reset_body",
      explanation: { ...docExplanation, mode: "detailed", content: "", reasoning: "文档推理" },
      createdAt: docExplanation.updatedAt,
    });
    es.emit("delta", {
      id: 4,
      type: "delta",
      explanationId: docExplanation.id,
      target: "primary",
      delta: "文档最终解释",
      offset: 0,
      updatedAt: docExplanation.updatedAt,
      createdAt: docExplanation.updatedAt,
    });
    es.emit("completed", { id: 5, type: "completed", explanation: done, createdAt: docExplanation.updatedAt });
    await vi.advanceTimersByTimeAsync(5);
    expect(received.map((e) => e.type)).toEqual(["thinking_delta", "delta", "reset_body", "delta", "completed"]);
    expect(received[1]?.reasoning).toBe("文档推理");
    expect(received[2]?.content).toBe("");
    expect(received[3]?.content).toBe("文档最终解释");
    expect(onTask).toHaveBeenCalledWith(done);
    stream.close();
  });

  it("支持 ping 看门狗、reconnect 静默重连、2.5s 宽限与轮询静默探针自愈", async () => {
    vi.useFakeTimers();
    FakeEventSource.reset();
    const onConnected = vi.fn();
    const onReconnecting = vi.fn();
    const onFallbackToPolling = vi.fn();
    const active: ResearchTermPreviewRecord = { ...preview, status: "running", content: "" };
    const getTask = vi.fn().mockResolvedValue(active);

    const stream = connectTermPreviewEvents({
      taskId: preview.id,
      createEventSource: (url) => new FakeEventSource(url),
      getTask,
      onEvent: vi.fn(),
      onTask: vi.fn(),
      onConnected,
      onReconnecting,
      onFallbackToPolling,
      watchdogTimeoutMs: 4000,
      reconnectNoticeDelayMs: 2500,
      pollIntervalMs: 1000,
      sseRetryIntervalMs: 4000,
      healthyActivityWindowMs: 20_000,
    });

    const es0 = FakeEventSource.instances[0]!;
    es0.emitOpen();
    expect(onConnected).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(3000);
    es0.emit("ping", {});
    await vi.advanceTimersByTimeAsync(3000);
    expect(FakeEventSource.instances).toHaveLength(1);

    // syncNow({ force: false }) preserves healthy stream
    stream.syncNow({ force: false });
    expect(FakeEventSource.instances).toHaveLength(1);

    // event: reconnect seamlessly reconnects without incrementing failures
    es0.emit("reconnect", {});
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(onReconnecting).not.toHaveBeenCalled();
    FakeEventSource.instances[1]!.emitOpen();

    // Fast blip recovers < 2.5s without reconnecting notice
    FakeEventSource.instances[1]!.emitError(0);
    await vi.advanceTimersByTimeAsync(500);
    FakeEventSource.instances[1]!.emitOpen();
    await vi.advanceTimersByTimeAsync(2500);
    expect(onReconnecting).not.toHaveBeenCalled();

    // Watchdog timeout fires after 4000ms total silence -> triggers reconnecting
    await vi.advanceTimersByTimeAsync(1600);
    expect(onReconnecting).toHaveBeenCalledTimes(1);
    expect(FakeEventSource.instances).toHaveLength(3);

    // Fall back to polling, then self-heal via probe
    for (let i = 0; i < 3; i += 1) FakeEventSource.instances[2]!.emitError(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(stream.mode).toBe("polling");
    expect(onFallbackToPolling).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(4000);
    FakeEventSource.instances[3]!.emitError(2);
    expect(stream.mode).toBe("polling");

    await vi.advanceTimersByTimeAsync(4000);
    FakeEventSource.instances[4]!.emitOpen();
    expect(stream.mode).toBe("streaming");
    expect(onConnected).toHaveBeenCalledTimes(4);
    stream.close();
  });

  it("解析并归约 primary 与 expanding 的瞬态 activity 事件，收到正文 delta、reset_body 或终态时清除 activeToolLabel", async () => {
    vi.useFakeTimers();
    FakeEventSource.reset();
    let currentPreview: ResearchTermPreviewRecord | undefined = {
      ...preview,
      status: "running",
      content: "",
    };
    const stream = connectTermPreviewEvents({
      taskId: preview.id,
      createEventSource: (url) => new FakeEventSource(url),
      getTask: vi.fn().mockResolvedValue(preview),
      onEvent: (event) => {
        currentPreview = applyTermPreviewEvent(currentPreview, event).record;
      },
      onTask: vi.fn(),
    });
    const es = FakeEventSource.instances[0]!;
    es.emit("activity", {
      id: 1,
      type: "activity",
      previewId: preview.id,
      target: "primary",
      activeToolLabel: "回查父链",
      updatedAt: "2026-11-04T00:00:02Z",
      createdAt: "2026-11-04T00:00:02Z",
    });
    expect(currentPreview?.activeToolLabel).toBe("回查父链");

    // HTTP hydration with server snapshot lacking activeToolLabel preserves transient label while body is empty
    const hydrated = preserveActiveToolLabelOnHydration(currentPreview, {
      ...preview,
      status: "running",
      content: "",
      updatedAt: "2026-11-04T00:00:03Z",
    });
    expect(hydrated.activeToolLabel).toBe("回查父链");

    // First body delta clears activeToolLabel automatically
    es.emit("delta", {
      id: 2,
      type: "delta",
      previewId: preview.id,
      target: "primary",
      delta: "第一段正文",
      offset: 0,
      updatedAt: "2026-11-04T00:00:04Z",
      createdAt: "2026-11-04T00:00:04Z",
    });
    expect(currentPreview?.content).toBe("第一段正文");
    expect(currentPreview?.activeToolLabel).toBeUndefined();
    stream.close();

    // Document explanation expanding activity + explicit clear + completed clear
    let currentDoc: ResearchDocumentExplanationRecord | undefined = {
      ...docExplanation,
      status: "completed",
      content: "原紧凑版",
      expanding: { status: "running", content: "", updatedAt: "2026-11-04T00:00:05Z" },
    };
    const docStream = connectDocumentExplanationEvents({
      taskId: docExplanation.id,
      createEventSource: (url) => new FakeEventSource(url),
      getTask: vi.fn().mockResolvedValue({ ...docExplanation, status: "completed", content: "详讲版" }),
      onEvent: (event) => {
        currentDoc = applyDocumentExplanationEvent(currentDoc, event).record;
      },
      onTask: vi.fn(),
    });
    const docEs = FakeEventSource.instances[1]!;
    docEs.emit("activity", {
      id: 1,
      type: "activity",
      explanationId: docExplanation.id,
      target: "expanding",
      activeToolLabel: "查阅文档",
      updatedAt: "2026-11-04T00:00:06Z",
      createdAt: "2026-11-04T00:00:06Z",
    });
    expect(currentDoc?.expanding?.activeToolLabel).toBe("查阅文档");
    const docHydrated = preserveActiveToolLabelOnHydration(currentDoc, {
      ...docExplanation,
      status: "completed",
      content: "原紧凑版",
      expanding: { status: "running", content: "", updatedAt: "2026-11-04T00:00:07Z" },
      updatedAt: "2026-11-04T00:00:07Z",
    });
    expect(docHydrated.expanding?.activeToolLabel).toBe("查阅文档");

    docEs.emit("activity", {
      id: 2,
      type: "activity",
      explanationId: docExplanation.id,
      target: "expanding",
      updatedAt: "2026-11-04T00:00:08Z",
      createdAt: "2026-11-04T00:00:08Z",
    });
    expect(currentDoc?.expanding?.activeToolLabel).toBeUndefined();
    docStream.close();
  });

  it("404 时通知 onError 并干净关闭连接", async () => {
    FakeEventSource.reset();
    const onError = vi.fn();
    const getTask = vi.fn().mockRejectedValue(new ApiRequestError(404, "not_found", "not_found"));
    const stream = connectDocumentExplanationEvents({
      taskId: docExplanation.id,
      createEventSource: (url) => new FakeEventSource(url),
      getTask,
      onEvent: vi.fn(),
      onTask: vi.fn(),
      onError,
    });
    FakeEventSource.instances[0]!.emitError(0);
    await vi.waitFor(() => expect(stream.mode).toBe("closed"));
    expect(onError).toHaveBeenCalledTimes(1);
  });
});
