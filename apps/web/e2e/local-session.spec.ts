import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { dismissOnboardingIfNeeded } from "./helpers";

test("new browser profiles open a shared local workspace without a pairing code", async ({ browser, baseURL }) => {
  const first = await browser.newContext();
  const second = await browser.newContext();
  try {
    const firstPage = await first.newPage();
    const failures: string[] = [];
    firstPage.on("pageerror", (error) => failures.push(error.message));
    firstPage.on("console", (message) => { if (message.type() === "error") failures.push(message.text()); });
    await firstPage.goto(`${baseURL}/research/new`);
    await expect(firstPage.getByRole("heading", { name: "今天想弄懂什么？" })).toBeVisible();
    await expect(firstPage.getByLabel("配对码")).toHaveCount(0);
    const firstCookie = (await first.cookies()).find((cookie) => cookie.name === "clew_session")!;
    expect(firstCookie.httpOnly).toBe(true);
    expect(firstCookie.sameSite).toBe("Strict");
    expect(await firstPage.evaluate(() => document.cookie)).not.toContain("clew_session");
    await dismissOnboardingIfNeeded(firstPage);

    const created = await first.request.post(`${baseURL}/v1/research-sessions`, {
      headers: { "Idempotency-Key": randomUUID() }, data: { title: "跨浏览器本机会话" },
    });
    expect(created.status()).toBe(201);
    const session = await created.json() as { id: string };
    const secondPage = await second.newPage();
    secondPage.on("pageerror", (error) => failures.push(error.message));
    secondPage.on("console", (message) => { if (message.type() === "error") failures.push(message.text()); });
    const alternateOrigin = baseURL!.replace("127.0.0.1", "localhost");
    await secondPage.goto(`${alternateOrigin}/nodes/${session.id}`);
    await expect(secondPage.getByLabel("输入消息")).toBeVisible();
    await expect(secondPage.getByLabel("配对码")).toHaveCount(0);
    const secondCookie = (await second.cookies()).find((cookie) => cookie.name === "clew_session")!;
    expect(secondCookie.value).not.toBe(firstCookie.value);
    expect((await second.request.get(`${alternateOrigin}/v1/research-sessions/${session.id}`)).status()).toBe(200);

    await secondPage.getByLabel("输入消息").fill("验证浏览器直接访问并发送消息");
    await secondPage.getByRole("button", { name: "发送", exact: true }).click();
    await expect(secondPage.getByRole("button", { name: "重新生成" })).toBeVisible();
    await firstPage.goto(`${baseURL}/nodes/${session.id}`);
    await expect(firstPage.locator(".direct-message--user").getByText("验证浏览器直接访问并发送消息", { exact: true })).toBeVisible();
    expect((await first.cookies()).find((cookie) => cookie.name === "clew_session")!.value).toBe(firstCookie.value);

    await second.clearCookies();
    await secondPage.reload();
    await expect(secondPage.getByLabel("输入消息")).toBeVisible();
    expect((await second.cookies()).find((cookie) => cookie.name === "clew_session")!.value).not.toBe(secondCookie.value);
    expect(failures).toEqual([]);
  } finally {
    await first.close();
    await second.close();
  }
});
