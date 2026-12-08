import { flushSync } from "react-dom";

export type RadialTransitionDirection = "expand" | "collapse";
export type RadialTransitionTarget = "knowledge" | "map";

export interface RadialOrigin {
  originX: number;
  originY: number;
  initialRadiusPx?: number;
}

export interface RadialViewTransitionOptions extends RadialOrigin {
  direction?: RadialTransitionDirection;
  target?: RadialTransitionTarget;
  durationMs?: number;
  easing?: string;
  backdropColor?: string;
  onReady?: () => void;
  updateDom: () => void;
}

export interface RadialEntryMemory {
  origin: RadialOrigin;
  returnTo?: string;
}

interface ViewTransitionLike {
  ready: Promise<unknown>;
  finished: Promise<unknown>;
  skipTransition?: () => void;
}

type DocumentWithViewTransition = Document & {
  startViewTransition?: (updateCallback: () => void) => ViewTransitionLike;
};

interface ActiveRadialTransition {
  id: number;
  direction: RadialTransitionDirection;
  target?: RadialTransitionTarget;
  transition: ViewTransitionLike;
  promise: Promise<void>;
  cleanup: (superseded?: boolean) => void;
}

const DEFAULT_EXPAND_DURATION_MS = 460;
const DEFAULT_COLLAPSE_DURATION_MS = 420;
const DEFAULT_EASING = "cubic-bezier(0.16, 1, 0.3, 1)";
const NARROW_VIEWPORT_QUERY = "(max-width: 899px)";
const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

/** 一次性定位/来源返回查询参数：消费后或记录 returnTo 时必须剥离，防止返回后重复触发高亮与滚屏。 */
const ONE_SHOT_LOCATION_PARAMS = [
  "invite",
  "sel",
  "sourceMessage",
  "sourceVersion",
  "sourceUser",
  "sourceUserVersion",
  "sourceUserUpdated",
  "sourceAssistantUpdated",
  "fragment",
  "fragmentStart",
  "fragmentEnd",
  "explanation",
  "searchMessage",
  "searchHash",
  "searchStart",
  "searchEnd",
] as const;

const rememberedEntries = new Map<string, RadialEntryMemory>();
const idleListeners = new Set<() => void>();
let activeTransition: ActiveRadialTransition | null = null;
let transitionPending = false;
let sequence = 0;

/** 剥离路径中的一次性来源高亮/定位查询参数，保留路径、哈希与其他稳定查询参数。 */
export function stripOneShotLocationParams(path: string): string {
  if (!path || !path.startsWith("/")) return path;
  try {
    const parsed = new URL(path, "http://clew.local");
    let changed = false;
    for (const key of ONE_SHOT_LOCATION_PARAMS) {
      if (parsed.searchParams.has(key)) {
        parsed.searchParams.delete(key);
        changed = true;
      }
    }
    if (!changed) return path;
    const search = parsed.searchParams.toString();
    return `${parsed.pathname}${search ? `?${search}` : ""}${parsed.hash}`;
  } catch {
    return path;
  }
}

export function isRadialTransitionActive(): boolean {
  return transitionPending || activeTransition !== null;
}

/**
 * 若当前没有进行中的圆形转场，立即同步执行；否则在转场完全结束并清理后触发。
 * 用于把重计算 / WebGL 初始化 / 后台 SWR 重校验与 460ms clip-path 动画解耦，避免掉帧。
 */
export function onRadialTransitionIdle(callback: () => void): () => void {
  if (!isRadialTransitionActive()) {
    callback();
    return () => {};
  }
  idleListeners.add(callback);
  return () => {
    idleListeners.delete(callback);
  };
}

function notifyIdleListeners(): void {
  if (isRadialTransitionActive() || idleListeners.size === 0) return;
  const pending = [...idleListeners];
  idleListeners.clear();
  for (const listener of pending) {
    try {
      listener();
    } catch {
      // 隔离单个回调异常，避免影响其余等待方
    }
  }
}

/**
 * 计算以 (originX, originY) 为圆心覆盖整个视口所需的最小圆半径。
 */
export function computeMaxRadialRadius(
  originX: number,
  originY: number,
  viewportWidth: number,
  viewportHeight: number,
): number {
  const dx = Math.max(originX, Math.max(0, viewportWidth - originX));
  const dy = Math.max(originY, Math.max(0, viewportHeight - originY));
  return Math.hypot(dx, dy);
}

/**
 * 读取触发元素的屏幕中心点；元素不可见（宽高为 0）时返回 null。
 */
export function getElementCenter(
  element: Element | null | undefined,
  initialRadiusPx?: number,
): RadialOrigin | null {
  if (!element || typeof element.getBoundingClientRect !== "function") return null;
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 && rect.height <= 0) return null;
  return {
    originX: rect.left + rect.width / 2,
    originY: rect.top + rect.height / 2,
    initialRadiusPx: initialRadiusPx ?? Math.min(rect.width, rect.height) / 2,
  };
}

