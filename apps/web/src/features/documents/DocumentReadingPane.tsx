import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import {
  attachResearchChapterLocations,
  deriveImportRuleChapters,
  resolveResearchStableLocation,
  snapshotSelectionSource,
  researchContentIsMarkdown,
  type ResearchContentBlock,
  type ResearchDocumentExplanationRecord,
  type ResearchNodeRecord,
  type ResearchSelectionAnchor,
  type ResearchSelectionRecord,
  type TermMarker,
} from "@clew/capture-contracts";
import { markdownStableVisibleText, projectMarkdownDocument, projectMarkdownSourceRange } from "@clew/markdown-projection";
import { apiErrorCopy } from "../../api/errors";
import {
  applyDocumentExplanationEvent,
  connectDocumentExplanationEvents as defaultConnectDocumentExplanationEvents,
  isExplanationStreamActive,
  preserveActiveToolLabelOnHydration,
  type TermPreviewEventStream,
} from "../../api/term-preview-events";
import { anchorCaption } from "../../app/anchorCaption";
import { useServices } from "../../app/services";
import { usePrefersReducedMotion } from "../../app/usePrefersReducedMotion";
import { Button, Icon } from "../../components/ui";
import type { RenderedTermMarker } from "../../components/MarkdownContent";
import { Skeleton } from "../../components/Skeleton/Skeleton";
import { MATERIAL_FORMAT_TAG, resolveMaterialFormatKind } from "../chat-composer/ComposerExtraContext";
import { AttachmentSplitReader } from "../imports/AttachmentSplitReader";
import { ReadingBlocks } from "../imports/ReadingBlocks";
import { ReadingChapterNav } from "../imports/ReadingChapterNav";
import { CARD_WIDTH_MIN, cardWidthPercent } from "../research-session/folder-deck-utils";
import { TermExplanationSurface, type SelectedExplanation } from "../research-session/TermExplanationSurface";
import type { LiveCardWidthSnapshot, LiveCardWidthStore } from "../research-session/useDeckCardWidth";
import { termPreviewClientKey } from "../research-session/useTermPreviews";
import { FloatingCitationPins } from "../selection/FloatingCitationPins";
import { SelectionRestoreFallback } from "../selection/SelectionRestoreFallback";
import { resolveHighlight, selectionIdempotencyKey } from "../selection/selection-highlight";
import { scrollSelectionMarkIntoView } from "../selection/selection-scroll";
import type { SelectionRect } from "../selection/useSelection";
import type { CitationDraft } from "../selection/useSelectionCitation";
import { DocumentOriginPeek, type DocumentOriginHint } from "./DocumentOriginPeek";
import type { DocumentSessionController } from "./useDocumentSession";

export type DocumentDisplayMode = "translated" | "bilingual" | "original";
export type DocumentLeftTab = "document" | "attachment";

export interface DocumentPreviewAttachment {
  sessionId?: string;
  snapshotId: string;
  title?: string;
  sizeBytes?: number;
  archived?: boolean;
  selectionId?: string | null;
  source?: "url" | "local";
}

export interface DocumentReadingPaneHandle {
  focusDocument(): void;
  explainSelection(anchor: ResearchSelectionAnchor, rect: SelectionRect): void;
  locateSelection(selection: ResearchSelectionRecord): void;
  captureScrollTop(): number;
  findCitationPin(cardId: string): HTMLElement | null;
}

const DISPLAY_MODE_STORAGE_PREFIX = "clew.web.doc-display-mode:";
const NOOP_SUBSCRIBE = () => () => {};
const DEFAULT_WIDTH_SNAPSHOT: LiveCardWidthSnapshot = { widthPx: CARD_WIDTH_MIN, visible: false };
const GET_DEFAULT_WIDTH_SNAPSHOT = () => DEFAULT_WIDTH_SNAPSHOT;

export function loadDocumentDisplayMode(documentId: string): DocumentDisplayMode {
  if (!documentId || typeof window === "undefined") return "translated";
  try {
    const raw = window.localStorage.getItem(`${DISPLAY_MODE_STORAGE_PREFIX}${documentId}`);
    if (raw === "translated" || raw === "bilingual" || raw === "original") return raw;
  } catch {
    // Optional localStorage persistence.
  }
  return "translated";
}

export function saveDocumentDisplayMode(documentId: string, mode: DocumentDisplayMode): void {
  if (!documentId || typeof window === "undefined") return;
  try {
    window.localStorage.setItem(`${DISPLAY_MODE_STORAGE_PREFIX}${documentId}`, mode);
  } catch {
    // Optional localStorage persistence.
  }
}

type DocRestoreHighlight =
  | {
      kind: "found";
      blockId: string;
      start: number;
      end: number;
      ranges?: Array<{ blockId: string; start: number; end: number }>;
    }
  | { kind: "fallback"; caption: string }
  | { kind: "version_mismatch"; selection: ResearchSelectionRecord };

export interface DocumentReadingPaneProps {
  documentId: string;
  docSession: DocumentSessionController;
  activeNodeId: string;
  archived: boolean;
  displayMode: DocumentDisplayMode;
  onChangeDisplayMode: (mode: DocumentDisplayMode) => void;
  previewAttachment: DocumentPreviewAttachment | null;
  activeLeftTab: DocumentLeftTab;
  onSelectLeftTab: (tab: DocumentLeftTab) => void;
  onClosePreviewAttachment: () => void;
  onOpenHistoricalSnapshot: (snapshotId: string, selectionId: string) => void;
  onLoadedAttachmentTitle: (snapshotId: string, title: string, attachmentId?: string) => void;
  leftRailHost: HTMLDivElement | null;
  widthStore?: LiveCardWidthStore;
  isCompactViewport: boolean;
  isHidden: boolean;
  isSolo: boolean;
  settingsOpen: boolean;
  citations: readonly CitationDraft[];
  flashingCitationId: string | null;
  onOpenCitationEditor: (cardId: string, rect: SelectionRect) => void;
  selectionActivityNonce: number;
  urlSelectionId: string | null;
  urlSelectionSettled?: boolean;
  urlPreviewSnapshot: string | null;
  restoredSelection: ResearchSelectionRecord | null;
  originHint?: DocumentOriginHint | null;
  onCollapseLeftPane?: () => void;
  onExpandRightPane?: () => void;
  onDropFiles?: (files: File[]) => void;
  onChildGrown: (child: ResearchNodeRecord) => void;
}

/**
 * Pure left-pane document reading & materials view hosted inside `ResearchSessionWorkspace`.
 * Keeps the main document scroll surface alive across all intra-session card transitions,
 * hosts per-document persisted `译文 / 双语 / 原文` controls, outer-left `ReadingChapterNav`,
 * and lightweight `[主文档 | 附件/历史快照 ×]` tabs without trapezoid tabs or composer portals.
 */
