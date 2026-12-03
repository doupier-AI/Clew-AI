import { ApiRequestError } from "./errors";

/** 可注入的 EventSource 最小接口，便于单元测试替换。 */
export interface EventSourceLike {
  readonly readyState: number;
  close(): void;
  addEventListener(type: string, listener: (event: Event) => void): void;
}

export type EventSourceFactory = (url: string) => EventSourceLike;

export type TimerHandle = ReturnType<typeof setTimeout>;

export type SseStreamMode = "streaming" | "polling" | "closed";

export interface SseStreamHandle {
  close(): void;
  /** 页面恢复可见或网络恢复时调用：轮询中立即同步并探测 SSE；流式中按 force 或活动健康窗决定是否重连。 */
  syncNow(options?: { force?: boolean }): void;
  readonly mode: SseStreamMode;
  readonly lastEventId: number;
}

export interface SseTransportOptions<TTask, TEvent extends { id?: number; type: string }> {
  taskId: string;
  eventTypes: readonly string[];
  eventsUrl: (after: number) => string;
  parseEvent: (raw: Event) => TEvent | undefined;
  isTerminalEvent: (event: TEvent) => boolean;
  /** 若事件本身已代表无需再 GET 确认的终态（如研究任务 paused 快照），返回对应任务并立即结束流。 */
  immediateTerminalTask?: (event: TEvent) => TTask | undefined;
  isTerminalTask: (task: TTask) => boolean;
  /** 轮询命中终态时是否直接彻底 close()（将 mode 置为 "closed"）。 */
  closeOnTerminalPoll?: (task: TTask) => boolean;
  createEventSource?: EventSourceFactory;
  defaultCreateEventSource?: EventSourceFactory;
  getTask: (taskId: string) => Promise<TTask>;
  onEvent: (event: TEvent) => void;
  onTask: (task: TTask) => void;
  onConnected?: () => void;
  onReconnecting?: (attempt: number) => void;
  onFallbackToPolling?: () => void;
  onError?: (error: unknown) => void;
  maxReconnectAttempts?: number;
  reconnectNoticeDelayMs?: number;
  watchdogTimeoutMs?: number;
  sseRetryIntervalMs?: number;
  healthyActivityWindowMs?: number;
  reconnectDelayMs?: (attempt: number) => number;
  pollIntervalMs?: number;
  setTimer?: (handler: () => void, ms: number) => TimerHandle;
  clearTimer?: (handle: TimerHandle) => void;
}

function defaultEventSource(url: string): EventSourceLike {
  return new EventSource(url);
}

function isFatalHttpError(error: unknown): boolean {
  return error instanceof ApiRequestError && (error.status === 401 || error.status === 404);
}

/**
 * 统一 SSE 客户端传输底座：
 * - 首帧收到带 snapshotSeq 的 snapshot 时，把内存游标同步推进到 Math.max(lastEventId, snapshotSeq)；
 * - 基于事件 id 严格去重，断线重连携带 ?after=lastEventId；
 * - 15s 具名 `ping` 刷新 40s 活动看门狗，服务端 `reconnect` 静默换连不计失败；
 * - 2.5s 宽限计时器在 open / close / polling / terminal 全路径严格清理；
 * - 连续失败后退避切入轮询，并在轮询期每 15s 静默探测 SSE 自愈回流式；
 * - 401 / 404 致命错误与终态收口保证 close() 后零残留回调。
 */
