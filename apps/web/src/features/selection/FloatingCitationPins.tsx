import { useCallback, useEffect, useLayoutEffect, useState, type RefObject } from "react";
import { messageContentBlockId, type ResearchMessageRecord } from "@clew/capture-contracts";
import type { CitationDraft } from "./useSelectionCitation";
import type { SelectionRect } from "./useSelection";

interface HighlightRectBox {
  top: number;
  left: number;
  width: number;
  height: number;
}

interface PinMeasurement {
  card: CitationDraft;
  index: number;
  highlights: HighlightRectBox[];
  pinTop: number;
  pinLeft: number;
}

const EMPTY_MESSAGES: readonly ResearchMessageRecord[] = [];

function arePinMeasurementsEqual(a: readonly PinMeasurement[], b: readonly PinMeasurement[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const ca = a[i]!;
    const cb = b[i]!;
    if (
      ca.card.id !== cb.card.id ||
      ca.card.question !== cb.card.question ||
      ca.card.status !== cb.card.status ||
      ca.index !== cb.index ||
      Math.abs(ca.pinTop - cb.pinTop) >= 0.5 ||
      Math.abs(ca.pinLeft - cb.pinLeft) >= 0.5 ||
      ca.highlights.length !== cb.highlights.length
    ) {
      return false;
    }
    for (let j = 0; j < ca.highlights.length; j += 1) {
      const ha = ca.highlights[j]!;
      const hb = cb.highlights[j]!;
      if (
        Math.abs(ha.top - hb.top) >= 0.5 ||
        Math.abs(ha.left - hb.left) >= 0.5 ||
        Math.abs(ha.width - hb.width) >= 0.5 ||
        Math.abs(ha.height - hb.height) >= 0.5
      ) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Out-of-flow teardrop citation pins rendered over active message text spans.
 * Zero DOM mutation of Markdown prose; syncs automatically with ResizeObserver and scrolling.
 */
export function FloatingCitationPins({
  containerRef,
  citations,
  messages = EMPTY_MESSAGES,
  snapshotId,
  contentRevision,
  flashingCardId,
  onOpenEditor,
}: {
  containerRef: RefObject<HTMLElement | null>;
  citations: readonly CitationDraft[];
  messages?: readonly ResearchMessageRecord[];
  snapshotId?: string;
  contentRevision?: string;
  flashingCardId?: string | null;
  onOpenEditor: (cardId: string, rect: SelectionRect) => void;
}) {
  const [measurements, setMeasurements] = useState<PinMeasurement[]>([]);

  const measure = useCallback(() => {
    const container = containerRef.current;
    if (!container) {
      setMeasurements([]);
      return;
    }
    const relevantCitations = citations.filter(
      (card) =>
        card.anchor.kind === "message" ||
        (snapshotId && card.anchor.kind === "snapshot" && card.anchor.contentSnapshotId === snapshotId),
    );
    if (relevantCitations.length === 0) {
      setMeasurements((current) => (current.length === 0 ? current : []));
      return;
    }

    const hostRect = container.getBoundingClientRect();
    const scrollLeft = container.scrollLeft;
    const scrollTop = container.scrollTop;
    const next: PinMeasurement[] = [];

    citations.forEach((card, index) => {
      const range =
        card.anchor.kind === "message"
          ? resolveMessageCitationRange(container, card)
          : snapshotId && card.anchor.kind === "snapshot" && card.anchor.contentSnapshotId === snapshotId
            ? resolveSnapshotCitationRange(container, card)
            : null;
      if (!range) return;
      const validRects = collectTextRangeRects(range);
      if (validRects.length === 0) return;

      const highlights: HighlightRectBox[] = validRects.map((rect) => ({
        top: rect.top - hostRect.top + scrollTop,
        left: rect.left - hostRect.left + scrollLeft,
        width: rect.width,
        height: rect.height,
      }));
      const last = highlights[highlights.length - 1]!;
      next.push({
        card,
        index: index + 1,
        highlights,
        pinTop: last.top,
        pinLeft: Math.min(last.left + last.width, Math.max(28, container.clientWidth - 18)),
      });
    });

    setMeasurements((current) => (arePinMeasurementsEqual(current, next) ? current : next));
  }, [containerRef, citations, snapshotId]);

  useLayoutEffect(() => {
    measure();
  }, [measure, messages, contentRevision]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => measure());
      observer.observe(container);
      // Observe the inner reading shell too so lazy-loaded images / font shifts re-measure pins
      // without attaching per-table horizontal scroll listeners (G14).
      const contentShell = container.querySelector<HTMLElement>(".reading-unit-shell");
      if (contentShell) observer.observe(contentShell);
    }
    const onResize = () => measure();
    window.addEventListener("resize", onResize);
    void document.fonts?.ready?.then(() => measure()).catch(() => {});
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", onResize);
    };
  }, [containerRef, measure]);

  if (measurements.length === 0) return null;

  return (
    <div className="cite-pins-layer" aria-hidden={false}>
      {measurements.map((item) => {
        const isFlashing = flashingCardId === item.card.id;
        return (
          <div key={item.card.id} className="cite-pin-group">
            {item.highlights.map((box, boxIdx) => (
              <span
                key={`${item.card.id}-h-${boxIdx}`}
                className={`cite-pin-highlight${isFlashing ? " is-flash" : ""}`}
                style={{
                  top: `${box.top}px`,
                  left: `${box.left}px`,
                  width: `${box.width}px`,
                  height: `${box.height}px`,
                }}
              />
            ))}
            <button
              type="button"
              data-cite-pin-id={item.card.id}
              className={`cite-pin${item.card.question.trim() ? " has-question" : ""}${item.card.status === "error" ? " is-error" : ""}`}
              style={{
                top: `${item.pinTop}px`,
                left: `${item.pinLeft}px`,
              }}
              aria-label={`编辑引用 ${item.index} 的问题`}
              title={item.card.question.trim() ? `引用 ${item.index}：${item.card.question}` : `引用 ${item.index}（点击补充问题）`}
              onClick={(event) => {
                const r = event.currentTarget.getBoundingClientRect();
                onOpenEditor(item.card.id, {
                  top: r.top,
                  bottom: r.bottom,
                  left: r.left,
                  right: r.right,
                });
              }}
            >
              <span className="cite-pin__num">{item.index}</span>
            </button>
          </div>
        );
      })}
    </div>
  );
}

