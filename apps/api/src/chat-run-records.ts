import {
  DIRECT_CHAT_ACTIVITY_STAGES,
  type ChatRunRecordActivity,
  type ChatRunRecordDetail,
  type ChatRunRecordErrorCode,
  type ChatRunRecordPage,
  type ChatRunRecordSessionState,
  type ChatRunRecordSummary,
  type DirectChatActivityRecord,
  type DirectChatActivityReasonCode,
  type DirectChatActivityStage,
  type DirectChatActivityStatus,
  type ResearchTaskRecord,
  type ResearchTaskStatus,
  type WebSearchExecutionRoute,
} from "@clew/capture-contracts";
import type { ClewStore, ObservabilityRecordRow } from "./store.js";

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 50;
const CURSOR_VERSION = 1;
const DIRECT_CHAT_PROMPT_PREFIX = "direct-chat-";
const TASK_STATUSES = new Set<ResearchTaskStatus>(["queued", "streaming", "running", "paused", "completed", "failed", "stopped"]);
const ACTIVITY_STAGES = new Set<DirectChatActivityStage>(DIRECT_CHAT_ACTIVITY_STAGES);
const ACTIVITY_STATUSES = new Set<DirectChatActivityStatus>(["started", "completed", "failed", "stopped"]);
const SEARCH_ROUTES = new Set<WebSearchExecutionRoute>(["disabled", "provider_native", "tavily_context", "external_context"]);
const ERROR_CODES = new Set<ChatRunRecordErrorCode>([
  "model_not_configured", "provider_error", "service_restarted", "model_route_unavailable", "thinking_unavailable",
  "web_search_unavailable", "deep_research_context_unavailable", "knowledge_base_unavailable", "knowledge_base_no_results", "knowledge_base_citation_invalid", "user_intent_unsatisfied", "model_unavailable",
  "route_unavailable", "timeout", "protocol_error", "empty_response", "citation_validation_failed", "stopped",
]);
const ACTIVITY_REASON_CODES = new Set<DirectChatActivityReasonCode>([
  "model_unavailable", "route_unavailable", "provider_error", "timeout", "protocol_error", "empty_response",
  "citation_validation_failed", "stopped",
]);

export interface ChatRunRecordListInput {
  limit?: number;
  cursor?: string;
}

interface Cursor {
  v: typeof CURSOR_VERSION;
  createdAt: string;
  id: string;
}

export class ChatRunRecordsValidationError extends Error {}

export class ChatRunRecordsService {
  constructor(private readonly store: ClewStore) {}

  list(input: ChatRunRecordListInput = {}): ChatRunRecordPage {
    const limit = parseLimit(input.limit);
    const cursor = input.cursor ? decodeCursor(input.cursor) : undefined;
    const matches = this.chatRows(limit + 1, cursor);
    const pageRows = matches.slice(0, limit);
    const items = pageRows.map((row) => this.summary(row));
    return {
      items,
      ...(matches.length > limit && pageRows.length > 0
        ? { nextCursor: encodeCursor({ v: CURSOR_VERSION, createdAt: pageRows.at(-1)!.createdAt, id: pageRows.at(-1)!.id }) }
        : {}),
    };
  }

  get(id: string): ChatRunRecordDetail | undefined {
    const row = this.store.getRunRecordRow("research", id);
    if (!row || !isChatTask(parseTask(row))) return undefined;
    return this.detail(row);
  }

  /** Export reads only the same chat-only projection used by list/detail. */
  all(): ChatRunRecordDetail[] {
    const output: ChatRunRecordDetail[] = [];
    let cursor: Cursor | undefined;
    for (;;) {
      const rows = this.chatRows(MAX_PAGE_SIZE, cursor);
      output.push(...rows.map((row) => this.detail(row)));
      if (rows.length < MAX_PAGE_SIZE) break;
      const last = rows.at(-1)!;
      cursor = { v: CURSOR_VERSION, createdAt: last.createdAt, id: last.id };
    }
    return output;
  }

  private chatRows(target: number, initialCursor?: Cursor): ObservabilityRecordRow[] {
    const matches: ObservabilityRecordRow[] = [];
    let before = initialCursor ? { createdAt: initialCursor.createdAt, id: initialCursor.id } : undefined;
    while (matches.length < target) {
      const rows = this.store.listRunRecordRows({ source: "research", limit: MAX_PAGE_SIZE + 1, ...(before ? { before } : {}) });
      for (const row of rows) {
        if (isChatTask(parseTask(row))) matches.push(row);
        if (matches.length >= target) break;
      }
      if (matches.length >= target || rows.length < MAX_PAGE_SIZE + 1) break;
      const last = rows.at(-1)!;
      before = { createdAt: last.createdAt, id: last.id };
    }
    return matches;
  }