export function connectSseTransport<TTask, TEvent extends { id?: number; type: string }>(
  options: SseTransportOptions<TTask, TEvent>,
): SseStreamHandle {
  const hasEventSource = Boolean(options.createEventSource) || typeof EventSource !== "undefined";
  const createEventSource = options.createEventSource ?? options.defaultCreateEventSource ?? defaultEventSource;
  const setTimer = options.setTimer ?? ((handler: () => void, ms: number) => setTimeout(handler, ms));
  const clearTimer = options.clearTimer ?? ((handle: TimerHandle) => clearTimeout(handle));
  const maxReconnectAttempts = options.maxReconnectAttempts ?? 4;
  const reconnectNoticeDelayMs = options.reconnectNoticeDelayMs ?? 2_500;
  const watchdogTimeoutMs = options.watchdogTimeoutMs ?? 40_000;
  const sseRetryIntervalMs = options.sseRetryIntervalMs ?? 15_000;
  const healthyActivityWindowMs = options.healthyActivityWindowMs ?? 20_000;
  const reconnectDelayMs = options.reconnectDelayMs ?? ((attempt: number) => Math.min(1000 * 2 ** attempt, 8000));
  const pollIntervalMs = options.pollIntervalMs ?? 2000;

  let mode: SseStreamMode = "streaming";
  let lastEventId = 0;
  let source: EventSourceLike | undefined;
  let probeSource: EventSourceLike | undefined;
  let timer: TimerHandle | undefined;
  let reconnectNoticeTimer: TimerHandle | undefined;
  let watchdogTimer: TimerHandle | undefined;
  let sseRetryTimer: TimerHandle | undefined;
  let closed = false;
  let terminal = false;
  let failures = 0;
  let watchdogTimeouts = 0;
  let reconnectingNotified = false;
  let lastActivityAt = Date.now();
  let pollInFlight = false;
  let authCheckInFlight = false;

  function clearScheduled(): void {
    if (timer !== undefined) {
      clearTimer(timer);
      timer = undefined;
    }
  }

  function clearReconnectNoticeTimer(): void {
    if (reconnectNoticeTimer !== undefined) {
      clearTimer(reconnectNoticeTimer);
      reconnectNoticeTimer = undefined;
    }
  }

  function clearWatchdogTimer(): void {
    if (watchdogTimer !== undefined) {
      clearTimer(watchdogTimer);
      watchdogTimer = undefined;
    }
  }

  function clearSseRetryTimer(): void {
    if (sseRetryTimer !== undefined) {
      clearTimer(sseRetryTimer);
      sseRetryTimer = undefined;
    }
  }

  function clearAllTimers(): void {
    clearScheduled();
    clearReconnectNoticeTimer();
    clearWatchdogTimer();
    clearSseRetryTimer();
  }

  function teardownSource(): void {
    if (source) {
      source.close();
      source = undefined;
    }
  }

  function teardownProbe(): void {
    if (probeSource) {
      probeSource.close();
      probeSource = undefined;
    }
  }

  function resetWatchdog(): void {
    clearWatchdogTimer();
    if (closed || terminal || mode !== "streaming") return;
    watchdogTimer = setTimer(() => {
      watchdogTimer = undefined;
      if (closed || terminal || mode !== "streaming") return;
      watchdogTimeouts += 1;
      failures += 1;
      if (failures >= maxReconnectAttempts || watchdogTimeouts >= maxReconnectAttempts) {
        startPolling();
        return;
      }
      clearReconnectNoticeTimer();
      if (!reconnectingNotified) {
        reconnectingNotified = true;
        options.onReconnecting?.(failures);
      }
      connect(lastEventId);
    }, watchdogTimeoutMs);
  }

  function attachStreamListeners(target: EventSourceLike): void {
    for (const type of options.eventTypes) {
      target.addEventListener(type, (raw) => handleNamedEvent(target, raw));
    }
    target.addEventListener("ping", () => handlePing(target));
    target.addEventListener("reconnect", () => handleReconnect(target));
  }

  function handleNamedEvent(target: EventSourceLike, raw: Event): void {
    if (closed || terminal || mode !== "streaming" || target !== source) return;
    const event = options.parseEvent(raw);
    if (!event) return;
    lastActivityAt = Date.now();
    watchdogTimeouts = 0;
    if (event.id !== undefined) {
      // 用事件 id 去重，不依赖到达次数
      if (event.id <= lastEventId) {
        resetWatchdog();
        return;
      }
      lastEventId = event.id;
    }
    if (event.type === "snapshot") {
      const snapshotSeq = (event as { snapshotSeq?: unknown }).snapshotSeq;
      if (typeof snapshotSeq === "number" && Number.isSafeInteger(snapshotSeq) && snapshotSeq >= 0) {
        lastEventId = Math.max(lastEventId, snapshotSeq);
      }
    }
    options.onEvent(event);
    const immediateTask = options.immediateTerminalTask?.(event);
    if (immediateTask !== undefined) {
      terminal = true;
      teardownSource();
      teardownProbe();
      clearAllTimers();
      reconnectingNotified = false;
      options.onTask(immediateTask);
      return;
    }
    if (options.isTerminalEvent(event)) {
      void finishWithTerminalTask();
      return;
    }
    if (!closed && !terminal && mode === "streaming") {
      resetWatchdog();
    }
  }

  function handlePing(target: EventSourceLike): void {
    if (closed || terminal || mode !== "streaming" || target !== source) return;
    lastActivityAt = Date.now();
    watchdogTimeouts = 0;
    resetWatchdog();
  }

  function handleReconnect(target: EventSourceLike): void {
    if (closed || terminal || mode !== "streaming" || target !== source) return;
    clearScheduled();
    clearReconnectNoticeTimer();
    clearWatchdogTimer();
    reconnectingNotified = false;
    failures = 0;
    watchdogTimeouts = 0;
    lastActivityAt = Date.now();
    connect(lastEventId);
  }

  async function finishWithTerminalTask(): Promise<void> {
    terminal = true;
    teardownSource();
    teardownProbe();
    clearAllTimers();
    reconnectingNotified = false;
    try {
      // 终态事件（或终态 snapshot）后关闭连接并获取最终任务状态
      const task = await options.getTask(options.taskId);
      if (closed) return;
      options.onTask(task);
      if (!options.isTerminalTask(task)) {
        terminal = false;
        startPolling();
      }
    } catch (error) {
      if (closed) return;
      if (isFatalHttpError(error)) {
        options.onError?.(error);
        close();
        return;
      }
      terminal = false;
      options.onError?.(error);
      startPolling();
    }
  }

  function handleOpen(target: EventSourceLike): void {
    if (closed || terminal || mode !== "streaming" || target !== source) return;
    failures = 0;
    watchdogTimeouts = 0;
    lastActivityAt = Date.now();
    clearScheduled();
    clearReconnectNoticeTimer();
    reconnectingNotified = false;
    resetWatchdog();
    options.onConnected?.();
  }

  function handleSourceError(target: EventSourceLike): void {
    if (closed || terminal || mode !== "streaming" || target !== source) return;
    if (!authCheckInFlight) void confirmAuthorization();
    failures += 1;
    if (failures >= maxReconnectAttempts) {
      startPolling();
      return;
    }
    if (!reconnectingNotified && reconnectNoticeTimer === undefined) {
      if (reconnectNoticeDelayMs <= 0) {
        reconnectingNotified = true;
        options.onReconnecting?.(failures);
      } else {
        reconnectNoticeTimer = setTimer(() => {
          reconnectNoticeTimer = undefined;
          if (!closed && !terminal && mode === "streaming" && failures > 0 && !reconnectingNotified) {
            reconnectingNotified = true;
            options.onReconnecting?.(failures);
          }
        }, reconnectNoticeDelayMs);
      }
    }
    // 浏览器原生 EventSource 会自动带 Last-Event-ID 重连；
    // 若连接已被服务端关闭（readyState 2），则按退避手动重连。
    if (source && source.readyState === 2) {
      teardownSource();
      clearScheduled();
      clearWatchdogTimer();
      timer = setTimer(() => {
        timer = undefined;
        connect(lastEventId);
      }, reconnectDelayMs(failures));
    }
  }

  async function confirmAuthorization(): Promise<void> {
    authCheckInFlight = true;
    try {
      const task = await options.getTask(options.taskId);
      if (closed || terminal) return;
      if (options.isTerminalTask(task)) {
        terminal = true;
        teardownSource();
        teardownProbe();
        clearAllTimers();
        reconnectingNotified = false;
        options.onTask(task);
        close();
      }
    } catch (error) {
      if (closed || terminal) return;
      if (isFatalHttpError(error)) {
        options.onError?.(error);
        close();
      }
    } finally {
      authCheckInFlight = false;
    }
  }

  function scheduleSseProbe(): void {
    if (closed || terminal || mode !== "polling" || !hasEventSource) return;
    if (sseRetryTimer !== undefined || probeSource) return;
    sseRetryTimer = setTimer(() => {
      sseRetryTimer = undefined;
      probeSse();
    }, sseRetryIntervalMs);
  }

  function handleProbeOpen(target: EventSourceLike): void {
    if (closed || terminal || mode !== "polling" || target !== probeSource) {
      target.close();
      return;
    }
    probeSource = undefined;
    source = target;
    mode = "streaming";
    failures = 0;
    watchdogTimeouts = 0;
    reconnectingNotified = false;
    lastActivityAt = Date.now();
    clearAllTimers();
    attachStreamListeners(target);
    resetWatchdog();
    options.onConnected?.();
  }

  function handleProbeError(target: EventSourceLike): void {
    if (target !== probeSource) return;
    teardownProbe();
    if (!closed && !terminal && mode === "polling") {
      scheduleSseProbe();
    }
  }

  function probeSse(): void {
    if (closed || terminal || mode !== "polling" || !hasEventSource || probeSource) return;
    const probe = createEventSource(options.eventsUrl(lastEventId));
    probeSource = probe;
    probe.addEventListener("open", () => {
      if (probe === probeSource) handleProbeOpen(probe);
      else if (probe === source) handleOpen(probe);
    });
    probe.addEventListener("error", () => {
      if (probe === probeSource) handleProbeError(probe);
      else if (probe === source) handleSourceError(probe);
    });
  }

  function connect(after: number): void {
    if (closed || terminal) return;
    if (!hasEventSource) {
      startPolling();
      return;
    }
    teardownSource();
    const next = createEventSource(options.eventsUrl(after));
    source = next;
    attachStreamListeners(next);
    next.addEventListener("open", () => handleOpen(next));
    next.addEventListener("error", () => handleSourceError(next));
    resetWatchdog();
  }

  function startPolling(): void {
    if (closed || terminal || mode === "polling") return;
    mode = "polling";
    teardownSource();
    teardownProbe();
    clearAllTimers();
    reconnectingNotified = false;
    options.onFallbackToPolling?.();
    void pollOnce();
    scheduleSseProbe();
  }

  async function pollOnce(): Promise<void> {
    if (closed || terminal || pollInFlight) return;
    pollInFlight = true;
    let scheduleNext = true;
    try {
      const task = await options.getTask(options.taskId);
      if (closed || terminal) return;
      options.onTask(task);
      if (options.isTerminalTask(task)) {
        terminal = true;
        scheduleNext = false;
        if (options.closeOnTerminalPoll?.(task)) {
          close();
          return;
        }
        clearAllTimers();
        teardownProbe();
        reconnectingNotified = false;
      }
    } catch (error) {
      if (closed || terminal) return;
      options.onError?.(error);
      // 认证失效或任务不存在时停止轮询，交给上层连接提示，不循环请求
      if (isFatalHttpError(error)) {
        scheduleNext = false;
        close();
      }
      // 其他错误（离线、服务停止、5xx）保留已显示内容，下一轮继续尝试
    } finally {
      pollInFlight = false;
      if (scheduleNext && !closed && !terminal && mode === "polling") {
        clearScheduled();
        timer = setTimer(() => {
          timer = undefined;
          void pollOnce();
        }, pollIntervalMs);
      }
    }
  }

  function close(): void {
    if (closed) return;
    closed = true;
    mode = "closed";
    reconnectingNotified = false;
    teardownSource();
    teardownProbe();
    clearAllTimers();
  }

  connect(0);

  return {
    close,
    syncNow(syncOptions?: { force?: boolean }) {
      if (closed || terminal) return;
      if (mode === "polling") {
        clearScheduled();
        void pollOnce();
        if (hasEventSource && !probeSource) {
          probeSse();
        }
        return;
      }
      if (
        syncOptions?.force === false &&
        source &&
        source.readyState === 1 &&
        Date.now() - lastActivityAt < healthyActivityWindowMs
      ) {
        return;
      }
      failures = 0;
      watchdogTimeouts = 0;
      clearAllTimers();
      reconnectingNotified = false;
      connect(lastEventId);
    },
    get mode() {
      return mode;
    },
    get lastEventId() {
      return lastEventId;
    },
  };
}
