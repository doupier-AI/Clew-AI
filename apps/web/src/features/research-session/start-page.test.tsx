import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Link, MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import { NetworkError } from "../../api/errors";
import { ServicesProvider } from "../../app/services";
import type { AppServices } from "../../app/services";
import { SiteRuntimeProvider } from "../auth/WebsiteSession";
import { makeMessage, makeSession, makeTask } from "../../test/fakes";
import { StartPage } from "./StartPage";

function Destination() {
  const location = useLocation();
  return <><p>{location.pathname}</p><output data-testid="route-state">{JSON.stringify(location.state)}</output></>;
}

afterEach(() => sessionStorage.clear());

function accepted(id: string) {
  return { session: makeSession({ id }), task: makeTask(), inputMessage: makeMessage(), outputMessage: makeMessage() };
}

function renderStartPage(api: Partial<ApiClient>) {
  const services = {
    api: api as ApiClient,
    connectTaskEvents: vi.fn(),
  } as unknown as AppServices;
  return render(
    <ServicesProvider services={services}>
      <MemoryRouter initialEntries={["/research/new"]}>
        <Link to="/nodes/other">打开其他对话</Link>
        <Routes>
          <Route path="/research/new" element={<StartPage />} />
          <Route path="/nodes/:nodeId" element={<Destination />} />
        </Routes>
      </MemoryRouter>
    </ServicesProvider>,
  );
}

