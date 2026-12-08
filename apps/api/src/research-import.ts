import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { inflateRaw } from "node:zlib";
import { createAbortReason } from "@clew/model-gateway";
import {
  RESEARCH_IMPORT_MAX_BYTES,
  researchMessageMaterialReferences,
  type ResearchAttachmentRecord,
  type ResearchContentAnchor,
  type ResearchContentBlock,
  type ResearchContentSnapshotRecord,
  type ResearchImportAccepted,
  type ResearchImportMimeType,
  type ResearchImportTaskEvent,
  type ResearchImportTaskRecord,
  type ResearchPdfPageSelection,
} from "@clew/capture-contracts";
import type { ResearchImportStore } from "./store.js";
import { isTrashed, waitForEmitterEvent } from "./research.js";
import { parseMarkdown, splitPlainText } from "./parsers.js";
import { createDocumentParserFromEnvironment, DocumentParseError, type DocumentParser, type DocumentParseInput } from "./document-parser.js";
import {
  backfillBlockImageDimensions,
  documentImageDimensions,
  documentImageMime,
  normalizeImageDimensions,
  type ParsedDocumentAsset,
} from "./document-assets.js";

const inflateRawAsync = promisify(inflateRaw);
const DOCX_MAX_ENTRY_BYTES = 100 * 1024 * 1024;
const DOCX_MAX_TOTAL_BYTES = 100 * 1024 * 1024;
const DOCX_MAX_COMPRESSION_RATIO = 100;
const DOCX_MAX_ENTRIES = 2_000;

class ImportConcurrencySemaphore {
  private active = 0;
  private readonly waiters: Array<{
    resolve: (acquired: boolean) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }> = [];

  constructor(private readonly maxConcurrent: number) {}