  private summary(row: ObservabilityRecordRow): ChatRunRecordSummary {
    const task = parseTask(row)!;
    const activity = this.activity(task);
    const latest = activity.at(-1);
    const completion = task.completionMetadata;
    const route = safeRoute(completion?.webSearchRoute)
      ?? (task.executionIntent?.webSearch.mode === "on_demand" ? latest?.route ?? "disabled" : safeRoute(task.executionIntent?.webSearch.route))
      ?? ((task.webSearchMode ?? task.executionIntent?.webSearch.mode) === "required" ? "provider_native" : "disabled");
    const startedAt = validDate(task.startedAt);
    const completedAt = validDate(task.completedAt);
    const durationMs = duration(startedAt ?? validDate(task.createdAt), completedAt) ?? latest?.elapsedMs;
    const errorCode = safeErrorCode(task.error?.code) ?? latest?.reasonCode;
    return {
      id: task.id,
      sessionState: this.sessionState(task.sessionId),
      status: safeTaskStatus(task.status),
      createdAt: validDate(task.createdAt) ?? row.createdAt,
      ...(startedAt ? { startedAt } : {}),
      ...(completedAt ? { completedAt } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      generationAttempt: positiveInteger(task.generationAttempt, 1),
      ...(safeIdentifier(completion?.model) ?? safeIdentifier(task.model) ? { actualModel: safeIdentifier(completion?.model) ?? safeIdentifier(task.model) } : {}),
      ...(completion?.accessChannel === "direct" || completion?.accessChannel === "chatgpt_subscription" ? { accessChannel: completion.accessChannel } : {}),
      webSearchRoute: route,
      ...(safeIdentifier(completion?.searchEngine) ? { searchEngine: safeIdentifier(completion?.searchEngine) } : {}),
      usedFallback: completion?.usedFallback ?? latest?.usedFallback ?? false,
      searchCallCount: latest?.searchCallCount ?? 0,
      sourceCount: latest?.sourceCount ?? 0,
      ...(latest ? { latestStage: latest.stage } : {}),
      ...(errorCode ? { errorCode } : {}),
    };
  }

  private detail(row: ObservabilityRecordRow): ChatRunRecordDetail {
    const task = parseTask(row)!;
    return { ...this.summary(row), activity: this.activity(task) };
  }

  private activity(task: ResearchTaskRecord): ChatRunRecordActivity[] {
    const attempt = positiveInteger(task.generationAttempt, 1);
    return this.store.listResearchTaskEventsByTypes(task.id, ["activity"]).flatMap((event) => {
      if (event.type !== "activity" || event.activity.generationAttempt !== attempt) return [];
      const view = activityView(event.activity);
      return view ? [view] : [];
    });
  }

  private sessionState(sessionId: string): ChatRunRecordSessionState {
    const session = this.store.getResearchSession(sessionId);
    if (!session) return "deleted";
    if (session.trashedAt) return "trashed";
    return session.status;
  }
}

function parseTask(row: ObservabilityRecordRow): ResearchTaskRecord | undefined {
  try {
    const value = JSON.parse(row.recordJson) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? value as ResearchTaskRecord : undefined;
  } catch {
    return undefined;
  }
}

function isChatTask(task: ResearchTaskRecord | undefined): task is ResearchTaskRecord {
  return Boolean(task && (
    task.executionIntent?.taskMode === "chat"
    || (typeof task.promptVersion === "string" && task.promptVersion.startsWith(DIRECT_CHAT_PROMPT_PREFIX))
  ));
}

function activityView(value: DirectChatActivityRecord): ChatRunRecordActivity | undefined {
  if (!ACTIVITY_STAGES.has(value.stage) || !ACTIVITY_STATUSES.has(value.status)) return undefined;
  const route = safeRoute(value.route);
  if (!route) return undefined;
  const reasonCode = value.reasonCode && ACTIVITY_REASON_CODES.has(value.reasonCode) ? value.reasonCode : undefined;
  return {
    stage: value.stage,
    status: value.status,
    elapsedMs: nonNegativeInteger(value.elapsedMs),
    route,
    usedFallback: value.usedFallback === true,
    searchCallCount: nonNegativeInteger(value.callCount),
    sourceCount: nonNegativeInteger(value.sourceCount),
    ...(reasonCode ? { reasonCode } : {}),
  };
}

function parseLimit(value: number | undefined): number {
  if (value === undefined) return DEFAULT_PAGE_SIZE;
  if (!Number.isInteger(value) || value < 1 || value > MAX_PAGE_SIZE) {
    throw new ChatRunRecordsValidationError("limit must be between 1 and 50");
  }
  return value;
}

function encodeCursor(value: Cursor): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeCursor(value: string): Cursor {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Partial<Cursor>;
    if (parsed.v !== CURSOR_VERSION || typeof parsed.id !== "string" || !validDate(parsed.createdAt)) throw new Error();
    return { v: CURSOR_VERSION, id: parsed.id, createdAt: parsed.createdAt! };
  } catch {
    throw new ChatRunRecordsValidationError("cursor is invalid");
  }
}

function validDate(value: unknown): string | undefined {
  if (typeof value !== "string" || Number.isNaN(new Date(value).getTime())) return undefined;
  return new Date(value).toISOString();
}

function duration(start: string | undefined, end: string | undefined): number | undefined {
  if (!start || !end) return undefined;
  return Math.max(0, new Date(end).getTime() - new Date(start).getTime());
}

function nonNegativeInteger(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function safeErrorCode(value: string | undefined): ChatRunRecordErrorCode | undefined {
  return value && ERROR_CODES.has(value as ChatRunRecordErrorCode) ? value as ChatRunRecordErrorCode : undefined;
}

function safeTaskStatus(value: unknown): ResearchTaskStatus {
  return TASK_STATUSES.has(value as ResearchTaskStatus) ? value as ResearchTaskStatus : "failed";
}

function safeRoute(value: unknown): WebSearchExecutionRoute | undefined {
  return SEARCH_ROUTES.has(value as WebSearchExecutionRoute) ? value as WebSearchExecutionRoute : undefined;
}

/** Provider/model engine identifiers are metadata, never arbitrary stored prose or credentials. */
function safeIdentifier(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized && normalized.length <= 160 && /^[A-Za-z0-9._:/-]+$/.test(normalized) ? normalized : undefined;
}
