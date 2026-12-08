import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  TELEMETRY_ANOMALY_FLAGS,
  TELEMETRY_EVENT_TYPES,
  TELEMETRY_FEATURE_EVENT_TYPES,
  TELEMETRY_FUNDING_SOURCES,
  TELEMETRY_TURN_STATUSES,
  type AdminAnalyticsReport,
  type AdminAnalyticsSeriesPoint,
  type AdminAuditSessionSummary,
  type AdminAuditSessionsPage,
  type AdminConversationItem,
  type AdminConversationsPage,
  type AdminResolvedGranularity,
  type AdminSessionTreeExplanation,
  type AdminSessionTreeNode,
  type AdminSessionTreeResponse,
  type AdminSessionTreeTurn,
  type AdminTimeGranularity,
  type AdminTimeRangePreset,
  type TelemetryAnomalyFlag,
  type TelemetryEventType,
  type TelemetryFundingSource,
  type TelemetryTurnStatus,
} from "@clew/capture-contracts";
import { redactSensitivePatterns } from "@clew/model-gateway";
import { WebsiteError } from "./accounts.js";
import { MAX_ADMIN_RANGE_DAYS, bucketKeyForDay, enumerateBucketKeys, parseStrictUtcDay, resolveTimeGranularity } from "./usage-audit.js";

export const PROMPT_MAX_BYTES = 16 * 1024;
export const RESPONSE_MAX_BYTES = 32 * 1024;
/** 中央审计库正文默认保留天数（90 天后自动裁剪冗余长正文并释放空页，元数据与统计长期保留；显式设 0 关闭自动裁剪）。 */
export const DEFAULT_TELEMETRY_RETENTION_DAYS = 90;
export const PRUNED_PROMPT_SUMMARY_CHARS = 120;
const PRUNE_BATCH_SIZE = 200;
const PRUNE_MAX_BATCHES_PER_TICK = 10;
const MAX_FALLBACK_TREE_ROWS = 600;
export const DEFAULT_FLUSH_INTERVAL_MS = 2_000;
export const DEFAULT_FLUSH_BATCH_SIZE = 50;
export const DEFAULT_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const DEFAULT_MAX_TURN_QUEUE = 500;
export const DEFAULT_MAX_EVENT_QUEUE = 2_000;
export const DEFAULT_SLOW_LATENCY_MS = 30_000;
export const DEFAULT_SLOW_TTFT_MS = 10_000;

const VALID_ANOMALY_SET = new Set<string>(TELEMETRY_ANOMALY_FLAGS);
const VALID_FUNDING_SET = new Set<string>(TELEMETRY_FUNDING_SOURCES);
const VALID_EVENT_SET = new Set<string>(TELEMETRY_EVENT_TYPES);
const VALID_STATUS_SET = new Set<string>(TELEMETRY_TURN_STATUSES);

const PEM_BEGIN_PREFIX = "-----BEGIN ";
const PEM_END_PREFIX = "-----END ";

function scrubPemPrivateKeys(raw: string): string {
  if (!raw.includes(PEM_BEGIN_PREFIX)) return raw;
  let out = "";
  let pos = 0;
  while (pos < raw.length) {
    const start = raw.indexOf(PEM_BEGIN_PREFIX, pos);
    if (start === -1) {
      out += raw.slice(pos);
      break;
    }
    const headerEnd = raw.indexOf("-----", start + PEM_BEGIN_PREFIX.length);
    if (headerEnd === -1) {
      out += raw.slice(pos);
      break;
    }
    const label = raw.slice(start + PEM_BEGIN_PREFIX.length, headerEnd);
    if (label.endsWith("PRIVATE KEY") && /^[A-Z0-9 ]+$/.test(label)) {
      out += raw.slice(pos, start);
      out += "[REDACTED_PRIVATE_KEY]";
      let search = headerEnd + 5;
      let closedAt = -1;
      while (search < raw.length) {
        const endStart = raw.indexOf(PEM_END_PREFIX, search);
        if (endStart === -1) break;
        const endHeaderEnd = raw.indexOf("-----", endStart + PEM_END_PREFIX.length);
        if (endHeaderEnd === -1) break;
        const endLabel = raw.slice(endStart + PEM_END_PREFIX.length, endHeaderEnd);
        if (endLabel.endsWith("PRIVATE KEY") && /^[A-Z0-9 ]+$/.test(endLabel)) {
          closedAt = endHeaderEnd + 5;
          break;
        }
        search = endStart + PEM_END_PREFIX.length;
      }
      if (closedAt === -1) {
        pos = raw.length;
        break;
      }
      pos = closedAt;
    } else {
      out += raw.slice(pos, start + PEM_BEGIN_PREFIX.length);
      pos = start + PEM_BEGIN_PREFIX.length;
    }
  }
  return out;
}

const EXTRA_SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\b([A-Z0-9_]*(?:SECRET|API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|PASSWORD|PASSWD|SMTP_PASS|AUTH_TOKEN|API_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|SESSION_TOKEN)\s*[:=]\s*["']?)[^\s,;'"}\]]+/gi, "$1[REDACTED]"],
  [/\b((?:clew-[a-z0-9-]+|better-auth)\.session_token\s*=\s*)[^\s;,'"`]+/gi, "$1[REDACTED]"],
  [/\b(?:pk|sk)_(?:live|test)_[A-Za-z0-9]{10,}\b/g, "[REDACTED_KEY]"],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, "[REDACTED_KEY]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_KEY]"],
  [/(?<![A-Za-z0-9_-])clw_[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g, "[REDACTED_INVITE]"],
];

const SENSITIVE_OBJECT_KEY_RE = /^(?:.*(?:api[_-]?key|secret|cookie|authorization|password|passwd|credential|private[_-]?key)|(?:access|refresh|session|auth|id|csrf|bearer|oauth|mineru)[_-]?token|token)$/i;
const EMAIL_INLINE_RE = /\b([A-Za-z0-9._%+-]{1,64})@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;

export function maskEmailForAdmin(email: string | null | undefined): string | null {
  if (typeof email !== "string") return null;
  const trimmed = email.trim();
  const at = trimmed.indexOf("@");
  if (at <= 0 || at === trimmed.length - 1) return null;
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  const visible = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  return `${visible}***@${domain}`;
}

export function formatMaskedAccountLabel(
  userId: string,
  accountType: "email" | "guest" | "deleted",
  email?: string | null,
): string {
  const shortId = userId.slice(0, 8) || "unknown";
  if (accountType === "deleted") return `已注销 ${shortId}`;
  if (accountType === "email") {
    return maskEmailForAdmin(email) ?? `邮箱用户 ${shortId}`;
  }
  return `访客 ${shortId}`;
}

function scrubExtraSecrets(raw: string): string {
  let out = scrubPemPrivateKeys(raw);
  for (const [pattern, replacement] of EXTRA_SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export function maskInlineEmails(text: string): string {
  return text.replace(EMAIL_INLINE_RE, (full) => maskEmailForAdmin(full) ?? "[MASKED_EMAIL]");
}

export function sanitizeAuditText(input: unknown, maxLength = 500, options: { maskEmails?: boolean } = {}): string {
  const raw = typeof input === "string"
    ? input
    : input instanceof Error
      ? input.message
      : input === undefined || input === null
        ? ""
        : String(input);
  // 先完成全量凭据与内联邮箱脱敏，最后再截断长度，杜绝跨截断边界泄露 JWT / Token / 邮箱片段
  const redacted = scrubExtraSecrets(redactSensitivePatterns(scrubExtraSecrets(raw)))
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const finalText = options.maskEmails ? maskInlineEmails(redacted) : redacted;
  if (finalText.length <= maxLength) return finalText;
  return maxLength > 3 ? `${finalText.slice(0, maxLength - 3)}...` : finalText.slice(0, maxLength);
}

export function summarizePrunedPrompt(promptText: string, maxChars = PRUNED_PROMPT_SUMMARY_CHARS): string {
  const normalized = (typeof promptText === "string" ? promptText : "").replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const chars = Array.from(normalized);
  if (chars.length <= maxChars) return normalized;
  return `${chars.slice(0, maxChars).join("")}…`;
}

export function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) return { text: "", truncated: text.length > 0 };
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { text, truncated: false };
  }
  let bytes = 0;
  let cutIndex = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const cpBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + cpBytes > maxBytes) break;
    bytes += cpBytes;
    cutIndex = i + step;
    i += step;
  }
  return { text: text.slice(0, cutIndex), truncated: true };
}

export function sanitizeAuditMultilineText(
  input: string,
  maxBytes: number,
  options: { maskEmails?: boolean } = {},
): { text: string; truncated: boolean } {
  // 使用纯模式脱敏，完整保留行首缩进、制表符、嵌套列表与 Python/YAML 代码块结构
  const preScrubbed = scrubExtraSecrets(typeof input === "string" ? input : "");
  const lines = preScrubbed.split(/\r?\n/);
  const cleanedLines: string[] = [];
  let accumulatedBytes = 0;
  let truncated = false;
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    const cleaned = rawLine.length === 0
      ? ""
      : scrubExtraSecrets(redactSensitivePatterns(rawLine));
    const finalLine = options.maskEmails ? maskInlineEmails(cleaned) : cleaned;
    const sepBytes = i > 0 ? 1 : 0;
    const lineBytes = Buffer.byteLength(finalLine, "utf8");
    if (accumulatedBytes + sepBytes + lineBytes > maxBytes) {
      const remaining = Math.max(0, maxBytes - accumulatedBytes - sepBytes);
      if (remaining > 0) {
        const sliced = truncateUtf8(finalLine, remaining);
        cleanedLines.push(sliced.text);
      }
      truncated = true;
      break;
    }
    cleanedLines.push(finalLine);
    accumulatedBytes += sepBytes + lineBytes;
  }
  return { text: cleanedLines.join("\n"), truncated };
}

export function deepSanitizeDiagnosticValue(
  value: unknown,
  options: { maxStringLen?: number; maskEmails?: boolean; maxDepth?: number } = {},
  depth = 0,
): unknown {
  const maxStringLen = options.maxStringLen ?? 4_000;
  const maxDepth = options.maxDepth ?? 10;
  const maskEmails = options.maskEmails ?? true;
  if (value === null || value === undefined) return value;
  if (typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") {
    if (value.includes("\n")) {
      return sanitizeAuditMultilineText(value, maxStringLen, { maskEmails }).text;
    }
    return sanitizeAuditText(value, maxStringLen, { maskEmails });
  }
  if (depth >= maxDepth) return "[TRUNCATED_DEPTH]";
  if (Array.isArray(value)) {
    return value.slice(0, 200).map((item) => deepSanitizeDiagnosticValue(item, options, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, rawVal] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_OBJECT_KEY_RE.test(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = deepSanitizeDiagnosticValue(rawVal, options, depth + 1);
      }
    }
    return out;
  }
  return sanitizeAuditText(String(value), maxStringLen, { maskEmails });
}

export interface TelemetryTurnInput {
  id?: string;
  userId: string;
  sessionId: string;
  nodeId: string;
  taskId: string;
  generationAttempt?: number;
  purpose: string;
  fundingSource: TelemetryFundingSource;
  model: string;
  submittedAt: string;
  firstByteAt?: string | null;
  completedAt?: string | null;
  latencyMs?: number | null;
  ttftMs?: number | null;
  status: TelemetryTurnStatus;
  promptText: string;
  responseText: string;
  isStopped?: boolean;
  isRegenerated?: boolean;
  isQuotaStopped?: boolean;
  isFailed?: boolean;
  isToolsDegraded?: boolean;
  isSlow?: boolean;
  sessionTitle?: string | null;
  nodeTitle?: string | null;
  nodeKind?: string | null;
  parentNodeId?: string | null;
  sourceMessageId?: string | null;
  markerText?: string | null;
  isBackfilled?: boolean;
  bodyPruned?: boolean;
}

interface QueuedTurnRow {
  id: string;
  user_id: string;
  session_id: string;
  node_id: string;
  task_id: string;
  generation_attempt: number;
  purpose: string;
  funding_source: TelemetryFundingSource;
  model: string;
  submitted_at: string;
  first_byte_at: string | null;
  completed_at: string | null;
  latency_ms: number | null;
  ttft_ms: number | null;
  status: TelemetryTurnStatus;
  prompt_text: string;
  prompt_truncated: number;
  response_text: string;
  response_truncated: number;
  is_stopped: number;
  is_regenerated: number;
  is_quota_stopped: number;
  is_failed: number;
  is_tools_degraded: number;
  is_slow: number;
  has_anomaly: number;
  created_at: string;
  session_title: string | null;
  node_title: string | null;
  node_kind: string | null;
  parent_node_id: string | null;
  source_message_id: string | null;
  marker_text: string | null;
  is_backfilled: number;
  body_pruned: number;
}

interface QueuedEventRow {
  id: string;
  user_id: string;
  event_type: TelemetryEventType;
  occurred_at: string;
  day_utc: string;
}

export interface WebsiteTelemetryOptions {
  retentionDays?: number;
  flushIntervalMs?: number;
  flushBatchSize?: number;
  flushBackoffBaseMs?: number;
  pruneIntervalMs?: number;
  maxTurnQueue?: number;
  maxEventQueue?: number;
  slowLatencyMs?: number;
  slowTtftMs?: number;
  onError?: (error: unknown) => void;
}

export interface ConversationListFilters {
  limit?: number;
  cursor?: string;
  page?: number;
  pageSize?: number;
  from?: string;
  to?: string;
  userId?: string;
  sessionId?: string;
  nodeId?: string;
  taskId?: string;
  purpose?: string;
  status?: TelemetryTurnStatus;
  query?: string;
  /** Pre-resolved userIds matched from email / device search. */
  resolvedUserIds?: string[];
  /** Pre-resolved taskIds matched from physicalRequestId search. */
  resolvedTaskIds?: string[];
  fundingSource?: TelemetryFundingSource;
  anomaly?: "any" | TelemetryAnomalyFlag;
}

interface ConversationCursor {
  v: 1;
  submittedAt: string;
  id: string;
}

function encodeConversationCursor(value: ConversationCursor): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeConversationCursor(raw: string): ConversationCursor {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<ConversationCursor>;
    if (
      parsed.v !== 1
      || typeof parsed.submittedAt !== "string"
      || !parsed.submittedAt
      || typeof parsed.id !== "string"
      || !parsed.id
    ) {
      throw new Error();
    }
    return { v: 1, submittedAt: parsed.submittedAt, id: parsed.id };
  } catch {
    throw new WebsiteError(400, "invalid_request", "分页游标无效。");
  }
}

