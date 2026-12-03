import type { ResearchTaskRecord } from "@clew/capture-contracts";

export interface DirectChatTimeContext {
  /** The submission instant that anchors relative time for this attempt. */
  frozenAt: string;
  /** The effective server IANA zone used to turn the instant into a calendar date. */
  timeZone: string;
  /** YYYY-MM-DD in the effective server zone. */
  date: string;
  /** YYYY-MM-DD HH:mm:ss in the effective server zone. */
  dateTime: string;
}

function effectiveTimeZone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (zone) return zone;
  } catch {
    // A Node runtime with incomplete ICU data still has a deterministic UTC fallback.
  }
  return "UTC";
}

function validInstant(value: string | undefined): Date | undefined {
  if (!value) return undefined;
  const instant = new Date(value);
  return Number.isNaN(instant.getTime()) ? undefined : instant;
}

function dateParts(instant: Date, timeZone: string): Record<string, string> {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(instant);
  return Object.fromEntries(parts.filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
}

/**
 * Relative-time interpretation is anchored to the instant frozen with a chat
 * submission, never to the model's training cutoff or task execution time.
 */
export function resolveDirectChatTimeContext(
  task: Pick<ResearchTaskRecord, "createdAt" | "executionIntent">,
  requestedTimeZone = effectiveTimeZone(),
): DirectChatTimeContext {
  const frozenAt = task.executionIntent?.frozenAt ?? task.createdAt;
  const instant = validInstant(frozenAt);
  if (!instant) throw new Error("Direct chat task has no valid frozen submission time");

  let timeZone = requestedTimeZone;
  let parts: Record<string, string>;
  try {
    parts = dateParts(instant, timeZone);
  } catch {
    timeZone = "UTC";
    parts = dateParts(instant, timeZone);
  }
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  return {
    frozenAt: instant.toISOString(),
    timeZone,
    date,
    dateTime: `${date} ${parts.hour}:${parts.minute}:${parts.second}`,
  };
}

export function defaultServerTimeZone(): string {
  return effectiveTimeZone();
}

export function formatFrozenSubmissionTimestamp(iso: string, requestedTimeZone?: string): string {
  const instant = validInstant(iso);
  if (!instant) return iso;
  let timeZone = requestedTimeZone || effectiveTimeZone();
  let parts: Record<string, string>;
  try {
    parts = dateParts(instant, timeZone);
  } catch {
    timeZone = "UTC";
    parts = dateParts(instant, timeZone);
  }
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second} ${timeZone}`;
}

export function directChatTimeInstruction(context: DirectChatTimeContext): string {
  return [
    `时间基准（由 Clew 服务端在提交时冻结）：${context.dateTime}（${context.timeZone}）。`,
    "把“今天、现在、近期、最近、今年、最新、即将”等相对时间按此基准解释，不要依据训练数据猜测当前日期。",
    "时间敏感回答应使用绝对日期；联网时只采用能够支持目标时间窗口的资料，资料不足时如实说明，不得把旧资料称为近期。",
  ].join("");
}

const CHINESE_RELATIVE_TIME = /今天|今日|现在|目前|当下|近期|最近|近来|今年|最新|即将|刚刚|本周|这周|本月|这个月|明天|昨日|昨天|明日/u;
const ENGLISH_RELATIVE_TIME = /\b(?:today|now|current(?:ly)?|recent(?:ly)?|latest|upcoming|this\s+(?:year|week|month)|last\s+(?:year|week|month)|yesterday|tomorrow)\b/i;

/** A small deterministic trigger, deliberately not a query-planning or NLP step. */
export function hasRelativeTimeExpression(text: string): boolean {
  return CHINESE_RELATIVE_TIME.test(text) || ENGLISH_RELATIVE_TIME.test(text);
}
