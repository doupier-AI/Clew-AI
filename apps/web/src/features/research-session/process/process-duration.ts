import type { MessageProcessStep, ResearchTaskRecord } from "@clew/capture-contracts";

export type DurationTaskSnapshot = Pick<
  ResearchTaskRecord,
  "status" | "startedAt" | "createdAt" | "completedAt" | "updatedAt"
>;

export type TimeInterval = readonly [startMs: number, endMs: number];

export function parseTimestampMs(iso?: string): number | undefined {
  if (!iso) return undefined;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function isTaskActiveStatus(status?: ResearchTaskRecord["status"]): boolean {
  return status === "queued" || status === "streaming" || status === "running";
}

/**
 * 合并任意数量的时间区间并计算其并集总毫秒数（Interval Union）。
 * 用于避免同区间 `tool_call`+`tool_result` 重复计费以及并发工具耗时虚高。
 */
export function unionIntervalsDurationMs(intervals: readonly TimeInterval[]): number {
  if (!intervals.length) return 0;

  const sorted = intervals
    .map(([start, end]): TimeInterval => (end >= start ? [start, end] : [start, start]))
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  let total = 0;
  let [curStart, curEnd] = sorted[0]!;

  for (let i = 1; i < sorted.length; i += 1) {
    const [nextStart, nextEnd] = sorted[i]!;
    if (nextStart <= curEnd) {
      if (nextEnd > curEnd) curEnd = nextEnd;
    } else {
      total += curEnd - curStart;
      curStart = nextStart;
      curEnd = nextEnd;
    }
  }

  total += curEnd - curStart;
  return total;
}

/**
 * 计算单步耗时（毫秒）。已完成步骤使用持久化时间戳；运行中步骤在传入 `nowMs` 时返回实时耗时。
 */
export function computeStepDurationMs(
  startedAt: string,
  completedAt?: string,
  nowMs?: number,
  isRunning = false,
): number | undefined {
  const start = parseTimestampMs(startedAt);
  if (start === undefined) return undefined;

  const end = parseTimestampMs(completedAt);
  if (end !== undefined) {
    return Math.max(0, end - start);
  }

  if (isRunning && nowMs !== undefined && Number.isFinite(nowMs)) {
    return Math.max(0, nowMs - start);
  }

  return undefined;
}

/**
 * 按区间并集（Interval Union）计算整个过程阶段的活跃总耗时（毫秒）：
 * - 仅合并 `steps` 中所有过程步骤的 `[startedAt, completedAt ?? fallbackEnd]`，
 *   天然剔除跨跳空隙与正文流式输出耗时，并消除并发工具 / `tool_call`+`tool_result` 叠加翻倍；
 * - 当尚无步骤且任务处于活跃等待态时，按 `task.startedAt ?? task.createdAt` 计算等待耗时；
 * - 当任务暂停或进入终态时停止推进，基于持久化时间戳刷新可 100% 复原。
 */
export function computeActiveProcessDurationMs(
  steps: readonly MessageProcessStep[],
  task?: DurationTaskSnapshot,
  nowMs: number = Date.now(),
): number | undefined {
  const taskActive = isTaskActiveStatus(task?.status);
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();

  if (steps.length === 0) {
    if (!taskActive) return undefined;
    const taskStart = parseTimestampMs(task?.startedAt) ?? parseTimestampMs(task?.createdAt);
    if (taskStart === undefined) return undefined;
    return Math.max(0, safeNowMs - taskStart);
  }

  const taskFallbackEnd = parseTimestampMs(task?.completedAt) ?? parseTimestampMs(task?.updatedAt);
  const intervals: TimeInterval[] = [];

  for (const step of steps) {
    const start = parseTimestampMs(step.startedAt);
    if (start === undefined) continue;

    let end = parseTimestampMs(step.completedAt);
    if (end === undefined) {
      if (step.status === "running" && taskActive) {
        end = safeNowMs;
      } else {
        end = taskFallbackEnd ?? start;
      }
    }

    intervals.push([start, Math.max(start, end)]);
  }

  if (!intervals.length) return undefined;
  return unionIntervalsDurationMs(intervals);
}

/**
 * 格式化顶栏实时读秒与收起摘要总耗时（如 `<1s`、`25s`、`1m 12s`）。
 */
export function formatElapsedSeconds(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  if (ms < 1_000) return "<1s";

  const totalSeconds = Math.floor(ms / 1_000);
  if (totalSeconds < 60) return `${totalSeconds}s`;

  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    const parts = [`${hours}h`];
    if (minutes > 0) parts.push(`${minutes}m`);
    if (seconds > 0) parts.push(`${seconds}s`);
    return parts.join(" ");
  }

  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

/**
 * 格式化单步执行耗时（亚秒显示 `ms`，秒级保留至多 1 位小数，分钟级显示 `Xm Ys`）。
 */
export function formatStepDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0ms";
  if (ms < 1_000) return `${Math.max(1, Math.round(ms))}ms`;
  if (ms < 60_000) {
    return `${(ms / 1_000).toFixed(1).replace(/\.0$/, "")}s`;
  }
  return formatElapsedSeconds(ms);
}
