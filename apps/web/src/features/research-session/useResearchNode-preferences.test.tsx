import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { ComposerPreferences, ResearchNodeRecord } from "@clew/capture-contracts";
import type { ApiClient } from "../../api/client";
import { ServicesProvider, type AppServices } from "../../app/services";
import { makeNode, makeNodeView, makeSession } from "../../test/fakes";
import { useResearchNode } from "./useResearchNode";

const initial: ComposerPreferences = { thinking: "off", thinkingEnabled: false, webSearchMode: "off", modelSelection: { connectionId: "one", modelId: "a" } };
function setup() {
  const api = {
    getResearchNodeView: vi.fn(async (id: string) => makeNodeView({ node: makeNode({ id, composerPreferences: initial }), session: makeSession({ id }) })),
    updateResearchNodeComposerPreferences: vi.fn(async (id: string, composerPreferences: ComposerPreferences) => makeNode({ id, composerPreferences })),
  };
  const services = { api: api as unknown as ApiClient, connectTaskEvents: vi.fn() } as unknown as AppServices;
  const hook = renderHook(({ id }) => useResearchNode(id), { initialProps: { id: "one" },
    wrapper: ({ children }) => <ServicesProvider services={services}>{children}</ServicesProvider> });
  return { ...hook, api };
}

it("merges a delayed field update with preferences saved since the callback was created", async () => {
  const { result, api } = setup();
  await waitFor(() => expect(result.current.state.kind).toBe("ready"));
  const delayedModelSave = () => result.current.updateComposerPreferences(current => ({ ...current, modelSelection: { connectionId: "two", modelId: "b" } }));
  await act(async () => result.current.updateComposerPreferences(current => ({ ...current, webSearchMode: "required", thinking: "low", thinkingEnabled: true })));
  await act(async () => delayedModelSave());
  expect(api.updateResearchNodeComposerPreferences).toHaveBeenLastCalledWith("one", {
    webSearchMode: "required", thinking: "low", thinkingEnabled: true, modelSelection: { connectionId: "two", modelId: "b" },
  });
});

it("rolls back a failed field change and can persist another choice", async () => {
  const { result, api } = setup();
  await waitFor(() => expect(result.current.state.kind).toBe("ready"));
  api.updateResearchNodeComposerPreferences.mockRejectedValueOnce(new Error("failed"));
  await act(async () => { await expect(result.current.updateComposerPreferences(current => ({ ...current, thinking: "low", thinkingEnabled: true }))).rejects.toThrow("failed"); });
  expect(result.current.state).toMatchObject({ view: { node: { composerPreferences: initial } } });
  expect(result.current.composerPreferenceError).toContain("偏好没有保存");
  await act(async () => result.current.updateComposerPreferences(current => ({ ...current, webSearchMode: "required" })));
  expect(result.current.composerPreferenceError).toBeNull();
  expect(result.current.state).toMatchObject({ view: { node: { composerPreferences: { ...initial, webSearchMode: "required" } } } });
});

it.each([false, true])("an old node's pending save cannot replace the new node or roll it back (failure=%s)", async fail => {
  const { result, api, rerender } = setup();
  await waitFor(() => expect(result.current.state.kind).toBe("ready"));
  let resolve!: (node: ResearchNodeRecord) => void, reject!: (error: Error) => void;
  api.updateResearchNodeComposerPreferences.mockImplementationOnce(() => new Promise((done, error) => { resolve = done; reject = error; }));
  const oldSave = result.current.updateComposerPreferences;
  let pending!: Promise<void>;
  act(() => { pending = oldSave(current => ({ ...current, thinking: "low", thinkingEnabled: true })); });
  rerender({ id: "two" });
  await waitFor(() => expect(result.current.state).toMatchObject({ view: { node: { id: "two" } } }));
  await act(async () => {
    if (fail) reject(new Error("old failure"));
    else resolve(makeNode({ id: "one", composerPreferences: { ...initial, thinking: "low", thinkingEnabled: true } }));
    await pending;
    await oldSave(current => ({ ...current, webSearchMode: "required" }));
  });
  expect(result.current.state).toMatchObject({ view: { node: { id: "two", composerPreferences: initial } } });
  expect(result.current.composerPreferenceError).toBeNull();
  expect(api.updateResearchNodeComposerPreferences).toHaveBeenCalledTimes(1);
});
