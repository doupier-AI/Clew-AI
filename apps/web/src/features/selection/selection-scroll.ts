export type ScrollAlign = "center" | "start";

export interface ScrollElementInContainerOptions {
  /** Scroll container holding the reading or chat surface. */
  container: HTMLElement | null;
  /** Content root observed for post-scroll layout shifts (lazy images, sharded fonts, Mermaid/viz cards, tables). */
  contentRoot?: HTMLElement | null;
  /** Target element to align inside the container viewport. */
  target: HTMLElement;
  reducedMotion: boolean;
  /** Preferred vertical alignment inside the container; tall targets (>80% viewport) degrade to `"start"`. */
  align?: ScrollAlign;
  /** Maximum duration (ms) to keep stabilizing against late layout shifts. */
  maxSettleMs?: number;
  /** Quiet period (ms) with no further layout shifts before stopping stabilization. */
  quietMs?: number;
}

export interface ScrollSelectionMarkOptions {
  /** Scroll container holding the reading or chat surface. */
  container: HTMLElement | null;
  /** Content root observed for post-scroll layout shifts (lazy images, sharded fonts, tables). */
  contentRoot?: HTMLElement | null;
  /** Target highlighted element (`[data-selection-mark]`). */
  mark: HTMLElement;
  reducedMotion: boolean;
  /** Preferred vertical alignment inside the container. */
  align?: ScrollAlign;
  /** Maximum duration (ms) to keep re-centering against late layout shifts. */
  maxSettleMs?: number;
  /** Quiet period (ms) with no further layout shifts before stopping stabilization. */
  quietMs?: number;
}

const DEFAULT_MAX_SETTLE_MS = 2500;
const DEFAULT_SMOOTH_QUIET_MS = 900;
const DEFAULT_INSTANT_QUIET_MS = 400;
const FAR_JUMP_VIEWPORT_MULTIPLIER = 1.5;
const TALL_TARGET_VIEWPORT_RATIO = 0.8;

const SCROLL_CANCEL_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
]);

/** Tracks the currently active stabilizer per scroll container so a new scroll cancels the previous one. */
const activeStabilizers = new WeakMap<HTMLElement, () => void>();

function hasLayoutGeometry(container: HTMLElement | null, target: HTMLElement): container is HTMLElement {
  if (!container || container.clientHeight <= 0) return false;
  const rect = target.getBoundingClientRect();
  return rect.height > 0 || rect.width > 0;
}

function isEditableTarget(target: EventTarget | null): boolean {
  const element =
    target instanceof Element
      ? target
      : target instanceof Node
        ? target.parentElement
        : null;
  if (!element) return false;
  const tag = element.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (element instanceof HTMLElement && element.isContentEditable) return true;
  return Boolean(element.closest('[contenteditable="true"], [contenteditable=""], [role="textbox"]'));
}

function alignHorizontally(container: HTMLElement, target: HTMLElement): void {
  let ancestor = target.parentElement;
  while (ancestor && ancestor !== container) {
    if (ancestor.scrollWidth > ancestor.clientWidth + 1) {
      const style = typeof window.getComputedStyle === "function" ? window.getComputedStyle(ancestor) : null;
      const overflowX = style?.overflowX;
      if (
        overflowX === "auto" ||
        overflowX === "scroll" ||
        ancestor.classList.contains("reading__table-scroll") ||
        ancestor.classList.contains("markdown-table-scroll")
      ) {
        const ancestorRect = ancestor.getBoundingClientRect();
        const targetRect = target.getBoundingClientRect();
        if (targetRect.left < ancestorRect.left || targetRect.right > ancestorRect.right) {
          const desiredLeft = (ancestor.clientWidth - targetRect.width) / 2;
          const deltaX = targetRect.left - ancestorRect.left - desiredLeft;
          const maxLeft = Math.max(0, ancestor.scrollWidth - ancestor.clientWidth);
          ancestor.scrollLeft = Math.max(0, Math.min(maxLeft, ancestor.scrollLeft + deltaX));
        }
      }
    }
    ancestor = ancestor.parentElement;
  }
}

