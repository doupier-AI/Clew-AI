import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  resolveResearchStableLocation,
  type ResearchChapterAnchor,
  type ResearchContentBlock,
} from "@clew/capture-contracts";
import { useMediaQuery } from "../../app/useMediaQuery";

export interface ReadingChapterNavProps {
  chapters: readonly ResearchChapterAnchor[];
  snapshotId: string;
  blocks: readonly ResearchContentBlock[];
  reducedMotion: boolean;
  scrollContainerRef?: RefObject<HTMLElement | null>;
  scopeRef?: RefObject<HTMLElement | null>;
}

/** At least 1 valid chapter provides return-to-start navigation. */
export const READING_CHAPTER_NAV_MIN_COUNT = 1;

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return Boolean(target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]'));
}

export type ResolvedChapterTarget =
  | { kind: "stable" | "coarse"; blockId: string; blockOrdinal: number }
  | { kind: "unavailable" };

/** Validate version, block identity and raw source; legacy anchors without a location use their recorded block. */
export function resolveChapterTarget(
  chapter: ResearchChapterAnchor,
  snapshotId: string,
  blocks: readonly ResearchContentBlock[],
): ResolvedChapterTarget {
  const coarseBlock = blocks.find((block) => block.ordinal === chapter.blockOrdinal);
  if (!chapter.location) {
    return coarseBlock
      ? { kind: "coarse", blockId: coarseBlock.id, blockOrdinal: coarseBlock.ordinal }
      : { kind: "unavailable" };
  }
  const locatedBlock = blocks.find((block) => block.id === chapter.location?.contentId && block.ordinal === chapter.blockOrdinal);
  if (locatedBlock) {
    const resolved = resolveResearchStableLocation(chapter.location, {
      contentId: locatedBlock.id,
      bodyVersionId: snapshotId,
      source: locatedBlock.text,
    });
    if (resolved.kind === "found") {
      return { kind: "stable", blockId: locatedBlock.id, blockOrdinal: locatedBlock.ordinal };
    }
  }
  return { kind: "unavailable" };
}

/**
 * Local deterministic rule-based structural directory positioned at the top-left
 * corner of a reading unit (shared by AttachmentSplitReader and DocumentReadingPage).
 * Compact hover/click trigger stays inside the left reading gutter so prose selection is never blocked.
 */
