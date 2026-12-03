import * as THREE from "three";
import { isRadialTransitionActive, onRadialTransitionIdle } from "../../app/radial-view-transition";
import { exportCanvasPng } from "./export-image";

export const VIZ3D_AUTO_ROTATE_RAD_PER_SEC = 0.15;
export const VIZ3D_STATIC_ROTATE_FPS = 30;
export const VIZ3D_STATIC_ROTATE_INTERVAL_MS = 1_000 / VIZ3D_STATIC_ROTATE_FPS;
export const VIZ3D_IDLE_RELEASE_MS = 15_000;

const MAX_INLINE_BUFFER_EDGE = 2_048;
const MAX_EXPORT_BUFFER_EDGE = 2_560;
const MAX_CONTEXT_RECOVERY_RETRIES = 3;

export interface WebGLRendererLike {
  readonly domElement: HTMLCanvasElement;
  setPixelRatio(value: number): void;
  setSize(width: number, height: number, updateStyle?: boolean): void;
  setViewport(x: number, y: number, width: number, height: number): void;
  setScissor(x: number, y: number, width: number, height: number): void;
  setScissorTest(enable: boolean): void;
  render(scene: THREE.Scene, camera: THREE.Camera): void;
  dispose(): void;
  forceContextLoss?(): void;
}

export interface Viz3DHostCardConfig {
  readonly id: string;
  readonly canvas: HTMLCanvasElement;
  readonly scene: THREE.Scene;
  readonly camera: THREE.PerspectiveCamera;
  cssWidth: number;
  cssHeight: number;
  visible: boolean;
  usesTime: boolean;
  timePlaying: boolean;
  autoRotate: boolean;
  dragging: boolean;
  onAutoRotateStep?: (deltaRad: number) => void;
  onAfterRender?: (camera: THREE.PerspectiveCamera, cssWidth: number, cssHeight: number) => void;
  onWebGLFallback?: (reason: string) => void;
}

export type Viz3DHostCardPatch = Partial<
  Pick<
    Viz3DHostCardConfig,
    "cssWidth" | "cssHeight" | "visible" | "usesTime" | "timePlaying" | "autoRotate" | "dragging" | "scene" | "camera"
  >
>;

export interface Viz3DHostOptions {
  readonly rendererFactory?: () => WebGLRendererLike;
  readonly idleReleaseMs?: number;
  readonly prefersReducedMotion?: () => boolean;
  readonly isTransitionActive?: () => boolean;
  readonly onTransitionIdle?: (cb: () => void) => () => void;
  readonly getDevicePixelRatio?: () => number;
}

export interface Viz3DHostDiagnostics {
  readonly hasRenderer: boolean;
  readonly rendererCreations: number;
  readonly contextLossCount: number;
  readonly bufferWidth: number;
  readonly bufferHeight: number;
  readonly activeCardCount: number;
  readonly modalSuspendCount: number;
  readonly webglUnavailable: boolean;
  readonly rafScheduled: boolean;
}

interface RegisteredCard extends Viz3DHostCardConfig {
  dirty: boolean;
  lastRenderTs: number;
  lastAutoRotateTs: number;
}

function defaultPrefersReducedMotion(): boolean {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function isJsdomEnvironment(): boolean {
  return typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent);
}

/** 创建默认离屏 WebGLRenderer（preserveDrawingBuffer: false，pixelRatio 固定 1 由宿主精确管像素）。 */
export function createDefaultOffscreenRenderer(): WebGLRendererLike {
  if (isJsdomEnvironment()) {
    throw new Error("当前测试环境无 WebGL 上下文");
  }
  const renderer = new THREE.WebGLRenderer({
    antialias: true,
    alpha: false,
    preserveDrawingBuffer: false,
    powerPreference: "default",
  });
  renderer.setPixelRatio(1);
  return renderer;
}