function computeTargetScrollTop(
  container: HTMLElement,
  target: HTMLElement,
  align: ScrollAlign,
): { targetTop: number; deltaY: number } {
  const containerRect = container.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  const effectiveAlign: ScrollAlign =
    align === "start" || targetRect.height > container.clientHeight * TALL_TARGET_VIEWPORT_RATIO
      ? "start"
      : "center";

  let desiredOffset: number;
  if (effectiveAlign === "start") {
    const rawMargin =
      typeof window.getComputedStyle === "function"
        ? parseFloat(window.getComputedStyle(target).scrollMarginTop)
        : 0;
    desiredOffset = Number.isFinite(rawMargin) ? rawMargin : 0;
  } else {
    desiredOffset = (container.clientHeight - targetRect.height) / 2;
  }

  const deltaY = targetRect.top - containerRect.top - desiredOffset;
  const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
  const targetTop = Math.max(0, Math.min(maxTop, container.scrollTop + deltaY));
  return { targetTop, deltaY };
}

/**
 * Only degrade a >1.5-viewport jump to an instant snap when the scroll corridor actually contains
 * unmeasured lazy images (`!img.complete` and missing explicit `width` or `height` attributes).
 * Broken/404 images have `complete === true` and never poison smooth scrolling; new snapshots with
 * persisted `width`/`height` and chat threads smooth-scroll across any distance.
 */
function shouldSnapForUnmeasuredLazyImages(
  container: HTMLElement,
  contentRoot: HTMLElement | null | undefined,
  currentTop: number,
  targetTop: number,
): boolean {
  const viewportHeight = container.clientHeight;
  if (Math.abs(targetTop - currentTop) <= viewportHeight * FAR_JUMP_VIEWPORT_MULTIPLIER) {
    return false;
  }
  const root = contentRoot ?? container;
  const lazyImages = root.querySelectorAll<HTMLImageElement>('img[loading="lazy"]');
  if (lazyImages.length === 0) return false;

  const containerRect = container.getBoundingClientRect();
  const bandTop = Math.min(currentTop, targetTop) - viewportHeight;
  const bandBottom = Math.max(currentTop, targetTop) + viewportHeight * 2;

  for (const img of lazyImages) {
    if (img.complete) continue;
    if (img.hasAttribute("width") && img.hasAttribute("height")) continue;
    const imgRect = img.getBoundingClientRect();
    const imgTop = imgRect.top - containerRect.top + currentTop;
    const imgBottom = imgRect.bottom - containerRect.top + currentTop;
    if (imgBottom >= bandTop && imgTop <= bandBottom) {
      return true;
    }
  }
  return false;
}

/**
 * Unified container scroll primitive with height-aware alignment, per-container stabilizer
 * cancellation, deduplicated layout-shift recentering, editable-input keyboard guard, and
 * targeted legacy unmeasured lazy-image snap protection.
 *
 * Returns a cleanup callback; stabilization also cancels immediately on user scroll/key input.
 */
