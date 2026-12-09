import { lstat } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import type { AdminDiagnosticBundle } from "@clew/capture-contracts";
import { defaultDataPaths } from "../store.js";
import { WebsiteError, type WebsiteAccount, type WebsiteAccounts } from "./accounts.js";
import type { WebsiteBilling } from "./billing.js";
import type { WebsiteRuntimes } from "./runtimes.js";
import {
  PROMPT_MAX_BYTES,
  RESPONSE_MAX_BYTES,
  deepSanitizeDiagnosticValue,
  formatMaskedAccountLabel,
  sanitizeAuditMultilineText,
  sanitizeAuditText,
  type WebsiteTelemetry,
} from "./telemetry.js";

const MAX_PARAM_LEN = 128;
const MAX_PROCESS_STEPS = 80;
const MAX_LIFECYCLE_EVENTS = 80;

function validateLookupId(raw: string | undefined, name: string): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_PARAM_LEN || /[\x00-\x1f\x7f\\/]/.test(trimmed)) {
    throw new WebsiteError(400, "invalid_request", `${name} 参数无效。`);
  }
  return trimmed;
}

function safeDurationMs(startIso: string | null | undefined, endIso: string | null | undefined): number | null {
  if (!startIso || !endIso) return null;
  const s = Date.parse(startIso);
  const e = Date.parse(endIso);
  if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) return null;
  return Math.round(e - s);
}

function safeJsonParse(raw: string | null | undefined): Record<string, any> | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, any>)
      : null;
  } catch {
    return null;
  }
}

function resolveAuditThinkingValue(
  execIntent: Record<string, any> | undefined,
  fallbackTaskJson?: Record<string, any>,
): string | null {
  const controlValue = execIntent?.thinking?.control?.value;
  if (typeof controlValue === "string" && controlValue.trim()) {
    return sanitizeAuditText(controlValue, 40);
  }
  if (fallbackTaskJson) {
    if (typeof fallbackTaskJson.thinking === "string" && fallbackTaskJson.thinking.trim()) {
      return sanitizeAuditText(fallbackTaskJson.thinking, 40);
    }
    if (fallbackTaskJson.thinkingEnabled !== undefined) {
      return sanitizeAuditText(String(Boolean(fallbackTaskJson.thinkingEnabled)), 40);
    }
  }
  if (typeof execIntent?.thinking?.applied === "boolean") {
    return sanitizeAuditText(String(execIntent.thinking.applied), 40);
  }
  return null;
}

function projectAuditProcessSteps(
  rawSteps: unknown,
): NonNullable<AdminDiagnosticBundle["executionSnapshot"]>["processSteps"] {
  if (!Array.isArray(rawSteps) || !rawSteps.length) return [];
  const result: NonNullable<AdminDiagnosticBundle["executionSnapshot"]>["processSteps"] = [];
  for (let idx = 0; idx < rawSteps.length && result.length < MAX_PROCESS_STEPS; idx += 1) {
    const raw = rawSteps[idx];
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Record<string, any>;
    const sj = typeof row.record_json === "string" ? (safeJsonParse(row.record_json) ?? {}) : row;
    const rawKind = typeof row.kind === "string" ? row.kind : typeof sj.kind === "string" ? sj.kind : "";
    const rawStatus = typeof row.status === "string" ? row.status : typeof sj.status === "string" ? sj.status : "";
    if (!rawKind || !rawStatus) continue;
    const seq = typeof row.seq === "number" && Number.isFinite(row.seq)
      ? Math.trunc(row.seq)
      : typeof sj.seq === "number" && Number.isFinite(sj.seq)
        ? Math.trunc(sj.seq)
        : idx;
    const toolName = typeof sj.toolName === "string" ? sanitizeAuditText(sj.toolName, 80, { maskEmails: true }) : undefined;
    const label = typeof sj.label === "string"
      ? sanitizeAuditText(sj.label, 160, { maskEmails: true })
      : typeof sj.title === "string"
        ? sanitizeAuditText(sj.title, 160, { maskEmails: true })
        : undefined;
    const summary = typeof sj.summary === "string"
      ? sanitizeAuditText(sj.summary, 320, { maskEmails: true })
      : typeof sj.display?.detail === "string"
        ? sanitizeAuditText(sj.display.detail, 320, { maskEmails: true })
        : rawKind === "commentary" && typeof sj.text === "string" && sj.text.trim()
          ? sanitizeAuditText(sj.text, 320, { maskEmails: true })
          : undefined;
    result.push({
      seq,
      kind: sanitizeAuditText(rawKind, 40),
      status: sanitizeAuditText(rawStatus, 32),
      ...(toolName ? { toolName } : {}),
      ...(label ? { label } : {}),
      ...(summary ? { summary } : {}),
      ...(typeof sj.startedAt === "string" ? { startedAt: sj.startedAt } : {}),
      ...(typeof sj.completedAt === "string" ? { completedAt: sj.completedAt } : {}),
    });
  }
  return result;
}

