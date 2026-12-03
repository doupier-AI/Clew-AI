import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResearchImportTaskEvent, ResearchImportTaskRecord } from "@clew/capture-contracts";
import { ApiRequestError } from "./errors";
import { connectImportEvents } from "./import-events";
import type { ImportEventStreamOptions } from "./import-events";
import { FakeEventSource, makeAttachment, makeImportTask } from "../test/fakes";

interface Harness {
  events: ResearchImportTaskEvent[];
  tasks: ResearchImportTaskRecord[];
  errors: unknown[];
  notices: string[];
  getTask: ReturnType<typeof vi.fn<(taskId: string) => Promise<ResearchImportTaskRecord>>>;
  source: FakeEventSource;
  stream: ReturnType<typeof connectImportEvents>;
}

function createHarness(options: Partial<ImportEventStreamOptions> = {}): Harness {
  FakeEventSource.reset();
  const events: ResearchImportTaskEvent[] = [];
  const tasks: ResearchImportTaskRecord[] = [];
  const errors: unknown[] = [];
  const notices: string[] = [];
  const getTask = vi.fn<(taskId: string) => Promise<ResearchImportTaskRecord>>();
  const stream = connectImportEvents({
    sessionId: "session-1",
    taskId: "import-task-1",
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

const createdAt = "2026-07-19T08:02:00.000Z";

describe("connectImportEvents", () => {
  beforeEach(() => {
    FakeEventSource.reset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("按事件 id 合并 snapshot 与 progress，重复 id 被去重", () => {
    const { events, source, stream } = createHarness();
    const task = makeImportTask({ id: "import-task-1", status: "running" });
    const attachment = makeAttachment({ importTaskId: "import-task-1" });

    source.emitOpen();
    source.emit("snapshot", { type: "snapshot", snapshotSeq: 0, task, attachment, createdAt });
    source.emit("progress", {
      id: 1,
      type: "progress",
      task: { ...task, progress: { phase: "parsing", completedUnits: 1, totalUnits: 4 } },
      attachment,
      createdAt,
    });
    source.emit("progress", {
      id: 1,
      type: "progress",
      task: { ...task, progress: { phase: "parsing", completedUnits: 1, totalUnits: 4 } },
      attachment,
      createdAt,
    });
    source.emit("progress", {
      id: 2,
      type: "progress",
      task: { ...task, progress: { phase: "parsing", completedUnits: 2, totalUnits: 4 } },
      attachment,
      createdAt,
    });

    expect(events.map((event) => event.type)).toEqual(["snapshot", "progress", "progress"]);
    expect(stream.lastEventId).toBe(2);
    stream.close();
  });

  it("completed 后关闭连接并获取任务终态", async () => {
    const { events, tasks, getTask, source, stream } = createHarness();
    const finalTask = makeImportTask({ id: "import-task-1", status: "completed" });
    getTask.mockResolvedValue(finalTask);

    source.emitOpen();
    source.emit("completed", {
      id: 5,
      type: "completed",
      task: finalTask,
      attachment: makeAttachment({ status: "ready", importTaskId: "import-task-1" }),
      createdAt,
    });

    expect(source.closed).toBe(true);
    expect(events.at(-1)?.type).toBe("completed");
    await vi.waitFor(() => expect(tasks).toEqual([finalTask]));
    expect(getTask).toHaveBeenCalledWith("import-task-1");
    stream.close();
  });

  it("cancelled 事件同样关闭连接并确认终态", async () => {
    const { tasks, getTask, source, stream } = createHarness();
    const cancelledTask = makeImportTask({ id: "import-task-1", status: "cancelled" });
    getTask.mockResolvedValue(cancelledTask);

    source.emitOpen();
    source.emit("cancelled", {
      id: 3,
      type: "cancelled",
      task: cancelledTask,
      attachment: makeAttachment({ status: "cancelled", importTaskId: "import-task-1" }),
      createdAt,
    });

    expect(source.closed).toBe(true);
    await vi.waitFor(() => expect(tasks).toEqual([cancelledTask]));
    stream.close();
  });

  it("连续连接失败后回退到任务查询轮询，终态后停止", async () => {
    vi.useFakeTimers();
    const running = makeImportTask({ id: "import-task-1", status: "running" });
    const completed = makeImportTask({ id: "import-task-1", status: "completed" });
    const { events, tasks, notices, getTask, source, stream } = createHarness({ pollIntervalMs: 1000 });
    getTask.mockResolvedValueOnce(running).mockResolvedValueOnce(running).mockResolvedValueOnce(completed);

    source.emitOpen();
    source.emit("progress", {
      id: 1,
      type: "progress",
      task: running,
      attachment: makeAttachment({ importTaskId: "import-task-1" }),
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
    const pollingRequest = new Promise<ResearchImportTaskRecord>(() => undefined);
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
    let resolveAuthorizationCheck!: (task: ResearchImportTaskRecord) => void;
    const pollingRequest = new Promise<ResearchImportTaskRecord>(() => undefined);
    const completed = makeImportTask({ id: "import-task-1", status: "completed" });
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
    const completed = makeImportTask({ id: "import-task-1", status: "completed" });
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
      .mockResolvedValueOnce(makeImportTask({ id: "import-task-1", status: "running" }))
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
    source.emit("progress", {
      id: 7,
      type: "progress",
      task: makeImportTask({ id: "import-task-1", status: "running" }),
      attachment: makeAttachment({ importTaskId: "import-task-1" }),
      createdAt,
    });

    stream.syncNow();

    expect(FakeEventSource.instances).toHaveLength(2);
    expect(FakeEventSource.instances[1].url).toContain("/v1/research-sessions/session-1/imports/import-task-1/events");
    expect(FakeEventSource.instances[1].url).toContain("after=7");
    stream.close();
  });

  it("close 之后不再触发任何回调", async () => {
    const { events, tasks, getTask, source, stream } = createHarness();
    getTask.mockResolvedValue(makeImportTask({ id: "import-task-1", status: "completed" }));
    source.emitOpen();
    stream.close();
    source.emit("progress", {
      id: 1,
      type: "progress",
      task: makeImportTask({ id: "import-task-1", status: "running" }),
      attachment: makeAttachment({ importTaskId: "import-task-1" }),
      createdAt,
    });
    source.emitError();
    await Promise.resolve();
    expect(events).toHaveLength(0);
    expect(tasks).toHaveLength(0);
  });

  it("ping 维持看门狗、reconnect 静默重连、2.5s 宽限期及陈旧定时器清理", async () => {
    vi.useFakeTimers();
    const onConnected = vi.fn();
    const { notices, source, stream } = createHarness({
      onConnected,
      watchdogTimeoutMs: 4000,
      reconnectNoticeDelayMs: 2500,
    });

    source.emitOpen();
    expect(onConnected).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(3000);
    source.emit("ping", {});
    await vi.advanceTimersByTimeAsync(3000);
    expect(FakeEventSource.instances).toHaveLength(1);

    source.emit("reconnect", {});
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(notices).toEqual([]);
    FakeEventSource.instances[1]!.emitOpen();
    expect(onConnected).toHaveBeenCalledTimes(2);

    // Fast blip under 2.5s recovers cleanly without emitting reconnecting
    FakeEventSource.instances[1]!.emitError(0);
    await vi.advanceTimersByTimeAsync(500);
    FakeEventSource.instances[1]!.emitOpen();
    await vi.advanceTimersByTimeAsync(2500);
    expect(notices).toEqual([]);

    // Watchdog timeout triggers reconnecting + reconnect
    await vi.advanceTimersByTimeAsync(1600);
    expect(notices).toEqual(["reconnecting"]);
    expect(FakeEventSource.instances).toHaveLength(3);
    stream.close();
  });

  it("syncNow({ force: false }) 保留健康流，轮询静默探针自愈回流式，404 干净关闭，终态 GET 失败可轮询恢复", async () => {
    vi.useFakeTimers();
    const onConnected = vi.fn();
    const running = makeImportTask({ id: "import-task-1", status: "running" });
    const { notices, getTask, source, stream } = createHarness({
      onConnected,
      pollIntervalMs: 1000,
      sseRetryIntervalMs: 4000,
      healthyActivityWindowMs: 20_000,
    });
    getTask.mockResolvedValue(running);

    source.emitOpen();
    stream.syncNow({ force: false });
    expect(FakeEventSource.instances).toHaveLength(1);

    for (let i = 0; i < 4; i += 1) source.emitError();
    await vi.advanceTimersByTimeAsync(0);
    expect(stream.mode).toBe("polling");

    await vi.advanceTimersByTimeAsync(4000);
    FakeEventSource.instances[1]!.emitError(2);
    expect(stream.mode).toBe("polling");
    expect(notices).toEqual(["polling"]);

    await vi.advanceTimersByTimeAsync(4000);
    FakeEventSource.instances[2]!.emitOpen();
    expect(stream.mode).toBe("streaming");
    expect(onConnected).toHaveBeenCalledTimes(2);
    stream.close();

    // 404 closes immediately
    const h404 = createHarness();
    h404.getTask.mockRejectedValue(new ApiRequestError(404, "not_found", "not_found"));
    h404.source.emitError();
    await vi.waitFor(() => expect(h404.stream.mode).toBe("closed"));
    expect(h404.errors).toHaveLength(1);

    // Transient finishWithTerminalTask failure falls back to polling and recovers
    const completed = makeImportTask({ id: "import-task-1", status: "completed" });
    const hFallback = createHarness({ pollIntervalMs: 100 });
    hFallback.getTask.mockRejectedValueOnce(new Error("transient")).mockResolvedValue(completed);
    hFallback.source.emitOpen();
    hFallback.source.emit("completed", {
      id: 3,
      type: "completed",
      task: completed,
      attachment: makeAttachment({ status: "ready", importTaskId: "import-task-1" }),
      createdAt,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(hFallback.tasks).toEqual([completed]);
    expect(hFallback.notices).toContain("polling");
    hFallback.stream.close();
  });

  it("snapshotSeq 推进断线重连游标且不重放 <= snapshotSeq 的事件", () => {
    const task = makeImportTask({ id: "import-task-seq", status: "running" });
    const attachment = makeAttachment({ importTaskId: "import-task-seq" });
    const h = createHarness({ taskId: task.id, reconnectDelayMs: () => 20 });
    h.source.emitOpen();
    h.source.emit("snapshot", {
      type: "snapshot",
      snapshotSeq: 6,
      task,
      attachment,
      createdAt,
    });
    expect(h.stream.lastEventId).toBe(6);

    // 重放 id <= snapshotSeq 的旧 progress 必须被去重忽略
    h.source.emit("progress", {
      id: 5,
      type: "progress",
      task: { ...task, progress: { phase: "parsing", completedUnits: 1, totalUnits: 2 } },
      attachment,
      createdAt,
    });
    expect(h.events).toHaveLength(1);

    h.source.emit("reconnect", {});
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(FakeEventSource.instances[1]!.url).toContain("?after=6");
    h.stream.close();
  });
});
