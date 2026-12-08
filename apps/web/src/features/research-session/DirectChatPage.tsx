import { thinkingIsEnabled, isCompletedAnswerSource, KNOWLEDGE_ORIGIN_TASK_VERSION } from "@clew/capture-contracts";
import { useNodeMemory } from "../memory/useNodeMemory";
import { KnowledgeDialog } from "../memory/KnowledgeDialog";
import { emitKnowledgeChanged, emitSedimentation, selectSedimentationSourceElement } from "../memory/sediment-bus";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Link, Navigate, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import type {
  NodeGrowthAccepted,
  ResearchDocumentRecord,
  ResearchMessageCitationInput,
  ResearchTermPreviewInput,
  ResearchTermPreviewRecord,
} from "@clew/capture-contracts";
import {
  DEFAULT_COMPOSER_PREFERENCES,
  deriveMessageBlocks,
  hashBodyContent,
  messageContentBlockId,
  messageWebSearchResult,
  researchBodyVersionId,
  researchMessageMaterialReferences,
  resolveResearchNodeKind,
  type ComposerPreferences,
  type ResearchGroundingSourceRecord,
  type ResearchMessageMaterialReference,
  type ResearchMessageRecord,
  type ResearchNodeRecord,
  type ResearchNodeView,
  type ResearchSelectionAnchor,
  type ResearchSelectionRecord,
  type ResearchTaskRecord,
  type TermMarker,
} from "@clew/capture-contracts";
import { apiErrorCopy, isUnauthorized } from "../../api/errors";
import { Button, ConfirmDialog, Icon } from "../../components/ui";
import { TurnRailNav } from "./TurnRailNav";
import { answerBlockNavigationId, answerHeadingNavigation, answerTurnItems } from "./answer-navigation";
import { messageRenderChunks, termsForChunk } from "./message-render-chunks";
import { MarkdownContent } from "../../components/MarkdownContent";
import { Skeleton } from "../../components/Skeleton/Skeleton";
import { SessionGate } from "../auth/LocalSession";
import { isWebsiteMode, websiteStorageKey } from "../auth/website-session";
import { DirectChatComposer } from "../chat-composer/DirectChatComposer";
import { ChildSubmitter, composerContextKey, loadComposerContext, saveComposerContext } from "../chat-composer/child-submission";
import { clearDraft } from "../chat-composer/draft";
import { notifySessionsChanged, SESSIONS_CHANGED_EVENT, type SessionsChangedDetail } from "../navigation/session-events";
import { stripOneShotNodeRouteState } from "../navigation/node-route-state";
import { useFeatureGuides } from "../guides";
import { useResearchNode } from "./useResearchNode";
import { usePageActive } from "./usePageActive";
import { mergeTermDetection } from "./term-marker-view";
import { TermDetectionFeedback } from "./TermDetectionFeedback";
import { nativeWebCitationProjection } from "./native-web-citations";
import { ModelStatusIndicator } from "./ModelStatusIndicator";
import { useAiRouteConfiguration } from "./useAiRouteConfiguration";
import { AnswerProcessDisclosure } from "./AnswerProcessDisclosure";
import { AnswerUsageReceipt } from "../run-records/AnswerUsageReceipt";
import { sessionEntryPath, stableNodePath } from "../../app/paths";
import { useServices } from "../../app/services";
import { useResearchImports } from "../imports/useResearchImports";
import { focusComposerTextarea, backRouteForSelection, highlightForMessages, type MessageHighlightResult } from "../selection/selection-highlight";
import { scrollElementInContainer, scrollSelectionMarkIntoView } from "../selection/selection-scroll";
import type { SelectionRect } from "../selection/useSelection";
import { MessageCitationCards } from "../selection/CitationCards";
import type { useSelectionCitation } from "../selection/useSelectionCitation";
import type { RenderedCitationRecord } from "./citation-utils";
import type { RenderedLocalCitation } from "../../components/local-material-citation";
import { FloatingCitationPins } from "../selection/FloatingCitationPins";
import type { ComposerMaterialItem } from "../chat-composer/DirectChatComposer";
import { TermExplanationSurface, type SelectedExplanation } from "./TermExplanationSurface";
import { termPreviewClientKey, useTermPreviews, type TermPreviewController } from "./useTermPreviews";
import { explanationEntriesForMessage, explanationHighlights } from "./explanation-entries";
import { FRAGMENT_LOCATOR_FALLBACK_TEXT, type FragmentTarget } from "./fragment-locator";
import { useDiscoveryFragmentLocator } from "./useDiscoveryFragmentLocator";
import { usePrefersReducedMotion } from "../../app/usePrefersReducedMotion";
import { FolderTab } from "./FolderTab";
import { DeckMetaPill } from "./DeckResizeHandles";
import type { LiveCardWidthStore } from "./useDeckCardWidth";
import {
  getSavedNodeScrollTop,
  invalidateCachedNodeEtag,
  invalidateCachedNodeViews,
  invalidateCachedSessionNodes,
  saveNodeScrollTop,
} from "./node-view-cache";
import {
  fetchDocumentViewDeduplicated,
  getCachedDocumentView,
  invalidateCachedDocumentsForSession,
  invalidateCachedDocumentView,
} from "../documents/document-view-cache";
import {
  CARD_WIDTH_MIN,
  computeTabLayout,
  getAncestors,
  groupMessagesIntoTurns,
  type SessionTree,
} from "./folder-deck-utils";

export { ResearchSessionWorkspace as DirectChatPage } from "./ResearchSessionWorkspace";

export interface ActiveNodeSyncMeta {
  nodeId: string;
  sessionId: string;
  sessionTitle: string;
  sessionArchived?: boolean;
  activeNode: ResearchNodeRecord;
  childNodes?: readonly ResearchNodeRecord[];
  attachments?: ResearchNodeView["attachments"];
  tasks?: readonly ResearchTaskRecord[];
  messages?: readonly ResearchMessageRecord[];
  readingDocumentId?: string;
  readingDocumentCurrentSnapshotId?: string;
  readingDocumentAttachmentId?: string;
  signature: string;
}

export interface NodeChatScrollHelpers {
  captureScrollTop(): number;
  findCitationPin(cardId: string): HTMLElement | null;
  locateSelection(selection: ResearchSelectionRecord): void;
}

