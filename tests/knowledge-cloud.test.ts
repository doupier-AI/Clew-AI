import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CaptureService, SqliteStore, KnowledgeCloudService, layoutKnowledgeCloud, LocalAuth, createApiServer, type KnowledgeCloudProvider } from "@clew/api";
import { parseCloudGrouping, type CloudGroupingInput } from "@clew/model-gateway";
import { KNOWLEDGE_CLOUD_OVERVIEW_DIRECTION, type KnowledgeUnit, type KnowledgeCloudView } from "@clew/capture-contracts";
import { listenOnFetchSafePort } from "./test-http-server.js";

const unit = (id: string): KnowledgeUnit => ({ id, version: "v1", title: id, summary: `关于 ${id} 的已保存理解`, status: "active", taskId: `task:${id}`, promptVersion: "fixture", createdAt: "2026-11-06T00:00:00Z",
  source: { sessionId: "fixture", nodeId: "fixture", assistantMessageId: "a", assistantVersion: "a1", assistantUpdatedAt: "a1", userMessageId: "u", userVersion: "u1", userUpdatedAt: "u1" } });
const oneGroup: KnowledgeCloudProvider["group"] = async input => JSON.stringify({ groups: input.knowledge.length ? [{ id: input.previousGroups[0]?.id ?? null, title: "同一学习主题", knowledgeIds: input.knowledge.map(item => item.id) }] : [], links: [] });
async function fixture(t: TestContext, group = oneGroup) {
  const root = await mkdtemp(join(tmpdir(), "clew-cloud-"));
  const file = join(root, "clew.sqlite"), store = new SqliteStore(file); await store.init();
  const cloud = new KnowledgeCloudService(store, { group });
  const add = (...ids: string[]) => {
    const db = new DatabaseSync(file);
    for (const id of ids) db.prepare("INSERT INTO memory_knowledge (id,task_id,node_id,status,record_json) VALUES (?,?,?,'active',?)").run(id, `task:${id}`, "fixture", JSON.stringify(unit(id)));
    db.close();
  };
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  return { store, cloud, add, root };
}

test("grouping requires a complete partition, valid existing identities and nonempty themes", () => {
  const input: CloudGroupingInput = { knowledge: [unit("a"), unit("b")], previousGroups: [{ id: "existing", title: "主题", knowledgeIds: ["a"] }] };
  assert.deepEqual(parseCloudGrouping('{"groups":[{"id":"existing","title":"主题","knowledgeIds":["a","b"]}],"links":[]}', input).groups[0]?.knowledgeIds, ["a", "b"]);
  for (const groups of [
    [{ id: null, title: "x", knowledgeIds: ["a"] }], [{ id: null, title: "x", knowledgeIds: ["a", "a", "b"] }],
    [{ id: null, title: "x", knowledgeIds: ["a", "b", "invented"] }], [{ id: "invented", title: "x", knowledgeIds: ["a", "b"] }],
    [{ id: null, title: "", knowledgeIds: ["a", "b"] }],
  ]) assert.throws(() => parseCloudGrouping(JSON.stringify({ groups, links: [] }), input));
});

test("semantic links must name distinct saved nodes; same-group membership never invents links", () => {
  const input: CloudGroupingInput = { knowledge: [unit("a"), unit("b"), unit("c")], previousGroups: [] };
  const groups = [{ id: null, title: "主题", knowledgeIds: ["a", "b", "c"] }];
  const parse = (links: unknown) => parseCloudGrouping(JSON.stringify({ groups, links }), input);
  assert.deepEqual(parse([]).links, []);
  assert.deepEqual(parse([{ sourceId: "a", targetId: "b", strength: "strong" }]).links, [{ sourceId: "a", targetId: "b", strength: "strong" }]);
  assert.equal(parse([{ sourceId: "a", targetId: "b", strength: "related" }]).links[0]?.strength, "related");
  for (const strength of [undefined, "weak", 0.8]) assert.throws(() => parse([{ sourceId: "a", targetId: "b", strength }]), "requires a discrete supported relation strength");
  for (const links of [undefined, [{ sourceId: "a", targetId: "a" }], [{ sourceId: "a", targetId: "missing" }],
    [{ sourceId: "a", targetId: "b", strength: "strong" }, { sourceId: "b", targetId: "a", strength: "strong" }]]) assert.throws(() => parse(links));
});

