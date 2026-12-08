import { createHash, randomUUID } from "node:crypto";
import {
  DEFAULT_COMPOSER_PREFERENCES,
  normalizeComposerPreferences,
  thinkingIsEnabled,
  buildGraphProjection,
  buildResearchGraphObservation,
  isResearchPermanentEdge,
  researchBodyVersionId,
  researchEdgeId,
  resolveResearchNodeKind,
  isCompletedAnswerSource,
  researchTermPreviewMarkerKey,
  type CreateExplicitResearchChildInput,
  type ExplicitResearchChildAccepted,
  type ForkResearchNodeAccepted,
  type NodeGrowthAccepted,
  type ResearchGraphProjection,
  type ResearchGraphObservation,
  type ResearchGraphObservationInput,
  type ResearchMessageBodyRecord,
  type ResearchMessageRecord,
  type ResearchNodeForkOrigin,
  type ResearchNodeRecord,
  type ResearchNodeView,
  type ResearchPermanentEdgeRecord,
  type ResearchSelectionRecord,
  type ResearchSessionNodeTreeItem,
  type ResearchSessionRecord,
  type ResearchTaskRecord,
  type ResearchTermPreviewInput,
  type ResearchTermPreviewRecord,
  type SyncForkResult,
  type TermMarker,
} from "@clew/capture-contracts";
import type { DeepResearchStore } from "./store.js";
import { citedGroundingSources, isTrashed, ResearchConflictError, type ResearchSessionService } from "./research.js";
import { validateTermMarkers } from "./term-detection.js";
import { findTermMarkerChild, resolveSelectionTermMarker, resolveTermPreviewSource, resolveExplanationSelectionSource, sameExplanationPosition } from "./term-preview-source.js";
import { buildTermMentionSelection } from "./term-preview.js";
import { DEFAULT_NEW_NODE_DISPLAY_NAME } from "./node-naming.js";

/** 选区摘录长度。 */
const SELECTION_EXCERPT_CHARACTERS = 120;

/** 树导航节点标签的摘录长度（H2，H6 节点命名落地前的确定性标签）。 */
const TREE_LABEL_CHARACTERS = 48;

/** 节点生长首轮用户消息的包装前缀（选区生长模板，见 defaultFirstTurnContent）。 */
export const NODE_GROWTH_FIRST_TURN_PREFIX = "深入研究这段内容：";

/**
 * 若内容是节点生长首轮的包装提示（深入研究这段内容：“选区摘录”），返回其中引用的选区摘录正文；否则返回 undefined。
 * 供确定性节点命名等场景还原用户真正引用的文本，避免把包装前缀当作节点名。
 */
export function extractNodeGrowthSelectionText(content: string): string | undefined {
  const trimmed = content.trim();
  if (!trimmed.startsWith(NODE_GROWTH_FIRST_TURN_PREFIX)) return undefined;
  const match = trimmed.slice(NODE_GROWTH_FIRST_TURN_PREFIX.length).trim().match(/^“([\s\S]+)”$/);
  if (!match) return undefined;
  const inner = match[1].trim();
  return inner || undefined;
}

export interface DeepResearchServiceOptions {
  explainSelection?: (nodeId: string, selectionId: string, idempotencyKey: string) => Promise<NodeGrowthAccepted>;
  /** 复用研究会话任务管线。 */
  research: ResearchSessionService;
  autoRunTasks?: boolean;
  /** 已保存的术语解释首轮登记独立弱标记任务，也用于补齐历史子节点。 */
  onTermPreviewChildReady?: (task: ResearchTaskRecord) => Promise<void>;
  reviewTermMarker?: (nodeId: string, input: ResearchTermPreviewInput) => Promise<TermMarker>;
}

/**
 * 节点生长服务（阶段 H）。
 * 从选区/弱标记生长子节点，并在同一事务中创建第一轮消息与任务；
 * 生成失败不删除节点与来源关系。
 */
export class NodeGrowthService {
  private readonly termGrowthQueues = new Map<string, Promise<void>>();

  constructor(private readonly store: DeepResearchStore, private readonly options: DeepResearchServiceOptions) {}

