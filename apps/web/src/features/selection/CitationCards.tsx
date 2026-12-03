import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import type { ResearchMessageCitation, ResearchSelectionRecord } from "@clew/capture-contracts";
import { useServices } from "../../app/services";
import { Icon } from "../../components/ui";
import { backRouteForSelection } from "./selection-highlight";

type SourceAvailability = "loading" | "ready" | "missing";
type PopoverPlacement = "above" | "below";
type PopoverStyle = CSSProperties & {
  "--bridge-left"?: string;
  "--bridge-width"?: string;
};

const POPOVER_MAX_WIDTH = 420;
const POPOVER_MAX_HEIGHT = 360;
const POPOVER_MARGIN = 12;
const POPOVER_GAP = 8;
const HOVER_CLOSE_DELAY_MS = 180;

function placeSentCitationPopover(anchor: DOMRect): {
  style: PopoverStyle;
  placement: PopoverPlacement;
} {
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const width = Math.min(POPOVER_MAX_WIDTH, Math.max(240, viewportWidth - POPOVER_MARGIN * 2));
  const preferredLeft = anchor.right - width;
  const left = Math.max(POPOVER_MARGIN, Math.min(preferredLeft, viewportWidth - width - POPOVER_MARGIN));
  const spaceAbove = anchor.top - POPOVER_GAP - POPOVER_MARGIN;
  const spaceBelow = viewportHeight - anchor.bottom - POPOVER_GAP - POPOVER_MARGIN;
  const placement: PopoverPlacement = spaceAbove < 160 && spaceBelow > spaceAbove ? "below" : "above";
  const availableVertical = placement === "below" ? spaceBelow : spaceAbove;
  const maxHeight = Math.min(POPOVER_MAX_HEIGHT, Math.max(80, Math.floor(availableVertical)));

  const rawBridgeLeft = anchor.left - left;
  const bridgeLeft = Math.max(0, Math.min(rawBridgeLeft, width));
  const bridgeWidth =
    anchor.width > 0
      ? Math.max(0, Math.min(width - bridgeLeft, anchor.width))
      : Math.min(width, 96);

  const style: PopoverStyle = {
    position: "fixed",
    width,
    left,
    maxHeight,
    "--bridge-left": `${Math.round(bridgeLeft)}px`,
    "--bridge-width": `${Math.round(bridgeWidth)}px`,
    ...(placement === "below"
      ? { top: Math.max(POPOVER_MARGIN, anchor.bottom + POPOVER_GAP) }
      : { bottom: Math.max(POPOVER_MARGIN, viewportHeight - anchor.top + POPOVER_GAP) }),
  };

  return { placement, style };
}

function hasSelectionInside(container: HTMLElement | null): boolean {
  if (!container || typeof window === "undefined") return false;
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !selection.toString().trim()) return false;
  const { anchorNode, focusNode } = selection;
  return Boolean((anchorNode && container.contains(anchorNode)) || (focusNode && container.contains(focusNode)));
}

function isFocusVisible(element: HTMLElement): boolean {
  try {
    return element.matches(":focus-visible");
  } catch {
    return false;
  }
}

