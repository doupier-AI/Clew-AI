import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResearchTaskEvent, ResearchTaskRecord } from "@clew/capture-contracts";
import { ApiRequestError } from "./errors";
import { connectTaskEvents } from "./task-events";
import type { TaskEventStreamOptions } from "./task-events";
import { FakeEventSource, makeMessage, makeTask } from "../test/fakes";

interface Harness {
  events: ResearchTaskEvent[];
  tasks: ResearchTaskRecord[];
  errors: unknown[];
  notices: string[];
  getTask: ReturnType<typeof vi.fn<(taskId: string) => Promise<ResearchTaskRecord>>>;
  source: FakeEventSource;
  stream: ReturnType<typeof connectTaskEvents>;
}

function createHarness(options: Partial<TaskEventStreamOptions> = {}): Harness {
  FakeEventSource.reset();
  const events: ResearchTaskEvent[] = [];
  const tasks: ResearchTaskRecord[] = [];
  const errors: unknown[] = [];
  const notices: string[] = [];
  const getTask = vi.fn<(taskId: string) => Promise<ResearchTaskRecord>>();
  const stream = connectTaskEvents({
    taskId: "task-1",
    createEventSource: (url) => new FakeEventSource(url),
    getTask,
    onEvent: (event) => events.push(event),
    onTask: (task) => tasks.push(task),
    onError: (error) => errors.push(error),
    onReconnecting: () => notices.push("reconnecting"),
    onFallbackToPolling: () => notices.push("polling"),
    ...options,
  });
  return { events, tasks, errors, notices, getTask, source: FakeEventSource.instances[0], stream };
}

const createdAt = "2026-07-17T08:02:00.000Z";