  /** The optional question and saved explanation commit with the node/reuse receipt. */
  async createExplicitChildNode(parentNodeId: string, input: CreateExplicitResearchChildInput, idempotencyKey: string): Promise<ExplicitResearchChildAccepted> {
    if (!idempotencyKey.trim()) throw new DeepResearchValidationError("Idempotency-Key is required");
    if (idempotencyKey.length > 200) throw new DeepResearchValidationError("Idempotency-Key must not exceed 200 characters");
    const parentNode = this.store.getResearchNode(parentNodeId);
    if (!parentNode) throw new DeepResearchNotFoundError("Research node not found");
    const session = this.store.getResearchSession(parentNode.sessionId);
    if (!session) throw new DeepResearchNotFoundError("Research session not found");
    if (isTrashed(session)) throw new DeepResearchValidationError("Research session is in trash");
    if (session.status !== "active") throw new DeepResearchValidationError("Research session is archived");
    const question = input.firstQuestion;
    if (question && !question.content.trim() && !question.citations?.some((item) => item.question?.trim())) {
      throw new DeepResearchValidationError("First question content is required");
    }
    const source = input.source;
    if ((source.kind === "selection" || source.kind === "weak_marker") && question) {
      throw new DeepResearchValidationError("引用后的问题请在当前会话发送；解释会单独创建或打开节点。");
    }
    if (source.kind === "selection" && this.options.explainSelection) {
      const explanation = await this.options.explainSelection(parentNode.id, source.selectionId, idempotencyKey);
      return { node: explanation.node, session: explanation.session };
    }
    if (source.kind === "weak_marker") {
      const preview = this.store.getResearchTermPreview(source.previewId);
      if (!preview || preview.nodeId !== parentNode.id) throw new DeepResearchValidationError("Weak marker source must belong to the parent node");
      const explanation = await this.startChildNodeFromTermPreview(preview.id, idempotencyKey, source);
      return { node: explanation.node, session: explanation.session };
    }
    const request = JSON.stringify({
      parentNodeId,
      source: source.kind === "direct" ? { kind: "direct" } : { kind: "selection", selectionId: source.selectionId },
      modelSelection: input.modelSelection,
      firstQuestion: question
        ? {
            content: question.content.trim(),
            ...normalizeComposerPreferences(question),
            citations: question.citations ?? [],
            contentSnapshotIds: question.contentSnapshotIds ?? [],
            knowledgeBaseIds: question.knowledgeBaseIds ?? [],
          }
        : null,
    });
    const repeated = this.store.findExplicitResearchChildRequest(session.id, idempotencyKey, request);
    if (repeated) return repeated;

    let termSelection: ResearchSelectionRecord | undefined;
    let termMarker: TermMarker | undefined;
    let preview: ResearchTermPreviewRecord | undefined;
    let positionNode: ResearchNodeRecord | undefined;
    let originSelectionId: string | undefined;
    if (source.kind === "selection") {
      const selection = this.requireCurrentSelectionSource(parentNode, source.selectionId);
      termMarker = resolveSelectionTermMarker(this.store, selection);
      if (termMarker && selection.anchor.kind === "message") {
        const messageId = selection.anchor.messageId;
        preview = this.store.findResearchTermPreview(parentNode.id, researchTermPreviewMarkerKey(messageId, termMarker));
        positionNode = findTermMarkerChild(this.store, parentNode.id, messageId, termMarker);
        const savedSelectionId = positionNode?.originSelectionId ?? preview?.selectionId;
        termSelection = savedSelectionId ? this.store.getResearchSelection(savedSelectionId)
          : buildTermMentionSelection(session, parentNode, this.store.getResearchMessageBody(messageId)!, termMarker);
      }
      originSelectionId = termSelection?.id ?? selection.id;
    }
    const now = new Date().toISOString();
    const nodeKind = originSelectionId ? "focus" as const : "divergent" as const;
    const selectedModel = input.modelSelection ?? question?.modelSelection ?? parentNode.composerPreferences?.modelSelection;
    const parentModel = parentNode.composerPreferences?.modelSelection;
    const modelChanged = Boolean(
      selectedModel
      && parentModel
      && (selectedModel.connectionId !== parentModel.connectionId || selectedModel.modelId !== parentModel.modelId),
    );
    const inheritedThinking = question?.thinking ?? (modelChanged ? undefined : parentNode.composerPreferences?.thinking);
    let node: ResearchNodeRecord = positionNode ?? {
      id: randomUUID(),
      sessionId: session.id,
      parentNodeId: parentNode.id,
      nodeKind,
      ...(originSelectionId ? { originSelectionId } : {}),
      displayName: termMarker?.canonicalName ?? termMarker?.text ?? DEFAULT_NEW_NODE_DISPLAY_NAME,
      ...(termMarker ? { termConcept: { name: termMarker.canonicalName ?? termMarker.text,
        category: termMarker.category, markerKind: termMarker.markerKind ?? "concept" } } : {}),
      composerPreferences: normalizeComposerPreferences({
        ...DEFAULT_COMPOSER_PREFERENCES,
        ...(inheritedThinking !== undefined
          ? { thinking: inheritedThinking, thinkingEnabled: thinkingIsEnabled(inheritedThinking) }
          : { thinkingEnabled: modelChanged ? false : (parentNode.composerPreferences?.thinkingEnabled ?? false) }),
        ...(selectedModel ? { modelSelection: selectedModel } : {}),
      }),
      status: "active",
      createdAt: now,
      updatedAt: now,
    };
    if (!positionNode && (!node.composerPreferences?.modelSelection || !node.composerPreferences?.thinking)) {
      const inherited = await this.options.research.resolveDirectChatExecutionIntent(node.composerPreferences ?? DEFAULT_COMPOSER_PREFERENCES);
      const connectionId = inherited.model.connectionId ?? inherited.model.providerProfileId;
      node.composerPreferences = normalizeComposerPreferences({
        ...node.composerPreferences,
        ...(inherited.thinking.control ? { thinking: inherited.thinking.control.value, thinkingEnabled: inherited.thinking.applied } : {}),
        ...(!node.composerPreferences?.modelSelection && connectionId ? { modelSelection: { connectionId, modelId: inherited.model.model } } : {}),
      });
    }
    const explanation = preview?.status === "completed" && preview.content.trim() && termSelection
      ? savedPreviewTurn(node, termSelection, preview, `explicit-explanation:${randomUUID()}`, now) : undefined;
    const firstTurn = question ? await this.options.research.prepareNodeTurn(node, question.content, idempotencyKey, {
      ...question, ...normalizeComposerPreferences(question, node.composerPreferences),
      modelSelection: positionNode ? positionNode.composerPreferences?.modelSelection : question.modelSelection ?? node.composerPreferences?.modelSelection,
      ...(positionNode ? {
        ...(positionNode.composerPreferences?.thinking ? { thinking: positionNode.composerPreferences.thinking } : {}),
        thinkingEnabled: positionNode.composerPreferences?.thinking
          ? thinkingIsEnabled(positionNode.composerPreferences.thinking)
          : (positionNode.composerPreferences?.thinkingEnabled ?? false),
      } : {}),
      ...(source.kind === "selection" ? { selectionId: source.selectionId } : {}),
    }) : undefined;
    if (firstTurn) node = firstTurn.node;
    if (source.kind === "selection") this.requireCurrentSelectionSource(parentNode, source.selectionId);
    const accepted = await this.store.createExplicitResearchChildNode(node, idempotencyKey, termSelection, { request, firstTurn, explanation });
    if (explanation) {
      const saved = this.store.listResearchTasksByNode(accepted.node.id).find((task) => this.store.getResearchMessage(task.outputMessageId)?.termPreviewId === preview!.id);
      if (saved) await this.options.onTermPreviewChildReady?.(saved).catch(() => undefined);
    }
    if (accepted.firstTurn) await this.options.research.startAcceptedNodeTurn(accepted.firstTurn);
    return accepted;
  }

