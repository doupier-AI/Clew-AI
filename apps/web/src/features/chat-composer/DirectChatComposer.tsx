import { type FormEvent, type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { DEFAULT_COMPOSER_PREFERENCES, resolveComposerPreferencesWithCapability, type ComposerPreferences, type ResearchTaskRecord } from "@clew/capture-contracts";
import { clearDraft, DRAFT_CLEARED_EVENT, draftStorageKey, loadDraft, saveDraft } from "./draft";
import type { AiRouteCapabilityState } from "../research-session/useAiRouteConfiguration";
import { SelectionCapsule } from "../selection/SelectionCapsule";
import type { CitedSelection, CitationDraft } from "../selection/useSelectionCitation";
import type { ResearchMessageCitationInput } from "@clew/capture-contracts";
import { isTurnSubmissionPending, subscribeTurnSubmission } from "./turn-submitter";
import { ComposerExtraContext, type ComposerMaterialItem } from "./ComposerExtraContext";
import { Icon } from "../../components/ui";

export type { ComposerMaterialItem } from "./ComposerExtraContext";

export function DirectChatComposer({
  draftScope,
  disabled = false,
  activeTask,
  externalError,
  preferenceError,
  preferencesSaving = false,
  preferences,
  onPreferencesChange,
  webSearchCapability = { kind: "failed" },
  autoFocus = false,
  onSubmit,
  onPause,
  onStop,
  onResume,
  citedSelection,
  onRemoveCitation,
  citations = [],
  citationSessionId,
  onEditCitation,
  onRetryCitation,
  onRemoveCitationCard,
  onClearAllCitations,
  onJumpToCitation,
  citationEditorOpen = false,
  onStartChildNode,
  onImportFile,
  onImportFiles,
  attachedMaterials = [],
  composerMaterials,
  previewingSnapshotId,
  onPreviewMaterial,
  onRetryMaterial,
  onCancelMaterial,
  onRemoveMaterial,
  onClearMaterials,
  modelControl,
  draftResetKey = 0,
}: {
  draftScope: string;
  disabled?: boolean;
  activeTask?: ResearchTaskRecord;
  externalError?: string | null;
  preferenceError?: string | null;
  preferencesSaving?: boolean;
  preferences?: ComposerPreferences;
  onPreferencesChange?: (preferences: ComposerPreferences) => void | Promise<void>;
  webSearchCapability?: AiRouteCapabilityState;
  autoFocus?: boolean;
  citedSelection?: CitedSelection | null;
  onRemoveCitation?: () => void;
  citations?: readonly CitationDraft[];
  citationSessionId?: string;
  onEditCitation?: (id: string, question: string) => void;
  onRetryCitation?: (id: string) => void;
  onRemoveCitationCard?: (id: string) => void;
  onClearAllCitations?: () => void;
  onJumpToCitation?: (id: string) => void;
  citationEditorOpen?: boolean;
  onStartChildNode?: (
    draft: string,
    preferences: ComposerPreferences,
    contentSnapshotIds: string[],
    citations?: ResearchMessageCitationInput[],
  ) => Promise<boolean>;
  onImportFile?: (file: File) => void;
  onImportFiles?: (files: File[]) => void;
  attachedMaterials?: readonly { contentSnapshotId: string; title: string }[];
  composerMaterials?: readonly ComposerMaterialItem[];
  previewingSnapshotId?: string;
  onPreviewMaterial?: (contentSnapshotId: string, title: string) => void;
  onRetryMaterial?: (item: ComposerMaterialItem) => void;
  onCancelMaterial?: (item: ComposerMaterialItem) => void;
  onRemoveMaterial?: (contentSnapshotId: string, item?: ComposerMaterialItem) => void;
  onClearMaterials?: () => void;
  modelControl?: ReactNode;
  draftResetKey?: number;
  onSubmit(content: string, preferences: ComposerPreferences, selectionId?: string, contentSnapshotIds?: readonly string[], citations?: ResearchMessageCitationInput[]): Promise<boolean>;
  onPause?: (task: ResearchTaskRecord) => void;
  onStop?: (task: ResearchTaskRecord) => void;
  onResume?: (task: ResearchTaskRecord) => void;
}) {
  const textareaId = useId();
  const errorId = useId();
  const accountKey = draftStorageKey();
  const [draft, setDraft] = useState(() => ({ scope: draftScope, accountKey, value: loadDraft(draftScope) }));
  const [localSubmitting, setSubmitting] = useState(false);
  const sharedSubmitting = useSyncExternalStore(subscribeTurnSubmission, () => isTurnSubmissionPending(draftScope));
  const submitting = localSubmitting || sharedSubmitting;
  const [creatingChild, setCreatingChild] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [localPreferences, setLocalPreferences] = useState<ComposerPreferences>(() => ({ ...DEFAULT_COMPOSER_PREFERENCES }));
  const submittingRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  if (draft.scope !== draftScope || draft.accountKey !== accountKey) {
    setDraft({ scope: draftScope, accountKey, value: loadDraft(draftScope) });
    setSubmitError(null);
    if (!preferences) setLocalPreferences({ ...DEFAULT_COMPOSER_PREFERENCES });
  }

  useEffect(() => {
    setDraft({ scope: draftScope, accountKey, value: loadDraft(draftScope) });
    setSubmitError(null);
  }, [draftResetKey, draftScope, accountKey]);

  useEffect(() => {
    const cleared = (event: Event) => {
      const { scope, key } = (event as CustomEvent).detail;
      if (scope === draftScope && key === accountKey) setDraft({ scope, accountKey, value: loadDraft(scope) });
    };
    window.addEventListener(DRAFT_CLEARED_EVENT, cleared);
    return () => window.removeEventListener(DRAFT_CLEARED_EVENT, cleared);
  }, [draftScope, accountKey]);

  function clearSubmittedDraft(submittedValue = draft.value): void {
    clearDraft(draftScope, accountKey, submittedValue);
    if (draftStorageKey() !== accountKey) return;
    setDraft(current => current.scope === draftScope && current.accountKey === accountKey && current.value === submittedValue ? { ...current, value: "" } : current);
  }

  const running = activeTask?.status === "queued" || activeTask?.status === "streaming" || activeTask?.status === "running";
  const paused = activeTask?.status === "paused";
  const generationBusy = running || paused;
  const basePreferences = preferences ?? localPreferences;
  const routeThinkingCapability = webSearchCapability.kind === "ready" ? webSearchCapability.route.thinkingCapability : undefined;
  const composerPreferences: ComposerPreferences =
    basePreferences.thinking === undefined && routeThinkingCapability
      ? resolveComposerPreferencesWithCapability(basePreferences, routeThinkingCapability)
      : basePreferences;
  void onPreferencesChange;

  const displayMaterials: readonly ComposerMaterialItem[] = composerMaterials
    ?? attachedMaterials.map((item) => ({ contentSnapshotId: item.contentSnapshotId, title: item.title, status: "ready" as const }));
  const readySnapshotIds = attachedMaterials.length
    ? attachedMaterials.map((material) => material.contentSnapshotId)
    : displayMaterials.flatMap((item) =>
        (item.status === undefined || item.status === "ready") && item.contentSnapshotId ? [item.contentSnapshotId] : [],
      );
  const materialsPending = displayMaterials.some((item) => item.status === "queued" || item.status === "running");

  const trimmed = draft.value.trim();
  const hasQuestion = trimmed.length > 0 || citations.some(card => card.question.trim());
  const citationsReady = citations.every(card => card.status === "ready" && card.selectionId);
  const canSubmit = !disabled && !preferencesSaving && !generationBusy && !submitting && !creatingChild && !materialsPending && hasQuestion && citationsReady;
  const hasChildNodeAction = Boolean(onStartChildNode);
  const canCreateChild = hasChildNodeAction && !disabled && !preferencesSaving && !generationBusy && !submitting && !creatingChild && !materialsPending && citationsReady;
  const childHint = !hasChildNodeAction
    ? "开始对话后可创建新节点"
    : creatingChild
      ? "正在创建新节点…"
      : "新节点";
  const error = externalError ?? preferenceError ?? submitError;

  async function createChild(): Promise<void> {
    if (!onStartChildNode || !canCreateChild || submittingRef.current) return;
    submittingRef.current = true;
    setCreatingChild(true);
    setSubmitError(null);
    try {
      const readyCitations = citations.length
        ? citations.map(card => ({ selectionId: card.selectionId!, ...(card.question.trim() ? { question: card.question.trim() } : {}) }))
        : undefined;
      const accepted = readyCitations
        ? await onStartChildNode(trimmed, composerPreferences, readySnapshotIds, readyCitations)
        : await onStartChildNode(trimmed, composerPreferences, readySnapshotIds);
      if (accepted) {
        clearSubmittedDraft();
      } else {
        setSubmitError("研究对象尚未确认创建，请检查连接后重试。");
      }
    } catch {
      setSubmitError("新节点尚未确认保存，请检查连接后重试。");
    } finally {
      submittingRef.current = false;
      setCreatingChild(false);
    }
  }

  async function sendWithContent(rawValue: string): Promise<void> {
    const rawTrimmed = rawValue.trim();
    const rawHasQuestion = rawTrimmed.length > 0 || citations.some((card) => card.question.trim());
    const readyToSend =
      !disabled &&
      !preferencesSaving &&
      !generationBusy &&
      !submitting &&
      !creatingChild &&
      !materialsPending &&
      rawHasQuestion &&
      citationsReady;
    if (!readyToSend || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const content = citedSelection ? `${markdownQuote(citedSelection.text)}\n\n${rawTrimmed}` : rawTrimmed;
      const accepted = await onSubmit(
        content,
        composerPreferences,
        citedSelection?.selectionId,
        readySnapshotIds.length ? readySnapshotIds : undefined,
        citations.length ? citations.map(card => ({ selectionId: card.selectionId!, ...(card.question.trim() ? { question: card.question.trim() } : {}) })) : undefined,
      );
      if (accepted) {
        clearSubmittedDraft(rawValue);
      } else {
        setSubmitError("消息尚未确认保存，请检查连接后重试。");
      }
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  async function send(): Promise<void> {
    await sendWithContent(draft.value);
  }

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    void send();
  }

  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  }

  const handleRemoveExtraMaterial = (item: ComposerMaterialItem) => {
    if ((item.status === "queued" || item.status === "running") && onCancelMaterial) {
      onCancelMaterial(item);
      return;
    }
    if (item.contentSnapshotId && onRemoveMaterial) {
      onRemoveMaterial(item.contentSnapshotId);
      return;
    }
    if (onCancelMaterial && (item.status === "failed" || item.status === "cancelled")) {
      onCancelMaterial(item);
      return;
    }
    if (onRemoveMaterial) {
      onRemoveMaterial(item.attachmentId ?? item.taskId ?? "", item);
    }
  };

  const canImport = Boolean(onImportFile || onImportFiles);

  return (
    <form className="direct-composer composer-shell" onSubmit={submit}>
      {citedSelection && onRemoveCitation ? <SelectionCapsule text={citedSelection.text} onRemove={onRemoveCitation} /> : null}
      <ComposerExtraContext
        materials={displayMaterials}
        citations={citations}
        disabled={disabled || generationBusy || submitting || creatingChild}
        citationEditorOpen={citationEditorOpen}
        previewingSnapshotId={previewingSnapshotId}
        onPreviewMaterial={onPreviewMaterial}
        onRetryMaterial={onRetryMaterial}
        onRemoveMaterial={onRemoveMaterial || onCancelMaterial ? handleRemoveExtraMaterial : undefined}
        onClearMaterials={onClearMaterials}
        onJumpToCitation={onJumpToCitation}
        onRemoveCitationCard={citationSessionId ? onRemoveCitationCard : undefined}
        onRetryCitation={citationSessionId ? onRetryCitation : undefined}
        onClearAllCitations={onClearAllCitations}
      />
      <div className="composer-box">
        <label className="sr-only" htmlFor={textareaId}>输入消息</label>
        <textarea
          id={textareaId}
          className="composer-input"
          value={draft.value}
          rows={2}
          placeholder={citations.length ? "总体问题（卡片已有问题时可留空）" : citedSelection ? "在此追问" : displayMaterials.length ? "针对已加入的材料提问" : "给 Clew 发消息"}
          autoFocus={autoFocus}
          disabled={disabled || submitting || creatingChild}
          aria-describedby={error ? errorId : undefined}
          onChange={(event) => {
            const value = event.target.value;
            setDraft({ scope: draftScope, accountKey, value });
            saveDraft(draftScope, value);
          }}
          onKeyDown={keyDown}
        />
        <div className="direct-composer__toolbar composer-bar">
          <div className="direct-composer__tools composer-tools" role="group" aria-label="消息工具">
            {modelControl}
            <span className="composer-tools__sep" aria-hidden="true" />
            <button
              type="button"
              className="direct-composer__tool tool-icon-btn"
              aria-label="插入文件"
              data-tooltip={canImport ? "插入文件" : "当前页面不能插入文件"}
              title={canImport ? "插入文件" : "当前页面不能插入文件"}
              disabled={!canImport || disabled || generationBusy || submitting || creatingChild}
              onClick={() => fileInputRef.current?.click()}
            >
              <Icon name="paperclip" size={15} />
            </button>
            <input
              ref={fileInputRef}
              className="sr-only"
              type="file"
              multiple
              tabIndex={-1}
              aria-hidden="true"
              accept=".txt,.md,.markdown,.docx,.pdf,text/plain,text/markdown,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
              disabled={!canImport || disabled || generationBusy || submitting || creatingChild}
              onChange={(event) => {
                const files = Array.from(event.currentTarget.files ?? []);
                event.currentTarget.value = "";
                if (!files.length) return;
                if (onImportFiles) onImportFiles(files);
                else files.forEach((file) => onImportFile?.(file));
              }}
            />
            <button
              type="button"
              className="direct-composer__tool tool-icon-btn"
              aria-label="新节点"
              title={childHint}
              data-tooltip={childHint}
              disabled={!canCreateChild}
              onClick={() => void createChild()}
            >
              <Icon name="seed" size={15} />
            </button>
          </div>
          <div className="composer-right-actions">
            {running && activeTask ? (
              <button type="button" className="direct-composer__generation composer-send-btn" aria-label={onStop ? "停止解释" : "暂停"} data-tooltip={onStop ? "停止解释" : "暂停"} onClick={() => onStop ? onStop(activeTask) : onPause?.(activeTask)}>
                <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false">{onStop ? <rect x="4" y="4" width="8" height="8" rx="1" fill="currentColor" /> : <path d="M5.5 4.2v7.6M10.5 4.2v7.6" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />}</svg>
              </button>
            ) : paused && activeTask ? (
              <button type="button" className="direct-composer__generation composer-send-btn" aria-label="继续" data-tooltip="继续" onClick={() => onResume?.(activeTask)}>
                <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="m5.5 4 6 4-6 4V4Z" fill="currentColor" /></svg>
              </button>
            ) : (
              <button type="submit" className="direct-composer__generation composer-send-btn" aria-label="发送" data-tooltip="发送" disabled={!canSubmit}>
                <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M8 12.2V3.8M4.2 7.5 8 3.7l3.8 3.8" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" /></svg>
              </button>
            )}
          </div>
        </div>
        {error ? <p id={errorId} className="form-error composer-error" role="alert">{error}</p> : null}
      </div>
    </form>
  );
}

function markdownQuote(text: string): string {
  return text.trim().split(/\r?\n/).map((line) => `> ${line}`).join("\n");
}