/** 创建独立弹窗专用交互式 WebGLRenderer（preserveDrawingBuffer: false；弹窗关闭即 dispose + forceContextLoss）。 */
export function createDedicatedModalWebGLRenderer(canvas: HTMLCanvasElement): WebGLRendererLike {
  if (isJsdomEnvironment()) {
    throw new Error("当前测试环境无 WebGL 上下文");
  }
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: false,
    preserveDrawingBuffer: false,
    powerPreference: "default",
  });
  const dpr = Math.min(2, Math.max(1, typeof window !== "undefined" ? (window.devicePixelRatio || 1) : 1));
  renderer.setPixelRatio(dpr);
  return renderer;
}

/**
 * 同步补画并立即导出 PNG（用于 preserveDrawingBuffer: false 的 3D 弹窗画布）：
 * 确保 `renderer.render(scene, camera)` 与 `renderer.domElement.toBlob(...)` 严格位于同一同步调用栈，
 * 避免导出透明空图。
 */
export function exportWebGLCanvasPngSync(
  renderer: Pick<WebGLRendererLike, "domElement" | "render">,
  scene: THREE.Scene,
  camera: THREE.Camera,
  filename = "clew-viz-3d.png",
): Promise<boolean> {
  renderer.render(scene, camera);
  return exportCanvasPng(renderer.domElement, filename);
}

/**
 * 全局单共享离屏 WebGL 宿主：
 * - 全页无论存在多少张 `<Space3D>` 内联卡片，永远至多占用 **1 个离屏 `WebGLRenderer`**；
 * - 采用高水位缓冲尺寸 + `setViewport` / `setScissor` + Y 轴翻转偏移 `drawImage(gl, 0, glH - cardH, ...)` Blit；
 * - 含 `t` 动画或指针拖拽为 60 FPS；静态 3D 默认 `0.15 rad/s` 水平缓转按 30 FPS 节流；
 * - 严格守卫 `w > 0 && h > 0`、`isRadialTransitionActive()`、弹窗打开暂停、无 WebGL 降级、`webglcontextlost` 自动重建、全部卸载空闲 15s 释放并置空重建。
 */
export class Viz3DHost {
  private readonly rendererFactory: () => WebGLRendererLike;
  private readonly idleReleaseMs: number;
  private readonly checkReducedMotion: () => boolean;
  private readonly checkTransitionActive: () => boolean;
  private readonly subscribeTransitionIdle: (cb: () => void) => () => void;
  private readonly getDpr: () => number;

  private readonly cards = new Map<string, RegisteredCard>();
  private renderer: WebGLRendererLike | null = null;
  private contextLostHandler: ((event: Event) => void) | null = null;
  private bufferWidth = 0;
  private bufferHeight = 0;
  private rendererCreations = 0;
  private contextLossCount = 0;
  private consecutiveContextLosses = 0;
  private contextRecoveryExhausted = false;
  private webglUnavailable = false;
  private fallbackReason = "当前浏览器或环境暂不支持 WebGL 三维渲染";

  private modalSuspendCount = 0;
  private rafId = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private cancelTransitionIdle: (() => void) | null = null;
  private visibilityListenerAttached = false;

  constructor(options: Viz3DHostOptions = {}) {
    this.rendererFactory = options.rendererFactory ?? createDefaultOffscreenRenderer;
    this.idleReleaseMs = options.idleReleaseMs ?? VIZ3D_IDLE_RELEASE_MS;
    this.checkReducedMotion = options.prefersReducedMotion ?? defaultPrefersReducedMotion;
    this.checkTransitionActive = options.isTransitionActive ?? isRadialTransitionActive;
    this.subscribeTransitionIdle = options.onTransitionIdle ?? onRadialTransitionIdle;
    this.getDpr = options.getDevicePixelRatio
      ?? (() => Math.min(2, Math.max(1, typeof window !== "undefined" ? (window.devicePixelRatio || 1) : 1)));
  }

  private readonly handleVisibilityChange = () => {
    if (typeof document === "undefined") return;
    if (document.visibilityState === "hidden") {
      this.cancelRaf();
    } else if (this.cards.size > 0 && this.modalSuspendCount === 0) {
      for (const card of this.cards.values()) {
        if (card.visible) card.dirty = true;
      }
      this.ensureScheduled();
    }
  };

