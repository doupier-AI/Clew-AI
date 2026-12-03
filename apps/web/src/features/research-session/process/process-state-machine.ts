import { useEffect, useRef, useState } from "react";
import type { MessageProcessStep, ResearchTaskRecord } from "@clew/capture-contracts";
import type { IconName } from "../../../components/ui/Icon";
import {
  computeActiveProcessDurationMs,
  formatElapsedSeconds,
  isTaskActiveStatus,
} from "./process-duration";
import { resolveProcessIconName } from "./process-icons";
import {
  normalizeProcessTimeline,
  type ActionTimelineEntry,
  type ProcessTimelineEntry,
  type ReasoningTimelineEntry,
  type StageTimelineEntry,
} from "./process-normalizer";
import { extractLiveReasoningHeading } from "./reasoning-heading";

export type ProcessHeaderPhase = "waiting" | "active" | "settled";

export type ProcessIconSpec =
  | { readonly kind: "spinner" }
  | { readonly kind: "icon"; readonly name: IconName };

export interface ProcessHeaderModel {
  readonly phase: ProcessHeaderPhase;
  readonly icon: ProcessIconSpec;
  readonly shimmer: boolean;
  readonly primaryLabel: string;
  readonly secondaryDetail?: string;
  readonly elapsedMs?: number;
  readonly collapsedSummary: string;
  readonly hasActiveStep: boolean;
}

export interface DeriveProcessHeaderInput {
  readonly steps: readonly MessageProcessStep[];
  readonly timeline?: readonly ProcessTimelineEntry[];
  readonly task?: ResearchTaskRecord;
  readonly hasBodyContent: boolean;
  readonly nowMs?: number;
}

function nonEmpty(value?: string): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function formatProgress(progress?: { current: number; total?: number }): string | undefined {
  if (!progress || !Number.isFinite(progress.current)) return undefined;
  if (progress.total !== undefined && Number.isFinite(progress.total)) {
    return `${progress.current}/${progress.total}`;
  }
  return `${progress.current}`;
}

function resolveRunningEntryLabel(entry: ActionTimelineEntry | StageTimelineEntry): string {
  if (entry.kind === "action") {
    return nonEmpty(entry.display?.activeLabel) ?? nonEmpty(entry.label) ?? entry.toolName;
  }
  return nonEmpty(entry.display?.activeLabel) ?? nonEmpty(entry.title) ?? "处理中";
}

function resolveRunningEntryDetail(entry: ActionTimelineEntry | StageTimelineEntry): string | undefined {
  const progressText = formatProgress(entry.display?.progress);
  let detailText: string | undefined;

  if (entry.kind === "action") {
    detailText = nonEmpty(entry.display?.detail) ?? nonEmpty(entry.argSummary);
  } else {
    const activeChecklistItem = entry.items.find((item) => item.status === "running");
    detailText =
      nonEmpty(entry.display?.detail)
      ?? nonEmpty(activeChecklistItem?.label)
      ?? nonEmpty(entry.summary);
  }

  if (detailText && progressText) return `${detailText} (${progressText})`;
  return detailText ?? progressText;
}

function resolveSettledIcon(
  timeline: readonly ProcessTimelineEntry[],
  taskStatus?: ResearchTaskRecord["status"],
): ProcessIconSpec {
  if (taskStatus === "failed") return { kind: "icon", name: "alert" };
  if (taskStatus === "paused") return { kind: "icon", name: "pause" };
  if (timeline.some((entry) => entry.kind === "reasoning")) {
    return { kind: "icon", name: "lightbulb" };
  }
  const firstActionOrStage = timeline.find(
    (entry): entry is ActionTimelineEntry | StageTimelineEntry =>
      entry.kind === "action" || entry.kind === "stage",
  );
  if (firstActionOrStage) {
    return {
      kind: "icon",
      name: resolveProcessIconName(firstActionOrStage.display?.icon, firstActionOrStage.category),
    };
  }
  if (timeline.some((entry) => entry.kind === "commentary")) {
    return { kind: "icon", name: "quote" };
  }
  return { kind: "icon", name: "check" };
}

/**
 * 基于归一化时间线与区间并集耗时构造单行收起摘要：
 * - 有思考：`已思考 18s · 联网检索 3 条 · 查阅脑云 2 条`
 * - 纯工具无思考：`联网检索 3 条 · 4s`
 * - 含开放 `stage` 项：按 `display.completedLabel ?? title` 自动汇总
 * - 暂停 / 停止 / 失败追加对应终态词
 */
