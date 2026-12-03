import { fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseVizDsl } from "./dsl-parser";
import {
  exportWebGLCanvasPngSync,
  Viz3DHost,
  VIZ3D_IDLE_RELEASE_MS,
  type WebGLRendererLike,
} from "./space3d-host";
import { Space3DInlineView, Space3DModalView } from "./Space3DView";
import type { VizSpace3DScene } from "./types";

interface MockRendererRecord {
  readonly renderer: WebGLRendererLike;
  readonly setSize: ReturnType<typeof vi.fn>;
  readonly setViewport: ReturnType<typeof vi.fn>;
  readonly setScissor: ReturnType<typeof vi.fn>;
  readonly setScissorTest: ReturnType<typeof vi.fn>;
  readonly render: ReturnType<typeof vi.fn>;
  readonly dispose: ReturnType<typeof vi.fn>;
  readonly forceContextLoss: ReturnType<typeof vi.fn>;
}

function createMockWebGLRenderer(existingCanvas?: HTMLCanvasElement): MockRendererRecord {
  const domElement = existingCanvas ?? document.createElement("canvas");
  const setSize = vi.fn((w: number, h: number) => {
    domElement.width = w;
    domElement.height = h;
  });
  const setViewport = vi.fn();
  const setScissor = vi.fn();
  const setScissorTest = vi.fn();
  const renderFn = vi.fn();
  const dispose = vi.fn();
  const forceContextLoss = vi.fn();
  const renderer: WebGLRendererLike = {
    domElement,
    setPixelRatio: vi.fn(),
    setSize,
    setViewport,
    setScissor,
    setScissorTest,
    render: renderFn,
    dispose,
    forceContextLoss,
  };
  return { renderer, setSize, setViewport, setScissor, setScissorTest, render: renderFn, dispose, forceContextLoss };
}

function createMock2DCardCanvas(): { canvas: HTMLCanvasElement; drawImage: ReturnType<typeof vi.fn> } {
  const canvas = document.createElement("canvas");
  const drawImage = vi.fn();
  const mockCtx = {
    drawImage,
    save: vi.fn(),
    restore: vi.fn(),
    scale: vi.fn(),
    strokeText: vi.fn(),
    fillText: vi.fn(),
  } as unknown as CanvasRenderingContext2D;
  vi.spyOn(canvas, "getContext").mockReturnValue(mockCtx);
  return { canvas, drawImage };
}

