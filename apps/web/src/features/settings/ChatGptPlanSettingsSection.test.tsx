import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import { ServicesProvider, type AppServices } from "../../app/services";
import { ChatGptPlanSettingsSection } from "./ChatGptPlanSettingsSection";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function show(api: Partial<ApiClient>) {
  const onChanged = vi.fn();
  render(<ServicesProvider services={{ api } as AppServices}>
    <ChatGptPlanSettingsSection onChanged={onChanged} onCancelEdit={vi.fn()} />
  </ServicesProvider>);
  return { onChanged };
}

describe("ChatGPT 订阅设置", () => {
  it("提供独立浏览器授权、等待与取消；首次授权请求未完成时也能取消", async () => {
    const user = userEvent.setup();
    const close = vi.fn();
    vi.spyOn(window, "open").mockReturnValue({ close, closed: false, location: { href: "about:blank" } } as unknown as Window);
    let finish!: (value: Awaited<ReturnType<ApiClient["startChatGptPlanAuthorization"]>>) => void;
    const cancel = vi.fn().mockResolvedValue({ status: "cancelled", configured: false, message: "已取消本次授权。" });
    show({ getChatGptPlanConnection: vi.fn().mockResolvedValue({ status: "disconnected", configured: false }),
      startChatGptPlanAuthorization: vi.fn().mockReturnValue(new Promise((resolve) => { finish = resolve; })), cancelChatGptPlanAuthorization: cancel });
    await user.click(await screen.findByRole("button", { name: "连接 ChatGPT 订阅" }));
    await user.click(await screen.findByRole("button", { name: "取消授权" }));
    expect(cancel).toHaveBeenCalledOnce();
    expect(await screen.findByText("授权已取消")).toBeVisible();
    finish({ authorizationUrl: "https://auth.openai.com/authorize?state=late", connection: { status: "connecting", configured: false } });
    await waitFor(() => expect(screen.queryByRole("link", { name: "打开授权页面" })).not.toBeInTheDocument());
    expect(close).toHaveBeenCalled();
    expect(screen.queryByLabelText("API Key")).not.toBeInTheDocument();
  });

  it("只从账号模型列表保存正常配置，断开说明本地连接含义", async () => {
    const user = userEvent.setup();
    const save = vi.fn().mockResolvedValue({ id: "plan-profile" });
    const disconnect = vi.fn().mockResolvedValue({ status: "disconnected", configured: false, message: "已断开 Clew 的本地连接，ChatGPT 订阅仍然保留。" });
    const { onChanged } = show({ getChatGptPlanConnection: vi.fn().mockResolvedValue({ status: "connected", configured: true, email: "person@example.test" }),
      getChatGptPlanModels: vi.fn().mockResolvedValue([{ slug: "gpt-account-model", displayName: "Account Model" }]), saveProviderProfile: save, disconnectChatGptPlan: disconnect });
    const models = await screen.findByRole("combobox", { name: "账号可用模型" });
    await user.click(models);
    const option = await screen.findByRole("option", { name: "Account Model（gpt-account-model）" });
    expect(option).toBeVisible();
    await user.click(option);
    await user.type(screen.getByLabelText("订阅连接名称"), "我的订阅模型");
    await user.click(screen.getByRole("button", { name: "保存订阅连接" }));
    expect(save).toHaveBeenCalledWith({ id: undefined, providerId: "openai-chatgpt-plan", model: "gpt-account-model", enabledModels: ["gpt-account-model"], displayName: "我的订阅模型" });
    expect(save.mock.calls[0][0]).not.toHaveProperty("apiKey");
    expect(onChanged).toHaveBeenCalledOnce();
    await user.click(screen.getByRole("button", { name: "断开本地连接" }));
    expect(disconnect).toHaveBeenCalledOnce();
    expect(await screen.findByText(/订阅仍然保留/)).toBeVisible();
    expect(screen.queryByRole("combobox", { name: "账号可用模型" })).not.toBeInTheDocument();
  });

  it("官方授权页隔离窗口引用后仍等待服务端结果，不误取消授权", async () => {
    const user = userEvent.setup();
    const oauthWindow = { close: vi.fn(), closed: false, location: { href: "about:blank" } };
    vi.spyOn(window, "open").mockReturnValue(oauthWindow as unknown as Window);
    const cancel = vi.fn().mockResolvedValue({ status: "cancelled", configured: false });
    const getConnection = vi.fn()
      .mockResolvedValueOnce({ status: "disconnected", configured: false })
      .mockResolvedValue({ status: "connected", configured: true });
    show({ getChatGptPlanConnection: getConnection, cancelChatGptPlanAuthorization: cancel,
      getChatGptPlanModels: vi.fn().mockResolvedValue([]),
      startChatGptPlanAuthorization: vi.fn().mockResolvedValue({ authorizationUrl: "https://auth.openai.com/authorize",
        connection: { status: "connecting", configured: false } }) });
    await user.click(await screen.findByRole("button", { name: "连接 ChatGPT 订阅" }));
    await screen.findByRole("link", { name: "打开授权页面" });
    oauthWindow.closed = true;
    expect(await screen.findByText("已连接", {}, { timeout: 2_500 })).toBeVisible();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("模型列表和授权网络失败显示可重试状态，不手填 token 或假造模型", async () => {
    const user = userEvent.setup();
    vi.spyOn(window, "open").mockReturnValue(null);
    const getConnection = vi.fn()
      .mockResolvedValueOnce({ status: "connected", configured: true })
      .mockResolvedValueOnce({ status: "connected", configured: true })
      .mockResolvedValue({ status: "failed", configured: true });
    const start = vi.fn().mockRejectedValue(new Error("无法打开 ChatGPT 授权，请检查网络后重试。"));
    show({ getChatGptPlanConnection: getConnection,
      getChatGptPlanModels: vi.fn().mockRejectedValue(new Error("账号模型列表暂不可用。")), startChatGptPlanAuthorization: start });
    expect(await screen.findByRole("alert")).toHaveTextContent("账号模型列表暂不可用");
    expect(screen.getByRole("button", { name: "保存订阅连接" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "重新连接 ChatGPT" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("检查网络后重试");
  });

  it("connecting 轮询出错时按指数退避并在连续失败 5 次后停止，不产生无限重渲染循环", async () => {
    vi.useFakeTimers();
    const getConnection = vi
      .fn()
      .mockResolvedValueOnce({ status: "connecting", configured: false })
      .mockRejectedValue(new Error("poll network error"));

    const { unmount } = render(
      <ServicesProvider services={{ api: { getChatGptPlanConnection: getConnection } as unknown as ApiClient } as AppServices}>
        <ChatGptPlanSettingsSection onChanged={vi.fn()} onCancelEdit={vi.fn()} />
      </ServicesProvider>,
    );

    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(getConnection).toHaveBeenCalledTimes(1);

      // 1st connecting poll at 1000ms -> failure #1
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(getConnection).toHaveBeenCalledTimes(2);

      // Failure #1 -> backoff 2000ms (must NOT loop synchronously on error)
      await act(async () => { await vi.advanceTimersByTimeAsync(1999); });
      expect(getConnection).toHaveBeenCalledTimes(2);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(getConnection).toHaveBeenCalledTimes(3);

      // Failure #2 -> backoff 4000ms
      await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
      expect(getConnection).toHaveBeenCalledTimes(4);

      // Failure #3 -> backoff 8000ms
      await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
      expect(getConnection).toHaveBeenCalledTimes(5);

      // Failure #4 -> backoff 8000ms (5th polling failure)
      await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
      expect(getConnection).toHaveBeenCalledTimes(6);

      // After 5 polling failures, stops completely -> advancing 30s makes ZERO more calls
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(getConnection).toHaveBeenCalledTimes(6);
      expect(screen.getByRole("alert")).toHaveTextContent("无法读取授权进度");
    } finally {
      unmount();
    }
  });
});
