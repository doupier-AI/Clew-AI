import { useCallback, useEffect, useRef, useState } from "react";
import type {
  NodeGrowthAccepted,
  ResearchSelectionAnchor,
  ResearchTermPreviewInput,
  ResearchTermPreviewRecord,
  TermMarker,
} from "@clew/capture-contracts";
import { hashBodyContent, researchTermPreviewMarkerKey } from "@clew/capture-contracts";
import { useServices } from "../../app/services";
import {
  applyTermPreviewEvent,
  isExplanationStreamActive,
  preserveActiveToolLabelOnHydration,
  type TermPreviewEventStream,
} from "../../api/term-preview-events";

export interface TermPreviewController {
  previews: Record<string, ResearchTermPreviewRecord>;
  selectionRequests: Record<string, SelectionExplanationRequest>;
  requestErrors: Record<string, string>;
  start(messageId: string, marker: TermMarker): void;
  startSelection(sessionId: string, anchor: Extract<ResearchSelectionAnchor, { kind: "message" }>, marker: TermMarker): void;
  retry(preview: ResearchTermPreviewRecord): void;
  expand(preview: ResearchTermPreviewRecord): void;
  /** mention 为用户实际点击的那次提及；服务端以它作为子节点来源锚点（ADR-0029）。 */
  grow(preview: ResearchTermPreviewRecord, mention?: ResearchTermPreviewInput): Promise<NodeGrowthAccepted>;
  /** 立即打开本处解释节点，进行中的任务在节点内继续显示。 */
  growMarker(messageId: string, marker: TermMarker): Promise<NodeGrowthAccepted>;
}

export interface SelectionExplanationRequest {
  anchor: Extract<ResearchSelectionAnchor, { kind: "message" }>;
  marker: TermMarker;
}

export function termPreviewClientKey(messageId: string, marker: TermMarker): string {
  return researchTermPreviewMarkerKey(messageId, marker);
}

