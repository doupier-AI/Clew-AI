import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { MemoryStore } from "../apps/api/dist/store.js";
import { ResearchSessionService } from "../apps/api/dist/research.js";
import { isRetiredDeepResearchTask } from "@clew/capture-contracts";

test("restored baseline retires saved research tasks and rejects attempts to restart them", async (t) => {
  const store = new MemoryStore();
  await store.init();
  t.after(() => store.close());
  let calls = 0;
  const service = new ResearchSessionService(store, {
    autoRunTasks: false,
    provider: { provider: "fixture", model: "fixture", async *generate() { throw new Error("legacy generation"); }, async *streamDirectChat() { calls += 1; yield "chat"; } },
  });

  for (const prefix of ["material-research", "deep-research", "web-deep-research", "next-research"]) {
    const session = await service.createSession(prefix, randomUUID());
    const now = new Date().toISOString();
    const inputId = randomUUID();
    const outputId = randomUUID();
    const accepted = await store.createResearchTurn(session,
      { id: inputId, sessionId: session.id, role: "user", content: "saved question", status: "completed", createdAt: now, updatedAt: now },
      { id: outputId, sessionId: session.id, role: "assistant", content: "saved report", status: "pending", createdAt: now, updatedAt: now },
      { id: randomUUID(), sessionId: session.id, inputMessageId: inputId, outputMessageId: outputId, idempotencyKey: randomUUID(), status: "queued", retryable: false, promptVersion: `${prefix}-v1`, createdAt: now, updatedAt: now });
    assert.equal(isRetiredDeepResearchTask(accepted.task), true);
    for (const action of [service.retryTask.bind(service), service.resumeTask.bind(service), service.regenerateTask.bind(service)]) {
      await assert.rejects(action(accepted.task.id), { code: "deep_research_removed" });
    }
    await service.processTask(accepted.task.id);
    assert.equal(store.getResearchTask(accepted.task.id)?.status, "stopped");
    assert.equal(store.getResearchMessage(outputId)?.content, "saved report");
  }
  assert.equal(calls, 0);
});