  async acquire(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return true;
    }
    return new Promise<boolean>((resolve) => {
      const waiter: {
        resolve: (acquired: boolean) => void;
        signal?: AbortSignal;
        onAbort?: () => void;
      } = { resolve, signal };
      if (signal) {
        waiter.onAbort = () => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          resolve(false);
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  release(): void {
    while (this.waiters.length > 0) {
      const next = this.waiters.shift()!;
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener("abort", next.onAbort);
      }
      if (next.signal?.aborted) {
        next.resolve(false);
        continue;
      }
      next.resolve(true);
      return;
    }
    this.active = Math.max(0, this.active - 1);
  }
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : fallback;
}

const globalImportSemaphore = new ImportConcurrencySemaphore(
  parsePositiveIntEnv(process.env.CLEW_IMPORT_GLOBAL_MAX_CONCURRENT, 2),
);

export interface ResearchImportServiceOptions {
  documentParser?: DocumentParser;
  autoRunTasks?: boolean;
  autoRunSubmittedTasks?: boolean;
  maxConcurrentPerUser?: number;
  /**
   * 快照落库（导入完成）后的非阻塞通知（T03：章节解析异步管线从这里接入）。
   * 回调异常不得回灌导入流程——导入完成即可阅读优先。
   */
  onSnapshotCompleted?: (snapshot: ResearchContentSnapshotRecord) => void;
  /** 导入进入失败或取消终态时的非阻塞通知（同步更新精读文档状态，避免前端永久卡在 importing）。 */
  onTaskTerminal?: (task: ResearchImportTaskRecord) => void | Promise<void>;
  /** 导入重试重新排队时的非阻塞通知（同步恢复精读文档为 importing 状态）。 */
  onTaskRetried?: (task: ResearchImportTaskRecord) => void | Promise<void>;
}

export class ResearchImportService {
  private readonly running = new Set<string>();
  private closed = false;
  private recoveries = 0;
  private scheduledTasks = 0;
  private readonly cancelled = new Set<string>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly userSemaphore: ImportConcurrencySemaphore;
  private readonly startedAt = Date.now();
  private recoveryScheduled = false;
  private readonly taskEvents = new EventEmitter();

  isIdle(): boolean {
    return this.running.size === 0 && this.recoveries === 0 && this.scheduledTasks === 0 && !this.recoveryScheduled;
  }

  constructor(
    private readonly store: ResearchImportStore,
    private readonly objectRoot: string,
    private readonly options: ResearchImportServiceOptions = {},
  ) {
    this.userSemaphore = new ImportConcurrencySemaphore(
      options.maxConcurrentPerUser ?? parsePositiveIntEnv(process.env.CLEW_IMPORT_USER_MAX_CONCURRENT, 1),
    );
    this.taskEvents.setMaxListeners(0);
    const storeAny = store as unknown as Record<string, unknown>;
    for (const method of ["updateResearchImportProgress", "completeResearchImport", "failResearchImport", "cancelResearchImport", "retryResearchImport"] as const) {
      const original = storeAny[method] as ((...args: never[]) => Promise<unknown>) | undefined;
      if (typeof original !== "function") continue;
      storeAny[method] = async (...args: unknown[]) => {
        const result = await original.apply(store, args as never[]);
        const taskId = method === "failResearchImport" ? (args[0] as ResearchImportTaskRecord)?.id : (args[0] as string);
        if (typeof taskId === "string") this.schedulePublish(taskId);
        return result;
      };
    }
    // claimResearchImportTask is synchronous — keep its wrapper synchronous!
    const claimOriginal = storeAny.claimResearchImportTask as ((id: string) => ResearchImportTaskRecord | undefined) | undefined;
    if (typeof claimOriginal === "function") {
      storeAny.claimResearchImportTask = (id: string) => {
        const claimed = claimOriginal.call(store, id);
        if (claimed?.id) this.schedulePublish(claimed.id);
        return claimed;
      };
    }
    if (options.autoRunTasks !== false) this.scheduleRecovery();
  }

  publishTaskEvents(taskId: string): void {
    this.taskEvents.emit(taskId);
  }

  private schedulePublish(taskId: string): void {
    queueMicrotask(() => this.publishTaskEvents(taskId));
  }

  waitForTaskEvent(taskId: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    return waitForEmitterEvent(this.taskEvents, taskId, timeoutMs, signal);
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    for (const controller of this.controllers.values()) controller.abort(createAbortReason("server_shutdown", "import service shutdown"));
    for (const taskId of this.taskEvents.eventNames()) {
      if (typeof taskId === "string") this.publishTaskEvents(taskId);
    }
    while (this.running.size > 0 || this.recoveries > 0) await new Promise<void>(resolve => setTimeout(resolve, 25));
    for (const taskId of this.taskEvents.eventNames()) {
      if (typeof taskId === "string") this.publishTaskEvents(taskId);
    }
  }

  async createImport(
    sessionId: string,
    fileName: string,
    mimeType: ResearchImportMimeType,
    bytes: Uint8Array,
    idempotencyKey: string,
    options: { pdfPages?: ResearchPdfPageSelection } = {},
  ): Promise<ResearchImportAccepted> {
    const session = this.store.getResearchSession(sessionId);
    if (!session) throw new ResearchImportNotFoundError("Research session not found");
    if (isTrashed(session)) throw new ResearchImportConflictError("Research session is in trash", "session_in_trash");
    if (session.status !== "active") throw new ResearchImportConflictError("Research session is archived", "session_archived");
    if (!idempotencyKey.trim()) throw new ResearchImportValidationError("Idempotency-Key is required", "idempotency_key_required");
    if (idempotencyKey.length > 200) throw new ResearchImportValidationError("Idempotency-Key must not exceed 200 characters");
    if (!bytes.byteLength) throw new ResearchImportValidationError("File must not be empty", "empty_file");
    if (bytes.byteLength > RESEARCH_IMPORT_MAX_BYTES) throw new ResearchImportValidationError("File exceeds the 20 MiB limit", "file_too_large");
    if (options.pdfPages && mimeType !== "application/pdf") {
      throw new ResearchImportValidationError("PDF page selection is only supported for PDF files", "invalid_request");
    }
    validateResearchImportContent(mimeType, bytes);

    const checksum = createHash("sha256").update(bytes).digest("hex");
    const pdfPagesMatch = (a?: ResearchPdfPageSelection, b?: ResearchPdfPageSelection) =>
      a?.mode === b?.mode && a?.pageRanges === b?.pageRanges && a?.totalPages === b?.totalPages;
    const existingTask = this.store.findResearchImportTaskByIdempotencyKey(sessionId, idempotencyKey);
    if (existingTask) {
      const attachment = this.store.getResearchAttachment(existingTask.attachmentId);
      if (!attachment) throw new Error("Research import task references a missing attachment");
      if (attachment.fileName !== fileName.trim() || attachment.mimeType !== mimeType || attachment.size !== bytes.byteLength || attachment.checksum !== checksum || !pdfPagesMatch(attachment.pdfPages, options.pdfPages)) {
        throw new ResearchImportConflictError("Idempotency-Key was already used for a different file");
      }
      return { attachment, task: existingTask };
    }

    const now = new Date().toISOString();
    const attachmentId = randomUUID();
    const taskId = randomUUID();
    const objectKey = `${attachmentId}.bin`;
    const attachment: ResearchAttachmentRecord = {
      id: attachmentId,
      sessionId,
      fileName: fileName.trim(),
      mimeType,
      size: bytes.byteLength,
      checksum,
      status: "processing",
      importTaskId: taskId,
      ...(options.pdfPages ? { pdfPages: options.pdfPages } : {}),
      createdAt: now,
      updatedAt: now,
    };
    const task: ResearchImportTaskRecord = {
      id: taskId,
      sessionId,
      attachmentId,
      idempotencyKey,
      status: "queued",
      progress: { phase: "queued", completedUnits: 0, totalUnits: 1 },
      retryable: false,
      createdAt: now,
      updatedAt: now,
    };

    await mkdir(this.objectRoot, { recursive: true });
    const finalPath = join(this.objectRoot, objectKey);
    const temporaryPath = `${finalPath}.${randomUUID()}.tmp`;
    await writeFile(temporaryPath, bytes, { flag: "wx" });
    await rename(temporaryPath, finalPath);
    try {
      const accepted = await this.store.createResearchImport(attachment, task, objectKey);
      if (accepted.attachment.id !== attachment.id) {
        await rm(finalPath, { force: true });
        if (accepted.attachment.fileName !== attachment.fileName || accepted.attachment.mimeType !== attachment.mimeType || accepted.attachment.size !== attachment.size || accepted.attachment.checksum !== attachment.checksum || !pdfPagesMatch(accepted.attachment.pdfPages, attachment.pdfPages)) {
          throw new ResearchImportConflictError("Idempotency-Key was already used for a different file");
        }
      }
      if (accepted.task.status === "queued" && (this.options.autoRunSubmittedTasks ?? this.options.autoRunTasks) !== false) this.scheduleTask(accepted.task.id);
      return accepted;
    } catch (error) {
      await rm(finalPath, { force: true });
      throw error;
    }
  }

  getTask(sessionId: string, id: string): ResearchImportTaskRecord {
    const task = this.store.getResearchImportTask(id);
    if (!task || task.sessionId !== sessionId) throw new ResearchImportNotFoundError("Research import task not found");
    this.assertReadableSession(sessionId);
    return task;
  }

  getTaskSnapshot(sessionId: string, id: string): Extract<ResearchImportTaskEvent, { type: "snapshot" }> {
    const snapshot = this.store.getResearchImportTaskSnapshot(id);
    if (!snapshot || snapshot.task.sessionId !== sessionId) {
      throw new ResearchImportNotFoundError("Research import task not found");
    }
    this.assertReadableSession(sessionId);
    return snapshot;
  }

  getTaskEvents(sessionId: string, id: string, afterId = 0): ResearchImportTaskEvent[] {
    this.getTask(sessionId, id);
    return this.store.listResearchImportTaskEvents(id, afterId);
  }

  getContent(sessionId: string, snapshotId: string): ResearchContentSnapshotRecord {
    this.assertReadableSession(sessionId);
    const snapshot = this.store.getResearchContentSnapshot(snapshotId);
    if (!snapshot || snapshot.sessionId !== sessionId) throw new ResearchImportNotFoundError("Research content snapshot not found");
    return snapshot;
  }

  async cancelTask(sessionId: string, id: string): Promise<ResearchImportTaskRecord> {
    this.assertMutableSession(sessionId);
    const current = this.getTask(sessionId, id);
    if (!["queued", "running"].includes(current.status)) throw new ResearchImportConflictError("Research import task cannot be cancelled", "import_not_cancellable");
    this.cancelled.add(id);
    this.controllers.get(id)?.abort(createAbortReason("user_cancel", "import task cancelled"));
    const cancelled = await this.store.cancelResearchImport(id);
    if (!cancelled) throw new ResearchImportConflictError("Research import task cannot be cancelled", "import_not_cancellable");
    try {
      await this.options.onTaskTerminal?.(cancelled);
    } catch {
      // 终态通知失败不影响取消操作。
    }
    return cancelled;
  }

  async retryTask(sessionId: string, id: string): Promise<ResearchImportTaskRecord> {
    this.assertMutableSession(sessionId);
    const current = this.getTask(sessionId, id);
    if (current.status !== "failed" || !current.retryable) throw new ResearchImportConflictError("Research import task is not retryable", "import_not_retryable");
    const task = await this.store.retryResearchImport(id);
    try {
      await this.options.onTaskRetried?.(task);
    } catch {
      // 状态联动失败不阻塞重试排队。
    }
    if ((this.options.autoRunSubmittedTasks ?? this.options.autoRunTasks) !== false) this.scheduleTask(id);
    return task;
  }

  async resumeTasks(): Promise<number> {
    if (this.closed) return 0;
    this.recoveries += 1;
    try {
      await this.reconcileObjects();
      if (this.closed) return 0;
      const interrupted = this.store.failInterruptedResearchImportTasks();
      const tasks = this.store.listRecoverableResearchImportTasks();
      for (const task of tasks) await this.processTask(task.id);
      return interrupted + tasks.length;
    } finally { this.recoveries -= 1; }
  }

  async processTask(id: string): Promise<void> {
    if (this.closed) return;
    if (this.running.has(id)) return;
    this.running.add(id);
    const controller = new AbortController();
    this.controllers.set(id, controller);
    let userAcquired = false;
    let globalAcquired = false;
    try {
      userAcquired = await this.userSemaphore.acquire(controller.signal);
      if (!userAcquired || this.closed || this.wasCancelled(id)) return;
      globalAcquired = await globalImportSemaphore.acquire(controller.signal);
      if (!globalAcquired || this.closed || this.wasCancelled(id)) return;
      const task = this.store.claimResearchImportTask(id);
      if (!task) return;
      const attachment = this.store.getResearchAttachment(task.attachmentId);
      const objectKey = this.store.getResearchAttachmentObjectKey(task.attachmentId);
      if (!attachment || !objectKey) throw new Error("Research import task references incomplete persisted state");
      try {
        const bytes = await readFile(join(this.objectRoot, objectKey));
        if (this.wasCancelled(id)) return;
        const parsed = await parseResearchDocument(attachment, bytes, this.options.documentParser ?? createDocumentParserFromEnvironment(), {
          workDirectory: this.parsingDirectory(attachment.id), signal: controller.signal, taskId: task.id,
          onProgress: (completed, total) => this.store.updateResearchImportProgress(id, "parsing", completed, total),
          persistAsset: (asset) => this.persistSingleAsset(attachment.id, asset),
        });
        controller.signal.throwIfAborted();
        const { blocks } = parsed;
        if (!blocks.some(block => block.text.trim() || block.images?.length)) throw new Error("File does not contain readable content");
        if (this.wasCancelled(id)) return;
        await this.store.updateResearchImportProgress(id, "persisting", blocks.length, blocks.length);
        if (this.wasCancelled(id)) return;
        const resources = await this.persistAssets(attachment.id, blocks, parsed.assets ?? [], parsed.persistedResources);
        controller.signal.throwIfAborted();
        if (this.wasCancelled(id)) return;
        const snapshot: ResearchContentSnapshotRecord = {
          id: randomUUID(),
          sessionId: attachment.sessionId,
          attachmentId: attachment.id,
          mimeType: attachment.mimeType,
          title: attachment.fileName,
          blocks,
          ...(resources.length ? { resources } : {}),
          ...(parsed.parser ? { parser: parsed.parser } : {}),
          createdAt: new Date().toISOString(),
        };
        await this.store.completeResearchImport(id, snapshot);
        await this.cleanupParsingArtifacts(attachment.id).catch(() => undefined);
        try {
          this.options.onSnapshotCompleted?.(snapshot);
        } catch {
          // 章节解析是增量补齐：通知失败不改变导入完成态。
        }
      } catch (error) {
        if (this.wasCancelled(id)) return;
        const failedTask = this.store.getResearchImportTask(id);
        if (!failedTask) return;
        const retryable = this.closed
          ? true
          : error instanceof DeterministicDocxParseError
            ? false
            : error instanceof DocumentParseError
              ? error.retryable
              : true;
        await this.store.failResearchImport(
          failedTask,
          {
            code: this.closed ? "service_restarted" : "parse_failed",
            message: this.closed ? "解析随服务停止而中断，原文件与解析任务已保留，可以重试。"
              : error instanceof DocumentParseError ? error.message : "无法读取该文件的文本内容。原文件已保存，可以重试。",
          },
          retryable,
        );
        const latestFailed = this.store.getResearchImportTask(id);
        if (latestFailed) {
          try {
            await this.options.onTaskTerminal?.(latestFailed);
          } catch {
            // 终态通知失败不覆盖原始错误。
          }
        }
      }
    } finally {
      if (globalAcquired) globalImportSemaphore.release();
      if (userAcquired) this.userSemaphore.release();
      this.cancelled.delete(id);
      this.controllers.delete(id);
      this.running.delete(id);
    }
  }

  async deleteAttachment(sessionId: string, attachmentId: string): Promise<void> {
    this.assertMutableSession(sessionId);
    const attachment = this.store.getResearchAttachment(attachmentId);
    if (!attachment || attachment.sessionId !== sessionId) throw new ResearchImportNotFoundError("Research attachment not found");
    const readingDocument = this.store.getResearchDocumentBySession?.(sessionId);
    if (readingDocument && readingDocument.attachmentId === attachmentId) {
      throw new ResearchImportConflictError("文档精读主文件不可单独删除，请删除整个会话。", "attachment_busy");
    }
    const task = this.store.getResearchImportTask(attachment.importTaskId);
    if (task && (task.status === "queued" || task.status === "running")) {
      throw new ResearchImportConflictError("Cancel the import before deleting this material", "attachment_busy");
    }
    // A persisted cancellation can precede the local parser process exiting.
    await this.waitForTask(attachment.importTaskId);
    if (attachment.contentSnapshotId && this.store.listResearchTasks(sessionId).some((chatTask) => {
      if (chatTask.status !== "queued" && chatTask.status !== "running" && chatTask.status !== "streaming") return false;
      const message = this.store.getResearchMessage(chatTask.inputMessageId);
      return message ? researchMessageMaterialReferences(message).some((reference) => reference.contentSnapshotId === attachment.contentSnapshotId) : false;
    })) {
      throw new ResearchImportConflictError("Wait for the chat using this material to finish before deleting it", "attachment_busy");
    }
    const objectKey = this.store.getResearchAttachmentObjectKey(attachmentId);
    if (!objectKey) throw new ResearchImportNotFoundError("Research attachment not found");
    const objectPath = this.safeObjectPath(objectKey);
    const tombstonePath = `${objectPath}.${randomUUID()}.deleting`;
    let moved = false;
    let databaseDeleted = false;
    try {
      await rename(objectPath, tombstonePath);
      moved = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") throw error;
    }
    try {
      const deleted = await this.store.deleteResearchAttachment(sessionId, attachmentId);
      if (!deleted) throw new ResearchImportNotFoundError("Research attachment not found");
      databaseDeleted = true;
      // 数据删除提交后绝不把原文恢复到正式对象名；极少数清理失败由启动时孤儿回收处理。
      if (moved) await rm(tombstonePath, { force: true }).catch(() => undefined);
      await rm(this.parsingDirectory(attachmentId), { recursive: true, force: true }).catch(() => undefined);
    } catch (error) {
      if (moved && !databaseDeleted) await rename(tombstonePath, objectPath).catch(() => undefined);
      throw error;
    }
  }

  async permanentlyDeleteSession(sessionId: string): Promise<boolean> {
    const staged: Array<{ original: string; tombstone: string }> = [];
    const attachments = this.store.listResearchAttachments(sessionId);
    try {
      for (const attachment of attachments) {
        const task = this.store.getResearchImportTask(attachment.importTaskId);
        if (task?.status === "queued" || task?.status === "running") await this.store.cancelResearchImport(task.id);
        this.controllers.get(attachment.importTaskId)?.abort(createAbortReason("user_cancel", "session permanently deleted"));
        await this.waitForTask(attachment.importTaskId);
        const objectKey = this.store.getResearchAttachmentObjectKey(attachment.id);
        if (!objectKey) continue;
        const original = this.safeObjectPath(objectKey);
        const tombstone = `${original}.${randomUUID()}.deleting`;
        try {
          await rename(original, tombstone);
          staged.push({ original, tombstone });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      const deleted = await this.store.deleteResearchSession(sessionId);
      if (!deleted) throw new ResearchImportNotFoundError("Research session not found");
      // 数据删除已提交后不再恢复原文；清理失败的墓碑文件由下次启动的孤儿回收处理。
      await Promise.all(staged.map(({ tombstone }) => rm(tombstone, { force: true }).catch(() => undefined)));
      await Promise.all(attachments.map(attachment => rm(this.parsingDirectory(attachment.id), { recursive: true, force: true }).catch(() => undefined)));
      return true;
    } catch (error) {
      await Promise.all(staged.map(({ original, tombstone }) => rename(tombstone, original).catch(() => undefined)));
      throw error;
    }
  }

  private assertReadableSession(sessionId: string): void {
    const session = this.store.getResearchSession(sessionId);
    if (!session || isTrashed(session)) throw new ResearchImportNotFoundError("Research session not found");
  }
  private async persistSingleAsset(
    attachmentId: string,
    asset: ParsedDocumentAsset,
  ): Promise<NonNullable<ResearchContentSnapshotRecord["resources"]>[number]> {
    if (!/^[0-9a-f-]{36}$/i.test(asset.id)) throw new DocumentParseError("图片资源标识无效，文档尚未完整保存。");
    const directory = join(this.parsingDirectory(attachmentId), "published");
    await mkdir(directory, { recursive: true });
    const mimeType = documentImageMime(asset.bytes);
    const checksum = createHash("sha256").update(asset.bytes).digest("hex");
    const path = join(directory, `${asset.id}.bin`);
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporary, asset.bytes);
    await rename(temporary, path);
    return { id: asset.id, mimeType, checksum, size: asset.bytes.byteLength };
  }

  private async cleanupParsingArtifacts(attachmentId: string): Promise<void> {
    const dir = this.parsingDirectory(attachmentId);
    const entries = await readdir(dir, { withFileTypes: true }).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
      if (entry.name === "published") continue;
      await rm(join(dir, entry.name), { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async persistAssets(
    attachmentId: string,
    blocks: ResearchContentBlock[],
    assets: ParsedDocumentAsset[],
    persistedResources?: NonNullable<ResearchContentSnapshotRecord["resources"]>,
  ): Promise<NonNullable<ResearchContentSnapshotRecord["resources"]>> {
    const required = new Set(blocks.flatMap(block => block.images?.map(image => image.resourceId) ?? []));
    const persistedById = new Map((persistedResources ?? []).map(resource => [resource.id, resource]));
    const resources: NonNullable<ResearchContentSnapshotRecord["resources"]> = [];
    const dimensionsById = new Map<string, { width: number; height: number }>();
    const directory = join(this.parsingDirectory(attachmentId), "published");
    if (required.size) await mkdir(directory, { recursive: true });
    for (const id of required) {
      if (!/^[0-9a-f-]{36}$/i.test(id)) throw new DocumentParseError("图片资源标识无效，文档尚未完整保存。");
      const alreadyPersisted = persistedById.get(id);
      if (alreadyPersisted) {
        resources.push(alreadyPersisted);
        continue;
      }
      const matches = assets.filter(asset => asset.id === id);
      if (matches.length !== 1) throw new DocumentParseError("解析结果声明的图片资源缺失或重复，文档尚未完整保存。");
      const asset = matches[0];
      const mimeType = documentImageMime(asset.bytes), checksum = createHash("sha256").update(asset.bytes).digest("hex");
      const dimensions = normalizeImageDimensions(asset.width, asset.height) ?? documentImageDimensions(asset.bytes);
      if (dimensions) dimensionsById.set(id, dimensions);
      const path = join(directory, `${id}.bin`), temporary = `${path}.${randomUUID()}.tmp`;
      await writeFile(temporary, asset.bytes); await rename(temporary, path);
      resources.push({ id, mimeType, checksum, size: asset.bytes.byteLength });
    }
    backfillBlockImageDimensions(blocks, dimensionsById);
    return resources;
  }
  async readResource(sessionId: string, snapshotId: string, resourceId: string): Promise<{ bytes: Uint8Array; mimeType: string }> {
    this.assertReadableSession(sessionId);
    const snapshot = this.store.getResearchContentSnapshot(snapshotId);
    if (!snapshot || snapshot.sessionId !== sessionId || !/^[0-9a-f-]{36}$/i.test(resourceId)) throw new ResearchImportNotFoundError("Document resource not found");
    const resource = snapshot.resources?.find(item => item.id === resourceId);
    if (!resource || !snapshot.blocks.some(block => block.images?.some(image => image.resourceId === resourceId))) throw new ResearchImportNotFoundError("Document resource not found");
    const bytes = await readFile(join(this.parsingDirectory(snapshot.attachmentId), "published", `${resourceId}.bin`)).catch(() => { throw new ResearchImportNotFoundError("Document resource is missing"); });
    if (bytes.length !== resource.size || createHash("sha256").update(bytes).digest("hex") !== resource.checksum) throw new DocumentParseError("文档图片资源校验失败，请重新导入。");
    return { bytes, mimeType: resource.mimeType };
  }
  async validateResources(snapshot: ResearchContentSnapshotRecord): Promise<void> {
    for (const id of new Set(snapshot.blocks.flatMap(block => block.images?.map(image => image.resourceId) ?? []))) await this.readResource(snapshot.sessionId, snapshot.id, id);
  }

  private assertMutableSession(sessionId: string): void {
    const session = this.store.getResearchSession(sessionId);
    if (!session) throw new ResearchImportNotFoundError("Research session not found");
    if (isTrashed(session)) throw new ResearchImportConflictError("Research session is in trash", "session_in_trash");
    if (session.status !== "active") throw new ResearchImportConflictError("Research session is archived", "session_archived");
  }

  private safeObjectPath(objectKey: string): string {
    if (basename(objectKey) !== objectKey || !/^[0-9a-f-]{36}\.bin$/i.test(objectKey)) {
      throw new Error("Invalid research attachment object key");
    }
    return join(this.objectRoot, objectKey);
  }

  private parsingDirectory(attachmentId: string): string {
    if (!/^[0-9a-f-]{36}$/i.test(attachmentId)) throw new Error("Invalid attachment identity");
    return join(this.objectRoot, "parsing", attachmentId);
  }

  private async waitForTask(id: string): Promise<void> {
    while (this.running.has(id)) await new Promise<void>(resolve => setTimeout(resolve, 25));
  }

  private async reconcileObjects(): Promise<void> {
    await mkdir(this.objectRoot, { recursive: true });
    const referenced = new Set(this.store.listResearchAttachmentObjectKeys());
    const startupTime = this.startedAt;
    for (const entry of await readdir(this.objectRoot, { withFileTypes: true })) {
      if (!entry.isFile() || referenced.has(entry.name) || (!entry.name.endsWith(".bin") && !entry.name.endsWith(".tmp") && !entry.name.endsWith(".deleting"))) continue;
      const path = join(this.objectRoot, entry.name);
      const details = await stat(path);
      if (details.mtimeMs < startupTime) await rm(path, { force: true });
    }
    const parsingRoot = join(this.objectRoot, "parsing");
    const parserEntries = await readdir(parsingRoot, { withFileTypes: true }).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });
    for (const entry of parserEntries) {
      if (!entry.isDirectory() || !/^[0-9a-f-]{36}$/i.test(entry.name) || referenced.has(`${entry.name}.bin`)) continue;
      const path = this.parsingDirectory(entry.name);
      if ((await stat(path)).mtimeMs < startupTime) await rm(path, { recursive: true, force: true });
    }
  }

  private wasCancelled(id: string): boolean {
    return this.cancelled.has(id) || this.store.getResearchImportTask(id)?.status === "cancelled";
  }

  private scheduleRecovery(): void {
    if (this.recoveryScheduled) return;
    this.recoveryScheduled = true;
    setImmediate(() => {
      this.recoveryScheduled = false;
      void this.resumeTasks().catch(() => undefined);
    });
  }

  private scheduleTask(id: string): void {
    this.scheduledTasks += 1;
    setImmediate(() => {
      this.scheduledTasks -= 1;
      void this.processTask(id).catch(() => undefined);
    });
  }
}

class DeterministicDocxParseError extends DocumentParseError {}

export async function parseResearchDocument(
  attachment: ResearchAttachmentRecord, bytes: Uint8Array, parser: DocumentParser,
  context: Pick<DocumentParseInput, "workDirectory" | "signal" | "onProgress" | "taskId" | "persistAsset">,
): Promise<Pick<ResearchContentSnapshotRecord, "blocks" | "parser"> & { assets?: ParsedDocumentAsset[]; persistedResources?: NonNullable<ResearchContentSnapshotRecord["resources"]> }> {
  if (attachment.mimeType === "text/plain") {
    return { blocks: blocksFromParsed(splitPlainText(Buffer.from(bytes).toString("utf8")), "text") };
  }
  if (attachment.mimeType === "text/markdown") {
    const artifact = artifactForParser(attachment);
    return { blocks: blocksFromParsed(parseMarkdown(Buffer.from(bytes).toString("utf8"), artifact), "markdown") };
  }
  if (attachment.mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") await validateDocxArchive(bytes);
  return parser.parse({ attachment, bytes, ...context });
}

function artifactForParser(attachment: ResearchAttachmentRecord) {
  return {
    id: attachment.id,
    fileName: attachment.fileName,
    mimeType: attachment.mimeType,
    size: attachment.size,
    checksum: attachment.checksum,
    objectPath: "",
    status: "stored" as const,
    createdAt: attachment.createdAt,
  };
}

function blocksFromParsed(
  parsed: Array<{ text: string; locator?: import("@clew/capture-contracts").CaptureLocator }>,
  kind: "text" | "markdown" | "pdf",
): ResearchContentBlock[] {
  return parsed.map((fragment, ordinal) => ({
    id: randomUUID(),
    ordinal,
    text: fragment.text,
    anchor: anchorFor(fragment.text, fragment.locator, kind),
  }));
}

function anchorFor(
  text: string,
  locator: import("@clew/capture-contracts").CaptureLocator | undefined,
  kind: "text" | "markdown" | "pdf",
): ResearchContentAnchor {
  const exact = text.slice(0, 500);
  if (kind === "pdf" && locator?.kind === "file" && locator.pageNumber) {
    return { kind: "pdf", pageNumber: locator.pageNumber, exact };
  }
  const startLine = locator && "startLine" in locator ? locator.startLine ?? 1 : 1;
  const endLine = locator && "endLine" in locator ? locator.endLine ?? startLine : startLine;
  if (kind === "markdown" && locator?.kind === "file") {
    return {
      kind: "markdown",
      startLine,
      endLine,
      blockType: locator.blockType ?? "paragraph",
      heading: locator.heading,
      exact,
    };
  }
  return { kind: "text", startLine, endLine, exact };
}

async function validateDocxArchive(bytes: Uint8Array): Promise<void> {
  const buffer = Buffer.from(bytes);
  const minimumEocdOffset = Math.max(0, buffer.length - 65_557);
  let eocdOffset = -1;
  for (let offset = buffer.length - 22; offset >= minimumEocdOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) {
      eocdOffset = offset;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error("DOCX central directory is missing");

  const diskNumber = buffer.readUInt16LE(eocdOffset + 4);
  const centralDisk = buffer.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = buffer.readUInt16LE(eocdOffset + 8);
  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  const centralSize = buffer.readUInt32LE(eocdOffset + 12);
  const centralOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (diskNumber || centralDisk || entriesOnDisk !== entryCount) throw new DeterministicDocxParseError("暂不支持分卷压缩的 DOCX 文件，无法导入。");
  if (entryCount > DOCX_MAX_ENTRIES) throw new DeterministicDocxParseError(`DOCX 归档条目数量超过安全上限（最多 ${DOCX_MAX_ENTRIES} 项），无法导入。`);
  if (centralOffset + centralSize > eocdOffset) throw new Error("DOCX central directory is invalid");

  let offset = centralOffset;
  let totalOutputBytes = 0;
  let hasContentTypes = false;
  let hasDocument = false;
  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > eocdOffset || buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error("DOCX central directory entry is invalid");
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const fileNameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const nextOffset = offset + 46 + fileNameLength + extraLength + commentLength;
    if (nextOffset > eocdOffset) throw new Error("DOCX central directory entry is truncated");
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) throw new DeterministicDocxParseError("暂不支持 ZIP64 格式的 DOCX 文件，无法导入。");
    if (flags & 1) throw new DeterministicDocxParseError("暂不支持加密保护的 DOCX 文件，无法导入。");
    if (method !== 0 && method !== 8) throw new Error("DOCX uses an unsupported compression method");

    const fileName = buffer.subarray(offset + 46, offset + 46 + fileNameLength).toString("utf8").replace(/\\/g, "/");
    if (fileName === "[Content_Types].xml") hasContentTypes = true;
    if (fileName === "word/document.xml") hasDocument = true;
    if (localOffset + 30 > centralOffset || buffer.readUInt32LE(localOffset) !== 0x04034b50) throw new Error("DOCX local file entry is invalid");
    const localFileNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataOffset = localOffset + 30 + localFileNameLength + localExtraLength;
    const dataEnd = dataOffset + compressedSize;
    if (dataEnd > centralOffset) throw new Error("DOCX compressed entry is truncated");

    if (!fileName.endsWith("/")) {
      if (uncompressedSize > DOCX_MAX_ENTRY_BYTES) throw new DeterministicDocxParseError("DOCX 单个条目解压体积超过 100 MiB 安全上限，无法导入。");
      const remainingTotalBudget = DOCX_MAX_TOTAL_BYTES - totalOutputBytes;
      if (uncompressedSize > remainingTotalBudget) throw new DeterministicDocxParseError("DOCX 解压后内容总量超过 100 MiB 安全上限，无法导入。");
      const compressed = buffer.subarray(dataOffset, dataEnd);
      let output: Buffer;
      if (method === 0) {
        output = compressed;
      } else {
        try {
          output = await inflateRawAsync(compressed, { maxOutputLength: Math.min(DOCX_MAX_ENTRY_BYTES, remainingTotalBudget) }) as Buffer;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") {
            throw new DeterministicDocxParseError(
              remainingTotalBudget < DOCX_MAX_ENTRY_BYTES
                ? "DOCX 解压后内容总量超过 100 MiB 安全上限，无法导入。"
                : "DOCX 单个条目解压体积超过 100 MiB 安全上限，无法导入。",
            );
          }
          throw error;
        }
      }
      if (output.byteLength !== uncompressedSize) throw new Error("DOCX archive entry size does not match its directory record");
      if (compressedSize === 0 ? output.byteLength !== 0 : output.byteLength / compressedSize > DOCX_MAX_COMPRESSION_RATIO) {
        throw new DeterministicDocxParseError("DOCX 归档压缩率超过安全限制，无法导入。");
      }
      totalOutputBytes += output.byteLength;
      if (totalOutputBytes > DOCX_MAX_TOTAL_BYTES) throw new DeterministicDocxParseError("DOCX 解压后内容总量超过 100 MiB 安全上限，无法导入。");
    }
    offset = nextOffset;
  }
  if (offset !== centralOffset + centralSize || !hasContentTypes || !hasDocument) throw new Error("DOCX package structure is invalid");
}

export function validateResearchImportContent(mimeType: ResearchImportMimeType, bytes: Uint8Array): void {
  const buffer = Buffer.from(bytes);
  if (mimeType === "application/pdf" && !buffer.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
    throw new ResearchImportValidationError("File content does not match PDF", "invalid_file_content");
  }
  if (mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" && !buffer.subarray(0, 2).equals(Buffer.from("PK"))) {
    throw new ResearchImportValidationError("File content does not match DOCX", "invalid_file_content");
  }
  if (mimeType === "text/plain" || mimeType === "text/markdown") {
    try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { throw new ResearchImportValidationError("Text files must contain valid UTF-8 text", "invalid_file_content"); }
  }
}

export class ResearchImportValidationError extends Error {
  constructor(message: string, readonly code = "invalid_request") { super(message); }
}
export class ResearchImportConflictError extends Error {
  constructor(message: string, readonly code = "idempotency_conflict") { super(message); }
}
export class ResearchImportNotFoundError extends Error {}
