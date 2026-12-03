import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import type { WeakMarkerPreferences } from "@clew/capture-contracts";
import { createDefaultServices, ServicesProvider } from "../../app/services";
import { WeakMarkerSettings } from "./WeakMarkerSettings";

it("saves independent switches and explanationMode, notifies dirty state, retains edits on failure, and restores saved values on remount", async () => {
  const user = userEvent.setup();
  let saved: Required<WeakMarkerPreferences> = { concept: true, insight: false, explanationMode: "compact" };
  const services = createDefaultServices();
  const update = vi.fn(async (input: WeakMarkerPreferences) => {
    saved = {
      concept: input.concept,
      insight: input.insight,
      explanationMode: input.explanationMode ?? "compact",
    };
    return { ...saved };
  });
  const onDirtyChange = vi.fn();
  Object.assign(services.api, { getWeakMarkerSettings: vi.fn(async () => ({ ...saved })), updateWeakMarkerSettings: update });
  const tree = <ServicesProvider services={services}><WeakMarkerSettings onDirtyChange={onDirtyChange} /></ServicesProvider>;
  const h = render(tree);
  expect(await screen.findByRole("switch", { name: "概念" })).toBeChecked();
  expect(screen.getByRole("switch", { name: "启发" })).not.toBeChecked();
  const modeGroup = screen.getByRole("radiogroup", { name: "弹窗解释默认模式" });
  expect(within(modeGroup).getByRole("radio", { name: "紧凑精讲" })).toHaveAttribute("aria-checked", "true");
  expect(within(modeGroup).getByRole("radio", { name: "完整详讲" })).toHaveAttribute("aria-checked", "false");

  await user.click(screen.getByRole("switch", { name: "概念" }));
  await user.click(screen.getByRole("switch", { name: "启发" }));
  await user.click(within(modeGroup).getByRole("radio", { name: "完整详讲" }));
  expect(onDirtyChange).toHaveBeenLastCalledWith(true);

  update.mockRejectedValueOnce(new Error("offline"));
  await user.click(screen.getByRole("button", { name: "保存弱标记设置" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("当前选择已保留");
  expect(screen.getByRole("switch", { name: "启发" })).toBeChecked();
  expect(within(modeGroup).getByRole("radio", { name: "完整详讲" })).toHaveAttribute("aria-checked", "true");

  await user.click(screen.getByRole("button", { name: "保存弱标记设置" }));
  expect(await screen.findByRole("status")).toHaveTextContent("已保存");
  expect(update).toHaveBeenLastCalledWith({ concept: false, insight: true, explanationMode: "detailed" });
  expect(onDirtyChange).toHaveBeenLastCalledWith(false);

  h.unmount();
  render(tree);
  expect(await screen.findByRole("switch", { name: "概念" })).not.toBeChecked();
  expect(screen.getByRole("switch", { name: "启发" })).toBeChecked();
  const reloadedModeGroup = screen.getByRole("radiogroup", { name: "弹窗解释默认模式" });
  expect(within(reloadedModeGroup).getByRole("radio", { name: "完整详讲" })).toHaveAttribute("aria-checked", "true");
});
