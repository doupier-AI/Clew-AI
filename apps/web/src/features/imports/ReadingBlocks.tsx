import { researchContentIsMarkdown, type ResearchContentBlock } from "@clew/capture-contracts";
import { memo, useMemo, type ReactNode } from "react";
import { MarkdownContent, type RenderedTermMarker } from "../../components/MarkdownContent";
import type { MarkdownVisibleHighlight } from "../../components/markdown-projection";
import { HighlightedText } from "../selection/HighlightedText";
import { markdownSourceHighlightRanges } from "../selection/selection-highlight";

interface Highlight {
  blockId: string;
  start: number;
  end: number;
  ranges?: Array<{ blockId: string; start: number; end: number }>;
}

const EMPTY_TERMS: readonly RenderedTermMarker[] = [];
const EMPTY_HIGHLIGHTS: readonly MarkdownVisibleHighlight[] = [];

type ReadingSegment =
  | { kind: "block"; block: ResearchContentBlock }
  | { kind: "table"; tableId: string; firstCell: ResearchContentBlock; cells: ResearchContentBlock[] };

function sameTermList(left: readonly RenderedTermMarker[], right: readonly RenderedTermMarker[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (
      a.text !== b.text ||
      a.blockOrdinal !== b.blockOrdinal ||
      a.startOffset !== b.startOffset ||
      a.endOffset !== b.endOffset ||
      a.renderedStartOffset !== b.renderedStartOffset ||
      a.renderedEndOffset !== b.renderedEndOffset ||
      a.category !== b.category ||
      a.markerKind !== b.markerKind ||
      a.hasNode !== b.hasNode ||
      a.explanationStatus !== b.explanationStatus ||
      a.canonicalName !== b.canonicalName ||
      a.mentionId !== b.mentionId
    ) {
      return false;
    }
  }
  return true;
}

function blockAttributes(block: ResearchContentBlock) {
  return {
    id: `reading-block-${block.ordinal}`,
    "data-block-id": block.id,
    "data-block-source": block.text,
    "data-block-format": researchContentIsMarkdown(block) ? "markdown" : "text",
    tabIndex: -1,
  } as const;
}

interface ReadingBlockBodyProps {
  block: ResearchContentBlock;
  rangeStart?: number;
  rangeEnd?: number;
  blockTerms: readonly RenderedTermMarker[];
  resourceBaseUrl?: string;
  captionText?: string;
}

const ReadingBlockBody = memo(
  function ReadingBlockBody({
    block,
    rangeStart,
    rangeEnd,
    blockTerms,
    resourceBaseUrl,
    captionText,
  }: ReadingBlockBodyProps) {
    const isMarkdown = researchContentIsMarkdown(block);
    const documentImages = useMemo(() => {
      if (!resourceBaseUrl || !block.images?.length) return undefined;
      const inlineImages = block.images.filter((image) => image.inlineToken);
      if (inlineImages.length === 0) return undefined;
      return new Map(
        inlineImages.map((image) => [
          `clew-resource/${image.resourceId}`,
          {
            url: `${resourceBaseUrl}/${encodeURIComponent(image.resourceId)}`,
            width: image.width,
            height: image.height,
          },
        ]),
      );
    }, [block.images, resourceBaseUrl]);

    const highlights = useMemo(() => {
      if (rangeStart === undefined || rangeEnd === undefined || !isMarkdown) return EMPTY_HIGHLIGHTS;
      return markdownSourceHighlightRanges(block.text, rangeStart, rangeEnd);
    }, [block.text, isMarkdown, rangeEnd, rangeStart]);

    const standaloneImages = useMemo(
      () => block.images?.filter((image) => !image.inlineToken) ?? [],
      [block.images],
    );

    const textNode =
      block.structureKind === "image"
        ? null
        : isMarkdown ? (
            <div className="reading__markdown" data-block-text>
              <MarkdownContent
                text={block.text}
                terms={blockTerms}
                termMarkerMode="passive"
                documentImages={documentImages}
                highlights={highlights}
              />
            </div>
          ) : (() => {
            const text = renderPlainTextWithHighlightAndTerms(block.text, blockTerms, rangeStart, rangeEnd);
            return block.anchor.kind === "docx" && block.anchor.blockType === "heading" ? (
              <h2 className="reading__heading" data-block-text>{text}</h2>
            ) : (
              <p className="reading__text" data-block-text>{text}</p>
            );
          })();

    return (
      <>
        {textNode}
        {standaloneImages.map((image) =>
          resourceBaseUrl ? (
            <img
              key={image.resourceId}
              className="reading__image"
              loading="lazy"
              src={`${resourceBaseUrl}/${encodeURIComponent(image.resourceId)}`}
              width={image.width}
              height={image.height}
              alt={captionText ?? "文档图片"}
            />
          ) : (
            <p key={image.resourceId} role="status">图片资源不可用</p>
          ),
        )}
      </>
    );
  },
  (prev, next) =>
    prev.block === next.block &&
    prev.rangeStart === next.rangeStart &&
    prev.rangeEnd === next.rangeEnd &&
    prev.resourceBaseUrl === next.resourceBaseUrl &&
    prev.captionText === next.captionText &&
    sameTermList(prev.blockTerms, next.blockTerms),
);

