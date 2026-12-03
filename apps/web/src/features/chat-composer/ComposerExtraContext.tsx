import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import type { CitationDraft } from "../selection/useSelectionCitation";

export interface ComposerMaterialItem {
  attachmentId?: string;
  contentSnapshotId?: string;
  taskId?: string;
  title: string;
  mimeType?: string;
  sizeBytes?: number;
  status?: "queued" | "running" | "ready" | "failed" | "cancelled";
  errorMessage?: string;
}

export type MaterialFormatKind = "pdf" | "docx" | "md" | "txt" | "xlsx";

const FORMAT_TAG: Record<MaterialFormatKind, string> = {
  pdf: "PDF",
  docx: "DOC",
  md: "MD",
  txt: "TXT",
  xlsx: "XLS",
};

export const MATERIAL_FORMAT_TAG: Readonly<Record<MaterialFormatKind, string>> = FORMAT_TAG;

function computeFanSlotVars(idx: number, totalSlots: number): CSSProperties {
  const mid = (totalSlots - 1) / 2;
  const step = totalSlots <= 2 ? 5.5 : totalSlots === 3 ? 6.5 : totalSlots === 4 ? 5 : 4.2;
  const rot = totalSlots <= 1 ? 0 : (idx - mid) * step;
  const liftY = totalSlots <= 1 ? 0 : Math.abs(idx - mid) * 2.2;
  return {
    "--fan-rot": `${rot.toFixed(1)}deg`,
    "--fan-y": `${liftY.toFixed(1)}px`,
    "--fan-z": String(idx + 1),
  } as CSSProperties;
}

