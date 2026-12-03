import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { ResearchDocumentView } from "@clew/capture-contracts";
import { apiErrorCopy, isUnauthorized } from "../../api/errors";
import { isRadialTransitionActive, onRadialTransitionIdle } from "../../app/radial-view-transition";
import { useServices } from "../../app/services";
import { SESSIONS_CHANGED_EVENT, type SessionsChangedDetail } from "../navigation/session-events";
import {
  clearApiDocumentCache,
  fetchDocumentViewDeduplicated,
  getCachedDocumentView,
  hasPendingDocumentStatus,
  invalidateCachedDocumentsForSession,
  invalidateCachedDocumentView,
  setCachedDocumentView,
} from "./document-view-cache";

const INVALIDATING_SESSION_EVENT_KINDS = new Set<NonNullable<SessionsChangedDetail["kind"]>>([
  "archived",
  "unarchived",
  "trashed",
  "restored",
  "deleted",
]);

const DOCUMENT_POLL_BACKOFF_MS = [600, 1200, 2500] as const;
const DOCUMENT_ERROR_BACKOFF_MS = [2000, 4000, 8000, 10000] as const;

function documentProgressKey(view: ResearchDocumentView | undefined): string {
  if (!view) return "";
  return [
    view.document.status,
    view.translationTask?.status ?? "",
    view.translationTask?.progress.completedBlocks ?? 0,
    view.translationTask?.progress.totalBlocks ?? 0,
    view.markerTask?.status ?? "",
  ].join("|");
}

interface DocumentSessionState {
  documentId: string;
  view?: ResearchDocumentView;
  error?: string;
}

export interface DocumentSessionController {
  view?: ResearchDocumentView;
  error?: string;
  setError: Dispatch<SetStateAction<string | undefined>>;
  refresh(): Promise<ResearchDocumentView | undefined>;
  updateView(updater: (current: ResearchDocumentView) => ResearchDocumentView): void;
}

/**
 * 文档会话级 SWR 控制器：
 * - 命中热缓存时首帧同步呈现，彻底消除反复切文档时的骨架屏闪烁；
 * - 使用 generationRef + 串行 setTimeout(500) 轮询，杜绝旧 setInterval 重叠请求与跨文档覆盖；
 * - 圆形转场期间若已有热缓存则延后至 onRadialTransitionIdle 再静默重校验；
 * - 在 SESSIONS_CHANGED_EVENT（archived / unarchived / trashed / restored / deleted）时自动失效对应缓存。
 */