/**
 * Measure client rects strictly from intersected Text nodes so multi-block selections
 * highlight only actual rendered glyphs and never trailing blank right-half areas of headings.
 */
function collectTextRangeRects(range: Range): DOMRect[] {
  if (range.startContainer === range.endContainer && range.startContainer.nodeType === Node.TEXT_NODE) {
    return Array.from(range.getClientRects()).filter((rect) => rect.width > 0.5 && rect.height > 0.5);
  }
  const ancestor = range.commonAncestorContainer;
  if (ancestor.nodeType === Node.TEXT_NODE) {
    return Array.from(range.getClientRects()).filter((rect) => rect.width > 0.5 && rect.height > 0.5);
  }
  const rects: DOMRect[] = [];
  const walker = document.createTreeWalker(ancestor, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest("[data-citation-marker], .reading__bilingual-orig, [hidden], script, style, .katex-mathml")) return NodeFilter.FILTER_REJECT;
      const value = (node as Text).data;
      if (!value || !value.trim()) return NodeFilter.FILTER_REJECT;
      return range.intersectsNode(node) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  let current = walker.nextNode();
  while (current) {
    const textNode = current as Text;
    const startOffset = textNode === range.startContainer ? range.startOffset : 0;
    const endOffset = textNode === range.endContainer ? range.endOffset : textNode.length;
    if (endOffset > startOffset) {
      const sub = document.createRange();
      sub.setStart(textNode, startOffset);
      sub.setEnd(textNode, endOffset);
      for (const rect of Array.from(sub.getClientRects())) {
        if (rect.width > 0.5 && rect.height > 0.5) rects.push(rect);
      }
    }
    current = walker.nextNode();
  }
  return rects;
}

/** Locate the live DOM Range of a cited text span inside an active card's message body. */
export function resolveMessageCitationRange(container: HTMLElement, card: CitationDraft): Range | null {
  if (card.anchor.kind !== "message") return null;
  const article = container.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(card.anchor.messageId)}"] .direct-message__body`);
  if (!article) return null;

  const exact = card.text;
  if (!exact) return null;

  const blockEls = Array.from(article.querySelectorAll<HTMLElement>("[data-block-id]"));
  const candidateRoots: HTMLElement[] = [];
  const startId = messageContentBlockId(card.anchor.messageId, card.anchor.blockOrdinal);
  const startIdx = blockEls.findIndex((el) => el.dataset.blockId === startId);
  if (startIdx >= 0) {
    for (let i = startIdx; i < blockEls.length; i += 1) {
      const textHost = blockEls[i]!.querySelector<HTMLElement>("[data-block-text]") ?? blockEls[i]!;
      candidateRoots.push(textHost);
    }
  }

  const fromRoots = findExactTextRangeInRoots(candidateRoots.length ? candidateRoots : [article], exact);
  if (fromRoots) return fromRoots;
  return candidateRoots.length ? findExactTextRangeInRoots([article], exact) : null;
}

