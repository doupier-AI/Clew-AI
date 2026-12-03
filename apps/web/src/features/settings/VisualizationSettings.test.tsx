import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_PERSONALIZATION, type FeatureGuideState, type VisualizationPreferences } from "@clew/capture-contracts";
import type { ApiClient } from "../../api/client";
import { ServicesProvider, type AppServices } from "../../app/services";
import { FeatureGuideProvider } from "../guides";
import { VisualizationSettings } from "./VisualizationSettings";

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeServices(overrides: Partial<ApiClient> = {}): AppServices {
  const api = {
    getPersonalizationSettings: vi.fn(async () => ({
      preferences: { ...DEFAULT_PERSONALIZATION },
      onboardingCompleted: true,
    })),
    getVisualizationSettings: vi.fn(async (): Promise<VisualizationPreferences> => ({ enabled: false })),
    updateVisualizationSettings: vi.fn(async (input: VisualizationPreferences): Promise<VisualizationPreferences> => input),
    getFeatureGuideState: vi.fn(async (): Promise<FeatureGuideState> => ({ seen: {}, dismissedAll: false })),
    markFeatureGuideSeen: vi.fn(async (id: string): Promise<FeatureGuideState> => ({
      seen: { [id]: "2026-12-04T00:00:00.000Z" } as FeatureGuideState["seen"],
      dismissedAll: false,
    })),
    updateFeatureGuideState: vi.fn(async (): Promise<FeatureGuideState> => ({ seen: {}, dismissedAll: false })),
    ...overrides,
  } as unknown as ApiClient;
  return { api, connectTaskEvents: vi.fn() } as unknown as AppServices;
}