  private attachVisibilityListener(): void {
    if (this.visibilityListenerAttached || typeof document === "undefined") return;
    document.addEventListener("visibilitychange", this.handleVisibilityChange);
    this.visibilityListenerAttached = true;
  }

  private detachVisibilityListener(): void {
    if (!this.visibilityListenerAttached || typeof document === "undefined") return;
    document.removeEventListener("visibilitychange", this.handleVisibilityChange);
    this.visibilityListenerAttached = false;
  }

  getDiagnostics(): Viz3DHostDiagnostics {
    return {
      hasRenderer: this.renderer !== null,
      rendererCreations: this.rendererCreations,
      contextLossCount: this.contextLossCount,
      bufferWidth: this.bufferWidth,
      bufferHeight: this.bufferHeight,
      activeCardCount: this.cards.size,
      modalSuspendCount: this.modalSuspendCount,
      webglUnavailable: this.webglUnavailable,
      rafScheduled: this.rafId !== 0,
    };
  }

  register(config: Viz3DHostCardConfig): () => void {
    this.clearIdleTimer();
    this.attachVisibilityListener();

    // 当页面全部 3D 卡片已卸载并重新挂载（如重进页面）时，解除上下文丢失耗尽锁定并允许重新尝试恢复。
    if (this.cards.size === 0 && this.contextRecoveryExhausted) {
      this.webglUnavailable = false;
      this.contextRecoveryExhausted = false;
      this.consecutiveContextLosses = 0;
    }

    const card: RegisteredCard = {
      ...config,
      dirty: true,
      lastRenderTs: 0,
      lastAutoRotateTs: 0,
    };
    this.cards.set(config.id, card);

    if (this.webglUnavailable) {
      card.onWebGLFallback?.(this.fallbackReason);
    } else if (card.visible && card.cssWidth > 0 && card.cssHeight > 0) {
      this.ensureScheduled();
    }

    return () => {
      this.unregister(config.id);
    };
  }

  /** 手动触发 WebGL 上下文恢复（用于 3 次自动恢复耗尽后，由用户显式重试恢复渲染）。 */
  retryRecovery(id?: string): boolean {
    if (this.cards.size === 0) return false;
    this.webglUnavailable = false;
    this.contextRecoveryExhausted = false;
    this.consecutiveContextLosses = 0;
    for (const [cardId, card] of this.cards) {
      if (!id || cardId === id) {
        card.dirty = true;
        card.lastAutoRotateTs = 0;
      }
    }
    if (this.modalSuspendCount === 0) {
      this.ensureScheduled();
    }
    return true;
  }

  unregister(id: string): void {
    if (!this.cards.delete(id)) return;
    if (this.cards.size === 0) {
      this.cancelRaf();
      this.cancelTransitionIdle?.();
      this.cancelTransitionIdle = null;
      this.scheduleIdleRelease();
    }
  }

  updateCard(id: string, patch: Viz3DHostCardPatch, markDirty = true): void {
    const card = this.cards.get(id);
    if (!card) return;
    const wasVisible = card.visible;
    Object.assign(card, patch);
    if (markDirty) {
      card.dirty = true;
    }
    if (!wasVisible && card.visible) {
      card.lastAutoRotateTs = 0;
    }
    if (this.webglUnavailable) {
      if (card.visible) card.onWebGLFallback?.(this.fallbackReason);
      return;
    }
    if (card.visible && card.cssWidth > 0 && card.cssHeight > 0) {
      this.ensureScheduled();
    }
  }

  markDirty(id: string): void {
    const card = this.cards.get(id);
    if (!card) return;
    card.dirty = true;
    if (!this.webglUnavailable && card.visible && card.cssWidth > 0 && card.cssHeight > 0) {
      this.ensureScheduled();
    }
  }