export function NodeChatPage({
  nodeId,
  routeDocumentId,
  isDocumentSession = false,
  readingDocumentOverride,
  isHidden = false,
  settingsOpen = false,
  compactTabs = false,
  headerExtraActions,
  tree,
  activeDepth = 0,
  nodeIndex = 1,
  totalNodes = 1,
  stageWidth = CARD_WIDTH_MIN,
  turnRailHost,
  cardWidthStore,
  isDeckTransitioning = false,
  onViewSync,
  onRefreshTree,
  onNavigateToNode,
  onChildCreatedAndNavigate,
  onNodeSubtreeDeleted,
  onPrefetchNode,
  previewingSnapshotId,
  onPreviewMaterial,
  onRegisterUploadMaterials,
  onRegisterExplainSelection,
  onRegisterScrollHelpers,
  onLocateSelection,
  citations,
  citationEditorOpen = false,
  flashingCitationId = null,
  onOpenCitationEditor,
  onJumpToCitation,
  dismissRestoreSignal,
}: {
  nodeId: string;
  routeDocumentId?: string;
  isDocumentSession?: boolean;
  readingDocumentOverride?: ResearchDocumentRecord;
  isHidden?: boolean;
  settingsOpen?: boolean;
  compactTabs?: boolean;
  headerExtraActions?: ReactNode;
  tree?: SessionTree;
  activeDepth?: number;
  nodeIndex?: number;
  totalNodes?: number;
  stageWidth?: number;
  turnRailHost?: HTMLDivElement | null;
  cardWidthStore?: LiveCardWidthStore;
  isDeckTransitioning?: boolean;
  onViewSync?: (meta: ActiveNodeSyncMeta) => void;
  onRefreshTree?: () => void;
  onNavigateToNode?: (targetId: string, options?: { replace?: boolean; href?: string; state?: unknown }) => void;
  onChildCreatedAndNavigate?: (child: ResearchNodeRecord, options?: { href?: string; state?: unknown }) => void;
  onNodeSubtreeDeleted?: (deletedNodeIds: string[], parentNodeId: string) => void;
  onPrefetchNode?: (targetId: string) => void;
  previewingSnapshotId?: string;
  onPreviewMaterial?: (snapshotId: string, title?: string, sizeBytes?: number, archived?: boolean) => void;
  onRegisterUploadMaterials?: (handler: ((files: File[]) => void) | null) => void;
  onRegisterExplainSelection?: (
    handler: ((anchor: Extract<ResearchSelectionAnchor, { kind: "message" }>, rect: SelectionRect) => void) | null,
  ) => void;
  onRegisterScrollHelpers?: (helpers: NodeChatScrollHelpers | null) => void;
  onLocateSelection?: (selection: ResearchSelectionRecord) => boolean;
  citations: ReturnType<typeof useSelectionCitation>;
  citationEditorOpen?: boolean;
  flashingCitationId?: string | null;
  onOpenCitationEditor?: (cardId: string, rect: SelectionRect) => void;
  onJumpToCitation?: (cardId: string) => void;
  dismissRestoreSignal?: number;
}) {
  const params = useParams();
  const effectiveRouteDocumentId = routeDocumentId ?? params.documentId;
  const pageActive = usePageActive();
  const reducedMotion = usePrefersReducedMotion();
  const { api } = useServices();
  const navigate = useNavigate();
  const location = useLocation();
  const {
    ready: featureGuidesReady,
    onboardingCompleted: featureGuidesOnboardingCompleted,
    triggerGuide,
  } = useFeatureGuides();
  const bottomRef = useRef<HTMLDivElement>(null);
  const messagesRef = useRef<HTMLDivElement>(null);
  const messagesContentRef = useRef<HTMLDivElement>(null);
  const followBottom = useRef(true);
  const isHiddenRef = useRef(isHidden);
  isHiddenRef.current = isHidden;
  const wasHiddenRef = useRef(isHidden);
  const lastVisibleScrollTopRef = useRef<number | undefined>(undefined);
  const navigateRail = useCallback(() => {
    followBottom.current = false;
  }, []);

  const node = useResearchNode(nodeId);
  const view = node.state.kind === "ready" ? node.state.view : undefined;
  const termPreviews = useTermPreviews(nodeId, (error) => node.announce(apiErrorCopy(error).body), view?.termPreviews);
  const webSearchCapability = useAiRouteConfiguration("chat", view?.node.composerPreferences?.modelSelection);
  const memoryActivityKey = view
    ? `${view.messages.length}:${view.tasks.map((task) => `${task.id}:${task.status}:${task.generationAttempt ?? 1}`).join(",")}`
    : undefined;
  const memory = useNodeMemory(api, nodeId, { activityKey: memoryActivityKey });
  const [selectedKnowledge, setSelectedKnowledge] = useState<string>();
  const sedimentedNotificationIds = useRef(new Set<string>());
  const dismissMemoryNotificationRef = useRef(memory.dismiss);
  dismissMemoryNotificationRef.current = memory.dismiss;
  useEffect(() => {
    const notification = memory.notification;
    if (!notification || sedimentedNotificationIds.current.has(notification.id)) return;
    sedimentedNotificationIds.current.add(notification.id);
    const latestCompletedTask = [...memory.tasks]
      .reverse()
      .find((task) => task.status === "completed");
    const userMessageId =
      notification.sourceMessageIds?.userMessageId ?? latestCompletedTask?.source.userMessageId;
    const assistantMessageId =
      notification.sourceMessageIds?.assistantMessageId ?? latestCompletedTask?.source.assistantMessageId;
    const sourceElement = selectSedimentationSourceElement(
      messagesRef.current,
      userMessageId,
      assistantMessageId,
    );
    emitSedimentation({
      knowledge: notification,
      sourceElement,
      scrollContainer: messagesRef.current,
    });
    dismissMemoryNotificationRef.current();
  }, [memory.notification, memory.tasks]);
  const sessionId = view?.session.id ?? nodeId;

  const sessionDocumentId = view?.session.documentId;
  const [fetchedReadingDocument, setFetchedReadingDocument] = useState<ResearchDocumentRecord | undefined>(() =>
    !readingDocumentOverride && sessionDocumentId ? getCachedDocumentView(api, sessionDocumentId)?.document : undefined,
  );
  const [pendingConfirm, setPendingConfirm] = useState<
    | { kind: "sync-fork" }
    | { kind: "delete-node"; description: string; nodeIds: string[] }
    | null
  >(null);
  useEffect(() => {
    if (readingDocumentOverride || !sessionDocumentId) {
      setFetchedReadingDocument(undefined);
      return;
    }
    const cachedDoc = getCachedDocumentView(api, sessionDocumentId)?.document;
    if (cachedDoc) {
      setFetchedReadingDocument(cachedDoc);
    }
    let stale = false;
    if (typeof api.getDocumentSession !== "function") {
      if (!cachedDoc) setFetchedReadingDocument(undefined);
    } else {
      fetchDocumentViewDeduplicated(api, sessionDocumentId).then(
        (result) => {
          if (!stale) setFetchedReadingDocument(result.document);
        },
        () => {
          if (!stale && !cachedDoc) setFetchedReadingDocument(undefined);
        },
      );
    }
    return () => {
      stale = true;
    };
  }, [api, readingDocumentOverride, sessionDocumentId]);
  const readingDocument = readingDocumentOverride ?? fetchedReadingDocument;
  const effectiveReadingDocumentId = readingDocument?.id ?? sessionDocumentId;

  useLayoutEffect(() => {
    if (!view || !onViewSync) return;
    const childSig = (view.childNodes ?? []).map((c) => `${c.id}:${c.nodeKind ?? ""}:${c.displayName ?? ""}`).join("|");
    const attSig = (view.attachments ?? []).map((a) => `${a.id}:${a.contentSnapshotId ?? ""}:${a.status}`).join("|");
    const taskSig = view.tasks.map((t) => `${t.id}:${t.status}:${t.generationAttempt ?? 0}`).join("|");
    const signature = [
      nodeId,
      view.session.id,
      view.session.title,
      view.session.status,
      view.node.updatedAt,
      view.node.nodeKind ?? "",
      view.node.displayName ?? "",
      view.node.parentNodeId ?? "",
      view.node.forkOrigin?.sourceBodyVersionId ?? "",
      effectiveReadingDocumentId ?? "",
      readingDocument?.currentSnapshotId ?? "",
      childSig,
      attSig,
      taskSig,
    ].join("::");
    onViewSync({
      nodeId,
      sessionId: view.session.id,
      sessionTitle: view.session.title,
      sessionArchived: view.session.status === "archived",
      activeNode: view.node,
      childNodes: view.childNodes,
      attachments: view.attachments,
      tasks: view.tasks,
      messages: view.messages,
      readingDocumentId: effectiveReadingDocumentId,
      readingDocumentCurrentSnapshotId: readingDocument?.currentSnapshotId,
      readingDocumentAttachmentId: readingDocument?.attachmentId,
      signature,
    });
  }, [nodeId, view, effectiveReadingDocumentId, readingDocument?.currentSnapshotId, readingDocument?.attachmentId, onViewSync]);

  const isRootNode = !view || view.node.id === view.session.id;
  const activeNodeKind = view ? resolveResearchNodeKind(view.node) : tree?.nodes[nodeId]?.nodeKind;
  const isForkNode = activeNodeKind === "fork";
  const hasNewlyForkedGuide = Boolean(
    location.state
    && typeof location.state === "object"
    && !Array.isArray(location.state)
    && (location.state as { newlyForkedGuide?: unknown }).newlyForkedGuide === true,
  );
  useEffect(() => {
    if (!hasNewlyForkedGuide) return;
    if (!featureGuidesReady || !featureGuidesOnboardingCompleted) return;
    if (settingsOpen || isHidden || isDeckTransitioning) return;
    if (!isForkNode || !view?.node.forkOrigin || view.node.id !== nodeId) return;
    const nextState = stripOneShotNodeRouteState(location.state);
    navigate(`${location.pathname}${location.search}${location.hash}`, {
      replace: true,
      state: nextState,
    });
    triggerGuide("parallel_fork");
  }, [
    featureGuidesOnboardingCompleted,
    featureGuidesReady,
    hasNewlyForkedGuide,
    isDeckTransitioning,
    isForkNode,
    isHidden,
    location.hash,
    location.pathname,
    location.search,
    location.state,
    navigate,
    nodeId,
    settingsOpen,
    triggerGuide,
    view?.node.forkOrigin,
    view?.node.id,
  ]);
  const messages = useMemo(
    () => (view?.messages ?? []).filter((message) => !(message.role === "user" && message.termPreviewId)),
    [view?.messages],
  );
  const inheritedMessages = useMemo(() => messages.filter((message) => message.isInheritedPrefix), [messages]);
  const ownMessages = useMemo(() => messages.filter((message) => !message.isInheritedPrefix), [messages]);
  const inheritedTurns = useMemo(() => groupMessagesIntoTurns(inheritedMessages, 1), [inheritedMessages]);
  const ownTurnStartNumber = isForkNode && view?.node.forkOrigin ? view.node.forkOrigin.forkedTurnCount + 1 : 1;
  const turns = useMemo(() => groupMessagesIntoTurns(ownMessages, ownTurnStartNumber), [ownMessages, ownTurnStartNumber]);
  const turnItems = useMemo(() => answerTurnItems(ownMessages, ownTurnStartNumber), [ownMessages, ownTurnStartNumber]);
  const [forkFoldOpen, setForkFoldOpen] = useState(false);
  const [forkingMessageId, setForkingMessageId] = useState<string | null>(null);
  const [syncingFork, setSyncingFork] = useState(false);
  const activeTask = view?.tasks.find(
    (task) => task.status === "queued" || task.status === "streaming" || task.status === "running" || task.status === "paused",
  );
  const [lifecycleError, setLifecycleError] = useState<string | null>(null);
  const [deletingNode, setDeletingNode] = useState(false);
  const deletionPending = useRef(false);
  const [searchParams, setSearchParams] = useSearchParams();
  const restoreSelectionId = searchParams.get("sel");
  const restoreSelectionIdRef = useRef(restoreSelectionId);
  restoreSelectionIdRef.current = restoreSelectionId;
  const [restoredSelection, setRestoredSelection] = useState<ResearchSelectionRecord | null>(null);
  const [locatedSelection, setLocatedSelection] = useState<{
    selection: ResearchSelectionRecord;
    nonce: number;
    urlSel: string | null;
  } | null>(null);
  const [crumbOpen, setCrumbOpen] = useState(false);
  const [copiedTurnId, setCopiedTurnId] = useState<string | null>(null);
  const crumbRef = useRef<HTMLDivElement>(null);

  const [materialDraft, setMaterialDraft] = useState<{ nodeId: string; attachmentIds: ReadonlySet<string> }>({
    nodeId,
    attachmentIds: new Set(loadComposerContext(nodeId).attachmentIds ?? []),
  });
  const materialDraftRef = useRef(materialDraft);
  materialDraftRef.current = materialDraft;
  const contextKey = composerContextKey(nodeId);
  const inputScopeRef = useRef({ nodeId, contextKey });
  if (inputScopeRef.current.nodeId !== nodeId || inputScopeRef.current.contextKey !== contextKey) {
    inputScopeRef.current = { nodeId, contextKey };
  }
  const inputScope = inputScopeRef.current;
  const [preferenceSaveScope, setPreferenceSaveScope] = useState<typeof inputScope | null>(null);
  const preferencesSaving = preferenceSaveScope === inputScope;
  const onPreferenceSavingChange = (saving: boolean) => {
    if (inputScopeRef.current === inputScope) setPreferenceSaveScope(saving ? inputScope : null);
  };
  const [dragActive, setDragActive] = useState(false);
  const dragDepthRef = useRef(0);
  const [childCreationError, setChildCreationError] = useState<string | null>(null);
  const [draftResetKey, setDraftResetKey] = useState(0);
  const childSubmitter = useMemo(
    () => new ChildSubmitter(nodeId, (parentId, input, key) => api.createExplicitResearchChild(parentId, input, key)),
    [api, nodeId],
  );
  const citation = citations;
  const loadImportView = useCallback(() => api.getResearchNodeView(nodeId), [api, nodeId]);
  const imports = useResearchImports(sessionId, view, node.updateView, node.announce, node.escalateError, loadImportView, nodeId);
  const readyMaterials = (view?.node.id === nodeId ? view.attachments ?? [] : []).flatMap((attachment) =>
    attachment.status === "ready" && attachment.contentSnapshotId
      ? [{ attachmentId: attachment.id, contentSnapshotId: attachment.contentSnapshotId, title: attachment.fileName }]
      : [],
  );
  const attachedMaterials = readyMaterials.filter(
    (material) => materialDraft.nodeId === nodeId && materialDraft.attachmentIds.has(material.attachmentId),
  );
  const composerMaterials: ComposerMaterialItem[] = (() => {
    if (view?.node.id !== nodeId || materialDraft.nodeId !== nodeId || materialDraft.attachmentIds.size === 0) return [];
    const seenIds = new Set<string>();
    const list: ComposerMaterialItem[] = [];
    for (const item of imports.items) {
      if (!materialDraft.attachmentIds.has(item.attachment.id)) continue;
      seenIds.add(item.attachment.id);
      const taskStatus = item.task?.status;
      const status: ComposerMaterialItem["status"] =
        item.attachment.status === "ready"
          ? "ready"
          : taskStatus === "failed" || taskStatus === "cancelled" || taskStatus === "running" || taskStatus === "queued"
            ? taskStatus
            : "queued";
      list.push({
        attachmentId: item.attachment.id,
        contentSnapshotId: item.attachment.contentSnapshotId,
        taskId: item.task?.id,
        title: item.attachment.fileName,
        mimeType: item.attachment.mimeType,
        sizeBytes: item.attachment.size,
        status,
        errorMessage: item.task?.error?.message,
      });
    }
    for (const fallback of readyMaterials) {
      if (!materialDraft.attachmentIds.has(fallback.attachmentId) || seenIds.has(fallback.attachmentId)) continue;
      list.push({
        attachmentId: fallback.attachmentId,
        contentSnapshotId: fallback.contentSnapshotId,
        title: fallback.title,
        status: "ready",
      });
    }
    return list;
  })();

  const fragmentLocation = useDiscoveryFragmentLocator({
    api,
    nodeId,
    view,
    fragmentId: searchParams.get("fragment"),
    fragmentStart: searchParams.get("fragmentStart"),
    fragmentEnd: searchParams.get("fragmentEnd"),
    locationKey: location.key,
    announce: node.announce,
    scrollContainerRef: messagesRef,
    contentRootRef: messagesContentRef,
  });

  useEffect(() => {
    selectionScrollCleanupRef.current?.();
    selectionScrollCleanupRef.current = null;
    if (getSavedNodeScrollTop(api, nodeId) === undefined) {
      followBottom.current = true;
    }
    setRestoredSelection(null);
    setLocatedSelection(null);
    setCrumbOpen(false);
    setChildCreationError(null);
    setForkFoldOpen(false);
    setForkingMessageId(null);
    setSyncingFork(false);
  }, [api, nodeId]);

  // Auto-expand Fork inherited prefix fold if a deep-link targets one of its snapshot messages.
  useEffect(() => {
    if (!inheritedMessages.length) return;
    const hashId = location.hash?.startsWith("#message-")
      ? decodeURIComponent(location.hash.slice("#message-".length))
      : undefined;
    const targetIds = [hashId, searchParams.get("sourceMessage"), searchParams.get("searchMessage"), fragmentLocation.focus?.messageId].filter(
      (id): id is string => Boolean(id),
    );
    if (targetIds.some((id) => inheritedMessages.some((message) => message.id === id))) {
      setForkFoldOpen(true);
    }
  }, [inheritedMessages, location.hash, searchParams, fragmentLocation.focus?.messageId]);

  // Dismiss header popovers on outside pointerdown or Escape.
  useEffect(() => {
    if (!crumbOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (crumbRef.current && target && !crumbRef.current.contains(target)) {
        setCrumbOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setCrumbOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [crumbOpen]);

  useEffect(() => {
    const next = { nodeId, attachmentIds: new Set(loadComposerContext(nodeId).attachmentIds ?? []) };
    materialDraftRef.current = next;
    setMaterialDraft(next);
  }, [nodeId]);

  function updateMaterialDraft(update: (ids: ReadonlySet<string>) => ReadonlySet<string>) {
    const current = materialDraftRef.current;
    const attachmentIds = update(current.nodeId === nodeId ? current.attachmentIds : new Set());
    const next = { nodeId, attachmentIds };
    materialDraftRef.current = next;
    saveComposerContext(nodeId, { attachmentIds: [...attachmentIds] });
    setMaterialDraft(next);
  }

  function attachMaterial(attachmentId: string) {
    updateMaterialDraft((current) => new Set([...current, attachmentId]));
  }

  function removeComposerMaterial(contentSnapshotId: string, item?: ComposerMaterialItem) {
    const targetAttachmentId =
      item?.attachmentId ??
      composerMaterials.find(
        (material) =>
          material.contentSnapshotId === contentSnapshotId ||
          material.attachmentId === contentSnapshotId ||
          material.taskId === contentSnapshotId,
      )?.attachmentId ??
      readyMaterials.find((material) => material.contentSnapshotId === contentSnapshotId)?.attachmentId;
    if (item?.taskId && (item.status === "queued" || item.status === "running")) {
      void imports.cancel(item.taskId);
    }
    if (!targetAttachmentId) return;
    updateMaterialDraft((current) => new Set([...current].filter((id) => id !== targetAttachmentId)));
  }

  function clearComposerMaterials() {
    for (const item of composerMaterials) {
      if (item.taskId && (item.status === "queued" || item.status === "running")) {
        void imports.cancel(item.taskId);
      }
    }
    updateMaterialDraft(() => new Set());
  }

  async function uploadMaterial(file?: File) {
    const scope = inputScopeRef.current;
    const attachmentId = file ? await imports.upload(file) : await imports.retryPendingUpload();
    if (attachmentId && inputScopeRef.current === scope) attachMaterial(attachmentId);
  }

  function uploadMaterials(files: File[]) {
    files.forEach((file) => {
      void uploadMaterial(file);
    });
  }

  const uploadMaterialsRef = useRef(uploadMaterials);
  uploadMaterialsRef.current = uploadMaterials;
  useEffect(() => {
    if (!onRegisterUploadMaterials) return;
    const handler = (files: File[]) => uploadMaterialsRef.current(files);
    onRegisterUploadMaterials(handler);
    return () => onRegisterUploadMaterials(null);
  }, [onRegisterUploadMaterials]);

  useEffect(() => {
    const state = location.state as { importedAttachment?: { nodeId: string; attachmentId: string } } | null;
    if (state?.importedAttachment?.nodeId !== nodeId) return;
    const { importedAttachment, ...remainingState } = state;
    const attachmentIds = new Set([...(loadComposerContext(nodeId).attachmentIds ?? []), importedAttachment.attachmentId]);
    saveComposerContext(nodeId, { attachmentIds: [...attachmentIds] });
    setMaterialDraft({ nodeId, attachmentIds });
    navigate(location.pathname + location.search, { replace: true, state: remainingState });
  }, [nodeId, location.state, location.pathname, location.search, navigate]);

  const prevDismissSignalRef = useRef(dismissRestoreSignal);
  useEffect(() => {
    if (dismissRestoreSignal === undefined || dismissRestoreSignal === prevDismissSignalRef.current) return;
    prevDismissSignalRef.current = dismissRestoreSignal;
    const domSelection = typeof window.getSelection === "function" ? window.getSelection() : null;
    if (domSelection && domSelection.rangeCount > 0 && !domSelection.isCollapsed) {
      const range = domSelection.getRangeAt(0);
      const marks = Array.from(messagesRef.current?.querySelectorAll("[data-selection-mark]") ?? []);
      const touchesMark = marks.some((mark) => {
        try {
          return range.intersectsNode(mark);
        } catch {
          return false;
        }
      });
      if (touchesMark) return;
    }
    setRestoredSelection(null);
    setLocatedSelection(null);
  }, [dismissRestoreSignal]);

  useEffect(() => {
    if (!onRegisterScrollHelpers) return;
    onRegisterScrollHelpers({
      captureScrollTop() {
        const el = messagesRef.current;
        if (!isHiddenRef.current && el && el.isConnected && el.clientHeight > 0) {
          lastVisibleScrollTopRef.current = el.scrollTop;
          saveNodeScrollTop(api, nodeId, el.scrollTop);
          return el.scrollTop;
        }
        return lastVisibleScrollTopRef.current ?? getSavedNodeScrollTop(api, nodeId) ?? 0;
      },
      findCitationPin(cardId) {
        const selector = `[data-cite-pin-id="${CSS.escape(cardId)}"]`;
        return messagesRef.current?.querySelector<HTMLElement>(selector) ?? null;
      },
      locateSelection(selection) {
        consumedSelectionKeyRef.current = null;
        setRestoredSelection(null);
        setLocatedSelection((prev) => ({
          selection,
          nonce: (prev?.nonce ?? 0) + 1,
          urlSel: restoreSelectionIdRef.current,
        }));
      },
    });
    return () => onRegisterScrollHelpers(null);
  }, [api, nodeId, onRegisterScrollHelpers]);

  async function createChildFromSelection(
    draft: string,
    preferences: ComposerPreferences,
    contentSnapshotIds: string[],
    submittedCitations?: ResearchMessageCitationInput[],
  ): Promise<boolean> {
    setChildCreationError(null);
    const hasFirstQuestion = Boolean(draft.trim() || submittedCitations?.some((item) => item.question?.trim()));
    try {
      const accepted = await childSubmitter.send(nodeId, {
        source: { kind: "direct" },
        modelSelection: preferences.modelSelection,
        ...(hasFirstQuestion
          ? {
              firstQuestion: {
                content: draft.trim(),
                ...preferences,
                contentSnapshotIds,
                ...(submittedCitations?.length ? { citations: submittedCitations } : {}),
              },
            }
          : {}),
      });
      if (composerContextKey(nodeId) !== contextKey) return true;
      if (!accepted.firstTurn) {
        saveComposerContext(accepted.node.id, {
          attachmentIds: attachedMaterials.map((material) => material.attachmentId),
          ...(citation.cards.length ? { citations: citation.cards, citation: undefined } : {}),
        });
      }
      if (!pageActive.current) return false;
      citation.remove();
      saveComposerContext(nodeId, { attachmentIds: [] });
      clearDraft(nodeId);
      node.updateView((current) => ({ ...current, childNodes: upsertChild(current.childNodes, accepted.node) }));
      notifySessionsChanged({ sessionIds: [sessionId], kind: "updated" });
      if (onChildCreatedAndNavigate) onChildCreatedAndNavigate(accepted.node);
      else {
        onRefreshTree?.();
        navigate(stableNodePath(accepted.node.id));
      }
      childSubmitter.complete();
      return true;
    } catch (error) {
      setChildCreationError(apiErrorCopy(error).body);
      return false;
    }
  }

  const explanationActive = useRef(true);
  useEffect(() => {
    explanationActive.current = true;
    return () => {
      explanationActive.current = false;
    };
  }, [nodeId]);

  function openExplanation(accepted: NodeGrowthAccepted, preview?: ResearchTermPreviewRecord): boolean {
    if (!explanationActive.current || inputScopeRef.current !== inputScope) return false;
    if (accepted.node.parentNodeId === nodeId) {
      node.updateView((current) => ({
        ...current,
        childNodes: upsertChild(current.childNodes, accepted.node),
        ...(preview ? { termPreviews: upsertTermPreview(current.termPreviews, { ...preview, conceptNodeId: accepted.node.id }) } : {}),
      }));
    }
    notifySessionsChanged({ sessionIds: [sessionId], kind: "updated" });
    const query = new URLSearchParams({ explanation: accepted.outputMessage.id });
    const href = `${stableNodePath(accepted.node.id)}?${query}`;
    if (onChildCreatedAndNavigate) onChildCreatedAndNavigate(accepted.node, { href });
    else {
      onRefreshTree?.();
      navigate(href);
    }
    return true;
  }

  async function enterExplanation(
    preview: ResearchTermPreviewRecord,
    mention?: ResearchTermPreviewInput,
  ): Promise<boolean> {
    setChildCreationError(null);
    try {
      return openExplanation(await termPreviews.grow(preview, mention), preview);
    } catch (error) {
      if (explanationActive.current && inputScopeRef.current === inputScope) setChildCreationError(apiErrorCopy(error).body);
      return false;
    }
  }

  const [selectionExplanation, setSelectionExplanation] = useState<
    (SelectedExplanation & { anchor: Extract<ResearchSelectionAnchor, { kind: "message" }> }) | null
  >(null);
  const dismissSelectionExplanation = useCallback(() => setSelectionExplanation(null), []);
  useEffect(() => {
    setSelectionExplanation(null);
  }, [nodeId]);

  const explainSelection = useCallback(
    (anchor: Extract<ResearchSelectionAnchor, { kind: "message" }>, rect: SelectionRect): void => {
      setRestoredSelection(null);
      setLocatedSelection(null);
      const marker: TermMarker = {
        text: anchor.exact,
        category: "concept",
        blockOrdinal: anchor.blockOrdinal,
        startOffset: anchor.startOffset,
        endOffset: anchor.endOffset,
        location: anchor.location,
      };
      setSelectionExplanation({ anchor, marker, rect });
      termPreviews.startSelection(sessionId, anchor, marker);
    },
    [sessionId, termPreviews],
  );

  const explainSelectionRef = useRef(explainSelection);
  explainSelectionRef.current = explainSelection;
  useEffect(() => {
    if (!onRegisterExplainSelection) return;
    const handler = (anchor: Extract<ResearchSelectionAnchor, { kind: "message" }>, rect: SelectionRect) =>
      explainSelectionRef.current(anchor, rect);
    onRegisterExplainSelection(handler);
    return () => onRegisterExplainSelection(null);
  }, [onRegisterExplainSelection]);

  const explanationMessageId = searchParams.get("explanation");
  const explanationFocus = useRef("");
  useEffect(() => {
    if (isHidden) return;
    if (
      !explanationMessageId ||
      !messages.some((message) => message.id === explanationMessageId && message.role === "assistant" && message.termPreviewId)
    ) {
      return;
    }
    const key = `${location.key}:${explanationMessageId}`;
    if (explanationFocus.current === key) return;
    const target = document.getElementById(`message-${explanationMessageId}`);
    if (!target) return;
    explanationFocus.current = key;
    followBottom.current = false;
    target.scrollIntoView({ block: "start" });
    target.focus({ preventScroll: true });
  }, [isHidden, explanationMessageId, messages, location.key]);

  useEffect(() => {
    if (restoreSelectionId) {
      setLocatedSelection(null);
      setRestoredSelection((current) => (current?.id === restoreSelectionId ? current : null));
      consumedSelectionKeyRef.current = null;
    }
  }, [restoreSelectionId]);

  useEffect(() => {
    let stale = false;
    if (!restoreSelectionId || view?.node.id !== nodeId) {
      return;
    }
    consumedSelectionKeyRef.current = null;
    api.getResearchSelection(sessionId, restoreSelectionId).then(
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
  }, [api, restoreSelectionId, sessionId, view?.node.id, nodeId]);

  const effectiveLocatedSelection =
    locatedSelection && (!restoreSelectionId || locatedSelection.urlSel === restoreSelectionId)
      ? locatedSelection
      : null;
  const activeRestoredSelection = effectiveLocatedSelection?.selection ?? restoredSelection;
  const locatedSelectionNonce = effectiveLocatedSelection?.nonce ?? 0;
  const isInPlaceLocate = effectiveLocatedSelection !== null;
  const messageRestore = activeRestoredSelection
    ? highlightForMessages(messages, undefined, activeRestoredSelection.anchor, activeRestoredSelection.text)
    : null;
  const sourceMessageId = searchParams.get("sourceMessage");
  const searchMessageId = searchParams.get("searchMessage");
  const searchMessageHash = searchParams.get("searchHash");
  const searchMessageStartParam = searchParams.get("searchStart");
  const searchMessageEndParam = searchParams.get("searchEnd");
  const [searchMessageHighlight, setSearchMessageHighlight] = useState<{
    messageId: string;
    startOffset: number;
    endOffset: number;
  } | null>(null);
  const [searchMessageFallbackNotice, setSearchMessageFallbackNotice] = useState<string | null>(null);
  const consumedSearchMessageKeyRef = useRef<string | null>(null);
  const sourceVersion = searchParams.get("sourceVersion");
  const sourceMessage = sourceMessageId ? messages.find((message) => message.id === sourceMessageId) : undefined;
  const sourceUserId = searchParams.get("sourceUser");
  const sourceUser = messages.find((message) => message.id === sourceUserId);
  const sourceUserCurrent =
    !sourceUserId ||
    Boolean(
      sourceUser &&
        researchBodyVersionId(sourceUser.id, sourceUser.content) === searchParams.get("sourceUserVersion") &&
        sourceUser.updatedAt === searchParams.get("sourceUserUpdated") &&
        sourceMessage?.updatedAt === searchParams.get("sourceAssistantUpdated"),
    );
  const sourceMessageCurrent = Boolean(
    sourceUserCurrent &&
      sourceMessage &&
      sourceVersion &&
      researchBodyVersionId(sourceMessage.id, sourceMessage.content) === sourceVersion,
  );

  // Scroll + brief Post amber pulse on restored selection or ancestor return target.
  // 触发来源定位后立即清除 URL 中的一次性 ?sel / ?sourceMessage 等参数，防止返回工作区时重复高亮。
  const [returnFlashMessageId, setReturnFlashMessageId] = useState<string | null>(null);
  const returnFlashTimerRef = useRef<number | null>(null);
  const selectionFlashTimerRef = useRef<number | null>(null);
  const selectionScrollCleanupRef = useRef<(() => void) | null>(null);
  const consumedSelectionKeyRef = useRef<string | null>(null);

  useEffect(() => {
    return () => {
      selectionScrollCleanupRef.current?.();
      selectionScrollCleanupRef.current = null;
      if (returnFlashTimerRef.current !== null) window.clearTimeout(returnFlashTimerRef.current);
      if (selectionFlashTimerRef.current !== null) window.clearTimeout(selectionFlashTimerRef.current);
    };
  }, []);

  const clearOneShotSearchParams = useCallback(
    (keys: readonly string[]) => {
      if (settingsOpen) return;
      const next = new URLSearchParams(searchParams);
      let changed = false;
      for (const key of keys) {
        if (next.has(key)) {
          next.delete(key);
          changed = true;
        }
      }
      if (changed) {
        setSearchParams(next, { replace: true, state: stripOneShotNodeRouteState(location.state) });
      }
    },
    [location.state, searchParams, setSearchParams, settingsOpen],
  );

  useEffect(() => {
    if (isHidden || isDeckTransitioning) return;
    if (messageRestore?.kind !== "found" || !activeRestoredSelection) return;
    if (!isInPlaceLocate && restoreSelectionId && activeRestoredSelection.id !== restoreSelectionId) return;
    const consumeKey = `${nodeId}:${locatedSelectionNonce}:${activeRestoredSelection.id}:${messageRestore.blockId}`;
    if (consumedSelectionKeyRef.current === consumeKey) return;
    const markEl = messagesRef.current?.querySelector<HTMLElement>("[data-selection-mark]");
    if (!markEl) return;
    consumedSelectionKeyRef.current = consumeKey;
    followBottom.current = false;
    selectionScrollCleanupRef.current?.();
    selectionScrollCleanupRef.current = scrollSelectionMarkIntoView({
      container: messagesRef.current,
      contentRoot: messagesContentRef.current,
      mark: markEl,
      reducedMotion,
    });
    if (!reducedMotion) {
      markEl.classList.remove("is-return-flash");
      void markEl.offsetWidth;
      markEl.classList.add("is-return-flash");
      if (selectionFlashTimerRef.current !== null) window.clearTimeout(selectionFlashTimerRef.current);
      selectionFlashTimerRef.current = window.setTimeout(() => {
        markEl.classList.remove("is-return-flash");
        selectionFlashTimerRef.current = null;
      }, 1400);
    }
    if (!isInPlaceLocate) {
      clearOneShotSearchParams(["sel"]);
    }
  }, [
    isHidden,
    isDeckTransitioning,
    messageRestore?.kind,
    messageRestore?.kind === "found" ? messageRestore.blockId : undefined,
    activeRestoredSelection,
    isInPlaceLocate,
    locatedSelectionNonce,
    restoreSelectionId,
    nodeId,
    reducedMotion,
    clearOneShotSearchParams,
  ]);

  useEffect(() => {
    if (isHidden || isDeckTransitioning) return;
    if (!sourceMessageCurrent || !sourceMessageId) return;
    followBottom.current = false;
    const targetEl =
      messagesRef.current?.querySelector<HTMLElement>(`#message-${CSS.escape(sourceMessageId)}`) ??
      document.getElementById(`message-${sourceMessageId}`);
    if (targetEl) {
      selectionScrollCleanupRef.current?.();
      selectionScrollCleanupRef.current = scrollElementInContainer({
        container: messagesRef.current,
        contentRoot: messagesContentRef.current,
        target: targetEl,
        reducedMotion,
        align: "start",
      });
    }
    if (!reducedMotion) {
      setReturnFlashMessageId(sourceMessageId);
      if (returnFlashTimerRef.current !== null) window.clearTimeout(returnFlashTimerRef.current);
      returnFlashTimerRef.current = window.setTimeout(() => {
        setReturnFlashMessageId((cur) => (cur === sourceMessageId ? null : cur));
        returnFlashTimerRef.current = null;
      }, 1400);
    }
    clearOneShotSearchParams([
      "sourceMessage",
      "sourceVersion",
      "sourceUser",
      "sourceUserVersion",
      "sourceUserUpdated",
      "sourceAssistantUpdated",
    ]);
  }, [isHidden, isDeckTransitioning, sourceMessageCurrent, sourceMessageId, reducedMotion, clearOneShotSearchParams]);

  useEffect(() => {
    if (isHidden || isDeckTransitioning) return;
    if (!searchMessageId || view?.node.id !== nodeId) return;
    const consumeKey = `${location.key}:${nodeId}:${searchMessageId}:${searchMessageHash ?? ""}:${searchMessageStartParam ?? ""}:${searchMessageEndParam ?? ""}`;
    if (consumedSearchMessageKeyRef.current === consumeKey) return;
    consumedSearchMessageKeyRef.current = consumeKey;
    const targetMessage = messages.find((message) => message.id === searchMessageId);
    const hashMatches = Boolean(
      targetMessage && (!searchMessageHash || hashBodyContent(targetMessage.content) === searchMessageHash),
    );
    if (!targetMessage || !hashMatches) {
      setSearchMessageHighlight(null);
      setSearchMessageFallbackNotice("原问题内容已变化或不可用，已回到对应节点，不猜测原位置。");
      clearOneShotSearchParams(["searchMessage", "searchHash", "searchStart", "searchEnd"]);
      return;
    }
    setSearchMessageFallbackNotice(null);
    const startOffset = Number.parseInt(searchMessageStartParam ?? "", 10);
    const endOffset = Number.parseInt(searchMessageEndParam ?? "", 10);
    if (
      Number.isInteger(startOffset) &&
      Number.isInteger(endOffset) &&
      startOffset >= 0 &&
      endOffset > startOffset &&
      endOffset <= targetMessage.content.length
    ) {
      setSearchMessageHighlight({ messageId: targetMessage.id, startOffset, endOffset });
    } else {
      setSearchMessageHighlight(null);
    }
    followBottom.current = false;
    const targetEl =
      messagesRef.current?.querySelector<HTMLElement>(`#message-${CSS.escape(searchMessageId)}`) ??
      document.getElementById(`message-${searchMessageId}`);
    if (targetEl) {
      selectionScrollCleanupRef.current?.();
      selectionScrollCleanupRef.current = scrollElementInContainer({
        container: messagesRef.current,
        contentRoot: messagesContentRef.current,
        target: targetEl,
        reducedMotion,
        align: "start",
      });
    }
    if (!reducedMotion) {
      setReturnFlashMessageId(searchMessageId);
      if (returnFlashTimerRef.current !== null) window.clearTimeout(returnFlashTimerRef.current);
      returnFlashTimerRef.current = window.setTimeout(() => {
        setReturnFlashMessageId((cur) => (cur === searchMessageId ? null : cur));
        returnFlashTimerRef.current = null;
      }, 1400);
    }
    node.announce("已定位到搜索命中的用户问题");
    clearOneShotSearchParams(["searchMessage", "searchHash", "searchStart", "searchEnd"]);
  }, [
    isHidden,
    isDeckTransitioning,
    searchMessageId,
    searchMessageHash,
    searchMessageStartParam,
    searchMessageEndParam,
    view?.node.id,
    nodeId,
    location.key,
    messages,
    reducedMotion,
    node,
    clearOneShotSearchParams,
  ]);

  // 记忆并恢复每个节点的滚动位置：返父带定位参数时也先同步恢复父卡原 scrollTop，
  // 待切卡动画结束后再从原位平滑滚动至来源片段，避免顶部 0 瞬移或跳底闪烁。
  const scrollRestoredForNodeRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!view || view.node.id !== nodeId || !messagesRef.current) return;
    if (scrollRestoredForNodeRef.current === nodeId) return;
    scrollRestoredForNodeRef.current = nodeId;
    const hasOneShotLocate = Boolean(
      restoreSelectionId || sourceMessageId || searchMessageId || searchParams.get("fragment") || explanationMessageId,
    );
    const savedTop = getSavedNodeScrollTop(api, nodeId);
    if (savedTop !== undefined) {
      const el = messagesRef.current;
      el.scrollTop = savedTop;
      followBottom.current = hasOneShotLocate ? false : el.scrollHeight - savedTop - el.clientHeight < 64;
    } else if (hasOneShotLocate) {
      followBottom.current = false;
    }
  }, [api, explanationMessageId, nodeId, restoreSelectionId, searchParams, sourceMessageId, view]);

  useLayoutEffect(() => {
    if (wasHiddenRef.current && !isHidden && messagesRef.current) {
      const targetTop = lastVisibleScrollTopRef.current ?? getSavedNodeScrollTop(api, nodeId);
      if (targetTop !== undefined) {
        messagesRef.current.scrollTop = targetTop;
      }
    }
    wasHiddenRef.current = isHidden;
  }, [api, isHidden, nodeId]);

  useLayoutEffect(() => {
    return () => {
      const el = messagesRef.current;
      if (!isHiddenRef.current && el && el.isConnected && el.clientHeight > 0) {
        saveNodeScrollTop(api, nodeId, el.scrollTop);
      }
    };
  }, [api, nodeId]);

  useEffect(() => {
    if (followBottom.current && !restoreSelectionId && !sourceMessageId && !searchParams.get("fragment")) {
      bottomRef.current?.scrollIntoView({ block: "end" });
    }
  }, [messages.at(-1)?.content]);

  const latestMessage = messages.at(-1);
  const latestMessageId = latestMessage?.id;
  const latestProcessStepCount = latestMessage?.processSteps?.length ?? 0;
  const latestMessageStreaming = latestMessage?.status === "streaming" || latestMessage?.status === "pending";
  const prevLatestProcessRef = useRef<{ messageId?: string; count: number }>({
    messageId: latestMessageId,
    count: latestProcessStepCount,
  });
  useEffect(() => {
    const prev = prevLatestProcessRef.current;
    const transitionedFromZero =
      latestProcessStepCount > 0
      && (prev.messageId === latestMessageId ? prev.count === 0 : latestMessageStreaming);
    prevLatestProcessRef.current = { messageId: latestMessageId, count: latestProcessStepCount };
    if (
      transitionedFromZero
      && followBottom.current
      && !restoreSelectionId
      && !sourceMessageId
      && !searchParams.get("fragment")
    ) {
      bottomRef.current?.scrollIntoView({ block: "end" });
    }
  }, [
    latestMessageId,
    latestMessageStreaming,
    latestProcessStepCount,
    restoreSelectionId,
    searchParams,
    sourceMessageId,
  ]);

  const lastSyncedSessionTitleRef = useRef<{ sessionId: string; title: string } | null>(null);
  useEffect(() => {
    if (!view) return;
    const prev = lastSyncedSessionTitleRef.current;
    lastSyncedSessionTitleRef.current = { sessionId: view.session.id, title: view.session.title };
    if (prev && prev.sessionId === view.session.id && prev.title !== view.session.title) {
      notifySessionsChanged({ sessionIds: [view.session.id], kind: "updated" });
    }
  }, [view?.session.id, view?.session.title]);

  useEffect(() => {
    if (!view) return;
    const onSessionsChanged = (event: Event) => {
      const detail = (event as CustomEvent<SessionsChangedDetail | undefined>).detail;
      if (!detail?.sessionIds?.includes(view.session.id)) return;
      if (detail.kind === "trashed") {
        invalidateCachedSessionNodes(api, view.session.id);
        void api.listResearchSessions({ status: "active" }).then(
          (sessions) => {
            const next = sessions.find((session) => session.id !== view.session.id);
            navigate(next ? sessionEntryPath(next) : "/research/new", { replace: true });
          },
          () => navigate("/research/new", { replace: true }),
        );
        return;
      }
      node.reload();
    };
    window.addEventListener(SESSIONS_CHANGED_EVENT, onSessionsChanged);
    return () => window.removeEventListener(SESSIONS_CHANGED_EVENT, onSessionsChanged);
  }, [api, navigate, node.reload, view?.session.id]);

  // Narrow-screen swipe right inside card -> return to parent node (only when not selecting text).
  const swipeStartRef = useRef<{ x: number; y: number } | null>(null);

  const ancestors = useMemo(() => (tree ? getAncestors(tree, nodeId) : []), [tree, nodeId]);
  const tabLabel = useMemo(() => {
    if (view) {
      return view.node.id === view.session.id
        ? view.session.title
        : view.node.displayName?.trim() || tree?.nodes[nodeId]?.tabLabel || "研究对象";
    }
    return tree?.nodes[nodeId]?.tabLabel || "研究对象";
  }, [view, tree, nodeId]);
  const activeTabLayout = useMemo(() => computeTabLayout(activeDepth, stageWidth), [activeDepth, stageWidth]);

  function copyTurnPlainText(turnId: string, assistantMessages: readonly ResearchMessageRecord[]): void {
    const primary = assistantMessages.at(-1);
    if (!primary) return;
    const bodyEl = document.querySelector<HTMLElement>(`#message-${CSS.escape(primary.id)} .direct-message__body`);
    const text = ((bodyEl ? extractCopyablePlainText(bodyEl) : "") || nativeWebCitationProjection(primary).content).trim();
    if (!text) return;
    void navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedTurnId(turnId);
    window.setTimeout(() => setCopiedTurnId((cur) => (cur === turnId ? null : cur)), 1600);
  }

  const cardShellClass = "folder-card folder-card--active direct-chat";

  if (node.state.kind === "loading") {
    const loadingContent = (
      <div className="direct-chat--loading card-loading-state">
        <Skeleton variant="title" width="12rem" />
        <Skeleton variant="block" />
      </div>
    );
    return (
      <article className="folder-card folder-card--active" data-live-card="active" data-node-id={nodeId} data-depth={activeDepth}>
        <FolderTab role="active" label={tabLabel} depth={activeDepth} layout={activeTabLayout} compact={compactTabs} nodeKind={activeNodeKind} />
        <div className="folder-body">{loadingContent}</div>
      </article>
    );
  }

  if (node.state.kind === "error") {
    if (isUnauthorized(node.state.error)) {
      const gate = <SessionGate onConnected={node.reload} />;
      return (
        <article className="folder-card folder-card--active" data-live-card="active" data-node-id={nodeId} data-depth={activeDepth}>
          <FolderTab role="active" label={tabLabel} depth={activeDepth} layout={activeTabLayout} compact={compactTabs} nodeKind={activeNodeKind} />
          <div className="folder-body card-error-state">{gate}</div>
        </article>
      );
    }
    const copy = apiErrorCopy(node.state.error);
    const errBody = (
      <div className="direct-chat--error card-error-state">
        <h1>无法打开聊天</h1>
        <p>{copy.body}</p>
        <button type="button" className="button button--primary" onClick={node.reload}>
          重试
        </button>
      </div>
    );
    return (
      <article className="folder-card folder-card--active" data-live-card="active" data-node-id={nodeId} data-depth={activeDepth}>
        <FolderTab role="active" label={tabLabel} depth={activeDepth} layout={activeTabLayout} compact={compactTabs} nodeKind={activeNodeKind} />
        <div className="folder-body">{errBody}</div>
      </article>
    );
  }

  const readyView = node.state.view;
  const archived = readyView.session.status === "archived";
  if (readyView.session.trashedAt) return <Navigate to="/" replace />;
  const rootRedirect = directChatRootRedirectPath(readyView, readingDocument, location.search, effectiveRouteDocumentId);
  if (rootRedirect) return <Navigate to={rootRedirect} replace state={location.state} />;

  const isSelfReadingDocumentSnapshot = (snapshotId: string): boolean =>
    Boolean(
      readingDocument &&
        (snapshotId === readingDocument.originalSnapshotId || snapshotId === readingDocument.currentSnapshotId),
    );

  const pageTitle = isRootNode
    ? readyView.session.title
    : readyView.node.displayName?.trim()
      || (readyView.node.forkOrigin ? "未命名分支" : "研究对象");
  const lastActualUserId = readyView.messages.filter((item) => item.role === "user" && !item.termPreviewId && !item.isInheritedPrefix).at(-1)?.id;

  async function forkFromMessage(sourceMessageId: string): Promise<void> {
    if (forkingMessageId || archived) return;
    setForkingMessageId(sourceMessageId);
    setChildCreationError(null);
    try {
      const accepted = await api.forkResearchNode(nodeId, sourceMessageId, globalThis.crypto.randomUUID());
      if (!pageActive.current) return;
      node.updateView((current) => ({ ...current, childNodes: upsertChild(current.childNodes, accepted.node) }));
      notifySessionsChanged({ sessionIds: [sessionId], kind: "updated" });
      const forkRouteState = { newlyForkedGuide: true };
      if (onChildCreatedAndNavigate) onChildCreatedAndNavigate(accepted.node, { state: forkRouteState });
      else {
        onRefreshTree?.();
        if (onNavigateToNode) onNavigateToNode(accepted.node.id, { state: forkRouteState });
        else navigate(stableNodePath(accepted.node.id), { state: forkRouteState });
      }
    } catch (error) {
      if (isUnauthorized(error)) node.escalateError(error);
      else if (pageActive.current) setChildCreationError(apiErrorCopy(error).body);
    } finally {
      if (pageActive.current) setForkingMessageId(null);
    }
  }

  async function executeSyncForkPrefix(): Promise<void> {
    if (syncingFork || archived || !isForkNode) return;
    setSyncingFork(true);
    setLifecycleError(null);
    try {
      await api.syncResearchNodeFork(nodeId);
      if (!pageActive.current) return;
      invalidateCachedNodeEtag(api, nodeId);
      const fresh = await api.getResearchNodeView(nodeId);
      if (!pageActive.current) return;
      node.updateView(() => fresh);
      onRefreshTree?.();
      node.announce("已同步父节点最新前文");
      setPendingConfirm(null);
    } catch (error) {
      if (isUnauthorized(error)) node.escalateError(error);
      else if (pageActive.current) setLifecycleError(apiErrorCopy(error).body);
      setPendingConfirm(null);
    } finally {
      if (pageActive.current) setSyncingFork(false);
    }
  }

  async function syncForkPrefix(): Promise<void> {
    if (syncingFork || archived || !isForkNode) return;
    if (turns.length > 0) {
      setPendingConfirm({ kind: "sync-fork" });
      return;
    }
    await executeSyncForkPrefix();
  }

  async function actOnTask(task: ResearchTaskRecord): Promise<void> {
    if (task.status === "failed") await node.retryTask(task);
    else await node.regenerateTask(task);
  }

  async function deleteNode(): Promise<void> {
    if (deletionPending.current) return;
    deletionPending.current = true;
    setDeletingNode(true);
    setLifecycleError(null);
    try {
      const preview = await api.previewResearchNodeDeletion(nodeId);
      if (!pageActive.current) return;
      const children = preview.nodes.length - 1;
      const drilldownNodes = preview.drilldownNodes ?? [];
      const forkNodes = preview.forkNodes ?? [];
      const scope = children
        ? `及其全部 ${children} 个${forkNodes.length > 0 ? "后代节点" : "子节点"}（共 ${preview.nodes.length} 个节点）`
        : "";
      const details: string[] = [];
      if (drilldownNodes.length > 0 || forkNodes.length > 0) {
        details.push(`当前节点：${pageTitle}`);
        if (drilldownNodes.length > 0) {
          details.push(`下钻子节点（${drilldownNodes.length}）：\n${drilldownNodes.map((entry) => `· ${entry.name}`).join("\n")}`);
        }
        if (forkNodes.length > 0) {
          details.push(`Fork 分支节点（${forkNodes.length}）：\n${forkNodes.map((entry) => `· ⑂ ${entry.name}`).join("\n")}`);
        }
      } else {
        details.push(preview.nodes.map((entry) => `· ${entry.name}`).join("\n"));
      }
      setPendingConfirm({
        kind: "delete-node",
        description: `永久删除「${pageTitle}」${scope}？\n\n${details.join("\n\n")}\n\n这些节点中的对话和标记将一并删除，无法撤销。`,
        nodeIds: preview.nodes.map((entry) => entry.id),
      });
    } catch (error) {
      if (isUnauthorized(error)) node.escalateError(error);
      else if (pageActive.current) setLifecycleError(apiErrorCopy(error).body);
    } finally {
      deletionPending.current = false;
      if (pageActive.current) setDeletingNode(false);
    }
  }

  async function executeDeleteNode(nodeIds: string[]): Promise<void> {
    if (deletionPending.current) return;
    deletionPending.current = true;
    setDeletingNode(true);
    setLifecycleError(null);
    try {
      const deleted = await api.deleteResearchNodeSubtree(nodeId, nodeIds);
      for (const entry of deleted.nodes) {
        clearDraft(entry.id);
        try {
          localStorage.removeItem(websiteStorageKey(`clew.web.composer-context:${entry.id}`));
          localStorage.removeItem(websiteStorageKey(`clew.web.child-request:${entry.id}`));
        } catch {
          /* Optional browser persistence. */
        }
      }
      const deletedIds = deleted.nodes.map((entry) => entry.id);
      invalidateCachedNodeViews(api, [
        ...deletedIds,
        deleted.parentNodeId,
      ]);
      if (effectiveReadingDocumentId) {
        invalidateCachedDocumentView(api, effectiveReadingDocumentId);
      }
      invalidateCachedDocumentsForSession(api, sessionId);
      notifySessionsChanged({ sessionIds: [sessionId], kind: "updated" });
      onNodeSubtreeDeleted?.(deletedIds, deleted.parentNodeId);
      onRefreshTree?.();
      setPendingConfirm(null);
      if (pageActive.current) {
        const parentHref =
          deleted.parentNodeId === sessionId && effectiveReadingDocumentId
            ? `/nodes/${encodeURIComponent(deleted.parentNodeId)}/documents/${encodeURIComponent(effectiveReadingDocumentId)}`
            : stableNodePath(deleted.parentNodeId);
        if (onNavigateToNode) onNavigateToNode(deleted.parentNodeId, { replace: true, href: parentHref });
        else navigate(parentHref, { replace: true });
      }
    } catch (error) {
      if (isUnauthorized(error)) node.escalateError(error);
      else if (pageActive.current) setLifecycleError(apiErrorCopy(error).body);
      setPendingConfirm(null);
    } finally {
      deletionPending.current = false;
      if (pageActive.current) setDeletingNode(false);
    }
  }

  const jumpNode = (targetId: string) => {
    setCrumbOpen(false);
    if (onNavigateToNode) onNavigateToNode(targetId);
    else navigate(stableNodePath(targetId));
  };

  const renderBreadcrumb = () => {
    if (ancestors.length === 0) return null;
    if (ancestors.length <= 1) {
      return (
        <div className="card-header__crumb">
          <span>{isDocumentSession ? "文档根卡 · 问答" : "根卡 · 主对话"}</span>
        </div>
      );
    }
    if (ancestors.length <= 5) {
      return (
        <div className="card-header__crumb" aria-label="节点层级路径">
          {ancestors.map((aid, idx) => {
            const an = tree?.nodes[aid];
            const isLast = idx === ancestors.length - 1;
            const label = idx === 0 ? "根卡" : an?.tabLabel ?? "研究对象";
            return (
              <span key={aid} className="card-header__crumb-seg">
                {isLast ? (
                  <span className="card-header__crumb-current">{label}</span>
                ) : (
                  <>
                    <button
                      type="button"
                      className="crumb-btn"
                      onClick={() => jumpNode(aid)}
                      onPointerEnter={onPrefetchNode ? () => onPrefetchNode(aid) : undefined}
                      onFocus={onPrefetchNode ? () => onPrefetchNode(aid) : undefined}
                    >
                      {label}
                    </button>
                    <span className="crumb-sep" aria-hidden="true">
                      /
                    </span>
                  </>
                )}
              </span>
            );
          })}
        </div>
      );
    }

    const firstId = ancestors[0]!;
    const prevId = ancestors[ancestors.length - 2]!;
    const currId = ancestors[ancestors.length - 1]!;
    const hiddenCount = ancestors.length - 3;

    return (
      <div className="card-header__crumb" ref={crumbRef} aria-label="节点层级路径">
        <button
          type="button"
          className="crumb-btn"
          onClick={() => jumpNode(firstId)}
          onPointerEnter={onPrefetchNode ? () => onPrefetchNode(firstId) : undefined}
          onFocus={onPrefetchNode ? () => onPrefetchNode(firstId) : undefined}
        >
          根卡
        </button>
        <span className="crumb-sep" aria-hidden="true">
          /
        </span>
        <span className="crumb-ellipsis-wrap">
          <button
            type="button"
            className="crumb-btn crumb-btn--ellipsis"
            aria-expanded={crumbOpen}
            aria-label={`展开全部 ${ancestors.length} 层祖先路径`}
            title={`查看全部 ${ancestors.length} 层祖先路径`}
            onClick={() => setCrumbOpen((open) => !open)}
          >
            … (+{hiddenCount})
          </button>
          {crumbOpen ? (
            <div className="crumb-popover" role="dialog" aria-label="全部祖先节点">
              {ancestors.map((aid, idx) => {
                const an = tree?.nodes[aid];
                const label = idx === 0 ? `根卡 · ${tree?.sessionTitle ?? readyView.session.title}` : an?.tabLabel ?? "研究对象";
                return (
                  <button
                    key={aid}
                    type="button"
                    className={`crumb-popover__item${aid === nodeId ? " is-current" : ""}`}
                    onClick={() => jumpNode(aid)}
                    onPointerEnter={aid !== nodeId && onPrefetchNode ? () => onPrefetchNode(aid) : undefined}
                    onFocus={aid !== nodeId && onPrefetchNode ? () => onPrefetchNode(aid) : undefined}
                  >
                    <span className="crumb-popover__lvl">L{idx + 1}</span>
                    <span className="crumb-popover__label">{label}</span>
                  </button>
                );
              })}
            </div>
          ) : null}
        </span>
        <span className="crumb-sep" aria-hidden="true">
          /
        </span>
        <button
          type="button"
          className="crumb-btn"
          onClick={() => jumpNode(prevId)}
          onPointerEnter={onPrefetchNode ? () => onPrefetchNode(prevId) : undefined}
          onFocus={onPrefetchNode ? () => onPrefetchNode(prevId) : undefined}
        >
          L{ancestors.length - 1} · {tree?.nodes[prevId]?.tabLabel ?? "父节点"}
        </button>
        <span className="crumb-sep" aria-hidden="true">
          /
        </span>
        <span className="card-header__crumb-current">
          L{ancestors.length} · {tree?.nodes[currId]?.tabLabel ?? pageTitle}
        </span>
      </div>
    );
  };

  const innerSheet = (
    <div
      className="folder-body"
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
        uploadMaterials(Array.from(event.dataTransfer.files));
      }}
      onTouchStart={(event) => {
        if (!readyView.node.parentNodeId || typeof window === "undefined" || window.innerWidth > 960) return;
        const target = event.target instanceof Element ? event.target : (event.target as Node | null)?.parentElement ?? null;
        if (target?.closest('input, canvas, [data-viz-interactive="true"]')) {
          swipeStartRef.current = null;
          return;
        }
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed) return;
        if (event.touches.length === 1) {
          swipeStartRef.current = { x: event.touches[0]!.clientX, y: event.touches[0]!.clientY };
        }
      }}
      onTouchEnd={(event) => {
        const start = swipeStartRef.current;
        swipeStartRef.current = null;
        if (!start || !readyView.node.parentNodeId) return;
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed) return;
        const touch = event.changedTouches[0];
        if (!touch) return;
        const dx = touch.clientX - start.x;
        const dy = Math.abs(touch.clientY - start.y);
        if (dx > 72 && dy < 48) jumpNode(readyView.node.parentNodeId);
      }}
    >
      {dragActive ? (
        <div className="card-drop-overlay" role="status">
          松开鼠标，加入本轮附件卡
        </div>
      ) : null}
      <header className="direct-chat__header card-header">
        <div className="card-header__main">
          {renderBreadcrumb()}
          <h1 className="card-header__title">{pageTitle}</h1>
        </div>
        <div className="direct-chat__header-actions">
          <DeckMetaPill
            depth={activeDepth}
            nodeIndex={nodeIndex}
            totalNodes={totalNodes}
            widthStore={cardWidthStore}
          />
          {!isRootNode && !archived ? (
            <Button variant="ghost" size="sm" disabled={deletingNode} onClick={() => void deleteNode()}>
              {deletingNode ? "正在删除…" : "删除节点"}
            </Button>
          ) : null}
          {headerExtraActions}
        </div>
      </header>

      {!archived && lifecycleError ? <p role="alert">{lifecycleError}</p> : null}
      {selectedKnowledge ? (
        <KnowledgeDialog
          key={selectedKnowledge}
          id={selectedKnowledge}
          onClose={() => setSelectedKnowledge(undefined)}
          onForgotten={() => emitKnowledgeChanged()}
        />
      ) : null}

      <div className="direct-chat__context">
        {memory.origin ? (
          <div className="memory-origin">
            <span>知识起点 · {memory.origin.title}</span>
            <Button variant="ghost" size="sm" onClick={() => setSelectedKnowledge(memory.origin!.id)}>
              查看知识与来源
            </Button>
          </div>
        ) : null}

        {sourceMessageId && !sourceMessageCurrent ? (
          <p className="restore-fallback" role="status">
            原回答版本已变化或不可用，已返回所属聊天，不猜测原位置。
          </p>
        ) : null}
        {searchMessageFallbackNotice ? (
          <p className="restore-fallback" role="status">
            {searchMessageFallbackNotice}
          </p>
        ) : null}
      </div>

      <div className="direct-chat__reading">
        {turnRailHost && turnItems.length >= 2
          ? createPortal(
              <TurnRailNav items={turnItems} scrollContainerRef={messagesRef} onNavigate={navigateRail} />,
              turnRailHost,
            )
          : null}

        <div
          ref={messagesRef}
          className="direct-chat__messages card-thread"
          aria-live="polite"
          aria-busy={Boolean(activeTask)}
          onScroll={(event) => {
            if (isHiddenRef.current) return;
            const el = event.currentTarget;
            lastVisibleScrollTopRef.current = el.scrollTop;
            followBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
            saveNodeScrollTop(api, nodeId, el.scrollTop);
          }}
          onWheel={(event) => {
            const el = event.currentTarget;
            followBottom.current = event.deltaY > 0 && el.scrollHeight - el.scrollTop - el.clientHeight < 64;
          }}
          onTouchStart={() => {
            followBottom.current = false;
          }}
          onKeyDown={(event) => {
            if (["PageUp", "Home", "ArrowUp"].includes(event.key)) followBottom.current = false;
          }}
        >
          <div ref={messagesContentRef} className="card-thread__content">
          {fragmentLocation.fallback ? (
            <p className="fragment-locator-fallback" role="status" data-testid="fragment-locator-fallback">
              {FRAGMENT_LOCATOR_FALLBACK_TEXT[fragmentLocation.fallback]}
            </p>
          ) : null}
          {messageRestore?.kind === "fallback" && activeRestoredSelection ? (
            <div className="restore-fallback" role="status">
              <p>原选区位置未能精确恢复，原文已保留。</p>
              <blockquote>{activeRestoredSelection.text}</blockquote>
            </div>
          ) : null}
          {isForkNode && readyView.node.forkOrigin && inheritedTurns.length > 0 ? (
            <section className="fork-prefix-fold" aria-label="已承接的父节点对话快照" data-testid="fork-prefix-fold">
              <div className="fork-prefix-fold__bar">
                <button
                  type="button"
                  className="fork-prefix-fold__toggle"
                  aria-expanded={forkFoldOpen}
                  onClick={() => setForkFoldOpen((open) => !open)}
                >
                  <span className="fork-prefix-fold__glyph" aria-hidden="true">⑂</span>
                  <span className="fork-prefix-fold__label">
                    已承接「{readyView.node.forkOrigin.sourceNodeLabel}」前 {readyView.node.forkOrigin.forkedTurnCount} 轮
                  </span>
                  <span className="fork-prefix-fold__chevron" aria-hidden="true">
                    <Icon name="chevron-down" size={13} />
                  </span>
                </button>
                <div className="fork-prefix-fold__actions">
                  {readyView.forkSourceStatus === "updated" ? (
                    <>
                      <span className="fork-prefix-fold__drift" data-testid="fork-drift-badge">父节点已有更新</span>
                      {!archived ? (
                        <button
                          type="button"
                          className="fork-prefix-fold__sync-btn"
                          disabled={syncingFork || Boolean(activeTask)}
                          onClick={() => void syncForkPrefix()}
                        >
                          {syncingFork ? "同步中…" : "同步最新"}
                        </button>
                      ) : null}
                    </>
                  ) : null}
                  {readyView.forkSourceStatus === "deleted" ? (
                    <span className="fork-prefix-fold__status" data-testid="fork-deleted-status">
                      来源轮次已删除（本分支历史快照已保留）
                    </span>
                  ) : (() => {
                    const forkOrigin = readyView.node.forkOrigin!;
                    const forkSourceParams = new URLSearchParams({
                      sourceMessage: forkOrigin.sourceMessageId,
                      sourceVersion: forkOrigin.sourceBodyVersionId,
                    });
                    const forkSourceHref =
                      forkOrigin.sourceNodeId === readyView.session.id && effectiveReadingDocumentId
                        ? `/nodes/${encodeURIComponent(forkOrigin.sourceNodeId)}/documents/${encodeURIComponent(effectiveReadingDocumentId)}?${forkSourceParams}`
                        : `${stableNodePath(forkOrigin.sourceNodeId)}?${forkSourceParams}`;
                    return (
                      <Link
                        className="fork-prefix-fold__link"
                        to={forkSourceHref}
                        onPointerEnter={onPrefetchNode ? () => onPrefetchNode(forkOrigin.sourceNodeId) : undefined}
                        onFocus={onPrefetchNode ? () => onPrefetchNode(forkOrigin.sourceNodeId) : undefined}
                        onClick={
                          onNavigateToNode
                            ? (event) => {
                                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                                event.preventDefault();
                                onNavigateToNode(forkOrigin.sourceNodeId, { href: forkSourceHref });
                              }
                            : undefined
                        }
                      >
                        查看来源 ↗
                      </Link>
                    );
                  })()}
                </div>
              </div>
              {forkFoldOpen ? (
                <div className="fork-prefix-fold__body" data-fork-readonly="true">
                  <p className="fork-prefix-fold__notice">以下为分支创建时冻结的只读前文快照，可直接阅读与复制。</p>
                  {inheritedTurns.map((inheritedTurn) => (
                    <div key={inheritedTurn.id} className="fork-prefix-turn">
                      <div className="fork-prefix-turn__head">
                        第 {String(inheritedTurn.turnNumber).padStart(2, "0")} 轮
                      </div>
                      {inheritedTurn.userMessage ? (
                        <div
                          id={`message-${inheritedTurn.userMessage.id}`}
                          data-message-id={inheritedTurn.userMessage.id}
                          className="fork-prefix-turn__msg fork-prefix-turn__msg--user"
                        >
                          {inheritedTurn.userMessage.content}
                        </div>
                      ) : null}
                      {inheritedTurn.assistantMessages.map((assistantMsg) => (
                        <div
                          key={assistantMsg.id}
                          id={`message-${assistantMsg.id}`}
                          data-message-id={assistantMsg.id}
                          className="fork-prefix-turn__msg fork-prefix-turn__msg--assistant"
                        >
                          <MarkdownContent text={assistantMsg.content} anchorScope={`fork-prefix-${assistantMsg.id}`} />
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              ) : null}
            </section>
          ) : null}

          {isForkNode && inheritedTurns.length > 0 && turns.length > 0 ? (
            <div className="fork-prefix-divider" role="separator">
              <span>以下为本分支对话</span>
            </div>
          ) : null}

          {ownMessages.length === 0 ? (
            <div className="direct-chat__welcome">
              {isForkNode && readyView.node.forkOrigin ? (
                <>
                  <h2>开始本分支对话</h2>
                  <p>
                    已承接「{readyView.node.forkOrigin.sourceNodeLabel}」前 {readyView.node.forkOrigin.forkedTurnCount} 轮上下文，在下方输入本分支的新追问。
                  </p>
                </>
              ) : isDocumentSession && isRootNode ? (
                <>
                  <h2>围绕当前文档提问</h2>
                  <p>在左侧划词引用片段，或直接输入关于全文的问题。</p>
                </>
              ) : (
                <>
                  <h2>开始聊天</h2>
                  <p>
                    {isWebsiteMode()
                      ? "这里是普通聊天。消息会保存在你的账号会话中，并在刷新后保持连续。"
                      : "这里是普通聊天。消息会保存在本机，并在当前会话中保持连续。"}
                  </p>
                </>
              )}
            </div>
          ) : null}

          {turns.map((turn) => {
            const primaryAssistant = turn.assistantMessages.at(-1);
            const primaryTask = primaryAssistant
              ? readyView.tasks.find((candidate) => candidate.outputMessageId === primaryAssistant.id)
              : undefined;
            const primaryKnowledge = primaryTask?.promptVersion === KNOWLEDGE_ORIGIN_TASK_VERSION;
            const primaryExplanation = Boolean(primaryAssistant?.termPreviewId);
            const canRegenerate =
              !archived &&
              Boolean(primaryTask) &&
              !primaryKnowledge &&
              !primaryExplanation &&
              (primaryTask!.status === "completed" || primaryTask!.status === "failed" || primaryTask!.status === "stopped") &&
              (primaryTask!.status === "failed" || primaryTask!.inputMessageId === lastActualUserId) &&
              !activeTask;
            const canCopy = Boolean(
              primaryAssistant &&
                (primaryAssistant.content.trim().length > 0 ||
                  nativeWebCitationProjection(primaryAssistant).content.trim().length > 0),
            );
            const canFork =
              !archived &&
              Boolean(primaryAssistant) &&
              primaryAssistant!.status === "completed" &&
              !primaryAssistant!.isInheritedPrefix &&
              !primaryKnowledge &&
              !primaryExplanation;
            const canRetryExplanation =
              !archived &&
              Boolean(primaryExplanation) &&
              Boolean(primaryTask?.retryable) &&
              (primaryTask!.status === "failed" || primaryTask!.status === "stopped");
            const unitLabel =
              !turn.userMessage && primaryKnowledge
                ? "来源知识"
                : !turn.userMessage && primaryExplanation
                  ? "来源解释"
                  : `第 ${String(turn.turnNumber).padStart(2, "0")} 轮`;

            const turnMessages = [
              ...(turn.userMessage ? [turn.userMessage] : []),
              ...turn.assistantMessages,
            ];

            const turnReceipt = primaryAssistant ? readyView.answerReceipts?.[primaryAssistant.id] : undefined;
            const hasFooterActions = canCopy || canFork || Boolean(canRegenerate && primaryTask) || Boolean(canRetryExplanation && primaryTask);
            const hasFooterContent = hasFooterActions || Boolean(turnReceipt);

            return (
              <section key={turn.id} className="turn-unit" data-turn-index={turn.turnNumber - 1}>
                <header className="turn-unit__head">
                  <div className="turn-unit__meta">
                    <span className="turn-unit__badge">{unitLabel}</span>
                  </div>
                </header>

                <div className="turn-unit__body">
                  {turnMessages.map((message) => {
                    const task = readyView.tasks.find((candidate) => candidate.outputMessageId === message.id);
                    const savedKnowledge = task?.promptVersion === KNOWLEDGE_ORIGIN_TASK_VERSION;
                    const savedExplanation = Boolean(message.termPreviewId);
                    const materialReferences = researchMessageMaterialReferences(message);
                    const native =
                      message.role === "assistant"
                        ? nativeWebCitationProjection(message)
                        : { content: message.content, sources: [], citations: [] };
                    const webSearch = message.role === "assistant" ? messageWebSearchResult(message) : undefined;
                    const termDetection = message.role === "assistant" ? readyView.termDetections?.[message.id] : undefined;
                    const terms = termDetection?.status === "ready" && termDetection.policy === "bounded_ai" ? termDetection.terms : [];
                    const flashClass = returnFlashMessageId === message.id ? " is-return-flash" : "";
                    const hasCitations = message.role === "user" && Boolean(message.citations?.length);

                    return (
                      <article
                        id={`message-${message.id}`}
                        data-message-id={message.id}
                        key={message.id}
                        tabIndex={savedExplanation ? -1 : undefined}
                        className={`direct-message direct-message--${message.role}${hasCitations ? " direct-message--has-citations" : ""}${flashClass}`}
                      >
                        <div className="direct-message__label">
                          {message.role === "user"
                            ? "你"
                            : savedKnowledge
                              ? "已保存知识"
                              : savedExplanation
                                ? "AI 解释"
                                : "Clew"}
                        </div>
                        {message.role === "assistant" ? (
                          <AnswerProcessDisclosure
                            message={message}
                            task={task}
                            onRead={() => {
                              followBottom.current = false;
                            }}
                            onStop={task ? () => void node.stopTask(task) : undefined}
                          />
                        ) : null}
                        <div className="direct-message__body">
                          {message.role === "assistant" ? (
                            native.content ? (
                              <SelectableAssistantBody
                                message={{ ...message, content: native.content }}
                                sessionId={nodeId}
                                sources={native.sources}
                                citations={native.citations}
                                localCitations={[]}
                                terms={terms}
                                termPreviews={termPreviews}
                                onGrow={archived ? undefined : enterExplanation}
                                selectedExplanation={
                                  selectionExplanation?.anchor.messageId === message.id ? selectionExplanation : undefined
                                }
                                onDismissSelection={dismissSelectionExplanation}
                                onRetrySelection={(marker) => {
                                  const request = termPreviews.selectionRequests[termPreviewClientKey(message.id, marker)];
                                  if (request) termPreviews.startSelection(sessionId, request.anchor, marker);
                                }}
                                restore={messageRestore?.kind === "found" && messageRestore.messageId === message.id ? messageRestore : undefined}
                                fragmentTarget={fragmentLocation.focus?.messageId === message.id ? fragmentLocation.focus.target : undefined}
                              />
                            ) : null
                          ) : (
                            <>
                              {message.citations?.length ? (
                                <MessageCitationCards
                                  citations={message.citations}
                                  mainQuestion={message.mainQuestion ?? ""}
                                  sessionId={sessionId}
                                  nodeId={nodeId}
                                  sourceRevision={`${readyView.attachments?.map((item) => item.contentSnapshotId).join()}:${readyView.messages.map((item) => `${item.id}:${item.status}:${item.updatedAt}`).join()}`}
                                  documentId={effectiveReadingDocumentId}
                                  currentSnapshotId={readingDocument?.currentSnapshotId}
                                  onLocateSelection={onLocateSelection}
                                />
                              ) : searchMessageHighlight?.messageId === message.id &&
                                searchMessageHighlight.endOffset <= message.content.length ? (
                                <p>
                                  {message.content.slice(0, searchMessageHighlight.startOffset)}
                                  <mark className="selection-mark" data-search-message-mark="true">
                                    {message.content.slice(
                                      searchMessageHighlight.startOffset,
                                      searchMessageHighlight.endOffset,
                                    )}
                                  </mark>
                                  {message.content.slice(searchMessageHighlight.endOffset)}
                                </p>
                              ) : (
                                <p>{message.content}</p>
                              )}
                              {materialReferences.map((reference) => {
                                const isSelfDoc = isSelfReadingDocumentSnapshot(reference.contentSnapshotId);
                                const available =
                                  isSelfDoc ||
                                  readyView.attachments?.some(
                                    (attachment) => attachment.contentSnapshotId === reference.contentSnapshotId,
                                  ) === true;
                                return (
                                  <MessageMaterialSource
                                    key={reference.contentSnapshotId}
                                    sessionId={readyView.session.id}
                                    nodeId={nodeId}
                                    reference={reference}
                                    sizeBytes={
                                      readyView.attachments?.find(
                                        (attachment) => attachment.contentSnapshotId === reference.contentSnapshotId,
                                      )?.size
                                    }
                                    available={available}
                                    isCurrentDocument={isDocumentSession && isSelfDoc}
                                    onPreview={
                                      onPreviewMaterial
                                        ? (snapshotId, title, sizeBytes) => onPreviewMaterial(snapshotId, title, sizeBytes, archived)
                                        : undefined
                                    }
                                  />
                                );
                              })}
                              {message.selectionReference ? (
                                <MessageSelectionSource
                                  sessionId={readyView.session.id}
                                  selectionId={message.selectionReference.selectionId}
                                  documentId={effectiveReadingDocumentId}
                                  currentSnapshotId={readingDocument?.currentSnapshotId}
                                  onLocateSelection={onLocateSelection}
                                  onNavigateToNode={onNavigateToNode}
                                  onPrefetchNode={onPrefetchNode}
                                />
                              ) : null}
                            </>
                          )}
                        </div>
                        <TermDetectionFeedback
                          key={`${nodeId}:${message.id}:${task?.generationAttempt}:${termDetection?.bodyVersionId}`}
                          nodeId={nodeId}
                          message={message}
                          task={task}
                          detection={termDetection}
                          archived={archived}
                          onDetection={(detection) =>
                            node.updateView((current) => (current.node.id === nodeId ? mergeTermDetection(current, detection) : current))
                          }
                        />
                        {task?.completionMetadata?.quotaStopped ? (
                          <p className="direct-message__status" role="status">
                            {task.completionMetadata.quotaStopMessage ?? "免费体验额度已用完，本次回答已于额度边界停止；配置个人 API Key 后可继续提问。"}
                          </p>
                        ) : task?.finishReason === "length" ? (
                          <p className="direct-message__status">回答达到模型长度上限，已保留完整收到的内容。</p>
                        ) : null}
                        {task?.status === "failed" ? (
                          <p className="direct-message__status" role="alert">
                            {task.error?.message ?? "连接失败，已保留收到的部分内容。"}
                          </p>
                        ) : null}
                        {savedExplanation && task && ["queued", "streaming", "running"].includes(task.status) ? (
                          <p className="direct-message__status" role="status">
                            正在生成解释…
                          </p>
                        ) : null}
                        {webSearch?.status === "completed" && native.sources.length === 0 ? (
                          <p className="direct-message__status">此次联网回答未返回可用引用。</p>
                        ) : null}
                        {native.sources.length ? (
                          <details className="direct-message__sources">
                            <summary>来源（{native.sources.length}）</summary>
                            <ol>
                              {native.sources.map((source) => (
                                <li key={source.id}>
                                  <a href={source.url} target="_blank" rel="noopener noreferrer">
                                    {source.title}
                                  </a>
                                  <span>{safeHostname(source.url ?? "")}</span>
                                </li>
                              ))}
                            </ol>
                          </details>
                        ) : null}
                      </article>
                    );
                  })}
                </div>
                {hasFooterContent ? (
                  <footer className="turn-unit__foot">
                    <div className="turn-unit__foot-actions">
                      {canCopy ? (
                        <button
                          type="button"
                          className={`turn-foot-btn${copiedTurnId === turn.id ? " is-copied" : ""}`}
                          aria-label={copiedTurnId === turn.id ? "已复制" : "复制正文"}
                          title={copiedTurnId === turn.id ? "已复制" : "复制纯文本正文"}
                          onClick={() => copyTurnPlainText(turn.id, turn.assistantMessages)}
                        >
                          {copiedTurnId === turn.id ? <Icon name="check" size={14} /> : <Icon name="copy" size={14} />}
                        </button>
                      ) : null}
                      {canFork && primaryAssistant ? (
                        <button
                          type="button"
                          className="turn-foot-btn turn-foot-btn--fork"
                          aria-label="从此处分支"
                          title="从此处分支（创建承接前文的分支节点）"
                          disabled={Boolean(activeTask) || Boolean(forkingMessageId)}
                          onClick={() => void forkFromMessage(primaryAssistant.id)}
                        >
                          <Icon name="fork" size={14} />
                        </button>
                      ) : null}
                      {canRegenerate && primaryTask ? (
                        <button
                          type="button"
                          className="turn-foot-btn"
                          aria-label="重新生成"
                          title="重新生成"
                          disabled={preferencesSaving && primaryTask.status !== "failed"}
                          onClick={() => void actOnTask(primaryTask)}
                        >
                          <Icon name="refresh" size={14} />
                        </button>
                      ) : null}
                      {canRetryExplanation && primaryTask ? (
                        <button
                          type="button"
                          className="turn-foot-btn"
                          aria-label="重试解释"
                          title="重试解释"
                          disabled={Boolean(activeTask)}
                          onClick={() => void node.retryTask(primaryTask)}
                        >
                          <Icon name="refresh" size={14} />
                        </button>
                      ) : null}
                    </div>
                    {turnReceipt ? <AnswerUsageReceipt receipt={turnReceipt} /> : null}
                  </footer>
                ) : null}
              </section>
            );
          })}

          {node.streamNotice !== "idle" ? (
            <p className="direct-chat__connection" role="status">
              连接暂时不稳定，已显示和已保存的内容不会丢失。
            </p>
          ) : null}
          <div ref={bottomRef} />
          </div>
          <FloatingCitationPins
            containerRef={messagesRef}
            citations={citation.cards}
            messages={messages}
            contentRevision={isHidden ? "hidden" : "visible"}
            flashingCardId={flashingCitationId}
            onOpenEditor={(id, rect) => onOpenCitationEditor?.(id, rect)}
          />
        </div>
      </div>

      <div className="thread-bottom-veil" aria-hidden="true" />
      <div className="direct-chat__composer-wrap composer-dock">
        {imports.pendingUpload ? (
          <div className="composer-import-notice composer-import-notice--error" role="status">
            <span>{imports.uploadError}</span>
            <div className="explain-popover__secondary">
              <button type="button" className="composer-import-notice__retry" onClick={() => void uploadMaterial()}>
                使用同一上传重试
              </button>
              <button type="button" className="btn-ghost btn-ghost--sm" onClick={imports.dismissPendingUpload}>
                暂不重试
              </button>
            </div>
          </div>
        ) : imports.uploadError ? (
          <div className="composer-import-notice composer-import-notice--error" role="alert">
            <span>{imports.uploadError}</span>
          </div>
        ) : imports.actionError ? (
          <div className="composer-import-notice composer-import-notice--error" role="alert">
            <span>{imports.actionError}</span>
          </div>
        ) : null}
        {archived ? (
          <div className="direct-chat__archived" role="status">
            <p>此会话已归档，正文和来源保持只读。</p>
            {lifecycleError ? <p role="alert">{lifecycleError}</p> : null}
            <div className="direct-chat__archived-actions">
              <Button
                variant="primary"
                onClick={() =>
                  void api.updateResearchSession(readyView.session.id, { status: "active" }).then(
                    (session) => {
                      setLifecycleError(null);
                      node.updateView((current) => ({ ...current, session }));
                      notifySessionsChanged({ sessionIds: [session.id], kind: "unarchived" });
                    },
                    (error) => setLifecycleError(apiErrorCopy(error).body),
                  )
                }
              >
                取消归档并继续
              </Button>
            </div>
          </div>
        ) : (
          <DirectChatComposer
            draftScope={nodeId}
            draftResetKey={draftResetKey}
            activeTask={activeTask}
            externalError={childCreationError ?? node.actionError}
            preferenceError={node.composerPreferenceError}
            preferencesSaving={preferencesSaving}
            preferences={readyView.node.composerPreferences ?? DEFAULT_COMPOSER_PREFERENCES}
            onPreferencesChange={async (next) => {
              onPreferenceSavingChange(true);
              try {
                await node.updateComposerPreferences((current) => ({ ...current, webSearchMode: next.webSearchMode }));
              } catch {
                /* The node controller exposes the save error and restores preferences. */
              } finally {
                onPreferenceSavingChange(false);
              }
            }}
            webSearchCapability={webSearchCapability}
            citations={citation.cards}
            citationSessionId={sessionId}
            onEditCitation={citation.editQuestion}
            onRemoveCitationCard={citation.remove}
            onRetryCitation={citation.retry}
            onStartChildNode={createChildFromSelection}
            onStop={
              activeTask && readyView.messages.some((message) => message.id === activeTask.outputMessageId && message.termPreviewId)
                ? (task) => void node.stopTask(task)
                : undefined
            }
            onImportFile={(file) => void uploadMaterial(file)}
            onImportFiles={uploadMaterials}
            attachedMaterials={attachedMaterials}
            composerMaterials={composerMaterials}
            previewingSnapshotId={previewingSnapshotId}
            onPreviewMaterial={(snapshotId, title) => {
              const sizeBytes = readyView.attachments?.find((a) => a.contentSnapshotId === snapshotId)?.size;
              onPreviewMaterial?.(snapshotId, title, sizeBytes, archived);
            }}
            onRetryMaterial={(item) => {
              if (item.taskId) void imports.retry(item.taskId);
            }}
            onCancelMaterial={(item) => {
              removeComposerMaterial(item.contentSnapshotId ?? "", item);
              requestAnimationFrame(focusComposerTextarea);
            }}
            onRemoveMaterial={(contentSnapshotId) => {
              removeComposerMaterial(contentSnapshotId);
              requestAnimationFrame(focusComposerTextarea);
            }}
            onClearMaterials={() => {
              clearComposerMaterials();
              requestAnimationFrame(focusComposerTextarea);
            }}
            onJumpToCitation={(cardId) => onJumpToCitation?.(cardId)}
            onClearAllCitations={() => citation.cards.forEach((card) => citation.remove(card.id))}
            citationEditorOpen={citationEditorOpen}
            modelControl={
              <ModelStatusIndicator
                key={nodeId}
                variant="composer"
                disabled={archived}
                busy={preferencesSaving}
                onSavingChange={onPreferenceSavingChange}
                selection={readyView.node.composerPreferences?.modelSelection}
                thinking={readyView.node.composerPreferences?.thinking}
                onThinkingChange={(thinking) =>
                  node.updateComposerPreferences((current) => ({
                    ...current,
                    thinking,
                    thinkingEnabled: thinkingIsEnabled(thinking),
                  }))
                }
                onChange={(modelSelection, thinking) =>
                  node.updateComposerPreferences((current) => ({
                    ...current,
                    modelSelection,
                    thinking,
                    thinkingEnabled: thinking ? thinkingIsEnabled(thinking) : false,
                  }))
                }
              />
            }
            onSubmit={async (content, preferences, selectionId, contentSnapshotIds, submittedCitations) => {
              const submittedIds = citation.cards.map((card) => card.id);
              const submittedAttachments = new Set(loadComposerContext(nodeId, contextKey).attachmentIds);
              const scope = inputScopeRef.current;
              const accepted = await node.submit(content, preferences, selectionId, contentSnapshotIds, undefined, submittedCitations);
              if (composerContextKey(nodeId) !== contextKey) return accepted;
              if (accepted) submittedIds.forEach((id) => citation.remove(id));
              const remainingAttachments = (loadComposerContext(nodeId, contextKey).attachmentIds ?? []).filter(
                (id) => !submittedAttachments.has(id),
              );
              if (accepted) saveComposerContext(nodeId, { attachmentIds: remainingAttachments }, contextKey);
              if (!pageActive.current) return accepted;
              if (accepted) followBottom.current = true;
              if (accepted && inputScopeRef.current === scope) {
                inputScopeRef.current = { nodeId, contextKey };
                setMaterialDraft({ nodeId, attachmentIds: new Set(remainingAttachments) });
              }
              if (accepted) notifySessionsChanged({ sessionIds: [sessionId], kind: "updated" });
              return accepted;
            }}
            onPause={(task) => void node.pauseTask(task)}
            onResume={(task) => void node.resumeTask(task)}
          />
        )}
      </div>

      <ConfirmDialog
        open={pendingConfirm !== null}
        title={pendingConfirm?.kind === "delete-node" ? "永久删除节点" : "同步父节点最新前文"}
        description={
          pendingConfirm?.kind === "delete-node"
            ? pendingConfirm.description
            : "同步将用父节点最新内容替换已承接的前缀快照，本分支下方已有对话将保留不变。确认同步吗？"
        }
        confirmLabel={pendingConfirm?.kind === "delete-node" ? "永久删除" : "确认同步"}
        tone={pendingConfirm?.kind === "delete-node" ? "danger" : "primary"}
        busy={pendingConfirm?.kind === "delete-node" ? deletingNode : syncingFork}
        onConfirm={() => {
          if (pendingConfirm?.kind === "delete-node") void executeDeleteNode(pendingConfirm.nodeIds);
          else if (pendingConfirm?.kind === "sync-fork") void executeSyncForkPrefix();
        }}
        onCancel={() => {
          if (!deletingNode && !syncingFork) setPendingConfirm(null);
        }}
      />
      <span className="sr-only" aria-live="polite">
        {node.liveMessage}
      </span>
    </div>
  );

  return (
    <article
      className={cardShellClass}
      data-live-card="active"
      data-node-id={nodeId}
      data-depth={activeDepth}
      aria-label={pageTitle}
    >
      <FolderTab role="active" label={tabLabel} depth={activeDepth} layout={activeTabLayout} compact={compactTabs} nodeKind={activeNodeKind} />
      {innerSheet}
    </article>
  );
}

function upsertChild(children: readonly ResearchNodeRecord[] | undefined, child: ResearchNodeRecord): ResearchNodeRecord[] {
  const current = children ?? [];
  return current.some((candidate) => candidate.id === child.id) ? [...current] : [...current, child];
}

function upsertTermPreview(
  previews: readonly ResearchTermPreviewRecord[] | undefined,
  preview: ResearchTermPreviewRecord,
): ResearchTermPreviewRecord[] {
  const current = previews ?? [];
  const exists = current.some((candidate) => candidate.id === preview.id);
  return exists ? current.map((candidate) => (candidate.id === preview.id ? preview : candidate)) : [...current, preview];
}

export function directChatRootRedirectPath(
  view: Pick<ResearchNodeView, "node" | "session">,
  readingDocument?: Pick<ResearchDocumentRecord, "id" | "rootNodeId" | "sessionId">,
  search = "",
  currentDocumentId?: string,
): string | undefined {
  if (currentDocumentId) return undefined;
  if (view.node.id !== view.session.id) return undefined;
  const documentId =
    readingDocument &&
    (readingDocument.rootNodeId === view.node.id || readingDocument.sessionId === view.session.id)
      ? readingDocument.id
      : view.session.documentId;
  if (!documentId) return undefined;
  const normalizedSearch = search && !search.startsWith("?") ? `?${search}` : search;
  return `/nodes/${encodeURIComponent(view.node.id)}/documents/${encodeURIComponent(documentId)}${normalizedSearch}`;
}

function safeHostname(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "来源链接";
  }
}

function SelectableAssistantBody({
  message,
  sessionId,
  sources,
  citations,
  localCitations,
  terms,
  termPreviews,
  onGrow,
  selectedExplanation,
  onDismissSelection,
  onRetrySelection,
  restore,
  fragmentTarget,
}: {
  message: ResearchMessageRecord;
  sessionId: string;
  sources: ResearchGroundingSourceRecord[];
  citations: RenderedCitationRecord[];
  localCitations: RenderedLocalCitation[];
  terms: TermMarker[];
  termPreviews: TermPreviewController;
  onGrow?: (preview: ResearchTermPreviewRecord, mention?: ResearchTermPreviewInput) => Promise<boolean>;
  selectedExplanation?: SelectedExplanation;
  onDismissSelection?: () => void;
  onRetrySelection?: (marker: TermMarker) => void;
  restore?: Extract<MessageHighlightResult, { kind: "found" }>;
  fragmentTarget?: FragmentTarget;
}) {
  const blocks = useMemo(() => deriveMessageBlocks(message.content), [message.content]);
  const navigation = useMemo(() => answerHeadingNavigation(message), [message.id, message.content]);
  const explanations = useMemo(
    () => explanationEntriesForMessage(message, termPreviews.previews, termPreviews.selectionRequests, termPreviews.requestErrors),
    [message.id, message.content, termPreviews.previews, termPreviews.selectionRequests, termPreviews.requestErrors],
  );
  const decorateTerms = (list: TermMarker[]) =>
    list.map((term) => {
      const key = termPreviewClientKey(message.id, term);
      const preview = termPreviews.previews[key];
      const reqError = termPreviews.requestErrors[key];
      const explanationStatus: "pending" | "completed" | "failed" | undefined = reqError || preview?.status === "failed"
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
  const weakMarkerSkipRanges = useMemo(
    () =>
      terms.map((term) => {
        if (term.location?.sourceRange) {
          return {
            startOffset: term.location.sourceRange.startOffset,
            endOffset: term.location.sourceRange.endOffset,
          };
        }
        const blockStart = blocks[term.blockOrdinal]?.startOffset ?? 0;
        return {
          startOffset: blockStart + term.startOffset,
          endOffset: blockStart + term.endOffset,
        };
      }),
    [terms, blocks],
  );
  const isStreaming = message.status === "streaming";
  const content = !blocks.length ? (
    <MarkdownContent
      text={message.content}
      isStreaming={isStreaming}
      explanationHighlights={explanationHighlights(explanations, message.content, 0, weakMarkerSkipRanges)}
      anchorScope={message.id}
      headingAnchors={navigation.anchorsFor(0)}
      headingLinks={navigation.links}
      sources={sources}
      citations={citations}
      localCitations={localCitations}
      localCitationSessionId={sessionId}
      terms={decorateTerms(terms)}
      termMarkerMode="passive"
    />
  ) : (
    <div
      className="readable-body__blocks"
      data-content-kind={isCompletedAnswerSource(message) ? "message" : undefined}
      data-message-id={message.id}
      data-message-source={message.content}
    >
      {messageRenderChunks(message.content, blocks).map((chunk) =>
        chunk.kind === "block" ? (
          <section
            key={chunk.block.ordinal}
            id={messageContentBlockId(message.id, chunk.block.ordinal)}
            data-block-id={messageContentBlockId(message.id, chunk.block.ordinal)}
            data-block-source={chunk.block.text}
            data-block-start={chunk.block.startOffset}
            className={fragmentTarget?.elementId === messageContentBlockId(message.id, chunk.block.ordinal) ? "fragment-target--focused" : undefined}
            tabIndex={fragmentTarget?.elementId === messageContentBlockId(message.id, chunk.block.ordinal) ? -1 : undefined}
          >
            <div data-block-text id={answerBlockNavigationId(navigation.versionId, chunk.block.ordinal)} tabIndex={-1}>
              <MarkdownContent
                text={chunk.block.text}
                isStreaming={isStreaming}
                explanationHighlights={explanationHighlights(explanations, chunk.block.text, chunk.block.startOffset, weakMarkerSkipRanges)}
                anchorScope={message.id}
                headingAnchors={navigation.anchorsFor(chunk.block.startOffset)}
                headingLinks={navigation.links}
                sources={sources}
                citations={citationsForBlock(citations, chunk.block.startOffset, chunk.block.text.length)}
                localCitations={localCitationsForBlock(localCitations, chunk.block.startOffset, chunk.block.text.length)}
                localCitationSessionId={sessionId}
                terms={decorateTerms(terms.filter((term) => term.blockOrdinal === chunk.block.ordinal))}
                termMarkerMode="passive"
                highlights={
                  fragmentTarget?.highlights
                    .filter((highlight) => highlight.blockOrdinal === chunk.block.ordinal)
                    .map(({ blockOrdinal: _blockOrdinal, ...highlight }) => highlight) ??
                  (restore?.highlights.filter((highlight) => (highlight.blockOrdinal ?? restore.blockOrdinal) === chunk.block.ordinal) ?? [])
                }
              />
            </div>
          </section>
        ) : (
          <section
            key={`fence-${chunk.blocks[0]!.ordinal}`}
            id={messageContentBlockId(message.id, chunk.blocks[0]!.ordinal)}
            data-block-id={messageContentBlockId(message.id, chunk.blocks[0]!.ordinal)}
            data-block-source={chunk.text}
            data-block-start={chunk.startOffset}
            className={
              fragmentTarget?.elementId === messageContentBlockId(message.id, chunk.blocks[0]!.ordinal)
                ? "fragment-target--focused"
                : undefined
            }
            tabIndex={
              fragmentTarget?.elementId === messageContentBlockId(message.id, chunk.blocks[0]!.ordinal) ? -1 : undefined
            }
          >
            <div data-block-text id={answerBlockNavigationId(navigation.versionId, chunk.blocks[0]!.ordinal)} tabIndex={-1}>
              <MarkdownContent
                text={chunk.text}
                isStreaming={isStreaming}
                explanationHighlights={explanationHighlights(explanations, chunk.text, chunk.startOffset, weakMarkerSkipRanges)}
                anchorScope={message.id}
                headingAnchors={navigation.anchorsFor(chunk.startOffset)}
                headingLinks={navigation.links}
                sources={sources}
                citations={citationsForBlock(citations, chunk.startOffset, chunk.text.length)}
                localCitations={localCitationsForBlock(localCitations, chunk.startOffset, chunk.text.length)}
                localCitationSessionId={sessionId}
                terms={decorateTerms(termsForChunk(terms, chunk))}
                termMarkerMode="passive"
                highlights={
                  restore?.highlights.filter((highlight) => (highlight.blockOrdinal ?? restore.blockOrdinal) === chunk.blocks[0]!.ordinal) ??
                  []
                }
              />
            </div>
            {chunk.blocks.slice(1).map((block) => (
              <span hidden key={block.ordinal} data-block-id={messageContentBlockId(message.id, block.ordinal)} data-block-text>
                {block.text}
              </span>
            ))}
          </section>
        ),
      )}
    </div>
  );
  // 始终包裹 TermExplanationSurface：避免弱标记异步回写或首次划词时切换父节点导致整棵正文卸载重挂载。
  const body = (
    <TermExplanationSurface
      contentId={message.id}
      terms={terms}
      explanations={explanations}
      previews={termPreviews.previews}
      requestErrors={termPreviews.requestErrors}
      onStart={termPreviews.start}
      onRetry={termPreviews.retry}
      onExpand={termPreviews.expand}
      onGrow={onGrow}
      selectedExplanation={selectedExplanation}
      onDismissSelection={onDismissSelection}
      onRetrySelection={onRetrySelection}
    >
      {content}
    </TermExplanationSurface>
  );
  return (
    <div id={`answer-body-${navigation.versionId}`} className="direct-answer-body readable-body" tabIndex={-1}>
      {body}
    </div>
  );
}

const COPY_EXCLUDED_SELECTORS =
  "[data-markdown-decoration], .markdown-mermaid__source-truth, .markdown-viz__source-truth, [hidden]";
const COPY_BLOCK_TAGS = new Set(["P", "H1", "H2", "H3", "H4", "H5", "H6", "LI", "PRE", "BLOCKQUOTE", "TR"]);

function extractCopyablePlainText(bodyEl: HTMLElement): string {
  const clone = bodyEl.cloneNode(true) as HTMLElement;
  clone.querySelectorAll(COPY_EXCLUDED_SELECTORS).forEach((el) => el.remove());
  const walk = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
    if (!(node instanceof HTMLElement)) return "";
    if (node.tagName === "BR") return "\n";
    let text = "";
    for (const child of Array.from(node.childNodes)) {
      text += walk(child);
    }
    if (COPY_BLOCK_TAGS.has(node.tagName) && text.trim()) {
      return `${text.trim()}\n\n`;
    }
    return text;
  };
  const sections = clone.querySelectorAll<HTMLElement>(".readable-body__blocks > section");
  if (sections.length > 0) {
    return Array.from(sections)
      .map((section) => walk(section).trim())
      .filter(Boolean)
      .join("\n\n");
  }
  return walk(clone).replace(/\n{3,}/g, "\n\n").trim();
}

function citationsForBlock(
  citations: RenderedCitationRecord[],
  blockStart: number,
  blockLength: number,
): RenderedCitationRecord[] {
  const blockEnd = blockStart + blockLength;
  return citations.flatMap((citation) =>
    citation.renderedStartOffset >= blockStart && citation.renderedEndOffset <= blockEnd
      ? [
          {
            ...citation,
            renderedStartOffset: citation.renderedStartOffset - blockStart,
            renderedEndOffset: citation.renderedEndOffset - blockStart,
            markerOffset: citation.renderedEndOffset - blockStart,
          },
        ]
      : [],
  );
}

function localCitationsForBlock(
  citations: RenderedLocalCitation[],
  blockStart: number,
  blockLength: number,
): RenderedLocalCitation[] {
  const blockEnd = blockStart + blockLength;
  return citations.flatMap((citation) =>
    citation.renderedStartOffset >= blockStart && citation.renderedEndOffset <= blockEnd
      ? [
          {
            ...citation,
            renderedStartOffset: citation.renderedStartOffset - blockStart,
            renderedEndOffset: citation.renderedEndOffset - blockStart,
          },
        ]
      : [],
  );
}

function MessageSelectionSource({
  sessionId,
  selectionId,
  documentId,
  currentSnapshotId,
  onLocateSelection,
  onNavigateToNode,
  onPrefetchNode,
}: {
  sessionId: string;
  selectionId: string;
  documentId?: string;
  currentSnapshotId?: string;
  onLocateSelection?: (selection: ResearchSelectionRecord) => boolean;
  onNavigateToNode?: (targetId: string, options?: { replace?: boolean; href?: string }) => void;
  onPrefetchNode?: (targetId: string) => void;
}) {
  const { api } = useServices();
  const [selection, setSelection] = useState<ResearchSelectionRecord | "missing" | null>(null);
  useEffect(() => {
    let stale = false;
    api.getResearchSelection(sessionId, selectionId).then(
      (record) => {
        if (!stale) setSelection(record);
      },
      () => {
        if (!stale) setSelection("missing");
      },
    );
    return () => {
      stale = true;
    };
  }, [api, selectionId, sessionId]);
  if (selection === "missing") return <p className="direct-message__source direct-message__source--missing">引用来源已删除或不可用</p>;
  if (!selection) return <p className="direct-message__source" role="status">正在确认引用来源…</p>;
  const href = backRouteForSelection(
    selection,
    undefined,
    documentId ? { documentId, currentSnapshotId } : undefined,
  );
  const targetNodeId = selection.nodeId ?? selection.sessionId;
  return (
    <p className="direct-message__source">
      <Link
        to={href}
        onPointerEnter={targetNodeId && onPrefetchNode ? () => onPrefetchNode(targetNodeId) : undefined}
        onFocus={targetNodeId && onPrefetchNode ? () => onPrefetchNode(targetNodeId) : undefined}
        onClick={(event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
          if (onLocateSelection?.(selection)) {
            event.preventDefault();
            return;
          }
          if (targetNodeId && onNavigateToNode) {
            event.preventDefault();
            onNavigateToNode(targetNodeId, { href });
          }
        }}
      >
        返回引用来源
      </Link>
    </p>
  );
}

function MessageMaterialSource({
  nodeId,
  reference,
  sizeBytes,
  available,
  isCurrentDocument = false,
  onPreview,
}: {
  sessionId: string;
  nodeId: string;
  reference: ResearchMessageMaterialReference;
  sizeBytes?: number;
  available: boolean;
  isCurrentDocument?: boolean;
  onPreview?: (contentSnapshotId: string, title: string, sizeBytes?: number) => void;
}) {
  if (!available) return <p className="direct-message__source direct-message__source--missing">材料：{reference.title}（来源已删除或不可用）</p>;
  if (isCurrentDocument) {
    return (
      <p className="direct-message__source">
        材料：
        <button
          type="button"
          className="direct-message__material-link direct-message__material-link--self"
          title="聚焦左侧文档正文"
          onClick={() => onPreview?.(reference.contentSnapshotId, reference.title, sizeBytes)}
        >
          {reference.title}
        </button>
        （请求使用全文）
      </p>
    );
  }
  return (
    <p className="direct-message__source">
      材料：
      <Link
        className="direct-message__material-link"
        to={`${stableNodePath(nodeId)}?previewSnapshot=${encodeURIComponent(reference.contentSnapshotId)}`}
        onClick={(event) => {
          if (!onPreview || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
          event.preventDefault();
          onPreview(reference.contentSnapshotId, reference.title, sizeBytes);
        }}
      >
        {reference.title}
      </Link>
      （请求使用全文）
    </p>
  );
}
