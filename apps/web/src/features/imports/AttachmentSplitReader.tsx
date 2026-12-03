import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import {
  attachResearchChapterLocations,
  deriveImportRuleChapters,
  researchBodyVersionId,
  researchContentIsMarkdown,
  resolveResearchStableLocation,
  snapshotSelectionSource,
  type LocalMaterialCitation,
  type ResearchContentAnchor,
  type ResearchContentBlock,
  type ResearchContentView,
  type ResearchMessageRecord,
  type ResearchSelectionAnchor,
  type ResearchSelectionRecord,
  type ResearchSessionView,
  type ResearchTaskRecord,
} from "@clew/capture-contracts";
import { markdownStableVisibleText, projectMarkdownDocument, projectMarkdownSourceRange } from "@clew/markdown-projection";
import { apiErrorCopy, isApiErrorCode } from "../../api/errors";
import {
  isLocalReadCacheAvailable,
  readCachedContentSnapshot,
  writeCachedContentSnapshot,
} from "../../api/local-read-cache";
import { anchorCaption } from "../../app/anchorCaption";
import { useServices } from "../../app/services";
import { usePrefersReducedMotion } from "../../app/usePrefersReducedMotion";
import { Skeleton } from "../../components/Skeleton/Skeleton";
import { formatMaterialSize, MATERIAL_FORMAT_TAG, resolveMaterialFormatKind } from "../chat-composer/ComposerExtraContext";
import { CitationQuestionEditor } from "../selection/CitationQuestionEditor";
import { FloatingCitationPins } from "../selection/FloatingCitationPins";
import { MarkNoteEditor } from "../selection/MarkNoteEditor";
import { SelectionRestoreFallback } from "../selection/SelectionRestoreFallback";
import { SelectionSurface } from "../selection/SelectionSurface";
import { resolveHighlight } from "../selection/selection-highlight";
import { scrollSelectionMarkIntoView } from "../selection/selection-scroll";
import type { SelectionRect } from "../selection/useSelection";
import { useSelectionCitation, type CitationDraft } from "../selection/useSelectionCitation";
import { useSelectionMark, type MarkResult } from "../selection/useSelectionMark";
import { ReadingBlocks } from "./ReadingBlocks";
import { ReadingChapterNav } from "./ReadingChapterNav";

type ReadingHighlight = {
  kind: "found";
  blockId: string;
  start: number;
  end: number;
  ranges?: Array<{ blockId: string; start: number; end: number }>;
};

type SelectionRestoreState = ReadingHighlight | { kind: "fallback"; caption: string } | null;

type SearchBlockQuery = {
  blockId: string;
  start: number;
  end: number;
  version?: string;
};

type SearchBlockRestore = ReadingHighlight | { kind: "invalid"; message: string };

type MaterialCitationQuery = {
  taskId: string;
  generationAttempt: number;
  citationId: string;
};

type MaterialCitationRestore = ReadingHighlight | { kind: "invalid" };

export interface AttachmentSplitReaderProps {
  sessionId: string;
  nodeId: string;
  snapshotId: string;
  fallbackTitle?: string;
  sizeBytes?: number;
  archived?: boolean;
  embedded?: boolean;
  /** Current document snapshot id; when provided and !== snapshotId, displays version-updated notice. */
  documentCurrentSnapshotId?: string;
  /** Optional owning document attachmentId; when provided, version-updated notice only triggers for snapshots of that document. */
  documentAttachmentId?: string;
  /** Optional explicit selection id; defaults to URL `?sel=`. */
  selectionId?: string | null;
  /** Optional tasks/messages from parent view for local material citation verification without extra fetch. */
  sessionTasks?: readonly ResearchTaskRecord[];
  sessionMessages?: readonly ResearchMessageRecord[];
  /** Optional citation drafts; defaults to syncing from current node draft scope via useSelectionCitation. */
  citations?: readonly CitationDraft[];
  flashingCitationId?: string | null;
  onOpenCitationEditor?: (cardId: string, rect: SelectionRect) => void;
  /**
   * Mount local SelectionSurface + MarkNoteEditor + CitationQuestionEditor inside the reader.
   * Keep false (default) when hosted inside DirectChatPage / DocumentReadingPage which already own page-wide selection UI.
   */
  enableSelectionActions?: boolean;
  /** Incrementing signal from host SelectionSurface.onSelectionActivity to dismiss restore highlight (with mark-intersection guard). */
  dismissRestoreSignal?: number;
  onClose: () => void;
  onLoadedTitle?: (snapshotId: string, title: string, attachmentId?: string) => void;
}

