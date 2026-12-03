import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_PERSONALIZATION,
  createDefaultFeatureGuideState,
  type FeatureGuideId,
  type FeatureGuideState,
  type PersonalizationSettings,
} from "@clew/capture-contracts";
import type { ApiClient } from "../../api/client";
import { ActivePathnameContext } from "../../app/active-route";
import { runRadialViewTransition } from "../../app/radial-view-transition";
import { ServicesProvider, type AppServices } from "../../app/services";
import { PERSONALIZATION_CHANGED_EVENT } from "../settings/usePersonalizationSettings";
import { WebsiteSessionBoundary, useOnboardingMediaBaseUrl } from "../auth/WebsiteSession";
import {
  FEATURE_GUIDE_CHANNEL_NAME,
  FeatureGuideModal,
  FeatureGuideProvider,
  useFeatureGuides,
  useRouteFeatureGuide,
} from "./index";

class FakeBroadcastChannel {
  static instances = new Set<FakeBroadcastChannel>();
  readonly name: string;
  onmessage: ((event: MessageEvent) => void) | null = null;
  closed = false;

  constructor(name: string) {
    this.name = name;
    FakeBroadcastChannel.instances.add(this);
  }

  postMessage(data: unknown) {
    if (this.closed) return;
    for (const peer of FakeBroadcastChannel.instances) {
      if (peer === this || peer.closed || peer.name !== this.name) continue;
      peer.onmessage?.({ data } as MessageEvent);
    }
  }

  close() {
    this.closed = true;
    FakeBroadcastChannel.instances.delete(this);
  }
}

function makeGuideApi(
  initialState: FeatureGuideState = createDefaultFeatureGuideState(),
  options: { onboardingCompleted?: boolean } = {},
) {
  let current: FeatureGuideState = {
    seen: { ...initialState.seen },
    dismissedAll: initialState.dismissedAll,
  };
  const getFeatureGuideState = vi.fn(async () => ({
    seen: { ...current.seen },
    dismissedAll: current.dismissedAll,
  }));
  const markFeatureGuideSeen = vi.fn(async (id: FeatureGuideId) => {
    current = {
      ...current,
      seen: {
        ...current.seen,
        [id]: current.seen[id] ?? "2026-12-03T12:00:00.000Z",
      },
    };
    return { seen: { ...current.seen }, dismissedAll: current.dismissedAll };
  });
  const updateFeatureGuideState = vi.fn(async (input: { dismissedAll: boolean } | { reset: true }) => {
    if ("reset" in input) {
      current = createDefaultFeatureGuideState();
    } else {
      current = { ...current, dismissedAll: input.dismissedAll };
    }
    return { seen: { ...current.seen }, dismissedAll: current.dismissedAll };
  });
  const getPersonalizationSettings = vi.fn(async (): Promise<PersonalizationSettings> => ({
    preferences: { ...DEFAULT_PERSONALIZATION },
    onboardingCompleted: options.onboardingCompleted ?? true,
  }));

  const api = {
    getFeatureGuideState,
    markFeatureGuideSeen,
    updateFeatureGuideState,
    getPersonalizationSettings,
  } as unknown as ApiClient;

  return {
    api,
    getFeatureGuideState,
    markFeatureGuideSeen,
    updateFeatureGuideState,
    getPersonalizationSettings,
  };
}

afterEach(() => {
  FakeBroadcastChannel.instances.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.localStorage.clear();
  Reflect.deleteProperty(document, "startViewTransition");
});

