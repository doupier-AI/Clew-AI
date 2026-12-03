import { hashBodyContent, type ResearchExecutionIntent } from "./index.js";

/** A saved knowledge summary copied into a conversation by the user's explicit action. */
export const KNOWLEDGE_ORIGIN_TASK_VERSION = "knowledge-origin-v1";

export interface KnowledgeSource {
  sessionId: string;
  nodeId: string;
  assistantMessageId: string;
  assistantVersion: string;
  assistantUpdatedAt: string;
  userMessageId: string;
  userVersion: string;
  userUpdatedAt: string;
}
export type MemoryModel = Omit<ResearchExecutionIntent["model"], "purpose"> & { purpose: "auxiliary" };
export interface MemoryRecognitionTask {
  id: string;
  source: KnowledgeSource;
  model?: MemoryModel;
  promptVersion: string;
  status: "queued" | "running" | "completed" | "failed" | "invalidated";
  error?: "model_unavailable" | "model_failed" | "invalid_output";
  createdAt: string;
  updatedAt: string;
  elapsedMs?: number;
}
export interface KnowledgeSnapshot {
  id: string;
  title: string;
  summary: string;
  version: string;
  /** 消息起点标识（仅在通知响应中附带，供前端「文字化点」定位来源句）。 */
  sourceMessageIds?: {
    userMessageId: string;
    assistantMessageId: string;
  };
}
export interface KnowledgeUnit extends KnowledgeSnapshot {
  taskId: string;
  source: KnowledgeSource;
  model?: MemoryModel;
  promptVersion: string;
  status: "active" | "forgotten";
  createdAt: string;
}
export interface KnowledgeDetail {
  knowledge: KnowledgeUnit;
  sourceStatus: "available" | "edited" | "trashed" | "deleted";
}
export interface NodeMemoryView {
  tasks: MemoryRecognitionTask[];
  origin?: KnowledgeSnapshot;
}

/** Derived browsing state. Grouping and coordinates never imply knowledge mastery or chat relationships. */
export const KNOWLEDGE_CLOUD_OVERVIEW_DIRECTION: [number, number, number] = [0.35, 0.2, 1];
export interface KnowledgeCloudGroup {
  id: string;
  title: string;
  knowledgeIds: string[];
  center: [number, number, number];
  radius: number;
}
export interface KnowledgeCloudNode {
  knowledgeId: string;
  groupId: string;
  position: [number, number, number];
}
/** Model-selected semantic proximity for visualization only; not a research or causal relationship. */
export interface KnowledgeCloudLink {
  sourceId: string;
  targetId: string;
  strength: "strong" | "related";
}
export interface KnowledgeCloudView {
  status: "empty" | "updating" | "ready" | "failed";
  groups: KnowledgeCloudGroup[];
  nodes: KnowledgeCloudNode[];
  links: KnowledgeCloudLink[];
  updatedAt?: string;
  error?: "model_unavailable" | "model_failed" | "invalid_output";
}

/** Identity for read-only knowledge rendering outside a conversation. */
export function knowledgeContentId(id: string): string { return `knowledge:${id}`; }
export function knowledgeBodyVersion(unit: KnowledgeSnapshot): string {
  return `knowledge-body:${unit.id}:${unit.version}:${hashBodyContent(unit.summary)}`;
}
