import { execFileSync } from "node:child_process";
import { EnvHttpProxyAgent, type Dispatcher } from "undici";

/** Read existing settings; never change the machine's proxy or global dispatcher. */
function windowsProxy(): string | undefined {
  if (process.platform !== "win32") return undefined;
  try {
    const settings = execFileSync("reg.exe", ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
      { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    if (!/ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(settings)) return undefined;
    const raw = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(settings)?.[1]?.trim();
    if (!raw) return undefined;
    const endpoint = raw.includes("=") ? raw.split(";").find((entry) => /^https=/i.test(entry.trim()))?.trim().slice(6) : raw;
    if (!endpoint) return undefined;
    const url = new URL(endpoint.includes("://") ? endpoint : `http://${endpoint}`);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : undefined;
  } catch { return undefined; }
}

export function createChatGptPlanTransport(): { fetchImpl: typeof fetch; close: () => Promise<void> } {
  const explicitProxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || process.env.ALL_PROXY || process.env.all_proxy;
  const systemProxy = explicitProxy ? undefined : windowsProxy();
  const dispatcher: Dispatcher | undefined = explicitProxy || systemProxy ? new EnvHttpProxyAgent({
    ...(systemProxy ? { httpProxy: systemProxy, httpsProxy: systemProxy } : {}),
    ...(process.env.ALL_PROXY || process.env.all_proxy ? { httpsProxy: process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY || process.env.all_proxy } : {}),
  }) : undefined;
  return {
    fetchImpl: (input, init) => globalThis.fetch(input, { ...init, ...(dispatcher ? { dispatcher } : {}) } as RequestInit),
    close: async () => { await dispatcher?.close(); },
  };
}
