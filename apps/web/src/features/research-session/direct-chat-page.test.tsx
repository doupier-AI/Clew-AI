import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiRequestError } from "../../api/errors";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deriveBodyVersion, deriveFragmentsFromSlices, messageContentBlockId, researchBodyVersionId, DEFAULT_PERSONALIZATION, createDefaultFeatureGuideState, type AiConfigurationView, type FeatureGuideId, type ProviderProfile, type ResearchTermPreviewRecord, type TermMarker } from "@clew/capture-contracts";
import type { ApiClient } from "../../api/client";
import { ServicesProvider, type AppServices } from "../../app/services";
import { makeAttachment, makeImportTask, makeMessage, makeNode, makeNodeView, makeSelection, makeSession, makeTask } from "../../test/fakes";
import { DirectChatPage, NodeChatPage, directChatRootRedirectPath } from "./DirectChatPage";
import { FeatureGuideModal, FeatureGuideProvider } from "../guides";
import { TermExplanationSurface } from "./TermExplanationSurface";
import { termPreviewClientKey } from "./useTermPreviews";
import { Dialog } from "../../components/ui";
import { useState } from "react";
import { useResearchNode, type ResearchNodeController } from "./useResearchNode";
import { SESSIONS_CHANGED_EVENT } from "../navigation/session-events";
import { saveComposerContext } from "../chat-composer/child-submission";
import { loadDraft } from "../chat-composer/draft";
import type { TermPreviewEventStreamOptions } from "../../api/term-preview-events";
import { projectMarkdownDocument, projectMarkdownSourceRange } from "@clew/markdown-projection";

vi.mock("./useResearchNode", () => ({ useResearchNode: vi.fn() }));

Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { value: vi.fn(), writable: true });

afterEach(() => {
  vi.unstubAllEnvs();
  window.localStorage.clear();
});

const now = "2026-09-03T00:00:00.000Z";

function profile(overrides: Partial<ProviderProfile> = {}): ProviderProfile {
  return {
    id: "profile-1", providerId: "openai", displayName: "OpenAI 主模型", baseUrl: "https://api.openai.com/v1", model: "gpt-5",
    credentialConfigured: true, enabled: true, configurationVersion: 1, createdAt: now, updatedAt: now,
    ...overrides,
  };
}

function config(): AiConfigurationView {
  return {
    consent: true, configured: true, mode: "real", provider: "openai", model: "gpt-5", providerProfileId: "profile-1",
    routes: {
      chat: { provider: "openai", model: "gpt-5", providerProfileId: "profile-1", thinkingSupported: false, webSearch: { available: true, route: "provider_native", fallbackAvailable: true } },
      auxiliary: { provider: "openai", model: "gpt-5", providerProfileId: "profile-1", configurationSource: "default_connection", thinkingSupported: false, webSearch: { available: true, route: "provider_native", fallbackAvailable: true } },
    },
  };
}

function controller(active = false): ResearchNodeController {
  const input = makeMessage({ id: "input", role: "user", content: "最新情况？" });
  const output = makeMessage({ id: "output", role: "assistant", content: "这是当前结果。", status: active ? "pending" : "completed" });
  const task = makeTask({
    id: "task", inputMessageId: input.id, outputMessageId: output.id, status: active ? "streaming" : "completed",
    provider: "openai", model: "gpt-5", webSearchMode: "required",
    completionMetadata: active ? undefined : { provider: "openai", model: "gpt-5", accessChannel: "direct", webSearchRoute: "provider_native", usedFallback: false },
  });
  if (!active) {
    output.webSearch = {
      route: "provider_native", provider: "openai", generationAttempt: 1,
      bodyVersionId: researchBodyVersionId(output.id, output.content), status: "completed", usedFallback: false,
      calls: [], sources: [], citations: [],
    };
  }
  return {
    state: { kind: "ready", view: makeNodeView({ node: makeNode({ id: "node-1", sessionId: "node-1" }), session: makeSession({ id: "node-1", title: "同一会话" }), messages: [input, output], tasks: [task] }) },
    streamNotice: "idle", liveMessage: "", actionError: null, composerPreferenceError: null,
    reload: vi.fn(), submit: vi.fn(), updateComposerPreferences: vi.fn(), retryTask: vi.fn(), pauseTask: vi.fn(), resumeTask: vi.fn(), stopTask: vi.fn(), regenerateTask: vi.fn(), updateView: vi.fn(), announce: vi.fn(), escalateError: vi.fn(),
  };
}

function renderPage(api: Partial<ApiClient>, initialEntry = "/nodes/node-1") {
  return render(
    <ServicesProvider services={{ api: api as ApiClient } as unknown as AppServices}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes><Route path="/nodes/:nodeId" element={<DirectChatPage />} /></Routes>
      </MemoryRouter>
    </ServicesProvider>,
  );
}

