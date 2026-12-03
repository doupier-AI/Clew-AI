import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scrollElementInContainer, scrollSelectionMarkIntoView } from "./selection-scroll";

function mockRect(top: number, height: number, left = 0, width = 100): DOMRect {
  return {
    top,
    bottom: top + height,
    left,
    right: left + width,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  private readonly callback: ResizeObserverCallback;
  disconnected = false;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    FakeResizeObserver.instances.push(this);
  }

  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn(() => {
    this.disconnected = true;
  });

  trigger(): void {
    if (!this.disconnected) this.callback([], this as unknown as ResizeObserver);
  }
}

describe("scrollElementInContainer & scrollSelectionMarkIntoView", () => {
  const originalResizeObserver = globalThis.ResizeObserver;
  const originalRaf = window.requestAnimationFrame;
  const originalCancelRaf = window.cancelAnimationFrame;

  beforeEach(() => {
    vi.useFakeTimers();
    FakeResizeObserver.instances = [];
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
    window.requestAnimationFrame = ((cb: FrameRequestCallback) =>
      window.setTimeout(() => cb(performance.now()), 16)) as unknown as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = ((id: number) => window.clearTimeout(id)) as unknown as typeof window.cancelAnimationFrame;
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.ResizeObserver = originalResizeObserver;
    window.requestAnimationFrame = originalRaf;
    window.cancelAnimationFrame = originalCancelRaf;
    document.body.innerHTML = "";
  });

  function setupReadingDom(options: {
    viewportHeight?: number;
    contentHeight: number;
    markDocumentTop: number;
    markHeight?: number;
    initialScrollTop?: number;
  }) {
    const viewportHeight = options.viewportHeight ?? 800;
    const markHeight = options.markHeight ?? 20;
    let contentHeight = options.contentHeight;
    let markDocumentTop = options.markDocumentTop;

    const container = document.createElement("div");
    const article = document.createElement("article");
    const mark = document.createElement("mark");
    mark.setAttribute("data-selection-mark", "");
    article.appendChild(mark);
    container.appendChild(article);
    document.body.appendChild(container);

    container.scrollTop = options.initialScrollTop ?? 0;
    const scrollToSpy = vi.fn((arg?: ScrollToOptions | number, y?: number) => {
      if (typeof arg === "number") {
        container.scrollTop = y ?? 0;
      } else if (arg && typeof arg.top === "number") {
        container.scrollTop = arg.top;
      }
    });
    container.scrollTo = scrollToSpy as unknown as typeof container.scrollTo;

    Object.defineProperty(container, "clientHeight", { configurable: true, get: () => viewportHeight });
    Object.defineProperty(container, "scrollHeight", { configurable: true, get: () => contentHeight });
    container.getBoundingClientRect = () => mockRect(0, viewportHeight, 0, 820);
    article.getBoundingClientRect = () => mockRect(-container.scrollTop, contentHeight, 0, 820);
    mark.getBoundingClientRect = () => mockRect(markDocumentTop - container.scrollTop, markHeight, 40, 60);

    return {
      container,
      article,
      mark,
      scrollToSpy,
      addLazyImage(imgOptions: {
        documentTop: number;
        height?: number;
        complete: boolean;
        naturalWidth?: number;
        widthAttr?: number;
        heightAttr?: number;
      }) {
        const img = document.createElement("img");
        img.setAttribute("loading", "lazy");
        if (imgOptions.widthAttr !== undefined) img.setAttribute("width", String(imgOptions.widthAttr));
        if (imgOptions.heightAttr !== undefined) img.setAttribute("height", String(imgOptions.heightAttr));
        Object.defineProperty(img, "complete", { configurable: true, get: () => imgOptions.complete });
        Object.defineProperty(img, "naturalWidth", {
          configurable: true,
          get: () => imgOptions.naturalWidth ?? (imgOptions.complete ? 400 : 0),
        });
        const h = imgOptions.height ?? 0;
        img.getBoundingClientRect = () => mockRect(imgOptions.documentTop - container.scrollTop, h, 0, 400);
        article.appendChild(img);
        return img;
      },
      shiftAboveMark(deltaPx: number) {
        contentHeight += deltaPx;
        markDocumentTop += deltaPx;
      },
      shiftBelowMark(deltaPx: number) {
        contentHeight += deltaPx;
      },
      getMarkViewportTop() {
        return markDocumentTop - container.scrollTop;
      },
    };
  }

  it("无未测量懒图时跨越 >1.5 屏依然平滑滚动，且上方布局增高时平滑跟进回正", () => {
    const dom = setupReadingDom({
      viewportHeight: 600,
      contentHeight: 6000,
      markDocumentTop: 400,
      initialScrollTop: 3200,
    });
    // Measured lazy image (has explicit width/height attributes from S1) must NOT degrade to instant snap.
    dom.addLazyImage({
      documentTop: 1800,
      height: 300,
      complete: false,
      widthAttr: 800,
      heightAttr: 600,
    });

    const cleanup = scrollSelectionMarkIntoView({
      container: dom.container,
      contentRoot: dom.article,
      mark: dom.mark,
      reducedMotion: false,
    });

    // Target = 400 - (600 - 20) / 2 = 110; distance = 3090px (> 1.5 * 600), stays smooth!
    expect(dom.scrollToSpy).toHaveBeenCalledTimes(1);
    expect(dom.scrollToSpy).toHaveBeenCalledWith({ top: 110, behavior: "smooth" });

    // Layout shift above target during smooth scroll smoothly updates targetTop.
    dom.shiftAboveMark(40);
    FakeResizeObserver.instances[0]!.trigger();
    vi.advanceTimersByTime(20);
    expect(dom.scrollToSpy).toHaveBeenCalledTimes(2);
    expect(dom.scrollToSpy).toHaveBeenLastCalledWith({ top: 150, behavior: "smooth" });
    cleanup();
  });

  it("路径中存在缺少 width/height 的未完成懒图且跨 >1.5 屏时退化瞬移，并在撑开后自动回正", () => {
    const dom = setupReadingDom({
      viewportHeight: 800,
      contentHeight: 26000,
      markDocumentTop: 21000,
      initialScrollTop: 0,
    });
    dom.addLazyImage({
      documentTop: 9000,
      height: 0,
      complete: false,
    });

    const cleanup = scrollSelectionMarkIntoView({
      container: dom.container,
      contentRoot: dom.article,
      mark: dom.mark,
      reducedMotion: false,
    });

    expect(dom.scrollToSpy).not.toHaveBeenCalled();
    // Desired viewport top = (800 - 20) / 2 = 390 => scrollTop = 21000 - 390 = 20610
    expect(dom.container.scrollTop).toBe(20610);
    expect(dom.getMarkViewportTop()).toBe(390);

    // Simulate lazy images above the mark finishing decode (+5328px layout shift).
    dom.shiftAboveMark(5328);
    expect(dom.getMarkViewportTop()).toBe(5718);
    FakeResizeObserver.instances[0]!.trigger();
    vi.advanceTimersByTime(20);

    expect(dom.container.scrollTop).toBe(20610 + 5328);
    expect(dom.getMarkViewportTop()).toBe(390);
    cleanup();
  });

  it("路径区间外的未测量懒图与坏图（complete: true, naturalWidth: 0）都不会触发瞬移退化", () => {
    const dom = setupReadingDom({
      viewportHeight: 800,
      contentHeight: 30000,
      markDocumentTop: 3000,
      initialScrollTop: 0,
    });
    // Broken/404 image inside corridor: complete === true && naturalWidth === 0 -> MUST NOT snap!
    dom.addLazyImage({
      documentTop: 1500,
      height: 0,
      complete: true,
      naturalWidth: 0,
    });
    // Unmeasured incomplete lazy image far outside corridor (targetTop = 2610, bandBottom = 4210).
    dom.addLazyImage({
      documentTop: 15000,
      height: 0,
      complete: false,
    });

    const cleanup = scrollSelectionMarkIntoView({
      container: dom.container,
      contentRoot: dom.article,
      mark: dom.mark,
      reducedMotion: false,
    });

    expect(dom.scrollToSpy).toHaveBeenCalledTimes(1);
    expect(dom.scrollToSpy).toHaveBeenCalledWith({ top: 2610, behavior: "smooth" });
    cleanup();
  });

  it("align='start' 遵守 scroll-margin-top，且高目标（height > 0.8 * clientHeight）自动降级为顶部对齐", () => {
    const dom = setupReadingDom({
      viewportHeight: 800,
      contentHeight: 8000,
      markDocumentTop: 2000,
      markHeight: 100,
      initialScrollTop: 0,
    });
    dom.mark.style.scrollMarginTop = "16px";

    const stopStart = scrollElementInContainer({
      container: dom.container,
      contentRoot: dom.article,
      target: dom.mark,
      reducedMotion: false,
      align: "start",
    });
    // targetTop = 2000 - 16 = 1984
    expect(dom.scrollToSpy).toHaveBeenCalledWith({ top: 1984, behavior: "smooth" });
    stopStart();

    // Tall target (1500px > 0.8 * 800 = 640px) with align="center" auto-degrades to "start"
    const tallTarget = document.createElement("article");
    tallTarget.style.scrollMarginTop = "24px";
    dom.article.appendChild(tallTarget);
    dom.container.scrollTop = 0;
    tallTarget.getBoundingClientRect = () => mockRect(3000 - dom.container.scrollTop, 1500, 0, 780);

    const stopTall = scrollElementInContainer({
      container: dom.container,
      contentRoot: dom.article,
      target: tallTarget,
      reducedMotion: false,
      align: "center",
    });
    // Must top-align at 3000 - 24 = 2976 rather than centering negatively.
    expect(dom.scrollToSpy).toHaveBeenLastCalledWith({ top: 2976, behavior: "smooth" });
    stopTall();
  });

  it("lastTargetTop 去重：无关资源加载或目标下方高度变化未改变目标位置时不重复调用 scrollTo", () => {
    const dom = setupReadingDom({
      viewportHeight: 800,
      contentHeight: 5000,
      markDocumentTop: 1000,
      initialScrollTop: 200,
    });

    const cleanup = scrollSelectionMarkIntoView({
      container: dom.container,
      contentRoot: dom.article,
      mark: dom.mark,
      reducedMotion: false,
    });

    expect(dom.scrollToSpy).toHaveBeenCalledTimes(1);
    expect(dom.scrollToSpy).toHaveBeenCalledWith({ top: 610, behavior: "smooth" });

    // Simulate mid-animation scrollTop while unrelated content below the mark loads and expands height.
    dom.container.scrollTop = 320;
    dom.shiftBelowMark(500);
    FakeResizeObserver.instances[0]!.trigger();
    dom.article.dispatchEvent(new Event("load"));
    vi.advanceTimersByTime(20);

    // targetTop is still 610 (|610 - 610| <= 2), so smooth animation is NOT interrupted!
    expect(dom.scrollToSpy).toHaveBeenCalledTimes(1);
    expect(dom.container.scrollTop).toBe(320);
    cleanup();
  });

  it("同容器二次调用自动取消前一次稳定器，旧 cleanup 不会误取消新稳定器", () => {
    const dom = setupReadingDom({
      viewportHeight: 800,
      contentHeight: 8000,
      markDocumentTop: 1200,
      initialScrollTop: 0,
    });
    const secondTarget = document.createElement("div");
    dom.article.appendChild(secondTarget);
    let secondDocTop = 4000;
    secondTarget.getBoundingClientRect = () => mockRect(secondDocTop - dom.container.scrollTop, 40, 0, 200);

    const stopFirst = scrollElementInContainer({
      container: dom.container,
      contentRoot: dom.article,
      target: dom.mark,
      reducedMotion: false,
    });
    const firstObserver = FakeResizeObserver.instances[0]!;
    expect(firstObserver.disconnected).toBe(false);

    const stopSecond = scrollElementInContainer({
      container: dom.container,
      contentRoot: dom.article,
      target: secondTarget,
      reducedMotion: false,
    });
    const secondObserver = FakeResizeObserver.instances[1]!;

    // First stabilizer was automatically cancelled when the second started.
    expect(firstObserver.disconnected).toBe(true);
    expect(secondObserver.disconnected).toBe(false);

    // Calling stale first cleanup must NOT stop the second stabilizer.
    stopFirst();
    expect(secondObserver.disconnected).toBe(false);

    // Layout shift still recenters the second target.
    secondDocTop += 120;
    dom.shiftBelowMark(120);
    secondObserver.trigger();
    vi.advanceTimersByTime(20);
    // 4120 - (800 - 40)/2 = 3740
    expect(dom.scrollToSpy).toHaveBeenLastCalledWith({ top: 3740, behavior: "smooth" });
    stopSecond();
    expect(secondObserver.disconnected).toBe(true);
  });

  it("焦点在可编辑输入元素内按空格键不取消稳定器；非编辑区域滚轮或按键立即取消", () => {
    const dom = setupReadingDom({
      viewportHeight: 800,
      contentHeight: 6000,
      markDocumentTop: 2000,
      initialScrollTop: 0,
    });
    const textarea = document.createElement("textarea");
    const input = document.createElement("input");
    const textbox = document.createElement("div");
    textbox.setAttribute("role", "textbox");
    document.body.append(textarea, input, textbox);

    const cleanup = scrollSelectionMarkIntoView({
      container: dom.container,
      contentRoot: dom.article,
      mark: dom.mark,
      reducedMotion: false,
    });
    const observer = FakeResizeObserver.instances[0]!;

    // Typing Space / ArrowDown inside textarea, input, or role=textbox must NOT cancel stabilization.
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    textbox.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    expect(observer.disconnected).toBe(false);

    dom.shiftAboveMark(100);
    observer.trigger();
    vi.advanceTimersByTime(20);
    expect(dom.scrollToSpy).toHaveBeenCalledTimes(2);

    // Pressing PageDown outside editable elements cancels stabilization immediately.
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "PageDown", bubbles: true }));
    expect(observer.disconnected).toBe(true);

    dom.shiftAboveMark(300);
    observer.trigger();
    vi.advanceTimersByTime(20);
    expect(dom.scrollToSpy).toHaveBeenCalledTimes(2);
    cleanup();
  });

  it("用户滚轮交互后立即取消回正，绝不与用户抢滚动条", () => {
    const dom = setupReadingDom({
      viewportHeight: 800,
      contentHeight: 26000,
      markDocumentTop: 21000,
      initialScrollTop: 0,
    });

    scrollSelectionMarkIntoView({
      container: dom.container,
      contentRoot: dom.article,
      mark: dom.mark,
      reducedMotion: false,
    });
    expect(dom.container.scrollTop).toBe(20610);

    // User manually scrolls away.
    dom.container.dispatchEvent(new Event("wheel"));
    dom.container.scrollTop = 12000;

    // Late image load after user scroll must NOT yank scrollTop back.
    dom.shiftAboveMark(600);
    FakeResizeObserver.instances[0]!.trigger();
    vi.advanceTimersByTime(50);
    expect(dom.container.scrollTop).toBe(12000);
  });

  it("reducedMotion 为 true 时直接赋值 scrollTop，不触发平滑 scrollTo", () => {
    const dom = setupReadingDom({
      viewportHeight: 800,
      contentHeight: 5000,
      markDocumentTop: 2000,
      initialScrollTop: 0,
    });

    const cleanup = scrollElementInContainer({
      container: dom.container,
      contentRoot: dom.article,
      target: dom.mark,
      reducedMotion: true,
    });

    expect(dom.scrollToSpy).not.toHaveBeenCalled();
    expect(dom.container.scrollTop).toBe(1610);

    // Layout shift also assigns scrollTop directly without smooth scrollTo.
    dom.shiftAboveMark(90);
    FakeResizeObserver.instances[0]!.trigger();
    vi.advanceTimersByTime(20);
    expect(dom.scrollToSpy).not.toHaveBeenCalled();
    expect(dom.container.scrollTop).toBe(1700);
    cleanup();
  });

  it("平滑模式默认静默窗为 900ms，支持 onscrollend 时在到达后收窄静默窗并在漂移时补滚", () => {
    const dom = setupReadingDom({
      viewportHeight: 800,
      contentHeight: 6000,
      markDocumentTop: 2000,
      initialScrollTop: 0,
    });
    Object.defineProperty(dom.container, "onscrollend", { configurable: true, writable: true, value: null });

    const cleanup = scrollElementInContainer({
      container: dom.container,
      contentRoot: dom.article,
      target: dom.mark,
      reducedMotion: false,
    });
    const observer = FakeResizeObserver.instances[0]!;

    // Still active at 600ms (smooth default quietMs is 900ms, not 400ms).
    vi.advanceTimersByTime(600);
    expect(observer.disconnected).toBe(false);

    // When scrollend fires at 600ms with no drift, quiet window tightens to 400ms post-arrival.
    dom.container.dispatchEvent(new Event("scrollend"));
    vi.advanceTimersByTime(350);
    expect(observer.disconnected).toBe(false);
    vi.advanceTimersByTime(60);
    expect(observer.disconnected).toBe(true);
    cleanup();
  });

  it("scrollend 触发时若目标已偏移则自动补滚回正", () => {
    const dom = setupReadingDom({
      viewportHeight: 800,
      contentHeight: 6000,
      markDocumentTop: 2000,
      initialScrollTop: 0,
    });
    Object.defineProperty(dom.container, "onscrollend", { configurable: true, writable: true, value: null });

    const cleanup = scrollElementInContainer({
      container: dom.container,
      contentRoot: dom.article,
      target: dom.mark,
      reducedMotion: false,
    });
    expect(dom.scrollToSpy).toHaveBeenCalledTimes(1);
    expect(dom.scrollToSpy).toHaveBeenLastCalledWith({ top: 1610, behavior: "smooth" });

    // Target shifts before scrollend fires without a ResizeObserver callback having flushed.
    dom.shiftAboveMark(75);
    dom.container.dispatchEvent(new Event("scrollend"));
    vi.advanceTimersByTime(20);

    expect(dom.scrollToSpy).toHaveBeenCalledTimes(2);
    expect(dom.scrollToSpy).toHaveBeenLastCalledWith({ top: 1685, behavior: "smooth" });
    cleanup();
  });

  it("宽表格单元格（reading__table-scroll / markdown-table-scroll）内的目标完成横向居中定位", () => {
    for (const tableClass of ["reading__table-scroll", "markdown-table-scroll"]) {
      const dom = setupReadingDom({
        viewportHeight: 800,
        contentHeight: 26000,
        markDocumentTop: 21000,
        initialScrollTop: 0,
      });
      const tableScroll = document.createElement("div");
      tableScroll.className = tableClass;
      dom.article.removeChild(dom.mark);
      tableScroll.appendChild(dom.mark);
      dom.article.appendChild(tableScroll);

      tableScroll.scrollLeft = 0;
      Object.defineProperty(tableScroll, "clientWidth", { configurable: true, get: () => 500 });
      Object.defineProperty(tableScroll, "scrollWidth", { configurable: true, get: () => 1400 });
      tableScroll.getBoundingClientRect = () => mockRect(21000 - dom.container.scrollTop, 300, 20, 500);
      dom.mark.getBoundingClientRect = () => mockRect(21000 - dom.container.scrollTop, 20, 900 - tableScroll.scrollLeft, 60);

      const cleanup = scrollSelectionMarkIntoView({
        container: dom.container,
        contentRoot: dom.article,
        mark: dom.mark,
        reducedMotion: false,
      });

      // desiredLeft = (500 - 60) / 2 = 220; deltaX = (900 - 20) - 220 = 660
      expect(tableScroll.scrollLeft).toBe(660);
      cleanup();
      document.body.innerHTML = "";
    }
  });

  it("无几何布局环境（jsdom）回退调用 target.scrollIntoView 并透传 align", () => {
    const container = document.createElement("div");
    const mark = document.createElement("mark");
    const scrollIntoView = vi.fn();
    mark.scrollIntoView = scrollIntoView;
    container.appendChild(mark);
    document.body.appendChild(container);

    const cleanupCenter = scrollSelectionMarkIntoView({
      container,
      contentRoot: container,
      mark,
      reducedMotion: false,
    });
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "center" });
    cleanupCenter();

    const cleanupStart = scrollElementInContainer({
      container,
      contentRoot: container,
      target: mark,
      reducedMotion: false,
      align: "start",
    });
    expect(scrollIntoView).toHaveBeenLastCalledWith({ behavior: "smooth", block: "start" });
    cleanupStart();
  });
});
