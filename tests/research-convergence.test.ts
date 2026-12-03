import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_RESEARCH_CONVERGENCE_BOUNDS,
  RESEARCH_CONVERGENCE_REDUCE_AT_DEPTH,
  RESEARCH_CONVERGENCE_STOP_AT_DEPTH,
  resolveResearchConvergence,
  selectResearchTermMarkers,
} from "@clew/capture-contracts";
import { TermDetectionService } from "@clew/api";
import { formatResearchParentChainContext } from "@clew/model-gateway";

test("research convergence resolves below, at, and above depth/length thresholds", () => {
  const bounds = DEFAULT_RESEARCH_CONVERGENCE_BOUNDS;

  assert.equal(resolveResearchConvergence({ nodeDepth: RESEARCH_CONVERGENCE_REDUCE_AT_DEPTH - 1, contentLength: 500 }).termDensity, "full");
  assert.equal(resolveResearchConvergence({ nodeDepth: RESEARCH_CONVERGENCE_REDUCE_AT_DEPTH, contentLength: 500 }).termDensity, "reduced");
  assert.equal(resolveResearchConvergence({ nodeDepth: RESEARCH_CONVERGENCE_REDUCE_AT_DEPTH + 1, contentLength: 500 }).termDensity, "reduced");
  assert.equal(resolveResearchConvergence({ nodeDepth: RESEARCH_CONVERGENCE_REDUCE_AT_DEPTH, contentLength: 40 }).termDensity, "reduced");
  assert.equal(resolveResearchConvergence({ nodeDepth: RESEARCH_CONVERGENCE_REDUCE_AT_DEPTH + 1, contentLength: 40 }).termDensity, "reduced");
  assert.equal(resolveResearchConvergence({ nodeDepth: 1, contentLength: bounds.reduceAtContentCharacters - 1 }).termDensity, "full");
  assert.equal(resolveResearchConvergence({ nodeDepth: 1, contentLength: bounds.reduceAtContentCharacters }).termDensity, "reduced");
  assert.equal(resolveResearchConvergence({ nodeDepth: 1, contentLength: bounds.reduceAtContentCharacters + 1 }).termDensity, "reduced");

  assert.equal(resolveResearchConvergence({ nodeDepth: RESEARCH_CONVERGENCE_STOP_AT_DEPTH - 1, contentLength: 500 }).termDensity, "reduced");
  assert.equal(resolveResearchConvergence({ nodeDepth: RESEARCH_CONVERGENCE_STOP_AT_DEPTH, contentLength: 500 }).termDensity, "stopped");
  assert.equal(resolveResearchConvergence({ nodeDepth: RESEARCH_CONVERGENCE_STOP_AT_DEPTH + 1, contentLength: 500 }).termDensity, "stopped");
  assert.equal(resolveResearchConvergence({ nodeDepth: 1, contentLength: bounds.stopAtContentCharacters - 1 }).termDensity, "reduced");
  assert.equal(resolveResearchConvergence({ nodeDepth: 1, contentLength: bounds.stopAtContentCharacters }).termDensity, "stopped");
  assert.equal(resolveResearchConvergence({ nodeDepth: 1, contentLength: bounds.stopAtContentCharacters + 1 }).termDensity, "stopped");
});

test("depth stop wins even when the completed answer is short, and decisions are stable", () => {
  const decision = resolveResearchConvergence({ nodeDepth: RESEARCH_CONVERGENCE_STOP_AT_DEPTH, contentLength: 40 });
  assert.equal(decision.termDensity, "stopped");
  assert.equal(decision.reason, "node_depth");
  assert.deepEqual(
    resolveResearchConvergence({ nodeDepth: 2, contentLength: 1200 }),
    resolveResearchConvergence({ nodeDepth: 2, contentLength: 1200 }),
  );
});

