import { defineConfig, devices } from "@playwright/test";
import { resolve } from "node:path";
const port = Number(process.env.CLEW_WEBSITE_E2E_PORT ?? "43281");
const root = process.env.CLEW_WEBSITE_E2E_ROOT ?? resolve("e2e/.runtime", `website-${process.pid}`);
process.env.CLEW_WEBSITE_E2E_ROOT = root;
export default defineConfig({
  testDir: "./e2e", testMatch: "website.spec.ts", retries: 0, workers: 1,
  use: { ...devices["Desktop Chrome"], baseURL: `http://127.0.0.1:${port}`, trace: "retain-on-failure" },
  outputDir: "test-results-website",
  webServer: { command: "node e2e/website-harness.mjs", url: `http://127.0.0.1:${port}/health`, reuseExistingServer: false,
    env: { CLEW_WEBSITE_E2E_ROOT: root, CLEW_WEBSITE_E2E_PORT: String(port) } },
});
