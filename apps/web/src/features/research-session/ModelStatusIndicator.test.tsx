import { act, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import type { ThinkingValue } from "@clew/capture-contracts";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import type { ApiClient } from "../../api/client";
import { ServicesProvider, type AppServices } from "../../app/services";
import { ModelStatusIndicator } from "./ModelStatusIndicator";

const catalog = {
  connections: ["One", "Two"].map((connectionId) => ({
    connectionId,
    displayName: connectionId,
    providerId: "openai",
    enabled: true,
    credentialConfigured: true,
    discovery: "provider" as const,
    models: ["a", "b"].map((modelId) => ({ modelId, source: "provider" as const, enabled: true })),
  })),
};

function setup(overrides: Partial<ApiClient> = {}, disabled = false, onChange = vi.fn()) {
  const api = {
    getAiConfiguration: vi.fn().mockResolvedValue({
      mode: "real",
      routes: { chat: { model: "a", provider: "openai", providerProfileId: "One", connectionName: "One", thinkingSupported: false } },
    }),
    getModelCatalog: vi.fn().mockResolvedValue(catalog),
    setModelRouting: vi.fn(),
    ...overrides,
  };
  render(
    <ServicesProvider services={{ api } as unknown as AppServices}>
      <MemoryRouter>
        <ModelStatusIndicator selection={{ connectionId: "One", modelId: "a" }} onChange={onChange} disabled={disabled} />
      </MemoryRouter>
    </ServicesProvider>,
  );
  return { api, onChange };
}

it("groups enabled models by provider cleanly without search or manual-add clutter, changing only caller selection", async () => {
  const user = userEvent.setup();
  const { api, onChange } = setup();
  await user.click(await screen.findByRole("button", { name: /选择模型，a/ }));
  const dialog = screen.getByRole("dialog", { name: "选择模型" });
  expect(within(dialog).queryByRole("textbox")).not.toBeInTheDocument();
  expect(within(dialog).queryByText("刷新模型目录")).not.toBeInTheDocument();
  expect(within(dialog).queryByText("手工添加模型")).not.toBeInTheDocument();

  const groupOne = await within(dialog).findByRole("region", { name: "One" });
  expect(within(groupOne).getByRole("button", { name: "b" })).toBeVisible();
  const groupTwo = within(dialog).getByRole("region", { name: "Two" });
  await user.click(within(groupTwo).getByRole("button", { name: "b" }));
  expect(onChange).toHaveBeenCalledWith({ connectionId: "Two", modelId: "b" }, undefined);
  expect(api.setModelRouting).not.toHaveBeenCalled();
});

it("failed persistence keeps the menu open and exposes the error", async () => {
  const user = userEvent.setup();
  setup({}, false, vi.fn().mockRejectedValue(new Error("保存失败")));
  await user.click(await screen.findByRole("button", { name: /选择模型，a/ }));
  const groupOne = await screen.findByRole("region", { name: "One" });
  await user.click(within(groupOne).getByRole("button", { name: "b" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("保存失败");
  expect(screen.getByRole("dialog", { name: "选择模型" })).toBeVisible();
});

it("Escape closes the model menu", async () => {
  const user = userEvent.setup();
  setup();
  await user.click(await screen.findByRole("button", { name: /选择模型，a/ }));
  expect(await screen.findByRole("dialog", { name: "选择模型" })).toBeVisible();
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog", { name: "选择模型" })).not.toBeInTheDocument();
});

it("read-only callers disable model changes", async () => {
  setup({}, true);
  expect(await screen.findByRole("button", { name: /选择模型，a/ })).toBeDisabled();
});

const thinkingConfig = {
  mode: "real",
  routes: {
    chat: {
      model: "a",
      providerProfileId: "One",
      thinkingCapability: {
        status: "supported",
        protocol: "thinking_type",
        values: ["off", "low"],
        defaultValue: "off",
        canDisable: true,
        output: "reasoning_content",
        source: "test",
      },
    },
  },
};

function thinkingSetup() {
  const api = { getAiConfiguration: vi.fn().mockResolvedValue(thinkingConfig), getModelCatalog: vi.fn().mockResolvedValue(catalog) };
  const saveModel = vi.fn().mockResolvedValue(undefined);
  const saveThinking = vi.fn().mockResolvedValue(undefined);
  const onSavingChange = vi.fn();
  function Harness() {
    const [thinking, setThinking] = useState<ThinkingValue>("off");
    return (
      <ModelStatusIndicator
        selection={{ connectionId: "One", modelId: "a" }}
        thinking={thinking}
        onSavingChange={onSavingChange}
        onChange={async (selection, nextThinking) => {
          await saveModel(selection, nextThinking);
          setThinking(nextThinking!);
        }}
        onThinkingChange={async (next) => {
          await saveThinking(next);
          setThinking(next);
        }}
      />
    );
  }
  const rendered = render(
    <ServicesProvider services={{ api } as unknown as AppServices}>
      <MemoryRouter>
        <Harness />
      </MemoryRouter>
    </ServicesProvider>,
  );
  return { ...rendered, api, saveModel, saveThinking, onSavingChange };
}

it("keeps thinking locked after dismissing a pending model selection, through persistence, then accepts the later choice", async () => {
  const user = userEvent.setup();
  const { api, saveModel, saveThinking, onSavingChange } = thinkingSetup();
  await waitFor(() => expect(screen.getByLabelText("思考模式")).toBeEnabled());
  let releaseConfig!: (config: typeof thinkingConfig) => void;
  let releaseSave!: () => void;
  api.getAiConfiguration.mockImplementationOnce(() => new Promise((resolve) => { releaseConfig = resolve; }));
  saveModel.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseSave = resolve; }));
  await user.click(screen.getByRole("button", { name: /选择模型，a/ }));
  const groupOne = await screen.findByRole("region", { name: "One" });
  await user.click(within(groupOne).getByRole("button", { name: "a" }));
  await user.click(screen.getByRole("button", { name: "关闭模型切换菜单" }));
  expect(screen.getByLabelText("思考模式")).toBeDisabled();
  expect(onSavingChange).toHaveBeenLastCalledWith(true);
  await act(async () => releaseConfig(thinkingConfig));
  expect(saveModel).toHaveBeenCalledWith({ connectionId: "One", modelId: "a" }, "off");
  expect(screen.getByLabelText("思考模式")).toBeDisabled();
  await act(async () => releaseSave());
  expect(screen.getByLabelText("思考模式")).toBeEnabled();
  expect(onSavingChange).toHaveBeenLastCalledWith(false);
  await user.click(screen.getByRole("combobox", { name: "思考模式" }));
  await user.click(screen.getByRole("option", { name: "低" }));
  expect(saveThinking).toHaveBeenCalledWith("low");
  expect(screen.getByRole("combobox", { name: "思考模式" })).toHaveTextContent("低");
});

it.each(["configuration", "persistence"])("restores controls and exposes a %s failure even after menu dismissal", async (stage) => {
  const user = userEvent.setup();
  const { api, saveModel, onSavingChange } = thinkingSetup();
  await waitFor(() => expect(screen.getByLabelText("思考模式")).toBeEnabled());
  let reject!: (error: Error) => void;
  const pending = () => new Promise((_resolve, fail) => { reject = fail; });
  if (stage === "configuration") api.getAiConfiguration.mockImplementationOnce(pending);
  else saveModel.mockImplementationOnce(pending);
  await user.click(screen.getByRole("button", { name: /选择模型，a/ }));
  const groupOne = await screen.findByRole("region", { name: "One" });
  await user.click(within(groupOne).getByRole("button", { name: "a" }));
  await user.click(screen.getByRole("button", { name: "关闭模型切换菜单" }));
  await act(async () => reject(new Error("受控保存失败")));
  expect(await screen.findByRole("alert")).toHaveTextContent("受控保存失败");
  expect(screen.getByLabelText("思考模式")).toBeEnabled();
  expect(screen.getByRole("button", { name: /选择模型，a/ })).toBeEnabled();
  expect(onSavingChange).toHaveBeenLastCalledWith(false);
  await user.click(screen.getByRole("combobox", { name: "思考模式" }));
  await user.click(screen.getByRole("option", { name: "低" }));
  expect(screen.getByRole("combobox", { name: "思考模式" })).toHaveTextContent("低");
});

it("does not save an old model selection after leaving its node", async () => {
  const user = userEvent.setup();
  const { api, saveModel, unmount, onSavingChange } = thinkingSetup();
  await waitFor(() => expect(screen.getByLabelText("思考模式")).toBeEnabled());
  let release!: (config: typeof thinkingConfig) => void;
  api.getAiConfiguration.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
  await user.click(screen.getByRole("button", { name: /选择模型，a/ }));
  const groupOne = await screen.findByRole("region", { name: "One" });
  await user.click(within(groupOne).getByRole("button", { name: "a" }));
  unmount();
  await act(async () => release(thinkingConfig));
  expect(saveModel).not.toHaveBeenCalled();
  expect(onSavingChange).toHaveBeenLastCalledWith(false);
});

it("displays the model's balanced default thinking when unset and normalizes to target defaultValue on model switch", async () => {
  const user = userEvent.setup();
  const deepseekConfig = {
    mode: "real",
    routes: {
      chat: {
        model: "a",
        providerProfileId: "One",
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
    },
  };
  const anthropicConfig = {
    mode: "real",
    routes: {
      chat: {
        model: "b",
        providerProfileId: "Two",
        thinkingCapability: {
          status: "supported",
          protocol: "anthropic_adaptive",
          values: ["off", "low", "medium", "high", "xhigh", "max"],
          defaultValue: "medium",
          canDisable: true,
          output: "reasoning_content",
          source: "test",
        },
      },
    },
  };
  const api = {
    getAiConfiguration: vi.fn().mockImplementation(async (sel?: { connectionId: string; modelId: string }) =>
      sel?.connectionId === "Two" ? anthropicConfig : deepseekConfig,
    ),
    getModelCatalog: vi.fn().mockResolvedValue(catalog),
  };
  const onChange = vi.fn().mockResolvedValue(undefined);
  render(
    <ServicesProvider services={{ api } as unknown as AppServices}>
      <MemoryRouter>
        <ModelStatusIndicator
          variant="composer"
          selection={{ connectionId: "One", modelId: "a" }}
          onChange={onChange}
          onThinkingChange={vi.fn()}
        />
      </MemoryRouter>
    </ServicesProvider>,
  );

  const chip = await screen.findByRole("button", { name: "思考强度，低" });
  expect(chip).toHaveClass("is-toggled");

  await user.click(screen.getByRole("button", { name: /选择模型，a/ }));
  const groupTwo = await screen.findByRole("region", { name: "Two" });
  await user.click(within(groupTwo).getByRole("button", { name: "b" }));
  expect(onChange).toHaveBeenCalledWith({ connectionId: "Two", modelId: "b" }, "medium");
});
