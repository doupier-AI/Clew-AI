import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MessageProcessStep, ResearchMessageRecord, ResearchTaskRecord } from "@clew/capture-contracts";
import { AnswerProcessDisclosure } from "./AnswerProcessDisclosure";

const T0 = "2026-10-01T00:00:00.000Z";
const at = (offsetMs: number) => new Date(Date.parse(T0) + offsetMs).toISOString();

function makeMessage(overrides: Partial<ResearchMessageRecord> = {}): ResearchMessageRecord {
  return {
    id: "m-out",
    sessionId: "s-1",
    nodeId: "n-1",
    role: "assistant",
    content: "",
    status: "streaming",
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

function makeTask(overrides: Partial<ResearchTaskRecord> = {}): ResearchTaskRecord {
  return {
    id: "t-1",
    sessionId: "s-1",
    nodeId: "n-1",
    inputMessageId: "m-in",
    outputMessageId: "m-out",
    idempotencyKey: "k-1",
    status: "streaming",
    generationAttempt: 1,
    retryable: false,
    promptVersion: "direct-chat-v23-static-prefix",
    createdAt: T0,
    startedAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("AnswerProcessDisclosure", () => {
  it("evolves across waiting -> active preview (dynamic dual-slot header) -> body-start auto-collapse -> settled expanded timeline", async () => {
    const user = userEvent.setup();
    const onStop = vi.fn();
    const onRead = vi.fn();

    // 1. Waiting state before any process steps arrive
    const { rerender } = render(
      <MemoryRouter>
        <AnswerProcessDisclosure
          message={makeMessage({ content: "", status: "pending", processSteps: [] })}
          task={makeTask({
            status: "streaming",
            executionIntent: {
              thinking: { requested: true, applied: true },
            } as ResearchTaskRecord["executionIntent"],
          })}
          onStop={onStop}
          onRead={onRead}
        />
      </MemoryRouter>,
    );

    const waiting = screen.getByTestId("answer-process-waiting");
    expect(waiting).toHaveTextContent("等待开始");
    expect(waiting).toHaveTextContent("思考已开启");
    expect(waiting.querySelector(".answer-process__spinner")).not.toBeNull();
    await user.click(screen.getByRole("button", { name: "停止生成" }));
    expect(onStop).toHaveBeenCalledTimes(1);

    // 2. Live reasoning enters preview mode with extracted heading and lightweight tail (no MarkdownContent)
    const liveReasoning: MessageProcessStep[] = [
      {
        id: "step-0",
        seq: 0,
        kind: "reasoning",
        reasoningKind: "reasoning_content",
        text: "## 拆解核心问题\n先梳理状态机与时间区间并集。",
        status: "running",
        startedAt: at(0),
      },
    ];

    rerender(
      <MemoryRouter>
        <AnswerProcessDisclosure
          message={makeMessage({ content: "", status: "streaming", processSteps: liveReasoning })}
          task={makeTask({ status: "streaming" })}
          onStop={onStop}
          onRead={onRead}
        />
      </MemoryRouter>,
    );

    const disclosure = screen.getByTestId("answer-process-disclosure");
    expect(disclosure).toHaveAttribute("data-process-phase", "active");
    expect(disclosure).toHaveAttribute("data-process-mode", "preview");
    expect(screen.getByRole("button", { name: /收起过程：思考中 · 拆解核心问题/ })).toHaveAttribute("aria-expanded", "true");
    const preview = screen.getByTestId("answer-process-preview");
    expect(preview.querySelector(".markdown-content")).toBeNull();
    expect(screen.getByTestId("reasoning-preview-tail")).toHaveTextContent("先梳理状态机与时间区间并集。");

    // 3. Concurrent running tools switch header verb/icon and aggregate secondary detail
    const concurrentTools: MessageProcessStep[] = [
      {
        ...liveReasoning[0]!,
        status: "completed",
        completedAt: at(5_000),
      },
      {
        id: "step-1",
        seq: 1,
        kind: "tool_call",
        toolCallId: "tc-1",
        toolName: "web_search",
        label: "联网检索",
        summary: "Claude adaptive thinking",
        display: {
          category: "lookup",
          icon: "globe",
          activeLabel: "联网检索",
          completedLabel: "联网检索",
          detail: "Claude adaptive thinking",
          unit: "条",
        },
        status: "running",
        startedAt: at(5_000),
      },
      {
        id: "step-2",
        seq: 2,
        kind: "tool_call",
        toolCallId: "tc-2",
        toolName: "search_my_knowledge",
        label: "查阅脑云",
        summary: "KV Cache",
        display: {
          category: "knowledge",
          icon: "sparkles",
          activeLabel: "查阅脑云",
          completedLabel: "查阅脑云",
          detail: "KV Cache",
          unit: "条",
        },
        status: "running",
        startedAt: at(5_000),
      },
    ];

    rerender(
      <MemoryRouter>
        <AnswerProcessDisclosure
          message={makeMessage({ content: "", status: "streaming", processSteps: concurrentTools })}
          task={makeTask({ status: "streaming" })}
          onStop={onStop}
          onRead={onRead}
        />
      </MemoryRouter>,
    );

    expect(disclosure.querySelector(".answer-process__spinner")).toBeNull();
    expect(disclosure.querySelector(".answer-process__status-icon svg.clew-icon")).not.toBeNull();
    expect(screen.getByRole("button", { name: /收起过程：联网检索/ })).toBeInTheDocument();
    expect(disclosure).toHaveTextContent("联网检索");
    expect(disclosure).toHaveTextContent("Claude adaptive thinking 等 2 项");

    // 4. Body starts streaming while all steps are completed -> auto-collapses to settled summary, Stop stays visible while streaming
    const completedSteps: MessageProcessStep[] = [
      { ...liveReasoning[0]!, status: "completed", completedAt: at(5_000) },
      { ...concurrentTools[1]!, status: "completed", completedAt: at(10_000) },
      {
        id: "step-3",
        seq: 3,
        kind: "tool_result",
        toolCallId: "tc-1",
        toolName: "web_search",
        summary: "找到 2 条相关来源",
        itemCount: 2,
        references: [
          { title: "Anthropic Docs", url: "https://docs.anthropic.com/adaptive" },
          { title: "Release Notes", url: "https://anthropic.com/news" },
        ],
        display: {
          category: "lookup",
          icon: "globe",
          activeLabel: "联网检索",
          completedLabel: "联网检索",
          unit: "条",
        },
        status: "completed",
        startedAt: at(5_000),
        completedAt: at(10_000),
      },
      { ...concurrentTools[2]!, status: "completed", completedAt: at(12_000) },
      {
        id: "step-4",
        seq: 4,
        kind: "tool_result",
        toolCallId: "tc-2",
        toolName: "search_my_knowledge",
        summary: "匹配 1 条脑云记忆",
        itemCount: 1,
        references: [{ title: "KV Cache 静态前缀", nodeId: "node-prev", messageId: "msg-prev" }],
        display: {
          category: "knowledge",
          icon: "sparkles",
          activeLabel: "查阅脑云",
          completedLabel: "查阅脑云",
          unit: "条",
        },
        status: "completed",
        startedAt: at(5_000),
        completedAt: at(12_000),
      },
    ];

    rerender(
      <MemoryRouter>
        <AnswerProcessDisclosure
          message={makeMessage({ content: "正式正文开始输出。", status: "streaming", processSteps: completedSteps })}
          task={makeTask({ status: "streaming" })}
          onStop={onStop}
          onRead={onRead}
        />
      </MemoryRouter>,
    );

    expect(disclosure).toHaveAttribute("data-process-phase", "settled");
    expect(disclosure).toHaveAttribute("data-process-mode", "collapsed");
    expect(screen.queryByTestId("answer-process-elapsed")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "停止生成" })).toBeVisible();
    const settledToggle = screen.getByRole("button", {
      name: /展开过程：已思考 12s · 联网检索 2 条 · 查阅脑云 1 条/,
    });
    expect(settledToggle).toHaveAttribute("aria-expanded", "false");

    // 5. Task finishes -> Stop button hides, clicking toggles expanded with merged action units & full Markdown
    rerender(
      <MemoryRouter>
        <AnswerProcessDisclosure
          message={makeMessage({ content: "正式正文完成。", status: "completed", processSteps: completedSteps })}
          task={makeTask({ status: "completed", completedAt: at(30_000) })}
          onStop={onStop}
          onRead={onRead}
        />
      </MemoryRouter>,
    );

    expect(screen.queryByRole("button", { name: "停止生成" })).not.toBeInTheDocument();
    expect(onRead).not.toHaveBeenCalled();

    await user.click(settledToggle);
    expect(onRead).toHaveBeenCalledTimes(1);
    expect(disclosure).toHaveAttribute("data-process-mode", "expanded");
    expect(settledToggle).toHaveAttribute("aria-expanded", "true");

    // Merged tool_call + tool_result: 1 reasoning + 2 action entries (NOT 5 raw steps)
    const stepItems = disclosure.querySelectorAll("li.process-step");
    expect(stepItems).toHaveLength(3);
    expect(disclosure.querySelectorAll('li[data-step-kind="action"]')).toHaveLength(2);
    expect(disclosure.querySelector(".markdown-content")).not.toBeNull();
    expect(screen.getByRole("link", { name: /Anthropic Docs/ })).toHaveAttribute(
      "href",
      "https://docs.anthropic.com/adaptive",
    );
    expect(screen.getByRole("link", { name: "KV Cache 静态前缀" })).toHaveAttribute(
      "href",
      "/nodes/node-prev#message-msg-prev",
    );
  });

  it("re-enters preview automatically after body_demoted_to_commentary clears body and respects manual active collapse", async () => {
    const user = userEvent.setup();
    const step0: MessageProcessStep = {
      id: "r-0",
      seq: 0,
      kind: "reasoning",
      reasoningKind: "reasoning_content",
      text: "思考第一段",
      status: "completed",
      startedAt: at(0),
      completedAt: at(2_000),
    };

    const { rerender } = render(
      <MemoryRouter>
        <AnswerProcessDisclosure
          message={makeMessage({ content: "", status: "streaming", processSteps: [{ ...step0, status: "running", completedAt: undefined }] })}
          task={makeTask({ status: "streaming" })}
        />
      </MemoryRouter>,
    );

    const disclosure = screen.getByTestId("answer-process-disclosure");
    expect(disclosure).toHaveAttribute("data-process-mode", "preview");

    // Transitional text arrives -> settles and auto-collapses
    rerender(
      <MemoryRouter>
        <AnswerProcessDisclosure
          message={makeMessage({ content: "我先核对一下最新进展。", status: "streaming", processSteps: [step0] })}
          task={makeTask({ status: "streaming" })}
        />
      </MemoryRouter>,
    );
    expect(disclosure).toHaveAttribute("data-process-phase", "settled");
    expect(disclosure).toHaveAttribute("data-process-mode", "collapsed");

    // body_demoted_to_commentary clears content and starts tool call -> auto re-enters preview
    const demotedSteps: MessageProcessStep[] = [
      step0,
      {
        id: "c-1",
        seq: 1,
        kind: "commentary",
        text: "我先核对一下最新进展。",
        status: "completed",
        startedAt: at(2_000),
        completedAt: at(2_500),
      },
      {
        id: "tc-1",
        seq: 2,
        kind: "tool_call",
        toolCallId: "call-1",
        toolName: "web_search",
        label: "联网检索",
        summary: "最新进展",
        display: {
          category: "lookup",
          icon: "globe",
          activeLabel: "联网检索",
          completedLabel: "联网检索",
          detail: "最新进展",
          unit: "条",
        },
        status: "running",
        startedAt: at(2_500),
      },
    ];

    rerender(
      <MemoryRouter>
        <AnswerProcessDisclosure
          message={makeMessage({ content: "", status: "streaming", processSteps: demotedSteps })}
          task={makeTask({ status: "streaming" })}
        />
      </MemoryRouter>,
    );
    expect(disclosure).toHaveAttribute("data-process-phase", "active");
    expect(disclosure).toHaveAttribute("data-process-mode", "preview");

    // User manually collapses while active -> stays collapsed on further active updates
    await user.click(screen.getByRole("button", { name: /收起过程/ }));
    expect(disclosure).toHaveAttribute("data-process-mode", "collapsed");

    rerender(
      <MemoryRouter>
        <AnswerProcessDisclosure
          message={makeMessage({
            content: "",
            status: "streaming",
            processSteps: [
              ...demotedSteps,
              {
                id: "tc-2",
                seq: 3,
                kind: "tool_call",
                toolCallId: "call-2",
                toolName: "read_parent_rounds",
                label: "回查父链",
                display: {
                  category: "lookup",
                  icon: "history",
                  activeLabel: "回查父链",
                  completedLabel: "回查父链",
                  unit: "轮",
                },
                status: "running",
                startedAt: at(3_000),
              },
            ],
          })}
          task={makeTask({ status: "streaming" })}
        />
      </MemoryRouter>,
    );
    expect(disclosure).toHaveAttribute("data-process-mode", "collapsed");
  });

  it("ticks live elapsed seconds while active and freezes cleanly when settled", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(at(2_000)));

    const runningStep: MessageProcessStep = {
      id: "r-1",
      seq: 0,
      kind: "reasoning",
      reasoningKind: "reasoning_content",
      text: "持续推演",
      status: "running",
      startedAt: at(0),
    };

    const { rerender } = render(
      <MemoryRouter>
        <AnswerProcessDisclosure
          message={makeMessage({ content: "", status: "streaming", processSteps: [runningStep] })}
          task={makeTask({ status: "streaming" })}
        />
      </MemoryRouter>,
    );

    expect(screen.getByTestId("answer-process-elapsed")).toHaveTextContent("2s");

    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    expect(screen.getByTestId("answer-process-elapsed")).toHaveTextContent("5s");

    // Reasoning completes at 5s and body starts streaming -> timer clears and freezes at 5s
    rerender(
      <MemoryRouter>
        <AnswerProcessDisclosure
          message={makeMessage({
            content: "正文流式输出中",
            status: "streaming",
            processSteps: [{ ...runningStep, status: "completed", completedAt: at(5_000) }],
          })}
          task={makeTask({ status: "streaming" })}
        />
      </MemoryRouter>,
    );

    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(screen.queryByTestId("answer-process-elapsed")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /展开过程：已思考 5s/ })).toBeInTheDocument();
  });

  it("isolates wheel/touch events on scrollable preview viewport and pauses auto-stick when user scrolls up", () => {
    const outerWheel = vi.fn();
    const outerTouchStart = vi.fn();

    const step: MessageProcessStep = {
      id: "r-scroll",
      seq: 0,
      kind: "reasoning",
      reasoningKind: "reasoning_content",
      text: "第 1 行\n第 2 行\n第 3 行\n第 4 行\n第 5 行\n第 6 行",
      status: "running",
      startedAt: at(0),
    };

    const { rerender } = render(
      <MemoryRouter>
        <div onWheel={outerWheel} onTouchStart={outerTouchStart}>
          <AnswerProcessDisclosure
            message={makeMessage({ content: "", status: "streaming", processSteps: [step] })}
            task={makeTask({ status: "streaming" })}
          />
        </div>
      </MemoryRouter>,
    );

    const viewport = screen.getByTestId("answer-process-preview");
    Object.defineProperty(viewport, "scrollHeight", { value: 300, configurable: true });
    Object.defineProperty(viewport, "clientHeight", { value: 136, configurable: true });
    viewport.scrollTop = 164;

    // Scrollable preview stops wheel & touchStart propagation so outer followBottom is not disturbed
    fireEvent.wheel(viewport, { deltaY: -40 });
    fireEvent.touchStart(viewport);
    expect(outerWheel).not.toHaveBeenCalled();
    expect(outerTouchStart).not.toHaveBeenCalled();

    // User scrolls up away from bottom -> pauses auto-stick on subsequent streaming updates
    viewport.scrollTop = 40;
    fireEvent.scroll(viewport);

    rerender(
      <MemoryRouter>
        <div onWheel={outerWheel} onTouchStart={outerTouchStart}>
          <AnswerProcessDisclosure
            message={makeMessage({
              content: "",
              status: "streaming",
              processSteps: [{ ...step, text: `${step.text}\n第 7 行` }],
            })}
            task={makeTask({ status: "streaming" })}
          />
        </div>
      </MemoryRouter>,
    );
    expect(viewport.scrollTop).toBe(40);

    // User scrolls back within <12px of bottom -> resumes auto-stick
    viewport.scrollTop = 158;
    fireEvent.scroll(viewport);

    rerender(
      <MemoryRouter>
        <div onWheel={outerWheel} onTouchStart={outerTouchStart}>
          <AnswerProcessDisclosure
            message={makeMessage({
              content: "",
              status: "streaming",
              processSteps: [{ ...step, text: `${step.text}\n第 7 行\n第 8 行` }],
            })}
            task={makeTask({ status: "streaming" })}
          />
        </div>
      </MemoryRouter>,
    );
    expect(viewport.scrollTop).toBe(300);
  });

  it("renders >4 references, artifacts, and open stage primitives behind secondary disclosures", async () => {
    const user = userEvent.setup();
    const steps: MessageProcessStep[] = [
      {
        id: "call-1",
        seq: 0,
        kind: "tool_call",
        toolCallId: "tc-many",
        toolName: "web_search",
        label: "联网检索",
        summary: "Clew architecture",
        display: {
          category: "lookup",
          icon: "globe",
          activeLabel: "联网检索",
          completedLabel: "联网检索",
          unit: "条",
        },
        status: "completed",
        startedAt: at(0),
        completedAt: at(3_000),
      },
      {
        id: "res-1",
        seq: 1,
        kind: "tool_result",
        toolCallId: "tc-many",
        toolName: "web_search",
        summary: "找到 5 条来源",
        itemCount: 5,
        references: [1, 2, 3, 4, 5].map((i) => ({ title: `来源 ${i}`, url: `https://example.com/${i}` })),
        artifacts: [
          {
            id: "a-code",
            kind: "code",
            title: "验证脚本",
            language: "ts",
            content: "export const ok = true;",
          },
        ],
        display: {
          category: "lookup",
          icon: "globe",
          activeLabel: "联网检索",
          completedLabel: "联网检索",
          unit: "条",
        },
        status: "completed",
        startedAt: at(0),
        completedAt: at(3_000),
      },
      {
        id: "st-1",
        seq: 2,
        kind: "stage",
        stageKey: "fact_verify",
        title: "核验关键结论",
        summary: "全部 2 项通过",
        items: [
          { label: "时间戳校验", status: "completed" },
          { label: "来源去重", status: "completed" },
        ],
        display: {
          category: "verify",
          icon: "shield",
          activeLabel: "交叉核验",
          completedLabel: "交叉核验",
        },
        status: "completed",
        startedAt: at(3_000),
        completedAt: at(4_000),
      },
    ];

    render(
      <MemoryRouter>
        <AnswerProcessDisclosure
          message={makeMessage({ content: "最终结论", status: "completed", processSteps: steps })}
          task={makeTask({ status: "completed" })}
        />
      </MemoryRouter>,
    );

    const toggle = screen.getByRole("button", { name: /展开过程：联网检索 5 条 · 交叉核验 · 4s/ });
    await user.click(toggle);

    const refsDisclosure = screen.getByTestId("process-step-refs-disclosure");
    expect(screen.queryByRole("link", { name: /来源 1/ })).not.toBeInTheDocument();
    await user.click(within(refsDisclosure).getByRole("button", { name: /查看全部 5 条来源/ }));
    expect(screen.getByRole("link", { name: /来源 5/ })).toHaveAttribute("href", "https://example.com/5");

    const artifactBtn = screen.getByRole("button", { name: /ts.*验证脚本/ });
    await user.click(artifactBtn);
    expect(screen.getByText("export const ok = true;")).toBeVisible();
    expect(screen.getByText("时间戳校验")).toBeVisible();
  });

  it("renders toolsDegradedNotice cleanly when terminal with no process steps, and keeps Stop while streaming body without steps", async () => {
    const user = userEvent.setup();
    const onStop = vi.fn();

    const { rerender } = render(
      <MemoryRouter>
        <AnswerProcessDisclosure
          message={makeMessage({
            content: "无思考模型直接输出正文",
            status: "streaming",
            processSteps: [],
          })}
          task={makeTask({ status: "streaming" })}
          onStop={onStop}
        />
      </MemoryRouter>,
    );

    expect(screen.getByTestId("answer-process-waiting")).toHaveTextContent("生成中");
    await user.click(screen.getByRole("button", { name: "停止生成" }));
    expect(onStop).toHaveBeenCalledTimes(1);

    rerender(
      <MemoryRouter>
        <AnswerProcessDisclosure
          message={makeMessage({
            content: "完成正文",
            status: "completed",
            processSteps: [],
            toolsDegradedNotice: "当前自定义端点不支持原生工具调用，已切换为基础对话模式。",
          })}
          task={makeTask({ status: "completed" })}
          onStop={onStop}
        />
      </MemoryRouter>,
    );
    expect(screen.queryByTestId("answer-process-waiting")).not.toBeInTheDocument();
    expect(screen.getByTestId("tools-degraded-notice")).toHaveTextContent("不支持原生工具调用");
  });
});
