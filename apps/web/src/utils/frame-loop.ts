export interface FrameLoopTickContext {
  /** Monotonic clock reading (`performance.now()`) captured at the start of this frame. */
  now: number;
  /** Seconds elapsed since the previous frame, clamped to `[0, maxElapsedSec]`. */
  elapsed: number;
  /** Raw `requestAnimationFrame` timestamp argument passed by the browser. */
  timestamp: number;
}

export interface FrameLoopOptions {
  /**
   * Frame callback. Return `true` to continue scheduling the next frame automatically;
   * return `false` or `void` to go idle unless `schedule()` was requested during the frame.
   */
  onFrame: (context: FrameLoopTickContext) => boolean | void;
  /** Optional runtime guard; returning `false` suppresses scheduling and frame execution. */
  canRun?: () => boolean;
  /** Upper bound for per-frame `elapsed` in seconds (default `0.25`). */
  maxElapsedSec?: number;
  /** Automatically cancel while `document.visibilityState === "hidden"` and resume on return (default `true`). */
  pauseWhenHidden?: boolean;
  /** Optional label for DEV-only duplicate-frame diagnostic logs. */
  label?: string;
}

export interface FrameLoop {
  /** Idempotently request at least one upcoming frame (at most 1 pending rAF at any time). */
  schedule(): void;
  /** Cancel any pending frame and suppress automatic resume until `schedule()` is called again. */
  stop(): void;
  /** Permanently stop the loop and detach listeners; future `schedule()` calls become no-ops. */
  dispose(): void;
  /** Whether a `requestAnimationFrame` callback is currently armed. */
  isScheduled(): boolean;
}

const isDevEnv = (): boolean => Boolean((import.meta as ImportMeta & { env?: { DEV?: boolean } }).env?.DEV);

/**
 * 单轨 `requestAnimationFrame` 调度原语：
 * - 以唯一 `arm()` 出口保证任意时刻至多存在 1 个挂起 rAF 句柄；
 * - 帧回调执行期间（`inFrame === true`）同步重入 `schedule()`（例如 `OrbitControls.update()` 同步派发 `change`）
 *   绝不注册第二个 rAF，也不中途覆写 `lastFrame`；
 * - 统一托管 `visibilitychange` 后台停帧与返前台按需恢复；
 * - 开发态检测到同一 `timestamp` 重复进入时立刻 `console.error` 报警。
 */
export function createFrameLoop(options: FrameLoopOptions): FrameLoop {
  const maxElapsedSec = options.maxElapsedSec ?? 0.25;
  const pauseWhenHidden = options.pauseWhenHidden ?? true;
  const label = options.label ?? "FrameLoop";

  let rafId = 0;
  let lastFrame = typeof performance !== "undefined" ? performance.now() : 0;
  let lastExecutedTimestamp = -1;
  let inFrame = false;
  let requestedDuringFrame = false;
  let stoppedDuringFrame = false;
  let resumeOnVisible = false;
  let disposed = false;

  const isHidden = (): boolean =>
    pauseWhenHidden && typeof document !== "undefined" && document.visibilityState === "hidden";

  const isAllowed = (): boolean => !disposed && (options.canRun ? options.canRun() : true);

  const arm = (resetClock: boolean): void => {
    if (rafId !== 0 || !isAllowed() || isHidden()) return;
    if (resetClock) {
      lastFrame = typeof performance !== "undefined" ? performance.now() : 0;
    }
    rafId = requestAnimationFrame(step);
  };

  const step = (timestamp: number): void => {
    rafId = 0;
    if (!isAllowed()) return;
    if (isHidden()) {
      resumeOnVisible = true;
      return;
    }
    if (isDevEnv()) {
      if (timestamp > 0 && timestamp === lastExecutedTimestamp) {
        console.error(`[${label}] Duplicate animation frame execution detected at timestamp=${timestamp}`);
      }
      lastExecutedTimestamp = timestamp;
    }

    const now = typeof performance !== "undefined" ? performance.now() : timestamp;
    const elapsed = Math.min(maxElapsedSec, Math.max(0, (now - lastFrame) / 1000));
    lastFrame = now;

    inFrame = true;
    requestedDuringFrame = false;
    stoppedDuringFrame = false;
    let keepRunning = false;
    try {
      keepRunning = Boolean(options.onFrame({ now, elapsed, timestamp }));
    } finally {
      inFrame = false;
    }

    if (disposed || stoppedDuringFrame || !isAllowed()) {
      return;
    }
    if (isHidden()) {
      if (keepRunning || requestedDuringFrame) {
        resumeOnVisible = true;
      }
      return;
    }
    if (keepRunning || requestedDuringFrame) {
      arm(false);
    }
  };

  const schedule = (): void => {
    if (!isAllowed()) return;
    if (isHidden()) {
      resumeOnVisible = true;
      return;
    }
    if (inFrame) {
      requestedDuringFrame = true;
      return;
    }
    arm(true);
  };

  const stop = (): void => {
    resumeOnVisible = false;
    requestedDuringFrame = false;
    if (inFrame) {
      stoppedDuringFrame = true;
    }
    if (rafId !== 0) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  };

  const onVisibilityChange = (): void => {
    if (disposed) return;
    if (isHidden()) {
      if (rafId !== 0 || inFrame) {
        resumeOnVisible = true;
      }
      if (rafId !== 0) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    } else if (resumeOnVisible) {
      resumeOnVisible = false;
      schedule();
    }
  };

  if (pauseWhenHidden && typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    stop();
    if (pauseWhenHidden && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
  };

  return {
    schedule,
    stop,
    dispose,
    isScheduled: () => rafId !== 0,
  };
}