export function resolveMaterialFormatKind(title: string, mimeType?: string): MaterialFormatKind {
  const lower = title.trim().toLowerCase();
  const mime = (mimeType ?? "").split(";", 1)[0]?.trim().toLowerCase();
  if (lower.endsWith(".pdf") || mime === "application/pdf") return "pdf";
  if (lower.endsWith(".docx") || mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") return "docx";
  if (lower.endsWith(".md") || lower.endsWith(".markdown") || mime === "text/markdown") return "md";
  if (lower.endsWith(".xlsx") || lower.endsWith(".xls") || mime?.includes("spreadsheet")) return "xlsx";
  return "txt";
}

export function formatMaterialSize(sizeBytes?: number): string {
  if (!sizeBytes || sizeBytes <= 0) return "";
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  if (sizeBytes < 1024 * 1024) return `${Math.max(1, Math.round(sizeBytes / 1024))} KB`;
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

function clampPopoverPosition(anchor: DOMRect, width: number, estimatedHeight = 240): CSSProperties {
  const margin = 12;
  const gap = 8;
  const w = Math.min(width, window.innerWidth - margin * 2);
  const left = Math.max(margin, Math.min(anchor.left, window.innerWidth - w - margin));
  const above = anchor.top - gap - margin;
  const openBelow = above < 120 && window.innerHeight - anchor.bottom > above;
  return {
    position: "fixed",
    width: w,
    left,
    ...(openBelow
      ? { top: anchor.bottom + gap, maxHeight: Math.max(120, window.innerHeight - anchor.bottom - gap - margin) }
      : { bottom: Math.max(margin, window.innerHeight - anchor.top + gap), maxHeight: Math.min(estimatedHeight, Math.max(120, above)) }),
  };
}

export function ComposerExtraContext({
  materials,
  citations,
  disabled = false,
  citationEditorOpen = false,
  previewingSnapshotId,
  onPreviewMaterial,
  onRetryMaterial,
  onRemoveMaterial,
  onClearMaterials,
  onJumpToCitation,
  onRemoveCitationCard,
  onRetryCitation,
  onClearAllCitations,
}: {
  materials: readonly ComposerMaterialItem[];
  citations: readonly CitationDraft[];
  disabled?: boolean;
  citationEditorOpen?: boolean;
  previewingSnapshotId?: string;
  onPreviewMaterial?: (contentSnapshotId: string, title: string) => void;
  onRetryMaterial?: (item: ComposerMaterialItem) => void;
  onRemoveMaterial?: (item: ComposerMaterialItem) => void;
  onClearMaterials?: () => void;
  onJumpToCitation?: (cardId: string) => void;
  onRemoveCitationCard?: (id: string) => void;
  onRetryCitation?: (id: string) => void;
  onClearAllCitations?: () => void;
}) {
  if (materials.length === 0 && citations.length === 0) return null;

  return (
    <div className="composer-top-stage">
      <div className="composer-top-left">
        {materials.length > 0 ? (
          <MaterialFanDeck
            materials={materials}
            disabled={disabled}
            previewingSnapshotId={previewingSnapshotId}
            onPreview={onPreviewMaterial}
            onRetry={onRetryMaterial}
            onRemove={onRemoveMaterial}
            onClearAll={onClearMaterials}
          />
        ) : null}
        {citations.length > 0 && onRemoveCitationCard && onRetryCitation ? (
          <CitationStackPill
            citations={citations}
            disabled={disabled}
            suppressed={citationEditorOpen}
            onJump={onJumpToCitation}
            onRemove={onRemoveCitationCard}
            onRetry={onRetryCitation}
            onClearAll={onClearAllCitations}
          />
        ) : null}
      </div>
    </div>
  );
}

function MaterialFanDeck({
  materials,
  disabled,
  previewingSnapshotId,
  onPreview,
  onRetry,
  onRemove,
  onClearAll,
}: {
  materials: readonly ComposerMaterialItem[];
  disabled: boolean;
  previewingSnapshotId?: string;
  onPreview?: (contentSnapshotId: string, title: string) => void;
  onRetry?: (item: ComposerMaterialItem) => void;
  onRemove?: (item: ComposerMaterialItem) => void;
  onClearAll?: () => void;
}) {
  const overflow = materials.length > 5;
  const visible = overflow ? materials.slice(0, 4) : materials;
  const hiddenCount = materials.length - visible.length;
  const totalSlots = visible.length + (overflow ? 1 : 0);

  const [hoveredTip, setHoveredTip] = useState<{ item: ComposerMaterialItem; rect: DOMRect } | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const morePopoverRef = useRef<HTMLDivElement>(null);
  const [moreStyle, setMoreStyle] = useState<CSSProperties>({ position: "fixed", bottom: 96, left: 20 });

  useEffect(() => {
    if (!overflow) setMoreOpen(false);
  }, [overflow]);

  useLayoutEffect(() => {
    if (!moreOpen || !moreBtnRef.current) return;
    const place = () => {
      if (!moreBtnRef.current) return;
      setMoreStyle(clampPopoverPosition(moreBtnRef.current.getBoundingClientRect(), 304, 280));
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [moreOpen, materials.length]);

  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (moreBtnRef.current?.contains(target) || morePopoverRef.current?.contains(target)) return;
      setMoreOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setMoreOpen(false);
        moreBtnRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [moreOpen]);

  const itemKey = (item: ComposerMaterialItem, index: number) =>
    item.contentSnapshotId ?? item.attachmentId ?? item.taskId ?? `${item.title}:${index}`;

  const removeLabel = (item: ComposerMaterialItem) =>
    item.status === "queued" || item.status === "running" ? `取消导入 ${item.title}` : `移除材料 ${item.title}`;

  const handleCardActivate = (item: ComposerMaterialItem) => {
    setHoveredTip(null);
    if (item.status === "failed" && onRetry) {
      onRetry(item);
      return;
    }
    if ((item.status === undefined || item.status === "ready") && item.contentSnapshotId && onPreview) {
      onPreview(item.contentSnapshotId, item.title);
    }
  };

  return (
    <div className="material-fan-host" data-testid="material-fan-deck" role="group" aria-label="已加入对话的材料">
      <div className={`material-fan${overflow ? " material-fan--overflow" : ""}`}>
        {visible.map((item, idx) => {
          const kind = resolveMaterialFormatKind(item.title, item.mimeType);
          const isReady = (item.status === undefined || item.status === "ready") && Boolean(item.contentSnapshotId);
          const isFailed = item.status === "failed";
          const isLoading = item.status === "queued" || item.status === "running";
          const isPreviewing = Boolean(previewingSnapshotId && item.contentSnapshotId === previewingSnapshotId);

          const styleVars = computeFanSlotVars(idx, totalSlots);

          return (
            <div
              key={itemKey(item, idx)}
              className={`fan-card-slot${isPreviewing ? " is-previewing" : ""}`}
              style={styleVars}
              onMouseEnter={(e) => setHoveredTip({ item, rect: e.currentTarget.getBoundingClientRect() })}
              onMouseLeave={() => setHoveredTip((cur) => (cur?.item === item ? null : cur))}
              onFocus={(e) => setHoveredTip({ item, rect: e.currentTarget.getBoundingClientRect() })}
              onBlur={() => setHoveredTip((cur) => (cur?.item === item ? null : cur))}
            >
              <button
                type="button"
                className={`fan-card fan-card--${kind}${isFailed ? " is-failed" : ""}${isLoading ? " is-loading" : ""}${isPreviewing ? " is-active" : ""}`}
                aria-label={isReady ? `预览材料 ${item.title}` : isFailed ? `重试导入 ${item.title}` : item.title}
                onClick={() => handleCardActivate(item)}
              >
                <span className="fan-card__ext">{FORMAT_TAG[kind]}</span>
                <span className="sr-only">{item.title}</span>
                {isLoading ? (
                  <span className="fan-card__status-dot" aria-hidden="true" />
                ) : isFailed ? (
                  <span className="fan-card__status-err" aria-hidden="true">!</span>
                ) : (
                  <span className="fan-card__lines" aria-hidden="true">
                    <span />
                    <span />
                    <span />
                  </span>
                )}
              </button>
              {onRemove ? (
                <button
                  type="button"
                  className="fan-card__del"
                  aria-label={removeLabel(item)}
                  title={removeLabel(item)}
                  disabled={disabled}
                  onClick={(e) => {
                    e.stopPropagation();
                    setHoveredTip(null);
                    onRemove(item);
                  }}
                >
                  ×
                </button>
              ) : null}
            </div>
          );
        })}

        {overflow ? (
          <div
            className={`fan-card-slot fan-card-slot--more${moreOpen ? " is-open" : ""}`}
            style={computeFanSlotVars(visible.length, totalSlots)}
          >
            <button
              ref={moreBtnRef}
              type="button"
              className="fan-card fan-card--more"
              aria-label={`查看全部 ${materials.length} 份已加入材料`}
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((open) => !open)}
            >
              <span className="fan-card__more-count">+{hiddenCount}</span>
              <span className="sr-only">
                {materials.slice(4).map((m) => m.title).join("、")}
              </span>
            </button>
          </div>
        ) : null}
      </div>

      {hoveredTip && typeof document !== "undefined"
        ? createPortal(
            <div
              className="fan-tooltip-portal"
              role="tooltip"
              style={{
                position: "fixed",
                left: Math.max(12, Math.min(hoveredTip.rect.left + hoveredTip.rect.width / 2, window.innerWidth - 12)),
                top: Math.max(12, hoveredTip.rect.top - 8),
                transform: "translate(-50%, -100%)",
              }}
            >
              <span className="fan-tooltip-portal__name">{hoveredTip.item.title}</span>
              {hoveredTip.item.status === "queued" || hoveredTip.item.status === "running" ? (
                <span className="fan-tooltip-portal__meta">正在解析…</span>
              ) : hoveredTip.item.status === "failed" ? (
                <span className="fan-tooltip-portal__meta is-error">解析失败 · 点击重试</span>
              ) : hoveredTip.item.sizeBytes ? (
                <span className="fan-tooltip-portal__meta">{formatMaterialSize(hoveredTip.item.sizeBytes)}</span>
              ) : null}
            </div>,
            document.body,
          )
        : null}

      {moreOpen && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={morePopoverRef}
              className="fan-more-popover"
              style={moreStyle}
              role="dialog"
              aria-label="已加入对话的材料列表"
            >
              <div className="fan-more-popover__head">
                <span>已加入材料（{materials.length}）</span>
                {onClearAll ? (
                  <button
                    type="button"
                    className="fan-more-popover__clear"
                    disabled={disabled}
                    onClick={() => {
                      setMoreOpen(false);
                      onClearAll();
                    }}
                  >
                    全部移除
                  </button>
                ) : null}
              </div>
              <div className="fan-more-popover__list">
                {materials.map((item, idx) => {
                  const kind = resolveMaterialFormatKind(item.title, item.mimeType);
                  const isReady = (item.status === undefined || item.status === "ready") && Boolean(item.contentSnapshotId);
                  const isFailed = item.status === "failed";
                  const isLoading = item.status === "queued" || item.status === "running";
                  const isPreviewing = Boolean(previewingSnapshotId && item.contentSnapshotId === previewingSnapshotId);
                  const meta = isLoading
                    ? "解析中"
                    : isFailed
                      ? "失败"
                      : formatMaterialSize(item.sizeBytes) || (kind === "xlsx" ? "暂不支持划词" : "");

                  return (
                    <div key={itemKey(item, idx)} className={`fan-more-row${isPreviewing ? " is-active" : ""}`}>
                      <button
                        type="button"
                        className="fan-more-row__main"
                        onClick={() => {
                          if (isReady && item.contentSnapshotId && onPreview) {
                            onPreview(item.contentSnapshotId, item.title);
                            setMoreOpen(false);
                          } else if (isFailed && onRetry) {
                            onRetry(item);
                          }
                        }}
                      >
                        <span className={`fan-more-row__tag fan-card--${kind}`}>{FORMAT_TAG[kind]}</span>
                        <span className="fan-more-row__name" title={item.title}>{item.title}</span>
                        {meta ? <span className={`fan-more-row__meta${isFailed ? " is-error" : ""}`}>{meta}</span> : null}
                      </button>
                      {isFailed && onRetry ? (
                        <button
                          type="button"
                          className="fan-more-row__retry"
                          aria-label={`重试导入 ${item.title}`}
                          disabled={disabled}
                          onClick={(e) => {
                            e.stopPropagation();
                            onRetry(item);
                          }}
                        >
                          重试
                        </button>
                      ) : null}
                      {onRemove ? (
                        <button
                          type="button"
                          className="fan-more-row__remove"
                          aria-label={removeLabel(item)}
                          title={removeLabel(item)}
                          disabled={disabled}
                          onClick={(e) => {
                            e.stopPropagation();
                            onRemove(item);
                          }}
                        >
                          ×
                        </button>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

function CitationStackPill({
  citations,
  disabled,
  suppressed,
  onJump,
  onRemove,
  onRetry,
  onClearAll,
}: {
  citations: readonly CitationDraft[];
  disabled: boolean;
  suppressed: boolean;
  onJump?: (cardId: string) => void;
  onRemove: (id: string) => void;
  onRetry: (id: string) => void;
  onClearAll?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<number | null>(null);
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties>({ position: "fixed", bottom: 96, left: 20 });

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const scheduleClose = useCallback(() => {
    clearCloseTimer();
    if (pinned) return;
    closeTimerRef.current = window.setTimeout(() => {
      setOpen(false);
    }, 140);
  }, [clearCloseTimer, pinned]);

  const effectiveOpen = (open || pinned) && !suppressed;

  useLayoutEffect(() => {
    if (!effectiveOpen || !wrapRef.current) return;
    const place = () => {
      if (!wrapRef.current) return;
      setPopoverStyle(clampPopoverPosition(wrapRef.current.getBoundingClientRect(), 400, 312));
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [effectiveOpen, citations.length]);

  useEffect(() => {
    if (!effectiveOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (wrapRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
      setPinned(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        setPinned(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [effectiveOpen]);

  useEffect(() => () => clearCloseTimer(), [clearCloseTimer]);

  const hasError = citations.some((c) => c.status === "error");
  const isSaving = citations.some((c) => c.status === "saving");

  return (
    <div
      ref={wrapRef}
      className="cite-pill-wrap"
      role="group"
      aria-label="引用卡片"
      onMouseEnter={() => {
        clearCloseTimer();
        setOpen(true);
      }}
      onMouseLeave={scheduleClose}
    >
      <div className="sr-only">
        {citations.map((card, index) => (
          <span key={card.id}>
            引用 {index + 1}：{card.text}
          </span>
        ))}
      </div>
      <div className="cite-pill-shell">
        <button
          type="button"
          className={`cite-pill${hasError ? " is-error" : ""}`}
          aria-expanded={effectiveOpen}
          aria-label={`查看 ${citations.length} 条引用`}
          onClick={() => {
            clearCloseTimer();
            setPinned((prev) => !prev);
            setOpen(true);
          }}
        >
          <span className="cite-pill__dot" aria-hidden="true" />
          <span>
            {citations.length} 条引用{isSaving ? " · 保存中" : hasError ? " · 待重试" : ""}
          </span>
        </button>
        <button
          type="button"
          className="cite-pill__clear"
          aria-label="移除全部引用"
          title="清除全部引用"
          disabled={disabled}
          onClick={(e) => {
            e.stopPropagation();
            setOpen(false);
            setPinned(false);
            if (onClearAll) onClearAll();
            else citations.forEach((card) => onRemove(card.id));
          }}
        >
          ×
        </button>
      </div>

      {effectiveOpen && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={popoverRef}
              className="cite-stack-popover"
              style={popoverStyle}
              role="dialog"
              aria-label="已引用内容"
              data-selection-ui=""
              onMouseEnter={clearCloseTimer}
              onMouseLeave={scheduleClose}
            >
              {citations.map((card, index) => (
                <div key={card.id} className="cite-stack-item">
                  <span className="cite-stack-item__num">{index + 1}</span>
                  <div className="cite-stack-item__body">
                    <div className="cite-stack-item__kicker">
                      {card.sourceTitle}
                      {card.status === "saving" ? " · 正在保存…" : card.status === "error" ? " · 保存失败" : ""}
                    </div>
                    <div className="cite-stack-item__excerpt" title={card.text}>
                      {card.text}
                    </div>
                    {card.question.trim() ? (
                      <div className="cite-stack-item__question">{card.question}</div>
                    ) : (
                      <div className="cite-stack-item__empty">未附加独立问题（将随主问题共同发送）</div>
                    )}
                    {card.status === "error" ? (
                      <div className="cite-stack-item__err" role="alert">
                        <span>{card.error ?? "引用未保存"}</span>
                        <button type="button" className="fan-more-row__retry" disabled={disabled} onClick={() => onRetry(card.id)}>
                          重试保存
                        </button>
                      </div>
                    ) : null}
                  </div>
                  <div className="cite-stack-item__actions">
                    {onJump ? (
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={`定位并编辑引用 ${index + 1}`}
                        title="跳转并编辑引用问题"
                        onClick={() => {
                          setOpen(false);
                          setPinned(false);
                          onJump(card.id);
                        }}
                      >
                        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M11.5 2.5a1.5 1.5 0 0 1 2.12 2.12L6.2 12.04l-2.7.56.56-2.7 7.44-7.4Z" />
                        </svg>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`移除引用 ${index + 1}`}
                      title="移除这条引用"
                      disabled={disabled}
                      onClick={() => onRemove(card.id)}
                    >
                      ×
                    </button>
                  </div>
                </div>
              ))}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
