import { open, readFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { WebsiteAccounts, WebsiteAccount } from "./accounts.js";
import type { WebsiteRuntimes } from "./runtimes.js";

interface Deletion { userId: string; dataKey: string; createdAt: string }
/** Keep this append-only file when restoring an older backup. It contains no email or body. */
export class WebsiteDeletions {
  private readonly file: string;
  private queue: Promise<void> = Promise.resolve();
  constructor(private readonly root: string, private readonly accounts: WebsiteAccounts, private readonly runtimes: WebsiteRuntimes) {
    this.file = join(root, "deletions.jsonl");
  }
  async remove(account: WebsiteAccount): Promise<void> {
    const record: Deletion = { userId: account.userId, dataKey: account.dataKey, createdAt: new Date().toISOString() };
    const pending = this.queue.then(async () => {
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      const file = await open(this.file, "a", 0o600);
      try { await file.writeFile(`${JSON.stringify(record)}\n`); await file.sync(); } finally { await file.close(); }
      await this.apply(record);
    });
    this.queue = pending.catch(() => undefined);
    return pending;
  }
  async recover(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const data = await readFile(this.file, "utf8").catch(error => { if (error.code === "ENOENT") return ""; throw error; });
    for (const line of data.split("\n").filter(Boolean)) {
      // A damaged journal must be repaired explicitly; never restore possibly deleted content silently.
      const record = JSON.parse(line) as Deletion;
      // Older journals may also contain an email digest; owner IDs remain stable.
      if (typeof record.userId !== "string" || typeof record.dataKey !== "string" || typeof record.createdAt !== "string") throw new Error("Invalid deletion journal");
      await this.apply(record);
    }
  }
  private async apply(record: Deletion): Promise<void> {
    this.accounts.database.prepare("INSERT OR IGNORE INTO website_claims VALUES (?,?)").run(record.userId, record.createdAt);
    const account = this.accounts.get(record.userId);
    if (!account) return;
    if (account.dataKey !== record.dataKey) throw new Error("Deletion journal owner mismatch");
    this.accounts.beginDeletion(account.userId);
    await this.runtimes.removeUser(account);
    this.accounts.finishDeletion(account.userId);
  }
  async close(): Promise<void> { await this.queue; }
}
