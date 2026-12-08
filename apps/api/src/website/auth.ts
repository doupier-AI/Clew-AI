import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { anonymous, emailOTP } from "better-auth/plugins";
import { parseCookies, setRequestCookie } from "better-auth/cookies";
import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import nodemailer from "nodemailer";
import type { WebsiteConfig } from "./config.js";
import type { WebsiteSecrets } from "./crypto.js";

export type SendWebsiteOtp = (email: string, otp: string) => Promise<void>;

export async function createWebsiteAuth(database: DatabaseSync, config: WebsiteConfig, secrets: WebsiteSecrets, sendOtp?: SendWebsiteOtp) {
  // Persist with the database: ports, working directories and restores must not
  // change browser identity. Separate databases must not overwrite each other.
  database.prepare("INSERT OR IGNORE INTO website_settings(key,value) VALUES ('auth_cookie_namespace',?)").run(randomUUID());
  const namespace = (database.prepare("SELECT value FROM website_settings WHERE key='auth_cookie_namespace'").get() as { value: string }).value;
  const delivery = new AsyncLocalStorage<{ failed: boolean }>();
  const transport = config.smtp ? nodemailer.createTransport({ host: config.smtp.host, port: config.smtp.port, secure: config.smtp.secure,
    ...(config.smtp.user ? { auth: { user: config.smtp.user, pass: config.smtp.pass } } : {}) }) : undefined;
  const auth = betterAuth({
    appName: "Clew", baseURL: config.origin, basePath: "/v1/auth", database,
    secret: secrets.derive("authentication").toString("base64url"), trustedOrigins: [config.origin],
    advanced: {
      cookiePrefix: `clew-${namespace}`,
      useSecureCookies: config.origin.startsWith("https:"),
      database: { generateId: () => randomUUID() },
      ipAddress: {
        ipAddressHeaders: ["x-clew-client-ip", "x-forwarded-for"],
        ...(config.trustedProxies?.length ? { trustedProxies: config.trustedProxies } : {}),
      },
    },
    // Guests have no login step to renew an expired identity. Keep a persistent,
    // renewable browser session; clearing browser data still loses guest access.
    session: { expiresIn: 365 * 24 * 60 * 60, cookieCache: { enabled: false } },
    rateLimit: {
      storage: "database",
      ...(config.production ? { enabled: true } : {}),
      customRules: {
        "/sign-in/anonymous": { window: 60, max: 30 },
        "/sign-in/email-otp": { window: 60, max: 15 },
        "/email-otp/send-verification-otp": { window: 60, max: 10 },
      },
    },
    logger: { disabled: true },
    plugins: [anonymous({ disableDeleteAnonymousUser: true }), emailOTP({
      storeOTP: "hashed", disableSignUp: false, changeEmail: { enabled: true },
      async sendVerificationOTP({ email, otp }) {
        try {
          if (sendOtp) { await sendOtp(email, otp); return; }
          if (!transport || !config.smtp) throw new Error("Email delivery is not configured");
          await transport.sendMail({ from: config.smtp.from, to: email, subject: "Clew 邮箱验证码",
            text: `你的 Clew 邮箱验证码是 ${otp}。请勿转发给其他人。如非本人操作，请忽略这封邮件。` });
        } catch (error) {
          const current = delivery.getStore();
          if (current) current.failed = true;
          throw error;
        }
      },
    })],
  });
  await (await getMigrations(auth.options)).runMigrations();
  const { authCookies } = await auth.$context;
  async function getSession(headers: Headers) {
    const cookies = parseCookies(headers.get("cookie") ?? "");
    const secure = config.origin.startsWith("https:");
    const legacyPrefix = `${secure ? "__Secure-" : ""}better-auth.`;
    const legacyToken = cookies.get(`${legacyPrefix}session_token`);
    const migrating = !cookies.has(authCookies.sessionToken.name) && Boolean(legacyToken);
    const requestHeaders = new Headers(headers);
    if (migrating) {
      // Cookie signatures bind the token, not its name. Better Auth still checks
      // the signature, the stored session and expiry before we issue a new name.
      setRequestCookie(requestHeaders, authCookies.sessionToken.name, legacyToken!);
      const remember = cookies.get(`${legacyPrefix}dont_remember`);
      if (remember) setRequestCookie(requestHeaders, authCookies.dontRememberToken.name, remember);
    }
    const result = await auth.api.getSession({ headers: requestHeaders, returnHeaders: true });
    if (migrating && result.response) {
      const attributes = `; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
      const remember = cookies.get(`${legacyPrefix}dont_remember`);
      if (!result.headers.getSetCookie().some(value => value.startsWith(`${authCookies.sessionToken.name}=`))) {
        const remaining = Math.max(0, Math.floor((result.response.session.expiresAt.getTime() - Date.now()) / 1000));
        result.headers.append("set-cookie", `${authCookies.sessionToken.name}=${encodeURIComponent(legacyToken!)}${attributes}${remember ? "" : `; Max-Age=${remaining}`}`);
      }
      if (remember) result.headers.append("set-cookie", `${authCookies.dontRememberToken.name}=${encodeURIComponent(remember)}${attributes}`);
    }
    // Never clear or rewrite the shared legacy cookie: another old instance may
    // still own it. An invalid scoped cookie must not fall back to an old login.
    return { ...result, requestHeaders: migrating && !result.response ? headers : requestHeaders };
  }
  return { ...auth, getSession, handler: (request: Request) => delivery.run({ failed: false }, async () => {
    const result = await auth.handler(request);
    // Better Auth catches delivery callback failures. Surface them to the caller
    // so a failed SMTP request cannot become a successful "email sent" response.
    return delivery.getStore()?.failed ? Response.json({ error: "email_delivery_failed" }, { status: 503 }) : result;
  }) };
}
