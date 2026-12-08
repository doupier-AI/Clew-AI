import { createContext, useContext, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { SiteFooter } from "../../components/SiteFooter";
import { Button } from "../../components/ui";
import { LocalSessionBoundary } from "./LocalSession";
import { clearWebsiteDrafts, setWebsiteOwner, WEBSITE_SESSION_EVENT } from "./website-session";
import { collectBrowserFingerprint, prepareAnonymousSignInPayload } from "./anti-abuse-client";

export interface WebsiteUser { id: string; email: string | null; guest: boolean; emailAvailable: boolean; role: "user" | "admin" }
export interface SiteRuntime {
  onboardingMediaBaseUrl?: string;
  icpNumber?: string;
  psbRecord?: string;
  platformAvailable?: boolean;
  guestAccessEnabled?: boolean;
  emailBindBonusCny?: number;
}
const AccountContext = createContext<{ user: WebsiteUser; leave: () => void; refresh: () => void } | undefined>(undefined);
const SiteRuntimeContext = createContext<SiteRuntime>({});
export const useWebsiteAccount = () => useContext(AccountContext);
export const useSiteRuntime = () => useContext(SiteRuntimeContext);
export const useOnboardingMediaBaseUrl = () => useContext(SiteRuntimeContext).onboardingMediaBaseUrl;

export function SiteRuntimeProvider({
  onboardingMediaBaseUrl,
  icpNumber,
  psbRecord,
  platformAvailable,
  guestAccessEnabled,
  emailBindBonusCny,
  children,
}: {
  onboardingMediaBaseUrl?: string;
  icpNumber?: string;
  psbRecord?: string;
  platformAvailable?: boolean;
  guestAccessEnabled?: boolean;
  emailBindBonusCny?: number;
  children: ReactNode;
}) {
  const value = useMemo<SiteRuntime>(
    () => ({
      ...(onboardingMediaBaseUrl ? { onboardingMediaBaseUrl } : {}),
      ...(icpNumber ? { icpNumber } : {}),
      ...(psbRecord ? { psbRecord } : {}),
      ...(platformAvailable !== undefined ? { platformAvailable } : {}),
      ...(guestAccessEnabled !== undefined ? { guestAccessEnabled } : {}),
      ...(platformAvailable === true && typeof emailBindBonusCny === "number" && Number.isFinite(emailBindBonusCny) && emailBindBonusCny > 0 ? { emailBindBonusCny } : {}),
    }),
    [emailBindBonusCny, guestAccessEnabled, icpNumber, onboardingMediaBaseUrl, platformAvailable, psbRecord],
  );
  return <SiteRuntimeContext.Provider value={value}>{children}</SiteRuntimeContext.Provider>;
}

function normalizeOnboardingMediaBaseUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().replace(/\/+$/, "");
  return trimmed ? trimmed : undefined;
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

const CHANNEL = "clew.website.session-change";
const OWNER = "clew.website.current-owner";
const PENDING_INVITE_STORAGE_KEY = "clew:website-pending-invite";
export const WEBSITE_INVITE_NOTICE_KEY = "clew:website-invite-notice";
export const WEBSITE_EMAIL_BONUS_TOPBAR_NOTICE_KEY = "clew:website-email-bonus-topbar-notice";

/**
 * 捕获 URL 中的 `?invite=<口令>` 并立即从地址栏抹除（防截屏或复制 URL 泄露口令）。
 */
function captureAndStripUrlInviteCode(): string | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const url = new URL(window.location.href);
    const raw = url.searchParams.get("invite")?.trim();
    if (raw) {
      url.searchParams.delete("invite");
      const clean = `${url.pathname}${url.search}${url.hash}`;
      window.history.replaceState(window.history.state, "", clean || "/");
      try { sessionStorage.setItem(PENDING_INVITE_STORAGE_KEY, raw); } catch { /* ignore */ }
      return raw;
    }
  } catch {
    // 忽略非常规测试 URL
  }
  try {
    const stored = sessionStorage.getItem(PENDING_INVITE_STORAGE_KEY)?.trim();
    return stored || undefined;
  } catch {
    return undefined;
  }
}