test("depth reduction wins over the short-content relaxation", () => {
  for (const nodeDepth of [2, 3]) {
    const decision = resolveResearchConvergence({ nodeDepth, contentLength: 40 });
    assert.equal(decision.termDensity, "reduced");
    assert.equal(decision.reason, "node_depth");
  }
});

test("reduced marker selection keeps a deterministic, evenly spaced subset", () => {
  const markers = Array.from({ length: 8 }, (_, id) => ({ id }));
  const reduced = resolveResearchConvergence({ nodeDepth: 2, contentLength: 500 });
  assert.deepEqual(selectResearchTermMarkers(markers, reduced).map((marker) => marker.id), [0, 2, 5, 7]);
  assert.deepEqual(selectResearchTermMarkers(markers, { ...reduced, termDensity: "stopped" }), []);
  assert.deepEqual(selectResearchTermMarkers(markers, { ...reduced, termDensity: "full" }), markers);
});

test("parent-chain prompt guidance changes only after convergence depth thresholds", () => {
  const base = {
    ancestors: [{ depth: 1, isRoot: true, label: "root" }],
    truncated: false,
    cycleDetected: false,
  };
  assert.doesNotMatch(formatResearchParentChainContext({ ...base, currentNodeDepth: 1 }), /回答引导/);
  assert.match(formatResearchParentChainContext({ ...base, currentNodeDepth: 2 }), /减少重复解释/);
  assert.match(formatResearchParentChainContext({ ...base, currentNodeDepth: 4 }), /严格收敛/);
  assert.equal(formatResearchParentChainContext({ ...base, currentNodeDepth: 0, ancestors: [] }), "");
});

test("parent-chain prompt renders covered terms and the upstream dedup rule", () => {
  const prompt = formatResearchParentChainContext({
    currentNodeDepth: 1,
    ancestors: [
      { depth: 2, isRoot: true, label: "Transformer架构详解", coveredTerms: ["Attention is All You Need", "注意力机制"] },
      { depth: 1, isRoot: false, label: "注意力机制" },
    ],
    truncated: false,
    cycleDetected: false,
  });
  assert.match(prompt, /已标记概念：Attention is All You Need、注意力机制/);
  assert.match(prompt, /去重规则/);
  assert.doesNotMatch(prompt, /不要再为它们输出弱标记/);
  assert.match(prompt, /不要重复展开解释/);
  // 无已标记概念的祖先不渲染该行，但去重规则仍约束祖先主题。
  assert.equal(prompt.split("\n").filter((line) => line.startsWith("  已标记概念：")).length, 1);
  // 根节点（无祖先）不产生去重规则。
  assert.equal(formatResearchParentChainContext({ currentNodeDepth: 0, ancestors: [], truncated: false, cycleDetected: false }), "");
});

test("term detection service applies full, reduced, and stopped density by node depth", () => {
  const content = "REST API HTTP TCP UDP JSON XML YAML GraphQL WebSocket useEffect React Transformer JavaScript ".repeat(5);
  const service = new TermDetectionService();

  const shallow = service.detect("shallow", content, { nodeDepth: 1 });
  const reduced = service.detect("reduced", content, { nodeDepth: 2 });
  const stopped = service.detect("stopped", content, { nodeDepth: 4 });
  const shortDeep = service.detect("short-deep", "REST API works with HTTP and WebSocket.", { nodeDepth: 4 });

  assert.equal(shallow.convergence.termDensity, "full");
  assert.equal(reduced.convergence.termDensity, "reduced");
  assert.ok(reduced.terms.length < shallow.terms.length);
  assert.equal(reduced.suppressedCount, shallow.terms.length - reduced.terms.length);
  assert.equal(stopped.convergence.termDensity, "stopped");
  assert.deepEqual(stopped.terms, []);
  assert.equal(shortDeep.convergence.termDensity, "stopped");
  assert.deepEqual(shortDeep.terms, []);
  assert.strictEqual(service.detect("reduced", content, { nodeDepth: 2 }), reduced);
});
