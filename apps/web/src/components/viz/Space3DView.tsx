import {
  forwardRef,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { isRadialTransitionActive, onRadialTransitionIdle } from "../../app/radial-view-transition";
import {
  createDedicatedModalWebGLRenderer,
  exportWebGLCanvasPngSync,
  getViz3DHost,
  type Viz3DHost,
  type WebGLRendererLike,
} from "./space3d-host";
import {
  Space3DSceneController,
  type Space3DProjectedLabel,
} from "./space3d-scene";
import type { VizRuntimeState, VizSpace3DScene } from "./types";

export interface Space3DViewHandle {
  exportPng(filename?: string): Promise<boolean>;
  resetCamera(): void;
}

export interface Space3DInlineViewProps {
  scene: VizSpace3DScene;
  runtimeState: VizRuntimeState;
  active: boolean;
  playing: boolean;
  autoRotate: boolean;
  compact?: boolean;
  host?: Viz3DHost;
  onAutoRotateChange?: (enabled: boolean) => void;
  onCameraMovedChange?: (moved: boolean) => void;
  onRuntimeError?: (error: string | undefined) => void;
  onWebGLFallbackChange?: (fallback: boolean) => void;
  onRequestShowSource?: () => void;
}

export interface Space3DModalViewProps {
  scene: VizSpace3DScene;
  runtimeState: VizRuntimeState;
  host?: Viz3DHost;
  rendererFactory?: (canvas: HTMLCanvasElement) => WebGLRendererLike;
  onRuntimeError?: (error: string | undefined) => void;
  onWebGLFallbackChange?: (fallback: boolean) => void;
}

const MIN_POLAR = 0.08;
const MAX_POLAR = Math.PI - 0.08;
const INLINE_ROTATE_SENSITIVITY = 0.0085;

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function clampPolar(polar: number): number {
  return Math.min(MAX_POLAR, Math.max(MIN_POLAR, polar));
}

function applyCameraSpherical(
  camera: THREE.PerspectiveCamera,
  target: THREE.Vector3,
  distance: number,
  polar: number,
  azimuth: number,
): void {
  const sinPhi = Math.sin(polar);
  const cosPhi = Math.cos(polar);
  camera.position.set(
    target.x + distance * sinPhi * Math.sin(azimuth),
    target.y + distance * cosPhi,
    target.z + distance * sinPhi * Math.cos(azimuth),
  );
  camera.lookAt(target);
}

/** 直接原地同步屏幕投影标签 DOM，避免 60 FPS 旋转/动画期间触发 React 重渲染。 */
function syncProjectedLabelsOverlay(overlay: HTMLDivElement | null, labels: readonly Space3DProjectedLabel[]): void {
  if (!overlay) return;
  const existing = new Map<string, HTMLSpanElement>();
  for (const child of Array.from(overlay.children)) {
    if (child instanceof HTMLSpanElement && child.dataset.labelId) {
      existing.set(child.dataset.labelId, child);
    }
  }
  const seen = new Set<string>();
  for (const label of labels) {
    seen.add(label.id);
    let el = existing.get(label.id);
    if (!el) {
      el = document.createElement("span");
      el.dataset.labelId = label.id;
      el.className = label.kind === "axis"
        ? "clew-viz-3d__label clew-viz-3d__label--axis"
        : "clew-viz-3d__label clew-viz-3d__label--point";
      overlay.appendChild(el);
    }
    if (el.textContent !== label.text) {
      el.textContent = label.text;
    }
    el.style.color = label.color;
    el.style.transform = `translate3d(${label.x.toFixed(1)}px, ${label.y.toFixed(1)}px, 0) translate(-50%, -50%)`;
  }
  for (const [id, el] of existing) {
    if (!seen.has(id)) el.remove();
  }
}

/** 将投影轴标签与点标签同步绘制到 2× PNG 导出画布上。 */
function drawProjectedLabelsOnCanvas2D(
  ctx: CanvasRenderingContext2D,
  labels: readonly Space3DProjectedLabel[],
  scale: number,
): void {
  if (labels.length === 0) return;
  ctx.save();
  ctx.scale(scale, scale);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (const label of labels) {
    ctx.font = label.kind === "axis"
      ? 'italic 600 12px "Source Serif 4", Georgia, serif'
      : '500 11px Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.lineJoin = "round";
    ctx.lineWidth = 3;
    ctx.strokeStyle = "rgba(32, 36, 38, 0.85)";
    ctx.strokeText(label.text, label.x, label.y);
    ctx.fillStyle = label.color;
    ctx.fillText(label.text, label.x, label.y);
  }
  ctx.restore();
}

/**
 * 正文内联 3D `<Space3D>` 视图：
 * - 经全局单例 `Viz3DHost` 离屏 `WebGLRenderer -> 2D Canvas Blit` 渲染，全页共享唯一 WebGL 上下文；
 * - 仅监听 pointerdown/pointermove 微调方位角与仰角，**绝不监听或拦截 `wheel` 事件**；
 * - 离屏或降级时始终保持外框尺寸锁死，0px CLS。
 */
export const Space3DInlineView = forwardRef<Space3DViewHandle, Space3DInlineViewProps>(function Space3DInlineView(
  {
    scene,
    runtimeState,
    active,
    playing,
    autoRotate,
    compact = false,
    host,
    onAutoRotateChange,
    onCameraMovedChange,
    onRuntimeError,
    onWebGLFallbackChange,
    onRequestShowSource,
  },
  ref,
) {
  const cardId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const labelsRef = useRef<HTMLDivElement>(null);

  const controllerRef = useRef<Space3DSceneController | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const orbitRef = useRef<{
    target: THREE.Vector3;
    distance: number;
    azimuth: number;
    polar: number;
    initialized: boolean;
  }>({
    target: new THREE.Vector3(),
    distance: 10,
    azimuth: 2.28,
    polar: 1.12,
    initialized: false,
  });
  const dragRef = useRef<{ pointerId: number; lastX: number; lastY: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [fallbackMessage, setFallbackMessage] = useState<string | null>(null);

  const onAutoRotateChangeRef = useRef(onAutoRotateChange);
  const onCameraMovedChangeRef = useRef(onCameraMovedChange);
  const onRuntimeErrorRef = useRef(onRuntimeError);
  const onWebGLFallbackChangeRef = useRef(onWebGLFallbackChange);
  onAutoRotateChangeRef.current = onAutoRotateChange;
  onCameraMovedChangeRef.current = onCameraMovedChange;
  onRuntimeErrorRef.current = onRuntimeError;
  onWebGLFallbackChangeRef.current = onWebGLFallbackChange;

  const activeRef = useRef(active);
  const playingRef = useRef(playing);
  const autoRotateRef = useRef(autoRotate);
  const runtimeStateRef = useRef(runtimeState);
  activeRef.current = active;
  playingRef.current = playing;
  autoRotateRef.current = autoRotate;
  runtimeStateRef.current = runtimeState;

  const resolvedHost = host ?? getViz3DHost();

  // 初始化独立 3D 场景控制器并注册到全局 Viz3DHost
  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;

    const controller = new Space3DSceneController(scene);
    controllerRef.current = controller;
    setFallbackMessage(null);
    onWebGLFallbackChangeRef.current?.(false);

    const initialResult = controller.update(runtimeStateRef.current);
    onRuntimeErrorRef.current?.(initialResult.ok ? undefined : initialResult.error);

    const preset = controller.getCameraPreset();
    const camera = new THREE.PerspectiveCamera(42, 16 / 9, preset.near, preset.far);
    cameraRef.current = camera;
    orbitRef.current = {
      target: preset.target.clone(),
      distance: preset.distance,
      azimuth: preset.azimuth,
      polar: preset.polar,
      initialized: true,
    };
    applyCameraSpherical(camera, preset.target, preset.distance, preset.polar, preset.azimuth);

    const rect = container.getBoundingClientRect();
    const initialW = rect.width > 0 ? Math.round(rect.width) : 0;
    const initialH = rect.height > 0 ? Math.round(rect.height) : 0;

    const unregister = resolvedHost.register({
      id: cardId,
      canvas,
      scene: controller.scene,
      camera,
      cssWidth: initialW,
      cssHeight: initialH,
      visible: activeRef.current,
      usesTime: scene.usesTime,
      timePlaying: playingRef.current,
      autoRotate: !scene.usesTime && autoRotateRef.current,
      dragging: false,
      onAutoRotateStep: (deltaRad) => {
        const orbit = orbitRef.current;
        orbit.azimuth += deltaRad;
        applyCameraSpherical(camera, orbit.target, orbit.distance, orbit.polar, orbit.azimuth);
      },
      onAfterRender: (cam, cssW, cssH) => {
        const projected = controller.projectLabels(cam, cssW, cssH);
        syncProjectedLabelsOverlay(labelsRef.current, projected);
      },
      onWebGLFallback: (reason) => {
        setFallbackMessage(reason);
        onWebGLFallbackChangeRef.current?.(true);
      },
    });

    const syncSize = () => {
      const box = container.getBoundingClientRect();
      const nextW = box.width > 0 ? Math.round(box.width) : 0;
      const nextH = box.height > 0 ? Math.round(box.height) : 0;
      resolvedHost.updateCard(cardId, { cssWidth: nextW, cssHeight: nextH }, nextW > 0 && nextH > 0);
    };

    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(syncSize);
      observer.observe(container);
    }

    return () => {
      observer?.disconnect();
      unregister();
      syncProjectedLabelsOverlay(labelsRef.current, []);
      controller.dispose();
      controllerRef.current = null;
      cameraRef.current = null;
    };
  }, [cardId, resolvedHost, scene]);

  // 响应 t / params / step / layer 变化，原地更新 Float32Array 并通知宿主重绘
  useEffect(() => {
    const controller = controllerRef.current;
    if (!controller || controller.isDisposed) return;
    const res = controller.update(runtimeState);
    onRuntimeErrorRef.current?.(res.ok ? undefined : res.error);
    if (res.ok) {
      resolvedHost.markDirty(cardId);
    }
  }, [cardId, resolvedHost, runtimeState]);

  // 响应视口可见性、时间轴播放与静态缓转开关
  useEffect(() => {
    resolvedHost.updateCard(
      cardId,
      {
        visible: active,
        timePlaying: playing,
        autoRotate: !scene.usesTime && autoRotate,
      },
      active,
    );
  }, [active, autoRotate, cardId, playing, resolvedHost, scene.usesTime]);

  useImperativeHandle(
    ref,
    () => ({
      exportPng: async (filename = "clew-viz-3d.png") => {
        const controller = controllerRef.current;
        if (!controller || controller.isDisposed || fallbackMessage) return false;
        return resolvedHost.exportCardPng(cardId, filename, 2, (ctx, cssW, cssH, scale, cam) => {
          drawProjectedLabelsOnCanvas2D(ctx, controller.projectLabels(cam, cssW, cssH), scale);
        });
      },
      resetCamera: () => {
        const controller = controllerRef.current;
        const camera = cameraRef.current;
        if (!controller || !camera) return;
        const preset = controller.getCameraPreset();
        orbitRef.current = {
          target: preset.target.clone(),
          distance: preset.distance,
          azimuth: preset.azimuth,
          polar: preset.polar,
          initialized: true,
        };
        applyCameraSpherical(camera, preset.target, preset.distance, preset.polar, preset.azimuth);
        onCameraMovedChangeRef.current?.(false);
        resolvedHost.markDirty(cardId);
      },
    }),
    [cardId, fallbackMessage, resolvedHost],
  );

  // 仅监听 pointerdown / pointermove 微调方位角与仰角，严禁监听 wheel 劫持页面滚轮
  const handlePointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0 || fallbackMessage) return;
    dragRef.current = {
      pointerId: event.pointerId,
      lastX: event.clientX,
      lastY: event.clientY,
    };
    setDragging(true);
    if (autoRotateRef.current) {
      onAutoRotateChangeRef.current?.(false);
    }
    resolvedHost.updateCard(cardId, { dragging: true, autoRotate: false }, true);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // jsdom or synthetic events
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current;
    const camera = cameraRef.current;
    if (!drag || drag.pointerId !== event.pointerId || !camera) return;
    const dx = event.clientX - drag.lastX;
    const dy = event.clientY - drag.lastY;
    if (dx === 0 && dy === 0) return;
    drag.lastX = event.clientX;
    drag.lastY = event.clientY;

    const orbit = orbitRef.current;
    orbit.azimuth -= dx * INLINE_ROTATE_SENSITIVITY;
    orbit.polar = clampPolar(orbit.polar - dy * INLINE_ROTATE_SENSITIVITY);
    applyCameraSpherical(camera, orbit.target, orbit.distance, orbit.polar, orbit.azimuth);
    onCameraMovedChangeRef.current?.(true);
    resolvedHost.markDirty(cardId);
  };

  const handlePointerEnd = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    resolvedHost.updateCard(cardId, { dragging: false }, false);
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // ignore
    }
  };

  return (
    <div
      ref={containerRef}
      className={`clew-viz-3d clew-viz-3d--inline${dragging ? " is-dragging" : ""}`}
      data-testid="viz-space3d-inline"
    >
      <canvas
        ref={canvasRef}
        className="clew-viz-3d__canvas"
        role="img"
        aria-label={`3D 数学可视化：${scene.title || "三维场景"}`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
      />
      <div ref={labelsRef} className="clew-viz-3d__labels" aria-hidden="true" />
      {!compact && !fallbackMessage ? (
        <span className="clew-viz-3d__hud" aria-hidden="true">拖拽旋转</span>
      ) : null}
      {fallbackMessage ? (
        <div className="clew-viz-3d__fallback" data-testid="viz-space3d-fallback" role="status">
          <span className="clew-viz-3d__fallback-badge">3D · WebGL 降级</span>
          <p className="clew-viz-3d__fallback-title">{scene.title || "三维数学场景"}</p>
          <p className="clew-viz-3d__fallback-meta">{fallbackMessage}</p>
          {onRequestShowSource ? (
            <button type="button" className="clew-viz-pill-btn" onClick={onRequestShowSource}>
              查看源码
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});

/**
 * 大弹窗 3D `<Space3D>` 独立交互视图：
 * - 挂入 `.surface-dark` 大弹窗，创建独立 `Space3DSceneController`（绝不与内联共享几何/材质）与独立 `WebGLRenderer` + `OrbitControls`；
 * - 打开期间暂停背景 `Viz3DHost`，关闭立即彻底 `dispose()` + `forceContextLoss()` 并恢复背景宿主；
 * - 导出 PNG 在同一同步栈先 `renderer.render(scene, camera)` 再 `canvas.toBlob()`。
 */
export const Space3DModalView = forwardRef<Space3DViewHandle, Space3DModalViewProps>(function Space3DModalView(
  {
    scene,
    runtimeState,
    host,
    rendererFactory,
    onRuntimeError,
    onWebGLFallbackChange,
  },
  ref,
) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const labelsRef = useRef<HTMLDivElement>(null);

  const controllerRef = useRef<Space3DSceneController | null>(null);
  const rendererRef = useRef<WebGLRendererLike | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const [fallbackMessage, setFallbackMessage] = useState<string | null>(null);

  const runtimeStateRef = useRef(runtimeState);
  runtimeStateRef.current = runtimeState;

  const onRuntimeErrorRef = useRef(onRuntimeError);
  const onWebGLFallbackChangeRef = useRef(onWebGLFallbackChange);
  onRuntimeErrorRef.current = onRuntimeError;
  onWebGLFallbackChangeRef.current = onWebGLFallbackChange;

  const resolvedHost = host ?? getViz3DHost();

  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;

    // 打开 3D 弹窗期间暂停背景内联宿主，避免双 WebGL 争抢 GPU
    const resumeHost = resolvedHost.suspendForModal();
    const controller = new Space3DSceneController(scene);
    controllerRef.current = controller;
    setFallbackMessage(null);
    onWebGLFallbackChangeRef.current?.(false);

    const initialResult = controller.update(runtimeStateRef.current);
    onRuntimeErrorRef.current?.(initialResult.ok ? undefined : initialResult.error);

    const preset = controller.getCameraPreset();
    const camera = new THREE.PerspectiveCamera(42, 16 / 9, preset.near, preset.far);
    camera.position.copy(preset.position);
    camera.lookAt(preset.target);
    cameraRef.current = camera;

    let renderer: WebGLRendererLike | null = null;
    try {
      renderer = (rendererFactory ?? createDedicatedModalWebGLRenderer)(canvas);
      rendererRef.current = renderer;
    } catch (error) {
      const msg = error instanceof Error && error.message
        ? `当前环境暂不支持 WebGL 3D 渲染（${error.message}）`
        : "当前环境暂不支持 WebGL 3D 渲染";
      setFallbackMessage(msg);
      onWebGLFallbackChangeRef.current?.(true);
      return () => {
        controller.dispose();
        controllerRef.current = null;
        cameraRef.current = null;
        resumeHost();
      };
    }

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = !prefersReducedMotion();
    controls.dampingFactor = 0.08;
    controls.enableRotate = true;
    controls.enableZoom = true;
    controls.enablePan = true;
    controls.target.copy(preset.target);
    controls.minDistance = Math.max(0.2, preset.distance * 0.2);
    controls.maxDistance = Math.max(25, preset.distance * 5);
    controls.update();
    controlsRef.current = controls;

    let cssW = 0;
    let cssH = 0;
    let rafId = 0;
    let cancelIdle: (() => void) | null = null;
    let disposed = false;

    const syncSize = () => {
      if (disposed || !renderer) return;
      const box = container.getBoundingClientRect();
      const nextW = box.width > 0 ? Math.round(box.width) : 0;
      const nextH = box.height > 0 ? Math.round(box.height) : 0;
      if (nextW <= 0 || nextH <= 0) return;
      cssW = nextW;
      cssH = nextH;
      camera.aspect = cssW / cssH;
      camera.updateProjectionMatrix();
      renderer.setSize(cssW, cssH, false);
    };
    syncSize();

    const onContextLost = (event: Event) => {
      event.preventDefault();
      setFallbackMessage("WebGL 渲染上下文已丢失，请关闭后重新打开");
      onWebGLFallbackChangeRef.current?.(true);
    };
    renderer.domElement.addEventListener("webglcontextlost", onContextLost);

    const renderLoop = () => {
      if (disposed || !renderer) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        rafId = 0;
        return;
      }
      if (isRadialTransitionActive()) {
        rafId = 0;
        cancelIdle = onRadialTransitionIdle(() => {
          cancelIdle = null;
          if (!disposed && rafId === 0) {
            rafId = requestAnimationFrame(renderLoop);
          }
        });
        return;
      }
      controls.update();
      if (cssW > 0 && cssH > 0) {
        renderer.render(controller.scene, camera);
        const projected = controller.projectLabels(camera, cssW, cssH);
        syncProjectedLabelsOverlay(labelsRef.current, projected);
      }
      rafId = requestAnimationFrame(renderLoop);
    };

    const onVisibility = () => {
      if (disposed) return;
      if (document.visibilityState === "hidden") {
        if (rafId !== 0) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
      } else if (rafId === 0) {
        rafId = requestAnimationFrame(renderLoop);
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }

    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(syncSize);
      observer.observe(container);
    }

    rafId = requestAnimationFrame(renderLoop);

    return () => {
      disposed = true;
      if (rafId !== 0) cancelAnimationFrame(rafId);
      cancelIdle?.();
      observer?.disconnect();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
      renderer?.domElement.removeEventListener("webglcontextlost", onContextLost);
      syncProjectedLabelsOverlay(labelsRef.current, []);
      controls.dispose();
      controlsRef.current = null;
      controller.dispose();
      controllerRef.current = null;
      cameraRef.current = null;
      try {
        renderer?.dispose();
      } catch {
        // ignore
      }
      try {
        renderer?.forceContextLoss?.();
      } catch {
        // ignore
      }
      rendererRef.current = null;
      resumeHost();
    };
  }, [rendererFactory, resolvedHost, scene]);

  // 响应 t / params / step / layer 变化原地更新弹窗独立场景
  useEffect(() => {
    const controller = controllerRef.current;
    if (!controller || controller.isDisposed) return;
    const res = controller.update(runtimeState);
    onRuntimeErrorRef.current?.(res.ok ? undefined : res.error);
  }, [runtimeState]);

  useImperativeHandle(
    ref,
    () => ({
      exportPng: async (filename = "clew-viz-3d.png") => {
        const controller = controllerRef.current;
        const renderer = rendererRef.current;
        const camera = cameraRef.current;
        if (!controller || controller.isDisposed || !renderer || !camera || fallbackMessage) {
          return false;
        }
        // 在同一同步调用栈中先补画一帧再 toBlob，杜绝 preserveDrawingBuffer:false 出空图
        return exportWebGLCanvasPngSync(renderer, controller.scene, camera, filename);
      },
      resetCamera: () => {
        const controller = controllerRef.current;
        const camera = cameraRef.current;
        const controls = controlsRef.current;
        if (!controller || !camera || !controls) return;
        const preset = controller.getCameraPreset();
        camera.position.copy(preset.position);
        controls.target.copy(preset.target);
        controls.update();
      },
    }),
    [fallbackMessage],
  );

  return (
    <div ref={containerRef} className="clew-viz-3d clew-viz-3d--modal" data-testid="viz-space3d-modal">
      <canvas
        ref={canvasRef}
        className="clew-viz-3d__canvas"
        role="img"
        aria-label={`3D 交互视图：${scene.title || "三维场景"}`}
      />
      <div ref={labelsRef} className="clew-viz-3d__labels" aria-hidden="true" />
      {!fallbackMessage ? (
        <span className="clew-viz-3d__hud clew-viz-3d__hud--modal" aria-hidden="true">
          拖拽旋转 · 滚轮缩放 · 右键平移
        </span>
      ) : null}
      {fallbackMessage ? (
        <div className="clew-viz-3d__fallback" data-testid="viz-space3d-modal-fallback" role="status">
          <span className="clew-viz-3d__fallback-badge">3D · WebGL 降级</span>
          <p className="clew-viz-3d__fallback-title">{scene.title || "三维数学场景"}</p>
          <p className="clew-viz-3d__fallback-meta">{fallbackMessage}</p>
        </div>
      ) : null}
    </div>
  );
});
