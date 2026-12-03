import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_PERSONALIZATION, createDefaultFeatureGuideState, type FeatureGuideId } from "@clew/capture-contracts";
import type { ApiClient } from "../../api/client";
import { ServicesProvider, type AppServices } from "../../app/services";
import { makeSession } from "../../test/fakes";
import { FeatureGuideModal, FeatureGuideProvider } from "../guides";
import { ChatSidebar } from "./ChatSidebar";

function renderSidebar() {
  const api = {
    listProjects: async () => [],
    listResearchSessions: async () => [makeSession({ id: "s-1", title: "Alpha 会话" })],
  } as unknown as ApiClient;
  const services = { api, connectTaskEvents: vi.fn() } as unknown as AppServices;
  return render(
    <ServicesProvider services={services}>
      <MemoryRouter>
        <ChatSidebar mode="fixed" />
      </MemoryRouter>
    </ServicesProvider>,
  );
}

describe("ChatSidebar 阶段二深石墨侧栏", () => {
  it("提供新对话、精读文档弹窗、会话筛选与底栏工具入口", async () => {
    const user = userEvent.setup();
    renderSidebar();

    expect(await screen.findByRole("link", { name: /Alpha 会话/ })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /新对话/ })).toHaveAttribute("href", "/research/new");
    expect(screen.getByRole("link", { name: "研究图谱" })).toHaveAttribute("href", "/map");
    expect(screen.getByRole("link", { name: "标记与笔记" })).toHaveAttribute("href", "/marks");
    expect(screen.getByRole("link", { name: "Token 与运行记录" })).toHaveAttribute("href", "/run-records");
    expect(screen.queryByRole("button", { name: /^主题：/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /脑云/ })).not.toBeInTheDocument();

    await user.type(screen.getByLabelText("搜索会话标题"), "不存在");
    expect(screen.queryByRole("link", { name: /Alpha 会话/ })).not.toBeInTheDocument();

    const readDocBtn = screen.getByRole("button", { name: "精读文档" });
    await user.click(readDocBtn);
    expect(screen.getByRole("dialog", { name: "精读文档" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "精读文档" })).not.toBeInTheDocument();
    expect(readDocBtn).toHaveFocus();

    const archiveTrigger = screen.getByRole("button", { name: "归档与回收站" });
    await user.click(archiveTrigger);
    expect(screen.getByRole("menuitem", { name: "已归档" })).toHaveAttribute("href", "/archive");
    expect(screen.getByRole("menuitem", { name: "回收站" })).toHaveAttribute("href", "/trash");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu", { name: "归档与回收站" })).not.toBeInTheDocument();
    expect(archiveTrigger).toHaveFocus();

    const settingsLink = screen.getByRole("link", { name: "设置" });
    expect(settingsLink).toHaveAttribute("href", "/settings/personalization");
    expect(screen.queryByText(/导入材料|语义搜索|临时融合|深度研究/)).not.toBeInTheDocument();
  });

  it("首次点击精读文档先弹功能引导，主按钮关窗后拉起 DocumentImportModal；关窗/Esc 仅取消，且模态层激活时拦住 N 键", async () => {
    const user = userEvent.setup();
    let seen: Partial<Record<FeatureGuideId, string>> = {};
    const api = {
      listProjects: async () => [],
      listResearchSessions: async () => [makeSession({ id: "s-1", title: "Alpha 会话" })],
      getPersonalizationSettings: vi.fn(async () => ({
        preferences: { ...DEFAULT_PERSONALIZATION },
        onboardingCompleted: true,
      })),
      getFeatureGuideState: vi.fn(async () => ({ ...createDefaultFeatureGuideState(), seen: { ...seen } })),
      markFeatureGuideSeen: vi.fn(async (id: FeatureGuideId) => {
        seen = { ...seen, [id]: "2026-12-03T12:00:00.000Z" };
        return { seen: { ...seen }, dismissedAll: false };
      }),
      updateFeatureGuideState: vi.fn(async () => ({ seen: { ...seen }, dismissedAll: false })),
    } as unknown as ApiClient;

    function PathEcho() {
      return <span data-testid="sidebar-path">{useLocation().pathname}</span>;
    }

    const { unmount } = render(
      <ServicesProvider services={{ api, connectTaskEvents: vi.fn() } as unknown as AppServices}>
        <MemoryRouter initialEntries={["/nodes/s-1"]}>
          <FeatureGuideProvider>
            <ChatSidebar mode="fixed" />
            <Routes>
              <Route path="*" element={<PathEcho />} />
            </Routes>
            <FeatureGuideModal />
          </FeatureGuideProvider>
        </MemoryRouter>
      </ServicesProvider>,
    );

    expect(await screen.findByRole("link", { name: /Alpha 会话/ })).toBeInTheDocument();
    await waitFor(() => expect(api.getFeatureGuideState).toHaveBeenCalledTimes(1));

    // 1. 首次点击精读文档 -> 先弹引导，不弹 DocumentImportModal
    await user.click(screen.getByRole("button", { name: "精读文档" }));
    const guideDialog = await screen.findByRole("dialog", { name: "精读文档" });
    expect(within(guideDialog).getByRole("button", { name: "开始导入文档" })).toBeInTheDocument();
    expect(screen.queryByLabelText("选择文档")).not.toBeInTheDocument();

    // 2. 引导弹窗激活时按 N 键绝不跳转 /research/new
    await user.keyboard("n");
    expect(screen.getByTestId("sidebar-path")).toHaveTextContent("/nodes/s-1");

    // 3. 点击主按钮「开始导入文档」-> 关引导窗并拉起 DocumentImportModal，无双层弹窗
    await user.click(within(guideDialog).getByRole("button", { name: "开始导入文档" }));
    await waitFor(() => expect(screen.getByLabelText("选择文档")).toBeInTheDocument());
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    // 4. 无模态层时按 N 键正常跳转 /research/new
    await user.keyboard("n");
    expect(screen.getByTestId("sidebar-path")).toHaveTextContent("/research/new");
    unmount();

    // 5. 重置未看态：首次点精读文档后按 Esc 仅取消，不拉起 DocumentImportModal；再次点击直接拉起
    seen = {};
    render(
      <ServicesProvider services={{ api, connectTaskEvents: vi.fn() } as unknown as AppServices}>
        <MemoryRouter initialEntries={["/nodes/s-1"]}>
          <FeatureGuideProvider>
            <ChatSidebar mode="fixed" />
            <FeatureGuideModal />
          </FeatureGuideProvider>
        </MemoryRouter>
      </ServicesProvider>,
    );

    expect(await screen.findByRole("link", { name: /Alpha 会话/ })).toBeInTheDocument();
    await waitFor(() => expect(api.getFeatureGuideState).toHaveBeenCalledTimes(2));

    await user.click(screen.getByRole("button", { name: "精读文档" }));
    expect(await screen.findByRole("button", { name: "开始导入文档" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.queryByLabelText("选择文档")).not.toBeInTheDocument();

    // 二次点击已看过 -> 直接打开 DocumentImportModal
    await user.click(screen.getByRole("button", { name: "精读文档" }));
    expect(await screen.findByLabelText("选择文档")).toBeInTheDocument();
  });
});
