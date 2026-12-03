import { MemoryRouter } from "react-router-dom";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EXTERNAL_SEARCH_SERVICES,
  WEB_SEARCH_PROVIDER_LABELS,
  type ModelCatalogView,
  type ProviderDefinition,
  type ProviderProfile,
} from "@clew/capture-contracts";
import type { ApiClient } from "../../api/client";
import { ServicesProvider, type AppServices } from "../../app/services";
import { setWebsiteModeForTests } from "../auth/website-session";
import { AiModelSettingsPage } from "./AiModelSettingsPage";

const catalog: ProviderDefinition[] = [
  {
    id: "openai",
    label: "OpenAI",
    apiMode: "openai_chat_completions",
    authMode: "bearer",
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4.1-mini",
    models: ["gpt-4.1-mini", "gpt-4.1", "gpt-image-1"],
    capabilities: { structuredJson: true, reasoningOutput: "none", thinkingMode: "none", modelDiscovery: true, webGrounding: "unsupported" },
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    apiMode: "openai_chat_completions",
    authMode: "bearer",
    defaultBaseUrl: "https://api.deepseek.com",
    defaultModel: "deepseek-flash",
    models: ["deepseek-flash", "deepseek-v4-pro"],
    capabilities: { structuredJson: true, reasoningOutput: "openai_reasoning_content", thinkingMode: "openai_compatible", modelDiscovery: true, webGrounding: "unsupported" },
  },
  {
    id: "custom",
    label: "自定义兼容端点",
    apiMode: "openai_chat_completions",
    authMode: "bearer",
    defaultBaseUrl: "",
    defaultModel: "",
    models: [],
    capabilities: { structuredJson: false, reasoningOutput: "none", thinkingMode: "none", modelDiscovery: false, webGrounding: "unsupported" },
  },
];

