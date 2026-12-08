import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useLocation } from "react-router-dom";
import { useSiteRuntime, useWebsiteAccount, WEBSITE_EMAIL_BONUS_TOPBAR_NOTICE_KEY, WEBSITE_INVITE_NOTICE_KEY } from "../auth/WebsiteSession";
import { websiteApi, WEBSITE_USAGE_EVENT } from "../auth/website-session";
import { collectBrowserFingerprint } from "../auth/anti-abuse-client";
import { IconButton, PageHeader, SegmentedControl, StatusBadge } from "../../components/ui";
import { PrivacyNoticeModal } from "../../components/PrivacyNoticeModal";
import { AiModelSettingsPage } from "./AiModelSettingsPage";

interface Usage {
  grantedCny: number;
  spentCny: number;
  reservedCny: number;
  availableCny: number;
  reconciliationPending: boolean;
  platformAvailable: boolean;
  emailBindBonusCny?: number;
  trialGrant?: {
    decision: string;
    reason?: string;
  };
}

const EMAIL_BIND_BONUS_NOTICE_KEY = "clew:website-email-bind-bonus-notice";

function consumeEmailBindBonusNotice(userId: string): string {
  try {
    if (typeof sessionStorage === "undefined") return "";
    const raw = sessionStorage.getItem(EMAIL_BIND_BONUS_NOTICE_KEY);
    if (!raw) return "";
    sessionStorage.removeItem(EMAIL_BIND_BONUS_NOTICE_KEY);
    const parsed = JSON.parse(raw) as { userId?: unknown; grantedCny?: unknown };
    if (parsed.userId === userId && typeof parsed.grantedCny === "number" && Number.isFinite(parsed.grantedCny) && parsed.grantedCny > 0) {
      return `邮箱绑定成功！已获赠 ¥${parsed.grantedCny.toLocaleString("zh-CN", { maximumFractionDigits: 6 })} 首次邮箱体验额度。`;
    }
  } catch {
    // 忽略不可用的 sessionStorage
  }
  return "";
}

interface Provider {
  configured: boolean;
  source: "platform" | "personal";
  model?: string;
}

const amount = (value: number) => value.toLocaleString("zh-CN", { maximumFractionDigits: 6 });

const USAGE_NOTICE_DISMISSED_KEY = "clew:website-usage-notice-dismissed";
const USAGE_FOCUS_TTL_MS = 15_000;