  /**
   * 同会话内从任意已完成回答创建时间线切片 Fork 分支节点（路线 1）。
   * 物化不可变只读历史前缀（纯 final_body），完整拷贝父节点静态 preamble，100% 复用前缀 KV Cache。
   */
  async forkResearchNode(
    sourceNodeId: string,
    sourceMessageId: string,
    idempotencyKey: string,
  ): Promise<ForkResearchNodeAccepted> {
    if (!idempotencyKey.trim()) throw new DeepResearchValidationError("Idempotency-Key is required");
    if (idempotencyKey.length > 200) throw new DeepResearchValidationError("Idempotency-Key must not exceed 200 characters");
    const sourceNode = this.store.getResearchNode(sourceNodeId);
    if (!sourceNode) throw new DeepResearchNotFoundError("Research node not found");
    const session = this.store.getResearchSession(sourceNode.sessionId);
    if (!session) throw new DeepResearchNotFoundError("Research session not found");
    if (isTrashed(session)) throw new DeepResearchValidationError("Research session is in trash");
    if (session.status !== "active") throw new DeepResearchValidationError("Research session is archived");

    const sourceMessage = this.requireCompletedMessageSource(sourceNode, sourceMessageId);
    const { prefixBodies, forkedTurnCount } = this.collectForkPrefixBodies(sourceNode.id, sourceMessage.id);
    if (!prefixBodies.length || forkedTurnCount < 1) {
      throw new DeepResearchValidationError("无法从该消息构造有效的分支前缀。");
    }

    const now = new Date().toISOString();
    const forkNodeId = randomUUID();
    const sourceBodyVersionId = researchBodyVersionId(sourceMessage.id, sourceMessage.content);
    const sourceNodeLabel = this.resolveNodeLabel(sourceNode, session);
    const forkOrigin: ResearchNodeForkOrigin = {
      sourceNodeId: sourceNode.id,
      sourceMessageId: sourceMessage.id,
      sourceBodyVersionId,
      sourceNodeLabel,
      forkedTurnCount,
      forkedAt: now,
    };

    const forkNode: ResearchNodeRecord = {
      id: forkNodeId,
      sessionId: session.id,
      parentNodeId: sourceNode.id,
      nodeKind: "fork",
      forkOrigin,
      composerPreferences: normalizeComposerPreferences(sourceNode.composerPreferences ?? DEFAULT_COMPOSER_PREFERENCES),
      status: "active",
      createdAt: now,
      updatedAt: now,
    };

    const edge: ResearchPermanentEdgeRecord = {
      id: researchEdgeId("fork", sourceNode.id, forkNodeId),
      kind: "fork",
      fromNodeId: sourceNode.id,
      toNodeId: forkNodeId,
      createdAt: now,
      status: "active",
      forkMetadata: {
        sourceMessageId: sourceMessage.id,
        sourceBodyVersionId,
        forkedTurnCount,
      },
    };

    const inheritedMessages = materializeInheritedPrefixMessages(session.id, forkNodeId, sourceNode.id, prefixBodies);
    const inheritedPreamble = this.clonePreambleForFork(sourceNode.id, forkNodeId);
    const requestSignature = createHash("sha256")
      .update(JSON.stringify({ sourceNodeId: sourceNode.id, sourceMessageId: sourceMessage.id }))
      .digest("hex");

    return this.store.createForkNode({
      node: forkNode,
      edge,
      inheritedMessages,
      preamble: inheritedPreamble,
      idempotencyKey,
      requestSignature,
    });
  }