function makeProfile(overrides: Partial<ProviderProfile> = {}): ProviderProfile {
  const now = "2026-11-28T00:00:00.000Z";
  return {
    id: "profile-openai",
    providerId: "openai",
    displayName: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4.1-mini",
    enabledModels: ["gpt-4.1-mini"],
    credentialConfigured: true,
    enabled: true,
    configurationVersion: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeCatalog(profiles: ProviderProfile[]): ModelCatalogView {
  return {
    connections: profiles.map((p) => ({
      connectionId: p.id,
      displayName: p.displayName,
      providerId: p.providerId,
      enabled: p.enabled,
      credentialConfigured: p.credentialConfigured,
      discovery: "provider",
      models:
        p.providerId === "openai"
          ? [
              { modelId: "gpt-4.1-mini", source: "provider", enabled: p.enabledModels?.includes("gpt-4.1-mini") ?? true, capabilities: { vision: true, imageGeneration: false } },
              { modelId: "gpt-4.1", source: "provider", enabled: p.enabledModels?.includes("gpt-4.1") ?? false, capabilities: { vision: true, imageGeneration: false } },
              { modelId: "gpt-image-1", source: "provider", enabled: p.enabledModels?.includes("gpt-image-1") ?? false, capabilities: { vision: true, imageGeneration: true } },
            ]
          : [{ modelId: p.model, source: "provider", enabled: true, capabilities: { vision: false, imageGeneration: false } }],
    })),
  };
}

function baseApi(overrides: Partial<ApiClient> = {}): Partial<ApiClient> {
  return {
    getProviderCatalog: vi.fn<ApiClient["getProviderCatalog"]>().mockResolvedValue(catalog),
    listProviderProfiles: vi.fn<ApiClient["listProviderProfiles"]>().mockResolvedValue([]),
    getModelCatalog: vi.fn<ApiClient["getModelCatalog"]>().mockResolvedValue({ connections: [] }),
    getModelRouting: vi.fn<ApiClient["getModelRouting"]>().mockResolvedValue({ routes: [], translationThinking: "off" }),
    getAiConfiguration: vi.fn<ApiClient["getAiConfiguration"]>().mockResolvedValue({
      consent: true,
      configured: true,
      mode: "real",
      provider: "openai",
      model: "gpt-4.1-mini",
      providerProfileId: "profile-openai",
      routes: {
        chat: { provider: "openai", model: "gpt-4.1-mini", providerProfileId: "profile-openai", thinkingSupported: false },
        auxiliary: { provider: "openai", model: "gpt-4.1-mini", providerProfileId: "profile-openai", thinkingSupported: false },
      },
    }),
    getChatGptPlanConnection: vi.fn<ApiClient["getChatGptPlanConnection"]>().mockResolvedValue({ status: "disconnected", configured: false }),
    ...overrides,
  };
}

function renderSettings(api: Partial<ApiClient>) {
  const services = { api: api as ApiClient } as unknown as AppServices;
  return render(
    <ServicesProvider services={services}>
      <MemoryRouter>
        <AiModelSettingsPage />
      </MemoryRouter>
    </ServicesProvider>,
  );
}

describe("ModelsSettingsPanel & ProvidersSettingsPanel (S4 v2)", () => {
  it("按供应商分组展示模型列表、视觉小眼睛和生图相册图标，支持按模型开关启用与三槽位分配", async () => {
    const user = userEvent.setup();
    const profile = makeProfile();
    const setProviderProfileEnabledModels = vi.fn<ApiClient["setProviderProfileEnabledModels"]>().mockResolvedValue({
      ...profile,
      enabledModels: ["gpt-4.1-mini", "gpt-4.1"],
    });
    const setModelRouting = vi.fn<ApiClient["setModelRouting"]>().mockResolvedValue({
      routes: [{ purpose: "auxiliary", profileId: profile.id, modelId: "gpt-4.1-mini" }],
      translationThinking: "off",
    });

    renderSettings(
      baseApi({
        listProviderProfiles: vi.fn().mockResolvedValue([profile]),
        getModelCatalog: vi.fn().mockResolvedValue(makeCatalog([profile])),
        setProviderProfileEnabledModels,
        setModelRouting,
      }),
    );

    expect(await screen.findByRole("heading", { name: "对话与辅助模型" })).toBeInTheDocument();
    expect(screen.getByText("gpt-4.1-mini")).toBeInTheDocument();
    expect(screen.getByText("gpt-image-1")).toBeInTheDocument();
    // 视觉小眼睛 & 生图相册图标存在
    expect(screen.getAllByLabelText("支持视觉理解").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByLabelText("支持图片生成")).toBeInTheDocument();
    // 不存在已废弃的「设为当前」「重新检测」「⋯」按钮
    expect(screen.queryByRole("button", { name: "设为当前" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "重新检测" })).not.toBeInTheDocument();

    // 开启 gpt-4.1 开关
    await user.click(screen.getByRole("switch", { name: "启用模型 gpt-4.1" }));
    await waitFor(() =>
      expect(setProviderProfileEnabledModels).toHaveBeenCalledWith(profile.id, ["gpt-4.1-mini", "gpt-4.1"]),
    );

    // 设置通用辅助模型
    const auxCombo = screen.getByRole("combobox", { name: "通用辅助模型" });
    await user.click(auxCombo);
    await user.click(within(screen.getByRole("listbox")).getByRole("option", { name: /gpt-4\.1-mini/ }));
    await waitFor(() => expect(setModelRouting).toHaveBeenCalledWith("auxiliary", profile.id, "gpt-4.1-mini"));
  });

  it("供应商与密钥页支持行内粘贴保存 API Key，且删除按钮直接展示在最外层经 ConfirmDialog 确认", async () => {
    const user = userEvent.setup();
    const existing = makeProfile();
    const saveProviderProfile = vi.fn<ApiClient["saveProviderProfile"]>().mockResolvedValue(
      makeProfile({ id: "profile-ds", providerId: "deepseek", displayName: "DeepSeek", model: "deepseek-flash" }),
    );
    const deleteProviderProfile = vi.fn<ApiClient["deleteProviderProfile"]>().mockResolvedValue(undefined);

    renderSettings(
      baseApi({
        listProviderProfiles: vi.fn().mockResolvedValue([existing]),
        getModelCatalog: vi.fn().mockResolvedValue(makeCatalog([existing])),
        saveProviderProfile,
        deleteProviderProfile,
      }),
    );

    await user.click(await screen.findByRole("button", { name: "供应商与密钥" }));
    expect(await screen.findByRole("heading", { name: "供应商密钥" })).toBeInTheDocument();

    // 在 DeepSeek 行内粘贴 API Key 并保存
    const dsInput = screen.getByLabelText("DeepSeek API Key");
    await user.type(dsInput, "sk-deepseek-key");
    const dsRow = dsInput.closest(".provider-key-row") as HTMLElement;
    await user.click(within(dsRow).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(saveProviderProfile).toHaveBeenCalledTimes(1));
    expect(saveProviderProfile.mock.calls[0]![0]).toMatchObject({
      providerId: "deepseek",
      apiKey: "sk-deepseek-key",
    });
    expect(saveProviderProfile.mock.calls[0]![0]).not.toHaveProperty("activate");

    // 最外层直接点击删除 OpenAI -> 弹出 ConfirmDialog -> 确认删除
    await user.click(screen.getByRole("button", { name: "删除 OpenAI" }));
    const dialog = screen.getByRole("alertdialog", { name: "删除供应商「OpenAI」？" });
    await user.click(within(dialog).getByRole("button", { name: "确认删除" }));
    await waitFor(() => expect(deleteProviderProfile).toHaveBeenCalledWith("profile-openai"));
  });

  it.each(EXTERNAL_SEARCH_SERVICES)("%s 联网搜索凭证可保存、测试和清除，且不回显 Key", async (service) => {
    const user = userEvent.setup();
    const label = WEB_SEARCH_PROVIDER_LABELS[service];
    const getWebSearchConfiguration = vi.fn<ApiClient["getWebSearchConfiguration"]>().mockResolvedValue({
      selection: "auto",
      deepseekAvailable: true,
      services: EXTERNAL_SEARCH_SERVICES.map((id) => ({ service: id, configured: id === service })),
      nativeSearch: { available: false, label: "当前模型原生搜索" },
    });
    const saveExternalServiceCredential = vi.fn<ApiClient["saveExternalServiceCredential"]>()
      .mockResolvedValueOnce({ service, configured: true })
      .mockResolvedValueOnce({ service, configured: false });
    const testExternalServiceConnection = vi.fn<ApiClient["testExternalServiceConnection"]>()
      .mockResolvedValue({ ok: true, service, durationMs: 1200 });

    renderSettings(baseApi({ getWebSearchConfiguration, saveExternalServiceCredential, testExternalServiceConnection }));
    await user.click(await screen.findByRole("button", { name: "联网搜索" }));

    const section = await screen.findByRole("region", { name: `${label} 联网凭证` });
    const input = within(section).getByLabelText(`${label} API Key`);
    expect(input).toHaveValue("");
    expect(input).toHaveAttribute("type", "password");
    await user.type(input, "new-secret");
    await user.click(within(section).getByRole("button", { name: "保存 Key" }));
    await waitFor(() => expect(saveExternalServiceCredential).toHaveBeenCalledWith(service, "new-secret"));
    expect(await within(section).findByText(`${label} Key 已保存`)).toBeInTheDocument();
    await user.click(within(section).getByRole("button", { name: "测试连接" }));
    expect(await within(section).findByText(`${label} 连接成功：1.2s`)).toBeInTheDocument();
    await user.click(within(section).getByRole("button", { name: "清除 Key" }));
    await waitFor(() => expect(saveExternalServiceCredential).toHaveBeenLastCalledWith(service, ""));
  });

  it("添加自定义供应商时若初始模型留空会触发模型拉取，绝不填充或提交伪占位 custom-model", async () => {
    const user = userEvent.setup();
    const saveProviderProfile = vi.fn<ApiClient["saveProviderProfile"]>().mockResolvedValue(
      makeProfile({ id: "profile-custom", providerId: "custom", displayName: "公司网关", model: "qwen-max" }),
    );
    const discoverProviderModels = vi.fn<ApiClient["discoverProviderModels"]>()
      .mockResolvedValueOnce({ ok: true, models: [] })
      .mockResolvedValueOnce({ ok: true, models: ["qwen-max", "qwen-plus"] });

    renderSettings(baseApi({ saveProviderProfile, discoverProviderModels }));
    await user.click(await screen.findByRole("button", { name: "供应商与密钥" }));
    await user.click(screen.getByRole("button", { name: "添加自定义供应商" }));

    await user.type(screen.getByLabelText("显示名称"), "公司网关");
    await user.type(screen.getByLabelText("服务地址（Base URL）"), "https://gateway.example.com/v1");
    await user.type(screen.getByLabelText("API Key"), "sk-custom");

    // 首次拉取返回空列表时必须报错拦截，绝不传 custom-model
    await user.click(screen.getByRole("button", { name: "保存自定义供应商" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("可用模型列表");
    expect(saveProviderProfile).not.toHaveBeenCalled();

    // 二次拉取返回真实模型后自动采用首个发现模型提交
    await user.click(screen.getByRole("button", { name: "保存自定义供应商" }));
    await waitFor(() => expect(saveProviderProfile).toHaveBeenCalledTimes(1));
    expect(saveProviderProfile.mock.calls[0]![0]).toMatchObject({
      providerId: "custom",
      displayName: "公司网关",
      model: "qwen-max",
      enabledModels: ["qwen-max", "qwen-plus"],
    });
    expect(JSON.stringify(saveProviderProfile.mock.calls[0]![0])).not.toContain("custom-model");
  });

  it("网站模式下联网搜索凭证说明不出现保存在本机服务等误导文案", async () => {
    setWebsiteModeForTests(true, "user-1");
    try {
      const user = userEvent.setup();
      renderSettings(
        baseApi({
          getWebSearchConfiguration: vi.fn<ApiClient["getWebSearchConfiguration"]>().mockResolvedValue({
            selection: "auto",
            deepseekAvailable: true,
            services: EXTERNAL_SEARCH_SERVICES.map((id) => ({ service: id, configured: false })),
            nativeSearch: { available: false, label: "当前模型原生搜索" },
          }),
        }),
      );
      await user.click(await screen.findByRole("button", { name: "联网搜索" }));
      const desc = await screen.findByText(/仅加密保存在你的账号配置中/);
      expect(desc).toBeInTheDocument();
      expect(desc.textContent).not.toContain("本机");
    } finally {
      setWebsiteModeForTests(false);
    }
  });
});
