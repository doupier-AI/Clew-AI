import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  createDefaultFeatureGuideState,
  DEFAULT_FEATURE_GUIDE_STATE,
  isFeatureGuideId,
  parseFeatureGuideState,
  type FeatureGuideId,
  type FeatureGuideState,
  type PersonalizationSettings,
} from "@clew/capture-contracts";
import { useActivePathname } from "../../app/active-route";
import { isRadialTransitionActive, onRadialTransitionIdle } from "../../app/radial-view-transition";
import { useServices } from "../../app/services";
import { SESSION_READY_EVENT } from "../auth/session-event";
import { PERSONALIZATION_CHANGED_EVENT } from "../settings/usePersonalizationSettings";

export const FEATURE_GUIDE_CHANNEL_NAME = "clew.feature-guides";
const FEATURE_GUIDE_STORAGE_SIGNAL_KEY = "clew.feature-guides.signal";
export const FEATURE_GUIDE_MODAL_LAYER_SELECTOR =
  '[data-clew-modal-layer="true"], .settings-modal-scrim, [aria-modal="true"]';

export type FeatureGuideStatus = "loading" | "ready" | "error";

export interface TriggerGuideOptions {
  primaryLabel?: string;
  onPrimaryAction?: () => void;
}

export interface ActiveFeatureGuide {
  id: FeatureGuideId;
  primaryLabel?: string;
  onPrimaryAction?: () => void;
}

interface InternalActiveFeatureGuide extends ActiveFeatureGuide {
  openedPathname: string;
}

export interface FeatureGuideContextValue {
  status: FeatureGuideStatus;
  ready: boolean;
  state: FeatureGuideState;
  onboardingCompleted: boolean;
  activeGuide: ActiveFeatureGuide | null;
  triggerGuide: (id: FeatureGuideId, options?: TriggerGuideOptions) => boolean;
  consumeInlineGuide: (id: FeatureGuideId) => boolean;
  dismissActiveGuide: () => void;
  confirmActiveGuide: () => void;
  setDismissedAll: (dismissedAll: boolean) => Promise<boolean>;
  resetAll: () => Promise<boolean>;
}

export interface UseRouteFeatureGuideOptions {
  waitForRadialIdle?: boolean;
  enabled?: boolean;
  primaryLabel?: string;
  onPrimaryAction?: () => void;
}

type FeatureGuideSyncMessage =
  | { type: "seen"; id: FeatureGuideId; at: string }
  | { type: "dismissedAll"; dismissedAll: boolean }
  | { type: "reset" };

function isBlockedRoute(pathname: string): boolean {
  return (
    pathname === "/settings"
    || pathname.startsWith("/settings/")
    || pathname === "/admin"
    || pathname.startsWith("/admin/")
  );
}

function hasBlockingModalLayer(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(document.querySelector(FEATURE_GUIDE_MODAL_LAYER_SELECTOR));
}

function parseSyncMessage(raw: unknown): FeatureGuideSyncMessage | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const candidate = raw as Record<string, unknown>;
  if (
    candidate.type === "seen"
    && isFeatureGuideId(candidate.id)
    && typeof candidate.at === "string"
    && candidate.at.trim().length > 0
  ) {
    return { type: "seen", id: candidate.id, at: candidate.at.trim() };
  }
  if (candidate.type === "dismissedAll" && typeof candidate.dismissedAll === "boolean") {
    return { type: "dismissedAll", dismissedAll: candidate.dismissedAll };
  }
  if (candidate.type === "reset") {
    return { type: "reset" };
  }
  return undefined;
}

const NOOP_FEATURE_GUIDE_CONTEXT: FeatureGuideContextValue = {
  status: "error",
  ready: false,
  state: DEFAULT_FEATURE_GUIDE_STATE,
  onboardingCompleted: false,
  activeGuide: null,
  triggerGuide: () => false,
  consumeInlineGuide: () => false,
  dismissActiveGuide: () => {},
  confirmActiveGuide: () => {},
  setDismissedAll: async () => false,
  resetAll: async () => false,
};

const FeatureGuideContext = createContext<FeatureGuideContextValue>(NOOP_FEATURE_GUIDE_CONTEXT);

