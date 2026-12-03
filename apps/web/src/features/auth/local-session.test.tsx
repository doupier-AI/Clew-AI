import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vitest";
import { createApiClient } from "../../api/client";
import { createDefaultServices, ServicesProvider } from "../../app/services";
import { LocalSessionBoundary } from "./LocalSession";

describe("local browser session", () => {
  it("waits for one shared session request before mounting the product, including StrictMode", async () => {
    let complete!: (response: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { complete = resolve; }));
    const services = { ...createDefaultServices(), api: createApiClient(fetchMock) };
    render(<StrictMode><ServicesProvider services={services}><LocalSessionBoundary><h1>聊天</h1></LocalSessionBoundary></ServicesProvider></StrictMode>);
    expect(screen.queryByRole("heading", { name: "聊天" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("配对码")).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/v1/session", { method: "POST" });
    complete(new Response(null, { status: 204 }));
    expect(await screen.findByRole("heading", { name: "聊天" })).toBeInTheDocument();
  });

  it("shows a connection error and retries only when requested", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const services = { ...createDefaultServices(), api: createApiClient(fetchMock) };
    render(<ServicesProvider services={services}><LocalSessionBoundary><h1>聊天</h1></LocalSessionBoundary></ServicesProvider>);
    expect(await screen.findByRole("alert")).toHaveTextContent("无法连接 Clew 服务");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole("button", { name: "重新连接" }));
    expect(await screen.findByRole("heading", { name: "聊天" })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