export const DocumentReadingPane = forwardRef<DocumentReadingPaneHandle, DocumentReadingPaneProps>(
  function DocumentReadingPane(
    {
      documentId,
      docSession,
      activeNodeId,
      archived,
      displayMode,
      onChangeDisplayMode,
      previewAttachment,
      activeLeftTab,
      onSelectLeftTab,
      onClosePreviewAttachment,
      onOpenHistoricalSnapshot,
      onLoadedAttachmentTitle,
      leftRailHost,
      widthStore,
      isCompactViewport,
      isHidden,
      isSolo,
      settingsOpen,
      citations,
      flashingCitationId,
      onOpenCitationEditor,
      selectionActivityNonce,
      urlSelectionId,
      urlSelectionSettled = true,
      urlPreviewSnapshot,
      restoredSelection,
      originHint = null,
      onCollapseLeftPane,
      onExpandRightPane,
      onDropFiles,
      onChildGrown,
    },
    ref,
  ) {
    const { api, connectDocumentExplanationEvents = defaultConnectDocumentExplanationEvents } = useServices();
    const location = useLocation();
    const [searchParams, setSearchParams] = useSearchParams();
    const reducedMotion = usePrefersReducedMotion();

    const { view, error, setError, refresh, updateView } = docSession;
    const [translateMenuOpen, setTranslateMenuOpen] = useState(false);
    const [selectedExplanation, setSelectedExplanation] = useState<SelectedExplanation>();
    const [previews, setPreviews] = useState<Record<string, ResearchDocumentExplanationRecord>>({});
    const [requestErrors, setRequestErrors] = useState<Record<string, string>>({});
    const [locatedSelection, setLocatedSelection] = useState<{ selection: ResearchSelectionRecord; nonce: number } | null>(null);
    const [restoreDismissed, setRestoreDismissed] = useState(false);
    const [dismissedOriginKey, setDismissedOriginKey] = useState<string | null>(null);
    const [dragActive, setDragActive] = useState(false);
    const [submittingTranslation, setSubmittingTranslation] = useState(false);
    const [retryingImport, setRetryingImport] = useState(false);
    const lastSelectionRequestRef = useRef<{ anchor: ResearchSelectionAnchor; rect?: SelectionRect } | null>(null);

    const dragDepthRef = useRef(0);
    const readingRef = useRef<HTMLDivElement>(null);
    const articleRef = useRef<HTMLElement>(null);
    const translateRef = useRef<HTMLDivElement>(null);
    const docFocusPulseTimerRef = useRef<number | null>(null);
    const docRestoreFlashTimerRef = useRef<number | null>(null);
    const saveProgressTimerRef = useRef<number | null>(null);
    const explanationStreamsRef = useRef(new Map<string, TermPreviewEventStream>());
    const gapSyncingRef = useRef(new Set<string>());
    const explanationScopeRef = useRef(0);
    const previewsRef = useRef(previews);
    const updatePreviews = useCallback(
      (
        updater:
          | Record<string, ResearchDocumentExplanationRecord>
          | ((current: Record<string, ResearchDocumentExplanationRecord>) => Record<string, ResearchDocumentExplanationRecord>),
      ) => {
        const next = typeof updater === "function" ? updater(previewsRef.current) : updater;
        if (next !== previewsRef.current) {
          previewsRef.current = next;
          setPreviews(next);
        }
      },
      [],
    );
    const restoredProgressRef = useRef("");
    const initialUrlSelectionRef = useRef<{ documentId: string; selId: string | null }>({
      documentId,
      selId: urlSelectionId,
    });
    const restoreScrollCleanupRef = useRef<(() => void) | null>(null);
    const consumedDocSelectionKeyRef = useRef<string | null>(null);
    const translationSubmission = useRef<{ documentId: string; operation: string; key: string } | undefined>(undefined);
    const savedScrollTopRef = useRef(0);
    const effectiveLeftTab: DocumentLeftTab = previewAttachment ? activeLeftTab : "document";
    const effectivelyHidden = isHidden || effectiveLeftTab !== "document";
    const effectivelyHiddenRef = useRef(effectivelyHidden);
    effectivelyHiddenRef.current = effectivelyHidden;
    const wasHiddenRef = useRef(effectivelyHidden);

    const liveWidth = useSyncExternalStore(
      widthStore?.subscribe ?? NOOP_SUBSCRIBE,
      widthStore?.getSnapshot ?? GET_DEFAULT_WIDTH_SNAPSHOT,
      widthStore?.getSnapshot ?? GET_DEFAULT_WIDTH_SNAPSHOT,
    );

    const clearSaveProgressTimer = useCallback(() => {
      if (saveProgressTimerRef.current !== null) {
        window.clearTimeout(saveProgressTimerRef.current);
        saveProgressTimerRef.current = null;
      }
    }, []);

    const closeExplanationStreams = useCallback(() => {
      for (const stream of explanationStreamsRef.current.values()) {
        stream.close();
      }
      explanationStreamsRef.current.clear();
      gapSyncingRef.current.clear();
    }, []);

    const closeExplanationStream = useCallback((id: string) => {
      explanationStreamsRef.current.get(id)?.close();
      explanationStreamsRef.current.delete(id);
      gapSyncingRef.current.delete(id);
    }, []);

    const stopRestoreScroll = useCallback(() => {
      restoreScrollCleanupRef.current?.();
      restoreScrollCleanupRef.current = null;
    }, []);

    useEffect(
      () => () => {
        explanationScopeRef.current += 1;
        closeExplanationStreams();
        clearSaveProgressTimer();
        stopRestoreScroll();
        if (docFocusPulseTimerRef.current !== null) window.clearTimeout(docFocusPulseTimerRef.current);
        if (docRestoreFlashTimerRef.current !== null) window.clearTimeout(docRestoreFlashTimerRef.current);
      },
      [clearSaveProgressTimer, closeExplanationStreams, stopRestoreScroll],
    );

    useEffect(() => {
      explanationScopeRef.current += 1;
      closeExplanationStreams();
      clearSaveProgressTimer();
      stopRestoreScroll();
      updatePreviews({});
      setRequestErrors({});
      setSelectedExplanation(undefined);
      setTranslateMenuOpen(false);
      setSubmittingTranslation(false);
      dragDepthRef.current = 0;
      setDragActive(false);
      setLocatedSelection(null);
      setRestoreDismissed(false);
      setDismissedOriginKey(null);
      consumedDocSelectionKeyRef.current = null;
      restoredProgressRef.current = "";
      initialUrlSelectionRef.current = { documentId, selId: urlSelectionId };
      savedScrollTopRef.current = 0;
      if (readingRef.current) {
        readingRef.current.scrollTop = 0;
      }
      // Intentionally keyed only on documentId so later ?sel= stripping does not reset state (G11).
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [clearSaveProgressTimer, closeExplanationStreams, documentId, stopRestoreScroll]);

    useEffect(() => {
      if (urlSelectionId) {
        setLocatedSelection(null);
        setRestoreDismissed(false);
        consumedDocSelectionKeyRef.current = null;
      }
    }, [urlSelectionId]);

    useEffect(() => {
      setLocatedSelection(null);
    }, [activeNodeId]);

    useEffect(() => {
      if (restoreDismissed) stopRestoreScroll();
    }, [restoreDismissed, stopRestoreScroll]);

    // Dismiss translate popover on outside click / Escape.
    useEffect(() => {
      if (!translateMenuOpen) return;
      const onPointerDown = (event: PointerEvent) => {
        const target = event.target as Node | null;
        if (translateRef.current && target && !translateRef.current.contains(target)) {
          setTranslateMenuOpen(false);
        }
      };
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === "Escape") {
          setTranslateMenuOpen(false);
        }
      };
      window.addEventListener("pointerdown", onPointerDown);
      window.addEventListener("keydown", onKeyDown);
      return () => {
        window.removeEventListener("pointerdown", onPointerDown);
        window.removeEventListener("keydown", onKeyDown);
      };
    }, [translateMenuOpen]);

    // Restore scrollTop immediately when unfolding from display:none or returning from attachment tab (G9).
    useLayoutEffect(() => {
      if (wasHiddenRef.current && !effectivelyHidden && readingRef.current) {
        readingRef.current.scrollTop = savedScrollTopRef.current;
      }
      wasHiddenRef.current = effectivelyHidden;
    }, [effectivelyHidden]);

    // Dismiss restore highlight on new manual selection activity (with mark-intersection guard).
    const prevDismissSignalRef = useRef(selectionActivityNonce);
    useEffect(() => {
      if (selectionActivityNonce === prevDismissSignalRef.current) return;
      prevDismissSignalRef.current = selectionActivityNonce;
      const domSelection = typeof window.getSelection === "function" ? window.getSelection() : null;
      if (domSelection && domSelection.rangeCount > 0 && !domSelection.isCollapsed) {
        const range = domSelection.getRangeAt(0);
        const marks = Array.from(articleRef.current?.querySelectorAll("[data-selection-mark]") ?? []);
        const touchesMark = marks.some((mark) => {
          try {
            return range.intersectsNode(mark);
          } catch {
            return false;
          }
        });
        if (touchesMark) return;
      }
      setRestoreDismissed(true);
    }, [selectionActivityNonce]);

    const currentContent = view?.currentContent;
    const originalContent = view?.originalContent;
    const hasCompletedTranslation = Boolean(currentContent && originalContent && currentContent.id !== originalContent.id);
    const effectiveDisplayMode: DocumentDisplayMode = hasCompletedTranslation ? displayMode : "translated";
    const displaySnapshot = effectiveDisplayMode === "original" && originalContent ? originalContent : currentContent;

    useEffect(() => {
      stopRestoreScroll();
    }, [displaySnapshot?.id, stopRestoreScroll]);

    const bilingualOriginals = useMemo(() => {
      if (effectiveDisplayMode !== "bilingual" || !originalContent) return undefined;
      const map = new Map<number, ResearchContentBlock>();
      for (const block of originalContent.blocks) {
        map.set(block.ordinal, block);
      }
      return map;
    }, [effectiveDisplayMode, originalContent]);

    const activeSelectionForRestore = locatedSelection?.selection ?? restoredSelection;
    const originDismissed = Boolean(originHint && dismissedOriginKey === originHint.key);

    const resolveSelectionHighlightOnSnapshot = useCallback(
      (selection: ResearchSelectionRecord): DocRestoreHighlight | null => {
        if (!displaySnapshot || selection.anchor.kind !== "snapshot") return null;
        const anchor = selection.anchor;
        if (anchor.contentSnapshotId !== displaySnapshot.id) {
          if (effectiveDisplayMode === "original" && currentContent && anchor.contentSnapshotId === currentContent.id) {
            return null;
          }
          if (effectiveDisplayMode !== "original" && originalContent && anchor.contentSnapshotId === originalContent.id) {
            return null;
          }
          return { kind: "version_mismatch", selection };
        }
        const block = displaySnapshot.blocks.find((candidate) => candidate.id === anchor.blockId);
        if (!block) return { kind: "fallback", caption: `《${displaySnapshot.title}》内` };
        if (anchor.location) {
          const selected = snapshotSelectionSource(displaySnapshot.blocks, anchor);
          if (!selected) return { kind: "fallback", caption: anchorCaption(block) };
          const projection = researchContentIsMarkdown(block) ? projectMarkdownDocument(selected.source) : undefined;
          const resolved = resolveResearchStableLocation(anchor.location, {
            contentId: block.id,
            bodyVersionId: displaySnapshot.id,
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
          exact: selection.text,
        });
        return legacy
          ? { kind: "found", blockId: block.id, start: legacy.start, end: legacy.end }
          : { kind: "fallback", caption: anchorCaption(block) };
      },
      [currentContent, displaySnapshot, effectiveDisplayMode, originalContent],
    );

    const selectionRestore = useMemo<DocRestoreHighlight | null>(() => {
      if (!activeSelectionForRestore || !displaySnapshot || activeSelectionForRestore.anchor.kind !== "snapshot") {
        return null;
      }
      const anchor = activeSelectionForRestore.anchor;
      if (
        !locatedSelection &&
        ((previewAttachment && anchor.contentSnapshotId === previewAttachment.snapshotId) ||
          (urlPreviewSnapshot && urlPreviewSnapshot === anchor.contentSnapshotId && urlPreviewSnapshot !== displaySnapshot.id))
      ) {
        return null;
      }
      return resolveSelectionHighlightOnSnapshot(activeSelectionForRestore);
    }, [
      activeSelectionForRestore,
      displaySnapshot,
      locatedSelection,
      previewAttachment,
      resolveSelectionHighlightOnSnapshot,
      urlPreviewSnapshot,
    ]);

    const activeRestoreHighlight = !restoreDismissed && selectionRestore?.kind === "found" ? selectionRestore : undefined;

    // Soft highlight for intra-session origin hints: renders `<mark>` without forcing left-pane scroll (D5).
    const softOriginHighlight = useMemo(() => {
      if (activeRestoreHighlight || !originHint || originDismissed || !displaySnapshot) return undefined;
      if (originHint.selection.anchor.kind !== "snapshot") return undefined;
      if (originHint.selection.anchor.contentSnapshotId !== displaySnapshot.id) return undefined;
      const resolved = resolveSelectionHighlightOnSnapshot(originHint.selection);
      return resolved?.kind === "found" ? resolved : undefined;
    }, [activeRestoreHighlight, displaySnapshot, originDismissed, originHint, resolveSelectionHighlightOnSnapshot]);

    const renderedHighlight = activeRestoreHighlight ?? softOriginHighlight;

    const triggerMarkPulse = useCallback(
      (markEl: HTMLElement | null) => {
        if (!markEl || reducedMotion) return;
        markEl.classList.remove("is-return-flash");
        void markEl.offsetWidth;
        markEl.classList.add("is-return-flash");
        if (docRestoreFlashTimerRef.current !== null) window.clearTimeout(docRestoreFlashTimerRef.current);
        docRestoreFlashTimerRef.current = window.setTimeout(() => {
          markEl.classList.remove("is-return-flash");
          docRestoreFlashTimerRef.current = null;
        }, 1400);
      },
      [reducedMotion],
    );

    const handleOriginArrivalInView = useCallback(() => {
      if (effectivelyHiddenRef.current) return;
      const markEl = articleRef.current?.querySelector<HTMLElement>("[data-selection-mark]") ?? null;
      triggerMarkPulse(markEl);
    }, [triggerMarkPulse]);

    const handleLocateSelectionInternal = useCallback((selection: ResearchSelectionRecord) => {
      setRestoreDismissed(false);
      consumedDocSelectionKeyRef.current = null;
      setLocatedSelection((prev) => ({ selection, nonce: (prev?.nonce ?? 0) + 1 }));
    }, []);

    const handleSwitchLanguageAndLocate = useCallback(
      (mode: "translated" | "original", selection: ResearchSelectionRecord) => {
        onChangeDisplayMode(mode);
        handleLocateSelectionInternal(selection);
      },
      [handleLocateSelectionInternal, onChangeDisplayMode],
    );

    const restoreFocusKey = activeRestoreHighlight
      ? `${locatedSelection?.nonce ?? 0}:${displaySnapshot?.id ?? ""}:${activeRestoreHighlight.blockId}:${activeRestoreHighlight.start}:${activeRestoreHighlight.end}`
      : "";

    useEffect(() => {
      if (effectivelyHidden || !activeRestoreHighlight || !displaySnapshot) return;
      if (consumedDocSelectionKeyRef.current === restoreFocusKey) return;
      const markEl = articleRef.current?.querySelector<HTMLElement>("[data-selection-mark]");
      if (!markEl) return;
      consumedDocSelectionKeyRef.current = restoreFocusKey;
      restoredProgressRef.current = `${documentId}:${displaySnapshot.id}`;
      stopRestoreScroll();
      restoreScrollCleanupRef.current = scrollSelectionMarkIntoView({
        container: readingRef.current,
        contentRoot: articleRef.current,
        mark: markEl,
        reducedMotion,
      });
      triggerMarkPulse(markEl);
      if (!locatedSelection && !settingsOpen && (!urlSelectionId || urlSelectionSettled) && searchParams.has("sel")) {
        const next = new URLSearchParams(searchParams);
        next.delete("sel");
        setSearchParams(next, { replace: true });
      }
    }, [
      activeRestoreHighlight,
      displaySnapshot,
      documentId,
      effectivelyHidden,
      locatedSelection,
      reducedMotion,
      restoreFocusKey,
      searchParams,
      setSearchParams,
      settingsOpen,
      stopRestoreScroll,
      triggerMarkPulse,
      urlSelectionId,
      urlSelectionSettled,
    ]);

    // G11 / G13: Uniformly strip external `?sel=` in fallback, version_mismatch, or post-settings-close found states
    // once the current urlSelectionId lookup has settled (never stripping an incoming unsettled ?sel=).
    useEffect(() => {
      if (effectivelyHidden || locatedSelection || settingsOpen) return;
      if (!selectionRestore || !urlSelectionId || !urlSelectionSettled) return;
      if (selectionRestore.kind === "found" && consumedDocSelectionKeyRef.current !== restoreFocusKey) return;
      if (!searchParams.has("sel")) return;
      const next = new URLSearchParams(searchParams);
      next.delete("sel");
      setSearchParams(next, { replace: true });
    }, [
      effectivelyHidden,
      locatedSelection,
      restoreFocusKey,
      searchParams,
      selectionRestore,
      setSearchParams,
      settingsOpen,
      urlSelectionId,
      urlSelectionSettled,
    ]);

    // G11: Restore saved reading scroll progress at most once per (documentId, snapshotId) on initial mount
    // when no initial `?sel=` targets this document; decoupled from subsequent `?sel=` stripping.
    useEffect(() => {
      if (effectivelyHidden || !currentContent || !view?.readingProgress || !readingRef.current) {
        return;
      }
      const progressKey = `${documentId}:${currentContent.id}`;
      if (restoredProgressRef.current === progressKey) return;
      if (locatedSelection) {
        restoredProgressRef.current = progressKey;
        return;
      }
      const initialSel = initialUrlSelectionRef.current;
      if (initialSel.documentId === documentId && initialSel.selId) {
        if (!urlSelectionSettled) return;
        const targetsCurrentDocument = Boolean(
          restoredSelection?.anchor.kind === "snapshot" &&
            (restoredSelection.anchor.contentSnapshotId === currentContent.id ||
              (originalContent && restoredSelection.anchor.contentSnapshotId === originalContent.id)),
        );
        if (targetsCurrentDocument) {
          restoredProgressRef.current = progressKey;
          return;
        }
      }
      restoredProgressRef.current = progressKey;
      const nextTop = view.readingProgress.snapshotId === currentContent.id ? view.readingProgress.scrollTop ?? 0 : 0;
      readingRef.current.scrollTop = nextTop;
      savedScrollTopRef.current = nextTop;
    }, [
      currentContent,
      documentId,
      effectivelyHidden,
      locatedSelection,
      originalContent,
      restoredSelection,
      urlSelectionSettled,
      view?.readingProgress,
    ]);

    const connectExplanationStream = useCallback(
      (explanation: ResearchDocumentExplanationRecord) => {
        if (!isExplanationStreamActive(explanation)) return;
        if (explanationStreamsRef.current.has(explanation.id)) return;
        const scope = explanationScopeRef.current;
        const stream = connectDocumentExplanationEvents({
          taskId: explanation.id,
          getTask: (id) => api.getDocumentExplanation(id),
          onConnected: () => {
            gapSyncingRef.current.delete(explanation.id);
          },
          onEvent: (event) => {
            if (scope !== explanationScopeRef.current) return;
            const targetId = event.type === "delta" || event.type === "thinking_delta" || event.type === "activity"
              ? event.explanationId
              : event.explanation.id;
            if (targetId !== explanation.id) return;
            if (event.type === "snapshot") {
              gapSyncingRef.current.delete(explanation.id);
            }
            const current = previewsRef.current[explanation.id];
            const applied = applyDocumentExplanationEvent(current, event);
            if (applied.gap) {
              if (!gapSyncingRef.current.has(explanation.id)) {
                gapSyncingRef.current.add(explanation.id);
                explanationStreamsRef.current.get(explanation.id)?.syncNow({ force: true });
              }
              return;
            }
            if (applied.record && applied.record !== current) {
              const record = applied.record;
              updatePreviews((existing) => ({ ...existing, [explanation.id]: record }));
            }
          },
          onTask: (updated) => {
            if (scope !== explanationScopeRef.current || updated.id !== explanation.id) return;
            updatePreviews((existing) => ({
              ...existing,
              [updated.id]: preserveActiveToolLabelOnHydration(existing[updated.id], updated),
            }));
            if (!isExplanationStreamActive(updated)) closeExplanationStream(explanation.id);
          },
          onReconnecting: () => undefined,
          onFallbackToPolling: () => undefined,
        });
        explanationStreamsRef.current.set(explanation.id, stream);
      },
      [api, closeExplanationStream, connectDocumentExplanationEvents, updatePreviews],
    );

    useEffect(() => {
      const syncAll = () => {
        for (const stream of explanationStreamsRef.current.values()) stream.syncNow({ force: false });
      };
      const onVisibilityChange = () => {
        if (document.visibilityState !== "visible") return;
        syncAll();
      };
      document.addEventListener("visibilitychange", onVisibilityChange);
      window.addEventListener("online", syncAll);
      return () => {
        document.removeEventListener("visibilitychange", onVisibilityChange);
        window.removeEventListener("online", syncAll);
      };
    }, []);

    // Hydrate persisted document explanations and unbind conceptNodeId cleanly when child nodes are deleted.
    useEffect(() => {
      const activeDocumentId = view?.document.id;
      const saved = view?.explanations;
      if (!activeDocumentId || !Array.isArray(saved)) return;
      const relevant = saved.filter((entry) => entry.documentId === activeDocumentId);
      const relevantById = new Map(relevant.map((entry) => [entry.id, entry]));
      updatePreviews((existing) => {
        let changed = false;
        const next: Record<string, ResearchDocumentExplanationRecord> = {};
        for (const [id, current] of Object.entries(existing)) {
          if (current.documentId !== activeDocumentId) {
            changed = true;
            continue;
          }
          if (relevantById.has(id)) continue;
          if (isExplanationStreamActive(current)) {
            next[id] = current;
          } else {
            changed = true;
          }
        }
        for (const explanation of relevant) {
          const current = existing[explanation.id];
          if (current && isExplanationStreamActive(current) && explanationStreamsRef.current.has(explanation.id)) {
            const incomingIsTerminal = !isExplanationStreamActive(explanation);
            const incomingOlderOrShorter =
              explanation.updatedAt <= current.updatedAt ||
              (explanation.status === current.status &&
                explanation.expanding?.status === current.expanding?.status &&
                explanation.content.length < current.content.length &&
                (explanation.expanding?.content.length ?? 0) <= (current.expanding?.content.length ?? 0));
            if (!incomingIsTerminal && incomingOlderOrShorter) {
              next[explanation.id] = current;
              continue;
            }
          }
          const hydrated = preserveActiveToolLabelOnHydration(current, explanation);
          if (
            !current ||
            hydrated.updatedAt !== current.updatedAt ||
            hydrated.conceptNodeId !== current.conceptNodeId ||
            hydrated.status !== current.status ||
            hydrated.content !== current.content ||
            hydrated.mode !== current.mode ||
            hydrated.reasoning !== current.reasoning ||
            hydrated.activeToolLabel !== current.activeToolLabel ||
            hydrated.expanding?.status !== current.expanding?.status ||
            hydrated.expanding?.content !== current.expanding?.content ||
            hydrated.expanding?.activeToolLabel !== current.expanding?.activeToolLabel
          ) {
            next[explanation.id] = hydrated;
            changed = true;
          } else {
            next[explanation.id] = current;
          }
        }
        return changed ? next : existing;
      });
      for (const explanation of relevant) {
        if (isExplanationStreamActive(explanation)) {
          connectExplanationStream(explanation);
        }
      }
    }, [connectExplanationStream, view?.document.id, view?.explanations]);

    const startExplanation = useCallback(
      async (anchor: ResearchSelectionAnchor, marker: TermMarker, rect?: SelectionRect) => {
        if (!view || !currentContent) return;
        const scope = explanationScopeRef.current;
        if (rect) setSelectedExplanation({ marker, rect });
        const key = termPreviewClientKey(currentContent.id, marker);
        try {
          // G4: snapshot selection ownership stays strictly on rootNodeId.
          const selection = (
            await api.createResearchSelection(
              view.document.sessionId,
              { anchor, nodeId: view.document.rootNodeId },
              selectionIdempotencyKey(anchor),
            )
          ).selection;
          if (scope !== explanationScopeRef.current) return;
          const preview = await api.startDocumentExplanation(view.document.id, selection.id);
          if (scope !== explanationScopeRef.current) return;
          updatePreviews((existing) => ({ ...existing, [preview.id]: preview }));
          setRequestErrors((existing) => ({ ...existing, [key]: "" }));
          if (isExplanationStreamActive(preview)) connectExplanationStream(preview);
        } catch (cause) {
          if (scope !== explanationScopeRef.current) return;
          setRequestErrors((existing) => ({ ...existing, [key]: apiErrorCopy(cause).body }));
        }
      },
      [api, connectExplanationStream, currentContent, updatePreviews, view],
    );

    const expandExplanation = useCallback(
      (preview: ResearchDocumentExplanationRecord) => {
        if (preview.conceptNodeId || (preview.mode ?? "compact") === "detailed" || isExplanationStreamActive(preview)) return;
        closeExplanationStream(preview.id);
        const scope = explanationScopeRef.current;
        void api.expandDocumentExplanation(preview.id).then((updated) => {
          if (scope !== explanationScopeRef.current) return;
          updatePreviews((existing) => ({ ...existing, [updated.id]: updated }));
          connectExplanationStream(updated);
        }).catch((cause) => {
          if (scope === explanationScopeRef.current) setError(apiErrorCopy(cause).body);
        });
      },
      [api, closeExplanationStream, connectExplanationStream, setError, updatePreviews],
    );

    const startMarker = useCallback(
      (_contentId: string, marker: TermMarker) => {
        if (!currentContent) return;
        const block = currentContent.blocks.find((candidate) => candidate.ordinal === marker.blockOrdinal);
        if (!block) return;
        const anchor: ResearchSelectionAnchor = {
          kind: "snapshot",
          contentSnapshotId: currentContent.id,
          blockId: block.id,
          startOffset: marker.startOffset,
          endOffset: marker.endOffset,
          exact: marker.text,
          location: marker.location ?? {
            contentId: block.id,
            bodyVersionId: currentContent.id,
            sourceRange: { startOffset: marker.startOffset, endOffset: marker.endOffset },
            exact: marker.text,
          },
        };
        void startExplanation(anchor, marker);
      },
      [currentContent, startExplanation],
    );

    const focusDocument = useCallback(() => {
      const target = articleRef.current ?? readingRef.current;
      if (!target) return;
      target.tabIndex = -1;
      target.focus({ preventScroll: true });
      const scrollEl = readingRef.current;
      if (scrollEl && !reducedMotion) {
        scrollEl.classList.remove("is-doc-focus-pulse");
        void scrollEl.offsetWidth;
        scrollEl.classList.add("is-doc-focus-pulse");
        if (docFocusPulseTimerRef.current !== null) window.clearTimeout(docFocusPulseTimerRef.current);
        docFocusPulseTimerRef.current = window.setTimeout(() => {
          scrollEl.classList.remove("is-doc-focus-pulse");
          docFocusPulseTimerRef.current = null;
        }, 900);
      }
    }, [reducedMotion]);

    useImperativeHandle(
      ref,
      () => ({
        focusDocument,
        explainSelection(anchor, rect) {
          setRestoreDismissed(true);
          if (archived || anchor.kind !== "snapshot" || !currentContent) return;
          const block = currentContent.blocks.find((candidate) => candidate.id === anchor.blockId);
          if (!block) return;
          const marker: TermMarker = {
            text: anchor.exact,
            category: "concept",
            blockOrdinal: block.ordinal,
            startOffset: anchor.startOffset,
            endOffset: anchor.endOffset,
            location: anchor.location ?? {
              contentId: block.id,
              bodyVersionId: currentContent.id,
              sourceRange: { startOffset: anchor.startOffset, endOffset: anchor.endOffset },
              exact: anchor.exact,
            },
          };
          lastSelectionRequestRef.current = { anchor, rect };
          void startExplanation(anchor, marker, rect);
        },
        locateSelection(selection) {
          handleLocateSelectionInternal(selection);
        },
        captureScrollTop() {
          if (!effectivelyHiddenRef.current && readingRef.current && readingRef.current.clientHeight > 0) {
            savedScrollTopRef.current = readingRef.current.scrollTop;
          }
          return savedScrollTopRef.current;
        },
        findCitationPin(cardId) {
          const selector = `[data-cite-pin-id="${CSS.escape(cardId)}"]`;
          return readingRef.current?.querySelector<HTMLElement>(selector) ?? null;
        },
      }),
      [currentContent, focusDocument, handleLocateSelectionInternal, startExplanation],
    );

    const markers = view?.markerTask?.status === "completed" ? view.markerTask.markers : [];
    const previewMap = useMemo(() => {
      const result: Record<string, ResearchDocumentExplanationRecord> = {};
      for (const preview of Object.values(previews)) {
        result[termPreviewClientKey(preview.snapshotId, preview.marker)] = preview;
      }
      return result;
    }, [previews]);

    const decoratedMarkers = useMemo<RenderedTermMarker[]>(() => {
      if (effectiveDisplayMode === "original" || !displaySnapshot) return [];
      return markers.map((term) => {
        const key = termPreviewClientKey(displaySnapshot.id, term);
        const preview = previewMap[key];
        const reqError = requestErrors[key];
        const explanationStatus: RenderedTermMarker["explanationStatus"] =
          reqError || preview?.status === "failed"
            ? "failed"
            : preview?.status === "completed"
              ? "completed"
              : preview
                ? "pending"
                : undefined;
        return {
          ...term,
          hasNode: Boolean(preview?.conceptNodeId),
          explanationStatus,
        };
      });
    }, [displaySnapshot, effectiveDisplayMode, markers, previewMap, requestErrors]);

    const ruleChapters = useMemo(() => {
      if (!displaySnapshot) return [];
      return attachResearchChapterLocations(displaySnapshot, deriveImportRuleChapters(displaySnapshot.blocks));
    }, [displaySnapshot]);

    if (error && !view) {
      return (
        <section className="doc-reading-pane" aria-label="文档阅读">
          <div className="doc-reading-pane__surface card-error-state">
            <h1>无法打开文档</h1>
            <p className="form-error">{error}</p>
          </div>
        </section>
      );
    }

    if (!view) {
      return (
        <section className="doc-reading-pane" aria-label="正在读取文档">
          <div className="doc-reading-pane__surface card-loading-state">
            <h1 className="sr-only">正在读取文档…</h1>
            <Skeleton variant="title" width="42%" />
            <Skeleton variant="block" />
          </div>
        </section>
      );
    }

    const translation = view.translationTask;
    const completedIds = new Set(translation?.completedBlockIds);
    const batches = translation?.protocol === "batch-v4" ? translation.batches : undefined;
    const completedBatches = batches?.filter((batch) => batch.blockIds.every((id) => completedIds.has(id))).length;
    const translating = translation?.status === "queued" || translation?.status === "running";
    const formatKind = resolveMaterialFormatKind(displaySnapshot?.title ?? "document.txt", displaySnapshot?.mimeType);

    async function triggerRetranslateOrTranslate() {
      const operation = "retranslate";
      if (
        translationSubmission.current?.documentId !== view!.document.id ||
        translationSubmission.current?.operation !== operation
      ) {
        translationSubmission.current = { documentId: view!.document.id, operation, key: crypto.randomUUID() };
      }
      setError(undefined);
      setSubmittingTranslation(true);
      setTranslateMenuOpen(false);
      try {
        await api.startDocumentTranslation(view!.document.id, {
          retranslate: true,
          idempotencyKey: translationSubmission.current.key,
        });
        translationSubmission.current = undefined;
        await refresh();
      } catch (cause) {
        setError(apiErrorCopy(cause).body);
      } finally {
        setSubmittingTranslation(false);
      }
    }

    const chapterNavNode =
      displaySnapshot && ruleChapters.length > 0 && effectiveLeftTab === "document" ? (
        <ReadingChapterNav
          chapters={ruleChapters}
          snapshotId={displaySnapshot.id}
          blocks={displaySnapshot.blocks}
          reducedMotion={reducedMotion}
          scrollContainerRef={readingRef}
          scopeRef={articleRef}
        />
      ) : null;

    return (
      <>
        {!isCompactViewport && leftRailHost && chapterNavNode ? createPortal(chapterNavNode, leftRailHost) : null}

        <section
          className="doc-reading-pane"
          data-testid="doc-reading-pane"
          data-document-id={view.document.id}
          aria-label={displaySnapshot?.title ?? "文档阅读"}
        >
          <div
            className="doc-reading-pane__surface"
            onDragEnter={(event) => {
              if (archived || !event.dataTransfer.types.includes("Files")) return;
              event.preventDefault();
              dragDepthRef.current += 1;
              setDragActive(true);
            }}
            onDragOver={(event) => {
              if (archived || !event.dataTransfer.types.includes("Files")) return;
              event.preventDefault();
            }}
            onDragLeave={(event) => {
              if (!event.dataTransfer.types.includes("Files")) return;
              dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
              if (dragDepthRef.current === 0 || !event.currentTarget.contains(event.relatedTarget as Node | null)) {
                dragDepthRef.current = 0;
                setDragActive(false);
              }
            }}
            onDrop={(event) => {
              dragDepthRef.current = 0;
              if (dragActive) setDragActive(false);
              if (archived || event.dataTransfer.files.length === 0) return;
              event.preventDefault();
              onDropFiles?.(Array.from(event.dataTransfer.files));
            }}
          >
            {dragActive ? (
              <div className="card-drop-overlay" role="status">
                松开鼠标，加入本轮附件卡
              </div>
            ) : null}

            {previewAttachment ? (
              <div className="doc-left-tabs" role="tablist" aria-label="左侧材料视图">
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveLeftTab === "document"}
                  className={`doc-pane-tab${effectiveLeftTab === "document" ? " is-active" : ""}`}
                  title={displaySnapshot?.title ?? "主文档"}
                  onClick={() => onSelectLeftTab("document")}
                >
                  <span className="doc-pane-tab__label">主文档</span>
                </button>
                <div
                  role="presentation"
                  className={`doc-pane-tab doc-pane-tab--attachment${effectiveLeftTab === "attachment" ? " is-active" : ""}`}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={effectiveLeftTab === "attachment"}
                    className="doc-pane-tab__trigger"
                    title={previewAttachment.title ?? "附件预览"}
                    onClick={() => onSelectLeftTab("attachment")}
                  >
                    <span className="doc-pane-tab__label">{previewAttachment.title ?? "附件预览"}</span>
                  </button>
                  <button
                    type="button"
                    className="doc-pane-tab__close"
                    aria-label={`关闭附件 ${previewAttachment.title ?? "附件预览"}`}
                    title="关闭附件标签"
                    onClick={onClosePreviewAttachment}
                  >
                    <Icon name="close" size={11} />
                  </button>
                </div>
                {!isCompactViewport ? (
                  <div className="doc-left-tabs__spacer">
                    {onExpandRightPane ? (
                      <button
                        type="button"
                        className="tool-chip-btn doc-pane-expand-btn"
                        aria-label="展开问答栏"
                        title="展开右侧问答栏"
                        onClick={onExpandRightPane}
                      >
                        <Icon name="dock-right" size={14} />
                        <span>问答</span>
                      </button>
                    ) : onCollapseLeftPane ? (
                      <button
                        type="button"
                        className="tool-icon-btn doc-header-icon-btn"
                        aria-label="收起文档栏"
                        title="收起文档栏，专注对话"
                        onClick={onCollapseLeftPane}
                      >
                        <Icon name="dock-left" size={15} />
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className={`doc-reading-pane__panel${effectiveLeftTab !== "document" ? " is-hidden" : ""}`}>
              <header className="doc-pane-header">
                <div className="doc-pane-header__top">
                  <div className="doc-card-crumb">
                    <span className={`split-reader__badge fan-card--${formatKind}`}>{MATERIAL_FORMAT_TAG[formatKind]}</span>
                    {view.document.pdfPages ? (
                      <span
                        className="doc-page-slice-pill"
                        title={`已导入原 PDF 页码：${view.document.pdfPages.pageRanges}`}
                      >
                        {view.document.pdfPages.totalPages
                          ? `节选 ${view.document.pdfPages.selectedPages.length}/${view.document.pdfPages.totalPages} 页`
                          : `节选 ${view.document.pdfPages.selectedPages.length} 页`}
                      </span>
                    ) : null}
                    {archived ? <span className="reading-card__readonly">已归档 · 只读</span> : null}
                    {isSolo && liveWidth.visible ? (
                      <span className="meta-pill doc-solo-width-pill" data-testid="doc-solo-width">
                        {cardWidthPercent(liveWidth.widthPx)}%
                      </span>
                    ) : null}
                  </div>

                  <div className="doc-header-actions">
                    {view.document.originalSnapshotId ? (
                      <>
                        {!archived && translating && translation ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={async () => {
                              setError(undefined);
                              try {
                                await api.cancelDocumentTranslation(translation.id);
                                await refresh();
                              } catch (cause) {
                                setError(apiErrorCopy(cause).body);
                              }
                            }}
                          >
                            取消翻译
                          </Button>
                        ) : null}

                        {!archived && translation?.status === "failed" &&
                        (translation.retryable || view.canContinueTranslationWithLatestMethod) ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={submittingTranslation}
                            aria-busy={submittingTranslation || undefined}
                            onClick={async () => {
                              setError(undefined);
                              setSubmittingTranslation(true);
                              try {
                                if (view.canContinueTranslationWithLatestMethod) {
                                  const operation = `continue:${translation.id}`;
                                  if (
                                    translationSubmission.current?.documentId !== view.document.id ||
                                    translationSubmission.current?.operation !== operation
                                  ) {
                                    translationSubmission.current = {
                                      documentId: view.document.id,
                                      operation,
                                      key: crypto.randomUUID(),
                                    };
                                  }
                                  await api.startDocumentTranslation(view.document.id, {
                                    continueFromTaskId: translation.id,
                                    idempotencyKey: translationSubmission.current.key,
                                  });
                                  translationSubmission.current = undefined;
                                } else {
                                  await api.retryDocumentTranslation(translation.id);
                                }
                                await refresh();
                              } catch (cause) {
                                setError(apiErrorCopy(cause).body);
                              } finally {
                                setSubmittingTranslation(false);
                              }
                            }}
                          >
                            {submittingTranslation
                              ? "正在提交…"
                              : view.canContinueTranslationWithLatestMethod
                                ? translation.error?.code === "length_limit"
                                  ? "使用当前模型继续翻译"
                                  : "使用新方式继续翻译"
                                : "继续未完成翻译"}
                          </Button>
                        ) : null}

                        {hasCompletedTranslation ? (
                          <div className="doc-mode-seg" role="radiogroup" aria-label="正文显示模式">
                            {(
                              [
                                ["translated", "译文"],
                                ["bilingual", "双语"],
                                ["original", "原文"],
                              ] as const
                            ).map(([mode, label]) => {
                              const active = effectiveDisplayMode === mode;
                              return (
                                <button
                                  key={mode}
                                  type="button"
                                  role="radio"
                                  aria-checked={active}
                                  className={`doc-mode-seg__btn${active ? " is-active" : ""}`}
                                  onClick={() => onChangeDisplayMode(mode)}
                                >
                                  {label}
                                </button>
                              );
                            })}
                          </div>
                        ) : null}

                        {!archived ? (
                          <div className="doc-translate-wrap" ref={translateRef}>
                            <button
                              type="button"
                              className={`tool-icon-btn doc-header-icon-btn${translateMenuOpen ? " is-toggled" : ""}`}
                              aria-label="翻译选项"
                              title="翻译与模型选项"
                              aria-expanded={translateMenuOpen}
                              onClick={() => setTranslateMenuOpen((open) => !open)}
                            >
                              <Icon name="translate" size={15} />
                            </button>
                            {translateMenuOpen ? (
                              <div className="doc-translate-popover" role="menu" aria-label="翻译与模型选项">
                                <button
                                  type="button"
                                  role="menuitem"
                                  className="doc-translate-popover__item"
                                  disabled={submittingTranslation || translating}
                                  onClick={() => void triggerRetranslateOrTranslate()}
                                >
                                  {!translation && view.document.translationMode === "none" ? "翻译为中文" : "整篇重译"}
                                </button>
                                <Link
                                  role="menuitem"
                                  className="doc-translate-popover__link"
                                  to="/settings/ai-model"
                                  state={{ backgroundLocation: location }}
                                  onClick={() => setTranslateMenuOpen(false)}
                                >
                                  翻译模型设置
                                </Link>
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                      </>
                    ) : null}

                    {!isCompactViewport && !previewAttachment ? (
                      onExpandRightPane ? (
                        <button
                          type="button"
                          className="tool-chip-btn doc-pane-expand-btn"
                          aria-label="展开问答栏"
                          title="展开右侧问答栏"
                          onClick={onExpandRightPane}
                        >
                          <Icon name="dock-right" size={14} />
                          <span>问答</span>
                        </button>
                      ) : onCollapseLeftPane ? (
                        <button
                          type="button"
                          className="tool-icon-btn doc-header-icon-btn"
                          aria-label="收起文档栏"
                          title="收起文档栏，专注对话"
                          onClick={onCollapseLeftPane}
                        >
                          <Icon name="dock-left" size={15} />
                        </button>
                      ) : null
                    ) : null}
                  </div>
                </div>

                <h2
                  className="doc-pane-header__title"
                  title={
                    displaySnapshot?.title ??
                    (view.document.status === "failed" ||
                    view.importTask?.status === "failed" ||
                    view.importTask?.status === "cancelled"
                      ? "文档解析失败"
                      : "正在解析文档")
                  }
                >
                  {displaySnapshot?.title ??
                    (view.document.status === "failed" ||
                    view.importTask?.status === "failed" ||
                    view.importTask?.status === "cancelled"
                      ? "文档解析失败"
                      : "正在解析文档")}
                </h2>
              </header>

              <div className="doc-status-stack">
                {!displaySnapshot ? (
                  view.document.status === "failed" ||
                  view.importTask?.status === "failed" ||
                  view.importTask?.status === "cancelled" ? (
                    <p className="doc-status-banner doc-status-banner--error" role="alert">
                      <span>
                        {view.document.error?.message ??
                          view.importTask?.error?.message ??
                          (view.importTask?.status === "cancelled"
                            ? "文档导入已取消。"
                            : "文档解析失败，原文件已保存，可重试或重新上传。")}
                      </span>
                      {!archived && view.importTask?.status === "failed" && view.importTask.retryable ? (
                        <button
                          className="btn-ghost btn-ghost--sm"
                          type="button"
                          disabled={retryingImport}
                          onClick={async () => {
                            setError(undefined);
                            setRetryingImport(true);
                            try {
                              await api.retryResearchImport(view.document.sessionId, view.importTask!.id);
                              await refresh();
                            } catch (cause) {
                              setError(apiErrorCopy(cause).body);
                            } finally {
                              setRetryingImport(false);
                            }
                          }}
                        >
                          {retryingImport ? "正在重试…" : "重试解析"}
                        </button>
                      ) : null}
                    </p>
                  ) : (
                    <p className="doc-status-banner" role="status">
                      原文件已保存，解析完成后即可阅读。
                    </p>
                  )
                ) : null}
                {error ? (
                  <p className="doc-status-banner doc-status-banner--error" role="alert">
                    {error}
                  </p>
                ) : null}
                {submittingTranslation ? (
                  <p className="doc-status-banner" role="status">
                    正在提交翻译请求…
                  </p>
                ) : null}
                {translation && (translating || translation.status === "failed" || translation.status === "cancelled") ? (
                  <div
                    className={`doc-status-banner${translation.status === "failed" ? " doc-status-banner--error" : ""}`}
                    role={translation.status === "failed" ? "alert" : "status"}
                  >
                    <p>
                      {batches ? `按小节批量翻译：已完成 ${completedBatches}/${batches.length} 批。` : "逐块翻译（旧任务）。"}
                      内容进度：{translation.progress.completedBlocks}/{translation.progress.totalBlocks}（含原样保留的内容）。完成前继续显示
                      {view.document.currentSnapshotId ? "当前正文" : "原文"}。
                    </p>
                    {translating && translation.validationIssues?.length ? (
                      <p>正在补译 {translation.validationIssues.length} 个未通过校验的译项，已确认内容不会重复翻译。</p>
                    ) : null}
                    {translation.status === "failed" && translation.error?.message ? (
                      <p>{translation.error.message}</p>
                    ) : null}
                    {translation.status === "failed" ? (
                      <p>
                        {view.canContinueTranslationWithLatestMethod
                          ? translation.error?.code === "length_limit"
                            ? "使用当前翻译模型继续翻译会保留已确认内容，只处理剩余内容。"
                            : "使用新方式继续翻译会保留已确认内容和原翻译模型，只处理剩余内容。"
                          : "继续未完成翻译会保留已有进度。"}
                        整篇重译会从头开始并重新产生费用。
                      </p>
                    ) : null}
                  </div>
                ) : null}
                {view.markerTask?.status === "failed" ? (
                  <p className="doc-status-banner doc-status-banner--error" role="alert">
                    <span>{view.markerTask.error?.message}</span>
                    {!archived && view.markerTask.retryable ? (
                      <button
                        className="btn-ghost btn-ghost--sm"
                        type="button"
                        onClick={async () => {
                          setError(undefined);
                          try {
                            await api.retryDocumentMarkers(view.document.id);
                            await refresh();
                          } catch (cause) {
                            setError(apiErrorCopy(cause).body);
                          }
                        }}
                      >
                        重新识别
                      </button>
                    ) : null}
                  </p>
                ) : null}
                {!restoreDismissed && selectionRestore?.kind === "version_mismatch" ? (
                  <p className="doc-status-banner" role="status">
                    正文已更新；来源位于早期正文版本。
                    <button
                      type="button"
                      className="doc-status-banner__btn"
                      onClick={() => {
                        const anchor = selectionRestore.selection.anchor;
                        if (anchor.kind === "snapshot") {
                          onOpenHistoricalSnapshot(anchor.contentSnapshotId, selectionRestore.selection.id);
                        }
                      }}
                    >
                      查看当时正文片段
                    </button>
                  </p>
                ) : null}
                {!restoreDismissed && selectionRestore?.kind === "fallback" && activeSelectionForRestore ? (
                  <SelectionRestoreFallback selection={activeSelectionForRestore} caption={selectionRestore.caption} />
                ) : null}
              </div>

              <div className="doc-reading-viewport">
                <div
                  className="reading-unit-scroll doc-reading-scroll"
                  ref={readingRef}
                  onScroll={(event) => {
                    if (effectivelyHiddenRef.current || !currentContent) return;
                    const scrollTop = event.currentTarget.scrollTop;
                    savedScrollTopRef.current = scrollTop;
                    restoredProgressRef.current = `${documentId}:${currentContent.id}`;
                    const targetDocumentId = view.document.id;
                    const targetSnapshotId = currentContent.id;
                    clearSaveProgressTimer();
                    saveProgressTimerRef.current = window.setTimeout(() => {
                      saveProgressTimerRef.current = null;
                      void api.saveDocumentReadingProgress(targetDocumentId, { snapshotId: targetSnapshotId, scrollTop });
                    }, 250);
                  }}
                >
                  {displaySnapshot ? (
                    <>
                      <div className="reading-unit-shell">
                        <div className="reading-unit-body">
                          {isCompactViewport ? chapterNavNode : null}

                          <TermExplanationSurface
                            contentId={displaySnapshot.id}
                            terms={decoratedMarkers}
                            previews={previewMap}
                            requestErrors={requestErrors}
                            readOnly={archived}
                            selectedExplanation={selectedExplanation}
                            onDismissSelection={() => setSelectedExplanation(undefined)}
                            onStart={archived ? undefined : startMarker}
                            onRetrySelection={
                              archived
                                ? undefined
                                : (marker) => {
                                    const last = lastSelectionRequestRef.current;
                                    if (last && last.anchor.exact === marker.text) {
                                      void startExplanation(last.anchor, marker, last.rect);
                                    } else {
                                      startMarker(displaySnapshot.id, marker);
                                    }
                                  }
                            }
                            onRetry={
                              archived
                                ? undefined
                                : (preview) => {
                                    closeExplanationStream(preview.id);
                                    const scope = explanationScopeRef.current;
                                    void api
                                      .retryDocumentExplanation(preview.id)
                                      .then((next) => {
                                        if (scope !== explanationScopeRef.current) return;
                                        updatePreviews((existing) => ({ ...existing, [next.id]: next }));
                                        connectExplanationStream(next);
                                      })
                                      .catch((cause) => {
                                        if (scope === explanationScopeRef.current) {
                                          setError(apiErrorCopy(cause).body);
                                        }
                                      });
                                  }
                            }
                            onExpand={archived ? undefined : expandExplanation}
                            onGrow={
                              archived
                                ? undefined
                                : async (preview) => {
                                    const scope = explanationScopeRef.current;
                                    const child = await api.growDocumentExplanation(preview.id, crypto.randomUUID());
                                    if (scope !== explanationScopeRef.current) return false;
                                    const updatedPreview = { ...preview, conceptNodeId: child.id };
                                    updatePreviews((existing) => ({
                                      ...existing,
                                      [preview.id]: updatedPreview,
                                    }));
                                    updateView((current) => {
                                      const list = current.explanations ?? [];
                                      const exists = list.some((entry) => entry.id === preview.id);
                                      return {
                                        ...current,
                                        explanations: exists
                                          ? list.map((entry) => (entry.id === preview.id ? updatedPreview : entry))
                                          : [...list, updatedPreview],
                                      };
                                    });
                                    onChildGrown(child);
                                    return true;
                                  }
                            }
                          >
                            <article
                              ref={articleRef}
                              className="reading reading-sheet"
                              aria-label={`${displaySnapshot.title} 正文`}
                              data-content-kind="snapshot"
                              data-content-snapshot-id={displaySnapshot.id}
                            >
                              <ReadingBlocks
                                blocks={displaySnapshot.blocks}
                                terms={decoratedMarkers}
                                highlight={renderedHighlight}
                                bilingualOriginals={bilingualOriginals}
                                resourceBaseUrl={`/v1/research-sessions/${encodeURIComponent(displaySnapshot.sessionId)}/content/${encodeURIComponent(displaySnapshot.id)}/resources`}
                              />
                            </article>
                          </TermExplanationSurface>
                        </div>
                      </div>
                      <FloatingCitationPins
                        containerRef={readingRef}
                        citations={citations}
                        snapshotId={displaySnapshot.id}
                        contentRevision={`${displaySnapshot.id}:${effectiveDisplayMode}:${effectivelyHidden ? "hidden" : "visible"}`}
                        flashingCardId={flashingCitationId}
                        onOpenEditor={onOpenCitationEditor}
                      />
                    </>
                  ) : (
                    <div className="reading-sheet">
                      <p>
                        {view.document.status === "failed" ||
                        view.importTask?.status === "failed" ||
                        view.importTask?.status === "cancelled"
                          ? (view.document.error?.message ??
                            view.importTask?.error?.message ??
                            (view.importTask?.status === "cancelled" ? "文档导入已取消。" : "文档解析失败。"))
                          : "正在解析文档…"}
                      </p>
                    </div>
                  )}
                </div>

                {displaySnapshot ? (
                  <DocumentOriginPeek
                    originHint={originHint}
                    displaySnapshot={displaySnapshot}
                    currentContent={currentContent}
                    originalContent={originalContent}
                    effectiveDisplayMode={effectiveDisplayMode}
                    readingRef={readingRef}
                    articleRef={articleRef}
                    effectivelyHidden={effectivelyHidden}
                    dismissed={originDismissed}
                    onDismiss={() => {
                      if (originHint) setDismissedOriginKey(originHint.key);
                    }}
                    onLocateSameSnapshot={handleLocateSelectionInternal}
                    onSwitchLanguageAndLocate={handleSwitchLanguageAndLocate}
                    onOpenHistoricalSnapshot={onOpenHistoricalSnapshot}
                    onArrivalInView={handleOriginArrivalInView}
                  />
                ) : null}
              </div>
            </div>

            {previewAttachment ? (
              <div className={`doc-reading-pane__panel${effectiveLeftTab !== "attachment" ? " is-hidden" : ""}`}>
                <AttachmentSplitReader
                  embedded
                  sessionId={view.document.sessionId}
                  nodeId={activeNodeId}
                  snapshotId={previewAttachment.snapshotId}
                  selectionId={previewAttachment.selectionId}
                  fallbackTitle={previewAttachment.title}
                  sizeBytes={previewAttachment.sizeBytes}
                  archived={previewAttachment.archived ?? archived}
                  documentCurrentSnapshotId={view.document.currentSnapshotId}
                  documentAttachmentId={view.document.attachmentId}
                  citations={citations}
                  flashingCitationId={flashingCitationId}
                  onOpenCitationEditor={onOpenCitationEditor}
                  dismissRestoreSignal={selectionActivityNonce}
                  onClose={onClosePreviewAttachment}
                  onLoadedTitle={onLoadedAttachmentTitle}
                />
              </div>
            ) : null}
          </div>
        </section>
      </>
    );
  },
);
