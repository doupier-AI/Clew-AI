import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { ResearchBranchRecord, ResearchEdgeRecord, ResearchImportTaskRecord, ResearchMessageRecord, ResearchNodeRecord, ResearchSelectionRecord, ResearchSessionRecord, ResearchTaskRecord } from "@clew/capture-contracts";
import { researchBodyVersionId, researchEdgeId } from "@clew/capture-contracts";
import { LATEST_SCHEMA_VERSION, ParentChainContextService, ResearchSelectionService, ResearchSessionService, ResearchTermPreviewService, ResearchValidationError, SqliteStore } from "@clew/api";
import { createKeywordSearchModule } from "../apps/api/dist/semantic-search/module.js";
import { SemanticSearchSqliteStore } from "../apps/api/dist/semantic-search/store.js";

test("creates formal versioned tables", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-workflow-schema-"));
  const databasePath = join(root, "clew.sqlite");
  const store = new SqliteStore(databasePath);
  await store.init();
  store.close();
  const database = new DatabaseSync(databasePath, { readOnly: true });
  const tables = (database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name);
  for (const table of ["memory_tasks", "memory_knowledge", "memory_origins", "model_calls", "research_sessions", "research_messages", "research_tasks", "research_task_events", "research_message_process_steps", "research_attachments", "research_import_tasks", "research_content_snapshots", "research_import_task_events", "research_sidecar_records", "research_term_marker_tasks", "research_selections", "research_branches", "research_later_items", "research_grounding_runs", "research_grounding_sources", "research_citations", "provider_credentials", "external_service_credentials", "model_purpose_routes", "research_nodes", "research_edges", "research_slices", "research_fusion_proposals", "research_body_versions", "research_semantic_fragments", "projects", "research_association_hints", "research_temporary_fusion_nodes", "research_fusion_draft_versions", "research_fusion_draft_revalidation_tasks", "research_candidate_source_connections", "research_confirmed_fusion_snapshots"]) assert.ok(tables.includes(table));
  assert.ok(!tables.includes("research_reasoning_records"));
  assert.ok(!tables.includes("model_capability_snapshots"));
  assert.ok(!tables.includes("model_capability_probe_tasks"));
  assert.ok(!tables.includes("research_chapter_tasks"));
  assert.ok(!tables.includes("research_selection_tasks"));
  assert.ok(!tables.includes("research_selection_task_events"));
  assert.equal((database.prepare("SELECT MAX(version) AS version FROM schema_migrations").get() as { version: number }).version, LATEST_SCHEMA_VERSION);
  const sessionColumns = (database.prepare("PRAGMA table_info(research_sessions)").all() as Array<{ name: string }>).map((column) => column.name);
  assert.ok(sessionColumns.includes("creation_idempotency_key"));
  assert.ok(sessionColumns.includes("origin_selection_id"));
  assert.ok(sessionColumns.includes("origin_session_id"));
  assert.ok(sessionColumns.includes("project_id"));
  assert.ok(sessionColumns.includes("is_favorite"));
  const messageColumns = (database.prepare("PRAGMA table_info(research_messages)").all() as Array<{ name: string }>).map((column) => column.name);
  assert.ok(messageColumns.includes("branch_id"));
  const laterColumns = (database.prepare("PRAGMA table_info(research_later_items)").all() as Array<{ name: string }>).map((column) => column.name);
  for (const column of ["id", "session_id", "node_id", "selection_id", "status", "priority", "note", "created_at", "updated_at", "creation_idempotency_key", "record_json"]) assert.ok(laterColumns.includes(column));
  const laterIndexes = (database.prepare("PRAGMA index_list(research_later_items)").all() as Array<{ name: string; unique: number }>);
  assert.ok(laterIndexes.some((index) => index.name === "research_later_items_creation_idempotency_idx" && index.unique === 1));
  const sessionIndexes = (database.prepare("PRAGMA index_list(research_sessions)").all() as Array<{ name: string; unique: number }>);
  assert.ok(sessionIndexes.some((index) => index.name === "research_sessions_creation_idempotency_idx" && index.unique === 1));
  const selectionColumns = (database.prepare("PRAGMA table_info(research_selections)").all() as Array<{ name: string }>).map((column) => column.name);
  assert.ok(selectionColumns.includes("idempotency_key"));
  const nodeColumns = (database.prepare("PRAGMA table_info(research_nodes)").all() as Array<{ name: string }>).map((column) => column.name);
  assert.equal(nodeColumns.includes("composer_preferences"), false, "节点偏好保存在既有 record_json，不新增 SQLite 列");
  database.close();
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
});

test("initializes weak-marker entities when the database records a higher schema revision", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-term-entity-schema-"));
  const databasePath = join(root, "clew.sqlite");
  let store = new SqliteStore(databasePath);
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await store.init();
  const now = "2026-11-05T00:00:00.000Z";
  const session: ResearchSessionRecord = { id: "term-schema-session", title: "当前会话", status: "active", isFavorite: false, createdAt: now, updatedAt: now };
  await store.createResearchSession(session, "term-schema-session-key");
  store.close();

  const database = new DatabaseSync(databasePath);
  const higherVersion = LATEST_SCHEMA_VERSION + 1;
  database.exec("DROP TABLE research_term_entities");
  database.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(higherVersion, now);
  database.close();

  store = new SqliteStore(databasePath);
  await store.init();
  assert.deepEqual(store.listResearchTermEntities(session.id), []);
  assert.deepEqual(store.getResearchSession(session.id), session);
  const reopened = new DatabaseSync(databasePath);
  assert.equal((reopened.prepare("SELECT MAX(version) AS version FROM schema_migrations").get() as { version: number }).version, higherVersion);
  reopened.close();
});

test("initializes memory tables when a higher schema revision skipped the memory migration", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-memory-schema-"));
  const databasePath = join(root, "clew.sqlite");
  let store = new SqliteStore(databasePath);
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await store.init();
  const now = "2026-11-07T00:00:00.000Z";
  const session: ResearchSessionRecord = { id: "memory-schema-session", title: "保留的会话", status: "active", isFavorite: false, createdAt: now, updatedAt: now };
  await store.createResearchSession(session, "memory-schema-session-key");
  store.close();

  const database = new DatabaseSync(databasePath);
  const higherVersion = LATEST_SCHEMA_VERSION + 1;
  database.exec("DROP TABLE memory_origins; DROP TABLE memory_knowledge; DROP TABLE memory_tasks");
  database.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(higherVersion, now);
  database.close();

  // Keep weak-marker entities present: repairing that earlier migration must not mask this failure.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    store = new SqliteStore(databasePath);
    await store.init();
    assert.deepEqual(store.memory.tasks(), []);
    assert.deepEqual(store.memory.list(), []);
    assert.deepEqual(store.getResearchSession(session.id), session);
    store.close();
  }
  const reopened = new DatabaseSync(databasePath);
  assert.equal((reopened.prepare("SELECT COUNT(*) AS count FROM memory_origins").get() as { count: number }).count, 0);
  assert.ok(reopened.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'memory_knowledge_node'").get());
  assert.equal((reopened.prepare("SELECT MAX(version) AS version FROM schema_migrations").get() as { version: number }).version, higherVersion);
  reopened.close();
});

test("migration v41 preserves selections while removing retired selection AI data", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-selection-v40-"));
  const databasePath = join(root, "clew.sqlite");
  const store = new SqliteStore(databasePath);
  await store.init();
  const now = "2026-08-24T00:00:00.000Z";
  const session: ResearchSessionRecord = { id: "selection-session", title: "选区迁移", status: "active", isFavorite: false, createdAt: now, updatedAt: now };
  await store.createResearchSession(session, "selection-session-key");
  const selection: ResearchSelectionRecord = {
    id: "selection-preserved",
    sessionId: session.id,
    nodeId: session.id,
    anchor: { kind: "message", messageId: "legacy-message", blockOrdinal: 0, startOffset: 0, endOffset: 2, exact: "原文" },
    text: "原文",
    status: "active",
    createdAt: now,
    updatedAt: now,
  };
  await store.saveResearchSelection(selection);
  await store.saveProviderProfile({
    id: "retired-profile",
    providerId: "openai",
    displayName: "保留的供应商配置",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4.1-mini",
    credentialConfigured: false,
    enabled: true,
    configurationVersion: 1,
    createdAt: now,
    updatedAt: now,
  });
  store.close();

  const legacy = new DatabaseSync(databasePath);
  legacy.exec(`
    DROP INDEX research_selections_session_idempotency_idx;
    ALTER TABLE research_selections DROP COLUMN idempotency_key;
    CREATE TABLE research_selection_tasks (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      selection_id TEXT NOT NULL UNIQUE,
      idempotency_key TEXT NOT NULL,
      status TEXT NOT NULL,
      retryable INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      record_json TEXT NOT NULL,
      UNIQUE(session_id, idempotency_key)
    );
    CREATE TABLE research_selection_task_events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      created_at TEXT NOT NULL,
      data_json TEXT NOT NULL
    );
    INSERT INTO research_selection_tasks
      (id, session_id, selection_id, idempotency_key, status, retryable, created_at, updated_at, record_json)
      VALUES ('legacy-selection-task', 'selection-session', 'selection-preserved', 'sel:legacy-key', 'completed', 0,
        '2026-08-24T00:00:00.000Z', '2026-08-24T00:00:00.000Z', '{}');
    INSERT INTO research_selection_task_events (task_id, event_type, created_at, data_json)
      VALUES ('legacy-selection-task', 'completed', '2026-08-24T00:00:00.000Z', '{}');
    UPDATE research_selections
      SET record_json = '{"id":"selection-preserved","sessionId":"selection-session","nodeId":"selection-session","anchor":{"kind":"message","messageId":"legacy-message","blockOrdinal":0,"startOffset":0,"endOffset":2,"exact":"原文"},"text":"原文","status":"active","insight":{"summary":"旧卡片"},"createdAt":"2026-08-24T00:00:00.000Z","updatedAt":"2026-08-24T00:00:00.000Z"}'
      WHERE id = 'selection-preserved';
    INSERT INTO model_purpose_routes (purpose, profile_id, updated_at)
      VALUES ('selection', 'retired-profile', '2026-08-24T00:00:00.000Z');
    INSERT INTO model_calls
      (id, workflow_run_id, provider, model, purpose, prompt_version, status, input_tokens, output_tokens, cache_hit_tokens, estimated_cost_usd, latency_ms, retry_count, created_at, record_json)
      VALUES ('legacy-selection-call', 'legacy-selection-task', 'legacy', 'legacy', 'selection_analysis', 'legacy', 'succeeded', 1, 1, 0, 0, 1, 0, '2026-08-24T00:00:00.000Z', '{}');
    -- Replaying a migration requires rewinding later migration facts as well; otherwise MAX(version)
    -- would skip v41 even though its row is absent.
    DELETE FROM schema_migrations WHERE version >= 41;
  `);
  legacy.close();

  const migrated = new SqliteStore(databasePath);
  await migrated.init();
  const preserved = migrated.getResearchSelection(selection.id) as ResearchSelectionRecord & { insight?: unknown };
  assert.equal(preserved.text, "原文");
  assert.equal(preserved.insight, undefined);
  const checked = new DatabaseSync(databasePath, { readOnly: true });
  const tables = (checked.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name);
  assert.ok(!tables.includes("research_selection_tasks"));
  assert.ok(!tables.includes("research_selection_task_events"));
  assert.equal((checked.prepare("SELECT idempotency_key AS key FROM research_selections WHERE id = ?").get(selection.id) as { key: string }).key, "sel:legacy-key");
  assert.equal((checked.prepare("SELECT COUNT(*) AS count FROM model_purpose_routes WHERE purpose = 'selection'").get() as { count: number }).count, 0);
  assert.equal((checked.prepare("SELECT COUNT(*) AS count FROM model_calls WHERE purpose = 'selection_analysis'").get() as { count: number }).count, 0);
  assert.equal((checked.prepare("SELECT COUNT(*) AS count FROM provider_profiles WHERE id = 'retired-profile'").get() as { count: number }).count, 1);
  checked.close();
  migrated.close();
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
});

