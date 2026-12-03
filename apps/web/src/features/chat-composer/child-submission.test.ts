import { afterEach, expect, it, vi } from "vitest";
import { ChildSubmitter } from "./child-submission";

afterEach(() => localStorage.clear());

it("reuses an uncertain request after refresh, rejects no input changes locally, and resets after confirmed navigation", async () => {
  const accepted = { node: { id: "child" }, session: { id: "root" } } as any;
  const submit = vi.fn().mockRejectedValueOnce(new Error("response lost")).mockResolvedValue(accepted);
  const input = { source: { kind: "direct" as const }, firstQuestion: { content: "实际问题" } };
  await expect(new ChildSubmitter("root", submit).send("root", input)).rejects.toThrow("response lost");
  const firstKey = submit.mock.calls[0]![2];
  const afterReload = new ChildSubmitter("root", submit);
  await afterReload.send("root", input);
  expect(submit.mock.calls[1]![2]).toBe(firstKey);
  await afterReload.send("root", { ...input, firstQuestion: { content: "新的问题" } });
  expect(submit.mock.calls[2]![2]).not.toBe(firstKey);
  afterReload.complete();
  await afterReload.send("root", input);
  expect(submit.mock.calls[3]![2]).not.toBe(firstKey);
});
