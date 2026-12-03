import type { ComposerPreferences, CreateExplicitResearchChildInput, ExplicitResearchChildAccepted } from "@clew/capture-contracts";
import type { CitedSelection, CitationDraft } from "../selection/useSelectionCitation";
import { websiteStorageKey } from "../auth/website-session";

interface ComposerDraftContext {
  citation?: CitedSelection;
  citations?: CitationDraft[];
  attachmentIds?: string[];
  preferences?: ComposerPreferences;
}

export const COMPOSER_CONTEXT_EVENT = "clew:composer-context";
export const composerContextKey = (scope: string) => websiteStorageKey(`clew.web.composer-context:${scope}`);
// Keep edits usable across reader/chat mounts if browser persistence fails.
const unsavedContexts = new Map<string, ComposerDraftContext>();
window.addEventListener("clew:website-drafts-cleared", () => unsavedContexts.clear());
window.addEventListener("storage", event => {
  if (event.key) unsavedContexts.delete(event.key);
  else unsavedContexts.clear();
});

export function loadComposerContext(scope: string, key = composerContextKey(scope)): ComposerDraftContext {
  const unsaved = unsavedContexts.get(key);
  if (unsaved) return unsaved;
  try { return JSON.parse(localStorage.getItem(key) ?? "{}") as ComposerDraftContext; }
  catch { return {}; }
}

export function saveComposerContext(scope: string, patch: Partial<ComposerDraftContext>, key = composerContextKey(scope)): void {
  if (key !== composerContextKey(scope)) return;
  const context = { ...loadComposerContext(scope, key), ...patch };
  try { localStorage.setItem(key, JSON.stringify(context)); unsavedContexts.delete(key); }
  catch { unsavedContexts.set(key, context); }
  window.dispatchEvent(new CustomEvent(COMPOSER_CONTEXT_EVENT, { detail: key }));
}

/** A failed/unknown HTTP result keeps its key across reloads; changed inputs get a new request. */
export class ChildSubmitter {
  private identity?: { signature: string; key: string };
  private pending?: Promise<ExplicitResearchChildAccepted>;
  constructor(private readonly scope: string, private readonly submit: (parentId: string, input: CreateExplicitResearchChildInput, key: string) => Promise<ExplicitResearchChildAccepted>) {}

  send(parentId: string, input: CreateExplicitResearchChildInput): Promise<ExplicitResearchChildAccepted> {
    if (this.pending) return this.pending;
    const storageKey = websiteStorageKey(`clew.web.child-request:${this.scope}`);
    const signature = JSON.stringify({ parentId, input });
    let saved = this.identity;
    try { saved = JSON.parse(localStorage.getItem(storageKey) ?? "null") ?? saved; } catch { /* optional browser persistence */ }
    const key = saved?.signature === signature ? saved.key : crypto.randomUUID();
    try { localStorage.setItem(storageKey, JSON.stringify({ signature, key })); } catch { /* optional browser persistence */ }
    this.identity = { signature, key };
    const request = this.submit(parentId, input, key);
    this.pending = request;
    void request.then(() => { this.pending = undefined; }, () => { this.pending = undefined; });
    return request;
  }

  complete(): void {
    this.identity = undefined;
    try { localStorage.removeItem(websiteStorageKey(`clew.web.child-request:${this.scope}`)); } catch { /* optional browser persistence */ }
  }
}
