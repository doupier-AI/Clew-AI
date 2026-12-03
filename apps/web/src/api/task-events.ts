import type { ResearchTaskEvent, ResearchTaskRecord } from "@clew/capture-contracts";
import { WEBSITE_USAGE_EVENT } from "../features/auth/website-session";
import {
  connectSseTransport,
  type EventSourceFactory,
  type EventSourceLike,
  type SseStreamHandle,
  type SseStreamMode,
  type TimerHandle,
} from "./sse-transport";

export type { EventSourceFactory, EventSourceLike, TimerHandle };

export interface TaskEventStreamOptions {
  taskId: string;
  /** 注入 EventSource 工厂；默认使用浏览器原生 EventSource（同源 Cookie 自动携带）。 */
  createEventSource?: EventSourceFactory;
  /** 注入任务查询函数，用于终态确认与断线轮询回退。 */
  getTask: (taskId: string) => Promise<ResearchTaskRecord>;
  /** 已按事件 id 去重后的事件回调。 */
  onEvent: (event: ResearchTaskEvent) => void;
  /** 任务状态回调：终态确认、轮询更新。 */
  onTask: (task: ResearchTaskRecord) => void;
  /** 连接打开或从断线恢复时触发（含静默探针升级成功）。 */
  onConnected?: () => void;
  /** 连接中断、开始等待重连时触发（参数为已失败次数）。 */
  onReconnecting?: (attempt: number) => void;
  /** 重试耗尽、回退到任务查询轮询时触发。 */
  onFallbackToPolling?: () => void;
  /** 无法恢复的错误（如轮询返回 401 / 404）或终态确认失败时触发。 */
  onError?: (error: unknown) => void;
  /** 连续失败多少次后回退轮询，默认 4 次。 */
  maxReconnectAttempts?: number;
  /** 断线后延迟通知 onReconnecting 的宽限时间（毫秒），默认 2500；闪断在宽限内恢复时不闪提示。 */
  reconnectNoticeDelayMs?: number;
  /** 流式无活动（含 ping）超时触发重连的看门狗阈值（毫秒），默认 40000。 */
  watchdogTimeoutMs?: number;
  /** 轮询模式下静默探测 SSE 自愈的间隔（毫秒），默认 15000。 */
  sseRetryIntervalMs?: number;
  /** syncNow({ force: false }) 认为流仍健康而跳过重连的活动时间窗口（毫秒），默认 20000。 */
  healthyActivityWindowMs?: number;
  /** 注入重连退避间隔（毫秒），默认指数退避，封顶 8 秒。 */
  reconnectDelayMs?: (attempt: number) => number;
  /** 注入轮询间隔（毫秒），默认 2000。 */
  pollIntervalMs?: number;
  /** 注入定时器，便于单元测试。 */
  setTimer?: (handler: () => void, ms: number) => TimerHandle;
  clearTimer?: (handle: TimerHandle) => void;
}

export type TaskEventStreamMode = SseStreamMode;
export type TaskEventStream = SseStreamHandle;

const STREAM_EVENT_TYPES = [
  "snapshot",
  "delta",
  "process_step",
  "process_step_delta",
  "body_demoted_to_commentary",
  "citation_candidate",
  "search_call",
  "search_citation",
  "web_search",
  "activity",
  "material_activity",
  "completed",
  "failed",
  "stopped",
] as const;

function defaultCreateEventSource(url: string): EventSourceLike {
  const source = new EventSource(url);
  for (const event of ["completed", "failed", "stopped"]) source.addEventListener(event, () => window.dispatchEvent(new Event(WEBSITE_USAGE_EVENT)));
  return source;
}

function parseTaskEvent(raw: Event): ResearchTaskEvent | undefined {
  const data = (raw as MessageEvent<string>).data;
  if (typeof data !== "string") return undefined;
  try {
    const parsed = JSON.parse(data) as ResearchTaskEvent;
    if (!parsed || typeof parsed !== "object" || typeof parsed.type !== "string") return undefined;
    if (parsed.type === "delta") {
      return typeof parsed.taskId === "string"
        && typeof parsed.messageId === "string"
        && typeof parsed.delta === "string"
        && typeof parsed.offset === "number"
        && Number.isSafeInteger(parsed.offset)
        && parsed.offset >= 0
        && typeof parsed.updatedAt === "string"
        ? parsed
        : undefined;
    }
    if (parsed.type === "snapshot") {
      return typeof parsed.snapshotSeq === "number"
        && Number.isSafeInteger(parsed.snapshotSeq)
        && parsed.snapshotSeq >= 0
        && typeof parsed.task === "object"
        && parsed.task !== null
        && typeof parsed.message === "object"
        && parsed.message !== null
        ? parsed
        : undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

function isTerminalOrPausedTask(task: ResearchTaskRecord): boolean {
  return task.status === "completed"
    || task.status === "failed"
    || task.status === "stopped"
    || task.status === "paused";
}

/**
 * 连接某个研究任务的渐进事件流。
 * 基于统一 sse-transport 底座，结合 { offset, delta } 轻量增量与 snapshotSeq 原子游标对齐。
 */
export function connectTaskEvents(options: TaskEventStreamOptions): TaskEventStream {
  return connectSseTransport<ResearchTaskRecord, ResearchTaskEvent>({
    ...options,
    eventTypes: STREAM_EVENT_TYPES,
    eventsUrl: (after) => {
      const base = `/v1/research-tasks/${encodeURIComponent(options.taskId)}/events`;
      return after > 0 ? `${base}?after=${after}` : base;
    },
    parseEvent: parseTaskEvent,
    immediateTerminalTask: (event) => (event.type === "snapshot" && event.task.status === "paused" ? event.task : undefined),
    isTerminalEvent: (event) =>
      event.type === "completed"
      || event.type === "failed"
      || event.type === "stopped"
      || (event.type === "snapshot" && isTerminalOrPausedTask(event.task)),
    isTerminalTask: isTerminalOrPausedTask,
    closeOnTerminalPoll: (task) => task.status === "paused",
    defaultCreateEventSource,
  });
}
