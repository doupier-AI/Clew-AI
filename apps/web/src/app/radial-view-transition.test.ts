import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  canRunRadialViewTransition,
  clearRadialEntries,
  computeMaxRadialRadius,
  getElementCenter,
  isPrimaryUnmodifiedClick,
  isRadialTransitionActive,
  onRadialTransitionIdle,
  rememberRadialEntry,
  resolveRadialReturnPath,
  runRadialViewTransition,
  stripOneShotLocationParams,
} from "./radial-view-transition";

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function stubMatchMedia({ reduced = false, narrow = false }: { reduced?: boolean; narrow?: boolean } = {}) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query.includes("prefers-reduced-motion")
      ? reduced
      : query.includes("max-width: 899px")
        ? narrow
        : false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

function stubViewport(width = 1440, height = 900) {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: height, configurable: true });
}

function installViewTransitionStub() {
  const calls: Array<{
    ready: Deferred;
    finished: Deferred;
    skipTransition: ReturnType<typeof vi.fn>;
  }> = [];
  const startViewTransition = vi.fn((cb: () => void) => {
    const ready = deferred();
    const finished = deferred();
    const skipTransition = vi.fn(() => {
      ready.reject(new DOMException("Skipped", "AbortError"));
      finished.resolve();
    });
    cb();
    calls.push({ ready, finished, skipTransition });
    return { ready: ready.promise, finished: finished.promise, skipTransition };
  });
  Object.defineProperty(document, "startViewTransition", {
    value: startViewTransition,
    configurable: true,
    writable: true,
  });

  const animations: Array<{ cancel: ReturnType<typeof vi.fn>; keyframes: unknown; options: unknown }> = [];
  const animate = vi.fn((keyframes: unknown, options: unknown) => {
    const cancel = vi.fn();
    animations.push({ cancel, keyframes, options });
    return { cancel } as unknown as Animation;
  });
  Object.defineProperty(document.documentElement, "animate", {
    value: animate,
    configurable: true,
    writable: true,
  });

  return { startViewTransition, animate, calls, animations };
}

beforeEach(() => {
  stubViewport(1440, 900);
  stubMatchMedia({ reduced: false, narrow: false });
  clearRadialEntries();
});

afterEach(() => {
  Reflect.deleteProperty(document, "startViewTransition");
  Reflect.deleteProperty(document.documentElement, "animate");
  Reflect.deleteProperty(window, "matchMedia");
  delete document.documentElement.dataset.radialTransition;
  delete document.documentElement.dataset.radialTransitionTarget;
  document.documentElement.style.removeProperty("--radial-transition-bg");
  clearRadialEntries();
});

