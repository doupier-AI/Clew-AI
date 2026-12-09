import {
  applyIdempotentTextDelta,
  type ResearchDocumentExplanationEvent,
  type ResearchDocumentExplanationRecord,
  type ResearchTermPreviewEvent,
  type ResearchTermPreviewRecord,
} from "@clew/capture-contracts";
import {
  connectSseTransport,
  type EventSourceFactory,
  type SseStreamHandle,
  type SseStreamMode,
  type TimerHandle,
} from "./sse-transport";

export interface ExplanationStreamState {
  status: ResearchTermPreviewRecord["status"];
  expanding?: ResearchTermPreviewRecord["expanding"];
}

export function isExplanationStreamActive(record: ExplanationStreamState | undefined): boolean {
  if (!record) return false;
  return record.status === "queued"
    || record.status === "running"
    || record.expanding?.status === "queued"
    || record.expanding?.status === "running";
}

export interface TermPreviewEventStreamOptions {
  taskId: string;
  createEventSource?: EventSourceFactory;
  getTask: (taskId: string) => Promise<ResearchTermPreviewRecord>;
  onEvent: (event: ResearchTermPreviewEvent) => void;
  onTask: (task: ResearchTermPreviewRecord) => void;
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

export interface DocumentExplanationEventStreamOptions {
  taskId: string;
  createEventSource?: EventSourceFactory;
  getTask: (taskId: string) => Promise<ResearchDocumentExplanationRecord>;
  onEvent: (event: ResearchDocumentExplanationEvent) => void;
  onTask: (task: ResearchDocumentExplanationRecord) => void;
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

export type TermPreviewEventStreamMode = SseStreamMode;
export type TermPreviewEventStream = SseStreamHandle;

export interface ExplanationEventApplyResult<TRecord> {
  record: TRecord | undefined;
  gap: boolean;
}

const EVENT_TYPES = ["snapshot", "delta", "thinking_delta", "activity", "reset_body", "completed", "failed"] as const;

function isValidLightweightDelta(parsed: Record<string, unknown>, idField: "previewId" | "explanationId"): boolean {
  return typeof parsed[idField] === "string"
    && (parsed.target === "primary" || parsed.target === "expanding")
    && typeof parsed.delta === "string"
    && typeof parsed.offset === "number"
    && Number.isSafeInteger(parsed.offset)
    && parsed.offset >= 0
    && typeof parsed.updatedAt === "string";
}

function isValidActivityEvent(parsed: Record<string, unknown>, idField: "previewId" | "explanationId"): boolean {
  return typeof parsed[idField] === "string"
    && (parsed.target === "primary" || parsed.target === "expanding")
    && (parsed.activeToolLabel === undefined || typeof parsed.activeToolLabel === "string")
    && typeof parsed.updatedAt === "string";
}

function parseTermPreviewEvent(raw: Event): ResearchTermPreviewEvent | undefined {
  const data = (raw as MessageEvent<string>).data;
  if (typeof data !== "string") return undefined;
  try {
    const parsed = JSON.parse(data) as Record<string, unknown>;
    if (!parsed || typeof parsed.type !== "string") return undefined;
    if (parsed.type === "delta" || parsed.type === "thinking_delta") {
      return isValidLightweightDelta(parsed, "previewId") ? parsed as unknown as ResearchTermPreviewEvent : undefined;
    }
    if (parsed.type === "activity") {
      return isValidActivityEvent(parsed, "previewId") ? parsed as unknown as ResearchTermPreviewEvent : undefined;
    }
    if (typeof parsed.preview !== "object" || parsed.preview === null) return undefined;
    if (
      parsed.type === "snapshot" &&
      (typeof parsed.snapshotSeq !== "number" || !Number.isSafeInteger(parsed.snapshotSeq) || parsed.snapshotSeq < 0)
    ) {
      return undefined;
    }
    return parsed as unknown as ResearchTermPreviewEvent;
  } catch {
    return undefined;
  }
}

function parseDocumentExplanationEvent(raw: Event): ResearchDocumentExplanationEvent | undefined {
  const data = (raw as MessageEvent<string>).data;
  if (typeof data !== "string") return undefined;
  try {
    const parsed = JSON.parse(data) as Record<string, unknown>;
    if (!parsed || typeof parsed.type !== "string") return undefined;
    if (parsed.type === "delta" || parsed.type === "thinking_delta") {
      return isValidLightweightDelta(parsed, "explanationId")
        ? parsed as unknown as ResearchDocumentExplanationEvent
        : undefined;
    }
    if (parsed.type === "activity") {
      return isValidActivityEvent(parsed, "explanationId")
        ? parsed as unknown as ResearchDocumentExplanationEvent
        : undefined;
    }
    if (typeof parsed.explanation !== "object" || parsed.explanation === null) return undefined;
    if (
      parsed.type === "snapshot" &&
      (typeof parsed.snapshotSeq !== "number" || !Number.isSafeInteger(parsed.snapshotSeq) || parsed.snapshotSeq < 0)
    ) {
      return undefined;
    }
    return parsed as unknown as ResearchDocumentExplanationEvent;
  } catch {
    return undefined;
  }
}

interface ExplanationDeltaTargetRecord {
  id: string;
  status: "queued" | "running" | "completed" | "failed";
  content: string;
  reasoning?: string;
  activeToolLabel?: string;
  updatedAt: string;
  expanding?: {
    status: "queued" | "running";
    content: string;
    reasoning?: string;
    activeToolLabel?: string;
    updatedAt: string;
  };
}

/**
 * HTTP 快照水合时保留活跃流中的瞬态 `activeToolLabel`，避免轮询/重拉返回持久化快照时擦除正在展示的工具提示。
 */
export function preserveActiveToolLabelOnHydration<TRecord extends ExplanationDeltaTargetRecord>(
  current: TRecord | undefined,
  incoming: TRecord,
): TRecord {
  if (!current || !isExplanationStreamActive(current) || !isExplanationStreamActive(incoming)) {
    return incoming;
  }
  const currentExpandingActive = current.expanding?.status === "queued" || current.expanding?.status === "running";
  const incomingExpandingActive = incoming.expanding?.status === "queued" || incoming.expanding?.status === "running";
  if (
    currentExpandingActive
    && incomingExpandingActive
    && current.expanding?.activeToolLabel
    && !incoming.expanding?.activeToolLabel
    && !incoming.expanding?.content
  ) {
    return {
      ...incoming,
      expanding: {
        ...incoming.expanding!,
        activeToolLabel: current.expanding.activeToolLabel,
      },
    };
  }
  if (
    !currentExpandingActive
    && !incomingExpandingActive
    && current.activeToolLabel
    && !incoming.activeToolLabel
    && !incoming.content
  ) {
    return {
      ...incoming,
      activeToolLabel: current.activeToolLabel,
    };
  }
  return incoming;
}

function applyExplanationActivity<TRecord extends ExplanationDeltaTargetRecord>(
  current: TRecord | undefined,
  targetId: string,
  event: {
    target: "primary" | "expanding";
    activeToolLabel?: string;
    updatedAt: string;
  },
): ExplanationEventApplyResult<TRecord> {
  if (!current || current.id !== targetId) {
    return { record: current, gap: true };
  }
  const nextLabel = event.activeToolLabel?.trim() || undefined;
  if (event.target === "expanding") {
    if (!current.expanding) {
      return { record: current, gap: true };
    }
    const nextStatus = current.expanding.status === "queued" ? "running" : current.expanding.status;
    if (current.expanding.activeToolLabel === nextLabel && nextStatus === current.expanding.status) {
      return { record: current, gap: false };
    }
    return {
      record: {
        ...current,
        expanding: {
          ...current.expanding,
          status: nextStatus,
          activeToolLabel: nextLabel,
          updatedAt: event.updatedAt,
        },
        updatedAt: event.updatedAt,
      },
      gap: false,
    };
  }
  if (current.status === "completed" || current.status === "failed") {
    return { record: current, gap: false };
  }
  const nextStatus = current.status === "queued" ? "running" : current.status;
  if (current.activeToolLabel === nextLabel && nextStatus === current.status) {
    return { record: current, gap: false };
  }
  return {
    record: {
      ...current,
      status: nextStatus,
      activeToolLabel: nextLabel,
      updatedAt: event.updatedAt,
    },
    gap: false,
  };
}

function applyExplanationDelta<TRecord extends ExplanationDeltaTargetRecord>(
  current: TRecord | undefined,
  targetId: string,
  event: {
    type: "delta" | "thinking_delta";
    target: "primary" | "expanding";
    delta: string;
    offset: number;
    updatedAt: string;
  },
): ExplanationEventApplyResult<TRecord> {
  if (!current || current.id !== targetId) {
    return { record: current, gap: true };
  }
  if (event.target === "expanding") {
    if (!current.expanding) {
      return { record: current, gap: true };
    }
    const baseText = event.type === "thinking_delta"
      ? (current.expanding.reasoning ?? "")
      : current.expanding.content;
    const applied = applyIdempotentTextDelta(baseText, event.offset, event.delta);
    if (applied.gap) {
      return { record: current, gap: true };
    }
    const nextStatus = current.expanding.status === "queued" ? "running" : current.expanding.status;
    const clearsActivity = event.type === "delta" && Boolean(current.expanding.activeToolLabel);
    if (!applied.changed && nextStatus === current.expanding.status && !clearsActivity) {
      return { record: current, gap: false };
    }
    return {
      record: {
        ...current,
        expanding: {
          ...current.expanding,
          status: nextStatus,
          ...(event.type === "thinking_delta"
            ? { reasoning: applied.text }
            : { content: applied.text, activeToolLabel: undefined }),
          updatedAt: event.updatedAt,
        },
        updatedAt: event.updatedAt,
      },
      gap: false,
    };
  }
  if (current.status === "completed" || current.status === "failed") {
    return { record: current, gap: false };
  }
  const baseText = event.type === "thinking_delta" ? (current.reasoning ?? "") : current.content;
  const applied = applyIdempotentTextDelta(baseText, event.offset, event.delta);
  if (applied.gap) {
    return { record: current, gap: true };
  }
  const nextStatus = current.status === "queued" ? "running" : current.status;
  const clearsActivity = event.type === "delta" && Boolean(current.activeToolLabel);
  if (!applied.changed && nextStatus === current.status && !clearsActivity) {
    return { record: current, gap: false };
  }
  return {
    record: {
      ...current,
      status: nextStatus,
      ...(event.type === "thinking_delta"
        ? { reasoning: applied.text }
        : { content: applied.text, activeToolLabel: undefined }),
      updatedAt: event.updatedAt,
    },
    gap: false,
  };
}

/** 幂等归约词条解释弹窗事件；权威事件整包覆盖，delta/thinking_delta 按偏移拼接并上报 gap，activity 更新瞬态工具标签。 */
export function applyTermPreviewEvent(
  current: ResearchTermPreviewRecord | undefined,
  event: ResearchTermPreviewEvent,
): ExplanationEventApplyResult<ResearchTermPreviewRecord> {
  if (event.type === "delta" || event.type === "thinking_delta") {
    return applyExplanationDelta(current, event.previewId, event);
  }
  if (event.type === "activity") {
    return applyExplanationActivity(current, event.previewId, event);
  }
  return { record: event.preview, gap: false };
}

/** 幂等归约文档划词解释事件；权威事件整包覆盖，delta/thinking_delta 按偏移拼接并上报 gap，activity 更新瞬态工具标签。 */
export function applyDocumentExplanationEvent(
  current: ResearchDocumentExplanationRecord | undefined,
  event: ResearchDocumentExplanationEvent,
): ExplanationEventApplyResult<ResearchDocumentExplanationRecord> {
  if (event.type === "delta" || event.type === "thinking_delta") {
    return applyExplanationDelta(current, event.explanationId, event);
  }
  if (event.type === "activity") {
    return applyExplanationActivity(current, event.explanationId, event);
  }
  return { record: event.explanation, gap: false };
}

export function connectTermPreviewEvents(options: TermPreviewEventStreamOptions): TermPreviewEventStream {
  return connectSseTransport<ResearchTermPreviewRecord, ResearchTermPreviewEvent>({
    ...options,
    eventTypes: EVENT_TYPES,
    eventsUrl: (after) => {
      const base = `/v1/research-term-preview-tasks/${encodeURIComponent(options.taskId)}/events`;
      return after > 0 ? `${base}?after=${after}` : base;
    },
    parseEvent: parseTermPreviewEvent,
    isTerminalEvent: (event) =>
      event.type !== "delta" && event.type !== "thinking_delta" && event.type !== "activity" && !isExplanationStreamActive(event.preview),
    isTerminalTask: (task) => !isExplanationStreamActive(task),
  });
}

export function connectDocumentExplanationEvents(options: DocumentExplanationEventStreamOptions): TermPreviewEventStream {
  return connectSseTransport<ResearchDocumentExplanationRecord, ResearchDocumentExplanationEvent>({
    ...options,
    eventTypes: EVENT_TYPES,
    eventsUrl: (after) => {
      const base = `/v1/document-explanations/${encodeURIComponent(options.taskId)}/events`;
      return after > 0 ? `${base}?after=${after}` : base;
    },
    parseEvent: parseDocumentExplanationEvent,
    isTerminalEvent: (event) =>
      event.type !== "delta" && event.type !== "thinking_delta" && event.type !== "activity" && !isExplanationStreamActive(event.explanation),
    isTerminalTask: (task) => !isExplanationStreamActive(task),
  });
}