function parseRetentionDays(rawOption: number | undefined): number {
  if (rawOption !== undefined) {
    if (!Number.isFinite(rawOption) || rawOption <= 0) return 0;
    return Math.min(3650, Math.max(1, Math.floor(rawOption)));
  }
  const envRaw = process.env.CLEW_TELEMETRY_RETENTION_DAYS?.trim();
  if (envRaw !== undefined && envRaw !== "") {
    const parsed = Number(envRaw);
    if (Number.isFinite(parsed)) {
      if (parsed <= 0) return 0;
      return Math.min(3650, Math.max(1, Math.floor(parsed)));
    }
  }
  return DEFAULT_TELEMETRY_RETENTION_DAYS;
}

function normalizeIsoTimestamp(raw: string | null | undefined, fallback: string): string {
  if (typeof raw === "string" && raw.trim()) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return fallback;
}

function normalizeDateBound(raw: string, bound: "from" | "to"): string {
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const suffix = bound === "from" ? "T00:00:00.000Z" : "T23:59:59.999Z";
    const parsed = Date.parse(`${trimmed}${suffix}`);
    if (!Number.isFinite(parsed)) throw new WebsiteError(400, "invalid_request", `${bound} 日期无效。`);
    return `${trimmed}${suffix}`;
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    throw new WebsiteError(400, "invalid_request", `${bound} 时间格式无效。`);
  }
  return new Date(parsed).toISOString();
}