/**
 * 仅拦截未带修饰键的左键主点击，保留中键与 Ctrl/Cmd/Shift/Alt 新标签页语义。
 */
export function isPrimaryUnmodifiedClick(event: {
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  defaultPrevented: boolean;
}): boolean {
  return (
    !event.defaultPrevented &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

export function rememberRadialEntry(key: string, entry: RadialEntryMemory): void {
  rememberedEntries.set(key, {
    ...entry,
    ...(entry.returnTo ? { returnTo: stripOneShotLocationParams(entry.returnTo) } : {}),
  });
}

export function readRadialEntry(key: string): RadialEntryMemory | undefined {
  return rememberedEntries.get(key);
}

export function clearRadialEntries(): void {
  rememberedEntries.clear();
}

/**
 * 解析进入前的返回目标路径：优先 route state，再读内存记录，防止跳回当前目标自身，并剥离一次性定位参数。
 */
export function resolveRadialReturnPath(
  key: string,
  routeState: unknown,
  excludedPrefix: string,
  fallback = "/",
): string {
  const statePath =
    routeState &&
    typeof routeState === "object" &&
    "radialReturnTo" in routeState &&
    typeof (routeState as { radialReturnTo?: unknown }).radialReturnTo === "string"
      ? (routeState as { radialReturnTo: string }).radialReturnTo
      : undefined;
  const rawCandidate = statePath ?? rememberedEntries.get(key)?.returnTo;
  const candidate = rawCandidate ? stripOneShotLocationParams(rawCandidate) : undefined;
  if (!candidate || !candidate.startsWith("/") || candidate.startsWith(excludedPrefix)) {
    return fallback;
  }
  return candidate;
}

/**
 * 解析脑云球中心点：优先实时 DOM，其次上次进入记录，最后按桌面固定布局（right/bottom 20px, 64×64）兜底。
 */
export function resolveBrainOrbOrigin(): RadialOrigin {
  if (typeof document !== "undefined") {
    const live = getElementCenter(document.querySelector('[data-brain-orb-target="true"]'), 32);
    if (live) return live;
  }
  const remembered = rememberedEntries.get("knowledge")?.origin;
  if (remembered) return remembered;
  const width = typeof window !== "undefined" ? window.innerWidth : 1440;
  const height = typeof window !== "undefined" ? window.innerHeight : 900;
  return {
    originX: Math.max(32, width - 20 - 32),
    originY: Math.max(32, height - 20 - 32),
    initialRadiusPx: 32,
  };
}

/**
 * 解析侧栏「研究图谱」图标中心点：优先实时侧栏按钮，其次上次进入记录，最后按底栏左角兜底。
 */
export function resolveMapTriggerOrigin(): RadialOrigin {
  if (typeof document !== "undefined") {
    const live = getElementCenter(document.querySelector('[data-radial-origin="map"]'), 18);
    if (live) return live;
  }
  const remembered = rememberedEntries.get("map")?.origin;
  if (remembered) return remembered;
  const height = typeof window !== "undefined" ? window.innerHeight : 900;
  return {
    originX: 38,
    originY: Math.max(38, height - 38),
    initialRadiusPx: 18,
  };
}

/**
 * 判断当前环境是否允许播放圆形扩散视图转场：
 * 浏览器不支持、开启减少动态偏好、窄屏（<900px）或标签页不可见时自动降级。
 */
export function canRunRadialViewTransition(): boolean {
  if (typeof document === "undefined" || typeof window === "undefined") return false;
  const doc = document as DocumentWithViewTransition;
  if (typeof doc.startViewTransition !== "function") return false;
  if (document.visibilityState === "hidden") return false;
  if (typeof window.matchMedia === "function") {
    if (window.matchMedia(REDUCED_MOTION_QUERY).matches) return false;
    if (window.matchMedia(NARROW_VIEWPORT_QUERY).matches) return false;
  }
  return true;
}

function cancelActiveTransition(superseded = false): void {
  const prev = activeTransition;
  if (!prev) return;
  activeTransition = null;
  try {
    prev.transition.skipTransition?.();
  } catch {
    // 忽略已完成的 ViewTransition 跳过异常
  }
  prev.cleanup(superseded);
}

const RADIAL_CSS_VARS = [
  "--radial-transition-bg",
  "--radial-origin-x",
  "--radial-origin-y",
  "--radial-r0",
  "--radial-r-max",
  "--radial-duration",
  "--radial-easing",
] as const;

function clearRadialCssVars(root: HTMLElement): void {
  for (const name of RADIAL_CSS_VARS) {
    root.style.removeProperty(name);
  }
}

/**
 * 统一锚点圆形扩散/收束视图转场（Radial View Transition）。
 * 使用 CSS 变量驱动的纯 CSS @keyframes 原子绑定 ::view-transition-*(root)，
 * 消除 JS transition.ready.then(root.animate) 在重页面进入时的第 0 帧竞态。
 * 不绑定特定路由库，可直接复用于脑球 ↔ /knowledge 与侧栏图谱 ↔ /map。
 */
export function runRadialViewTransition(options: RadialViewTransitionOptions): Promise<void> {
  const direction = options.direction ?? "expand";
  const willRun = canRunRadialViewTransition();
  if (willRun) {
    // 同 target + 同 direction 在活跃窗口内重复触发（例如快速双击入口）时直接复用当前转场，
    // 避免 skipTransition() 自杀导致空动画；反方向或跨目标切换仍允许立即打断。
    if (
      activeTransition &&
      activeTransition.direction === direction &&
      activeTransition.target === options.target
    ) {
      return activeTransition.promise;
    }
    // 先标记新转场进入 pending，再取消旧转场，避免提前引爆 notifyIdleListeners。
    transitionPending = true;
    cancelActiveTransition(true);
  } else {
    cancelActiveTransition(false);
    options.updateDom();
    options.onReady?.();
    return Promise.resolve();
  }

  const doc = document as DocumentWithViewTransition;
  const root = document.documentElement;
  const durationMs =
    options.durationMs ??
    (direction === "expand" ? DEFAULT_EXPAND_DURATION_MS : DEFAULT_COLLAPSE_DURATION_MS);
  const easing = options.easing ?? DEFAULT_EASING;
  const originX = Number.isFinite(options.originX) ? options.originX : window.innerWidth / 2;
  const originY = Number.isFinite(options.originY) ? options.originY : window.innerHeight / 2;
  const r0 = Math.max(0, options.initialRadiusPx ?? 0);
  const rMax = computeMaxRadialRadius(originX, originY, window.innerWidth, window.innerHeight);

  const id = ++sequence;
  let cleaned = false;
  let onReadyCalled = false;
  let fallbackTimer: number | undefined;
  const emitReadyOnce = () => {
    if (onReadyCalled) return;
    onReadyCalled = true;
    options.onReady?.();
  };
  const cleanup = (superseded = false) => {
    if (cleaned) return;
    cleaned = true;
    if (fallbackTimer !== undefined) {
      window.clearTimeout(fallbackTimer);
      fallbackTimer = undefined;
    }
    if (activeTransition?.id === id) {
      activeTransition = null;
    }
    if (!superseded) {
      transitionPending = false;
      delete root.dataset.radialTransition;
      delete root.dataset.radialTransitionTarget;
      clearRadialCssVars(root);
      notifyIdleListeners();
    }
  };

  root.dataset.radialTransition = direction;
  if (options.target) {
    root.dataset.radialTransitionTarget = options.target;
  } else {
    delete root.dataset.radialTransitionTarget;
  }
  if (options.backdropColor) {
    root.style.setProperty("--radial-transition-bg", options.backdropColor);
  } else {
    root.style.removeProperty("--radial-transition-bg");
  }
  root.style.setProperty("--radial-origin-x", `${originX}px`);
  root.style.setProperty("--radial-origin-y", `${originY}px`);
  root.style.setProperty("--radial-r0", `${r0}px`);
  root.style.setProperty("--radial-r-max", `${rMax}px`);
  root.style.setProperty("--radial-duration", `${durationMs}ms`);
  root.style.setProperty("--radial-easing", easing);

  let domUpdated = false;
  const commitUpdate = () => {
    if (domUpdated) return;
    domUpdated = true;
    flushSync(() => {
      options.updateDom();
    });
  };

  let transition: ViewTransitionLike;
  try {
    transition = doc.startViewTransition!(commitUpdate);
  } catch {
    cleanup(false);
    if (!domUpdated) options.updateDom();
    emitReadyOnce();
    return Promise.resolve();
  }

  let resolveFinished!: () => void;
  const finishedPromise = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });
  const finishAndCleanup = () => {
    const wasActive = !cleaned && activeTransition?.id === id;
    cleanup(false);
    if (wasActive) emitReadyOnce();
    resolveFinished();
  };
  fallbackTimer = window.setTimeout(finishAndCleanup, Math.max(durationMs + 1_200, 2_000));

  void Promise.resolve(transition.finished)
    .catch(() => undefined)
    .then(finishAndCleanup);

  const record: ActiveRadialTransition = {
    id,
    direction,
    target: options.target,
    transition,
    promise: finishedPromise,
    cleanup: (superseded = false) => {
      cleanup(superseded);
      resolveFinished();
    },
  };
  activeTransition = record;
  transitionPending = false;

  void Promise.resolve(transition.ready)
    .then(() => {
      if (cleaned || activeTransition?.id !== id) return;
      emitReadyOnce();
    })
    .catch(() => {
      if (!cleaned && activeTransition?.id === id) {
        emitReadyOnce();
      }
    });

  return finishedPromise;
}
