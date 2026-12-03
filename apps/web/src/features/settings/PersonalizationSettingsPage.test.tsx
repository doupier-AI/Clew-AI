import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import {
  createDefaultPersonalization,
  DEFAULT_PERSONALIZATION,
  PERSONALIZATION_DOMAINS,
  PERSONALIZATION_EDUCATION_LEVELS,
  type PersonalizationPreferences,
  type PersonalizationSettings,
} from "@clew/capture-contracts";
import { createDefaultServices, ServicesProvider } from "../../app/services";
import { PersonalizationSettingsPage } from "./PersonalizationSettingsPage";
import { PersonalizationOnboarding } from "./PersonalizationOnboarding";

function fixture(onboarding = false, initialFail = false) {
  let saved: PersonalizationSettings = {
    preferences: createDefaultPersonalization(),
    onboardingCompleted: false,
  };
  const services = createDefaultServices();
  Object.assign(services.api, { getWeakMarkerSettings: vi.fn(async () => ({ concept: true, insight: false })) });
  const get = initialFail
    ? vi.fn(async () => { throw new Error("offline"); })
    : vi.fn(async () => structuredClone(saved));
  const update = vi.fn(async (preferences: PersonalizationPreferences) => {
    saved = { preferences: structuredClone(preferences), onboardingCompleted: true };
    return structuredClone(saved);
  });
  const skip = vi.fn(async () => {
    saved = { ...saved, onboardingCompleted: true };
    return structuredClone(saved);
  });
  Object.assign(services.api, {
    getPersonalizationSettings: get,
    updatePersonalizationSettings: update,
    completePersonalizationOnboarding: skip,
  });
  const tree = (
    <ServicesProvider services={services}>
      <MemoryRouter>
        {onboarding ? <><PersonalizationOnboarding /><button>发送问题</button></> : <PersonalizationSettingsPage />}
      </MemoryRouter>
    </ServicesProvider>
  );
  return { ...render(tree), tree, get, update, skip, saved: () => saved };
}

it("configures personal background, two-level cognitive domain tree, style/detail, and resets back to defaults", async () => {
  const user = userEvent.setup();
  const h = fixture();

  // 1. Education level dropdown
  const eduCombo = await screen.findByRole("combobox", { name: "学历/阶段" });
  await user.click(eduCombo);
  const listbox = screen.getByRole("listbox");
  expect(within(listbox).getAllByRole("option").map((option) => option.textContent)).toEqual([
    "未设置",
    ...PERSONALIZATION_EDUCATION_LEVELS,
  ]);
  await user.click(within(listbox).getByRole("option", { name: "硕士" }));

  // 2. Multi-select domains + customDomain + otherBackground with 200-char counter
  const domainGroup = screen.getByRole("group", { name: "专业/职业领域" });
  await user.click(within(domainGroup).getByRole("button", { name: "计算机" }));
  await user.click(within(domainGroup).getByRole("button", { name: "其它" }));
  await user.type(screen.getByLabelText("具体专业或行业领域（可选）"), "图书情报");
  await user.type(screen.getByLabelText("其它背景（可选）"), "熟悉 Python 与统计建模");
  expect(screen.getByText("15 / 200")).toBeInTheDocument();

  // 3. Two-level cognitive domain tree: parent level, expand, child override, search filter & summary chips
  const cognitiveSection = screen.getByRole("region", { name: "各领域的认知水平" });
  const mathMeter = within(cognitiveSection).getByRole("group", { name: "数学认知水平" });
  await user.click(within(mathMeter).getByRole("button", { name: "数学：基础" }));
  expect(within(mathMeter).getByRole("button", { name: "数学：基础" })).toHaveAttribute("aria-pressed", "true");

  await user.click(within(cognitiveSection).getByRole("button", { name: "数学" }));
  const laMeter = within(cognitiveSection).getByRole("group", { name: "线性代数认知水平" });
  await user.click(within(laMeter).getByRole("button", { name: "线性代数：专业" }));
  expect(screen.getByText("1 个细分领域单独设置")).toBeInTheDocument();

  // Search filter expands matching category automatically
  const searchInput = screen.getByRole("searchbox", { name: "搜索领域或细分方向" });
  await user.type(searchInput, "RAG");
  const ragMeter = screen.getByRole("group", { name: "Agent 与 RAG 应用架构认知水平" });
  await user.click(within(ragMeter).getByRole("button", { name: "Agent 与 RAG 应用架构：进阶" }));
  await user.click(screen.getByRole("button", { name: "清空搜索" }));

  // Summary bar lists configured entries and supports individual chip removal
  const summary = screen.getByLabelText("已设置的领域认知水平");
  expect(within(summary).getByText("已设置 3 项")).toBeInTheDocument();
  await user.click(within(summary).getByRole("button", { name: "移除 Agent 与 RAG 应用架构 认知水平" }));
  expect(within(summary).getByText("已设置 2 项")).toBeInTheDocument();

  // 4. Style & detail
  await user.click(within(screen.getByRole("radiogroup", { name: "回答风格" })).getByRole("radio", { name: "专业" }));
  await user.click(within(screen.getByRole("radiogroup", { name: "详略程度" })).getByRole("radio", { name: "简洁" }));

  await user.click(screen.getByRole("button", { name: "保存" }));
  expect(await screen.findByRole("status")).toHaveTextContent("下一轮提问即生效");
  expect(h.update).toHaveBeenLastCalledWith({
    educationLevel: "硕士",
    domains: ["计算机", "其它"],
    customDomain: "图书情报",
    otherBackground: "熟悉 Python 与统计建模",
    domainLevels: {
      math: "basic",
      "math.linear_algebra": "advanced",
    },
    style: "professional",
    detail: "concise",
  });

  // 5. Clear all fields back to defaults
  await user.click(eduCombo);
  await user.click(within(screen.getByRole("listbox")).getByRole("option", { name: "未设置" }));
  await user.click(within(domainGroup).getByRole("button", { name: "计算机" }));
  await user.click(within(domainGroup).getByRole("button", { name: "其它" }));
  await user.clear(screen.getByLabelText("其它背景（可选）"));
  await user.click(within(summary).getByRole("button", { name: "清空全部" }));
  await user.click(within(screen.getByRole("radiogroup", { name: "回答风格" })).getByRole("radio", { name: "默认" }));
  await user.click(within(screen.getByRole("radiogroup", { name: "详略程度" })).getByRole("radio", { name: "默认" }));
  await user.click(screen.getByRole("button", { name: "保存" }));
  expect(h.update).toHaveBeenLastCalledWith(DEFAULT_PERSONALIZATION);
});

