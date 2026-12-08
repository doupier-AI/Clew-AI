import { expect, test, type Page } from "@playwright/test";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { createWebsiteServer } from "../../api/dist/website/server.js";

async function ready(page: Page) {
  await expect(page.getByRole("link", { name: /新对话/ })).toBeVisible();
  const currentUrl = new URL(page.url());
  const pathname = currentUrl.pathname;
  if (!pathname.startsWith("/settings")) {
    const state = await (await page.request.get(`${currentUrl.origin}/v1/settings/personalization`)).json().catch(() => ({ onboardingCompleted: true }));
    if (!state.onboardingCompleted) {
      const skip = page.getByRole("button", { name: "跳过", exact: true });
      await expect(skip).toBeVisible();
      await skip.click();
      await expect(skip).toBeHidden();
    }
  }
  const muted = await page.request.put(`${currentUrl.origin}/v1/settings/feature-guides`, {
    headers: { Origin: currentUrl.origin },
    data: { dismissedAll: true },
  });
  expect(muted.ok()).toBe(true);
}

async function emailAccess(page: Page, email: string, mode: "bind" | "login") {
  await page.goto("/settings/account");
  await ready(page);
  await page.getByRole("radio", { name: mode === "bind" ? "绑定邮箱保存当前记录" : "登录已有账号", exact: true }).click();
  await page.getByLabel("邮箱", { exact: true }).fill(email);
  await page.getByRole("button", { name: "发送验证码", exact: true }).click();
  await expect(page.getByLabel("邮箱验证码")).toBeVisible();
  const otp = await readFile(join(process.env.CLEW_WEBSITE_E2E_ROOT!, email + ".otp"), "utf8");
  await page.getByLabel("邮箱验证码").fill(otp);
  await page.getByRole("button", { name: mode === "bind" ? "绑定邮箱并保存记录" : "登录并切换记录", exact: true }).click();
  await expect(page.getByText(`已登录邮箱：${email}`, { exact: true })).toBeVisible();
}

async function savePersonalDeepSeekKey(page: Page, apiKey: string) {
  const row = page.getByRole("listitem").filter({ has: page.getByLabel("DeepSeek API Key", { exact: true }) });
  const input = row.getByLabel("DeepSeek API Key", { exact: true });
  await input.fill(apiKey);
  await row.getByRole("button", { name: "保存", exact: true }).click();
  await expect(row.getByText("已保存并拉取模型")).toBeVisible();
  await expect(input).toHaveValue("");
}

