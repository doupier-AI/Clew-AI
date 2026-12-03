import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import type { MessageProcessStep } from "@clew/capture-contracts";
import { normalizeProcessTimeline, type ProcessTimelineEntry } from "./process-normalizer";
import {
  createDefaultProcessRendererRegistry,
  DEFAULT_PROCESS_RENDERER_REGISTRY,
  extractReasoningPreviewTail,
  GenericFallbackStepView,
  resolveProcessIconName,
} from "./step-renderer-registry";

const T0 = "2026-10-01T00:00:00.000Z";
const T1 = "2026-10-01T00:00:02.500Z";

function renderEntry(
  entry: ProcessTimelineEntry,
  mode: "preview" | "expanded" = "expanded",
  registry = DEFAULT_PROCESS_RENDERER_REGISTRY,
) {
  return render(
    <MemoryRouter>
      <ol>
        {registry.render({
          entry,
          mode,
          messageId: "msg-1",
          attempt: 1,
        })}
      </ol>
    </MemoryRouter>,
  );
}

describe("resolveProcessIconName", () => {
  it("accepts whitelisted Icon.tsx names and safely falls back for unknown strings", () => {
    expect(resolveProcessIconName("globe", "custom")).toBe("globe");
    expect(resolveProcessIconName("sparkles", "custom")).toBe("sparkles");
    expect(resolveProcessIconName("download", "custom")).toBe("download");
    expect(resolveProcessIconName("nonexistent-icon-xyz", "compute")).toBe("cpu");
    expect(resolveProcessIconName("nonexistent-icon-xyz", "verify")).toBe("shield");
    expect(resolveProcessIconName("   ", "plan")).toBe("list");
    expect(resolveProcessIconName("unknown_icon", undefined)).toBe("layers");
  });
});

