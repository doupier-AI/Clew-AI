import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PORT_BASE = Number(process.env.E2E_PORT_BASE ?? "43211");
const SHUTDOWN_TIMEOUT_MS = 10_000;
const runtimeDir = join(dirname(fileURLToPath(import.meta.url)), ".runtime");

function selectedServerOffsets(): number[] {
  const raw = process.env.E2E_SERVER_OFFSETS ?? "0,1,2,3,4,5,6";
  const offsets = raw.split(",").filter(Boolean).map(Number);
  if (offsets.length === 0 || offsets.some((offset) => !Number.isInteger(offset) || offset < 0 || offset > 6)) {
    throw new Error(`Invalid E2E_SERVER_OFFSETS: ${raw}`);
  }
  return offsets;
}

async function waitUntilUnavailable(url: string): Promise<void> {
  const deadline = Date.now() + SHUTDOWN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      await fetch(url, { signal: AbortSignal.timeout(500) });
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`E2E server did not close within ${SHUTDOWN_TIMEOUT_MS}ms: ${url}`);
}

async function shutdownServer(port: number, token: string): Promise<void> {
  const controlEndpoint = (
    await readFile(join(runtimeDir, `control-endpoint-${port}.txt`), "utf8")
  ).trim();
  const shutdownEndpoint = `${controlEndpoint}/__e2e/shutdown`;
  const response = await fetch(shutdownEndpoint, {
    method: "POST",
    headers: { "x-e2e-shutdown-token": token },
    signal: AbortSignal.timeout(2_000),
  });
  if (!response.ok) {
    throw new Error(`E2E shutdown request failed for port ${port}: HTTP ${response.status}`);
  }
  await waitUntilUnavailable(`http://127.0.0.1:${port}/health`);
}

export default function globalSetup(): () => Promise<void> {
  const token = process.env.E2E_SHUTDOWN_TOKEN;
  if (!token) throw new Error("E2E_SHUTDOWN_TOKEN is required");

  return async () => {
    await Promise.all(
      selectedServerOffsets().map((offset) => shutdownServer(PORT_BASE + offset, token)),
    );
  };
}