function parseSample3D(dsl?: string): VizSpace3DScene {
  const source = dsl ?? `
    <Space3D title="黑洞 Flamm 抛物面" xDomain={[-6, 6]} yDomain={[-6, 6]} zDomain={[0, 6]}>
      <Surface x="u*cos(v)" y="u*sin(v)" z="2*sqrt(2*(u-2))" uDomain={[2, 6]} vDomain={[0, 2*pi]} color="1" />
    </Space3D>
  `;
  const parsed = parseVizDsl(source);
  if (!parsed.ok || parsed.scene.kind !== "space3d") {
    throw new Error("expected valid space3d");
  }
  return parsed.scene;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Viz3DHost 全局单离屏 WebGL 调度、高水位 Blit、守卫与释放重建 (space3d-host)", () => {
  it("多张 3D 卡片共享唯一离屏 WebGLRenderer，采用高水位缓冲与 Y 轴翻转偏移 drawImage Blit", () => {
    const created: MockRendererRecord[] = [];
    const host = new Viz3DHost({
      rendererFactory: () => {
        const rec = createMockWebGLRenderer();
        created.push(rec);
        return rec.renderer;
      },
      getDevicePixelRatio: () => 1,
      prefersReducedMotion: () => true,
      isTransitionActive: () => false,
    });

    const cardA = createMock2DCardCanvas();
    const cardB = createMock2DCardCanvas();
    const camA = new THREE.PerspectiveCamera(42, 1, 0.1, 100);
    const camB = new THREE.PerspectiveCamera(42, 1, 0.1, 100);

    const unregA = host.register({
      id: "card-a",
      canvas: cardA.canvas,
      scene: new THREE.Scene(),
      camera: camA,
      cssWidth: 600,
      cssHeight: 300,
      visible: true,
      usesTime: false,
      timePlaying: false,
      autoRotate: false,
      dragging: false,
    });
    const unregB = host.register({
      id: "card-b",
      canvas: cardB.canvas,
      scene: new THREE.Scene(),
      camera: camB,
      cssWidth: 800,
      cssHeight: 500,
      visible: true,
      usesTime: false,
      timePlaying: false,
      autoRotate: false,
      dragging: false,
    });

    host.tick(100);

    // 全局仅创建 1 个离屏 WebGLRenderer
    expect(created).toHaveLength(1);
    const rec = created[0]!;
    expect(host.getDiagnostics().rendererCreations).toBe(1);
    expect(host.getDiagnostics().bufferWidth).toBe(800);
    expect(host.getDiagnostics().bufferHeight).toBe(500);
    // 先为 A 设 (600,300)，再因 B 增长到高水位 (800,500)
    expect(rec.setSize).toHaveBeenCalledTimes(2);
    expect(rec.setSize).toHaveBeenNthCalledWith(1, 600, 300, false);
    expect(rec.setSize).toHaveBeenNthCalledWith(2, 800, 500, false);

    // 再次仅重绘较小卡片 A：严禁再调 setSize()，且 drawImage 源 Y 偏移为 glH - cardH = 500 - 300 = 200
    cardA.drawImage.mockClear();
    rec.setViewport.mockClear();
    rec.setScissor.mockClear();
    host.markDirty("card-a");
    host.tick(120);

    expect(rec.setSize).toHaveBeenCalledTimes(2);
    expect(rec.setViewport).toHaveBeenCalledWith(0, 0, 600, 300);
    expect(rec.setScissor).toHaveBeenCalledWith(0, 0, 600, 300);
    expect(cardA.drawImage).toHaveBeenCalledWith(rec.renderer.domElement, 0, 200, 600, 300, 0, 0, 600, 300);

    unregA();
    unregB();
    host.disposeAll();
  });

  it("严格跳过 0×0 隐藏容器（防 aspect=NaN），支持 30 FPS 静态缓转节流、60 FPS 拖拽、转场停帧与弹窗暂停", () => {
    let transitionActive = false;
    let resumeTransitionCb: (() => void) | undefined;
    const rec = createMockWebGLRenderer();
    const host = new Viz3DHost({
      rendererFactory: () => rec.renderer,
      getDevicePixelRatio: () => 1,
      prefersReducedMotion: () => false,
      isTransitionActive: () => transitionActive,
      onTransitionIdle: (cb) => {
        resumeTransitionCb = cb;
        return () => {
          resumeTransitionCb = undefined;
        };
      },
    });

    // 0x0 卡片（.is-pane-hidden）必须跳过，且 camera.aspect 绝不变 NaN
    const hiddenCard = createMock2DCardCanvas();
    const hiddenCam = new THREE.PerspectiveCamera(42, 1.5, 0.1, 100);
    host.register({
      id: "hidden-card",
      canvas: hiddenCard.canvas,
      scene: new THREE.Scene(),
      camera: hiddenCam,
      cssWidth: 0,
      cssHeight: 0,
      visible: true,
      usesTime: false,
      timePlaying: false,
      autoRotate: true,
      dragging: false,
    });
    host.tick(10);
    expect(rec.render).not.toHaveBeenCalled();
    expect(Number.isFinite(hiddenCam.aspect)).toBe(true);
    expect(hiddenCam.aspect).toBe(1.5);

    // 注册静态缓转卡片：验证 30 FPS（>= 33.3ms）节流与 0.15 rad/s 步进
    const rotCard = createMock2DCardCanvas();
    const onAutoRotateStep = vi.fn();
    host.register({
      id: "rot-card",
      canvas: rotCard.canvas,
      scene: new THREE.Scene(),
      camera: new THREE.PerspectiveCamera(42, 1, 0.1, 100),
      cssWidth: 400,
      cssHeight: 300,
      visible: true,
      usesTime: false,
      timePlaying: false,
      autoRotate: true,
      dragging: false,
      onAutoRotateStep,
    });

    host.tick(100);
    expect(rec.render).toHaveBeenCalledTimes(1);
    // 16ms 后（60 FPS 间隔）应被 30 FPS 节流跳过
    host.tick(116);
    expect(rec.render).toHaveBeenCalledTimes(1);
    // 40ms 后（>= 33.3ms）触发一次步进：0.15 * 0.04 = 0.006 rad
    host.tick(140);
    expect(rec.render).toHaveBeenCalledTimes(2);
    expect(onAutoRotateStep).toHaveBeenCalledTimes(1);
    expect(onAutoRotateStep.mock.calls[0]![0]).toBeCloseTo(0.15 * 0.04, 5);

    // 圆形视图转场（切入脑云 /knowledge）期间暂停渲染，转场结束注册恢复回调
    transitionActive = true;
    host.tick(200);
    expect(rec.render).toHaveBeenCalledTimes(2);
    expect(resumeTransitionCb).toBeDefined();
    transitionActive = false;

    // 打开 3D 弹窗期间暂停背景宿主，关闭后恢复
    const resumeModal = host.suspendForModal();
    host.markDirty("rot-card");
    host.tick(260);
    expect(rec.render).toHaveBeenCalledTimes(2);
    resumeModal();
    host.tick(300);
    expect(rec.render).toHaveBeenCalledTimes(3);

    host.disposeAll();
  });

  it("jsdom / 无 WebGL 捕获异常优雅降级，不抛出同步异常", () => {
    const onFallback = vi.fn();
    // 默认工厂在 jsdom 环境下安全捕获并降级
    const host = new Viz3DHost({
      getDevicePixelRatio: () => 1,
      isTransitionActive: () => false,
    });
    const card = createMock2DCardCanvas();
    host.register({
      id: "jsdom-card",
      canvas: card.canvas,
      scene: new THREE.Scene(),
      camera: new THREE.PerspectiveCamera(42, 1, 0.1, 100),
      cssWidth: 480,
      cssHeight: 320,
      visible: true,
      usesTime: false,
      timePlaying: false,
      autoRotate: false,
      dragging: false,
      onWebGLFallback: onFallback,
    });

    expect(() => host.tick(10)).not.toThrow();
    expect(host.getDiagnostics().webglUnavailable).toBe(true);
    expect(onFallback).toHaveBeenCalledTimes(1);
    host.disposeAll();
  });

  it("全部卡片卸载空闲 15s 后 dispose + forceContextLoss 并置空，新卡片按需重建渲染器；支持 webglcontextlost 自动重建", () => {
    vi.useFakeTimers();
    const created: MockRendererRecord[] = [];
    const host = new Viz3DHost({
      rendererFactory: () => {
        const rec = createMockWebGLRenderer();
        created.push(rec);
        return rec.renderer;
      },
      idleReleaseMs: VIZ3D_IDLE_RELEASE_MS,
      getDevicePixelRatio: () => 1,
      prefersReducedMotion: () => true,
      isTransitionActive: () => false,
    });

    const card1 = createMock2DCardCanvas();
    const unreg1 = host.register({
      id: "c1",
      canvas: card1.canvas,
      scene: new THREE.Scene(),
      camera: new THREE.PerspectiveCamera(42, 1, 0.1, 100),
      cssWidth: 400,
      cssHeight: 300,
      visible: true,
      usesTime: false,
      timePlaying: false,
      autoRotate: false,
      dragging: false,
    });
    host.tick(10);
    expect(created).toHaveLength(1);
    expect(host.getDiagnostics().hasRenderer).toBe(true);

    // 触发 webglcontextlost：阻止默认行为、释放旧引用并在下帧重建第 2 个实例
    const lostEvent = new Event("webglcontextlost", { cancelable: true });
    created[0]!.renderer.domElement.dispatchEvent(lostEvent);
    expect(lostEvent.defaultPrevented).toBe(true);
    expect(host.getDiagnostics().hasRenderer).toBe(false);
    expect(host.getDiagnostics().contextLossCount).toBe(1);

    host.tick(30);
    expect(created).toHaveLength(2);
    expect(host.getDiagnostics().hasRenderer).toBe(true);

    // 全部卸载，14.9s 时仍保留，满 15s 后 dispose + forceContextLoss + 置空
    unreg1();
    vi.advanceTimersByTime(VIZ3D_IDLE_RELEASE_MS - 100);
    expect(host.getDiagnostics().hasRenderer).toBe(true);
    vi.advanceTimersByTime(100);
    expect(host.getDiagnostics().hasRenderer).toBe(false);
    expect(created[1]!.dispose).toHaveBeenCalledTimes(1);
    expect(created[1]!.forceContextLoss).toHaveBeenCalledTimes(1);

    // 再次注册新卡片：绝不假定 forceContextLoss 自动恢复，而是按需重建第 3 个渲染器
    const card2 = createMock2DCardCanvas();
    host.register({
      id: "c2",
      canvas: card2.canvas,
      scene: new THREE.Scene(),
      camera: new THREE.PerspectiveCamera(42, 1, 0.1, 100),
      cssWidth: 400,
      cssHeight: 300,
      visible: true,
      usesTime: false,
      timePlaying: false,
      autoRotate: false,
      dragging: false,
    });
    host.tick(50);
    expect(created).toHaveLength(3);
    expect(host.getDiagnostics().hasRenderer).toBe(true);
    host.disposeAll();
  });

  it("弹窗同步补画 PNG 导出确保同一同步栈先 renderer.render() 再 canvas.toBlob()，内联支持 2× 补画导出", async () => {
    const callOrder: string[] = [];
    const modalCanvas = document.createElement("canvas");
    modalCanvas.toBlob = ((cb: BlobCallback) => {
      callOrder.push("toBlob");
      cb(new Blob(["png"], { type: "image/png" }));
    }) as HTMLCanvasElement["toBlob"];

    const modalRenderer = createMockWebGLRenderer(modalCanvas);
    modalRenderer.render.mockImplementation(() => {
      callOrder.push("render");
    });

    const origCreate = document.createElement.bind(document);
    const createdLinks: HTMLAnchorElement[] = [];
    const createdCanvases: HTMLCanvasElement[] = [];
    vi.spyOn(document, "createElement").mockImplementation(((tag: string, opts?: ElementCreationOptions) => {
      const el = origCreate(tag, opts);
      if (tag.toLowerCase() === "a") {
        vi.spyOn(el as HTMLAnchorElement, "click").mockImplementation(() => {});
        createdLinks.push(el as HTMLAnchorElement);
      }
      if (tag.toLowerCase() === "canvas") {
        const c = el as HTMLCanvasElement;
        createdCanvases.push(c);
        vi.spyOn(c, "getContext").mockReturnValue({
          drawImage: vi.fn(),
          save: vi.fn(),
          restore: vi.fn(),
          scale: vi.fn(),
          strokeText: vi.fn(),
          fillText: vi.fn(),
        } as unknown as CanvasRenderingContext2D);
        c.toBlob = ((cb: BlobCallback) => cb(new Blob(["png2x"], { type: "image/png" }))) as HTMLCanvasElement["toBlob"];
      }
      return el;
    }) as typeof document.createElement);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:viz3d-png-mock");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    // 1. 弹窗同步补画导出顺序断言
    const okModal = await exportWebGLCanvasPngSync(
      modalRenderer.renderer,
      new THREE.Scene(),
      new THREE.PerspectiveCamera(),
      "modal-3d.png",
    );
    expect(okModal).toBe(true);
    expect(callOrder).toEqual(["render", "toBlob"]);
    expect(createdLinks.at(-1)?.download).toBe("modal-3d.png");

    // 2. 内联 2× 分辨率补画导出断言
    const inlineRec = createMockWebGLRenderer();
    const host = new Viz3DHost({
      rendererFactory: () => inlineRec.renderer,
      getDevicePixelRatio: () => 1,
      prefersReducedMotion: () => true,
      isTransitionActive: () => false,
    });
    const card = createMock2DCardCanvas();
    host.register({
      id: "export-card",
      canvas: card.canvas,
      scene: new THREE.Scene(),
      camera: new THREE.PerspectiveCamera(42, 16 / 9, 0.1, 100),
      cssWidth: 640,
      cssHeight: 360,
      visible: true,
      usesTime: false,
      timePlaying: false,
      autoRotate: false,
      dragging: false,
    });

    const okInline = await host.exportCardPng("export-card", "inline-3d.png", 2);
    expect(okInline).toBe(true);
    expect(createdCanvases.at(-1)?.width).toBe(1280);
    expect(createdCanvases.at(-1)?.height).toBe(720);
    expect(createdLinks.at(-1)?.download).toBe("inline-3d.png");
    host.disposeAll();
  });

  it("内联 Space3DInlineView 绝不拦截 wheel 事件且拖拽接管停止缓转；Space3DModalView 关闭即 dispose+forceContextLoss 并恢复背景宿主", () => {
    const hostRec = createMockWebGLRenderer();
    const host = new Viz3DHost({
      rendererFactory: () => hostRec.renderer,
      getDevicePixelRatio: () => 1,
      prefersReducedMotion: () => true,
      isTransitionActive: () => false,
    });
    const sceneDef = parseSample3D();
    const state = { time: 0, params: {}, activeStep: 0, hiddenLayers: new Set<string>() };
    const onAutoRotateChange = vi.fn();

    const { unmount: unmountInline } = render(
      createElement(Space3DInlineView, {
        scene: sceneDef,
        runtimeState: state,
        active: true,
        playing: false,
        autoRotate: true,
        host,
        onAutoRotateChange,
      }),
    );

    const inlineCanvas = screen.getByRole("img", { name: "3D 数学可视化：黑洞 Flamm 抛物面" });
    // 滚轮事件绝不被内联 3D 拦截（defaultPrevented 必须为 false）
    const wheelEvent = new WheelEvent("wheel", { deltaY: 120, cancelable: true, bubbles: true });
    inlineCanvas.dispatchEvent(wheelEvent);
    expect(wheelEvent.defaultPrevented).toBe(false);

    // 左键拖拽接管并停止自动旋转
    fireEvent.pointerDown(inlineCanvas, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(inlineCanvas, { pointerId: 1, clientX: 140, clientY: 120 });
    fireEvent.pointerUp(inlineCanvas, { pointerId: 1 });
    expect(onAutoRotateChange).toHaveBeenCalledWith(false);

    // 挂载独立弹窗视图：暂停背景宿主；卸载后彻底 dispose + forceContextLoss 并恢复宿主
    let modalRec: MockRendererRecord | undefined;
    const { unmount: unmountModal } = render(
      createElement(Space3DModalView, {
        scene: sceneDef,
        runtimeState: state,
        host,
        rendererFactory: (canvas) => {
          modalRec = createMockWebGLRenderer(canvas);
          return modalRec.renderer;
        },
      }),
    );
    expect(host.getDiagnostics().modalSuspendCount).toBe(1);
    expect(modalRec).toBeDefined();

    unmountModal();
    expect(modalRec!.dispose).toHaveBeenCalledTimes(1);
    expect(modalRec!.forceContextLoss).toHaveBeenCalledTimes(1);
    expect(host.getDiagnostics().modalSuspendCount).toBe(0);

    unmountInline();
    host.disposeAll();
  });

  it("在连续 3 次 context loss 降级后，重进页面重新挂载卡片或手动调用 retryRecovery 可恢复渲染", () => {
    const renderers: MockRendererRecord[] = [];
    const queuedFrames: FrameRequestCallback[] = [];
    const rafMock = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      queuedFrames.push(cb);
      return queuedFrames.length;
    });
    const cancelMock = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    let shouldLoseDuringRender = true;

    try {
      const host = new Viz3DHost({
        rendererFactory: () => {
          const rec = createMockWebGLRenderer();
          rec.render.mockImplementation(() => {
            if (shouldLoseDuringRender) {
              rec.renderer.domElement.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
            }
          });
          renderers.push(rec);
          return rec.renderer;
        },
        getDevicePixelRatio: () => 1,
        prefersReducedMotion: () => true,
        isTransitionActive: () => false,
      });

      const onFallback = vi.fn();
      const card1 = createMock2DCardCanvas();
      const unregister1 = host.register({
        id: "card-1",
        canvas: card1.canvas,
        scene: new THREE.Scene(),
        camera: new THREE.PerspectiveCamera(42, 16 / 9, 0.1, 100),
        cssWidth: 400,
        cssHeight: 240,
        visible: true,
        usesTime: false,
        timePlaying: false,
        autoRotate: false,
        dragging: false,
        onWebGLFallback: onFallback,
      });

      // 连续触发 3 帧在 render 期丢失上下文，触发自动恢复耗尽降级
      for (let i = 0; i < 3; i++) {
        queuedFrames.shift()?.(i * 16 + 16);
      }
      expect(host.getDiagnostics().webglUnavailable).toBe(true);
      expect(onFallback).toHaveBeenCalledTimes(1);

      // 手动重试恢复渲染
      shouldLoseDuringRender = false;
      expect(host.retryRecovery()).toBe(true);
      expect(host.getDiagnostics().webglUnavailable).toBe(false);
      queuedFrames.shift()?.(100);
      expect(renderers).toHaveLength(4);

      // 再次连续丢失 3 次后耗尽，卸载旧卡片再以空卡片状态重进页面（remount）也能解除锁死
      shouldLoseDuringRender = true;
      host.markDirty("card-1");
      for (let i = 0; i < 3; i++) {
        queuedFrames.shift()?.(200 + i * 16);
      }
      expect(host.getDiagnostics().webglUnavailable).toBe(true);
      unregister1();

      shouldLoseDuringRender = false;
      const card2 = createMock2DCardCanvas();
      host.register({
        id: "card-2",
        canvas: card2.canvas,
        scene: new THREE.Scene(),
        camera: new THREE.PerspectiveCamera(42, 16 / 9, 0.1, 100),
        cssWidth: 400,
        cssHeight: 240,
        visible: true,
        usesTime: false,
        timePlaying: false,
        autoRotate: false,
        dragging: false,
      });
      expect(host.getDiagnostics().webglUnavailable).toBe(false);
      queuedFrames.shift()?.(300);
      expect(renderers).toHaveLength(7);

      host.disposeAll();
    } finally {
      rafMock.mockRestore();
      cancelMock.mockRestore();
    }
  });
});