interface ReadingBlockSectionProps extends ReadingBlockBodyProps {
  bilingualOriginal?: ResearchContentBlock;
}

const ReadingBlockSection = memo(
  function ReadingBlockSection({
    block,
    rangeStart,
    rangeEnd,
    blockTerms,
    resourceBaseUrl,
    captionText,
    bilingualOriginal,
  }: ReadingBlockSectionProps) {
    const showBilingual = Boolean(
      bilingualOriginal &&
        block.structureKind !== "image" &&
        bilingualOriginal.structureKind !== "image" &&
        bilingualOriginal.text.trim() &&
        bilingualOriginal.text.trim() !== block.text.trim(),
    );
    return (
      <section {...blockAttributes(block)} className="reading__block">
        <ReadingBlockBody
          block={block}
          rangeStart={rangeStart}
          rangeEnd={rangeEnd}
          blockTerms={blockTerms}
          resourceBaseUrl={resourceBaseUrl}
          captionText={captionText}
        />
        {showBilingual ? (
          <p
            className={
              isBilingualHeading(bilingualOriginal!)
                ? "reading__bilingual-orig reading__bilingual-orig--heading"
                : "reading__bilingual-orig"
            }
            aria-label="对应原文"
          >
            {formatBilingualOriginal(bilingualOriginal!)}
          </p>
        ) : null}
      </section>
    );
  },
  (prev, next) =>
    prev.block === next.block &&
    prev.rangeStart === next.rangeStart &&
    prev.rangeEnd === next.rangeEnd &&
    prev.resourceBaseUrl === next.resourceBaseUrl &&
    prev.captionText === next.captionText &&
    prev.bilingualOriginal === next.bilingualOriginal &&
    sameTermList(prev.blockTerms, next.blockTerms),
);

