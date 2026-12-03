import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_PERSONALIZATION } from "@clew/capture-contracts";
import type { ApiClient } from "../../api/client";
import { ServicesProvider, type AppServices } from "../../app/services";
import { AppRoutes } from "../../app/router";

function stubMatchMedia(wide = true) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query.includes("min-width: 900px") ? wide : false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

function makeServices(overrides: Partial<ApiClient> = {}): AppServices {
  const api = {
    listResearchSessions: vi.fn(async () => []),
    listProjects: vi.fn(async () => []),
    getPersonalizationSettings: vi.fn(async () => ({
      preferences: { ...DEFAULT_PERSONALIZATION },
      onboardingCompleted: true,
    })),
    updatePersonalizationSettings: vi.fn(async (preferences) => ({
      preferences,
      onboardingCompleted: true,
    })),
    getWeakMarkerSettings: vi.fn(async () => ({ concept: true, insight: false, explanationMode: "compact" as const })),
    updateWeakMarkerSettings: vi.fn(async (prefs) => prefs),
    getVisualizationSettings: vi.fn(async () => ({ enabled: false })),
    updateVisualizationSettings: vi.fn(async (prefs) => prefs),
    getProviderCatalog: vi.fn(async () => []),
    listProviderProfiles: vi.fn(async () => []),
    getModelCatalog: vi.fn(async () => ({ connections: [] })),
    getModelRouting: vi.fn(async () => ({ routes: [] })),
    ...overrides,
  } as unknown as ApiClient;
  return { api, connectTaskEvents: vi.fn() } as unknown as AppServices;
}