  /**
   * 显式手动同步 Fork 分支的只读前缀（当源节点对应轮次重新生成后由用户触发「同步最新」）。
   */
  async syncResearchNodeFork(forkNodeId: string): Promise<SyncForkResult> {
    const forkNode = this.store.getResearchNode(forkNodeId);
    if (!forkNode) throw new DeepResearchNotFoundError("Research node not found");
    if (resolveResearchNodeKind(forkNode) !== "fork" || !forkNode.forkOrigin) {
      throw new DeepResearchValidationError("该节点不是 Fork 分支节点。");
    }
    const session = this.store.getResearchSession(forkNode.sessionId);
    if (!session) throw new DeepResearchNotFoundError("Research session not found");
    if (isTrashed(session)) throw new DeepResearchValidationError("Research session is in trash");
    if (session.status !== "active") throw new DeepResearchValidationError("Research session is archived");

    const sourceNode = this.store.getResearchNode(forkNode.forkOrigin.sourceNodeId);
    if (!sourceNode || sourceNode.sessionId !== session.id) {
      throw new ResearchConflictError("源节点已删除，无法同步最新内容。", "selection_source_changed");
    }
    const sourceMessage = this.store.getResearchMessageBody(forkNode.forkOrigin.sourceMessageId);
    if (!sourceMessage || !isCompletedAnswerSource(sourceMessage) || (sourceMessage.nodeId ?? sourceMessage.sessionId) !== sourceNode.id) {
      throw new ResearchConflictError("来源回答已不可用，无法同步最新内容。", "selection_source_changed");
    }

    const { prefixBodies, forkedTurnCount } = this.collectForkPrefixBodies(sourceNode.id, sourceMessage.id);
    if (!prefixBodies.length || forkedTurnCount < 1) {
      throw new ResearchConflictError("来源分支前缀不完整，无法同步。", "selection_source_changed");
    }

    const now = new Date().toISOString();
    const sourceBodyVersionId = researchBodyVersionId(sourceMessage.id, sourceMessage.content);
    const sourceNodeLabel = this.resolveNodeLabel(sourceNode, session);
    const updatedForkOrigin: ResearchNodeForkOrigin = {
      ...forkNode.forkOrigin,
      sourceBodyVersionId,
      sourceNodeLabel,
      forkedTurnCount,
      forkedAt: now,
    };
    const updatedEdge: ResearchPermanentEdgeRecord = {
      id: researchEdgeId("fork", sourceNode.id, forkNode.id),
      kind: "fork",
      fromNodeId: sourceNode.id,
      toNodeId: forkNode.id,
      createdAt: forkNode.createdAt,
      status: "active",
      forkMetadata: {
        sourceMessageId: sourceMessage.id,
        sourceBodyVersionId,
        forkedTurnCount,
      },
    };
    const inheritedMessages = materializeInheritedPrefixMessages(session.id, forkNode.id, sourceNode.id, prefixBodies);
    const inheritedPreamble = this.clonePreambleForFork(sourceNode.id, forkNode.id);

    return this.store.syncForkNode({
      forkNodeId: forkNode.id,
      updatedForkOrigin,
      updatedEdge,
      inheritedMessages,
      preamble: inheritedPreamble,
    });
  }

  private collectForkPrefixBodies(
    sourceNodeId: string,
    targetMessageId: string,
  ): { prefixBodies: ResearchMessageBodyRecord[]; forkedTurnCount: number } {
    const allBodies = this.store.listResearchMessageBodiesByNode(sourceNodeId);
    const targetIdx = allBodies.findIndex((m) => m.id === targetMessageId);
    if (targetIdx < 0) return { prefixBodies: [], forkedTurnCount: 0 };

    const slice = allBodies.slice(0, targetIdx + 1);
    const result: ResearchMessageBodyRecord[] = [];
    let pendingUser: ResearchMessageBodyRecord | undefined;
    let turns = 0;

    for (const msg of slice) {
      if (msg.role === "user") {
        pendingUser = msg.status === "completed" && Boolean(msg.content) ? msg : undefined;
        continue;
      }
      if (
        pendingUser
        && msg.contextEligible !== false
        && msg.content
        && (msg.status === "completed" || msg.status === "stopped")
      ) {
        if (pendingUser.contextEligible !== false) result.push(pendingUser);
        result.push(msg);
        turns += 1;
      } else if (msg.id === targetMessageId && msg.status === "completed" && msg.content) {
        // E.g. saved preview explanation without a normal submitted user prompt
        result.push(msg);
        turns += 1;
      }
      pendingUser = undefined;
    }
    return { prefixBodies: result, forkedTurnCount: turns };
  }