test("cached semantic links survive restart and disappear immediately when an endpoint is forgotten", async t => {
  const h = await fixture(t, async input => JSON.stringify({ ...JSON.parse(await oneGroup(input, "test")),
    links: input.knowledge.length === 3 ? [{ sourceId: "a", targetId: "b", strength: "strong" }] : []
  }));
  h.add("a", "b", "c");
  assert.deepEqual(h.cloud.view().links, []);
  await h.cloud.refresh();
  assert.deepEqual(h.cloud.view().links, [{ sourceId: "a", targetId: "b", strength: "strong" }]);
  const resumed = new KnowledgeCloudService(h.store, { group: async () => { throw new Error("must not rerun"); } });
  assert.deepEqual(resumed.view().links, h.cloud.view().links);
  h.store.memory.forget("a");
  assert.deepEqual(h.cloud.view().links, []);
  await h.cloud.refresh();
  assert.deepEqual(h.cloud.view().links, []);
});

test("small, multi-topic and dense layouts are compact and have no overlapping nodes or clouds", () => {
  for (const sizes of [[1], [1, 1, 1], [8, 12, 5], [100]]) {
    const groups = sizes.map((size, i) => ({ id: `g${i}`, title: `主题${i}`, knowledgeIds: Array.from({ length: size }, (_, j) => `n${i}-${j}`) }));
    const layout = layoutKnowledgeCloud(groups);
    assert.equal(layout.nodes.length, sizes.reduce((a, b) => a + b, 0));
    for (const [i, a] of layout.nodes.entries()) for (const b of layout.nodes.slice(i + 1)) assert.ok(Math.hypot(...a.position.map((v, k) => v - b.position[k]!)) > 1.3, "node solids must not intersect");
    for (const [i, a] of layout.groups.entries()) for (const b of layout.groups.slice(i + 1)) assert.ok(Math.hypot(...a.center.map((value, axis) => value - b.center[axis]!)) > a.radius + b.radius, "unrelated semantic volumes stay separated in three dimensions");
    if (sizes.reduce((a, b) => a + b, 0) <= 3) assert.ok(Math.max(...layout.nodes.map(node => Math.hypot(...node.position))) < 12, "few nodes must not scatter into a huge space");
    assert.deepEqual(layoutKnowledgeCloud(groups), layout, "unchanged input must not randomize the layout");
  }
});

test("both topic centers and their members occupy depth instead of the overview plane", () => {
  const groups = Array.from({ length: 5 }, (_, i) => ({ id: `g${i}`, title: `主题${i}`, knowledgeIds: Array.from({ length: 12 }, (_, j) => `n${i}-${j}`) }));
  const layout = layoutKnowledgeCloud(groups);
  const normal = KNOWLEDGE_CLOUD_OVERVIEW_DIRECTION.map(value => value / Math.hypot(...KNOWLEDGE_CLOUD_OVERVIEW_DIRECTION));
  const depthRange = (points: number[][]) => {
    const depths = points.map(point => point.reduce((sum, value, axis) => sum + value * normal[axis]!, 0));
    return Math.max(...depths) - Math.min(...depths);
  };
  assert.ok(depthRange(layout.groups.map(group => group.center)) > 10, "topic centers cannot share the camera-facing plane");
  for (const group of layout.groups) {
    const points = layout.nodes.filter(node => node.groupId === group.id).map(node => node.position);
    assert.ok(depthRange(points) > 3.6, "each topic has foreground and background members");
    for (let axis = 0; axis < 3; axis++) assert.ok(Math.max(...points.map(point => point[axis]!)) - Math.min(...points.map(point => point[axis]!)) > 3.6);
  }
});

test("relationship strength tightens related nodes while cross-topic connections bring volumes closer", () => {
  const group = { id: "a", title: "学习主题", knowledgeIds: ["a0", "a1", "a2", "a3", "a4", "a5"] };
  const strong = layoutKnowledgeCloud([group], undefined, [{ sourceId: "a0", targetId: "a1", strength: "strong" }]);
  const related = layoutKnowledgeCloud([group], undefined, [{ sourceId: "a0", targetId: "a1", strength: "related" }]);
  const pairDistance = (layout: typeof strong) => {
    const a = layout.nodes.find(node => node.knowledgeId === "a0")!, b = layout.nodes.find(node => node.knowledgeId === "a1")!;
    return Math.hypot(...a.position.map((value, axis) => value - b.position[axis]!));
  };
  assert.ok(pairDistance(strong) < pairDistance(related) * 0.8);
  for (const [i, a] of strong.nodes.entries()) for (const b of strong.nodes.slice(i + 1)) assert.ok(Math.hypot(...a.position.map((v, k) => v - b.position[k]!)) > 1.3);
  const other = { id: "b", title: "另一个主题", knowledgeIds: ["b0", "b1", "b2", "b3", "b4", "b5"] };
  const separated = layoutKnowledgeCloud([group, other]);
  const connected = layoutKnowledgeCloud([group, other], undefined, [{ sourceId: "a0", targetId: "b0", strength: "related" }]);
  const gap = (layout: typeof strong) => Math.hypot(...layout.groups[0]!.center.map((v, i) => v - layout.groups[1]!.center[i]!)) - layout.groups[0]!.radius - layout.groups[1]!.radius;
  assert.ok(gap(connected) < gap(separated));
  assert.ok(gap(connected) > 0, "linked groups remain distinct volumes");
});