export function useTermPreviews(nodeId: string, onError?: (error: unknown) => void, savedPreviews?: readonly ResearchTermPreviewRecord[]): TermPreviewController {
  const { api, connectTermPreviewEvents } = useServices();
  const [previews, setPreviews] = useState<Record<string, ResearchTermPreviewRecord>>({});
  const [requestErrors, setRequestErrors] = useState<Record<string, string>>({});
  const [selectionRequests, setSelectionRequests] = useState<Record<string, SelectionExplanationRequest>>({});
  const previewsRef = useRef(previews);
  const streamsRef = useRef(new Map<string, TermPreviewEventStream>());
  const gapSyncingRef = useRef(new Set<string>());
  const requestsRef = useRef(new Map<string, Promise<ResearchTermPreviewRecord>>());
  const scopeRef = useRef(0);
  previewsRef.current = previews;

  const updatePreview = useCallback((preview: ResearchTermPreviewRecord, alias?: string) => {
    const key = termPreviewClientKey(preview.messageId, preview.marker);
    const next = { ...previewsRef.current, [key]: preview, ...(alias ? { [alias]: preview } : {}) };
    for (const [entry, saved] of Object.entries(next)) if (saved.id === preview.id) next[entry] = preview;
    previewsRef.current = next;
    setPreviews(next);
  }, []);

  const closeStream = useCallback((previewId: string) => {
    streamsRef.current.get(previewId)?.close();
    streamsRef.current.delete(previewId);
    gapSyncingRef.current.delete(previewId);
  }, []);

  const connect = useCallback((preview: ResearchTermPreviewRecord) => {
    if (!isExplanationStreamActive(preview)) return;
    if (streamsRef.current.has(preview.id)) return;
    const scope = scopeRef.current;
    const key = termPreviewClientKey(preview.messageId, preview.marker);
    const stream = connectTermPreviewEvents({
      taskId: preview.id,
      getTask: (id) => api.getResearchTermPreviewTask(id),
      onConnected: () => {
        gapSyncingRef.current.delete(preview.id);
      },
      onEvent: (event) => {
        if (scope !== scopeRef.current) return;
        const targetId = event.type === "delta" || event.type === "thinking_delta" || event.type === "activity"
          ? event.previewId
          : event.preview.id;
        if (targetId !== preview.id) return;
        if (event.type !== "delta" && event.type !== "thinking_delta" && event.type !== "activity") {
          if (event.preview.nodeId !== preview.nodeId
            || termPreviewClientKey(event.preview.messageId, event.preview.marker) !== key) return;
          if (event.type === "snapshot") {
            gapSyncingRef.current.delete(preview.id);
          }
        }
        const current = previewsRef.current[key];
        const applied = applyTermPreviewEvent(current, event);
        if (applied.gap) {
          if (!gapSyncingRef.current.has(preview.id)) {
            gapSyncingRef.current.add(preview.id);
            streamsRef.current.get(preview.id)?.syncNow({ force: true });
          }
          return;
        }
        if (applied.record && applied.record !== current) {
          updatePreview(applied.record);
        }
      },
      onTask: (updated) => {
        if (scope !== scopeRef.current || updated.id !== preview.id
          || updated.nodeId !== preview.nodeId || termPreviewClientKey(updated.messageId, updated.marker) !== key) return;
        const current = previewsRef.current[key];
        updatePreview(preserveActiveToolLabelOnHydration(current, updated));
        if (!isExplanationStreamActive(updated)) closeStream(preview.id);
      },
      onReconnecting: () => undefined,
      onFallbackToPolling: () => undefined,
      onError,
    });
    streamsRef.current.set(preview.id, stream);
  }, [api, closeStream, connectTermPreviewEvents, onError, updatePreview]);

  useEffect(() => {
    previewsRef.current = {};
    setPreviews({});
    setRequestErrors({});
    setSelectionRequests({});
    requestsRef.current.clear();
    for (const stream of streamsRef.current.values()) stream.close();
    streamsRef.current.clear();
    gapSyncingRef.current.clear();
    return () => {
      scopeRef.current += 1;
      for (const stream of streamsRef.current.values()) stream.close();
      streamsRef.current.clear();
      gapSyncingRef.current.clear();
    };
  }, [nodeId]);

  useEffect(() => {
    for (const preview of savedPreviews ?? []) {
      if (preview.nodeId !== nodeId) continue;
      const key = termPreviewClientKey(preview.messageId, preview.marker);
      const current = previewsRef.current[key];
      if (current && current.updatedAt >= preview.updatedAt) continue;
      const hydrated = preserveActiveToolLabelOnHydration(current, preview);
      updatePreview(hydrated);
      connect(hydrated);
    }
  }, [connect, nodeId, savedPreviews, updatePreview]);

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

  const ensurePreview = useCallback((messageId: string, marker: TermMarker): Promise<ResearchTermPreviewRecord> => {
    const key = termPreviewClientKey(messageId, marker);
    const existing = previewsRef.current[key];
    if (existing) {
      connect(existing);
      return Promise.resolve(existing);
    }
    const pending = requestsRef.current.get(key);
    if (pending) return pending;
    const identityFingerprint = hashBodyContent(key);
    const idempotencyKey = `term-preview:${nodeId}:${messageId}:${identityFingerprint}`;
    const scope = scopeRef.current;
    const request = api.startResearchTermPreview(nodeId, { messageId, marker }, idempotencyKey).then((accepted) => {
      if (scope !== scopeRef.current) throw new Error("研究节点已切换");
      if (accepted.preview.nodeId !== nodeId || accepted.preview.messageId !== messageId
        || (termPreviewClientKey(accepted.preview.messageId, accepted.preview.marker) !== key && accepted.requestedMarkerKey !== key)) {
        throw new Error("解释来源与当前标记位置不一致");
      }
      updatePreview(accepted.preview, key);
      connect(accepted.preview);
      return accepted.preview;
    }).finally(() => {
      if (requestsRef.current.get(key) === request) requestsRef.current.delete(key);
    });
    requestsRef.current.set(key, request);
    return request;
  }, [api, connect, nodeId, updatePreview]);

  const start = useCallback((messageId: string, marker: TermMarker) => {
    const key = termPreviewClientKey(messageId, marker);
    const scope = scopeRef.current;
    setRequestErrors((previous) => {
      if (!(key in previous)) return previous;
      const next = { ...previous };
      delete next[key];
      return next;
    });
    void ensurePreview(messageId, marker).catch((error) => {
      if (scope !== scopeRef.current) return;
      setRequestErrors((previous) => ({ ...previous, [key]: error instanceof Error ? error.message : "解释请求失败" }));
      onError?.(error);
    });
  }, [ensurePreview, onError]);

  const startSelection = useCallback((sessionId: string, anchor: Extract<ResearchSelectionAnchor, { kind: "message" }>, marker: TermMarker) => {
    const key = termPreviewClientKey(anchor.messageId, marker);
    const scope = scopeRef.current;
    setSelectionRequests(previous => ({ ...previous, [key]: { anchor, marker } }));
    setRequestErrors(previous => { const next = { ...previous }; delete next[key]; return next; });
    const existing = previewsRef.current[key];
    if (existing) { connect(existing); return; }
    if (requestsRef.current.has(key)) return;
    const request = api.createResearchSelection(sessionId, { nodeId, anchor }, crypto.randomUUID()).then(({ selection }) =>
      api.explainResearchSelection(nodeId, selection.id, `selection-explanation:${selection.id}`),
    ).then(accepted => {
      if (scope !== scopeRef.current) throw new Error("研究节点已切换");
      if (accepted.preview.nodeId !== nodeId || accepted.preview.messageId !== anchor.messageId) throw new Error("解释来源与当前选区不一致");
      updatePreview(accepted.preview, key);
      connect(accepted.preview);
      return accepted.preview;
    }).finally(() => {
      if (requestsRef.current.get(key) === request) requestsRef.current.delete(key);
    });
    requestsRef.current.set(key, request);
    void request.catch(error => {
      if (scope !== scopeRef.current) return;
      setRequestErrors(previous => ({ ...previous, [key]: error instanceof Error ? error.message : "解释请求失败" }));
      onError?.(error);
    });
  }, [api, connect, nodeId, onError, updatePreview]);

  const retry = useCallback((preview: ResearchTermPreviewRecord) => {
    closeStream(preview.id);
    const scope = scopeRef.current;
    void api.retryResearchTermPreviewTask(preview.id).then((updated) => {
      if (scope !== scopeRef.current) return;
      if (updated.id !== preview.id || updated.nodeId !== nodeId
        || termPreviewClientKey(updated.messageId, updated.marker) !== termPreviewClientKey(preview.messageId, preview.marker)) return;
      updatePreview(updated);
      connect(updated);
    }).catch((error) => { if (scope === scopeRef.current) onError?.(error); });
  }, [api, closeStream, connect, nodeId, onError, updatePreview]);

  const expand = useCallback((preview: ResearchTermPreviewRecord) => {
    if (preview.conceptNodeId || (preview.mode ?? "compact") === "detailed" || isExplanationStreamActive(preview)) return;
    closeStream(preview.id);
    const scope = scopeRef.current;
    void api.expandResearchTermPreviewTask(preview.id).then((updated) => {
      if (scope !== scopeRef.current) return;
      if (updated.id !== preview.id || updated.nodeId !== nodeId
        || termPreviewClientKey(updated.messageId, updated.marker) !== termPreviewClientKey(preview.messageId, preview.marker)) return;
      updatePreview(updated);
      connect(updated);
    }).catch((error) => { if (scope === scopeRef.current) onError?.(error); });
  }, [api, closeStream, connect, nodeId, onError, updatePreview]);

  const grow = useCallback(async (preview: ResearchTermPreviewRecord, mention?: ResearchTermPreviewInput) => {
    const scope = scopeRef.current;
    const result = await api.growResearchTermPreview(preview.id, `term-growth:${preview.id}`, mention ? { mention } : undefined);
    if (scope !== scopeRef.current) throw new Error("研究节点已切换");
    updatePreview({ ...preview, conceptNodeId: result.node.id });
    return result;
  }, [api, updatePreview]);

  const growMarker = useCallback(async (messageId: string, marker: TermMarker) => {
    const scope = scopeRef.current;
    const preview = await ensurePreview(messageId, marker);
    if (scope !== scopeRef.current) throw new Error("研究节点已切换");
    return grow(preview, { messageId, marker });
  }, [ensurePreview, grow]);

  return { previews, selectionRequests, requestErrors, start, startSelection, retry, expand, grow, growMarker };
}
