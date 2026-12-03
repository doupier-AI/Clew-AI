import type {
  MessageProcessStep,
  MessageToolName,
  MessageToolResultReference,
  ProcessStepArtifact,
  ProcessStepCategory,
  ProcessStepChecklistItem,
  ProcessStepDisplay,
} from "@clew/capture-contracts";
import { parseTimestampMs } from "./process-duration";

export type ReasoningStepRecord = Extract<MessageProcessStep, { kind: "reasoning" }>;
export type CommentaryStepRecord = Extract<MessageProcessStep, { kind: "commentary" }>;
export type ToolCallStepRecord = Extract<MessageProcessStep, { kind: "tool_call" }>;
export type ToolResultStepRecord = Extract<MessageProcessStep, { kind: "tool_result" }>;
export type StageStepRecord = Extract<MessageProcessStep, { kind: "stage" }>;

export interface ReasoningTimelineEntry {
  readonly id: string;
  readonly seq: number;
  readonly kind: "reasoning";
  readonly reasoningKind: ReasoningStepRecord["reasoningKind"];
  readonly text: string;
  readonly status: ReasoningStepRecord["status"];
  readonly category: ProcessStepCategory;
  readonly display?: ProcessStepDisplay;
  readonly startedAt: string;
  readonly completedAt?: string;
  readonly sourceStep: ReasoningStepRecord;
}

export interface CommentaryTimelineEntry {
  readonly id: string;
  readonly seq: number;
  readonly kind: "commentary";
  readonly text: string;
  readonly status: CommentaryStepRecord["status"];
  readonly category: ProcessStepCategory;
  readonly display?: ProcessStepDisplay;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly sourceStep: CommentaryStepRecord;
}

export type ActionTimelineStatus = "running" | "completed" | "failed" | "stopped" | "empty";

export interface ActionTimelineEntry {
  readonly id: string;
  readonly seq: number;
  readonly kind: "action";
  readonly toolCallId: string;
  readonly toolName: MessageToolName;
  readonly label: string;
  readonly completedLabel: string;
  readonly argSummary?: string;
  readonly resultSummary?: string;
  readonly status: ActionTimelineStatus;
  readonly itemCount?: number;
  readonly references: readonly MessageToolResultReference[];
  readonly artifacts: readonly ProcessStepArtifact[];
  readonly category: ProcessStepCategory;
  readonly display?: ProcessStepDisplay;
  readonly startedAt: string;
  readonly completedAt?: string;
  readonly callStep?: ToolCallStepRecord;
  readonly resultStep?: ToolResultStepRecord;
}

export interface StageTimelineEntry {
  readonly id: string;
  readonly seq: number;
  readonly kind: "stage";
  readonly stageKey?: string;
  readonly title: string;
  readonly summary?: string;
  readonly text?: string;
  readonly status: StageStepRecord["status"];
  readonly items: readonly ProcessStepChecklistItem[];
  readonly references: readonly MessageToolResultReference[];
  readonly artifacts: readonly ProcessStepArtifact[];
  readonly category: ProcessStepCategory;
  readonly display?: ProcessStepDisplay;
  readonly data?: Record<string, unknown>;
  readonly startedAt: string;
  readonly completedAt?: string;
  readonly sourceStep: StageStepRecord;
}

export type ProcessTimelineEntry =
  | ReasoningTimelineEntry
  | CommentaryTimelineEntry
  | ActionTimelineEntry
  | StageTimelineEntry;

interface MutableActionAccumulator {
  id: string;
  seq: number;
  toolCallId: string;
  toolName: MessageToolName;
  callStep?: ToolCallStepRecord;
  resultStep?: ToolResultStepRecord;
}

