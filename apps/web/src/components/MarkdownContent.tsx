import { isValidElement, memo, type ReactNode, useMemo, useRef } from "react";
import "katex/dist/katex.min.css";
import { normalizeBodyContent, type ResearchGroundingSourceRecord, type TermMarker } from "@clew/capture-contracts";
import { projectMarkdownDocument } from "@clew/markdown-projection";
import { CitationMarker } from "./CitationMarker";
import { localMaterialCitationHref, type RenderedLocalCitation } from "./local-material-citation";
import { buildCitationIndex, buildSourceMap } from "../features/research-session/citation-utils";
import type { RenderedCitationRecord } from "../features/research-session/citation-utils";
import {
  MarkdownRenderContext,
  projectMarkdownReactFromProjection,
  projectMarkdownVisibleTextFromProjection,
  projectSourceRangeToDomRanges,
  renderMarkdownVisibleAnnotations,
  renderMarkdownVisibleHighlights,
  type MarkdownRenderContextValue,
  type MarkdownVisibleHighlight,
  type MarkdownVisibleTerm,
} from "./markdown-projection";
import { MarkdownCell, MarkdownPre, MarkdownTable } from "./RichMarkdownBlocks";

export { MarkdownRenderContext, type MarkdownRenderContextValue };

export interface MarkdownDocumentImage {
  url: string;
  width?: number;
  height?: number;
}

export interface MarkdownContentProps {
  text: string;
  sources?: readonly ResearchGroundingSourceRecord[];
  citations?: readonly RenderedCitationRecord[];
  /** Local-material sidecar citations. They deliberately do not share web-source records. */
  localCitations?: readonly RenderedLocalCitation[];
  /** Required only when localCitations are rendered. */
  localCitationSessionId?: string;
  terms?: readonly RenderedTermMarker[];
  /** 正式回答使用可选取的文本入口；旧预览表面保留 button。 */
  termMarkerMode?: "interactive" | "passive";
  variant?: "message" | "insight";
  /** 当前内容是否仍在流式生成中；经稳定 Context 下传，避免重建 components 映射。 */
  isStreaming?: boolean;
  className?: string;
  /**
   * 语义卡片标题锚点 id。设置后，正文中第一个标题元素被提升为卡片标题
   * （挂 slice-card__title 样式与该 id，供章节导航 scrollIntoView 定位），
   * 其余标题保持默认样式。标题字符仍在正文文本内，选区/术语偏移不受影响。
   */
  titleAnchorId?: string;
  /** 同一页面存在多条消息时，用稳定消息 id 隔离页内锚点，避免同名标题跳到其他消息。 */
  anchorScope?: string;
  /** Source offsets in this parser input; navigation identities include the body version. */
  headingAnchors?: ReadonlyMap<number, string>;
  headingLinks?: ReadonlyMap<string, string>;
  /** 已投影到 Markdown 可见文字空间的只读定位范围。 */
  highlights?: readonly MarkdownVisibleHighlight[];
  explanationHighlights?: readonly MarkdownVisibleHighlight[];
  /** Only program-owned document resources may load images. Keys are source placeholders. */
  documentImages?: ReadonlyMap<string, MarkdownDocumentImage>;
}

/** 合并渲染多个正文块时的视图偏移；持久化锚点仍保留在 TermMarker 原字段。 */
export type RenderedTermMarker = TermMarker & {
  renderedStartOffset?: number;
  renderedEndOffset?: number;
  hasNode?: boolean;
  explanationStatus?: "pending" | "completed" | "failed";
};

const EMPTY_MARKDOWN_PROJECTION = { text: "", citationBoundaries: [] } as const;
const EMPTY_SOURCES: readonly ResearchGroundingSourceRecord[] = [];
const EMPTY_CITATIONS: readonly RenderedCitationRecord[] = [];
const EMPTY_LOCAL_CITATIONS: readonly RenderedLocalCitation[] = [];
const EMPTY_TERMS: readonly RenderedTermMarker[] = [];
const EMPTY_HIGHLIGHTS: readonly MarkdownVisibleHighlight[] = [];
const EMPTY_VISIBLE_TERMS: readonly MarkdownVisibleTerm[] = [];

