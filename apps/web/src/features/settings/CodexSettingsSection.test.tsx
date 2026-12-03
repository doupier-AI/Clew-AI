import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ServicesProvider, type AppServices } from "../../app/services";
import { websiteApi } from "../auth/website-session";
import { CodexSettingsSection } from "./CodexSettingsSection";

vi.mock("../auth/website-session", () => ({ websiteApi: vi.fn() }));
afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

it("keeps an authorized connection when the catalog is empty and enables saving after refresh", async () => {
  let available = false;
  vi.mocked(websiteApi).mockImplementation(async path => {
    if (path.endsWith("/connection")) return { configured: true, status: "connected" };
    if (path.endsWith("/models")) return available ? [{ slug: "account-model", displayName: "Account model" }] : [];
    throw new Error(`Unexpected endpoint: ${path}`);
  });
  const save = vi.fn().mockResolvedValue({ id: "codex" }), onChanged = vi.fn(), user = userEvent.setup();
  render(<ServicesProvider services={{ api: { saveProviderProfile: save } } as unknown as AppServices}>
    <CodexSettingsSection profiles={[]} onChanged={onChanged} />
  </ServicesProvider>);
  expect(await screen.findByRole("alert")).toHaveTextContent("授权已连接，但未返回可选模型");
  expect(screen.getByRole("button", { name: "保存订阅连接" })).toBeDisabled();
  expect(screen.getByRole("combobox", { name: "Codex 模型" })).toBeDisabled();
  available = true;
  await user.click(screen.getByRole("button", { name: "刷新模型目录" }));
  await waitFor(() => expect(screen.getByRole("combobox", { name: "Codex 模型" })).toHaveTextContent("Account model"));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "保存订阅连接" }));
  expect(save).toHaveBeenCalledWith({ id: undefined, providerId: "openai-codex-subscription", displayName: "我的 Codex 订阅", model: "account-model", enabledModels: ["account-model"] });
  expect(onChanged).toHaveBeenCalledOnce();
});

it("explains the manual localhost callback and clears it after completion", async () => {
  let configured = false;
  vi.mocked(websiteApi).mockImplementation(async (path, method) => {
    if (path.endsWith("/connection")) return { configured, status: configured ? "connected" : "disconnected" };
    if (path.endsWith("/authorization") && method === "POST") return { transactionId: "transaction", authorizationUrl: "https://auth.openai.com/authorize", connection: { configured: false, status: "connecting" } };
    if (path.endsWith("/authorization/complete")) { configured = true; return { configured, status: "connected" }; }
    if (path.endsWith("/models")) return [{ slug: "account-model", displayName: "Account model" }];
    throw new Error(`Unexpected endpoint: ${path}`);
  });
  const user = userEvent.setup();
  render(<ServicesProvider services={{ api: {} } as AppServices}>
    <CodexSettingsSection profiles={[]} onChanged={vi.fn()} />
  </ServicesProvider>);
  await user.click(screen.getByRole("button", { name: "浏览器授权" }));
  expect(screen.getByText(/回调页面显示“无法访问”是正常的/)).toBeVisible();
  const callback = "http://localhost:1455/auth/callback?code=synthetic&state=test";
  await user.type(screen.getByLabelText("授权回调地址"), callback);
  await user.click(screen.getByRole("button", { name: "完成授权" }));
  expect(websiteApi).toHaveBeenCalledWith("/v1/chatgpt-codex/authorization/complete", "POST", { transactionId: "transaction", callbackUrl: callback });
  await waitFor(() => expect(screen.queryByLabelText("授权回调地址")).not.toBeInTheDocument());
  expect(await screen.findByRole("combobox", { name: "Codex 模型" })).toHaveTextContent("Account model");
});

it("enforces minimum 1000ms poll interval and pauses device polling when tab is hidden", async () => {
  vi.useFakeTimers();
  let visibility: DocumentVisibilityState = "visible";
  const originalDesc = Object.getOwnPropertyDescriptor(document, "visibilityState");
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });

  let pollCount = 0;
  vi.mocked(websiteApi).mockImplementation(async (path) => {
    if (path.endsWith("/connection")) return { configured: false, status: "disconnected" };
    if (path.endsWith("/device/start")) {
      return {
        transactionId: "tx-1",
        userCode: "CODE-123",
        verificationUrl: "https://auth.openai.com/device",
        intervalMs: 50,
        connection: { configured: false, status: "connecting" },
      };
    }
    if (path.endsWith("/device/poll")) {
      pollCount += 1;
      return {
        pending: pollCount < 2,
        intervalMs: 10,
        connection: { configured: pollCount >= 2, status: pollCount >= 2 ? "connected" : "connecting" },
      };
    }
    if (path.endsWith("/models")) return [{ slug: "account-model", displayName: "Account model" }];
    throw new Error(`Unexpected endpoint: ${path}`);
  });

  const { unmount } = render(
    <ServicesProvider services={{ api: {} } as AppServices}>
      <CodexSettingsSection profiles={[]} onChanged={vi.fn()} />
    </ServicesProvider>,
  );

  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "设备码授权" }));
      await Promise.resolve();
    });
    expect(pollCount).toBe(0);

    // Server returned intervalMs=50 -> clamped to minimum 1000ms
    await act(async () => { await vi.advanceTimersByTimeAsync(999); });
    expect(pollCount).toBe(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(pollCount).toBe(1);

    // Pause while hidden even past 1000ms
    visibility = "hidden";
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(pollCount).toBe(1);

    // Resume on visible -> polls immediately and completes
    visibility = "visible";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
    });
    expect(pollCount).toBe(2);
  } finally {
    unmount();
    if (originalDesc) Object.defineProperty(document, "visibilityState", originalDesc);
    else Reflect.deleteProperty(document, "visibilityState");
  }
});
