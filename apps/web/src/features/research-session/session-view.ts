import {
  applyIdempotentTextDelta,
  type MessageProcessStep,
  type ResearchMessageRecord,
  type ResearchSessionView,
  type ResearchTaskEvent,
  type ResearchTaskRecord,
  type ResearchTurnAccepted,
} from "@clew/capture-contracts";

export interface MessageUpdateResult {
  messages: ResearchMessageRecord[];
  gap: boolean;
}

export function upsertProcessStep(
  steps: readonly MessageProcessStep[] | undefined,
  step: MessageProcessStep,
): MessageProcessStep[] {
  const current = steps ?? [];
  const idx = current.findIndex((item) => item.id === step.id);
  const next = idx === -1 ? [...current, step] : current.map((item, i) => (i === idx ? step : item));
  return next.sort((a, b) => a.seq - b.seq);
}

export function applyProcessStepEventWithGap(
  messages: ResearchMessageRecord[],
  event: Extract<ResearchTaskEvent, { type: "process_step" | "process_step_delta" | "body_demoted_to_commentary" }>,
): MessageUpdateResult {
  const index = messages.findIndex((item) => item.id === event.messageId);
  if (index === -1) {
    if (event.type === "body_demoted_to_commentary") {
      return { messages: upsertMessage(messages, event.message), gap: false };
    }
    return { messages, gap: event.type === "process_step_delta" };
  }
  const target = messages[index]!;
  if (event.type === "process_step") {
    const next = messages.slice();
    next[index] = {
      ...target,
      processSteps: upsertProcessStep(target.processSteps, event.step),
    };
    return { messages: next, gap: false };
  }
  if (event.type === "body_demoted_to_commentary") {
    const mergedSteps = upsertProcessStep(event.message.processSteps ?? target.processSteps, event.step);
    const next = messages.slice();
    next[index] = {
      ...event.message,
      content: "",
      processSteps: mergedSteps,
    };
    return { messages: next, gap: false };
  }
  // process_step_delta (reasoning streaming delta)
  const currentSteps = target.processSteps ?? [];
  const stepIdx = currentSteps.findIndex((item) => item.id === event.stepId);
  if (stepIdx === -1) {
    if (event.offset !== undefined && event.offset > 0) {
      return { messages, gap: true };
    }
    const fallbackStep: MessageProcessStep = {
      id: event.stepId,
      seq: event.seq,
      kind: "reasoning",
      reasoningKind: event.reasoningKind,
      text: event.delta,
      status: "running",
      startedAt: event.createdAt,
    };
    const next = messages.slice();
    next[index] = { ...target, processSteps: upsertProcessStep(currentSteps, fallbackStep) };
    return { messages: next, gap: false };
  }
  const existing = currentSteps[stepIdx]!;
  if (existing.kind !== "reasoning" || existing.status !== "running") return { messages, gap: false };
  let nextText: string;
  if (event.offset !== undefined) {
    const applied = applyIdempotentTextDelta(existing.text, event.offset, event.delta);
    if (applied.gap) return { messages, gap: true };
    if (!applied.changed) return { messages, gap: false };
    nextText = applied.text;
  } else {
    if (!event.delta) return { messages, gap: false };
    nextText = existing.text + event.delta;
  }
  const updatedSteps = currentSteps.slice();
  updatedSteps[stepIdx] = {
    ...existing,
    text: nextText,
  };
  const next = messages.slice();
  next[index] = { ...target, processSteps: updatedSteps };
  return { messages: next, gap: false };
}

export function applyProcessStepEvent(
  messages: ResearchMessageRecord[],
  event: Extract<ResearchTaskEvent, { type: "process_step" | "process_step_delta" | "body_demoted_to_commentary" }>,
): ResearchMessageRecord[] {
  return applyProcessStepEventWithGap(messages, event).messages;
}

function stopRunningProcessStep(step: MessageProcessStep, completedAt: string): MessageProcessStep {
  if (step.status !== "running") return step;
  switch (step.kind) {
    case "reasoning":
      return { ...step, status: "stopped", completedAt };
    case "tool_call":
      return { ...step, status: "stopped", completedAt };
    case "stage":
      return { ...step, status: "stopped", completedAt };
  }
}

export function stopRunningProcessSteps(
  steps: MessageProcessStep[] | undefined,
  completedAt: string,
): MessageProcessStep[] | undefined {
  if (!steps || !steps.some((step) => step.status === "running")) return steps;
  return steps.map((step) => stopRunningProcessStep(step, completedAt));
}

export function pauseTaskOutputMessage(
  messages: ResearchMessageRecord[],
  messageId: string,
  pausedAt: string,
): ResearchMessageRecord[] {
  const index = messages.findIndex((item) => item.id === messageId);
  if (index === -1) return messages;
  const target = messages[index]!;
  const nextSteps = stopRunningProcessSteps(target.processSteps, pausedAt);
  const next = messages.slice();
  next[index] = {
    ...target,
    status: "paused",
    ...(nextSteps !== undefined ? { processSteps: nextSteps } : {}),
    updatedAt: pausedAt,
  };
  return next;
}