function readInviteNotice(userId: string | undefined): { status: string; text: string } | null {
  if (!userId) return null;
  try {
    if (typeof sessionStorage === "undefined") return null;
    const raw = sessionStorage.getItem(WEBSITE_INVITE_NOTICE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { userId?: unknown; status?: unknown; text?: unknown };
    if (
      parsed.userId === userId
      && typeof parsed.status === "string"
      && typeof parsed.text === "string"
      && parsed.text.trim()
    ) {
      return { status: parsed.status, text: parsed.text.trim() };
    }
  } catch {
    // 忽略不可用的 sessionStorage
  }
  return null;
}

function readEmailBonusTopbarNotice(userId: string | undefined): string | null {
  if (!userId) return null;
  try {
    if (typeof sessionStorage === "undefined") return null;
    const raw = sessionStorage.getItem(WEBSITE_EMAIL_BONUS_TOPBAR_NOTICE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { userId?: unknown; text?: unknown };
    if (parsed.userId === userId && typeof parsed.text === "string" && parsed.text.trim()) {
      return parsed.text.trim();
    }
  } catch {
    // 忽略不可用的 sessionStorage
  }
  return null;
}

export function WebsiteUsageNotice() {
  const account = useWebsiteAccount();
  const location = useLocation();
  const [usage, setUsage] = useState<Usage>();
  const [provider, setProvider] = useState<Provider>();
  const [inviteNotice, setInviteNotice] = useState<{ status: string; text: string } | null>(() => readInviteNotice(account?.user.id));
  const [emailBonusNotice, setEmailBonusNotice] = useState<string | null>(() => readEmailBonusTopbarNotice(account?.user.id));
  const providerRef = useRef<Provider | undefined>(provider);
  providerRef.current = provider;
  const lastFetchedAtRef = useRef(0);
  const [dismissed, setDismissed] = useState(() => {
    try {
      return typeof sessionStorage !== "undefined" && sessionStorage.getItem(USAGE_NOTICE_DISMISSED_KEY) === "1";
    } catch {
      return false;
    }
  });

  useEffect(() => {
    if (!account) return;
    setInviteNotice(readInviteNotice(account.user.id));
    setEmailBonusNotice(readEmailBonusTopbarNotice(account.user.id));
    const syncNotices = () => {
      setInviteNotice(readInviteNotice(account.user.id));
      setEmailBonusNotice(readEmailBonusTopbarNotice(account.user.id));
    };
    window.addEventListener(WEBSITE_USAGE_EVENT, syncNotices);
    return () => window.removeEventListener(WEBSITE_USAGE_EVENT, syncNotices);
  }, [account?.user.id]);

  useEffect(() => {
    if (!account || dismissed) return;
    let live = true;
    const refresh = () => {
      lastFetchedAtRef.current = Date.now();
      void Promise.all([
        websiteApi<Usage>("/v1/account/usage"),
        websiteApi<Provider>("/v1/account/provider"),
      ])
        .then(([u, p]) => {
          if (live) {
            setUsage(u);
            setProvider(p);
          }
        })
        .catch(() => undefined);
    };
    const onFocus = () => {
      if (providerRef.current?.source === "personal") return;
      if (Date.now() - lastFetchedAtRef.current < USAGE_FOCUS_TTL_MS) return;
      refresh();
    };
    refresh();
    window.addEventListener("focus", onFocus);
    window.addEventListener(WEBSITE_USAGE_EVENT, refresh);
    return () => {
      live = false;
      window.removeEventListener("focus", onFocus);
      window.removeEventListener(WEBSITE_USAGE_EVENT, refresh);
    };
  }, [account?.user.id, dismissed]);

  if (!account) return null;
  if (inviteNotice) {
    return (
      <div className="website-usage" role="status">
        <span className="website-usage__dot" aria-hidden="true" />
        <span className="website-usage__text">{inviteNotice.text}</span>
        <IconButton
          icon="close"
          size="sm"
          aria-label="关闭邀请提示"
          onClick={() => {
            setInviteNotice(null);
            try { sessionStorage.removeItem(WEBSITE_INVITE_NOTICE_KEY); } catch { /* ignore */ }
          }}
        />
      </div>
    );
  }
  if (emailBonusNotice) {
    return (
      <div className="website-usage" role="status">
        <span className="website-usage__dot" aria-hidden="true" />
        <span className="website-usage__text">{emailBonusNotice}</span>
        <IconButton
          icon="close"
          size="sm"
          aria-label="关闭奖励提示"
          onClick={() => {
            setEmailBonusNotice(null);
            try { sessionStorage.removeItem(WEBSITE_EMAIL_BONUS_TOPBAR_NOTICE_KEY); } catch { /* ignore */ }
          }}
        />
      </div>
    );
  }
  if (!usage || provider?.source === "personal" || dismissed) return null;
  const unavailable = !usage.platformAvailable || usage.availableCny <= 0;
  if (!unavailable) return null;

  const isSettings = location.pathname === "/settings" || location.pathname.startsWith("/settings/");
  // usage 已就绪后仅以其返回的实时 platformAvailable / emailBindBonusCny 为唯一事实源，不回退陈旧的 siteRuntime。
  const bonusCny = usage.platformAvailable ? (usage.emailBindBonusCny ?? 0) : 0;
  const showBindBonusLink = account.user.guest
    && account.user.emailAvailable
    && usage.platformAvailable
    && usage.availableCny <= 0
    && bonusCny > 0;
  const noticeLead = usage.grantedCny === 0 && usage.trialGrant?.reason
    ? usage.trialGrant.reason
    : "平台免费额度暂不可用，已保存内容仍可阅读。";
  return (
    <div className="website-usage" role="status">
      <span className="website-usage__dot" aria-hidden="true" />
      <span className="website-usage__text">
        {noticeLead}{" "}
        {showBindBonusLink ? (
          <>
            <Link
              to="/settings/account"
              state={isSettings ? location.state : { backgroundLocation: location }}
            >
              绑定邮箱领取 ¥{amount(bonusCny)} 免费体验额度
            </Link>
            {" · "}
          </>
        ) : null}
        <Link
          to="/settings/providers"
          state={isSettings ? location.state : { backgroundLocation: location }}
        >
          配置个人 API Key 继续使用
        </Link>
      </span>
      <IconButton
        icon="close"
        size="sm"
        aria-label="关闭额度提示"
        onClick={() => {
          setDismissed(true);
          try {
            sessionStorage.setItem(USAGE_NOTICE_DISMISSED_KEY, "1");
          } catch {
            // 忽略禁用 sessionStorage 的环境
          }
        }}
      />
    </div>
  );
}

/** 设置弹窗「免费额度」面板（网站模式专属）。 */
export function WebsiteQuotaPanel() {
  const account = useWebsiteAccount();
  const siteRuntime = useSiteRuntime();
  const [usage, setUsage] = useState<Usage>();
  const [error, setError] = useState("");

  useEffect(() => {
    if (!account) return;
    let live = true;
    void websiteApi<Usage>("/v1/account/usage")
      .then((value) => {
        if (live) setUsage(value);
      })
      .catch((cause) => {
        if (live) setError(cause instanceof Error ? cause.message : "无法读取免费额度。");
      });
    return () => {
      live = false;
    };
  }, [account?.user.id]);

  if (!account) return null;

  const total = Math.max(usage?.grantedCny ?? 0, 0.000001);
  const spentPct = usage ? Math.min(100, (usage.spentCny / total) * 100) : 0;
  const reservedPct = usage ? Math.min(100 - spentPct, (usage.reservedCny / total) * 100) : 0;

  return (
    <div className="settings-stack">
      <section className="settings-card" aria-label="免费体验额度">
        <div className="settings-card__head">
          <div>
            <h3 className="settings-card__title">免费体验额度</h3>
            <p className="settings-card__desc">
              聊天、划词解释、章节、记忆和搜索共用额度。达到额度时会停止平台调用，已保存内容仍可阅读。
            </p>
          </div>
          {usage ? (
            <StatusBadge tone={usage.platformAvailable && usage.availableCny > 0 ? "success" : "danger"} dot>
              {usage.platformAvailable && usage.availableCny > 0 ? "可用" : "暂不可用"}
            </StatusBadge>
          ) : null}
        </div>

        {error ? (
          <p className="settings-banner settings-banner--error" role="alert">{error}</p>
        ) : !usage ? (
          <p className="settings-note" role="status">正在读取额度……</p>
        ) : (
          <>
            <div className="settings-kpi-grid">
              <div className="settings-kpi-card">
                <span className="settings-kpi-card__label">一次性赠送</span>
                <span className="settings-kpi-card__value">¥{amount(usage.grantedCny)}</span>
              </div>
              <div className="settings-kpi-card">
                <span className="settings-kpi-card__label">已使用</span>
                <span className="settings-kpi-card__value">¥{amount(usage.spentCny)}</span>
              </div>
              <div className="settings-kpi-card">
                <span className="settings-kpi-card__label">当前可用</span>
                <span className="settings-kpi-card__value">¥{amount(usage.availableCny)}</span>
              </div>
            </div>

            <div className="settings-quota-track" aria-hidden="true">
              <span className="settings-quota-track__spent" style={{ width: `${spentPct}%` }} />
              <span className="settings-quota-track__reserved" style={{ width: `${reservedPct}%` }} />
            </div>

            {usage.reservedCny > 0 ? (
              <p className="settings-banner">¥{amount(usage.reservedCny)} 正在调用或等待费用核对。</p>
            ) : null}
            {usage.reconciliationPending ? (
              <p className="settings-note">部分请求的费用待核对，仅保留这些请求的预留，剩余额度仍可使用。</p>
            ) : null}
            {!usage.platformAvailable ? (
              <p className="settings-banner settings-banner--error">平台免费调用当前未开放或全站预算已用完。</p>
            ) : null}
            {usage.grantedCny === 0 && usage.trialGrant?.reason ? (
              <p className="settings-banner" role="status">{usage.trialGrant.reason}</p>
            ) : null}
          </>
        )}

        <p className="settings-note">
          {(() => {
            const liveBonusCny = usage
              ? (usage.platformAvailable ? (usage.emailBindBonusCny ?? 0) : 0)
              : (siteRuntime.platformAvailable ? (siteRuntime.emailBindBonusCny ?? 0) : 0);
            return liveBonusCny > 0
              ? `首次邮箱注册或绑定可获赠 ¥${amount(liveBonusCny)} 免费体验额度（每个主流邮箱、账号与设备限领一次）；配置个人 API Key 后将直接使用个人连接。`
              : "当前未开放首次邮箱奖励；配置个人 API Key 后将直接使用个人连接。";
          })()}
        </p>
      </section>
    </div>
  );
}

/** 设置弹窗「账号与数据」面板（网站模式专属）。 */
export function WebsiteAccountPanel() {
  const account = useWebsiteAccount();
  const siteRuntime = useSiteRuntime();
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(() => (account ? consumeEmailBindBonusNotice(account.user.id) : ""));
  const [error, setError] = useState("");
  const [privacyOpen, setPrivacyOpen] = useState(false);

  if (!account) return null;

  async function action(run: () => Promise<void>) {
    setBusy(true);
    setMessage("");
    setError("");
    try {
      await run();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "操作失败。");
    } finally {
      setBusy(false);
    }
  }

  const deletionConfirmation = account.user.email ?? "删除";

  return (
    <div className="settings-stack">
      <section className="settings-card" aria-label="当前身份">
        <div className="settings-card__head">
          <div>
            <h3 className="settings-card__title">当前身份</h3>
            <p className="settings-card__desc">
              {account.user.guest ? "正在以访客身份体验，记录保存在当前浏览器会话关联的访客空间中。" : `已登录邮箱：${account.user.email}`}
            </p>
          </div>
          <StatusBadge tone={account.user.guest ? "muted" : "success"} dot={!account.user.guest}>
            {account.user.guest ? "访客身份" : account.user.role === "admin" ? "管理员账号" : "已绑定邮箱"}
          </StatusBadge>
        </div>

        {message ? <p className="settings-banner settings-banner--ok" role="status">{message}</p> : null}

        {!account.user.guest ? (
          <div className="settings-row__inline">
            <button
              type="button"
              className="clew-ui-btn clew-ui-btn--secondary"
              disabled={busy}
              onClick={() =>
                void action(async () => {
                  await websiteApi("/v1/auth/sign-out", "POST", {});
                  account.leave();
                })
              }
            >
              {siteRuntime.guestAccessEnabled === false ? "退出登录" : "退出登录，返回访客体验"}
            </button>
          </div>
        ) : null}
      </section>

      {account.user.guest ? <WebsiteEmailAccess /> : null}

      <section className="settings-card" aria-label="使用说明与隐私提示">
        <div className="settings-card__head">
          <div>
            <h3 className="settings-card__title">使用说明与隐私提示</h3>
            <p className="settings-card__desc">
              了解服务端对话留存、排障脱敏口径、删除与整号注销清除规则及敏感信息提示。
            </p>
          </div>
          <button
            type="button"
            className="clew-ui-btn clew-ui-btn--secondary"
            onClick={() => setPrivacyOpen(true)}
          >
            查看详情
          </button>
        </div>
      </section>

      <section className="settings-card settings-card--danger" aria-label={account.user.guest ? "删除访客数据" : "注销账号"}>
        <div className="settings-card__head">
          <div>
            <h3 className="settings-card__title">{account.user.guest ? "永久删除访客数据" : "永久注销账号"}</h3>
            <p className="settings-card__desc">
              删除会停止后台处理，移除聊天、材料、记忆、索引和个人 Key。备份中的副本最多保留 7 天，恢复时会重新应用删除记录。
            </p>
          </div>
        </div>
        <form
          className="settings-stack"
          onSubmit={(event) => {
            event.preventDefault();
            void action(async () => {
              await websiteApi("/v1/me", "DELETE", { confirmation });
              account.leave();
            });
          }}
        >
          <div className="settings-row">
            <div className="settings-row__meta">
              <label className="settings-row__label" htmlFor="account-delete-confirm">
                {account.user.guest ? "输入“删除”确认" : "输入账号邮箱确认注销"}
              </label>
              <p className="settings-row__hint">此操作不可撤销。</p>
            </div>
            <div className="settings-row__control">
              <div className="settings-row__inline">
                <input
                  id="account-delete-confirm"
                  className="settings-input"
                  style={{ flex: "1 1 200px" }}
                  type={account.user.guest ? "text" : "email"}
                  value={confirmation}
                  placeholder={deletionConfirmation}
                  autoComplete="off"
                  onChange={(event) => setConfirmation(event.target.value)}
                />
                <button
                  type="submit"
                  className="clew-ui-btn clew-ui-btn--danger"
                  disabled={busy || confirmation !== deletionConfirmation}
                >
                  {account.user.guest ? "永久删除访客数据" : "永久注销账号"}
                </button>
              </div>
            </div>
          </div>
        </form>
        {error ? <p className="settings-banner settings-banner--error" role="alert">{error}</p> : null}
      </section>

      <PrivacyNoticeModal open={privacyOpen} onClose={() => setPrivacyOpen(false)} />
    </div>
  );
}

const ACCESS_MODE_OPTIONS = [
  { value: "bind", label: "绑定邮箱保存当前记录" },
  { value: "login", label: "登录已有账号" },
] as const;

function WebsiteEmailAccess() {
  const account = useWebsiteAccount()!;
  const siteRuntime = useSiteRuntime();
  const emailBindBonusCny = siteRuntime.platformAvailable ? (siteRuntime.emailBindBonusCny ?? 0) : 0;
  const [mode, setMode] = useState<"bind" | "login">("bind");
  const [email, setEmail] = useState("");
  const [otp, setOtp] = useState("");
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      if (!sent) {
        await websiteApi(
          mode === "bind" ? "/v1/auth/email-otp/request-email-change" : "/v1/auth/email-otp/send-verification-otp",
          "POST",
          mode === "bind" ? { newEmail: email } : { email, type: "sign-in" },
        );
        setSent(true);
      } else {
        // 绑定邮箱为低频一次性表单提交：无条件懒加载采集 L2 指纹（受 3s withTimeout 兜底），避免管理台热开启首奖后陈旧 siteRuntime 漏传指纹。
        const fingerprint = mode === "bind"
          ? await collectBrowserFingerprint().catch(() => undefined)
          : undefined;
        const res = await websiteApi<{ success?: boolean; emailBindBonusCny?: number }>(
          mode === "bind" ? "/v1/auth/email-otp/change-email" : "/v1/auth/sign-in/email-otp",
          "POST",
          mode === "bind"
            ? { newEmail: email, otp, ...(fingerprint ? { fingerprint } : {}) }
            : { email, otp },
        );
        if (mode === "bind" && typeof res?.emailBindBonusCny === "number" && res.emailBindBonusCny > 0) {
          try {
            sessionStorage.setItem(
              EMAIL_BIND_BONUS_NOTICE_KEY,
              JSON.stringify({ userId: account.user.id, grantedCny: res.emailBindBonusCny }),
            );
          } catch {
            // 忽略禁用 sessionStorage 的环境
          }
          if (typeof window !== "undefined") {
            window.dispatchEvent(new Event(WEBSITE_USAGE_EVENT));
          }
        }
        account.refresh();
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "操作失败。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="settings-card" aria-label="邮箱绑定与登录">
      <div className="settings-card__head">
        <div>
          <h3 className="settings-card__title">保存记录，跨设备使用</h3>
          <p className="settings-card__desc">
            绑定邮箱后会保留当前访客记录、材料、个人 Key 和剩余额度，避免清除浏览器数据后丢失。
            {emailBindBonusCny > 0 ? `首次邮箱注册/绑定可获赠 ¥${amount(emailBindBonusCny)} 免费体验额度（每个主流邮箱、账号与设备限领一次）。` : ""}
          </p>
        </div>
      </div>

      {!account.user.emailAvailable ? (
        <p className="settings-banner" role="status">邮箱登录与绑定暂未开放，可以继续在此浏览器体验。</p>
      ) : (
        <>
          <SegmentedControl
            value={mode}
            options={ACCESS_MODE_OPTIONS}
            ariaLabel="账号操作方式"
            disabled={busy}
            onChange={(next) => {
              setMode(next);
              setSent(false);
              setOtp("");
              setError("");
            }}
          />
          {mode === "login" ? (
            <p className="settings-note">
              仅支持切换至已注册邮箱账号。当前访客记录不会自动合并；如需为当前记录创建邮箱账号，请切换至「绑定邮箱保存当前记录」。
            </p>
          ) : null}

          <form className="settings-stack" onSubmit={(event) => void submit(event)}>
            <div className="settings-rows">
              <div className="settings-row">
                <div className="settings-row__meta">
                  <label className="settings-row__label" htmlFor="website-email-input">邮箱</label>
                </div>
                <div className="settings-row__control">
                  <input
                    id="website-email-input"
                    className="settings-input"
                    type="email"
                    autoComplete="email"
                    required
                    value={email}
                    disabled={busy || sent}
                    onChange={(event) => setEmail(event.target.value)}
                  />
                </div>
              </div>

              {sent ? (
                <div className="settings-row">
                  <div className="settings-row__meta">
                    <label className="settings-row__label" htmlFor="website-otp-input">邮箱验证码</label>
                    <p className="settings-row__hint" role="status">
                      {mode === "bind" ? "验证码已发送，请查看邮箱完成绑定。" : "验证码已发送，请查看邮箱完成登录。"}
                    </p>
                  </div>
                  <div className="settings-row__control">
                    <input
                      id="website-otp-input"
                      className="settings-input settings-input--mono"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      required
                      value={otp}
                      onChange={(event) => setOtp(event.target.value)}
                    />
                  </div>
                </div>
              ) : null}
            </div>

            {error ? <p className="settings-banner settings-banner--error" role="alert">{error}</p> : null}

            <div className="settings-foot">
              <div className="settings-foot__actions">
                {sent ? (
                  <button
                    type="button"
                    className="clew-ui-btn clew-ui-btn--secondary"
                    disabled={busy}
                    onClick={() => {
                      setSent(false);
                      setOtp("");
                    }}
                  >
                    修改邮箱或重新发送
                  </button>
                ) : null}
                <button type="submit" className="clew-ui-btn clew-ui-btn--primary" disabled={busy}>
                  {busy
                    ? "请稍候……"
                    : !sent
                      ? "发送验证码"
                      : mode === "bind"
                        ? "绑定邮箱并保存记录"
                        : "登录并切换记录"}
                </button>
              </div>
            </div>
          </form>
        </>
      )}
    </section>
  );
}

/** 兼容导出：供旧直接挂载场景使用。 */
export function WebsiteAccountPage() {
  return (
    <div className="settings-standalone">
      <PageHeader eyebrow="网站账号" title="账号与模型" />
      <WebsiteAccountPanel />
      <WebsiteQuotaPanel />
      <AiModelSettingsPage />
    </div>
  );
}
