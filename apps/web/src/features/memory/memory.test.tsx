import { forwardRef, useImperativeHandle } from "react";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import type { KnowledgeUnit, KnowledgeCloudView } from "@clew/capture-contracts";
import { createDefaultServices, ServicesProvider } from "../../app/services";
import { KnowledgeBody } from "./KnowledgeBody";
import { KnowledgePage } from "./KnowledgePage";
import { useNodeMemory } from "./useNodeMemory";

const cloudSpy = { overview: vi.fn(), focusGroup: vi.fn(), focusNode: vi.fn(), zoom: vi.fn(), anchor: vi.fn() };
vi.mock("./KnowledgeCloud", () => ({
  KnowledgeCloud: forwardRef(function MockKnowledgeCloud(
    { view, matches, focusDepthEnabled }: { view: KnowledgeCloudView; matches?: Set<string>; focusDepthEnabled?: boolean },
    ref,
  ) {
    useImperativeHandle(ref, () => cloudSpy, []);
    return (
      <div
        data-testid="cloud"
        data-node-count={view.nodes.length}
        data-matches={[...(matches ?? [])].join()}
        data-dof={String(Boolean(focusDepthEnabled))}
      />
    );
  }),
}));

const unit: KnowledgeUnit = { id: "k1", title: "精确率与召回率", summary: "精确率关注预测正例，召回率关注实际正例。", version: "v1", status: "active", taskId: "task", promptVersion: "v1", createdAt: "2026-11-05T00:00:00Z",
  source: { sessionId: "session", nodeId: "session", assistantMessageId: "assistant", assistantVersion: "av", assistantUpdatedAt: "a", userMessageId: "user", userVersion: "uv", userUpdatedAt: "u" } };
afterEach(() => vi.useRealTimers());
Object.defineProperty(HTMLDialogElement.prototype, "showModal", { value() { this.setAttribute("open", ""); }, configurable: true });
Object.defineProperty(HTMLDialogElement.prototype, "show", { value() { this.setAttribute("open", ""); }, configurable: true });
function memoryServices() {
  const services = createDefaultServices();
  services.api.getKnowledgeCloud = vi.fn<typeof services.api.getKnowledgeCloud>(async () => ({ status: "ready", groups: [], nodes: [], links: [] }));
  return services;
}

it("browses, searches and forgets knowledge while unavailable sources stay disabled", async () => {
  const services = memoryServices(); let forgotten = false;
  services.api.listMemoryKnowledge = vi.fn(async (query = "") => !forgotten && (!query || unit.summary.includes(query)) ? [unit] : []);
  services.api.getMemoryKnowledge = vi.fn(async () => ({ knowledge: unit, sourceStatus: "trashed" as const }));
  services.api.forgetMemoryKnowledge = vi.fn(async () => { forgotten = true; return { forgotten: true }; });
  render(<ServicesProvider services={services}><MemoryRouter><KnowledgePage /></MemoryRouter></ServicesProvider>);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "查找知识" }));
  await user.click(await screen.findByRole("button", { name: /精确率与召回率/ }));
  expect(await screen.findByRole("button", { name: "返回来源轮次" })).toBeDisabled();
  expect(screen.getByText(/来源在回收站/)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "关闭知识详情" }));
  await user.click(screen.getByRole("button", { name: "查找知识" }));
  await user.type(screen.getByRole("searchbox"), "实际");
  await waitFor(() => expect(services.api.listMemoryKnowledge).toHaveBeenLastCalledWith("实际"));
  await user.click(await screen.findByRole("button", { name: /精确率与召回率/ }));
  await user.click(await screen.findByRole("button", { name: "忘记该知识" }));
  await screen.findByText("没有找到匹配的知识。");
});