test("chat and translation use independent connections while images and adjacent selections retain their document positions", async ({ page, browser, baseURL }) => {
  await page.goto("/settings/models"); await ready(page);
  await page.getByRole("combobox", { name: "文档翻译模型" }).click();
  await page.getByRole("option", { name: /deepseek-flash/ }).first().click();
  await expect.poll(async () => (await (await page.request.get("/v1/model-routing")).json()).routes.find((route: any) => route.purpose === "translation")?.modelId).toBe("deepseek-flash");
  const translationRouting = await (await page.request.get("/v1/model-routing")).json();
  const translationRoute = translationRouting.routes.find((route: any) => route.purpose === "translation");
  expect(translationRouting.translationThinking).toBe("off");
  const saved = await page.request.post("/v1/provider-profiles", { headers: { Origin: baseURL! }, data: { providerId: "openai", displayName: "Browser personal", model: "gpt-4.1-mini", apiKey: "synthetic-browser-key" } });
  expect(saved.ok()).toBe(true);
  await page.reload();
  await page.getByRole("combobox", { name: "默认对话模型" }).click();
  await page.getByRole("option", { name: /gpt-4\.1-mini/ }).first().click();
  await expect.poll(async () => (await (await page.request.get("/v1/model-routing")).json()).routes.find((route: any) => route.purpose === "chat")?.modelId).toBe("gpt-4.1-mini");
  await page.goto("/research/new");
  await ready(page);
  await expect(page.getByRole("button", { name: /选择模型，gpt-4\.1-mini · Browser personal/ })).toBeVisible();
  const routing = await (await page.request.get("/v1/model-routing")).json();
  expect(routing.routes.find((route: any) => route.purpose === "translation")).toEqual(translationRoute);
  await page.goto("/documents/new");
  await page.getByLabel("文档", { exact: true }).setInputFiles({ name: "structure.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-controlled-browser-fixture") });
  await page.locator("label", { hasText: "翻译为中文" }).click(); await page.getByRole("button", { name: "导入", exact: true }).click();
  await page.waitForURL(/\/nodes\/[^/]+\/documents\/[^/]+$/);
  const id = new URL(page.url()).pathname.split("/").at(-1)!;
  await expect.poll(async () => (await (await page.request.get(`/v1/document-sessions/${id}`)).json()).translationTask?.status).toBe("completed");
  await page.reload();
  const view = await (await page.request.get(`/v1/document-sessions/${id}`)).json();
  expect(view.translationTask.model.providerProfileId).toBe(routing.routes.find((route: any) => route.purpose === "translation").profileId);
  const article = page.locator("article[data-content-kind='snapshot']");
  await expect(article.getByRole("img")).toHaveCount(2);
  const order = await article.locator("[data-block-id]").evaluateAll(blocks => blocks.map(block => ({ text: block.textContent, images: block.querySelectorAll("img").length })));
  expect(order.findIndex(block => block.images === 1)).toBeGreaterThan(order.findIndex(block => block.text?.includes("Introduction")));
  expect(order.findIndex(block => block.text?.includes("Figure 1"))).toBeLessThan(order.findIndex(block => block.text?.includes("Conclusion")));
  const image = article.getByRole("img").first();
  await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.complete && element.naturalWidth > 0)).toBe(true);
  const other = await browser.newContext();
  try { const outsider = await other.newPage(); await outsider.goto(baseURL!); await ready(outsider); expect((await outsider.request.get(new URL((await image.getAttribute("src"))!, baseURL!).href)).status()).toBe(404); }
  finally { await other.close(); }
  const textBlock = article.locator("[data-block-text]").filter({ hasText: "after" }).first();
  await textBlock.evaluate(element => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const text = walker.currentNode as Text, offset = text.data.indexOf("after"); if (offset < 0) continue;
      const range = document.createRange(); range.setStart(text, offset); range.setEnd(text, offset + 5);
      const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
      document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true })); return;
    }
    throw new Error("Adjacent image text missing");
  });
  const citing = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith(`/v1/research-sessions/${view.document.sessionId}/selections`));
  await page.getByRole("button", { name: "引用", exact: true }).click();
  const citation = await citing;
  expect(citation.status()).toBe(201);
  const block = view.currentContent.blocks.find((item: any) => item.text.includes("after"));
  expect((await citation.json()).selection.anchor.exact).toBe("after");
  const listed = await (await page.request.get(`/v1/research-sessions/${view.document.sessionId}/selections`)).json();
  const selection = listed.find((item: any) => item.anchor.exact === "after");
  expect(selection.anchor.blockId).toBe(block.id); expect(selection.anchor.startOffset).toBe(block.text.indexOf("after"));

  // Mobile (<=899px) document reading workspace must stay viewport-locked (100dvh) so internal reading scroll & sticky tabs remain intact.
  await page.setViewportSize({ width: 390, height: 844 });
  const mobileMetrics = await page.evaluate(() => {
    const appBody = document.querySelector(".app-body")?.getBoundingClientRect();
    const docScroll = document.querySelector(".doc-reading-scroll") as HTMLElement | null;
    const scrollRect = docScroll?.getBoundingClientRect();
    const overflowY = docScroll ? getComputedStyle(docScroll).overflowY : "";
    return {
      bodyHeight: appBody?.height ?? 0,
      scrollBottom: scrollRect?.bottom ?? 0,
      overflowY,
      hasHorizontalOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    };
  });
  expect(mobileMetrics.bodyHeight).toBeLessThanOrEqual(846);
  expect(mobileMetrics.scrollBottom).toBeLessThanOrEqual(846);
  expect(["auto", "scroll"]).toContain(mobileMetrics.overflowY);
  expect(mobileMetrics.hasHorizontalOverflow).toBe(false);
});

