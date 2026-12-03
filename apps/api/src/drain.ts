import { setTimeout } from "node:timers/promises";
/** Wait for owned work to finish; no timeout that could close SQLite under a writer. */
export async function waitForIdle(busy: () => boolean): Promise<void> {
  while (busy()) await setTimeout(10);
}
