import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import { ApiRequestError } from "../../api/errors";
import { ServicesProvider } from "../../app/services";
import type { AppServices } from "../../app/services";
import { makeProject, makeSession } from "../../test/fakes";
import { TrashPage } from "./TrashPage";

function renderPage(api: Partial<ApiClient>) {
  const mergedApi = {
    listResearchSessions: async () => [],
    listProjects: async () => [],
    ...api,
  } as ApiClient;
  const services = {
    api: mergedApi,
    connectTaskEvents: vi.fn(),
  } as unknown as AppServices;
  return render(
    <ServicesProvider services={services}>
      <MemoryRouter initialEntries={["/trash"]}>
        <TrashPage />
      </MemoryRouter>
    </ServicesProvider>,
  );
}

describe("TrashPage 回收站页", () => {
  it("空回收站提示 30 天规则，并展示已归档/回收站分段切换", async () => {
    renderPage({ listResearchSessions: async () => [] });
    expect(await screen.findByText(/回收站是空的/)).toBeInTheDocument();
    expect(screen.getByText(/30 天到期后自动永久清理/)).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "已归档" })).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("radio", { name: "回收站" })).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByRole("link", { name: /返回首页/ })).not.toBeInTheDocument();
  });

  it("列出已删除会话，恢复调用 API 并广播", async () => {
    const user = userEvent.setup();
    const restoreResearchSession = vi.fn<() => ReturnType<ApiClient["restoreResearchSession"]>>(
      async () => makeSession({ id: "s-1", title: "已删会话" }),
    );
    const listResearchSessions = vi
      .fn<() => ReturnType<ApiClient["listResearchSessions"]>>(async () => [])
      .mockResolvedValueOnce([makeSession({ id: "s-1", title: "已删会话", trashedAt: "2026-08-08T10:00:00.000Z" })])
      .mockResolvedValueOnce([]);
    renderPage({ restoreResearchSession, listResearchSessions });

    expect(await screen.findByText("已删会话")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "恢复" }));
    await waitFor(() => expect(restoreResearchSession).toHaveBeenCalledWith("s-1"));
    expect(await screen.findByText(/回收站是空的/)).toBeInTheDocument();
    expect(listResearchSessions).toHaveBeenCalledWith({ trash: true });
  });

  it("彻底删除通过 ConfirmDialog 二次确认，确认后永久删除并广播", async () => {
    const user = userEvent.setup();
    const permanentDeleteResearchSession = vi.fn<() => ReturnType<ApiClient["permanentDeleteResearchSession"]>>(
      async () => undefined,
    );
    const listResearchSessions = vi
      .fn<() => ReturnType<ApiClient["listResearchSessions"]>>(async () => [])
      .mockResolvedValueOnce([makeSession({ id: "s-1", title: "已删会话", trashedAt: "2026-08-08T10:00:00.000Z" })])
      .mockResolvedValueOnce([]);
    renderPage({ permanentDeleteResearchSession, listResearchSessions });

    await user.click(await screen.findByRole("button", { name: "彻底删除" }));
    const dialog = screen.getByRole("alertdialog", { name: "彻底删除会话？" });
    expect(dialog).toHaveTextContent("永久清除");
    await user.click(within(dialog).getByRole("button", { name: "确认彻底删除" }));
    await waitFor(() => expect(permanentDeleteResearchSession).toHaveBeenCalledWith("s-1"));
    expect(await screen.findByText(/回收站是空的/)).toBeInTheDocument();
  });

  it("取消彻底删除确认则不删除", async () => {
    const user = userEvent.setup();
    const permanentDeleteResearchSession = vi.fn<() => ReturnType<ApiClient["permanentDeleteResearchSession"]>>();
    renderPage({
      permanentDeleteResearchSession,
      listResearchSessions: async () => [makeSession({ id: "s-1", title: "已删会话", trashedAt: "2026-08-08T10:00:00.000Z" })],
    });

    await user.click(await screen.findByRole("button", { name: "彻底删除" }));
    const dialog = screen.getByRole("alertdialog", { name: "彻底删除会话？" });
    await user.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(permanentDeleteResearchSession).not.toHaveBeenCalled();
  });

  it("读取失败可重试", async () => {
    const user = userEvent.setup();
    const listResearchSessions = vi
      .fn<() => ReturnType<ApiClient["listResearchSessions"]>>()
      .mockRejectedValueOnce(new ApiRequestError(500, "internal_error", "boom"))
      .mockResolvedValueOnce([makeSession({ id: "s-1", title: "已删会话", trashedAt: "2026-08-08T10:00:00.000Z" })]);
    renderPage({ listResearchSessions });

    expect(await screen.findByText("暂时无法读取回收站。")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "重新读取" }));
    expect(await screen.findByText("已删会话")).toBeInTheDocument();
  });

  it("选择模式：批量恢复", async () => {
    const user = userEvent.setup();
    const restoreResearchSession = vi.fn<() => ReturnType<ApiClient["restoreResearchSession"]>>(
      async () => makeSession({ id: "s-1" }),
    );
    const sessions = [
      makeSession({ id: "s-1", title: "会话甲", trashedAt: "2026-08-08T10:00:00.000Z" }),
      makeSession({ id: "s-2", title: "会话乙", trashedAt: "2026-08-08T10:00:00.000Z" }),
    ];
    const listResearchSessions = vi
      .fn<() => ReturnType<ApiClient["listResearchSessions"]>>(async () => [])
      .mockResolvedValueOnce(sessions)
      .mockResolvedValueOnce([]);
    renderPage({ restoreResearchSession, listResearchSessions });

    await user.click(await screen.findByRole("button", { name: "选择" }));
    const selectionControl = screen.getByRole("button", { name: "选择会话甲" });
    const card = screen.getByText("会话甲").closest(".trash-page__item");
    expect(selectionControl.parentElement).toHaveClass("batch-selection__row");
    expect(card).not.toContainElement(selectionControl);
    await user.click(screen.getByRole("button", { name: "全选" }));
    expect(screen.getByRole("button", { name: "取消全选" })).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", { name: "恢复" }));

    await waitFor(() => {
      expect(restoreResearchSession).toHaveBeenCalledWith("s-1");
      expect(restoreResearchSession).toHaveBeenCalledWith("s-2");
    });
    await waitFor(() => expect(screen.queryByText("已选 2 项")).not.toBeInTheDocument());
  });

  it("选择模式：批量彻底删除通过 ConfirmDialog 确认", async () => {
    const user = userEvent.setup();
    const permanentDeleteResearchSession = vi.fn<() => ReturnType<ApiClient["permanentDeleteResearchSession"]>>(
      async () => undefined,
    );
    const sessions = [
      makeSession({ id: "s-1", title: "会话甲", trashedAt: "2026-08-08T10:00:00.000Z" }),
    ];
    const listResearchSessions = vi
      .fn<() => ReturnType<ApiClient["listResearchSessions"]>>(async () => [])
      .mockResolvedValueOnce(sessions)
      .mockResolvedValueOnce([]);
    renderPage({ permanentDeleteResearchSession, listResearchSessions });

    await user.click(await screen.findByRole("button", { name: "选择" }));
    await user.click(screen.getByRole("button", { name: "选择会话甲" }));
    await user.click(screen.getByRole("button", { name: "彻底删除" }));

    const dialog = screen.getByRole("alertdialog", { name: "彻底删除选中的 1 个会话？" });
    await user.click(within(dialog).getByRole("button", { name: "确认彻底删除" }));
    await waitFor(() => expect(permanentDeleteResearchSession).toHaveBeenCalledWith("s-1"));
  });

  it("不提供正文入口，并展示原项目、删除时间和预计清理日期", async () => {
    renderPage({
      listProjects: async () => [makeProject({ id: "p-1", name: "客户项目" })],
      listResearchSessions: async () => [makeSession({
        id: "s-1",
        title: "已删会话",
        projectId: "p-1",
        trashedAt: "2026-08-08T10:00:00.000Z",
      })],
    });

    expect(await screen.findByText("已删会话")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "已删会话" })).not.toBeInTheDocument();
    expect(screen.getByText("原项目：客户项目")).toBeInTheDocument();
    expect(screen.getByText(/删除于/)).toBeInTheDocument();
    expect(screen.getByText(/预计永久清理/)).toBeInTheDocument();
  });

  it("批量部分失败只保留失败项选择并显示成功失败数量", async () => {
    const user = userEvent.setup();
    const sessions = [
      makeSession({ id: "s-1", title: "成功会话", trashedAt: "2026-08-08T10:00:00.000Z" }),
      makeSession({ id: "s-2", title: "失败会话", trashedAt: "2026-08-08T10:00:00.000Z" }),
    ];
    const restoreResearchSession = vi.fn(async (id: string) => {
      if (id === "s-2") throw new ApiRequestError(500, "internal_error", "boom");
      return makeSession({ id });
    });
    const listResearchSessions = vi.fn()
      .mockResolvedValueOnce(sessions)
      .mockResolvedValueOnce([sessions[1]]);
    renderPage({ restoreResearchSession, listResearchSessions });

    await user.click(await screen.findByRole("button", { name: "选择" }));
    await user.click(screen.getByRole("button", { name: "选择成功会话" }));
    await user.click(screen.getByRole("button", { name: "选择失败会话" }));
    await user.click(screen.getByRole("button", { name: "恢复" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("成功 1 项，失败 1 项");
    await waitFor(() => expect(screen.getByText("已选 1 项")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "选择失败会话" })).toHaveAttribute("aria-pressed", "true");
  });
});