  /** 打开 3D 独立弹窗期间暂停背景宿主，关闭时恢复。 */
  suspendForModal(): () => void {
    this.modalSuspendCount += 1;
    this.cancelRaf();
    let resumed = false;
    return () => {
      if (resumed) return;
      resumed = true;
      this.modalSuspendCount = Math.max(0, this.modalSuspendCount - 1);
      if (this.modalSuspendCount === 0 && this.cards.size > 0 && !this.webglUnavailable) {
        for (const card of this.cards.values()) {
          if (card.visible) {
            card.dirty = true;
            card.lastAutoRotateTs = 0;
          }
        }
        this.ensureScheduled();
      }
    };
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleRelease(): void {
    this.clearIdleTimer();
    if (!this.renderer) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.cards.size === 0) {
        this.releaseRenderer(true);
        this.detachVisibilityListener();
      }
    }, this.idleReleaseMs);
  }

  private releaseRenderer(forceLoss: boolean): void {
    const current = this.renderer;
    this.renderer = null;
    this.bufferWidth = 0;
    this.bufferHeight = 0;
    if (!current) return;
    if (this.contextLostHandler) {
      current.domElement.removeEventListener("webglcontextlost", this.contextLostHandler);
      this.contextLostHandler = null;
    }
    try {
      current.dispose();
    } catch {
      // ignore disposal error during teardown or lost context
    }
    if (forceLoss) {
      try {
        current.forceContextLoss?.();
      } catch {
        // ignore if already lost or unsupported
      }
    }
  }

  private ensureRenderer(): WebGLRendererLike | null {
    if (this.webglUnavailable) return null;
    if (this.renderer) return this.renderer;
    try {
      const created = this.rendererFactory();
      created.setPixelRatio(1);
      const onContextLost = (event: Event) => {
        event.preventDefault();
        this.contextLossCount += 1;
        this.consecutiveContextLosses += 1;
        this.releaseRenderer(false);
        this.cancelRaf();

        if (this.consecutiveContextLosses >= MAX_CONTEXT_RECOVERY_RETRIES) {
          this.webglUnavailable = true;
          this.contextRecoveryExhausted = true;
          this.fallbackReason = "WebGL 渲染上下文多次丢失，已自动降级";
          for (const card of this.cards.values()) {
            card.onWebGLFallback?.(this.fallbackReason);
          }
          return;
        }

        for (const card of this.cards.values()) {
          card.dirty = true;
          card.lastAutoRotateTs = 0;
        }
        if (this.cards.size > 0 && this.modalSuspendCount === 0) {
          this.ensureScheduled();
        }
      };
      created.domElement.addEventListener("webglcontextlost", onContextLost);
      this.contextLostHandler = onContextLost;
      this.renderer = created;
      this.rendererCreations += 1;
      this.bufferWidth = 0;
      this.bufferHeight = 0;
      return created;
    } catch (error) {
      this.webglUnavailable = true;
      this.fallbackReason = error instanceof Error && error.message
        ? `当前环境暂不支持 WebGL 3D 渲染（${error.message}）`
        : "当前环境暂不支持 WebGL 3D 渲染";
      for (const card of this.cards.values()) {
        card.onWebGLFallback?.(this.fallbackReason);
      }
      return null;
    }
  }

  private ensureBufferCapacity(renderer: WebGLRendererLike, reqW: number, reqH: number): void {
    if (reqW <= this.bufferWidth && reqH <= this.bufferHeight) return;
    const nextW = Math.max(this.bufferWidth, reqW);
    const nextH = Math.max(this.bufferHeight, reqH);
    renderer.setSize(nextW, nextH, false);
    this.bufferWidth = nextW;
    this.bufferHeight = nextH;
  }

  private renderCardNow(renderer: WebGLRendererLike, card: RegisteredCard, now: number): boolean {
    if (card.cssWidth <= 0 || card.cssHeight <= 0) return false;
    const dpr = this.getDpr();
    const rawW = Math.max(1, Math.round(card.cssWidth * dpr));
    const rawH = Math.max(1, Math.round(card.cssHeight * dpr));
    const clampScale = Math.min(1, MAX_INLINE_BUFFER_EDGE / Math.max(rawW, rawH));
    const cardW = Math.max(1, Math.round(rawW * clampScale));
    const cardH = Math.max(1, Math.round(rawH * clampScale));

    const ctx2d = card.canvas.getContext("2d");
    if (!ctx2d) return false;
    if (card.canvas.width !== cardW) card.canvas.width = cardW;
    if (card.canvas.height !== cardH) card.canvas.height = cardH;

    this.ensureBufferCapacity(renderer, cardW, cardH);

    const aspect = cardW / cardH;
    if (!Number.isFinite(aspect) || aspect <= 0) return false;
    if (Math.abs(card.camera.aspect - aspect) > 1e-4) {
      card.camera.aspect = aspect;
      card.camera.updateProjectionMatrix();
    }

    renderer.setScissorTest(true);
    renderer.setViewport(0, 0, cardW, cardH);
    renderer.setScissor(0, 0, cardW, cardH);
    renderer.render(card.scene, card.camera);
    if (this.renderer !== renderer || this.webglUnavailable) {
      return false;
    }

    // WebGL 视口原点在左下，Canvas 2D drawImage 源原点在左上，须按 glH - cardH 做 Y 轴翻转偏移
    const glH = this.bufferHeight;
    const sy = Math.max(0, glH - cardH);
    ctx2d.drawImage(renderer.domElement, 0, sy, cardW, cardH, 0, 0, cardW, cardH);

    card.dirty = false;
    card.lastRenderTs = now;
    this.consecutiveContextLosses = 0;
    card.onAfterRender?.(card.camera, card.cssWidth, card.cssHeight);
    return true;
  }

  private cancelRaf(): void {
    if (this.rafId !== 0 && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.rafId);
    }
    this.rafId = 0;
  }

  private ensureScheduled(): void {
    if (this.rafId !== 0 || this.modalSuspendCount > 0 || this.webglUnavailable || this.cards.size === 0) {
      return;
    }
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      return;
    }
    if (typeof requestAnimationFrame !== "function") {
      this.tick(performance.now());
      return;
    }
    this.rafId = requestAnimationFrame((ts) => {
      this.rafId = 0;
      this.tick(ts);
    });
  }

  /** 执行单次调度周期（对外暴露供单测确定性推进时钟验证 30/60 FPS 与高水位调度）。 */
  tick(now: number = typeof performance !== "undefined" ? performance.now() : Date.now()): void {
    if (this.modalSuspendCount > 0 || this.webglUnavailable || this.cards.size === 0) {
      return;
    }
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      return;
    }
    if (this.checkTransitionActive()) {
      // 圆形视图转场期间停帧，等待转场结束后自动唤醒
      if (!this.cancelTransitionIdle) {
        this.cancelTransitionIdle = this.subscribeTransitionIdle(() => {
          this.cancelTransitionIdle = null;
          if (this.cards.size > 0 && this.modalSuspendCount === 0) {
            this.ensureScheduled();
          }
        });
      }
      return;
    }

    const reducedMotion = this.checkReducedMotion();
    let keepLoopRunning = false;
    let renderer: WebGLRendererLike | null = null;

    for (const card of this.cards.values()) {
      if (!card.visible || card.cssWidth <= 0 || card.cssHeight <= 0) {
        continue;
      }

      const is60Fps = card.dragging || (card.usesTime && card.timePlaying);
      const isStaticRotate = !is60Fps && card.autoRotate && !reducedMotion;

      if (is60Fps || isStaticRotate) {
        keepLoopRunning = true;
      }

      let shouldRender = card.dirty || is60Fps;
      if (!shouldRender && isStaticRotate) {
        if (card.lastRenderTs === 0 || now - card.lastRenderTs >= VIZ3D_STATIC_ROTATE_INTERVAL_MS - 0.5) {
          const prevTs = card.lastAutoRotateTs > 0 ? card.lastAutoRotateTs : now;
          const dtSec = Math.min(0.1, Math.max(0, (now - prevTs) / 1_000));
          card.lastAutoRotateTs = now;
          if (dtSec > 0) {
            card.onAutoRotateStep?.(VIZ3D_AUTO_ROTATE_RAD_PER_SEC * dtSec);
          }
          shouldRender = true;
        }
      } else if (isStaticRotate && card.dirty) {
        card.lastAutoRotateTs = now;
      }

      if (!shouldRender) continue;

      if (!renderer) {
        renderer = this.ensureRenderer();
        if (!renderer) return;
      }

      try {
        this.renderCardNow(renderer, card, now);
      } catch {
        // 渲染期异常由上下文丢失或降级保护承接，绝不阻断其余卡片
      }
    }

    if (keepLoopRunning && this.modalSuspendCount === 0 && !this.webglUnavailable) {
      this.ensureScheduled();
    }
  }

  /**
   * 同步以 `scale×` 分辨率补画指定内联 3D 卡片到临时 2D 画布（供 2× 高清 PNG 导出）。
   */
  renderCardSnapshot(
    id: string,
    scale = 2,
    drawOverlay?: (
      ctx: CanvasRenderingContext2D,
      cssWidth: number,
      cssHeight: number,
      pixelScale: number,
      camera: THREE.PerspectiveCamera,
    ) => void,
  ): HTMLCanvasElement | null {
    const card = this.cards.get(id);
    if (!card || card.cssWidth <= 0 || card.cssHeight <= 0) return null;
    const renderer = this.ensureRenderer();
    if (!renderer) return null;

    const requestedW = Math.max(1, Math.round(card.cssWidth * scale));
    const requestedH = Math.max(1, Math.round(card.cssHeight * scale));
    const clampScale = Math.min(1, MAX_EXPORT_BUFFER_EDGE / Math.max(requestedW, requestedH));
    const expW = Math.max(1, Math.round(requestedW * clampScale));
    const expH = Math.max(1, Math.round(requestedH * clampScale));
    const effectiveScale = expW / card.cssWidth;

    const outCanvas = document.createElement("canvas");
    outCanvas.width = expW;
    outCanvas.height = expH;
    const outCtx = outCanvas.getContext("2d");
    if (!outCtx) return null;

    this.ensureBufferCapacity(renderer, expW, expH);
    const prevAspect = card.camera.aspect;
    card.camera.aspect = expW / expH;
    card.camera.updateProjectionMatrix();

    renderer.setScissorTest(true);
    renderer.setViewport(0, 0, expW, expH);
    renderer.setScissor(0, 0, expW, expH);
    renderer.render(card.scene, card.camera);

    const sy = Math.max(0, this.bufferHeight - expH);
    outCtx.drawImage(renderer.domElement, 0, sy, expW, expH, 0, 0, expW, expH);
    drawOverlay?.(outCtx, card.cssWidth, card.cssHeight, effectiveScale, card.camera);

    if (Math.abs(card.camera.aspect - prevAspect) > 1e-4) {
      card.camera.aspect = prevAspect;
      card.camera.updateProjectionMatrix();
    }
    card.dirty = true;
    return outCanvas;
  }

  async exportCardPng(
    id: string,
    filename = "clew-viz-3d.png",
    scale = 2,
    drawOverlay?: (
      ctx: CanvasRenderingContext2D,
      cssWidth: number,
      cssHeight: number,
      pixelScale: number,
      camera: THREE.PerspectiveCamera,
    ) => void,
  ): Promise<boolean> {
    const snapshot = this.renderCardSnapshot(id, scale, drawOverlay);
    if (!snapshot) return false;
    return exportCanvasPng(snapshot, filename);
  }

  disposeAll(): void {
    this.cancelRaf();
    this.clearIdleTimer();
    this.cancelTransitionIdle?.();
    this.cancelTransitionIdle = null;
    this.cards.clear();
    this.releaseRenderer(true);
    this.detachVisibilityListener();
    this.consecutiveContextLosses = 0;
    this.contextRecoveryExhausted = false;
    this.webglUnavailable = false;
  }
}

let sharedHost: Viz3DHost | null = null;

export function getViz3DHost(): Viz3DHost {
  if (!sharedHost) {
    sharedHost = new Viz3DHost();
  }
  return sharedHost;
}

export function resetViz3DHostForTests(): void {
  sharedHost?.disposeAll();
  sharedHost = null;
}
