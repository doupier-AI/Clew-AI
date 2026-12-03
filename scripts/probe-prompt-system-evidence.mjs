import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export function assertPromptSourceVersion(source, compiledVersion) {
  const sourceVersion = source.match(/export const DIRECT_CHAT_PROMPT_VERSION = "([^"]+)";/)?.[1];
  assert.ok(sourceVersion, "Prompt source version is missing");
  assert.equal(compiledVersion, sourceVersion, "Built prompt version does not match source; rebuild before probing");
}

export function readPromptSourceSnapshot(repositoryRoot, compiledVersion) {
  const git = (...args) => execFileSync("git", ["-C", repositoryRoot, ...args], { encoding: "utf8", windowsHide: true }).trim();
  // Unrelated worktree configuration deletions and logs are outside the source under test.
  const changed = git("status", "--porcelain", "--untracked-files=all", "--", "apps", "packages", "scripts", "tests", "docs/prompt-system-spec.md");
  assert.equal(changed, "", "Commit the candidate source before probing; evidence must identify the source actually used");
  assertPromptSourceVersion(readFileSync(join(repositoryRoot, "apps/api/src/direct-chat-prompt.ts"), "utf8"), compiledVersion);
  return { candidateSha: git("rev-parse", "HEAD"), promptVersion: compiledVersion };
}

export function assertPromptEvidence(run, expectedVersion) {
  assert.equal(run.promptVersion, expectedVersion, "Case version differs from the source version");
  assert.equal(run.request?.context?.promptVersion, expectedVersion, "Gateway request version is missing or mismatched");
  assert.ok(run.modelCalls?.length, "No actual gateway call event was captured");
  for (const call of run.modelCalls) {
    assert.equal(call.context.promptVersion, expectedVersion, "Call context version is missing or mismatched");
    assert.equal(call.promptVersion, expectedVersion, "Call record version is mismatched");
    assert.equal(call.envelope.promptVersion, expectedVersion, "Request envelope version is mismatched");
    assert.equal(call.context.workflowRunId, run.request.context.workflowRunId, "Call belongs to another request");
  }
  if (run.section === "routes" || run.taskPromptVersion !== undefined) assert.equal(run.taskPromptVersion, expectedVersion, "Task version is mismatched");
}

/** Exact body check for the maintenance mode's authorized DeepSeek chat-completions route. */
export function assertMaintenanceTransport(run) {
  assert.ok(run.transportRequests?.length, "No actual provider request was captured");
  for (const request of run.transportRequests) {
    assert.deepEqual(request.body.messages, [{ role: "system", content: run.request.system }, ...run.request.messages], "Wire messages differ from the assembled request");
    assert.equal(request.body.model, run.requestedModel, "Wire model differs from the selected model");
    assert.equal(request.body.stream, true);
  }
}