describe("SettingsModal 路由驱动设置弹窗与 /admin 权限隔离", () => {
  it("从原页面打开设置弹窗后叠在原页面上方，弱标记独立成项，关闭返回原页面", async () => {
    stubMatchMedia(true);
    const user = userEvent.setup();
    render(
      <ServicesProvider services={makeServices()}>
        <MemoryRouter initialEntries={["/trash"]}>
          <AppRoutes />
        </MemoryRouter>
      </ServicesProvider>,
    );

    expect(await screen.findByRole("heading", { name: "回收站" })).toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: "设置" }));

    const dialog = await screen.findByRole("dialog", { name: "设置" });
    // 原页面保持渲染在弹窗之下
    expect(screen.getByRole("heading", { name: "回收站" })).toBeInTheDocument();
    // 左侧导航包含独立「弱标记」以及新的 AI 导航项「模型 / 供应商与密钥 / 联网搜索」，本地模式不显示网站管理与账号
    expect(within(dialog).getByRole("button", { name: "个性化" })).toHaveAttribute("aria-current", "page");
    expect(within(dialog).getByRole("button", { name: "弱标记" })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "模型" })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "供应商与密钥" })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "联网搜索" })).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "任务分配" })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "网站管理" })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "账号与数据" })).not.toBeInTheDocument();
    const githubLink = within(dialog).getByRole("link", { name: "GitHub" });
    expect(githubLink).toHaveAttribute("href", "https://github.com/doupier-AI/Clew-AI");
    expect(githubLink).toHaveAttribute("target", "_blank");

    // 切换至弱标记面板
    await user.click(within(dialog).getByRole("button", { name: "弱标记" }));
    expect(await within(dialog).findByRole("switch", { name: "概念" })).toBeChecked();

    // 关闭弹窗回到 /trash
    await user.click(within(dialog).getAllByRole("button", { name: "关闭设置" })[0]!);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "设置" })).not.toBeInTheDocument());
    expect(screen.getByRole("heading", { name: "回收站" })).toBeInTheDocument();
  });

  it("保留 /settings/ai-model 别名并直接定位到模型面板", async () => {
    stubMatchMedia(true);
    render(
      <ServicesProvider services={makeServices()}>
        <MemoryRouter initialEntries={["/settings/ai-model"]}>
          <AppRoutes />
        </MemoryRouter>
      </ServicesProvider>,
    );

    const dialog = await screen.findByRole("dialog", { name: "设置" });
    expect(within(dialog).getByRole("button", { name: "模型" })).toHaveAttribute("aria-current", "page");
    expect(await within(dialog).findByRole("heading", { name: "对话与辅助模型" })).toBeInTheDocument();
  });

  it("有未保存改动时切换分类或关闭会触发 ConfirmDialog 保护", async () => {
    stubMatchMedia(true);
    const user = userEvent.setup();
    render(
      <ServicesProvider services={makeServices()}>
        <MemoryRouter initialEntries={["/settings/personalization"]}>
          <AppRoutes />
        </MemoryRouter>
      </ServicesProvider>,
    );

    const dialog = await screen.findByRole("dialog", { name: "设置" });
    const styleGroup = await within(dialog).findByRole("radiogroup", { name: "回答风格" });
    await user.click(within(styleGroup).getByRole("radio", { name: "专业" }));

    // 尝试切换至弱标记 → 弹出放弃改动确认
    await user.click(within(dialog).getByRole("button", { name: "弱标记" }));
    const confirm = screen.getByRole("alertdialog", { name: "放弃未保存的改动？" });
    await user.click(within(confirm).getByRole("button", { name: "继续编辑" }));
    expect(within(dialog).getByRole("button", { name: "个性化" })).toHaveAttribute("aria-current", "page");

    // 再次切换并确认放弃
    await user.click(within(dialog).getByRole("button", { name: "弱标记" }));
    const confirm2 = screen.getByRole("alertdialog", { name: "放弃未保存的改动？" });
    await user.click(within(confirm2).getByRole("button", { name: "放弃改动" }));
    expect(await within(dialog).findByRole("switch", { name: "概念" })).toBeInTheDocument();

    // 在弱标记页修改弹窗解释模式后切换分类，同样触发未保存改动确认（回归修复 SettingsModal:323 onDirtyChange）
    const modeGroup = within(dialog).getByRole("radiogroup", { name: "弹窗解释默认模式" });
    await user.click(within(modeGroup).getByRole("radio", { name: "完整详讲" }));
    await user.click(within(dialog).getByRole("button", { name: "个性化" }));
    const confirm3 = screen.getByRole("alertdialog", { name: "放弃未保存的改动？" });
    await user.click(within(confirm3).getByRole("button", { name: "继续编辑" }));
    expect(within(dialog).getByRole("button", { name: "弱标记" })).toHaveAttribute("aria-current", "page");
    await user.click(within(dialog).getByRole("button", { name: "个性化" }));
    const confirm4 = screen.getByRole("alertdialog", { name: "放弃未保存的改动？" });
    await user.click(within(confirm4).getByRole("button", { name: "放弃改动" }));
    expect(within(dialog).getByRole("button", { name: "个性化" })).toHaveAttribute("aria-current", "page");
  });

  it("非管理员访问 /admin 自动重定向首页", async () => {
    stubMatchMedia(true);
    function PathEcho() {
      return <p data-testid="path">{useLocation().pathname}</p>;
    }
    const { WebsiteAdminPage } = await import("./WebsiteAdminPage");
    render(
      <ServicesProvider services={makeServices()}>
        <MemoryRouter initialEntries={["/admin"]}>
          <Routes>
            <Route path="/" element={<PathEcho />} />
            <Route path="/admin" element={<WebsiteAdminPage />} />
          </Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );
    expect(await screen.findByTestId("path")).toHaveTextContent("/");
  });

  it("偏好组新增「功能介绍」重看页：6 张卡片单实例原地展开卸载，开关与重置正常调用接口", async () => {
    stubMatchMedia(true);
    const user = userEvent.setup();
    let guideState = {
      seen: { brain_cloud: "2026-12-03T12:00:00.000Z" } as Partial<Record<string, string>>,
      dismissedAll: false,
    };
    const getFeatureGuideState = vi.fn(async () => ({ ...guideState, seen: { ...guideState.seen } }));
    const updateFeatureGuideState = vi.fn(async (input: { dismissedAll: boolean } | { reset: true }) => {
      if ("reset" in input) {
        guideState = { seen: {}, dismissedAll: false };
      } else {
        guideState = { ...guideState, dismissedAll: input.dismissedAll };
      }
      return { ...guideState, seen: { ...guideState.seen } };
    });

    const { container } = render(
      <ServicesProvider
        services={makeServices({
          getFeatureGuideState: getFeatureGuideState as ApiClient["getFeatureGuideState"],
          updateFeatureGuideState: updateFeatureGuideState as ApiClient["updateFeatureGuideState"],
        })}
      >
        <MemoryRouter initialEntries={["/settings/feature-guides"]}>
          <AppRoutes />
        </MemoryRouter>
      </ServicesProvider>,
    );

    const dialog = await screen.findByRole("dialog", { name: "设置" });
    expect(within(dialog).getByRole("button", { name: "功能介绍" })).toHaveAttribute("aria-current", "page");

    const cards = container.querySelectorAll("[data-guide-card]");
    expect(cards).toHaveLength(6);
    expect(within(dialog).getByText("交互式可视化解释")).toBeInTheDocument();
    expect(within(dialog).getByText("已看过")).toBeInTheDocument();

    // 默认未展开任何播放器
    expect(container.querySelectorAll(".feature-guide-player")).toHaveLength(0);

    // 展开第一张卡
    const brainCard = container.querySelector('[data-guide-card="brain_cloud"]') as HTMLElement;
    await user.click(within(brainCard).getByRole("button", { name: "观看演示" }));
    expect(container.querySelectorAll(".feature-guide-player")).toHaveLength(1);
    expect(brainCard.querySelector('[data-guide-id="brain_cloud"]')).not.toBeNull();

    // 切卡展开另一张卡：前一个实例立即卸载，仍只保留 1 个播放器
    const vizCard = container.querySelector('[data-guide-card="interactive_viz"]') as HTMLElement;
    await user.click(within(vizCard).getByRole("button", { name: "观看演示" }));
    expect(container.querySelectorAll(".feature-guide-player")).toHaveLength(1);
    expect(brainCard.querySelector('[data-guide-id="brain_cloud"]')).toBeNull();
    expect(vizCard.querySelector('[data-guide-id="interactive_viz"]')).not.toBeNull();

    // 点收起演示立即卸载
    await user.click(within(vizCard).getByRole("button", { name: "收起演示" }));
    expect(container.querySelectorAll(".feature-guide-player")).toHaveLength(0);

    // 切换自动引导总开关
    const autoSwitch = await within(dialog).findByRole("switch", { name: "自动展示首次功能引导" });
    expect(autoSwitch).toBeChecked();
    await user.click(autoSwitch);
    expect(updateFeatureGuideState).toHaveBeenCalledWith({ dismissedAll: true });
    await waitFor(() => expect(autoSwitch).not.toBeChecked());

    // 点击重置引导记录
    await user.click(within(dialog).getByRole("button", { name: "重置引导记录" }));
    expect(updateFeatureGuideState).toHaveBeenCalledWith({ reset: true });
    await waitFor(() => expect(autoSwitch).toBeChecked());
    expect(within(dialog).queryByText("已看过")).not.toBeInTheDocument();
  });

  it("偏好组新增「回答内可视化」：即时切换不触发脏保护，窄屏返回分类列表立即卸载内联视频", async () => {
    stubMatchMedia(false);
    const user = userEvent.setup();
    const updateVisualizationSettings = vi.fn(async (prefs: { enabled: boolean }) => prefs);
    const markFeatureGuideSeen = vi.fn(async () => ({
      seen: { interactive_viz: "2026-12-04T00:00:00.000Z" },
      dismissedAll: false,
    }));

    render(
      <ServicesProvider
        services={makeServices({
          getVisualizationSettings: vi.fn(async () => ({ enabled: false })),
          updateVisualizationSettings,
          getFeatureGuideState: vi.fn(async () => ({ seen: {}, dismissedAll: false })),
          markFeatureGuideSeen: markFeatureGuideSeen as ApiClient["markFeatureGuideSeen"],
        })}
      >
        <MemoryRouter initialEntries={["/settings/visualization"]}>
          <AppRoutes />
        </MemoryRouter>
      </ServicesProvider>,
    );

    const dialog = await screen.findByRole("dialog", { name: "设置" });
    expect(within(dialog).getByRole("button", { name: "回答内可视化" })).toHaveAttribute("aria-current", "page");

    const toggle = await within(dialog).findByRole("switch", { name: "在回答中按需生成可视化图表" });
    expect(toggle).not.toBeChecked();
    await user.click(toggle);
    expect(updateVisualizationSettings).toHaveBeenCalledWith({ enabled: true });
    expect(await within(dialog).findByTestId("viz-inline-guide")).toBeInTheDocument();

    // 窄屏点击返回设置分类（←）时虽然设置面板仅 display:none 不卸载，仍通过 paneLeaveSeq 立即卸载内联视频
    await user.click(within(dialog).getByRole("button", { name: "返回设置分类" }));
    expect(within(dialog).queryByTestId("viz-inline-guide")).not.toBeInTheDocument();
    expect(screen.queryByRole("alertdialog", { name: "放弃未保存的改动？" })).not.toBeInTheDocument();

    // 切到其他设置分类不触发未保存改动确认弹窗
    await user.click(within(dialog).getByRole("button", { name: "弱标记" }));
    expect(screen.queryByRole("alertdialog", { name: "放弃未保存的改动？" })).not.toBeInTheDocument();
    expect(await within(dialog).findByRole("switch", { name: "概念" })).toBeInTheDocument();
  });
});