function nonEmptyTrimmed(value?: string): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function mergeProcessDisplay(
  callDisplay?: ProcessStepDisplay,
  resultDisplay?: ProcessStepDisplay,
): ProcessStepDisplay | undefined {
  if (!callDisplay && !resultDisplay) return undefined;
  if (!callDisplay) return { ...resultDisplay! };
  if (!resultDisplay) return { ...callDisplay };
  return {
    ...callDisplay,
    ...resultDisplay,
    category: resultDisplay.category ?? callDisplay.category,
    activeLabel: nonEmptyTrimmed(resultDisplay.activeLabel) ?? callDisplay.activeLabel,
    completedLabel: nonEmptyTrimmed(resultDisplay.completedLabel) ?? nonEmptyTrimmed(callDisplay.completedLabel),
    icon: nonEmptyTrimmed(resultDisplay.icon) ?? nonEmptyTrimmed(callDisplay.icon),
    detail: nonEmptyTrimmed(resultDisplay.detail) ?? nonEmptyTrimmed(callDisplay.detail),
    unit: nonEmptyTrimmed(resultDisplay.unit) ?? nonEmptyTrimmed(callDisplay.unit),
    progress: resultDisplay.progress ?? callDisplay.progress,
  };
}

function pickEarlierIso(a?: string, b?: string): string {
  if (!a) return b ?? "";
  if (!b) return a;
  const aMs = parseTimestampMs(a);
  const bMs = parseTimestampMs(b);
  if (aMs !== undefined && bMs !== undefined) {
    return aMs <= bMs ? a : b;
  }
  return a;
}

function pickLaterIso(a?: string, b?: string): string | undefined {
  if (!a) return b;
  if (!b) return a;
  const aMs = parseTimestampMs(a);
  const bMs = parseTimestampMs(b);
  if (aMs !== undefined && bMs !== undefined) {
    return aMs >= bMs ? a : b;
  }
  return b;
}

function finalizeActionEntry(acc: MutableActionAccumulator): ActionTimelineEntry {
  const { callStep, resultStep } = acc;
  const display = mergeProcessDisplay(callStep?.display, resultStep?.display);
  const activeLabel =
    nonEmptyTrimmed(display?.activeLabel)
    ?? nonEmptyTrimmed(callStep?.label)
    ?? acc.toolName;
  const completedLabel =
    nonEmptyTrimmed(display?.completedLabel)
    ?? activeLabel;
  const argSummary =
    nonEmptyTrimmed(callStep?.summary)
    ?? nonEmptyTrimmed(callStep?.display?.detail)
    ?? nonEmptyTrimmed(resultStep?.display?.detail);
  const resultSummary = nonEmptyTrimmed(resultStep?.summary);
  const status: ActionTimelineStatus = resultStep
    ? resultStep.status
    : (callStep?.status ?? "completed");
  const startedAt = pickEarlierIso(callStep?.startedAt, resultStep?.startedAt);
  const completedAt = pickLaterIso(callStep?.completedAt, resultStep?.completedAt);

  return {
    id: acc.id,
    seq: acc.seq,
    kind: "action",
    toolCallId: acc.toolCallId,
    toolName: acc.toolName,
    label: activeLabel,
    completedLabel,
    ...(argSummary !== undefined ? { argSummary } : {}),
    ...(resultSummary !== undefined ? { resultSummary } : {}),
    status,
    ...(resultStep?.itemCount !== undefined ? { itemCount: resultStep.itemCount } : {}),
    references: resultStep?.references ?? [],
    artifacts: resultStep?.artifacts ?? [],
    category: display?.category ?? "custom",
    ...(display ? { display } : {}),
    startedAt,
    ...(completedAt !== undefined ? { completedAt } : {}),
    ...(callStep ? { callStep } : {}),
    ...(resultStep ? { resultStep } : {}),
  };
}

/**
 * 将持久化 / SSE 原始 `MessageProcessStep[]` 归一化为按真实时间顺序排列的时间线条目：
 * - 具有相同非空 `toolCallId` 的 `tool_call` 与 `tool_result` 合并为单条可演进 `action` 项，
 *   保留首次出现位置、`seq` 与稳定 `id`；
 * - 兼容孤立 `tool_result`、尚未返回的 `tool_call` 与乱序输入；
 * - `reasoning`、`commentary`、`stage` 按原始顺序保留，不修改输入数组。
 */