  private clonePreambleForFork(sourceNodeId: string, forkNodeId: string): string | undefined {
    const raw = this.store.getSetting(`node_preamble:${sourceNodeId}`);
    if (!raw) return undefined;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed?.version !== 3) return undefined;
      return JSON.stringify({ ...parsed, nodeId: forkNodeId });
    } catch {
      return undefined;
    }
  }

  private requireCompletedMessageSource(parentNode: ResearchNodeRecord, messageId: string) {
    const message = this.store.getResearchMessageBody(messageId);
    if (!message || (message.nodeId ?? message.branchId ?? message.sessionId) !== parentNode.id || message.sessionId !== parentNode.sessionId) {
      throw new DeepResearchValidationError("Message source must belong to the parent node");
    }
    if (!isCompletedAnswerSource(message)) {
      throw new ResearchConflictError("Message source must be a completed answer", "answer_source_not_completed");
    }
    return message;
  }

  private requireCurrentSelectionSource(parentNode: ResearchNodeRecord, selectionId: string) {
    const selection = this.store.getResearchSelection(selectionId);
    if (!selection || selection.sessionId !== parentNode.sessionId || (selection.nodeId ?? selection.sessionId) !== parentNode.id) {
      throw new DeepResearchValidationError("Selection must belong to the parent node");
    }
    if (selection.status !== "active") throw new ResearchConflictError("Selection source is no longer current", "selection_source_changed");
    if (selection.anchor.kind === "message") {
      const message = this.requireCompletedMessageSource(parentNode, selection.anchor.messageId);
      const expectedVersion = selection.anchor.location?.bodyVersionId;
      if (expectedVersion && researchBodyVersionId(message.id, message.content) !== expectedVersion) {
        throw new ResearchConflictError("Selection source version is no longer current", "selection_source_changed");
      }
    } else {
      const snapshot = this.store.getResearchContentSnapshot(selection.anchor.contentSnapshotId);
      if (!snapshot || snapshot.sessionId !== parentNode.sessionId) throw new DeepResearchValidationError("Selection source is no longer available");
    }
    return selection;
  }

  /** 显式打开本处解释的节点，按任务串行处理重复操作。 */
  async startChildNodeFromTermPreview(previewId: string, idempotencyKey: string, mention?: ResearchTermPreviewInput, explicitSelection?: ResearchSelectionRecord): Promise<NodeGrowthAccepted> {
    const preview = this.store.getResearchTermPreview(previewId);
    if (!preview) throw new DeepResearchNotFoundError("Research term preview not found");
    if (preview.expanding?.status === "queued" || preview.expanding?.status === "running") {
      throw new DeepResearchConflictError("深度展开进行中，请等待完成后再创建子节点。", "expansion_in_progress");
    }
    const previous = this.termGrowthQueues.get(preview.id) ?? Promise.resolve();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    this.termGrowthQueues.set(preview.id, pending);
    await previous;
    try {
      return await this.growTermPreview(previewId, idempotencyKey, mention, explicitSelection);
    } finally {
      release();
      if (this.termGrowthQueues.get(preview.id) === pending) this.termGrowthQueues.delete(preview.id);
    }
  }

  private async growTermPreview(previewId: string, idempotencyKey: string, mention?: ResearchTermPreviewInput, explicitSelection?: ResearchSelectionRecord): Promise<NodeGrowthAccepted> {
    if (!idempotencyKey.trim()) throw new DeepResearchValidationError("Idempotency-Key is required");
    if (idempotencyKey.length > 200) throw new DeepResearchValidationError("Idempotency-Key must not exceed 200 characters");
    const preview = this.store.getResearchTermPreview(previewId);
    if (!preview) throw new DeepResearchNotFoundError("Research term preview not found");
    if (preview.expanding?.status === "queued" || preview.expanding?.status === "running") {
      throw new DeepResearchConflictError("深度展开进行中，请等待完成后再创建子节点。", "expansion_in_progress");
    }
    // 显式操作必须来自预览自身保存的位置。
    const growthMention = mention ?? { messageId: preview.messageId, marker: preview.marker };
    const sourceMessage = this.store.getResearchMessageBody(growthMention.messageId);
    const parentNode = sourceMessage ? this.store.getResearchNode(sourceMessage.nodeId ?? sourceMessage.sessionId) : undefined;
    const session = this.store.getResearchSession(preview.sessionId);
    if (!parentNode || !session || parentNode.sessionId !== session.id) throw new DeepResearchValidationError("Growth source must belong to the preview session");
    if (isTrashed(session)) throw new DeepResearchValidationError("Research session is in trash");
    if (session.status !== "active") throw new DeepResearchValidationError("Research session is archived");
    let selection = this.resolveGrowthMentionSelection(preview, growthMention);
    if (explicitSelection) {
      const selected = resolveExplanationSelectionSource(this.store, explicitSelection);
      if (!selected || selected.message.id !== preview.messageId || !sameExplanationPosition(selected.message, selected.marker, preview.marker)) {
        throw new DeepResearchValidationError("Selection does not match the preview source position");
      }
    } else if (mention || preview.sourceKind !== "selection") {
      const savedMarker = resolveSelectionTermMarker(this.store, selection);
      if (savedMarker) {
        if (mention && (mention.marker.category !== savedMarker.category
          || !validateTermMarkers(sourceMessage!.content, [mention.marker]).length)) {
          throw new DeepResearchValidationError("Growth mention does not match the saved source marker");
        }
        await this.options.reviewTermMarker?.(parentNode.id, { messageId: preview.messageId, marker: savedMarker });
      }
      else if (preview.sourceKind !== "selection") await this.options.reviewTermMarker?.(parentNode.id, growthMention);
    }
    const reviewedSession = this.store.getResearchSession(session.id);
    if (!reviewedSession || isTrashed(reviewedSession) || reviewedSession.status !== "active") {
      throw new DeepResearchValidationError("Research session is unavailable for concept growth");
    }
    selection = this.resolveGrowthMentionSelection(preview, growthMention);

    const existingNode = preview.conceptNodeId ? this.store.getResearchNode(preview.conceptNodeId)
      : findTermMarkerChild(this.store, parentNode.id, preview.messageId, preview.marker);
    const keyedNode = this.store.findResearchNodeByCreationKey(session.id, idempotencyKey);
    if (keyedNode && keyedNode.id !== existingNode?.id) {
      throw new DeepResearchConflictError("Idempotency-Key was already used for a different research child source", "idempotency_key_conflict");
    }
    if (existingNode) {
      const existingTask = this.store.listResearchTasksByNode(existingNode.id).find((task) =>
        this.store.getResearchMessage(task.outputMessageId)?.termPreviewId === preview.id);
      const inputMessage = existingTask ? this.store.getResearchMessage(existingTask.inputMessageId) : undefined;
      const outputMessage = existingTask ? this.store.getResearchMessage(existingTask.outputMessageId) : undefined;
      if (existingTask && inputMessage && outputMessage) {
        await this.store.bindResearchTermPreviewConcept(preview.id, existingNode.id, selection);
        if (existingTask.status === "completed") await this.options.onTermPreviewChildReady?.(existingTask).catch(() => undefined);
        return { node: existingNode, session, selection, inputMessage, outputMessage, task: existingTask };
      }
    }

    const now = new Date().toISOString();
    const parentPreferences = this.store.getResearchNode(parentNode.id)?.composerPreferences;
    const node: ResearchNodeRecord = existingNode ?? {
      id: randomUUID(),
      sessionId: selection.sessionId,
      parentNodeId: parentNode.id,
      nodeKind: "focus",
      originSelectionId: selection.id,
      displayName: preview.marker.canonicalName ?? preview.marker.text,
      termConcept: { name: preview.marker.canonicalName ?? preview.marker.text, category: preview.marker.category,
        markerKind: preview.marker.markerKind ?? "concept" },
      status: "active",
      composerPreferences: normalizeComposerPreferences({
        ...DEFAULT_COMPOSER_PREFERENCES,
        thinking: parentPreferences?.thinking,
        modelSelection: parentPreferences?.modelSelection,
      }),
      createdAt: now,
      updatedAt: now,
    };
    const { inputMessage, outputMessage, task } = savedPreviewTurn(node, selection, preview, idempotencyKey, now);
    const accepted = await this.store.createResearchChildNode(parentNode, node, selection, inputMessage, outputMessage, task, preview.id);
    if (accepted.task.status === "completed") await this.options.onTermPreviewChildReady?.(accepted.task).catch(() => undefined);
    return accepted;
  }

  /**
   * 把用户实际点击的提及解析为子节点来源选区（ADR-0029）。
   * 同一锚点的选区复用既有记录；没有则构建新记录（由子节点创建事务一并落库）。
   */
  private resolveGrowthMentionSelection(preview: ResearchTermPreviewRecord, mention: ResearchTermPreviewInput): ResearchSelectionRecord {
    if (preview.sourceKind === "selection") {
      const source = resolveTermPreviewSource(this.store, preview);
      if (!source || mention.messageId !== preview.messageId
        || !sameExplanationPosition(source.message, mention.marker, preview.marker)) {
        throw new DeepResearchValidationError("Selection no longer matches the explanation source position");
      }
      return source.selection;
    }
    const message = this.store.getResearchMessageBody(mention.messageId);
    const node = message ? this.store.getResearchNode(message.nodeId ?? message.sessionId) : undefined;
    const session = this.store.getResearchSession(preview.sessionId);
    if (!node || !session || node.sessionId !== session.id) throw new DeepResearchValidationError("Growth source must belong to the preview session");
    // 点击后可以等待预览完成再生长，此时正文可能仍在流式追加；失败消息不提供生长入口。
    if (!message || message.sessionId !== session.id || message.role !== "assistant" || message.status === "failed") {
      throw new DeepResearchValidationError("Growth mention must reference an available assistant message in the same session");
    }
    const marker = validateTermMarkers(message.content, [mention.marker])[0];
    if (!marker) throw new DeepResearchValidationError("Growth mention no longer matches the message");
    // 提及必须是该消息上真实存在的弱标记，不能把任意正文位置伪装成生长来源。
    const available = validateTermMarkers(
      message.content,
      this.store.getResearchTermMarkerTaskByMessage(message.id)?.markers ?? [],
    );
    const persistedMarker = available.find((candidate) =>
      candidate.text === marker.text
      && candidate.category === marker.category
      && candidate.blockOrdinal === marker.blockOrdinal
      && candidate.startOffset === marker.startOffset
      && candidate.endOffset === marker.endOffset);
    if (!persistedMarker) throw new DeepResearchValidationError("Growth mention is not a term marker of the message");
    const previewSource = resolveTermPreviewSource(this.store, preview);
    if (!previewSource || preview.nodeId !== node.id || preview.messageId !== message.id
      || previewSource.marker.blockOrdinal !== marker.blockOrdinal
      || previewSource.marker.startOffset !== marker.startOffset || previewSource.marker.endOffset !== marker.endOffset
      || previewSource.marker.text !== marker.text || previewSource.marker.location?.bodyVersionId !== marker.location?.bodyVersionId) {
      throw new DeepResearchValidationError("Growth mention does not match the preview source position");
    }
    const entityId = preview.entityId ?? preview.marker.entityId;
    const entity = entityId ? this.store.getResearchTermEntity(entityId) : undefined;
    const mentionEntity = persistedMarker.entityId ? this.store.getResearchTermEntity(persistedMarker.entityId) : undefined;
    if (!entity || entity.sessionId !== session.id || mentionEntity?.id !== entity.id) {
      throw new DeepResearchValidationError("Growth mention does not match the saved source identity");
    }
    return previewSource.selection;
  }

  getNodeView(id: string): ResearchNodeView {
    const node = this.store.getResearchNode(id);
    if (!node) throw new DeepResearchNotFoundError("Research node not found");
    const session = this.store.getResearchSession(node.sessionId);
    if (!session) throw new Error("Research node references a missing session");
    const messages = this.store.listResearchMessagesByNode(id);
    const tasks = this.store.listResearchTasksByNode(id);
    const childNodes = this.store.listChildNodes(id);
    const runIds = tasks.flatMap((task) => task.groundingScope?.runId ? [task.groundingScope.runId] : []);
    const citations = messages.length ? this.store.listResearchCitationsForMessages(messages.map((message) => message.id)) : [];
    const groundingSources = citedGroundingSources(
      runIds.flatMap((runId) => this.store.listResearchGroundingSources(runId)),
      citations,
    );
    const forkSourceStatus = this.computeForkSourceStatus(node);
    return {
      node,
      ...(forkSourceStatus ? { forkSourceStatus } : {}),
      session,
      messages,
      tasks,
      childNodes,
      ...(groundingSources.length ? { groundingSources } : {}),
      ...(messages.length ? { citations } : {}),
      attachments: this.store.listResearchAttachments(node.sessionId),
      importTasks: this.store.listResearchImportTasks(node.sessionId),
    };
  }

  private computeForkSourceStatus(node: ResearchNodeRecord): ResearchNodeView["forkSourceStatus"] {
    if (resolveResearchNodeKind(node) !== "fork" || !node.forkOrigin) return undefined;
    const sourceNode = this.store.getResearchNode(node.forkOrigin.sourceNodeId);
    if (!sourceNode || sourceNode.sessionId !== node.sessionId) return "deleted";
    const sourceMsg = this.store.getResearchMessageBody(node.forkOrigin.sourceMessageId);
    if (!sourceMsg || !isCompletedAnswerSource(sourceMsg) || (sourceMsg.nodeId ?? sourceMsg.sessionId) !== sourceNode.id) {
      return "deleted";
    }
    const currentVersion = researchBodyVersionId(sourceMsg.id, sourceMsg.content);
    return currentVersion === node.forkOrigin.sourceBodyVersionId ? "current" : "updated";
  }

  private resolveNodeLabel(node: ResearchNodeRecord, session: ResearchSessionRecord): string {
    if (node.displayName?.trim()) return node.displayName.trim();
    if (!node.parentNodeId) return session.title;
    const selection = node.originSelectionId ? this.store.getResearchSelection(node.originSelectionId) : undefined;
    const originText = selection ? excerptText(selection.text, TREE_LABEL_CHARACTERS) : undefined;
    if (originText) return originText;
    const firstOwnUser = this.store.listResearchMessageBodiesByNode(node.id)
      .find((message) => message.role === "user" && !message.termPreviewId && !message.isInheritedPrefix && message.content.trim());
    if (firstOwnUser) return excerptText(firstOwnUser.content, TREE_LABEL_CHARACTERS);
    if (node.forkOrigin) {
      return "未命名分支";
    }
    return "子节点";
  }

  listChildNodes(parentNodeId: string): ResearchNodeRecord[] {
    const parentNode = this.store.getResearchNode(parentNodeId);
    if (!parentNode) throw new DeepResearchNotFoundError("Research node not found");
    const session = this.store.getResearchSession(parentNode.sessionId);
    if (!session || isTrashed(session)) throw new DeepResearchNotFoundError("Research node not found");
    return this.store.listChildNodes(parentNodeId);
  }

  /**
   * 会话节点树（H2 全屏树导航 + T1 正交 Fork）：一次性返回整个会话的全部节点与确定性标签。
   * 返回扁平数组，客户端按 parentNodeId 与 nodeKind 自行构建树；label 跳过 Fork 只读继承前缀。
   */
  getNodeTree(sessionId: string): ResearchSessionNodeTreeItem[] {
    const session = this.store.getResearchSession(sessionId);
    if (!session || session.trashedAt) throw new DeepResearchNotFoundError("Research session not found");
    return this.store.listResearchNodes(sessionId).map((node) => {
      if (!node.parentNodeId) return { node, label: node.displayName?.trim() || session.title };
      const selection = node.originSelectionId ? this.store.getResearchSelection(node.originSelectionId) : undefined;
      const originText = selection ? excerptText(selection.text, TREE_LABEL_CHARACTERS) : undefined;
      const firstOwnUser = this.store.listResearchMessageBodiesByNode(node.id)
        .find((message) => message.role === "user" && !message.termPreviewId && !message.isInheritedPrefix && message.content.trim());
      const firstMessage = firstOwnUser ? excerptText(firstOwnUser.content, TREE_LABEL_CHARACTERS) : undefined;
      return {
        node,
        label: this.resolveNodeLabel(node, session),
        ...(originText ? { originText } : {}),
        ...(firstMessage ? { firstMessage } : {}),
      };
    });
  }

  /**
   * 图投影（D1）：以 focusNodeId 为中心的关系视图。
   * 缺省焦点为会话根节点（sessionId === 根节点 id）。
   */
  getGraphProjection(sessionId: string, focusNodeId?: string, maxDepth?: number): ResearchGraphProjection {
    const session = this.store.getResearchSession(sessionId);
    if (!session || session.trashedAt) throw new DeepResearchNotFoundError("Research session not found");
    const nodes = this.store.listResearchNodes(sessionId);
    const nodeIds = new Set(nodes.map((node) => node.id));
    const allEdges = this.store.listAllResearchEdges();
    const sessionEdges = allEdges.filter((edge) => isResearchPermanentEdge(edge) && nodeIds.has(edge.fromNodeId) && nodeIds.has(edge.toNodeId));
    const focus = focusNodeId ?? sessionId;
    return buildGraphProjection(nodes, sessionEdges, focus, {
      ...(maxDepth === undefined ? {} : { maxDepth }),
      nodeLabel: (node) => this.resolveNodeLabel(node, session),
    });
  }

  getGraphObservation(input: ResearchGraphObservationInput = {}): ResearchGraphObservation {
    return this.getReadonlyGraphObservation(input);
  }

  /**
   * P6 + T1/T2 production projection: admits non-fusion nodes, parent-child and fork edges.
   */
  getReadonlyGraphObservation(input: ResearchGraphObservationInput = {}): ResearchGraphObservation {
    const sessions = this.store.listResearchSessions();
    const nodes = sessions
      .flatMap((session) => this.store.listResearchNodes(session.id))
      .filter((node) => !node.isFusionNode);
    const nodeIds = new Set(nodes.map((node) => node.id));
    if (input.focusNodeId && !nodeIds.has(input.focusNodeId)) {
      throw new DeepResearchNotFoundError("Research node is not available in the read-only map");
    }
    const edges = this.store.listAllResearchEdges().filter((edge) =>
      (edge.kind === "parent-child" || edge.kind === "fork")
      && nodeIds.has(edge.fromNodeId)
      && nodeIds.has(edge.toNodeId));
    return buildResearchGraphObservation(
      nodes,
      edges,
      sessions,
      this.store.listProjects(),
      {
        ...(input.focusNodeId ? { focusNodeId: input.focusNodeId } : {}),
        ...(input.projectIds ? { projectIds: input.projectIds } : {}),
        ...(input.includeUncategorized ? { includeUncategorized: true as const } : {}),
        ...(input.lifecycles ? { lifecycles: input.lifecycles } : {}),
        ...(input.createdFrom ? { createdFrom: input.createdFrom } : {}),
        ...(input.createdBefore ? { createdBefore: input.createdBefore } : {}),
        relationshipKinds: ["parent-child", "fork"],
      },
      {
        nodeLabel: (node, session) => this.resolveNodeLabel(node, session),
      },
    );
  }
}