describe("radial-view-transition", () => {
  it("按触发点到视口最远角计算覆盖全屏的最大半径", () => {
    expect(computeMaxRadialRadius(1388, 848, 1440, 900)).toBeCloseTo(Math.hypot(1388, 848), 5);
    expect(computeMaxRadialRadius(32, 876, 1440, 900)).toBeCloseTo(Math.hypot(1408, 876), 5);
  });

  it("正向 expand 写入 CSS 动画变量并在结束后清理全部根属性", async () => {
    const { startViewTransition, calls } = installViewTransitionStub();
    const updateDom = vi.fn();

    const done = runRadialViewTransition({
      originX: 1388,
      originY: 848,
      initialRadiusPx: 32,
      direction: "expand",
      target: "knowledge",
      backdropColor: "#202426",
      updateDom,
    });

    const rMax = Math.hypot(1388, 848);
    expect(startViewTransition).toHaveBeenCalledTimes(1);
    expect(updateDom).toHaveBeenCalledTimes(1);
    expect(document.documentElement.dataset.radialTransition).toBe("expand");
    expect(document.documentElement.dataset.radialTransitionTarget).toBe("knowledge");
    expect(document.documentElement.style.getPropertyValue("--radial-transition-bg")).toBe("#202426");
    expect(document.documentElement.style.getPropertyValue("--radial-origin-x")).toBe("1388px");
    expect(document.documentElement.style.getPropertyValue("--radial-origin-y")).toBe("848px");
    expect(document.documentElement.style.getPropertyValue("--radial-r0")).toBe("32px");
    expect(document.documentElement.style.getPropertyValue("--radial-r-max")).toBe(`${rMax}px`);
    expect(document.documentElement.style.getPropertyValue("--radial-duration")).toBe("460ms");
    expect(document.documentElement.style.getPropertyValue("--radial-easing")).toBe("cubic-bezier(0.16, 1, 0.3, 1)");

    calls[0]!.ready.resolve();
    calls[0]!.finished.resolve();
    await done;

    expect(document.documentElement.dataset.radialTransition).toBeUndefined();
    expect(document.documentElement.dataset.radialTransitionTarget).toBeUndefined();
    expect(document.documentElement.style.getPropertyValue("--radial-transition-bg")).toBe("");
    expect(document.documentElement.style.getPropertyValue("--radial-origin-x")).toBe("");
    expect(document.documentElement.style.getPropertyValue("--radial-r-max")).toBe("");
    expect(document.documentElement.style.getPropertyValue("--radial-duration")).toBe("");
  });

  it("反向 collapse 写入 420ms 时长与起点参数并在结束后清理", async () => {
    const { calls } = installViewTransitionStub();
    const updateDom = vi.fn();

    const done = runRadialViewTransition({
      originX: 32,
      originY: 876,
      initialRadiusPx: 16,
      direction: "collapse",
      target: "map",
      updateDom,
    });

    const rMax = Math.hypot(1408, 876);
    expect(document.documentElement.dataset.radialTransition).toBe("collapse");
    expect(document.documentElement.dataset.radialTransitionTarget).toBe("map");
    expect(document.documentElement.style.getPropertyValue("--radial-origin-x")).toBe("32px");
    expect(document.documentElement.style.getPropertyValue("--radial-origin-y")).toBe("876px");
    expect(document.documentElement.style.getPropertyValue("--radial-r0")).toBe("16px");
    expect(document.documentElement.style.getPropertyValue("--radial-r-max")).toBe(`${rMax}px`);
    expect(document.documentElement.style.getPropertyValue("--radial-duration")).toBe("420ms");

    calls[0]!.ready.resolve();
    calls[0]!.finished.resolve();
    await done;
    expect(document.documentElement.dataset.radialTransition).toBeUndefined();
    expect(document.documentElement.style.getPropertyValue("--radial-duration")).toBe("");
  });

  it("浏览器不支持、减少动态偏好或窄屏 (<900px) 时自动降级直接更新 DOM", async () => {
    const updateNoApi = vi.fn();
    await runRadialViewTransition({ originX: 100, originY: 100, updateDom: updateNoApi });
    expect(updateNoApi).toHaveBeenCalledTimes(1);
    expect(document.documentElement.dataset.radialTransition).toBeUndefined();

    const { startViewTransition } = installViewTransitionStub();

    stubMatchMedia({ reduced: true, narrow: false });
    expect(canRunRadialViewTransition()).toBe(false);
    const updateReduced = vi.fn();
    await runRadialViewTransition({ originX: 100, originY: 100, updateDom: updateReduced });
    expect(updateReduced).toHaveBeenCalledTimes(1);
    expect(startViewTransition).not.toHaveBeenCalled();

    stubMatchMedia({ reduced: false, narrow: true });
    expect(canRunRadialViewTransition()).toBe(false);
    const updateNarrow = vi.fn();
    await runRadialViewTransition({ originX: 100, originY: 100, updateDom: updateNarrow });
    expect(updateNarrow).toHaveBeenCalledTimes(1);
    expect(startViewTransition).not.toHaveBeenCalled();
  });

  it("反方向快速触发时安全取消旧转场，不残留根属性", async () => {
    const { calls } = installViewTransitionStub();
    const first = runRadialViewTransition({
      originX: 1388,
      originY: 848,
      direction: "expand",
      target: "knowledge",
      backdropColor: "#202426",
      updateDom: vi.fn(),
    });
    calls[0]!.ready.resolve();
    await Promise.resolve();

    const second = runRadialViewTransition({
      originX: 1388,
      originY: 848,
      direction: "collapse",
      target: "knowledge",
      updateDom: vi.fn(),
    });

    expect(calls[0]!.skipTransition).toHaveBeenCalledTimes(1);
    expect(document.documentElement.dataset.radialTransition).toBe("collapse");

    calls[1]!.ready.resolve();
    calls[1]!.finished.resolve();
    await Promise.all([first, second]);

    expect(document.documentElement.dataset.radialTransition).toBeUndefined();
    expect(document.documentElement.style.getPropertyValue("--radial-transition-bg")).toBe("");
  });

  it("同 target + 同 direction 活跃窗口内连点防重入，不调用 skipTransition 自杀", async () => {
    const { startViewTransition, calls } = installViewTransitionStub();
    const firstUpdate = vi.fn();
    const secondUpdate = vi.fn();

    const first = runRadialViewTransition({
      originX: 38,
      originY: 862,
      direction: "expand",
      target: "map",
      backdropColor: "#202426",
      updateDom: firstUpdate,
    });
    const second = runRadialViewTransition({
      originX: 38,
      originY: 862,
      direction: "expand",
      target: "map",
      backdropColor: "#202426",
      updateDom: secondUpdate,
    });

    expect(second).toBe(first);
    expect(startViewTransition).toHaveBeenCalledTimes(1);
    expect(firstUpdate).toHaveBeenCalledTimes(1);
    expect(secondUpdate).not.toHaveBeenCalled();
    expect(calls[0]!.skipTransition).not.toHaveBeenCalled();

    calls[0]!.ready.resolve();
    calls[0]!.finished.resolve();
    await first;
    expect(document.documentElement.dataset.radialTransition).toBeUndefined();
  });

  it("解析触发元素中心点、返回路径与主点击判定", () => {
    const el = document.createElement("button");
    el.getBoundingClientRect = () => ({ left: 10, top: 20, width: 64, height: 64, right: 74, bottom: 84, x: 10, y: 20, toJSON: () => ({}) });
    expect(getElementCenter(el)).toEqual({ originX: 42, originY: 52, initialRadiusPx: 32 });

    rememberRadialEntry("knowledge", { origin: { originX: 42, originY: 52 }, returnTo: "/nodes/n1?tab=1" });
    expect(resolveRadialReturnPath("knowledge", { radialReturnTo: "/marks" }, "/knowledge")).toBe("/marks");
    expect(resolveRadialReturnPath("knowledge", null, "/knowledge")).toBe("/nodes/n1?tab=1");
    expect(resolveRadialReturnPath("knowledge", { radialReturnTo: "/knowledge" }, "/knowledge")).toBe("/");

    expect(isPrimaryUnmodifiedClick({ button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false })).toBe(true);
    expect(isPrimaryUnmodifiedClick({ button: 1, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false })).toBe(false);
    expect(isPrimaryUnmodifiedClick({ button: 0, metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false })).toBe(false);
  });

  it("剥离 returnTo 中的一次性定位参数 ?sel / ?sourceMessage 并保留普通参数", () => {
    expect(stripOneShotLocationParams("/nodes/n1?sel=s-1&tab=2#sec")).toBe("/nodes/n1?tab=2#sec");
    expect(stripOneShotLocationParams("/nodes/n1?sourceMessage=m-1&sourceVersion=v-1")).toBe("/nodes/n1");
    expect(stripOneShotLocationParams("/nodes/n1?tab=1")).toBe("/nodes/n1?tab=1");

    rememberRadialEntry("map", {
      origin: { originX: 38, originY: 862 },
      returnTo: "/nodes/n1?sel=sel-9&sourceMessage=m-1&sourceVersion=v-1",
    });
    expect(resolveRadialReturnPath("map", null, "/map")).toBe("/nodes/n1");
    expect(
      resolveRadialReturnPath("map", { radialReturnTo: "/nodes/n2?sel=sel-8&keep=yes" }, "/map"),
    ).toBe("/nodes/n2?keep=yes");
  });

  it("onRadialTransitionIdle 在转场活跃期延后执行回调并在转场清理后自动触发", async () => {
    const { calls } = installViewTransitionStub();
    const immediate = vi.fn();
    expect(isRadialTransitionActive()).toBe(false);
    onRadialTransitionIdle(immediate);
    expect(immediate).toHaveBeenCalledTimes(1);

    const deferredWork = vi.fn();
    let activeDuringDomUpdate = false;
    const promise = runRadialViewTransition({
      originX: 38,
      originY: 862,
      direction: "expand",
      updateDom: () => {
        activeDuringDomUpdate = isRadialTransitionActive();
      },
    });
    expect(activeDuringDomUpdate).toBe(true);
    expect(isRadialTransitionActive()).toBe(true);
    onRadialTransitionIdle(deferredWork);
    expect(deferredWork).not.toHaveBeenCalled();

    calls[0]!.ready.resolve();
    calls[0]!.finished.resolve();
    await promise;
    expect(isRadialTransitionActive()).toBe(false);
    expect(deferredWork).toHaveBeenCalledTimes(1);
  });

  it("转场期间正确挂载 data-radial-transition-target、触发 onReady，且快速重入时不提前引爆 idle 监听", async () => {
    const { calls } = installViewTransitionStub();
    const idleSpy = vi.fn();
    const onReadyFirst = vi.fn();
    const onReadySecond = vi.fn();

    const first = runRadialViewTransition({
      originX: 1388,
      originY: 848,
      direction: "collapse",
      target: "knowledge",
      backdropColor: "#202426",
      onReady: onReadyFirst,
      updateDom: vi.fn(),
    });
    expect(document.documentElement.dataset.radialTransitionTarget).toBe("knowledge");
    onRadialTransitionIdle(idleSpy);

    const second = runRadialViewTransition({
      originX: 1388,
      originY: 848,
      direction: "expand",
      target: "knowledge",
      backdropColor: "#202426",
      onReady: onReadySecond,
      updateDom: vi.fn(),
    });

    // 取消旧转场时新转场已置 pending，不得提前引爆 idle 监听
    expect(idleSpy).not.toHaveBeenCalled();
    expect(isRadialTransitionActive()).toBe(true);
    expect(document.documentElement.dataset.radialTransitionTarget).toBe("knowledge");

    calls[1]!.ready.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(onReadyFirst).not.toHaveBeenCalled();
    expect(onReadySecond).toHaveBeenCalledTimes(1);

    calls[1]!.finished.resolve();
    await Promise.all([first, second]);
    expect(idleSpy).toHaveBeenCalledTimes(1);
    expect(document.documentElement.dataset.radialTransitionTarget).toBeUndefined();
  });
});