test("open directly, bind existing guest records, recover on another device and isolate logout across tabs", async ({ page, browser }, info) => {
  const oldTab = await page.context().newPage();
  let starts = 0;
  page.context().on("request", request => { if (request.url().endsWith("/v1/auth/sign-in/anonymous")) starts++; });
  await Promise.all([page.goto("/research/new"), oldTab.goto("/research/new")]);
  await ready(page); await ready(oldTab);
  expect(starts).toBe(1);
  await expect(page.getByLabel("邮箱", { exact: true })).toHaveCount(0);
  const visitor = await (await page.request.get("/v1/me")).json();
  expect(visitor.guest).toBe(true);
  await page.getByLabel("输入消息").fill("Alice 专属对话");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await page.waitForURL(/\/nodes\/[^/]+$/);
  const chat = page.url();
  await expect(page.locator(".direct-message__body").getByText("这是账号隔离测试的回答。", { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.locator(".direct-message__body").getByText("Alice 专属对话", { exact: true })).toBeVisible();
  expect((await (await page.request.get("/v1/me")).json()).id).toBe(visitor.id);
  await oldTab.goto(chat);
  await expect(oldTab.locator(".direct-message__body").getByText("Alice 专属对话", { exact: true })).toBeVisible();
  await oldTab.getByLabel("输入消息").fill("Alice 未发送的私有草稿");
  await page.goto("/settings/quota");
  await expect(page.getByText("一次性赠送", { exact: true })).toBeVisible();
  await expect(page.getByText("¥1", { exact: true }).first()).toBeVisible();
  await page.goto("/settings/providers");
  await savePersonalDeepSeekKey(page, "synthetic-personal-key");
  await emailAccess(page, "alice@example.com", "bind");
  const bound = await (await page.request.get("/v1/me")).json();
  expect(bound.id).toBe(visitor.id); expect(bound.guest).toBe(false);
  await expect(oldTab.getByLabel("输入消息")).toHaveValue("Alice 未发送的私有草稿");
  await page.screenshot({ path: info.outputPath("website-optional-account.png"), fullPage: true });

  const secondDevice = await browser.newContext();
  try {
    const other = await secondDevice.newPage();
    await other.goto("/research/new"); await ready(other);
    expect((await (await other.request.get("/v1/me")).json()).id).not.toBe(visitor.id);
    expect(await (await other.request.get("/v1/research-sessions")).json()).toEqual([]);
    await emailAccess(other, "alice@example.com", "login");
    expect((await (await other.request.get("/v1/me")).json()).id).toBe(visitor.id);
    expect((await (await other.request.get("/v1/account/provider")).json()).configured).toBe(true);
    await other.goto(chat);
    await expect(other.locator(".direct-message__body").getByText("Alice 专属对话", { exact: true })).toBeVisible();
  } finally { await secondDevice.close(); }

  await page.getByRole("button", { name: "退出登录，返回访客体验", exact: true }).click();
  await expect(page.getByText(/正在以访客身份体验/)).toBeVisible();
  await expect(oldTab.locator("body")).not.toContainText("Alice 专属对话");
  await oldTab.goto("/research/new"); await ready(oldTab);
  await expect(oldTab.getByLabel("输入消息")).toHaveValue("");
  expect(await (await page.request.get("/v1/research-sessions")).json()).toEqual([]);
  const fresh = await (await page.request.get("/v1/me")).json();
  expect(fresh.id).not.toBe(visitor.id);
  expect((await (await oldTab.request.get("/v1/me")).json()).id).toBe(fresh.id);
  await oldTab.close();
});

test("an exhausted guest trial can continue the same chat with an explicitly selected personal key", async ({ page }) => {
  await page.goto("/research/new"); await ready(page);
  await page.getByLabel("输入消息").fill("耗尽免费额度");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await page.waitForURL(/\/nodes\/[^/]+$/);
  const chat = page.url();
  await expect(page.locator(".direct-message__body").getByText("这是账号隔离测试的回答。", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "配置个人 API Key 继续使用" })).toBeVisible();
  const before = await (await page.request.get("/v1/account/usage")).json();
  expect(before.availableCny).toBe(0);
  await page.getByRole("link", { name: "配置个人 API Key 继续使用" }).click();
  await savePersonalDeepSeekKey(page, "synthetic-quota-personal-key");
  await page.goto(chat);
  await page.getByRole("button", { name: /选择模型/ }).click();
  await page.getByRole("dialog", { name: "选择模型" }).locator("section[aria-label='DeepSeek']").getByRole("button", { name: "deepseek-flash", exact: true }).click();
  await page.getByLabel("输入消息").fill("使用我的 Key 继续");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.locator(".direct-message__body").getByText("这是账号隔离测试的回答。", { exact: true })).toHaveCount(2);
  const after = await (await page.request.get("/v1/account/usage")).json();
  expect(after.spentCny).toBe(before.spentCny);
  expect(page.url()).toBe(chat);
});