/**
 * Right split-pane attachment & historical-snapshot reader displayed alongside the active chat or document card.
 * Supports full reading contracts: `?sel=` stable location & fallback, `?searchBlock=` search hit highlights,
 * `?materialTask=` local citation sidecar verification, `FloatingCitationPins`, selection mark note editor,
 * smooth `scrollIntoView`, and outdated-snapshot version comparison notice.
 */
export function AttachmentSplitReader({
  sessionId,
  nodeId,
  snapshotId,
  fallbackTitle,
  sizeBytes,
  archived = false,
  embedded = false,
  documentCurrentSnapshotId,
  documentAttachmentId,
  selectionId,
  sessionTasks,
  sessionMessages,
  citations: citationsProp,
  flashingCitationId,
  onOpenCitationEditor,
  enableSelectionActions = false,
  dismissRestoreSignal,
  onClose,
  onLoadedTitle,
}: AttachmentSplitReaderProps) {
  const { api } = useServices();
  const [searchParams] = useSearchParams();
  const reducedMotion = usePrefersReducedMotion();
  const scrollRef = useRef<HTMLDivElement>(null);
  const articleRef = useRef<HTMLElement>(null);

  const [state, setState] = useState<
    | { kind: "loading" }
    | { kind: "error"; error: unknown }
    | { kind: "ready"; snapshot: ResearchContentView }
  >({ kind: "loading" });

  const [restoredSelection, setRestoredSelection] = useState<ResearchSelectionRecord | null>(null);
  const [restoreDismissed, setRestoreDismissed] = useState(false);
  const [fetchedSessionView, setFetchedSessionView] = useState<ResearchSessionView | null>(null);
  const [sessionViewLoading, setSessionViewLoading] = useState(false);

  const localCitations = useSelectionCitation({ sessionId, nodeId, draftScope: nodeId });
  const activeCitations = citationsProp ?? localCitations.cards;
  const [localCitationEditor, setLocalCitationEditor] = useState<{ id: string; rect: SelectionRect } | null>(null);
  const editingCitationIndex = activeCitations.findIndex((card) => card.id === localCitationEditor?.id);
  const editingCitation = editingCitationIndex >= 0 ? activeCitations[editingCitationIndex] : undefined;

  const marks = useSelectionMark({ sessionId, nodeId });
  const [markEditor, setMarkEditor] = useState<{ rect: SelectionRect; text: string; pending: Promise<MarkResult | null> } | null>(null);

  const effectiveSelectionId = selectionId !== undefined ? selectionId : searchParams.get("sel");
  const searchBlockQuery = useMemo(() => parseSearchBlockQuery(searchParams), [searchParams]);
  const materialCitationQuery = useMemo(() => parseMaterialCitationQuery(searchParams), [searchParams]);
  const onLoadedTitleRef = useRef(onLoadedTitle);
  onLoadedTitleRef.current = onLoadedTitle;

  useEffect(() => {
    let stale = false;
    setState({ kind: "loading" });
    setRestoreDismissed(false);

    const fetchFromServer = () => {
      api.getResearchContent(sessionId, snapshotId).then(
        (snapshot) => {
          if (stale) return;
          if (snapshot?.id === snapshotId) {
            void writeCachedContentSnapshot(sessionId, snapshotId, snapshot);
          }
          setState({ kind: "ready", snapshot });
          onLoadedTitleRef.current?.(snapshot.id, snapshot.title, snapshot.attachmentId);
        },
        (error) => {
          if (!stale) setState({ kind: "error", error });
        },
      );
    };

    if (!isLocalReadCacheAvailable()) {
      fetchFromServer();
    } else {
      void readCachedContentSnapshot(sessionId, snapshotId).then(
        (cachedSnapshot) => {
          if (stale) return;
          if (cachedSnapshot) {
            setState({ kind: "ready", snapshot: cachedSnapshot });
            onLoadedTitleRef.current?.(cachedSnapshot.id, cachedSnapshot.title, cachedSnapshot.attachmentId);
            return;
          }
          fetchFromServer();
        },
        () => {
          if (!stale) fetchFromServer();
        },
      );
    }

    return () => {
      stale = true;
    };
  }, [api, sessionId, snapshotId]);

  useEffect(() => {
    let stale = false;
    if (!effectiveSelectionId || typeof api.getResearchSelection !== "function") {
      setRestoredSelection(null);
      return;
    }
    setRestoreDismissed(false);
    api.getResearchSelection(sessionId, effectiveSelectionId).then(
      (selection) => {
        if (!stale) setRestoredSelection(selection);
      },
      () => {
        if (!stale) setRestoredSelection(null);
      },
    );
    return () => {
      stale = true;
    };
  }, [api, effectiveSelectionId, sessionId]);

  const hasHostMaterialTask = Boolean(
    materialCitationQuery &&
      sessionTasks?.some((task) => task.id === materialCitationQuery.taskId) &&
      sessionMessages,
  );

  useEffect(() => {
    let stale = false;
    if (!materialCitationQuery || hasHostMaterialTask || typeof api.getResearchSessionView !== "function") {
      setFetchedSessionView(null);
      setSessionViewLoading(false);
      return;
    }
    setSessionViewLoading(true);
    api.getResearchSessionView(sessionId).then(
      (sessionView) => {
        if (!stale) {
          setFetchedSessionView(sessionView);
          setSessionViewLoading(false);
        }
      },
      () => {
        if (!stale) {
          setFetchedSessionView(null);
          setSessionViewLoading(false);
        }
      },
    );
    return () => {
      stale = true;
    };
  }, [api, hasHostMaterialTask, materialCitationQuery, sessionId]);

  const selectionRestore = useMemo<SelectionRestoreState>(() => {
    if (
      state.kind !== "ready" ||
      !restoredSelection ||
      restoredSelection.anchor.kind !== "snapshot" ||
      restoredSelection.anchor.contentSnapshotId !== state.snapshot.id
    ) {
      return null;
    }
    const anchor = restoredSelection.anchor;
    const block = state.snapshot.blocks.find((candidate) => candidate.id === anchor.blockId);
    if (!block) return { kind: "fallback", caption: `《${state.snapshot.title}》内` };
    if (anchor.location) {
      const selected = snapshotSelectionSource(state.snapshot.blocks, anchor);
      if (!selected) return { kind: "fallback", caption: anchorCaption(block) };
      const projection = researchContentIsMarkdown(block) ? projectMarkdownDocument(selected.source) : undefined;
      const resolved = resolveResearchStableLocation(anchor.location, {
        contentId: block.id,
        bodyVersionId: state.snapshot.id,
        source: selected.source,
        ...(projection
          ? {
              visibleText: markdownStableVisibleText(projection),
              projectSourceRange: (range: { startOffset: number; endOffset: number }) => {
                const mapped = projectMarkdownSourceRange(projection, { start: range.startOffset, end: range.endOffset });
                return mapped ? { startOffset: mapped.visibleRange.start, endOffset: mapped.visibleRange.end } : undefined;
              },
            }
          : {}),
      });
      if (resolved.kind === "degraded") return { kind: "fallback", caption: anchorCaption(block) };
      const range = anchor.location.sourceRange;
      const ranges = selected.blocks.map((entry) => ({
        blockId: entry.block.id,
        start: Math.max(0, range.startOffset - entry.startOffset),
        end: Math.min(entry.block.text.length, range.endOffset - entry.startOffset),
      }));
      return { kind: "found", ...ranges[0]!, ranges };
    }
    const legacy = resolveHighlight(block.text, {
      startOffset: anchor.startOffset,
      endOffset: anchor.endOffset,
      exact: restoredSelection.text,
    });
    return legacy
      ? { kind: "found", blockId: block.id, start: legacy.start, end: legacy.end }
      : { kind: "fallback", caption: anchorCaption(block) };
  }, [restoredSelection, state]);

  const searchBlockRestore = useMemo<SearchBlockRestore | undefined>(() => {
    if (searchBlockQuery === undefined) return undefined;
    if (searchBlockQuery === null) {
      return { kind: "invalid", message: "搜索结果对应的原文位置参数无效，未能定位高亮。" };
    }
    if (state.kind !== "ready") return undefined;
    const { snapshot } = state;
    if (searchBlockQuery.version && searchBlockQuery.version !== snapshot.id) {
      return { kind: "invalid", message: "正文版本已更新，无法定位到搜索时的原文位置。" };
    }
    const block = snapshot.blocks.find((candidate) => candidate.id === searchBlockQuery.blockId);
    if (
      !block ||
      searchBlockQuery.start < 0 ||
      searchBlockQuery.end <= searchBlockQuery.start ||
      searchBlockQuery.end > block.text.length
    ) {
      return { kind: "invalid", message: "搜索结果对应的原文位置已失效，未能定位高亮。" };
    }
    return { kind: "found", blockId: block.id, start: searchBlockQuery.start, end: searchBlockQuery.end };
  }, [searchBlockQuery, state]);

  /**
   * A local material citation never trusts a URL range. It is usable only while the
   * current session's public task sidecar still binds the exact frozen run,
   * output body and immutable snapshot block.
   */
  const materialCitationRestore = useMemo<MaterialCitationRestore | undefined>(() => {
    if (materialCitationQuery === undefined) return undefined;
    if (materialCitationQuery === null) return { kind: "invalid" };
    if (state.kind !== "ready" || sessionViewLoading) return undefined;
    const tasks = hasHostMaterialTask ? sessionTasks : fetchedSessionView?.tasks;
    const messages = hasHostMaterialTask ? sessionMessages : fetchedSessionView?.messages;
    if (!tasks || !messages) return { kind: "invalid" };
    const { snapshot } = state;
    const task = tasks.find((candidate) => candidate.id === materialCitationQuery.taskId);
    const run = task?.materialResearch;
    const citation = run?.citations.find((candidate) => candidate.id === materialCitationQuery.citationId);
    const message = citation ? messages.find((candidate) => candidate.id === citation.messageId) : undefined;
    if (
      !task ||
      !run ||
      !citation ||
      !message ||
      citation.taskId !== task.id ||
      citation.generationAttempt !== materialCitationQuery.generationAttempt ||
      task.generationAttempt !== materialCitationQuery.generationAttempt ||
      run.generationAttempt !== materialCitationQuery.generationAttempt ||
      run.status !== "completed" ||
      task.outputMessageId !== citation.messageId ||
      citation.bodyVersionId !== researchBodyVersionId(message.id, message.content) ||
      !validReportRange(citation, message.content) ||
      citation.contentSnapshotId !== snapshot.id
    ) {
      return { kind: "invalid" };
    }
    const block = snapshot.blocks.find((candidate) => candidate.id === citation.blockId);
    if (
      !block ||
      block.ordinal !== citation.blockOrdinal ||
      !validSourceRange(citation, block) ||
      !sameStructuralAnchor(citation.sourceAnchor, block.anchor)
    ) {
      return { kind: "invalid" };
    }
    return { kind: "found", blockId: block.id, start: citation.sourceStartOffset, end: citation.sourceEndOffset };
  }, [fetchedSessionView, hasHostMaterialTask, materialCitationQuery, sessionMessages, sessionTasks, sessionViewLoading, state]);

  const activeRestore: ReadingHighlight | undefined = !restoreDismissed
    ? materialCitationRestore?.kind === "found"
      ? materialCitationRestore
      : searchBlockRestore?.kind === "found"
        ? searchBlockRestore
        : selectionRestore?.kind === "found"
          ? selectionRestore
          : undefined
    : undefined;

  const restoreKey = activeRestore
    ? `${snapshotId}:${activeRestore.blockId}:${activeRestore.start}:${activeRestore.end}:${activeRestore.ranges?.length ?? 1}`
    : "";

  useEffect(() => {
    if (!activeRestore) return;
    const highlighted = articleRef.current?.querySelector<HTMLElement>("[data-selection-mark]");
    if (!highlighted) return;
    return scrollSelectionMarkIntoView({
      container: scrollRef.current,
      contentRoot: articleRef.current,
      mark: highlighted,
      reducedMotion,
    });
  }, [activeRestore, reducedMotion, restoreKey]);

  /**
   * Guard against collapsing a user's fresh drag-selection when the range intersects an existing
   * restored `<mark data-selection-mark>` (same invariant as DirectChatPage / DocumentReadingPage).
   */
  const dismissRestoreHighlight = useCallback(() => {
    const domSelection = typeof window.getSelection === "function" ? window.getSelection() : null;
    if (domSelection && domSelection.rangeCount > 0 && !domSelection.isCollapsed) {
      const range = domSelection.getRangeAt(0);
      const touchesMark = Array.from(articleRef.current?.querySelectorAll("[data-selection-mark]") ?? []).some((mark) => {
        try {
          return range.intersectsNode(mark);
        } catch {
          return false;
        }
      });
      if (touchesMark) return;
    }
    setRestoreDismissed(true);
  }, []);

  const prevDismissSignalRef = useRef(dismissRestoreSignal);
  useEffect(() => {
    if (dismissRestoreSignal !== undefined && dismissRestoreSignal !== prevDismissSignalRef.current) {
      prevDismissSignalRef.current = dismissRestoreSignal;
      dismissRestoreHighlight();
    }
  }, [dismissRestoreHighlight, dismissRestoreSignal]);

  const handleOpenPinEditor = useCallback(
    (cardId: string, rect: SelectionRect) => {
      if (onOpenCitationEditor) {
        onOpenCitationEditor(cardId, rect);
        return;
      }
      setLocalCitationEditor({ id: cardId, rect });
    },
    [onOpenCitationEditor],
  );

  const handleLocalCite = useCallback(
    (anchor: ResearchSelectionAnchor, text: string, rect: SelectionRect) => {
      setRestoreDismissed(true);
      const id = localCitations.capture(anchor, text, state.kind === "ready" ? state.snapshot.title : fallbackTitle ?? "附件材料");
      setLocalCitationEditor({ id, rect });
    },
    [fallbackTitle, localCitations, state],
  );

  const handleLocalMark = useCallback(
    (anchor: ResearchSelectionAnchor, text: string, rect: SelectionRect) => {
      setRestoreDismissed(true);
      setMarkEditor({ rect, text, pending: marks.mark(anchor, text) });
    },
    [marks],
  );

  async function saveMarkNote(note: string): Promise<void> {
    const editor = markEditor;
    setMarkEditor(null);
    const result = await editor?.pending;
    if (result && note.trim()) await marks.saveNote(result.itemId, note);
  }

  const title = state.kind === "ready" ? state.snapshot.title : fallbackTitle ?? "附件预览";
  const mimeType = state.kind === "ready" ? state.snapshot.mimeType : undefined;
  const formatKind = resolveMaterialFormatKind(title, mimeType);
  const isSpreadsheet = formatKind === "xlsx";
  const sizeLabel = formatMaterialSize(sizeBytes);
  const isOutdatedVersion = Boolean(
    state.kind === "ready" &&
      documentCurrentSnapshotId &&
      documentCurrentSnapshotId !== state.snapshot.id &&
      (!documentAttachmentId || state.snapshot.attachmentId === documentAttachmentId),
  );

  const chapters = useMemo(() => {
    if (state.kind !== "ready") return [];
    return attachResearchChapterLocations(state.snapshot, deriveImportRuleChapters(state.snapshot.blocks));
  }, [state]);

  return (
    <aside
      className={embedded ? "split-reader-pane split-reader-pane--tabbed" : "split-reader-pane"}
      data-testid="attachment-split-reader"
      aria-label={`预览附件 ${title}`}
    >
      <header className="split-reader__head">
        <div className="split-reader__title-group">
          <span className={`split-reader__badge fan-card--${formatKind}`}>{MATERIAL_FORMAT_TAG[formatKind]}</span>
          <div className="split-reader__title-wrap">
            <h2 className="split-reader__title" title={title}>
              {title}
            </h2>
            {state.kind === "ready" ? (
              sizeLabel || archived ? (
                <div className="split-reader__meta">{[sizeLabel, archived ? "只读" : ""].filter(Boolean).join(" · ")}</div>
              ) : null
            ) : (
              <div className="split-reader__meta">正在读取…</div>
            )}
          </div>
        </div>
        <div className="split-reader__actions">
          <button
            type="button"
            className="icon-btn"
            aria-label="关闭附件预览"
            title="关闭附件预览"
            onClick={onClose}
          >
            ×
          </button>
        </div>
      </header>

      <div ref={scrollRef} className="split-reader__scroll">
        {state.kind === "loading" ? (
          <div className="reading-unit-shell">
            <div className="reading-sheet">
              <Skeleton variant="title" width="46%" />
              <Skeleton variant="block" />
            </div>
          </div>
        ) : state.kind === "error" ? (
          <div className="reading-unit-shell">
            <div className="reading-sheet">
              <p className="split-reader__notice" role="alert">
                {isApiErrorCode(state.error, "not_found")
                  ? materialCitationQuery !== undefined
                    ? "来源材料已删除、不可访问，或不再属于当前会话；不会使用缓存文本替代。"
                    : "这份附件内容不存在或已被移除。"
                  : apiErrorCopy(state.error).body}
              </p>
            </div>
          </div>
        ) : (
          <>
            {isOutdatedVersion ? (
              <p className="split-reader__version-notice" role="status">
                正文已更新；这里显示的是创建该引用、解释或节点时保存的原文片段与位置，不会猜测它在新正文中的对应位置。
              </p>
            ) : null}
            {materialCitationRestore?.kind === "invalid" ? (
              <p className="split-reader__notice" role="status">
                引用已失效，无法定位当前材料中的原文。
              </p>
            ) : null}
            {searchBlockRestore?.kind === "invalid" ? (
              <p className="split-reader__notice" role="status">
                {searchBlockRestore.message}
              </p>
            ) : null}
            {selectionRestore?.kind === "fallback" && restoredSelection ? (
              <div className="split-reader__fallback-wrap">
                <SelectionRestoreFallback selection={restoredSelection} caption={selectionRestore.caption} />
              </div>
            ) : null}
            {isSpreadsheet ? (
              <p className="split-reader__notice" role="note">
                表格预览暂不支持划词引用；如需针对表格提问，可直接留在输入框附件卡中随消息发送。
              </p>
            ) : null}
            <div className="reading-unit-shell">
              <div className="reading-unit-body">
                {chapters.length > 0 ? (
                  <ReadingChapterNav
                    chapters={chapters}
                    snapshotId={state.snapshot.id}
                    blocks={state.snapshot.blocks}
                    reducedMotion={reducedMotion}
                    scrollContainerRef={scrollRef}
                    scopeRef={articleRef}
                  />
                ) : null}
                <article
                  ref={articleRef}
                  className={`reading reading-sheet${isSpreadsheet ? " reading-sheet--non-selectable" : ""}`}
                  aria-label={`${state.snapshot.title} 正文`}
                  data-content-kind={isSpreadsheet ? undefined : "snapshot"}
                  data-content-snapshot-id={isSpreadsheet ? undefined : state.snapshot.id}
                >
                  <ReadingBlocks
                    blocks={state.snapshot.blocks}
                    highlight={activeRestore}
                    resourceBaseUrl={`/v1/research-sessions/${encodeURIComponent(state.snapshot.sessionId)}/content/${encodeURIComponent(state.snapshot.id)}/resources`}
                  />
                </article>
              </div>
            </div>
            {!isSpreadsheet ? (
              <FloatingCitationPins
                containerRef={scrollRef}
                citations={activeCitations}
                snapshotId={state.snapshot.id}
                contentRevision={`${state.snapshot.id}:${restoreKey}`}
                flashingCardId={flashingCitationId}
                onOpenEditor={handleOpenPinEditor}
              />
            ) : null}
          </>
        )}
      </div>

      {enableSelectionActions && state.kind === "ready" && !archived && !isSpreadsheet ? (
        <SelectionSurface
          sessionId={sessionId}
          onCite={handleLocalCite}
          onMark={handleLocalMark}
          onSelectionActivity={dismissRestoreHighlight}
          acceptsAnchor={(anchor) =>
            anchor.kind === "snapshot" && anchor.contentSnapshotId === state.snapshot.id
          }
        />
      ) : null}
      {localCitationEditor && editingCitation ? (
        <CitationQuestionEditor
          key={localCitationEditor.id}
          rect={localCitationEditor.rect}
          question={editingCitation.question}
          index={editingCitationIndex >= 0 ? editingCitationIndex + 1 : undefined}
          sourceTitle={editingCitation.sourceTitle}
          excerpt={editingCitation.text}
          onRemove={() => localCitations.remove(localCitationEditor.id)}
          onChange={(value) => localCitations.editQuestion(localCitationEditor.id, value)}
          onClose={() => setLocalCitationEditor(null)}
        />
      ) : null}
      {markEditor ? (
        <MarkNoteEditor
          rect={markEditor.rect}
          selectedText={markEditor.text}
          existingNote={markEditor.pending}
          onAutoCollapse={() => setMarkEditor(null)}
          onSaveNote={(note) => void saveMarkNote(note)}
        />
      ) : null}
    </aside>
  );
}

