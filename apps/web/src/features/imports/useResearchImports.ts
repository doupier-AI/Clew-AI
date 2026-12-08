import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ResearchSessionView } from "@clew/capture-contracts";
import { isApiErrorCode, isUnauthorized, NetworkError } from "../../api/errors";
import { deleteCachedContentSnapshot } from "../../api/local-read-cache";
import type { ImportEventStream } from "../../api/import-events";
import { useServices } from "../../app/services";
import { importUploadErrorCopy, resolveImportMimeType, validateImportFile } from "./import-file";
import { applyImportEvent, listImportItems, upsertAttachment, upsertImportTask } from "./import-view";
import type { ImportListItem } from "./import-view";

/** 上传结果不确定时保留的同一文件与同一幂等键，重试不会产生重复附件。 */
export interface PendingUpload {
  file: File;
  key: string;
  fileName: string;
  sessionId: string;
}

export interface ResearchImportsController {
  items: ImportListItem[];
  uploadError: string | null;
  actionError: string | null;
  pendingUpload: PendingUpload | null;
  actingTaskIds: ReadonlySet<string>;
  upload(file: File): Promise<string | undefined>;
  retryPendingUpload(): Promise<string | undefined>;
  dismissPendingUpload(): void;
  cancel(taskId: string): Promise<void>;
  retry(taskId: string): Promise<void>;
  deleteAttachment(attachmentId: string): Promise<void>;
}

type ImportView = Pick<ResearchSessionView, "attachments" | "importTasks">;
type ViewUpdater<T extends ImportView> = (updater: (view: T) => T) => void;

/**
 * 研究文件导入控制器：服务端是唯一事实来源。
 * - 上传使用原始 File body、编码文件名、稳定 MIME 与会话内独立幂等键；
 * - 网络结果不确定时刷新服务端事实，并保留同一文件与键供用户安全重试；
 * - queued / running 任务维持导入 SSE 连接，终态后对齐完整会话视图；
 * - 取消、重试失败时以 GET 对齐，不创建前端伪记录。
 */