export const ReadingBlocks = memo(function ReadingBlocks({
  blocks,
  highlight,
  terms = EMPTY_TERMS,
  resourceBaseUrl,
  bilingualOriginals,
}: {
  blocks: ResearchContentBlock[];
  highlight?: Highlight;
  terms?: readonly RenderedTermMarker[];
  resourceBaseUrl?: string;
  bilingualOriginals?: ReadonlyMap<number, ResearchContentBlock>;
}) {
  const segments = useMemo<ReadingSegment[]>(() => {
    const output: ReadingSegment[] = [];
    for (let index = 0; index < blocks.length;) {
      const block = blocks[index]!;
      if (!block.tableCell) {
        output.push({ kind: "block", block });
        index += 1;
        continue;
      }
      const tableId = block.tableCell.tableId;
      const cells: ResearchContentBlock[] = [];
      while (index < blocks.length && blocks[index]!.tableCell?.tableId === tableId) {
        cells.push(blocks[index++]!);
      }
      output.push({ kind: "table", tableId, firstCell: block, cells });
    }
    return output;
  }, [blocks]);

  const captionByTargetId = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of blocks) {
      if (item.captionFor?.id && !map.has(item.captionFor.id)) {
        map.set(item.captionFor.id, item.text);
      }
    }
    return map;
  }, [blocks]);

  const highlightByBlockId = useMemo(() => {
    const map = new Map<string, { start: number; end: number }>();
    if (!highlight) return map;
    if (highlight.ranges) {
      for (const range of highlight.ranges) {
        if (!map.has(range.blockId)) {
          map.set(range.blockId, { start: range.start, end: range.end });
        }
      }
    } else {
      map.set(highlight.blockId, { start: highlight.start, end: highlight.end });
    }
    return map;
  }, [highlight]);

  const termsByOrdinal = useMemo(() => {
    const map = new Map<number, RenderedTermMarker[]>();
    for (const term of terms) {
      let list = map.get(term.blockOrdinal);
      if (!list) {
        list = [];
        map.set(term.blockOrdinal, list);
      }
      list.push(term);
    }
    return map;
  }, [terms]);

  return (
    <>
      {segments.map((segment) => {
        if (segment.kind === "block") {
          const { block } = segment;
          const range = highlightByBlockId.get(block.id);
          return (
            <ReadingBlockSection
              key={block.id}
              block={block}
              rangeStart={range?.start}
              rangeEnd={range?.end}
              blockTerms={termsByOrdinal.get(block.ordinal) ?? EMPTY_TERMS}
              resourceBaseUrl={resourceBaseUrl}
              captionText={captionByTargetId.get(block.id)}
              bilingualOriginal={bilingualOriginals?.get(block.ordinal)}
            />
          );
        }

        const { tableId, firstCell, cells } = segment;
        return (
          <section className="reading__block" key={tableId}>
            {firstCell.tableCell!.continuesPrevious ? <p className="reading__anchor">续表</p> : null}
            <div className="reading__table-scroll" role="region" aria-label="文档表格" tabIndex={0}>
              <table className="reading__table">
                <tbody>
                  {Array.from({ length: firstCell.tableCell!.rows }, (_, row) => (
                    <tr key={row}>
                      {cells
                        .filter((cell) => cell.tableCell!.row === row)
                        .map((cell) => {
                          const info = cell.tableCell!;
                          const Tag = info.header ? "th" : "td";
                          const range = highlightByBlockId.get(cell.id);
                          return (
                            <Tag
                              {...blockAttributes(cell)}
                              key={cell.id}
                              rowSpan={info.rowSpan}
                              colSpan={info.colSpan}
                              title={info.state === "not-emitted" ? "原解析结果未提供此单元格" : undefined}
                            >
                              <ReadingBlockBody
                                block={cell}
                                rangeStart={range?.start}
                                rangeEnd={range?.end}
                                blockTerms={termsByOrdinal.get(cell.ordinal) ?? EMPTY_TERMS}
                                resourceBaseUrl={resourceBaseUrl}
                                captionText={captionByTargetId.get(cell.id)}
                              />
                            </Tag>
                          );
                        })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        );
      })}
    </>
  );
});

function validPlainTerms(text: string, terms: readonly RenderedTermMarker[]): RenderedTermMarker[] {
  const sorted = [...terms]
    .filter(
      (term) =>
        term.startOffset >= 0 &&
        term.endOffset > term.startOffset &&
        term.endOffset <= text.length &&
        text.slice(term.startOffset, term.endOffset) === term.text,
    )
    .sort((a, b) => a.startOffset - b.startOffset || a.endOffset - b.endOffset);
  const nonOverlapping: RenderedTermMarker[] = [];
  let offset = 0;
  for (const term of sorted) {
    if (term.startOffset < offset) continue;
    nonOverlapping.push(term);
    offset = term.endOffset;
  }
  return nonOverlapping;
}

function renderTermMarkerSpan(term: RenderedTermMarker, children: ReactNode): ReactNode {
  const statusClass =
    term.explanationStatus === "pending"
      ? " term-marker--explaining"
      : term.explanationStatus === "completed"
        ? " term-marker--explained"
        : term.explanationStatus === "failed"
          ? " term-marker--explain-failed"
          : "";
  const nodeClass = term.hasNode ? " term-marker--has-node" : "";
  return (
    <span
      key={`${term.blockOrdinal}:${term.startOffset}:${term.endOffset}`}
      className={`term-marker term-marker--${term.markerKind ?? "concept"}${nodeClass}${statusClass}`}
      data-term-marker
      data-term-kind={term.markerKind ?? "concept"}
      data-term-block-ordinal={term.blockOrdinal}
      data-term-start-offset={term.startOffset}
      data-term-end-offset={term.endOffset}
      data-term-text={term.text}
      tabIndex={0}
    >
      {children}
    </span>
  );
}

function renderPlainSliceWithTerms(
  text: string,
  sliceStart: number,
  sliceEnd: number,
  terms: readonly RenderedTermMarker[],
): ReactNode {
  const output: ReactNode[] = [];
  let offset = sliceStart;
  for (const term of terms) {
    if (term.startOffset < sliceStart || term.endOffset > sliceEnd) continue;
    if (term.startOffset < offset) continue;
    if (term.startOffset > offset) output.push(text.slice(offset, term.startOffset));
    output.push(renderTermMarkerSpan(term, term.text));
    offset = term.endOffset;
  }
  if (offset < sliceEnd) output.push(text.slice(offset, sliceEnd));
  return output;
}

/**
 * Render plain-text blocks so selection highlights (`<mark data-selection-mark>`) and
 * weak markers (`[data-term-marker]`) coexist seamlessly without hiding sibling markers.
 */
function renderPlainTextWithHighlightAndTerms(
  text: string,
  terms: readonly RenderedTermMarker[],
  rangeStart?: number,
  rangeEnd?: number,
): ReactNode {
  const valid = terms.length > 0 ? validPlainTerms(text, terms) : [];
  if (rangeStart === undefined || rangeEnd === undefined) {
    return valid.length > 0 ? renderPlainSliceWithTerms(text, 0, text.length, valid) : text;
  }

  const hlStart = Math.max(0, Math.min(text.length, rangeStart));
  const hlEnd = Math.max(hlStart, Math.min(text.length, rangeEnd));
  if (hlEnd <= hlStart) {
    return valid.length > 0 ? renderPlainSliceWithTerms(text, 0, text.length, valid) : text;
  }

  if (valid.length === 0) {
    return <HighlightedText text={text} start={hlStart} end={hlEnd} />;
  }

  // Fast path: no term straddles hlStart or hlEnd -> keep a single contiguous <mark data-selection-mark>.
  const straddlesBoundary = valid.some(
    (term) =>
      (term.startOffset < hlStart && term.endOffset > hlStart) ||
      (term.startOffset < hlEnd && term.endOffset > hlEnd),
  );
  if (!straddlesBoundary) {
    return (
      <>
        {hlStart > 0 ? renderPlainSliceWithTerms(text, 0, hlStart, valid) : null}
        <mark className="selection-mark" data-selection-mark>
          {renderPlainSliceWithTerms(text, hlStart, hlEnd, valid)}
        </mark>
        {hlEnd < text.length ? renderPlainSliceWithTerms(text, hlEnd, text.length, valid) : null}
      </>
    );
  }

  // Partial overlap path: preserve every term span and wrap overlapping slices with <mark data-selection-mark>.
  const output: ReactNode[] = [];
  let cursor = 0;
  const pushPlain = (from: number, to: number) => {
    if (to <= from) return;
    const overlapStart = Math.max(from, hlStart);
    const overlapEnd = Math.min(to, hlEnd);
    if (overlapEnd <= overlapStart) {
      output.push(text.slice(from, to));
      return;
    }
    if (overlapStart > from) output.push(text.slice(from, overlapStart));
    output.push(
      <mark key={`hl:${overlapStart}:${overlapEnd}`} className="selection-mark" data-selection-mark>
        {text.slice(overlapStart, overlapEnd)}
      </mark>,
    );
    if (to > overlapEnd) output.push(text.slice(overlapEnd, to));
  };

  for (const term of valid) {
    if (term.startOffset > cursor) pushPlain(cursor, term.startOffset);
    const overlapStart = Math.max(term.startOffset, hlStart);
    const overlapEnd = Math.min(term.endOffset, hlEnd);
    if (overlapEnd <= overlapStart) {
      output.push(renderTermMarkerSpan(term, term.text));
    } else {
      const inner: ReactNode[] = [];
      if (overlapStart > term.startOffset) inner.push(text.slice(term.startOffset, overlapStart));
      inner.push(
        <mark key={`hl-term:${overlapStart}:${overlapEnd}`} className="selection-mark" data-selection-mark>
          {text.slice(overlapStart, overlapEnd)}
        </mark>,
      );
      if (term.endOffset > overlapEnd) inner.push(text.slice(overlapEnd, term.endOffset));
      output.push(renderTermMarkerSpan(term, inner));
    }
    cursor = term.endOffset;
  }
  if (cursor < text.length) pushPlain(cursor, text.length);
  return output;
}

function isBilingualHeading(block: ResearchContentBlock): boolean {
  return (
    block.structureKind === "heading" ||
    (block.anchor.kind === "markdown" && block.anchor.blockType === "heading") ||
    (block.anchor.kind === "docx" && block.anchor.blockType === "heading") ||
    /^\s*#{1,6}\s+/.test(block.text)
  );
}

function formatBilingualOriginal(block: ResearchContentBlock): string {
  const unescaped = block.text.replace(/\\([\\`*_[\]<>#$|])/g, "$1");
  return isBilingualHeading(block) ? unescaped.replace(/^\s*#{1,6}\s+/, "") : unescaped;
}
