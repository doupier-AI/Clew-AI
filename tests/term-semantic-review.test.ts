import assert from "node:assert/strict";
import test from "node:test";
import { ModelGateway, type ModelProviderRequest } from "@clew/model-gateway";

const input = { phase: "full" as const, blocks: [{ ordinal: 0, text: "方差解释分散。方差也解释波动。" }], coveredTerms: ["方差"], nodeDepth: 12,
  conceptPath: ["方差"], currentQuestion: "解释方差", concepts: [], entities: [], userContext: { interests: [], knownKnowledge: [] } };
const entities = [{ entityId: "variance", markerKind: "concept", name: "方差", aliases: [], category: "concept", description: "离散程度",
  mentions: [{ blockOrdinal: 0, text: "方差", suffix: "解释分散。" }, { blockOrdinal: 0, text: "方差", suffix: "也解释波动。" }] }];

test("extraction returns every raw proposal from one call without a semantic review", async () => {
  const requests: ModelProviderRequest[] = [];
  const raw = JSON.stringify({ entities });
  const gateway = new ModelGateway({ name: "extraction", async complete(request) {
    requests.push(request); return { model: "extraction", content: raw };
  } });
  assert.equal(await gateway.extractTermMarkers(input), raw);
  assert.equal(requests.length, 1);
  const sent = JSON.parse(requests[0]!.prompt.split("\n\n输入：").at(-1)!);
  assert.deepEqual(sent, { phase: input.phase, blocks: input.blocks, conceptPath: input.conceptPath,
    currentQuestion: input.currentQuestion, markerPreferences: { concept: true, insight: false } });
  assert.match(requests[0]!.prompt, /定位 name 与 aliases 的全部有效出现位置/);
  assert.match(requests[0]!.prompt, /不同分组的位置不得重叠/);
  assert.match(requests[0]!.prompt, /subject=true/);
  assert.equal(requests[0]!.thinking, false);
  assert.doesNotMatch(requests[0]!.prompt, /最多选择|term_marker_semantic_review|addedValue|currentTopicNames/);
});

test("empty extraction is returned once and disabled types need no model request", async () => {
  let calls = 0;
  const gateway = new ModelGateway({ name: "extraction", async complete() { calls++; return { model: "extraction", content: '{"entities":[]}' }; } });
  assert.equal(await gateway.extractTermMarkers(input), '{"entities":[]}');
  assert.equal(calls, 1);
  await gateway.extractTermMarkers({ ...input, markerPreferences: { concept: false, insight: false } });
  assert.equal(calls, 1);
});

test("provider-reported truncated extraction still fails before registration", async () => {
  for (const finishReason of ["length", "max_tokens"]) {
    const gateway = new ModelGateway({ name: "extraction", async complete() {
      return { model: "extraction", content: JSON.stringify({ entities }), finishReason };
    } });
    await assert.rejects(gateway.extractTermMarkers(input), /truncated/);
  }
});
