import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import JSZip from "jszip";
import { DocumentParseError, type DocumentParseInput, type DocumentParseResult, type DocumentParser, type ParserHttpEvent } from "./document-parser.js";
import { DOCUMENT_PARSER_ADAPTER_VERSION, normalizeMineruResult } from "./document-parser-result.js";
import { normalizeMineruDocument, safeAssetReference } from "./document-assets.js";

const API = "https://mineru.net/api/v4";
const DEFAULT_OFFICIAL_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_OFFICIAL_POLL_INTERVAL_MS = 2_000;
const DEFAULT_OFFICIAL_POLL_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_OFFICIAL_POLL_MAX_TRANSIENT_RETRIES = 3;
const DEFAULT_OFFICIAL_RETRY_BASE_MS = 1_000;
const DEFAULT_OFFICIAL_RETRY_MAX_MS = 15_000;

class OfficialTransientPollError extends Error {
  constructor(message: string, readonly publicMessage?: string) {
    super(message);
  }
}

type Checkpoint = { stage: "submitting" | "created" | "uploaded" | "failed"; batchId?: string; uploadUrl?: string };
interface OfficialOptions {
  token?: string;
  fetch?: typeof fetch;
  wait?: (signal: AbortSignal, delayMs?: number) => Promise<void>;
  requestTimeoutMs?: number;
  pollTimeoutMs?: number;
  maxPollTransientRetries?: number;
  retryBackoffBaseMs?: number;
  retryBackoffMaxMs?: number;
}
type ApiResult = { code: number | string; data?: Record<string, unknown> };

export class OfficialMineruParser implements DocumentParser {
  readonly providerId = "mineru-api";
  private readonly fetch: typeof fetch;
  constructor(private readonly options: OfficialOptions) { this.fetch = options.fetch ?? fetch; }