/**
 * 把 AI 生成的 Markdown 文本渲染为安全 HTML。
 * - 安全白名单（原始 HTML 经安全投影移除，不开启 rehype-raw）
 * - 引用只按当前正文版本的稳定旁路范围插入，不读取正文控制串
 * - variant="insight" 用于术语预览和推理摘要等紧凑辅助内容
 */
export const MarkdownContent = memo(function MarkdownContent({
  text: source,
  sources = EMPTY_SOURCES,
  citations = EMPTY_CITATIONS,
  localCitations = EMPTY_LOCAL_CITATIONS,
  localCitationSessionId,
  terms = EMPTY_TERMS,
  termMarkerMode = "interactive",
  variant = "message",
  isStreaming = false,
  className,
  titleAnchorId,
  anchorScope,
  headingAnchors,
  headingLinks,
  highlights = EMPTY_HIGHLIGHTS,
  explanationHighlights = EMPTY_HIGHLIGHTS,
  documentImages,
}: MarkdownContentProps) {
  const text = useMemo(() => normalizeBodyContent(source), [source]);
  const sourceById = useMemo(() => buildSourceMap(sources), [sources]);
  const citationIndexById = useMemo(() => buildCitationIndex(citations), [citations]);
  // 仅提升"第一个"标题为卡片标题；用 ref 计数，每次共享投影渲染前重置。
  const promotedTitleRef = useRef(false);
  promotedTitleRef.current = false;
  const headingLinksRef = useRef(headingLinks);
  headingLinksRef.current = headingLinks;

  const rootClass = variant === "insight" ? "markdown-content markdown-content--insight" : "markdown-content";
  const needsProjection = highlights.length > 0 || terms.length > 0 || citations.length > 0 || localCitations.length > 0;
  const documentProjection = useMemo(() => projectMarkdownDocument(text), [text]);
  const projection = useMemo(
    () => (needsProjection ? projectMarkdownVisibleTextFromProjection(documentProjection) : EMPTY_MARKDOWN_PROJECTION),
    [needsProjection, documentProjection],
  );
  const locationProjection =
    terms.length === 0 && citations.length === 0 && localCitations.length === 0 ? undefined : documentProjection;
  const validHighlights = useMemo(() => {
    if (highlights.length === 0) return EMPTY_HIGHLIGHTS;
    return highlights.filter((highlight) =>
      Number.isSafeInteger(highlight.start) &&
      Number.isSafeInteger(highlight.end) &&
      highlight.start >= 0 &&
      highlight.end > highlight.start &&
      highlight.end <= projection.text.length &&
      projection.text.slice(highlight.start, highlight.end) === highlight.exact,
    );
  }, [highlights, projection.text]);
  const visibleTerms = useMemo(() => {
    if (terms.length === 0 || !locationProjection) return EMPTY_VISIBLE_TERMS;
    return terms
      .filter((term) => isValidTermMarker(text, term))
      .sort((left, right) => renderedStart(left) - renderedStart(right) || renderedEnd(left) - renderedEnd(right))
      .flatMap<MarkdownVisibleTerm>((term) => {
        const domRanges = projectSourceRangeToDomRanges(
          locationProjection,
          projection.text,
          renderedStart(term),
          renderedEnd(term),
        );
        if (!domRanges.length) return [];
        for (let i = 1; i < domRanges.length; i += 1) {
          if (domRanges[i]!.start !== domRanges[i - 1]!.end) return [];
        }
        return [{
          start: domRanges[0]!.start,
          end: domRanges.at(-1)!.end,
          text: term.text,
          category: term.category,
          markerKind: term.markerKind ?? "concept",
          hasNode: term.hasNode,
          explanationStatus: term.explanationStatus,
          blockOrdinal: term.blockOrdinal,
          sourceStartOffset: term.startOffset,
          sourceEndOffset: term.endOffset,
        }];
      });
  }, [locationProjection, projection.text, terms, text]);
  const components = useMemo(() => ({
    // 产品安全边界不加载模型或正文提供的任意远程图片；保留可读、可复制的替代文字。
    img: ({ alt, src }: React.ImgHTMLAttributes<HTMLImageElement>): ReactNode => {
      const image = src ? documentImages?.get(src) : undefined;
      if (image) {
        return (
          <img
            src={image.url}
            alt={alt ?? "图片"}
            width={image.width}
            height={image.height}
            loading="lazy"
            style={{ maxWidth: "100%", height: "auto" }}
          />
        );
      }
      return alt ? <span className="markdown-image-fallback">{`[图片：${alt}]`}</span> : null;
    },
    pre: MarkdownPre,
    table: MarkdownTable,
    td: MarkdownCell,
    a: buildMarkdownAnchor(anchorScope, headingLinksRef),
    ...buildHeadingComponents({ titleAnchorId, anchorScope, promotedRef: promotedTitleRef }),
  } as Record<string, React.ComponentType<any>>), [anchorScope, titleAnchorId, documentImages]);
  const markdownTree = useMemo(
    () => projectMarkdownReactFromProjection(documentProjection, components, headingAnchors).tree,
    [documentProjection, components, headingAnchors],
  );
  const citationAnnotations = useMemo(() => {
    if (citations.length === 0 || !locationProjection) return [];
    return citations.flatMap((citation) => {
      if (citation.renderedStartOffset < 0
        || citation.renderedEndOffset <= citation.renderedStartOffset
        || citation.renderedEndOffset > text.length) return [];
      const lastRange = projectSourceRangeToDomRanges(
        locationProjection,
        projection.text,
        citation.renderedStartOffset,
        citation.renderedEndOffset,
      ).at(-1);
      if (!lastRange) return [];
      const source = sourceById.get(citation.sourceId);
      // 过滤后的来源可能只剩 2、5、7；可用来源沿用原始序号。来源记录失效时
      // 使用当前消息内的稳定引用序号，并通过来源区给出明确降级说明。
      const index = source?.ordinal ?? citation.displayIndex ?? citationIndexById.get(citation.id) ?? 1;
      return [{
        offset: lastRange.end,
        key: `citation-marker-${citation.id}`,
        node: <CitationMarker index={index} citation={citation} source={source} />,
      }];
    });
  }, [citationIndexById, citations, locationProjection, projection.text, sourceById, text.length]);
  const localCitationAnnotations = useMemo(() => {
    if (!localCitationSessionId || localCitations.length === 0 || !locationProjection) return [];
    return localCitations.flatMap((citation, localIndex) => {
      if (citation.renderedStartOffset < 0
        || citation.renderedEndOffset <= citation.renderedStartOffset
        || citation.renderedEndOffset > text.length) return [];
      const lastRange = projectSourceRangeToDomRanges(
        locationProjection,
        projection.text,
        citation.renderedStartOffset,
        citation.renderedEndOffset,
      ).at(-1);
      if (!lastRange) return [];
      const index = citation.displayIndex ?? localIndex + 1;
      return [{
        offset: lastRange.end,
        key: `local-material-citation-marker-${citation.id}`,
        node: <CitationMarker index={index} localCitation={citation} href={localMaterialCitationHref(localCitationSessionId, citation)} />,
      }];
    });
  }, [localCitationSessionId, localCitations, locationProjection, projection.text, text.length]);
  const annotatedTree = useMemo(
    () =>
      citationAnnotations.length === 0 && localCitationAnnotations.length === 0
        ? markdownTree
        : renderMarkdownVisibleAnnotations(markdownTree, [...citationAnnotations, ...localCitationAnnotations]),
    [markdownTree, citationAnnotations, localCitationAnnotations],
  );
  const highlightedTree = useMemo(
    () => renderMarkdownVisibleHighlights(annotatedTree, validHighlights, visibleTerms, termMarkerMode),
    [annotatedTree, validHighlights, visibleTerms, termMarkerMode],
  );
  const renderedTree = useMemo(
    () => renderMarkdownVisibleHighlights(highlightedTree, explanationHighlights),
    [highlightedTree, explanationHighlights],
  );

  const renderContext = useMemo<MarkdownRenderContextValue>(
    () => ({ isStreaming: Boolean(isStreaming), compact: variant === "insight" }),
    [isStreaming, variant],
  );

  return (
    <MarkdownRenderContext.Provider value={renderContext}>
      <div className={`${rootClass}${className ? ` ${className}` : ""}`}>
        {renderedTree}
      </div>
    </MarkdownRenderContext.Provider>
  );
});

