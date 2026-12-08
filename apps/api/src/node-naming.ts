import type { ResearchMessageBodyRecord, ResearchNodeRecord } from "@clew/capture-contracts";
import type { AssembledModelContext, ModelGateway, ResearchParentChainContext } from "@clew/model-gateway";
import { estimateContextTokens } from "./context-assembly.js";
import { extractNodeGrowthSelectionText } from "./deep-research.js";
import { ParentChainContextService } from "./parent-chain-context.js";
import { assemblePurposeContext } from "./model-context.js";

export const NODE_DISPLAY_NAME_MAX_CHARACTERS = 20;
export const DEFAULT_NEW_NODE_DISPLAY_NAME = "新节点";

const NODE_NAMING_CONTENT_MAX_CHARACTERS = 2_400;
const NODE_NAMING_PAYLOAD_TOKEN_BUDGET = 3_950;

function isCustomNodeDisplayName(displayName: string | undefined): boolean {
  const trimmed = displayName?.trim();
  return Boolean(trimmed && trimmed !== DEFAULT_NEW_NODE_DISPLAY_NAME);
}

function boundedNodeNamingMaterial(rawContent: string, parentChain: ResearchParentChainContext): string {
  let content = rawContent.slice(0, NODE_NAMING_CONTENT_MAX_CHARACTERS);
  let ancestors = parentChain.ancestors;
  const serialize = () => JSON.stringify({
    content,
    parentChainContext: ancestors.length > 0 ? { ...parentChain, ancestors } : undefined,
  });
  let serialized = serialize();
  if (estimateContextTokens(serialized) <= NODE_NAMING_PAYLOAD_TOKEN_BUDGET) {
    return serialized;
  }
  if (content.length > 1_200) {
    content = content.slice(0, 1_200);
    serialized = serialize();
    if (estimateContextTokens(serialized) <= NODE_NAMING_PAYLOAD_TOKEN_BUDGET) {
      return serialized;
    }
  }
  while (ancestors.length > 1 && estimateContextTokens(serialized) > NODE_NAMING_PAYLOAD_TOKEN_BUDGET) {
    // Drop the oldest ancestors first while preserving the immediate parent near the end.
    ancestors = ancestors.slice(1);
    serialized = serialize();
  }
  if (estimateContextTokens(serialized) > NODE_NAMING_PAYLOAD_TOKEN_BUDGET) {
    ancestors = [];
    serialized = serialize();
  }
  return serialized;
}

export interface NodeNamingStore {
  getResearchNode(id: string): ResearchNodeRecord | undefined;
  listResearchMessageBodiesByNode(nodeId: string): ResearchMessageBodyRecord[];
  updateResearchNodeDisplayName(nodeId: string, displayName: string): Promise<ResearchNodeRecord | undefined>;
  getSetting?(key: string): string | undefined;
  saveSetting?(key: string, value: string): Promise<void>;
}

