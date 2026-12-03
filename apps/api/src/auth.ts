import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { ClewStore } from "./store.js";

export class LocalAuth {
  constructor(private readonly store: ClewStore) {}

  async registerTrustedToken(token: string, name = "Clew Desktop"): Promise<void> {
    await this.store.saveClientToken(randomUUID(), name, hashToken(token), new Date().toISOString());
  }

  async createBrowserSession(): Promise<string> {
    const token = randomBytes(32).toString("base64url");
    await this.registerTrustedToken(token, "Clew browser");
    return token;
  }

  isAuthorized(token: string | undefined): boolean {
    return Boolean(token && this.store.hasClientToken(hashToken(token)));
  }
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
