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
  type AdminConversationItem,
  type AdminConversationsPage,
  type TelemetryAnomalyFlag,
  type TelemetryEventType,
  type TelemetryFundingSource,
  type TelemetryTurnStatus,
} from "@clew/capture-contracts";
import { sanitizeSensitiveText } from "@clew/model-gateway";
import { WebsiteError } from "./accounts.js";

export const PROMPT_MAX_BYTES = 16 * 1024;
export const RESPONSE_MAX_BYTES = 32 * 1024;
export const DEFAULT_TELEMETRY_RETENTION_DAYS = 90;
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
  const preScrubbed = scrubExtraSecrets(raw);
  const base = sanitizeSensitiveText(preScrubbed, Math.max(maxLength, 16));
  const scrubbed = scrubExtraSecrets(base);
  const finalText = options.maskEmails ? maskInlineEmails(scrubbed) : scrubbed;
  if (finalText.length <= maxLength) return finalText;
  return maxLength > 3 ? `${finalText.slice(0, maxLength - 3)}...` : finalText.slice(0, maxLength);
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
  const preScrubbed = scrubExtraSecrets(typeof input === "string" ? input : "");
  const lines = preScrubbed.split(/\r?\n/);
  const cleanedLines: string[] = [];
  let accumulatedBytes = 0;
  let truncated = false;
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    const cleaned = rawLine.length === 0
      ? ""
      : scrubExtraSecrets(sanitizeSensitiveText(rawLine, rawLine.length + 64));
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
  from?: string;
  to?: string;
  userId?: string;
  query?: string;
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
  if (typeof rawOption === "number" && Number.isFinite(rawOption) && rawOption >= 1) {
    return Math.min(3650, Math.floor(rawOption));
  }
  const envRaw = process.env.CLEW_TELEMETRY_RETENTION_DAYS?.trim();
  if (envRaw) {
    const parsed = Number(envRaw);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 3650) {
      return parsed;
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
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (turnCount > 0) {
        const upsertTurn = this.db.prepare(`
          INSERT INTO telemetry_turns(
            id, user_id, session_id, node_id, task_id, generation_attempt,
            purpose, funding_source, model, submitted_at, first_byte_at, completed_at,
            latency_ms, ttft_ms, status, prompt_text, prompt_truncated,
            response_text, response_truncated, is_stopped, is_regenerated,
            is_quota_stopped, is_failed, is_tools_degraded, is_slow, has_anomaly, created_at
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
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
            has_anomaly = excluded.has_anomaly
        `);
        for (const t of turns) {
          upsertTurn.run(
            t.id, t.user_id, t.session_id, t.node_id, t.task_id, t.generation_attempt,
            t.purpose, t.funding_source, t.model, t.submitted_at, t.first_byte_at, t.completed_at,
            t.latency_ms, t.ttft_ms, t.status, t.prompt_text, t.prompt_truncated,
            t.response_text, t.response_truncated, t.is_stopped, t.is_regenerated,
            t.is_quota_stopped, t.is_failed, t.is_tools_degraded, t.is_slow, t.has_anomaly, t.created_at,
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
      this.turnQueue = [];
      this.eventQueue = [];
      this.consecutiveFlushFailures = 0;
      this.nextFlushAllowedAtMs = 0;
      return { flushedTurns: turnCount, flushedEvents: eventCount };
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // 保留原始 SQLite 异常（如 SQLITE_BUSY / SQLITE_FULL），避免无活跃事务时 ROLLBACK 覆盖真实错误。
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

  pruneExpired(now: Date = new Date()): { deletedTurns: number; deletedEvents: number; reclaimedPages: number } {
    if (this.closed) return { deletedTurns: 0, deletedEvents: 0, reclaimedPages: 0 };
    const cutoffIso = new Date(now.getTime() - this.retentionDays * 86_400_000).toISOString();
    const DELETE_BATCH_LIMIT = 1_000;
    const MAX_BATCHES_PER_TICK = 10;
    let deletedTurns = 0;
    let deletedEvents = 0;

    for (let batch = 0; batch < MAX_BATCHES_PER_TICK; batch += 1) {
      let batchTurns = 0;
      let batchEvents = 0;
      this.db.exec("BEGIN IMMEDIATE");
      try {
        batchTurns = Number(
          this.db.prepare(
            "DELETE FROM telemetry_turns WHERE id IN (SELECT id FROM telemetry_turns WHERE submitted_at < ? LIMIT ?)",
          ).run(cutoffIso, DELETE_BATCH_LIMIT).changes,
        );
        batchEvents = Number(
          this.db.prepare(
            "DELETE FROM telemetry_events WHERE id IN (SELECT id FROM telemetry_events WHERE occurred_at < ? LIMIT ?)",
          ).run(cutoffIso, DELETE_BATCH_LIMIT).changes,
        );
        this.db.exec("COMMIT");
      } catch (error) {
        try { this.db.exec("ROLLBACK"); } catch { /* preserve original error */ }
        throw error;
      }
      deletedTurns += batchTurns;
      deletedEvents += batchEvents;
      if (batchTurns < DELETE_BATCH_LIMIT && batchEvents < DELETE_BATCH_LIMIT) break;
    }

    // 独立于本次是否刚删过期行：每次巡检检测 freelist_count，存在空页即做非阻塞增量回收（每次最多 4000 页 ≈ 16 MiB），
    // 确保账号注销或调短保留期腾出的空页持续归还操作系统，严禁在线全库压缩。
    const beforeFree = (this.db.prepare("PRAGMA freelist_count;").get() as { freelist_count?: number } | undefined)?.freelist_count ?? 0;
    let reclaimedPages = 0;
    if (beforeFree > 0) {
      const targetPages = Math.min(beforeFree, 4_000);
      this.db.exec(`PRAGMA incremental_vacuum(${targetPages});`);
      const afterFree = (this.db.prepare("PRAGMA freelist_count;").get() as { freelist_count?: number } | undefined)?.freelist_count ?? 0;
      reclaimedPages = Math.max(0, beforeFree - afterFree);
    }
    return { deletedTurns, deletedEvents, reclaimedPages };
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
            is_quota_stopped, is_failed, is_tools_degraded, is_slow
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
            is_quota_stopped, is_failed, is_tools_degraded, is_slow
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
    };
  }

  listConversations(accountsDb: DatabaseSync, options: ConversationListFilters = {}): AdminConversationsPage {
    this.safeForceFlush();
    const limit = options.limit ?? 30;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new WebsiteError(400, "invalid_request", "limit 必须在 1 到 100 之间。");
    }
    if (options.fundingSource !== undefined && !VALID_FUNDING_SET.has(options.fundingSource)) {
      throw new WebsiteError(400, "invalid_request", "fundingSource 参数无效。");
    }
    if (options.anomaly !== undefined && options.anomaly !== "any" && !VALID_ANOMALY_SET.has(options.anomaly)) {
      throw new WebsiteError(400, "invalid_request", "anomaly 参数无效。");
    }
    const cursor = options.cursor ? decodeConversationCursor(options.cursor) : undefined;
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
      clauses.push(
        "(INSTR(LOWER(prompt_text), ?) > 0 OR INSTR(LOWER(response_text), ?) > 0 OR INSTR(LOWER(model), ?) > 0 OR INSTR(LOWER(task_id), ?) > 0 OR INSTR(LOWER(user_id), ?) > 0)",
      );
      params.push(q, q, q, q, q);
    }

    const whereSql = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const total = (this.db.prepare(`SELECT COUNT(*) AS n FROM telemetry_turns ${whereSql}`).get(...params) as { n: number }).n;

    const pageClauses = [...clauses];
    const pageParams = [...params];
    if (cursor) {
      pageClauses.push("(submitted_at < ? OR (submitted_at = ? AND id < ?))");
      pageParams.push(cursor.submittedAt, cursor.submittedAt, cursor.id);
    }
    const pageWhereSql = pageClauses.length ? `WHERE ${pageClauses.join(" AND ")}` : "";

    const rows = this.db.prepare(`
      SELECT
        id, user_id, session_id, node_id, task_id, generation_attempt,
        purpose, funding_source, model, submitted_at, first_byte_at, completed_at,
        latency_ms, ttft_ms, status, prompt_text, prompt_truncated,
        response_text, response_truncated, is_stopped, is_regenerated,
        is_quota_stopped, is_failed, is_tools_degraded, is_slow
      FROM telemetry_turns
      ${pageWhereSql}
      ORDER BY submitted_at DESC, id DESC
      LIMIT ?
    `).all(...pageParams, limit + 1) as Array<{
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
    }>;

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const last = pageRows.at(-1);
    const nextCursor = hasMore && last
      ? encodeConversationCursor({ v: 1, submittedAt: last.submitted_at, id: last.id })
      : null;

    const userIds = [...new Set(pageRows.map((row) => row.user_id))];
    const accountInfo = new Map<string, { accountType: "email" | "guest" | "deleted"; email: string | null }>();
    if (userIds.length > 0) {
      const placeholders = userIds.map(() => "?").join(", ");
      const accountRows = accountsDb.prepare(`
        SELECT
          a.user_id AS userId,
          a.status AS status,
          u.email AS email,
          COALESCE(u.emailVerified, 0) AS emailVerified
        FROM website_accounts a
        LEFT JOIN "user" u ON u.id = a.user_id
        WHERE a.user_id IN (${placeholders})
      `).all(...userIds) as Array<{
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
    }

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
      };
    });

    return { items, total, nextCursor, hasMore };
  }

  analytics(accountsDb: DatabaseSync, options: { days: 7 | 30; now?: Date }): AdminAnalyticsReport {
    this.safeForceFlush();
    const now = options.now ?? new Date();
    const toIso = now.toISOString();
    const todayUtc = toIso.slice(0, 10);
    const dates: string[] = [];
    for (let i = options.days - 1; i >= 0; i -= 1) {
      dates.push(addUtcDays(todayUtc, -i));
    }
    const fromDay = dates[0]!;
    const fromIso = `${fromDay}T00:00:00.000Z`;
    const wauFromDay = addUtcDays(todayUtc, -6);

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
      if (hasEmail) emailUsers += 1;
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

    // 2. 问答分布与单轮即走率（admin-telemetry.sqlite）
    const windowTurnCountsByUser = new Map<string, number>();
    const turnsByDay = new Map<string, number>();
    const turnIter = this.db.prepare(`
      SELECT user_id, substr(submitted_at, 1, 10) AS day_utc
      FROM telemetry_turns
      WHERE submitted_at >= ? AND submitted_at <= ?
    `).iterate(fromIso, toIso) as IterableIterator<{ user_id: string; day_utc: string }>;
    for (const row of turnIter) {
      windowTurnCountsByUser.set(row.user_id, (windowTurnCountsByUser.get(row.user_id) ?? 0) + 1);
      turnsByDay.set(row.day_utc, (turnsByDay.get(row.day_utc) ?? 0) + 1);
    }

    // 纳入已注销用户的匿名日计数，保持趋势图总轮次不因合规清正文而失真。
    const deletedDayRows = this.db.prepare(
      "SELECT day_utc, deleted_turns FROM telemetry_daily_deleted_turns WHERE day_utc >= ? AND day_utc <= ?",
    ).all(fromDay, todayUtc) as Array<{ day_utc: string; deleted_turns: number }>;
    for (const row of deletedDayRows) {
      turnsByDay.set(row.day_utc, (turnsByDay.get(row.day_utc) ?? 0) + row.deleted_turns);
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

    // 3. DAU / WAU / 留存（D1 & D7）与活跃日序列
    const retentionScanFromDay = addUtcDays(todayUtc, -(Math.max(options.days, 14) + 7));
    const activeDaysByUser = new Map<string, Set<string>>();
    const activeUsersByDay = new Map<string, Set<string>>();
    const recordActivity = (userId: string, dayUtc: string) => {
      let daysSet = activeDaysByUser.get(userId);
      if (!daysSet) {
        daysSet = new Set();
        activeDaysByUser.set(userId, daysSet);
      }
      daysSet.add(dayUtc);
      if (dayUtc >= fromDay && dayUtc <= todayUtc) {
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
    ).iterate(retentionScanFromDay, todayUtc) as IterableIterator<{ user_id: string; day_utc: string }>;
    for (const row of eventDayIter) {
      recordActivity(row.user_id, row.day_utc);
    }
    const turnDayIter = this.db.prepare(
      "SELECT DISTINCT user_id, substr(submitted_at, 1, 10) AS day_utc FROM telemetry_turns WHERE submitted_at >= ? AND submitted_at <= ?",
    ).iterate(`${retentionScanFromDay}T00:00:00.000Z`, toIso) as IterableIterator<{ user_id: string; day_utc: string }>;
    for (const row of turnDayIter) {
      recordActivity(row.user_id, row.day_utc);
    }

    const dau = activeUsersByDay.get(todayUtc)?.size ?? 0;
    const wauSet = new Set<string>();
    const windowActiveSet = new Set<string>();
    for (const [uid, daysSet] of activeDaysByUser) {
      for (const d of daysSet) {
        if (d >= wauFromDay && d <= todayUtc) wauSet.add(uid);
        if (d >= fromDay && d <= todayUtc) windowActiveSet.add(uid);
      }
    }
    const wau = wauSet.size;
    const windowActiveUsers = windowActiveSet.size;

    // 计算全保留期内的用户真实首次活跃日，避免 40 天前老用户回流被误算进近 7/30 天新用户 D1/D7 留存队列。
    const trueFirstDayByUser = new Map<string, string>();
    const updateTrueFirstDay = (userId: string, dayUtc: string) => {
      const prev = trueFirstDayByUser.get(userId);
      if (!prev || dayUtc < prev) trueFirstDayByUser.set(userId, dayUtc);
    };
    const allEventFirstRows = this.db.prepare(
      "SELECT user_id, MIN(day_utc) AS first_day FROM telemetry_events WHERE day_utc <= ? GROUP BY user_id",
    ).all(todayUtc) as Array<{ user_id: string; first_day: string }>;
    for (const row of allEventFirstRows) {
      if (row.first_day) updateTrueFirstDay(row.user_id, row.first_day);
    }
    const allTurnFirstRows = this.db.prepare(
      "SELECT user_id, MIN(substr(submitted_at, 1, 10)) AS first_day FROM telemetry_turns WHERE submitted_at <= ? GROUP BY user_id",
    ).all(toIso) as Array<{ user_id: string; first_day: string }>;
    for (const row of allTurnFirstRows) {
      if (row.first_day) updateTrueFirstDay(row.user_id, row.first_day);
    }

    const d1CutoffDay = addUtcDays(todayUtc, -1);
    const d7CutoffDay = addUtcDays(todayUtc, -7);
    const d7CohortStartDay = options.days === 7 ? addUtcDays(fromDay, -7) : fromDay;
    let d1Cohort = 0;
    let d1Retained = 0;
    let d7Cohort = 0;
    let d7Retained = 0;
    for (const [uid, daysSet] of activeDaysByUser) {
      const firstDay = trueFirstDayByUser.get(uid);
      if (!firstDay) continue;
      if (firstDay >= fromDay && firstDay <= d1CutoffDay) {
        d1Cohort += 1;
        if (daysSet.has(addUtcDays(firstDay, 1))) d1Retained += 1;
      }
      if (firstDay >= d7CohortStartDay && firstDay <= d7CutoffDay) {
        d7Cohort += 1;
        if (daysSet.has(addUtcDays(firstDay, 7))) d7Retained += 1;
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

    // 5. 核心功能采用率（admin-telemetry.sqlite）
    const featureRows = this.db.prepare(`
      SELECT event_type, COUNT(DISTINCT user_id) AS users, COUNT(*) AS events
      FROM telemetry_events
      WHERE occurred_at >= ? AND occurred_at <= ? AND event_type != 'daily_active'
      GROUP BY event_type
    `).all(fromIso, toIso) as Array<{ event_type: string; users: number; events: number }>;
    const featureMap = new Map(featureRows.map((row) => [row.event_type, row]));
    const featureAdoption = TELEMETRY_FEATURE_EVENT_TYPES.map((eventType) => {
      const hit = featureMap.get(eventType);
      const users = hit?.users ?? 0;
      const events = hit?.events ?? 0;
      return {
        eventType,
        users,
        events,
        adoptionRate: windowActiveUsers > 0 ? users / windowActiveUsers : 0,
      };
    });

    const dailySeries = dates.map((date) => ({
      date,
      dau: activeUsersByDay.get(date)?.size ?? 0,
      newAccounts: newAccountsByDay.get(date) ?? 0,
      turns: turnsByDay.get(date) ?? 0,
    }));

    return {
      days: options.days,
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
        exhaustedToPersonalKey: {
          exhaustedUsers,
          convertedUsers,
          rate: exhaustedUsers > 0 ? convertedUsers / exhaustedUsers : null,
        },
      },
      dailySeries,
      featureAdoption,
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
