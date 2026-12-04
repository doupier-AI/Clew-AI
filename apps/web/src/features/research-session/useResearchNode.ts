import type { ResearchMessageCitationInput } from "@clew/capture-contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { DEFAULT_COMPOSER_PREFERENCES, type ComposerPreferences, type ResearchNodeView, type ResearchTaskEvent, type ResearchTaskRecord } from "@clew/capture-contracts";
import { ApiRequestError, apiErrorCopy, isUnauthorized } from "../../api/errors";
import { deleteCachedNodeViews, isLocalReadCacheAvailable, readCachedNodeView } from "../../api/local-read-cache";
import type { TaskEventStream } from "../../api/task-events";
import { isRadialTransitionActive, onRadialTransitionIdle } from "../../app/radial-view-transition";
import { useServices } from "../../app/services";
import {
  clearPendingWebsiteUsageSync,
  consumePendingWebsiteUsageSync,
  WEBSITE_USAGE_EVENT,
} from "../auth/website-session";
import { saveDraft } from "../chat-composer/draft";
import { TurnSubmitter, isTurnSubmissionPending, subscribeTurnSubmission } from "../chat-composer/turn-submitter";
import { createDeltaBatcher, type DeltaBatcher } from "./delta-batcher";
import { applyNodeEventWithGap, mergeNodeTurn, nodeViewHasCurrentAttempts, syncNodePreferencesFromTask } from "./node-view";
import {
  clearApiNodeCache,
  fetchNodeViewDeduplicated,
  fetchNodeViewFresh,
  getCachedNodeEtag,
  getCachedNodeView,
  invalidateCachedNodeEtag,
  invalidateCachedNodeView,
  peekCachedNodeView,
  setCachedNodeView,
} from "./node-view-cache";
import {
  clearTaskOutputMessageForNewAttempt,
  pauseTaskOutputMessage,
  upsertTask,
} from "./session-view";
import { isTermDetectionPending } from "./term-marker-view";

/** 开始页首问携带到节点页的待提交内容。 */
export interface PendingFirstTurn {
  content: string;
  idempotencyKey: string;
  options: ComposerPreferences & { knowledgeBaseIds?: readonly string[] };
}

function isTerminalTaskStatus(status: ResearchTaskRecord["status"]): boolean {
  return status === "completed" || status === "failed" || status === "stopped";
}

function hasPendingTermDetections(view: ResearchNodeView): boolean {
  return Object.entries(view.termDetections ?? {}).some(([messageId, detection]) => {
    const message = view.messages.find((candidate) => candidate.id === messageId);
    return Boolean(
      message &&
      isTermDetectionPending(
        message,
        view.tasks.find((task) => task.outputMessageId === messageId),
        detection,
      ),
    );
  });
}

function notifyWebsiteUsageChanged(): void {
  clearPendingWebsiteUsageSync();
  if (typeof window !== "undefined") window.dispatchEvent(new Event(WEBSITE_USAGE_EVENT));
}

const IDB_HYDRATE_RACE_MS = 15;

function waitUpToMs(promise: Promise<unknown>, ms: number): { promise: Promise<void>; cancel: () => void } {
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveWait!: () => void;
  const waitPromise = new Promise<void>((resolve) => {
    resolveWait = resolve;
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      timer = undefined;
      resolve();
    }, ms);
  });
  const finish = () => {
    if (settled) return;
    settled = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    resolveWait();
  };
  void promise.then(finish, finish);
  return { promise: waitPromise, cancel: finish };
}

export type NodeState =
  | { kind: "loading" }
  | { kind: "error"; error: unknown }
  | { kind: "ready"; view: ResearchNodeView };

export type StreamNotice = "idle" | "reconnecting" | "polling" | "offline";

export interface ResearchNodeController {
  state: NodeState;
  streamNotice: StreamNotice;
  /** 通过 aria-live 播报的状态变化，不逐段朗读流式文字。 */
  liveMessage: string;
  actionError: string | null;
  composerPreferenceError: string | null;
  reload(): void;
  /** 提交一条消息；返回 true 表示后端已确认保存（202）。 */
  submit(content: string, options: ComposerPreferences, selectionId?: string, contentSnapshotIds?: readonly string[], knowledgeBaseIds?: readonly string[], citations?: ResearchMessageCitationInput[]): Promise<boolean>;
  updateComposerPreferences(preferences: ComposerPreferences | ((current: ComposerPreferences) => ComposerPreferences)): Promise<void>;
  retryTask(task: ResearchTaskRecord): Promise<void>;
  /** ADR-0035：暂停生成（保留已写内容）、从断点继续、停止（终态保留已写内容）。 */
  pauseTask(task: ResearchTaskRecord): Promise<void>;
  resumeTask(task: ResearchTaskRecord): Promise<void>;
  stopTask(task: ResearchTaskRecord): Promise<void>;
  /** 重新生成（替换当前正文）。 */
  regenerateTask(task: ResearchTaskRecord): Promise<void>;
  /** 在 ready 状态下合并视图更新（附件、导入任务等）；非 ready 时忽略。 */
  updateView(updater: (view: ResearchNodeView) => ResearchNodeView): void;
  /** 通过节点页 aria-live 区播报一条状态变化。 */
  announce(message: string): void;
  /** 把无法局部恢复的错误（如 401）升级为页面级错误状态。 */
  escalateError(error: unknown): void;
}