function materializeInheritedPrefixMessages(
  sessionId: string,
  forkNodeId: string,
  sourceNodeId: string,
  prefixBodies: readonly ResearchMessageBodyRecord[],
): ResearchMessageRecord[] {
  return prefixBodies.map((body) => ({
    id: randomUUID(),
    sessionId,
    nodeId: forkNodeId,
    role: body.role,
    content: body.content,
    isInheritedPrefix: true as const,
    inheritedFrom: body.inheritedFrom ?? { nodeId: sourceNodeId, messageId: body.id },
    ...(body.submittedAt ? { submittedAt: body.submittedAt } : body.role === "user" ? { submittedAt: body.createdAt } : {}),
    ...(body.submittedTimeZone ? { submittedTimeZone: body.submittedTimeZone } : {}),
    ...(body.citations ? { citations: structuredClone(body.citations), mainQuestion: body.mainQuestion ?? "" } : {}),
    ...(body.materialReferences?.length ? { materialReferences: structuredClone(body.materialReferences) } : {}),
    ...(body.materialReference ? { materialReference: structuredClone(body.materialReference) } : {}),
    ...(body.contextEligible !== undefined ? { contextEligible: body.contextEligible } : {}),
    ...(body.termPreviewId ? { termPreviewId: body.termPreviewId } : {}),
    status: body.status,
    createdAt: body.createdAt,
    updatedAt: body.updatedAt,
  }));
}