test("visiting another instance on the same host preserves an existing login and migrates its legacy cookie", async ({ page, baseURL }) => {
  const root = await mkdtemp(join(resolve("e2e/.runtime"), "website-cookie-isolation-"));
  const reservation = createServer();
  await new Promise<void>(resolve => reservation.listen(0, "127.0.0.1", resolve));
  const port = (reservation.address() as { port: number }).port;
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const otherOrigin = `http://127.0.0.1:${port}`;
  const other = await createWebsiteServer({ origin: otherOrigin, dataRoot: root, port, host: "127.0.0.1",
    secret: "synthetic-browser-test-secret-".repeat(3), production: false, adminEmails: [], webRoot: resolve("dist"),
  }, { autoRunTasks: false });
  try {
    await new Promise<void>(resolve => other.server.listen(port, "127.0.0.1", resolve));
    await page.goto("/research/new"); await ready(page);
    const original = await (await page.request.get(`${baseURL}/v1/me`)).json();
    const created = await page.request.post(`${baseURL}/v1/research-sessions`, {
      headers: { Origin: baseURL!, "Idempotency-Key": randomUUID() }, data: { title: "主实例保留的会话" },
    });
    expect(created.status()).toBe(201);
    const savedSession = await created.json();
    const scoped = (await page.context().cookies(baseURL!)).find(cookie => cookie.name.startsWith("clew-") && cookie.name.endsWith(".session_token"))!;
    expect(scoped).toBeTruthy();
    // Model an existing user's pre-upgrade credential in the actual browser jar.
    await page.context().addCookies([{ ...scoped, name: "better-auth.session_token" }]);
    await page.context().clearCookies({ name: scoped.name });
    await page.goto(`${otherOrigin}/research/new`); await ready(page);
    const second = await (await page.request.get(`${otherOrigin}/v1/me`)).json();
    expect(second.id).not.toBe(original.id);
    expect(await (await page.request.get(`${otherOrigin}/v1/research-sessions`)).json()).toEqual([]);
    expect((await page.context().cookies()).find(cookie => cookie.name === "better-auth.session_token")?.value).toBe(scoped.value);
    await page.goto(`${baseURL}/research/new`); await ready(page);
    expect((await (await page.request.get(`${baseURL}/v1/me`)).json()).id).toBe(original.id);
    const savedChat = page.getByRole("complementary", { name: "会话列表" }).getByRole("link", { name: /^主实例保留的会话/ });
    await expect(savedChat).toBeVisible();
    await expect(savedChat).toHaveAttribute("href", `/nodes/${savedSession.id}`);
    expect((await page.context().cookies()).find(cookie => cookie.name === scoped.name)?.value).toBe(scoped.value);
    // Both scoped cookies now coexist; repeatedly switching does not replace either.
    await page.goto(`${otherOrigin}/research/new`); await ready(page);
    expect((await (await page.request.get(`${otherOrigin}/v1/me`)).json()).id).toBe(second.id);
    await page.goto(`${baseURL}/research/new`); await ready(page);
    expect((await (await page.request.get(`${baseURL}/v1/me`)).json()).id).toBe(original.id);
  } finally { await other.close(); await rm(root, { recursive: true, force: true }); }
});

