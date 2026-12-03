import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ResearchTaskRecord } from "@clew/capture-contracts";
import { DirectChatComposer } from "./DirectChatComposer";
import type { CitationDraft } from "../selection/useSelectionCitation";
import { setWebsiteOwner } from "../auth/website-session";
import { loadDraft, saveDraft } from "./draft";

const task = (status: ResearchTaskRecord["status"]): ResearchTaskRecord => ({
  id: "task", sessionId: "session", inputMessageId: "input", outputMessageId: "output",
  idempotencyKey: "key", status, retryable: false, promptVersion: "direct-chat-v1",
  createdAt: "2026-09-03T00:00:00.000Z", updatedAt: "2026-09-03T00:00:00.000Z",
});

describe("DirectChatComposer", () => {
  const webSearchCapability = { kind: "ready", route: { thinkingSupported: false, webSearch: { available: true, route: "provider_native", fallbackAvailable: false } } } as any;

  it("does not clear a new account's draft when an earlier account's send completes", async () => {
    setWebsiteOwner("composer-account-a");
    saveDraft("same-node", "A 的问题");
    let finish!: (accepted: boolean) => void;
    const onSubmit = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve; }));
    const view = render(<DirectChatComposer draftScope="same-node" onSubmit={onSubmit} />);
    await userEvent.click(screen.getByRole("button", { name: "发送" }));
    setWebsiteOwner("composer-account-b");
    saveDraft("same-node", "B 的问题");
    view.rerender(<DirectChatComposer draftScope="same-node" onSubmit={onSubmit} />);
    await act(async () => finish(true));
    expect(screen.getByLabelText("输入消息")).toHaveValue("B 的问题");
    expect(loadDraft("same-node")).toBe("B 的问题");
  });

  it.each([
    ["", "局部问题", "ready", true], ["总体问题", "", "ready", true], ["总体问题", "局部问题", "ready", true],
    ["", "", "ready", false], [" \n", " \t", "ready", false], ["总体问题", "局部问题", "saving", false], ["总体问题", "局部问题", "error", false],
  ] as const)("validates main=%j card=%j status=%s", async (main, question, status, allowed) => {
    const card: CitationDraft = { id: "draft", selectionId: "selection", text: "冻结原文", question, status, sourceTitle: "文件", sourceNodeId: "node",
      anchor: { kind: "message", messageId: "source", blockOrdinal: 0, startOffset: 0, endOffset: 4, exact: "冻结原文" } };
    const onSubmit = vi.fn(async () => false);
    const user = userEvent.setup();
    render(<DirectChatComposer draftScope="conditions" citations={[card]} onSubmit={onSubmit} />);
    await user.type(screen.getByLabelText("输入消息"), main || " ");
    const send = screen.getByRole("button", { name: "发送" });
    if (!allowed) { expect(send).toBeDisabled(); return; }
    await user.click(send);
    expect(onSubmit).toHaveBeenCalledWith(main.trim(), expect.any(Object), undefined, undefined, [{ selectionId: "selection", ...(question.trim() ? { question: question.trim() } : {}) }]);
    expect(screen.getByLabelText("输入消息")).toHaveValue(main || " ");
  });

  it("allows drafting but waits for preference persistence before send or child creation, and hides the manual web search toggle", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn(async () => true), onStartChildNode = vi.fn(async () => true);
    const props = { draftScope: "saving-preferences", webSearchCapability, onSubmit, onStartChildNode };
    const { rerender } = render(<DirectChatComposer {...props} preferencesSaving />);
    await user.type(screen.getByLabelText("输入消息"), "保留草稿{Enter}");
    expect(screen.getByLabelText("输入消息")).toHaveValue("保留草稿");
    expect(screen.queryByRole("button", { name: "联网搜索" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "新节点" })).toBeDisabled();
    expect(onSubmit).not.toHaveBeenCalled();
    rerender(<DirectChatComposer {...props} />);
    expect(screen.getByRole("button", { name: "新节点" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "发送" }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("hides the web search toggle, defaults to on_demand, and preserves draft until persistence is confirmed", async () => {
    const user = userEvent.setup();
    let release!: (accepted: boolean) => void;
    const onSubmit = vi.fn(() => new Promise<boolean>((resolve) => { release = resolve; }));
    render(<DirectChatComposer draftScope="direct-a" webSearchCapability={webSearchCapability} onSubmit={onSubmit} />);
    const input = screen.getByLabelText("输入消息");
    await user.type(input, "hello");
    await user.click(screen.getByRole("button", { name: "发送" }));
    expect(input).toHaveValue("hello");
    expect(screen.queryByRole("button", { name: "联网搜索" })).not.toBeInTheDocument();
    expect(onSubmit).toHaveBeenCalledWith("hello", { webSearchMode: "on_demand", thinkingEnabled: false }, undefined, undefined, undefined);
    release(true);
    await waitFor(() => expect(input).toHaveValue(""));
  });

  it("forwards explicit backend webSearchMode preferences without rendering a toolbar toggle", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn(async () => true);
    render(
      <DirectChatComposer
        draftScope="direct-web"
        preferences={{ webSearchMode: "required", thinkingEnabled: false }}
        webSearchCapability={webSearchCapability}
        onSubmit={onSubmit}
      />,
    );
    expect(screen.queryByRole("button", { name: "联网搜索" })).not.toBeInTheDocument();
    await user.type(screen.getByLabelText("输入消息"), "latest");
    await user.click(screen.getByRole("button", { name: "发送" }));
    expect(onSubmit).toHaveBeenCalledWith("latest", { webSearchMode: "required", thinkingEnabled: false }, undefined, undefined, undefined);
  });

  it("keeps one generation slot and changes send to pause or resume", async () => {
    const user = userEvent.setup();
    const onPause = vi.fn();
    const { rerender } = render(<DirectChatComposer draftScope="direct-b" activeTask={task("streaming")} onSubmit={async () => true} onPause={onPause} />);
    expect(screen.queryByRole("button", { name: "发送" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "暂停" }));
    expect(onPause).toHaveBeenCalledTimes(1);

    const onResume = vi.fn();
    rerender(<DirectChatComposer draftScope="direct-b" activeTask={task("paused")} onSubmit={async () => true} onResume={onResume} />);
    await user.click(screen.getByRole("button", { name: "继续" }));
    expect(onResume).toHaveBeenCalledTimes(1);
  });

  it("submits a cited question only in the current chat", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn(async () => true);
    const onStartChildNode = vi.fn(async () => true);
    render(<DirectChatComposer
      draftScope="direct-child"
      citedSelection={{
        text: "值得继续研究的结论",
        selectionId: "selection-1",
        anchor: { kind: "message", messageId: "message-1", blockOrdinal: 0, startOffset: 0, endOffset: 10, exact: "值得继续研究的结论" },
      }}
      onRemoveCitation={() => undefined}
      onStartChildNode={onStartChildNode}
      onSubmit={onSubmit}
    />);
    await user.type(screen.getByLabelText("输入消息"), "核对它的适用边界");
    expect(screen.getByRole("button", { name: "新节点" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "发送" }));
    expect(onStartChildNode).not.toHaveBeenCalled();
    expect(onSubmit).toHaveBeenCalledWith("> 值得继续研究的结论\n\n核对它的适用边界", expect.any(Object), expect.any(String), undefined, undefined);
    await waitFor(() => expect(screen.getByLabelText("输入消息")).toHaveValue(""));
  });

  it("shows removable material capsules and attaches all remaining materials only to the submitted message", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn(async () => true);
    const onRemoveMaterial = vi.fn();
    render(<DirectChatComposer
      draftScope="direct-material"
      attachedMaterials={[
        { contentSnapshotId: "snapshot-1", title: "访谈记录.docx" },
        { contentSnapshotId: "snapshot-2", title: "需求清单.md" },
      ]}
      onRemoveMaterial={onRemoveMaterial}
      onSubmit={onSubmit}
    />);

    expect(screen.getByRole("group", { name: "已加入对话的材料" })).toHaveTextContent("访谈记录.docx");
    expect(screen.getByRole("group", { name: "已加入对话的材料" })).toHaveTextContent("需求清单.md");
    expect(screen.getByLabelText("输入消息")).toHaveAttribute("placeholder", "针对已加入的材料提问");
    await user.click(screen.getByRole("button", { name: "移除材料 需求清单.md" }));
    expect(onRemoveMaterial).toHaveBeenCalledWith("snapshot-2");
    await user.type(screen.getByLabelText("输入消息"), "总结关键结论");
    await user.click(screen.getByRole("button", { name: "发送" }));
    expect(onSubmit).toHaveBeenCalledWith(
      "总结关键结论",
      { webSearchMode: "on_demand", thinkingEnabled: false },
      undefined,
      ["snapshot-1", "snapshot-2"],
      undefined,
    );

    await user.click(screen.getByRole("button", { name: "移除材料 访谈记录.docx" }));
    expect(onRemoveMaterial).toHaveBeenCalledWith("snapshot-1");
  });
});