it("a late persisted result is delivered without answer events; remount does not replay it", async () => {
  vi.useFakeTimers();
  const api = createDefaultServices().api;
  let saved = false; let acknowledged = false;
  api.getNodeMemory = vi.fn(async () => ({ tasks: [] }));
  api.consumeMemoryNotifications = vi.fn(async (_node, discard) => {
    if (!saved || acknowledged) return [];
    acknowledged = true; return discard ? [] : [unit];
  });
  const hook = renderHook(() => useNodeMemory(api, "session"));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(hook.result.current.notification).toBeUndefined();
  saved = true;
  await act(async () => { await vi.advanceTimersByTimeAsync(900); });
  expect(hook.result.current.notification?.id).toBe("k1");
  hook.unmount();
  const remount = renderHook(() => useNodeMemory(api, "session"));
  await act(async () => { await vi.advanceTimersByTimeAsync(900); });
  expect(remount.result.current.notification).toBeUndefined();
  remount.unmount();
});

it("creation retry reuses the same request identity", async () => {
  const services = memoryServices();
  services.api.listMemoryKnowledge = vi.fn(async () => [unit]);
  services.api.getMemoryKnowledge = vi.fn(async () => ({ knowledge: unit, sourceStatus: "available" as const }));
  services.api.createMemoryConversation = vi.fn().mockRejectedValueOnce(new Error("connection interrupted")).mockResolvedValue({ id: "new-session" });
  render(<ServicesProvider services={services}><MemoryRouter><KnowledgePage /></MemoryRouter></ServicesProvider>);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "查找知识" }));
  await user.click(await screen.findByRole("button", { name: /精确率与召回率/ }));
  await user.click(await screen.findByRole("button", { name: "发起对话" }));
  await screen.findByRole("alert");
  await user.click(screen.getByRole("button", { name: "发起对话" }));
  const calls = vi.mocked(services.api.createMemoryConversation).mock.calls;
  expect(calls).toHaveLength(2); expect(calls[1]).toEqual(calls[0]);
});


it("renders saved knowledge with rich text without reading or generating weak markers", async () => {
  const services = createDefaultServices();
  const rich: KnowledgeUnit = { ...unit, summary: "## 训练分工\n\n奖励模型为策略评分。\n\n$$R = x^2$$\n\n| 模型 | 作用 |\n| --- | --- |\n| 奖励 | 评分 |\n\n```js\nconst reward = 1;\n```" };
  services.api.getMemoryKnowledge = vi.fn();
  const view = render(<ServicesProvider services={services}><dialog open><KnowledgeBody knowledge={rich} /></dialog></ServicesProvider>);
  expect(view.container.querySelector('[data-content-kind="message"]')).toBeNull();
  expect(await screen.findByRole("heading", { name: "训练分工" })).toBeVisible();
  expect(view.container.querySelector(".katex")).not.toBeNull(); expect(screen.getByRole("table")).toBeVisible();
  expect(view.container.querySelector("pre")?.textContent).toContain("const reward = 1;");
  expect(view.container.querySelector("[data-term-marker]")).toBeNull();
  expect(services.api.getMemoryKnowledge).not.toHaveBeenCalled();
});

it("keyword search highlights matches without filtering the spatial context and retains knowledge actions", async () => {
  const services = memoryServices();
  const other = { ...unit, id: "k2", title: "光合作用", summary: "植物利用光能合成有机物。" };
  services.api.listMemoryKnowledge = vi.fn(async query => query ? [unit] : [unit, other]);
  services.api.getKnowledgeCloud = vi.fn<typeof services.api.getKnowledgeCloud>(async () => ({ status: "ready", groups: [], nodes: [unit, other].map((item, index) => ({ knowledgeId: item.id, groupId: "g", position: [index * 4, 0, 0] })), links: [] }));
  services.api.getMemoryKnowledge = vi.fn(async () => ({ knowledge: unit, sourceStatus: "available" as const }));
  render(<ServicesProvider services={services}><MemoryRouter><KnowledgePage /></MemoryRouter></ServicesProvider>);
  const user = userEvent.setup();
  expect(await screen.findByTestId("cloud")).toHaveAttribute("data-node-count", "2");
  expect(screen.queryByRole("searchbox")).toBeNull();
  await user.click(screen.getByRole("button", { name: "查找知识" }));
  await user.type(screen.getByRole("searchbox"), "精确率");
  await waitFor(() => expect(screen.getByTestId("cloud")).toHaveAttribute("data-matches", "k1"));
  expect(screen.getByTestId("cloud")).toHaveAttribute("data-node-count", "2");
  expect(screen.queryByRole("button", { name: /光合作用/ })).toBeNull();
  await user.click(screen.getByRole("button", { name: /精确率与召回率/ }));
  expect(screen.queryByRole("searchbox")).toBeNull();
  expect(await screen.findByRole("button", { name: "返回来源轮次" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "移动知识窗口" })).toBeVisible();
  expect(screen.getByRole("button", { name: "发起对话" })).toBeEnabled();
});