/** Locate the live DOM Range of a cited text span inside a snapshot reading article. */
export function resolveSnapshotCitationRange(container: HTMLElement, card: CitationDraft): Range | null {
  const anchor = card.anchor;
  if (anchor.kind !== "snapshot") return null;
  const article = container.querySelector<HTMLElement>(
    `[data-content-kind="snapshot"][data-content-snapshot-id="${CSS.escape(anchor.contentSnapshotId)}"]`,
  );
  if (!article) return null;

  const exact = card.text;
  if (!exact) return null;

  const blockEls = Array.from(article.querySelectorAll<HTMLElement>("[data-block-id]"));
  const candidateRoots: HTMLElement[] = [];
  const startIdx = blockEls.findIndex((el) => el.dataset.blockId === anchor.blockId);
  if (startIdx >= 0) {
    const endBlockId = anchor.endBlockId;
    const endIdx = endBlockId ? blockEls.findIndex((el, i) => i >= startIdx && el.dataset.blockId === endBlockId) : -1;
    const limitIdx = endIdx >= startIdx ? endIdx : blockEls.length - 1;
    for (let i = startIdx; i <= limitIdx; i += 1) {
      const textHost = blockEls[i]!.querySelector<HTMLElement>("[data-block-text]") ?? blockEls[i]!;
      candidateRoots.push(textHost);
    }
  }

  const fromRoots = findExactTextRangeInRoots(candidateRoots.length ? candidateRoots : [article], exact);
  if (fromRoots) return fromRoots;
  return candidateRoots.length ? findExactTextRangeInRoots([article], exact) : null;
}

function findExactTextRangeInRoots(roots: readonly HTMLElement[], target: string): Range | null {
  if (!target.trim()) return null;
  const segments: Array<{ node: Text; start: number; end: number }> = [];
  let full = "";

  for (let r = 0; r < roots.length; r += 1) {
    const root = roots[r]!;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (parent.closest("[data-citation-marker], .reading__bilingual-orig, [hidden], script, style")) return NodeFilter.FILTER_REJECT;
        return node.textContent ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      },
    });
    let current = walker.nextNode();
    let rootHadText = false;
    while (current) {
      const textNode = current as Text;
      const value = textNode.textContent ?? "";
      if (value.length > 0) {
        if (!rootHadText && full.length > 0) {
          full += "\n";
        }
        rootHadText = true;
        const start = full.length;
        full += value;
        segments.push({ node: textNode, start, end: full.length });
      }
      current = walker.nextNode();
    }
  }

  let matchIndex = full.indexOf(target);
  let matchLength = target.length;

  if (matchIndex === -1) {
    // Fallback for normalized whitespace across paragraph boundaries (\n\n vs \n).
    const collapsedTarget = target.replace(/\s+/g, " ").trim();
    if (!collapsedTarget) return null;
    const map: number[] = [];
    let collapsed = "";
    let prevSpace = true;
    for (let i = 0; i < full.length; i += 1) {
      const ch = full[i]!;
      const isSpace = /\s/.test(ch);
      if (isSpace) {
        if (!prevSpace) {
          collapsed += " ";
          map.push(i);
          prevSpace = true;
        }
      } else {
        collapsed += ch;
        map.push(i);
        prevSpace = false;
      }
    }
    const cIdx = collapsed.indexOf(collapsedTarget);
    if (cIdx === -1) return null;
    matchIndex = map[cIdx]!;
    const lastCollapsedIdx = cIdx + collapsedTarget.length - 1;
    matchLength = (map[lastCollapsedIdx] ?? matchIndex) - matchIndex + 1;
  }

  const matchEnd = matchIndex + matchLength;
  const startSeg = segments.find((seg) => matchIndex >= seg.start && matchIndex <= seg.end && seg.end > seg.start);
  const endSeg = [...segments].reverse().find((seg) => matchEnd >= seg.start && matchEnd <= seg.end && seg.end > seg.start);
  if (!startSeg || !endSeg) return null;

  const range = document.createRange();
  range.setStart(startSeg.node, Math.max(0, Math.min(startSeg.node.length, matchIndex - startSeg.start)));
  range.setEnd(endSeg.node, Math.max(0, Math.min(endSeg.node.length, matchEnd - endSeg.start)));
  return range;
}