describe("new node submission states", () => {
  it("allows an empty direct node and keeps child creation available even with quotes or citations attached", async () => {
    const user = userEvent.setup();
    const grow = vi.fn(async () => true);
    const { rerender } = render(<DirectChatComposer draftScope="child-states" onSubmit={async () => true} onStartChildNode={grow} />);
    const button = screen.getByRole("button", { name: "新节点" });
    expect(button.textContent).toBe("");
    await user.click(button);
    expect(grow).toHaveBeenCalledWith("", { webSearchMode: "on_demand", thinkingEnabled: false }, []);
    rerender(<DirectChatComposer draftScope="child-states" onSubmit={async () => true} onStartChildNode={grow}
      citations={[{
        id: "c1",
        text: "来源",
        anchor: { kind: "message", messageId: "a", blockOrdinal: 0, startOffset: 0, endOffset: 2, exact: "来源" },
        selectionId: "sel-source",
        question: "请展开",
        sourceTitle: "回答",
        sourceNodeId: "a",
        status: "ready",
      }]} />);
    const newNodeBtn = screen.getByRole("button", { name: "新节点" });
    expect(newNodeBtn).toBeEnabled();
    await user.type(screen.getByLabelText("输入消息"), "   ");
    await user.click(newNodeBtn);
    expect(grow).toHaveBeenCalledTimes(2);
    expect(grow).toHaveBeenLastCalledWith("", { webSearchMode: "on_demand", thinkingEnabled: false }, [], [{ selectionId: "sel-source", question: "请展开" }]);
  });

  it("keeps fixed insert-file and new-node slots disabled in place when unavailable on the current page", () => {
    render(<DirectChatComposer draftScope="unavailable-tools" onSubmit={async () => true} />);
    const importBtn = screen.getByRole("button", { name: "插入文件" });
    const newNodeBtn = screen.getByRole("button", { name: "新节点" });
    expect(importBtn).toBeDisabled();
    expect(importBtn).toHaveAttribute("title", "当前页面不能插入文件");
    expect(newNodeBtn).toBeDisabled();
    expect(newNodeBtn).toHaveAttribute("title", "开始对话后可创建新节点");
  });

  it("freezes explicit materials and preferences, prevents double click, and keeps the draft on failure", async () => {
    const user = userEvent.setup();
    let reject!: (error: Error) => void;
    const grow = vi.fn(() => new Promise<boolean>((_, no) => { reject = no; }));
    render(<DirectChatComposer draftScope="child-failure" onSubmit={async () => true} onStartChildNode={grow}
      attachedMaterials={[{ contentSnapshotId: "explicit", title: "本轮.txt" }]}
      preferences={{ webSearchMode: "required", thinkingEnabled: false }} />);
    await user.type(screen.getByLabelText("输入消息"), "实际问题");
    await user.dblClick(screen.getByRole("button", { name: "新节点" }));
    expect(grow).toHaveBeenCalledTimes(1);
    expect(grow).toHaveBeenCalledWith("实际问题", { webSearchMode: "required", thinkingEnabled: false }, ["explicit"]);
    reject(new Error("lost response"));
    await screen.findByRole("alert");
    expect(screen.getByLabelText("输入消息")).toHaveValue("实际问题");
  });

  it("aligns unset thinking with active model thinkingCapability.defaultValue instead of forcing off", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn(async () => true);
    const balancedCapability = {
      kind: "ready",
      route: {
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
    } as any;
    const { rerender } = render(
      <DirectChatComposer
        draftScope="default-balanced-thinking"
        webSearchCapability={balancedCapability}
        onSubmit={onSubmit}
      />,
    );
    await user.type(screen.getByLabelText("输入消息"), "默认思考测试");
    await user.click(screen.getByRole("button", { name: "发送" }));
    expect(onSubmit).toHaveBeenCalledWith(
      "默认思考测试",
      { webSearchMode: "on_demand", thinking: "low", thinkingEnabled: true },
      undefined,
      undefined,
      undefined,
    );

    // Explicit thinking: "off" must be preserved
    rerender(
      <DirectChatComposer
        draftScope="default-balanced-thinking"
        preferences={{ webSearchMode: "on_demand", thinking: "off", thinkingEnabled: false }}
        webSearchCapability={balancedCapability}
        onSubmit={onSubmit}
      />,
    );
    await user.type(screen.getByLabelText("输入消息"), "显式关闭测试");
    await user.click(screen.getByRole("button", { name: "发送" }));
    expect(onSubmit).toHaveBeenLastCalledWith(
      "显式关闭测试",
      { webSearchMode: "on_demand", thinking: "off", thinkingEnabled: false },
      undefined,
      undefined,
      undefined,
    );
  });
});