it("keeps edits after a failed save and permits retry", async () => {
  const user = userEvent.setup();
  const h = fixture();
  const eduCombo = await screen.findByRole("combobox", { name: "学历/阶段" });
  await user.click(eduCombo);
  await user.click(within(screen.getByRole("listbox")).getByRole("option", { name: "大学本科" }));
  h.update.mockRejectedValueOnce(new Error("offline"));
  await user.click(screen.getByRole("button", { name: "保存" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("当前填写内容已保留");
  expect(eduCombo).toHaveTextContent("大学本科");
  await user.click(screen.getByRole("button", { name: "保存" }));
  expect(await screen.findByRole("status")).toHaveTextContent("已保存");
});

it("first-use onboarding modal stays lightweight (no cognitive tree), cannot be dismissed via Esc/scrim, and skips cleanly", async () => {
  const user = userEvent.setup();
  const h = fixture(true);
  const dialog = await screen.findByRole("dialog", { name: "让回答更适合你" });
  expect(dialog).toBeVisible();
  expect(within(dialog).queryByRole("button", { name: /关闭/ })).not.toBeInTheDocument();
  expect(within(dialog).getByRole("button", { name: "开始使用" })).toBeDisabled();
  // Onboarding must stay lightweight: NO cognitive tree, NO otherBackground, NO style/detail.
  expect(within(dialog).queryByText("各领域的认知水平")).not.toBeInTheDocument();
  expect(within(dialog).queryByLabelText("其它背景（可选）")).not.toBeInTheDocument();
  expect(within(dialog).queryByLabelText("回答风格")).not.toBeInTheDocument();

  // Esc and scrim click must not dismiss onboarding dialog.
  await user.keyboard("{Escape}");
  const scrim = document.querySelector(".clew-ui-dialog-scrim")!;
  fireEvent.mouseDown(scrim);
  expect(screen.getByRole("dialog", { name: "让回答更适合你" })).toBeVisible();

  await user.click(within(dialog).getByRole("combobox", { name: "专业/职业领域（可选）" }));
  const listbox = screen.getByRole("listbox");
  expect(within(listbox).getAllByRole("option").map((opt) => opt.textContent)).toEqual([
    "未设置",
    ...PERSONALIZATION_DOMAINS,
  ]);
  await user.click(within(listbox).getByRole("option", { name: "人工智能" }));
  expect(within(dialog).getByRole("button", { name: "开始使用" })).toBeEnabled();

  await user.click(within(dialog).getByRole("button", { name: "跳过" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "让回答更适合你" })).not.toBeInTheDocument());
  expect(h.update).not.toHaveBeenCalled();
  expect(h.saved().preferences).toEqual(DEFAULT_PERSONALIZATION);
  h.unmount();
  render(h.tree);
  await waitFor(() => expect(h.get).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole("dialog", { name: "让回答更适合你" })).not.toBeInTheDocument();
});

it("first-use onboarding modal saves chosen education & domain (including '其它' detail) after confirmation", async () => {
  const user = userEvent.setup();
  const h = fixture(true);
  const dialog = await screen.findByRole("dialog", { name: "让回答更适合你" });

  await user.click(within(dialog).getByRole("combobox", { name: "学历/阶段（可选）" }));
  await user.click(screen.getByRole("option", { name: "博士" }));

  await user.click(within(dialog).getByRole("combobox", { name: "专业/职业领域（可选）" }));
  await user.click(screen.getByRole("option", { name: "其它" }));
  await user.type(within(dialog).getByLabelText("具体专业或行业领域（可选）"), "图书情报");

  await user.click(within(dialog).getByRole("button", { name: "开始使用" }));
  await waitFor(() => expect(h.saved().onboardingCompleted).toBe(true));
  expect(h.update).toHaveBeenCalledWith({
    ...DEFAULT_PERSONALIZATION,
    educationLevel: "博士",
    domains: ["其它"],
    customDomain: "图书情报",
  });
  expect(h.skip).not.toHaveBeenCalled();
});

it("stays silent when initial onboarding settings fetch fails", async () => {
  const h = fixture(true, true);
  await waitFor(() => expect(h.get).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});