function clearPendingInviteCode(): void {
  try { sessionStorage.removeItem(PENDING_INVITE_STORAGE_KEY); } catch { /* ignore */ }
}

interface InviteNoticePayload {
  status: string;
  text: string;
}

function buildInviteNotice(result: { status?: unknown; grantedCny?: unknown; inviteLabel?: unknown; reason?: unknown } | undefined): InviteNoticePayload | undefined {
  if (!result || typeof result.status !== "string") return undefined;
  let text = "";
  if (result.status === "redeemed" && typeof result.grantedCny === "number" && result.grantedCny > 0) {
    const amountText = result.grantedCny.toLocaleString("zh-CN", { maximumFractionDigits: 6 });
    text = `专属邀请链接已生效：已获赠 ¥${amountText} 体验额度，可直接开始体验。`;
  } else if (result.status !== "redeemed" && typeof result.reason === "string" && result.reason.trim()) {
    text = result.reason.trim();
  }
  return text ? { status: result.status, text } : undefined;
}

function storeInviteNoticeForUser(userId: string, notice: InviteNoticePayload | undefined): void {
  if (!notice) return;
  try {
    sessionStorage.setItem(WEBSITE_INVITE_NOTICE_KEY, JSON.stringify({ userId, status: notice.status, text: notice.text }));
  } catch {
    // ignore
  }
}

function storeEmailBonusTopbarNoticeForUser(userId: string, text: string): void {
  if (!text.trim()) return;
  try {
    sessionStorage.setItem(WEBSITE_EMAIL_BONUS_TOPBAR_NOTICE_KEY, JSON.stringify({ userId, text: text.trim() }));
  } catch {
    // ignore
  }
}

function isNonRetryableClientError(status: number): boolean {
  return status >= 400 && status < 500 && status !== 429;
}

type ConnectResult =
  | { kind: "legacy"; runtime: SiteRuntime }
  | { kind: "ready"; user: WebsiteUser; runtime: SiteRuntime; inviteNotice?: InviteNoticePayload }
  | { kind: "auth_required"; emailAvailable: boolean; runtime: SiteRuntime; inviteError?: string };

type BoundaryState =
  | { kind: "loading" }
  | { kind: "legacy"; runtime: SiteRuntime }
  | { kind: "ready"; runtime: SiteRuntime }
  | { kind: "auth_required"; emailAvailable: boolean; runtime: SiteRuntime; inviteError?: string }
  | { kind: "error"; message: string };

let connecting: Promise<ConnectResult> | undefined;

