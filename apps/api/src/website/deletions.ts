import { open, readFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { WebsiteAccounts, WebsiteAccount } from "./accounts.js";
import type { WebsiteRuntimes } from "./runtimes.js";
import type { WebsiteTelemetry } from "./telemetry.js";

interface Deletion { userId: string; dataKey: string; createdAt: string }
/** Keep this append-only file when restoring an older backup. It contains no email or body. */
export class WebsiteDeletions {
  private readonly file: string;
  private queue: Promise<void> = Promise.resolve();
  constructor(
    private readonly root: string,
    private readonly accounts: WebsiteAccounts,
    private readonly runtimes: WebsiteRuntimes,
    private readonly telemetry?: Pick<WebsiteTelemetry, "deleteUserTurns">,
  ) {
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
    // 无论账号行是否已不存在或已是 deleted，均幂等清理中央审计库中的问答正文，防止恢复旧备份后正文复活。
    this.telemetry?.deleteUserTurns(record.userId);
    const account = this.accounts.get(record.userId);
    if (!account) {
      // 在线热备时间偏移下可能出现 users/<dataKey> 已落盘而 accounts.sqlite 尚未写入该行的情况：
      // 确认无其他账号占用该 data_key 后，仍幂等清除磁盘残留目录。
      const dataKeyOwner = this.accounts.database.prepare(
        "SELECT user_id FROM website_accounts WHERE data_key = ? LIMIT 1",
      ).get(record.dataKey) as { user_id: string } | undefined;
      if (!dataKeyOwner) {
        await this.runtimes.removeUser({
          userId: record.userId,
          dataKey: record.dataKey,
          role: "user",
          status: "deleted",
        });
      }
      return;
    }
    if (account.dataKey !== record.dataKey) throw new Error("Deletion journal owner mismatch");
    if (account.status === "deleted") {
      // 已彻底注销的历史记录在重启重放时仅幂等确保目录与遥测清洁，不回写 deleting 或覆盖原始 completed_at。
      await this.runtimes.removeUser(account);
      this.telemetry?.deleteUserTurns(record.userId);
      return;
    }
    this.accounts.beginDeletion(account.userId);
    try {
      await this.runtimes.removeUser(account);
      this.accounts.finishDeletion(account.userId);
    } finally {
      // 二次幂等清理：覆盖 removeUser 中止并排空在途生成任务时可能刚落入队列的终态记录，即便中途失败也不残留。
      this.telemetry?.deleteUserTurns(record.userId);
    }
  }
  async close(): Promise<void> { await this.queue; }
}