export function ReadingChapterNav({
  chapters,
  snapshotId,
  blocks,
  reducedMotion,
  scrollContainerRef,
  scopeRef,
}: ReadingChapterNavProps) {
  const wide = useMediaQuery("(min-width: 900px)");
  const [pinnedOpen, setPinnedOpen] = useState(false);
  const [hoverOpen, setHoverOpen] = useState(false);
  const [activeOrdinal, setActiveOrdinal] = useState<number | null>(null);
  const entryButtonRef = useRef<HTMLButtonElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const stickyOrdinal = useRef<number | null>(null);
  const hoverTimerRef = useRef<number | null>(null);

  const chapterTargets = useMemo(() => {
    const map = new Map<number, ResolvedChapterTarget>();
    for (const chapter of chapters) map.set(chapter.ordinal, resolveChapterTarget(chapter, snapshotId, blocks));
    return map;
  }, [blocks, chapters, snapshotId]);

  const chapterKey = chapters.map((chapter) => `${chapter.ordinal}:${chapter.blockOrdinal}:${chapter.title}`).join("|");
  useEffect(() => {
    stickyOrdinal.current = null;
    setActiveOrdinal(chapters[0]?.ordinal ?? null);
  }, [chapterKey]);

  const visible = chapters.length >= READING_CHAPTER_NAV_MIN_COUNT;
  const open = pinnedOpen || (wide && hoverOpen);
  const railChapters = useMemo(() => {
    if (chapters.length <= 12) return chapters;
    return Array.from({ length: 12 }, (_, slot) => chapters[Math.floor((slot * chapters.length) / 12)]!);
  }, [chapters]);
  const activeRailOrdinal = useMemo(() => {
    if (!railChapters.length) return null;
    if (activeOrdinal === null) return railChapters[0]!.ordinal;
    let chosen = railChapters[0]!.ordinal;
    for (const candidate of railChapters) {
      if (candidate.ordinal <= activeOrdinal) chosen = candidate.ordinal;
      else break;
    }
    return chosen;
  }, [activeOrdinal, railChapters]);

  const clearHoverTimer = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }, []);

  const findBlockElement = useCallback(
    (blockId: string): HTMLElement | null => {
      const root = scopeRef?.current ?? document;
      const el = root.querySelector(`[data-block-id="${CSS.escape(blockId)}"]`);
      return el instanceof HTMLElement ? el : null;
    },
    [scopeRef],
  );

  const jumpToChapter = useCallback(
    (chapterOrdinal: number) => {
      const target = chapterTargets.get(chapterOrdinal);
      if (!target || target.kind === "unavailable") return;
      const element = findBlockElement(target.blockId);
      if (!element) return;
      element.tabIndex = -1;
      element.focus({ preventScroll: true });
      element.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth", block: "start" });
      stickyOrdinal.current = chapterOrdinal;
      setActiveOrdinal(chapterOrdinal);
    },
    [chapterTargets, findBlockElement, reducedMotion],
  );

  useEffect(() => {
    if (!visible) return;
    let frame = 0;
    const scroller = scrollContainerRef?.current;
    const update = () => {
      frame = 0;
      if (stickyOrdinal.current !== null) return;
      const scrollerRect = scroller?.getBoundingClientRect();
      if (scrollerRect && scrollerRect.height <= 0) return;
      const atBottom = Boolean(
        scroller &&
          scroller.scrollHeight > scroller.clientHeight + 4 &&
          scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4,
      );
      const focusLine = scrollerRect ? scrollerRect.top + scrollerRect.height * 0.28 : window.innerHeight * 0.32;
      let current: number | null = null;
      let lastVisible: number | null = null;
      for (const chapter of chapters) {
        const target = chapterTargets.get(chapter.ordinal);
        if (!target || target.kind === "unavailable") continue;
        const element = findBlockElement(target.blockId);
        if (!element) continue;
        const top = element.getBoundingClientRect().top;
        if (atBottom && scrollerRect && top <= scrollerRect.bottom - 8) {
          lastVisible = chapter.ordinal;
        }
        if (top <= focusLine) current = chapter.ordinal;
        else if (!atBottom) break;
      }
      setActiveOrdinal((atBottom ? lastVisible : null) ?? current ?? chapters[0]?.ordinal ?? null);
    };
    const onScroll = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(update);
    };
    const isWithinReadingSurface = (target: EventTarget | null, allowDocumentRoot: boolean): boolean => {
      const readingContainers = [scroller, scopeRef?.current, wrapRef.current].filter(
        (node): node is HTMLElement => Boolean(node),
      );
      if (!readingContainers.length) return true;
      if (!(target instanceof Node)) return false;
      if (allowDocumentRoot && (target === document || target === document.body || target === document.documentElement)) {
        return true;
      }
      return readingContainers.some((container) => container.contains(target));
    };
    const release = () => {
      if (stickyOrdinal.current === null) return;
      stickyOrdinal.current = null;
      onScroll();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (isEditableTarget(event.target)) return;
      if (!isWithinReadingSurface(event.target, false)) return;
      release();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End", " "].includes(event.key)) return;
      if (isEditableTarget(event.target) || isEditableTarget(document.activeElement)) return;
      if (!isWithinReadingSurface(event.target, true)) return;
      release();
    };
    update();
    const scrollHost: EventTarget = scroller ?? window;
    scrollHost.addEventListener("scroll", onScroll, { passive: true });
    scrollHost.addEventListener("wheel", release, { passive: true });
    scrollHost.addEventListener("touchstart", release, { passive: true });
    window.addEventListener("resize", onScroll);
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      scrollHost.removeEventListener("scroll", onScroll);
      scrollHost.removeEventListener("wheel", release);
      scrollHost.removeEventListener("touchstart", release);
      window.removeEventListener("resize", onScroll);
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [visible, chapters, chapterTargets, findBlockElement, scopeRef, scrollContainerRef]);

  useEffect(() => {
    if (!pinnedOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && wrapRef.current?.contains(event.target)) return;
      setPinnedOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        setPinnedOpen(false);
        setHoverOpen(false);
        entryButtonRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [pinnedOpen]);

  useEffect(() => () => clearHoverTimer(), [clearHoverTimer]);

  if (!visible) return null;

  return (
    <div
      ref={wrapRef}
      className={`reading-chapter-anchor${open ? " is-open" : ""}`}
      onMouseLeave={() => {
        clearHoverTimer();
        hoverTimerRef.current = window.setTimeout(() => setHoverOpen(false), 120);
      }}
    >
      <button
        ref={entryButtonRef}
        type="button"
        className={`reading-chapter-rail chapter-nav__entry${open ? " is-active" : ""}`}
        data-testid="reading-chapter-entry"
        aria-expanded={open}
        aria-label="章节导航"
        title="目录（原文结构）"
        onMouseEnter={() => {
          if (!wide) return;
          clearHoverTimer();
          setHoverOpen(true);
        }}
        onClick={() => {
          clearHoverTimer();
          setPinnedOpen((prev) => {
            const next = !prev;
            if (!next) setHoverOpen(false);
            return next;
          });
        }}
      >
        <span className="reading-chapter-rail__track" aria-hidden="true">
          {railChapters.map((chapter) => (
            <span
              key={chapter.ordinal}
              className={`reading-chapter-rail__tick${activeRailOrdinal === chapter.ordinal ? " is-active" : ""}`}
            />
          ))}
        </span>
      </button>

      {open ? (
        <nav
          className="reading-chapter-nav reading-chapter-nav__panel"
          aria-label="章节导航"
          data-testid="reading-chapter-nav"
          data-chapter-source="rule"
          onMouseEnter={() => {
            if (!wide) return;
            clearHoverTimer();
            setHoverOpen(true);
          }}
        >
          <div className="reading-chapter-nav__head">
            <span className="reading-chapter-nav__title">目录</span>
            <span className="reading-chapter-nav__badge">原文结构</span>
            {!wide ? (
              <button
                ref={closeButtonRef}
                type="button"
                className="icon-btn reading-chapter-nav__close"
                aria-label="关闭目录"
                onClick={() => {
                  setPinnedOpen(false);
                  entryButtonRef.current?.focus();
                }}
              >
                ×
              </button>
            ) : null}
          </div>
          <ol className="reading-chapter-nav__list chapter-nav__list">
            {chapters.map((chapter) => {
              const target = chapterTargets.get(chapter.ordinal);
              const active = activeOrdinal === chapter.ordinal;
              return (
                <li key={chapter.ordinal}>
                  <button
                    type="button"
                    className={`reading-chapter-nav__item chapter-nav__item${active ? " is-active chapter-nav__item--active" : ""}`}
                    data-chapter-ordinal={chapter.ordinal}
                    data-block-target={target?.kind === "unavailable" ? "" : target?.blockId ?? ""}
                    data-location-resolution={target?.kind ?? "unavailable"}
                    disabled={target?.kind === "unavailable"}
                    aria-current={active ? "true" : undefined}
                    onClick={() => {
                      jumpToChapter(chapter.ordinal);
                      if (!wide || pinnedOpen) setPinnedOpen(false);
                    }}
                  >
                    <span className="reading-chapter-nav__dot" aria-hidden="true" />
                    <span className="reading-chapter-nav__text">{chapter.title}</span>
                  </button>
                </li>
              );
            })}
          </ol>
        </nav>
      ) : null}
    </div>
  );
}