describe("DirectChatPage 模型与联网执行信息", () => {

  it("删除前列出整棵子树；取消不发请求，确认后返回父节点", async () => {
    const user = userEvent.setup();
    const ready = controller(false);
    if (ready.state.kind !== "ready") throw new Error("Expected ready");
    ready.state.view.node = makeNode({ id: "child-1", sessionId: "node-1", parentNodeId: "node-1", displayName: "误建节点" });
    vi.mocked(useResearchNode).mockReturnValue(ready);
    const preview = { nodeId: "child-1", parentNodeId: "node-1", nodes: [{ id: "child-1", name: "误建节点" }, { id: "grandchild", name: "后续讨论" }] };
    const previewResearchNodeDeletion = vi.fn().mockResolvedValue(preview);
    const deleteResearchNodeSubtree = vi.fn().mockResolvedValue(preview);
    render(<ServicesProvider services={{ api: { getAiConfiguration: vi.fn().mockResolvedValue(config()), previewResearchNodeDeletion, deleteResearchNodeSubtree } as unknown as ApiClient } as unknown as AppServices}>
      <MemoryRouter initialEntries={["/nodes/child-1"]}><Routes>
        <Route path="/nodes/node-1" element={<p>父节点页面</p>} />
        <Route path="/nodes/:nodeId" element={<DirectChatPage />} />
      </Routes></MemoryRouter></ServicesProvider>);
    await user.click(screen.getByRole("button", { name: "删除节点" }));
    const firstDialog = await screen.findByRole("alertdialog", { name: "永久删除节点" });
    expect(firstDialog).toHaveTextContent("全部 1 个子节点（共 2 个节点）");
    expect(firstDialog).toHaveTextContent("后续讨论");
    await user.click(within(firstDialog).getByRole("button", { name: "取消" }));
    expect(deleteResearchNodeSubtree).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "删除节点" }));
    const secondDialog = await screen.findByRole("alertdialog", { name: "永久删除节点" });
    await user.click(within(secondDialog).getByRole("button", { name: "永久删除" }));
    expect(deleteResearchNodeSubtree).toHaveBeenCalledWith("child-1", ["child-1", "grandchild"]);
    expect(await screen.findByText("父节点页面")).toBeVisible();
  });

  it("删除范围变化时保留当前页面并要求重新确认；根节点不提供删除入口", async () => {
    const user = userEvent.setup();
    const root = controller(false);
    vi.mocked(useResearchNode).mockReturnValue(root);
    const rootPage = renderPage({ getAiConfiguration: vi.fn().mockResolvedValue(config()) });
    expect(screen.queryByRole("button", { name: "删除节点" })).not.toBeInTheDocument();
    rootPage.unmount();
    const child = controller(false);
    if (child.state.kind !== "ready") throw new Error("Expected ready");
    child.state.view.node = makeNode({ id: "child-1", sessionId: "node-1", parentNodeId: "node-1", displayName: "待删除节点" });
    vi.mocked(useResearchNode).mockReturnValue(child);
    renderPage({ getAiConfiguration: vi.fn().mockResolvedValue(config()),
      previewResearchNodeDeletion: vi.fn().mockResolvedValue({ nodeId: "child-1", parentNodeId: "node-1", nodes: [{ id: "child-1", name: "待删除节点" }] }),
      deleteResearchNodeSubtree: vi.fn().mockRejectedValue(new ApiRequestError(409, "node_deletion_changed", "changed")),
    }, "/nodes/child-1");
    await user.click(screen.getByRole("button", { name: "删除节点" }));
    const dialog = await screen.findByRole("alertdialog", { name: "永久删除节点" });
    await user.click(within(dialog).getByRole("button", { name: "永久删除" }));
    expect(await screen.findByText(/本次未删除任何节点/)).toBeVisible();
    expect(screen.getByRole("heading", { name: "待删除节点" })).toBeVisible();
  });

  it("无弱标记的跨段划词恢复精确高亮与状态，关闭后继续生成且完成不自动弹回", async () => {
    const ready = controller(false);
    if (ready.state.kind !== "ready") throw new Error("Expected a ready controller");
    const message = ready.state.view.messages[1]!;
    message.content = "同词。第一段解释。\n\n第二段**解释**。同词。";
    const start = message.content.indexOf("第一段");
    const end = message.content.lastIndexOf("同词");
    const exact = projectMarkdownSourceRange(projectMarkdownDocument(message.content), { start, end })!.exact;
    const marker: TermMarker = { text: message.content.slice(start, end), category: "concept", blockOrdinal: 0, startOffset: start, endOffset: end,
      location: { contentId: message.id, bodyVersionId: researchBodyVersionId(message.id, message.content), exact, sourceRange: { startOffset: start, endOffset: end } } };
    const preview: ResearchTermPreviewRecord = {
      id: "saved-manual", nodeId: "node-1", sessionId: "node-1", messageId: message.id, marker, markerKey: "manual", selectionId: "manual-selection",
      idempotencyKey: "manual", status: "running", content: "尚未完成的解释片段", retryable: false, promptVersion: "term-preview-v16-shared-answer", createdAt: now, updatedAt: now,
    };
    ready.state.view.termPreviews = [preview];
    vi.mocked(useResearchNode).mockReturnValue(ready);
    const close = vi.fn();
    let connection!: TermPreviewEventStreamOptions;
    const startResearchTermPreview = vi.fn();
    const explainResearchSelection = vi.fn();
    const growResearchTermPreview = vi.fn();
    const services = { api: { getAiConfiguration: vi.fn().mockResolvedValue(config()), startResearchTermPreview, explainResearchSelection, growResearchTermPreview },
      connectTermPreviewEvents: (options: TermPreviewEventStreamOptions) => { connection = options; return { close, syncNow: vi.fn(), mode: "closed", lastEventId: 0 }; } } as unknown as AppServices;
    const { container } = render(<ServicesProvider services={services}><MemoryRouter initialEntries={["/nodes/node-1"]}>
      <Routes><Route path="/nodes/:nodeId" element={<DirectChatPage />} /></Routes></MemoryRouter></ServicesProvider>);
    const marks = () => Array.from(container.querySelectorAll("mark[data-explanation-key]"));
    await waitFor(() => expect(marks().length).toBeGreaterThan(0));
    expect(marks()[0]).toHaveAttribute("data-explanation-status", "解释生成中");
    expect(marks().at(-1)).toHaveAttribute("data-explanation-tail", "true");
    expect(marks().map(mark => mark.textContent).join("")).toBe("第一段解释。第二段解释。");
    expect(container.querySelectorAll("[data-term-marker]")).toHaveLength(0);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(marks()[0]!);
    const dialog = await screen.findByRole("dialog", { name: "所选内容的解释" });
    expect(dialog).toHaveTextContent("关闭弹窗会继续生成");
    expect(dialog).toHaveTextContent(preview.content);
    fireEvent.pointerDown(screen.getByLabelText("输入消息"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(close).not.toHaveBeenCalled();
    act(() => connection.onTask({ ...preview, status: "completed", content: "完整解释", updatedAt: "2026-09-03T00:00:01.000Z" }));
    expect(marks()[0]).toHaveAttribute("data-explanation-status", "解释已完成");
    expect(marks().at(-1)).toHaveAttribute("data-explanation-tail", "true");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(marks()[0]!);
    expect(await screen.findByRole("dialog", { name: "所选内容的解释" })).toHaveTextContent("完整解释");
    expect(startResearchTermPreview).not.toHaveBeenCalled();
    expect(explainResearchSelection).not.toHaveBeenCalled();
    expect(growResearchTermPreview).not.toHaveBeenCalled();
  });

  it.each(["pending", "streaming", "paused", "stopped", "failed"] as const)("%s 正文可读但不可创建选区，同节点完成回答仍可引用", async (status) => {
    const ready = controller(false);
    if (ready.state.kind !== "ready") throw new Error("Expected a ready controller");
    ready.state.view.messages[1]!.status = status;
    ready.state.view.tasks[0]!.status = status === "pending" ? "queued" : status;
    ready.state.view.messages.push(makeMessage({ id: "other-completed", role: "assistant", content: "其他已经完成的回答", status: "completed" }));
    ready.state.view.messages.push(makeMessage({ id: "saved-explanation", role: "assistant", content: "已保存的完整解释", status: "completed", termPreviewId: "saved" }));
    vi.mocked(useResearchNode).mockReturnValue(ready);
    const { container } = renderPage({ getAiConfiguration: vi.fn<ApiClient["getAiConfiguration"]>().mockResolvedValue(config()) });
    expect(await screen.findByText("这是当前结果。")).toBeVisible();
    expect(container.querySelector("#message-output [data-content-kind]")).toBeNull();
    expect(container.querySelector("#message-other-completed [data-content-kind=message]")).not.toBeNull();
    expect(container.querySelector("#message-saved-explanation [data-content-kind=message]")).not.toBeNull();
  });

  it("正文完成即可引用，不等待任务和派生处理完成", async () => {
    const ready = controller(false);
    if (ready.state.kind !== "ready") throw new Error("Expected a ready controller");
    ready.state.view.tasks[0]!.status = "running";
    ready.state.view.termDetections = { output: { messageId: "output", terms: [], detectedAt: now, status: "pending", policy: "bounded_ai",
      convergence: { termDensity: "full", nodeDepth: 0, contentLength: 9, reason: "none" }, suppressedCount: 0 } };
    vi.mocked(useResearchNode).mockReturnValue(ready);
    const { container } = renderPage({ getAiConfiguration: vi.fn<ApiClient["getAiConfiguration"]>().mockResolvedValue(config()) });
    expect(await screen.findByText("这是当前结果。")).toBeVisible();
    expect(container.querySelector("#message-output [data-content-kind=message]")).not.toBeNull();
  });

  it("稍后保存的解释不占用最后实际回答的重新生成入口", async () => {
    const user = userEvent.setup();
    const ready = controller(false);
    if (ready.state.kind === "ready") {
      ready.state.view.messages.push(
        makeMessage({ id: "preview-bookkeeping", role: "user", content: "内部来源记录", termPreviewId: "preview", contextEligible: false }),
        makeMessage({ id: "preview-answer", role: "assistant", content: "稍后保存的解释", termPreviewId: "preview" }),
      );
      ready.state.view.tasks.push(makeTask({ id: "preview-task", inputMessageId: "preview-bookkeeping", outputMessageId: "preview-answer", status: "completed" }));
    }
    vi.mocked(useResearchNode).mockReturnValue(ready);
    renderPage({ getAiConfiguration: vi.fn<ApiClient["getAiConfiguration"]>().mockResolvedValue(config()) });
    const button = await screen.findByRole("button", { name: "重新生成" });
    await user.click(button);
    expect(ready.regenerateTask).toHaveBeenCalledWith(expect.objectContaining({ id: "task" }));
  });

  it("子节点收拢卡头并彻底移除旧来源栏、材料按钮与卡头模型选择器", async () => {
    const ready = controller(false);
    if (ready.state.kind === "ready") {
      ready.state.view.session.id = "root";
      ready.state.view.node.id = "child-1";
      ready.state.view.node.parentNodeId = "root";
      ready.state.view.node.nodeKind = "divergent";
    }
    vi.mocked(useResearchNode).mockReturnValue(ready);
    const { container } = renderPage({ getAiConfiguration: vi.fn<ApiClient["getAiConfiguration"]>().mockResolvedValue(config()) }, "/nodes/child-1");
    expect(await screen.findByLabelText("输入消息")).toBeInTheDocument();
    expect(screen.queryByText(/已根据首次问题采用/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^材料/ })).not.toBeInTheDocument();
    const header = container.querySelector(".card-header")!;
    expect(header.querySelector(".composer-model-btn")).toBeNull();
    expect(screen.getByRole("button", { name: /选择模型，gpt-5/ }).closest(".composer-dock")).not.toBeNull();
  });
  it("正式历史回答保持同名标题与混排块选区隔离，聊天卡仅提供多轮导航且退役章节导航", async () => {
    const ready = controller(false);
    const content = "# 重复\n\n正文含 REST。\n\n```md\n\n## 不是标题\n\n```\n\n| 列 | 值 |\n|---|---|\n| a | b |\n\n> ### 引用标题\n\n## 重复\n结尾";
    if (ready.state.kind === "ready") {
      ready.state.view.messages[1]!.content = content;
      ready.state.view.messages.push(
        makeMessage({ id: "second-q", content: "第二轮追问", role: "user", status: "completed" }),
        makeMessage({ id: "second", content: "## 重复", role: "assistant", status: "completed" }),
      );
    }
    vi.mocked(useResearchNode).mockReturnValue(ready);
    renderPage({ getAiConfiguration: vi.fn<ApiClient["getAiConfiguration"]>().mockResolvedValue(config()) });
    expect(screen.queryByRole("heading", { name: "不是标题" })).not.toBeInTheDocument();
    expect(screen.getByRole("table")).toBeInTheDocument();
    const headings = screen.getAllByRole("heading", { name: "重复" });
    expect(headings).toHaveLength(3);
    expect(new Set(headings.map((heading) => heading.id)).size).toBe(3);
    expect(screen.queryByRole("button", { name: "打开章节导航" })).not.toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: "轮次导航" })).toBeInTheDocument();
    expect(document.getElementById(messageContentBlockId("output", 1))).toHaveTextContent("正文含 REST。");
  });

  it("正文片段深链在正式聊天精确滚动并高亮稳定片段", async () => {
    const ready = controller(false);
    const body = deriveBodyVersion({ messageId: "output", nodeId: "node-1", content: "这是当前结果。", origin: "backfill", createdAt: now });
    const slice = { id: "slice:node-1:output:0", nodeId: "node-1", messageId: "output", ordinal: 0, title: "当前结果", normalizedConcepts: [], sourceRefs: [], isProvisional: false as const, createdAt: now };
    const [fragment] = deriveFragmentsFromSlices(body, [slice]);
    if (ready.state.kind === "ready") {
      ready.state.view.slices = { output: [slice] };
      ready.state.view.bodyVersions = { output: body };
    }
    vi.mocked(useResearchNode).mockReturnValue(ready);
    const getResearchBodyVersion = vi.fn<ApiClient["getResearchBodyVersion"]>().mockResolvedValue({ version: body, fragments: [{ ...fragment!, excerpt: body.content }] });
    renderPage({ getAiConfiguration: vi.fn<ApiClient["getAiConfiguration"]>().mockResolvedValue(config()), getResearchBodyVersion }, `/nodes/node-1?fragment=${encodeURIComponent(fragment!.id)}`);

    const target = document.getElementById(messageContentBlockId("output", 0));
    await waitFor(() => {
      expect(target).toHaveClass("fragment-target--focused");
      expect(target).toHaveFocus();
    });
    expect(target?.querySelector("[data-selection-mark]")).not.toBeNull();
  });

  it.each(["click", "heading", "keyboard", "space", "touch", "existing", "archived"] as const)("%s 术语解释支持创建或复用概念，归档只读", async (interaction) => {
    const user = userEvent.setup();
    const ready = controller(false);
    if (interaction === "archived" && ready.state.kind === "ready") ready.state.view.session.status = "archived";
    let restMarker: TermMarker | undefined;
    if (ready.state.kind === "ready") {
      const output = ready.state.view.messages.find((message) => message.id === "output")!;
      output.content = `${interaction === "heading" ? "## " : ""}REST API 和 HTTP 保持原文。`;
      ready.state.view.termDetections = {
        output: {
          messageId: output.id,
          status: "ready",
          policy: "bounded_ai",
          detectedAt: now,
          convergence: { termDensity: "full", nodeDepth: 0, contentLength: output.content.length, reason: "none" },
          suppressedCount: 0,
          terms: ["REST", "API", "HTTP"].map((text) => {
            const startOffset = output.content.indexOf(text);
            return { text, blockOrdinal: 0, startOffset, endOffset: startOffset + text.length, category: "abbreviation" as const };
          }),
        },
      };
      restMarker = ready.state.view.termDetections.output?.terms[0];
    }
    const preview: ResearchTermPreviewRecord = {
      id: "preview-rest", sessionId: "node-1", nodeId: "node-1", messageId: "output",
      marker: restMarker!, markerKey: "rest", idempotencyKey: "preview-rest", selectionId: "selection-rest",
      status: "completed", content: "REST 是一种面向资源设计网络接口的架构风格，通常通过 HTTP 方法表达读取、创建、更新和删除操作。",
      ...(interaction === "existing" ? { conceptNodeId: "term-child" } : {}),
      retryable: false, promptVersion: "term-preview-v3", createdAt: now, updatedAt: now, completedAt: now,
    };
    const startResearchTermPreview = vi.fn<ApiClient["startResearchTermPreview"]>().mockResolvedValue({ preview, selection: makeSelection({ id: "selection-rest" }) });
    const growResearchTermPreview = vi.fn<ApiClient["growResearchTermPreview"]>().mockResolvedValue({
      node: makeNode({ id: "term-child", sessionId: "node-1", parentNodeId: interaction === "existing" ? "sibling" : "node-1", originSelectionId: "selection-rest" }),
      session: makeSession({ id: "node-1" }), selection: makeSelection({ id: "selection-rest", sessionId: "node-1", nodeId: "node-1" }),
      inputMessage: makeMessage({ role: "user" }), outputMessage: makeMessage({ id: "output", content: preview.content, termPreviewId: preview.id }), task: makeTask(),
    });
    const opened = controller(false);
    if (opened.state.kind === "ready") {
      opened.state.view.node = makeNode({ id: "term-child", sessionId: "node-1", parentNodeId: "node-1" });
      opened.state.view.messages[0]!.termPreviewId = preview.id;
      opened.state.view.messages[0]!.contextEligible = false;
      opened.state.view.messages[1]!.termPreviewId = preview.id;
      opened.state.view.messages[1]!.content = preview.content;
      if (interaction === "existing") opened.state.view.messages.push(
        makeMessage({ id: "follow-up", role: "user", content: "后续实际问题" }),
        makeMessage({ id: "follow-answer", role: "assistant", content: "后续讨论仍然保留" }),
      );
    }
    vi.mocked(useResearchNode).mockImplementation((currentNodeId) => currentNodeId === "term-child" ? opened : ready);
    const getResearchSelection = vi.fn<ApiClient["getResearchSelection"]>().mockResolvedValue(makeSelection({ id: "selection-rest", sessionId: "node-1", nodeId: "node-1" }));
    const { container } = renderPage({ getAiConfiguration: vi.fn<ApiClient["getAiConfiguration"]>().mockResolvedValue(config()), startResearchTermPreview, growResearchTermPreview, getResearchSelection });

    await screen.findByText("REST", { selector: "[data-term-marker]" });
    if (interaction !== "archived") await user.type(screen.getByLabelText("输入消息"), "尚未发送的草稿");
    const markers = container.querySelectorAll<HTMLElement>(".direct-message--assistant [data-term-marker]");
    expect(markers).toHaveLength(3);
    expect(Array.from(markers, (marker) => marker.tagName)).toEqual(["SPAN", "SPAN", "SPAN"]);
    if (interaction === "heading") expect(markers[0]?.closest("h2")).not.toBeNull();
    expect(screen.getAllByRole("button", { name: /解释术语/ })).toHaveLength(3);
    expect(container.querySelector(".direct-message--assistant .markdown-content")?.textContent).toBe("REST API 和 HTTP 保持原文。");

    await user.hover(markers[0]!);
    markers[0]!.focus();
    expect(startResearchTermPreview).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    if (interaction === "keyboard" || interaction === "space") await user.keyboard(interaction === "keyboard" ? "{Enter}" : " ");
    else await user.click(markers[0]!);
    const dialog = await screen.findByRole("dialog", { name: "术语 REST 的解释" });
    expect(dialog).toHaveTextContent("REST 是一种面向资源设计网络接口的架构风格");
    expect(growResearchTermPreview).not.toHaveBeenCalled();
    expect(container.querySelector(".direct-message--assistant .markdown-content")?.textContent).toBe("REST API 和 HTTP 保持原文。");
    if (interaction === "archived") {
      expect(screen.queryByRole("button", { name: "生成子节点" })).not.toBeInTheDocument();
      return;
    }
    expect(screen.getByLabelText("输入消息")).toHaveValue("尚未发送的草稿");
    await user.click(screen.getByRole("button", { name: interaction === "existing" ? "打开已有节点" : "生成子节点" }));
    await waitFor(() => expect(growResearchTermPreview).toHaveBeenCalledWith(preview.id, `term-growth:${preview.id}`, { mention: { messageId: "output", marker: restMarker } }));
    if (interaction === "existing") expect(ready.updateView).not.toHaveBeenCalled();
    else expect(ready.updateView).toHaveBeenCalled();
    await waitFor(() => expect(useResearchNode).toHaveBeenLastCalledWith("term-child"));
    expect(await screen.findByText("AI 解释")).toBeInTheDocument();
    expect(loadDraft("node-1")).toBe("尚未发送的草稿");
    expect(document.getElementById("message-output")).toHaveFocus();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(container.querySelectorAll(".direct-message--user")).toHaveLength(interaction === "existing" ? 1 : 0);
    if (interaction === "existing") expect(screen.getByText("后续讨论仍然保留")).toBeInTheDocument();
    expect(container.querySelector(".direct-message--assistant .direct-message__body")?.textContent).toBe(preview.content);
    expect(screen.queryByRole("button", { name: "重新生成" })).not.toBeInTheDocument();
    expect(opened.submit).not.toHaveBeenCalled();
    expect(screen.queryByRole("link", { name: "← 返回刚才阅读的位置" })).not.toBeInTheDocument();
  });

  it("彻底移除旧材料抽屉，点击历史附件打开右侧分栏预览且保留直链", async () => {
    const user = userEvent.setup();
    const ready = controller(false);
    if (ready.state.kind === "ready") {
      ready.state.view.messages[0]!.materialReferences = [
        { contentSnapshotId: "snapshot-1", attachmentId: "att-1", title: "参考材料.md", includedCharacters: 40, totalCharacters: 40 },
      ];
      ready.state.view.attachments = [
        makeAttachment({ id: "att-1", sessionId: "node-1", fileName: "参考材料.md", mimeType: "text/markdown", status: "ready", importTaskId: "import-1", contentSnapshotId: "snapshot-1" }),
      ];
    }
    vi.mocked(useResearchNode).mockReturnValue(ready);
    const getResearchContent = vi.fn().mockResolvedValue({
      id: "snapshot-1",
      sessionId: "node-1",
      attachmentId: "att-1",
      title: "参考材料.md",
      mimeType: "text/markdown",
      totalCharacters: 20,
      contentSource: "markdown_file",
      createdAt: now,
      blocks: [{ id: "b-1", ordinal: 0, text: "# 节选\n分栏预览正文", anchor: { kind: "markdown", startLine: 1, endLine: 2, exact: "分栏预览正文" } }],
    });
    renderPage({ getAiConfiguration: vi.fn<ApiClient["getAiConfiguration"]>().mockResolvedValue(config()), getResearchContent });
    const link = await screen.findByRole("link", { name: "参考材料.md" });
    expect(link).toHaveAttribute("href", "/nodes/node-1?previewSnapshot=snapshot-1");
    expect(screen.queryByRole("button", { name: /^材料/ })).not.toBeInTheDocument();
    await user.click(link);
    const splitReader = await screen.findByTestId("attachment-split-reader");
    expect(splitReader).toHaveTextContent("分栏预览正文");
  });

  it("正式聊天允许普通节点停留，文档根会话自动重定向到文档页并保留查询参数", async () => {
    const docRecord = { id: "doc-1", sessionId: "session-1", rootNodeId: "session-1" };
    expect(directChatRootRedirectPath(makeNodeView({
      node: makeNode({ id: "child-1", sessionId: "session-1", parentNodeId: "session-1" }),
      session: makeSession({ id: "session-1" }),
    }))).toBeUndefined();
    expect(directChatRootRedirectPath(makeNodeView({
      node: makeNode({ id: "session-1", sessionId: "session-1" }),
      session: makeSession({ id: "session-1" }),
    }))).toBeUndefined();
    expect(directChatRootRedirectPath(makeNodeView({
      node: makeNode({ id: "child-1", sessionId: "session-1", parentNodeId: "session-1" }),
      session: makeSession({ id: "session-1" }),
    }), docRecord, "?sel=sel-1")).toBeUndefined();
    expect(directChatRootRedirectPath(makeNodeView({
      node: makeNode({ id: "session-1", sessionId: "session-1" }),
      session: makeSession({ id: "session-1" }),
    }), docRecord, "?sel=sel-1&sourceMessage=m1")).toBe("/nodes/session-1/documents/doc-1?sel=sel-1&sourceMessage=m1");
    // Already mounted on the canonical document route -> no redirect loop (G6).
    expect(directChatRootRedirectPath(makeNodeView({
      node: makeNode({ id: "session-1", sessionId: "session-1" }),
      session: makeSession({ id: "session-1" }),
    }), docRecord, "?sel=sel-1", "doc-1")).toBeUndefined();

    const ready = controller(false);
    if (ready.state.kind === "ready") {
      ready.state.view.session.documentId = "doc-99";
    }
    vi.mocked(useResearchNode).mockReturnValue(ready);
    function DocLandingProbe() {
      const loc = useLocation();
      return (
        <>
          <output data-testid="doc-redirect-target">{`${loc.pathname}${loc.search}`}</output>
          <output data-testid="doc-redirect-state">{JSON.stringify(loc.state ?? null)}</output>
        </>
      );
    }
    render(
      <ServicesProvider
        services={{
          api: {
            getAiConfiguration: vi.fn().mockResolvedValue(config()),
            getResearchSelection: vi.fn().mockRejectedValue(new Error("deferred to doc page")),
            getDocumentSession: vi.fn().mockResolvedValue({
              document: {
                id: "doc-99",
                sessionId: "node-1",
                rootNodeId: "node-1",
                attachmentId: "att-1",
                importTaskId: "imp-1",
                originalSnapshotId: "snap-orig",
                currentSnapshotId: "snap-cur",
                translationMode: "none",
                translationGeneration: 0,
                status: "ready",
                createdAt: now,
                updatedAt: now,
              },
            }),
          } as unknown as ApiClient,
        } as unknown as AppServices}
      >
        <MemoryRouter initialEntries={[{ pathname: "/nodes/node-1", search: "?sel=sel-9&sourceMessage=output", state: { from: "marks" } }]}>
          <Routes>
            <Route path="/nodes/:nodeId" element={<DirectChatPage />} />
            <Route path="/nodes/:nodeId/documents/:documentId" element={<DocLandingProbe />} />
          </Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );
    expect(await screen.findByTestId("doc-redirect-target")).toHaveTextContent(
      "/nodes/node-1/documents/doc-99?sel=sel-9&sourceMessage=output",
    );
    expect(screen.getByTestId("doc-redirect-state")).toHaveTextContent('{"from":"marks"}');
  });

  it("文档双栏壳层中点击本文档芯片保留在主文档视图，点击补充附件芯片在左栏标签页预览，且子节点点击文档引用芯片原地定位不跳离", async () => {
    const user = userEvent.setup();
    const ready = controller(false);
    if (ready.state.kind === "ready") {
      ready.state.view.node = makeNode({ id: "child-1", sessionId: "node-1", parentNodeId: "node-1", displayName: "子讨论" });
      ready.state.view.session = makeSession({ id: "node-1", title: "1706.03762v7.pdf", documentId: "doc-1" });
      ready.state.view.messages[0]!.materialReferences = [
        { contentSnapshotId: "snap-cur", attachmentId: "att-doc", title: "1706.03762v7.pdf", includedCharacters: 400, totalCharacters: 400 },
        { contentSnapshotId: "snap-extra", attachmentId: "att-extra", title: "补充说明.md", includedCharacters: 80, totalCharacters: 80 },
      ];
      ready.state.view.messages[0]!.citations = [
        {
          selectionId: "sel-doc-1",
          text: "注意力机制",
          sourceTitle: "1706.03762v7.pdf",
          sourceNodeId: "node-1",
          anchor: { kind: "snapshot", contentSnapshotId: "snap-cur", blockId: "doc-b1", startOffset: 2, endOffset: 7, exact: "注意力机制" },
        },
      ];
      ready.state.view.attachments = [
        makeAttachment({ id: "att-extra", sessionId: "node-1", fileName: "补充说明.md", mimeType: "text/markdown", status: "ready", importTaskId: "imp-extra", contentSnapshotId: "snap-extra" }),
      ];
    }
    vi.mocked(useResearchNode).mockReturnValue(ready);
    const docSnap = {
      id: "snap-cur",
      sessionId: "node-1",
      attachmentId: "att-doc",
      mimeType: "text/plain" as const,
      title: "1706.03762v7.pdf",
      createdAt: now,
      blocks: [{ id: "doc-b1", ordinal: 0, text: "核心注意力机制原理。", anchor: { kind: "text" as const, startLine: 1, endLine: 1, exact: "核心注意力机制原理。" } }],
    };
    const docSelection = makeSelection({
      id: "sel-doc-1",
      sessionId: "node-1",
      nodeId: "node-1",
      text: "注意力机制",
      anchor: { kind: "snapshot", contentSnapshotId: "snap-cur", blockId: "doc-b1", startOffset: 2, endOffset: 7, exact: "注意力机制" },
    });
    const getDocumentSession = vi.fn().mockResolvedValue({
      document: {
        id: "doc-1",
        sessionId: "node-1",
        rootNodeId: "node-1",
        attachmentId: "att-doc",
        importTaskId: "imp-doc",
        originalSnapshotId: "snap-cur",
        currentSnapshotId: "snap-cur",
        translationMode: "zh-CN",
        translationGeneration: 1,
        status: "ready",
        createdAt: now,
        updatedAt: now,
      },
      currentContent: docSnap,
      originalContent: docSnap,
    });
    const getResearchContent = vi.fn().mockResolvedValue({
      id: "snap-extra",
      sessionId: "node-1",
      attachmentId: "att-extra",
      title: "补充说明.md",
      mimeType: "text/markdown",
      totalCharacters: 20,
      contentSource: "markdown_file",
      createdAt: now,
      blocks: [{ id: "extra-b1", ordinal: 0, text: "左栏补充说明正文。", anchor: { kind: "text", startLine: 1, endLine: 1, exact: "左栏补充说明正文。" } }],
    });
    let currentPathname = "";
    function PathProbe() {
      currentPathname = useLocation().pathname;
      return null;
    }
    render(
      <ServicesProvider
        services={{
          api: {
            getAiConfiguration: vi.fn().mockResolvedValue(config()),
            getDocumentSession,
            getResearchContent,
            getResearchSelection: vi.fn().mockResolvedValue(docSelection),
          } as unknown as ApiClient,
        } as unknown as AppServices}
      >
        <MemoryRouter initialEntries={["/nodes/child-1"]}>
          <PathProbe />
          <Routes>
            <Route element={<DirectChatPage />}>
              <Route path="/nodes/:nodeId/documents/:documentId" element={null} />
              <Route path="/nodes/:nodeId" element={null} />
            </Route>
          </Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );

    expect(await screen.findByTestId("doc-reading-pane")).toBeInTheDocument();
    const selfChip = await screen.findByRole("button", { name: "1706.03762v7.pdf" });
    expect(screen.queryByRole("link", { name: "1706.03762v7.pdf" })).not.toBeInTheDocument();
    await user.click(selfChip);
    expect(currentPathname).toBe("/nodes/child-1");
    expect(screen.queryByTestId("attachment-split-reader")).not.toBeInTheDocument();

    // Clicking supplementary attachment opens inside LEFT pane tab `[主文档 | 补充说明.md ×]`.
    const extraChip = screen.getByRole("link", { name: "补充说明.md" });
    await user.click(extraChip);
    const leftPane = screen.getByTestId("doc-reading-pane");
    expect(await within(leftPane).findByTestId("attachment-split-reader")).toHaveTextContent("左栏补充说明正文。");
    expect(within(leftPane).getByRole("tab", { name: "补充说明.md" })).toHaveAttribute("aria-selected", "true");

    // Clicking a single snapshot citation capsule inside the child node switches left pane back to 主文档 & highlights in place without leaving `/nodes/child-1` (G8).
    expect(screen.queryByRole("button", { name: "返回来源" })).not.toBeInTheDocument();
    expect(screen.queryByText("查看完整片段")).not.toBeInTheDocument();
    const citationCapsule = await screen.findByRole("button", { name: "1 条引用" });
    await user.click(citationCapsule);
    expect(currentPathname).toBe("/nodes/child-1");
    expect(within(leftPane).getByRole("tab", { name: "主文档" })).toHaveAttribute("aria-selected", "true");
    expect(await within(leftPane).findByText("注意力机制", { selector: "mark[data-selection-mark]" })).toBeInTheDocument();
  });

  it("输入框常驻新节点入口，空问题只创建空节点", async () => {
    const user = userEvent.setup();
    const ready = controller(false);
    vi.mocked(useResearchNode).mockReturnValue(ready);
    const createExplicitResearchChild = vi.fn<ApiClient["createExplicitResearchChild"]>().mockResolvedValue({
      node: makeNode({ id: "child-1", sessionId: "node-1", parentNodeId: "node-1", displayName: "当前结果" }),
      session: makeSession({ id: "node-1" }),
    });
    renderPage({
      getAiConfiguration: vi.fn<ApiClient["getAiConfiguration"]>().mockResolvedValue(config()),
      createExplicitResearchChild,
    });

    await user.click(await screen.findByRole("button", { name: "新节点" }));

    expect(createExplicitResearchChild).toHaveBeenCalledWith(
      "node-1",
      { source: { kind: "direct" } },
      expect.any(String),
    );
    expect(ready.submit).not.toHaveBeenCalled();
  });

  it("来源回答版本变化时停在父节点并诚实提示，不猜测旧位置", async () => {
    vi.mocked(useResearchNode).mockReturnValue(controller(false));
    renderPage(
      { getAiConfiguration: vi.fn<ApiClient["getAiConfiguration"]>().mockResolvedValue(config()) },
      "/nodes/node-1?sourceMessage=output&sourceVersion=stale-version",
    );

    expect(await screen.findByText("原回答版本已变化或不可用，已返回所属聊天，不猜测原位置。")).toBeInTheDocument();
  });

  it("keeps actual call information while persisting the next model only on this node", async () => {
    const user = userEvent.setup(); const ready = controller(false); vi.mocked(useResearchNode).mockReturnValue(ready);
    const updateResearchNodeComposerPreferences = vi.fn<ApiClient["updateResearchNodeComposerPreferences"]>();
    const setModelRouting = vi.fn();
    renderPage({ getAiConfiguration: vi.fn().mockResolvedValue(config()), updateResearchNodeComposerPreferences, setModelRouting,
      getModelCatalog: vi.fn().mockResolvedValue({ connections: [{ connectionId: "profile-2", displayName: "Backup", providerId: "deepseek", enabled: true, credentialConfigured: true, discovery: "provider", models: [{ modelId: "deepseek-chat", source: "provider" }] }] }) });
    expect(await screen.findByText("这是当前结果。")).toBeInTheDocument();
    expect(screen.queryByLabelText("回答执行信息")).not.toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: /选择模型/ }));
    await user.click(await screen.findByRole("button", { name: "deepseek-chat" }));
    await waitFor(() => expect(ready.updateComposerPreferences).toHaveBeenCalledWith(expect.any(Function)));
    const update = vi.mocked(ready.updateComposerPreferences).mock.calls[0]![0];
    expect(typeof update === "function" && update({ thinkingEnabled: false, webSearchMode: "required" })).toMatchObject({ modelSelection: { connectionId: "profile-2", modelId: "deepseek-chat" }, webSearchMode: "required" });
    expect(updateResearchNodeComposerPreferences).not.toHaveBeenCalled();
    expect(setModelRouting).not.toHaveBeenCalled();
  });
  it("allows next-turn model changes while the existing task executes its frozen selection", async () => {
    vi.mocked(useResearchNode).mockReturnValue(controller(true));
    renderPage({ getAiConfiguration: vi.fn<ApiClient["getAiConfiguration"]>().mockResolvedValue(config()) });
    expect(await screen.findByRole("button", { name: /选择模型/ })).toBeEnabled();
  });

  it("waits for a pending model save before regenerating with the new selection", async () => {
    const user = userEvent.setup(); const ready = controller(false);
    let saved!: () => void;
    vi.mocked(ready.updateComposerPreferences).mockImplementation(() => new Promise<void>(resolve => { saved = resolve; }));
    vi.mocked(useResearchNode).mockReturnValue(ready);
    renderPage({ getAiConfiguration: vi.fn().mockResolvedValue(config()),
      getModelCatalog: vi.fn().mockResolvedValue({ connections: [{ connectionId: "profile-2", displayName: "Backup", providerId: "deepseek", enabled: true, credentialConfigured: true, models: [{ modelId: "next-model", source: "provider" }] }] }) });
    await user.click(await screen.findByRole("button", { name: /选择模型/ }));
    await user.click(await screen.findByRole("button", { name: "next-model" }));
    await user.click(screen.getByRole("button", { name: "关闭模型切换菜单" }));
    expect(screen.getByRole("button", { name: "重新生成" })).toBeDisabled();
    await act(async () => saved());
    expect(screen.getByRole("button", { name: "重新生成" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "重新生成" }));
    expect(ready.regenerateTask).toHaveBeenCalledWith(expect.objectContaining({ id: "task" }));
  });

  it("归档会话保留正文和来源但关闭输入、模型与重新生成，允许原地取消归档", async () => {
    const user = userEvent.setup();
    const archived = controller(false);
    if (archived.state.kind === "ready") archived.state.view.session.status = "archived";
    vi.mocked(useResearchNode).mockReturnValue(archived);
    const updateResearchSession = vi.fn<ApiClient["updateResearchSession"]>().mockResolvedValue(makeSession({ id: "node-1", status: "active" }));
    renderPage({
      getAiConfiguration: vi.fn<ApiClient["getAiConfiguration"]>().mockResolvedValue(config()),
      listProviderProfiles: vi.fn<ApiClient["listProviderProfiles"]>().mockResolvedValue([profile()]),
      updateResearchSession,
    });

    expect(await screen.findByText("这是当前结果。")).toBeInTheDocument();
    expect(screen.queryByLabelText("输入消息")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "重新生成" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /选择模型/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "取消归档并继续" }));
    await waitFor(() => expect(updateResearchSession).toHaveBeenCalledWith("node-1", { status: "active" }));
    expect(archived.updateView).toHaveBeenCalled();
  });

  it.each(["root", "child"])("%s 附件扇面卡按节点草稿隔离，移除后只提交保留附件并自动清空", async (kind) => {
    const user = userEvent.setup();
    const targetNodeId = kind === "child" ? "child-1" : "node-1";
    saveComposerContext(targetNodeId, { attachmentIds: ["attachment-1", "attachment-2"] });
    const ready = controller(false);
    if (ready.state.kind === "ready") {
      ready.state.view.attachments = [
        makeAttachment({
          id: "attachment-1", sessionId: "node-1", fileName: "产品访谈.md", mimeType: "text/markdown",
          status: "ready", importTaskId: "import-1", contentSnapshotId: "snapshot-1",
        }),
        makeAttachment({
          id: "attachment-2", sessionId: "node-1", fileName: "需求清单.md", mimeType: "text/markdown",
          status: "ready", importTaskId: "import-2", contentSnapshotId: "snapshot-2",
        }),
      ];
      ready.state.view.importTasks = [
        makeImportTask({ id: "import-1", sessionId: "node-1", attachmentId: "attachment-1", status: "completed" }),
        makeImportTask({ id: "import-2", sessionId: "node-1", attachmentId: "attachment-2", status: "completed" }),
      ];
    }
    if (kind === "child" && ready.state.kind === "ready") {
      ready.state.view.node.id = "child-1";
      ready.state.view.node.parentNodeId = "node-1";
    }
    vi.mocked(ready.submit).mockResolvedValue(true);
    vi.mocked(useResearchNode).mockReturnValue(ready);
    renderPage({
      getAiConfiguration: vi.fn<ApiClient["getAiConfiguration"]>().mockResolvedValue(config()),
      listProviderProfiles: vi.fn<ApiClient["listProviderProfiles"]>().mockResolvedValue([profile()]),
    }, kind === "child" ? "/nodes/child-1" : "/nodes/node-1");

    const fanDeck = await screen.findByTestId("material-fan-deck");
    expect(fanDeck).toContainElement(screen.getByRole("button", { name: "预览材料 产品访谈.md" }));
    expect(fanDeck).toContainElement(screen.getByRole("button", { name: "预览材料 需求清单.md" }));
    expect(screen.queryByRole("complementary", { name: "当前会话材料" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "移除材料 需求清单.md" }));
    expect(screen.queryByRole("button", { name: "预览材料 需求清单.md" })).not.toBeInTheDocument();

    await user.type(screen.getByLabelText("输入消息"), "提炼用户痛点");
    await user.click(screen.getByRole("button", { name: "发送" }));
    expect(ready.submit).toHaveBeenCalledWith(
      "提炼用户痛点",
      { webSearchMode: "on_demand", thinkingEnabled: false },
      undefined,
      ["snapshot-1"],
      undefined,
      undefined,
    );
    await waitFor(() => expect(screen.queryByTestId("material-fan-deck")).not.toBeInTheDocument());
  });

  it("历史消息逐份显示材料来源元数据，材料删除后诚实降级", async () => {
    const ready = controller(false);
    if (ready.state.kind === "ready") {
      ready.state.view.messages[0]!.materialReferences = [
        {
          contentSnapshotId: "available-snapshot", attachmentId: "available-attachment", title: "保留.txt",
          includedCharacters: 80, totalCharacters: 80,
        },
        {
          contentSnapshotId: "deleted-snapshot", attachmentId: "deleted-attachment", title: "已删除.txt",
          includedCharacters: 120, totalCharacters: 120,
        },
      ];
      ready.state.view.attachments = [makeAttachment({
        id: "available-attachment", sessionId: "node-1", fileName: "保留.txt", mimeType: "text/plain",
        status: "ready", importTaskId: "import-available", contentSnapshotId: "available-snapshot",
      })];
    }
    vi.mocked(useResearchNode).mockReturnValue(ready);
    renderPage({ getAiConfiguration: vi.fn<ApiClient["getAiConfiguration"]>().mockResolvedValue(config()) });
    expect(await screen.findByRole("link", { name: "保留.txt" })).toHaveAttribute("href", "/nodes/node-1?previewSnapshot=available-snapshot");
    expect(await screen.findByText("材料：已删除.txt（来源已删除或不可用）")).toBeInTheDocument();
  });

  it("正式聊天从旁路绘制可点击引用，正文文本保持干净", async () => {
    const ready = controller(false);
    if (ready.state.kind === "ready") {
      const output = ready.state.view.messages[1]!;
      output.webSearch = {
        route: "provider_native", provider: "openai", generationAttempt: 1,
        bodyVersionId: researchBodyVersionId(output.id, output.content), status: "completed", usedFallback: false,
        calls: [{ id: "search-1", status: "completed" }],
        sources: [{ id: "source-1", title: "官方来源", url: "https://example.com/source" }],
        citations: [{ id: "citation-1", sourceId: "source-1", startOffset: 0, endOffset: 6 }],
      };
    }
    vi.mocked(useResearchNode).mockReturnValue(ready);
    const { container } = renderPage({ getAiConfiguration: vi.fn<ApiClient["getAiConfiguration"]>().mockResolvedValue(config()) });

    expect(await screen.findByText("这是当前结果。")).toBeInTheDocument();
    expect(screen.getByLabelText("打开来源 1：官方来源")).toHaveAttribute("href", "https://example.com/source");
    expect(container.querySelector(".direct-message--assistant .direct-message__body [data-citation-marker]")).not.toBeNull();
    expect(container.querySelector(".direct-message--assistant .direct-message__body")?.textContent).toBe("这是当前结果。");
    expect(screen.getByText("来源（1）")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "官方来源" })).toHaveAttribute("href", "https://example.com/source");
  });

  it("历史 Tavily 正文里的内部编号只在展示时清理并保留可点击角标", async () => {
    const ready = controller(false);
    if (ready.state.kind === "ready") {
      const output = ready.state.view.messages[1]!;
      output.content = "这是旧回答。【1】";
      output.webSearch = {
        route: "tavily_context", provider: "mimo", generationAttempt: 1,
        bodyVersionId: researchBodyVersionId(output.id, output.content), status: "completed", usedFallback: false,
        calls: [{ id: "search-1", status: "completed" }],
        sources: [{ id: "source-1", title: "官方来源", url: "https://example.com/source" }],
        citations: [{ id: "citation-1", sourceId: "source-1", startOffset: 6, endOffset: 9 }],
      };
    }
    vi.mocked(useResearchNode).mockReturnValue(ready);
    const { container } = renderPage({ getAiConfiguration: vi.fn<ApiClient["getAiConfiguration"]>().mockResolvedValue(config()) });

    expect(await screen.findByLabelText("打开来源 1：官方来源")).toBeInTheDocument();
    expect(container.querySelector(".direct-message--assistant .direct-message__body")?.textContent).toBe("这是旧回答。");
  });

  it("空的 pending 助手消息仍显示真实任务活动占位，而不是被 early return 隐藏", async () => {
    const active = controller(true);
    if (active.state.kind === "ready") active.state.view.messages[1]!.content = "";
    vi.mocked(useResearchNode).mockReturnValue(active);
    renderPage({ getAiConfiguration: vi.fn<ApiClient["getAiConfiguration"]>().mockResolvedValue(config()) });
    expect(await screen.findByText("Clew")).toBeInTheDocument();
    expect(screen.getByTestId("answer-process-waiting")).toHaveTextContent("等待开始");
    expect(screen.queryByText(/正在搜索网页|正在准备联网回答/)).not.toBeInTheDocument();
  });

  it("Fork 分支卡折叠展示只读承接前文，检测父节点漂移并支持手动同步，已完成回答可点击从此处分支", async () => {
    const user = userEvent.setup();
    const forkResearchNode = vi.fn<ApiClient["forkResearchNode"]>().mockResolvedValue({
      node: makeNode({ id: "fork-child", sessionId: "node-1", parentNodeId: "node-1", nodeKind: "fork" }),
      inheritedMessages: [],
      session: makeSession({ id: "node-1" }),
    });
    const ready = controller(false);
    vi.mocked(useResearchNode).mockReturnValue(ready);
    const { unmount } = renderPage({
      getAiConfiguration: vi.fn<ApiClient["getAiConfiguration"]>().mockResolvedValue(config()),
      forkResearchNode,
    });
    const forkBtn = await screen.findByRole("button", { name: "从此处分支" });
    await user.click(forkBtn);
    expect(forkResearchNode).toHaveBeenCalledWith("node-1", "output", expect.any(String));
    unmount();

    const syncResearchNodeFork = vi.fn<ApiClient["syncResearchNodeFork"]>().mockResolvedValue({
      node: makeNode({ id: "fork-1", sessionId: "root-1", parentNodeId: "root-1", nodeKind: "fork" }),
      inheritedMessages: [],
      forkSourceStatus: "current",
    });
    const forkView = controller(false);
    if (forkView.state.kind === "ready") {
      forkView.state.view.session.id = "root-1";
      forkView.state.view.node = makeNode({
        id: "fork-1",
        sessionId: "root-1",
        parentNodeId: "root-1",
        nodeKind: "fork",
        forkOrigin: {
          sourceNodeId: "root-1",
          sourceMessageId: "parent-a1",
          sourceBodyVersionId: "body:parent-a1:old",
          sourceNodeLabel: "父主题",
          forkedTurnCount: 1,
          forkedAt: now,
        },
      });
      forkView.state.view.forkSourceStatus = "updated";
      forkView.state.view.messages = [
        makeMessage({ id: "inh-u1", role: "user", content: "父提问一", isInheritedPrefix: true }),
        makeMessage({ id: "inh-a1", role: "assistant", content: "父回答一", isInheritedPrefix: true }),
      ];
      forkView.state.view.tasks = [];
    }
    vi.mocked(useResearchNode).mockReturnValue(forkView);
    const getResearchNodeView = vi.fn<ApiClient["getResearchNodeView"]>().mockResolvedValue(
      forkView.state.kind === "ready" ? { ...forkView.state.view, forkSourceStatus: "current" } : ({} as never),
    );
    renderPage({
      getAiConfiguration: vi.fn<ApiClient["getAiConfiguration"]>().mockResolvedValue(config()),
      syncResearchNodeFork,
      getResearchNodeView,
    }, "/nodes/fork-1");

    const fold = await screen.findByTestId("fork-prefix-fold");
    expect(fold).toHaveTextContent("已承接「父主题」前 1 轮");
    expect(fold.textContent).not.toContain("⌄");
    expect(fold.querySelector(".fork-prefix-fold__chevron svg.clew-icon")).not.toBeNull();
    expect(screen.getByTestId("fork-drift-badge")).toHaveTextContent("父节点已有更新");
    expect(screen.queryByText("父回答一")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /已承接「父主题」前 1 轮/ }));
    expect(screen.getByText("父回答一")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "同步最新" }));
    expect(syncResearchNodeFork).toHaveBeenCalledWith("fork-1");
  });

  it("返回父节点触发来源消息高亮后立即清理 URL 中的一次性定位参数", async () => {
    const ready = controller(false);
    if (ready.state.kind !== "ready") throw new Error("Expected ready");
    const output = ready.state.view.messages[1]!;
    const version = researchBodyVersionId(output.id, output.content);
    vi.mocked(useResearchNode).mockReturnValue(ready);
    function LocationProbe() {
      const loc = useLocation();
      return <output data-testid="loc-search">{loc.search}</output>;
    }
    render(
      <ServicesProvider services={{ api: { getAiConfiguration: vi.fn().mockResolvedValue(config()) } as unknown as ApiClient } as unknown as AppServices}>
        <MemoryRouter initialEntries={[`/nodes/node-1?sourceMessage=${output.id}&sourceVersion=${encodeURIComponent(version)}&keep=1`]}>
          <Routes>
            <Route path="/nodes/:nodeId" element={<><DirectChatPage /><LocationProbe /></>} />
          </Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );
    await waitFor(() => {
      expect(screen.getByTestId("loc-search")).toHaveTextContent("?keep=1");
    });
    expect(document.querySelector(".direct-chat__messages > .card-thread__content")).not.toBeNull();
    expect(document.querySelector(`#message-${output.id}.is-return-flash`)).not.toBeNull();
    expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
  });

  it("非首块弱标记生成解释后不叠加重复 explanation-mark（避免双点与偏移）", async () => {
    const ready = controller(false);
    if (ready.state.kind !== "ready") throw new Error("Expected ready");
    const message = ready.state.view.messages[1]!;
    message.content = "第一段导言内容用于拉开全局偏移。\n\n第二段包含列表和字典两个术语。";
    const blockStart = message.content.indexOf("第二段");
    const termLocalStart = "第二段包含".length;
    const termLocalEnd = termLocalStart + "列表".length;
    const globalStart = blockStart + termLocalStart;
    const globalEnd = blockStart + termLocalEnd;
    const bodyVersionId = researchBodyVersionId(message.id, message.content);
    const marker: TermMarker = {
      text: "列表",
      category: "concept",
      blockOrdinal: 1,
      startOffset: termLocalStart,
      endOffset: termLocalEnd,
      location: {
        contentId: message.id,
        bodyVersionId,
        exact: "列表",
        sourceRange: { startOffset: globalStart, endOffset: globalEnd },
      },
    };
    ready.state.view.termDetections = {
      [message.id]: {
        messageId: message.id,
        status: "ready",
        policy: "bounded_ai",
        detectedAt: now,
        convergence: { termDensity: "full", nodeDepth: 0, contentLength: message.content.length, reason: "none" },
        suppressedCount: 0,
        terms: [marker],
      },
    };
    ready.state.view.termPreviews = [{
      id: "prev-1",
      nodeId: "node-1",
      sessionId: "node-1",
      messageId: message.id,
      marker,
      markerKey: "list-key",
      selectionId: "sel-list-1",
      idempotencyKey: "list-key",
      status: "completed",
      content: "Python 中的有序可变序列。",
      retryable: false,
      promptVersion: "term-preview-v16-shared-answer",
      createdAt: now,
      updatedAt: now,
    }];
    vi.mocked(useResearchNode).mockReturnValue(ready);
    const { container } = renderPage({ getAiConfiguration: vi.fn<ApiClient["getAiConfiguration"]>().mockResolvedValue(config()) });
    await waitFor(() => {
      expect(container.querySelectorAll("[data-term-marker]")).toHaveLength(1);
    });
    const weakSpan = container.querySelector("[data-term-marker]")!;
    expect(weakSpan.textContent).toBe("列表");
    expect(weakSpan).toHaveAttribute("data-term-explanation-status", "completed");
    expect(container.querySelectorAll("mark[data-explanation-key]")).toHaveLength(0);
  });

  it("轮次底部操作栏中的重新生成按钮与复制、分支按钮统一使用 turn-foot-btn，不附加下移样式类", async () => {
    const ready = controller(false);
    vi.mocked(useResearchNode).mockReturnValue(ready);
    renderPage({ getAiConfiguration: vi.fn<ApiClient["getAiConfiguration"]>().mockResolvedValue(config()) });

    const copyBtn = await screen.findByRole("button", { name: "复制正文" });
    const forkBtn = screen.getByRole("button", { name: "从此处分支" });
    const regenBtn = screen.getByRole("button", { name: "重新生成" });

    expect(copyBtn).toHaveClass("turn-foot-btn");
    expect(forkBtn).toHaveClass("turn-foot-btn");
    expect(regenBtn).toHaveClass("turn-foot-btn");
    expect(regenBtn).not.toHaveClass("direct-message__action");
  });

  it("挂载时不无条件广播 SESSIONS_CHANGED_EVENT，仅在同会话标题真实变化时通知", async () => {
    const onSessionsChanged = vi.fn();
    window.addEventListener(SESSIONS_CHANGED_EVENT, onSessionsChanged);
    try {
      const first = controller(false);
      if (first.state.kind === "ready") first.state.view.session.title = "初始标题";
      vi.mocked(useResearchNode).mockReturnValue(first);

      const services = {
        api: { getAiConfiguration: vi.fn<ApiClient["getAiConfiguration"]>().mockResolvedValue(config()) } as unknown as ApiClient,
      } as unknown as AppServices;
      const { rerender } = render(
        <ServicesProvider services={services}>
          <MemoryRouter initialEntries={["/nodes/node-1"]}>
            <Routes>
              <Route path="/nodes/:nodeId" element={<DirectChatPage />} />
            </Routes>
          </MemoryRouter>
        </ServicesProvider>,
      );

      expect(await screen.findByText("这是当前结果。")).toBeInTheDocument();
      expect(onSessionsChanged).not.toHaveBeenCalled();

      const updated = controller(false);
      if (updated.state.kind === "ready") updated.state.view.session.title = "提炼后的新标题";
      vi.mocked(useResearchNode).mockReturnValue(updated);
      rerender(
        <ServicesProvider services={services}>
          <MemoryRouter initialEntries={["/nodes/node-1"]}>
            <Routes>
              <Route path="/nodes/:nodeId" element={<DirectChatPage />} />
            </Routes>
          </MemoryRouter>
        </ServicesProvider>,
      );

      await waitFor(() => expect(onSessionsChanged).toHaveBeenCalledTimes(1));
    } finally {
      window.removeEventListener(SESSIONS_CHANGED_EVENT, onSessionsChanged);
    }
  });

  it("TermExplanationSurface 仅在包含当前锚点的滚动容器滚动时重定位，外部滚动不触发重算", async () => {
    const user = userEvent.setup();
    const marker: TermMarker = {
      text: "注意力机制",
      category: "concept",
      blockOrdinal: 0,
      startOffset: 0,
      endOffset: 5,
    };
    render(
      <div>
        <div data-testid="other-scroll-pane" />
        <div data-testid="anchor-scroll-pane">
          <TermExplanationSurface
            contentId="msg-1"
            terms={[marker]}
            previews={{
              "msg-1:0:0:5:注意力机制": {
                status: "completed",
                content: "自注意力计算权重。",
                retryable: false,
              },
            }}
          >
            <span
              data-term-marker=""
              data-term-text="注意力机制"
              data-term-block-ordinal="0"
              data-term-start-offset="0"
              data-term-end-offset="5"
              tabIndex={0}
            >
              注意力机制
            </span>
          </TermExplanationSurface>
        </div>
      </div>,
    );

    const anchorEl = screen.getByText("注意力机制");
    await user.click(anchorEl);
    expect(await screen.findByTestId("term-preview-popover")).toBeInTheDocument();

    const rectSpy = vi.spyOn(anchorEl, "getBoundingClientRect");
    rectSpy.mockClear();

    // Unrelated pane scrolling (e.g. right chat pane streaming) must NOT recalculate left popover.
    fireEvent.scroll(screen.getByTestId("other-scroll-pane"));
    expect(rectSpy).not.toHaveBeenCalled();

    // Ancestor scroll container scrolling MUST recalculate popover position.
    fireEvent.scroll(screen.getByTestId("anchor-scroll-pane"));
    expect(rectSpy).toHaveBeenCalledTimes(1);
  });

  it("弱标记异步回写时不卸载重建已挂载的正文块与图表容器", async () => {
    const first = controller(false);
    if (first.state.kind !== "ready") throw new Error("Expected ready");
    first.state.view.messages[1]!.content = "先看关键概念注意力机制。\n\n```ts\nconst kept = 1;\n```";
    vi.mocked(useResearchNode).mockReturnValue(first);

    const services = {
      api: { getAiConfiguration: vi.fn<ApiClient["getAiConfiguration"]>().mockResolvedValue(config()) } as unknown as ApiClient,
    } as unknown as AppServices;
    const { container, rerender } = render(
      <ServicesProvider services={services}>
        <MemoryRouter initialEntries={["/nodes/node-1"]}>
          <Routes><Route path="/nodes/:nodeId" element={<DirectChatPage />} /></Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );

    const blockBefore = await waitFor(() => {
      const node = container.querySelector(".markdown-code-block");
      expect(node).not.toBeNull();
      return node!;
    });

    // 模拟 2 秒后弱标记异步写回（terms 从 0 变为 1）
    const next = controller(false);
    if (next.state.kind !== "ready") throw new Error("Expected ready");
    next.state.view.messages[1]!.content = first.state.view.messages[1]!.content;
    const termStart = next.state.view.messages[1]!.content.indexOf("注意力机制");
    next.state.view.termDetections = {
      output: {
        messageId: "output",
        detectedAt: now,
        status: "ready",
        policy: "bounded_ai",
        convergence: { termDensity: "full", nodeDepth: 0, contentLength: 32, reason: "none" },
        suppressedCount: 0,
        terms: [{
          text: "注意力机制",
          category: "concept",
          blockOrdinal: 0,
          startOffset: termStart,
          endOffset: termStart + 5,
        }],
      },
    };
    vi.mocked(useResearchNode).mockReturnValue(next);

    rerender(
      <ServicesProvider services={services}>
        <MemoryRouter initialEntries={["/nodes/node-1"]}>
          <Routes><Route path="/nodes/:nodeId" element={<DirectChatPage />} /></Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );

    await waitFor(() => expect(container.querySelector("[data-term-marker]")).not.toBeNull());
    // 同一块 DOM 实例未被卸载重挂载
    expect(container.querySelector(".markdown-code-block")).toBe(blockBefore);
  });

  it("TermExplanationSurface 内打开 Dialog 模态层时不触发 16ms 自毁，Esc 仅关闭顶层模态", async () => {
    const user = userEvent.setup();
    const marker: TermMarker = {
      text: "注意力机制",
      category: "concept",
      blockOrdinal: 0,
      startOffset: 0,
      endOffset: 5,
    };

    let openModalFromPopover!: () => void;
    function Harness() {
      const [modalOpen, setModalOpen] = useState(false);
      openModalFromPopover = () => setModalOpen(true);
      return (
        <div>
          <TermExplanationSurface
            contentId="msg-modal"
            terms={[marker]}
            previews={{
              "msg-modal:0:0:5:注意力机制": {
                status: "completed",
                content: "自注意力机制说明。",
                retryable: false,
              },
            }}
          >
            <span
              data-term-marker=""
              data-term-text="注意力机制"
              data-term-block-ordinal="0"
              data-term-start-offset="0"
              data-term-end-offset="5"
              tabIndex={0}
            >
              注意力机制
            </span>
          </TermExplanationSurface>
          <Dialog open={modalOpen} onClose={() => setModalOpen(false)} title="图表预览">
            <button type="button">模态内操作</button>
          </Dialog>
        </div>
      );
    }

    render(<Harness />);
    await user.click(screen.getByText("注意力机制"));
    expect(await screen.findByTestId("term-preview-popover")).toBeInTheDocument();

    // 模拟从解释浮窗内部点击“放大查看”打开带 data-clew-modal-layer="true" 的 Dialog（触发下一帧 rAF focusin）
    act(() => {
      openModalFromPopover();
    });
    const modal = await screen.findByRole("dialog", { name: "图表预览" });
    expect(modal.closest('[data-clew-modal-layer="true"]')).not.toBeNull();

    // 等待 rAF 聚焦执行完成，确认解释浮窗与顶层模态均存活
    await new Promise((resolve) => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve)));
    expect(screen.getByTestId("term-preview-popover")).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "图表预览" })).toBeInTheDocument();

    // 点击模态内控件不关闭解释浮窗
    await user.click(within(modal).getByRole("button", { name: "模态内操作" }));
    expect(screen.getByTestId("term-preview-popover")).toBeInTheDocument();

    // 按 Escape 仅关闭顶层 Dialog，解释浮窗保持打开
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "图表预览" })).not.toBeInTheDocument());
    expect(screen.getByTestId("term-preview-popover")).toBeInTheDocument();
  });

  it("纯文本复制过滤工具栏装饰按钮与隐藏图表源码，仅保留正文文本", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const ready = controller(false);
    if (ready.state.kind !== "ready") throw new Error("Expected ready");
    ready.state.view.messages[1]!.content = "第一段结论。\n\n```mermaid\ninvalid-syntax\n```\n\n第二段结论。";
    vi.mocked(useResearchNode).mockReturnValue(ready);

    renderPage({ getAiConfiguration: vi.fn<ApiClient["getAiConfiguration"]>().mockResolvedValue(config()) });
    expect(await screen.findByText("第一段结论。")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "复制正文" }));
    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = writeText.mock.calls[0]![0] as string;
    expect(copied).toContain("第一段结论。");
    expect(copied).toContain("第二段结论。");
    expect(copied).not.toContain("查看源码");
    expect(copied).not.toContain("invalid-syntax");
  });

  it("窄屏下触控落在可交互可视化区时不触发右滑返父节点", async () => {
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 480 });
    try {
      const ready = controller(false);
      if (ready.state.kind !== "ready") throw new Error("Expected ready");
      ready.state.view.node = makeNode({ id: "child-1", sessionId: "node-1", parentNodeId: "node-1", displayName: "子节点" });
      vi.mocked(useResearchNode).mockReturnValue(ready);

      const { container } = render(
        <ServicesProvider services={{ api: { getAiConfiguration: vi.fn().mockResolvedValue(config()) } as unknown as ApiClient } as unknown as AppServices}>
          <MemoryRouter initialEntries={["/nodes/child-1"]}>
            <Routes>
              <Route path="/nodes/node-1" element={<p>已返回父节点</p>} />
              <Route path="/nodes/:nodeId" element={<DirectChatPage />} />
            </Routes>
          </MemoryRouter>
        </ServicesProvider>,
      );

      expect(await screen.findByText("这是当前结果。")).toBeInTheDocument();
      const card = container.querySelector<HTMLElement>(".folder-card--active")!;
      // 模拟在卡片内挂载一个带 data-viz-interactive="true" 的可视化交互区
      const interactiveEl = document.createElement("div");
      interactiveEl.setAttribute("data-viz-interactive", "true");
      card.appendChild(interactiveEl);

      fireEvent.touchStart(interactiveEl, { touches: [{ clientX: 20, clientY: 100 }] });
      fireEvent.touchEnd(interactiveEl, { changedTouches: [{ clientX: 160, clientY: 104 }] });
      expect(screen.queryByText("已返回父节点")).not.toBeInTheDocument();

      // 普通正文区域右滑仍触发返回父节点
      const bodyText = screen.getByText("这是当前结果。");
      fireEvent.touchStart(bodyText, { touches: [{ clientX: 20, clientY: 100 }] });
      fireEvent.touchEnd(bodyText, { changedTouches: [{ clientX: 160, clientY: 104 }] });
      expect(await screen.findByText("已返回父节点")).toBeInTheDocument();
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
    }
  });

  it("同节点已发引用点击原地定位：不写 ?sel=、不触发二次选区请求、连点同一引用均重播滚动与脉冲", async () => {
    const user = userEvent.setup();
    const ready = controller(false);
    if (ready.state.kind !== "ready") throw new Error("Expected ready");
    const output = ready.state.view.messages[1]!;
    output.content = "第一段包含本地优先机制与增量同步设计。";
    const startOffset = output.content.indexOf("本地优先机制");
    const endOffset = startOffset + "本地优先机制".length;
    const anchor = {
      kind: "message" as const,
      messageId: output.id,
      blockOrdinal: 0,
      startOffset,
      endOffset,
      exact: "本地优先机制",
    };
    const selection = makeSelection({
      id: "sel-in-place",
      sessionId: "node-1",
      nodeId: "node-1",
      text: "本地优先机制",
      anchor,
    });
    ready.state.view.messages.push(
      makeMessage({
        id: "followup-user",
        role: "user",
        content: "请展开本地优先机制",
        mainQuestion: "请展开本地优先机制",
        citations: [
          {
            selectionId: selection.id,
            sourceTitle: "模型回答",
            sourceNodeId: "node-1",
            text: "本地优先机制",
            anchor,
          },
        ],
      }),
    );
    vi.mocked(useResearchNode).mockReturnValue(ready);

    const getResearchSelection = vi.fn<ApiClient["getResearchSelection"]>().mockResolvedValue(selection);
    const locationKeys: string[] = [];
    function LocationProbe() {
      const loc = useLocation();
      if (locationKeys[locationKeys.length - 1] !== loc.key) locationKeys.push(loc.key);
      return <output data-testid="loc-full">{`${loc.pathname}${loc.search}`}</output>;
    }

    const scrollSpy = vi.mocked(HTMLElement.prototype.scrollIntoView);
    scrollSpy.mockClear();

    render(
      <ServicesProvider
        services={{
          api: {
            getAiConfiguration: vi.fn().mockResolvedValue(config()),
            getResearchSelection,
          } as unknown as ApiClient,
        } as unknown as AppServices}
      >
        <MemoryRouter initialEntries={["/nodes/node-1"]}>
          <Routes>
            <Route path="/nodes/:nodeId" element={<><DirectChatPage /><LocationProbe /></>} />
          </Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );

    const capsule = await screen.findByRole("button", { name: "1 条引用" });
    // 等待 MessageCitationCards 挂载后的初始可用性探针完成，再观测点击本身产生的请求数
    await waitFor(() => expect(getResearchSelection).toHaveBeenCalledTimes(1));
    getResearchSelection.mockClear();
    const initialKeyCount = locationKeys.length;
    scrollSpy.mockClear();

    await user.click(capsule);

    const mark = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(`#message-${output.id} [data-selection-mark]`);
      expect(el).not.toBeNull();
      return el!;
    });
    expect(mark).toHaveTextContent("本地优先机制");
    expect(mark).toHaveClass("is-return-flash");
    expect(screen.getByTestId("loc-full")).toHaveTextContent("/nodes/node-1");
    expect(locationKeys).toHaveLength(initialKeyCount);
    // 仅 CitationCards 校验激活状态发起 1 次请求，不触发 DirectChatPage 二次 ?sel= 请求
    expect(getResearchSelection).toHaveBeenCalledTimes(1);
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(scrollSpy).toHaveBeenLastCalledWith({ behavior: "smooth", block: "center" });

    // 立即连点同一引用第二次：不改 URL、不发二次选区请求、强制 reflow 重播脉冲并再次触发滚动
    const removeSpy = vi.spyOn(mark.classList, "remove");
    const addSpy = vi.spyOn(mark.classList, "add");
    await user.click(capsule);

    await waitFor(() => expect(scrollSpy).toHaveBeenCalledTimes(2));
    expect(getResearchSelection).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("loc-full")).toHaveTextContent("/nodes/node-1");
    expect(locationKeys).toHaveLength(initialKeyCount);
    expect(removeSpy).toHaveBeenCalledWith("is-return-flash");
    expect(addSpy).toHaveBeenCalledWith("is-return-flash");
    expect(mark).toHaveClass("is-return-flash");
  });

  it("外部带 ?sel= 导航到来时抢占并清空内存 locatedSelection，完成后清理 URL ?sel=", async () => {
    const user = userEvent.setup();
    const ready = controller(false);
    if (ready.state.kind !== "ready") throw new Error("Expected ready");
    const output = ready.state.view.messages[1]!;
    output.content = "第一段包含本地优先机制与增量同步设计。";
    const makeMsgSelection = (id: string, exact: string) => {
      const startOffset = output.content.indexOf(exact);
      return makeSelection({
        id,
        sessionId: "node-1",
        nodeId: "node-1",
        text: exact,
        anchor: {
          kind: "message",
          messageId: output.id,
          blockOrdinal: 0,
          startOffset,
          endOffset: startOffset + exact.length,
          exact,
        },
      });
    };
    const selLocal = makeMsgSelection("sel-local", "本地优先机制");
    const selExternal = makeMsgSelection("sel-external", "增量同步设计");
    ready.state.view.messages.push(
      makeMessage({
        id: "followup-user",
        role: "user",
        content: "问第一个片段",
        mainQuestion: "问第一个片段",
        citations: [
          {
            selectionId: selLocal.id,
            sourceTitle: "模型回答",
            sourceNodeId: "node-1",
            text: selLocal.text,
            anchor: selLocal.anchor,
          },
        ],
      }),
    );
    vi.mocked(useResearchNode).mockReturnValue(ready);

    const getResearchSelection = vi.fn<ApiClient["getResearchSelection"]>().mockImplementation(async (_sid, selId) => {
      if (selId === selLocal.id) return selLocal;
      if (selId === selExternal.id) return selExternal;
      throw new Error(`Unexpected selection ${selId}`);
    });

    function ExternalNavHarness() {
      const nav = useNavigate();
      const loc = useLocation();
      return (
        <>
          <button type="button" onClick={() => nav("/nodes/node-1?sel=sel-external")}>
            外部深链定位
          </button>
          <output data-testid="loc-full">{`${loc.pathname}${loc.search}`}</output>
        </>
      );
    }

    const scrollSpy = vi.mocked(HTMLElement.prototype.scrollIntoView);
    scrollSpy.mockClear();

    render(
      <ServicesProvider
        services={{
          api: {
            getAiConfiguration: vi.fn().mockResolvedValue(config()),
            getResearchSelection,
          } as unknown as ApiClient,
        } as unknown as AppServices}
      >
        <MemoryRouter initialEntries={["/nodes/node-1"]}>
          <Routes>
            <Route path="/nodes/:nodeId" element={<><DirectChatPage /><ExternalNavHarness /></>} />
          </Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );

    await user.click(await screen.findByRole("button", { name: "1 条引用" }));
    await waitFor(() => {
      expect(document.querySelector(`#message-${output.id} [data-selection-mark]`)).toHaveTextContent("本地优先机制");
    });

    scrollSpy.mockClear();
    await user.click(screen.getByRole("button", { name: "外部深链定位" }));

    await waitFor(() => {
      expect(document.querySelector(`#message-${output.id} [data-selection-mark]`)).toHaveTextContent("增量同步设计");
    });
    await waitFor(() => {
      expect(screen.getByTestId("loc-full")).toHaveTextContent("/nodes/node-1");
    });
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(getResearchSelection).toHaveBeenCalledWith("node-1", "sel-external");
  });

  it("跨节点消息引用仍走路由导航跳转到来源节点 ?sel=", async () => {
    const user = userEvent.setup();
    const ready = controller(false);
    if (ready.state.kind !== "ready") throw new Error("Expected ready");
    ready.state.view.session = makeSession({ id: "node-1", title: "父会话" });
    ready.state.view.node = makeNode({ id: "child-1", sessionId: "node-1", parentNodeId: "node-1", displayName: "子节点" });
    const parentAnchor = {
      kind: "message" as const,
      messageId: "parent-output",
      blockOrdinal: 0,
      startOffset: 0,
      endOffset: 4,
      exact: "父节点句",
    };
    const parentSelection = makeSelection({
      id: "sel-parent",
      sessionId: "node-1",
      nodeId: "node-1",
      text: "父节点句",
      anchor: parentAnchor,
    });
    ready.state.view.messages = [
      makeMessage({
        id: "child-user",
        role: "user",
        content: "追问父节点内容",
        mainQuestion: "追问父节点内容",
        citations: [
          {
            selectionId: parentSelection.id,
            sourceTitle: "模型回答",
            sourceNodeId: "node-1",
            text: parentSelection.text,
            anchor: parentAnchor,
          },
        ],
      }),
    ];
    ready.state.view.tasks = [];
    vi.mocked(useResearchNode).mockReturnValue(ready);

    const getResearchSelection = vi.fn<ApiClient["getResearchSelection"]>().mockResolvedValue(parentSelection);
    function ParentTargetProbe() {
      const loc = useLocation();
      return <output data-testid="parent-route">{`${loc.pathname}${loc.search}`}</output>;
    }

    render(
      <ServicesProvider
        services={{
          api: {
            getAiConfiguration: vi.fn().mockResolvedValue(config()),
            getResearchSelection,
          } as unknown as ApiClient,
        } as unknown as AppServices}
      >
        <MemoryRouter initialEntries={["/nodes/child-1"]}>
          <Routes>
            <Route path="/nodes/node-1" element={<ParentTargetProbe />} />
            <Route path="/nodes/:nodeId" element={<DirectChatPage />} />
          </Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );

    await user.click(await screen.findByRole("button", { name: "1 条引用" }));

    expect(await screen.findByTestId("parent-route")).toHaveTextContent("/nodes/node-1?sel=sel-parent");
  });

  it("TermExplanationSurface 支持实时流式、独立折叠思考、未生长单向深度展开（含失败无损保留原紧凑版）以及已生长隐藏展开按钮", async () => {
    const user = userEvent.setup();
    const marker: TermMarker = {
      text: "REST",
      category: "concept",
      blockOrdinal: 0,
      startOffset: 0,
      endOffset: 4,
    };
    const key = termPreviewClientKey("msg-stream", marker);
    const basePreview: ResearchTermPreviewRecord = {
      id: "prev-stream-1",
      sessionId: "node-1",
      nodeId: "node-1",
      messageId: "msg-stream",
      marker,
      markerKey: key,
      selectionId: "sel-stream-1",
      idempotencyKey: "idem-stream-1",
      mode: "compact",
      status: "running",
      content: "流式首段内容",
      retryable: false,
      promptVersion: "term-preview-v17-dual-mode-stream",
      createdAt: now,
      updatedAt: now,
    };
    const onExpand = vi.fn();
    const onGrow = vi.fn(async () => true);

    const renderSurface = (preview: ResearchTermPreviewRecord) => (
      <TermExplanationSurface
        contentId="msg-stream"
        terms={[marker]}
        previews={{ [key]: preview }}
        onExpand={onExpand}
        onGrow={onGrow}
      >
        <p>
          <span
            data-term-marker
            data-term-text="REST"
            data-term-block-ordinal="0"
            data-term-start-offset="0"
            data-term-end-offset="4"
            tabIndex={0}
          >
            REST
          </span>
        </p>
      </TermExplanationSurface>
    );

    const { rerender } = render(renderSurface(basePreview));
    await user.click(screen.getByText("REST"));
    const popover = await screen.findByTestId("term-preview-popover");
    // 1. Streaming body is rendered live (no waiting for completed)
    expect(popover).toHaveTextContent("流式首段内容");
    expect(popover).toHaveTextContent("关闭弹窗会继续生成");
    expect(within(popover).queryByTestId("term-preview-expand")).not.toBeInTheDocument();

    // 2. Compact completed preview without conceptNodeId exposes one-way 深度展开
    const compactCompleted: ResearchTermPreviewRecord = {
      ...basePreview,
      status: "completed",
      content: "原紧凑精讲正文。",
    };
    rerender(renderSurface(compactCompleted));
    const expandBtn = within(popover).getByTestId("term-preview-expand");
    expect(expandBtn).toHaveTextContent("深度展开");
    await user.click(expandBtn);
    expect(onExpand).toHaveBeenCalledWith(compactCompleted);

    // 3. While expanding, live thinking disclosure and expanding content stream without reusing AnswerProcessDisclosure
    rerender(renderSurface({
      ...compactCompleted,
      expanding: {
        status: "running",
        content: "详讲流式正文第一段",
        reasoning: "独立思考步骤一",
        updatedAt: now,
      },
    }));
    expect(popover).toHaveTextContent("详讲流式正文第一段");
    expect(within(popover).getByTestId("term-preview-expand")).toBeDisabled();
    expect(within(popover).getByTestId("term-preview-grow")).toBeDisabled();
    const thinkingWrap = within(popover).getByTestId("explain-thinking");
    const thinkingBtn = within(thinkingWrap).getByRole("button", { name: "思考过程" });
    expect(thinkingBtn).toHaveAttribute("aria-expanded", "false");
    await user.click(thinkingBtn);
    expect(thinkingBtn).toHaveAttribute("aria-expanded", "true");
    expect(thinkingWrap).toHaveTextContent("独立思考步骤一");
    expect(popover.querySelector(".answer-process")).toBeNull();

    // 4. Expansion rollback preserves compact original content + shows alert + allows re-expand
    rerender(renderSurface({
      ...compactCompleted,
      expanding: undefined,
      expansionError: { code: "provider_error", message: "深度展开失败，已保留原紧凑解释，可以稍后重试。" },
    }));
    expect(popover).toHaveTextContent("原紧凑精讲正文。");
    expect(within(popover).getByRole("alert")).toHaveTextContent("深度展开失败，已保留原紧凑解释");
    expect(within(popover).getByTestId("term-preview-expand")).toBeEnabled();

    // 5. Completed detailed mode hides 深度展开 (one-way) while preserving collapsible thinking
    rerender(renderSurface({
      ...compactCompleted,
      mode: "detailed",
      content: "完整详讲终稿。",
      reasoning: "完整思考记录",
      expanding: undefined,
      expansionError: undefined,
    }));
    expect(popover).toHaveTextContent("完整详讲终稿。");
    expect(within(popover).queryByTestId("term-preview-expand")).not.toBeInTheDocument();
    expect(within(popover).getByTestId("explain-thinking")).toHaveTextContent("完整思考记录");

    // 6. Compact preview with conceptNodeId strictly hides 深度展开 and keeps only 打开已有节点
    rerender(renderSurface({
      ...compactCompleted,
      conceptNodeId: "child-node-9",
    }));
    expect(within(popover).queryByTestId("term-preview-expand")).not.toBeInTheDocument();
    expect(within(popover).getByRole("button", { name: "打开已有节点" })).toBeInTheDocument();
  });

  it("过程步骤从 0 变为 >0 时自动将预览窗滚入视口，且预览窗滚轮不破坏外层 followBottom", async () => {
    const scrollMock = vi.mocked(HTMLElement.prototype.scrollIntoView);
    scrollMock.mockClear();

    const step0At = "2026-09-03T00:00:00.000Z";
    const apiMock: Partial<ApiClient> = {
      getAiConfiguration: vi.fn<ApiClient["getAiConfiguration"]>().mockResolvedValue(config()),
    };

    const initial = controller(true);
    if (initial.state.kind !== "ready") throw new Error("Expected ready");
    initial.state.view.messages[1]!.content = "";
    initial.state.view.messages[1]!.status = "streaming";
    initial.state.view.messages[1]!.processSteps = [];
    vi.mocked(useResearchNode).mockReturnValue(initial);

    const { rerender } = render(
      <ServicesProvider services={{ api: apiMock as ApiClient } as unknown as AppServices}>
        <MemoryRouter initialEntries={["/nodes/node-1"]}>
          <Routes><Route path="/nodes/:nodeId" element={<DirectChatPage />} /></Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );

    expect(await screen.findByTestId("answer-process-waiting")).toHaveTextContent("等待开始");
    scrollMock.mockClear();

    // First process step arrives -> triggers one scrollIntoView({ block: "end" })
    const withStep = controller(true);
    if (withStep.state.kind !== "ready") throw new Error("Expected ready");
    withStep.state.view.messages[1]!.content = "";
    withStep.state.view.messages[1]!.status = "streaming";
    withStep.state.view.messages[1]!.processSteps = [
      {
        id: "r-live",
        seq: 0,
        kind: "reasoning",
        reasoningKind: "reasoning_content",
        text: "## 第一步\n推演详情 1\n推演详情 2\n推演详情 3\n推演详情 4\n推演详情 5",
        status: "running",
        startedAt: step0At,
      },
    ];
    vi.mocked(useResearchNode).mockReturnValue(withStep);
    rerender(
      <ServicesProvider services={{ api: apiMock as ApiClient } as unknown as AppServices}>
        <MemoryRouter initialEntries={["/nodes/node-1"]}>
          <Routes><Route path="/nodes/:nodeId" element={<DirectChatPage />} /></Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );

    const preview = await screen.findByTestId("answer-process-preview");
    expect(scrollMock).toHaveBeenCalledWith({ block: "end" });
    scrollMock.mockClear();

    // Wheel upward inside vertically scrollable preview must NOT disable outer followBottom
    Object.defineProperty(preview, "scrollHeight", { value: 280, configurable: true });
    Object.defineProperty(preview, "clientHeight", { value: 136, configurable: true });
    fireEvent.wheel(preview, { deltaY: -60 });

    // Body text starts streaming -> outer followBottom is still true so it continues following bottom
    const withBody = controller(true);
    if (withBody.state.kind !== "ready") throw new Error("Expected ready");
    withBody.state.view.messages[1]!.content = "正式正文第一句。";
    withBody.state.view.messages[1]!.status = "streaming";
    withBody.state.view.messages[1]!.processSteps = [
      {
        id: "r-live",
        seq: 0,
        kind: "reasoning",
        reasoningKind: "reasoning_content",
        text: "## 第一步\n推演详情",
        status: "completed",
        startedAt: step0At,
        completedAt: "2026-09-03T00:00:02.000Z",
      },
    ];
    vi.mocked(useResearchNode).mockReturnValue(withBody);
    rerender(
      <ServicesProvider services={{ api: apiMock as ApiClient } as unknown as AppServices}>
        <MemoryRouter initialEntries={["/nodes/node-1"]}>
          <Routes><Route path="/nodes/:nodeId" element={<DirectChatPage />} /></Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );

    expect(screen.getByTestId("answer-process-disclosure")).toHaveAttribute("data-process-mode", "collapsed");
    expect(scrollMock).toHaveBeenCalledWith({ block: "end" });
  });

  it("点击 AI 弱标记下划线与手动划词解释均触发 weak_marks 引导，且关闭引导后底层解释浮层保持打开", async () => {
    const user = userEvent.setup();
    const marker: TermMarker = {
      text: "REST",
      category: "concept",
      blockOrdinal: 0,
      startOffset: 0,
      endOffset: 4,
    };
    const key = termPreviewClientKey("msg-guide", marker);
    const preview: ResearchTermPreviewRecord = {
      id: "prev-guide-1",
      sessionId: "node-1",
      nodeId: "node-1",
      messageId: "msg-guide",
      marker,
      markerKey: key,
      selectionId: "sel-guide-1",
      idempotencyKey: "idem-guide-1",
      mode: "compact",
      status: "completed",
      content: "REST 是一种无状态架构风格。",
      retryable: false,
      promptVersion: "term-preview-v17-dual-mode-stream",
      createdAt: now,
      updatedAt: now,
    };

    const makeGuideServices = () => {
      let seen: Partial<Record<FeatureGuideId, string>> = {};
      const api = {
        getPersonalizationSettings: vi.fn(async () => ({
          preferences: { ...DEFAULT_PERSONALIZATION },
          onboardingCompleted: true,
        })),
        getFeatureGuideState: vi.fn(async () => ({ ...createDefaultFeatureGuideState(), seen: { ...seen } })),
        markFeatureGuideSeen: vi.fn(async (id: FeatureGuideId) => {
          seen = { ...seen, [id]: now };
          return { seen: { ...seen }, dismissedAll: false };
        }),
        updateFeatureGuideState: vi.fn(async () => ({ seen: { ...seen }, dismissedAll: false })),
      } as unknown as ApiClient;
      return { api } as unknown as AppServices;
    };

    // 1. 点击 AI 弱标记下划线触发 weak_marks 引导，关闭后解释浮层仍在
    const onStart = vi.fn();
    const services1 = makeGuideServices();
    const firstRender = render(
      <ServicesProvider services={services1}>
        <MemoryRouter initialEntries={["/nodes/node-1"]}>
          <FeatureGuideProvider>
            <TermExplanationSurface contentId="msg-guide" terms={[marker]} previews={{}} onStart={onStart}>
              <p>
                <span
                  data-term-marker
                  data-term-text="REST"
                  data-term-block-ordinal="0"
                  data-term-start-offset="0"
                  data-term-end-offset="4"
                  tabIndex={0}
                >
                  REST
                </span>
              </p>
            </TermExplanationSurface>
            <FeatureGuideModal />
          </FeatureGuideProvider>
        </MemoryRouter>
      </ServicesProvider>,
    );

    await waitFor(() => expect(services1.api.getFeatureGuideState).toHaveBeenCalledTimes(1));
    await user.click(screen.getByText("REST"));
    expect(onStart).toHaveBeenCalledTimes(1);
    const guideModal1 = await screen.findByRole("dialog", { name: "弱标记与划词深挖" });
    expect(screen.getByTestId("term-preview-popover")).toBeInTheDocument();

    await user.click(within(guideModal1).getByRole("button", { name: "知道了" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "弱标记与划词深挖" })).not.toBeInTheDocument());
    expect(screen.getByTestId("term-preview-popover")).toBeVisible();
    firstRender.unmount();

    // 2. 手动划词打开 selectedExplanation 同样触发 weak_marks 引导，关窗后底层解释浮层保持可见
    const services2 = makeGuideServices();
    function ManualSelectionHarness() {
      const [selectedExplanation, setSelectedExplanation] = useState<{ marker: TermMarker; rect: { top: number; bottom: number; left: number; right: number } }>();
      return (
        <>
          <button
            type="button"
            onClick={() =>
              setSelectedExplanation({
                marker,
                rect: { top: 20, bottom: 40, left: 20, right: 80 },
              })
            }
          >
            模拟划词解释
          </button>
          <TermExplanationSurface
            contentId="msg-guide"
            terms={[]}
            previews={{ [key]: preview }}
            selectedExplanation={selectedExplanation}
            onDismissSelection={() => setSelectedExplanation(undefined)}
          >
            <p>REST 架构正文</p>
          </TermExplanationSurface>
        </>
      );
    }

    render(
      <ServicesProvider services={services2}>
        <MemoryRouter initialEntries={["/nodes/node-1"]}>
          <FeatureGuideProvider>
            <ManualSelectionHarness />
            <FeatureGuideModal />
          </FeatureGuideProvider>
        </MemoryRouter>
      </ServicesProvider>,
    );

    await waitFor(() => expect(services2.api.getFeatureGuideState).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole("button", { name: "模拟划词解释" }));
    const guideModal2 = await screen.findByRole("dialog", { name: "弱标记与划词深挖" });
    expect(screen.getByTestId("term-preview-popover")).toHaveTextContent("REST 是一种无状态架构风格。");
    await user.click(within(guideModal2).getByRole("button", { name: "知道了" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "弱标记与划词深挖" })).not.toBeInTheDocument());
    expect(screen.getByTestId("term-preview-popover")).toBeVisible();
  });

  it("forkFromMessage 经 ResearchSessionWorkspace 透传 newlyForkedGuide，落定 Fork 卡后剥离该键保留其他状态并弹出 parallel_fork；settingsOpen 时守卫 G13 不改路由", async () => {
    const user = userEvent.setup();
    const forkNode = makeNode({
      id: "fork-1",
      sessionId: "node-1",
      parentNodeId: "node-1",
      displayName: "对照分支",
      nodeKind: "fork",
      forkOrigin: {
        sourceNodeId: "node-1",
        sourceMessageId: "output",
        sourceBodyVersionId: "body-v1",
        sourceNodeLabel: "同一会话",
        forkedTurnCount: 1,
        forkedAt: now,
      },
    });

    const rootCtrl = controller(false);
    const forkCtrl = controller(false);
    if (forkCtrl.state.kind !== "ready") throw new Error("Expected ready");
    forkCtrl.state.view.node = forkNode;

    vi.mocked(useResearchNode).mockImplementation((id: string) => (id === "fork-1" ? forkCtrl : rootCtrl));

    let seen: Partial<Record<FeatureGuideId, string>> = {};
    const api = {
      getAiConfiguration: vi.fn().mockResolvedValue(config()),
      getResearchSessionNodeTree: vi.fn().mockResolvedValue([]),
      forkResearchNode: vi.fn().mockResolvedValue({ node: forkNode }),
      getPersonalizationSettings: vi.fn(async () => ({
        preferences: { ...DEFAULT_PERSONALIZATION },
        onboardingCompleted: true,
      })),
      getFeatureGuideState: vi.fn(async () => ({ ...createDefaultFeatureGuideState(), seen: { ...seen } })),
      markFeatureGuideSeen: vi.fn(async (id: FeatureGuideId) => {
        seen = { ...seen, [id]: now };
        return { seen: { ...seen }, dismissedAll: false };
      }),
      updateFeatureGuideState: vi.fn(async () => ({ seen: { ...seen }, dismissedAll: false })),
    } as unknown as ApiClient;

    function RouteStateProbe() {
      const loc = useLocation();
      return <output data-testid="fork-loc-state">{JSON.stringify({ path: loc.pathname, state: loc.state })}</output>;
    }

    const first = render(
      <ServicesProvider services={{ api } as unknown as AppServices}>
        <MemoryRouter initialEntries={["/nodes/node-1"]}>
          <FeatureGuideProvider>
            <Routes>
              <Route path="/nodes/:nodeId" element={<><DirectChatPage /><RouteStateProbe /></>} />
            </Routes>
            <FeatureGuideModal />
          </FeatureGuideProvider>
        </MemoryRouter>
      </ServicesProvider>,
    );

    await waitFor(() => expect(api.getFeatureGuideState).toHaveBeenCalledTimes(1));
    await user.click(await screen.findByRole("button", { name: "从此处分支" }));

    expect(await screen.findByRole("dialog", { name: "从此处平行分支" })).toBeInTheDocument();
    await waitFor(() => {
      const parsed = JSON.parse(screen.getByTestId("fork-loc-state").textContent ?? "{}") as {
        path?: string;
        state?: Record<string, unknown>;
      };
      expect(parsed.path).toBe("/nodes/fork-1");
      expect(parsed.state?.newlyForkedGuide).toBeUndefined();
    });
    first.unmount();

    // 验证 settingsOpen === true (G13) 期间不剥离 state、不触发，关闭设置后精准剥离 newlyForkedGuide 并保留其他键
    seen = {};
    const citationsStub = { cards: [], capture: vi.fn(), remove: vi.fn(), editQuestion: vi.fn() } as unknown as Parameters<typeof NodeChatPage>[0]["citations"];
    function SettingsGuardHarness() {
      const [settingsOpen, setSettingsOpen] = useState(true);
      const loc = useLocation();
      return (
        <>
          <button type="button" onClick={() => setSettingsOpen(false)}>关闭模拟设置</button>
          <output data-testid="g13-state">{JSON.stringify(loc.state)}</output>
          <NodeChatPage nodeId="fork-1" settingsOpen={settingsOpen} citations={citationsStub} />
        </>
      );
    }

    render(
      <ServicesProvider services={{ api } as unknown as AppServices}>
        <MemoryRouter initialEntries={[{ pathname: "/nodes/fork-1", state: { newlyForkedGuide: true, keepKey: "preserved" } }]}>
          <FeatureGuideProvider>
            <Routes>
              <Route path="/nodes/:nodeId" element={<SettingsGuardHarness />} />
            </Routes>
            <FeatureGuideModal />
          </FeatureGuideProvider>
        </MemoryRouter>
      </ServicesProvider>,
    );

    await waitFor(() => expect(api.getFeatureGuideState).toHaveBeenCalledTimes(2));
    // settingsOpen 为 true：不得剥离 newlyForkedGuide，也不弹引导
    expect(JSON.parse(screen.getByTestId("g13-state").textContent ?? "{}")).toEqual({
      newlyForkedGuide: true,
      keepKey: "preserved",
    });
    expect(screen.queryByRole("dialog", { name: "从此处平行分支" })).not.toBeInTheDocument();

    // 关闭模拟设置后：精准剥离 newlyForkedGuide、保留 keepKey，并弹出 parallel_fork
    await user.click(screen.getByRole("button", { name: "关闭模拟设置" }));
    expect(await screen.findByRole("dialog", { name: "从此处平行分支" })).toBeInTheDocument();
    await waitFor(() => {
      expect(JSON.parse(screen.getByTestId("g13-state").textContent ?? "{}")).toEqual({
        keepKey: "preserved",
      });
    });
  });

  it("TermExplanationSurface 按后端 activeToolLabel 展示首次与深度展开过渡提示，工具运行时思考按钮切回「思考过程」", async () => {
    const user = userEvent.setup();
    const now = "2026-11-05T00:00:00Z";
    const marker: TermMarker = {
      text: "poteto",
      category: "entity",
      blockOrdinal: 0,
      startOffset: 0,
      endOffset: 6,
      mentionId: "m-poteto",
      location: { contentId: "msg-act", bodyVersionId: "v-act", sourceRange: { startOffset: 0, endOffset: 6 }, exact: "poteto" },
    };
    const key = termPreviewClientKey("msg-act", marker);
    const makePreview = (overrides: Partial<ResearchTermPreviewRecord>): ResearchTermPreviewRecord => ({
      id: "prev-act",
      sessionId: "sess-act",
      nodeId: "node-act",
      messageId: "msg-act",
      marker,
      markerKey: key,
      idempotencyKey: "ik-act",
      selectionId: "sel-act",
      mode: "compact",
      status: "running",
      content: "",
      retryable: false,
      promptVersion: "term-preview-v19-anchor-tools",
      createdAt: now,
      updatedAt: now,
      ...overrides,
    });

    const renderSurface = (preview: ResearchTermPreviewRecord) => (
      <TermExplanationSurface contentId="msg-act" terms={[marker]} previews={{ [key]: preview }}>
        <p>
          <span
            data-term-marker=""
            data-term-text="poteto"
            data-term-block-ordinal="0"
            data-term-start-offset="0"
            data-term-end-offset="6"
          >
            poteto
          </span>
        </p>
      </TermExplanationSurface>
    );

    // 1. Primary running with activeToolLabel -> displays "正在回查父链，关闭弹窗会继续生成…"
    const { rerender } = render(renderSurface(makePreview({ activeToolLabel: "回查父链" })));
    await user.click(screen.getByText("poteto"));
    const popover = await screen.findByTestId("term-preview-popover");
    expect(popover).toHaveTextContent("正在回查父链，关闭弹窗会继续生成…");

    // 2. While expanding with reasoning + activeToolLabel (before body streams):
    //    hint shows "正在查阅文档并深度展开，关闭弹窗会继续生成…" AND thinking button shows "思考过程" (NOT "正在思考…")
    rerender(renderSurface(makePreview({
      status: "completed",
      content: "原紧凑版。",
      expanding: {
        status: "running",
        content: "",
        reasoning: "先查一下前文",
        activeToolLabel: "查阅文档",
        updatedAt: now,
      },
    })));
    expect(popover).toHaveTextContent("正在查阅文档并深度展开，关闭弹窗会继续生成…");
    const thinkingBtnDuringTool = within(within(popover).getByTestId("explain-thinking")).getByRole("button");
    expect(thinkingBtnDuringTool).toHaveTextContent("思考过程");

    // 3. Once activeToolLabel clears (back to thinking before body streams), thinking button shows "正在思考…"
    rerender(renderSurface(makePreview({
      status: "completed",
      content: "原紧凑版。",
      expanding: {
        status: "running",
        content: "",
        reasoning: "先查一下前文，现在整理结论",
        updatedAt: now,
      },
    })));
    expect(popover).toHaveTextContent("正在深度展开完整解释，关闭弹窗会继续生成…");
    expect(within(within(popover).getByTestId("explain-thinking")).getByRole("button")).toHaveTextContent("正在思考…");
  });
});
