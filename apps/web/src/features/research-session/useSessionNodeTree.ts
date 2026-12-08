import { useCallback, useEffect, useRef, useState } from "react";
import type { ResearchSessionNodeTreeItem } from "@clew/capture-contracts";
import { isRadialTransitionActive, onRadialTransitionIdle } from "../../app/radial-view-transition";
import { useServices } from "../../app/services";
import { SESSIONS_CHANGED_EVENT, type SessionsChangedDetail } from "../navigation/session-events";
import { getCachedSessionNodeTree, setCachedSessionNodeTree } from "./node-view-cache";

export interface SessionNodeTreeController {
  items: ResearchSessionNodeTreeItem[];
  loading: boolean;
  refresh(): void;
}

/**
 * Subscribe to the live node hierarchy of the current research session via
 * `GET /v1/research-sessions/:id/nodes`. Guards partial API mocks safely
 * and hydrates synchronously from session-scoped SWR cache.
 */
export function useSessionNodeTree(
  sessionId: string | undefined,
  activeNodeId: string,
): SessionNodeTreeController {
  const { api } = useServices();
  const [state, setState] = useState<{
    sessionId: string | undefined;
    items: ResearchSessionNodeTreeItem[];
  }>(() => ({
    sessionId,
    items: sessionId ? (getCachedSessionNodeTree(api, sessionId) ?? []) : [],
  }));
  const [loading, setLoading] = useState(false);
  const [nonce, setNonce] = useState(0);
  const latestReqRef = useRef(0);
  const autoRefetchedMissingKeyRef = useRef<string | null>(null);

  // Synchronous session isolation so switching to an uncached session never bleeds the previous session's tree (G6).
  const items =
    state.sessionId === sessionId
      ? state.items
      : sessionId
        ? (getCachedSessionNodeTree(api, sessionId) ?? [])
        : [];

  const refresh = useCallback(() => {
    setNonce((current) => current + 1);
  }, []);

  useEffect(() => {
    if (!sessionId || typeof api.getResearchSessionNodeTree !== "function") {
      setState({ sessionId, items: [] });
      setLoading(false);
      return;
    }
    const reqId = ++latestReqRef.current;
    const cached = getCachedSessionNodeTree(api, sessionId);
    if (cached) {
      setState({ sessionId, items: cached });
      setLoading(false);
    } else {
      setState({ sessionId, items: [] });
      setLoading(true);
    }
    let stale = false;
    let cancelIdleWait: (() => void) | undefined;

    const runFetch = () => {
      void api.getResearchSessionNodeTree(sessionId).then(
        (result) => {
          if (stale || reqId !== latestReqRef.current) return;
          const next = Array.isArray(result) ? result : [];
          setCachedSessionNodeTree(api, sessionId, next);
          setState({ sessionId, items: next });
          setLoading(false);
        },
        () => {
          if (stale || reqId !== latestReqRef.current) return;
          setLoading(false);
        },
      );
    };

    if (cached && nonce === 0 && isRadialTransitionActive()) {
      cancelIdleWait = onRadialTransitionIdle(() => {
        if (!stale && reqId === latestReqRef.current) runFetch();
      });
    } else {
      runFetch();
    }

    return () => {
      stale = true;
      cancelIdleWait?.();
    };
  }, [api, sessionId, nonce]);

  // If navigation reaches a newly created node before a tree refresh completed, re-fetch automatically (at most once per sessionId:activeNodeId).
  useEffect(() => {
    if (!sessionId || !activeNodeId || typeof api.getResearchSessionNodeTree !== "function") return;
    if (items.length === 0) return;
    const missingKey = `${sessionId}:${activeNodeId}`;
    if (items.some((entry) => entry.node.id === activeNodeId)) {
      if (autoRefetchedMissingKeyRef.current === missingKey) {
        autoRefetchedMissingKeyRef.current = null;
      }
      return;
    }
    if (autoRefetchedMissingKeyRef.current === missingKey) return;
    autoRefetchedMissingKeyRef.current = missingKey;
    refresh();
  }, [api, sessionId, activeNodeId, items, refresh]);

  useEffect(() => {
    if (!sessionId) return;
    const onSessionsChanged = (event: Event) => {
      const detail = (event as CustomEvent<SessionsChangedDetail | undefined>).detail;
      if (!detail?.sessionIds || detail.sessionIds.includes(sessionId)) {
        refresh();
      }
    };
    window.addEventListener(SESSIONS_CHANGED_EVENT, onSessionsChanged);
    return () => window.removeEventListener(SESSIONS_CHANGED_EVENT, onSessionsChanged);
  }, [sessionId, refresh]);

  return { items, loading, refresh };
}
