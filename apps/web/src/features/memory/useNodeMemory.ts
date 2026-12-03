import { useCallback, useEffect, useRef, useState } from "react";
import type { KnowledgeSnapshot, NodeMemoryView } from "@clew/capture-contracts";
import type { ApiClient } from "../../api/client";

const IDLE_BACKOFF_MS = [900, 1800, 3600, 7200] as const;
const ACTIVE_BACKOFF_MS = [900, 1500, 2500, 4000] as const;
const ERROR_BACKOFF_MS = [1800, 3600, 7200] as const;

export interface UseNodeMemoryOptions {
  activityKey?: string;
}

/** Separate from the answer SSE: a saved result can arrive after that stream closes. */
export function useNodeMemory(api: ApiClient, nodeId: string, options?: UseNodeMemoryOptions) {
  const [scope, setScope] = useState(nodeId);
  const [view, setView] = useState<NodeMemoryView>({ tasks: [] });
  const [queue, setQueue] = useState<KnowledgeSnapshot[]>([]);
  const [notificationPaused, setNotificationPaused] = useState(false);
  const wakeRef = useRef<(() => void) | null>(null);
  const activityKey = options?.activityKey;
  const prevActivityKeyRef = useRef<string | undefined>(activityKey);

  useEffect(() => {
    setScope(nodeId);
    setView({ tasks: [] });
    setQueue([]);
    setNotificationPaused(false);
    if (!api.getNodeMemory || !api.consumeMemoryNotifications) {
      wakeRef.current = null;
      return;
    }
    let stale = false;
    // initialized 与 openedAt 严格绑定 [api, nodeId] 生命周期，不得因 activityKey 变化而重置
    let initialized = false;
    const openedAt = new Date().toISOString();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;
    let pendingWake = false;
    let idleIndex = 0;
    let activeIndex = 0;
    let errorCount = 0;
    let hasActiveTasks = false;
    let windowExhausted = false;

    const clearPollTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    const schedule = (delayMs: number) => {
      if (stale) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      clearPollTimer();
      timer = setTimeout(() => {
        timer = undefined;
        void poll();
      }, delayMs);
    };

    async function poll() {
      if (stale || inFlight) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      inFlight = true;
      let nextDelay: number | undefined;
      try {
        const next = await api.getNodeMemory(nodeId);
        if (stale) return;
        const additions = await api.consumeMemoryNotifications(nodeId, !initialized, openedAt);
        if (stale) return;
        initialized = true;
        errorCount = 0;
        setView(next);
        if (additions.length > 0) {
          setQueue(previous => [...previous, ...additions.filter(item => !previous.some(existing => existing.id === item.id))]);
        }
        hasActiveTasks = next.tasks.some(task => task.status === "queued" || task.status === "running");
        if (hasActiveTasks) {
          idleIndex = 0;
          windowExhausted = false;
          nextDelay = ACTIVE_BACKOFF_MS[Math.min(activeIndex, ACTIVE_BACKOFF_MS.length - 1)]!;
          activeIndex += 1;
        } else {
          activeIndex = 0;
          if (idleIndex < IDLE_BACKOFF_MS.length) {
            nextDelay = IDLE_BACKOFF_MS[idleIndex]!;
            idleIndex += 1;
          } else {
            windowExhausted = true;
            nextDelay = undefined;
          }
        }
      } catch {
        /* Knowledge browsing remains available; an unavailable sidecar never stops chat. */
        if (stale) return;
        errorCount += 1;
        if (errorCount <= ERROR_BACKOFF_MS.length) {
          nextDelay = ERROR_BACKOFF_MS[errorCount - 1]!;
        } else {
          windowExhausted = true;
          nextDelay = undefined;
        }
      } finally {
        inFlight = false;
      }
      if (stale) return;
      if (pendingWake) {
        pendingWake = false;
        idleIndex = 0;
        activeIndex = 0;
        errorCount = 0;
        windowExhausted = false;
        schedule(0);
        return;
      }
      if (nextDelay !== undefined) {
        schedule(nextDelay);
      }
    }

    wakeRef.current = () => {
      if (stale) return;
      idleIndex = 0;
      activeIndex = 0;
      errorCount = 0;
      windowExhausted = false;
      if (inFlight) {
        pendingWake = true;
        return;
      }
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        clearPollTimer();
        return;
      }
      clearPollTimer();
      void poll();
    };

    const onVisibilityChange = () => {
      if (stale) return;
      if (document.visibilityState === "hidden") {
        clearPollTimer();
        return;
      }
      if (document.visibilityState === "visible" && timer === undefined && !inFlight && (hasActiveTasks || !windowExhausted)) {
        void poll();
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    void poll();
    return () => {
      stale = true;
      wakeRef.current = null;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      clearPollTimer();
    };
  }, [api, nodeId]);

  useEffect(() => {
    if (prevActivityKeyRef.current === activityKey) return;
    prevActivityKeyRef.current = activityKey;
    if (activityKey !== undefined) {
      wakeRef.current?.();
    }
  }, [activityKey]);

  const current = queue[0];
  useEffect(() => {
    if (!current || notificationPaused) return;
    const timer = setTimeout(() => setQueue(previous => previous.filter(item => item.id !== current.id)), 6500);
    return () => clearTimeout(timer);
  }, [current?.id, notificationPaused]);

  const dismiss = useCallback(() => {
    setNotificationPaused(false);
    setQueue(previous => previous.slice(1));
  }, []);

  const pauseNotificationDismiss = useCallback(() => setNotificationPaused(true), []);
  const resumeNotificationDismiss = useCallback(() => setNotificationPaused(false), []);

  return {
    ...(scope === nodeId ? view : { tasks: [] }),
    notification: scope === nodeId ? current : undefined,
    dismiss,
    setNotificationPaused,
    pauseNotificationDismiss,
    resumeNotificationDismiss,
  };
}