function readShortLivedUserExecutionSnapshot(
  dbPath: string,
  taskId: string,
): AdminDiagnosticBundle["executionSnapshot"] {
  let userDb: DatabaseSync | undefined;
  try {
    userDb = new DatabaseSync(dbPath, { readOnly: true, timeout: 3000 });
    userDb.exec("PRAGMA query_only = ON; PRAGMA cache_size = -1000; PRAGMA mmap_size = 0;");

    const tables = new Set(
      (userDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
        .map((row) => row.name),
    );

    if (tables.has("research_tasks")) {
      const taskRow = userDb.prepare(
        "SELECT id, session_id, input_message_id, output_message_id, status, created_at, updated_at, record_json FROM research_tasks WHERE id = ? LIMIT 1",
      ).get(taskId) as {
        id: string;
        session_id: string;
        input_message_id: string;
        output_message_id: string;
        status: string;
        created_at: string;
        updated_at: string;
        record_json: string;
      } | undefined;

      if (taskRow) {
        const taskJson = safeJsonParse(taskRow.record_json) ?? {};
        const nodeId = typeof taskJson.nodeId === "string" ? taskJson.nodeId : taskRow.session_id;
        const generationAttempt = typeof taskJson.generationAttempt === "number" && Number.isInteger(taskJson.generationAttempt)
          ? taskJson.generationAttempt
          : 1;

        let nodeKind: string | null = null;
        if (tables.has("research_nodes") && nodeId) {
          const nodeRow = userDb.prepare("SELECT record_json FROM research_nodes WHERE id = ? LIMIT 1").get(nodeId) as { record_json: string } | undefined;
          const nodeJson = safeJsonParse(nodeRow?.record_json);
          if (nodeJson) {
            nodeKind = typeof nodeJson.nodeKind === "string"
              ? nodeJson.nodeKind
              : nodeJson.forkOrigin
                ? "fork"
                : !nodeJson.parentNodeId
                  ? "root"
                  : nodeJson.originSelectionId
                    ? "focus"
                    : "divergent";
          }
        }

        let promptPreview: string | null = null;
        let promptTruncated = false;
        let responsePreview: string | null = null;
        let responseTruncated = false;
        let toolsDegradedNotice: string | null = null;
        if (tables.has("research_messages")) {
          const inputRow = userDb.prepare("SELECT record_json FROM research_messages WHERE id = ? LIMIT 1").get(taskRow.input_message_id) as { record_json: string } | undefined;
          const outputRow = userDb.prepare("SELECT record_json FROM research_messages WHERE id = ? LIMIT 1").get(taskRow.output_message_id) as { record_json: string } | undefined;
          const inputJson = safeJsonParse(inputRow?.record_json);
          const outputJson = safeJsonParse(outputRow?.record_json);
          if (typeof inputJson?.content === "string") {
            const p = sanitizeAuditMultilineText(inputJson.content, PROMPT_MAX_BYTES, { maskEmails: true });
            promptPreview = p.text;
            promptTruncated = p.truncated;
          }
          if (typeof outputJson?.content === "string") {
            const r = sanitizeAuditMultilineText(outputJson.content, RESPONSE_MAX_BYTES, { maskEmails: true });
            responsePreview = r.text;
            responseTruncated = r.truncated;
          }
          if (typeof outputJson?.toolsDegradedNotice === "string" && outputJson.toolsDegradedNotice.trim()) {
            toolsDegradedNotice = sanitizeAuditText(outputJson.toolsDegradedNotice, 240, { maskEmails: true });
          }
        }

        let processSteps: NonNullable<AdminDiagnosticBundle["executionSnapshot"]>["processSteps"] = [];
        if (tables.has("research_message_process_steps") && taskRow.output_message_id) {
          const stepRows = userDb.prepare(`
            SELECT seq, kind, status, created_at, updated_at, record_json
            FROM research_message_process_steps
            WHERE message_id = ? AND generation_attempt = ?
            ORDER BY seq ASC
            LIMIT ?
          `).all(taskRow.output_message_id, generationAttempt, MAX_PROCESS_STEPS) as Array<{
            seq: number;
            kind: string;
            status: string;
            created_at?: string;
            updated_at?: string;
            record_json: string;
          }>;
          processSteps = projectAuditProcessSteps(stepRows);
        }

        const lifecycleEvents: NonNullable<AdminDiagnosticBundle["executionSnapshot"]>["lifecycleEvents"] = [];
        if (tables.has("research_task_events")) {
          const evRows = userDb.prepare(`
            SELECT sequence, event_type, created_at, data_json
            FROM research_task_events
            WHERE task_id = ? AND event_type NOT IN ('delta', 'process_step_delta', 'reasoning_delta')
            ORDER BY sequence ASC
            LIMIT ?
          `).all(taskId, MAX_LIFECYCLE_EVENTS) as Array<{
            sequence: number;
            event_type: string;
            created_at: string;
            data_json: string;
          }>;
          for (const ev of evRows) {
            const ej = safeJsonParse(ev.data_json);
            let summary: string | undefined;
            if (ej) {
              if (typeof ej.stage === "string") {
                summary = `${ej.stage}:${typeof ej.status === "string" ? ej.status : ""}${typeof ej.reasonCode === "string" ? ` (${ej.reasonCode})` : ""}`;
              } else if (typeof ej.code === "string" || typeof ej.message === "string") {
                summary = [ej.code, ej.message].filter((v) => typeof v === "string" && v).join(": ");
              } else if (typeof ej.status === "string") {
                summary = ej.status;
              }
            }
            lifecycleEvents.push({
              sequence: ev.sequence,
              eventType: sanitizeAuditText(ev.event_type, 64),
              createdAt: ev.created_at,
              ...(summary ? { summary: sanitizeAuditText(summary, 240, { maskEmails: true }) } : {}),
            });
          }
        }

        const execIntent = taskJson.executionIntent as Record<string, any> | undefined;
        const provider = typeof execIntent?.model?.provider === "string"
          ? execIntent.model.provider
          : typeof taskJson.provider === "string"
            ? taskJson.provider
            : null;
        const model = typeof execIntent?.model?.model === "string"
          ? execIntent.model.model
          : typeof taskJson.model === "string"
            ? taskJson.model
            : null;
        const thinking = resolveAuditThinkingValue(execIntent, taskJson);
        const webSearchMode = typeof execIntent?.webSearch?.mode === "string"
          ? execIntent.webSearch.mode
          : typeof taskJson.webSearchMode === "string"
            ? taskJson.webSearchMode
            : null;
        const webSearchRoute = typeof execIntent?.webSearch?.route === "string"
          ? execIntent.webSearch.route
          : null;
        const errorObj = taskJson.error && typeof taskJson.error === "object"
          ? {
              code: sanitizeAuditText(taskJson.error.code ?? "error", 64, { maskEmails: true }),
              message: sanitizeAuditText(taskJson.error.message ?? "", 320, { maskEmails: true }),
            }
          : null;

        return {
          source: "research_task",
          sessionId: taskRow.session_id,
          nodeId,
          nodeKind,
          taskId: taskRow.id,
          status: sanitizeAuditText(taskRow.status, 32),
          generationAttempt,
          provider: provider ? sanitizeAuditText(provider, 80) : null,
          model: model ? sanitizeAuditText(model, 120) : null,
          thinking: thinking ? sanitizeAuditText(thinking, 40) : null,
          webSearchMode: webSearchMode ? sanitizeAuditText(webSearchMode, 40) : null,
          webSearchRoute: webSearchRoute ? sanitizeAuditText(webSearchRoute, 40) : null,
          quotaStopped: taskJson.completionMetadata?.quotaStopped === true,
          toolsDegradedNotice,
          error: errorObj,
          promptPreview,
          promptTruncated,
          responsePreview,
          responseTruncated,
          processSteps,
          lifecycleEvents,
        };
      }
    }

    if (tables.has("research_term_previews")) {
      const previewRow = userDb.prepare(
        "SELECT id, session_id, node_id, status, content, provider, model, record_json FROM research_term_previews WHERE id = ? LIMIT 1",
      ).get(taskId) as {
        id: string;
        session_id: string;
        node_id: string;
        status: string;
        content: string;
        provider: string | null;
        model: string | null;
        record_json: string;
      } | undefined;
      if (previewRow) {
        const pj = safeJsonParse(previewRow.record_json) ?? {};
        const promptRaw = typeof pj.answerInput?.question === "string" && pj.answerInput.question.trim()
          ? pj.answerInput.question
          : typeof pj.marker?.text === "string" && pj.marker.text.trim()
            ? pj.marker.text
            : "";
        const p = promptRaw ? sanitizeAuditMultilineText(promptRaw, PROMPT_MAX_BYTES, { maskEmails: true }) : null;
        const r = sanitizeAuditMultilineText(previewRow.content ?? "", RESPONSE_MAX_BYTES, { maskEmails: true });
        const previewAttempt = typeof pj.generationAttempt === "number" && Number.isInteger(pj.generationAttempt) && pj.generationAttempt >= 1
          ? pj.generationAttempt
          : 1;
        const previewProvider = typeof pj.executionIntent?.model?.provider === "string"
          ? pj.executionIntent.model.provider
          : previewRow.provider;
        const previewModel = typeof pj.executionIntent?.model?.model === "string"
          ? pj.executionIntent.model.model
          : previewRow.model;
        return {
          source: "term_preview",
          sessionId: previewRow.session_id,
          nodeId: previewRow.node_id,
          nodeKind: null,
          taskId: previewRow.id,
          status: sanitizeAuditText(previewRow.status, 32),
          generationAttempt: previewAttempt,
          provider: previewProvider ? sanitizeAuditText(previewProvider, 80) : null,
          model: previewModel ? sanitizeAuditText(previewModel, 120) : null,
          thinking: resolveAuditThinkingValue(pj.executionIntent),
          webSearchMode: typeof pj.executionIntent?.webSearch?.mode === "string" ? sanitizeAuditText(pj.executionIntent.webSearch.mode, 40) : null,
          webSearchRoute: typeof pj.executionIntent?.webSearch?.route === "string" ? sanitizeAuditText(pj.executionIntent.webSearch.route, 40) : null,
          quotaStopped: pj.completionMetadata?.quotaStopped === true,
          toolsDegradedNotice: null,
          error: pj.error && typeof pj.error === "object"
            ? {
                code: sanitizeAuditText(pj.error.code ?? "error", 64, { maskEmails: true }),
                message: sanitizeAuditText(pj.error.message ?? "", 320, { maskEmails: true }),
              }
            : null,
          promptPreview: p ? p.text : null,
          promptTruncated: p ? p.truncated : false,
          responsePreview: r.text,
          responseTruncated: r.truncated,
          processSteps: projectAuditProcessSteps(pj.processSteps),
          lifecycleEvents: [],
        };
      }
    }

    if (tables.has("research_document_explanations")) {
      const expRow = userDb.prepare(
        "SELECT id, session_id, node_id, status, record_json FROM research_document_explanations WHERE id = ? LIMIT 1",
      ).get(taskId) as {
        id: string;
        session_id: string;
        node_id: string;
        status: string;
        record_json: string;
      } | undefined;
      if (expRow) {
        const ej = safeJsonParse(expRow.record_json) ?? {};
        const promptRaw = typeof ej.marker?.text === "string" && ej.marker.text.trim()
          ? ej.marker.text
          : "";
        const responseRaw = typeof ej.content === "string" ? ej.content : "";
        const p = promptRaw ? sanitizeAuditMultilineText(promptRaw, PROMPT_MAX_BYTES, { maskEmails: true }) : null;
        const r = responseRaw ? sanitizeAuditMultilineText(responseRaw, RESPONSE_MAX_BYTES, { maskEmails: true }) : null;
        const expProvider = typeof ej.executionIntent?.model?.provider === "string"
          ? ej.executionIntent.model.provider
          : typeof ej.model?.provider === "string"
            ? ej.model.provider
            : typeof ej.provider === "string"
              ? ej.provider
              : null;
        const expModel = typeof ej.executionIntent?.model?.model === "string"
          ? ej.executionIntent.model.model
          : typeof ej.model?.model === "string"
            ? ej.model.model
            : typeof ej.model === "string"
              ? ej.model
              : null;
        return {
          source: "document_explanation",
          sessionId: expRow.session_id,
          nodeId: expRow.node_id,
          nodeKind: null,
          taskId: expRow.id,
          status: sanitizeAuditText(expRow.status, 32),
          generationAttempt: 1,
          provider: expProvider ? sanitizeAuditText(expProvider, 80) : null,
          model: expModel ? sanitizeAuditText(expModel, 120) : null,
          thinking: resolveAuditThinkingValue(ej.executionIntent),
          webSearchMode: typeof ej.executionIntent?.webSearch?.mode === "string" ? sanitizeAuditText(ej.executionIntent.webSearch.mode, 40) : null,
          webSearchRoute: typeof ej.executionIntent?.webSearch?.route === "string" ? sanitizeAuditText(ej.executionIntent.webSearch.route, 40) : null,
          quotaStopped: ej.completionMetadata?.quotaStopped === true,
          toolsDegradedNotice: null,
          error: ej.error && typeof ej.error === "object"
            ? {
                code: sanitizeAuditText(ej.error.code ?? "error", 64, { maskEmails: true }),
                message: sanitizeAuditText(ej.error.message ?? "", 320, { maskEmails: true }),
              }
            : null,
          promptPreview: p ? p.text : null,
          promptTruncated: p ? p.truncated : false,
          responsePreview: r ? r.text : null,
          responseTruncated: r ? r.truncated : false,
          processSteps: projectAuditProcessSteps(ej.processSteps),
          lifecycleEvents: [],
        };
      }
    }

    return null;
  } finally {
    try {
      userDb?.close();
    } catch {
      // Unconditionally ignore close error on already-failed handle.
    }
  }
}

function projectSanitizedPhysicalRequest(raw: Record<string, any>): AdminDiagnosticBundle["physicalRequests"][number] {
  const usage = raw.usage && typeof raw.usage === "object" ? (raw.usage as Record<string, unknown>) : undefined;
  const inputTokens = typeof usage?.inputTokens === "number" && Number.isFinite(usage.inputTokens) ? usage.inputTokens : null;
  const cacheHitTokens = typeof usage?.inputCacheHitTokens === "number" && Number.isFinite(usage.inputCacheHitTokens) ? usage.inputCacheHitTokens : null;
  const cacheWriteTokens = typeof usage?.inputCacheWriteTokens === "number" && Number.isFinite(usage.inputCacheWriteTokens) ? usage.inputCacheWriteTokens : null;
  const outputTokens = typeof usage?.outputTokens === "number" && Number.isFinite(usage.outputTokens) ? usage.outputTokens : null;
  const cacheHitRate = inputTokens && inputTokens > 0 && cacheHitTokens !== null ? cacheHitTokens / inputTokens : null;
  const createdAt = typeof raw.createdAt === "string" ? raw.createdAt : null;
  const firstByteAt = typeof raw.firstByteAt === "string" ? raw.firstByteAt : null;
  const firstContentAt = typeof raw.firstContentAt === "string" ? raw.firstContentAt : null;
  const completedAt = typeof raw.completedAt === "string" ? raw.completedAt : null;
  return {
    physicalRequestId: sanitizeAuditText(raw.physicalRequestId ?? "", 128),
    workflowRunId: typeof raw.workflowRunId === "string" ? sanitizeAuditText(raw.workflowRunId, 128) : null,
    workflowStepId: typeof raw.workflowStepId === "string" ? sanitizeAuditText(raw.workflowStepId, 128) : null,
    purpose: typeof raw.purpose === "string" ? sanitizeAuditText(raw.purpose, 64) : null,
    fundingSource: typeof raw.fundingSource === "string" ? sanitizeAuditText(raw.fundingSource, 32) : null,
    authorizationChannel: typeof raw.authorizationChannel === "string" ? sanitizeAuditText(raw.authorizationChannel, 40) : null,
    providerId: typeof raw.providerId === "string" ? sanitizeAuditText(raw.providerId, 64) : null,
    requestedModel: typeof raw.requestedModel === "string" ? sanitizeAuditText(raw.requestedModel, 120) : null,
    resolvedModel: typeof raw.resolvedModel === "string" ? sanitizeAuditText(raw.resolvedModel, 120) : null,
    status: typeof raw.status === "string" ? sanitizeAuditText(raw.status, 40) : null,
    reasonCode: typeof raw.reasonCode === "string" ? sanitizeAuditText(raw.reasonCode, 80) : null,
    reasonDetail: typeof raw.reasonDetail === "string" ? sanitizeAuditText(raw.reasonDetail, 240, { maskEmails: true }) : null,
    createdAt,
    firstByteAt,
    firstContentAt,
    completedAt,
    latencyMs: safeDurationMs(createdAt, completedAt),
    ttftMs: safeDurationMs(createdAt, firstByteAt),
    inputTokens,
    cacheHitTokens,
    cacheWriteTokens,
    outputTokens,
    cacheHitRate,
    userChargedCny: typeof raw.userChargedCny === "number" && Number.isFinite(raw.userChargedCny) ? raw.userChargedCny : null,
    reservedCny: typeof raw.reservedCny === "number" && Number.isFinite(raw.reservedCny) ? raw.reservedCny : null,
    budgetClampedMaxTokens: typeof raw.budgetClampedMaxTokens === "number" && Number.isFinite(raw.budgetClampedMaxTokens) ? raw.budgetClampedMaxTokens : null,
    amountBasis: typeof raw.amountBasis === "string" ? sanitizeAuditText(raw.amountBasis, 48) : null,
  };
}

/**
 * 单条 AI 诊断包导出（严格单 userId 短生命周期只读连接，完全绕开 WebsiteRuntimes 8 槽位 LRU 池）：
 * 1. 验证目标账号存在且 dataKey 合法；
 * 2. 联查 admin-telemetry.sqlite 与 usage-audit.sqlite；
 * 3. 若用户 clew.sqlite 存在，仅对单个用户开只读短连接读取该单条任务快照并在 finally 立即 close()；
 * 4. 全对象递归脱敏，绝不泄露 API Key、Cookie、JWT、Session、.env 配置或邮箱明文。
 */
export async function exportAdminDiagnostics(deps: {
  accounts: WebsiteAccounts;
  billing: WebsiteBilling;
  telemetry: WebsiteTelemetry;
  runtimes: WebsiteRuntimes;
  userId?: string;
  taskId?: string;
  physicalRequestId?: string;
  generationAttempt?: number;
}): Promise<AdminDiagnosticBundle> {
  const userId = validateLookupId(deps.userId, "userId");
  const taskId = validateLookupId(deps.taskId, "taskId");
  const physicalRequestId = validateLookupId(deps.physicalRequestId, "physicalRequestId");
  const generationAttempt = deps.generationAttempt;
  if (generationAttempt !== undefined && (!Number.isInteger(generationAttempt) || generationAttempt < 1 || generationAttempt > 1000)) {
    throw new WebsiteError(400, "invalid_request", "generationAttempt 参数无效。");
  }

  if (!userId) {
    throw new WebsiteError(400, "invalid_request", "请提供目标 userId。");
  }
  if (!taskId && !physicalRequestId) {
    throw new WebsiteError(400, "invalid_request", "请提供 taskId 或 physicalRequestId。");
  }

  const account: WebsiteAccount | undefined = deps.accounts.get(userId);
  if (!account) {
    throw new WebsiteError(404, "not_found", "目标账号不存在。");
  }

  const accountRow = deps.accounts.database.prepare(`
    SELECT
      a.status AS status,
      COALESCE(a.has_personal_provider, 0) AS hasPersonalProvider,
      u.email AS email,
      COALESCE(u.emailVerified, 0) AS emailVerified
    FROM website_accounts a
    LEFT JOIN "user" u ON u.id = a.user_id
    WHERE a.user_id = ?
  `).get(userId) as {
    status: string;
    hasPersonalProvider: number;
    email: string | null;
    emailVerified: number;
  } | undefined;

  const accountType: "email" | "guest" | "deleted" =
    account.status === "deleted" || account.status === "deleting"
      ? "deleted"
      : accountRow?.emailVerified
        ? "email"
        : "guest";
  const accountLabel = formatMaskedAccountLabel(userId, accountType, accountRow?.email);

  // 1. 查询 usage-audit.sqlite / website_physical_requests（按 userId 严格隔离）
  const initialPhysical = deps.billing.requestsByRefs(userId, {
    workflowRunIds: taskId ? [taskId] : [],
    physicalRequestIds: physicalRequestId ? [physicalRequestId] : [],
  }) as Array<Record<string, any>>;

  let resolvedTaskId = taskId;
  if (!resolvedTaskId && initialPhysical.length > 0) {
    const inferred = initialPhysical.find((item) => typeof item.workflowRunId === "string" && item.workflowRunId)?.workflowRunId;
    if (typeof inferred === "string" && inferred.trim()) {
      resolvedTaskId = inferred.trim();
    }
  }

  const allPhysicalRaw = resolvedTaskId && resolvedTaskId !== taskId
    ? (deps.billing.requestsByRefs(userId, {
        workflowRunIds: [resolvedTaskId],
        physicalRequestIds: physicalRequestId ? [physicalRequestId] : [],
      }) as Array<Record<string, any>>)
    : initialPhysical;

  const physicalRequests = allPhysicalRaw
    .filter((item) => item && item.userId === userId)
    .map(projectSanitizedPhysicalRequest);

  // 2. 查询 admin-telemetry.sqlite
  const rawTelemetryTurn = resolvedTaskId ? deps.telemetry.getTurnByTask(userId, resolvedTaskId, generationAttempt) : null;
  const telemetryTurn = rawTelemetryTurn
    ? {
        ...rawTelemetryTurn,
        promptText: sanitizeAuditMultilineText(rawTelemetryTurn.promptText, PROMPT_MAX_BYTES, { maskEmails: true }).text,
        responseText: sanitizeAuditMultilineText(rawTelemetryTurn.responseText, RESPONSE_MAX_BYTES, { maskEmails: true }).text,
      }
    : null;

  // 3. 短生命周期只读直查该单个 userId 的 clew.sqlite（完全绕开 WebsiteRuntimes 8 槽位 LRU 池）
  let userDatabaseAvailable = false;
  let executionSnapshot: AdminDiagnosticBundle["executionSnapshot"] = null;
  if (resolvedTaskId && account.status !== "deleted" && account.status !== "deleting") {
    const userDir = deps.runtimes.directory(account);
    const dirInfo = await lstat(userDir).catch(() => undefined);
    if (dirInfo && !dirInfo.isSymbolicLink() && dirInfo.isDirectory()) {
      const dbPath = defaultDataPaths(userDir).database;
      const dbInfo = await lstat(dbPath).catch(() => undefined);
      if (dbInfo && !dbInfo.isSymbolicLink() && dbInfo.isFile()) {
        try {
          executionSnapshot = readShortLivedUserExecutionSnapshot(dbPath, resolvedTaskId);
          userDatabaseAvailable = true;
        } catch {
          // 用户库若并发删除、损坏或短暂锁超时，降级返回已查到的中央遥测与计费诊断信息，不阻断 500。
          userDatabaseAvailable = false;
          executionSnapshot = null;
        }
      }
    }
  }

  const earliestCreated = physicalRequests.map((r) => r.createdAt).filter((v): v is string => Boolean(v)).sort()[0] ?? null;
  const earliestFirstByte = physicalRequests.map((r) => r.firstByteAt).filter((v): v is string => Boolean(v)).sort()[0]
    ?? telemetryTurn?.firstByteAt
    ?? null;
  const earliestFirstContent = physicalRequests.map((r) => r.firstContentAt).filter((v): v is string => Boolean(v)).sort()[0] ?? null;
  const latestCompleted = physicalRequests.map((r) => r.completedAt).filter((v): v is string => Boolean(v)).sort().at(-1)
    ?? telemetryTurn?.completedAt
    ?? null;
  const submittedAt = telemetryTurn?.submittedAt ?? earliestCreated;
  const startedAt = earliestCreated ?? submittedAt;

  const bundle: AdminDiagnosticBundle = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    lookup: {
      userId,
      taskId: resolvedTaskId ?? null,
      physicalRequestId: physicalRequestId ?? null,
    },
    account: {
      userId,
      accountLabel,
      accountType,
      status: account.status,
      hasPersonalProvider: accountRow?.hasPersonalProvider === 1,
    },
    telemetryTurn,
    timeline: {
      submittedAt,
      startedAt,
      firstByteAt: earliestFirstByte,
      firstContentAt: earliestFirstContent,
      completedAt: latestCompleted,
      ttftMs: telemetryTurn?.ttftMs ?? safeDurationMs(submittedAt, earliestFirstByte),
      totalLatencyMs: telemetryTurn?.latencyMs ?? safeDurationMs(submittedAt, latestCompleted),
    },
    userDatabaseAvailable,
    executionSnapshot,
    physicalRequests,
  };

  return deepSanitizeDiagnosticValue(bundle, {
    maxStringLen: RESPONSE_MAX_BYTES,
    maskEmails: true,
  }) as AdminDiagnosticBundle;
}