test("adding knowledge preserves existing positions; deleting most knowledge compacts the remaining cloud", () => {
  const ids = Array.from({ length: 30 }, (_, i) => `n${i}`);
  const original = layoutKnowledgeCloud([{ id: "topic", title: "主题", knowledgeIds: ids }]);
  const expanded = layoutKnowledgeCloud([{ id: "topic", title: "主题", knowledgeIds: [...ids, "new"] }], original);
  for (const node of original.nodes) assert.deepEqual(expanded.nodes.find(item => item.knowledgeId === node.knowledgeId)?.position, node.position);
  const compact = layoutKnowledgeCloud([{ id: "topic", title: "主题", knowledgeIds: ["n29"] }], expanded);
  assert.deepEqual(compact.nodes[0]?.position, [0, 0, 0]);
});

test("grouping is cached across restart, uses new knowledge once and retains saved identities", async t => {
  const inputs: CloudGroupingInput[] = [];
  const h = await fixture(t, async input => { inputs.push(input); return oneGroup(input, "test"); });
  assert.equal(h.cloud.view().status, "empty"); assert.equal(inputs.length, 0);
  h.add("a", "b"); assert.equal(h.cloud.view().status, "updating"); await h.cloud.refresh();
  const ready = h.cloud.view(); assert.equal(ready.status, "ready"); assert.equal(inputs.length, 1);
  const resumed = new KnowledgeCloudService(h.store, { group: async () => { throw new Error("must not rerun"); } });
  assert.deepEqual(resumed.view(), ready);
  h.add("c"); h.cloud.view(); await h.cloud.refresh();
  const added = h.cloud.view(); assert.equal(added.nodes.length, 3); assert.equal(inputs.length, 2);
  assert.equal(added.groups[0]?.id, ready.groups[0]?.id);
  for (const node of ready.nodes) assert.deepEqual(added.nodes.find(item => item.knowledgeId === node.knowledgeId)?.position, node.position);
  assert.equal(h.store.memory.list().length, 3, "grouping must not change knowledge");
});

test("forgotten knowledge disappears during in-flight grouping and cannot be restored by its result", async t => {
  let finish!: (value: string) => void;
  const wait = new Promise<string>(resolve => { finish = resolve; });
  let calls = 0;
  const h = await fixture(t, input => ++calls === 1 ? wait : oneGroup(input, "test"));
  h.add("a", "b"); h.cloud.view(); const pending = h.cloud.refresh();
  h.store.memory.forget("a"); assert.deepEqual(h.cloud.view().nodes.map(node => node.knowledgeId), ["b"]);
  finish('{"groups":[{"id":null,"title":"主题","knowledgeIds":["a","b"]}],"links":[{"sourceId":"a","targetId":"b","strength":"strong"}]}'); await pending;
  h.cloud.view(); await h.cloud.refresh();
  assert.equal(h.cloud.view().status, "ready"); assert.deepEqual(h.cloud.view().nodes.map(node => node.knowledgeId), ["b"]);
  assert.deepEqual(h.cloud.view().links, []);
  assert.equal(h.store.memory.get("a")?.status, "forgotten");
});

test("invalid output is a visible failure with explicit retry; polling does not repeatedly spend model calls", async t => {
  let broken = true, calls = 0;
  const h = await fixture(t, input => { calls++; return broken ? Promise.resolve("invalid json") : oneGroup(input, "test"); });
  h.add("a"); h.cloud.view(); await h.cloud.refresh();
  assert.equal(h.cloud.view().status, "failed"); assert.equal(h.cloud.view().error, "invalid_output");
  assert.equal(h.cloud.view().groups[0]?.id, "pending"); assert.equal(calls, 1);
  broken = false; h.cloud.view(true); await h.cloud.refresh(); assert.equal(h.cloud.view().status, "ready"); assert.equal(calls, 2);
});

test("cloud HTTP uses ordinary local auth and never returns forgotten knowledge", async t => {
  const h = await fixture(t); h.add("visible", "forgotten"); h.store.memory.forget("forgotten");
  const service = new CaptureService(h.store, join(h.root, "artifacts"), undefined, { knowledgeCloudProvider: { group: oneGroup }, autoRunResearchTasks: false });
  const auth = new LocalAuth(h.store); await auth.registerTrustedToken("cloud-test-token", "test");
  const server = createApiServer(service, auth), port = await listenOnFetchSafePort(server), origin = `http://127.0.0.1:${port}`;
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  assert.equal((await fetch(`${origin}/v1/memory/cloud`)).status, 401);
  const response = await fetch(`${origin}/v1/memory/cloud`, { headers: { authorization: "Bearer cloud-test-token" } });
  assert.equal(response.status, 200); const initial = await response.json() as KnowledgeCloudView;
  assert.deepEqual(initial.nodes.map(node => node.knowledgeId), ["visible"]);
  await service.knowledgeCloud.refresh();
  const saved = service.knowledgeCloud.view(); assert.equal(saved.status, "ready"); assert.equal(saved.nodes.length, 1);
});