export function useResearchImports<T extends ImportView>(
  sessionId: string,
  view: T | undefined,
  updateView: ViewUpdater<T>,
  announce: (message: string) => void,
  escalateError: (error: unknown) => void,
  loadView?: () => Promise<T>,
  scopeId: string = sessionId,
): ResearchImportsController {
  const { api, connectImportEvents } = useServices();
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingUpload, setPendingUpload] = useState<PendingUpload | null>(null);
  const [actingTaskIds, setActingTaskIds] = useState<ReadonlySet<string>>(new Set());
  const streamsRef = useRef(new Map<string, ImportEventStream>());
  // 同会话内节点切换也会结束当前导入交互；旧请求不能覆盖新节点视图。
  const scope = useMemo(() => ({ sessionId, scopeId }), [sessionId, scopeId]);
  const scopeRef = useRef<typeof scope | null>(scope);
  scopeRef.current = scope;
  const isCurrentScope = useCallback(() => scopeRef.current === scope, [scope]);

  const closeAllStreams = useCallback(() => {
    for (const stream of streamsRef.current.values()) stream.close();
    streamsRef.current.clear();
  }, []);

  // 会话切换或卸载时关闭全部导入事件连接，并清除只属于旧会话的瞬时状态
  useEffect(() => {
    setPendingUpload(null);
    setUploadError(null);
    setActionError(null);
    // 空集合时返回原引用：React 以 Object.is 判断是否跳过渲染——无条件 new Set()
    // 会在无害的会话上下文切换（如稳定地址下 ""→真实 ID 的派生翻转）时制造多余
    // 渲染周期，打断正在进行的键盘交互。
    setActingTaskIds((previous) => (previous.size === 0 ? previous : new Set()));
    scopeRef.current = scope;
    return () => {
      if (scopeRef.current === scope) scopeRef.current = null;
      closeAllStreams();
    };
  }, [scope, closeAllStreams]);

  /** 以服务端会话视图对齐；公开视图不暴露服务端幂等键。 */
  const alignFromServer = useCallback(
    async (): Promise<boolean> => {
      try {
        const fresh = loadView ? await loadView() : await api.getResearchSessionView(sessionId) as unknown as T;
        if (!isCurrentScope()) return false;
        updateView(() => fresh);
        return true;
      } catch {
        return false;
      }
    },
    [api, sessionId, updateView, loadView, isCurrentScope],
  );

  const alignTask = useCallback(
    async (taskId: string) => {
      try {
        const task = await api.getResearchImportTask(sessionId, taskId);
        if (!isCurrentScope()) return;
        updateView((current) => ({ ...current, importTasks: upsertImportTask(current.importTasks, task) }));
      } catch {
        // 对齐失败时保留已显示内容
      }
    },
    [api, sessionId, updateView, isCurrentScope],
  );

  // 为进行中（queued / running）的导入任务维持渐进事件连接
  useEffect(() => {
    if (!view) return;
    for (const task of view.importTasks ?? []) {
      if (task.status !== "queued" && task.status !== "running") continue;
      if (streamsRef.current.has(task.id)) continue;
      const stream = connectImportEvents({
        sessionId,
        taskId: task.id,
        getTask: (id) => api.getResearchImportTask(sessionId, id),
        onEvent: (event) => {
          if (!isCurrentScope()) return;
          updateView((current) => applyImportEvent(current, event));
        },
        onTask: (updated) => {
          if (!isCurrentScope()) return;
          updateView((current) => ({ ...current, importTasks: upsertImportTask(current.importTasks, updated) }));
          if (updated.status === "completed" || updated.status === "failed" || updated.status === "cancelled") {
            streamsRef.current.get(updated.id)?.close();
            streamsRef.current.delete(updated.id);
            announce(
              updated.status === "completed"
                ? "文件解析完成，可以阅读"
                : updated.status === "failed"
                  ? "文件导入失败，可以重试"
                  : "已取消导入",
            );
            // 终态确认后与服务端对齐完整视图（附件获得 contentSnapshotId）
            void alignFromServer();
          }
        },
        onError: (error) => {
          if (!isCurrentScope()) return;
          if (isUnauthorized(error)) {
            closeAllStreams();
            escalateError(error);
          }
        },
      });
      streamsRef.current.set(task.id, stream);
    }
  }, [view, api, connectImportEvents, updateView, announce, escalateError, closeAllStreams, alignFromServer, isCurrentScope]);

  // 页面恢复可见或网络恢复时立即同步一次
  useEffect(() => {
    const syncAll = () => {
      for (const stream of streamsRef.current.values()) stream.syncNow({ force: false });
    };
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      syncAll();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", syncAll);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("online", syncAll);
    };
  }, []);

  const sendFile = useCallback(
    async (file: File, key: string) => {
      const requestSessionId = sessionId;
      const isCurrentSession = isCurrentScope;
      const mimeType = resolveImportMimeType(file.name, file.type);
      if (!mimeType) {
        setUploadError("仅支持 TXT、Markdown、DOCX、PDF 文件。");
        return;
      }
      try {
        const accepted = await api.createResearchImport(requestSessionId, file, file.name, mimeType, key);
        if (!isCurrentSession()) return;
        setPendingUpload(null);
        setUploadError(null);
        updateView((current) => ({
          ...current,
          attachments: upsertAttachment(current.attachments, accepted.attachment),
          importTasks: upsertImportTask(current.importTasks, accepted.task),
        }));
        announce(`已收到 ${file.name}，正在解析`);
        return accepted.attachment.id;
      } catch (error) {
        if (!isCurrentSession()) return;
        if (isUnauthorized(error)) {
          closeAllStreams();
          escalateError(error);
          return;
        }
        if (isApiErrorCode(error, "idempotency_conflict")) {
          // 同键不同文件：不创建前端伪记录，直接与服务端对齐
          await alignFromServer();
          if (!isCurrentSession()) return;
          setUploadError("这次上传与已有记录冲突，已刷新为最新状态；请核对后重试。");
          return;
        }
        if (error instanceof NetworkError) {
          // 结果不确定：刷新服务端事实，但不依赖公开 DTO 暴露内部幂等键。
          // 保留相同文件与键；用户重试时服务端会返回同一受理记录，不会重复创建。
          await alignFromServer();
          if (!isCurrentSession()) return;
          setPendingUpload({ file, key, fileName: file.name, sessionId: requestSessionId });
          setUploadError("上传结果不确定：已刷新服务端状态。可用同一请求重试，不会产生重复附件。");
          return;
        }
        setUploadError(importUploadErrorCopy(error));
      }
    },
    [api, sessionId, updateView, announce, escalateError, closeAllStreams, alignFromServer, isCurrentScope],
  );

  const upload = useCallback(
    async (file: File) => {
      setUploadError(null);
      setActionError(null);
      setPendingUpload(null);
      const problem = validateImportFile(file.name, file.type, file.size);
      if (problem) {
        setUploadError(problem);
        return;
      }
      return sendFile(file, crypto.randomUUID());
    },
    [sendFile],
  );

  const retryPendingUpload = useCallback(async () => {
    const pending = pendingUpload;
    if (!pending || pending.sessionId !== sessionId) return;
    setUploadError(null);
    return sendFile(pending.file, pending.key);
  }, [pendingUpload, sessionId, sendFile]);

  const dismissPendingUpload = useCallback(() => {
    setPendingUpload(null);
    setUploadError(null);
  }, []);

  const markActing = useCallback((taskId: string, acting: boolean) => {
    setActingTaskIds((previous) => {
      const next = new Set(previous);
      if (acting) next.add(taskId);
      else next.delete(taskId);
      return next;
    });
  }, []);

  const cancel = useCallback(
    async (taskId: string) => {
      const isCurrentSession = isCurrentScope;
      setActionError(null);
      markActing(taskId, true);
      try {
        const task = await api.cancelResearchImport(sessionId, taskId);
        if (!isCurrentSession()) return;
        updateView((current) => ({ ...current, importTasks: upsertImportTask(current.importTasks, task) }));
        announce("已取消导入");
      } catch (error) {
        if (!isCurrentSession()) return;
        if (isUnauthorized(error)) {
          closeAllStreams();
          escalateError(error);
          return;
        }
        if (isApiErrorCode(error, "import_not_cancellable")) {
          // 状态已变化：以服务端为准刷新，不创建前端伪记录
          await alignTask(taskId);
          return;
        }
        setActionError("取消没有成功，请稍后再试。");
      } finally {
        if (isCurrentSession()) markActing(taskId, false);
      }
    },
    [api, sessionId, updateView, announce, escalateError, closeAllStreams, alignTask, markActing, isCurrentScope],
  );

  const retry = useCallback(
    async (taskId: string) => {
      const isCurrentSession = isCurrentScope;
      setActionError(null);
      markActing(taskId, true);
      try {
        // 重试保留同一任务、附件与稳定 ID，任务回到 queued 后由事件连接接管
        const task = await api.retryResearchImport(sessionId, taskId);
        if (!isCurrentSession()) return;
        updateView((current) => ({ ...current, importTasks: upsertImportTask(current.importTasks, task) }));
        announce("已重新排队，正在解析");
      } catch (error) {
        if (!isCurrentSession()) return;
        if (isUnauthorized(error)) {
          closeAllStreams();
          escalateError(error);
          return;
        }
        if (isApiErrorCode(error, "import_not_retryable")) {
          await alignTask(taskId);
          return;
        }
        setActionError("重试没有成功，请稍后再试。");
      } finally {
        if (isCurrentSession()) markActing(taskId, false);
      }
    },
    [api, sessionId, updateView, announce, escalateError, closeAllStreams, alignTask, markActing, isCurrentScope],
  );

  const deleteAttachment = useCallback(async (attachmentId: string) => {
    setActionError(null);
    const snapshotId = view?.attachments?.find((attachment) => attachment.id === attachmentId)?.contentSnapshotId;
    try {
      await api.deleteResearchAttachment(sessionId, attachmentId);
      if (snapshotId) void deleteCachedContentSnapshot(sessionId, snapshotId);
      if (!isCurrentScope()) return;
      updateView((current) => ({
        ...current,
        attachments: current.attachments?.filter((attachment) => attachment.id !== attachmentId),
        importTasks: current.importTasks?.filter((task) => task.attachmentId !== attachmentId),
      }));
      announce("材料已删除");
    } catch (error) {
      if (!isCurrentScope()) return;
      if (isUnauthorized(error)) {
        closeAllStreams();
        escalateError(error);
        return;
      }
      setActionError(
        isApiErrorCode(error, "attachment_busy")
          ? (error instanceof Error && error.message.trim() ? error.message.trim() : "请先取消正在进行的导入，再删除材料。")
          : "材料删除失败，请稍后再试。",
      );
    }
  }, [api, sessionId, view?.attachments, updateView, announce, closeAllStreams, escalateError, isCurrentScope]);

  return {
    items: view ? listImportItems(view) : [],
    uploadError,
    actionError,
    pendingUpload,
    actingTaskIds,
    upload,
    retryPendingUpload,
    dismissPendingUpload,
    cancel,
    retry,
    deleteAttachment,
  };
}