describe("StartPage 会话创建", () => {
  it("start selection is passed to the new session without changing the global route", async () => {
    const user = userEvent.setup();
    const setModelRouting = vi.fn(); const startDirectChat = vi.fn().mockResolvedValue(accepted("selected-session"));
    renderStartPage({ startDirectChat, setModelRouting,
      getAiConfiguration: vi.fn().mockResolvedValue({ mode: "real", routes: { chat: { provider: "openai", model: "a", providerProfileId: "one", thinkingSupported: false } } }),
      getModelCatalog: vi.fn().mockResolvedValue({ connections: [{ connectionId: "one", displayName: "One", providerId: "openai", enabled: true, credentialConfigured: true, discovery: "provider", models: [{ modelId: "b", source: "provider" }] }] }) });
    await user.click(await screen.findByRole("button", { name: /选择模型/ }));
    await user.click(await screen.findByRole("button", { name: "b" }));
    await user.type(screen.getByLabelText("输入消息"), "question"); await user.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(startDirectChat).toHaveBeenCalledWith("question", expect.any(String), expect.objectContaining({ modelSelection: { connectionId: "one", modelId: "b" } })));
    expect(setModelRouting).not.toHaveBeenCalled();
  });

  it("结果不确定后重试复用同一个创建幂等键", async () => {
    const user = userEvent.setup();
    const startDirectChat = vi
      .fn<ApiClient["startDirectChat"]>()
      .mockRejectedValueOnce(new NetworkError())
      .mockResolvedValueOnce(accepted("recovered-session"));
    const page = renderStartPage({ startDirectChat });

    await user.type(screen.getByLabelText("输入消息"), "保留并重试这个问题");
    await user.click(screen.getByRole("button", { name: "发送" }));
    expect(await screen.findByText("无法连接 Clew 服务。请确认 Clew 正在运行，然后重试。")).toBeInTheDocument();

    page.unmount();
    renderStartPage({ startDirectChat });
    expect(screen.getByLabelText("输入消息")).toHaveValue("保留并重试这个问题");
    await user.click(screen.getByRole("button", { name: "发送" }));
    expect(await screen.findByText("/nodes/recovered-session")).toBeInTheDocument();
    expect(startDirectChat).toHaveBeenCalledTimes(2);
    expect(startDirectChat.mock.calls[0][1]).toBeTruthy();
    expect(startDirectChat.mock.calls[1]).toEqual(startDirectChat.mock.calls[0]);
  });

  it("离开开始页后，迟到的首问回执不会切走当前页面", async () => {
    const user = userEvent.setup();
    let confirm!: (result: ReturnType<typeof accepted>) => void;
    const startDirectChat = vi.fn<ApiClient["startDirectChat"]>().mockImplementation(() => new Promise(resolve => { confirm = resolve; }));
    renderStartPage({ startDirectChat });
    await user.type(screen.getByLabelText("输入消息"), "请在后台继续");
    await user.click(screen.getByRole("button", { name: "发送" }));
    await user.click(screen.getByRole("link", { name: "打开其他对话" }));
    confirm(accepted("original"));
    await waitFor(() => expect(screen.getByText("/nodes/other")).toBeInTheDocument());
    expect(startDirectChat).toHaveBeenCalledTimes(1);
  });

  it("在输入胶囊底栏统一展示模型、思考、插入文件与置灰的新节点按钮，并隐藏联网按钮", async () => {
    renderStartPage({
      getAiConfiguration: vi.fn().mockResolvedValue({
        mode: "real",
        routes: {
          chat: {
            provider: "openai",
            model: "gpt-5.2",
            providerProfileId: "one",
            thinkingSupported: true,
            thinkingCapability: {
              status: "supported",
              protocol: "reasoning_effort",
              values: ["off", "medium", "high"],
              defaultValue: "medium",
              canDisable: true,
              output: "summary",
              source: "test",
            },
            webSearch: { available: true, route: "provider_native", fallbackAvailable: false },
          },
        },
      }),
    });

    const modelBtn = await screen.findByRole("button", { name: /选择模型，gpt-5\.2/ });
    expect(modelBtn).toHaveClass("composer-model-btn");
    expect(modelBtn.closest(".composer-tools")).not.toBeNull();
    expect(screen.getByRole("button", { name: /思考强度/ })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "联网搜索" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "插入文件" })).toBeEnabled();
    const newNodeBtn = screen.getByRole("button", { name: "新节点" });
    expect(newNodeBtn).toBeDisabled();
    expect(newNodeBtn).toHaveAttribute("title", "开始对话后可创建新节点");
  });

  it("显示继续学习最近 3 个会话，无知识点时显示 Post 巨号 0 空态", async () => {
    const sessions = [
      makeSession({ id: "s-1", title: "会话一" }),
      makeSession({ id: "s-2", title: "文档二", documentId: "doc-2" }),
      makeSession({ id: "s-3", title: "会话三" }),
      makeSession({ id: "s-4", title: "会话四" }),
    ];
    renderStartPage({
      listResearchSessions: async () => sessions,
      listMemoryKnowledge: async () => [],
    });

    expect(await screen.findByRole("heading", { name: "继续学习" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /会话一/ })).toHaveAttribute("href", "/nodes/s-1");
    expect(screen.getByRole("link", { name: /文档二/ })).toHaveAttribute("href", "/nodes/s-2/documents/doc-2");
    expect(screen.getByRole("link", { name: /会话三/ })).toHaveAttribute("href", "/nodes/s-3");
    expect(screen.queryByRole("link", { name: /会话四/ })).not.toBeInTheDocument();
    expect(screen.getByText("0")).toBeInTheDocument();
    expect(screen.getByText("个已沉淀的知识点")).toBeInTheDocument();
  });

  it("未手动点击思考时自动按模型默认均衡档提交，保证前后端状态一致", async () => {
    const user = userEvent.setup();
    const startDirectChat = vi.fn<ApiClient["startDirectChat"]>().mockResolvedValue(accepted("balanced-session"));
    renderStartPage({
      startDirectChat,
      getAiConfiguration: vi.fn().mockResolvedValue({
        mode: "real",
        routes: {
          chat: {
            provider: "deepseek",
            model: "deepseek-v4-pro",
            providerProfileId: "one",
            thinkingSupported: true,
            thinkingCapability: {
              status: "supported",
              protocol: "thinking_type",
              values: ["off", "low", "high", "max"],
              defaultValue: "low",
              canDisable: true,
              output: "reasoning_content",
              source: "test",
            },
          },
        },
      }),
    });

    expect(await screen.findByRole("button", { name: "思考强度，低" })).toHaveClass("is-toggled");
    await user.type(screen.getByLabelText("输入消息"), "什么是卷积");
    await user.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() =>
      expect(startDirectChat).toHaveBeenCalledWith(
        "什么是卷积",
        expect.any(String),
        expect.objectContaining({ webSearchMode: "on_demand", thinking: "low", thinkingEnabled: true }),
      ),
    );
  });

  it("首页底部展示 GitHub 入口，并按 /v1/site 环境变量按需渲染可点击的 ICP 与公安备案链接", () => {
    const services = {
      api: {} as ApiClient,
      connectTaskEvents: vi.fn(),
    } as unknown as AppServices;

    const first = render(
      <ServicesProvider services={services}>
        <MemoryRouter initialEntries={["/research/new"]}>
          <StartPage />
        </MemoryRouter>
      </ServicesProvider>,
    );
    const githubLink = screen.getByRole("link", { name: "GitHub" });
    expect(githubLink).toHaveAttribute("href", "https://github.com/doupier-AI/Clew-AI");
    expect(githubLink).toHaveAttribute("target", "_blank");
    expect(screen.queryByRole("link", { name: /ICP备/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /公网安备/ })).not.toBeInTheDocument();
    first.unmount();

    render(
      <SiteRuntimeProvider icpNumber="京ICP备00000001号-1" psbRecord="京公网安备 11010502000001号">
        <ServicesProvider services={services}>
          <MemoryRouter initialEntries={["/research/new"]}>
            <StartPage />
          </MemoryRouter>
        </ServicesProvider>
      </SiteRuntimeProvider>,
    );

    const icpLink = screen.getByRole("link", { name: "京ICP备00000001号-1" });
    expect(icpLink).toHaveAttribute("href", "https://beian.miit.gov.cn/");
    expect(icpLink).toHaveAttribute("target", "_blank");

    const psbLink = screen.getByRole("link", { name: "京公网安备 11010502000001号" });
    expect(psbLink).toHaveAttribute("href", "https://beian.mps.gov.cn/#/query/webSearch?code=11010502000001");
    expect(psbLink).toHaveAttribute("target", "_blank");
    expect(psbLink.querySelector("img")).toBeNull();
    expect(psbLink.querySelector("svg")).not.toBeNull();
  });
});