it("grouping failure stays separate from knowledge access and exposes an explicit retry", async () => {
  const services = memoryServices();
  services.api.listMemoryKnowledge = vi.fn(async () => [unit]);
  services.api.getKnowledgeCloud = vi.fn<typeof services.api.getKnowledgeCloud>(async retry => ({ status: retry ? "ready" : "failed", error: retry ? undefined : "model_failed", groups: [], nodes: [], links: [] }));
  render(<ServicesProvider services={services}><MemoryRouter><KnowledgePage /></MemoryRouter></ServicesProvider>);
  await userEvent.click(screen.getByRole("button", { name: "查找知识" }));
  expect(await screen.findByRole("button", { name: /精确率与召回率/ })).toBeEnabled();
  await userEvent.click(await screen.findByRole("button", { name: "重试分组" }));
  await waitFor(() => expect(services.api.getKnowledgeCloud).toHaveBeenCalledWith(true));
  await waitFor(() => expect(screen.queryByRole("button", { name: "重试分组" })).toBeNull());
});


it("exposes focus depth toggle (default on) and vertical topic cluster list inside the browse drawer", async () => {
  cloudSpy.focusGroup.mockClear();
  cloudSpy.overview.mockClear();
  const services = memoryServices();
  const other = { ...unit, id: "k2", title: "谱滤波因子" };
  services.api.listMemoryKnowledge = vi.fn(async () => [unit, other]);
  services.api.getKnowledgeCloud = vi.fn<typeof services.api.getKnowledgeCloud>(async () => ({
    status: "ready",
    groups: [
      { id: "g1", title: "评估指标", knowledgeIds: ["k1"], center: [-2, 0, 0], radius: 3 },
      { id: "g2", title: "正则化理论", knowledgeIds: ["k2"], center: [2, 0, 0], radius: 3 },
    ],
    nodes: [
      { knowledgeId: "k1", groupId: "g1", position: [-2, 0, 0] },
      { knowledgeId: "k2", groupId: "g2", position: [2, 0, 0] },
    ],
    links: [],
  }));
  render(
    <ServicesProvider services={services}>
      <MemoryRouter>
        <KnowledgePage />
      </MemoryRouter>
    </ServicesProvider>,
  );
  const user = userEvent.setup();
  const cloud = await screen.findByTestId("cloud");
  expect(cloud).toHaveAttribute("data-dof", "true");
  const dofButton = screen.getByRole("button", { name: /聚焦景深：开/ });
  expect(dofButton).toHaveAttribute("aria-pressed", "true");

  await user.click(dofButton);
  expect(screen.getByRole("button", { name: /聚焦景深：关/ })).toHaveAttribute("aria-pressed", "false");
  expect(cloud).toHaveAttribute("data-dof", "false");

  await user.click(screen.getByRole("button", { name: "查找知识" }));
  expect(await screen.findByText("知识主题")).toBeVisible();
  await user.click(screen.getByRole("button", { name: /正则化理论/ }));
  expect(cloudSpy.focusGroup).toHaveBeenCalledWith("g2");
  await user.click(screen.getByRole("button", { name: /全部总览/ }));
  expect(cloudSpy.overview).toHaveBeenCalled();
});