export function buildCollapsedSummary(
  timeline: readonly ProcessTimelineEntry[],
  elapsedMs: number | undefined,
  taskStatus?: ResearchTaskRecord["status"],
): string {
  const parts: string[] = [];
  const hasReasoning = timeline.some((entry) => entry.kind === "reasoning");
  const formattedElapsed =
    elapsedMs !== undefined && elapsedMs > 0 ? formatElapsedSeconds(elapsedMs) : undefined;

  if (hasReasoning) {
    parts.push(formattedElapsed ? `已思考 ${formattedElapsed}` : "已思考");
  }

  // 按首次出现顺序聚合动作步骤（零硬编码工具表，未知工具完全自描述）。
  interface ActionGroup {
    label: string;
    unit: string;
    calls: number;
    items: number;
  }
  const actionGroups = new Map<string, ActionGroup>();
  for (const entry of timeline) {
    if (entry.kind !== "action") continue;
    const key = entry.toolName;
    const existing = actionGroups.get(key);
    const entryItems = entry.itemCount !== undefined ? entry.itemCount : entry.references.length;
    if (existing) {
      existing.calls += 1;
      existing.items += Math.max(0, entryItems);
    } else {
      actionGroups.set(key, {
        label: entry.completedLabel,
        unit: nonEmpty(entry.display?.unit) ?? "项",
        calls: 1,
        items: Math.max(0, entryItems),
      });
    }
  }

  for (const group of actionGroups.values()) {
    if (group.items > 0) {
      parts.push(`${group.label} ${group.items} ${group.unit}`);
    } else if (group.calls > 1) {
      parts.push(`${group.label} ${group.calls} 次`);
    } else {
      parts.push(group.label);
    }
  }

  // 按首次出现顺序聚合开放扩展 `stage` 步骤。
  interface StageGroup {
    label: string;
    count: number;
  }
  const stageGroups = new Map<string, StageGroup>();
  for (const entry of timeline) {
    if (entry.kind !== "stage") continue;
    const label =
      nonEmpty(entry.display?.completedLabel)
      ?? nonEmpty(entry.title)
      ?? nonEmpty(entry.display?.activeLabel)
      ?? "扩展步骤";
    const key = nonEmpty(entry.stageKey) ?? label;
    const existing = stageGroups.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      stageGroups.set(key, { label, count: 1 });
    }
  }

  for (const group of stageGroups.values()) {
    parts.push(group.count > 1 ? `${group.label} ${group.count} 次` : group.label);
  }

  if (!parts.length && timeline.some((entry) => entry.kind === "commentary")) {
    parts.push("过程说明");
  }

  if (!hasReasoning && parts.length > 0 && formattedElapsed) {
    parts.push(formattedElapsed);
  }

  if (!parts.length) {
    parts.push("处理过程");
    if (formattedElapsed) parts.push(formattedElapsed);
  }

  if (taskStatus === "paused") parts.push("已暂停");
  else if (taskStatus === "stopped") parts.push("已停止");
  else if (taskStatus === "failed") parts.push("失败");

  return parts.join(" · ");
}

/**
 * 纯函数顶栏状态机引擎：驱动主副双槽顶栏、旋转点环 / 语义图标、灰阶 shimmer、
 * 实时过程读秒以及收起态单行摘要。
 */