/**
 * 生成 h1–h6 的稳定锚点。切片卡片正文存在 titleAnchorId 时，第一个标题仍提升为
 * 卡片标题并额外挂普通 Markdown 锚点；消息正文则用 anchorScope 隔离同名标题。
 */
function buildHeadingComponents(
  options: {
    titleAnchorId?: string;
    anchorScope?: string;
    promotedRef: { current: boolean };
  },
): Record<string, React.ComponentType<any>> {
  const makeRenderer = (Tag: "h1" | "h2" | "h3" | "h4" | "h5" | "h6") => {
    function MarkdownHeading({ children, ...rest }: React.HTMLAttributes<HTMLHeadingElement> & { children?: ReactNode }) {
      const slug = scopedHeadingId(markdownSlug(nodeText(children)), options.anchorScope);
      if (options.titleAnchorId && !options.promotedRef.current) {
        options.promotedRef.current = true;
        return (
          <Tag id={options.titleAnchorId} className="slice-card__title" {...rest}>
            {slug && slug !== options.titleAnchorId ? <span id={slug} aria-hidden="true" /> : null}
            {children}
          </Tag>
        );
      }
      return <Tag id={slug || undefined} {...rest}>{children}</Tag>;
    }
    return MarkdownHeading;
  };
  return {
    h1: makeRenderer("h1"),
    h2: makeRenderer("h2"),
    h3: makeRenderer("h3"),
    h4: makeRenderer("h4"),
    h5: makeRenderer("h5"),
    h6: makeRenderer("h6"),
  };
}

