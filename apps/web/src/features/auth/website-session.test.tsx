import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BrowserRouter, MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PERSONALIZATION } from "@clew/capture-contracts";
import type { ApiClient } from "../../api/client";
import { stripOneShotLocationParams } from "../../app/radial-view-transition";
import { AppRoutes } from "../../app/router";
import { createDefaultServices, ServicesProvider, type AppServices } from "../../app/services";
import { makeProject, makeSession } from "../../test/fakes";
import { getCachedKnowledgeCloud, setCachedKnowledgeCloud } from "../memory/knowledge-cloud-cache";
import { getCachedMapData, setCachedMapProjects } from "../navigation/map-view-cache";
import { SessionListPanel } from "../navigation/SessionListPanel";
import {
  clearLastWebsitePartitionKey,
  clearPendingWebsiteUsageSync,
  clearWebsiteDrafts,
  consumePendingWebsiteUsageSync,
  getCachePartitionKey,
  getLastWebsitePartitionKey,
  observeWebsiteResponse,
  setWebsiteModeForTests,
  setWebsiteOwner,
  WEBSITE_DRAFTS_CLEARED_EVENT,
  WEBSITE_USAGE_EVENT,
  websiteStorageKey,
} from "./website-session";
import { WebsiteUsageNotice } from "../settings/WebsiteAccountPage";
import { useWebsiteAccount, WebsiteSessionBoundary } from "./WebsiteSession";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function ProbeApp() {
  const account = useWebsiteAccount();
  if (!account) return null;
  return (
    <div>
      <p data-testid="active-user">{account.user.id}</p>
      <p data-testid="active-email">{account.user.email ?? "guest"}</p>
      <button type="button" onClick={account.refresh}>refresh-account</button>
      <button type="button" onClick={account.leave}>leave-account</button>
    </div>
  );
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
  clearWebsiteDrafts();
  setWebsiteModeForTests(false);
});

describe("clearWebsiteDrafts & multi-account cache isolation", () => {
  it("clears all website storage keys including notice, doc mode, collapsed state, search mode, and memory caches", async () => {
    const api = {
      listProjects: vi.fn(async () => [] as ReturnType<typeof makeProject>[]),
      listResearchSessions: vi.fn(async () => [] as ReturnType<typeof makeSession>[]),
    };
    const apiOther = { ...api };

    // Populate storage keys across localStorage and sessionStorage
    localStorage.setItem("clew.user:user-a:clew.web.draft.v1", "draft-a");
    localStorage.setItem("clew.web.draft.v1", "legacy-draft");
    localStorage.setItem("clew.web.start-chat", "pending-start");
    localStorage.setItem("clew.web.composer-context:n1", "ctx");
    localStorage.setItem("clew.web.child-request:n1", "req");
    localStorage.setItem("clew.web.turn-request:n1", "turn");
    localStorage.setItem("clew.web.doc-display-mode:doc-1", "bilingual");
    localStorage.setItem("clew:session-collapsed", JSON.stringify({ "p-1": true }));
    localStorage.setItem("clew.webSearchActiveMode", "deep");
    localStorage.setItem("unrelated.keep", "stay");
    sessionStorage.setItem("clew:website-usage-notice-dismissed", "1");
    sessionStorage.setItem("clew.user:user-a:temp", "x");
    sessionStorage.setItem("unrelated.session", "stay-session");

    // Populate memory caches
    setCachedMapProjects(apiOther, [makeProject({ id: "p-cached", name: "User A Map" })]);
    setCachedKnowledgeCloud(apiOther, {
      units: [{ id: "k-1", title: "A的知识", summary: "s", kind: "concept", confidence: 0.9, nodeId: "n-1", sessionId: "s-1", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" } as never],
    });

    // Populate SessionListPanel module cache via a real mount for User A
    api.listProjects.mockResolvedValueOnce([makeProject({ id: "p-a", name: "User A Project" })]);
    api.listResearchSessions.mockResolvedValueOnce([makeSession({ id: "s-a", title: "User A Session", projectId: "p-a" })]);
    const services = { ...createDefaultServices(), api: api as unknown as ApiClient } as unknown as AppServices;
    const firstRender = render(
      <ServicesProvider services={services}>
        <MemoryRouter>
          <SessionListPanel />
        </MemoryRouter>
      </ServicesProvider>,
    );
    expect(await screen.findByRole("link", { name: /User A Session/ })).toBeInTheDocument();
    firstRender.unmount();

    const clearedListener = vi.fn();
    window.addEventListener(WEBSITE_DRAFTS_CLEARED_EVENT, clearedListener);
    try {
      clearWebsiteDrafts();
    } finally {
      window.removeEventListener(WEBSITE_DRAFTS_CLEARED_EVENT, clearedListener);
    }

    expect(clearedListener).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem("clew.user:user-a:clew.web.draft.v1")).toBeNull();
    expect(localStorage.getItem("clew.web.draft.v1")).toBeNull();
    expect(localStorage.getItem("clew.web.start-chat")).toBeNull();
    expect(localStorage.getItem("clew.web.composer-context:n1")).toBeNull();
    expect(localStorage.getItem("clew.web.child-request:n1")).toBeNull();
    expect(localStorage.getItem("clew.web.turn-request:n1")).toBeNull();
    expect(localStorage.getItem("clew.web.doc-display-mode:doc-1")).toBeNull();
    expect(localStorage.getItem("clew:session-collapsed")).toBeNull();
    expect(localStorage.getItem("clew.webSearchActiveMode")).toBeNull();
    expect(localStorage.getItem("unrelated.keep")).toBe("stay");

    expect(sessionStorage.getItem("clew:website-usage-notice-dismissed")).toBeNull();
    expect(sessionStorage.getItem("clew.user:user-a:temp")).toBeNull();
    expect(sessionStorage.getItem("unrelated.session")).toBe("stay-session");

    expect(getCachedMapData(apiOther)).toEqual({});
    expect(getCachedKnowledgeCloud(apiOther)).toBeUndefined();

    // Remounting SessionListPanel with the SAME api object must NOT display User A's cached sessions
    api.listProjects.mockResolvedValueOnce([]);
    api.listResearchSessions.mockResolvedValueOnce([makeSession({ id: "s-b", title: "User B Session" })]);
    render(
      <ServicesProvider services={services}>
        <MemoryRouter>
          <SessionListPanel />
        </MemoryRouter>
      </ServicesProvider>,
    );
    expect(await screen.findByRole("link", { name: /User B Session/ })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /User A Session/ })).not.toBeInTheDocument();
  });

  it("still clears sessionStorage and dispatches event when localStorage throws", () => {
    sessionStorage.setItem("clew:website-usage-notice-dismissed", "1");
    const spy = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(function (this: Storage, key: string) {
      if (this === localStorage) throw new Error("storage blocked");
      delete (this as unknown as Record<string, string>)[key];
    });
    localStorage.setItem("clew.web.draft.v1", "stuck");
    const clearedListener = vi.fn();
    window.addEventListener(WEBSITE_DRAFTS_CLEARED_EVENT, clearedListener);

    try {
      expect(() => clearWebsiteDrafts()).not.toThrow();
      expect(clearedListener).toHaveBeenCalledTimes(1);
      expect(sessionStorage.getItem("clew:website-usage-notice-dismissed")).toBeNull();
    } finally {
      window.removeEventListener(WEBSITE_DRAFTS_CLEARED_EVENT, clearedListener);
      spy.mockRestore();
    }
  });
});