it("useNodeMemory stops polling when idle, wakes on activityKey without resetting initialized/openedAt, and pauses auto-dismiss on hover", async () => {
  vi.useFakeTimers();
  const api = createDefaultServices().api;
  let deliverAfterWake = false;
  const discardCalls: boolean[] = [];
  api.getNodeMemory = vi.fn(async () => ({ tasks: [] }));
  api.consumeMemoryNotifications = vi.fn(async (_nodeId, discard) => {
    discardCalls.push(discard);
    if (!deliverAfterWake || discard) return [];
    deliverAfterWake = false;
    return [unit];
  });

  const hook = renderHook(
    ({ activityKey }) => useNodeMemory(api, "session", { activityKey }),
    { initialProps: { activityKey: "turn-1" } },
  );

  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  // Exhaust idle backoff window: 900 + 1800 + 3600 + 7200 = 13500ms -> 5 total calls
  await act(async () => { await vi.advanceTimersByTimeAsync(13_500); });
  const callsAfterWindow = vi.mocked(api.getNodeMemory).mock.calls.length;
  expect(callsAfterWindow).toBe(5);
  expect(discardCalls).toEqual([true, false, false, false, false]);

  // Advancing 30s more makes ZERO extra calls when idle
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(api.getNodeMemory).toHaveBeenCalledTimes(callsAfterWindow);

  // Activity wake restarts polling without resetting initialized (discard MUST stay false!)
  deliverAfterWake = true;
  hook.rerender({ activityKey: "turn-2" });
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(api.getNodeMemory).toHaveBeenCalledTimes(callsAfterWindow + 1);
  expect(discardCalls.at(-1)).toBe(false);
  expect(hook.result.current.notification?.id).toBe("k1");

  // Hover pause prevents 6.5s auto-dismiss until resumed
  act(() => { hook.result.current.pauseNotificationDismiss(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(7_000); });
  expect(hook.result.current.notification?.id).toBe("k1");

  act(() => { hook.result.current.resumeNotificationDismiss(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(6_499); });
  expect(hook.result.current.notification?.id).toBe("k1");
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(hook.result.current.notification).toBeUndefined();
  hook.unmount();
});

it("KnowledgePage stops polling in terminal ready/failed states and debounces search without re-querying on units refresh", async () => {
  vi.useFakeTimers();
  const services = memoryServices();
  let cloudStatus: KnowledgeCloudView["status"] = "updating";
  const other = { ...unit, id: "k2", title: "第二个知识" };
  let unitsList = [unit];
  services.api.listMemoryKnowledge = vi.fn(async (q = "") => (q ? unitsList.filter((u) => u.title.includes(q)) : unitsList));
  services.api.getKnowledgeCloud = vi.fn(async () => ({ status: cloudStatus, groups: [], nodes: [], links: [] }));

  const { unmount } = render(
    <ServicesProvider services={services}>
      <MemoryRouter>
        <KnowledgePage />
      </MemoryRouter>
    </ServicesProvider>,
  );

  // Initial load while updating -> 1 list + 1 cloud call
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(services.api.getKnowledgeCloud).toHaveBeenCalledTimes(1);

  // Open search drawer and type query (250ms debounce)
  fireEvent.click(screen.getByRole("button", { name: "查找知识" }));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "精确率" } });
  expect(services.api.listMemoryKnowledge).not.toHaveBeenCalledWith("精确率");

  // At 250ms debounced search fires once
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  expect(services.api.listMemoryKnowledge).toHaveBeenCalledWith("精确率");
  const searchCallsBeforeCloudRefresh = vi.mocked(services.api.listMemoryKnowledge).mock.calls.filter(([q]) => q === "精确率").length;
  expect(searchCallsBeforeCloudRefresh).toBe(1);

  // Next updating cloud poll fires at 1000ms (750ms after the 250ms advance) and transitions cloud -> ready with updated units
  cloudStatus = "ready";
  unitsList = [unit, other];
  await act(async () => { await vi.advanceTimersByTimeAsync(750); });
  expect(services.api.getKnowledgeCloud).toHaveBeenCalledTimes(2);

  // Units update MUST NOT re-trigger listMemoryKnowledge("精确率")
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(vi.mocked(services.api.listMemoryKnowledge).mock.calls.filter(([q]) => q === "精确率")).toHaveLength(1);

  // Now in ready terminal state: advancing 20s makes ZERO additional cloud polls!
  await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
  expect(services.api.getKnowledgeCloud).toHaveBeenCalledTimes(2);
  unmount();
});