test("4-layer anti-abuse grants trial once via WebCrypto PoW + lazy FingerprintJS v5 and recovers L1 nonce from IndexedDB after clearing cookies & localStorage", async ({ page }) => {
  const root = await mkdtemp(join(resolve("e2e/.runtime"), "website-anti-abuse-"));
  const reservation = createServer();
  await new Promise<void>(resolve => reservation.listen(0, "127.0.0.1", resolve));
  const port = (reservation.address() as { port: number }).port;
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const origin = `http://127.0.0.1:${port}`;
  const server = await createWebsiteServer({
    origin,
    dataRoot: root,
    port,
    host: "127.0.0.1",
    secret: "synthetic-anti-abuse-e2e-secret-".repeat(3),
    production: false,
    adminEmails: [],
    webRoot: resolve("dist"),
  }, { autoRunTasks: false });
  server.billing.configure({
    trialCny: 1,
    totalBudgetCny: 10,
    enabled: true,
    antiAbuse: {
      enabled: true,
      requirePow: true,
      powBaseDifficulty: 6,
      powMaxDifficulty: 10,
      dedupeDeviceNonce: true,
      dedupeFingerprint: true,
      maxGrantsPerIp: 3,
      maxGrantsPerSubnet: 12,
      windowHours: 24,
    },
  });
  try {
    await new Promise<void>(resolve => server.server.listen(port, "127.0.0.1", resolve));
    await page.goto(`${origin}/settings/quota`);
    await ready(page);
    const firstUser = await (await page.request.get(`${origin}/v1/me`)).json();
    const firstUsage = await (await page.request.get(`${origin}/v1/account/usage`)).json();
    expect(firstUsage.grantedCny).toBe(1);

    // Clear session cookies AND localStorage (leaving IndexedDB intact) to verify L1 redundant recovery
    // still creates a fresh ¥0 guest account without reusing the old identity.
    await page.context().clearCookies();
    await page.evaluate(() => { localStorage.clear(); });
    await page.goto(`${origin}/settings/quota`);
    await ready(page);
    const secondUser = await (await page.request.get(`${origin}/v1/me`)).json();
    expect(secondUser.id).not.toBe(firstUser.id);
    const secondUsage = await (await page.request.get(`${origin}/v1/account/usage`)).json();
    expect(secondUsage.grantedCny).toBe(0);
    expect(secondUsage.trialGrant?.decision).toBe("duplicate_device");
    await expect(page.getByText(/当前设备已领取过访客免费额度/).first()).toBeVisible();
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("resume invite link (?invite=...) strips URL immediately, bypasses closed public guest gate & PoW/IP caps, grants full invite quota, and renders cleanly on mobile", async ({ page }) => {
  const root = await mkdtemp(join(resolve("e2e/.runtime"), "website-invite-e2e-"));
  const reservation = createServer();
  await new Promise<void>(resolve => reservation.listen(0, "127.0.0.1", resolve));
  const port = (reservation.address() as { port: number }).port;
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const origin = `http://127.0.0.1:${port}`;
  const secret = "synthetic-invite-e2e-secret-".repeat(3);
  const server = await createWebsiteServer({
    origin,
    dataRoot: root,
    port,
    host: "127.0.0.1",
    secret,
    production: false,
    adminEmails: [],
    webRoot: resolve("dist"),
  }, { autoRunTasks: false });
  server.billing.configure({
    trialCny: 0.2,
    totalBudgetCny: 50,
    enabled: true,
    guestAccessEnabled: false,
    antiAbuse: {
      enabled: true,
      requirePow: true,
      powBaseDifficulty: 8,
      powMaxDifficulty: 12,
      dedupeDeviceNonce: true,
      dedupeFingerprint: true,
      maxGrantsPerIp: 1,
      maxGrantsPerSubnet: 1,
      windowHours: 24,
    },
  });
  const { WebsiteSecrets } = await import("../../../apps/api/dist/website/crypto.js");
  const created = server.billing.createInvite({
    label: "2026 面试官通道",
    grantCny: 3.5,
    maxUses: 5,
    adminUserId: "admin-seed",
    origin,
    secrets: new WebsiteSecrets(secret),
  });
  try {
    await new Promise<void>(resolve => server.server.listen(port, "127.0.0.1", resolve));
    await page.setViewportSize({ width: 390, height: 844 });
    // Visit exact shareUrl (/?invite=...) on mobile so the notice banner is truly unoccluded (not behind settings modal).
    await page.goto(created.shareUrl);
    await expect(page.getByRole("button", { name: "打开会话列表" })).toBeVisible();
    const skipBtn = page.getByRole("button", { name: "跳过", exact: true });
    if (await skipBtn.isVisible().catch(() => false)) {
      await skipBtn.click();
    }
    // Invite code must be stripped from URL bar immediately.
    expect(page.url()).not.toContain("invite=");
    const usage = await (await page.request.get(`${origin}/v1/account/usage`)).json();
    expect(usage.grantedCny).toBe(3.5);
    const noticeBanner = page.locator(".website-usage");
    await expect(noticeBanner).toBeVisible();
    await expect(noticeBanner).toContainText("专属邀请链接已生效：已获赠 ¥3.5 体验额度");
    // Dismiss button works cleanly on mobile without obstruction.
    await page.getByRole("button", { name: "关闭邀请提示" }).click();
    await expect(noticeBanner).toBeHidden();
    const hasHorizontalOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(hasHorizontalOverflow).toBe(false);
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("closed-guest mode allows direct email OTP signup with bonus guidance and displays topbar arrival notice after login", async ({ page }) => {
  const root = await mkdtemp(join(resolve("e2e/.runtime"), "website-direct-email-e2e-"));
  const reservation = createServer();
  await new Promise<void>(resolve => reservation.listen(0, "127.0.0.1", resolve));
  const port = (reservation.address() as { port: number }).port;
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const origin = `http://127.0.0.1:${port}`;
  const otps = new Map<string, string>();
  const server = await createWebsiteServer({
    origin,
    dataRoot: root,
    port,
    host: "127.0.0.1",
    secret: "synthetic-direct-email-e2e-secret-".repeat(3),
    production: false,
    adminEmails: [],
    webRoot: resolve("dist"),
  }, {
    autoRunTasks: false,
    sendOtp: async (email, otp) => { otps.set(email, otp); },
  });
  server.billing.configure({
    trialCny: 0,
    totalBudgetCny: 50,
    enabled: true,
    guestAccessEnabled: false,
    emailBindBonusCny: 2,
  });
  try {
    await new Promise<void>(resolve => server.server.listen(port, "127.0.0.1", resolve));
    await page.goto(`${origin}/research/new`);
    await expect(page.getByText("使用邮箱验证码登录/注册，首次可获赠 ¥2 免费体验额度")).toBeVisible();
    await page.getByLabel("邮箱", { exact: true }).fill("direct-signup@qq.com");
    await page.getByRole("button", { name: "发送验证码", exact: true }).click();
    await expect(page.getByLabel("邮箱验证码")).toBeVisible();
    await expect.poll(() => otps.get("direct-signup@qq.com")).toBeTruthy();
    await page.getByLabel("邮箱验证码").fill(otps.get("direct-signup@qq.com")!);
    await page.getByRole("button", { name: "登录 / 注册", exact: true }).click();
    await ready(page);
    const noticeBanner = page.locator(".website-usage");
    await expect(noticeBanner).toBeVisible();
    await expect(noticeBanner).toContainText("邮箱账号已开通：已获赠 ¥2 首次邮箱体验额度");
    const me = await (await page.request.get(`${origin}/v1/me`)).json();
    expect(me.email).toBe("direct-signup@qq.com");
    expect(me.guest).toBe(false);
    const usage = await (await page.request.get(`${origin}/v1/account/usage`)).json();
    expect(usage.grantedCny).toBe(2);
    await page.getByRole("button", { name: "关闭奖励提示" }).click();
    await expect(noticeBanner).toBeHidden();
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});
