import { createElement, useId, useState, type ComponentType, type ReactNode } from "react";
import { Link } from "react-router-dom";
import type {
  MessageToolResultReference,
  ProcessStepArtifact,
  ProcessStepCategory,
  ProcessStepChecklistItem,
} from "@clew/capture-contracts";
import { MarkdownContent } from "../../../components/MarkdownContent";
import { Icon } from "../../../components/ui";
import { computeStepDurationMs, formatStepDuration } from "./process-duration";
import {
  CATEGORY_FALLBACK_ICONS,
  isValidProcessIconName,
  resolveProcessIconName,
} from "./process-icons";
import type {
  ActionTimelineEntry,
  CommentaryTimelineEntry,
  ProcessTimelineEntry,
  ReasoningTimelineEntry,
  StageTimelineEntry,
} from "./process-normalizer";

export { CATEGORY_FALLBACK_ICONS, isValidProcessIconName, resolveProcessIconName };

/** 行内直接展示来源芯片的数量上限；超出自动折入可点击二级折叠块。 */
export const INLINE_REFERENCE_LIMIT = 4;

/** 行内直接展示清单条目的数量上限；超出自动折入可点击二级折叠块。 */
export const INLINE_CHECKLIST_LIMIT = 4;

/** 预览态单段思考轻量尾部窗口字符上限（避免 60Hz 对长思考全量跑 unified + KaTeX）。 */
export const PREVIEW_REASONING_MAX_CHARS = 1_400;

export type ProcessRenderMode = "preview" | "expanded";

export interface ProcessStepRenderProps<TEntry extends ProcessTimelineEntry = ProcessTimelineEntry> {
  readonly entry: TEntry;
  readonly mode: ProcessRenderMode;
  readonly messageId: string;
  readonly attempt: number;
  readonly nowMs?: number;
}

export type ProcessStepRenderer<TEntry extends ProcessTimelineEntry = ProcessTimelineEntry> =
  ComponentType<ProcessStepRenderProps<TEntry>>;

/**
 * 截取流式预览态的思考尾部文本：短文本完整返回；超长文本在换行边界取尾部窗口，
 * 与 `preview` 视窗顶部 `mask-image` 渐隐自然衔接，避免每帧重解析全文 Markdown/KaTeX。
 */
export function extractReasoningPreviewTail(
  text: string,
  maxChars = PREVIEW_REASONING_MAX_CHARS,
): string {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length <= maxChars) return trimmed;
  const slice = trimmed.slice(-maxChars);
  const firstBreak = slice.indexOf("\n");
  if (firstBreak > 0 && firstBreak < Math.floor(maxChars * 0.25)) {
    return slice.slice(firstBreak + 1).trimStart();
  }
  return slice;
}

function safeExternalUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.href;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function safeHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function formatArtifactKindLabel(artifact: ProcessStepArtifact): string {
  switch (artifact.kind) {
    case "code":
      return artifact.language?.trim() || "代码";
    case "json":
      return "JSON";
    case "markdown":
      return "文档";
    case "text":
      return "文本";
  }
}