export function MessageCitationCards({
  citations,
  mainQuestion,
  sessionId,
  nodeId,
  sourceRevision,
  documentId,
  currentSnapshotId,
  onLocateSelection,
}: {
  citations: readonly ResearchMessageCitation[];
  mainQuestion: string;
  sessionId: string;
  nodeId: string;
  sourceRevision?: string;
  documentId?: string;
  currentSnapshotId?: string;
  onLocateSelection?: (selection: ResearchSelectionRecord) => boolean;
}) {
  const { api } = useServices();
  const navigate = useNavigate();

  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [popoverState, setPopoverState] = useState<{ style: PopoverStyle; placement: PopoverPlacement }>({
    style: {},
    placement: "above",
  });
  const [availabilityByIndex, setAvailabilityByIndex] = useState<SourceAvailability[]>(() =>
    citations.map(() => "loading"),
  );

  const wrapRef = useRef<HTMLDivElement>(null);
  const capsuleRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const locateSeqRef = useRef(0);
  const prevIdentityRef = useRef<string>("");
  const focusPopoverOnOpenRef = useRef(false);
  const suppressFocusOpenRef = useRef(false);

  const isSingle = citations.length === 1;
  const singleMissing = isSingle && availabilityByIndex[0] === "missing";
  const effectiveOpen = open || pinned;
  const selectionKey = citations.map((citation) => citation.selectionId).join(",");

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      locateSeqRef.current += 1;
    };
  }, []);

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const scheduleClose = useCallback(() => {
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setOpen(false);
    }, HOVER_CLOSE_DELAY_MS);
  }, [clearCloseTimer]);

  useEffect(() => () => clearCloseTimer(), [clearCloseTimer]);

  useEffect(() => {
    let stale = false;
    const identity = `${sessionId}:${selectionKey}`;
    const identityChanged = prevIdentityRef.current !== identity;
    prevIdentityRef.current = identity;
    if (identityChanged) {
      locateSeqRef.current += 1;
      setAvailabilityByIndex(citations.map(() => "loading"));
    }
    citations.forEach((citation, index) => {
      void api.getResearchSelection(sessionId, citation.selectionId).then(
        (selection) => {
          if (stale) return;
          const status: SourceAvailability = selection.status === "active" ? "ready" : "missing";
          setAvailabilityByIndex((prev) => {
            if (prev.length === citations.length && prev[index] === status) return prev;
            const next =
              prev.length === citations.length ? [...prev] : citations.map<SourceAvailability>(() => "loading");
            next[index] = status;
            return next;
          });
        },
        () => {
          if (stale) return;
          setAvailabilityByIndex((prev) => {
            if (prev.length === citations.length && prev[index] === "missing") return prev;
            const next =
              prev.length === citations.length ? [...prev] : citations.map<SourceAvailability>(() => "loading");
            next[index] = "missing";
            return next;
          });
        },
      );
    });
    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, sessionId, selectionKey, sourceRevision]);

  useLayoutEffect(() => {
    if (!effectiveOpen || !wrapRef.current) return;
    const place = () => {
      if (!wrapRef.current) return;
      setPopoverState(placeSentCitationPopover(wrapRef.current.getBoundingClientRect()));
    };
    const onScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && popoverRef.current?.contains(target)) return;
      if (!wrapRef.current) return;
      if (target instanceof HTMLElement && !target.contains(wrapRef.current)) return;

      const rect = wrapRef.current.getBoundingClientRect();
      if (rect.height > 0) {
        if (rect.bottom < 0 || rect.top > window.innerHeight) {
          setOpen(false);
          setPinned(false);
          return;
        }
        if (target instanceof HTMLElement) {
          const containerRect = target.getBoundingClientRect();
          if (rect.bottom < containerRect.top || rect.top > containerRect.bottom) {
            setOpen(false);
            setPinned(false);
            return;
          }
        }
      }
      setPopoverState(placeSentCitationPopover(rect));
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [effectiveOpen, citations.length]);

  useEffect(() => {
    if (!effectiveOpen) return;
    if (focusPopoverOnOpenRef.current) {
      focusPopoverOnOpenRef.current = false;
      const firstFocusable = popoverRef.current?.querySelector<HTMLElement>('[data-citation-item][role="button"]');
      (firstFocusable ?? popoverRef.current)?.focus({ preventScroll: true });
    }
  }, [effectiveOpen, pinned]);

  useEffect(() => {
    if (!effectiveOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (wrapRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
      setPinned(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        const focusInsidePopover =
          document.activeElement instanceof Node && Boolean(popoverRef.current?.contains(document.activeElement));
        setOpen(false);
        setPinned(false);
        if (focusInsidePopover) {
          suppressFocusOpenRef.current = true;
          capsuleRef.current?.focus({ preventScroll: true });
        }
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [effectiveOpen]);

  const markMissing = useCallback((index: number, revealDetail: boolean) => {
    if (!mountedRef.current) return;
    setAvailabilityByIndex((prev) => {
      if (prev[index] === "missing") return prev;
      const next = [...prev];
      next[index] = "missing";
      return next;
    });
    if (revealDetail) {
      setPinned(true);
      setOpen(true);
    }
  }, []);

  const locateCitation = useCallback(
    async (index: number) => {
      const citation = citations[index];
      if (!citation || availabilityByIndex[index] === "missing") return;
      const seq = ++locateSeqRef.current;
      clearCloseTimer();
      setOpen(false);
      setPinned(false);
      try {
        const selection = await api.getResearchSelection(sessionId, citation.selectionId);
        if (!mountedRef.current || locateSeqRef.current !== seq) return;
        if (selection.status !== "active") {
          markMissing(index, true);
          return;
        }
        const resolvedSelection: ResearchSelectionRecord = {
          ...selection,
          nodeId: selection.nodeId ?? citation.sourceNodeId,
        };
        if (onLocateSelection?.(resolvedSelection)) return;
        navigate(
          backRouteForSelection(
            resolvedSelection,
            nodeId,
            documentId ? { documentId, currentSnapshotId } : undefined,
          ),
        );
      } catch {
        if (!mountedRef.current || locateSeqRef.current !== seq) return;
        markMissing(index, true);
      }
    },
    [
      api,
      availabilityByIndex,
      citations,
      clearCloseTimer,
      currentSnapshotId,
      documentId,
      markMissing,
      navigate,
      nodeId,
      onLocateSelection,
      sessionId,
    ],
  );

  const trimmedMain = mainQuestion.trim();
  const perCitationQuestions = useMemo(
    () =>
      citations
        .map((citation, index) => ({ index: index + 1, question: citation.question?.trim() ?? "" }))
        .filter((item) => item.question.length > 0),
    [citations],
  );

  const handleCapsuleClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
    clearCloseTimer();
    if (isSingle && !singleMissing) {
      void locateCitation(0);
      return;
    }
    if (pinned) {
      setPinned(false);
      setOpen(false);
    } else {
      if (event.detail === 0) {
        focusPopoverOnOpenRef.current = true;
      }
      setPinned(true);
      setOpen(true);
    }
  };

  const handleFocusOut = (event: ReactFocusEvent<HTMLElement>) => {
    if (pinned) return;
    const next = event.relatedTarget as Node | null;
    if (next && (wrapRef.current?.contains(next) || popoverRef.current?.contains(next))) return;
    setOpen(false);
  };

  const handleSinglePopoverClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!isSingle || singleMissing) return;
    if (hasSelectionInside(popoverRef.current)) return;
    const scroller = event.currentTarget;
    const rect = scroller.getBoundingClientRect();
    if (
      scroller.clientWidth > 0 &&
      scroller.offsetWidth > scroller.clientWidth &&
      event.clientX >= rect.left + scroller.clientWidth
    ) {
      return;
    }
    void locateCitation(0);
  };

  const handleItemClick = (event: ReactMouseEvent<HTMLDivElement>, index: number) => {
    if (isSingle) return;
    event.stopPropagation();
    if (availabilityByIndex[index] === "missing" || hasSelectionInside(popoverRef.current)) return;
    void locateCitation(index);
  };

  const handleItemKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>, index: number) => {
    if (availabilityByIndex[index] === "missing") return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      void locateCitation(index);
    }
  };

  const showPopoverMainQuestion = !isSingle && trimmedMain.length > 0;

  return (
    <div className="sent-citations" data-citation-count={citations.length}>
      <div
        ref={wrapRef}
        className="sent-citations__capsule-wrap"
        onMouseEnter={() => {
          clearCloseTimer();
          setOpen(true);
        }}
        onMouseLeave={scheduleClose}
        onBlur={handleFocusOut}
      >
        <button
          ref={capsuleRef}
          type="button"
          className={`sent-citations__capsule${isSingle && !singleMissing ? " is-direct" : ""}${singleMissing ? " is-missing" : ""}${effectiveOpen ? " is-open" : ""}`}
          data-citation-capsule=""
          data-citation-count={citations.length}
          aria-haspopup="dialog"
          aria-expanded={effectiveOpen}
          onClick={handleCapsuleClick}
          onFocus={(event) => {
            if (suppressFocusOpenRef.current) {
              suppressFocusOpenRef.current = false;
              return;
            }
            if (isFocusVisible(event.currentTarget)) {
              clearCloseTimer();
              setOpen(true);
            }
          }}
        >
          <Icon name="quote" size={13} className="sent-citations__capsule-icon" />
          <span className="sent-citations__capsule-label">{citations.length} 条引用</span>
        </button>
      </div>

      {effectiveOpen && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={popoverRef}
              className={`sent-citations__popover${isSingle && !singleMissing ? " is-single-clickable" : ""}`}
              style={popoverState.style}
              data-placement={popoverState.placement}
              data-citation-popover=""
              data-selection-ui=""
              role="dialog"
              aria-label="引用详情"
              tabIndex={-1}
              onMouseEnter={clearCloseTimer}
              onMouseLeave={scheduleClose}
              onBlur={handleFocusOut}
            >
              <div className="sent-citations__popover-scroll" onClick={handleSinglePopoverClick}>
                {citations.map((citation, index) => {
                  const isMissing = availabilityByIndex[index] === "missing";
                  const itemQuestion = citation.question?.trim() || (isSingle ? trimmedMain : "");
                  return (
                    <div
                      key={`${index}:${citation.selectionId}`}
                      className={`sent-citations__item${isMissing ? " is-missing" : " is-clickable"}`}
                      data-citation-item={index}
                      data-citation-missing={isMissing ? "true" : undefined}
                      role={isMissing ? undefined : "button"}
                      tabIndex={isMissing ? undefined : 0}
                      onClick={(event) => handleItemClick(event, index)}
                      onKeyDown={(event) => handleItemKeyDown(event, index)}
                    >
                      <div className="sent-citations__item-head">
                        <span className="sent-citations__item-index">{index + 1}.</span>
                        <span className="sent-citations__item-label">引用内容</span>
                        {citation.sourceTitle ? (
                          <span className="sent-citations__item-source">· {citation.sourceTitle}</span>
                        ) : null}
                        {isMissing ? (
                          <span className="sent-citations__item-missing">来源已删除或不可用</span>
                        ) : null}
                      </div>
                      <div className="sent-citations__item-body">
                        <blockquote className="sent-citations__item-text">{citation.text}</blockquote>
                        {itemQuestion ? (
                          <div className="sent-citations__item-question-group">
                            <div className="sent-citations__item-sublabel">用户问题</div>
                            <p className="sent-citations__item-question">{itemQuestion}</p>
                          </div>
                        ) : (
                          <div className="sent-citations__item-ref-note">共同参考</div>
                        )}
                      </div>
                    </div>
                  );
                })}
                {showPopoverMainQuestion ? (
                  <div className="sent-citations__popover-main-question" data-citation-main-question="">
                    <div className="sent-citations__item-sublabel">总体问题</div>
                    <p className="sent-citations__item-question">{trimmedMain}</p>
                  </div>
                ) : null}
              </div>
            </div>,
            document.body,
          )
        : null}

      {trimmedMain ? (
        <div className="sent-citations__question">
          <p className="citation-main-question">{trimmedMain}</p>
        </div>
      ) : perCitationQuestions.length === 1 ? (
        <div className="sent-citations__question">
          <p className="citation-main-question">{perCitationQuestions[0]!.question}</p>
        </div>
      ) : perCitationQuestions.length > 1 ? (
        <div className="sent-citations__question">
          <ol className="sent-citations__question-list">
            {perCitationQuestions.map((item) => (
              <li key={item.index} className="sent-citations__question-row">
                <span className="sent-citations__question-idx">{item.index}.</span>
                <span className="sent-citations__question-text">{item.question}</span>
              </li>
            ))}
          </ol>
        </div>
      ) : null}
    </div>
  );
}