describe("ProcessStepRendererRegistry & built-in step views", () => {
  it("renders merged tool_call + tool_result with inline <=4 references and blocks unsafe URLs", () => {
    const steps: MessageProcessStep[] = [
      {
        id: "call-1",
        seq: 0,
        kind: "tool_call",
        toolCallId: "tc-1",
        toolName: "web_search",
        label: "联网检索",
        summary: "Clew KV Cache",
        display: {
          category: "lookup",
          icon: "globe",
          activeLabel: "联网检索",
          completedLabel: "联网检索",
          detail: "Clew KV Cache",
          unit: "条",
        },
        status: "completed",
        startedAt: T0,
        completedAt: T1,
      },
      {
        id: "res-1",
        seq: 1,
        kind: "tool_result",
        toolCallId: "tc-1",
        toolName: "web_search",
        summary: "已检索到 4 条网页来源",
        itemCount: 4,
        references: [
          { title: "Anthropic Prompt Caching", url: "https://docs.anthropic.com/caching" },
          { title: "父节点轮次", nodeId: "node-9", messageId: "msg-4" },
          { title: "第三章", sectionTitle: "第三章 架构" },
          { title: "不安全链接", url: "javascript:alert(1)" },
        ],
        display: {
          category: "lookup",
          icon: "globe",
          activeLabel: "联网检索",
          completedLabel: "联网检索",
          unit: "条",
        },
        status: "completed",
        startedAt: T0,
        completedAt: T1,
      },
    ];

    const [entry] = normalizeProcessTimeline(steps);
    expect(entry?.kind).toBe("action");
    renderEntry(entry!);

    expect(screen.getByText("联网检索")).toBeVisible();
    expect(screen.getByText("Clew KV Cache")).toBeVisible();
    expect(screen.getByText("已检索到 4 条网页来源")).toBeVisible();
    expect(screen.getByText("2.5s")).toBeVisible();

    // <=4 references render inline without secondary disclosure
    expect(screen.queryByTestId("process-step-refs-disclosure")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Anthropic Prompt Caching/ })).toHaveAttribute(
      "href",
      "https://docs.anthropic.com/caching",
    );
    expect(screen.getByRole("link", { name: "父节点轮次" })).toHaveAttribute(
      "href",
      "/nodes/node-9#message-msg-4",
    );
    expect(screen.getByText("§ 第三章 架构")).toBeVisible();
    // javascript: URL is downgraded to plain badge, not an <a> link
    expect(screen.queryByRole("link", { name: "不安全链接" })).not.toBeInTheDocument();
    expect(screen.getByText("不安全链接")).toBeVisible();
  });

  it("folds >4 references and code/markdown/json artifacts into clickable secondary disclosures", async () => {
    const user = userEvent.setup();
    const steps: MessageProcessStep[] = [
      {
        id: "call-big",
        seq: 0,
        kind: "tool_call",
        toolCallId: "tc-big",
        toolName: "web_search",
        label: "联网检索",
        summary: "interval union",
        display: {
          category: "lookup",
          icon: "globe",
          activeLabel: "联网检索",
          completedLabel: "联网检索",
          unit: "条",
        },
        status: "completed",
        startedAt: T0,
        completedAt: T1,
      },
      {
        id: "res-big",
        seq: 1,
        kind: "tool_result",
        toolCallId: "tc-big",
        toolName: "web_search",
        summary: "已检索到 5 条网页来源",
        itemCount: 5,
        references: [1, 2, 3, 4, 5].map((n) => ({
          title: `来源 ${n}`,
          url: `https://example.com/${n}`,
        })),
        artifacts: [
          {
            id: "art-code",
            kind: "code",
            title: "区间合并验算脚本",
            language: "python",
            content: "def merge(intervals):\n    return intervals",
          },
          {
            id: "art-md",
            kind: "markdown",
            title: "核验明细笔记",
            content: "**结论**：3 组并发工具并集为 `3.5s`。",
          },
          {
            id: "art-json",
            kind: "json",
            title: "原始响应摘要",
            content: "{\"count\":5,\"ok\":true}",
          },
        ],
        status: "completed",
        startedAt: T0,
        completedAt: T1,
      },
    ];

    const [entry] = normalizeProcessTimeline(steps);
    renderEntry(entry!);

    // >4 references folded by default
    const refsDisclosure = screen.getByTestId("process-step-refs-disclosure");
    const refsToggle = within(refsDisclosure).getByRole("button", { name: /查看全部 5 条来源/ });
    expect(refsToggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("link", { name: /来源 1/ })).not.toBeInTheDocument();

    await user.click(refsToggle);
    expect(refsToggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("link", { name: /来源 5/ })).toHaveAttribute("href", "https://example.com/5");

    // Artifacts folded by default; expanding code & markdown mounts content on demand
    const codeToggle = screen.getByRole("button", { name: /python.*区间合并验算脚本/ });
    expect(codeToggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(/def merge/)).not.toBeInTheDocument();

    await user.click(codeToggle);
    expect(codeToggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(/def merge\(intervals\):/)).toBeVisible();

    const mdToggle = screen.getByRole("button", { name: /文档.*核验明细笔记/ });
    expect(mdToggle).toHaveAttribute("aria-expanded", "false");
    await user.click(mdToggle);
    expect(mdToggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("结论")).toBeVisible();
    expect(screen.getByText("3.5s")).toBeVisible();

    const jsonToggle = screen.getByRole("button", { name: /JSON.*原始响应摘要/ });
    await user.click(jsonToggle);
    expect(screen.getByText(/"count": 5/)).toBeVisible();
  });

  it("safely falls back to a non-empty SVG when display.icon is unknown and renders unregistered custom tools zero-code", () => {
    const customToolSteps: MessageProcessStep[] = [
      {
        id: "call-custom",
        seq: 0,
        kind: "tool_call",
        toolCallId: "tc-sql",
        toolName: "sql_query_engine",
        label: "SQL 查询",
        summary: "SELECT count(*) FROM metrics",
        display: {
          category: "compute",
          icon: "totally_unknown_icon_name",
          activeLabel: "SQL 查询",
          completedLabel: "SQL 查询",
          detail: "SELECT count(*) FROM metrics",
          unit: "行",
        },
        status: "completed",
        startedAt: T0,
        completedAt: T1,
      },
      {
        id: "res-custom",
        seq: 1,
        kind: "tool_result",
        toolCallId: "tc-sql",
        toolName: "sql_query_engine",
        summary: "返回 12 行统计数据",
        itemCount: 12,
        status: "completed",
        startedAt: T0,
        completedAt: T1,
      },
    ];

    const [entry] = normalizeProcessTimeline(customToolSteps);
    const { container } = renderEntry(entry!);

    expect(screen.getByText("SQL 查询")).toBeVisible();
    expect(screen.getByText("SELECT count(*) FROM metrics")).toBeVisible();
    expect(screen.getByText("返回 12 行统计数据")).toBeVisible();

    // Unknown icon key MUST NOT render an empty <svg></svg>; fallback category "compute" -> "cpu" has rect+path
    const svg = container.querySelector("svg.clew-icon");
    expect(svg).not.toBeNull();
    expect(svg!.children.length).toBeGreaterThan(0);
  });

  it("renders ReasoningStepView as lightweight tail in preview mode and full Markdown in expanded mode", () => {
    const longReasoning = `开头段落\n${"思考推演内容 ".repeat(260)}\n**最终核验结论**`;
    const [entry] = normalizeProcessTimeline([
      {
        id: "r-1",
        seq: 0,
        kind: "reasoning",
        reasoningKind: "reasoning_content",
        text: longReasoning,
        status: "running",
        startedAt: T0,
      },
    ]);

    const preview = renderEntry(entry!, "preview");
    expect(preview.container.querySelector(".markdown-content")).toBeNull();
    const tailEl = screen.getByTestId("reasoning-preview-tail");
    expect(tailEl.textContent).toContain("最终核验结论");
    expect(tailEl.textContent!.length).toBeLessThanOrEqual(1_400);
    expect(extractReasoningPreviewTail("短文本")).toBe("短文本");
    preview.unmount();

    const expanded = renderEntry(entry!, "expanded");
    expect(expanded.container.querySelector(".markdown-content")).not.toBeNull();
    expect(screen.getByText("最终核验结论")).toBeVisible();
  });

  it("renders open stage checklists/artifacts and enforces toolName > category > kind > fallback registry precedence", async () => {
    const user = userEvent.setup();
    const [stageEntry] = normalizeProcessTimeline([
      {
        id: "st-1",
        seq: 0,
        kind: "stage",
        stageKey: "research_plan",
        title: "制定核验步骤",
        summary: "共 5 步检查清单",
        status: "completed",
        items: [
          { label: "步骤 1", status: "completed" },
          { label: "步骤 2", status: "completed" },
          { label: "步骤 3", status: "completed" },
          { label: "步骤 4", status: "skipped", detail: "无需重复" },
          { label: "步骤 5", status: "failed", detail: "超时" },
        ],
        display: {
          category: "plan",
          icon: "bad-icon-fallback-check",
          activeLabel: "拆解计划",
          completedLabel: "核验计划",
          progress: { current: 5, total: 5 },
        },
        startedAt: T0,
        completedAt: T1,
      },
    ]);

    const { container, unmount } = renderEntry(stageEntry!);
    expect(screen.getByText("核验计划")).toBeVisible();
    expect(screen.getByText("制定核验步骤")).toBeVisible();
    expect(screen.getByText("5/5")).toBeVisible();
    // Fallback icon for category "plan" -> "list" has non-empty SVG children
    const svg = container.querySelector("svg.clew-icon");
    expect(svg).not.toBeNull();
    expect(svg!.children.length).toBeGreaterThan(0);

    // >4 checklist items folded behind secondary disclosure
    const listToggle = screen.getByRole("button", { name: /查看清单（3\/5）/ });
    await user.click(listToggle);
    expect(screen.getByText("步骤 5")).toBeVisible();
    expect(screen.getByText("超时")).toBeVisible();
    unmount();

    // Registry resolution priority: toolName -> category -> kind -> genericFallback
    const [actionEntry] = normalizeProcessTimeline([
      {
        id: "a-1",
        seq: 0,
        kind: "tool_call",
        toolCallId: "tc-p",
        toolName: "custom_solver",
        label: "求解器",
        display: {
          category: "compute",
          icon: "cpu",
          activeLabel: "求解器",
        },
        status: "completed",
        startedAt: T0,
        completedAt: T1,
      },
    ]);

    const registry = createDefaultProcessRendererRegistry();
    const ByCategory = () => <li data-testid="by-category">category</li>;
    const ByTool = () => <li data-testid="by-tool">tool</li>;

    registry.registerByCategory("compute", ByCategory);
    expect(registry.resolve(actionEntry!)).toBe(ByCategory);

    registry.registerByTool("custom_solver", ByTool);
    expect(registry.resolve(actionEntry!)).toBe(ByTool);

    // Unknown runtime kind falls back cleanly to GenericFallbackStepView with non-empty SVG
    const unknownRuntimeEntry = {
      id: "future-1",
      seq: 9,
      kind: "future_primitive",
      status: "completed",
      category: "custom",
      display: {
        category: "custom",
        icon: "nonexistent_future_icon",
        activeLabel: "未来能力",
        completedLabel: "未来能力",
        detail: "自动兜底渲染",
      },
      startedAt: T0,
      completedAt: T1,
    } as unknown as ProcessTimelineEntry;

    expect(registry.resolve(unknownRuntimeEntry)).toBe(GenericFallbackStepView);
    const fallbackRender = renderEntry(unknownRuntimeEntry, "expanded", registry);
    expect(screen.getByText("未来能力")).toBeVisible();
    expect(screen.getByText("自动兜底渲染")).toBeVisible();
    const fallbackSvg = fallbackRender.container.querySelector("svg.clew-icon");
    expect(fallbackSvg).not.toBeNull();
    expect(fallbackSvg!.children.length).toBeGreaterThan(0);
  });
});