  async parse(input: DocumentParseInput): Promise<DocumentParseResult> {
    if (!this.options.token) throw new DocumentParseError("MinerU 官方 API 尚未配置令牌，请配置 CLEW_MINERU_API_TOKEN 后重试。");
    input.signal.throwIfAborted();
    const fetchImpl = parserAuditedFetch(this.fetch, input.audit);
    await mkdir(input.workDirectory, { recursive: true });
    const checkpointPath = join(input.workDirectory, "official-task.json");
    const save = async (value: Checkpoint) => {
      const temp = `${checkpointPath}.${randomUUID()}.tmp`;
      await writeFile(temp, JSON.stringify(value), { mode: 0o600 });
      await rename(temp, checkpointPath);
    };
    let checkpoint: Checkpoint | undefined;
    try { checkpoint = JSON.parse(await readFile(checkpointPath, "utf8")) as Checkpoint; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (checkpoint?.stage === "submitting") {
      throw new DocumentParseError("MinerU 官方任务的提交结果尚未确认。请在官方后台核查后重新导入，避免重复提交。");
    }
    if (!checkpoint || checkpoint.stage === "failed") {
      // The official API has no documented idempotency key. Preserve ambiguous submits.
      await save({ stage: "submitting" });
      const pageRanges = input.attachment.mimeType === "application/pdf" && input.attachment.pdfPages?.mode === "parser-filter"
        ? input.attachment.pdfPages.pageRanges
        : undefined;
      const data = await this.request("/file-urls/batch", input.signal, {
        files: [{ name: `document.${input.attachment.mimeType === "application/pdf" ? "pdf" : "docx"}`, data_id: input.attachment.id, is_ocr: false, ...(pageRanges ? { page_ranges: pageRanges } : {}) }],
        model_version: "vlm", enable_formula: true, enable_table: true,
      }, async () => save({ stage: "failed" }), fetchImpl);
      const uploadUrl = Array.isArray(data.file_urls) ? data.file_urls[0] : undefined;
      if (typeof data.batch_id !== "string" || typeof uploadUrl !== "string") throw new DocumentParseError("MinerU 官方 API 返回的上传任务不完整，请在官方后台核查。");
      checkpoint = { stage: "created", batchId: data.batch_id, uploadUrl: signedUrl(uploadUrl) };
      await save(checkpoint);
    }
    if (!checkpoint.batchId) throw new DocumentParseError("MinerU 官方任务记录不完整，请重新导入文件。");
    if (checkpoint.stage === "created") {
      // Retrying the same signed object upload does not create another remote parse task.
      if (!checkpoint.uploadUrl) throw new DocumentParseError("MinerU 上传地址缺失，请重新导入文件。");
      const response = await fetchImpl(signedUrl(checkpoint.uploadUrl), { method: "PUT", body: Buffer.from(input.bytes), signal: input.signal });
      if (!response.ok) throw new DocumentParseError("MinerU 文件上传失败。原任务已保留，可以重试；上传地址失效时请重新导入。");
      checkpoint = { stage: "uploaded", batchId: checkpoint.batchId };
      await save(checkpoint);
    }
    const pollTimeoutMs = this.options.pollTimeoutMs ?? DEFAULT_OFFICIAL_POLL_TIMEOUT_MS;
    const maxPollTransientRetries = this.options.maxPollTransientRetries ?? DEFAULT_OFFICIAL_POLL_MAX_TRANSIENT_RETRIES;
    const retryBackoffBaseMs = this.options.retryBackoffBaseMs ?? DEFAULT_OFFICIAL_RETRY_BASE_MS;
    const retryBackoffMaxMs = this.options.retryBackoffMaxMs ?? DEFAULT_OFFICIAL_RETRY_MAX_MS;
    const waitDelay = async (delayMs: number) => {
      await (this.options.wait?.(input.signal, delayMs) ?? sleep(delayMs, undefined, { signal: input.signal }));
    };
    const assertPollWithinDeadline = (startedAt: number): number | undefined => {
      if (!Number.isFinite(pollTimeoutMs) || pollTimeoutMs <= 0) return undefined;
      const remainingMs = pollTimeoutMs - (Date.now() - startedAt);
      if (remainingMs <= 0) {
        throw new DocumentParseError("MinerU 官方解析轮询超时，原任务已保留，可以重试。");
      }
      return remainingMs;
    };
    const pollStartedAt = Date.now();
    let consecutiveTransientFailures = 0;
    while (true) {
      input.signal.throwIfAborted();
      assertPollWithinDeadline(pollStartedAt);
      let data: Record<string, unknown>;
      try {
        data = await this.request(`/extract-results/batch/${encodeURIComponent(checkpoint.batchId!)}`, input.signal, undefined, undefined, fetchImpl);
        consecutiveTransientFailures = 0;
      } catch (error) {
        input.signal.throwIfAborted();
        const isTransient = error instanceof OfficialTransientPollError || !(error instanceof DocumentParseError);
        if (!isTransient) throw error;
        consecutiveTransientFailures += 1;
        if (consecutiveTransientFailures > maxPollTransientRetries) {
          if (error instanceof OfficialTransientPollError) {
            throw new DocumentParseError(error.publicMessage ?? error.message);
          }
          throw error;
        }
        const backoffMs = Math.min(retryBackoffMaxMs, retryBackoffBaseMs * (2 ** (consecutiveTransientFailures - 1)));
        const remainingMs = assertPollWithinDeadline(pollStartedAt);
        await waitDelay(remainingMs === undefined ? backoffMs : Math.min(backoffMs, remainingMs));
        continue;
      }
      const results = Array.isArray(data.extract_result) ? data.extract_result as Array<Record<string, unknown>> : [];
      const result = results.find(row => row.data_id === input.attachment.id)
        ?? (results.length === 1 && results[0].data_id === undefined ? results[0] : undefined);
      if (!result) throw new DocumentParseError("MinerU 官方 API 未返回当前文件的任务状态，原任务已保留，可以重试。");
      if (result.state === "failed") {
        await save({ stage: "failed", batchId: checkpoint.batchId });
        throw new DocumentParseError("MinerU 官方解析失败。原文件已保留，可以重试；请同时检查官方服务支持的格式和额度。");
      }
      if (result.state === "done") {
        if (typeof result.full_zip_url !== "string") throw new DocumentParseError("MinerU 官方解析结果缺失，原任务已保留，可以重试。");
        const response = await fetchImpl(signedUrl(result.full_zip_url), { signal: input.signal });
        if (!response.ok) throw new DocumentParseError("MinerU 官方解析结果下载失败，原任务已保留，可以重试。");
        const archive = await JSZip.loadAsync(await response.arrayBuffer());
        // Read the selected JSON in memory; never extract archive-controlled paths/assets.
        const entries = Object.values(archive.files).filter(entry => !entry.dir && /(?:^|[\/_])content_list\.json$/i.test(entry.name));
        if (entries.length !== 1) throw new DocumentParseError("MinerU 官方结果中的结构化内容不完整，无法保存正文。");
        const raw = JSON.parse(await entries[0].async("string"));
        input.signal.throwIfAborted();
        await writeFile(join(input.workDirectory, "official-result.json"), JSON.stringify(raw));
        const prefix = entries[0].name.includes("/") ? entries[0].name.slice(0, entries[0].name.lastIndexOf("/") + 1) : "";
        const normalized = await normalizeMineruDocument(raw, input.attachment.mimeType, async reference => {
          const path = safeAssetReference(prefix + reference);
          const entry = archive.files[path];
          if (!entry || entry.dir || (entry.unsafeOriginalName && entry.unsafeOriginalName !== path)) throw new Error("Missing or unsafe image asset");
          return entry.async("uint8array");
        }, input.attachment.pdfPages);
        return { ...normalized, parser: {
          provider: "mineru-api", modelVersion: "vlm", adapterVersion: DOCUMENT_PARSER_ADAPTER_VERSION,
        } };
      }
      if (!["waiting-file", "pending", "running", "converting"].includes(String(result.state))) throw new DocumentParseError("MinerU 官方 API 返回了无法识别的状态，原任务已保留，可以重试。");
      const progress = result.extract_progress as { extracted_pages?: unknown; total_pages?: unknown } | undefined;
      if (typeof progress?.extracted_pages === "number" && typeof progress.total_pages === "number") await input.onProgress?.(progress.extracted_pages, progress.total_pages);
      const remainingMs = assertPollWithinDeadline(pollStartedAt);
      await waitDelay(remainingMs === undefined ? DEFAULT_OFFICIAL_POLL_INTERVAL_MS : Math.min(DEFAULT_OFFICIAL_POLL_INTERVAL_MS, remainingMs));
    }
  }

  private async request(path: string, signal: AbortSignal, body?: unknown, onRejected?: () => Promise<void>, fetchImpl = this.fetch): Promise<Record<string, unknown>> {
    const requestTimeoutMs = this.options.requestTimeoutMs ?? DEFAULT_OFFICIAL_REQUEST_TIMEOUT_MS;
    const timeoutController = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0) {
      timer = setTimeout(() => {
        timeoutController.abort(new OfficialTransientPollError("MinerU official API request timed out", "MinerU 官方 API 请求超时，请稍后重试。"));
      }, requestTimeoutMs);
      timer.unref?.();
    }
    const attemptSignal = combineSignals(signal, timeoutController.signal);
    try {
      const response = await fetchImpl(API + path, {
        method: body === undefined ? "GET" : "POST", redirect: "error", signal: attemptSignal,
        headers: { Authorization: `Bearer ${this.options.token}`, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!response.ok) {
        if (onRejected) {
          // A definite client rejection during batch creation can be retried after fixing configuration.
          if (response.status >= 400 && response.status < 500) await onRejected();
        } else if (response.status === 429 || response.status >= 500) {
          throw new OfficialTransientPollError(`HTTP ${response.status}`, `MinerU 官方 API 请求失败（HTTP ${response.status}），请稍后重试。`);
        }
        throw new DocumentParseError(response.status === 401 || response.status === 403
          ? "MinerU 官方 API 认证失败，请更新服务端令牌后重试。"
          : `MinerU 官方 API 请求失败（HTTP ${response.status}），请稍后重试。`);
      }
      const result = await response.json() as ApiResult;
      if (result.code !== 0) {
        await onRejected?.();
        throw new DocumentParseError(["A0202", "A0211"].includes(String(result.code))
          ? "MinerU 官方 API 令牌无效或已过期，请更新服务端令牌后重试。"
          : "MinerU 官方 API 拒绝了请求，请检查服务额度和文件要求后重试。");
      }
      if (!result.data) throw new DocumentParseError("MinerU 官方 API 返回了不完整的结果。");
      return result.data;
    } catch (error) {
      if (signal.aborted) {
        signal.throwIfAborted();
      }
      if (timeoutController.signal.aborted) {
        const timeoutError = timeoutController.signal.reason as OfficialTransientPollError;
        if (onRejected) throw new DocumentParseError(timeoutError.publicMessage ?? timeoutError.message);
        throw timeoutError;
      }
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}

function combineSignals(external: AbortSignal, internal: AbortSignal): AbortSignal {
  if (typeof AbortSignal.any === "function") return AbortSignal.any([external, internal]);
  const controller = new AbortController();
  const forward = (source: AbortSignal) => controller.abort(source.reason);
  if (external.aborted) forward(external);
  else if (internal.aborted) forward(internal);
  else {
    external.addEventListener("abort", () => forward(external), { once: true });
    internal.addEventListener("abort", () => forward(internal), { once: true });
  }
  return controller.signal;
}

function signedUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password) throw new DocumentParseError("MinerU 官方 API 返回的文件地址无效。");
  return url.href;
}

/** Signed storage paths and query parameters never enter ordinary usage records. */
function parserAuditedFetch(transport: typeof fetch, audit?: DocumentParseInput["audit"]): typeof fetch {
  if (!audit) return transport;
  return async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const event: ParserHttpEvent = { physicalRequestId: randomUUID(), endpoint: url.hostname === "mineru.net" ? url.origin + url.pathname.replace(/\/batch\/[^/]+$/, "/batch/:id") : `${url.origin}/${init?.method === "PUT" ? "upload" : "result"}`,
      createdAt: new Date().toISOString(), status: "started" };
    audit({ ...event });
    try {
      const response = await transport(input, init);
      event.httpStatus = response.status; event.providerRequestId = response.headers.get("x-request-id") ?? undefined;
      const bytes = await response.arrayBuffer();
      event.status = response.ok ? "completed" : [400, 401, 402, 403, 422, 429].includes(response.status) ? "rejected" : "unknown";
      return new Response([204, 205, 304].includes(response.status) ? null : bytes, { status: response.status, statusText: response.statusText, headers: response.headers });
    } finally { if (event.status === "started") event.status = "unknown"; event.completedAt = new Date().toISOString(); audit({ ...event }); }
  };
}