/** 从已有用户内容生成稳定短名，模型不可用时也能保证导航可读。 */
export function deterministicNodeDisplayName(messages: readonly Pick<ResearchMessageBodyRecord, "role" | "content" | "isInheritedPrefix">[]): string {
  const own = messages.filter((message) => !message.isInheritedPrefix);
  const source = own.find((message) => message.role === "user" && message.content.trim())
    ?? own.find((message) => message.role === "assistant" && message.content.trim());
  let normalized = source?.content
    .replace(/^\s{0,3}(?:#+|[-*>])\s*/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return "研究节点";
  // 节点生长首轮用户消息是包装提示（深入研究这段内容：“选区摘录”）：
  // 还原引用的选区正文再截断，避免包装前缀吃掉命名预算、导航出现无意义短名。
  normalized = extractNodeGrowthSelectionText(normalized) ?? normalized;
  return normalized.slice(0, NODE_DISPLAY_NAME_MAX_CHARACTERS);
}

export function validateNodeDisplayName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.replace(/\s+/g, " ").trim();
  if (!normalized || normalized.length > NODE_DISPLAY_NAME_MAX_CHARACTERS) return undefined;
  return normalized;
}

export interface NodeNamingGateway {
  generateNodeDisplayName(
    input: { content: string; parentChainContext?: ResearchParentChainContext },
    options?: { model?: string; thinking?: boolean; maxTokens?: number; timeoutMs?: number; context?: { purpose?: string; promptVersion?: string } },
  ): Promise<string>;
  generateNodeDisplayNameFromContext?(
    assembly: AssembledModelContext,
    options?: { model?: string; thinking?: boolean; maxTokens?: number; timeoutMs?: number; context?: { purpose?: string; promptVersion?: string } },
  ): Promise<string>;
  runDiagnosticPrompt?: ModelGateway["runDiagnosticPrompt"];
}

export class NodeNamingService {
  private readonly running = new Set<string>();
  private closed = false;
  isIdle(): boolean { return this.running.size === 0; }
  async shutdown(): Promise<void> { this.closed = true; await import("./drain.js").then(({ waitForIdle }) => waitForIdle(() => this.running.size > 0)); }

  constructor(
    private readonly store: NodeNamingStore,
    private readonly gatewayResolver: () => Promise<NodeNamingGateway | undefined>,
    private readonly parentChainContext: ParentChainContextService,
  ) {}

  async nameNode(nodeId: string): Promise<ResearchNodeRecord | undefined> {
    if (this.closed) return undefined;
    if (this.running.has(nodeId)) return this.store.getResearchNode(nodeId);
    const node = this.store.getResearchNode(nodeId);
    if (!node || isCustomNodeDisplayName(node.displayName)) return node;
    this.running.add(nodeId);
    try {
      const messages = this.store.listResearchMessageBodiesByNode(nodeId).filter((message) => !message.isInheritedPrefix);
      if (!messages.length) return node;
      const fallback = deterministicNodeDisplayName(messages);
      let displayName = fallback;
      try {
        const gateway = await this.gatewayResolver();
        if (gateway) {
          const parentChain = this.parentChainContext.buildParentChainContext(nodeId);
          const rawContent = messages.map((message) => `${message.role}: ${message.content}`).join("\n");
          const assembly = assemblePurposeContext({
            purpose: "node_naming",
            workflowRunId: nodeId,
            materials: [{ id: `node:${nodeId}`, content: boundedNodeNamingMaterial(rawContent, parentChain) }],
          });
          const options = { thinking: false, maxTokens: 128, timeoutMs: 30_000, context: { purpose: "node_naming", promptVersion: "node-naming-v1" } };
          const generated = gateway.generateNodeDisplayNameFromContext
            ? await gateway.generateNodeDisplayNameFromContext(assembly, options)
            : await gateway.generateNodeDisplayName(JSON.parse(assembly.adopted[0].candidate.content), options);
          displayName = validateNodeDisplayName(generated) ?? fallback;
        }
      } catch {
        // 命名失败不影响节点主流程，保留确定性回退。
      }
      return this.store.updateResearchNodeDisplayName(nodeId, displayName);
    } finally {
      this.running.delete(nodeId);
    }
  }

  /**
   * Name a child node once from its first actual user question (non-blocking, survives restarts).
   * Follow-up questions never re-run naming; failures fall back cleanly to existing or deterministic title.
   */
  async nameChildNodeFromFirstQuestion(nodeId: string, question: string): Promise<ResearchNodeRecord | undefined> {
    if (this.closed) return undefined;
    const trimmedQuestion = question.trim();
    if (!trimmedQuestion) return undefined;
    const node = this.store.getResearchNode(nodeId);
    if (!node || !node.parentNodeId) return node;
    const settingKey = `node_title_named:${nodeId}`;
    if (this.store.getSetting?.(settingKey)) return node;
    if (this.running.has(nodeId)) return node;
    this.running.add(nodeId);
    try {
      let generatedTitle: string | undefined;
      try {
        const gateway = await this.gatewayResolver();
        if (gateway?.runDiagnosticPrompt) {
          const boundedQuestion = trimmedQuestion.slice(0, NODE_NAMING_CONTENT_MAX_CHARACTERS);
          const result = await gateway.runDiagnosticPrompt(
            {
              system: "根据用户在该子节点的第一个问题，生成一个简洁准确、不超过 48 字的标题。只输出标题文本，不要加引号、前缀或解释。",
              user: JSON.stringify({ question: boundedQuestion }),
            },
            {
              thinking: false,
              maxTokens: 96,
              timeoutMs: 20_000,
              context: {
                workflowRunId: nodeId,
                workflowStepId: "node_title",
                purpose: "node_naming",
                promptVersion: "node-title-v2",
              },
            },
          );
          const cleaned = result.content
            .replace(/\s+/g, " ")
            .replace(/^[「“"'《]+|[」”"'》]+$/g, "")
            .trim()
            .slice(0, 60);
          if (cleaned) generatedTitle = cleaned;
        }
      } catch {
        // Auxiliary naming failure must never block or fail the main chat flow.
      }
      const latestNode = this.store.getResearchNode(nodeId);
      if (!latestNode) return undefined;
      const existingCustomName = isCustomNodeDisplayName(latestNode.displayName) ? latestNode.displayName!.trim() : undefined;
      const finalTitle = existingCustomName
        ?? generatedTitle
        ?? trimmedQuestion.replace(/\s+/g, " ").slice(0, NODE_DISPLAY_NAME_MAX_CHARACTERS);
      await this.store.saveSetting?.(settingKey, finalTitle);
      if (finalTitle && finalTitle !== latestNode.displayName) {
        return this.store.updateResearchNodeDisplayName(nodeId, finalTitle);
      }
      return latestNode;
    } finally {
      this.running.delete(nodeId);
    }
  }
}

export function isModelGateway(value: unknown): value is ModelGateway {
  return typeof value === "object" && value !== null && typeof (value as { generateNodeDisplayNameFromContext?: unknown }).generateNodeDisplayNameFromContext === "function";
}
