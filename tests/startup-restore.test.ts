// startup-restore.test.ts — #47 启动恢复模型网关
// 覆盖：重启后从持久化状态重建网关（首条消息直接可用）、不覆写已保存同意记录、
// 无效配置暴露具体原因（停用/缺 Key/解析失败）。
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ProviderProfile } from "@clew/capture-contracts";
import { CaptureService, SqliteStore } from "@clew/api";

const NOW = "2026-08-08T00:00:00.000Z";

function makeProfile(overrides: Partial<ProviderProfile> = {}): ProviderProfile {
  return {
    id: "profile-restore",
    providerId: "openai",
    displayName: "启动恢复测试",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4.1-mini",
    credentialConfigured: true,
    enabled: true,
    configurationVersion: 1,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

async function makeStore(dbPath: string) {
  const store = new SqliteStore(dbPath);
  await store.init();
  return store;
}

test("#47 启动恢复：已保存配置+凭证+同意记录齐备即建立可用网关，重启后首条消息直接可用", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-startup-restore-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const dbPath = join(root, "clew.sqlite");

  // 第一阶段：模拟用户此前在 WebUI 保存并启用模型配置（持久化状态）。
  let store = await makeStore(dbPath);
  await store.saveProviderProfile(makeProfile());
  await store.saveProviderCredential("profile-restore", "sk-restore");
  await store.setModelPurposeRoute("chat", "profile-restore", "gpt-4.1-mini");
  await store.saveSetting("ai_consent", "true");
  store.close();

  // 第二阶段：重启（新 SqliteStore + 新 CaptureService，不传网关、不传环境变量通道）。
  // 对应 server.ts 启动路径：restoreModelGateway() 以持久化状态重建网关。
  store = await makeStore(dbPath);
  const service = new CaptureService(store, join(root, "artifacts"), undefined, {
    autoRunRecentOrganization: false,
  });
  await service.restoreModelGateway();

  const config = service.getAiConfiguration();
  assert.equal(config.mode, "real", "重启后应为真实模型模式");
  assert.equal(config.provider, "openai");
  assert.equal(config.model, "gpt-4.1-mini");
  assert.equal(config.providerProfileId, "profile-restore");
  assert.equal(config.modelError, undefined, "网关可用时不应携带错误原因");

  // 首条消息直接可用：网关按用途解析可用（辅助用途无分配时跟随默认对话网关）。
  const purpose = await service.gatewayForPurpose("auxiliary");
  assert.ok(purpose, "按任务用途应能解析出网关");
  assert.equal(purpose!.modelName, "gpt-4.1-mini");

  // 同意记录未被覆写。
  assert.equal(store.getSetting("ai_consent"), "true", "重启不得覆写已保存的同意记录");

  store.close();
});

test("#47 启动恢复不覆写同意记录：无环境变量通道时保持已保存值", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-startup-consent-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const dbPath = join(root, "clew.sqlite");

  let store = await makeStore(dbPath);
  await store.saveProviderProfile(makeProfile());
  await store.saveProviderCredential("profile-restore", "sk-consent");
  await store.saveSetting("ai_consent", "true");
  store.close();

  // 重启：即使进程环境未传 CLEW_AI_CONSENT，也保持持久化的同意值。
  store = await makeStore(dbPath);
  const service = new CaptureService(store, join(root, "artifacts"), undefined, {
    autoRunRecentOrganization: false,
  });
  await service.restoreModelGateway();
  assert.equal(service.getAiConfiguration().consent, true, "同意记录保持已保存值");
  store.close();
});

test("#47 无效配置区分具体原因：配置缺失 / 停用 / 缺 Key", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "clew-startup-invalid-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const dbPath = join(root, "clew.sqlite");

  // 场景一：从未配置过模型 → 一律"未配置"，但错误信息说明去向。
  let store = await makeStore(dbPath);
  let service = new CaptureService(store, join(root, "artifacts"), undefined, { autoRunRecentOrganization: false });
  await service.restoreModelGateway();
  let config = service.getAiConfiguration();
  assert.equal(config.mode, "unconfigured");
  assert.ok(config.modelError, "无配置时应给出可行动的提示");
  assert.match(config.modelError!, /供应商/);
  store.close();

  // 场景二：配置已停用 → 明确"已停用"。
  store = await makeStore(dbPath);
  await store.saveProviderProfile(makeProfile({ enabled: false }));
  await store.saveProviderCredential("profile-restore", "sk-disabled");
  service = new CaptureService(store, join(root, "artifacts"), undefined, { autoRunRecentOrganization: false });
  await service.restoreModelGateway();
  config = service.getAiConfiguration();
  assert.ok(config.modelError, "停用配置应暴露原因");
  assert.match(config.modelError!, /停用/);
  store.close();

  // 场景三：配置缺 API Key → 明确"缺少凭证"。
  store = await makeStore(dbPath);
  await store.saveProviderProfile(makeProfile({ credentialConfigured: false }));
  service = new CaptureService(store, join(root, "artifacts"), undefined, { autoRunRecentOrganization: false });
  await service.restoreModelGateway();
  config = service.getAiConfiguration();
  assert.ok(config.modelError, "缺 Key 配置应暴露原因");
  assert.match(config.modelError!, /API Key/);
  const connection = await service.testAiConnection();
  assert.equal(connection.ok, false, "网关不可用应暴露，不静默成功");
  assert.ok(connection.error, "连接测试应返回具体错误");
  store.close();
});

test("WorkflowScheduler.stop waits for in-flight trash cleanup before returning and clears future sweeps", async () => {
  const { WorkflowScheduler } = await import("@clew/api");
  let cleanupCalls = 0;
  let releaseCleanup!: () => void;
  let startedResolve!: () => void;
  const started = new Promise<void>((resolve) => {
    startedResolve = resolve;
  });
  let inFlightFinished = false;
  const fakeService = {
    async cleanupTrash(retentionDays?: number) {
      cleanupCalls += 1;
      assert.equal(retentionDays, 7);
      startedResolve();
      await new Promise<void>((resolve) => {
        releaseCleanup = () => {
          inFlightFinished = true;
          resolve();
        };
      });
      return { purgedSessions: 0, deletedObjects: 0 };
    },
  } as unknown as CaptureService;

  const scheduler = new WorkflowScheduler(fakeService, {
    trashCleanupIntervalMs: 15,
    trashRetentionDays: 7,
  });
  scheduler.start();
  await started;

  let stopResolved = false;
  const stopPromise = scheduler.stop().then(() => {
    stopResolved = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(stopResolved, false, "stop() must wait for active trash cleanup to settle");
  assert.equal(cleanupCalls, 1, "activeCleanup lock prevents overlapping interval runs");

  releaseCleanup();
  await stopPromise;
  assert.equal(stopResolved, true);
  assert.equal(inFlightFinished, true);

  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(cleanupCalls, 1, "stopped scheduler must not fire additional sweeps");
});
