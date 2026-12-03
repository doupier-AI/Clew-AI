import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ResearchSessionView } from "@clew/capture-contracts";
import type { ApiClient } from "../../api/client";
import type { ImportEventStreamOptions } from "../../api/import-events";
import { ServicesProvider, type AppServices } from "../../app/services";
import { makeAttachment, makeImportTask, makeMessage, makeSession, makeTask } from "../../test/fakes";
import { useResearchImports } from "./useResearchImports";

function emptyView(): ResearchSessionView {
  return {
    session: makeSession({ id: "session-1", title: "本地研究" }),
    messages: [makeMessage({ id: "m-1", role: "user", content: "已保存的问题" })],
    tasks: [makeTask({ id: "task-1", status: "completed", inputMessageId: "m-1", outputMessageId: "m-2" })],
    attachments: [],
    importTasks: [],
  };
}

describe("同会话节点导入隔离", () => {
  it("上传响应迟到时不覆盖兄弟节点，也不把文件加入兄弟输入", async () => {
    let resolveUpload!: (value: Awaited<ReturnType<ApiClient["createResearchImport"]>>) => void;
    const createResearchImport = vi.fn(() => new Promise<Awaited<ReturnType<ApiClient["createResearchImport"]>>>((resolve) => { resolveUpload = resolve; }));
    const updateView = vi.fn();
    const services = { api: { createResearchImport }, connectImportEvents: vi.fn() } as unknown as AppServices;
    const hook = renderHook(({ nodeId }) => useResearchImports("session-1", emptyView(), updateView, vi.fn(), vi.fn(), undefined, nodeId), {
      initialProps: { nodeId: "child-a" },
      wrapper: ({ children }) => <ServicesProvider services={services}>{children}</ServicesProvider>,
    });
    let upload!: Promise<string | undefined>;
    act(() => { upload = hook.result.current.upload(new File(["学习材料"], "方差.txt", { type: "text/plain" })); });
    hook.rerender({ nodeId: "child-b" });
    await act(async () => { resolveUpload({ attachment: makeAttachment({ id: "late" }), task: makeImportTask() }); await upload; });
    expect(await upload).toBeUndefined();
    expect(updateView).not.toHaveBeenCalled();
  });

  it("完成事件触发的旧节点读取晚到时不覆盖当前节点视图", async () => {
    let resolveView!: (view: ResearchSessionView) => void;
    let options!: ImportEventStreamOptions;
    const updateView = vi.fn();
    const close = vi.fn();
    const services = { api: {}, connectImportEvents: (input: ImportEventStreamOptions) => { options = input; return { close, syncNow: vi.fn() }; } } as unknown as AppServices;
    const view = { ...emptyView(), importTasks: [makeImportTask({ id: "pending", status: "running" })] };
    const loadView = vi.fn(() => new Promise<ResearchSessionView>((resolve) => { resolveView = resolve; }));
    const hook = renderHook(({ nodeId }) => useResearchImports("session-1", nodeId === "child-a" ? view : emptyView(), updateView, vi.fn(), vi.fn(), loadView, nodeId), {
      initialProps: { nodeId: "child-a" },
      wrapper: ({ children }) => <ServicesProvider services={services}>{children}</ServicesProvider>,
    });
    act(() => options.onTask(makeImportTask({ id: "pending", status: "completed" })));
    expect(loadView).toHaveBeenCalledTimes(1);
    updateView.mockClear();
    hook.rerender({ nodeId: "child-b" });
    await act(async () => { resolveView(view); });
    expect(updateView).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
  });
});