test("migrations 15 to 21 preserve existing version 14 research sessions", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-research-v14-"));
  const databasePath = join(root, "clew.sqlite");
  const legacySession: ResearchSessionRecord = {
    id: "legacy-session",
    title: "升级前会话",
    status: "active",
    isFavorite: false,
    createdAt: "2026-07-18T00:00:00.000Z",
    updatedAt: "2026-07-18T00:00:00.000Z",
  };
  const seed = new SqliteStore(databasePath);
  await seed.init();
  await seed.saveResearchSession(legacySession);
  seed.close();

  const version14 = new DatabaseSync(databasePath);
  version14.exec(`
    DROP TABLE research_document_translation_receipts;
    DROP TABLE research_document_explanations;
    DROP TABLE research_document_marker_tasks;
    DROP TABLE research_document_reading_progress;
    DROP TABLE research_document_translation_tasks;
    DROP TABLE research_document_versions;
    DROP TABLE research_documents;
    DROP TABLE research_semantic_fragments;
    DROP TABLE research_body_versions;
    DROP TABLE research_term_preview_events;
    DROP TABLE research_term_previews;
    DROP INDEX research_nodes_creation_idempotency_idx;
    DROP INDEX research_nodes_parent_idx;
    DROP INDEX research_nodes_session_idx;
    DROP INDEX research_sessions_creation_idempotency_idx;
    DROP INDEX research_messages_branch_idx;
    ALTER TABLE research_messages DROP COLUMN node_id;
    ALTER TABLE research_tasks DROP COLUMN node_id;
    ALTER TABLE research_selections DROP COLUMN node_id;
    ALTER TABLE research_later_items DROP COLUMN node_id;
    ALTER TABLE research_sessions DROP COLUMN creation_idempotency_key;
    ALTER TABLE research_sessions DROP COLUMN origin_selection_id;
    ALTER TABLE research_sessions DROP COLUMN origin_session_id;
    ALTER TABLE research_messages DROP COLUMN branch_id;
    DROP TABLE research_confirmed_fusion_snapshots;
    DROP TABLE research_candidate_source_connections;
    DROP TABLE research_fusion_draft_revalidation_tasks;
    DROP TABLE research_fusion_draft_versions;
    DROP TABLE research_temporary_fusion_nodes;
    DROP TABLE research_association_hints;
    DROP TABLE research_fusion_proposals;
    DROP TABLE research_slices;
    DROP TABLE research_edges;
    DROP TABLE research_nodes;
    DROP TABLE model_purpose_routes;
    DROP TABLE provider_credentials;
    DROP TABLE research_citations;
    DROP TABLE research_grounding_sources;
    DROP TABLE research_grounding_runs;
    DROP TABLE research_later_items;
    DROP TABLE research_branches;
    DROP TABLE research_selections;
    DROP TABLE research_import_task_events;
    DROP TABLE research_content_snapshots;
    DROP TABLE research_import_tasks;
    DROP TABLE research_attachments;
    DROP TABLE projects;
    DROP INDEX IF EXISTS research_sessions_project_idx;
    ALTER TABLE research_sessions DROP COLUMN project_id;
    ALTER TABLE research_sessions DROP COLUMN is_favorite;
    -- 真实 v14 旧库不存在任何 >=15 的迁移记录；用 >= 截断，新增迁移后模拟仍然成立
    DELETE FROM schema_migrations WHERE version >= 15;
  `);
  version14.close();

  const upgraded = new SqliteStore(databasePath);
  await upgraded.init();
  assert.deepEqual(upgraded.getResearchSession(legacySession.id), legacySession);
  const created = await upgraded.createResearchSession({
    ...legacySession,
    id: "new-session",
    title: "升级后会话",
    createdAt: "2026-07-19T00:00:00.000Z",
    updatedAt: "2026-07-19T00:00:00.000Z",
  }, "creation-after-upgrade");
  assert.equal(created.id, "new-session");
  upgraded.close();

  const database = new DatabaseSync(databasePath, { readOnly: true });
  const keys = (database.prepare(
    "SELECT id, creation_idempotency_key AS key, origin_selection_id AS originSelection, origin_session_id AS originSession FROM research_sessions ORDER BY id",
  ).all() as Array<{ id: string; key: string | null; originSelection: string | null; originSession: string | null }>).map((row) => ({ ...row }));
  assert.deepEqual(keys, [
    { id: "legacy-session", key: null, originSelection: null, originSession: null },
    { id: "new-session", key: "creation-after-upgrade", originSelection: null, originSession: null },
  ]);
  // v18 结构在升级后对既有消息与新建分支可用
  assert.deepEqual(database.prepare("SELECT branch_id FROM research_messages").all(), []);
  assert.equal(
    (database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'research_branches'").get() as { name: string } | undefined)?.name,
    "research_branches",
  );
  // v19 稍后再学表在升级后可用
  assert.equal(
    (database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'research_later_items'").get() as { name: string } | undefined)?.name,
    "research_later_items",
  );
  // v21 供应商联网轨迹表在升级后可用
  for (const table of ["research_grounding_runs", "research_grounding_sources", "research_citations"]) {
    assert.equal(
      (database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { name: string } | undefined)?.name,
      table,
    );
  }
  // v23 按任务类型路由表在升级后可用
  assert.equal(
    (database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'model_purpose_routes'").get() as { name: string } | undefined)?.name,
    "model_purpose_routes",
  );
  database.close();
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
});

test("migration v24 maps sessions and branches to nodes and backfills node_id", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-research-v24-"));
  const databasePath = join(root, "clew.sqlite");
  const seed = new SqliteStore(databasePath);
  await seed.init();
  seed.close();

  const raw = new DatabaseSync(databasePath);
  raw.exec(`
    DROP TABLE research_semantic_fragments;
    DROP TABLE research_body_versions;
    DROP TABLE research_term_preview_events;
    DROP TABLE research_term_previews;
    DROP INDEX research_nodes_creation_idempotency_idx;
    DROP INDEX research_nodes_parent_idx;
    DROP INDEX research_nodes_session_idx;
    DROP TABLE research_confirmed_fusion_snapshots;
    DROP TABLE research_candidate_source_connections;
    DROP TABLE research_fusion_draft_revalidation_tasks;
    DROP TABLE research_fusion_draft_versions;
    DROP TABLE research_temporary_fusion_nodes;
    DROP TABLE research_association_hints;
    DROP TABLE research_fusion_proposals;
    DROP TABLE research_slices;
    DROP TABLE research_edges;
    DROP TABLE research_nodes;
    ALTER TABLE research_messages DROP COLUMN node_id;
    ALTER TABLE research_tasks DROP COLUMN node_id;
    ALTER TABLE research_selections DROP COLUMN node_id;
    ALTER TABLE research_later_items DROP COLUMN node_id;
    ALTER TABLE research_later_items DROP COLUMN note;
    DROP TABLE projects;
    DROP INDEX IF EXISTS research_sessions_project_idx;
    ALTER TABLE research_sessions DROP COLUMN project_id;
    ALTER TABLE research_sessions DROP COLUMN is_favorite;
    -- 模拟 v23 旧库：不存在任何 >=24 的迁移记录（含后续新增版本）
    DELETE FROM schema_migrations WHERE version >= 24;
  `);

  const session: ResearchSessionRecord = {
    id: "legacy-session", title: "升级前会话", status: "active", isFavorite: false,
    createdAt: "2026-07-18T00:00:00.000Z", updatedAt: "2026-07-18T00:00:00.000Z",
  };
  const branch: ResearchBranchRecord = {
    id: "legacy-branch", sessionId: session.id, selectionId: "legacy-selection",
    status: "active", createdAt: "2026-07-18T01:00:00.000Z", updatedAt: "2026-07-18T01:00:00.000Z",
  };
  const selection: ResearchSelectionRecord = {
    id: "legacy-selection", sessionId: session.id,
    anchor: { kind: "message", messageId: "root-user", blockOrdinal: 0, startOffset: 0, endOffset: 4, exact: "选区" },
    text: "选区", status: "active", createdAt: "2026-07-18T00:30:00.000Z", updatedAt: "2026-07-18T00:30:00.000Z",
  };
  const rootMessage: ResearchMessageRecord = {
    id: "root-user", sessionId: session.id, role: "user", content: "选区",
    status: "completed", createdAt: "2026-07-18T00:00:00.000Z", updatedAt: "2026-07-18T00:00:00.000Z",
  };
  const branchMessage: ResearchMessageRecord = {
    id: "branch-user", sessionId: session.id, branchId: branch.id, role: "user", content: "分支",
    status: "completed", createdAt: "2026-07-18T01:00:00.000Z", updatedAt: "2026-07-18T01:00:00.000Z",
  };
  const outputMessage: ResearchMessageRecord = {
    id: "out-1", sessionId: session.id, branchId: branch.id, role: "assistant", content: "",
    status: "pending", createdAt: "2026-07-18T01:00:00.000Z", updatedAt: "2026-07-18T01:00:00.000Z",
  };

  raw.prepare("INSERT INTO research_sessions (id, status, created_at, updated_at, record_json) VALUES (?, ?, ?, ?, ?)")
    .run(session.id, session.status, session.createdAt, session.updatedAt, JSON.stringify(session));
  raw.prepare("INSERT INTO research_selections (id, session_id, status, created_at, updated_at, record_json) VALUES (?, ?, ?, ?, ?, ?)")
    .run(selection.id, selection.sessionId, selection.status, selection.createdAt, selection.updatedAt, JSON.stringify(selection));
  raw.prepare("INSERT INTO research_branches (id, session_id, selection_id, status, created_at, updated_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(branch.id, branch.sessionId, branch.selectionId, branch.status, branch.createdAt, branch.updatedAt, JSON.stringify(branch));
  raw.prepare("INSERT INTO research_messages (id, session_id, branch_id, role, status, created_at, updated_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(rootMessage.id, rootMessage.sessionId, rootMessage.branchId ?? null, rootMessage.role, rootMessage.status, rootMessage.createdAt, rootMessage.updatedAt, JSON.stringify(rootMessage));
  raw.prepare("INSERT INTO research_messages (id, session_id, branch_id, role, status, created_at, updated_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(branchMessage.id, branchMessage.sessionId, branchMessage.branchId ?? null, branchMessage.role, branchMessage.status, branchMessage.createdAt, branchMessage.updatedAt, JSON.stringify(branchMessage));
  raw.prepare("INSERT INTO research_messages (id, session_id, branch_id, role, status, created_at, updated_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(outputMessage.id, outputMessage.sessionId, outputMessage.branchId ?? null, outputMessage.role, outputMessage.status, outputMessage.createdAt, outputMessage.updatedAt, JSON.stringify(outputMessage));
  raw.prepare(`INSERT INTO research_tasks
    (id, session_id, input_message_id, output_message_id, idempotency_key, status, retryable, created_at, updated_at, record_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run("task-1", session.id, branchMessage.id, outputMessage.id, "key-1", "queued", 0, branchMessage.createdAt, branchMessage.updatedAt, JSON.stringify({ id: "task-1", sessionId: session.id, inputMessageId: branchMessage.id, outputMessageId: outputMessage.id, idempotencyKey: "key-1", status: "queued", retryable: false, promptVersion: "v1", createdAt: branchMessage.createdAt, updatedAt: branchMessage.updatedAt }));
  raw.prepare("INSERT INTO research_later_items (id, session_id, selection_id, status, priority, created_at, updated_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run("later-1", session.id, selection.id, "pending", 3, session.createdAt, session.createdAt, JSON.stringify({ id: "later-1", sessionId: session.id, selectionId: selection.id, summary: "稍后", priority: 3, status: "pending", createdAt: session.createdAt, updatedAt: session.createdAt }));
  raw.close();

  const upgraded = new SqliteStore(databasePath);
  await upgraded.init();
  t.after(async () => { upgraded.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

  const rootNode = upgraded.getResearchNode(session.id);
  assert.ok(rootNode);
  assert.equal(rootNode?.sessionId, session.id);
  assert.equal(rootNode?.parentNodeId, undefined);

  const childNode = upgraded.getResearchNode(branch.id);
  assert.ok(childNode);
  assert.equal(childNode?.sessionId, session.id);
  assert.equal(childNode?.parentNodeId, session.id);
  assert.equal(childNode?.originSelectionId, selection.id);

  assert.deepEqual(upgraded.listChildNodes(session.id).map((n) => n.id), [branch.id]);

  const messages = upgraded.listResearchMessages(session.id);
  assert.equal(messages.find((m) => m.id === rootMessage.id)?.nodeId, session.id);
  assert.equal(messages.find((m) => m.id === branchMessage.id)?.nodeId, branch.id);

  const tasks = upgraded.listResearchTasks(session.id);
  assert.equal(tasks[0]?.nodeId, branch.id);

  const selections = upgraded.listResearchSelections(session.id);
  assert.equal(selections[0]?.nodeId, session.id);

  const laterItems = upgraded.listResearchLaterItems();
  assert.equal(laterItems.find((i) => i.id === "later-1")?.nodeId, session.id);
});

test("model purpose routes CRUD, profile deletion cleanup, and clearAllData preservation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-purpose-routes-"));
  const store = new SqliteStore(join(root, "clew.sqlite"));
  await store.init();
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const now = "2026-07-29T00:00:00.000Z";
  const profile = {
    id: "route-profile",
    providerId: "openai",
    displayName: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4.1-mini",
    credentialConfigured: true,
    enabled: true,
    configurationVersion: 1,
    createdAt: now,
    updatedAt: now,
  };
  await store.saveProviderProfile(profile);

  await store.setModelPurposeRoute("chat", profile.id);
  await store.setModelPurposeRoute("auxiliary", profile.id);
  await store.setModelPurposeRoute("chat", profile.id);
  assert.deepEqual(store.listModelPurposeRoutes(), [
    { purpose: "auxiliary", profileId: profile.id },
    { purpose: "chat", profileId: profile.id },
  ]);

  await store.clearModelPurposeRoute("auxiliary");
  assert.deepEqual(store.listModelPurposeRoutes(), [{ purpose: "chat", profileId: profile.id }]);

  await store.clearAllData();
  assert.deepEqual(store.listModelPurposeRoutes(), [{ purpose: "chat", profileId: profile.id }], "清空研究数据应保留模型分配");
  assert.ok(store.getProviderProfile(profile.id), "清空研究数据应保留模型配置");

  await store.deleteProviderProfile(profile.id);
  assert.deepEqual(store.listModelPurposeRoutes(), [], "删除配置应联动清理其任务分配");
});

// ── Research Edge Store Tests (D1) ──────────────────────────────

test("createResearchEdge persists and is idempotent", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-edge-create-"));
  const store = new SqliteStore(join(root, "clew.sqlite"));
  await store.init();
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

  // Create prerequisite nodes
  const session: ResearchSessionRecord = {
    id: "session-1", title: "Edge Test", status: "active", isFavorite: false,
    createdAt: "2026-08-01T00:00:00.000Z", updatedAt: "2026-08-01T00:00:00.000Z",
  };
  await store.saveResearchSession(session);
  const parentNode: ResearchNodeRecord = {
    id: "node-parent", sessionId: session.id, status: "active",
    createdAt: "2026-08-01T00:00:00.000Z", updatedAt: "2026-08-01T00:00:00.000Z",
  };
  const childNode: ResearchNodeRecord = {
    id: "node-child", sessionId: session.id, parentNodeId: parentNode.id, status: "active",
    createdAt: "2026-08-01T00:01:00.000Z", updatedAt: "2026-08-01T00:01:00.000Z",
  };
  await store.createResearchNode(parentNode, "idem-parent");
  await store.createResearchNode(childNode, "idem-child");

  const edge: ResearchEdgeRecord = {
    id: researchEdgeId("parent-child", parentNode.id, childNode.id),
    kind: "parent-child",
    fromNodeId: parentNode.id,
    toNodeId: childNode.id,
    createdAt: childNode.createdAt,
    status: "active",
  };

  // First create succeeds
  const created = await store.createResearchEdge(edge);
  assert.deepEqual(created, edge);

  // Idempotent: same (kind, from, to) returns existing without duplication
  const again = await store.createResearchEdge(edge);
  assert.deepEqual(again, edge);

  // Edge persists across queries
  const byId = store.getResearchEdge(edge.id);
  assert.deepEqual(byId, edge);
});

test("listResearchEdgesByNode returns both incoming and outgoing active edges", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-edge-list-"));
  const store = new SqliteStore(join(root, "clew.sqlite"));
  await store.init();
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

  const session: ResearchSessionRecord = {
    id: "session-1", title: "Edge List", status: "active", isFavorite: false,
    createdAt: "2026-08-01T00:00:00.000Z", updatedAt: "2026-08-01T00:00:00.000Z",
  };
  await store.saveResearchSession(session);
  const nodeA: ResearchNodeRecord = {
    id: "node-a", sessionId: session.id, status: "active",
    createdAt: "2026-08-01T00:00:00.000Z", updatedAt: "2026-08-01T00:00:00.000Z",
  };
  const nodeB: ResearchNodeRecord = {
    id: "node-b", sessionId: session.id, parentNodeId: "node-a", status: "active",
    createdAt: "2026-08-01T00:01:00.000Z", updatedAt: "2026-08-01T00:01:00.000Z",
  };
  const nodeC: ResearchNodeRecord = {
    id: "node-c", sessionId: session.id, parentNodeId: "node-a", status: "active",
    createdAt: "2026-08-01T00:02:00.000Z", updatedAt: "2026-08-01T00:02:00.000Z",
  };
  await store.createResearchNode(nodeA, "idem-a");
  await store.createResearchNode(nodeB, "idem-b");
  await store.createResearchNode(nodeC, "idem-c");

  // a → b (outgoing from a)
  await store.createResearchEdge({
    id: researchEdgeId("parent-child", "node-a", "node-b"),
    kind: "parent-child", fromNodeId: "node-a", toNodeId: "node-b",
    createdAt: nodeB.createdAt, status: "active",
  });
  // a → c (outgoing from a)
  await store.createResearchEdge({
    id: researchEdgeId("parent-child", "node-a", "node-c"),
    kind: "parent-child", fromNodeId: "node-a", toNodeId: "node-c",
    createdAt: nodeC.createdAt, status: "active",
  });
  // b → c semantic edge (incoming to c, outgoing from b)
  await store.createResearchEdge({
    id: researchEdgeId("semantic-related", "node-b", "node-c"),
    kind: "semantic-related", fromNodeId: "node-b", toNodeId: "node-c",
    createdAt: nodeC.createdAt, status: "active",
  });

  // node-a sees its 2 outgoing edges
  const edgesA = store.listResearchEdgesByNode("node-a");
  assert.equal(edgesA.length, 2);
  assert.ok(edgesA.every((e) => e.fromNodeId === "node-a" || e.toNodeId === "node-a"));

  // node-b sees parent-child (a→b) + semantic (b→c) = 2 edges
  const edgesB = store.listResearchEdgesByNode("node-b");
  assert.equal(edgesB.length, 2);

  // node-c sees parent-child (a→c) + semantic (b→c) = 2 edges
  const edgesC = store.listResearchEdgesByNode("node-c");
  assert.equal(edgesC.length, 2);
});

test("listAllResearchEdges returns all active edges", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-edge-all-"));
  const store = new SqliteStore(join(root, "clew.sqlite"));
  await store.init();
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

  const session: ResearchSessionRecord = {
    id: "session-1", title: "All Edges", status: "active", isFavorite: false,
    createdAt: "2026-08-01T00:00:00.000Z", updatedAt: "2026-08-01T00:00:00.000Z",
  };
  await store.saveResearchSession(session);
  const nodeA: ResearchNodeRecord = {
    id: "node-a", sessionId: session.id, status: "active",
    createdAt: "2026-08-01T00:00:00.000Z", updatedAt: "2026-08-01T00:00:00.000Z",
  };
  const nodeB: ResearchNodeRecord = {
    id: "node-b", sessionId: session.id, parentNodeId: "node-a", status: "active",
    createdAt: "2026-08-01T00:01:00.000Z", updatedAt: "2026-08-01T00:01:00.000Z",
  };
  await store.createResearchNode(nodeA, "idem-a");
  await store.createResearchNode(nodeB, "idem-b");

  await store.createResearchEdge({
    id: researchEdgeId("parent-child", "node-a", "node-b"),
    kind: "parent-child", fromNodeId: "node-a", toNodeId: "node-b",
    createdAt: nodeB.createdAt, status: "active",
  });
  await store.createResearchEdge({
    id: researchEdgeId("semantic-related", "node-a", "node-b"),
    kind: "semantic-related", fromNodeId: "node-a", toNodeId: "node-b",
    createdAt: nodeB.createdAt, status: "active",
  });

  const allEdges = store.listAllResearchEdges();
  assert.equal(allEdges.length, 2);
  assert.ok(allEdges.every((e) => e.status === "active"));
});

test("migration v28 creates research_edges table and derives parent-child edges from existing nodes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-edge-v28-"));
  const databasePath = join(root, "clew.sqlite");
  const seed = new SqliteStore(databasePath);
  await seed.init();
  seed.close();

  // 回滚到 v27：拆除所有 >=v28 迁移创建的结构并删除其迁移记录（>= 截断覆盖后续新增版本）
  const raw = new DatabaseSync(databasePath);
  raw.exec(`
    DROP TABLE IF EXISTS research_confirmed_fusion_snapshots;
    DROP TABLE IF EXISTS research_candidate_source_connections;
    DROP TABLE IF EXISTS research_fusion_draft_revalidation_tasks;
    DROP TABLE IF EXISTS research_fusion_draft_versions;
    DROP TABLE IF EXISTS research_temporary_fusion_nodes;
    DROP TABLE IF EXISTS research_association_hints;
    DROP TABLE IF EXISTS research_semantic_fragments;
    DROP TABLE IF EXISTS research_body_versions;
    DROP TABLE IF EXISTS research_fusion_proposals;
    DROP TABLE IF EXISTS research_slices;
    DROP TABLE IF EXISTS research_edges;
    DROP TABLE IF EXISTS projects;
    DROP INDEX IF EXISTS research_sessions_project_idx;
    ALTER TABLE research_sessions DROP COLUMN project_id;
    ALTER TABLE research_sessions DROP COLUMN is_favorite;
    DELETE FROM schema_migrations WHERE version >= 28;
  `);

  // Insert nodes with parent-child relationships at v27
  const session: ResearchSessionRecord = {
    id: "session-v28", title: "Migration v28", status: "active", isFavorite: false,
    createdAt: "2026-08-01T00:00:00.000Z", updatedAt: "2026-08-01T00:00:00.000Z",
  };
  raw.prepare("INSERT INTO research_sessions (id, status, created_at, updated_at, record_json) VALUES (?, ?, ?, ?, ?)")
    .run(session.id, session.status, session.createdAt, session.updatedAt, JSON.stringify(session));

  const parentNode: ResearchNodeRecord = {
    id: "v28-parent", sessionId: session.id, status: "active",
    createdAt: "2026-08-01T00:00:00.000Z", updatedAt: "2026-08-01T00:00:00.000Z",
  };
  const childNode: ResearchNodeRecord = {
    id: "v28-child", sessionId: session.id, parentNodeId: "v28-parent", status: "active",
    createdAt: "2026-08-01T00:01:00.000Z", updatedAt: "2026-08-01T00:01:00.000Z",
  };
  const grandchildNode: ResearchNodeRecord = {
    id: "v28-grandchild", sessionId: session.id, parentNodeId: "v28-child", status: "active",
    createdAt: "2026-08-01T00:02:00.000Z", updatedAt: "2026-08-01T00:02:00.000Z",
  };
  raw.prepare("INSERT INTO research_nodes (id, session_id, parent_node_id, status, created_at, updated_at, creation_idempotency_key, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(parentNode.id, parentNode.sessionId, null, parentNode.status, parentNode.createdAt, parentNode.updatedAt, "idem-v28-parent", JSON.stringify(parentNode));
  raw.prepare("INSERT INTO research_nodes (id, session_id, parent_node_id, status, created_at, updated_at, creation_idempotency_key, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(childNode.id, childNode.sessionId, childNode.parentNodeId!, childNode.status, childNode.createdAt, childNode.updatedAt, "idem-v28-child", JSON.stringify(childNode));
  raw.prepare("INSERT INTO research_nodes (id, session_id, parent_node_id, status, created_at, updated_at, creation_idempotency_key, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(grandchildNode.id, grandchildNode.sessionId, grandchildNode.parentNodeId!, grandchildNode.status, grandchildNode.createdAt, grandchildNode.updatedAt, "idem-v28-grandchild", JSON.stringify(grandchildNode));
  raw.close();

  // Re-open triggers migration v28 (and v29)
  const upgraded = new SqliteStore(databasePath);
  await upgraded.init();
  t.after(async () => { upgraded.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

  // Verify research_edges table exists
  const database = new DatabaseSync(databasePath, { readOnly: true });
  const tables = (database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name);
  assert.ok(tables.includes("research_edges"), "research_edges table should exist after migration v28");

  // Verify backfilled edges
  const edges = (database.prepare("SELECT id, kind, from_node_id, to_node_id FROM research_edges ORDER BY created_at, rowid").all() as Array<{ id: string; kind: string; from_node_id: string; to_node_id: string }>);
  assert.equal(edges.length, 2, "should have derived 2 parent-child edges");

  const parentToChild = edges.find((e) => e.from_node_id === "v28-parent" && e.to_node_id === "v28-child");
  assert.ok(parentToChild, "parent → child edge should exist");
  assert.equal(parentToChild.kind, "parent-child");
  assert.equal(parentToChild.id, researchEdgeId("parent-child", "v28-parent", "v28-child"));

  const childToGrandchild = edges.find((e) => e.from_node_id === "v28-child" && e.to_node_id === "v28-grandchild");
  assert.ok(childToGrandchild, "child → grandchild edge should exist");
  assert.equal(childToGrandchild.kind, "parent-child");
  assert.equal(childToGrandchild.id, researchEdgeId("parent-child", "v28-child", "v28-grandchild"));

  database.close();

  // Store methods should also return the backfilled edges
  const storeEdges = upgraded.listAllResearchEdges();
  assert.equal(storeEdges.length, 2);
  const byNode = upgraded.listResearchEdgesByNode("v28-child");
  assert.equal(byNode.length, 2, "v28-child should have 2 edges (incoming from parent + outgoing to grandchild)");
});

test("migration v30 recreates research_fusion_proposals after a v29 rollback", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-fusion-v30-"));
  const databasePath = join(root, "clew.sqlite");
  const seed = new SqliteStore(databasePath);
  await seed.init();
  seed.close();

  const rollback = new DatabaseSync(databasePath);
  rollback.exec(`
    DROP TABLE research_confirmed_fusion_snapshots;
    DROP TABLE research_candidate_source_connections;
    DROP TABLE research_fusion_draft_revalidation_tasks;
    DROP TABLE research_fusion_draft_versions;
    DROP TABLE research_temporary_fusion_nodes;
    DROP TABLE research_association_hints;
    DROP TABLE research_semantic_fragments;
    DROP TABLE research_body_versions;
    DROP TABLE research_fusion_proposals;
    DROP TABLE projects;
    DROP INDEX IF EXISTS research_sessions_project_idx;
    ALTER TABLE research_sessions DROP COLUMN project_id;
    ALTER TABLE research_sessions DROP COLUMN is_favorite;
    DELETE FROM schema_migrations WHERE version >= 30;
  `);
  rollback.close();

  const upgraded = new SqliteStore(databasePath);
  await upgraded.init();
  t.after(async () => { upgraded.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

  const database = new DatabaseSync(databasePath, { readOnly: true });
  const columns = (database.prepare("PRAGMA table_info(research_fusion_proposals)").all() as Array<{ name: string }>).map((column) => column.name);
  for (const column of ["id", "lo_node_id", "hi_node_id", "relation_type", "reason", "status", "created_at", "updated_at", "record_json"]) {
    assert.ok(columns.includes(column), `migration v30 should recreate ${column}`);
  }
  assert.ok(!columns.includes("cooldown_until"), "retired proposal decisions must not recreate cooldown state");
  const tableSql = (database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'research_fusion_proposals'").get() as { sql: string }).sql;
  assert.match(tableSql, /CHECK\s*\(status\s*=\s*'pending'\)/i, "proposal rows are read-only pending audit records");
  const indexes = database.prepare("PRAGMA index_list(research_fusion_proposals)").all() as Array<{ name: string; unique: number }>;
  assert.ok(indexes.some((index) => index.name === "research_fusion_proposals_status_idx"));
  assert.ok(indexes.some((index) => index.unique === 1), "normalized node pair must stay unique");
  assert.equal((database.prepare("SELECT MAX(version) AS version FROM schema_migrations").get() as { version: number }).version, LATEST_SCHEMA_VERSION);
  database.close();
});

test("migration v64 cleans legacy document explanation turns idempotently, invalidates search index, and blocks regenerating the initial explanation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-doc-explanation-v64-"));
  const databasePath = join(root, "clew.sqlite");
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  const seed = new SqliteStore(databasePath);
  await seed.init();
  const now = "2026-11-30T00:00:00.000Z";
  const session: ResearchSessionRecord = {
    id: "v64-doc-session",
    title: "2201.11903v6.pdf",
    status: "active",
    isFavorite: false,
    createdAt: now,
    updatedAt: now,
  };
  await seed.createResearchSession(session, "v64-doc-session-key");
  const rootNode = seed.getResearchNode(session.id)!;

  const seedDb = new DatabaseSync(databasePath);
  const snapshotId = "v64-snapshot";
  const attachmentId = "v64-attachment";
  const importTaskId = "v64-import-task";
  const docId = "v64-document";
  const selectionId = "v64-selection";
  const explanationId = "v64-explanation";
  const childId = "v64-child-codex";

  seedDb.prepare("INSERT INTO research_attachments (id, session_id, status, object_key, created_at, updated_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(attachmentId, session.id, "ready", "research-imports/v64", now, now, JSON.stringify({
      id: attachmentId, sessionId: session.id, fileName: "2201.11903v6.pdf", mimeType: "application/pdf",
      sizeBytes: 128, status: "ready", contentSnapshotId: snapshotId, createdAt: now, updatedAt: now,
    }));
  seedDb.prepare("INSERT INTO research_content_snapshots (id, session_id, attachment_id, created_at, record_json) VALUES (?, ?, ?, ?, ?)")
    .run(snapshotId, session.id, attachmentId, now, JSON.stringify({
      id: snapshotId, sessionId: session.id, attachmentId, title: "2201.11903v6.pdf",
      blocks: [{ id: "b1", ordinal: 0, text: "Codex enables emergent ability.", structureKind: "paragraph", anchor: { kind: "pdf" } }],
      createdAt: now,
    }));
  await seed.createResearchDocument({
    id: docId, sessionId: session.id, rootNodeId: rootNode.id, attachmentId, importTaskId,
    originalSnapshotId: snapshotId, currentSnapshotId: snapshotId, translationMode: "none",
    translationModel: {
      purpose: "chat",
      configurationSource: "injected_provider",
      configurationVersion: 1,
      provider: "mock",
      model: "chat",
      apiMode: "openai_chat_completions",
    },
    translationGeneration: 0, status: "ready",
    createdAt: now, updatedAt: now,
  });

  const selection: ResearchSelectionRecord = {
    id: selectionId,
    sessionId: session.id,
    nodeId: rootNode.id,
    anchor: { kind: "snapshot", contentSnapshotId: snapshotId, blockId: "b1", startOffset: 0, endOffset: 5, exact: "Codex" },
    text: "Codex",
    status: "active",
    createdAt: now,
    updatedAt: now,
  };
  await seed.saveResearchSelection(selection);

  const childNode: ResearchNodeRecord = {
    id: childId,
    sessionId: session.id,
    parentNodeId: rootNode.id,
    nodeKind: "focus",
    originSelectionId: selection.id,
    displayName: "Codex",
    termConcept: { name: "Codex", category: "concept", markerKind: "concept" },
    status: "active",
    createdAt: now,
    updatedAt: now,
  };
  // Legacy growExplanation shape: no termPreviewId on input/output, selectionReference present on input.
  const legacyInput: ResearchMessageRecord = {
    id: "v64-legacy-input",
    sessionId: session.id,
    nodeId: childId,
    role: "user",
    content: "解释文档片段「Codex」",
    status: "completed",
    contextEligible: false,
    selectionReference: { selectionId: selection.id },
    createdAt: now,
    updatedAt: now,
  };
  const legacyOutput: ResearchMessageRecord = {
    id: "v64-legacy-output",
    sessionId: session.id,
    nodeId: childId,
    role: "assistant",
    content: "Codex 是面向代码生成任务的语言模型。",
    status: "completed",
    createdAt: now,
    updatedAt: now,
  };
  const legacyTask: ResearchTaskRecord = {
    id: "v64-legacy-task",
    sessionId: session.id,
    nodeId: childId,
    inputMessageId: legacyInput.id,
    outputMessageId: legacyOutput.id,
    idempotencyKey: "v64-grow-codex",
    status: "completed",
    retryable: false,
    generationAttempt: 1,
    promptVersion: "term-preview-v16-shared-answer",
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  };
  await seed.createResearchChildNode(rootNode, childNode, selection, legacyInput, legacyOutput, legacyTask);

  await seed.saveResearchDocumentExplanation({
    id: explanationId,
    documentId: docId,
    sessionId: session.id,
    nodeId: rootNode.id,
    snapshotId,
    selectionId: selection.id,
    markerKey: `doc:${snapshotId}:b1:0:5:Codex`,
    marker: { text: "Codex", category: "concept", blockOrdinal: 0, startOffset: 0, endOffset: 5 },
    status: "completed",
    content: legacyOutput.content,
    retryable: false,
    model: {
      purpose: "chat",
      configurationSource: "injected_provider",
      configurationVersion: 1,
      provider: "mock",
      model: "chat",
      apiMode: "openai_chat_completions",
    },
    conceptNodeId: childId,
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  });

  // Build keyword search index before migration so the pseudo-question is indexed.
  const preSearch = createKeywordSearchModule({ reader: seed, searchStore: new SemanticSearchSqliteStore(seedDb) });
  assert.equal((await preSearch.search({ query: "解释文档片段" })).groups.length, 1);

  // Rewind schema_migrations to v63 so init() must execute v64.
  seedDb.exec("DELETE FROM schema_migrations WHERE version >= 64;");
  seedDb.close();
  seed.close();

  const migrated = new SqliteStore(databasePath);
  await migrated.init();

  const migratedInput = migrated.getResearchMessage(legacyInput.id)!;
  const migratedOutput = migrated.getResearchMessage(legacyOutput.id)!;
  assert.equal(migratedInput.termPreviewId, explanationId);
  assert.equal(migratedInput.selectionReference, undefined);
  assert.equal(migratedInput.content, "解释一下「Codex」。");
  assert.equal(migratedOutput.termPreviewId, explanationId);

  const research = new ResearchSessionService(migrated, { autoRunTasks: false, autoRunSubmittedTasks: false });
  await assert.rejects(
    () => research.regenerateTask(legacyTask.id),
    (error: unknown) => error instanceof ResearchValidationError && /Only the last answer/.test(error.message),
  );

  const checkDb = new DatabaseSync(databasePath);
  assert.equal((checkDb.prepare("SELECT MAX(version) AS version FROM schema_migrations").get() as { version: number }).version, LATEST_SCHEMA_VERSION);
  const invalidated = checkDb.prepare("SELECT source_key FROM semantic_search_index_generations").all() as Array<{ source_key: string }>;
  assert.ok(invalidated.length > 0 && invalidated.every((row) => row.source_key.startsWith("invalidated:")));
  const postSearch = createKeywordSearchModule({ reader: migrated, searchStore: new SemanticSearchSqliteStore(checkDb) });
  assert.deepEqual((await postSearch.search({ query: "解释文档片段" })).groups, []);

  // Replaying v64 must be idempotent.
  checkDb.exec("DELETE FROM schema_migrations WHERE version >= 64;");
  checkDb.close();
  await research.shutdown();
  migrated.close();

  const replayed = new SqliteStore(databasePath);
  await replayed.init();
  assert.equal(replayed.getResearchMessage(legacyInput.id)?.termPreviewId, explanationId);
  assert.equal(replayed.getResearchMessage(legacyInput.id)?.selectionReference, undefined);
  assert.equal(replayed.getResearchMessage(legacyOutput.id)?.termPreviewId, explanationId);
  replayed.close();
});

test("migration v65 rebuilds research_message_process_steps idempotently to allow stage and extensible kinds", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-process-steps-v65-"));
  const databasePath = join(root, "clew.sqlite");
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  const seed = new SqliteStore(databasePath);
  await seed.init();
  const now = "2026-12-01T00:00:00.000Z";
  await seed.createResearchSession(
    { id: "v65-session", title: "过程迁移", status: "active", isFavorite: false, createdAt: now, updatedAt: now },
    "v65-session-key",
  );
  const input: ResearchMessageRecord = {
    id: "v65-input",
    sessionId: "v65-session",
    nodeId: "v65-session",
    role: "user",
    content: "问题",
    status: "completed",
    createdAt: now,
    updatedAt: now,
  };
  const output: ResearchMessageRecord = {
    id: "v65-output",
    sessionId: "v65-session",
    nodeId: "v65-session",
    role: "assistant",
    content: "",
    status: "pending",
    createdAt: now,
    updatedAt: now,
  };
  const task: ResearchTaskRecord = {
    id: "v65-task",
    sessionId: "v65-session",
    nodeId: "v65-session",
    inputMessageId: input.id,
    outputMessageId: output.id,
    idempotencyKey: "v65-turn-key",
    status: "queued",
    retryable: false,
    promptVersion: "direct-chat-v23-static-prefix",
    createdAt: now,
    updatedAt: now,
  };
  await seed.createResearchTurn(seed.getResearchSession("v65-session")!, input, output, task);
  seed.claimResearchTask(task.id);
  await seed.upsertProcessStep(task.id, {
    id: "v65-existing-reasoning",
    seq: 0,
    kind: "reasoning",
    reasoningKind: "reasoning_content",
    text: "保留原有思考步骤",
    status: "completed",
    startedAt: now,
    completedAt: now,
  });
  seed.close();

  // Reconstruct the legacy v64 table with strict enum CHECK(kind IN (...)) and rewind to v64.
  const legacyDb = new DatabaseSync(databasePath);
  legacyDb.exec(`
    CREATE TABLE research_message_process_steps_v64 (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL REFERENCES research_messages(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL REFERENCES research_tasks(id) ON DELETE CASCADE,
      generation_attempt INTEGER NOT NULL CHECK(generation_attempt > 0),
      seq INTEGER NOT NULL CHECK(seq >= 0),
      kind TEXT NOT NULL CHECK(kind IN ('reasoning', 'commentary', 'tool_call', 'tool_result')),
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      record_json TEXT NOT NULL
    );
    INSERT INTO research_message_process_steps_v64
      SELECT id, message_id, task_id, generation_attempt, seq, kind, status, created_at, updated_at, record_json
      FROM research_message_process_steps;
    DROP TABLE research_message_process_steps;
    ALTER TABLE research_message_process_steps_v64 RENAME TO research_message_process_steps;
    CREATE INDEX research_message_process_steps_msg_idx
      ON research_message_process_steps(message_id, generation_attempt, seq);
    DELETE FROM schema_migrations WHERE version >= 65;
  `);
  assert.throws(() => {
    legacyDb.prepare(`
      INSERT INTO research_message_process_steps
        (id, message_id, task_id, generation_attempt, seq, kind, status, created_at, updated_at, record_json)
      VALUES ('blocked-stage', 'v65-output', 'v65-task', 1, 1, 'stage', 'completed', ?, ?, '{}')
    `).run(now, now);
  }, /CHECK constraint failed/i);
  legacyDb.close();

  const migrated = new SqliteStore(databasePath);
  await migrated.init();

  await migrated.upsertProcessStep(task.id, {
    id: "v65-stage-step",
    seq: 1,
    kind: "stage",
    stageKey: "verify_math",
    title: "核验推导步骤",
    summary: "2 / 2 项通过",
    status: "completed",
    items: [
      { id: "i1", label: "边界条件", status: "completed" },
      { id: "i2", label: "量纲一致", status: "completed" },
    ],
    artifacts: [{ id: "a1", kind: "code", title: "verify.py", language: "python", content: "assert 2 + 2 == 4" }],
    display: { category: "verify", icon: "check", activeLabel: "核验中", completedLabel: "核验完成", unit: "项" },
    startedAt: now,
    completedAt: now,
  });

  const steps = migrated.listMessageProcessSteps(output.id);
  assert.deepEqual(steps.map((s) => ({ id: s.id, kind: s.kind })), [
    { id: "v65-existing-reasoning", kind: "reasoning" },
    { id: "v65-stage-step", kind: "stage" },
  ]);

  const checkDb = new DatabaseSync(databasePath);
  assert.equal((checkDb.prepare("SELECT MAX(version) AS version FROM schema_migrations").get() as { version: number }).version, LATEST_SCHEMA_VERSION);
  const indexes = checkDb.prepare("PRAGMA index_list(research_message_process_steps)").all() as Array<{ name: string }>;
  assert.ok(indexes.some((index) => index.name === "research_message_process_steps_msg_idx"));
  // Custom non-empty kind succeeds; blank kind is rejected by CHECK(length(trim(kind)) > 0).
  checkDb.prepare(`
    INSERT INTO research_message_process_steps
      (id, message_id, task_id, generation_attempt, seq, kind, status, created_at, updated_at, record_json)
    VALUES ('v65-custom-kind', 'v65-output', 'v65-task', 1, 2, 'custom_extension', 'completed', ?, ?, '{}')
  `).run(now, now);
  assert.throws(() => {
    checkDb.prepare(`
      INSERT INTO research_message_process_steps
        (id, message_id, task_id, generation_attempt, seq, kind, status, created_at, updated_at, record_json)
      VALUES ('v65-blank-kind', 'v65-output', 'v65-task', 1, 3, '   ', 'completed', ?, ?, '{}')
    `).run(now, now);
  }, /CHECK constraint failed/i);

  // Replay v65 idempotently with stage/custom rows already present.
  checkDb.exec("DELETE FROM schema_migrations WHERE version >= 65;");
  checkDb.close();
  migrated.close();

  const replayed = new SqliteStore(databasePath);
  await replayed.init();
  assert.equal(replayed.listMessageProcessSteps(output.id).length, 3);
  // Deleting session still cascades via preserved foreign keys.
  assert.equal(await replayed.deleteResearchSession("v65-session"), true);
  assert.equal(replayed.listMessageProcessSteps(output.id).length, 0);
  replayed.close();
});

test("SqliteStore sets PRAGMA synchronous = NORMAL, prunes only delta events on terminal transitions, and persists failResearchImport retryable flag", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-s9-sqlite-pruning-"));
  const databasePath = join(root, "clew.sqlite");
  const store = new SqliteStore(databasePath);
  await store.init();
  let previewsToClose: ResearchTermPreviewService | undefined;
  t.after(async () => {
    await previewsToClose?.shutdown();
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  const db = (store as unknown as { database: DatabaseSync }).database;
  const syncRow = db.prepare("PRAGMA synchronous").get() as { synchronous: number };
  assert.equal(syncRow.synchronous, 1, "file-backed SqliteStore must configure PRAGMA synchronous = NORMAL (1)");

  const research = new ResearchSessionService(store, {
    autoRunTasks: false,
    autoRunSubmittedTasks: false,
    provider: {
      provider: "mock",
      model: "mock-model",
      supportsNativeWebSearch: true,
      async resolveTaskRoute() {
        return {
          provider: "mock",
          model: "mock-model",
          thinkingEnabled: true,
          nativeWebSearchSupported: true,
        };
      },
      async *generate() { yield ""; },
    },
  });
  const session = await research.createSession("D6 裁剪验证", randomUUID());

  // 1) research_task_events pruning for complete / fail / stop preserves non-delta telemetry & structural rows.
  for (const terminal of ["completed", "failed", "stopped"] as const) {
    const turn = await research.submitMessageToNode(session.id, `task-${terminal}`, randomUUID(), {
      webSearchMode: "required",
      thinkingEnabled: true,
    });
    const claimed = store.claimResearchTask(turn.task.id, "mock", "mock-model", "direct-chat-v1");
    assert.ok(claimed);
    const stepId = `step-${terminal}`;
    await store.upsertProcessStep(turn.task.id, {
      id: stepId,
      seq: 1,
      kind: "reasoning",
      status: "running",
      text: "",
      reasoningKind: "summary",
      startedAt: new Date().toISOString(),
    });
    await store.appendProcessStepDelta(turn.task.id, stepId, 1, "summary", "first thought ");
    await store.appendProcessStepDelta(turn.task.id, stepId, 2, "summary", "second thought");
    await store.upsertProcessStep(turn.task.id, {
      id: stepId,
      seq: 1,
      kind: "reasoning",
      status: "completed",
      text: "first thought second thought",
      reasoningKind: "summary",
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
    });
    await store.appendDirectChatActivity(turn.task.id, {
      stage: "requesting_model",
      status: "started",
      generationAttempt: 1,
      route: "provider_native",
      usedFallback: false,
      callCount: 0,
      sourceCount: 0,
      elapsedMs: 10,
    });
    await store.appendResearchTaskExecutionEvent(turn.task.id, {
      stage: "web_search",
      status: "completed",
      query: "q",
    });
    await store.appendWebSearchCall(turn.task.id, "provider_native", false, {
      id: `call-${terminal}`,
      status: "completed",
      query: "q",
    });
    await store.appendWebSearchCitation(
      turn.task.id,
      "provider_native",
      false,
      { id: `src-${terminal}`, title: "Source", url: "https://example.com" },
      { id: `cit-${terminal}`, sourceId: `src-${terminal}` },
    );
    await store.appendResearchTaskDelta(turn.task.id, "chunk-1 ");
    await store.appendResearchTaskDelta(turn.task.id, "chunk-2");

    if (terminal === "completed") {
      await store.completeResearchTask(turn.task.id, "stop");
    } else if (terminal === "failed") {
      await store.failResearchTask(store.getResearchTask(turn.task.id)!, { code: "provider_error", message: "boom" });
    } else {
      await store.stopResearchTask(turn.task.id);
    }

    const retainedTypes = store.listResearchTaskEvents(turn.task.id).map((event) => event.type);
    assert.equal(retainedTypes.includes("delta"), false);
    assert.equal(retainedTypes.includes("process_step_delta"), false);
    assert.ok(retainedTypes.includes("process_step"));
    assert.ok(retainedTypes.includes("activity"));
    assert.ok(retainedTypes.includes("execution"));
    assert.ok(retainedTypes.includes("search_call"));
    assert.ok(retainedTypes.includes("search_citation"));
    assert.ok(retainedTypes.includes(terminal));

    const sqlEventTypes = (db.prepare("SELECT event_type FROM research_task_events WHERE task_id = ?").all(turn.task.id) as Array<{ event_type: string }>)
      .map((row) => row.event_type);
    assert.equal(sqlEventTypes.includes("delta"), false);
    assert.equal(sqlEventTypes.includes("process_step_delta"), false);
  }

  // 2) research_term_preview_events pruning for complete / fail / stop keeps reset_body & terminal row.
  const selections = new ResearchSelectionService(store);
  const previews = new ResearchTermPreviewService(store, {
    research,
    parentChainContext: new ParentChainContextService(store),
    autoRunTasks: false,
    autoRunSubmittedTasks: false,
    recoverOnConstruct: false,
  });
  previewsToClose = previews;

  const baseTurn = await research.submitMessageToNode(session.id, "seed message", randomUUID(), {
    webSearchMode: "off",
    thinkingEnabled: false,
  });
  store.claimResearchTask(baseTurn.task.id, "mock", "mock-model", "direct-chat-v1");
  await store.appendResearchTaskDelta(baseTurn.task.id, "Alpha Transformer Scaling Beta");
  await store.completeResearchTask(baseTurn.task.id, "stop");
  const previewTargets = [
    { outcome: "completed" as const, text: "Alpha", startOffset: 0, endOffset: 5 },
    { outcome: "failed" as const, text: "Transformer", startOffset: 6, endOffset: 17 },
    { outcome: "stopped" as const, text: "Scaling", startOffset: 18, endOffset: 25 },
  ];
  for (const { outcome, text, startOffset, endOffset } of previewTargets) {
    const acceptedSelection = await selections.createSelection(session.id, {
      anchor: {
        kind: "message",
        messageId: baseTurn.outputMessage.id,
        blockOrdinal: 0,
        startOffset,
        endOffset,
        exact: text,
      },
    }, randomUUID());
    const acceptedPreview = await previews.startSelection(session.id, acceptedSelection.selection.id, randomUUID());
    const previewId = acceptedPreview.preview.id;
    const claimed = store.claimResearchTermPreview(previewId, "mock", "mock-model");
    assert.ok(claimed?.executionId);
    const execId = claimed.executionId!;
    await store.appendResearchTermPreviewThinkingDelta(previewId, "think-a", execId);
    await store.appendResearchTermPreviewDelta(previewId, "body-a", execId);
    await store.resetResearchTermPreviewContent(previewId, execId);
    await store.appendResearchTermPreviewThinkingDelta(previewId, "think-b", execId);
    await store.appendResearchTermPreviewDelta(previewId, "body-b", execId);

    if (outcome === "completed") {
      await store.completeResearchTermPreview(previewId, execId);
    } else if (outcome === "failed") {
      await store.failResearchTermPreview(store.getResearchTermPreview(previewId)!, { code: "provider_error", message: "boom" }, execId);
    } else {
      await store.stopResearchTermPreview(previewId);
    }

    const previewEvents = store.listResearchTermPreviewEvents(previewId).map((ev) => ev.type);
    assert.equal(previewEvents.includes("delta"), false);
    assert.equal(previewEvents.includes("thinking_delta"), false);
    assert.ok(previewEvents.includes("reset_body"));
    assert.ok(previewEvents.includes(outcome === "completed" ? "completed" : "failed"));
    const sqlTypes = (db.prepare("SELECT event_type FROM research_term_preview_events WHERE preview_id = ?").all(previewId) as Array<{ event_type: string }>)
      .map((row) => row.event_type);
    assert.equal(sqlTypes.includes("delta"), false);
    assert.equal(sqlTypes.includes("thinking_delta"), false);
  }

  // 3) failResearchImport supports explicit retryable = false while preserving default retryable = true.
  const now = new Date().toISOString();
  const makeImport = async (retryableFlag?: boolean): Promise<ResearchImportTaskRecord> => {
    const attachmentId = randomUUID();
    const taskId = randomUUID();
    await store.createResearchImport({
      id: attachmentId,
      sessionId: session.id,
      fileName: "doc.docx",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      size: 10,
      checksum: "sum",
      status: "processing",
      importTaskId: taskId,
      createdAt: now,
      updatedAt: now,
    }, {
      id: taskId,
      sessionId: session.id,
      attachmentId,
      idempotencyKey: randomUUID(),
      status: "queued",
      progress: { phase: "queued", completedUnits: 0, totalUnits: 1 },
      retryable: true,
      createdAt: now,
      updatedAt: now,
    }, `${attachmentId}.docx`);
    const claimedImport = store.claimResearchImportTask(taskId)!;
    if (retryableFlag === undefined) {
      await store.failResearchImport(claimedImport, { code: "parse_failed", message: "transient" });
    } else {
      await store.failResearchImport(claimedImport, { code: "parse_failed", message: "deterministic" }, retryableFlag);
    }
    return store.getResearchImportTask(taskId)!;
  };
  assert.equal((await makeImport(false)).retryable, false);
  assert.equal((await makeImport(undefined)).retryable, true);
});

test("S11 lightweight offset deltas keep 15 KB / 800-chunk writes O(N) and snapshots align snapshotSeq atomically", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-s11-store-"));
  const store = new SqliteStore(join(root, "clew.sqlite"));
  await store.init();
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  const research = new ResearchSessionService(store, { autoRunTasks: false, autoRunSubmittedTasks: false });
  const session = await research.createSession("S11 存储测试", randomUUID());
  const turn = await research.submitMessageToNode(session.id, "生成长文本", randomUUID(), {
    webSearchMode: "off",
    thinkingEnabled: false,
  });
  store.claimResearchTask(turn.task.id, "mock", "mock-model", "direct-chat-v1");

  // 1) 800 chunks totaling ~15 KB must write lightweight { offset, delta } rows (O(N), << 250 KB, zero embedded message).
  const chunk = "0123456789abcdefXYZ"; // 19 chars -> 800 * 19 = 15,200 chars
  for (let i = 0; i < 800; i += 1) {
    await store.appendResearchTaskDelta(turn.task.id, chunk);
  }
  const db = (store as unknown as { db(): { prepare(sql: string): { all(...v: unknown[]): unknown[]; get(...v: unknown[]): unknown } } }).db();
  const rawRows = db.prepare("SELECT sequence, data_json FROM research_task_events WHERE task_id = ? AND event_type = 'delta' ORDER BY sequence")
    .all(turn.task.id) as Array<{ sequence: number; data_json: string }>;
  assert.equal(rawRows.length, 800);
  const totalJsonBytes = rawRows.reduce((sum, row) => sum + Buffer.byteLength(row.data_json, "utf8"), 0);
  assert.ok(totalJsonBytes < 220_000, `expected O(N) delta storage < 220 KB, got ${totalJsonBytes} bytes`);

  const listed = store.listResearchTaskEvents(turn.task.id);
  assert.equal(listed.length, 800);
  assert.equal(listed[0]?.type, "delta");
  if (listed[0]?.type === "delta") {
    assert.equal(listed[0].offset, 0);
    assert.equal(listed[0].delta, chunk);
    assert.equal(Object.hasOwn(listed[0], "message"), false);
  }
  if (listed[799]?.type === "delta") {
    assert.equal(listed[799].offset, 799 * chunk.length);
    assert.equal(listed[799].delta, chunk);
  }

  // 2) Atomic task snapshot captures current content and exact MAX(sequence) in one transaction.
  const taskSnapshot = store.getResearchTaskSnapshot(turn.task.id)!;
  assert.ok(taskSnapshot);
  assert.equal(taskSnapshot.message.content.length, 800 * chunk.length);
  assert.equal(taskSnapshot.snapshotSeq, rawRows.at(-1)!.sequence);

  await store.completeResearchTask(turn.task.id, "stop");
  const terminalTaskSnapshot = store.getResearchTaskSnapshot(turn.task.id)!;
  const maxSeqAfterComplete = (db.prepare("SELECT COALESCE(MAX(sequence), 0) AS seq FROM research_task_events WHERE task_id = ?")
    .get(turn.task.id) as { seq: number }).seq;
  assert.equal(terminalTaskSnapshot.snapshotSeq, maxSeqAfterComplete);

  // 3) Term preview lightweight delta/thinking_delta (primary + expanding) + syncTermPreviewAnswer incremental & snapshot.
  const selections = new ResearchSelectionService(store);
  const previews = new ResearchTermPreviewService(store, {
    research,
    parentChainContext: new ParentChainContextService(store),
    autoRunTasks: false,
    autoRunSubmittedTasks: false,
    recoverOnConstruct: false,
  });
  const sel = await selections.createSelection(session.id, {
    anchor: { kind: "message", messageId: turn.outputMessage.id, blockOrdinal: 0, startOffset: 0, endOffset: 5, exact: "01234" },
  }, randomUUID());
  const acceptedPreview = await previews.startSelection(session.id, sel.selection.id, randomUUID());
  const previewId = acceptedPreview.preview.id;
  const claimedPreview = store.claimResearchTermPreview(previewId, "mock", "mock-model")!;
  const execId = claimedPreview.executionId!;
  await store.appendResearchTermPreviewThinkingDelta(previewId, "think-1|", execId);
  await store.appendResearchTermPreviewThinkingDelta(previewId, "think-2", execId);
  await store.appendResearchTermPreviewDelta(previewId, "ans-1|", execId);
  await store.appendResearchTermPreviewDelta(previewId, "ans-2", execId);

  const previewEvents = store.listResearchTermPreviewEvents(previewId);
  const thinkEvents = previewEvents.filter((ev) => ev.type === "thinking_delta");
  const bodyEvents = previewEvents.filter((ev) => ev.type === "delta");
  assert.equal(thinkEvents.length, 2);
  assert.equal(bodyEvents.length, 2);
  assert.deepEqual(
    thinkEvents.map((e) => (e.type === "thinking_delta" ? { target: e.target, offset: e.offset, delta: e.delta, hasPreview: Object.hasOwn(e, "preview") } : null)),
    [
      { target: "primary", offset: 0, delta: "think-1|", hasPreview: false },
      { target: "primary", offset: 8, delta: "think-2", hasPreview: false },
    ],
  );
  assert.deepEqual(
    bodyEvents.map((e) => (e.type === "delta" ? { target: e.target, offset: e.offset, delta: e.delta, hasPreview: Object.hasOwn(e, "preview") } : null)),
    [
      { target: "primary", offset: 0, delta: "ans-1|", hasPreview: false },
      { target: "primary", offset: 6, delta: "ans-2", hasPreview: false },
    ],
  );

  const previewSnapshot = store.getResearchTermPreviewSnapshot(previewId);
  assert.equal(previewSnapshot.snapshotSeq, previewEvents.at(-1)!.id);
  assert.equal(previewSnapshot.preview.content, "ans-1|ans-2");

  // Bind to child node before completion and verify syncTermPreviewAnswer emits lightweight delta & snapshot on reset.
  const childNode = await store.createResearchNode({
    id: randomUUID(),
    sessionId: session.id,
    parentNodeId: acceptedPreview.preview.nodeId,
    originSelectionId: sel.selection.id,
    displayName: "child",
    status: "active",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }, randomUUID());
  const childInputId = randomUUID();
  const childTaskId = randomUUID();
  const childMsgId = randomUUID();
  const ts = new Date().toISOString();
  await store.createResearchTurnForNode(
    childNode,
    { id: childInputId, sessionId: session.id, nodeId: childNode.id, role: "user", content: "q", status: "completed", createdAt: ts, updatedAt: ts },
    { id: childMsgId, sessionId: session.id, nodeId: childNode.id, role: "assistant", content: "ans-1|ans-2", status: "streaming", termPreviewId: previewId, createdAt: ts, updatedAt: ts },
    { id: childTaskId, sessionId: session.id, nodeId: childNode.id, inputMessageId: childInputId, outputMessageId: childMsgId, idempotencyKey: randomUUID(), status: "streaming", retryable: false, promptVersion: "direct-chat-v1", createdAt: ts, updatedAt: ts },
  );
  await store.bindResearchTermPreviewConcept(previewId, childNode.id);
  await store.appendResearchTermPreviewDelta(previewId, "|ans-3", execId);
  await store.resetResearchTermPreviewContent(previewId, execId);
  const childEvents = store.listResearchTaskEvents(childTaskId);
  const syncedDelta = childEvents.find((e) => e.type === "delta");
  assert.ok(syncedDelta && syncedDelta.type === "delta");
  assert.equal(syncedDelta.offset, 11);
  assert.equal(syncedDelta.delta, "|ans-3");
  assert.equal(Object.hasOwn(syncedDelta, "message"), false);
  const syncedResetSnapshot = childEvents.filter((e) => e.type === "snapshot").at(-1);
  assert.ok(syncedResetSnapshot && syncedResetSnapshot.type === "snapshot");
  assert.equal(syncedResetSnapshot.message.content, "");
  assert.equal(syncedResetSnapshot.snapshotSeq, syncedResetSnapshot.id);

  // Expanding mode delta/thinking_delta emits target: "expanding".
  await store.completeResearchTermPreview(previewId, execId);
  // 4) Import snapshot exposes atomic snapshotSeq matching MAX(sequence).
  const importAttachId = randomUUID();
  const importTaskId = randomUUID();
  await store.createResearchImport({
    id: importAttachId,
    sessionId: session.id,
    fileName: "a.txt",
    mimeType: "text/plain",
    size: 4,
    checksum: "abc",
    status: "processing",
    importTaskId,
    createdAt: ts,
    updatedAt: ts,
  }, {
    id: importTaskId,
    sessionId: session.id,
    attachmentId: importAttachId,
    idempotencyKey: randomUUID(),
    status: "queued",
    progress: { phase: "queued", completedUnits: 0, totalUnits: 1 },
    retryable: true,
    createdAt: ts,
    updatedAt: ts,
  }, `${importAttachId}.txt`);
  store.claimResearchImportTask(importTaskId);
  await store.updateResearchImportProgress(importTaskId, "parsing", 1, 2);
  const importEvents = store.listResearchImportTaskEvents(importTaskId);
  const importSnap = store.getResearchImportTaskSnapshot(importTaskId)!;
  assert.equal(importSnap.snapshotSeq, importEvents.at(-1)!.id);
  await previews.shutdown();
});

test("schema v65 -> v66 upgrade creates read-path indexes, prunes only non-active terminal deltas, and supports targeted queries", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-v66-migration-"));
  const databasePath = join(root, "clew.sqlite");
  const initial = new SqliteStore(databasePath);
  let migrated: SqliteStore | undefined;
  await initial.init();
  t.after(async () => {
    migrated?.close();
    await rm(root, { recursive: true, force: true });
  });

  const now = new Date().toISOString();
  const session: ResearchSessionRecord = {
    id: "v66-session",
    title: "v66 session",
    status: "active",
    isFavorite: false,
    createdAt: now,
    updatedAt: now,
  };
  await initial.createResearchSession(session, "v66-session-key");
  const node = initial.getResearchNode(session.id)!;

  const statuses: Array<ResearchTaskRecord["status"]> = ["completed", "failed", "stopped", "running", "queued", "paused", "streaming"];
  const taskIds: Record<string, string> = {};
  for (const status of statuses) {
    const inputId = `v66-in-${status}`;
    const outputId = `v66-out-${status}`;
    const taskId = `v66-task-${status}`;
    taskIds[status] = taskId;
    await initial.createResearchTurnForNode(
      node,
      { id: inputId, sessionId: session.id, nodeId: node.id, role: "user", content: `q-${status}`, status: "completed", createdAt: now, updatedAt: now },
      { id: outputId, sessionId: session.id, nodeId: node.id, role: "assistant", content: `a-${status}`, status: status === "queued" ? "pending" : status === "running" || status === "streaming" ? "streaming" : status, createdAt: now, updatedAt: now },
      { id: taskId, sessionId: session.id, nodeId: node.id, inputMessageId: inputId, outputMessageId: outputId, idempotencyKey: `key-${status}`, status: "completed", retryable: false, promptVersion: "direct-chat-v1", generationAttempt: 1, createdAt: now, updatedAt: now },
    );
  }

  const memTask = initial.memory!.enqueue({
    id: "v66-mem-1",
    source: {
      sessionId: session.id,
      nodeId: node.id,
      assistantMessageId: "v66-out-completed",
      assistantVersion: "av-1",
      assistantUpdatedAt: now,
      userMessageId: "v66-in-completed",
      userVersion: "uv-1",
      userUpdatedAt: now,
    },
    model: {
      purpose: "auxiliary",
      apiMode: "openai_chat_completions",
      configurationSource: "default_connection",
      configurationVersion: 1,
      provider: "deepseek",
      model: "deepseek-chat",
    },
    promptVersion: "memory-v1",
    status: "completed",
    createdAt: now,
    updatedAt: now,
  });

  await initial.upsertResearchTermMarkerTask({
    id: "v66-marker-1",
    sessionId: session.id,
    nodeId: node.id,
    messageId: "v66-out-completed",
    bodyVersionId: researchBodyVersionId("v66-out-completed", "a-completed"),
    generationAttempt: 1,
    attempts: 1,
    fullReviewRequested: true,
    status: "completed",
    retryable: false,
    processedBlockKeys: [],
    markers: [],
    createdAt: now,
    updatedAt: now,
  });

  for (let i = 0; i < 505; i += 1) {
    await initial.saveModelCall({
      id: `v66-mc-${i}`,
      workflowRunId: i < 2 ? taskIds.completed : `other-run-${i}`,
      provider: "deepseek",
      model: "deepseek-chat",
      purpose: "direct_chat",
      promptVersion: "v1",
      status: "completed",
      inputTokens: 10,
      outputTokens: 5,
      cacheHitTokens: 0,
      estimatedCostUsd: 0.001,
      costStatus: "estimated",
      latencyMs: 50,
      retryCount: 0,
      createdAt: now,
      completedAt: now,
    });
  }
  initial.close();

  // Downgrade DB back to v65 state and plant historical delta/thinking_delta rows.
  const raw = new DatabaseSync(databasePath);
  const insertTaskEvent = raw.prepare("INSERT INTO research_task_events (task_id, event_type, created_at, data_json) VALUES (?, ?, ?, ?)");
  const updateTaskStatus = raw.prepare("UPDATE research_tasks SET status = ? WHERE id = ?");
  for (const status of statuses) {
    const taskId = taskIds[status]!;
    updateTaskStatus.run(status, taskId);
    insertTaskEvent.run(taskId, "delta", now, JSON.stringify({ taskId, messageId: `v66-out-${status}`, delta: "d", offset: 0, updatedAt: now }));
    insertTaskEvent.run(taskId, "process_step_delta", now, JSON.stringify({ taskId, stepId: "s1", seq: 0, reasoningKind: "summary", delta: "r" }));
    insertTaskEvent.run(taskId, "activity", now, JSON.stringify({ activity: { stage: "requesting_model", status: "started", generationAttempt: 1, route: "disabled", usedFallback: false, callCount: 0, sourceCount: 0, elapsedMs: 1 } }));
    insertTaskEvent.run(taskId, "execution", now, JSON.stringify({ execution: { stage: "drafting", status: "completed" } }));
  }

  const selCompleted = { id: "v66-sel-1", sessionId: session.id, nodeId: node.id, messageId: "v66-out-completed", text: "term", blockOrdinal: 0, startOffset: 0, endOffset: 4, anchor: { kind: "message" }, status: "active", createdAt: now, updatedAt: now };
  const selExpanding = { ...selCompleted, id: "v66-sel-2" };
  const selRunning = { ...selCompleted, id: "v66-sel-3" };
  for (const sel of [selCompleted, selExpanding, selRunning]) {
    raw.prepare("INSERT INTO research_selections (id, session_id, node_id, status, created_at, updated_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(sel.id, session.id, node.id, "active", now, now, JSON.stringify(sel));
  }
  const insertPreview = raw.prepare("INSERT INTO research_term_previews (id, session_id, node_id, message_id, selection_id, marker_key, idempotency_key, status, content, retryable, prompt_version, created_at, updated_at, record_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  insertPreview.run("v66-prev-done", session.id, node.id, "v66-out-completed", "v66-sel-1", "mk-1", "ik-1", "completed", "done", 0, "term-preview-v1", now, now, JSON.stringify({ id: "v66-prev-done", status: "completed" }));
  insertPreview.run("v66-prev-expanding", session.id, node.id, "v66-out-completed", "v66-sel-2", "mk-2", "ik-2", "completed", "compact", 0, "term-preview-v1", now, now, JSON.stringify({ id: "v66-prev-expanding", status: "completed", expanding: { status: "running", content: "exp" } }));
  insertPreview.run("v66-prev-running", session.id, node.id, "v66-out-completed", "v66-sel-3", "mk-3", "ik-3", "running", "part", 0, "term-preview-v1", now, now, JSON.stringify({ id: "v66-prev-running", status: "running" }));

  const insertPreviewEvent = raw.prepare("INSERT INTO research_term_preview_events (preview_id, event_type, created_at, data_json) VALUES (?, ?, ?, ?)");
  for (const pid of ["v66-prev-done", "v66-prev-expanding", "v66-prev-running"]) {
    insertPreviewEvent.run(pid, "delta", now, JSON.stringify({ previewId: pid, delta: "x", offset: 0, updatedAt: now }));
    insertPreviewEvent.run(pid, "thinking_delta", now, JSON.stringify({ previewId: pid, delta: "t", offset: 0, updatedAt: now }));
    insertPreviewEvent.run(pid, "snapshot", now, JSON.stringify({ preview: { id: pid } }));
  }

  raw.exec(`
    DROP INDEX IF EXISTS research_task_events_task_type_seq_idx;
    DROP INDEX IF EXISTS memory_tasks_node_idx;
    DELETE FROM schema_migrations WHERE version >= 66;
  `);
  raw.close();

  const migratedStore = new SqliteStore(databasePath);
  migrated = migratedStore;
  await migratedStore.init();

  assert.equal(LATEST_SCHEMA_VERSION, 66);
  const check = (migratedStore as unknown as { db(): DatabaseSync }).db();
  assert.equal((check.prepare("SELECT MAX(version) AS version FROM schema_migrations").get() as { version: number }).version, 66);
  const taskEventIndexes = (check.prepare("PRAGMA index_list(research_task_events)").all() as Array<{ name: string }>).map((row) => row.name);
  assert.ok(taskEventIndexes.includes("research_task_events_task_type_seq_idx"));
  const memoryTaskIndexes = (check.prepare("PRAGMA index_list(memory_tasks)").all() as Array<{ name: string }>).map((row) => row.name);
  assert.ok(memoryTaskIndexes.includes("memory_tasks_node_idx"));

  for (const terminal of ["completed", "failed", "stopped"] as const) {
    const types = migratedStore.listResearchTaskEvents(taskIds[terminal]!).map((event) => event.type);
    assert.equal(types.includes("delta"), false, `${terminal} must purge delta`);
    assert.equal(types.includes("process_step_delta"), false, `${terminal} must purge process_step_delta`);
    assert.ok(types.includes("activity") && types.includes("execution"), `${terminal} retains non-delta events`);
  }
  for (const nonTerminal of ["running", "queued", "paused", "streaming"] as const) {
    const types = migratedStore.listResearchTaskEvents(taskIds[nonTerminal]!).map((event) => event.type);
    assert.ok(types.includes("delta"), `${nonTerminal} must preserve delta`);
    assert.ok(types.includes("process_step_delta"), `${nonTerminal} must preserve process_step_delta`);
    assert.ok(types.includes("activity") && types.includes("execution"));
  }

  assert.deepEqual(
    migratedStore.listResearchTermPreviewEvents("v66-prev-done").map((e) => e.type),
    ["snapshot"],
  );
  assert.deepEqual(
    migratedStore.listResearchTermPreviewEvents("v66-prev-expanding").map((e) => e.type),
    ["delta", "thinking_delta", "snapshot"],
  );
  assert.deepEqual(
    migratedStore.listResearchTermPreviewEvents("v66-prev-running").map((e) => e.type),
    ["delta", "thinking_delta", "snapshot"],
  );

  // Verify targeted v66 read methods and >500 ID chunking.
  assert.deepEqual(
    migratedStore.listResearchTaskEventsByTypes(taskIds.running!, ["execution", "activity"]).map((e) => e.type),
    ["activity", "execution"],
  );
  assert.deepEqual(migratedStore.listResearchTaskEventsByTypes(taskIds.running!, []), []);
  assert.deepEqual(migratedStore.listMemoryTaskIdsByNode(node.id), [memTask.id]);
  assert.deepEqual(migratedStore.listResearchTermMarkerTasksByMessageIds(["v66-out-completed", "v66-out-completed", "missing"]).map((t) => t.id), ["v66-marker-1"]);
  const manyIds = Array.from({ length: 505 }, (_, idx) => (idx < 2 ? taskIds.completed! : `other-run-${idx}`));
  assert.equal(migratedStore.listModelCallsByWorkflowRunIds(manyIds).length, 505);
  assert.equal(migratedStore.listModelCallsByWorkflowRunIds([taskIds.completed!, taskIds.completed!]).length, 2);
});
