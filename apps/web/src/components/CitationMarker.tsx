import { createPortal } from "react-dom";
import type { ResearchCitationRecord, ResearchGroundingSourceRecord } from "@clew/capture-contracts";
import { SourceCard } from "./SourceCard";
import { useHoverCard } from "../hooks/useHoverCard";
import { requestGroundingSourceReveal } from "./grounding-source-navigation";
import type { RenderedLocalCitation } from "./local-material-citation";

interface WebCitationMarkerProps {
  index: number;
  citation: ResearchCitationRecord;
  source?: ResearchGroundingSourceRecord;
}

interface LocalCitationMarkerProps {
  index: number;
  localCitation: RenderedLocalCitation;
  href: string;
}

export type CitationMarkerProps = WebCitationMarkerProps | LocalCitationMarkerProps;

/** 可悬停的行内引用角标。数字由 CSS ::after 绘制，元素文本为空，不进入选区 textContent。 */
export function CitationMarker(props: CitationMarkerProps) {
  if ("localCitation" in props) return <LocalCitationMarker {...props} />;
  return <WebCitationMarker {...props} />;
}

function LocalCitationMarker({ index, localCitation, href }: LocalCitationMarkerProps) {
  const label = `打开本地材料 ${index}：${localCitation.materialTitle}`;
  return (
    <a
      href={href}
      className="citation-marker citation-marker--local"
      aria-label={label}
      title={label}
      data-citation-kind="local-material"
    >
      <sup data-citation-marker aria-hidden="true" data-citation-index={index} />
    </a>
  );
}

function safeHttpUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

function WebCitationMarker({ index, citation, source }: WebCitationMarkerProps) {
  const title = source?.title || "来源记录已失效";
  const safeUrl = safeHttpUrl(source?.url);
  const label = safeUrl ? `打开来源 ${index}：${title}` : `查看来源 ${index}：${title}`;
  const { state, anchorRef, overlayRef, open: showCard, openForFocus: showCardForFocus, close: hideCard } = useHoverCard();
  const marker = <sup data-citation-marker aria-hidden="true" data-citation-index={index} />;
  const anchor = safeUrl ? (
    <a
      ref={anchorRef as React.Ref<HTMLAnchorElement>}
      href={safeUrl}
      target="_blank"
      rel="noopener noreferrer"
      className="citation-marker"
      aria-label={label}
      title={label}
      onMouseEnter={showCard}
      onMouseLeave={hideCard}
      onFocus={showCardForFocus}
      onBlur={hideCard}
    >
      {marker}
    </a>
  ) : (
    <a
      ref={anchorRef as React.Ref<HTMLAnchorElement>}
      href={`#grounding-source-${citation.sourceId}`}
      className="citation-marker"
      aria-label={label}
      title={label}
      onMouseEnter={showCard}
      onMouseLeave={hideCard}
      onFocus={showCardForFocus}
      onBlur={hideCard}
      onClick={(event) => {
        event.preventDefault();
        requestGroundingSourceReveal(citation.sourceId);
      }}
    >
      {marker}
    </a>
  );
  return (
    <>
      {anchor}
      {state.open && source
        ? createPortal(
            <SourceCard source={source} index={index} top={state.top} left={state.left} placement={state.placement} overlayRef={overlayRef} onClose={hideCard} onEnter={showCard} onLeave={hideCard} />,
            document.body,
          )
        : null}
    </>
  );
}