describe("WebsiteSessionBoundary closed-guest mode and draft isolation", () => {
  it("renders closed-guest email OTP login when guestAccessEnabled is false and emailAvailable is true", async () => {
    const user = userEvent.setup();
    localStorage.setItem("clew.website.current-owner", "stale-owner");
    localStorage.setItem("clew.user:stale-owner:clew.web.draft.v1", "stale-draft");
    sessionStorage.setItem("clew:website-usage-notice-dismissed", "1");

    let loggedIn = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/v1/site") {
        return jsonResponse({ authentication: "guest", guestAccessEnabled: false, emailAvailable: true });
      }
      if (url === "/v1/me") {
        if (!loggedIn) return jsonResponse({ error: { code: "unauthorized", message: "unauth" } }, 401);
        return jsonResponse({ id: "user-email-1", email: "alice@example.com", guest: false, emailAvailable: true, role: "user" });
      }
      if (url === "/v1/auth/email-otp/send-verification-otp") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { email?: string; type?: string };
        expect(body).toEqual({ email: "alice@example.com", type: "sign-in" });
        return jsonResponse({ success: true });
      }
      if (url === "/v1/auth/sign-in/email-otp") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { email?: string; otp?: string };
        if (body.otp === "000000") {
          return jsonResponse({ error: { code: "authentication_failed", message: "邮箱或验证码无效。请确认邮箱已注册，并重新获取验证码。" } }, 400);
        }
        expect(body).toMatchObject({ email: "alice@example.com", otp: "123456" });
        loggedIn = true;
        return jsonResponse({ success: true });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <WebsiteSessionBoundary>
        <ProbeApp />
      </WebsiteSessionBoundary>,
    );

    const main = await screen.findByRole("main");
    expect(main).toHaveTextContent("当前暂未开放访客匿名入口，请使用邮箱验证码登录或注册新账号");
    expect(fetchMock).not.toHaveBeenCalledWith("/v1/auth/sign-in/anonymous", expect.anything());
    expect(localStorage.getItem("clew.website.current-owner")).toBeNull();
    expect(localStorage.getItem("clew.user:stale-owner:clew.web.draft.v1")).toBeNull();
    expect(sessionStorage.getItem("clew:website-usage-notice-dismissed")).toBeNull();

    await user.type(screen.getByLabelText("邮箱"), "  Alice@Example.com ");
    await user.click(screen.getByRole("button", { name: "发送验证码" }));

    expect(await screen.findByLabelText("邮箱验证码")).toBeInTheDocument();
    await user.type(screen.getByLabelText("邮箱验证码"), "000000");
    await user.click(screen.getByRole("button", { name: "登录 / 注册" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("邮箱或验证码无效");

    await user.clear(screen.getByLabelText("邮箱验证码"));
    await user.type(screen.getByLabelText("邮箱验证码"), " 123456 ");
    await user.click(screen.getByRole("button", { name: "登录 / 注册" }));

    expect(await screen.findByTestId("active-user")).toHaveTextContent("user-email-1");
    expect(screen.getByTestId("active-email")).toHaveTextContent("alice@example.com");
  });

  it("gates closed-guest email bonus promise on platformAvailable, writes topbar arrival feedback AFTER clearWebsiteDrafts(), and shows bind-bonus CTA in WebsiteUsageNotice for exhausted guests", async () => {
    const user = userEvent.setup();

    // 1) platformAvailable=false must hide the bonus promise on ClosedGuestAccessGate even if emailBindBonusCny > 0.
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/v1/site") {
        return jsonResponse({
          authentication: "guest",
          guestAccessEnabled: false,
          emailAvailable: true,
          platformAvailable: false,
          emailBindBonusCny: 2,
        });
      }
      if (url === "/v1/me") return jsonResponse({ error: { code: "unauthorized" } }, 401);
      throw new Error(`Unexpected fetch: ${url}`);
    }));
    const hiddenRender = render(
      <WebsiteSessionBoundary>
        <ProbeApp />
      </WebsiteSessionBoundary>,
    );
    const hiddenMain = await screen.findByRole("main");
    expect(hiddenMain).not.toHaveTextContent("首次可获赠");
    hiddenRender.unmount();

    // 2) platformAvailable=true + emailBindBonusCny=1.5 shows bonus promise on login gate and persists topbar arrival notice AFTER clearWebsiteDrafts().
    localStorage.setItem("clew.website.current-owner", "previous-user-to-clear");
    localStorage.setItem("clew.user:previous-user-to-clear:clew.web.draft.v1", "old-draft");
    let signedUp = false;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/v1/site") {
        return jsonResponse({
          authentication: "guest",
          guestAccessEnabled: false,
          emailAvailable: true,
          platformAvailable: true,
          emailBindBonusCny: 1.5,
        });
      }
      if (url === "/v1/me") {
        if (!signedUp) return jsonResponse({ error: { code: "unauthorized" } }, 401);
        return jsonResponse({ id: "direct-email-user-1", email: "newuser@qq.com", guest: false, emailAvailable: true, role: "user" });
      }
      if (url === "/v1/auth/email-otp/send-verification-otp") {
        return jsonResponse({ success: true });
      }
      if (url === "/v1/auth/sign-in/email-otp") {
        signedUp = true;
        return jsonResponse({ success: true, emailBindBonusCny: 1.5 });
      }
      if (url === "/v1/account/usage") {
        return jsonResponse({ grantedCny: 1.5, spentCny: 0, reservedCny: 0, availableCny: 1.5, reconciliationPending: false, platformAvailable: true, emailBindBonusCny: 1.5 });
      }
      if (url === "/v1/account/provider") {
        return jsonResponse({ configured: true, source: "platform", model: "deepseek-chat" });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    const signupRender = render(
      <BrowserRouter>
        <WebsiteSessionBoundary>
          <WebsiteUsageNotice />
          <ProbeApp />
        </WebsiteSessionBoundary>
      </BrowserRouter>,
    );

    const gateMain = await screen.findByRole("main");
    expect(gateMain).toHaveTextContent("使用邮箱验证码登录/注册，首次可获赠 ¥1.5 免费体验额度");
    await user.type(screen.getByLabelText("邮箱"), "newuser@qq.com");
    await user.click(screen.getByRole("button", { name: "发送验证码" }));
    await user.type(await screen.findByLabelText("邮箱验证码"), "654321");
    await user.click(screen.getByRole("button", { name: "登录 / 注册" }));

    expect(await screen.findByTestId("active-user")).toHaveTextContent("direct-email-user-1");
    expect(localStorage.getItem("clew.user:previous-user-to-clear:clew.web.draft.v1")).toBeNull();
    expect(await screen.findByText(/邮箱账号已开通：已获赠 ¥1\.5 首次邮箱体验额度/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "关闭奖励提示" }));
    expect(screen.queryByText(/邮箱账号已开通/)).not.toBeInTheDocument();
    signupRender.unmount();

    // 3) Exhausted guest (availableCny <= 0) with platformAvailable=true + emailBindBonusCny=2 sees bind-bonus link alongside personal API key link.
    localStorage.clear();
    sessionStorage.clear();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/v1/site") {
        return jsonResponse({
          authentication: "guest",
          guestAccessEnabled: true,
          emailAvailable: true,
          platformAvailable: true,
          emailBindBonusCny: 2,
        });
      }
      if (url === "/v1/me") {
        return jsonResponse({ id: "exhausted-guest-1", email: null, guest: true, emailAvailable: true, role: "user" });
      }
      if (url === "/v1/account/usage") {
        return jsonResponse({ grantedCny: 0.2, spentCny: 0.2, reservedCny: 0, availableCny: 0, reconciliationPending: false, platformAvailable: true, emailBindBonusCny: 2 });
      }
      if (url === "/v1/account/provider") {
        return jsonResponse({ configured: true, source: "platform", model: "deepseek-chat" });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    const exhaustedRender = render(
      <BrowserRouter>
        <WebsiteSessionBoundary>
          <WebsiteUsageNotice />
          <ProbeApp />
        </WebsiteSessionBoundary>
      </BrowserRouter>,
    );

    const bindLink = await screen.findByRole("link", { name: "绑定邮箱领取 ¥2 免费体验额度" });
    expect(bindLink).toHaveAttribute("href", "/settings/account");
    const keyLink = screen.getByRole("link", { name: "配置个人 API Key 继续使用" });
    expect(keyLink).toHaveAttribute("href", "/settings/providers");
    exhaustedRender.unmount();

    // 4) When live /v1/account/usage omits emailBindBonusCny (admin toggled bonus back to 0),
    //    WebsiteUsageNotice must NOT fall back to stale siteRuntime.emailBindBonusCny!
    localStorage.clear();
    sessionStorage.clear();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/v1/site") {
        return jsonResponse({
          authentication: "guest",
          guestAccessEnabled: true,
          emailAvailable: true,
          platformAvailable: true,
          emailBindBonusCny: 2,
        });
      }
      if (url === "/v1/me") {
        return jsonResponse({ id: "exhausted-guest-2", email: null, guest: true, emailAvailable: true, role: "user" });
      }
      if (url === "/v1/account/usage") {
        return jsonResponse({ grantedCny: 0.2, spentCny: 0.2, reservedCny: 0, availableCny: 0, reconciliationPending: false, platformAvailable: true });
      }
      if (url === "/v1/account/provider") {
        return jsonResponse({ configured: true, source: "platform", model: "deepseek-chat" });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    const liveZeroRender = render(
      <BrowserRouter>
        <WebsiteSessionBoundary>
          <WebsiteUsageNotice />
          <ProbeApp />
        </WebsiteSessionBoundary>
      </BrowserRouter>,
    );

    expect(await screen.findByRole("link", { name: "配置个人 API Key 继续使用" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /绑定邮箱领取/ })).not.toBeInTheDocument();
    liveZeroRender.unmount();
  });

  it("renders closed access notice without email form when guestAccessEnabled and emailAvailable are both false", async () => {
    const user = userEvent.setup();
    let allowGuest = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/v1/site") {
        return jsonResponse({ authentication: "guest", guestAccessEnabled: allowGuest, emailAvailable: false });
      }
      if (url === "/v1/me") {
        return allowGuest
          ? jsonResponse({ id: "guest-later", email: null, guest: true, emailAvailable: false, role: "user" })
          : jsonResponse({ error: { code: "unauthorized" } }, 401);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <WebsiteSessionBoundary>
        <ProbeApp />
      </WebsiteSessionBoundary>,
    );

    const main = await screen.findByRole("main");
    expect(main).toHaveTextContent("当前暂未开放访问");
    expect(screen.queryByLabelText("邮箱")).not.toBeInTheDocument();

    allowGuest = true;
    await user.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByTestId("active-user")).toHaveTextContent("guest-later");
  });

  it("falls back to closed-guest login when /v1/auth/sign-in/anonymous returns 403 guest_access_disabled", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/v1/site") {
        return jsonResponse({ authentication: "guest", guestAccessEnabled: true, emailAvailable: true });
      }
      if (url === "/v1/me") {
        return jsonResponse({ error: { code: "unauthorized" } }, 401);
      }
      if (url === "/v1/auth/sign-in/anonymous") {
        return jsonResponse({ error: { code: "guest_access_disabled", message: "当前暂未开放访客体验，请使用邮箱登录。" } }, 403);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <WebsiteSessionBoundary>
        <ProbeApp />
      </WebsiteSessionBoundary>,
    );

    expect(await screen.findByRole("main")).toHaveTextContent("当前暂未开放访客匿名入口，请使用邮箱验证码登录或注册新账号");
    expect(screen.getByLabelText("邮箱")).toBeInTheDocument();
  });

  it("retains drafts on same-user account.refresh() (email bind) and clears drafts + caches immediately on account.leave() and account switch", async () => {
    const user = userEvent.setup();
    let currentUser = { id: "guest-1", email: null as string | null, guest: true, emailAvailable: true, role: "user" as const };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/v1/site") {
        return jsonResponse({ authentication: "guest", guestAccessEnabled: true, emailAvailable: true });
      }
      if (url === "/v1/me") {
        return jsonResponse(currentUser);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <WebsiteSessionBoundary>
        <ProbeApp />
      </WebsiteSessionBoundary>,
    );

    expect(await screen.findByTestId("active-user")).toHaveTextContent("guest-1");
    const cacheApi = {};
    setCachedMapProjects(cacheApi, [makeProject({ id: "p-1", name: "Keep On Bind" })]);
    const draftKey = websiteStorageKey("clew.web.draft.v1");
    localStorage.setItem(draftKey, "keep-after-bind");
    sessionStorage.setItem("clew:website-usage-notice-dismissed", "1");

    // 1) Same user.id email binding -> account.refresh() must preserve drafts and caches
    currentUser = { id: "guest-1", email: "bound@example.com", guest: false, emailAvailable: true, role: "user" };
    await user.click(screen.getByRole("button", { name: "refresh-account" }));
    expect(await screen.findByTestId("active-email")).toHaveTextContent("bound@example.com");
    expect(localStorage.getItem(draftKey)).toBe("keep-after-bind");
    expect(sessionStorage.getItem("clew:website-usage-notice-dismissed")).toBe("1");
    expect(getCachedMapData(cacheApi).projects).toHaveLength(1);

    // 2) account.leave() clears drafts, OWNER, and caches BEFORE re-login completes
    let releaseMeAfterLeave!: (response: Response) => void;
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/v1/site") return jsonResponse({ authentication: "guest", guestAccessEnabled: true, emailAvailable: true });
      if (url === "/v1/me") {
        return new Promise<Response>((resolve) => {
          releaseMeAfterLeave = resolve;
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    await user.click(screen.getByRole("button", { name: "leave-account" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("正在连接 Clew"));
    expect(localStorage.getItem("clew.website.current-owner")).toBeNull();
    expect(localStorage.getItem(draftKey)).toBeNull();
    expect(sessionStorage.getItem("clew:website-usage-notice-dismissed")).toBeNull();
    expect(getCachedMapData(cacheApi)).toEqual({});

    currentUser = { id: "guest-2", email: null, guest: true, emailAvailable: true, role: "user" };
    releaseMeAfterLeave(jsonResponse(currentUser));
    expect(await screen.findByTestId("active-user")).toHaveTextContent("guest-2");

    // 3) Switching to a different account via refresh() also clears drafts and caches
    const draftKey2 = websiteStorageKey("clew.web.draft.v1");
    localStorage.setItem(draftKey2, "guest-2-draft");
    setCachedMapProjects(cacheApi, [makeProject({ id: "p-2", name: "Guest 2 Map" })]);
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/v1/site") return jsonResponse({ authentication: "guest", guestAccessEnabled: true, emailAvailable: true });
      if (url === "/v1/me") return jsonResponse({ id: "user-other", email: "other@example.com", guest: false, emailAvailable: true, role: "user" });
      throw new Error(`Unexpected fetch: ${url}`);
    });
    await user.click(screen.getByRole("button", { name: "refresh-account" }));
    expect(await screen.findByTestId("active-user")).toHaveTextContent("user-other");
    expect(localStorage.getItem(draftKey2)).toBeNull();
    expect(getCachedMapData(cacheApi)).toEqual({});
  });

  it("clears in-memory caches on cross-tab session-change storage event even when the other tab already updated current-owner", async () => {
    let activeId = "alice-1";
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/v1/site") return jsonResponse({ authentication: "guest", guestAccessEnabled: true, emailAvailable: true });
      if (url === "/v1/me") return jsonResponse({ id: activeId, email: null, guest: true, emailAvailable: true, role: "user" });
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <WebsiteSessionBoundary>
        <ProbeApp />
      </WebsiteSessionBoundary>,
    );

    expect(await screen.findByTestId("active-user")).toHaveTextContent("alice-1");
    const cacheApi = {};
    setCachedMapProjects(cacheApi, [makeProject({ id: "p-alice", name: "Alice Map" })]);

    // Simulate Tab 1 completing leave() -> creating guest-bob -> writing OWNER = guest-bob BEFORE Tab 2 resolves /v1/me.
    activeId = "guest-bob";
    localStorage.setItem("clew.website.current-owner", "guest-bob");
    window.dispatchEvent(new StorageEvent("storage", { key: "clew.website.session-change", newValue: "change-1" }));

    await waitFor(() => expect(screen.getByTestId("active-user")).toHaveTextContent("guest-bob"));
    expect(getCachedMapData(cacheApi)).toEqual({});
  });

  it("dispatches WEBSITE_USAGE_EVENT on 402 and tracks pending usage sync for first-turn 201 / task 202", () => {
    setWebsiteOwner("user-usage-test");
    clearPendingWebsiteUsageSync();

    const usageListener = vi.fn();
    window.addEventListener(WEBSITE_USAGE_EVENT, usageListener);
    try {
      const firstTurnRes = new Response(null, { status: 201 });
      Object.defineProperty(firstTurnRes, "url", { value: "http://127.0.0.1/v1/research-sessions/first-turn" });
      observeWebsiteResponse(firstTurnRes);
      expect(consumePendingWebsiteUsageSync()).toBe(true);
      expect(consumePendingWebsiteUsageSync()).toBe(false);

      const nonTurnCreateRes = new Response(null, { status: 201 });
      Object.defineProperty(nonTurnCreateRes, "url", { value: "http://127.0.0.1/v1/research-sessions" });
      observeWebsiteResponse(nonTurnCreateRes);
      expect(consumePendingWebsiteUsageSync()).toBe(false);

      observeWebsiteResponse(new Response(null, { status: 202 }));
      expect(consumePendingWebsiteUsageSync()).toBe(true);

      observeWebsiteResponse(new Response(null, { status: 402 }));
      expect(usageListener).toHaveBeenCalledTimes(1);
      expect(consumePendingWebsiteUsageSync()).toBe(false);
    } finally {
      window.removeEventListener(WEBSITE_USAGE_EVENT, usageListener);
      clearPendingWebsiteUsageSync();
    }
  });

  it("computes cache partition keys across local, signed-in, and signed-out states while tracking lastWebsitePartitionKey", () => {
    setWebsiteModeForTests(false);
    expect(getCachePartitionKey()).toBe("local");
    expect(getLastWebsitePartitionKey()).toBeUndefined();

    setWebsiteOwner("alice");
    expect(getCachePartitionKey()).toBe("user:alice");
    expect(getLastWebsitePartitionKey()).toBe("user:alice");

    // Signing out clears active partition key (disabling cache read/write) while keeping last partition for cleanup.
    setWebsiteOwner(undefined);
    expect(getCachePartitionKey()).toBeUndefined();
    expect(getLastWebsitePartitionKey()).toBe("user:alice");

    clearLastWebsitePartitionKey();
    expect(getLastWebsitePartitionKey()).toBeUndefined();

    setWebsiteModeForTests(true, "bob");
    expect(getCachePartitionKey()).toBe("user:bob");
    expect(getLastWebsitePartitionKey()).toBe("user:bob");

    setWebsiteModeForTests(true, undefined);
    expect(getCachePartitionKey()).toBeUndefined();
    expect(getLastWebsitePartitionKey()).toBe("user:bob");

    setWebsiteModeForTests(false);
    expect(getCachePartitionKey()).toBe("local");
    expect(getLastWebsitePartitionKey()).toBeUndefined();
  });

  it("preserves L1 device nonce across clearWebsiteDrafts and solves WebCrypto PoW when trialChallengeRequired is true", async () => {
    const {
      getOrCreateDeviceNonce,
      solveTrialPowChallenge,
      hasLeadingZeroBits,
      withTimeout,
      prepareAnonymousSignInPayload,
    } = await import("./anti-abuse-client");
    const nonce = await getOrCreateDeviceNonce();
    expect(nonce.length).toBeGreaterThanOrEqual(24);
    expect(localStorage.getItem("clew.device.nonce.v1")).toBe(nonce);

    clearWebsiteDrafts();
    expect(localStorage.getItem("clew.device.nonce.v1")).toBe(nonce);

    const solved = await solveTrialPowChallenge({
      challengeId: "test-challenge-id",
      nonce: "test-nonce-1234",
      difficulty: 4,
      expiresAt: "2099-01-01T00:00:00.000Z",
      signature: "test-sig-1234567890",
    });
    expect(solved).toBeTruthy();
    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`test-challenge-id:test-nonce-1234:${solved!.solution}`)),
    );
    expect(hasLeadingZeroBits(digest, 4)).toBe(true);

    // Device clock ahead of server UTC (expiresAt looks 20 years in the past locally) must STILL solve using relative ttlMs/maxSolveMs (P1-2).
    const skewed = await solveTrialPowChallenge({
      challengeId: "skewed-id",
      nonce: "skewed-nonce",
      difficulty: 4,
      expiresAt: "2000-01-01T00:00:00.000Z",
      ttlMs: 120_000,
      signature: "test-sig-skewed",
    });
    expect(skewed).toBeTruthy();

    // Zero or negative ttlMs aborts immediately without entering solve loop.
    expect(await solveTrialPowChallenge({
      challengeId: "zero-ttl",
      nonce: "zero-ttl-nonce",
      difficulty: 1,
      expiresAt: "2099-01-01T00:00:00.000Z",
      ttlMs: 0,
      signature: "test-sig-zero-ttl",
    })).toBeUndefined();
    expect(await solveTrialPowChallenge({
      challengeId: "neg-ttl",
      nonce: "neg-ttl-nonce",
      difficulty: 1,
      expiresAt: "2099-01-01T00:00:00.000Z",
      ttlMs: -50,
      signature: "test-sig-neg-ttl",
    })).toBeUndefined();

    // Exhausted relative wall-clock budget aborts cleanly instead of hanging.
    const timedOut = await solveTrialPowChallenge({
      challengeId: "timeout-id",
      nonce: "timeout-nonce",
      difficulty: 20,
      expiresAt: "2099-01-01T00:00:00.000Z",
      ttlMs: 1,
      signature: "test-sig-timeout",
    }, { maxSolveMs: 1 });
    expect(timedOut).toBeUndefined();

    // withTimeout resolves fallback on timeout and swallows late rejections cleanly.
    const lateReject = new Promise<string>((_resolve, reject) => {
      setTimeout(() => reject(new Error("late failure")), 30);
    });
    expect(await withTimeout(lateReject, 5, "fallback")).toBe("fallback");
    await new Promise((resolve) => setTimeout(resolve, 45));

    // When fingerprintEnabled is false, prepareAnonymousSignInPayload never triggers FingerprintJS collection.
    const fpCollector = vi.fn(async () => "fp-mock-123456");
    const payloadWithoutFp = await prepareAnonymousSignInPayload({
      antiAbuseEnabled: true,
      challengeRequired: false,
      fingerprintEnabled: false,
      collectFingerprintImpl: fpCollector,
    });
    expect(fpCollector).not.toHaveBeenCalled();
    expect(payloadWithoutFp.fingerprint).toBeUndefined();
    expect(payloadWithoutFp.deviceNonce).toBe(nonce);

    const payloadWithFp = await prepareAnonymousSignInPayload({
      antiAbuseEnabled: true,
      challengeRequired: false,
      fingerprintEnabled: true,
      collectFingerprintImpl: fpCollector,
    });
    expect(fpCollector).toHaveBeenCalledTimes(1);
    expect(payloadWithFp.fingerprint).toBe("fp-mock-123456");

    // Invite channel unconditionally collects BOTH L1 deviceNonce AND L2 fingerprint in parallel
    // (decoupled from public antiAbuseEnabled / fingerprintEnabled so trialCny=0 never silently disables it)
    // while still skipping PoW challenge.
    const inviteFetch = vi.fn();
    const inviteFp = vi.fn(async () => "fp-invite-unconditional-123");
    const invitePayload = await prepareAnonymousSignInPayload({
      antiAbuseEnabled: false,
      challengeRequired: true,
      fingerprintEnabled: false,
      inviteCode: "clw_resume_token_123456",
      fetchImpl: inviteFetch as unknown as typeof fetch,
      collectFingerprintImpl: inviteFp,
    });
    expect(inviteFetch).not.toHaveBeenCalled();
    expect(inviteFp).toHaveBeenCalledTimes(1);
    expect(invitePayload.inviteCode).toBe("clw_resume_token_123456");
    expect(invitePayload.deviceNonce).toBe(nonce);
    expect(invitePayload.fingerprint).toBe("fp-invite-unconditional-123");
    expect(invitePayload.pow).toBeUndefined();
  });

  it("strips ?invite=... from URL immediately and redeems via anonymous sign-in even when guestAccessEnabled is false", async () => {
    window.history.replaceState({}, "", "/research/new?invite=clw_interviewer_pass_01&keep=1");
    let signedInBody: Record<string, unknown> | undefined;
    let authed = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/v1/site") {
        return jsonResponse({
          authentication: "guest",
          guestAccessEnabled: false,
          emailAvailable: true,
          trialAntiAbuseEnabled: true,
          trialChallengeRequired: true,
          trialFingerprintEnabled: true,
        });
      }
      if (url === "/v1/me") {
        if (!authed) return jsonResponse({ error: { code: "unauthorized" } }, 401);
        return jsonResponse({ id: "guest-invited-1", email: null, guest: true, emailAvailable: true, role: "user" });
      }
      if (url === "/v1/auth/sign-in/anonymous") {
        signedInBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        authed = true;
        return jsonResponse({
          success: true,
          trialGrant: { decision: "invite_granted", grantedCny: 3 },
          invite: { status: "redeemed", grantedCny: 3, inviteLabel: "简历通道" },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <WebsiteSessionBoundary>
        <ProbeApp />
      </WebsiteSessionBoundary>,
    );

    expect(await screen.findByTestId("active-user")).toHaveTextContent("guest-invited-1");
    expect(window.location.search).toBe("?keep=1");
    expect(signedInBody?.inviteCode).toBe("clw_interviewer_pass_01");
    expect(signedInBody?.pow).toBeUndefined();
    const rawNotice = sessionStorage.getItem("clew:website-invite-notice");
    expect(rawNotice).toBeTruthy();
    const parsedNotice = JSON.parse(rawNotice!) as { userId: string; status: string; text: string };
    expect(parsedNotice.userId).toBe("guest-invited-1");
    expect(parsedNotice.text).toContain("已获赠 ¥3");

    // Switching / leaving account clears clew:website-invite-notice so it never bleeds across users.
    clearWebsiteDrafts();
    expect(sessionStorage.getItem("clew:website-invite-notice")).toBeNull();
  });

  it("preserves pending invite code across transient 500 failure so Retry succeeds, and surfaces closed-guest invite rejection reason", async () => {
    const user = userEvent.setup();
    window.history.replaceState({}, "", "/?invite=clw_retry_invite_token_99");
    let anonCalls = 0;
    const seenInviteCodes: Array<string | undefined> = [];
    let authed = false;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/v1/site") {
        return jsonResponse({ authentication: "guest", guestAccessEnabled: false, emailAvailable: true });
      }
      if (url === "/v1/me") {
        if (!authed) return jsonResponse({ error: { code: "unauthorized" } }, 401);
        return jsonResponse({ id: "guest-retry-1", email: null, guest: true, emailAvailable: true, role: "user" });
      }
      if (url === "/v1/auth/sign-in/anonymous") {
        anonCalls += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as { inviteCode?: string };
        seenInviteCodes.push(body.inviteCode);
        if (anonCalls === 1) {
          return jsonResponse({ error: { code: "internal_error", message: "temp 503" } }, 503);
        }
        authed = true;
        return jsonResponse({
          success: true,
          trialGrant: { decision: "invite_granted", grantedCny: 2 },
          invite: { status: "redeemed", grantedCny: 2, inviteLabel: "重试通道" },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    const firstRender = render(
      <WebsiteSessionBoundary>
        <ProbeApp />
      </WebsiteSessionBoundary>,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent("暂时无法开始体验");
    expect(sessionStorage.getItem("clew:website-pending-invite")).toBe("clw_retry_invite_token_99");
    await user.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByTestId("active-user")).toHaveTextContent("guest-retry-1");
    expect(seenInviteCodes).toEqual(["clw_retry_invite_token_99", "clw_retry_invite_token_99"]);
    expect(sessionStorage.getItem("clew:website-pending-invite")).toBeNull();
    firstRender.unmount();

    // Closed-guest expired invite 403 clears pending invite and displays specific server reason inside ClosedGuestAccessGate.
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/?invite=clw_expired_invite_token_88");
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/v1/site") {
        return jsonResponse({ authentication: "guest", guestAccessEnabled: false, emailAvailable: true });
      }
      if (url === "/v1/me") {
        return jsonResponse({ error: { code: "unauthorized" } }, 401);
      }
      if (url === "/v1/auth/sign-in/anonymous") {
        return jsonResponse({ error: { code: "guest_access_disabled", message: "该邀请链接已过期。" } }, 403);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    render(
      <WebsiteSessionBoundary>
        <ProbeApp />
      </WebsiteSessionBoundary>,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent("该邀请链接已过期。");
    expect(sessionStorage.getItem("clew:website-pending-invite")).toBeNull();
  });

  it("strips ?invite=..., clears PENDING_INVITE_STORAGE_KEY, skips /v1/invites/redeem, and stores a one-time notice for already-signed-in users", async () => {
    window.history.replaceState({}, "", "/?invite=clw_existing_user_click_77&keep=1");
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/v1/site") {
        return jsonResponse({ authentication: "guest", guestAccessEnabled: true, emailAvailable: true });
      }
      if (url === "/v1/me") {
        return jsonResponse({ id: "existing-email-user", email: "alice@example.com", guest: false, emailAvailable: true, role: "admin" });
      }
      throw new Error(`Unexpected fetch for already-signed-in user: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const first = render(
      <WebsiteSessionBoundary>
        <ProbeApp />
      </WebsiteSessionBoundary>,
    );

    expect(await screen.findByTestId("active-user")).toHaveTextContent("existing-email-user");
    expect(window.location.search).toBe("?keep=1");
    expect(sessionStorage.getItem("clew:website-pending-invite")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalledWith("/v1/invites/redeem", expect.anything());
    expect(fetchMock).not.toHaveBeenCalledWith("/v1/auth/sign-in/anonymous", expect.anything());

    const rawNotice = sessionStorage.getItem("clew:website-invite-notice");
    expect(rawNotice).toBeTruthy();
    const parsedNotice = JSON.parse(rawNotice!) as { userId: string; status: string; text: string };
    expect(parsedNotice.userId).toBe("existing-email-user");
    expect(parsedNotice.status).toBe("already_signed_in");
    expect(parsedNotice.text).toBe("当前已登录账号，专属邀请链接仅用于未登录新访客首次体验");

    // Dismissing the notice and refreshing/remounting does NOT re-show it because PENDING_INVITE_STORAGE_KEY was cleared.
    sessionStorage.removeItem("clew:website-invite-notice");
    first.unmount();

    render(
      <WebsiteSessionBoundary>
        <ProbeApp />
      </WebsiteSessionBoundary>,
    );
    expect(await screen.findByTestId("active-user")).toHaveTextContent("existing-email-user");
    expect(sessionStorage.getItem("clew:website-invite-notice")).toBeNull();
    expect(sessionStorage.getItem("clew:website-pending-invite")).toBeNull();
  });

  it("syncs React Router location.search and one-shot params so closing SettingsModal never resurrects ?invite=... or re-triggers notice", async () => {
    expect(stripOneShotLocationParams("/?invite=clw_secret_123&keep=1#sec")).toBe("/?keep=1#sec");

    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("min-width: 900px"),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;

    window.history.replaceState({}, "", "/?invite=clw_secret_router_leak_01&keep=1");
    const user = userEvent.setup();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/v1/site") {
        return jsonResponse({ authentication: "guest", guestAccessEnabled: true, emailAvailable: true });
      }
      if (url === "/v1/me") {
        return jsonResponse({ id: "router-signed-in-user", email: "user@example.com", guest: false, emailAvailable: true, role: "user" });
      }
      if (url === "/v1/account/usage") {
        return jsonResponse({ grantedCny: 2, spentCny: 0, reservedCny: 0, availableCny: 2, reconciliationPending: false, platformAvailable: true });
      }
      if (url === "/v1/account/provider") {
        return jsonResponse({ configured: true, source: "platform", model: "deepseek-chat" });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    const api = {
      listResearchSessions: vi.fn(async () => []),
      listProjects: vi.fn(async () => []),
      getPersonalizationSettings: vi.fn(async () => ({
        preferences: { ...DEFAULT_PERSONALIZATION },
        onboardingCompleted: true,
      })),
      updatePersonalizationSettings: vi.fn(async (preferences) => ({ preferences, onboardingCompleted: true })),
      getWeakMarkerSettings: vi.fn(async () => ({ concept: true, insight: false, explanationMode: "compact" as const })),
      updateWeakMarkerSettings: vi.fn(async (prefs) => prefs),
      getVisualizationSettings: vi.fn(async () => ({ enabled: false })),
      updateVisualizationSettings: vi.fn(async (prefs) => prefs),
      getProviderCatalog: vi.fn(async () => []),
      listProviderProfiles: vi.fn(async () => []),
      getModelCatalog: vi.fn(async () => ({ connections: [] })),
      getModelRouting: vi.fn(async () => ({ routes: [] })),
    } as unknown as ApiClient;
    const services = { ...createDefaultServices(), api } as unknown as AppServices;

    const first = render(
      <ServicesProvider services={services}>
        <BrowserRouter>
          <WebsiteSessionBoundary>
            <AppRoutes />
          </WebsiteSessionBoundary>
        </BrowserRouter>
      </ServicesProvider>,
    );

    expect(await screen.findByText("当前已登录账号，专属邀请链接仅用于未登录新访客首次体验")).toBeInTheDocument();
    await waitFor(() => expect(window.location.search).toBe("?keep=1"));

    // Open Settings modal and close it: React Router must NOT resurrect ?invite=... into window.location.search.
    await user.click(await screen.findByRole("link", { name: "设置" }));
    expect(await screen.findByRole("dialog", { name: "设置" })).toBeInTheDocument();
    await user.click(screen.getAllByRole("button", { name: "关闭设置" })[0]!);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "设置" })).not.toBeInTheDocument());
    expect(window.location.search).toBe("?keep=1");
    expect(window.location.href).not.toContain("invite=");

    // Dismiss the one-time notice and remount (simulating F5 refresh): notice must NOT reappear.
    await user.click(screen.getByRole("button", { name: "关闭邀请提示" }));
    expect(screen.queryByText("当前已登录账号，专属邀请链接仅用于未登录新访客首次体验")).not.toBeInTheDocument();
    first.unmount();

    render(
      <ServicesProvider services={services}>
        <BrowserRouter>
          <WebsiteSessionBoundary>
            <AppRoutes />
          </WebsiteSessionBoundary>
        </BrowserRouter>
      </ServicesProvider>,
    );
    await screen.findByRole("link", { name: "设置" });
    expect(screen.queryByText("当前已登录账号，专属邀请链接仅用于未登录新访客首次体验")).not.toBeInTheDocument();
    expect(window.location.search).toBe("?keep=1");
  });
});