export function scrollElementInContainer({
  container,
  contentRoot,
  target,
  reducedMotion,
  align = "center",
  maxSettleMs = DEFAULT_MAX_SETTLE_MS,
  quietMs,
}: ScrollElementInContainerOptions): () => void {
  if (container) {
    activeStabilizers.get(container)?.();
  }

  if (!hasLayoutGeometry(container, target)) {
    if ("scrollIntoView" in target && typeof target.scrollIntoView === "function") {
      target.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth", block: align });
    }
    return () => {};
  }

  const initial = computeTargetScrollTop(container, target, align);
  const canSmoothScroll = !reducedMotion && typeof container.scrollTo === "function";
  const snapForLegacyLazy =
    canSmoothScroll &&
    shouldSnapForUnmeasuredLazyImages(container, contentRoot, container.scrollTop, initial.targetTop);
  const usedSmoothScroll = canSmoothScroll && !snapForLegacyLazy;
  const effectiveQuietMs = quietMs ?? (usedSmoothScroll ? DEFAULT_SMOOTH_QUIET_MS : DEFAULT_INSTANT_QUIET_MS);

  if (!usedSmoothScroll) {
    container.scrollTop = initial.targetTop;
  } else {
    container.scrollTo({ top: initial.targetTop, behavior: "smooth" });
  }
  alignHorizontally(container, target);

  const observed = contentRoot ?? container;
  const supportsScrollEnd = usedSmoothScroll && ("onscrollend" in container || "onscrollend" in window);
  let active = true;
  let rafId: number | null = null;
  let quietTimer: number | null = null;
  let maxTimer: number | null = null;
  let observer: ResizeObserver | undefined;
  let lastTargetTop = initial.targetTop;
  let lastObservedHeight = observed.getBoundingClientRect().height;
  let lastScrollHeight = container.scrollHeight;

  const stop = () => {
    if (!active) return;
    active = false;
    if (activeStabilizers.get(container) === stop) {
      activeStabilizers.delete(container);
    }
    observer?.disconnect();
    observer = undefined;
    observed.removeEventListener("load", onAssetLoad, true);
    container.removeEventListener("wheel", stop);
    container.removeEventListener("touchstart", stop);
    container.removeEventListener("pointerdown", stop);
    if (supportsScrollEnd) {
      container.removeEventListener("scrollend", onScrollEnd);
    }
    window.removeEventListener("keydown", onKeyDown);
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (quietTimer !== null) {
      window.clearTimeout(quietTimer);
      quietTimer = null;
    }
    if (maxTimer !== null) {
      window.clearTimeout(maxTimer);
      maxTimer = null;
    }
  };

  activeStabilizers.set(container, stop);

  const resetQuietTimer = (delay = effectiveQuietMs) => {
    if (!active) return;
    if (quietTimer !== null) window.clearTimeout(quietTimer);
    quietTimer = window.setTimeout(stop, delay);
  };

  const recenterNow = () => {
    rafId = null;
    if (!active || !target.isConnected || !container.isConnected) {
      stop();
      return;
    }
    if (!hasLayoutGeometry(container, target)) return;
    const { targetTop } = computeTargetScrollTop(container, target, align);
    if (Math.abs(targetTop - lastTargetTop) > 2) {
      lastTargetTop = targetTop;
      if (usedSmoothScroll && typeof container.scrollTo === "function") {
        container.scrollTo({ top: targetTop, behavior: "smooth" });
      } else {
        container.scrollTop = targetTop;
      }
    }
    alignHorizontally(container, target);
    lastObservedHeight = observed.getBoundingClientRect().height;
    lastScrollHeight = container.scrollHeight;
    resetQuietTimer();
  };

  const scheduleRecenter = () => {
    if (!active) return;
    resetQuietTimer();
    if (rafId !== null) return;
    rafId = window.requestAnimationFrame(recenterNow);
  };

  const onAssetLoad = () => {
    scheduleRecenter();
  };

  const onScrollEnd = () => {
    if (!active || !target.isConnected || !container.isConnected) {
      stop();
      return;
    }
    if (hasLayoutGeometry(container, target)) {
      const { targetTop } = computeTargetScrollTop(container, target, align);
      if (Math.abs(targetTop - lastTargetTop) > 2) {
        scheduleRecenter();
        return;
      }
      alignHorizontally(container, target);
    }
    resetQuietTimer(Math.min(effectiveQuietMs, DEFAULT_INSTANT_QUIET_MS));
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (isEditableTarget(event.target)) return;
    if (SCROLL_CANCEL_KEYS.has(event.key)) stop();
  };

  if (typeof ResizeObserver !== "undefined") {
    observer = new ResizeObserver(() => {
      if (!active) return;
      const nextHeight = observed.getBoundingClientRect().height;
      const nextScrollHeight = container.scrollHeight;
      if (Math.abs(nextHeight - lastObservedHeight) <= 1 && Math.abs(nextScrollHeight - lastScrollHeight) <= 1) {
        return;
      }
      scheduleRecenter();
    });
    observer.observe(observed);
  }

  observed.addEventListener("load", onAssetLoad, true);
  container.addEventListener("wheel", stop, { passive: true });
  container.addEventListener("touchstart", stop, { passive: true });
  container.addEventListener("pointerdown", stop, { passive: true });
  if (supportsScrollEnd) {
    container.addEventListener("scrollend", onScrollEnd);
  }
  window.addEventListener("keydown", onKeyDown);

  void document.fonts?.ready
    ?.then(() => {
      if (!active) return;
      const nextHeight = observed.getBoundingClientRect().height;
      const nextScrollHeight = container.scrollHeight;
      if (Math.abs(nextHeight - lastObservedHeight) > 1 || Math.abs(nextScrollHeight - lastScrollHeight) > 1) {
        scheduleRecenter();
      }
    })
    .catch(() => {});

  resetQuietTimer();
  maxTimer = window.setTimeout(stop, maxSettleMs);

  return stop;
}

/**
 * Semantic wrapper over `scrollElementInContainer` for restored `[data-selection-mark]` highlights.
 */
export function scrollSelectionMarkIntoView({
  container,
  contentRoot,
  mark,
  reducedMotion,
  align = "center",
  maxSettleMs,
  quietMs,
}: ScrollSelectionMarkOptions): () => void {
  return scrollElementInContainer({
    container,
    contentRoot,
    target: mark,
    reducedMotion,
    align,
    maxSettleMs,
    quietMs,
  });
}