describe("VisualizationSettings 回答内可视化开关与首次原地引导", () => {
  it("默认关闭且无底部保存按钮；首次 false -> true 落盘成功后原地展开播放器并标 seen，且不因 seen 变更而瞬闪消失", async () => {
    const user = userEvent.setup();
    const updateVisualizationSettings = vi.fn(async (input: VisualizationPreferences) => input);
    const markFeatureGuideSeen = vi.fn(async () => ({
      seen: { interactive_viz: "2026-12-04T00:00:00.000Z" },
      dismissedAll: false,
    }));
    const scrollIntoViewMock = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    render(
      <MemoryRouter initialEntries={["/settings/visualization"]}>
        <ServicesProvider
          services={makeServices({
            updateVisualizationSettings,
            markFeatureGuideSeen: markFeatureGuideSeen as ApiClient["markFeatureGuideSeen"],
          })}
        >
          <FeatureGuideProvider>
            <VisualizationSettings />
          </FeatureGuideProvider>
        </ServicesProvider>
      </MemoryRouter>,
    );

    const toggle = await screen.findByRole("switch", { name: "在回答中按需生成可视化图表" });
    expect(toggle).not.toBeChecked();
    expect(screen.queryByRole("button", { name: /保存/ })).not.toBeInTheDocument();
    expect(screen.queryByTestId("viz-inline-guide")).not.toBeInTheDocument();

    // 等待 FeatureGuideProvider ready
    await waitFor(() => expect(toggle).not.toBeDisabled());
    await user.click(toggle);

    expect(updateVisualizationSettings).toHaveBeenCalledTimes(1);
    expect(updateVisualizationSettings).toHaveBeenCalledWith({ enabled: true });
    expect(await screen.findByTestId("viz-inline-guide")).toBeInTheDocument();
    expect(screen.getByTestId("viz-inline-guide").querySelector('[data-guide-id="interactive_viz"]')).not.toBeNull();
    expect(markFeatureGuideSeen).toHaveBeenCalledWith("interactive_viz");
    expect(scrollIntoViewMock).toHaveBeenCalledWith({ behavior: "smooth", block: "nearest" });

    // markFeatureGuideSeen 异步回写后，显式 showGuide 仍保持展开（未从 !seen 派生）
    await waitFor(() => expect(markFeatureGuideSeen).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("viz-inline-guide")).toBeInTheDocument();

    // 点击收起按钮立即卸载播放器
    await user.click(screen.getByRole("button", { name: "收起功能演示" }));
    expect(screen.queryByTestId("viz-inline-guide")).not.toBeInTheDocument();

    // 拨回关闭再重新开启：已 seen 不再自动展开
    await user.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());
    await user.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
    expect(screen.queryByTestId("viz-inline-guide")).not.toBeInTheDocument();
    expect(markFeatureGuideSeen).toHaveBeenCalledTimes(1);
  });

  it("在途防连点、PUT 失败时回滚开关状态并展示错误提示且不消费 seen", async () => {
    const user = userEvent.setup();
    const deferred = makeDeferred<VisualizationPreferences>();
    const updateVisualizationSettings = vi.fn(() => deferred.promise);
    const markFeatureGuideSeen = vi.fn();

    render(
      <MemoryRouter initialEntries={["/settings/visualization"]}>
        <ServicesProvider
          services={makeServices({
            updateVisualizationSettings,
            markFeatureGuideSeen: markFeatureGuideSeen as unknown as ApiClient["markFeatureGuideSeen"],
          })}
        >
          <FeatureGuideProvider>
            <VisualizationSettings />
          </FeatureGuideProvider>
        </ServicesProvider>
      </MemoryRouter>,
    );

    const toggle = await screen.findByRole("switch", { name: "在回答中按需生成可视化图表" });
    await user.click(toggle);
    expect(toggle).toBeDisabled();
    await user.click(toggle);
    expect(updateVisualizationSettings).toHaveBeenCalledTimes(1);

    await act(async () => {
      deferred.reject(new Error("network failed"));
      await Promise.resolve();
    });

    await waitFor(() => expect(toggle).not.toBeDisabled());
    expect(toggle).not.toBeChecked();
    expect(screen.getByRole("alert")).toHaveTextContent("保存回答内可视化设置失败");
    expect(screen.queryByTestId("viz-inline-guide")).not.toBeInTheDocument();
    expect(markFeatureGuideSeen).not.toHaveBeenCalled();
  });

  it("拨回关闭或窄屏返回分类列表（paneLeaveSeq 递增）立即卸载内联视频播放器", async () => {
    const user = userEvent.setup();
    const services = makeServices();
    const { rerender } = render(
      <MemoryRouter initialEntries={["/settings/visualization"]}>
        <ServicesProvider services={services}>
          <FeatureGuideProvider>
            <VisualizationSettings paneLeaveSeq={0} />
          </FeatureGuideProvider>
        </ServicesProvider>
      </MemoryRouter>,
    );

    const toggle = await screen.findByRole("switch", { name: "在回答中按需生成可视化图表" });
    await user.click(toggle);
    expect(await screen.findByTestId("viz-inline-guide")).toBeInTheDocument();

    // 窄屏返回分类列表触发 paneLeaveSeq 递增 -> 立即卸载播放器
    rerender(
      <MemoryRouter initialEntries={["/settings/visualization"]}>
        <ServicesProvider services={services}>
          <FeatureGuideProvider>
            <VisualizationSettings paneLeaveSeq={1} />
          </FeatureGuideProvider>
        </ServicesProvider>
      </MemoryRouter>,
    );
    expect(screen.queryByTestId("viz-inline-guide")).not.toBeInTheDocument();
  });

  it("开关拨回 false 时立即卸载内联播放器", async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={["/settings/visualization"]}>
        <ServicesProvider services={makeServices()}>
          <FeatureGuideProvider>
            <VisualizationSettings />
          </FeatureGuideProvider>
        </ServicesProvider>
      </MemoryRouter>,
    );

    const toggle = await screen.findByRole("switch", { name: "在回答中按需生成可视化图表" });
    await user.click(toggle);
    expect(await screen.findByTestId("viz-inline-guide")).toBeInTheDocument();

    await user.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());
    expect(screen.queryByTestId("viz-inline-guide")).not.toBeInTheDocument();
  });

  it("PUT 在途期间组件卸载时绝不误烧 seen", async () => {
    const user = userEvent.setup();
    const deferred = makeDeferred<VisualizationPreferences>();
    const markFeatureGuideSeen = vi.fn();

    const { unmount } = render(
      <MemoryRouter initialEntries={["/settings/visualization"]}>
        <ServicesProvider
          services={makeServices({
            updateVisualizationSettings: vi.fn(() => deferred.promise),
            markFeatureGuideSeen: markFeatureGuideSeen as unknown as ApiClient["markFeatureGuideSeen"],
          })}
        >
          <FeatureGuideProvider>
            <VisualizationSettings />
          </FeatureGuideProvider>
        </ServicesProvider>
      </MemoryRouter>,
    );

    const toggle = await screen.findByRole("switch", { name: "在回答中按需生成可视化图表" });
    await user.click(toggle);
    unmount();

    await act(async () => {
      deferred.resolve({ enabled: true });
      await Promise.resolve();
    });

    expect(markFeatureGuideSeen).not.toHaveBeenCalled();
  });

  it("feature-guides 接口异常时降级放行主开关，不阻塞切换也不报错", async () => {
    const user = userEvent.setup();
    const updateVisualizationSettings = vi.fn(async (input: VisualizationPreferences) => input);

    render(
      <MemoryRouter initialEntries={["/settings/visualization"]}>
        <ServicesProvider
          services={makeServices({
            getFeatureGuideState: vi.fn(async () => {
              throw new Error("guides service unavailable");
            }),
            updateVisualizationSettings,
          })}
        >
          <FeatureGuideProvider>
            <VisualizationSettings />
          </FeatureGuideProvider>
        </ServicesProvider>
      </MemoryRouter>,
    );

    const toggle = await screen.findByRole("switch", { name: "在回答中按需生成可视化图表" });
    await user.click(toggle);

    await waitFor(() => expect(toggle).toBeChecked());
    expect(updateVisualizationSettings).toHaveBeenCalledWith({ enabled: true });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByTestId("viz-inline-guide")).not.toBeInTheDocument();
  });
});