export function useDocumentSession(documentId: string): DocumentSessionController {
  const { api } = useServices();
  const [state, setState] = useState<DocumentSessionState>(() => ({
    documentId,
    view: getCachedDocumentView(api, documentId),
  }));
  const [reloadNonce, setReloadNonce] = useState(0);
  const generationRef = useRef(0);
  const requestSeqRef = useRef(0);
  const activeDocumentIdRef = useRef(documentId);
  activeDocumentIdRef.current = documentId;

  const syncedView = state.documentId === documentId ? state.view : getCachedDocumentView(api, documentId);
  const syncedError = state.documentId === documentId ? state.error : undefined;
  const syncedViewRef = useRef(syncedView);
  syncedViewRef.current = syncedView;
  const currentSessionIdRef = useRef(syncedView?.document.sessionId ?? "");
  currentSessionIdRef.current = syncedView?.document.sessionId ?? "";

  const setError = useCallback<Dispatch<SetStateAction<string | undefined>>>(
    (nextError) => {
      setState((current) => {
        const baseError = current.documentId === documentId ? current.error : undefined;
        const resolvedError = typeof nextError === "function" ? nextError(baseError) : nextError;
        if (current.documentId === documentId && current.error === resolvedError) return current;
        return {
          documentId,
          view: current.documentId === documentId ? current.view : getCachedDocumentView(api, documentId),
          error: resolvedError,
        };
      });
    },
    [api, documentId],
  );

  const updateView = useCallback(
    (updater: (current: ResearchDocumentView) => ResearchDocumentView) => {
      if (!documentId) return;
      requestSeqRef.current += 1;
      setState((current) => {
        const baseView = current.documentId === documentId ? current.view : getCachedDocumentView(api, documentId);
        if (!baseView) return current;
        const nextView = updater(baseView);
        setCachedDocumentView(api, nextView);
        return {
          documentId,
          view: nextView,
          error: current.documentId === documentId ? current.error : undefined,
        };
      });
    },
    [api, documentId],
  );

  const refresh = useCallback(async (): Promise<ResearchDocumentView | undefined> => {
    if (!documentId) return undefined;
    const generation = generationRef.current;
    const seq = ++requestSeqRef.current;
    try {
      const fresh = await api.getDocumentSession(documentId);
      if (
        activeDocumentIdRef.current !== documentId ||
        generationRef.current !== generation ||
        requestSeqRef.current !== seq
      ) {
        return undefined;
      }
      setCachedDocumentView(api, fresh);
      setState({ documentId, view: fresh, error: undefined });
      return fresh;
    } catch (cause) {
      if (
        activeDocumentIdRef.current !== documentId ||
        generationRef.current !== generation ||
        requestSeqRef.current !== seq
      ) {
        return undefined;
      }
      if (isUnauthorized(cause)) {
        clearApiDocumentCache(api);
      }
      setState((current) => ({
        documentId,
        view: current.documentId === documentId ? current.view : getCachedDocumentView(api, documentId),
        error: apiErrorCopy(cause).body,
      }));
      return undefined;
    }
  }, [api, documentId]);

  useEffect(() => {
    if (!documentId) {
      requestSeqRef.current += 1;
      setState({ documentId: "", view: undefined, error: undefined });
      return;
    }
    const generation = ++generationRef.current;
    let stale = false;
    let cancelIdleWait: (() => void) | undefined;
    const isStale = () => stale || generationRef.current !== generation;

    const cached = getCachedDocumentView(api, documentId);
    setState({ documentId, view: cached, error: undefined });

    const runInitialLoad = async () => {
      const seq = ++requestSeqRef.current;
      try {
        const fresh =
          reloadNonce > 0
            ? await api.getDocumentSession(documentId)
            : await fetchDocumentViewDeduplicated(api, documentId);
        if (isStale() || requestSeqRef.current !== seq) return;
        setCachedDocumentView(api, fresh);
        setState({ documentId, view: fresh, error: undefined });
      } catch (cause) {
        if (isStale() || requestSeqRef.current !== seq) return;
        if (isUnauthorized(cause)) {
          clearApiDocumentCache(api);
          setState({ documentId, view: undefined, error: apiErrorCopy(cause).body });
          return;
        }
        if (!cached) {
          setState({ documentId, view: undefined, error: apiErrorCopy(cause).body });
        }
      }
    };

    if (cached && reloadNonce === 0 && isRadialTransitionActive()) {
      cancelIdleWait = onRadialTransitionIdle(() => {
        if (!isStale()) void runInitialLoad();
      });
    } else {
      void runInitialLoad();
    }

    return () => {
      stale = true;
      cancelIdleWait?.();
    };
  }, [api, documentId, reloadNonce]);

  const pending = hasPendingDocumentStatus(syncedView);
  useEffect(() => {
    if (!documentId || !pending) return;
    const generation = generationRef.current;
    let stale = false;
    let pollTimer: number | undefined;
    let pollInFlight = false;
    let pollAttempt = 0;
    let errorAttempt = 0;
    let lastProgressKey = documentProgressKey(syncedViewRef.current);
    const isStale = () => stale || generationRef.current !== generation || activeDocumentIdRef.current !== documentId;

    const clearPollTimer = () => {
      if (pollTimer !== undefined) {
        window.clearTimeout(pollTimer);
        pollTimer = undefined;
      }
    };

    const scheduleNext = (delayMs: number) => {
      if (isStale()) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      clearPollTimer();
      pollTimer = window.setTimeout(() => {
        pollTimer = undefined;
        void runPoll();
      }, delayMs);
    };

    const runPoll = async () => {
      if (isStale() || pollInFlight) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      pollInFlight = true;
      const seq = ++requestSeqRef.current;
      try {
        const fresh = await api.getDocumentSession(documentId);
        if (isStale()) return;
        if (requestSeqRef.current !== seq) {
          if (hasPendingDocumentStatus(syncedViewRef.current)) {
            scheduleNext(DOCUMENT_POLL_BACKOFF_MS[Math.min(pollAttempt, DOCUMENT_POLL_BACKOFF_MS.length - 1)]!);
          }
          return;
        }
        errorAttempt = 0;
        const nextProgressKey = documentProgressKey(fresh);
        if (nextProgressKey !== lastProgressKey) {
          lastProgressKey = nextProgressKey;
          pollAttempt = 0;
        } else {
          pollAttempt = Math.min(pollAttempt + 1, DOCUMENT_POLL_BACKOFF_MS.length - 1);
        }
        setCachedDocumentView(api, fresh);
        setState({ documentId, view: fresh, error: undefined });
        if (hasPendingDocumentStatus(fresh)) {
          scheduleNext(DOCUMENT_POLL_BACKOFF_MS[Math.min(pollAttempt, DOCUMENT_POLL_BACKOFF_MS.length - 1)]!);
        }
      } catch (cause) {
        if (isStale() || requestSeqRef.current !== seq) return;
        if (isUnauthorized(cause)) {
          clearApiDocumentCache(api);
          setState((current) => ({
            documentId,
            view: current.documentId === documentId ? current.view : undefined,
            error: apiErrorCopy(cause).body,
          }));
          return;
        }
        setState((current) => ({
          documentId,
          view: current.documentId === documentId ? current.view : getCachedDocumentView(api, documentId),
          error: apiErrorCopy(cause).body,
        }));
        if (errorAttempt < DOCUMENT_ERROR_BACKOFF_MS.length) {
          const delay = DOCUMENT_ERROR_BACKOFF_MS[errorAttempt]!;
          errorAttempt += 1;
          scheduleNext(delay);
        }
      } finally {
        pollInFlight = false;
      }
    };

    const onVisibilityChange = () => {
      if (isStale()) return;
      if (document.visibilityState === "hidden") {
        clearPollTimer();
        return;
      }
      if (document.visibilityState === "visible") {
        errorAttempt = 0;
        clearPollTimer();
        void runPoll();
      }
    };

    const onOnline = () => {
      if (isStale()) return;
      if (document.visibilityState === "hidden") return;
      if (pollTimer === undefined && !pollInFlight) {
        errorAttempt = 0;
        void runPoll();
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", onOnline);
    scheduleNext(DOCUMENT_POLL_BACKOFF_MS[0]);
    return () => {
      stale = true;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("online", onOnline);
      clearPollTimer();
    };
  }, [api, documentId, pending]);

  useEffect(() => {
    if (!documentId) return;
    const onSessionsChanged = (event: Event) => {
      const detail = (event as CustomEvent<SessionsChangedDetail | undefined>).detail;
      if (!detail?.kind || !INVALIDATING_SESSION_EVENT_KINDS.has(detail.kind)) return;
      const activeSessionId = currentSessionIdRef.current;
      if (detail.sessionIds?.length) {
        for (const sid of detail.sessionIds) {
          invalidateCachedDocumentsForSession(api, sid);
        }
        if (activeSessionId && detail.sessionIds.includes(activeSessionId)) {
          invalidateCachedDocumentView(api, documentId);
          if (detail.kind !== "trashed" && detail.kind !== "deleted") {
            setReloadNonce((nonce) => nonce + 1);
          }
        }
        return;
      }
      invalidateCachedDocumentView(api, documentId);
      if (detail.kind !== "trashed" && detail.kind !== "deleted") {
        setReloadNonce((nonce) => nonce + 1);
      }
    };
    window.addEventListener(SESSIONS_CHANGED_EVENT, onSessionsChanged);
    return () => window.removeEventListener(SESSIONS_CHANGED_EVENT, onSessionsChanged);
  }, [api, documentId]);

  return useMemo(
    () => ({
      view: syncedView,
      error: syncedError,
      setError,
      refresh,
      updateView,
    }),
    [syncedView, syncedError, setError, refresh, updateView],
  );
}
