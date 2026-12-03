import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import { ServicesProvider, type AppServices } from "../../app/services";
import { makeProject, makeSession } from "../../test/fakes";
import { ArchivePage } from "./ArchivePage";

function renderPage(api: Partial<ApiClient>) {
  const mergedApi = {
    listResearchSessions: async () => [],
    listProjects: async () => [],
    updateResearchSession: vi.fn(async (id: string) => makeSession({ id, status: "active" })),
    trashResearchSession: vi.fn(async (id: string) => makeSession({ id })),
    ...api,
  } as ApiClient;
  const services = { api: mergedApi } as unknown as AppServices;
  return {
    api: mergedApi,
    ...render(
      <ServicesProvider services={services}>
        <MemoryRouter initialEntries={["/archive"]}>
          <ArchivePage />
        </MemoryRouter>
      </ServicesProvider>,
    ),
  };
}

describe("ArchivePage 已归档页", () => {
  it("按项目分组展示归档会话并支持标题搜索", async () => {
    const user = userEvent.setup();
    renderPage({
      listProjects: async () => [makeProject({ id: "p-1", name: "产品调研" })],
      listResearchSessions: async () => [
        makeSession({ id: "s-1", title: "旧版竞品分析", status: "archived", projectId: "p-1" }),
        makeSession({ id: "s-2", title: "临时访谈记录", status: "archived", projectId: undefined }),
      ],
    });

    expect(await screen.findByRole("heading", { name: "产品调研" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "未分类" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "旧版竞品分析" })).toHaveAttribute("href", "/nodes/s-1");

    await user.type(screen.getByLabelText("搜索已归档会话标题"), "访谈");
    expect(screen.queryByRole("link", { name: "旧版竞品分析" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "临时访谈记录" })).toBeInTheDocument();
  });

  it("支持取消归档与移入回收站", async () => {
    const user = userEvent.setup();
    const updateResearchSession = vi.fn(async (id: string) => makeSession({ id, status: "active" }));
    const trashResearchSession = vi.fn(async (id: string) => makeSession({ id }));
    const listResearchSessions = vi
      .fn<() => ReturnType<ApiClient["listResearchSessions"]>>(async () => [])
      .mockResolvedValueOnce([
        makeSession({ id: "s-1", title: "归档甲", status: "archived" }),
        makeSession({ id: "s-2", title: "归档乙", status: "archived" }),
      ])
      .mockResolvedValueOnce([makeSession({ id: "s-2", title: "归档乙", status: "archived" })])
      .mockResolvedValueOnce([]);
    renderPage({ listResearchSessions, updateResearchSession, trashResearchSession });

    expect(await screen.findByRole("link", { name: "归档甲" })).toBeInTheDocument();
    await user.click(screen.getAllByRole("button", { name: "取消归档" })[0]);
    await waitFor(() => expect(updateResearchSession).toHaveBeenCalledWith("s-1", { status: "active" }));

    await waitFor(() => expect(screen.queryByRole("link", { name: "归档甲" })).not.toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "移入回收站" }));
    await waitFor(() => expect(trashResearchSession).toHaveBeenCalledWith("s-2"));
    expect(await screen.findByText("还没有已归档会话")).toBeInTheDocument();
  });

  it("支持批量取消归档", async () => {
    const user = userEvent.setup();
    const updateResearchSession = vi.fn(async (id: string) => makeSession({ id, status: "active" }));
    const listResearchSessions = vi
      .fn<() => ReturnType<ApiClient["listResearchSessions"]>>(async () => [])
      .mockResolvedValueOnce([
        makeSession({ id: "s-1", title: "归档甲", status: "archived" }),
        makeSession({ id: "s-2", title: "归档乙", status: "archived" }),
      ])
      .mockResolvedValueOnce([]);
    renderPage({ listResearchSessions, updateResearchSession });

    await user.click(await screen.findByRole("button", { name: "选择" }));
    await user.click(screen.getByRole("button", { name: "全选" }));
    await user.click(screen.getByRole("button", { name: "取消归档" }));

    await waitFor(() => {
      expect(updateResearchSession).toHaveBeenCalledWith("s-1", { status: "active" });
      expect(updateResearchSession).toHaveBeenCalledWith("s-2", { status: "active" });
    });
  });
});