/**
 * 节点页数据控制器（阶段 H2）：根节点与子节点统一为同一数据模式——
 * 服务端是唯一事实来源，本地只保存瞬时交互状态。
 * - 刷新后由路由 nodeId 重新拉取完整节点视图；
 * - 进行中任务先显示已保存内容，再连接 SSE；
 * - completed / failed 后关闭连接并与服务端节点视图对齐；
 * - 断线重试耗尽后回退轮询，不丢已显示内容；
 * - 页面恢复可见时立即同步一次。
 */
export function useResearchNode(nodeId: string, options?: { initialTurn?: PendingFirstTurn }): ResearchNodeController {
  const { api, connectTaskEvents } = useServices();
  const [state, setState] = useState<NodeState>(() => {
    if (options?.initialTurn) return { kind: "loading" };
    const cached = getCachedNodeView(api, nodeId);
    return cached ? { kind: "ready", view: cached } : { kind: "loading" };
  });
  const [streamNotice, setStreamNotice] = useState<StreamNotice>("idle");
  const [liveMessage, setLiveMessage] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  const [composerPreferenceError, setComposerPreferenceError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  useEffect(() => {
    // A reader/chat mount can happen before the previous page's POST is accepted.
    if (!isTurnSubmissionPending(nodeId)) return;
    const unsubscribe = subscribeTurnSubmission(() => {
      if (isTurnSubmissionPending(nodeId)) return;
      unsubscribe();
      setReloadNonce(value => value + 1);
    });
    return unsubscribe;
  }, [nodeId]);

  const generationRef = useRef(0);
  const streamsRef = useRef(new Map<string, TaskEventStream>());
  const gapSyncingRef = useRef(new Set<string>());
  // 每个进行中任务一个 delta 批渲器（#38）：delta 按动画帧批量 setState，终态立即 flush。
  const batchersRef = useRef(new Map<string, DeltaBatcher<ResearchTaskEvent>>());
  // 首次提交在成功前不消费，保证重渲染 / 重挂载后仍能用同一幂等键恢复
  const initialTurnRef = useRef<PendingFirstTurn | undefined>(options?.initialTurn);
  const submitterRef = useRef<TurnSubmitter | null>(null);
  const submitterNodeRef = useRef<string | null>(null);
  const preferenceGenerationRef = useRef(0);
  const preferenceScopeRef = useRef({ nodeId });
  if (preferenceScopeRef.current.nodeId !== nodeId) preferenceScopeRef.current = { nodeId };
  const stateRef = useRef(state);
  const updateNodeState = useCallback(
    (nextOrUpdater: NodeState | ((previous: NodeState) => NodeState)) => {
      const next = typeof nextOrUpdater === "function"
        ? nextOrUpdater(stateRef.current)
        : nextOrUpdater;
      if (
        next.kind === "ready"
        && next.view.node.id === nodeId
        && peekCachedNodeView(api, nodeId) !== next.view
      ) {
        invalidateCachedNodeEtag(api, nodeId);
      }
      stateRef.current = next;
      setState(next);
    },
    [api, nodeId],
  );
  const loadedForNodeIdRef = useRef<string | null>(state.kind === "ready" ? nodeId : null);
  useEffect(() => {
    if (state.kind === "ready" && state.view.node.id === nodeId) {
      setCachedNodeView(api, state.view, undefined, { persist: false });
    }
  }, [api, nodeId, state]);

  if (submitterNodeRef.current !== nodeId) {
    submitterNodeRef.current = nodeId;
    submitterRef.current = new TurnSubmitter({
      scope: nodeId,
      submit: (content, key, composerOptions) => api.submitResearchNodeMessage(nodeId, content, key, composerOptions),
    });
  }

  const closeAllStreams = useCallback(() => {
    for (const stream of streamsRef.current.values()) stream.close();
    streamsRef.current.clear();
    gapSyncingRef.current.clear();
    for (const batcher of batchersRef.current.values()) batcher.cancel();
    batchersRef.current.clear();
  }, []);

  // 重试、继续、重新生成与重新编辑都会复用 task id；旧流可能已经内部终止，
  // 却仍等待终态确认留在注册表中。先完整退役，queued 状态才能建立新流。
  const retireTaskStream = useCallback((taskId: string) => {
    streamsRef.current.get(taskId)?.close();
    streamsRef.current.delete(taskId);
    gapSyncingRef.current.delete(taskId);
    batchersRef.current.get(taskId)?.cancel();
    batchersRef.current.delete(taskId);
    if (streamsRef.current.size === 0) {
      setStreamNotice("idle");
    }
  }, []);

  /** 取某任务的批渲器；不存在则建一个（flush 把一帧事件折叠进视图，单次 setState）。 */
  const batcherFor = useCallback((taskId: string): DeltaBatcher<ResearchTaskEvent> => {
    let batcher = batchersRef.current.get(taskId);
    if (!batcher) {
      let frameHandle = 0;
      batcher = createDeltaBatcher<ResearchTaskEvent>({
        schedule: (callback) => { frameHandle = requestAnimationFrame(callback); },
        cancelSchedule: () => { cancelAnimationFrame(frameHandle); },
        flush: (events) => {
          let detectedGap = false;
          if (stateRef.current.kind === "ready") {
            let view = stateRef.current.view;
            for (const event of events) {
              const applied = applyNodeEventWithGap(view, event);
              view = applied.view;
              if (applied.gap) detectedGap = true;
            }
            if (view !== stateRef.current.view) {
              updateNodeState({ kind: "ready", view });
            }
          }
          if (detectedGap && !gapSyncingRef.current.has(taskId)) {
            gapSyncingRef.current.add(taskId);
            streamsRef.current.get(taskId)?.syncNow({ force: true });
          }
        },
      });
      batchersRef.current.set(taskId, batcher);
    }
    return batcher;
  }, [updateNodeState]);

  // 初始加载 / 重新加载 / 节点切换（支持会话级 SWR 缓存与圆形转场期延后重校验）
  useEffect(() => {
    const generation = ++generationRef.current;
    let stale = false;
    let cancelIdleWait: (() => void) | undefined;
    let cancelIdbWait: (() => void) | undefined;
    const isStale = () => stale || generationRef.current !== generation;

    const initialTurn = initialTurnRef.current;
    const cached = initialTurn ? undefined : getCachedNodeView(api, nodeId);
    let networkResolved = false;
    let idbHydrated = false;
    if (cached) {
      loadedForNodeIdRef.current = nodeId;
      updateNodeState({ kind: "ready", view: cached });
    } else {
      loadedForNodeIdRef.current = null;
      updateNodeState({ kind: "loading" });
    }
    setStreamNotice("idle");
    setActionError(null);
    closeAllStreams();

    const idbPromise = !cached && !initialTurn && isLocalReadCacheAvailable()
      ? readCachedNodeView(nodeId).then((entry) => {
          if (!entry || isStale() || networkResolved) return undefined;
          setCachedNodeView(api, entry.view, entry.etag, { persist: false });
          idbHydrated = true;
          loadedForNodeIdRef.current = nodeId;
          updateNodeState({ kind: "ready", view: entry.view });
          return entry;
        })
      : undefined;

    async function load() {
      if (initialTurn) {
        try {
          await submitterRef.current!.send(initialTurn.content, {
            idempotencyKey: initialTurn.idempotencyKey,
            ...initialTurn.options,
          });
          if (isStale()) return;
          initialTurnRef.current = undefined;
          // 首轮确认后拉取完整节点视图（含 node / childNodes），不用局部合并结果替代
          const view = await fetchNodeViewFresh(api, nodeId, { sendIfNoneMatch: false });
          if (isStale()) return;
          loadedForNodeIdRef.current = nodeId;
          setCachedNodeView(api, view);
          updateNodeState({ kind: "ready", view });
          setLiveMessage("已保存，正在生成");
          if (view.tasks.some((task) => isTerminalTaskStatus(task.status))) {
            notifyWebsiteUsageChanged();
          }
          return;
        } catch (submitError) {
          if (isStale()) return;
          if (isUnauthorized(submitError)) {
            clearApiNodeCache(api);
            void deleteCachedNodeViews([nodeId]);
            loadedForNodeIdRef.current = null;
            updateNodeState({ kind: "error", error: submitError });
            return;
          }
          // 提交结果不确定：不盲目重发，先把内容存为本节点草稿，再拉取已有视图
          saveDraft(nodeId, initialTurn.content);
          setActionError(apiErrorCopy(submitError).body);
          try {
            const view = await fetchNodeViewFresh(api, nodeId, { sendIfNoneMatch: false });
            if (isStale()) return;
            initialTurnRef.current = undefined;
            loadedForNodeIdRef.current = nodeId;
            setCachedNodeView(api, view);
            updateNodeState({ kind: "ready", view });
          } catch (loadError) {
            if (!isStale()) {
              loadedForNodeIdRef.current = null;
              updateNodeState({ kind: "error", error: loadError });
            }
          }
          return;
        }
      }
      try {
        if (idbPromise && reloadNonce === 0) {
          const wait = waitUpToMs(idbPromise, IDB_HYDRATE_RACE_MS);
          cancelIdbWait = wait.cancel;
          await wait.promise;
          cancelIdbWait = undefined;
          if (isStale()) return;
        }
        const view = reloadNonce > 0
          ? await fetchNodeViewFresh(api, nodeId, { sendIfNoneMatch: false })
          : await fetchNodeViewDeduplicated(api, nodeId);
        networkResolved = true;
        if (isStale()) return;
        const alreadyLoadedForNode = loadedForNodeIdRef.current === nodeId;
        loadedForNodeIdRef.current = nodeId;
        setCachedNodeView(api, view);
        const hasPendingTask = view.tasks.some((task) =>
          task.status === "queued" || task.status === "streaming" || task.status === "running" || task.status === "paused",
        );
        if (!hasPendingTask && view.tasks.some((task) => isTerminalTaskStatus(task.status)) && consumePendingWebsiteUsageSync()) {
          notifyWebsiteUsageChanged();
        }
        updateNodeState((previous) => {
          if (previous.kind === "ready" && previous.view === view) {
            return previous;
          }
          if (previous.kind === "ready" && alreadyLoadedForNode && !nodeViewHasCurrentAttempts(previous.view, view)) {
            return previous;
          }
          return { kind: "ready", view };
        });
      } catch (error) {
        networkResolved = true;
        if (isStale()) return;
        if (isUnauthorized(error)) {
          clearApiNodeCache(api);
          void deleteCachedNodeViews([nodeId]);
          loadedForNodeIdRef.current = null;
          updateNodeState({ kind: "error", error });
          return;
        }
        if (error instanceof ApiRequestError && error.status === 404) {
          invalidateCachedNodeView(api, nodeId);
          void deleteCachedNodeViews([nodeId]);
          loadedForNodeIdRef.current = null;
          updateNodeState({ kind: "error", error });
          return;
        }
        // SWR：已有热缓存时瞬时网络抖动保留当前已展示内容，不白屏回退错误页
        if (!cached && !idbHydrated) {
          loadedForNodeIdRef.current = null;
          updateNodeState({ kind: "error", error });
        }
      }
    }

    // 圆形转场（如从 /map 或 /knowledge 收束返回聊天页）期间若已有热缓存，等转场完全结束后再静默 SWR 校验，
    // 防止网络回调在 420ms clip-path 动画中途触发整卡重排导致掉帧。
    if (cached && reloadNonce === 0 && isRadialTransitionActive()) {
      cancelIdleWait = onRadialTransitionIdle(() => {
        if (!isStale()) void load();
      });
    } else {
      void load();
    }
    return () => {
      stale = true;
      cancelIdleWait?.();
      cancelIdbWait?.();
    };
  }, [api, nodeId, reloadNonce, closeAllStreams]);

  // 节点切换或卸载时关闭全部事件连接
  useEffect(() => closeAllStreams, [nodeId, closeAllStreams]);

  // 为进行中的任务维持渐进事件连接
  const view = state.kind === "ready" ? state.view : undefined;
  const pendingTermDetectionKey = view
    ? Object.entries(view.termDetections ?? {})
      .filter(([messageId, detection]) => {
        const message = view.messages.find((candidate) => candidate.id === messageId);
        return message && isTermDetectionPending(message, view.tasks.find((task) => task.outputMessageId === messageId), detection);
      })
      .map(([messageId, detection]) => `${messageId}:${detection.bodyVersionId}:${detection.generationAttempt}:${detection.extractionAttempt}`)
      .sort()
      .join("|")
    : "";

  const taskAttemptKey = view?.tasks.map((task) => `${task.id}:${task.generationAttempt ?? 1}`).sort().join("|") ?? "";

  // 弱标记独立于回答任务：只在服务端明确返回 pending 时按真实终态轮询，
  // 不延迟回答完成，也不靠固定等待猜测模型是否已经结束。
  useEffect(() => {
    if (!pendingTermDetectionKey) return;
    const generation = generationRef.current;
    let stale = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pollInFlight = false;
    let attempts = 0;
    const MAX_ATTEMPTS = 30;
    const DELAYS_MS = [200, 500, 1000, 2000, 4000] as const;

    const clearPollTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    const scheduleNext = () => {
      if (stale || generationRef.current !== generation) return;
      if (attempts >= MAX_ATTEMPTS) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      clearPollTimer();
      const delay = DELAYS_MS[Math.min(attempts, DELAYS_MS.length - 1)]!;
      timer = setTimeout(() => {
        timer = undefined;
        void poll();
      }, delay);
    };

    const poll = async () => {
      if (stale || generationRef.current !== generation || pollInFlight) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      pollInFlight = true;
      attempts += 1;
      let stillPending = true;
      try {
        if (typeof api.getResearchNodeViewConditional === "function") {
          const knownEtag = getCachedNodeEtag(api, nodeId);
          const result = await api.getResearchNodeViewConditional(nodeId, knownEtag);
          if (stale || generationRef.current !== generation) return;
          if (result.status === 304) {
            const currentEtag = getCachedNodeEtag(api, nodeId);
            const cached = getCachedNodeView(api, nodeId);
            if (cached && knownEtag !== undefined && currentEtag === knownEtag) {
              setCachedNodeView(api, cached, result.etag ?? knownEtag);
            }
            stillPending = stateRef.current.kind === "ready"
              ? hasPendingTermDetections(stateRef.current.view)
              : true;
          } else {
            const fresh = result.view;
            const shouldApply = stateRef.current.kind !== "ready"
              || nodeViewHasCurrentAttempts(stateRef.current.view, fresh);
            if (shouldApply) {
              setCachedNodeView(api, fresh, result.etag);
              updateNodeState((previous) => (previous.kind === "ready" && nodeViewHasCurrentAttempts(previous.view, fresh)
                ? { kind: "ready", view: fresh } : previous));
            }
            stillPending = hasPendingTermDetections(
              shouldApply ? fresh : (stateRef.current.kind === "ready" ? stateRef.current.view : fresh),
            );
          }
        } else {
          const fresh = await api.getResearchNodeView(nodeId);
          if (stale || generationRef.current !== generation) return;
          const shouldApply = stateRef.current.kind !== "ready"
            || nodeViewHasCurrentAttempts(stateRef.current.view, fresh);
          if (shouldApply) {
            setCachedNodeView(api, fresh);
            updateNodeState((previous) => (previous.kind === "ready" && nodeViewHasCurrentAttempts(previous.view, fresh)
              ? { kind: "ready", view: fresh } : previous));
          }
          stillPending = hasPendingTermDetections(fresh);
        }
      } catch {
        // 页面可见性恢复或指数退避仍会重新同步；旁路错误不覆盖正文。
      } finally {
        pollInFlight = false;
      }
      if (stillPending) {
        scheduleNext();
      }
    };

    const onVisibilityChange = () => {
      if (stale || generationRef.current !== generation) return;
      if (document.visibilityState === "hidden") {
        clearPollTimer();
        return;
      }
      if (document.visibilityState === "visible" && timer === undefined && !pollInFlight && attempts < MAX_ATTEMPTS) {
        void poll();
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    scheduleNext();
    return () => {
      stale = true;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      clearPollTimer();
    };
  }, [api, nodeId, pendingTermDetectionKey, taskAttemptKey]);

  useEffect(() => {
    if (!view || loadedForNodeIdRef.current !== nodeId) return;
    for (const task of view.tasks) {
      if (task.status === "paused") {
        // ADR-0035：暂停即断开事件连接与批渲器；继续（queued）后由本循环重新连接。
        if (streamsRef.current.has(task.id) || batchersRef.current.has(task.id)) {
          retireTaskStream(task.id);
        }
        continue;
      }
      if (task.status !== "queued" && task.status !== "streaming" && task.status !== "running") continue;
      if (streamsRef.current.has(task.id)) continue;
      const stream = connectTaskEvents({
        taskId: task.id,
        getTask: (id) => api.getResearchTask(id),
        onEvent: (event) => {
          // #38 丝滑流式：只有高频 delta 走批渲器（每帧一次 setState，聚合渲染风暴）。
          // 终态/快照是单发低频事件，必须同步提交——不能经 rAF 延迟，否则完成态翻转比
          // 下游选区/导航采样晚一帧，出现"已完成却暂不可引用"的空窗（三级生长链回归）。
          if (event.type === "delta" || event.type === "process_step_delta") {
            batcherFor(task.id).push(event);
            return;
          }
          if (event.type === "snapshot") {
            gapSyncingRef.current.delete(task.id);
          }
          // 先把该任务已缓冲的 delta 同步 drain（不丢增量），再同步应用终态事件本身。
          batcherFor(task.id).flushNow([]);
          if (stateRef.current.kind === "ready") {
            const applied = applyNodeEventWithGap(stateRef.current.view, event);
            if (applied.view !== stateRef.current.view) {
              updateNodeState({ kind: "ready", view: applied.view });
            }
            if (applied.gap && !gapSyncingRef.current.has(task.id)) {
              gapSyncingRef.current.add(task.id);
              streamsRef.current.get(task.id)?.syncNow({ force: true });
            }
          }
          if (
            event.type === "completed"
            || event.type === "failed"
            || event.type === "stopped"
            || (event.type === "snapshot" && isTerminalTaskStatus(event.task.status))
          ) {
            notifyWebsiteUsageChanged();
          }
        },
        onTask: (updated) => {
          updateNodeState((previous) => {
            if (previous.kind !== "ready") return previous;
            const messages = updated.status === "paused"
              ? pauseTaskOutputMessage(previous.view.messages, updated.outputMessageId, updated.updatedAt)
              : previous.view.messages;
            return {
              kind: "ready",
              view: { ...previous.view, tasks: upsertTask(previous.view.tasks, updated), messages },
            };
          });
          setStreamNotice((previous) => (previous === "offline" ? "polling" : previous));
          if (updated.status === "paused") {
            retireTaskStream(updated.id);
            setLiveMessage("已暂停");
            return;
          }
          if (updated.status === "completed" || updated.status === "failed" || updated.status === "stopped") {
            retireTaskStream(updated.id);
            notifyWebsiteUsageChanged();
            setLiveMessage(
              updated.status === "completed" ? "已完成"
                : updated.status === "stopped" ? "已停止"
                  : "暂时无法生成回答，可以重试",
            );
            // 终态确认后与服务端对齐完整视图：SSE 中断回退轮询时消息内容不在
            // getTask 响应里，只能从节点视图恢复；内容由服务端持久化，不会丢失。
            const generation = generationRef.current;
            const alignView = typeof api.getResearchNodeViewConditional === "function"
              ? api.getResearchNodeViewConditional(nodeId, undefined).then((res) => (res.status === 200 ? res : undefined))
              : api.getResearchNodeView(nodeId).then((fresh) => ({ status: 200 as const, view: fresh, etag: undefined }));
            void alignView.then(
              (result) => {
                if (!result || generationRef.current !== generation) return;
                const fresh = result.view;
                const shouldApply = stateRef.current.kind !== "ready"
                  || nodeViewHasCurrentAttempts(stateRef.current.view, fresh);
                if (!shouldApply) return;
                setCachedNodeView(api, fresh, result.etag);
                updateNodeState((previous) => (previous.kind === "ready"
                  && nodeViewHasCurrentAttempts(previous.view, fresh)
                  ? { kind: "ready", view: fresh } : previous));
              },
              () => {
                // 对齐失败时保留已显示内容
              },
            );
          }
        },
        onConnected: () => {
          gapSyncingRef.current.delete(task.id);
          setStreamNotice("idle");
        },
        onReconnecting: () => setStreamNotice("reconnecting"),
        onFallbackToPolling: () => setStreamNotice("polling"),
        onError: (error) => {
          if (isUnauthorized(error)) {
            closeAllStreams();
            updateNodeState({ kind: "error", error });
          } else {
            setStreamNotice("offline");
          }
        },
      });
      streamsRef.current.set(task.id, stream);
    }
  }, [view, reloadNonce, api, connectTaskEvents, closeAllStreams, retireTaskStream, batcherFor, nodeId, updateNodeState]);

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

  const submit = useCallback(
    async (content: string, composerOptions: ComposerPreferences, selectionId?: string, contentSnapshotIds?: readonly string[], knowledgeBaseIds?: readonly string[], citations?: ResearchMessageCitationInput[]): Promise<boolean> => {
      const submitter = submitterRef.current;
      if (!submitter) return false;
      try {
        const turn = await submitter.send(content, {
          ...composerOptions,
          ...(selectionId ? { selectionId } : {}),
          ...(citations !== undefined ? { citations } : {}),
          ...(contentSnapshotIds?.length ? { contentSnapshotIds } : {}),
          ...(knowledgeBaseIds?.length ? { knowledgeBaseIds } : {}),
        });
        updateNodeState((previous) =>
          previous.kind === "ready" ? { kind: "ready", view: mergeNodeTurn(previous.view, turn) } : previous,
        );
        setActionError(null);
        setLiveMessage("已保存，正在生成");
        return true;
      } catch (error) {
        if (isUnauthorized(error)) {
          closeAllStreams();
          updateNodeState({ kind: "error", error });
        } else {
          setActionError(apiErrorCopy(error).body);
        }
        return false;
      }
    },
    [closeAllStreams, updateNodeState],
  );

  const updateComposerPreferences = useCallback(async (update: ComposerPreferences | ((current: ComposerPreferences) => ComposerPreferences)): Promise<void> => {
    const scope = preferenceScopeRef.current;
    const current = stateRef.current;
    if (scope.nodeId !== nodeId || current.kind !== "ready" || current.view.node.id !== nodeId) return;
    const generation = ++preferenceGenerationRef.current;
    const previous = current.view.node.composerPreferences ?? { ...DEFAULT_COMPOSER_PREFERENCES };
    const next = typeof update === "function" ? update(previous) : update;
    const isCurrent = () => preferenceScopeRef.current === scope && preferenceGenerationRef.current === generation;
    setComposerPreferenceError(null);
    updateNodeState((current) => {
      if (!isCurrent() || current.kind !== "ready" || current.view.node.id !== nodeId) return current;
      return { kind: "ready", view: { ...current.view, node: { ...current.view.node, composerPreferences: next } } };
    });
    try {
      const node = await api.updateResearchNodeComposerPreferences(nodeId, next);
      if (!isCurrent()) return;
      updateNodeState((current) => isCurrent() && current.kind === "ready" && current.view.node.id === nodeId
        ? { kind: "ready", view: { ...current.view, node: { ...current.view.node, composerPreferences: node.composerPreferences, updatedAt: node.updatedAt } } }
        : current);
    } catch (error) {
      if (!isCurrent()) return;
      updateNodeState((current) => isCurrent() && current.kind === "ready" && current.view.node.id === nodeId
        ? { kind: "ready", view: { ...current.view, node: { ...current.view.node, composerPreferences: previous } } }
        : current);
      setComposerPreferenceError("偏好没有保存，已恢复原设置。请重试。");
      if (isUnauthorized(error)) {
        closeAllStreams();
        updateNodeState({ kind: "error", error });
      }
      throw error;
    }
  }, [api, closeAllStreams, nodeId, updateNodeState]);

  /** ADR-0035：停止/一般任务状态更新——把服务端返回的任务合并进视图；终态由事件连接收尾。 */
  const applyTaskUpdate = useCallback((updated: ResearchTaskRecord): void => {
    updateNodeState((previous) =>
      previous.kind === "ready" && previous.view.tasks.some((task) => task.id === updated.id && (task.generationAttempt ?? 1) <= (updated.generationAttempt ?? 1))
        ? { kind: "ready", view: { ...previous.view, tasks: upsertTask(previous.view.tasks, updated) } }
        : previous,
    );
  }, [updateNodeState]);

  /** 重试/继续/重新生成收到新 Attempt 的 queued 任务后，乐观清空目标输出消息等待 SSE snapshot 对齐。 */
  const applyNewAttemptTask = useCallback((updated: ResearchTaskRecord, previousTask: ResearchTaskRecord): void => {
    updateNodeState((previous) => {
      if (previous.kind !== "ready") return previous;
      const currentTask = previous.view.tasks.find((task) => task.id === updated.id);
      if (!currentTask || (currentTask.generationAttempt ?? 1) > (updated.generationAttempt ?? 1)) {
        return previous;
      }
      const isNewAttempt = (updated.generationAttempt ?? 0) > (currentTask.generationAttempt ?? previousTask.generationAttempt ?? 0);
      const messages = updated.status === "queued" && isNewAttempt
        ? clearTaskOutputMessageForNewAttempt(previous.view.messages, updated.outputMessageId, updated.updatedAt)
        : previous.view.messages;
      const previousConnectionId =
        previousTask.executionIntent?.model.connectionId ?? previousTask.executionIntent?.model.providerProfileId;
      const nextConnectionId =
        updated.executionIntent?.model.connectionId ?? updated.executionIntent?.model.providerProfileId;
      const node = nextConnectionId && previousConnectionId && nextConnectionId !== previousConnectionId
        ? syncNodePreferencesFromTask(previous.view.node, updated)
        : previous.view.node;
      return {
        kind: "ready",
        view: {
          ...previous.view,
          node,
          tasks: upsertTask(previous.view.tasks, updated),
          messages,
        },
      };
    });
  }, [updateNodeState]);

  const retryTask = useCallback(
    async (task: ResearchTaskRecord): Promise<void> => {
      setActionError(null);
      try {
        // 重试沿用原任务与 AI 消息，前端不新增第二条占位消息；
        // queued 状态进入视图后由事件连接重新接管生成过程。
        const updated = await api.retryResearchTask(task.id);
        retireTaskStream(updated.id);
        applyNewAttemptTask(updated, task);
        setLiveMessage("已保存，正在生成");
      } catch (error) {
        if (isUnauthorized(error)) {
          closeAllStreams();
          updateNodeState({ kind: "error", error });
        } else {
          setActionError(apiErrorCopy(error).body);
        }
      }
    },
    [api, applyNewAttemptTask, closeAllStreams, retireTaskStream, updateNodeState],
  );

  const pauseTask = useCallback(
    async (task: ResearchTaskRecord): Promise<void> => {
      setActionError(null);
      try {
        const updated = await api.pauseResearchTask(task.id);
        retireTaskStream(updated.id);
        updateNodeState((previous) => {
          if (previous.kind !== "ready") return previous;
          if (!previous.view.tasks.some((item) => item.id === updated.id && (item.generationAttempt ?? 1) <= (updated.generationAttempt ?? 1))) {
            return previous;
          }
          const messages = updated.status === "paused"
            ? pauseTaskOutputMessage(previous.view.messages, updated.outputMessageId, updated.updatedAt)
            : previous.view.messages;
          return {
            kind: "ready",
            view: {
              ...previous.view,
              tasks: upsertTask(previous.view.tasks, updated),
              messages,
            },
          };
        });
        setLiveMessage("已暂停");
      } catch (error) {
        if (isUnauthorized(error)) {
          closeAllStreams();
          updateNodeState({ kind: "error", error });
        } else {
          setActionError("暂停没有成功，请稍后再试。");
        }
      }
    },
    [api, closeAllStreams, retireTaskStream, updateNodeState],
  );

  const resumeTask = useCallback(
    async (task: ResearchTaskRecord): Promise<void> => {
      setActionError(null);
      try {
        const updated = await api.resumeResearchTask(task.id);
        retireTaskStream(updated.id);
        applyNewAttemptTask(updated, task);
        setLiveMessage("继续生成");
      } catch (error) {
        if (isUnauthorized(error)) {
          closeAllStreams();
          updateNodeState({ kind: "error", error });
        } else {
          setActionError("继续没有成功，请稍后再试。");
        }
      }
    },
    [api, applyNewAttemptTask, closeAllStreams, retireTaskStream, updateNodeState],
  );

  const stopTask = useCallback(
    async (task: ResearchTaskRecord): Promise<void> => {
      const current = stateRef.current;
      const attempt = task.generationAttempt ?? 1;
      if (current.kind !== "ready" || current.view.node.id !== nodeId || (task.nodeId ?? task.sessionId) !== nodeId
        || !current.view.tasks.some((item) => item.id === task.id && (item.generationAttempt ?? 1) === attempt)) return;
      setActionError(null);
      try {
        const updated = await api.stopResearchTask(task.id, attempt);
        applyTaskUpdate(updated);
        setLiveMessage("已停止");
      } catch (error) {
        if (error instanceof ApiRequestError && error.code === "generation_attempt_changed") {
          setLiveMessage("回答已开始新一轮生成，没有停止新回答。");
          setReloadNonce((nonce) => nonce + 1);
        } else if (isUnauthorized(error)) {
          closeAllStreams();
          updateNodeState({ kind: "error", error });
        } else {
          setActionError("停止没有成功，请稍后再试。");
        }
      }
    },
    [api, applyTaskUpdate, closeAllStreams, nodeId, updateNodeState],
  );

  const regenerateTask = useCallback(
    async (task: ResearchTaskRecord): Promise<void> => {
      setActionError(null);
      try {
        const updated = await api.regenerateResearchTask(task.id);
        retireTaskStream(updated.id);
        applyNewAttemptTask(updated, task);
        setLiveMessage("正在重新生成");
      } catch (error) {
        if (isUnauthorized(error)) {
          closeAllStreams();
          updateNodeState({ kind: "error", error });
        } else {
          setActionError(apiErrorCopy(error).body);
        }
      }
    },
    [api, applyNewAttemptTask, closeAllStreams, retireTaskStream, updateNodeState],
  );

  const reload = useCallback(() => setReloadNonce((nonce) => nonce + 1), []);

  const updateView = useCallback((updater: (view: ResearchNodeView) => ResearchNodeView) => {
    invalidateCachedNodeEtag(api, nodeId);
    updateNodeState((previous) => (previous.kind === "ready" ? { kind: "ready", view: updater(previous.view) } : previous));
  }, [api, nodeId, updateNodeState]);

  const announce = useCallback((message: string) => setLiveMessage(message), []);

  const escalateError = useCallback(
    (error: unknown) => {
      closeAllStreams();
      updateNodeState({ kind: "error", error });
    },
    [closeAllStreams, updateNodeState],
  );

  return { state, streamNotice, liveMessage, actionError, composerPreferenceError, reload, submit, updateComposerPreferences, retryTask, pauseTask, resumeTask, stopTask, regenerateTask, updateView, announce, escalateError };
}