describe("connectTaskEvents", () => {
  beforeEach(() => {
    FakeEventSource.reset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("先处理 snapshot，再按事件 id 合并 delta，重复 id 被去重", () => {
    const { events, source, stream } = createHarness();
    const task = makeTask({ id: "task-1", status: "running" });
    const message = makeMessage({ id: "m-out", role: "assistant", status: "streaming" });

    source.emitOpen();
    source.emit("snapshot", { type: "snapshot", snapshotSeq: 0, task, message, createdAt });
    source.emit("delta", { id: 1, type: "delta", taskId: "task-1", messageId: "m-out", delta: "你", offset: 0, updatedAt: createdAt, createdAt });
    source.emit("delta", { id: 1, type: "delta", taskId: "task-1", messageId: "m-out", delta: "你", offset: 0, updatedAt: createdAt, createdAt });
    source.emit("delta", { id: 2, type: "delta", taskId: "task-1", messageId: "m-out", delta: "好", offset: 1, updatedAt: createdAt, createdAt });

    expect(events.map((event) => event.type)).toEqual(["snapshot", "delta", "delta"]);
    expect(stream.lastEventId).toBe(2);
    stream.close();
  });

  it("snapshotSeq 推进游标并过滤 <= snapshotSeq 的历史回放，终态 snapshot 直接收尾不进入轮询", async () => {
    const { events, tasks, notices, getTask, source, stream } = createHarness();
    const runningTask = makeTask({ id: "task-1", status: "streaming" });
    const message = makeMessage({ id: "m-out", role: "assistant", status: "streaming", content: "已包含" });
    source.emitOpen();
    source.emit("snapshot", { type: "snapshot", snapshotSeq: 10, task: runningTask, message, createdAt });
    expect(stream.lastEventId).toBe(10);
    source.emit("delta", { id: 9, type: "delta", taskId: "task-1", messageId: "m-out", delta: "旧", offset: 0, updatedAt: createdAt, createdAt });
    source.emit("delta", { id: 10, type: "delta", taskId: "task-1", messageId: "m-out", delta: "旧2", offset: 1, updatedAt: createdAt, createdAt });
    source.emit("delta", { id: 11, type: "delta", taskId: "task-1", messageId: "m-out", delta: "新增", offset: 3, updatedAt: createdAt, createdAt });
    expect(events.map((e) => e.type)).toEqual(["snapshot", "delta"]);
    expect(stream.lastEventId).toBe(11);
    stream.close();

    // Connecting to an already completed task receives terminal snapshot and finishes cleanly
    const completedTask = makeTask({ id: "task-1", status: "completed" });
    const done = createHarness();
    done.getTask.mockResolvedValue(completedTask);
    done.source.emitOpen();
    done.source.emit("snapshot", {
      type: "snapshot",
      snapshotSeq: 15,
      task: completedTask,
      message: makeMessage({ id: "m-out", role: "assistant", status: "completed", content: "完整终稿" }),
      createdAt,
    });
    expect(done.source.closed).toBe(true);
    await vi.waitFor(() => expect(done.tasks).toEqual([completedTask]));
    expect(done.notices).toEqual([]);
    expect(notices).toEqual([]);
    done.stream.close();
  });

  it("registers process_step, process_step_delta, and body_demoted_to_commentary with event id deduplication", () => {
    const { events, source, stream } = createHarness();
    const message = makeMessage({ id: "m-out", role: "assistant", status: "streaming", content: "" });

    source.emitOpen();
    source.emit("process_step_delta", {
      id: 1,
      type: "process_step_delta",
      taskId: "task-1",
      messageId: "m-out",
      stepId: "step-1",
      seq: 1,
      reasoningKind: "reasoning_content",
      delta: "先查",
      offset: 0,
      createdAt,
    });
    // Duplicate id must be ignored
    source.emit("process_step_delta", {
      id: 1,
      type: "process_step_delta",
      taskId: "task-1",
      messageId: "m-out",
      stepId: "step-1",
      seq: 1,
      reasoningKind: "reasoning_content",
      delta: "先查",
      offset: 0,
      createdAt,
    });
    source.emit("process_step", {
      id: 2,
      type: "process_step",
      taskId: "task-1",
      messageId: "m-out",
      step: {
        id: "step-2",
        seq: 2,
        kind: "tool_call",
        toolCallId: "call-1",
        toolName: "web_search",
        label: "联网检索",
        summary: "Clew SSE",
        status: "running",
        startedAt: createdAt,
      },
      createdAt,
    });
    source.emit("body_demoted_to_commentary", {
      id: 3,
      type: "body_demoted_to_commentary",
      taskId: "task-1",
      messageId: "m-out",
      step: {
        id: "step-3",
        seq: 3,
        kind: "commentary",
        text: "我先核实一下细节。",
        status: "completed",
        startedAt: createdAt,
        completedAt: createdAt,
      },
      message: { ...message, content: "" },
      createdAt,
    });
    // Out-of-order lower id must also be ignored
    source.emit("process_step", {
      id: 2,
      type: "process_step",
      taskId: "task-1",
      messageId: "m-out",
      step: {
        id: "step-2",
        seq: 2,
        kind: "tool_call",
        toolCallId: "call-1",
        toolName: "web_search",
        label: "联网检索",
        status: "running",
        startedAt: createdAt,
      },
      createdAt,
    });

    expect(events.map((event) => event.type)).toEqual([
      "process_step_delta",
      "process_step",
      "body_demoted_to_commentary",
    ]);
    expect(events[0]).toMatchObject({ type: "process_step_delta", stepId: "step-1", delta: "先查", offset: 0 });
    expect(events[1]).toMatchObject({ type: "process_step", step: { id: "step-2", kind: "tool_call" } });
    expect(events[2]).toMatchObject({ type: "body_demoted_to_commentary", step: { id: "step-3", kind: "commentary" } });
    expect(stream.lastEventId).toBe(3);

    stream.syncNow();
    expect(FakeEventSource.instances.at(-1)?.url).toContain("?after=3");
    stream.close();
  });

  it("registers activity events and applies the same sequence de-duplication across reconnects", () => {
    const { events, source, stream } = createHarness();
    const activity = { stage: "requesting_model", status: "started", generationAttempt: 1, route: "disabled", usedFallback: false, callCount: 0, sourceCount: 0, elapsedMs: 2 } as const;
    source.emit("activity", { id: 4, type: "activity", taskId: "task-1", activity, createdAt });
    source.emit("activity", { id: 4, type: "activity", taskId: "task-1", activity, createdAt });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "activity", taskId: "task-1", activity: { stage: "requesting_model" } });
    expect(stream.lastEventId).toBe(4);
    stream.syncNow();
    expect(FakeEventSource.instances.at(-1)?.url).toContain("?after=4");
    stream.close();
  });

  it("registers material research activity events so the visible phase follows the persisted run", () => {
    const { events, source, stream } = createHarness();
    const activity = {
      stage: "generating_report",
      status: "started",
      generationAttempt: 1,
      elapsedMs: 8,
      materialCount: 1,
      adoptedFragmentCount: 1,
      webSearchRoute: "disabled",
    } as const;
    source.emit("material_activity", { id: 5, type: "material_activity", taskId: "task-1", activity, createdAt });
    expect(events).toEqual([expect.objectContaining({
      type: "material_activity",
      taskId: "task-1",
      activity: expect.objectContaining({ stage: "generating_report", adoptedFragmentCount: 1 }),
    })]);
    expect(stream.lastEventId).toBe(5);
    stream.close();
  });

  it("maps unified search calls, source citations and completion metadata without exposing internal content", async () => {
    const { events, getTask, source, stream } = createHarness();
    const task = makeTask({ id: "task-1", status: "streaming", webSearch: { route: "provider_native", status: "searching", usedFallback: false, calls: [{ id: "ws-1", status: "in_progress" }] } });
    source.emit("search_call", { id: 1, type: "search_call", call: { id: "ws-1", status: "in_progress" }, task, createdAt });
    source.emit("search_citation", {
      id: 2,
      type: "search_citation",
      route: "provider_native",
      usedFallback: false,
      source: { id: "source-1", title: "Official", url: "https://example.com/docs" },
      citation: { id: "citation-1", sourceId: "source-1", startOffset: 0, endOffset: 4 },
      createdAt,
    });
    const completedTask = makeTask({
      id: "task-1",
      status: "completed",
      completionMetadata: { provider: "openai", model: "gpt-5", accessChannel: "direct", webSearchRoute: "provider_native", usedFallback: false },
    });
    getTask.mockResolvedValue(completedTask);
    source.emit("completed", { id: 3, type: "completed", task: completedTask, message: makeMessage({ id: "m-out", role: "assistant", status: "completed", content: "事实" }), createdAt });
    expect(events.map((event) => event.type)).toEqual(["search_call", "search_citation", "completed"]);
    expect(events[1]).toMatchObject({ type: "search_citation", source: { url: "https://example.com/docs" } });
    expect(events[2]).toMatchObject({ type: "completed", task: { completionMetadata: { model: "gpt-5", webSearchRoute: "provider_native" } } });
    expect(JSON.stringify(events)).not.toMatch(/reasoning|private query|source snippet/i);
    stream.close();
  });

  it("continues to parse historical web_search events", () => {
    const { events, source, stream } = createHarness();
    const task = makeTask({ id: "task-1", status: "streaming", nativeWebSearch: { status: "searching", calls: [{ id: "ws-1", status: "in_progress" }] } });
    source.emit("web_search", { id: 1, type: "web_search", call: { id: "ws-1", status: "in_progress" }, task, createdAt });
    expect(events[0]).toMatchObject({ type: "web_search", call: { id: "ws-1" } });
    stream.close();
  });

  it("completed 后关闭连接并获取任务终态", async () => {
    const { events, tasks, getTask, source, stream } = createHarness();
    const finalTask = makeTask({ id: "task-1", status: "completed" });
    const finalMessage = makeMessage({ id: "m-out", role: "assistant", status: "completed", content: "完整回答" });
    getTask.mockResolvedValue(finalTask);

    source.emitOpen();
    source.emit("completed", { id: 5, type: "completed", task: finalTask, message: finalMessage, createdAt });

    expect(source.closed).toBe(true);
    expect(events.at(-1)?.type).toBe("completed");
    await vi.waitFor(() => expect(tasks).toEqual([finalTask]));
    expect(getTask).toHaveBeenCalledWith("task-1");
    expect(stream.mode).not.toBe("closed");
    stream.close();
  });

  it("failed 事件同样关闭连接并确认终态", async () => {
    const { tasks, getTask, source, stream } = createHarness();
    const failedTask = makeTask({
      id: "task-1",
      status: "failed",
      retryable: true,
      error: { code: "model_not_configured", message: "未配置可用的 AI 模型。输入已保存，配置模型后可以重试。" },
    });
    getTask.mockResolvedValue(failedTask);

    source.emitOpen();
    source.emit("failed", {
      id: 3,
      type: "failed",
      task: failedTask,
      message: makeMessage({ id: "m-out", role: "assistant", status: "failed" }),
      createdAt,
    });

    expect(source.closed).toBe(true);
    await vi.waitFor(() => expect(tasks).toEqual([failedTask]));
    stream.close();
  });

  it("连续连接失败后回退到任务查询轮询，不丢已收到的事件，终态后停止", async () => {
    vi.useFakeTimers();
    const running = makeTask({ id: "task-1", status: "running" });
    const completed = makeTask({ id: "task-1", status: "completed" });
    const { events, tasks, notices, getTask, source, stream } = createHarness({ pollIntervalMs: 1000 });
    getTask.mockResolvedValueOnce(running).mockResolvedValueOnce(running).mockResolvedValueOnce(completed);

    source.emitOpen();
    source.emit("delta", {
      id: 1,
      type: "delta",
      taskId: "task-1",
      messageId: "m-out",
      delta: "已显示",
      offset: 0,
      updatedAt: createdAt,
      createdAt,
    });

    source.emitError();
    source.emitError();
    source.emitError();
    expect(notices).not.toContain("polling");
    source.emitError();
    expect(notices).toContain("polling");
    expect(stream.mode).toBe("polling");
    expect(events).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(0);
    expect(getTask).toHaveBeenCalledTimes(2);
    expect(tasks).toEqual([running]);

    await vi.advanceTimersByTimeAsync(1000);
    expect(getTask).toHaveBeenCalledTimes(3);
    expect(tasks.at(-1)?.status).toBe("completed");

    await vi.advanceTimersByTimeAsync(5000);
    expect(getTask).toHaveBeenCalledTimes(3);
    stream.close();
  });

  it("认证确认未返回时达到重连上限，晚到的 401 仍立即停止", async () => {
    let rejectAuthorizationCheck!: (error: unknown) => void;
    const pollingRequest = new Promise<ResearchTaskRecord>(() => undefined);
    const { errors, getTask, source, stream } = createHarness();
    getTask
      .mockImplementationOnce(() => new Promise((_, reject) => {
        rejectAuthorizationCheck = reject;
      }))
      .mockImplementationOnce(() => pollingRequest);

    for (let index = 0; index < 4; index += 1) source.emitError();
    expect(stream.mode).toBe("polling");
    expect(getTask).toHaveBeenCalledTimes(2);
    rejectAuthorizationCheck(new ApiRequestError(401, "unauthorized", "unauthorized"));

    await vi.waitFor(() => expect(stream.mode).toBe("closed"));
    expect(errors).toHaveLength(1);
  });

  it("认证确认未返回时达到重连上限，晚到的终态仍立即收口", async () => {
    let resolveAuthorizationCheck!: (task: ResearchTaskRecord) => void;
    const pollingRequest = new Promise<ResearchTaskRecord>(() => undefined);
    const completed = makeTask({ id: "task-1", status: "completed" });
    const { tasks, getTask, source, stream } = createHarness();
    getTask
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveAuthorizationCheck = resolve;
      }))
      .mockImplementationOnce(() => pollingRequest);

    for (let index = 0; index < 4; index += 1) source.emitError();
    expect(stream.mode).toBe("polling");
    expect(getTask).toHaveBeenCalledTimes(2);
    resolveAuthorizationCheck(completed);

    await vi.waitFor(() => expect(tasks).toEqual([completed]));
    expect(stream.mode).toBe("closed");
  });

  it("首次流错误查询到终态时立即收口，不继续重连", async () => {
    const completed = makeTask({ id: "task-1", status: "completed" });
    const { tasks, notices, getTask, source, stream } = createHarness();
    getTask.mockResolvedValue(completed);

    source.emitError(2);

    await vi.waitFor(() => expect(tasks).toEqual([completed]));
    expect(stream.mode).toBe("closed");
    expect(source.closed).toBe(true);
    expect(notices).not.toContain("polling");
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it("首次流错误确认 401 后立即停止，不等待重连耗尽", async () => {
    const { errors, notices, getTask, source, stream } = createHarness();
    getTask.mockRejectedValue(new ApiRequestError(401, "unauthorized", "unauthorized"));

    source.emitError();

    await vi.waitFor(() => expect(stream.mode).toBe("closed"));
    expect(getTask).toHaveBeenCalledTimes(1);
    expect(errors).toHaveLength(1);
    expect(notices).not.toContain("polling");
    expect(source.closed).toBe(true);
  });

  it("轮询遇到 401 时停止并上抛错误，不循环请求", async () => {
    vi.useFakeTimers();
    const { errors, getTask, source, stream } = createHarness({ pollIntervalMs: 1000 });
    getTask
      .mockResolvedValueOnce(makeTask({ id: "task-1", status: "running" }))
      .mockRejectedValue(new ApiRequestError(401, "unauthorized", "unauthorized"));

    for (let index = 0; index < 4; index += 1) source.emitError();
    await vi.advanceTimersByTimeAsync(0);
    expect(errors).toHaveLength(1);
    expect(stream.mode).toBe("closed");

    await vi.advanceTimersByTimeAsync(10_000);
    expect(getTask).toHaveBeenCalledTimes(2);
  });

  it("syncNow 在流式模式下按事件游标立即重连", () => {
    const { source, stream } = createHarness();
    source.emitOpen();
    source.emit("delta", {
      id: 7,
      type: "delta",
      taskId: "task-1",
      messageId: "m-out",
      delta: "片段",
      offset: 0,
      updatedAt: createdAt,
      createdAt,
    });

    stream.syncNow();

    expect(FakeEventSource.instances).toHaveLength(2);
    expect(FakeEventSource.instances[1].url).toContain("/v1/research-tasks/task-1/events");
    expect(FakeEventSource.instances[1].url).toContain("after=7");
    stream.close();
  });

  it("轮询模式下 syncNow 立即同步一次任务状态", async () => {
    vi.useFakeTimers();
    const running = makeTask({ id: "task-1", status: "running" });
    const { getTask, source, stream } = createHarness({ pollIntervalMs: 5000 });
    getTask.mockResolvedValue(running);

    for (let index = 0; index < 4; index += 1) source.emitError();
    await vi.advanceTimersByTimeAsync(0);
    expect(getTask).toHaveBeenCalledTimes(2);

    stream.syncNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(getTask).toHaveBeenCalledTimes(3);
    stream.close();
  });

  it("close 之后不再触发任何回调", async () => {
    const { events, tasks, getTask, source, stream } = createHarness();
    getTask.mockResolvedValue(makeTask({ id: "task-1", status: "completed" }));
    source.emitOpen();
    stream.close();
    source.emit("delta", {
      id: 1,
      type: "delta",
      taskId: "task-1",
      messageId: "m-out",
      delta: "晚到",
      offset: 0,
      updatedAt: createdAt,
      createdAt,
    });
    source.emitError();
    await Promise.resolve();
    expect(events).toHaveLength(0);
    expect(tasks).toHaveLength(0);
  });

  it("ping 刷新看门狗保持流存活，静默超时触发 onReconnecting 与游标重连", async () => {
    vi.useFakeTimers();
    const onConnected = vi.fn();
    const { notices, source, stream } = createHarness({
      onConnected,
      watchdogTimeoutMs: 1000,
      reconnectNoticeDelayMs: 2500,
    });

    source.emitOpen();
    expect(onConnected).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(700);
    source.emit("ping", {});
    await vi.advanceTimersByTimeAsync(700);
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(notices).toEqual([]);

    await vi.advanceTimersByTimeAsync(400);
    expect(notices).toEqual(["reconnecting"]);
    expect(FakeEventSource.instances).toHaveLength(2);

    FakeEventSource.instances[1]!.emitOpen();
    expect(onConnected).toHaveBeenCalledTimes(2);
    stream.close();
  });

  it("event: reconnect 静默衔接重连，不计入失败次数也不触发 onReconnecting 或 polling", () => {
    const { notices, source, stream } = createHarness({ maxReconnectAttempts: 2 });
    source.emitOpen();
    source.emit("delta", {
      id: 9,
      type: "delta",
      taskId: "task-1",
      messageId: "m-out",
      delta: "续传",
      offset: 0,
      updatedAt: createdAt,
      createdAt,
    });

    for (let i = 0; i < 4; i += 1) {
      const current = FakeEventSource.instances.at(-1)!;
      current.emit("reconnect", {});
      FakeEventSource.instances.at(-1)!.emitOpen();
    }

    expect(FakeEventSource.instances).toHaveLength(5);
    expect(FakeEventSource.instances.at(-1)?.url).toContain("after=9");
    expect(notices).toEqual([]);
    expect(stream.mode).toBe("streaming");
    stream.close();
  });

  it("2.5s 宽限期内闪断恢复不触发 onReconnecting，且陈旧宽限定时器在 open/close/polling 后不再误触发", async () => {
    vi.useFakeTimers();
    const onConnected = vi.fn();
    const { notices, getTask, source, stream } = createHarness({
      onConnected,
      reconnectNoticeDelayMs: 2500,
    });
    getTask.mockResolvedValue(makeTask({ id: "task-1", status: "running" }));

    source.emitOpen();
    source.emitError(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(notices).toEqual([]);

    source.emitOpen();
    expect(onConnected).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3000);
    expect(notices).toEqual([]);

    // Exceed grace window -> emits reconnecting once, cleared by subsequent open
    source.emitError(0);
    await vi.advanceTimersByTimeAsync(2500);
    expect(notices).toEqual(["reconnecting"]);
    source.emitOpen();
    expect(onConnected).toHaveBeenCalledTimes(3);

    // Close before grace fires -> stale timer never fires
    source.emitError(0);
    stream.close();
    await vi.advanceTimersByTimeAsync(3000);
    expect(notices).toEqual(["reconnecting"]);
  });

  it("syncNow({ force: false }) 保留活动健康连接，陈旧连接才重连；无参 syncNow() 默认强制重连", async () => {
    vi.useFakeTimers();
    const { source, stream } = createHarness({ healthyActivityWindowMs: 20_000 });
    source.emitOpen();
    source.emit("ping", {});

    await vi.advanceTimersByTimeAsync(5000);
    stream.syncNow({ force: false });
    expect(FakeEventSource.instances).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(20_000);
    stream.syncNow({ force: false });
    expect(FakeEventSource.instances).toHaveLength(2);

    FakeEventSource.instances[1]!.emitOpen();
    stream.syncNow();
    expect(FakeEventSource.instances).toHaveLength(3);
    stream.close();
  });

  it("轮询期间静默探针失败保持轮询，成功 open 时自愈回流式并触发 onConnected", async () => {
    vi.useFakeTimers();
    const onConnected = vi.fn();
    const running = makeTask({ id: "task-1", status: "running" });
    const { notices, getTask, source, stream } = createHarness({
      onConnected,
      pollIntervalMs: 1000,
      sseRetryIntervalMs: 5000,
    });
    getTask.mockResolvedValue(running);

    for (let i = 0; i < 4; i += 1) source.emitError();
    await vi.advanceTimersByTimeAsync(0);
    expect(stream.mode).toBe("polling");
    expect(notices).toEqual(["polling"]);

    // Probe 1 fails silently -> stays in polling without extra notices
    await vi.advanceTimersByTimeAsync(5000);
    expect(FakeEventSource.instances).toHaveLength(2);
    FakeEventSource.instances[1]!.emitError(2);
    expect(stream.mode).toBe("polling");
    expect(notices).toEqual(["polling"]);

    // Probe 2 opens -> self-heals back to streaming and stops polling
    await vi.advanceTimersByTimeAsync(5000);
    expect(FakeEventSource.instances).toHaveLength(3);
    const callsBeforeHeal = getTask.mock.calls.length;
    FakeEventSource.instances[2]!.emitOpen();
    expect(stream.mode).toBe("streaming");
    expect(onConnected).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5000);
    expect(getTask).toHaveBeenCalledTimes(callsBeforeHeal);
    stream.close();
  });

  it("paused 快照与 404 错误均干净停流且不残留宽限定时器", async () => {
    vi.useFakeTimers();
    const pausedTask = makeTask({ id: "task-1", status: "paused" });
    const { events, tasks, notices, source, stream } = createHarness({ reconnectNoticeDelayMs: 2500 });

    source.emitOpen();
    source.emit("snapshot", {
      type: "snapshot",
      snapshotSeq: 0,
      task: pausedTask,
      message: makeMessage({ id: "m-out", role: "assistant", status: "paused", content: "已暂停内容" }),
      createdAt,
    });
    expect(source.closed).toBe(true);
    expect(events).toHaveLength(1);
    expect(tasks).toEqual([pausedTask]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(notices).toEqual([]);
    stream.close();

    // 404 closes immediately and notifies onError
    const h404 = createHarness();
    h404.getTask.mockRejectedValue(new ApiRequestError(404, "not_found", "not_found"));
    h404.source.emitError();
    await vi.waitFor(() => expect(h404.stream.mode).toBe("closed"));
    expect(h404.errors).toHaveLength(1);
    expect(h404.notices).toEqual([]);
  });

  it("completed 终态 GET 临时失败时回退轮询并恢复终态任务", async () => {
    vi.useFakeTimers();
    const finalTask = makeTask({ id: "task-1", status: "completed" });
    const { tasks, errors, notices, getTask, source, stream } = createHarness({ pollIntervalMs: 100 });
    getTask.mockRejectedValueOnce(new Error("transient")).mockResolvedValue(finalTask);

    source.emitOpen();
    source.emit("completed", {
      id: 2,
      type: "completed",
      task: finalTask,
      message: makeMessage({ id: "m-out", role: "assistant", status: "completed", content: "答案" }),
      createdAt,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(errors).toHaveLength(1);
    expect(notices).toContain("polling");
    expect(tasks).toEqual([finalTask]);
    stream.close();
  });
});