export function FeatureGuideProvider({ children }: { children: ReactNode }) {
  const { api } = useServices();
  const activePathname = useActivePathname();

  const [status, setStatus] = useState<FeatureGuideStatus>("loading");
  const [state, setState] = useState<FeatureGuideState>(() => createDefaultFeatureGuideState());
  const [onboardingCompleted, setOnboardingCompleted] = useState(false);
  const [activeGuide, setActiveGuide] = useState<InternalActiveFeatureGuide | null>(null);

  const statusRef = useRef<FeatureGuideStatus>("loading");
  const stateRef = useRef<FeatureGuideState>(state);
  const onboardingCompletedRef = useRef(false);
  const activeGuideRef = useRef<InternalActiveFeatureGuide | null>(null);
  const activePathnameRef = useRef(activePathname);
  activePathnameRef.current = activePathname;

  const loadSeqRef = useRef(0);
  const resetSeqRef = useRef(0);
  const dismissedMutationSeqRef = useRef(0);
  const channelRef = useRef<BroadcastChannel | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const commitState = useCallback((next: FeatureGuideState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const commitStatus = useCallback((next: FeatureGuideStatus) => {
    statusRef.current = next;
    setStatus(next);
  }, []);

  const commitOnboardingCompleted = useCallback((completed: boolean) => {
    onboardingCompletedRef.current = completed;
    setOnboardingCompleted(completed);
  }, []);

  const commitActiveGuide = useCallback((next: InternalActiveFeatureGuide | null) => {
    activeGuideRef.current = next;
    setActiveGuide(next);
  }, []);

  const broadcastSync = useCallback((message: FeatureGuideSyncMessage) => {
    if (channelRef.current) {
      try {
        channelRef.current.postMessage(message);
        return;
      } catch {
        // Ignore closed channel or restricted browser context.
      }
    }
    if (typeof window === "undefined") return;
    // BroadcastChannel 不可用时仅通过单向 storage 信号通知其他标签页，并立即删除，绝不留作启动读缓存。
    try {
      const nonce = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random()}`;
      window.localStorage.setItem(
        FEATURE_GUIDE_STORAGE_SIGNAL_KEY,
        JSON.stringify({ ...message, nonce }),
      );
      window.localStorage.removeItem(FEATURE_GUIDE_STORAGE_SIGNAL_KEY);
    } catch {
      // Optional cross-tab fallback signal.
    }
  }, []);

  const applySyncMessage = useCallback((message: FeatureGuideSyncMessage) => {
    if (message.type === "reset") {
      resetSeqRef.current += 1;
      dismissedMutationSeqRef.current += 1;
      commitState(createDefaultFeatureGuideState());
      return;
    }
    if (message.type === "dismissedAll") {
      dismissedMutationSeqRef.current += 1;
      commitState({
        ...stateRef.current,
        dismissedAll: message.dismissedAll,
      });
      return;
    }
    const current = stateRef.current;
    if (current.seen[message.id]) return;
    commitState({
      ...current,
      seen: {
        ...current.seen,
        [message.id]: message.at,
      },
    });
  }, [commitState]);

  const loadFromServer = useCallback(async () => {
    const seq = ++loadSeqRef.current;

    const loadGuides = async () => {
      if (typeof api.getFeatureGuideState !== "function") {
        if (mountedRef.current && seq === loadSeqRef.current) {
          commitStatus("error");
        }
        return;
      }
      try {
        const raw = await api.getFeatureGuideState();
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        const parsed = parseFeatureGuideState(raw);
        if (!parsed) {
          commitStatus("error");
          return;
        }
        commitState(parsed);
        commitStatus("ready");
      } catch {
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        commitStatus("error");
      }
    };

    const loadPersonalization = async () => {
      if (typeof api.getPersonalizationSettings !== "function") {
        if (mountedRef.current && seq === loadSeqRef.current) {
          commitOnboardingCompleted(false);
        }
        return;
      }
      try {
        const settings = await api.getPersonalizationSettings();
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        commitOnboardingCompleted(Boolean(settings?.onboardingCompleted));
      } catch {
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        commitOnboardingCompleted(false);
      }
    };

    await Promise.all([loadGuides(), loadPersonalization()]);
  }, [api, commitOnboardingCompleted, commitState, commitStatus]);

  useEffect(() => {
    void loadFromServer();
  }, [loadFromServer]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPersonalizationChanged = (event: Event) => {
      const detail = (event as CustomEvent<PersonalizationSettings | undefined>).detail;
      if (!detail || typeof detail.onboardingCompleted !== "boolean") return;
      commitOnboardingCompleted(detail.onboardingCompleted);
    };
    const onSessionReady = () => {
      void loadFromServer();
    };
    window.addEventListener(PERSONALIZATION_CHANGED_EVENT, onPersonalizationChanged);
    window.addEventListener(SESSION_READY_EVENT, onSessionReady);
    return () => {
      window.removeEventListener(PERSONALIZATION_CHANGED_EVENT, onPersonalizationChanged);
      window.removeEventListener(SESSION_READY_EVENT, onSessionReady);
    };
  }, [commitOnboardingCompleted, loadFromServer]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (typeof BroadcastChannel === "function") {
      try {
        const channel = new BroadcastChannel(FEATURE_GUIDE_CHANNEL_NAME);
        channelRef.current = channel;
        channel.onmessage = (event: MessageEvent) => {
          const parsed = parseSyncMessage(event.data);
          if (parsed) applySyncMessage(parsed);
        };
        return () => {
          if (channelRef.current === channel) channelRef.current = null;
          try {
            channel.close();
          } catch {
            // Ignore close errors.
          }
        };
      } catch {
        channelRef.current = null;
      }
    }

    const onStorage = (event: StorageEvent) => {
      if (event.key !== FEATURE_GUIDE_STORAGE_SIGNAL_KEY || !event.newValue) return;
      try {
        const parsed = parseSyncMessage(JSON.parse(event.newValue));
        if (parsed) applySyncMessage(parsed);
      } catch {
        // Ignore malformed signal payload.
      }
    };
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("storage", onStorage);
    };
  }, [applySyncMessage]);

  // 顶层路由切换时自动关闭先前路由上打开的活跃引导弹窗，并立即丢弃未执行的 onPrimaryAction 回调。
  // 使用 useLayoutEffect + openedPathname 比对，确保不会误杀新路由子组件在同一次跳转中刚打开的引导。
  useLayoutEffect(() => {
    const current = activeGuideRef.current;
    if (current && current.openedPathname !== activePathname) {
      commitActiveGuide(null);
    }
  }, [activePathname, commitActiveGuide]);

  const markSeenOptimistically = useCallback(
    (id: FeatureGuideId) => {
      const nowIso = new Date().toISOString();
      const resetVersion = resetSeqRef.current;
      const nextState: FeatureGuideState = {
        ...stateRef.current,
        seen: {
          ...stateRef.current.seen,
          [id]: nowIso,
        },
      };
      commitState(nextState);
      broadcastSync({ type: "seen", id, at: nowIso });

      if (typeof api.markFeatureGuideSeen !== "function") return;
      void api.markFeatureGuideSeen(id).then(
        (serverRaw) => {
          if (!mountedRef.current || resetSeqRef.current !== resetVersion) return;
          const parsed = parseFeatureGuideState(serverRaw);
          const confirmedAt = parsed?.seen[id];
          if (!confirmedAt || !stateRef.current.seen[id]) return;
          if (stateRef.current.seen[id] === confirmedAt) return;
          commitState({
            ...stateRef.current,
            seen: {
              ...stateRef.current.seen,
              [id]: confirmedAt,
            },
          });
        },
        () => {
          // 保持本次会话已消费语义，不反复打扰；失败静默忽略。
        },
      );
    },
    [api, broadcastSync, commitState],
  );

  const triggerGuide = useCallback(
    (id: FeatureGuideId, options?: TriggerGuideOptions): boolean => {
      if (statusRef.current !== "ready") return false;
      if (!onboardingCompletedRef.current) return false;
      if (stateRef.current.dismissedAll) return false;
      if (stateRef.current.seen[id]) return false;
      if (activeGuideRef.current !== null) return false;
      if (isBlockedRoute(activePathnameRef.current)) return false;
      if (hasBlockingModalLayer()) return false;

      markSeenOptimistically(id);
      commitActiveGuide({
        id,
        primaryLabel: options?.primaryLabel,
        onPrimaryAction: options?.onPrimaryAction,
        openedPathname: activePathnameRef.current,
      });
      return true;
    },
    [commitActiveGuide, markSeenOptimistically],
  );

  /**
   * 供设置在页内按需展开一次性内联播放器（如 interactive_viz）使用：
   * 不受 `/settings/*` 与模态层选择器阻断，同步校验并防同 tick 重复消费。
   */
  const consumeInlineGuide = useCallback(
    (id: FeatureGuideId): boolean => {
      if (statusRef.current !== "ready") return false;
      if (stateRef.current.dismissedAll) return false;
      if (stateRef.current.seen[id]) return false;

      markSeenOptimistically(id);
      return true;
    },
    [markSeenOptimistically],
  );

  const dismissActiveGuide = useCallback(() => {
    if (activeGuideRef.current === null) return;
    commitActiveGuide(null);
  }, [commitActiveGuide]);

  const confirmActiveGuide = useCallback(() => {
    const current = activeGuideRef.current;
    if (!current) return;
    const action = current.onPrimaryAction;
    commitActiveGuide(null);
    action?.();
  }, [commitActiveGuide]);

  const setDismissedAll = useCallback(
    async (dismissedAll: boolean): Promise<boolean> => {
      if (typeof api.updateFeatureGuideState !== "function") return false;
      const mySeq = ++dismissedMutationSeqRef.current;
      const myResetSeq = resetSeqRef.current;
      const previousDismissedAll = stateRef.current.dismissedAll;

      commitState({
        ...stateRef.current,
        dismissedAll,
      });

      try {
        const updatedRaw = await api.updateFeatureGuideState({ dismissedAll });
        const parsed = parseFeatureGuideState(updatedRaw);
        if (mountedRef.current && dismissedMutationSeqRef.current === mySeq) {
          const mergedSeen =
            resetSeqRef.current === myResetSeq
              ? { ...(parsed?.seen ?? {}), ...stateRef.current.seen }
              : stateRef.current.seen;
          commitState({
            seen: mergedSeen,
            dismissedAll: parsed ? parsed.dismissedAll : dismissedAll,
          });
          commitStatus("ready");
        }
        broadcastSync({ type: "dismissedAll", dismissedAll: parsed ? parsed.dismissedAll : dismissedAll });
        return true;
      } catch {
        if (mountedRef.current && dismissedMutationSeqRef.current === mySeq) {
          commitState({
            ...stateRef.current,
            dismissedAll: previousDismissedAll,
          });
        }
        return false;
      }
    },
    [api, broadcastSync, commitState, commitStatus],
  );

  const resetAll = useCallback(async (): Promise<boolean> => {
    if (typeof api.updateFeatureGuideState !== "function") return false;
    const myResetSeq = ++resetSeqRef.current;
    const myDismissedSeq = ++dismissedMutationSeqRef.current;
    const previousState = stateRef.current;

    commitState(createDefaultFeatureGuideState());

    try {
      const updatedRaw = await api.updateFeatureGuideState({ reset: true });
      const parsed = parseFeatureGuideState(updatedRaw) ?? createDefaultFeatureGuideState();
      if (
        mountedRef.current
        && resetSeqRef.current === myResetSeq
        && dismissedMutationSeqRef.current === myDismissedSeq
      ) {
        commitState(parsed);
        commitStatus("ready");
      }
      broadcastSync({ type: "reset" });
      return true;
    } catch {
      if (
        mountedRef.current
        && resetSeqRef.current === myResetSeq
        && dismissedMutationSeqRef.current === myDismissedSeq
      ) {
        commitState(previousState);
      }
      return false;
    }
  }, [api, broadcastSync, commitState, commitStatus]);

  const value = useMemo<FeatureGuideContextValue>(
    () => ({
      status,
      ready: status === "ready",
      state,
      onboardingCompleted,
      activeGuide,
      triggerGuide,
      consumeInlineGuide,
      dismissActiveGuide,
      confirmActiveGuide,
      setDismissedAll,
      resetAll,
    }),
    [
      activeGuide,
      confirmActiveGuide,
      consumeInlineGuide,
      dismissActiveGuide,
      onboardingCompleted,
      resetAll,
      setDismissedAll,
      state,
      status,
      triggerGuide,
    ],
  );

  return <FeatureGuideContext.Provider value={value}>{children}</FeatureGuideContext.Provider>;
}

export function useFeatureGuides(): FeatureGuideContextValue {
  return useContext(FeatureGuideContext);
}

/**
 * 响应式路由进入引导 Hook：
 * 监听 [ready, onboardingCompleted, dismissedAll, seen[id], activePathname]，
 * 兼顾「直达页面先完成 PersonalizationOnboarding 后自动补弹」与「460ms 径向圆形转场结束后触发」。
 */
export function useRouteFeatureGuide(
  id: FeatureGuideId,
  options?: UseRouteFeatureGuideOptions,
): void {
  const { ready, onboardingCompleted, state, triggerGuide } = useFeatureGuides();
  const activePathname = useActivePathname();
  const waitForRadialIdle = options?.waitForRadialIdle ?? false;
  const enabled = options?.enabled ?? true;
  const primaryLabel = options?.primaryLabel;
  const onPrimaryActionRef = useRef(options?.onPrimaryAction);
  onPrimaryActionRef.current = options?.onPrimaryAction;
  const alreadySeen = Boolean(state.seen[id]);
  const dismissedAll = state.dismissedAll;

  useEffect(() => {
    if (!enabled) return;
    if (!ready || !onboardingCompleted || dismissedAll || alreadySeen) return;
    if (isBlockedRoute(activePathname)) return;

    const trigger = () => {
      const action = onPrimaryActionRef.current;
      triggerGuide(id, {
        ...(primaryLabel !== undefined ? { primaryLabel } : {}),
        ...(action ? { onPrimaryAction: () => onPrimaryActionRef.current?.() } : {}),
      });
    };

    if (waitForRadialIdle && isRadialTransitionActive()) {
      let cancelled = false;
      const cancelIdle = onRadialTransitionIdle(() => {
        if (!cancelled) trigger();
      });
      return () => {
        cancelled = true;
        cancelIdle();
      };
    }

    trigger();
  }, [
    activePathname,
    alreadySeen,
    dismissedAll,
    enabled,
    id,
    onboardingCompleted,
    primaryLabel,
    ready,
    triggerGuide,
    waitForRadialIdle,
  ]);
}
