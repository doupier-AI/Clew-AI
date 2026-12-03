import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { researchBodyVersionId, type KnowledgeUnit, type KnowledgeSource, type KnowledgeDetail, type MemoryRecognitionTask, type KnowledgeSnapshot } from "@clew/capture-contracts";
import type { ResearchStore } from "./store.js";

export const MEMORY_SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_tasks (id TEXT PRIMARY KEY, source_key TEXT NOT NULL UNIQUE, node_id TEXT NOT NULL, status TEXT NOT NULL, record_json TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS memory_tasks_node_idx ON memory_tasks(node_id);
CREATE TABLE IF NOT EXISTS memory_knowledge (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, node_id TEXT NOT NULL, status TEXT NOT NULL, notified INTEGER NOT NULL DEFAULT 0, record_json TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS memory_knowledge_node ON memory_knowledge(node_id, notified);
CREATE TABLE IF NOT EXISTS memory_origins (session_id TEXT PRIMARY KEY REFERENCES research_sessions(id) ON DELETE CASCADE, knowledge_id TEXT NOT NULL, request_key TEXT NOT NULL UNIQUE);
`;

/** Shares the owning SQLite transaction; stores identities, never source-text copies. */
export class MemoryRepository {
  constructor(private readonly db: DatabaseSync, private readonly sourceStore: ResearchStore) {}
  private records<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params).map(row => JSON.parse(String(row.record_json)) as T);
  }
  private atomic<T>(action: () => T): T {
    this.db.exec("SAVEPOINT learning_memory");
    try { const result = action(); this.db.exec("RELEASE learning_memory"); return result; }
    catch (error) { this.db.exec("ROLLBACK TO learning_memory; RELEASE learning_memory"); throw error; }
  }
  tasks(nodeId?: string): MemoryRecognitionTask[] {
    return this.records(nodeId ? "SELECT record_json FROM memory_tasks WHERE node_id = ? ORDER BY rowid" : "SELECT record_json FROM memory_tasks ORDER BY rowid", ...(nodeId ? [nodeId] : []));
  }
  task(id: string): MemoryRecognitionTask | undefined { return this.records<MemoryRecognitionTask>("SELECT record_json FROM memory_tasks WHERE id = ?", id)[0]; }
  enqueue(task: MemoryRecognitionTask): MemoryRecognitionTask {
    const key = JSON.stringify(task.source);
    this.db.prepare("INSERT OR IGNORE INTO memory_tasks VALUES (?, ?, ?, ?, ?)").run(task.id, key, task.source.nodeId, task.status, JSON.stringify(task));
    return this.records<MemoryRecognitionTask>("SELECT record_json FROM memory_tasks WHERE source_key = ?", key)[0]!;
  }
  saveTask(task: MemoryRecognitionTask): void {
    this.db.prepare("UPDATE memory_tasks SET status = ?, record_json = ? WHERE id = ?").run(task.status, JSON.stringify(task), task.id);
  }
  recover(): void {
    for (const task of this.tasks().filter(item => item.status === "running")) this.saveTask({ ...task, status: "queued" });
  }
  claim(id: string): MemoryRecognitionTask | undefined {
    return this.atomic(() => {
      const task = this.task(id);
      if (task?.status !== "queued") return undefined;
      const running = { ...task, status: "running" as const, updatedAt: new Date().toISOString() };
      this.saveTask(running); return running;
    });
  }
  sourceStatus(source: KnowledgeSource): KnowledgeDetail["sourceStatus"] {
    const session = this.sourceStore.getResearchSession(source.sessionId);
    if (!session) return "deleted";
    if (session.trashedAt) return "trashed";
    const assistant = this.sourceStore.getResearchMessage(source.assistantMessageId);
    const user = this.sourceStore.getResearchMessage(source.userMessageId);
    if (!assistant || !user || !this.sourceStore.getResearchNode(source.nodeId)) return "deleted";
    if (assistant.sessionId !== source.sessionId || user.sessionId !== source.sessionId
      || (assistant.nodeId ?? assistant.sessionId) !== source.nodeId || (user.nodeId ?? user.sessionId) !== source.nodeId
      || assistant.role !== "assistant" || user.role !== "user"
      || assistant.updatedAt !== source.assistantUpdatedAt || user.updatedAt !== source.userUpdatedAt
      || researchBodyVersionId(assistant.id, assistant.content) !== source.assistantVersion
      || researchBodyVersionId(user.id, user.content) !== source.userVersion) return "edited";
    return "available";
  }
  finish(id: string, units: Array<{ title: string; summary: string }>, elapsedMs: number): void {
    this.atomic(() => {
      const task = this.task(id);
      if (task?.status !== "running") return;
      const now = new Date().toISOString();
      if (this.sourceStatus(task.source) !== "available") {
        this.saveTask({ ...task, status: "invalidated", updatedAt: now, elapsedMs }); return;
      }
      for (const unit of units) {
        const knowledge: KnowledgeUnit = { ...unit, id: randomUUID(), version: now, taskId: id, source: task.source,
          model: task.model, promptVersion: task.promptVersion, status: "active", createdAt: now };
        this.db.prepare("INSERT INTO memory_knowledge (id, task_id, node_id, status, record_json) VALUES (?, ?, ?, ?, ?)")
          .run(knowledge.id, id, task.source.nodeId, "active", JSON.stringify(knowledge));
      }
      this.saveTask({ ...task, status: "completed", updatedAt: now, elapsedMs });
    });
  }
  list(): KnowledgeUnit[] { return this.records("SELECT record_json FROM memory_knowledge WHERE status = 'active' ORDER BY rowid DESC"); }
  get(id: string): KnowledgeUnit | undefined { return this.records<KnowledgeUnit>("SELECT record_json FROM memory_knowledge WHERE id = ?", id)[0]; }
  forget(id: string): void {
    const unit = this.get(id);
    if (unit) this.db.prepare("UPDATE memory_knowledge SET status = 'forgotten', notified = 1, record_json = ? WHERE id = ?")
      .run(JSON.stringify({ ...unit, status: "forgotten" }), id);
  }
  notifications(nodeId: string, discard: boolean, openedAt?: string): KnowledgeSnapshot[] {
    return this.atomic(() => {
      const units = this.records<KnowledgeUnit>("SELECT record_json FROM memory_knowledge WHERE node_id = ? AND notified = 0 AND status = 'active' ORDER BY rowid", nodeId);
      this.db.prepare("UPDATE memory_knowledge SET notified = 1 WHERE node_id = ? AND notified = 0").run(nodeId);
      return units
        .filter(unit => !discard || Boolean(openedAt && unit.createdAt > openedAt))
        .map(unit => ({
          ...snapshot(unit),
          sourceMessageIds: {
            userMessageId: unit.source.userMessageId,
            assistantMessageId: unit.source.assistantMessageId,
          },
        }));
    });
  }
  origin(sessionId: string): KnowledgeUnit | undefined {
    const row = this.db.prepare("SELECT knowledge_id FROM memory_origins WHERE session_id = ?").get(sessionId);
    const unit = row ? this.get(String(row.knowledge_id)) : undefined;
    return unit?.status === "active" ? unit : undefined;
  }
  conversationByRequest(requestKey: string): { sessionId: string; knowledgeId: string } | undefined {
    const row = this.db.prepare("SELECT session_id, knowledge_id FROM memory_origins WHERE request_key = ?").get(requestKey);
    return row ? { sessionId: String(row.session_id), knowledgeId: String(row.knowledge_id) } : undefined;
  }
}
export function snapshot(unit: KnowledgeUnit): KnowledgeSnapshot {
  return { id: unit.id, title: unit.title, summary: unit.summary, version: unit.version };
}