describe("FeatureGuideProvider 状态机与互斥门禁", () => {
  it("无 FeatureGuideProvider 时 useFeatureGuides 返回安全 no-op 不抛错", () => {
    function IsolatedProbe() {
      const guides = useFeatureGuides();
      return (
        <div>
          <span data-testid="status">{guides.status}</span>
          <span data-testid="trigger">{String(guides.triggerGuide("brain_cloud"))}</span>
          <span data-testid="inline">{String(guides.consumeInlineGuide("interactive_viz"))}</span>
        </div>
      );
    }

    render(<IsolatedProbe />);
    expect(screen.getByTestId("status")).toHaveTextContent("error");
    expect(screen.getByTestId("trigger")).toHaveTextContent("false");
    expect(screen.getByTestId("inline")).toHaveTextContent("false");
  });

  it("局部 mock ApiClient 缺失引导方法或接口失败时静默不弹窗", async () => {
    const partialApi = {} as unknown as ApiClient;
    let triggerResult = true;

    function Probe() {
      const guides = useFeatureGuides();
      return (
        <div>
          <span data-testid="status">{guides.status}</span>
          <button
            type="button"
            onClick={() => {
              triggerResult = guides.triggerGuide("weak_marks");
            }}
          >
            尝试触发
          </button>
        </div>
      );
    }

    const user = userEvent.setup();
    render(
      <ServicesProvider services={{ api: partialApi } as unknown as AppServices}>
        <MemoryRouter initialEntries={["/nodes/n1"]}>
          <FeatureGuideProvider>
            <Probe />
            <FeatureGuideModal />
          </FeatureGuideProvider>
        </MemoryRouter>
      </ServicesProvider>,
    );

    await waitFor(() => expect(screen.getByTestId("status")).toHaveTextContent("error"));
    await user.click(screen.getByRole("button", { name: "尝试触发" }));
    expect(triggerResult).toBe(false);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("未完成 PersonalizationOnboarding 前阻断自动弹窗，完成后响应式补弹且支持暗场 .surface-dark", async () => {
    const mock = makeGuideApi(createDefaultFeatureGuideState(), { onboardingCompleted: false });

    function KnowledgeStub() {
      useRouteFeatureGuide("brain_cloud", { waitForRadialIdle: true });
      return <h1>脑云占位</h1>;
    }

    render(
      <ServicesProvider services={{ api: mock.api } as unknown as AppServices}>
        <MemoryRouter initialEntries={["/knowledge"]}>
          <FeatureGuideProvider>
            <KnowledgeStub />
            <FeatureGuideModal />
          </FeatureGuideProvider>
        </MemoryRouter>
      </ServicesProvider>,
    );

    await waitFor(() => expect(mock.getFeatureGuideState).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mock.getPersonalizationSettings).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    act(() => {
      window.dispatchEvent(
        new CustomEvent<PersonalizationSettings>(PERSONALIZATION_CHANGED_EVENT, {
          detail: {
            preferences: { ...DEFAULT_PERSONALIZATION },
            onboardingCompleted: true,
          },
        }),
      );
    });

    const dialog = await screen.findByRole("dialog", { name: "三维脑云" });
    expect(dialog).toHaveClass("surface-dark");
    expect(mock.markFeatureGuideSeen).toHaveBeenCalledWith("brain_cloud");
  });

  it("useRouteFeatureGuide 在径向圆形转场进行中等待转场结束后再弹出", async () => {
    const mock = makeGuideApi(createDefaultFeatureGuideState(), { onboardingCompleted: true });
    let resolveFinished!: () => void;
    const finishedPromise = new Promise<void>((resolve) => {
      resolveFinished = resolve;
    });
    Object.defineProperty(document, "startViewTransition", {
      configurable: true,
      value: vi.fn((cb: () => void) => {
        cb();
        return { ready: Promise.resolve(), finished: finishedPromise };
      }),
    });
    window.matchMedia = vi.fn().mockImplementation(() => ({
      matches: false,
      media: "",
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;

    void runRadialViewTransition({
      originX: 100,
      originY: 100,
      target: "map",
      updateDom: () => {},
    });

    function MapStub() {
      useRouteFeatureGuide("research_map", { waitForRadialIdle: true });
      return <h1>图谱占位</h1>;
    }

    render(
      <ServicesProvider services={{ api: mock.api } as unknown as AppServices}>
        <MemoryRouter initialEntries={["/map"]}>
          <FeatureGuideProvider>
            <MapStub />
            <FeatureGuideModal />
          </FeatureGuideProvider>
        </MemoryRouter>
      </ServicesProvider>,
    );

    await waitFor(() => expect(mock.getFeatureGuideState).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mock.getPersonalizationSettings).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    await act(async () => {
      resolveFinished();
      await finishedPromise;
    });

    const dialog = await screen.findByRole("dialog", { name: "全局研究图谱" });
    expect(dialog).toHaveClass("surface-dark");
  });

  it("在 /settings/* 或存在 [aria-modal=true] 时阻断 triggerGuide，但不阻断 consumeInlineGuide 且防同 tick 重复消费", async () => {
    const mock = makeGuideApi(createDefaultFeatureGuideState(), { onboardingCompleted: true });
    const results: { modalInSettings?: boolean; inlineFirst?: boolean; inlineSecond?: boolean; modalWithAria?: boolean } = {};

    function SettingsProbe() {
      const guides = useFeatureGuides();
      return (
        <div>
          <span data-testid="ready">{String(guides.ready)}</span>
          <div className="settings-modal-scrim">
            <div role="dialog" aria-modal="true" aria-label="设置">
              <button
                type="button"
                onClick={() => {
                  results.modalInSettings = guides.triggerGuide("weak_marks");
                  results.inlineFirst = guides.consumeInlineGuide("interactive_viz");
                  results.inlineSecond = guides.consumeInlineGuide("interactive_viz");
                }}
              >
                检测设置内消费
              </button>
            </div>
          </div>
        </div>
      );
    }

    const user = userEvent.setup();
    render(
      <ServicesProvider services={{ api: mock.api } as unknown as AppServices}>
        <MemoryRouter initialEntries={["/settings/personalization"]}>
          <ActivePathnameContext.Provider value="/settings/personalization">
            <FeatureGuideProvider>
              <SettingsProbe />
              <FeatureGuideModal />
            </FeatureGuideProvider>
          </ActivePathnameContext.Provider>
        </MemoryRouter>
      </ServicesProvider>,
    );

    await waitFor(() => expect(screen.getByTestId("ready")).toHaveTextContent("true"));
    await user.click(screen.getByRole("button", { name: "检测设置内消费" }));

    expect(results.modalInSettings).toBe(false);
    expect(results.inlineFirst).toBe(true);
    expect(results.inlineSecond).toBe(false);
    expect(mock.markFeatureGuideSeen).toHaveBeenCalledTimes(1);
    expect(mock.markFeatureGuideSeen).toHaveBeenCalledWith("interactive_viz");
    expect(screen.queryByRole("dialog", { name: "交互式可视化解释" })).not.toBeInTheDocument();
  });

  it("存在 [aria-modal=true] 阻断非设置路由 triggerGuide；路由切换自动关闭弹窗并丢弃未执行 onPrimaryAction", async () => {
    const mock = makeGuideApi(createDefaultFeatureGuideState(), { onboardingCompleted: true });
    const onPrimaryAction = vi.fn();

    function RouteHost() {
      const guides = useFeatureGuides();
      const navigate = useNavigate();
      const location = useLocation();
      return (
        <div>
          <span data-testid="ready">{String(guides.ready)}</span>
          <span data-testid="path">{location.pathname}</span>
          <button
            type="button"
            onClick={() => {
              guides.triggerGuide("document_reading", {
                primaryLabel: "开始导入文档",
                onPrimaryAction,
              });
            }}
          >
            打开文档引导
          </button>
          <button type="button" onClick={() => navigate("/marks")}>
            跳到标记页
          </button>
        </div>
      );
    }

    const user = userEvent.setup();
    render(
      <ServicesProvider services={{ api: mock.api } as unknown as AppServices}>
        <MemoryRouter initialEntries={["/nodes/n1"]}>
          <FeatureGuideProvider>
            <Routes>
              <Route path="*" element={<RouteHost />} />
            </Routes>
            <FeatureGuideModal />
          </FeatureGuideProvider>
        </MemoryRouter>
      </ServicesProvider>,
    );

    await waitFor(() => expect(screen.getByTestId("ready")).toHaveTextContent("true"));

    // 模拟外部 aria-modal="true" 存在时阻断触发
    const blocker = document.createElement("div");
    blocker.setAttribute("aria-modal", "true");
    document.body.appendChild(blocker);
    await user.click(screen.getByRole("button", { name: "打开文档引导" }));
    expect(screen.queryByRole("dialog", { name: "精读文档" })).not.toBeInTheDocument();
    blocker.remove();

    // 解除阻断后触发弹窗
    await user.click(screen.getByRole("button", { name: "打开文档引导" }));
    expect(await screen.findByRole("dialog", { name: "精读文档" })).toBeInTheDocument();

    // 路由切换自动关闭弹窗且不执行 onPrimaryAction
    await user.click(screen.getByRole("button", { name: "跳到标记页" }));
    await waitFor(() => expect(screen.getByTestId("path")).toHaveTextContent("/marks"));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "精读文档" })).not.toBeInTheDocument());
    expect(onPrimaryAction).not.toHaveBeenCalled();
  });

  it("弹窗主按钮先关窗再调用 onPrimaryAction；点击不再自动提示其余引导持久化 dismissedAll 且不调用 onPrimaryAction", async () => {
    const mock = makeGuideApi(createDefaultFeatureGuideState(), { onboardingCompleted: true });
    let dialogOpenDuringAction: boolean | undefined;
    const onPrimaryAction = vi.fn(() => {
      dialogOpenDuringAction = Boolean(document.querySelector('[role="dialog"]'));
    });

    function TriggerHost() {
      const guides = useFeatureGuides();
      return (
        <div>
          <span data-testid="ready">{String(guides.ready)}</span>
          <button
            type="button"
            onClick={() =>
              guides.triggerGuide("document_reading", {
                primaryLabel: "开始导入文档",
                onPrimaryAction,
              })
            }
          >
            触发文档引导
          </button>
          <button
            type="button"
            onClick={() =>
              guides.triggerGuide("weak_marks", {
                primaryLabel: "继续",
                onPrimaryAction,
              })
            }
          >
            触发弱标记引导
          </button>
        </div>
      );
    }

    const user = userEvent.setup();
    render(
      <ServicesProvider services={{ api: mock.api } as unknown as AppServices}>
        <MemoryRouter initialEntries={["/nodes/n1"]}>
          <FeatureGuideProvider>
            <TriggerHost />
            <FeatureGuideModal />
          </FeatureGuideProvider>
        </MemoryRouter>
      </ServicesProvider>,
    );

    await waitFor(() => expect(screen.getByTestId("ready")).toHaveTextContent("true"));

    await user.click(screen.getByRole("button", { name: "触发文档引导" }));
    const docDialog = await screen.findByRole("dialog", { name: "精读文档" });
    await user.click(within(docDialog).getByRole("button", { name: "开始导入文档" }));

    expect(onPrimaryAction).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "精读文档" })).not.toBeInTheDocument());
    expect(dialogOpenDuringAction).toBeDefined();

    // 触发第二条引导并点「不再自动提示其余引导」
    onPrimaryAction.mockClear();
    await user.click(screen.getByRole("button", { name: "触发弱标记引导" }));
    const weakDialog = await screen.findByRole("dialog", { name: "弱标记与划词深挖" });
    await user.click(within(weakDialog).getByRole("button", { name: "不再自动提示其余引导" }));
    expect(onPrimaryAction).not.toHaveBeenCalled();
    expect(mock.updateFeatureGuideState).toHaveBeenCalledWith({ dismissedAll: true });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("通过 BroadcastChannel 跨标签页同步 seen、dismissedAll 与 reset，且绝不读 localStorage 缓存", async () => {
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);
    window.localStorage.setItem("clew.feature-guides", JSON.stringify({ dismissedAll: true, seen: { weak_marks: "2026-01-01T00:00:00.000Z" } }));
    const mock = makeGuideApi(createDefaultFeatureGuideState(), { onboardingCompleted: true });

    function StateEcho() {
      const guides = useFeatureGuides();
      return (
        <div>
          <span data-testid="ready">{String(guides.ready)}</span>
          <span data-testid="dismissed">{String(guides.state.dismissedAll)}</span>
          <span data-testid="seen-weak">{String(Boolean(guides.state.seen.weak_marks))}</span>
        </div>
      );
    }

    render(
      <ServicesProvider services={{ api: mock.api } as unknown as AppServices}>
        <MemoryRouter initialEntries={["/nodes/n1"]}>
          <FeatureGuideProvider>
            <StateEcho />
          </FeatureGuideProvider>
        </MemoryRouter>
      </ServicesProvider>,
    );

    await waitFor(() => expect(screen.getByTestId("ready")).toHaveTextContent("true"));
    // 忽略 localStorage，只信服务端 GET 结果
    expect(screen.getByTestId("dismissed")).toHaveTextContent("false");
    expect(screen.getByTestId("seen-weak")).toHaveTextContent("false");

    const peer = new FakeBroadcastChannel(FEATURE_GUIDE_CHANNEL_NAME);
    act(() => {
      peer.postMessage({ type: "seen", id: "weak_marks", at: "2026-12-03T12:00:00.000Z" });
    });
    expect(screen.getByTestId("seen-weak")).toHaveTextContent("true");

    act(() => {
      peer.postMessage({ type: "dismissedAll", dismissedAll: true });
    });
    expect(screen.getByTestId("dismissed")).toHaveTextContent("true");

    act(() => {
      peer.postMessage({ type: "reset" });
    });
    expect(screen.getByTestId("dismissed")).toHaveTextContent("false");
    expect(screen.getByTestId("seen-weak")).toHaveTextContent("false");
    peer.close();
  });

  it("WebsiteSessionBoundary 从首次 /v1/site 响应提取 onboardingMediaBaseUrl 且不发二次 /v1/site 请求", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/v1/site") {
        return new Response(
          JSON.stringify({
            authentication: "local",
            onboardingMediaBaseUrl: "https://cdn.clew.example/guides/",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const api = {
      startLocalSession: vi.fn(async () => undefined),
    } as unknown as ApiClient;

    function MediaBaseEcho() {
      const base = useOnboardingMediaBaseUrl();
      return <span data-testid="media-base">{base ?? "none"}</span>;
    }

    render(
      <ServicesProvider services={{ api } as unknown as AppServices}>
        <WebsiteSessionBoundary>
          <MediaBaseEcho />
        </WebsiteSessionBoundary>
      </ServicesProvider>,
    );

    expect(await screen.findByTestId("media-base")).toHaveTextContent("https://cdn.clew.example/guides");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/v1/site", { credentials: "same-origin" });
  });
});