test("partial deletion retains surviving anchors when majority remains and compacts on massive shrinkage", () => {
  const ids = Array.from({ length: 10 }, (_, i) => `k${i}`);
  const initial = layoutKnowledgeCloud([
    { id: "g1", title: "主题一", knowledgeIds: ids.slice(0, 5) },
    { id: "g2", title: "主题二", knowledgeIds: ids.slice(5) },
  ]);
  const partialRemoved = layoutKnowledgeCloud([
    { id: "g1", title: "主题一", knowledgeIds: ["k0", "k1", "k2", "k3"] },
    { id: "g2", title: "主题二", knowledgeIds: ["k5", "k6", "k7", "k8", "k9", "k10"] },
  ], initial);
  for (const id of ["k0", "k1", "k2", "k3", "k5", "k6", "k7", "k8", "k9"]) {
    assert.deepEqual(
      partialRemoved.nodes.find(n => n.knowledgeId === id)?.position,
      initial.nodes.find(n => n.knowledgeId === id)?.position,
    );
  }
  const massiveShrink = layoutKnowledgeCloud([{ id: "g1", title: "主题一", knowledgeIds: ["k0", "k5"] }], initial);
  assert.notDeepEqual(
    massiveShrink.nodes.find(n => n.knowledgeId === "k5")?.position,
    initial.nodes.find(n => n.knowledgeId === "k5")?.position,
  );
});

test("failure cooldown skips model calls until cooldown expires, then retries automatically", async t => {
  let nowMs = 1_000_000;
  let calls = 0;
  let shouldFail = true;
  const h = await fixture(t);
  const cloud = new KnowledgeCloudService(
    h.store,
    {
      group: async input => {
        calls++;
        return shouldFail ? "not-json" : oneGroup(input, "test");
      },
    },
    { failureRetryCooldownMs: 60_000, now: () => nowMs },
  );
  h.add("a", "b");
  assert.equal(cloud.view().status, "updating");
  await cloud.refresh();
  assert.equal(cloud.view().status, "failed");
  assert.equal(calls, 1);

  nowMs += 30_000;
  assert.equal(cloud.view().status, "failed");
  assert.equal(calls, 1);

  shouldFail = false;
  nowMs += 31_000;
  assert.equal(cloud.view().status, "updating");
  await cloud.refresh();
  assert.equal(cloud.view().status, "ready");
  assert.equal(calls, 2);
});

test("knowledge added during in-flight grouping triggers automatic follow-up pass", async t => {
  let resolveFirst!: (value: string) => void;
  let calls = 0;
  const h = await fixture(t, input => {
    calls++;
    if (calls === 1) return new Promise<string>(resolve => { resolveFirst = resolve; });
    return oneGroup(input, "test");
  });
  h.add("a");
  assert.equal(h.cloud.view().status, "updating");
  const running = h.cloud.refresh();
  h.add("b");
  resolveFirst(JSON.stringify({ groups: [{ id: null, title: "主题", knowledgeIds: ["a"] }], links: [] }));
  await running;
  assert.equal(calls, 2);
  assert.equal(h.cloud.view().status, "ready");
  assert.deepEqual(h.cloud.view().nodes.map(n => n.knowledgeId).sort(), ["a", "b"]);
});

test("grouping splits oversized knowledge sets into bounded batches and isolates overflow safely", async t => {
  const batchSizes: number[] = [];
  const h = await fixture(t);
  const cloud = new KnowledgeCloudService(
    h.store,
    {
      group: async input => {
        batchSizes.push(input.knowledge.length);
        return oneGroup(input, "test");
      },
    },
    { maxGroupingBatchUnits: 2, maxGroupingUnitsTotal: 4 },
  );
  h.add("u1", "u2", "u3", "u4", "u5");
  await cloud.refresh();
  const view = cloud.view();
  assert.equal(view.status, "ready");
  assert.deepEqual(batchSizes, [2, 2]);
  assert.equal(view.nodes.length, 5);
  const overflow = view.groups.find(g => g.id === "overflow");
  assert.ok(overflow && overflow.knowledgeIds.length === 1);
  assert.deepEqual(view.groups.flatMap(g => g.knowledgeIds).sort(), ["u1", "u2", "u3", "u4", "u5"]);
});