function formatJsonContent(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

function formatActionStatusLabel(status: ActionTimelineEntry["status"]): string | undefined {
  switch (status) {
    case "running":
      return "执行中";
    case "failed":
      return "失败";
    case "stopped":
      return "已停止";
    case "empty":
      return "无结果";
    case "completed":
      return undefined;
  }
}

function formatChecklistStatusLabel(status: ProcessStepChecklistItem["status"]): string {
  switch (status) {
    case "completed":
      return "已完成";
    case "running":
      return "进行中";
    case "failed":
      return "失败";
    case "skipped":
      return "已跳过";
    case "pending":
      return "待处理";
  }
}

function renderReferenceList(references: readonly MessageToolResultReference[]) {
  return (
    <ul className="process-step__refs">
      {references.map((ref, idx) => {
        const externalHref = safeExternalUrl(ref.url);
        return (
          <li
            key={`${ref.url ?? ref.nodeId ?? ref.sectionTitle ?? ref.title}-${idx}`}
            className="process-step__ref"
          >
            {externalHref ? (
              <a
                href={externalHref}
                target="_blank"
                rel="noopener noreferrer"
                className="process-step__ref-link"
              >
                <span>{ref.title}</span>
                <span className="process-step__ref-host">{safeHost(externalHref)}</span>
              </a>
            ) : ref.nodeId ? (
              <Link
                to={
                  ref.messageId
                    ? `/nodes/${encodeURIComponent(ref.nodeId)}#message-${encodeURIComponent(ref.messageId)}`
                    : `/nodes/${encodeURIComponent(ref.nodeId)}`
                }
                className="process-step__ref-link"
              >
                <span>{ref.title}</span>
              </Link>
            ) : ref.sectionTitle ? (
              <span className="process-step__ref-badge">§ {ref.sectionTitle}</span>
            ) : (
              <span className="process-step__ref-badge">{ref.title}</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * 来源芯片展示器：`<= 4` 条行内直接展示，`> 4` 条自动折入可点击二级子折叠块。
 */
export function ProcessReferencesView({
  references,
}: {
  readonly references: readonly MessageToolResultReference[];
}) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();

  if (!references.length) return null;
  if (references.length <= INLINE_REFERENCE_LIMIT) {
    return renderReferenceList(references);
  }

  return (
    <div className="process-step__sub-disclosure" data-testid="process-step-refs-disclosure">
      <button
        type="button"
        className="process-step__sub-toggle"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="process-step__sub-title">
          {open ? `收起全部 ${references.length} 条来源` : `查看全部 ${references.length} 条来源`}
        </span>
        <span className="process-step__sub-chevron" aria-hidden="true">
          <Icon name="chevron-down" size={12} />
        </span>
      </button>
      <div id={bodyId} className="process-step__sub-body" hidden={!open}>
        {open ? renderReferenceList(references) : null}
      </div>
    </div>
  );
}

function ProcessArtifactDisclosure({
  artifact,
  anchorScope,
}: {
  readonly artifact: ProcessStepArtifact;
  readonly anchorScope: string;
}) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const kindLabel = formatArtifactKindLabel(artifact);

  return (
    <div
      className="process-step__sub-disclosure process-step__artifact"
      data-artifact-kind={artifact.kind}
      data-testid="process-step-artifact-disclosure"
    >
      <button
        type="button"
        className="process-step__sub-toggle"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="process-step__artifact-kind">{kindLabel}</span>
        <span className="process-step__sub-title">{artifact.title}</span>
        <span className="process-step__sub-chevron" aria-hidden="true">
          <Icon name="chevron-down" size={12} />
        </span>
      </button>
      <div id={bodyId} className="process-step__sub-body" hidden={!open}>
        {open ? (
          artifact.kind === "code" ? (
            <pre className="process-step__artifact-code">
              <code data-language={artifact.language}>{artifact.content}</code>
            </pre>
          ) : artifact.kind === "json" ? (
            <pre className="process-step__artifact-code">
              <code data-language="json">{formatJsonContent(artifact.content)}</code>
            </pre>
          ) : artifact.kind === "markdown" ? (
            <div className="process-step__artifact-markdown">
              <MarkdownContent
                text={artifact.content}
                variant="insight"
                anchorScope={anchorScope}
              />
            </div>
          ) : (
            <pre className="process-step__artifact-text">{artifact.content}</pre>
          )
        ) : null}
      </div>
    </div>
  );
}

/**
 * 二级产物折叠列表（`code` / `markdown` / `json` / `text`），默认折叠，按需挂载内容。
 */
export function ProcessArtifactsView({
  artifacts,
  anchorPrefix,
}: {
  readonly artifacts: readonly ProcessStepArtifact[];
  readonly anchorPrefix: string;
}) {
  if (!artifacts.length) return null;
  return (
    <div className="process-step__artifacts">
      {artifacts.map((artifact, idx) => (
        <ProcessArtifactDisclosure
          key={artifact.id ?? `${artifact.kind}-${artifact.title}-${idx}`}
          artifact={artifact}
          anchorScope={`${anchorPrefix}-artifact-${idx}`}
        />
      ))}
    </div>
  );
}

function renderChecklistItems(items: readonly ProcessStepChecklistItem[]) {
  return (
    <ul className="process-step__checklist">
      {items.map((item, idx) => (
        <li
          key={item.id ?? `${item.label}-${idx}`}
          className={`process-step__checklist-item process-step__checklist-item--${item.status}`}
          data-item-status={item.status}
        >
          <span
            className="process-step__checklist-marker"
            aria-label={formatChecklistStatusLabel(item.status)}
          >
            {item.status === "completed" ? (
              <Icon name="check" size={11} />
            ) : item.status === "failed" ? (
              <Icon name="alert" size={11} />
            ) : (
              <span className="process-step__checklist-dot" aria-hidden="true" />
            )}
          </span>
          <span className="process-step__checklist-label">{item.label}</span>
          {item.detail?.trim() ? (
            <span className="process-step__checklist-detail">{item.detail.trim()}</span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

/**
 * 阶段清单展示器：`<= 4` 项行内展示，`> 4` 项自动折入可点击二级折叠块。
 */
export function ProcessChecklistView({
  items,
}: {
  readonly items: readonly ProcessStepChecklistItem[];
}) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();

  if (!items.length) return null;
  if (items.length <= INLINE_CHECKLIST_LIMIT) {
    return renderChecklistItems(items);
  }

  const doneCount = items.filter((item) => item.status === "completed").length;
  return (
    <div className="process-step__sub-disclosure" data-testid="process-step-checklist-disclosure">
      <button
        type="button"
        className="process-step__sub-toggle"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="process-step__sub-title">
          {open ? `收起清单（${doneCount}/${items.length}）` : `查看清单（${doneCount}/${items.length}）`}
        </span>
        <span className="process-step__sub-chevron" aria-hidden="true">
          <Icon name="chevron-down" size={12} />
        </span>
      </button>
      <div id={bodyId} className="process-step__sub-body" hidden={!open}>
        {open ? renderChecklistItems(items) : null}
      </div>
    </div>
  );
}

export function ReasoningStepView({
  entry,
  mode,
  messageId,
  attempt,
}: ProcessStepRenderProps<ReasoningTimelineEntry>) {
  const durationMs = computeStepDurationMs(entry.startedAt, entry.completedAt);
  const label =
    entry.status === "running"
      ? (entry.display?.activeLabel?.trim() || "思考中")
      : (entry.display?.completedLabel?.trim()
          || (entry.reasoningKind === "summary" ? "思考摘要" : "思考"));
  const hasText = Boolean(entry.text.trim());

  return (
    <li
      className="process-step process-step--reasoning"
      data-step-kind="reasoning"
      data-step-status={entry.status}
      data-render-mode={mode}
    >
      <div className="process-step__head">
        <span className="process-step__badge">{label}</span>
        {durationMs !== undefined && entry.status !== "running" ? (
          <span className="process-step__meta">{formatStepDuration(durationMs)}</span>
        ) : null}
      </div>
      {hasText ? (
        mode === "preview" ? (
          <div className="process-step__preview-text" data-testid="reasoning-preview-tail">
            {extractReasoningPreviewTail(entry.text)}
          </div>
        ) : (
          <div className="process-step__prose">
            <MarkdownContent
              text={entry.text}
              variant="insight"
              isStreaming={entry.status === "running"}
              anchorScope={`process-reasoning-${messageId}-${attempt}-${entry.seq}`}
            />
          </div>
        )
      ) : null}
    </li>
  );
}

export function CommentaryStepView({
  entry,
  mode,
  messageId,
  attempt,
}: ProcessStepRenderProps<CommentaryTimelineEntry>) {
  const label =
    entry.display?.completedLabel?.trim()
    || entry.display?.activeLabel?.trim()
    || "过程说明";
  const hasText = Boolean(entry.text.trim());

  return (
    <li
      className="process-step process-step--commentary"
      data-step-kind="commentary"
      data-step-status={entry.status}
      data-render-mode={mode}
    >
      <div className="process-step__head">
        <span className="process-step__badge">{label}</span>
      </div>
      {hasText ? (
        mode === "preview" ? (
          <div className="process-step__preview-text process-step__prose--commentary">
            {entry.text.trim()}
          </div>
        ) : (
          <div className="process-step__prose process-step__prose--commentary">
            <MarkdownContent
              text={entry.text}
              variant="insight"
              anchorScope={`process-commentary-${messageId}-${attempt}-${entry.seq}`}
            />
          </div>
        )
      ) : null}
    </li>
  );
}

export function ActionStepView({
  entry,
  mode,
  messageId,
  attempt,
}: ProcessStepRenderProps<ActionTimelineEntry>) {
  const iconName = resolveProcessIconName(entry.display?.icon, entry.category);
  const label = entry.status === "running" ? entry.label : entry.completedLabel;
  const durationMs = computeStepDurationMs(entry.startedAt, entry.completedAt);
  const statusLabel = formatActionStatusLabel(entry.status);
  const showResultSummary =
    Boolean(entry.resultSummary) && entry.resultSummary !== entry.argSummary;

  return (
    <li
      className="process-step process-step--action"
      data-step-kind="action"
      data-step-status={entry.status}
      data-tool-name={entry.toolName}
      data-tool-call-id={entry.toolCallId}
      data-render-mode={mode}
    >
      <div className="process-step__action-head">
        <span className="process-step__icon" aria-hidden="true">
          <Icon name={iconName} size={13} />
        </span>
        <span className="process-step__tool-name">{label}</span>
        {entry.argSummary ? (
          <span className="process-step__tool-arg">{entry.argSummary}</span>
        ) : null}
        {statusLabel ? (
          <span className={`process-step__status process-step__status--${entry.status}`}>
            {statusLabel}
          </span>
        ) : null}
        {durationMs !== undefined && entry.status !== "running" ? (
          <span className="process-step__meta">{formatStepDuration(durationMs)}</span>
        ) : null}
      </div>

      {showResultSummary ? (
        <div className="process-step__result-summary">{entry.resultSummary}</div>
      ) : null}

      <ProcessReferencesView references={entry.references} />
      <ProcessArtifactsView
        artifacts={entry.artifacts}
        anchorPrefix={`process-action-${messageId}-${attempt}-${entry.seq}`}
      />
    </li>
  );
}

export function StageStepView({
  entry,
  mode,
  messageId,
  attempt,
}: ProcessStepRenderProps<StageTimelineEntry>) {
  const iconName = resolveProcessIconName(entry.display?.icon, entry.category);
  const primaryLabel =
    entry.status === "running"
      ? (entry.display?.activeLabel?.trim() || entry.title)
      : (entry.display?.completedLabel?.trim() || entry.title);
  const secondaryTitle =
    entry.title.trim() && entry.title.trim() !== primaryLabel ? entry.title.trim() : undefined;
  const durationMs = computeStepDurationMs(entry.startedAt, entry.completedAt);
  const statusLabel = formatActionStatusLabel(entry.status);
  const progress = entry.display?.progress;
  const progressText =
    progress && Number.isFinite(progress.current)
      ? (progress.total !== undefined ? `${progress.current}/${progress.total}` : `${progress.current}`)
      : undefined;
  const hasText = Boolean(entry.text?.trim());

  return (
    <li
      className="process-step process-step--stage"
      data-step-kind="stage"
      data-step-status={entry.status}
      data-stage-key={entry.stageKey}
      data-render-mode={mode}
    >
      <div className="process-step__action-head">
        <span className="process-step__icon" aria-hidden="true">
          <Icon name={iconName} size={13} />
        </span>
        <span className="process-step__tool-name">{primaryLabel}</span>
        {secondaryTitle ? (
          <span className="process-step__tool-arg">{secondaryTitle}</span>
        ) : null}
        {progressText ? (
          <span className="process-step__meta">{progressText}</span>
        ) : null}
        {statusLabel ? (
          <span className={`process-step__status process-step__status--${entry.status}`}>
            {statusLabel}
          </span>
        ) : null}
        {durationMs !== undefined && entry.status !== "running" ? (
          <span className="process-step__meta">{formatStepDuration(durationMs)}</span>
        ) : null}
      </div>

      {entry.summary?.trim() ? (
        <div className="process-step__result-summary">{entry.summary.trim()}</div>
      ) : null}

      <ProcessChecklistView items={entry.items} />

      {hasText ? (
        mode === "preview" ? (
          <div className="process-step__preview-text">
            {extractReasoningPreviewTail(entry.text!)}
          </div>
        ) : (
          <div className="process-step__prose">
            <MarkdownContent
              text={entry.text!}
              variant="insight"
              isStreaming={entry.status === "running"}
              anchorScope={`process-stage-${messageId}-${attempt}-${entry.seq}`}
            />
          </div>
        )
      ) : null}

      <ProcessReferencesView references={entry.references} />
      <ProcessArtifactsView
        artifacts={entry.artifacts}
        anchorPrefix={`process-stage-${messageId}-${attempt}-${entry.seq}`}
      />
    </li>
  );
}

/**
 * 通用自描述兜底渲染器：对任何未注册的新步骤、未知工具或未来扩展能力，
 * 自动读取 `display`、摘要、正文、来源与产物进行完整且安全的渲染。
 */
export function GenericFallbackStepView({
  entry,
  mode,
  messageId,
  attempt,
}: ProcessStepRenderProps) {
  const iconName = resolveProcessIconName(entry.display?.icon, entry.category);
  const label =
    entry.status === "running"
      ? (entry.display?.activeLabel?.trim()
          || ("label" in entry ? entry.label : undefined)
          || ("title" in entry ? entry.title : undefined)
          || entry.kind)
      : (entry.display?.completedLabel?.trim()
          || entry.display?.activeLabel?.trim()
          || ("completedLabel" in entry ? entry.completedLabel : undefined)
          || ("title" in entry ? entry.title : undefined)
          || entry.kind);
  const detail =
    entry.display?.detail?.trim()
    || ("argSummary" in entry ? entry.argSummary : undefined)
    || ("summary" in entry ? entry.summary : undefined);
  const resultSummary =
    "resultSummary" in entry && entry.resultSummary !== detail ? entry.resultSummary : undefined;
  const text = "text" in entry ? entry.text?.trim() : undefined;
  const references =
    "references" in entry && Array.isArray(entry.references) ? entry.references : [];
  const artifacts =
    "artifacts" in entry && Array.isArray(entry.artifacts) ? entry.artifacts : [];
  const durationMs = computeStepDurationMs(entry.startedAt, entry.completedAt);

  return (
    <li
      className="process-step process-step--fallback"
      data-step-kind={entry.kind}
      data-step-status={entry.status}
      data-step-renderer="generic-fallback"
      data-render-mode={mode}
    >
      <div className="process-step__action-head">
        <span className="process-step__icon" aria-hidden="true">
          <Icon name={iconName} size={13} />
        </span>
        <span className="process-step__tool-name">{label}</span>
        {detail ? <span className="process-step__tool-arg">{detail}</span> : null}
        {durationMs !== undefined && entry.status !== "running" ? (
          <span className="process-step__meta">{formatStepDuration(durationMs)}</span>
        ) : null}
      </div>

      {resultSummary ? (
        <div className="process-step__result-summary">{resultSummary}</div>
      ) : null}

      {text ? (
        mode === "preview" ? (
          <div className="process-step__preview-text">{extractReasoningPreviewTail(text)}</div>
        ) : (
          <div className="process-step__prose">
            <MarkdownContent
              text={text}
              variant="insight"
              isStreaming={entry.status === "running"}
              anchorScope={`process-fallback-${messageId}-${attempt}-${entry.seq}`}
            />
          </div>
        )
      ) : null}

      <ProcessReferencesView references={references} />
      <ProcessArtifactsView
        artifacts={artifacts}
        anchorPrefix={`process-fallback-${messageId}-${attempt}-${entry.seq}`}
      />
    </li>
  );
}

/**
 * 插件化步骤渲染器注册表：
 * 解析优先级严格按 `toolName → category → kind → genericFallback` 匹配，
 * 未来新增能力只需注册渲染器或直接依赖自描述通用兜底，无需修改核心面板逻辑。
 */
export class ProcessStepRendererRegistry {
  private readonly byTool = new Map<string, ProcessStepRenderer>();
  private readonly byCategory = new Map<ProcessStepCategory, ProcessStepRenderer>();
  private readonly byKind = new Map<ProcessTimelineEntry["kind"], ProcessStepRenderer>();
  private fallbackRenderer: ProcessStepRenderer;

  constructor(fallback: ProcessStepRenderer = GenericFallbackStepView) {
    this.fallbackRenderer = fallback;
  }

  registerByTool(
    toolName: string,
    renderer: ProcessStepRenderer<ActionTimelineEntry>,
  ): this {
    this.byTool.set(toolName, renderer as ProcessStepRenderer);
    return this;
  }

  registerByCategory(
    category: ProcessStepCategory,
    renderer: ProcessStepRenderer,
  ): this {
    this.byCategory.set(category, renderer);
    return this;
  }

  registerByKind<K extends ProcessTimelineEntry["kind"]>(
    kind: K,
    renderer: ProcessStepRenderer<Extract<ProcessTimelineEntry, { kind: K }>>,
  ): this {
    this.byKind.set(kind, renderer as ProcessStepRenderer);
    return this;
  }

  setFallback(renderer: ProcessStepRenderer): this {
    this.fallbackRenderer = renderer;
    return this;
  }

  resolve(entry: ProcessTimelineEntry): ProcessStepRenderer {
    if (entry.kind === "action") {
      const toolRenderer = this.byTool.get(entry.toolName);
      if (toolRenderer) return toolRenderer;
    }

    const categoryRenderer = this.byCategory.get(entry.category);
    if (categoryRenderer) return categoryRenderer;

    const kindRenderer = this.byKind.get(entry.kind);
    if (kindRenderer) return kindRenderer;

    return this.fallbackRenderer;
  }

  render(props: ProcessStepRenderProps): ReactNode {
    const Renderer = this.resolve(props.entry);
    return createElement(Renderer, { ...props, key: props.entry.id });
  }

  clone(): ProcessStepRendererRegistry {
    const copy = new ProcessStepRendererRegistry(this.fallbackRenderer);
    for (const [key, renderer] of this.byTool) copy.byTool.set(key, renderer);
    for (const [key, renderer] of this.byCategory) copy.byCategory.set(key, renderer);
    for (const [key, renderer] of this.byKind) copy.byKind.set(key, renderer);
    return copy;
  }
}

export function createDefaultProcessRendererRegistry(): ProcessStepRendererRegistry {
  return new ProcessStepRendererRegistry(GenericFallbackStepView)
    .registerByKind("reasoning", ReasoningStepView)
    .registerByKind("commentary", CommentaryStepView)
    .registerByKind("action", ActionStepView)
    .registerByKind("stage", StageStepView);
}

export const DEFAULT_PROCESS_RENDERER_REGISTRY: ProcessStepRendererRegistry =
  createDefaultProcessRendererRegistry();
