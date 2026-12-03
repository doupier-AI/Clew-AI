import assert from "node:assert/strict";
import test from "node:test";
import { assertPromptSourceVersion, assertPromptEvidence, assertMaintenanceTransport } from "./probe-prompt-system-evidence.mjs";

const version = "direct-chat-test-current";
const fixture = () => ({
  promptVersion: version, taskPromptVersion: version, requestedModel: "test-model",
  request: { system: "current system", messages: [{ role: "user", content: "synthetic question" }], context: { workflowRunId: "case-1", promptVersion: version } },
  modelCalls: [{ context: { workflowRunId: "case-1", promptVersion: version }, promptVersion: version, envelope: { promptVersion: version } }],
  transportRequests: [{ body: { model: "test-model", stream: true, messages: [{ role: "system", content: "current system" }, { role: "user", content: "synthetic question" }] } }],
});

test("probe rejects stale compiled versions before recording current-source evidence", () => {
  const source = `export const DIRECT_CHAT_PROMPT_VERSION = "${version}";`;
  assertPromptSourceVersion(source, version);
  assert.throws(() => assertPromptSourceVersion(source, "direct-chat-old"), /does not match source/);
  assert.throws(() => assertPromptSourceVersion("", version), /source version is missing/);
});

test("probe detects missing or mismatched versions at each evidence boundary", () => {
  assertPromptEvidence(fixture(), version);
  const mutations = [
    run => { run.promptVersion = "old"; },
    run => { delete run.request.context.promptVersion; },
    run => { delete run.modelCalls[0].context.promptVersion; },
    run => { run.modelCalls[0].promptVersion = "old"; },
    run => { run.modelCalls[0].envelope.promptVersion = "old"; },
    run => { run.modelCalls[0].context.workflowRunId = "another-case"; },
    run => { run.modelCalls = []; },
    run => { run.taskPromptVersion = "old"; },
    run => { run.section = "routes"; delete run.taskPromptVersion; },
  ];
  for (const mutate of mutations) {
    const run = fixture(); mutate(run);
    assert.throws(() => assertPromptEvidence(run, version), { code: "ERR_ASSERTION" });
  }
});

test("probe rejects a matching label attached to another actual prompt or model", () => {
  assertMaintenanceTransport(fixture());
  const mutations = [
    run => { run.transportRequests[0].body.messages[0].content = "old system"; },
    run => { run.transportRequests[0].body.messages[1].content = "another question"; },
    run => { run.transportRequests[0].body.model = "another-model"; },
    run => { run.transportRequests = []; },
  ];
  for (const mutate of mutations) {
    const run = fixture(); mutate(run);
    assert.throws(() => assertMaintenanceTransport(run), { code: "ERR_ASSERTION" });
  }
});
