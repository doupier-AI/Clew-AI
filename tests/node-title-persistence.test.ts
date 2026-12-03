import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CaptureService, LocalAuth, SqliteStore, createApiServer, type ResearchGenerationProvider } from "@clew/api";
import type { ResearchGraphObservation, ResearchNodeView, ResearchTurnAccepted } from "@clew/capture-contracts";
import { FakeProvider, ModelGateway } from "@clew/model-gateway";
import { nodeTitleCases } from "./fixtures/node-title-cases.js";
import { listenOnFetchSafePort } from "./test-http-server.js";

for (const item of nodeTitleCases) {
  test(`${item.model} ${item.step}: first-question title persists through HTTP reads, follow-up and SQLite restart`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "clew-node-title-"));
    const databasePath = join(directory, "clew.sqlite");
    const gateway = new ModelGateway(new FakeProvider([]));
    const namingQuestions: string[] = [];
    gateway.runDiagnosticPrompt = async (prompt, options) => {
      const stage = options.context.workflowStepId;
      let content = "来源问答标题";
      if (stage === "relevance" || stage === "context_review") {
        content = JSON.stringify({ selectedRoundIds: [], adoptOrigin: false, sufficient: true, missingInformation: [] });
      }
      if (stage === "node_title") {
        namingQuestions.push(JSON.parse(prompt.user).question);
        content = item.generatedTitle;
      }
      return { content, model: "controlled-title-replay", reasoningObserved: false, reasoningCharacters: 0 };
    };
    const provider: ResearchGenerationProvider = {
      provider: "title-replay", model: "title-replay",
      async resolveTaskRoute() { return { provider: "title-replay", model: "title-replay", thinkingEnabled: false }; },
      async *generate() { throw new Error("Unexpected legacy generation"); },
      async *streamDirectChat(input) {
        yield input.task.nodeId === input.task.sessionId ? item.persistedTitle : "已完成受控回答。";
        input.onDone({ finishReason: "stop" });
      },
    };
    async function open() {
      const store = new SqliteStore(databasePath);
      await store.init();
      const auth = new LocalAuth(store);
      const token = randomUUID();
      await auth.registerTrustedToken(token, "node-title-regression");
      const service = new CaptureService(store, join(directory, "artifacts"), gateway, {
        autoRunResearchTasks: false, autoRunResearchImports: false, autoRunRecentOrganization: false,
        researchProvider: provider,
        termMarkerExtractionProvider: { provider: "title-replay", model: "title-replay", async extractTermMarkers() { return '{"entities":[]}'; } },
      });
      const server = createApiServer(service, auth);
      await listenOnFetchSafePort(server);
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const base = `http://127.0.0.1:${address.port}`;
      return {
        store, service,
        async request<T>(path: string, method = "GET", body?: unknown): Promise<T> {
          const response = await fetch(base + path, {
            method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          });
          assert.ok(response.ok, `${method} ${path}: ${response.status} ${await response.clone().text()}`);
          return response.json() as Promise<T>;
        },
        async close() {
          await new Promise<void>((resolve) => server.close(() => resolve()));
          store.close();
        },
      };
    }
    let runtime = await open();
    t.after(async () => {
      await runtime.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
    const root = await runtime.request<{ id: string }>("/v1/research-sessions", "POST", { title: "节点标题回归" });
    const source = await runtime.request<ResearchTurnAccepted>(`/v1/research-nodes/${root.id}/messages`, "POST", { content: "来源问题" });
    await runtime.service.research.processTask(source.task.id);
    const child = await runtime.request<{ node: { id: string; displayName?: string } }>(`/v1/research-nodes/${root.id}/children`, "POST", {
      source: { kind: "direct" },
    });
    assert.equal(namingQuestions.length, 0, "creating a child must leave naming to its first actual question");
    const first = await runtime.request<ResearchTurnAccepted>(`/v1/research-nodes/${child.node.id}/messages`, "POST", { content: item.question });
    await runtime.service.research.processTask(first.task.id);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(runtime.store.getResearchTask(first.task.id)?.status, "completed");
    assert.deepEqual(namingQuestions, [item.question]);
    async function assertSavedTitle() {
      const view = await runtime.request<ResearchNodeView>(`/v1/research-nodes/${child.node.id}`);
      assert.equal(view.node.displayName, item.generatedTitle);
      const map = await runtime.request<ResearchGraphObservation>("/v1/research-map");
      assert.equal(map.nodes.find((entry) => entry.node.id === child.node.id)?.label, item.generatedTitle);
      assert.ok(runtime.service.nodeContext!.getNodePreamble(child.node.id));
    }
    await assertSavedTitle();
    await assertSavedTitle();
    const followup = await runtime.request<ResearchTurnAccepted>(`/v1/research-nodes/${child.node.id}/messages`, "POST", { content: "继续解释这个问题。" });
    await runtime.service.research.processTask(followup.task.id);
    await assertSavedTitle();
    assert.deepEqual(namingQuestions, [item.question]);
    await assert.rejects(runtime.store.updateResearchNodeDisplayName(child.node.id, " \t "), /must not be empty/);
    const renamed = await runtime.request<{ title: string; titleEdited?: boolean }>(`/v1/research-sessions/${root.id}`, "PATCH", { title: "手动修改的会话标题" });
    assert.equal(renamed.title, "手动修改的会话标题");
    assert.equal(renamed.titleEdited, true);
    await runtime.close();
    runtime = await open();
    await assertSavedTitle();
    assert.deepEqual(namingQuestions, [item.question]);
    const rootView = await runtime.request<ResearchNodeView>(`/v1/research-nodes/${root.id}`);
    assert.equal(rootView.session.title, "手动修改的会话标题");
  });
}