function parseSearchBlockQuery(searchParams: URLSearchParams): SearchBlockQuery | null | undefined {
  const blockId = searchParams.get("searchBlock");
  const rawStart = searchParams.get("searchStart");
  const rawEnd = searchParams.get("searchEnd");
  const version = searchParams.get("searchVersion") ?? undefined;
  if (blockId === null && rawStart === null && rawEnd === null && version === undefined) return undefined;
  if (!blockId || rawStart === null || rawEnd === null || !/^\d+$/u.test(rawStart) || !/^\d+$/u.test(rawEnd)) {
    return null;
  }
  const start = Number(rawStart);
  const end = Number(rawEnd);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start) return null;
  return { blockId, start, end, version };
}

function parseMaterialCitationQuery(searchParams: URLSearchParams): MaterialCitationQuery | null | undefined {
  const taskId = searchParams.get("materialTask");
  const generationAttempt = searchParams.get("materialAttempt");
  const citationId = searchParams.get("materialCitation");
  if (taskId === null && generationAttempt === null && citationId === null) return undefined;
  if (!taskId || !citationId || !generationAttempt || !/^[1-9]\d*$/u.test(generationAttempt)) return null;
  const attempt = Number(generationAttempt);
  if (!Number.isSafeInteger(attempt)) return null;
  return { taskId, generationAttempt: attempt, citationId };
}