function defaultFirstTurnContent(selection: ResearchSelectionRecord): string {
  const text = selection.text.trim();
  const excerpt = text.length > SELECTION_EXCERPT_CHARACTERS ? `${text.slice(0, SELECTION_EXCERPT_CHARACTERS)}…` : text;
  return `${NODE_GROWTH_FIRST_TURN_PREFIX}“${excerpt}”`;
}

function excerptText(text: string, maxCharacters: number): string {
  const trimmed = text.trim().replace(/\s+/g, " ");
  return trimmed.length > maxCharacters ? `${trimmed.slice(0, maxCharacters)}…` : trimmed;
}

export class DeepResearchNotFoundError extends Error {}
export class DeepResearchValidationError extends Error {}
/** 研究生长冲突：会话生命周期拒绝、幂等键已绑定其他来源或深度展开进行中。 */
export class DeepResearchConflictError extends Error {
  constructor(
    message: string,
    readonly code: "session_in_trash" | "idempotency_key_conflict" | "expansion_in_progress" = "session_in_trash",
  ) {
    super(message);
  }
}

function savedPreviewTurn(node: ResearchNodeRecord, selection: ResearchSelectionRecord, preview: ResearchTermPreviewRecord, idempotencyKey: string, now: string) {
  const inputMessage: ResearchMessageRecord = {
    id: randomUUID(), sessionId: node.sessionId, nodeId: node.id, role: "user",
    content: defaultFirstTurnContent(selection), status: "completed", contextEligible: false, termPreviewId: preview.id, createdAt: now, updatedAt: now,
  };
  const outputMessage: ResearchMessageRecord = {
    id: randomUUID(), sessionId: node.sessionId, nodeId: node.id, role: "assistant",
    content: preview.content, status: "completed", termPreviewId: preview.id, createdAt: now, updatedAt: now,
  };
  if (preview.webSearch?.bodyVersionId === researchBodyVersionId(preview.id, preview.content)) {
    outputMessage.webSearch = { ...preview.webSearch, bodyVersionId: researchBodyVersionId(outputMessage.id, outputMessage.content) };
  }
  const task: ResearchTaskRecord = {
    id: preview.id, sessionId: node.sessionId, nodeId: node.id, inputMessageId: inputMessage.id, outputMessageId: outputMessage.id,
    idempotencyKey, status: "completed", retryable: false, provider: preview.provider, model: preview.model,
    promptVersion: preview.promptVersion, webSearchMode: preview.executionIntent?.webSearch.mode ?? "off",
    completionMetadata: preview.completionMetadata,
    groundingScope: { status: "not_requested", sourceCount: 0, citationCount: 0 },
    createdAt: now, updatedAt: now, startedAt: now, completedAt: now,
  };
  return { inputMessage, outputMessage, task };
}
