import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import { ServicesProvider, type AppServices } from "../../app/services";
import { makeProject, makeSession } from "../../test/fakes";
import { MarksPage } from "./MarksPage";

const createdAt = "2026-09-05T00:00:00.000Z";
const selection = {
  id: "selection-1",
  sessionId: "session-1",
  anchor: { kind: "snapshot" as const, contentSnapshotId: "snapshot-1", blockId: "block-1", startOffset: 0, endOffset: 13, exact: "stable source" },
  text: "stable source",
  status: "active" as const,
  createdAt,
  updatedAt: createdAt,
};
const selection2 = {
  ...selection,
  id: "selection-2",
  sessionId: "session-2",
  text: "second excerpt without note",
};
const mark = {
  item: { id: "mark-1", sessionId: "session-1", selectionId: selection.id, summary: "stable source", priority: 3, status: "pending" as const, note: "initial note", createdAt, updatedAt: createdAt },
  selection,
  sourceTitle: "notes.txt",
  sourceNode: { id: "session-1", label: "Archived chat" },
};
const markWithoutNote = {
  item: { id: "mark-2", sessionId: "session-2", selectionId: selection2.id, summary: "second excerpt", priority: 3, status: "pending" as const, note: "", createdAt, updatedAt: createdAt },
  selection: selection2,
  sourceTitle: "draft.md",
  sourceNode: { id: "session-2", label: "Active chat" },
};

function Destination() {
  return <p>source destination {useLocation().search}</p>;
}

function renderPage(overrides: Partial<ApiClient> = {}) {
  const updated = { ...mark, item: { ...mark.item, note: "changed note" } };
  const api = {
    listResearchLaterItems: vi.fn(async () => [mark]),
    listResearchSessions: vi.fn(async () => [makeSession({ id: "session-1", title: "Archived chat", status: "archived", projectId: "project-1" })]),
    listProjects: vi.fn(async () => [makeProject({ id: "project-1", name: "Project Alpha" })]),
    updateResearchLaterItem: vi.fn(async () => updated),
    deleteResearchLaterItem: vi.fn(async () => undefined),
    ...overrides,
  } as unknown as ApiClient;
  const services = { api } as unknown as AppServices;
  render(<ServicesProvider services={services}><MemoryRouter initialEntries={["/marks"]}><Routes>
    <Route path="/marks" element={<MarksPage />} />
    <Route path="/nodes/:nodeId" element={<Destination />} />
  </Routes></MemoryRouter></ServicesProvider>);
  return api;
}

afterEach(() => vi.restoreAllMocks());

describe("正式标记页", () => {
  it("按项目与归档会话分组、搜索，并返回带选区参数的来源", async () => {
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByRole("heading", { name: "Project Alpha" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Archived chat.*已归档/ })).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText("搜索原文、笔记或会话"), "initial note");
    await user.click(screen.getByRole("button", { name: /stable source/ }));
    expect(await screen.findByText(/source destination \?previewSnapshot=snapshot-1&sel=selection-1/)).toBeInTheDocument();
  });

  it("支持按项目筛选，并默认收起空笔记输入框", async () => {
    const user = userEvent.setup();
    renderPage({
      listResearchLaterItems: vi.fn(async () => [mark, markWithoutNote]),
      listResearchSessions: vi.fn(async () => [
        makeSession({ id: "session-1", title: "Archived chat", status: "archived", projectId: "project-1" }),
        makeSession({ id: "session-2", title: "Active chat", status: "active", projectId: undefined }),
      ]),
      listProjects: vi.fn(async () => [makeProject({ id: "project-1", name: "Project Alpha" })]),
    });

    expect(await screen.findByText("second excerpt without note")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "笔记" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "添加笔记" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /未分类/ }));
    expect(screen.queryByText("stable source")).not.toBeInTheDocument();
    expect(screen.getByText("second excerpt without note")).toBeInTheDocument();
  });

  it("点击笔记就地编辑并保存，删除通过 ConfirmDialog 确认", async () => {
    const user = userEvent.setup();
    const api = renderPage();
    await user.click(await screen.findByRole("button", { name: "编辑笔记" }));
    const note = screen.getByRole("textbox", { name: "笔记" });
    await user.clear(note);
    await user.type(note, "changed note");
    await user.tab();
    await waitFor(() => expect(api.updateResearchLaterItem).toHaveBeenCalledWith("mark-1", { note: "changed note" }));

    await user.click(screen.getByRole("button", { name: "删除" }));
    const dialog = screen.getByRole("alertdialog", { name: "删除这条标记？" });
    await user.click(within(dialog).getByRole("button", { name: "确认删除" }));
    await waitFor(() => expect(api.deleteResearchLaterItem).toHaveBeenCalledWith("mark-1"));
    expect(screen.queryByText("stable source")).not.toBeInTheDocument();
  });
});