function buildMarkdownAnchor(anchorScope?: string, headingLinks?: { current: ReadonlyMap<string, string> | undefined }): React.ComponentType<any> {
  return function MarkdownAnchor({ href, children, ...rest }: React.AnchorHTMLAttributes<HTMLAnchorElement>) {
    if (typeof href !== "string" || !href.startsWith("#") || href === "#") {
      return <a href={href} {...rest}>{children}</a>;
    }
    let fragment = href.slice(1);
    try {
      fragment = decodeURIComponent(fragment);
    } catch {
      // Malformed escapes remain literal and are normalized below.
    }
    const target = headingLinks?.current?.get(markdownSlug(fragment)) ?? scopedHeadingId(markdownSlug(fragment), anchorScope);
    return <a href={target ? `#${target}` : href} {...rest}>{children}</a>;
  };
}

function scopedHeadingId(slug: string, scope?: string): string {
  if (!slug) return "";
  const safeScope = scope?.replace(/[^a-zA-Z0-9_-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return safeScope ? `${safeScope}-${slug}` : slug;
}

export function markdownSlug(value: string): string {
  return value
    .normalize("NFKC")
    .trim()
    .toLocaleLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^\p{Letter}\p{Mark}\p{Number}\p{Connector_Punctuation}-]/gu, "");
}

function nodeText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join("");
  if (!isValidElement<{ children?: ReactNode }>(node)) return "";
  return nodeText(node.props.children);
}

function isValidTermMarker(text: string, marker: RenderedTermMarker): boolean {
  const startOffset = renderedStart(marker);
  const endOffset = renderedEnd(marker);
  return (
    marker.text.length > 0 &&
    Number.isSafeInteger(startOffset) &&
    Number.isSafeInteger(endOffset) &&
    startOffset >= 0 &&
    endOffset > startOffset &&
    endOffset <= text.length &&
    text.slice(startOffset, endOffset) === marker.text
  );
}

function renderedStart(marker: RenderedTermMarker): number {
  return marker.renderedStartOffset ?? marker.startOffset;
}

function renderedEnd(marker: RenderedTermMarker): number {
  return marker.renderedEndOffset ?? marker.endOffset;
}