// Share StrictMode requests and serialize first visits across tabs. The browser
// cookie, rather than a localStorage value, is the server's identity credential.
function connectWebsite(): Promise<ConnectResult> {
  if (connecting) return connecting;
  async function connect(): Promise<ConnectResult> {
    const site = await fetch("/v1/site", { credentials: "same-origin" });
    if (site.status === 404) return { kind: "legacy", runtime: {} };
    if (!site.ok) throw new Error("暂时无法连接 Clew。");
    const mode = await site.json() as {
      authentication: string;
      guestAccessEnabled?: boolean;
      emailAvailable?: boolean;
      platformAvailable?: boolean;
      trialAntiAbuseEnabled?: boolean;
      trialChallengeRequired?: boolean;
      trialFingerprintEnabled?: boolean;
      emailBindBonusCny?: unknown;
      onboardingMediaBaseUrl?: unknown;
      icpNumber?: unknown;
      psbRecord?: unknown;
    };
    const onboardingMediaBaseUrl = normalizeOnboardingMediaBaseUrl(mode.onboardingMediaBaseUrl);
    const icpNumber = normalizeOptionalString(mode.icpNumber);
    const psbRecord = normalizeOptionalString(mode.psbRecord);
    const platformAvailable = mode.platformAvailable === true;
    const guestAccessEnabled = mode.guestAccessEnabled !== false;
    const emailBindBonusCny = platformAvailable
      && typeof mode.emailBindBonusCny === "number"
      && Number.isFinite(mode.emailBindBonusCny)
      && mode.emailBindBonusCny > 0
      ? mode.emailBindBonusCny
      : undefined;
    const runtime: SiteRuntime = {
      ...(onboardingMediaBaseUrl ? { onboardingMediaBaseUrl } : {}),
      ...(icpNumber ? { icpNumber } : {}),
      ...(psbRecord ? { psbRecord } : {}),
      platformAvailable,
      guestAccessEnabled,
      ...(emailBindBonusCny !== undefined ? { emailBindBonusCny } : {}),
    };
    if (mode.authentication === "local") return { kind: "legacy", runtime };
    if (mode.authentication !== "guest") throw new Error("服务身份配置无法识别。");
    const pendingInviteCode = captureAndStripUrlInviteCode();
    let inviteNotice: InviteNoticePayload | undefined;
    let me = await fetch("/v1/me", { credentials: "same-origin" });
    if (me.status === 401) {
      if (mode.guestAccessEnabled === false && !pendingInviteCode) {
        return { kind: "auth_required", emailAvailable: Boolean(mode.emailAvailable), runtime };
      }
      const antiAbusePayload = await prepareAnonymousSignInPayload({
        antiAbuseEnabled: mode.trialAntiAbuseEnabled === true,
        challengeRequired: mode.trialChallengeRequired === true,
        fingerprintEnabled: mode.trialFingerprintEnabled === true,
        inviteCode: pendingInviteCode,
      });
      const started = await fetch("/v1/auth/sign-in/anonymous", { method: "POST", credentials: "same-origin",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(antiAbusePayload) });
      if (pendingInviteCode && (started.ok || isNonRetryableClientError(started.status))) {
        clearPendingInviteCode();
      }
      if (!started.ok) {
        if (started.status === 403) {
          const payload = await started.json().catch(() => undefined) as { error?: { code?: string; message?: string } } | undefined;
          if (payload?.error?.code === "guest_access_disabled") {
            return {
              kind: "auth_required",
              emailAvailable: Boolean(mode.emailAvailable),
              runtime,
              ...(pendingInviteCode && payload.error.message ? { inviteError: payload.error.message } : {}),
            };
          }
        }
        throw new Error("暂时无法开始体验，请重试。");
      }
      const startedBody = await started.json().catch(() => undefined) as { invite?: Record<string, unknown> } | undefined;
      if (startedBody?.invite) inviteNotice = buildInviteNotice(startedBody.invite);
      me = await fetch("/v1/me", { credentials: "same-origin" });
      if (me.status === 401) throw new Error("无法保存访客身份，请允许本站使用 Cookie 后重试。");
    } else if (me.ok && pendingInviteCode) {
      // 专属邀请链接仅用于未登录新访客首次建号核销：已登录账号（老访客/已绑邮箱/管理员）立即清除暂存口令并弹一次性克制提示，绝不叠充、绝不消耗名额。
      clearPendingInviteCode();
      inviteNotice = {
        status: "already_signed_in",
        text: "当前已登录账号，专属邀请链接仅用于未登录新访客首次体验",
      };
    } else if (me.status === 403 && pendingInviteCode) {
      clearPendingInviteCode();
    }
    if (me.status === 403) throw new Error("当前身份已停用，无法访问这些记录。");
    if (!me.ok) throw new Error("暂时无法读取身份信息。");
    return { kind: "ready", user: await me.json() as WebsiteUser, runtime, ...(inviteNotice ? { inviteNotice } : {}) };
  }
  connecting = (async () => navigator.locks ? await navigator.locks.request("clew.website.identity", connect) : await connect())()
    .finally(() => { connecting = undefined; });
  return connecting;
}

