import { useId } from "react";
import { knowledgeBodyVersion, knowledgeContentId, type KnowledgeSnapshot } from "@clew/capture-contracts";
import { MarkdownContent } from "../../components/MarkdownContent";

/** Browsing saved knowledge is read-only; exploration belongs to its new conversation. */
export function KnowledgeBody({ knowledge }: { knowledge: KnowledgeSnapshot }) {
  const scope = useId();
  const contentId = knowledgeContentId(knowledge.id);
  return <div className="readable-body knowledge-body" data-content-kind="knowledge" data-content-id={contentId} data-body-version={knowledgeBodyVersion(knowledge)}>
    <MarkdownContent text={knowledge.summary} anchorScope={`${contentId}:${scope}`} />
  </div>;
}