export function clearTaskOutputMessageForNewAttempt(
  messages: ResearchMessageRecord[],
  messageId: string,
  updatedAt: string,
): ResearchMessageRecord[] {
  const index = messages.findIndex((item) => item.id === messageId);
  if (index === -1) return messages;
  const target = messages[index]!;
  const next = messages.slice();
  next[index] = {
    ...target,
    content: "",
    status: "pending",
    processSteps: undefined,
    toolsDegradedNotice: undefined,
    updatedAt,
  };
  return next;
}

export function upsertMessage(messages: ResearchMessageRecord[], message: ResearchMessageRecord): ResearchMessageRecord[] {
  const index = messages.findIndex((item) => item.id === message.id);
  if (index === -1) return [...messages, message];
  if (messages[index] === message) return messages;
  const next = messages.slice();
  next[index] = message;
  return next;
}

/**
 * 仅用于正文流式轻量 delta（{ offset, delta }）：
 * 保留目标消息原有 processSteps 对象引用稳定，同时使用 applyIdempotentTextDelta 幂等拼接并检测缺口。
 */
export function applyBodyDeltaWithGap(
  messages: ResearchMessageRecord[],
  event: Extract<ResearchTaskEvent, { type: "delta" }>,
): MessageUpdateResult {
  const index = messages.findIndex((item) => item.id === event.messageId);
  if (index === -1) {
    return { messages, gap: true };
  }
  const target = messages[index]!;
  if (target.status === "completed" || target.status === "failed" || target.status === "stopped") {
    return { messages, gap: false };
  }
  const applied = applyIdempotentTextDelta(target.content, event.offset, event.delta);
  if (applied.gap) {
    return { messages, gap: true };
  }
  const nextStatus = target.status === "pending" ? "streaming" : target.status;
  if (!applied.changed && nextStatus === target.status) {
    return { messages, gap: false };
  }
  const next = messages.slice();
  next[index] = {
    ...target,
    content: applied.text,
    status: nextStatus,
    updatedAt: event.updatedAt,
  };
  return { messages: next, gap: false };
}

/**
 * 仅用于流式引用增量事件（citation_candidate）：
 * 后端裸读正文行不再附带 processSteps，此处沿用原消息的 processSteps 引用以保持引用稳定。
 * 权威事件（snapshot / completed / failed / stopped）必须继续走 upsertMessage 整体替换。
 */
export function mergeStreamingMessage(
  messages: ResearchMessageRecord[],
  incoming: ResearchMessageRecord,
): ResearchMessageRecord[] {
  const index = messages.findIndex((item) => item.id === incoming.id);
  if (index === -1) return [...messages, incoming];
  const current = messages[index]!;
  if (current === incoming) return messages;
  const merged = incoming.processSteps === undefined && current.processSteps !== undefined
    ? { ...incoming, processSteps: current.processSteps }
    : incoming;
  const next = messages.slice();
  next[index] = merged;
  return next;
}

export function upsertTask(tasks: ResearchTaskRecord[], task: ResearchTaskRecord): ResearchTaskRecord[] {
  const index = tasks.findIndex((item) => item.id === task.id);
  if (index === -1) return [...tasks, task];
  if (tasks[index] === task) return tasks;
  const next = tasks.slice();
  const current = tasks[index];
  const sameAttempt = (current.generationAttempt ?? 1) === (task.generationAttempt ?? 1);
  next[index] = sameAttempt && task.activityEvents === undefined && current.activityEvents !== undefined
    ? { ...task, activityEvents: current.activityEvents }
    : task;
  return next;
}

export function applyTaskEventWithGap(
  view: ResearchSessionView,
  event: ResearchTaskEvent,
): { view: ResearchSessionView; gap: boolean } {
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
 * 把渐进事件合并进会话视图：
 * - snapshot：整体对齐任务与消息；
 * - delta：按 offset 幂等拼接正文，保持原 processSteps 引用稳定；
 * - citation_candidate：更新引用并在未附带 processSteps 时保持原 processSteps 引用稳定；
 * - completed / failed / stopped：写入终态任务与消息。
 */
export function applyTaskEvent(view: ResearchSessionView, event: ResearchTaskEvent): ResearchSessionView {
  return applyTaskEventWithGap(view, event).view;
}

export function applyActivity(
  tasks: ResearchTaskRecord[],
  event: Extract<ResearchTaskEvent, { type: "activity" }>,
): ResearchTaskRecord[] {
  return tasks.map((task) => {
    if (task.id !== event.taskId || (task.generationAttempt ?? 1) !== event.activity.generationAttempt) return task;
    const events = task.activityEvents ?? [];
    const signature = JSON.stringify(event.activity);
    return events.some((candidate) => JSON.stringify(candidate) === signature)
      ? task
      : { ...task, activityEvents: [...events, event.activity] };
  });
}

export function viewFromTurn(turn: ResearchTurnAccepted): ResearchSessionView {
  return {
    session: turn.session,
    messages: [turn.inputMessage, turn.outputMessage],
    tasks: [turn.task],
  };
}

export function mergeTurn(view: ResearchSessionView, turn: ResearchTurnAccepted): ResearchSessionView {
  return {
    session: turn.session,
    messages: upsertMessage(upsertMessage(view.messages, turn.inputMessage), turn.outputMessage),
    tasks: upsertTask(view.tasks, turn.task),
  };
}

export function taskForMessage(view: ResearchSessionView, messageId: string): ResearchTaskRecord | undefined {
  return view.tasks.find((task) => task.outputMessageId === messageId);
}