export function normalizeProcessTimeline(
  steps: readonly MessageProcessStep[],
): ProcessTimelineEntry[] {
  if (!steps.length) return [];

  const ordered = steps.slice().sort((a, b) => a.seq - b.seq);
  const slots: Array<
    | { readonly type: "entry"; readonly entry: ProcessTimelineEntry }
    | { readonly type: "action"; readonly acc: MutableActionAccumulator }
  > = [];
  const actionByCallId = new Map<string, MutableActionAccumulator>();

  for (const step of ordered) {
    switch (step.kind) {
      case "reasoning": {
        slots.push({
          type: "entry",
          entry: {
            id: step.id,
            seq: step.seq,
            kind: "reasoning",
            reasoningKind: step.reasoningKind,
            text: step.text,
            status: step.status,
            category: step.display?.category ?? "thinking",
            ...(step.display ? { display: step.display } : {}),
            startedAt: step.startedAt,
            ...(step.completedAt !== undefined ? { completedAt: step.completedAt } : {}),
            sourceStep: step,
          },
        });
        break;
      }

      case "commentary": {
        slots.push({
          type: "entry",
          entry: {
            id: step.id,
            seq: step.seq,
            kind: "commentary",
            text: step.text,
            status: step.status,
            category: step.display?.category ?? "commentary",
            ...(step.display ? { display: step.display } : {}),
            startedAt: step.startedAt,
            completedAt: step.completedAt,
            sourceStep: step,
          },
        });
        break;
      }

      case "tool_call": {
        const key = step.toolCallId.trim();
        const existing = key ? actionByCallId.get(key) : undefined;
        if (existing) {
          existing.callStep = step;
          existing.toolName = step.toolName;
          if (step.seq < existing.seq) {
            existing.seq = step.seq;
            existing.id = step.id;
          }
        } else {
          const acc: MutableActionAccumulator = {
            id: step.id,
            seq: step.seq,
            toolCallId: step.toolCallId,
            toolName: step.toolName,
            callStep: step,
          };
          if (key) actionByCallId.set(key, acc);
          slots.push({ type: "action", acc });
        }
        break;
      }

      case "tool_result": {
        const key = step.toolCallId.trim();
        const existing = key ? actionByCallId.get(key) : undefined;
        if (existing) {
          existing.resultStep = step;
          if (!existing.toolName) existing.toolName = step.toolName;
        } else {
          const acc: MutableActionAccumulator = {
            id: step.id,
            seq: step.seq,
            toolCallId: step.toolCallId,
            toolName: step.toolName,
            resultStep: step,
          };
          if (key) actionByCallId.set(key, acc);
          slots.push({ type: "action", acc });
        }
        break;
      }

      case "stage": {
        slots.push({
          type: "entry",
          entry: {
            id: step.id,
            seq: step.seq,
            kind: "stage",
            ...(step.stageKey !== undefined ? { stageKey: step.stageKey } : {}),
            title: step.title,
            ...(step.summary !== undefined ? { summary: step.summary } : {}),
            ...(step.text !== undefined ? { text: step.text } : {}),
            status: step.status,
            items: step.items ?? [],
            references: step.references ?? [],
            artifacts: step.artifacts ?? [],
            category: step.display?.category ?? "custom",
            ...(step.display ? { display: step.display } : {}),
            ...(step.data ? { data: step.data } : {}),
            startedAt: step.startedAt,
            ...(step.completedAt !== undefined ? { completedAt: step.completedAt } : {}),
            sourceStep: step,
          },
        });
        break;
      }
    }
  }

  return slots.map((slot) => (slot.type === "action" ? finalizeActionEntry(slot.acc) : slot.entry));
}
