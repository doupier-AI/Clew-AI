import { useEffect, useRef, useState } from "react";
import type { ResearchSelectionAnchor } from "@clew/capture-contracts";
import { useServices } from "../../app/services";
import { apiErrorCopy } from "../../api/errors";
import { selectionAnchorKey, selectionIdempotencyKey } from "./selection-highlight";
import { COMPOSER_CONTEXT_EVENT, composerContextKey, loadComposerContext, saveComposerContext } from "../chat-composer/child-submission";

/** Legacy single-citation consumer compatibility. */
export interface CitedSelection {
  text: string;
  selectionId: string;
  anchor: ResearchSelectionAnchor;
}

export interface CitationDraft {
  id: string;
  text: string;
  anchor: ResearchSelectionAnchor;
  selectionId?: string;
  question: string;
  sourceTitle: string;
  sourceNodeId: string;
  status: "saving" | "ready" | "error";
  error?: string;
}

const saving = new Map<string, object>();

export function useSelectionCitation(options: {
  sessionId: string;
  nodeId?: string;
  draftScope?: string;
  selectionOwnerNodeId?: string;
  onClear?: () => void;
}) {
  const { api } = useServices();
  const { sessionId, nodeId, draftScope, selectionOwnerNodeId, onClear } = options;
  const scope = draftScope ?? nodeId ?? sessionId;
  const key = composerContextKey(scope);
  const local = useRef<{ key: string; cards: CitationDraft[] }>({ key, cards: [] });
  const [, refresh] = useState(0);

  function resolveSelectionOwnerNodeId(anchor: ResearchSelectionAnchor): string | undefined {
    if (anchor.kind === "snapshot") {
      return selectionOwnerNodeId ?? sessionId;
    }
    return nodeId;
  }

  function read(): CitationDraft[] {
    if (!draftScope) return local.current.key === key ? local.current.cards : [];
    const context = loadComposerContext(scope, key);
    const cards = context.citations ?? (context.citation ? [{ ...context.citation,
      id: `legacy:${context.citation.selectionId}`, question: "", status: "ready" as const,
      sourceTitle: context.citation.anchor.kind === "message" ? "模型回答" : "材料", sourceNodeId: nodeId ?? sessionId,
    }] : []);
    return cards.map(card => card.status === "saving" && !saving.has(`${key}:${card.id}`)
      ? { ...card, status: "error", error: "引用尚未确认保存，请重试。" } : card);
  }
  const cards = read();

  function update(change: (current: CitationDraft[]) => CitationDraft[]): void {
    // A response from the previous account can never write into the new account.
    if (composerContextKey(scope) !== key) return;
    const next = change(read());
    local.current = { key, cards: next };
    if (draftScope) saveComposerContext(scope, { citations: next, citation: undefined }, key);
    else refresh(value => value + 1);
  }

  useEffect(() => {
    const changed = () => refresh(value => value + 1);
    window.addEventListener(COMPOSER_CONTEXT_EVENT, changed);
    window.addEventListener("storage", changed);
    return () => { window.removeEventListener(COMPOSER_CONTEXT_EVENT, changed); window.removeEventListener("storage", changed); };
  }, [key]);

  async function save(card: CitationDraft) {
    const requestKey = `${key}:${card.id}`;
    if (saving.has(requestKey)) return;
    const attempt = {};
    saving.set(requestKey, attempt);
    update(current => current.map(item => item.id === card.id ? { ...item, status: "saving", error: undefined } : item));
    try {
      const ownerNodeId = resolveSelectionOwnerNodeId(card.anchor);
      const accepted = await api.createResearchSelection(sessionId, { anchor: card.anchor, ...(ownerNodeId ? { nodeId: ownerNodeId } : {}) }, selectionIdempotencyKey(card.anchor));
      if (saving.get(requestKey) !== attempt) return;
      if (accepted.selection.status !== "active") {
        update(current => current.map(item => item.id === card.id ? { ...item, status: "error", error: "引用位置已变化，请重新选择或移除此卡片。" } : item));
        return;
      }
      update(current => current.map(item => item.id === card.id ? { ...item, text: accepted.selection.text,
        anchor: accepted.selection.anchor, selectionId: accepted.selection.id, status: "ready", error: undefined } : item));
    } catch (error) {
      if (saving.get(requestKey) !== attempt) return;
      update(current => current.map(item => item.id === card.id ? { ...item, status: "error", error: apiErrorCopy(error).body } : item));
    } finally {
      if (saving.get(requestKey) === attempt) saving.delete(requestKey);
    }
  }

  function capture(anchor: ResearchSelectionAnchor, text: string, sourceTitle = anchor.kind === "message" ? "模型回答" : "材料"): string {
    const existing = read().find(card => selectionAnchorKey(card.anchor) === selectionAnchorKey(anchor) && card.text === text);
    if (existing) return existing.id;
    const ownerNodeId = resolveSelectionOwnerNodeId(anchor);
    const card: CitationDraft = { id: crypto.randomUUID(), anchor, text, sourceTitle, sourceNodeId: ownerNodeId ?? sessionId, question: "", status: "saving" };
    // Register before publishing so the immediately visible card reports the true state.
    const requestKey = `${key}:${card.id}`;
    saving.set(requestKey, {});
    update(current => [...current, card]);
    saving.delete(requestKey);
    void save(card);
    return card.id;
  }
  function remove(id?: string) {
    for (const card of read()) if (!id || card.id === id) saving.delete(`${key}:${card.id}`);
    update(current => id ? current.filter(card => card.id !== id) : []);
  }
  return {
    cards,
    citation: ([...cards].reverse().find(card => card.status === "ready") as CitedSelection | undefined) ?? null,
    capture, remove,
    clear: () => { remove(); onClear?.(); },
    editQuestion: (id: string, question: string) => update(current => current.map(card => card.id === id ? { ...card, question } : card)),
    retry: (id: string) => { const card = read().find(card => card.id === id); if (card) void save(card); },
  };
}
