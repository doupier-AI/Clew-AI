import type {
  ResearchNodeView,
  ResearchTaskEvent,
  ResearchTaskRecord,
  ResearchTurnAccepted,
} from "@clew/capture-contracts";
import {
  applyActivity,
  applyBodyDeltaWithGap,
  applyProcessStepEventWithGap,
  mergeStreamingMessage,
  upsertMessage,
  upsertTask,
} from "./session-view";

/** 把服务端实际落盘的新连接/思考偏好同步回节点视图（例如免费额度耗尽后自动迁移至个人 API Key）。 */
export function syncNodePreferencesFromTask(
  node: ResearchNodeView["node"],
  task: ResearchTaskRecord,
): ResearchNodeView["node"] {
  const connectionId = task.executionIntent?.model.connectionId ?? task.executionIntent?.model.providerProfileId;
  const modelId = task.executionIntent?.model.modelId ?? task.executionIntent?.model.model;
  if (!connectionId || !modelId) return node;
  const current = node.composerPreferences;
  if (
    current?.modelSelection?.connectionId === connectionId
    && current?.modelSelection?.modelId === modelId
  ) {
    return node;
  }
  const nextThinking = task.executionIntent?.thinking.control?.value;
  const nextThinkingEnabled = task.executionIntent?.thinking.applied;
  const basePreferences = current ?? { webSearchMode: "on_demand" as const, thinkingEnabled: false };
  return {
    ...node,
    composerPreferences: {
      ...basePreferences,
      modelSelection: { connectionId, modelId },
      ...(nextThinking !== undefined
        ? { thinking: nextThinking, thinkingEnabled: nextThinkingEnabled ?? false }
        : nextThinkingEnabled !== undefined
          ? { thinking: undefined, thinkingEnabled: nextThinkingEnabled }
          : {}),
    },
  };
}

export function applyNodeEventWithGap(
  view: ResearchNodeView,
  event: ResearchTaskEvent,
): { view: ResearchNodeView; gap: boolean } {
  switch (event.type) {
    case "snapshot":
    case "completed":
    case "failed":
    case "stopped":
      return {
        view: {
          ...view,
          messages: upsertMessage(view.messages, event.message),
          tasks: upsertTask(view.tasks, event.task),
        },
        gap: false,
      };
    case "delta": {
      const updated = applyBodyDeltaWithGap(view.messages, event);
      return {
        view: updated.messages === view.messages ? view : { ...view, messages: updated.messages },
        gap: updated.gap,
      };
    }
    case "citation_candidate":
      return {
        view: { ...view, messages: mergeStreamingMessage(view.messages, event.message) },
        gap: false,
      };
    case "search_call":
    case "web_search":
      return {
        view: { ...view, tasks: upsertTask(view.tasks, event.task) },
        gap: false,
      };
    case "search_citation":
    case "material_activity":
      return { view, gap: false };
    case "activity":
      return {
        view: { ...view, tasks: applyActivity(view.tasks, event) },
        gap: false,
      };
    case "execution":
      return {
        view: {
          ...view,
          tasks: view.tasks.map((task) => task.id === event.taskId
            ? { ...task, executionEvents: [...(task.executionEvents ?? []), event.execution] }
            : task),
        },
        gap: false,
      };
    case "process_step":
    case "process_step_delta":
    case "body_demoted_to_commentary": {
      const updated = applyProcessStepEventWithGap(view.messages, event);
      return {
        view: updated.messages === view.messages ? view : { ...view, messages: updated.messages },
        gap: updated.gap,
      };
    }
  }
}

/**
 * 节点视图合并助手（阶段 H2）：与会话视图共用消息 / 任务结构，
 * 事件语义与 session-view.applyTaskEvent 一致，但保留节点视图的 node / childNodes 字段。
 */
export function applyNodeEvent(view: ResearchNodeView, event: ResearchTaskEvent): ResearchNodeView {
  return applyNodeEventWithGap(view, event).view;
}

export function mergeNodeTurn(view: ResearchNodeView, turn: ResearchTurnAccepted): ResearchNodeView {
  return {
    ...view,
    node: syncNodePreferencesFromTask(view.node, turn.task),
    session: turn.session,
    messages: upsertMessage(upsertMessage(view.messages, turn.inputMessage), turn.outputMessage),
    tasks: upsertTask(view.tasks, turn.task),
  };
}

/** A delayed whole-view refresh cannot discard a newer turn or generation attempt. */
export function nodeViewHasCurrentAttempts(current: ResearchNodeView, fresh: ResearchNodeView): boolean {
  return current.node.id === fresh.node.id && current.tasks.every((task) => {
    const refreshed = fresh.tasks.find((candidate) => candidate.id === task.id);
    return refreshed !== undefined && (refreshed.generationAttempt ?? 1) >= (task.generationAttempt ?? 1);
  }) && Object.entries(current.termDetections ?? {}).every(([messageId, detection]) => {
    const refreshed = fresh.termDetections?.[messageId];
    return !refreshed || detection.bodyVersionId !== refreshed.bodyVersionId
      || detection.generationAttempt !== refreshed.generationAttempt
      || (refreshed.extractionAttempt ?? 0) >= (detection.extractionAttempt ?? 0);
  });
}