async function postWebsiteAuth(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => undefined) as ({ error?: { message?: string }; message?: string } & Record<string, unknown>) | undefined;
  if (!response.ok) {
    throw new Error(payload?.error?.message ?? payload?.message ?? "操作失败，请稍后重试。");
  }
  return payload ?? {};
}

function ClosedGuestAccessGate({
  emailAvailable,
  runtime,
  inviteError,
  onAuthenticated,
  onRetry,
}: {
  emailAvailable: boolean;
  runtime: SiteRuntime;
  inviteError?: string;
  onAuthenticated: (emailBindBonusCny?: number) => void;
  onRetry: () => void;
}) {
  const [email, setEmail] = useState("");
  const [otp, setOtp] = useState("");
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const bonusCny = emailAvailable && runtime.platformAvailable && typeof runtime.emailBindBonusCny === "number" && runtime.emailBindBonusCny > 0
    ? runtime.emailBindBonusCny
    : 0;
  const bonusText = bonusCny > 0 ? bonusCny.toLocaleString("zh-CN", { maximumFractionDigits: 6 }) : "";

  if (!emailAvailable) {
    return (
      <main className="website-login status-view">
        <div className="status-view__card">
          <p className="status-view__eyebrow">CLEW</p>
          <h1 className="page__title">当前暂未开放访问</h1>
          <p className="page__lead">当前暂未开放访客匿名入口，且尚未配置邮箱登录服务，请稍后再试。</p>
          {inviteError ? <p className="form-error" role="alert">{inviteError}</p> : null}
          <div className="status-view__actions">
            <Button variant="primary" onClick={onRetry}>重试</Button>
          </div>
        </div>
        <SiteFooter icpNumber={runtime.icpNumber} psbRecord={runtime.psbRecord} className="site-footer--gate" />
      </main>
    );
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    const normalizedEmail = email.trim().toLowerCase();
    if (!normalizedEmail) {
      setError("请输入邮箱。");
      return;
    }
    setBusy(true);
    setError("");
    try {
      if (!sent) {
        await postWebsiteAuth("/v1/auth/email-otp/send-verification-otp", { email: normalizedEmail, type: "sign-in" });
        setEmail(normalizedEmail);
        setSent(true);
      } else {
        // 邮箱登录/直注提交为低频一次性操作：无条件懒加载采集 L2 指纹（受 3s withTimeout 兜底），避免管理台热开启首奖后陈旧 runtime 漏传指纹。
        const fingerprint = await collectBrowserFingerprint().catch(() => undefined);
        const result = await postWebsiteAuth("/v1/auth/sign-in/email-otp", {
          email: normalizedEmail,
          otp: otp.trim(),
          ...(fingerprint ? { fingerprint } : {}),
        });
        const grantedBonus = typeof result.emailBindBonusCny === "number" && Number.isFinite(result.emailBindBonusCny) && result.emailBindBonusCny > 0
          ? result.emailBindBonusCny
          : undefined;
        onAuthenticated(grantedBonus);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "操作失败，请稍后重试。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="website-login status-view">
      <div className="status-view__card">
        <p className="status-view__eyebrow">CLEW</p>
        <h1 className="page__title">邮箱登录 / 注册</h1>
        <p className="page__lead">
          {bonusCny > 0
            ? `当前暂未开放访客匿名入口。使用邮箱验证码登录/注册，首次可获赠 ¥${bonusText} 免费体验额度。`
            : "当前暂未开放访客匿名入口，请使用邮箱验证码登录或注册新账号。"}
        </p>
        {inviteError ? <p className="form-error" role="alert">{inviteError}</p> : null}
        <form onSubmit={(event) => void submit(event)}>
          <label htmlFor="website-closed-guest-email">
            邮箱
            <input
              id="website-closed-guest-email"
              type="email"
              autoComplete="email"
              required
              disabled={busy || sent}
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </label>
          {sent ? (
            <>
              <label htmlFor="website-closed-guest-otp">
                邮箱验证码
                <input
                  id="website-closed-guest-otp"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  required
                  disabled={busy}
                  value={otp}
                  onChange={(event) => setOtp(event.target.value)}
                />
              </label>
              <p role="status">验证码已发送至该邮箱，请输入验证码完成登录或注册。</p>
            </>
          ) : null}
          {error ? <p className="form-error" role="alert">{error}</p> : null}
          <div className="status-view__actions">
            {sent ? (
              <Button
                type="button"
                variant="secondary"
                disabled={busy}
                onClick={() => {
                  setSent(false);
                  setOtp("");
                  setError("");
                }}
              >
                修改邮箱或重新发送
              </Button>
            ) : null}
            <Button type="submit" variant="primary" disabled={busy}>
              {busy ? "请稍候……" : sent ? "登录 / 注册" : "发送验证码"}
            </Button>
          </div>
        </form>
      </div>
      <SiteFooter icpNumber={runtime.icpNumber} psbRecord={runtime.psbRecord} className="site-footer--gate" />
    </main>
  );
}

export function WebsiteSessionBoundary({ children }: { children: ReactNode }) {
  const [state, setState] = useState<BoundaryState>({ kind: "loading" });
  const [user, setUser] = useState<WebsiteUser>();
  const [revision, setRevision] = useState(0);
  const tabOwnerRef = useRef<string | null>(null);
  const pendingEmailBonusRef = useRef<number | undefined>(undefined);

  function refresh() {
    setWebsiteOwner(undefined);
    setUser(undefined);
    setState({ kind: "loading" });
    setRevision(value => value + 1);
    try { localStorage.setItem(CHANNEL, crypto.randomUUID()); } catch { /* ignore */ }
  }

  function handleEmailAuthenticated(emailBindBonusCny?: number) {
    if (typeof emailBindBonusCny === "number" && Number.isFinite(emailBindBonusCny) && emailBindBonusCny > 0) {
      pendingEmailBonusRef.current = emailBindBonusCny;
    } else {
      pendingEmailBonusRef.current = undefined;
    }
    refresh();
  }

  function leave() {
    tabOwnerRef.current = null;
    pendingEmailBonusRef.current = undefined;
    try { localStorage.removeItem(OWNER); } catch { /* ignore */ }
    clearPendingInviteCode();
    clearWebsiteDrafts();
    refresh();
  }

  useEffect(() => {
    const reconnect = () => {
      setWebsiteOwner(undefined);
      setUser(undefined);
      setState({ kind: "loading" });
      setRevision(value => value + 1);
    };
    const changed = (event: StorageEvent) => { if (event.key === CHANNEL) reconnect(); };
    window.addEventListener(WEBSITE_SESSION_EVENT, reconnect);
    window.addEventListener("storage", changed);
    return () => { window.removeEventListener(WEBSITE_SESSION_EVENT, reconnect); window.removeEventListener("storage", changed); };
  }, []);

  useEffect(() => {
    let active = true;
    void connectWebsite().then(account => {
      if (!active) return;
      if (account.kind === "legacy") {
        setState({ kind: "legacy", runtime: account.runtime });
        return;
      }
      if (account.kind === "auth_required") {
        let previousStorageOwner: string | null = null;
        try { previousStorageOwner = localStorage.getItem(OWNER); } catch { /* ignore */ }
        const outgoingOwner = previousStorageOwner ?? tabOwnerRef.current ?? undefined;
        tabOwnerRef.current = null;
        try { localStorage.removeItem(OWNER); } catch { /* ignore */ }
        setWebsiteOwner(undefined);
        clearWebsiteDrafts(outgoingOwner);
        setUser(undefined);
        setState({
          kind: "auth_required",
          emailAvailable: account.emailAvailable,
          runtime: account.runtime,
          ...(account.inviteError ? { inviteError: account.inviteError } : {}),
        });
        return;
      }
      let previousStorageOwner: string | null = null;
      try { previousStorageOwner = localStorage.getItem(OWNER); } catch { /* ignore */ }
      if (
        previousStorageOwner !== account.user.id
        || (tabOwnerRef.current !== null && tabOwnerRef.current !== account.user.id)
      ) {
        const outgoingOwner = (previousStorageOwner && previousStorageOwner !== account.user.id)
          ? previousStorageOwner
          : (tabOwnerRef.current && tabOwnerRef.current !== account.user.id ? tabOwnerRef.current : undefined);
        setWebsiteOwner(account.user.id);
        clearWebsiteDrafts(outgoingOwner);
      }
      // 必须在 clearWebsiteDrafts() 之后再按当前 userId 落盘邀请提示或首次邮箱奖励提示，确保首次进站不被立即清空且绝不跨账号串显。
      const pendingBonus = pendingEmailBonusRef.current;
      pendingEmailBonusRef.current = undefined;
      if (account.inviteNotice) {
        storeInviteNoticeForUser(account.user.id, account.inviteNotice);
      } else if (typeof pendingBonus === "number" && pendingBonus > 0) {
        const amountText = pendingBonus.toLocaleString("zh-CN", { maximumFractionDigits: 6 });
        storeEmailBonusTopbarNoticeForUser(
          account.user.id,
          `邮箱账号已开通：已获赠 ¥${amountText} 首次邮箱体验额度，可直接开始体验。`,
        );
      }
      tabOwnerRef.current = account.user.id;
      try { localStorage.setItem(OWNER, account.user.id); } catch { /* ignore */ }
      setWebsiteOwner(account.user.id);
      setUser(account.user);
      setState({ kind: "ready", runtime: account.runtime });
    }, cause => {
      if (active) {
        setState({ kind: "error", message: cause instanceof Error ? cause.message : "连接失败。" });
      }
    });
    return () => { active = false; };
  }, [revision]);

  if (state.kind === "legacy") {
    return (
      <SiteRuntimeProvider
        onboardingMediaBaseUrl={state.runtime.onboardingMediaBaseUrl}
        icpNumber={state.runtime.icpNumber}
        psbRecord={state.runtime.psbRecord}
      >
        <LocalSessionBoundary>{children}</LocalSessionBoundary>
      </SiteRuntimeProvider>
    );
  }
  if (state.kind === "ready" && user) {
    return (
      <SiteRuntimeProvider
        onboardingMediaBaseUrl={state.runtime.onboardingMediaBaseUrl}
        icpNumber={state.runtime.icpNumber}
        psbRecord={state.runtime.psbRecord}
        platformAvailable={state.runtime.platformAvailable}
        guestAccessEnabled={state.runtime.guestAccessEnabled}
        emailBindBonusCny={state.runtime.emailBindBonusCny}
      >
        <AccountContext.Provider value={{ user, leave, refresh }}>
          <div key={user.id} className="website-app">{children}</div>
        </AccountContext.Provider>
      </SiteRuntimeProvider>
    );
  }
  if (state.kind === "auth_required") {
    return (
      <ClosedGuestAccessGate
        emailAvailable={state.emailAvailable}
        runtime={state.runtime}
        inviteError={state.inviteError}
        onAuthenticated={handleEmailAuthenticated}
        onRetry={refresh}
      />
    );
  }
  if (state.kind === "error") {
    return (
      <main className="website-login status-view">
        <div className="status-view__card">
          <p className="status-view__eyebrow">CLEW</p>
          <h1 className="page__title">连接 Clew</h1>
          <p className="form-error" role="alert">{state.message}</p>
          <div className="status-view__actions">
            <Button variant="primary" onClick={refresh}>重试</Button>
          </div>
        </div>
      </main>
    );
  }
  return (
    <main className="website-login status-view" role="status">
      <div className="status-view__card">
        <p className="status-view__eyebrow">CLEW</p>
        <p className="page__lead">正在连接 Clew……</p>
      </div>
    </main>
  );
}