function validSourceRange(citation: LocalMaterialCitation, block: ResearchContentBlock): boolean {
  return (
    Number.isSafeInteger(citation.sourceStartOffset) &&
    Number.isSafeInteger(citation.sourceEndOffset) &&
    citation.sourceStartOffset >= 0 &&
    citation.sourceEndOffset > citation.sourceStartOffset &&
    citation.sourceEndOffset <= block.text.length
  );
}

function validReportRange(citation: LocalMaterialCitation, content: string): boolean {
  return (
    Number.isSafeInteger(citation.startOffset) &&
    Number.isSafeInteger(citation.endOffset) &&
    citation.startOffset >= 0 &&
    citation.endOffset > citation.startOffset &&
    citation.endOffset <= content.length
  );
}

/** Compare only stable structural metadata; imported source text is never duplicated in the citation sidecar. */
function sameStructuralAnchor(
  expected: LocalMaterialCitation["sourceAnchor"],
  actual: ResearchContentAnchor,
): boolean {
  if (expected.kind !== actual.kind) return false;
  switch (actual.kind) {
    case "text":
      return expected.kind === "text" && actual.startLine === expected.startLine && actual.endLine === expected.endLine;
    case "markdown":
      return (
        expected.kind === "markdown" &&
        actual.startLine === expected.startLine &&
        actual.endLine === expected.endLine &&
        actual.blockType === expected.blockType
      );
    case "docx":
      return (
        expected.kind === "docx" &&
        actual.paragraphIndex === expected.paragraphIndex &&
        actual.blockType === expected.blockType
      );
    case "pdf":
      return expected.kind === "pdf" && actual.pageNumber === expected.pageNumber;
  }
}