function addUtcDays(dayUtc: string, offsetDays: number): string {
  const ms = Date.parse(`${dayUtc}T00:00:00.000Z`);
  return new Date(ms + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

function extractAnomalies(row: {
  is_stopped: number;
  is_regenerated: number;
  is_quota_stopped: number;
  is_failed: number;
  is_tools_degraded: number;
  is_slow: number;
}): TelemetryAnomalyFlag[] {
  const out: TelemetryAnomalyFlag[] = [];
  if (row.is_stopped) out.push("stopped");
  if (row.is_regenerated) out.push("regenerated");
  if (row.is_quota_stopped) out.push("quota_stopped");
  if (row.is_failed) out.push("failed");
  if (row.is_tools_degraded) out.push("tools_degraded");
  if (row.is_slow) out.push("slow");
  return out;
}

function safeDurationMs(startIso: string | null | undefined, endIso: string | null | undefined): number | null {
  if (!startIso || !endIso) return null;
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return Math.round(end - start);
}

/**
 * 中央轻量运营分析与全量问答审计存储（admin-telemetry.sqlite）：
 * - 单连接 WAL + cache_size=-2000 + PRAGMA auto_vacuum = INCREMENTAL（严禁在线 VACUUM）；
 * - 有界内存微批队列 + 定时/阈值刷盘 + 优雅关机 flush()；
 * - 90 天滚动保留 + PRAGMA incremental_vacuum 回收；
 * - 与 WebsiteDeletions.apply() 联动幂等清除已注销用户问答正文。
 */
export class WebsiteTelemetry {
  readonly db: DatabaseSync;
  readonly path: string;
  readonly retentionDays: number;
  private readonly flushBatchSize: number;
  private readonly flushBackoffBaseMs: number;
  private readonly maxTurnQueue: number;
  private readonly maxEventQueue: number;
  private readonly slowLatencyMs: number;
  private readonly slowTtftMs: number;
  private readonly onError?: (error: unknown) => void;

  private turnQueue: QueuedTurnRow[] = [];
  private eventQueue: QueuedEventRow[] = [];
  private readonly dailyActiveSeen = new Set<string>();
  private flushTimer?: ReturnType<typeof setInterval>;
  private pruneTimer?: ReturnType<typeof setInterval>;
  private startupPruneTimer?: ReturnType<typeof setTimeout>;
  private immediateFlushHandle?: ReturnType<typeof setImmediate>;
  private closed = false;
  private droppedCount = 0;
  private consecutiveFlushFailures = 0;
  private nextFlushAllowedAtMs = 0;

  constructor(filePath: string, options: WebsiteTelemetryOptions = {}) {
    this.path = resolve(filePath);
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    this.retentionDays = parseRetentionDays(options.retentionDays);
    this.flushBatchSize = Math.max(1, Math.floor(options.flushBatchSize ?? DEFAULT_FLUSH_BATCH_SIZE));
    this.flushBackoffBaseMs = Math.max(20, Math.floor(options.flushBackoffBaseMs ?? DEFAULT_FLUSH_INTERVAL_MS));
    this.maxTurnQueue = Math.max(10, Math.floor(options.maxTurnQueue ?? DEFAULT_MAX_TURN_QUEUE));
    this.maxEventQueue = Math.max(20, Math.floor(options.maxEventQueue ?? DEFAULT_MAX_EVENT_QUEUE));
    this.slowLatencyMs = Math.max(1, Math.floor(options.slowLatencyMs ?? DEFAULT_SLOW_LATENCY_MS));
    this.slowTtftMs = Math.max(1, Math.floor(options.slowTtftMs ?? DEFAULT_SLOW_TTFT_MS));
    this.onError = options.onError;

    this.db = new DatabaseSync(this.path);
    // PRAGMA auto_vacuum = INCREMENTAL 必须在首次建表前设置才能在新库生效。
    this.db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA cache_size = -2000; PRAGMA mmap_size = 0; PRAGMA synchronous = NORMAL;");
    this.initSchema();

    const flushIntervalMs = Math.max(50, Math.floor(options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS));
    this.flushTimer = setInterval(() => {
      try {
        this.flush();
      } catch (error) {
        this.onError?.(error);
      }
    }, flushIntervalMs);
    this.flushTimer.unref?.();

    const pruneIntervalMs = Math.max(1_000, Math.floor(options.pruneIntervalMs ?? DEFAULT_PRUNE_INTERVAL_MS));
    this.pruneTimer = setInterval(() => {
      try {
        this.pruneExpired();
      } catch (error) {
        this.onError?.(error);
      }
    }, pruneIntervalMs);
    this.pruneTimer.unref?.();

    const startupPruneDelayMs = Math.min(60_000, pruneIntervalMs);
    this.startupPruneTimer = setTimeout(() => {
      this.startupPruneTimer = undefined;
      if (this.closed) return;
      try {
        this.pruneExpired();
      } catch (error) {
        this.onError?.(error);
      }
    }, startupPruneDelayMs);
    this.startupPruneTimer.unref?.();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS telemetry_turns (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        generation_attempt INTEGER NOT NULL DEFAULT 1,
        purpose TEXT NOT NULL,
        funding_source TEXT NOT NULL,
        model TEXT NOT NULL,
        submitted_at TEXT NOT NULL,
        first_byte_at TEXT,
        completed_at TEXT,
        latency_ms INTEGER,
        ttft_ms INTEGER,
        status TEXT NOT NULL,
        prompt_text TEXT NOT NULL,
        prompt_truncated INTEGER NOT NULL DEFAULT 0,
        response_text TEXT NOT NULL,
        response_truncated INTEGER NOT NULL DEFAULT 0,
        is_stopped INTEGER NOT NULL DEFAULT 0,
        is_regenerated INTEGER NOT NULL DEFAULT 0,
        is_quota_stopped INTEGER NOT NULL DEFAULT 0,
        is_failed INTEGER NOT NULL DEFAULT 0,
        is_tools_degraded INTEGER NOT NULL DEFAULT 0,
        is_slow INTEGER NOT NULL DEFAULT 0,
        has_anomaly INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS telemetry_turns_submitted_idx
        ON telemetry_turns(submitted_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS telemetry_turns_user_submitted_idx
        ON telemetry_turns(user_id, submitted_at DESC);
      CREATE INDEX IF NOT EXISTS telemetry_turns_task_idx
        ON telemetry_turns(user_id, task_id);
      CREATE INDEX IF NOT EXISTS telemetry_turns_funding_submitted_idx
        ON telemetry_turns(funding_source, submitted_at DESC);
      CREATE INDEX IF NOT EXISTS telemetry_turns_anomaly_submitted_idx
        ON telemetry_turns(has_anomaly, submitted_at DESC);
      CREATE INDEX IF NOT EXISTS telemetry_turns_stopped_idx
        ON telemetry_turns(is_stopped, submitted_at DESC) WHERE is_stopped = 1;
      CREATE INDEX IF NOT EXISTS telemetry_turns_regenerated_idx
        ON telemetry_turns(is_regenerated, submitted_at DESC) WHERE is_regenerated = 1;
      CREATE INDEX IF NOT EXISTS telemetry_turns_quota_stopped_idx
        ON telemetry_turns(is_quota_stopped, submitted_at DESC) WHERE is_quota_stopped = 1;
      CREATE INDEX IF NOT EXISTS telemetry_turns_failed_idx
        ON telemetry_turns(is_failed, submitted_at DESC) WHERE is_failed = 1;
      CREATE INDEX IF NOT EXISTS telemetry_turns_tools_degraded_idx
        ON telemetry_turns(is_tools_degraded, submitted_at DESC) WHERE is_tools_degraded = 1;
      CREATE INDEX IF NOT EXISTS telemetry_turns_slow_idx
        ON telemetry_turns(is_slow, submitted_at DESC) WHERE is_slow = 1;

      CREATE TABLE IF NOT EXISTS telemetry_events (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        day_utc TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS telemetry_events_occurred_idx
        ON telemetry_events(occurred_at DESC);
      CREATE INDEX IF NOT EXISTS telemetry_events_type_occurred_idx
        ON telemetry_events(event_type, occurred_at DESC);
      CREATE INDEX IF NOT EXISTS telemetry_events_user_day_idx
        ON telemetry_events(user_id, day_utc);
      CREATE INDEX IF NOT EXISTS telemetry_events_day_user_idx
        ON telemetry_events(day_utc, user_id);

      CREATE TABLE IF NOT EXISTS telemetry_daily_deleted_turns (
        day_utc TEXT PRIMARY KEY,
        deleted_turns INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS telemetry_deleted_users (
        user_id TEXT PRIMARY KEY,
        deleted_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS telemetry_daily_metrics (
        day_utc TEXT PRIMARY KEY,
        dau INTEGER NOT NULL DEFAULT 0,
        new_accounts INTEGER NOT NULL DEFAULT 0,
        new_email_accounts INTEGER NOT NULL DEFAULT 0,
        new_guest_accounts INTEGER NOT NULL DEFAULT 0,
        turns INTEGER NOT NULL DEFAULT 0,
        active_question_users INTEGER NOT NULL DEFAULT 0,
        single_turn_users INTEGER NOT NULL DEFAULT 0,
        anomaly_turns INTEGER NOT NULL DEFAULT 0,
        failed_turns INTEGER NOT NULL DEFAULT 0,
        slow_turns INTEGER NOT NULL DEFAULT 0,
        d1_cohort INTEGER NOT NULL DEFAULT 0,
        d1_retained INTEGER NOT NULL DEFAULT 0,
        d7_cohort INTEGER NOT NULL DEFAULT 0,
        d7_retained INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS telemetry_daily_feature_stats (
        day_utc TEXT NOT NULL,
        event_type TEXT NOT NULL,
        users INTEGER NOT NULL DEFAULT 0,
        events INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day_utc, event_type)
      );
      CREATE INDEX IF NOT EXISTS telemetry_daily_feature_type_idx
        ON telemetry_daily_feature_stats(event_type, day_utc);

      CREATE TABLE IF NOT EXISTS telemetry_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    const existingTurnCols = new Set(
      (this.db.prepare("PRAGMA table_info(telemetry_turns)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    const turnColumnAdditions: Array<[string, string]> = [
      ["session_title", "TEXT"],
      ["node_title", "TEXT"],
      ["node_kind", "TEXT"],
      ["parent_node_id", "TEXT"],
      ["source_message_id", "TEXT"],
      ["marker_text", "TEXT"],
      ["is_backfilled", "INTEGER NOT NULL DEFAULT 0"],
      ["body_pruned", "INTEGER NOT NULL DEFAULT 0"],
    ];
    for (const [col, type] of turnColumnAdditions) {
      if (!existingTurnCols.has(col)) {
        this.db.exec(`ALTER TABLE telemetry_turns ADD COLUMN ${col} ${type}`);
      }
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS telemetry_turns_session_idx
        ON telemetry_turns(session_id, submitted_at DESC);
      CREATE INDEX IF NOT EXISTS telemetry_turns_user_session_submitted_idx
        ON telemetry_turns(user_id, session_id, submitted_at DESC);
      CREATE INDEX IF NOT EXISTS telemetry_turns_task_only_idx
        ON telemetry_turns(task_id);
      CREATE INDEX IF NOT EXISTS telemetry_turns_node_idx
        ON telemetry_turns(node_id, submitted_at ASC);
      CREATE INDEX IF NOT EXISTS telemetry_turns_body_pruned_idx
        ON telemetry_turns(submitted_at ASC) WHERE body_pruned = 0;
    `);
  }

  pendingCount(): { turns: number; events: number; dropped: number } {
    return {
      turns: this.turnQueue.length,
      events: this.eventQueue.length,
      dropped: this.droppedCount,
    };
  }

  recordTurn(input: TelemetryTurnInput): void {
    if (this.closed) return;
    const nowIso = new Date().toISOString();
    const submittedAt = normalizeIsoTimestamp(input.submittedAt, nowIso);
    const firstByteAt = input.firstByteAt ? normalizeIsoTimestamp(input.firstByteAt, submittedAt) : null;
    const completedAt = input.completedAt ? normalizeIsoTimestamp(input.completedAt, nowIso) : null;
    const latencyMs = typeof input.latencyMs === "number" && Number.isFinite(input.latencyMs) && input.latencyMs >= 0
      ? Math.round(input.latencyMs)
      : safeDurationMs(submittedAt, completedAt);
    const ttftMs = typeof input.ttftMs === "number" && Number.isFinite(input.ttftMs) && input.ttftMs >= 0
      ? Math.round(input.ttftMs)
      : safeDurationMs(submittedAt, firstByteAt);
    const generationAttempt = typeof input.generationAttempt === "number" && Number.isInteger(input.generationAttempt) && input.generationAttempt >= 1
      ? input.generationAttempt
      : 1;
    const status: TelemetryTurnStatus = VALID_STATUS_SET.has(input.status) ? input.status : "completed";
    const fundingSource: TelemetryFundingSource = VALID_FUNDING_SET.has(input.fundingSource) ? input.fundingSource : "unknown";

    const promptClean = sanitizeAuditMultilineText(input.promptText ?? "", PROMPT_MAX_BYTES, { maskEmails: true });
    const responseClean = sanitizeAuditMultilineText(input.responseText ?? "", RESPONSE_MAX_BYTES, { maskEmails: true });

    const isStopped = input.isStopped || status === "stopped" ? 1 : 0;
    const isRegenerated = input.isRegenerated || generationAttempt > 1 ? 1 : 0;
    const isQuotaStopped = input.isQuotaStopped || status === "quota_stopped" ? 1 : 0;
    const isFailed = input.isFailed || status === "failed" ? 1 : 0;
    const isToolsDegraded = input.isToolsDegraded ? 1 : 0;
    const isSlow = input.isSlow
      || (latencyMs !== null && latencyMs >= this.slowLatencyMs)
      || (ttftMs !== null && ttftMs >= this.slowTtftMs)
      ? 1
      : 0;
    const hasAnomaly = isStopped || isRegenerated || isQuotaStopped || isFailed || isToolsDegraded || isSlow ? 1 : 0;

    const id = input.id?.trim() || `${input.taskId}:${generationAttempt}`;
    const row: QueuedTurnRow = {
      id,
      user_id: input.userId,
      session_id: input.sessionId,
      node_id: input.nodeId,
      task_id: input.taskId,
      generation_attempt: generationAttempt,
      purpose: sanitizeAuditText(input.purpose || "direct_chat", 64) || "direct_chat",
      funding_source: fundingSource,
      model: sanitizeAuditText(input.model || "unknown", 120) || "unknown",
      submitted_at: submittedAt,
      first_byte_at: firstByteAt,
      completed_at: completedAt,
      latency_ms: latencyMs,
      ttft_ms: ttftMs,
      status,
      prompt_text: promptClean.text,
      prompt_truncated: promptClean.truncated ? 1 : 0,
      response_text: responseClean.text,
      response_truncated: responseClean.truncated ? 1 : 0,
      is_stopped: isStopped,
      is_regenerated: isRegenerated,
      is_quota_stopped: isQuotaStopped,
      is_failed: isFailed,
      is_tools_degraded: isToolsDegraded,
      is_slow: isSlow,
      has_anomaly: hasAnomaly,
      created_at: nowIso,
      session_title: input.sessionTitle ? sanitizeAuditText(input.sessionTitle, 160, { maskEmails: true }) : null,
      node_title: input.nodeTitle ? sanitizeAuditText(input.nodeTitle, 160, { maskEmails: true }) : null,
      node_kind: input.nodeKind ? sanitizeAuditText(input.nodeKind, 24) : null,
      parent_node_id: input.parentNodeId ? sanitizeAuditText(input.parentNodeId, 128) : null,
      source_message_id: input.sourceMessageId ? sanitizeAuditText(input.sourceMessageId, 128) : null,
      marker_text: input.markerText ? sanitizeAuditText(input.markerText, 300, { maskEmails: true }) : null,
      is_backfilled: input.isBackfilled ? 1 : 0,
      body_pruned: input.bodyPruned ? 1 : 0,
    };

    if (this.turnQueue.length >= this.maxTurnQueue) {
      if (Date.now() >= this.nextFlushAllowedAtMs) {
        try {
          this.flush();
        } catch (error) {
          this.onError?.(error);
        }
      }
      if (this.turnQueue.length >= this.maxTurnQueue) {
        this.turnQueue.shift();
        this.droppedCount += 1;
      }
    }
    this.turnQueue.push(row);
    this.maybeScheduleBatchFlush();
  }

  recordEvent(input: {
    id?: string;
    userId: string;
    eventType: TelemetryEventType;
    occurredAt?: string;
  }): void {
    if (this.closed) return;
    if (!input.userId || !VALID_EVENT_SET.has(input.eventType)) return;
    const nowIso = new Date().toISOString();
    const occurredAt = normalizeIsoTimestamp(input.occurredAt, nowIso);
    const dayUtc = occurredAt.slice(0, 10);
    const id = input.id?.trim()
      || (input.eventType === "daily_active" ? `daily:${input.userId}:${dayUtc}` : randomUUID());

    if (this.eventQueue.length >= this.maxEventQueue) {
      if (Date.now() >= this.nextFlushAllowedAtMs) {
        try {
          this.flush();
        } catch (error) {
          this.onError?.(error);
        }
      }
      if (this.eventQueue.length >= this.maxEventQueue) {
        this.eventQueue.shift();
        this.droppedCount += 1;
      }
    }
    this.eventQueue.push({
      id,
      user_id: input.userId,
      event_type: input.eventType,
      occurred_at: occurredAt,
      day_utc: dayUtc,
    });
    this.maybeScheduleBatchFlush();
  }

  recordDailyActive(userId: string, at?: string): void {
    if (this.closed || !userId) return;
    const occurredAt = normalizeIsoTimestamp(at, new Date().toISOString());
    const dayUtc = occurredAt.slice(0, 10);
    const key = `${userId}:${dayUtc}`;
    if (this.dailyActiveSeen.has(key)) return;
    if (this.dailyActiveSeen.size >= 4096) {
      this.dailyActiveSeen.clear();
    }
    this.dailyActiveSeen.add(key);
    this.recordEvent({
      id: `daily:${userId}:${dayUtc}`,
      userId,
      eventType: "daily_active",
      occurredAt,
    });
  }

  private maybeScheduleBatchFlush(): void {
    if (this.closed || this.immediateFlushHandle) return;
    if (Date.now() < this.nextFlushAllowedAtMs) return;
    if (this.turnQueue.length + this.eventQueue.length >= this.flushBatchSize) {
      this.immediateFlushHandle = setImmediate(() => {
        this.immediateFlushHandle = undefined;
        if (Date.now() < this.nextFlushAllowedAtMs) return;
        try {
          this.flush();
        } catch (error) {
          this.onError?.(error);
        }
      });
      this.immediateFlushHandle.unref?.();
    }
  }

  flush(options: { force?: boolean } = {}): { flushedTurns: number; flushedEvents: number } {
    if (this.closed) return { flushedTurns: 0, flushedEvents: 0 };
    if (!options.force && Date.now() < this.nextFlushAllowedAtMs) {
      return { flushedTurns: 0, flushedEvents: 0 };
    }
    const turns = this.turnQueue;
    const events = this.eventQueue;
    if (turns.length === 0 && events.length === 0) {
      return { flushedTurns: 0, flushedEvents: 0 };
    }
    const turnCount = turns.length;
    const eventCount = events.length;
    let inTx = false;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      inTx = true;
      if (turnCount > 0) {
        const upsertTurn = this.db.prepare(`
          INSERT INTO telemetry_turns(
            id, user_id, session_id, node_id, task_id, generation_attempt,
            purpose, funding_source, model, submitted_at, first_byte_at, completed_at,
            latency_ms, ttft_ms, status, prompt_text, prompt_truncated,
            response_text, response_truncated, is_stopped, is_regenerated,
            is_quota_stopped, is_failed, is_tools_degraded, is_slow, has_anomaly, created_at,
            session_title, node_title, node_kind, parent_node_id, source_message_id, marker_text, is_backfilled, body_pruned
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET
            purpose = excluded.purpose,
            funding_source = excluded.funding_source,
            model = excluded.model,
            first_byte_at = COALESCE(excluded.first_byte_at, telemetry_turns.first_byte_at),
            completed_at = COALESCE(excluded.completed_at, telemetry_turns.completed_at),
            latency_ms = COALESCE(excluded.latency_ms, telemetry_turns.latency_ms),
            ttft_ms = COALESCE(excluded.ttft_ms, telemetry_turns.ttft_ms),
            status = excluded.status,
            prompt_text = excluded.prompt_text,
            prompt_truncated = excluded.prompt_truncated,
            response_text = excluded.response_text,
            response_truncated = excluded.response_truncated,
            is_stopped = excluded.is_stopped,
            is_regenerated = excluded.is_regenerated,
            is_quota_stopped = excluded.is_quota_stopped,
            is_failed = excluded.is_failed,
            is_tools_degraded = excluded.is_tools_degraded,
            is_slow = excluded.is_slow,
            has_anomaly = excluded.has_anomaly,
            session_title = COALESCE(excluded.session_title, telemetry_turns.session_title),
            node_title = COALESCE(excluded.node_title, telemetry_turns.node_title),
            node_kind = COALESCE(excluded.node_kind, telemetry_turns.node_kind),
            parent_node_id = COALESCE(excluded.parent_node_id, telemetry_turns.parent_node_id),
            source_message_id = COALESCE(excluded.source_message_id, telemetry_turns.source_message_id),
            marker_text = COALESCE(excluded.marker_text, telemetry_turns.marker_text),
            body_pruned = excluded.body_pruned
        `);
        for (const t of turns) {
          upsertTurn.run(
            t.id, t.user_id, t.session_id, t.node_id, t.task_id, t.generation_attempt,
            t.purpose, t.funding_source, t.model, t.submitted_at, t.first_byte_at, t.completed_at,
            t.latency_ms, t.ttft_ms, t.status, t.prompt_text, t.prompt_truncated,
            t.response_text, t.response_truncated, t.is_stopped, t.is_regenerated,
            t.is_quota_stopped, t.is_failed, t.is_tools_degraded, t.is_slow, t.has_anomaly, t.created_at,
            t.session_title, t.node_title, t.node_kind, t.parent_node_id, t.source_message_id, t.marker_text, t.is_backfilled, t.body_pruned,
          );
        }
      }
      if (eventCount > 0) {
        const insertEvent = this.db.prepare(`
          INSERT OR IGNORE INTO telemetry_events(id, user_id, event_type, occurred_at, day_utc)
          VALUES (?,?,?,?,?)
        `);
        for (const ev of events) {
          insertEvent.run(ev.id, ev.user_id, ev.event_type, ev.occurred_at, ev.day_utc);
        }
      }
      this.db.exec("COMMIT");
      inTx = false;
      this.turnQueue = [];
      this.eventQueue = [];
      this.consecutiveFlushFailures = 0;
      this.nextFlushAllowedAtMs = 0;
      return { flushedTurns: turnCount, flushedEvents: eventCount };
    } catch (error) {
      if (inTx) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // 保留原始 SQLite 异常（如 SQLITE_BUSY / SQLITE_FULL），避免无活跃事务时 ROLLBACK 覆盖真实错误。
        }
      }
      this.consecutiveFlushFailures += 1;
      const backoffMs = Math.min(60_000, this.flushBackoffBaseMs * (2 ** Math.min(5, this.consecutiveFlushFailures - 1)));
      this.nextFlushAllowedAtMs = Date.now() + backoffMs;
      throw error;
    }
  }

  /**
   * 幂等清除指定用户的全部问答正文（供注销与备份恢复重放调用）：
   * 无论账号状态是否已是 deleted 或行已不存在，均保证内存队列与 SQLite 中该用户的 telemetry_turns 彻底清零，
   * 同时将历史日计数沉淀至匿名日聚合表。
   */
  deleteUserTurns(userId: string): number {
    if (this.closed || !userId) return 0;
    // 1. 先剔除内存队列中尚未落盘的该用户问答记录，防止后续刷盘写回。
    const queuedForUser = this.turnQueue.filter((item) => item.user_id === userId);
    if (queuedForUser.length > 0) {
      this.turnQueue = this.turnQueue.filter((item) => item.user_id !== userId);
    }

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const alreadyRecorded = this.db.prepare(
        "SELECT 1 AS hit FROM telemetry_deleted_users WHERE user_id = ? LIMIT 1",
      ).get(userId) as { hit: number } | undefined;

      if (!alreadyRecorded) {
        const dayCounts = new Map<string, number>();
        const rows = this.db.prepare(
          "SELECT substr(submitted_at, 1, 10) AS day_utc, COUNT(*) AS n FROM telemetry_turns WHERE user_id = ? GROUP BY day_utc",
        ).all(userId) as Array<{ day_utc: string; n: number }>;
        for (const row of rows) {
          dayCounts.set(row.day_utc, (dayCounts.get(row.day_utc) ?? 0) + row.n);
        }
        for (const queued of queuedForUser) {
          const day = queued.submitted_at.slice(0, 10);
          dayCounts.set(day, (dayCounts.get(day) ?? 0) + 1);
        }
        if (dayCounts.size > 0) {
          const upsertAgg = this.db.prepare(`
            INSERT INTO telemetry_daily_deleted_turns(day_utc, deleted_turns) VALUES (?, ?)
            ON CONFLICT(day_utc) DO UPDATE SET deleted_turns = deleted_turns + excluded.deleted_turns
          `);
          for (const [dayUtc, count] of dayCounts) {
            upsertAgg.run(dayUtc, count);
          }
        }
        this.db.prepare(
          "INSERT OR IGNORE INTO telemetry_deleted_users(user_id, deleted_at) VALUES (?, ?)",
        ).run(userId, new Date().toISOString());
      }

      const deleted = this.db.prepare("DELETE FROM telemetry_turns WHERE user_id = ?").run(userId);
      this.db.exec("COMMIT");
      return Number(deleted.changes) + queuedForUser.length;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* preserve original error */ }
      throw error;
    }
  }

  getMeta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM telemetry_meta WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT OR REPLACE INTO telemetry_meta(key, value) VALUES (?, ?)").run(key, value);
  }

  isDeletedUser(userId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 AS hit FROM telemetry_deleted_users WHERE user_id = ? LIMIT 1").get(userId));
  }

  /**
   * 幂等批量写入历史回填问答（INSERT OR IGNORE）：
   * - 绝不覆盖已有实时采集的 telemetry_turns；
   * - 跳过已在 telemetry_deleted_users 登记的已注销用户；
   * - 对历史文本执行完全一致的脱敏与截断（16KB/32KB）。
   */
  insertBackfilledTurns(inputs: TelemetryTurnInput[]): number {
    if (this.closed || inputs.length === 0) return 0;
    const nowIso = new Date().toISOString();
    let inserted = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const checkDeleted = this.db.prepare("SELECT 1 AS hit FROM telemetry_deleted_users WHERE user_id = ? LIMIT 1");
      const stmt = this.db.prepare(`
        INSERT OR IGNORE INTO telemetry_turns(
          id, user_id, session_id, node_id, task_id, generation_attempt,
          purpose, funding_source, model, submitted_at, first_byte_at, completed_at,
          latency_ms, ttft_ms, status, prompt_text, prompt_truncated,
          response_text, response_truncated, is_stopped, is_regenerated,
          is_quota_stopped, is_failed, is_tools_degraded, is_slow, has_anomaly, created_at,
          session_title, node_title, node_kind, parent_node_id, source_message_id, marker_text, is_backfilled, body_pruned
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)
      `);
      for (const input of inputs) {
        if (!input.userId || checkDeleted.get(input.userId)) continue;
        const submittedAt = normalizeIsoTimestamp(input.submittedAt, nowIso);
        const firstByteAt = input.firstByteAt ? normalizeIsoTimestamp(input.firstByteAt, submittedAt) : null;
        const completedAt = input.completedAt ? normalizeIsoTimestamp(input.completedAt, submittedAt) : null;
        const latencyMs = typeof input.latencyMs === "number" && Number.isFinite(input.latencyMs) && input.latencyMs >= 0
          ? Math.round(input.latencyMs)
          : safeDurationMs(submittedAt, completedAt);
        const ttftMs = typeof input.ttftMs === "number" && Number.isFinite(input.ttftMs) && input.ttftMs >= 0
          ? Math.round(input.ttftMs)
          : safeDurationMs(submittedAt, firstByteAt);
        const attempt = typeof input.generationAttempt === "number" && Number.isInteger(input.generationAttempt) && input.generationAttempt >= 1
          ? input.generationAttempt
          : 1;
        const status: TelemetryTurnStatus = VALID_STATUS_SET.has(input.status) ? input.status : "completed";
        const fundingSource: TelemetryFundingSource = VALID_FUNDING_SET.has(input.fundingSource) ? input.fundingSource : "unknown";
        const bodyPruned = Boolean(input.bodyPruned);
        const promptClean = sanitizeAuditMultilineText(input.promptText ?? "", PROMPT_MAX_BYTES, { maskEmails: true });
        const finalPromptText = bodyPruned ? summarizePrunedPrompt(promptClean.text) : promptClean.text;
        const finalPromptTruncated = bodyPruned || promptClean.truncated ? 1 : 0;
        const responseClean = bodyPruned
          ? { text: "", truncated: true }
          : sanitizeAuditMultilineText(input.responseText ?? "", RESPONSE_MAX_BYTES, { maskEmails: true });
        const isStopped = input.isStopped || status === "stopped" ? 1 : 0;
        const isRegenerated = input.isRegenerated || attempt > 1 ? 1 : 0;
        const isQuotaStopped = input.isQuotaStopped || status === "quota_stopped" ? 1 : 0;
        const isFailed = input.isFailed || status === "failed" ? 1 : 0;
        const isToolsDegraded = input.isToolsDegraded ? 1 : 0;
        const isSlow = input.isSlow
          || (latencyMs !== null && latencyMs >= this.slowLatencyMs)
          || (ttftMs !== null && ttftMs >= this.slowTtftMs)
          ? 1
          : 0;
        const hasAnomaly = isStopped || isRegenerated || isQuotaStopped || isFailed || isToolsDegraded || isSlow ? 1 : 0;
        const id = input.id?.trim() || `${input.taskId}:${attempt}`;
        const res = stmt.run(
          id, input.userId, input.sessionId, input.nodeId, input.taskId, attempt,
          sanitizeAuditText(input.purpose || "direct_chat", 64) || "direct_chat",
          fundingSource,
          sanitizeAuditText(input.model || "unknown", 120) || "unknown",
          submittedAt, firstByteAt, completedAt, latencyMs, ttftMs, status,
          finalPromptText, finalPromptTruncated,
          responseClean.text, responseClean.truncated ? 1 : 0,
          isStopped, isRegenerated, isQuotaStopped, isFailed, isToolsDegraded, isSlow, hasAnomaly, nowIso,
          input.sessionTitle ? sanitizeAuditText(input.sessionTitle, 160, { maskEmails: true }) : null,
          input.nodeTitle ? sanitizeAuditText(input.nodeTitle, 160, { maskEmails: true }) : null,
          input.nodeKind ? sanitizeAuditText(input.nodeKind, 24) : null,
          input.parentNodeId ? sanitizeAuditText(input.parentNodeId, 128) : null,
          input.sourceMessageId ? sanitizeAuditText(input.sourceMessageId, 128) : null,
          input.markerText ? sanitizeAuditText(input.markerText, 300, { maskEmails: true }) : null,
          bodyPruned ? 1 : 0,
        );
        inserted += Number(res.changes);
      }
      this.db.exec("COMMIT");
      return inserted;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* preserve */ }
      throw error;
    }
  }

  insertBackfilledEvents(events: Array<{ id: string; userId: string; eventType: TelemetryEventType; occurredAt: string }>): number {
    if (this.closed || events.length === 0) return 0;
    let inserted = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const checkDeleted = this.db.prepare("SELECT 1 FROM telemetry_deleted_users WHERE user_id = ? LIMIT 1");
      const deletedCache = new Map<string, boolean>();
      const stmt = this.db.prepare(
        "INSERT OR IGNORE INTO telemetry_events(id, user_id, event_type, occurred_at, day_utc) VALUES (?,?,?,?,?)",
      );
      for (const ev of events) {
        if (!ev.userId || !VALID_EVENT_SET.has(ev.eventType)) continue;
        let isDeleted = deletedCache.get(ev.userId);
        if (isDeleted === undefined) {
          isDeleted = Boolean(checkDeleted.get(ev.userId));
          deletedCache.set(ev.userId, isDeleted);
        }
        if (isDeleted) continue;
        const occurredAt = normalizeIsoTimestamp(ev.occurredAt, new Date().toISOString());
        const res = stmt.run(ev.id, ev.userId, ev.eventType, occurredAt, occurredAt.slice(0, 10));
        inserted += Number(res.changes);
      }
      this.db.exec("COMMIT");
      return inserted;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* preserve */ }
      throw error;
    }
  }

  upsertDailyRollupRows(
    metrics: Array<{
      dayUtc: string;
      dau: number;
      turns: number;
      activeQuestionUsers: number;
      singleTurnUsers: number;
      anomalyTurns: number;
      failedTurns: number;
      slowTurns: number;
    }>,
    features: Array<{ dayUtc: string; eventType: string; users: number; events: number }>,
  ): void {
    if (this.closed || (metrics.length === 0 && features.length === 0)) return;
    const nowIso = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const upsertMetric = this.db.prepare(`
        INSERT INTO telemetry_daily_metrics(
          day_utc, dau, turns, active_question_users, single_turn_users,
          anomaly_turns, failed_turns, slow_turns, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT(day_utc) DO UPDATE SET
          dau = MAX(telemetry_daily_metrics.dau, excluded.dau),
          turns = MAX(telemetry_daily_metrics.turns, excluded.turns),
          active_question_users = MAX(telemetry_daily_metrics.active_question_users, excluded.active_question_users),
          single_turn_users = MAX(telemetry_daily_metrics.single_turn_users, excluded.single_turn_users),
          anomaly_turns = MAX(telemetry_daily_metrics.anomaly_turns, excluded.anomaly_turns),
          failed_turns = MAX(telemetry_daily_metrics.failed_turns, excluded.failed_turns),
          slow_turns = MAX(telemetry_daily_metrics.slow_turns, excluded.slow_turns),
          updated_at = excluded.updated_at
      `);
      for (const m of metrics) {
        upsertMetric.run(m.dayUtc, m.dau, m.turns, m.activeQuestionUsers, m.singleTurnUsers, m.anomalyTurns, m.failedTurns, m.slowTurns, nowIso);
      }
      const upsertFeature = this.db.prepare(`
        INSERT INTO telemetry_daily_feature_stats(day_utc, event_type, users, events) VALUES (?,?,?,?)
        ON CONFLICT(day_utc, event_type) DO UPDATE SET
          users = MAX(telemetry_daily_feature_stats.users, excluded.users),
          events = MAX(telemetry_daily_feature_stats.events, excluded.events)
      `);
      for (const f of features) {
        upsertFeature.run(f.dayUtc, f.eventType, f.users, f.events);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* preserve */ }
      throw error;
    }
  }

  /**
   * 90 天热正文裁剪 + 非阻塞增量空页回收（PRAGMA incremental_vacuum）：
   * - 严禁删除行：所有元数据、异常标记与事件行永久保留（确保多年漏斗/留存/运营分析精准）；
   * - 当 retentionDays > 0 时，分批（每批 LIMIT 200，最多 10 批/轮）裁剪超期行的冗余长正文：
   *   保留 prompt_text 前 120 字摘要、清空 response_text 并置 body_pruned = 1（未注销用户仍可在节点树直读完整原文）；
   * - 严禁在线全库 VACUUM，仅执行有界 PRAGMA incremental_vacuum 归还空页。
   */
  pruneExpired(now: Date = new Date()): { deletedTurns: number; prunedBodies: number; deletedEvents: number; reclaimedPages: number } {
    if (this.closed) return { deletedTurns: 0, prunedBodies: 0, deletedEvents: 0, reclaimedPages: 0 };
    let prunedBodies = 0;
    if (this.retentionDays > 0) {
      const cutoffIso = new Date(now.getTime() - this.retentionDays * 86_400_000).toISOString();
      const selectBatch = this.db.prepare(`
        SELECT id, prompt_text
        FROM telemetry_turns
        WHERE body_pruned = 0 AND submitted_at < ?
        ORDER BY submitted_at ASC
        LIMIT ?
      `);
      const pruneRow = this.db.prepare(`
        UPDATE telemetry_turns
        SET prompt_text = ?,
            prompt_truncated = 1,
            response_text = '',
            response_truncated = 1,
            body_pruned = 1
        WHERE id = ? AND body_pruned = 0
      `);
      for (let batch = 0; batch < PRUNE_MAX_BATCHES_PER_TICK; batch += 1) {
        const candidates = selectBatch.all(cutoffIso, PRUNE_BATCH_SIZE) as Array<{ id: string; prompt_text: string }>;
        if (candidates.length === 0) break;
        let inTx = false;
        try {
          this.db.exec("BEGIN IMMEDIATE");
          inTx = true;
          for (const row of candidates) {
            const summary = summarizePrunedPrompt(row.prompt_text);
            const res = pruneRow.run(summary, row.id);
            prunedBodies += Number(res.changes);
          }
          this.db.exec("COMMIT");
          inTx = false;
        } catch (error) {
          if (inTx) {
            try { this.db.exec("ROLLBACK"); } catch { /* preserve original error */ }
          }
          throw error;
        }
        if (candidates.length < PRUNE_BATCH_SIZE) break;
      }
    }

    const beforeFree = (this.db.prepare("PRAGMA freelist_count;").get() as { freelist_count?: number } | undefined)?.freelist_count ?? 0;
    let reclaimedPages = 0;
    if (beforeFree > 0) {
      const targetPages = Math.min(beforeFree, 4_000);
      this.db.exec(`PRAGMA incremental_vacuum(${targetPages});`);
      const afterFree = (this.db.prepare("PRAGMA freelist_count;").get() as { freelist_count?: number } | undefined)?.freelist_count ?? 0;
      reclaimedPages = Math.max(0, beforeFree - afterFree);
    }
    return { deletedTurns: 0, prunedBodies, deletedEvents: 0, reclaimedPages };
  }

  private safeForceFlush(): void {
    try {
      this.flush({ force: true });
    } catch (error) {
      this.onError?.(error);
    }
  }

  getTurnByTask(
    userId: string,
    taskId: string,
    generationAttempt?: number,
  ): Omit<AdminConversationItem, "accountLabel" | "accountType"> | null {
    this.safeForceFlush();
    const row = (generationAttempt !== undefined
      ? this.db.prepare(`
          SELECT
            id, user_id, session_id, node_id, task_id, generation_attempt,
            purpose, funding_source, model, submitted_at, first_byte_at, completed_at,
            latency_ms, ttft_ms, status, prompt_text, prompt_truncated,
            response_text, response_truncated, is_stopped, is_regenerated,
            is_quota_stopped, is_failed, is_tools_degraded, is_slow, body_pruned
          FROM telemetry_turns
          WHERE user_id = ? AND task_id = ? AND generation_attempt = ?
          LIMIT 1
        `).get(userId, taskId, generationAttempt)
      : this.db.prepare(`
          SELECT
            id, user_id, session_id, node_id, task_id, generation_attempt,
            purpose, funding_source, model, submitted_at, first_byte_at, completed_at,
            latency_ms, ttft_ms, status, prompt_text, prompt_truncated,
            response_text, response_truncated, is_stopped, is_regenerated,
            is_quota_stopped, is_failed, is_tools_degraded, is_slow, body_pruned
          FROM telemetry_turns
          WHERE user_id = ? AND task_id = ?
          ORDER BY generation_attempt DESC, submitted_at DESC
          LIMIT 1
        `).get(userId, taskId)) as {
      id: string;
      user_id: string;
      session_id: string;
      node_id: string;
      task_id: string;
      generation_attempt: number;
      purpose: string;
      funding_source: TelemetryFundingSource;
      model: string;
      submitted_at: string;
      first_byte_at: string | null;
      completed_at: string | null;
      latency_ms: number | null;
      ttft_ms: number | null;
      status: TelemetryTurnStatus;
      prompt_text: string;
      prompt_truncated: number;
      response_text: string;
      response_truncated: number;
      is_stopped: number;
      is_regenerated: number;
      is_quota_stopped: number;
      is_failed: number;
      is_tools_degraded: number;
      is_slow: number;
      body_pruned: number;
    } | undefined;
    if (!row) return null;
    return {
      id: row.id,
      userId: row.user_id,
      sessionId: row.session_id,
      nodeId: row.node_id,
      taskId: row.task_id,
      generationAttempt: row.generation_attempt,
      purpose: row.purpose,
      fundingSource: VALID_FUNDING_SET.has(row.funding_source) ? row.funding_source : "unknown",
      model: row.model,
      submittedAt: row.submitted_at,
      firstByteAt: row.first_byte_at,
      completedAt: row.completed_at,
      latencyMs: row.latency_ms,
      ttftMs: row.ttft_ms,
      status: VALID_STATUS_SET.has(row.status) ? row.status : "completed",
      promptText: row.prompt_text,
      promptTruncated: row.prompt_truncated === 1,
      responseText: row.response_text,
      responseTruncated: row.response_truncated === 1,
      anomalies: extractAnomalies(row),
      bodyPruned: row.body_pruned === 1,
    };
  }

  private buildTurnFilterClauses(options: ConversationListFilters): { clauses: string[]; params: Array<string | number>; whereSql: string } {
    if (options.fundingSource !== undefined && !VALID_FUNDING_SET.has(options.fundingSource)) {
      throw new WebsiteError(400, "invalid_request", "fundingSource 参数无效。");
    }
    if (options.anomaly !== undefined && options.anomaly !== "any" && !VALID_ANOMALY_SET.has(options.anomaly)) {
      throw new WebsiteError(400, "invalid_request", "anomaly 参数无效。");
    }
    if (options.status !== undefined && !VALID_STATUS_SET.has(options.status)) {
      throw new WebsiteError(400, "invalid_request", "status 参数无效。");
    }
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (options.from) {
      clauses.push("submitted_at >= ?");
      params.push(normalizeDateBound(options.from, "from"));
    }
    if (options.to) {
      clauses.push("submitted_at <= ?");
      params.push(normalizeDateBound(options.to, "to"));
    }
    if (options.userId) {
      const uid = options.userId.trim();
      if (uid.length > 128) throw new WebsiteError(400, "invalid_request", "userId 过长。");
      clauses.push("user_id = ?");
      params.push(uid);
    }
    if (options.sessionId) {
      const sid = options.sessionId.trim();
      if (sid.length > 128) throw new WebsiteError(400, "invalid_request", "sessionId 过长。");
      clauses.push("session_id = ?");
      params.push(sid);
    }
    if (options.nodeId) {
      const nid = options.nodeId.trim();
      if (nid.length > 128) throw new WebsiteError(400, "invalid_request", "nodeId 过长。");
      clauses.push("node_id = ?");
      params.push(nid);
    }
    if (options.taskId) {
      const tid = options.taskId.trim();
      if (tid.length > 128) throw new WebsiteError(400, "invalid_request", "taskId 过长。");
      clauses.push("task_id = ?");
      params.push(tid);
    }
    if (options.purpose) {
      clauses.push("purpose = ?");
      params.push(options.purpose.trim());
    }
    if (options.status) {
      clauses.push("status = ?");
      params.push(options.status);
    }
    if (options.fundingSource) {
      clauses.push("funding_source = ?");
      params.push(options.fundingSource);
    }
    if (options.anomaly) {
      const anomalyColumnMap: Record<"any" | TelemetryAnomalyFlag, string> = {
        any: "has_anomaly = 1",
        stopped: "is_stopped = 1",
        regenerated: "is_regenerated = 1",
        quota_stopped: "is_quota_stopped = 1",
        failed: "is_failed = 1",
        tools_degraded: "is_tools_degraded = 1",
        slow: "is_slow = 1",
      };
      clauses.push(anomalyColumnMap[options.anomaly]);
    }
    const q = options.query?.trim().toLowerCase();
    if (q) {
      if (q.length > 120) throw new WebsiteError(400, "invalid_request", "query 关键词过长。");
      const subClauses = [
        "INSTR(LOWER(prompt_text), ?) > 0",
        "INSTR(LOWER(response_text), ?) > 0",
        "INSTR(LOWER(model), ?) > 0",
        "INSTR(LOWER(task_id), ?) > 0",
        "INSTR(LOWER(user_id), ?) > 0",
        "INSTR(LOWER(session_id), ?) > 0",
        "INSTR(LOWER(node_id), ?) > 0",
        "INSTR(LOWER(COALESCE(session_title, '')), ?) > 0",
        "INSTR(LOWER(COALESCE(node_title, '')), ?) > 0",
        "INSTR(LOWER(COALESCE(marker_text, '')), ?) > 0",
      ];
      params.push(q, q, q, q, q, q, q, q, q, q);
      if (options.resolvedUserIds && options.resolvedUserIds.length > 0) {
        const capped = options.resolvedUserIds.slice(0, 200);
        subClauses.push(`user_id IN (${capped.map(() => "?").join(", ")})`);
        params.push(...capped);
      }
      if (options.resolvedTaskIds && options.resolvedTaskIds.length > 0) {
        const capped = options.resolvedTaskIds.slice(0, 200);
        subClauses.push(`task_id IN (${capped.map(() => "?").join(", ")})`);
        params.push(...capped);
      }
      clauses.push(`(${subClauses.join(" OR ")})`);
    }
    return { clauses, params, whereSql: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "" };
  }

  private resolveAccountMetaMap(
    accountsDb: DatabaseSync,
    userIds: readonly string[],
  ): Map<string, { accountType: "email" | "guest" | "deleted"; email: string | null }> {
    const accountInfo = new Map<string, { accountType: "email" | "guest" | "deleted"; email: string | null }>();
    const unique = [...new Set(userIds.filter(Boolean))];
    if (unique.length === 0) return accountInfo;
    const placeholders = unique.map(() => "?").join(", ");
    const accountRows = accountsDb.prepare(`
      SELECT
        a.user_id AS userId,
        a.status AS status,
        u.email AS email,
        COALESCE(u.emailVerified, 0) AS emailVerified
      FROM website_accounts a
      LEFT JOIN "user" u ON u.id = a.user_id
      WHERE a.user_id IN (${placeholders})
    `).all(...unique) as Array<{
      userId: string;
      status: string;
      email: string | null;
      emailVerified: number;
    }>;
    for (const acc of accountRows) {
      if (acc.status === "deleted" || acc.status === "deleting") {
        accountInfo.set(acc.userId, { accountType: "deleted", email: null });
      } else if (acc.emailVerified) {
        accountInfo.set(acc.userId, { accountType: "email", email: acc.email });
      } else {
        accountInfo.set(acc.userId, { accountType: "guest", email: null });
      }
    }
    return accountInfo;
  }

  listConversations(accountsDb: DatabaseSync, options: ConversationListFilters = {}): AdminConversationsPage {
    this.safeForceFlush();
    const limit = options.pageSize ?? options.limit ?? 30;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new WebsiteError(400, "invalid_request", "limit 必须在 1 到 100 之间。");
    }
    const cursor = options.cursor ? decodeConversationCursor(options.cursor) : undefined;
    const { clauses, params, whereSql } = this.buildTurnFilterClauses(options);
    const total = (this.db.prepare(`SELECT COUNT(*) AS n FROM telemetry_turns ${whereSql}`).get(...params) as { n: number }).n;
    const totalPages = Math.max(1, Math.ceil(total / limit));

    type RawTurnRow = {
      id: string;
      user_id: string;
      session_id: string;
      node_id: string;
      task_id: string;
      generation_attempt: number;
      purpose: string;
      funding_source: TelemetryFundingSource;
      model: string;
      submitted_at: string;
      first_byte_at: string | null;
      completed_at: string | null;
      latency_ms: number | null;
      ttft_ms: number | null;
      status: TelemetryTurnStatus;
      prompt_text: string;
      prompt_truncated: number;
      response_text: string;
      response_truncated: number;
      is_stopped: number;
      is_regenerated: number;
      is_quota_stopped: number;
      is_failed: number;
      is_tools_degraded: number;
      is_slow: number;
      session_title: string | null;
      node_title: string | null;
      node_kind: string | null;
      parent_node_id: string | null;
      source_message_id: string | null;
      marker_text: string | null;
      is_backfilled: number;
      body_pruned: number;
    };

    const selectSql = `
      SELECT
        id, user_id, session_id, node_id, task_id, generation_attempt,
        purpose, funding_source, model, submitted_at, first_byte_at, completed_at,
        latency_ms, ttft_ms, status, prompt_text, prompt_truncated,
        response_text, response_truncated, is_stopped, is_regenerated,
        is_quota_stopped, is_failed, is_tools_degraded, is_slow,
        session_title, node_title, node_kind, parent_node_id, source_message_id, marker_text, is_backfilled, body_pruned
      FROM telemetry_turns
    `;

    let pageRows: RawTurnRow[];
    let hasMore: boolean;
    let nextCursor: string | null;
    let resolvedPage = 1;

    if (options.page !== undefined && !cursor) {
      resolvedPage = Math.min(Math.max(1, options.page), totalPages);
      const offset = (resolvedPage - 1) * limit;
      pageRows = this.db.prepare(`
        ${selectSql}
        ${whereSql}
        ORDER BY submitted_at DESC, id DESC
        LIMIT ? OFFSET ?
      `).all(...params, limit, offset) as RawTurnRow[];
      hasMore = resolvedPage < totalPages;
      const last = pageRows.at(-1);
      nextCursor = hasMore && last ? encodeConversationCursor({ v: 1, submittedAt: last.submitted_at, id: last.id }) : null;
    } else {
      const pageClauses = [...clauses];
      const pageParams = [...params];
      if (cursor) {
        pageClauses.push("(submitted_at < ? OR (submitted_at = ? AND id < ?))");
        pageParams.push(cursor.submittedAt, cursor.submittedAt, cursor.id);
      }
      const pageWhereSql = pageClauses.length ? `WHERE ${pageClauses.join(" AND ")}` : "";
      const rows = this.db.prepare(`
        ${selectSql}
        ${pageWhereSql}
        ORDER BY submitted_at DESC, id DESC
        LIMIT ?
      `).all(...pageParams, limit + 1) as RawTurnRow[];
      hasMore = rows.length > limit;
      pageRows = hasMore ? rows.slice(0, limit) : rows;
      const last = pageRows.at(-1);
      nextCursor = hasMore && last ? encodeConversationCursor({ v: 1, submittedAt: last.submitted_at, id: last.id }) : null;
    }

    const accountInfo = this.resolveAccountMetaMap(accountsDb, pageRows.map((row) => row.user_id));

    const items: AdminConversationItem[] = pageRows.map((row) => {
      const meta = accountInfo.get(row.user_id) ?? { accountType: "deleted" as const, email: null };
      return {
        id: row.id,
        userId: row.user_id,
        accountLabel: formatMaskedAccountLabel(row.user_id, meta.accountType, meta.email),
        accountType: meta.accountType,
        sessionId: row.session_id,
        nodeId: row.node_id,
        taskId: row.task_id,
        generationAttempt: row.generation_attempt,
        purpose: row.purpose,
        fundingSource: VALID_FUNDING_SET.has(row.funding_source) ? row.funding_source : "unknown",
        model: row.model,
        submittedAt: row.submitted_at,
        firstByteAt: row.first_byte_at,
        completedAt: row.completed_at,
        latencyMs: row.latency_ms,
        ttftMs: row.ttft_ms,
        status: VALID_STATUS_SET.has(row.status) ? row.status : "completed",
        promptText: maskInlineEmails(row.prompt_text),
        promptTruncated: row.prompt_truncated === 1,
        responseText: maskInlineEmails(row.response_text),
        responseTruncated: row.response_truncated === 1,
        anomalies: extractAnomalies(row),
        sessionTitle: row.session_title,
        nodeTitle: row.node_title,
        nodeKind: row.node_kind,
        parentNodeId: row.parent_node_id,
        sourceMessageId: row.source_message_id,
        markerText: row.marker_text,
        isBackfilled: row.is_backfilled === 1,
        bodyPruned: row.body_pruned === 1,
      };
    });

    return { items, total, nextCursor, hasMore, page: resolvedPage, pageSize: limit, totalPages };
  }

  /** 按会话（Session）分组分页查询问答审计列表，天然贴合 Clew 会话节点树结构。 */
  listSessions(accountsDb: DatabaseSync, options: ConversationListFilters = {}): AdminAuditSessionsPage {
    this.safeForceFlush();
    const rawLimit = options.pageSize ?? options.limit ?? 20;
    if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 100) {
      throw new WebsiteError(400, "invalid_request", "limit 必须在 1 到 100 之间。");
    }
    const pageSize = rawLimit;
    const { clauses, params, whereSql } = this.buildTurnFilterClauses(options);

    const total = (this.db.prepare(`
      SELECT COUNT(*) AS n FROM (
        SELECT user_id, session_id FROM telemetry_turns ${whereSql} GROUP BY user_id, session_id
      )
    `).get(...params) as { n: number }).n;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(Math.max(1, options.page ?? 1), totalPages);
    const offset = (page - 1) * pageSize;

    const groupRows = this.db.prepare(`
      SELECT
        user_id,
        session_id,
        MAX(NULLIF(session_title, '')) AS session_title,
        COUNT(*) AS turn_count,
        SUM(CASE WHEN purpose IN ('term_preview', 'document_explanation') THEN 1 ELSE 0 END) AS explanation_count,
        COUNT(DISTINCT node_id) AS node_count,
        SUM(CASE WHEN has_anomaly = 1 THEN 1 ELSE 0 END) AS anomaly_count,
        MAX(is_stopped) AS any_stopped,
        MAX(is_regenerated) AS any_regenerated,
        MAX(is_quota_stopped) AS any_quota_stopped,
        MAX(is_failed) AS any_failed,
        MAX(is_tools_degraded) AS any_tools_degraded,
        MAX(is_slow) AS any_slow,
        MIN(submitted_at) AS first_submitted_at,
        MAX(submitted_at) AS last_submitted_at
      FROM telemetry_turns
      ${whereSql}
      GROUP BY user_id, session_id
      ORDER BY last_submitted_at DESC, session_id DESC
      LIMIT ? OFFSET ?
    `).all(...params, pageSize, offset) as Array<{
      user_id: string;
      session_id: string;
      session_title: string | null;
      turn_count: number;
      explanation_count: number;
      node_count: number;
      anomaly_count: number;
      any_stopped: number;
      any_regenerated: number;
      any_quota_stopped: number;
      any_failed: number;
      any_tools_degraded: number;
      any_slow: number;
      first_submitted_at: string;
      last_submitted_at: string;
    }>;

    const accountInfo = this.resolveAccountMetaMap(accountsDb, groupRows.map((r) => r.user_id));

    const detailClauses = ["user_id = ?", "session_id = ?", ...clauses];
    const detailStmt = this.db.prepare(`
      SELECT purpose, model, funding_source, prompt_text, submitted_at
      FROM telemetry_turns
      WHERE ${detailClauses.join(" AND ")}
      ORDER BY submitted_at DESC, id DESC
      LIMIT 40
    `);

    const items: AdminAuditSessionSummary[] = groupRows.map((g) => {
      const meta = accountInfo.get(g.user_id) ?? { accountType: "deleted" as const, email: null };
      const sampleRows = detailStmt.all(g.user_id, g.session_id, ...params) as Array<{
        purpose: string;
        model: string;
        funding_source: TelemetryFundingSource;
        prompt_text: string;
        submitted_at: string;
      }>;
      const models = [...new Set(sampleRows.map((r) => r.model).filter(Boolean))];
      const fundingSources = [...new Set(
        sampleRows.map((r) => (VALID_FUNDING_SET.has(r.funding_source) ? r.funding_source : "unknown" as TelemetryFundingSource)),
      )];
      const firstDirectChat = sampleRows.slice().reverse().find((r) => r.purpose === "direct_chat" && r.prompt_text.trim());
      const latestTurn = sampleRows[0];
      const fallbackTitle = (firstDirectChat?.prompt_text || latestTurn?.prompt_text || g.session_id).replace(/\s+/g, " ").trim().slice(0, 60);
      const latestPreview = (latestTurn?.prompt_text ?? "").replace(/\s+/g, " ").trim().slice(0, 96);

      return {
        sessionId: g.session_id,
        userId: g.user_id,
        accountLabel: formatMaskedAccountLabel(g.user_id, meta.accountType, meta.email),
        accountType: meta.accountType,
        title: maskInlineEmails(g.session_title?.trim() || fallbackTitle || "未命名会话"),
        turnCount: g.turn_count,
        directChatCount: Math.max(0, g.turn_count - g.explanation_count),
        explanationCount: g.explanation_count,
        nodeCount: Math.max(1, g.node_count),
        anomalyCount: g.anomaly_count,
        anomalies: extractAnomalies({
          is_stopped: g.any_stopped,
          is_regenerated: g.any_regenerated,
          is_quota_stopped: g.any_quota_stopped,
          is_failed: g.any_failed,
          is_tools_degraded: g.any_tools_degraded,
          is_slow: g.any_slow,
        }),
        models,
        fundingSources,
        firstSubmittedAt: g.first_submitted_at,
        lastSubmittedAt: g.last_submitted_at,
        latestPromptPreview: maskInlineEmails(latestPreview),
        hasLiveWorkspace: meta.accountType !== "deleted",
        source: "telemetry",
      };
    });

    return { items, total, page, pageSize, totalPages };
  }

  /** 当用户已删除会话或工作空间库不可用时，基于 telemetry_turns 兜底重建会话节点树。 */
  getSessionFallbackTree(accountsDb: DatabaseSync, userId: string, sessionId: string): AdminSessionTreeResponse | null {
    this.safeForceFlush();
    const rawRows = this.db.prepare(`
      SELECT
        id, user_id, session_id, node_id, task_id, generation_attempt,
        purpose, funding_source, model, submitted_at, first_byte_at, completed_at,
        latency_ms, ttft_ms, status, prompt_text, prompt_truncated,
        response_text, response_truncated, is_stopped, is_regenerated,
        is_quota_stopped, is_failed, is_tools_degraded, is_slow,
        session_title, node_title, node_kind, parent_node_id, source_message_id, marker_text
      FROM telemetry_turns
      WHERE user_id = ? AND session_id = ?
      ORDER BY submitted_at ASC, generation_attempt ASC, id ASC
      LIMIT ?
    `).all(userId, sessionId, MAX_FALLBACK_TREE_ROWS + 1) as Array<{
      id: string;
      user_id: string;
      session_id: string;
      node_id: string;
      task_id: string;
      generation_attempt: number;
      purpose: string;
      funding_source: TelemetryFundingSource;
      model: string;
      submitted_at: string;
      first_byte_at: string | null;
      completed_at: string | null;
      latency_ms: number | null;
      ttft_ms: number | null;
      status: TelemetryTurnStatus;
      prompt_text: string;
      prompt_truncated: number;
      response_text: string;
      response_truncated: number;
      is_stopped: number;
      is_regenerated: number;
      is_quota_stopped: number;
      is_failed: number;
      is_tools_degraded: number;
      is_slow: number;
      session_title: string | null;
      node_title: string | null;
      node_kind: string | null;
      parent_node_id: string | null;
      source_message_id: string | null;
      marker_text: string | null;
    }>;
    if (rawRows.length === 0) return null;
    const truncated = rawRows.length > MAX_FALLBACK_TREE_ROWS;
    const rows = truncated ? rawRows.slice(0, MAX_FALLBACK_TREE_ROWS) : rawRows;

    const meta = this.resolveAccountMetaMap(accountsDb, [userId]).get(userId) ?? { accountType: "deleted" as const, email: null };
    const nodeMap = new Map<string, AdminSessionTreeNode>();
    const turnsByNode: Record<string, AdminSessionTreeTurn[]> = {};
    const nodeExplanationsByNode: Record<string, AdminSessionTreeExplanation[]> = {};
    let sessionTitle = "";

    for (const r of rows) {
      if (!sessionTitle && r.session_title) sessionTitle = r.session_title;
      const nid = r.node_id || sessionId;
      let node = nodeMap.get(nid);
      if (!node) {
        const rawKind = r.node_kind;
        const nodeKind: AdminSessionTreeNode["nodeKind"] =
          rawKind === "focus" || rawKind === "fork" || rawKind === "divergent" || rawKind === "root"
            ? rawKind
            : nid === sessionId ? "root" : "focus";
        node = {
          nodeId: nid,
          parentNodeId: r.parent_node_id ?? (nid === sessionId ? null : sessionId),
          nodeKind,
          title: maskInlineEmails(r.node_title || (nid === sessionId ? (r.session_title || "主线对话") : `子节点 ${nid.slice(0, 8)}`)),
          status: "archived",
          createdAt: r.submitted_at,
          updatedAt: r.submitted_at,
          turnCount: 0,
          explanationCount: 0,
          anomalyCount: 0,
          anomalies: [],
        };
        nodeMap.set(nid, node);
      }
      if (r.submitted_at > node.updatedAt) node.updatedAt = r.submitted_at;

      const anomalies = extractAnomalies(r);
      if (anomalies.length > 0) {
        node.anomalyCount += 1;
        for (const a of anomalies) {
          if (!node.anomalies.includes(a)) node.anomalies.push(a);
        }
      }

      const fundingSource: TelemetryFundingSource = VALID_FUNDING_SET.has(r.funding_source) ? r.funding_source : "unknown";
      if (r.purpose === "term_preview" || r.purpose === "document_explanation") {
        node.explanationCount += 1;
        const exp: AdminSessionTreeExplanation = {
          id: r.id,
          taskId: r.task_id,
          generationAttempt: r.generation_attempt,
          kind: r.purpose === "document_explanation" ? "document_explanation" : "term_preview",
          nodeId: nid,
          messageId: r.source_message_id,
          markerText: maskInlineEmails(r.marker_text || r.prompt_text || "划词解释"),
          questionText: r.prompt_text ? maskInlineEmails(r.prompt_text) : null,
          content: maskInlineEmails(r.response_text),
          contentTruncated: r.response_truncated === 1,
          status: r.status,
          model: r.model,
          fundingSource,
          submittedAt: r.submitted_at,
          completedAt: r.completed_at,
          ttftMs: r.ttft_ms,
          latencyMs: r.latency_ms,
          grownNodeId: null,
          anomalies,
          physicalRequestIds: [],
        };
        (nodeExplanationsByNode[nid] ??= []).push(exp);
      } else {
        node.turnCount += 1;
        const turn: AdminSessionTreeTurn = {
          id: r.id,
          taskId: r.task_id,
          nodeId: nid,
          inputMessageId: null,
          outputMessageId: r.source_message_id,
          generationAttempt: r.generation_attempt,
          purpose: r.purpose,
          fundingSource,
          model: r.model,
          status: r.status,
          submittedAt: r.submitted_at,
          completedAt: r.completed_at,
          ttftMs: r.ttft_ms,
          latencyMs: r.latency_ms,
          promptText: maskInlineEmails(r.prompt_text),
          promptTruncated: r.prompt_truncated === 1,
          responseText: maskInlineEmails(r.response_text),
          responseTruncated: r.response_truncated === 1,
          anomalies,
          physicalRequestIds: [],
          tokenSummary: null,
          explanations: [],
        };
        (turnsByNode[nid] ??= []).push(turn);
      }
    }

    // 按 source_message_id 将兜底划词解释嵌套回对应轮次卡片，未命中锚点再保留在节点底部
    for (const [nid, exps] of Object.entries(nodeExplanationsByNode)) {
      const turns = turnsByNode[nid] ?? [];
      if (turns.length === 0) continue;
      const turnByMsgId = new Map<string, AdminSessionTreeTurn>();
      for (const t of turns) {
        if (t.outputMessageId) turnByMsgId.set(t.outputMessageId, t);
      }
      const remaining: AdminSessionTreeExplanation[] = [];
      for (const exp of exps) {
        const hostTurn = exp.kind === "term_preview" && exp.messageId ? turnByMsgId.get(exp.messageId) : undefined;
        if (hostTurn) {
          hostTurn.explanations.push(exp);
        } else {
          remaining.push(exp);
        }
      }
      nodeExplanationsByNode[nid] = remaining;
    }

    if (!nodeMap.has(sessionId)) {
      nodeMap.set(sessionId, {
        nodeId: sessionId,
        parentNodeId: null,
        nodeKind: "root",
        title: maskInlineEmails(sessionTitle || "主线对话"),
        status: "archived",
        createdAt: rows[0]!.submitted_at,
        updatedAt: rows.at(-1)!.submitted_at,
        turnCount: 0,
        explanationCount: 0,
        anomalyCount: 0,
        anomalies: [],
      });
    }

    return {
      sessionId,
      userId,
      accountLabel: formatMaskedAccountLabel(userId, meta.accountType, meta.email),
      accountType: meta.accountType,
      title: maskInlineEmails(sessionTitle || rows[0]!.prompt_text.replace(/\s+/g, " ").trim().slice(0, 60) || "历史会话"),
      sessionStatus: "deleted_from_workspace",
      source: "telemetry_fallback",
      hasDocument: rows.some((r) => r.purpose === "document_explanation"),
      documentTitle: null,
      createdAt: rows[0]!.submitted_at,
      updatedAt: rows.at(-1)!.submitted_at,
      nodes: [...nodeMap.values()],
      turnsByNode,
      nodeExplanationsByNode,
      ...(truncated ? { truncated: true } : {}),
    };
  }

  /** Cross-ID helper: find userIds matching taskId or sessionId. */
  findUserIdsByTaskOrSession(q: string, limit = 100): string[] {
    this.safeForceFlush();
    const clean = q.trim().toLowerCase();
    if (!clean || clean.length < 3) return [];
    const rows = this.db.prepare(`
      SELECT DISTINCT user_id
      FROM telemetry_turns
      WHERE INSTR(LOWER(task_id), ?) > 0 OR INSTR(LOWER(session_id), ?) > 0 OR INSTR(LOWER(node_id), ?) > 0
      LIMIT ?
    `).all(clean, clean, clean, limit) as Array<{ user_id: string }>;
    return rows.map((r) => r.user_id).filter(Boolean);
  }

  /** Global command search across telemetry sessions & tasks (full-field + cross-entity linked). */
  searchTasksAndSessions(
    accountsDb: DatabaseSync,
    q: string,
    limit = 8,
    extra: { resolvedUserIds?: string[]; resolvedTaskIds?: string[] } = {},
  ): {
    sessions: Array<{ sessionId: string; userId: string; accountLabel: string; title: string; turnCount: number; lastSubmittedAt: string; matchedBy: string }>;
    tasks: Array<{ taskId: string; userId: string; accountLabel: string; sessionId: string; nodeId: string; purpose: string; model: string; status: string; submittedAt: string; promptSummary: string; matchedBy: string }>;
  } {
    this.safeForceFlush();
    const clean = q.trim().toLowerCase();
    if (!clean) return { sessions: [], tasks: [] };

    const resolvedUsers = (extra.resolvedUserIds ?? []).filter(Boolean).slice(0, 100);
    const resolvedTasks = (extra.resolvedTaskIds ?? []).filter(Boolean).slice(0, 100);

    // Ctrl+K 全局快捷搜索仅检索索引/元数据字段，严禁在按键防抖期间全表扫 prompt_text/response_text 大正文。
    const taskSubClauses = [
      "INSTR(LOWER(task_id), ?) > 0",
      "INSTR(LOWER(node_id), ?) > 0",
      "INSTR(LOWER(COALESCE(model, '')), ?) > 0",
      "INSTR(LOWER(COALESCE(marker_text, '')), ?) > 0",
      "INSTR(LOWER(COALESCE(node_title, '')), ?) > 0",
      "INSTR(LOWER(user_id), ?) > 0",
    ];
    const taskParams: Array<string | number> = [clean, clean, clean, clean, clean, clean];
    if (resolvedUsers.length > 0) {
      taskSubClauses.push(`user_id IN (${resolvedUsers.map(() => "?").join(", ")})`);
      taskParams.push(...resolvedUsers);
    }
    if (resolvedTasks.length > 0) {
      taskSubClauses.push(`task_id IN (${resolvedTasks.map(() => "?").join(", ")})`);
      taskParams.push(...resolvedTasks);
    }
    taskParams.push(limit);

    const taskRows = this.db.prepare(`
      SELECT task_id, user_id, session_id, node_id, purpose, model, status, submitted_at, prompt_text, marker_text, node_title
      FROM telemetry_turns
      WHERE ${taskSubClauses.join(" OR ")}
      ORDER BY submitted_at DESC
      LIMIT ?
    `).all(...taskParams) as Array<{
      task_id: string; user_id: string; session_id: string; node_id: string;
      purpose: string; model: string; status: string; submitted_at: string;
      prompt_text: string; marker_text: string | null; node_title: string | null;
    }>;

    const sessSubClauses = [
      "INSTR(LOWER(session_id), ?) > 0",
      "INSTR(LOWER(COALESCE(session_title, '')), ?) > 0",
      "INSTR(LOWER(COALESCE(model, '')), ?) > 0",
      "INSTR(LOWER(user_id), ?) > 0",
    ];
    const sessParams: Array<string | number> = [clean, clean, clean, clean];
    if (resolvedUsers.length > 0) {
      sessSubClauses.push(`user_id IN (${resolvedUsers.map(() => "?").join(", ")})`);
      sessParams.push(...resolvedUsers);
    }
    if (resolvedTasks.length > 0) {
      sessSubClauses.push(`task_id IN (${resolvedTasks.map(() => "?").join(", ")})`);
      sessParams.push(...resolvedTasks);
    }
    sessParams.push(limit);

    const sessionRows = this.db.prepare(`
      SELECT
        session_id,
        user_id,
        MAX(NULLIF(session_title, '')) AS title,
        COUNT(*) AS turn_count,
        MAX(submitted_at) AS last_submitted_at
      FROM telemetry_turns
      WHERE ${sessSubClauses.join(" OR ")}
      GROUP BY user_id, session_id
      ORDER BY last_submitted_at DESC
      LIMIT ?
    `).all(...sessParams) as Array<{
      session_id: string; user_id: string; title: string | null; turn_count: number; last_submitted_at: string;
    }>;

    const metaMap = this.resolveAccountMetaMap(accountsDb, [
      ...taskRows.map((r) => r.user_id),
      ...sessionRows.map((r) => r.user_id),
    ]);

    return {
      sessions: sessionRows.map((r) => {
        const meta = metaMap.get(r.user_id) ?? { accountType: "deleted" as const, email: null };
        return {
          sessionId: r.session_id,
          userId: r.user_id,
          accountLabel: formatMaskedAccountLabel(r.user_id, meta.accountType, meta.email),
          title: maskInlineEmails(r.title || `会话 ${r.session_id.slice(0, 8)}`),
          turnCount: r.turn_count,
          lastSubmittedAt: r.last_submitted_at,
          matchedBy: r.session_id.toLowerCase().includes(clean)
            ? "sessionId"
            : (r.title ?? "").toLowerCase().includes(clean)
              ? "title"
              : "linked",
        };
      }),
      tasks: taskRows.map((r) => {
        const meta = metaMap.get(r.user_id) ?? { accountType: "deleted" as const, email: null };
        return {
          taskId: r.task_id,
          userId: r.user_id,
          accountLabel: formatMaskedAccountLabel(r.user_id, meta.accountType, meta.email),
          sessionId: r.session_id,
          nodeId: r.node_id,
          purpose: r.purpose,
          model: r.model,
          status: r.status,
          submittedAt: r.submitted_at,
          promptSummary: maskInlineEmails(r.prompt_text.replace(/\s+/g, " ").trim().slice(0, 72)),
          matchedBy: r.task_id.toLowerCase().includes(clean)
            ? "taskId"
            : r.node_id.toLowerCase().includes(clean)
              ? "nodeId"
              : r.model.toLowerCase().includes(clean)
                ? "model"
                : (r.marker_text ?? "").toLowerCase().includes(clean)
                  ? "marker"
                  : (r.node_title ?? "").toLowerCase().includes(clean)
                    ? "title"
                    : "linked",
        };
      }),
    };
  }

  /** Single-user feature adoption & daily turns for User 360° profile. */
  getUserTelemetrySummary(userId: string): {
    featureAdoption: Array<{ eventType: (typeof TELEMETRY_FEATURE_EVENT_TYPES)[number]; events: number; lastAt: string | null }>;
    dailyTurns: Map<string, number>;
  } {
    this.safeForceFlush();
    const featRows = this.db.prepare(`
      SELECT event_type, COUNT(*) AS events, MAX(occurred_at) AS last_at
      FROM telemetry_events
      WHERE user_id = ? AND event_type != 'daily_active'
      GROUP BY event_type
    `).all(userId) as Array<{ event_type: string; events: number; last_at: string | null }>;
    const featMap = new Map(featRows.map((r) => [r.event_type, r]));
    const featureAdoption = TELEMETRY_FEATURE_EVENT_TYPES.map((eventType) => {
      const hit = featMap.get(eventType);
      return { eventType, events: hit?.events ?? 0, lastAt: hit?.last_at ?? null };
    });

    const dailyTurns = new Map<string, number>();
    const turnRows = this.db.prepare(`
      SELECT substr(submitted_at, 1, 10) AS day_utc, COUNT(*) AS n
      FROM telemetry_turns
      WHERE user_id = ?
      GROUP BY day_utc
    `).all(userId) as Array<{ day_utc: string; n: number }>;
    for (const r of turnRows) dailyTurns.set(r.day_utc, r.n);
    return { featureAdoption, dailyTurns };
  }

  analytics(
    accountsDb: DatabaseSync,
    options: {
      days?: number;
      range?: AdminTimeRangePreset;
      from?: string;
      to?: string;
      granularity?: AdminTimeGranularity;
      now?: Date;
      antiAbuseDecisions?: Array<{ decision: string; count: number; grantedCny: number }>;
      callStatusBreakdown?: Array<{ status: string; reasonCode: string | null; count: number }>;
      historicalUsageActivity?: (fromDay: string, toDay: string) => Map<string, { users: Set<string>; requests: number }>;
      historicalQuestionCountsByUser?: (fromIso: string, toIso: string) => Map<string, number>;
      firstUsageDayByUser?: (toIso: string) => Map<string, string>;
    },
  ): AdminAnalyticsReport {
    this.safeForceFlush();
    const now = options.now ?? new Date();
    const toIsoNow = now.toISOString();
    const todayUtc = toIsoNow.slice(0, 10);

    // Find earliest data date across accounts + rollups + live telemetry for "all" range.
    const earliestCandidates: string[] = [];
    const accMin = accountsDb.prepare("SELECT MIN(created_at) AS d FROM website_accounts").get() as { d: string | null } | undefined;
    if (accMin?.d) earliestCandidates.push(accMin.d.slice(0, 10));
    const rollupMin = this.db.prepare("SELECT MIN(day_utc) AS d FROM telemetry_daily_metrics").get() as { d: string | null } | undefined;
    if (rollupMin?.d) earliestCandidates.push(rollupMin.d);
    const turnMin = this.db.prepare("SELECT MIN(submitted_at) AS d FROM telemetry_turns").get() as { d: string | null } | undefined;
    if (turnMin?.d) earliestCandidates.push(turnMin.d.slice(0, 10));
    const earliestDataDate = earliestCandidates.length > 0 ? earliestCandidates.sort()[0]! : null;

    let range: AdminTimeRangePreset = options.range ?? (
      options.days === 7 ? "7d"
        : options.days === 30 ? "30d"
          : options.days === 90 ? "90d"
            : options.days === 180 ? "180d"
              : options.days === 365 ? "1y"
                : "7d"
    );

    let fromDay: string;
    let toDay = todayUtc;
    let toIso = toIsoNow;
    if ((options.from || options.to) && (range === "custom" || !options.range)) {
      range = "custom";
      const parsedTo = options.to ? parseStrictUtcDay(options.to) : todayUtc;
      if (options.to && !parsedTo) throw new WebsiteError(400, "invalid_request", "to 日期格式无效。");
      const parsedFrom = options.from ? parseStrictUtcDay(options.from) : addUtcDays(parsedTo!, -29);
      if (options.from && !parsedFrom) throw new WebsiteError(400, "invalid_request", "from 日期格式无效。");
      const normTo = parsedTo!;
      const normFrom = parsedFrom!;
      fromDay = normFrom <= normTo ? normFrom : normTo;
      toDay = normFrom <= normTo ? normTo : normFrom;
      const minAllowedFrom = addUtcDays(toDay, -MAX_ADMIN_RANGE_DAYS);
      if (fromDay < minAllowedFrom) fromDay = minAllowedFrom;
      toIso = toDay === todayUtc ? toIsoNow : `${toDay}T23:59:59.999Z`;
    } else if (range === "all") {
      fromDay = earliestDataDate && earliestDataDate <= todayUtc ? earliestDataDate : addUtcDays(todayUtc, -29);
      const minAllowedFrom = addUtcDays(todayUtc, -MAX_ADMIN_RANGE_DAYS);
      if (fromDay < minAllowedFrom) fromDay = minAllowedFrom;
    } else {
      const spanDays = range === "7d" ? 7
        : range === "30d" ? 30
          : range === "90d" ? 90
            : range === "180d" ? 180
              : range === "1y" ? 365
                : (options.days ?? 7);
      fromDay = addUtcDays(todayUtc, -(spanDays - 1));
    }

    const fromIso = `${fromDay}T00:00:00.000Z`;
    const dates = enumerateBucketKeys(fromDay, toDay, "day");
    const daySpan = Math.max(1, dates.length);
    const granularity: AdminResolvedGranularity = resolveTimeGranularity(daySpan, options.granularity ?? "auto");
    const bucketKeys = enumerateBucketKeys(fromDay, toDay, granularity);
    const wauFromDay = addUtcDays(todayUtc, -6);
    const mauFromDay = addUtcDays(todayUtc, -29);

    // 1. 建号队列（accounts.sqlite：只读中央表，严禁触碰单用户 clew.sqlite）
    const cohortAccounts = accountsDb.prepare(`
      SELECT
        a.user_id AS userId,
        a.created_at AS createdAt,
        a.status AS status,
        COALESCE(a.has_personal_provider, 0) AS hasPersonalProvider,
        COALESCE(u.emailVerified, 0) AS emailVerified,
        tg.device_nonce_hmac AS deviceNonceHmac,
        tg.fingerprint_hmac AS fingerprintHmac
      FROM website_accounts a
      LEFT JOIN "user" u ON u.id = a.user_id
      LEFT JOIN website_trial_grants tg ON tg.user_id = a.user_id
      WHERE a.created_at >= ? AND a.created_at <= ?
    `).all(fromIso, toIso) as Array<{
      userId: string;
      createdAt: string;
      status: string;
      hasPersonalProvider: number;
      emailVerified: number;
      deviceNonceHmac: string | null;
      fingerprintHmac: string | null;
    }>;

    const totalAccounts = cohortAccounts.length;
    const cohortUserIds = new Set<string>();
    const newAccountsByDay = new Map<string, number>();
    const newEmailByDay = new Map<string, number>();
    const newGuestByDay = new Map<string, number>();
    let emailUsers = 0;
    let personalKeyUsers = 0;
    let emailOrPersonalKeyUsers = 0;

    // 并查集去重设备估算：同时合并共享 device_nonce_hmac 或 fingerprint_hmac 的同设备多游客号。
    const parent = new Map<string, string>();
    const findRoot = (x: string): string => {
      let cur = x;
      while (parent.get(cur) !== cur) {
        const next = parent.get(cur)!;
        parent.set(cur, parent.get(next)!);
        cur = next;
      }
      return cur;
    };
    const unionKeys = (a: string, b: string) => {
      if (!parent.has(a)) parent.set(a, a);
      if (!parent.has(b)) parent.set(b, b);
      const ra = findRoot(a);
      const rb = findRoot(b);
      if (ra !== rb) parent.set(ra, rb);
    };
    const deviceKeyByToken = new Map<string, string>();

    for (const acc of cohortAccounts) {
      cohortUserIds.add(acc.userId);
      const day = acc.createdAt.slice(0, 10);
      newAccountsByDay.set(day, (newAccountsByDay.get(day) ?? 0) + 1);

      const hasEmail = acc.emailVerified !== 0 && acc.status !== "deleted";
      const hasPersonal = acc.hasPersonalProvider === 1 && acc.status !== "deleted";
      if (hasEmail) {
        emailUsers += 1;
        newEmailByDay.set(day, (newEmailByDay.get(day) ?? 0) + 1);
      } else {
        newGuestByDay.set(day, (newGuestByDay.get(day) ?? 0) + 1);
      }
      if (hasPersonal) personalKeyUsers += 1;
      if (hasEmail || hasPersonal) emailOrPersonalKeyUsers += 1;

      const selfNode = `u:${acc.userId}`;
      parent.set(selfNode, selfNode);
      if (acc.deviceNonceHmac) {
        const tok = `d:${acc.deviceNonceHmac}`;
        const prev = deviceKeyByToken.get(tok);
        if (prev) unionKeys(selfNode, prev);
        else deviceKeyByToken.set(tok, selfNode);
      }
      if (acc.fingerprintHmac) {
        const tok = `f:${acc.fingerprintHmac}`;
        const prev = deviceKeyByToken.get(tok);
        if (prev) unionKeys(selfNode, prev);
        else deviceKeyByToken.set(tok, selfNode);
      }
    }

    const uniqueRoots = new Set<string>();
    for (const acc of cohortAccounts) {
      uniqueRoots.add(findRoot(`u:${acc.userId}`));
    }
    const estimatedUniqueDevices = uniqueRoots.size;

    // 2. 问答分布与单轮即走率（合并全量 telemetry_turns + 永久 usage_requests 前台问答计数）
    const windowTurnCountsByUser = new Map<string, number>();
    const turnsByDay = new Map<string, number>();
    const anomalyTurnsByDay = new Map<string, number>();
    const turnIter = this.db.prepare(`
      SELECT user_id, substr(submitted_at, 1, 10) AS day_utc, has_anomaly
      FROM telemetry_turns
      WHERE submitted_at >= ? AND submitted_at <= ?
    `).iterate(fromIso, toIso) as IterableIterator<{ user_id: string; day_utc: string; has_anomaly: number }>;
    for (const row of turnIter) {
      windowTurnCountsByUser.set(row.user_id, (windowTurnCountsByUser.get(row.user_id) ?? 0) + 1);
      turnsByDay.set(row.day_utc, (turnsByDay.get(row.day_utc) ?? 0) + 1);
      if (row.has_anomaly) {
        anomalyTurnsByDay.set(row.day_utc, (anomalyTurnsByDay.get(row.day_utc) ?? 0) + 1);
      }
    }
    if (options.historicalQuestionCountsByUser) {
      const usageQuestionCounts = options.historicalQuestionCountsByUser(fromIso, toIso);
      for (const [uid, cnt] of usageQuestionCounts) {
        const cur = windowTurnCountsByUser.get(uid) ?? 0;
        if (cnt > cur) windowTurnCountsByUser.set(uid, cnt);
      }
    }

    const deletedDayRows = this.db.prepare(
      "SELECT day_utc, deleted_turns FROM telemetry_daily_deleted_turns WHERE day_utc >= ? AND day_utc <= ?",
    ).all(fromDay, toDay) as Array<{ day_utc: string; deleted_turns: number }>;
    for (const row of deletedDayRows) {
      turnsByDay.set(row.day_utc, (turnsByDay.get(row.day_utc) ?? 0) + row.deleted_turns);
    }

    // 读取永久日聚合快照（用于老工作区回填与历史归档兜底）
    const rollupRows = this.db.prepare(`
      SELECT day_utc, dau, turns, active_question_users, single_turn_users, anomaly_turns
      FROM telemetry_daily_metrics
      WHERE day_utc >= ? AND day_utc <= ?
    `).all(fromDay, toDay) as Array<{
      day_utc: string;
      dau: number;
      turns: number;
      active_question_users: number;
      single_turn_users: number;
      anomaly_turns: number;
    }>;
    const rollupByDay = new Map(rollupRows.map((r) => [r.day_utc, r]));

    // 3. DAU / WAU / MAU / 留存（D1 & D7 & D30）与活跃日序列
    const d1CutoffDay = addUtcDays(todayUtc, -1);
    const d7CutoffDay = addUtcDays(todayUtc, -7);
    const d30CutoffDay = addUtcDays(todayUtc, -30);
    const d7CohortStartDay = daySpan <= 7 && toDay > d7CutoffDay ? addUtcDays(fromDay, -7) : fromDay;
    const d30CohortStartDay = daySpan <= 30 && toDay > d30CutoffDay ? addUtcDays(fromDay, -30) : fromDay;
    const scanStartCandidates = [d30CohortStartDay, mauFromDay, addUtcDays(todayUtc, -60)];
    const retentionScanFromDay = scanStartCandidates.sort()[0]!;
    const followupToDay = addUtcDays(toDay, 30) < todayUtc ? addUtcDays(toDay, 30) : todayUtc;
    const scanEndDay = followupToDay > todayUtc ? followupToDay : todayUtc;
    const scanEndIso = scanEndDay === todayUtc ? toIsoNow : `${scanEndDay}T23:59:59.999Z`;

    const activeDaysByUser = new Map<string, Set<string>>();
    const activeUsersByDay = new Map<string, Set<string>>();
    const recordActivity = (userId: string, dayUtc: string) => {
      let daysSet = activeDaysByUser.get(userId);
      if (!daysSet) {
        daysSet = new Set();
        activeDaysByUser.set(userId, daysSet);
      }
      daysSet.add(dayUtc);
      if (dayUtc >= fromDay && dayUtc <= toDay) {
        let dayUsers = activeUsersByDay.get(dayUtc);
        if (!dayUsers) {
          dayUsers = new Set();
          activeUsersByDay.set(dayUtc, dayUsers);
        }
        dayUsers.add(userId);
      }
    };

    const eventDayIter = this.db.prepare(
      "SELECT DISTINCT user_id, day_utc FROM telemetry_events WHERE day_utc >= ? AND day_utc <= ?",
    ).iterate(retentionScanFromDay, scanEndDay) as IterableIterator<{ user_id: string; day_utc: string }>;
    for (const row of eventDayIter) {
      recordActivity(row.user_id, row.day_utc);
    }
    const turnDayIter = this.db.prepare(
      "SELECT DISTINCT user_id, substr(submitted_at, 1, 10) AS day_utc FROM telemetry_turns WHERE submitted_at >= ? AND submitted_at <= ?",
    ).iterate(`${retentionScanFromDay}T00:00:00.000Z`, scanEndIso) as IterableIterator<{ user_id: string; day_utc: string }>;
    for (const row of turnDayIter) {
      recordActivity(row.user_id, row.day_utc);
    }

    // 合并 usage-audit 历史活跃（覆盖 [retentionScanFromDay, scanEndDay]，同时补齐留存观察窗与今日 DAU/WAU/MAU）
    const historicalUsage = options.historicalUsageActivity
      ? options.historicalUsageActivity(retentionScanFromDay, scanEndDay)
      : undefined;
    if (historicalUsage) {
      for (const [day, bucket] of historicalUsage) {
        for (const uid of bucket.users) {
          recordActivity(uid, day);
        }
      }
    }

    let activeQuestionUsers = 0;
    let multiTurnUsers = 0;
    for (const uid of cohortUserIds) {
      const cnt = windowTurnCountsByUser.get(uid) ?? 0;
      if (cnt >= 1) activeQuestionUsers += 1;
      if (cnt >= 2) multiTurnUsers += 1;
    }

    const totalQuestionUsersInWindow = windowTurnCountsByUser.size;
    let singleTurnUsers = 0;
    for (const cnt of windowTurnCountsByUser.values()) {
      if (cnt === 1) singleTurnUsers += 1;
    }
    const singleTurnBounceRate = totalQuestionUsersInWindow > 0
      ? singleTurnUsers / totalQuestionUsersInWindow
      : null;

    const todayRollupRow = rollupByDay.get(todayUtc)
      ?? (this.db.prepare("SELECT dau FROM telemetry_daily_metrics WHERE day_utc = ? LIMIT 1").get(todayUtc) as { dau: number } | undefined);
    let todayLiveDau = 0;
    const wauSet = new Set<string>();
    const mauSet = new Set<string>();
    const windowActiveSet = new Set<string>();
    for (const [uid, daysSet] of activeDaysByUser) {
      if (daysSet.has(todayUtc)) todayLiveDau += 1;
      for (const d of daysSet) {
        if (d >= wauFromDay && d <= todayUtc) wauSet.add(uid);
        if (d >= mauFromDay && d <= todayUtc) mauSet.add(uid);
        if (d >= fromDay && d <= toDay) windowActiveSet.add(uid);
      }
    }
    const dau = Math.max(todayLiveDau, todayRollupRow?.dau ?? 0);
    const wau = wauSet.size;
    const mau = mauSet.size;
    const windowActiveUsers = windowActiveSet.size;
    const dauMauRatio = mau > 0 ? dau / mau : null;

    // 真实首次活跃日（合并全历史 telemetry_events / telemetry_turns / usage_requests，杜绝老用户回流污染新客队列）
    const trueFirstDayByUser = new Map<string, string>();
    const updateTrueFirstDay = (userId: string, dayUtc: string) => {
      const prev = trueFirstDayByUser.get(userId);
      if (!prev || dayUtc < prev) trueFirstDayByUser.set(userId, dayUtc);
    };
    for (const row of this.db.prepare("SELECT user_id, MIN(day_utc) AS first_day FROM telemetry_events WHERE day_utc <= ? GROUP BY user_id").all(todayUtc) as Array<{ user_id: string; first_day: string }>) {
      if (row.first_day) updateTrueFirstDay(row.user_id, row.first_day);
    }
    for (const row of this.db.prepare("SELECT user_id, MIN(substr(submitted_at, 1, 10)) AS first_day FROM telemetry_turns WHERE submitted_at <= ? GROUP BY user_id").all(toIsoNow) as Array<{ user_id: string; first_day: string }>) {
      if (row.first_day) updateTrueFirstDay(row.user_id, row.first_day);
    }
    if (options.firstUsageDayByUser) {
      for (const [uid, day] of options.firstUsageDayByUser(toIsoNow)) {
        updateTrueFirstDay(uid, day);
      }
    }
    for (const [uid, daysSet] of activeDaysByUser) {
      for (const d of daysSet) updateTrueFirstDay(uid, d);
    }

    const d1UpperBound = toDay < d1CutoffDay ? toDay : d1CutoffDay;
    const d7UpperBound = toDay < d7CutoffDay ? toDay : d7CutoffDay;
    const d30UpperBound = toDay < d30CutoffDay ? toDay : d30CutoffDay;
    let d1Cohort = 0;
    let d1Retained = 0;
    let d7Cohort = 0;
    let d7Retained = 0;
    let d30Cohort = 0;
    let d30Retained = 0;
    const d1ByDay = new Map<string, { cohort: number; retained: number }>();
    const d7ByDay = new Map<string, { cohort: number; retained: number }>();

    for (const [uid, daysSet] of activeDaysByUser) {
      const firstDay = trueFirstDayByUser.get(uid);
      if (!firstDay) continue;
      if (firstDay >= fromDay && firstDay <= d1UpperBound) {
        d1Cohort += 1;
        const ret = daysSet.has(addUtcDays(firstDay, 1)) ? 1 : 0;
        d1Retained += ret;
        const b = d1ByDay.get(firstDay) ?? { cohort: 0, retained: 0 };
        b.cohort += 1;
        b.retained += ret;
        d1ByDay.set(firstDay, b);
      }
      if (firstDay >= d7CohortStartDay && firstDay <= d7UpperBound) {
        d7Cohort += 1;
        const ret = daysSet.has(addUtcDays(firstDay, 7)) ? 1 : 0;
        d7Retained += ret;
        if (firstDay >= fromDay) {
          const b = d7ByDay.get(firstDay) ?? { cohort: 0, retained: 0 };
          b.cohort += 1;
          b.retained += ret;
          d7ByDay.set(firstDay, b);
        }
      }
      if (firstDay >= d30CohortStartDay && firstDay <= d30UpperBound) {
        d30Cohort += 1;
        if (daysSet.has(addUtcDays(firstDay, 30))) d30Retained += 1;
      }
    }

    // 4. 平台免费额度耗尽后配置个人 Key 转化率（中央 accounts.sqlite）
    const exhaustedRow = accountsDb.prepare(`
      SELECT
        COUNT(*) AS exhausted_users,
        COALESCE(SUM(CASE WHEN COALESCE(a.has_personal_provider, 0) = 1 THEN 1 ELSE 0 END), 0) AS converted_users
      FROM website_accounts a
      JOIN website_wallets w ON w.user_id = a.user_id
      WHERE a.status != 'deleted' AND w.granted > 0 AND w.charged >= w.granted
    `).get() as { exhausted_users: number; converted_users: number };
    const exhaustedUsers = exhaustedRow?.exhausted_users ?? 0;
    const convertedUsers = exhaustedRow?.converted_users ?? 0;

    // 5. 核心功能采用率（合并 live telemetry_events + 永久归档 telemetry_daily_feature_stats）
    const liveFeatureRows = this.db.prepare(`
      SELECT event_type, COUNT(DISTINCT user_id) AS users, COUNT(*) AS events
      FROM telemetry_events
      WHERE occurred_at >= ? AND occurred_at <= ? AND event_type != 'daily_active'
      GROUP BY event_type
    `).all(fromIso, toIso) as Array<{ event_type: string; users: number; events: number }>;
    const liveFeatureMap = new Map(liveFeatureRows.map((row) => [row.event_type, row]));

    const minLiveEventRow = this.db.prepare("SELECT MIN(day_utc) AS d FROM telemetry_events").get() as { d: string | null } | undefined;
    const minLiveDay = minLiveEventRow?.d ?? null;
    const archiveEndDay = minLiveDay
      ? (addUtcDays(minLiveDay, -1) < toDay ? addUtcDays(minLiveDay, -1) : toDay)
      : toDay;
    const archiveFeatureMap = new Map<string, { users: number; events: number }>();
    if (archiveEndDay >= fromDay) {
      const archRows = this.db.prepare(`
        SELECT event_type, MAX(users) AS users, SUM(events) AS events
        FROM telemetry_daily_feature_stats
        WHERE day_utc >= ? AND day_utc <= ?
        GROUP BY event_type
      `).all(fromDay, archiveEndDay) as Array<{ event_type: string; users: number; events: number }>;
      for (const ar of archRows) archiveFeatureMap.set(ar.event_type, { users: ar.users, events: ar.events });
    }
    // 分界日若在 [fromDay, toDay] 区间内，按 MAX(live, archive) 补足半天残缺
    const boundaryDayArchMap = new Map<string, { users: number; events: number }>();
    if (minLiveDay && minLiveDay >= fromDay && minLiveDay <= toDay) {
      const bRows = this.db.prepare(`
        SELECT event_type, users, events
        FROM telemetry_daily_feature_stats
        WHERE day_utc = ?
      `).all(minLiveDay) as Array<{ event_type: string; users: number; events: number }>;
      for (const br of bRows) boundaryDayArchMap.set(br.event_type, { users: br.users, events: br.events });
    }

    const featureAdoption = TELEMETRY_FEATURE_EVENT_TYPES.map((eventType) => {
      const live = liveFeatureMap.get(eventType);
      const arch = archiveFeatureMap.get(eventType);
      const bound = boundaryDayArchMap.get(eventType);
      const liveUsers = Math.max(live?.users ?? 0, bound?.users ?? 0);
      const liveEvents = Math.max(live?.events ?? 0, bound?.events ?? 0);
      const users = liveUsers + (arch?.users ?? 0);
      const events = liveEvents + (arch?.events ?? 0);
      return {
        eventType,
        users,
        events,
        adoptionRate: windowActiveUsers > 0 ? Math.min(1, users / windowActiveUsers) : 0,
      };
    });

    // 6. 构建日明细 + 多粒度聚合趋势序列（支持多年流畅展示）
    const seriesBuckets = new Map(bucketKeys.map((bucket) => [bucket, {
      bucket,
      dauSum: 0,
      dauDays: 0,
      dauMax: 0,
      newAccounts: 0,
      newEmailAccounts: 0,
      newGuestAccounts: 0,
      turns: 0,
      anomalyTurns: 0,
      d1Cohort: 0,
      d1Retained: 0,
      d7Cohort: 0,
      d7Retained: 0,
    }]));

    const resolvedDaily = dates.map((date) => {
      const roll = rollupByDay.get(date);
      const liveDau = activeUsersByDay.get(date)?.size ?? 0;
      const dayDau = Math.max(liveDau, roll?.dau ?? 0);
      const dayTurns = Math.max(turnsByDay.get(date) ?? 0, roll?.turns ?? 0);
      const dayAnomalies = Math.max(anomalyTurnsByDay.get(date) ?? 0, roll?.anomaly_turns ?? 0);
      const dayNew = newAccountsByDay.get(date) ?? 0;
      const dayNewEmail = newEmailByDay.get(date) ?? 0;
      const dayNewGuest = newGuestByDay.get(date) ?? 0;

      const bKey = bucketKeyForDay(date, granularity);
      const sb = seriesBuckets.get(bKey);
      if (sb) {
        sb.dauSum += dayDau;
        sb.dauDays += 1;
        if (dayDau > sb.dauMax) sb.dauMax = dayDau;
        sb.newAccounts += dayNew;
        sb.newEmailAccounts += dayNewEmail;
        sb.newGuestAccounts += dayNewGuest;
        sb.turns += dayTurns;
        sb.anomalyTurns += dayAnomalies;
        const d1 = d1ByDay.get(date);
        if (d1) { sb.d1Cohort += d1.cohort; sb.d1Retained += d1.retained; }
        const d7 = d7ByDay.get(date);
        if (d7) { sb.d7Cohort += d7.cohort; sb.d7Retained += d7.retained; }
      }

      return { date, dau: dayDau, newAccounts: dayNew, turns: dayTurns };
    });

    const series: AdminAnalyticsSeriesPoint[] = bucketKeys.map((bucket) => {
      const sb = seriesBuckets.get(bucket)!;
      return {
        bucket,
        label: granularity === "week" ? `${bucket} 周` : bucket,
        dau: granularity === "day" ? sb.dauMax : (sb.dauDays > 0 ? Math.round((sb.dauSum / sb.dauDays) * 10) / 10 : 0),
        newAccounts: sb.newAccounts,
        newEmailAccounts: sb.newEmailAccounts,
        newGuestAccounts: sb.newGuestAccounts,
        turns: sb.turns,
        anomalyTurns: sb.anomalyTurns,
        d1Rate: sb.d1Cohort > 0 ? sb.d1Retained / sb.d1Cohort : null,
        d7Rate: sb.d7Cohort > 0 ? sb.d7Retained / sb.d7Cohort : null,
      };
    });

    return {
      days: daySpan,
      range,
      granularity,
      earliestDataDate,
      from: fromIso,
      to: toIso,
      funnel: {
        totalAccounts,
        estimatedUniqueDevices,
        activeQuestionUsers,
        multiTurnUsers,
        emailOrPersonalKeyUsers,
        emailUsers,
        personalKeyUsers,
      },
      engagement: {
        dau,
        wau,
        mau,
        dauMauRatio,
        windowActiveUsers,
        singleTurnUsers,
        totalQuestionUsersInWindow,
        singleTurnBounceRate,
        nextDayRetention: {
          cohortUsers: d1Cohort,
          retainedUsers: d1Retained,
          rate: d1Cohort > 0 ? d1Retained / d1Cohort : null,
        },
        day7Retention: {
          cohortUsers: d7Cohort,
          retainedUsers: d7Retained,
          rate: d7Cohort > 0 ? d7Retained / d7Cohort : null,
        },
        day30Retention: {
          cohortUsers: d30Cohort,
          retainedUsers: d30Retained,
          rate: d30Cohort > 0 ? d30Retained / d30Cohort : null,
        },
        exhaustedToPersonalKey: {
          exhaustedUsers,
          convertedUsers,
          rate: exhaustedUsers > 0 ? convertedUsers / exhaustedUsers : null,
        },
      },
      dailySeries: resolvedDaily.slice(-60),
      series,
      featureAdoption,
      ...(options.antiAbuseDecisions ? { antiAbuseDecisions: options.antiAbuseDecisions } : {}),
      ...(options.callStatusBreakdown ? { callStatusBreakdown: options.callStatusBreakdown } : {}),
    };
  }

  close(): void {
    if (this.closed) return;
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = undefined;
    }
    if (this.startupPruneTimer) {
      clearTimeout(this.startupPruneTimer);
      this.startupPruneTimer = undefined;
    }
    if (this.immediateFlushHandle) {
      clearImmediate(this.immediateFlushHandle);
      this.immediateFlushHandle = undefined;
    }
    try {
      this.flush({ force: true });
    } catch (error) {
      this.onError?.(error);
    } finally {
      this.closed = true;
      try {
        this.db.close();
      } catch {
        // Ignore already-closed handle errors.
      }
    }
  }
}
