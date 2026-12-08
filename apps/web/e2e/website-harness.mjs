import { mkdir, rm, writeFile } from "node:fs/promises";
import { resolve, relative, isAbsolute, join } from "node:path";
import { createWebsiteServer } from "../../api/dist/website/server.js";
import { normalizeMineruDocument } from "../../api/dist/document-assets.js";
const root = resolve(process.env.CLEW_WEBSITE_E2E_ROOT);
const offset = relative(resolve("e2e/.runtime"), root);
if (!offset || offset.startsWith("..") || isAbsolute(offset)) throw new Error("Website test data must stay inside e2e/.runtime");
await mkdir(root, { recursive: true });
const port = Number(process.env.CLEW_WEBSITE_E2E_PORT);
const app = await createWebsiteServer({ origin: `http://127.0.0.1:${port}`, dataRoot: root, secret: "synthetic-browser-test-secret-".repeat(3),
  production: false, host: "127.0.0.1", port, adminEmails: ["admin@example.com"], webRoot: resolve("dist"),
  platform: { apiKey: "synthetic-platform-key", model: "deepseek-flash", prices: { input: 1, cachedInput: 1, output: 1, search: 0.01 } },
}, {
  documentParser: { providerId: "mineru-local", async parse() {
    return { ...await normalizeMineruDocument({ pages: [{ blocks: [
      { type: "text", content: "Introduction" },
      { type: "image", content: [{ type: "image_body", image_path: "figure.png" }, { type: "image_caption", content: "Figure 1" }] },
      { type: "table", content: [{ type: "table_body", content: '<table><tr><th>Label</th><th>Value</th></tr><tr><td>Before <img src="inline.png"/> after</td><td>12</td></tr></table>' }] },
      { type: "text", content: "Conclusion" },
    ] }] }, "application/pdf", async () => Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1ioAAAAASUVORK5CYII=", "base64")), parser: { provider: "mineru-local", adapterVersion: 3 } };
  } },
  sendOtp: async (email, otp) => { await writeFile(join(root, `${email}.otp`), otp, { mode: 0o600 }); },
  emailOtpCooldownMs: 0,
  physicalProvider: profile => ({ name: "deepseek", defaultModel: profile.model,
    async complete() { throw new Error("Expected metered streaming"); },
    async *completeStream(request) {
      if (request.context?.purpose === "document_translation") {
        const input = JSON.parse(request.envelope.messages.findLast(message => message.role === "user").content);
        yield { type: "delta", text: JSON.stringify({ items: input.items.filter(item => !item.readOnly).map(item => ({ id: item.id, text: `译 ${item.text}` })), glossary: [] }) };
      } else if (request.responseFormat) yield { type: "delta", text: '{}' };
      else yield { type: "delta", text: "这是账号隔离测试的回答。" };
      const exhaustTrial = profile.id === "website-platform" && JSON.stringify(request.envelope ?? request.prompt).includes("耗尽免费额度");
      yield { type: "done", model: request.model, usage: { inputTokens: exhaustTrial ? 1_000_000 : 2, outputTokens: 3 } };
    },
  }),
});
app.billing.configure({
  trialCny: 1,
  totalBudgetCny: 10,
  enabled: true,
  antiAbuse: {
    enabled: true,
    requirePow: true,
    powBaseDifficulty: 4,
    powMaxDifficulty: 6,
    dedupeDeviceNonce: true,
    dedupeFingerprint: false,
    maxGrantsPerIp: 20,
    maxGrantsPerSubnet: 50,
    windowHours: 24,
  },
});
await new Promise(resolve => app.server.listen(port, "127.0.0.1", resolve));
let closing = false;
async function close() { if (closing) return; closing = true; await app.close(); await rm(root, { recursive: true, force: true }); }
process.once("SIGTERM", () => void close()); process.once("SIGINT", () => void close());