export function deriveProcessHeaderModel({
  steps,
  timeline: providedTimeline,
  task,
  hasBodyContent,
  nowMs = Date.now(),
}: DeriveProcessHeaderInput): ProcessHeaderModel {
  const timeline = providedTimeline ?? normalizeProcessTimeline(steps);
  const taskRunning = isTaskActiveStatus(task?.status);
  const taskPaused = task?.status === "paused";

  const runningActionsAndStages = timeline.filter(
    (entry): entry is ActionTimelineEntry | StageTimelineEntry =>
      (entry.kind === "action" || entry.kind === "stage") && entry.status === "running",
  );
  const runningReasonings = timeline.filter(
    (entry): entry is ReasoningTimelineEntry =>
      entry.kind === "reasoning" && entry.status === "running",
  );

  const hasActiveStep =
    taskRunning && (runningActionsAndStages.length > 0 || runningReasonings.length > 0);

  const elapsedMs =
    timeline.length === 0 && hasBodyContent
      ? undefined
      : computeActiveProcessDurationMs(steps, task, nowMs);

  const collapsedSummary = buildCollapsedSummary(timeline, elapsedMs, task?.status);

  // 规则 1：有运行中工具或开放扩展步骤（支持并发聚合表达）
  if (taskRunning && runningActionsAndStages.length > 0) {
    const first = runningActionsAndStages[0]!;
    const primaryLabel = resolveRunningEntryLabel(first);
    const firstDetail = resolveRunningEntryDetail(first);
    const secondaryDetail =
      runningActionsAndStages.length > 1
        ? (firstDetail
            ? `${firstDetail} 等 ${runningActionsAndStages.length} 项`
            : `并行 ${runningActionsAndStages.length} 项`)
        : firstDetail;

    return {
      phase: "active",
      icon: {
        kind: "icon",
        name: resolveProcessIconName(first.display?.icon, first.category),
      },
      shimmer: true,
      primaryLabel,
      ...(secondaryDetail !== undefined ? { secondaryDetail } : {}),
      ...(elapsedMs !== undefined ? { elapsedMs } : {}),
      collapsedSummary,
      hasActiveStep: true,
    };
  }

  // 规则 2：有运行中思考步骤（旋转点环 + 实时提取思考流副标题）
  if (taskRunning && runningReasonings.length > 0) {
    const latestReasoning = runningReasonings[runningReasonings.length - 1]!;
    const primaryLabel = nonEmpty(latestReasoning.display?.activeLabel) ?? "思考中";
    const secondaryDetail =
      nonEmpty(latestReasoning.display?.detail)
      ?? extractLiveReasoningHeading(latestReasoning.text, false);

    return {
      phase: "active",
      icon: { kind: "spinner" },
      shimmer: true,
      primaryLabel,
      ...(secondaryDetail !== undefined ? { secondaryDetail } : {}),
      ...(elapsedMs !== undefined ? { elapsedMs } : {}),
      collapsedSummary,
      hasActiveStep: true,
    };
  }

  // 规则 3：无运行中步骤但任务仍在运行且尚无正文
  if (taskRunning && !hasBodyContent) {
    // 3a：尚无任何过程步骤的初始等待态
    if (timeline.length === 0) {
      const thinkingApplied = Boolean(task?.executionIntent?.thinking.applied);
      return {
        phase: "waiting",
        icon: { kind: "spinner" },
        shimmer: true,
        primaryLabel: "等待开始",
        ...(thinkingApplied ? { secondaryDetail: "思考已开启" } : {}),
        ...(elapsedMs !== undefined ? { elapsedMs } : {}),
        collapsedSummary,
        hasActiveStep: false,
      };
    }

    // 3b：已有过程步骤（例如工具刚跑完等待下一跳）：开启思考则显示“思考中”，否则诚实显示“整理中”
    const thinkingExpected = Boolean(
      task?.executionIntent?.thinking.applied
      || task?.thinkingEnabled
      || timeline.some((entry) => entry.kind === "reasoning"),
    );

    return {
      phase: "active",
      icon: { kind: "spinner" },
      shimmer: true,
      primaryLabel: thinkingExpected ? "思考中" : "整理中",
      ...(elapsedMs !== undefined ? { elapsedMs } : {}),
      collapsedSummary,
      hasActiveStep: false,
    };
  }

  // 尚无过程步骤且被暂停的等待占位
  if (timeline.length === 0 && !hasBodyContent && taskPaused) {
    return {
      phase: "waiting",
      icon: { kind: "icon", name: "pause" },
      shimmer: false,
      primaryLabel: "已暂停",
      collapsedSummary: "已暂停",
      hasActiveStep: false,
    };
  }

  // 规则 4：正文开始输出且无活跃过程步骤，或任务已暂停/进入终态
  return {
    phase: "settled",
    icon: resolveSettledIcon(timeline, task?.status),
    shimmer: false,
    primaryLabel: collapsedSummary,
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    collapsedSummary,
    hasActiveStep: false,
  };
}

/**
 * 轻量副槽防抖稳定 Hook：
 * - 首次出现或清空（转为 `undefined`）立即生效，避免首帧延迟或切动作后残留旧副标题；
 * - 两个非空副标题之间高频切换时保证至少停留 `minHoldMs`（默认 450ms），
 *   并在窗口末尾收敛到最新值，防止思考流小节跳变闪烁。
 */
export function useStabilizedSecondaryDetail(
  rawDetail: string | undefined,
  minHoldMs = 450,
): string | undefined {
  const [displayed, setDisplayed] = useState<string | undefined>(rawDetail);
  const displayedRef = useRef<string | undefined>(rawDetail);
  const lastCommittedAtRef = useRef<number>(rawDetail !== undefined ? Date.now() : 0);

  useEffect(() => {
    if (rawDetail === displayedRef.current) return;

    if (
      rawDetail === undefined
      || displayedRef.current === undefined
      || minHoldMs <= 0
    ) {
      displayedRef.current = rawDetail;
      lastCommittedAtRef.current = rawDetail !== undefined ? Date.now() : 0;
      setDisplayed(rawDetail);
      return;
    }

    const elapsed = Date.now() - lastCommittedAtRef.current;
    if (elapsed >= minHoldMs) {
      displayedRef.current = rawDetail;
      lastCommittedAtRef.current = Date.now();
      setDisplayed(rawDetail);
      return;
    }

    const delay = Math.max(0, minHoldMs - elapsed);
    const timerId = globalThis.setTimeout(() => {
      displayedRef.current = rawDetail;
      lastCommittedAtRef.current = Date.now();
      setDisplayed(rawDetail);
    }, delay);

    return () => {
      globalThis.clearTimeout(timerId);
    };
  }, [rawDetail, minHoldMs]);

  return displayed;
}
