import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type MouseEvent } from "react";
import { formatPdfPageRanges, parsePdfPageRanges } from "@clew/capture-contracts";
import { Icon } from "../../components/ui";
import { openPdfPreview, type PdfPreviewHandle } from "./pdf-client";

export interface PdfPagePickerState {
  status: "loading" | "ready" | "preview-error";
  totalPages: number;
  selectedPages: number[];
  /** true 表示当前允许提交导入（就绪且页码有效，或预览失败降级整份导入） */
  valid: boolean;
  errorMessage?: string;
}

export interface PdfPagePickerProps {
  file: File;
  disabled?: boolean;
  openPreview?: (file: File) => Promise<PdfPreviewHandle>;
  onStateChange: (state: PdfPagePickerState) => void;
}

interface ThumbnailTileProps {
  pageNumber: number;
  selected: boolean;
  disabled: boolean;
  aspectRatio: number;
  handle: PdfPreviewHandle;
  scrollRoot: HTMLDivElement | null;
  onSelect: (pageNumber: number, shiftKey: boolean) => void;
}

const PdfPageThumbnailTile = memo(function PdfPageThumbnailTile({
  pageNumber,
  selected,
  disabled,
  aspectRatio: initialAspectRatio,
  handle,
  scrollRoot,
  onSelect,
}: ThumbnailTileProps) {
  const tileRef = useRef<HTMLButtonElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [nearViewport, setNearViewport] = useState(() => typeof IntersectionObserver === "undefined" || pageNumber <= 8);
  const [rendered, setRendered] = useState(false);
  const [renderFailed, setRenderFailed] = useState(false);
  const [aspectRatio, setAspectRatio] = useState(initialAspectRatio);

  useEffect(() => {
    setAspectRatio(initialAspectRatio);
  }, [initialAspectRatio]);

  useEffect(() => {
    if (nearViewport) return;
    const node = tileRef.current;
    if (!node || typeof IntersectionObserver === "undefined") {
      setNearViewport(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setNearViewport(true);
          observer.disconnect();
        }
      },
      { root: scrollRoot, rootMargin: "280px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [nearViewport, scrollRoot]);

  useEffect(() => {
    if (!nearViewport || rendered) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const controller = new AbortController();
    const cssWidth = tileRef.current?.clientWidth || 210;

    void handle
      .renderPageToCanvas(pageNumber, canvas, cssWidth, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        if (result?.aspectRatio) setAspectRatio(result.aspectRatio);
        setRendered(true);
        setRenderFailed(false);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setRenderFailed(true);
      });

    return () => {
      controller.abort();
    };
  }, [handle, nearViewport, pageNumber, rendered]);

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (disabled) return;
    onSelect(pageNumber, event.shiftKey);
  };

  return (
    <button
      ref={tileRef}
      type="button"
      className={`pdf-page-tile${selected ? " is-selected" : ""}${rendered ? " is-rendered" : ""}`}
      aria-pressed={selected}
      aria-label={`第 ${pageNumber} 页，${selected ? "已选中" : "未选中"}`}
      disabled={disabled}
      onClick={handleClick}
    >
      <span className="pdf-page-tile__paper" style={{ aspectRatio: String(aspectRatio) }}>
        <canvas
          ref={canvasRef}
          className={`pdf-page-tile__canvas${rendered ? " is-ready" : ""}`}
          aria-hidden="true"
        />
        {!rendered && !renderFailed ? (
          <span className="pdf-page-tile__skeleton" aria-hidden="true">
            <span className="pdf-page-tile__skeleton-line is-title" />
            <span className="pdf-page-tile__skeleton-line" />
            <span className="pdf-page-tile__skeleton-line is-short" />
            <span className="pdf-page-tile__skeleton-line" />
          </span>
        ) : null}
        {renderFailed ? (
          <span className="pdf-page-tile__fallback" aria-hidden="true">
            <Icon name="file-text" size={18} />
            <span>第 {pageNumber} 页</span>
          </span>
        ) : null}
        <span className="pdf-page-tile__badge" aria-hidden="true">
          {pageNumber}
        </span>
      </span>
    </button>
  );
});

/**
 * PDF 逐页缩略图预览与页码范围选择器（Post Editorial 浅色纸墨体系）。
 * - 输入框与缩略图网格双向联动，支持中英文逗号、连字符、波浪线及 Shift 连选；
 * - IntersectionObserver 懒渲染缩略图，避免长文档卡顿；
 * - 若个别异常 PDF 无法在浏览器渲染，温和降级为允许整份上传给后端解析。
 */
export function PdfPagePicker({
  file,
  disabled = false,
  openPreview = openPdfPreview,
  onStateChange,
}: PdfPagePickerProps) {
  const rangeInputId = useId();
  const rangeHintId = useId();
  const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null);

  const [status, setStatus] = useState<"loading" | "ready" | "preview-error">("loading");
  const [handle, setHandle] = useState<PdfPreviewHandle | null>(null);
  const [totalPages, setTotalPages] = useState(0);
  const [defaultAspectRatio, setDefaultAspectRatio] = useState(210 / 297);
  const [selectedPages, setSelectedPages] = useState<number[]>([]);
  const [rangeInput, setRangeInput] = useState("");
  const [rangeError, setRangeError] = useState<string | null>(null);
  const anchorPageRef = useRef<number | null>(null);

  useEffect(() => {
    let active = true;
    let openedHandle: PdfPreviewHandle | null = null;

    setStatus("loading");
    setHandle(null);
    setTotalPages(0);
    setSelectedPages([]);
    setRangeInput("");
    setRangeError(null);
    anchorPageRef.current = null;

    void openPreview(file)
      .then((nextHandle) => {
        if (!active) {
          void nextHandle.destroy();
          return;
        }
        openedHandle = nextHandle;
        const all = Array.from({ length: nextHandle.pageCount }, (_, i) => i + 1);
        setHandle(nextHandle);
        setTotalPages(nextHandle.pageCount);
        setDefaultAspectRatio(nextHandle.defaultAspectRatio);
        setSelectedPages(all);
        setRangeInput(formatPdfPageRanges(all, { spaced: true }));
        setRangeError(null);
        setStatus("ready");
      })
      .catch(() => {
        if (!active) return;
        setHandle(null);
        setTotalPages(0);
        setSelectedPages([]);
        setRangeInput("");
        setRangeError(null);
        setStatus("preview-error");
      });

    return () => {
      active = false;
      if (openedHandle) {
        void openedHandle.destroy();
      }
    };
  }, [file, openPreview]);

  useEffect(() => {
    if (status === "loading") {
      onStateChange({ status: "loading", totalPages: 0, selectedPages: [], valid: false });
      return;
    }
    if (status === "preview-error") {
      onStateChange({ status: "preview-error", totalPages: 0, selectedPages: [], valid: true });
      return;
    }
    const valid = !rangeError && selectedPages.length > 0;
    onStateChange({
      status: "ready",
      totalPages,
      selectedPages,
      valid,
      ...(rangeError ? { errorMessage: rangeError } : {}),
    });
  }, [onStateChange, rangeError, selectedPages, status, totalPages]);

  const selectedSet = useMemo(() => new Set(selectedPages), [selectedPages]);
  const allSelected = totalPages > 0 && selectedPages.length === totalPages;
  const noneSelected = selectedPages.length === 0;
  const pageNumbers = useMemo(
    () => Array.from({ length: totalPages }, (_, index) => index + 1),
    [totalPages],
  );

  const applySelectedPages = useCallback((nextPages: number[]) => {
    const sorted = [...new Set(nextPages)].sort((a, b) => a - b);
    setSelectedPages(sorted);
    setRangeInput(formatPdfPageRanges(sorted, { spaced: true }));
    setRangeError(sorted.length === 0 ? "请至少选择 1 页。" : null);
  }, []);

  const handleTogglePage = useCallback(
    (pageNumber: number, shiftKey: boolean) => {
      const next = new Set(selectedSet);
      const willSelect = !next.has(pageNumber);

      if (shiftKey && anchorPageRef.current !== null && anchorPageRef.current !== pageNumber) {
        const start = Math.min(anchorPageRef.current, pageNumber);
        const end = Math.max(anchorPageRef.current, pageNumber);
        for (let page = start; page <= end; page += 1) {
          if (willSelect) next.add(page);
          else next.delete(page);
        }
      } else {
        if (willSelect) next.add(pageNumber);
        else next.delete(pageNumber);
      }

      anchorPageRef.current = pageNumber;
      applySelectedPages([...next]);
    },
    [applySelectedPages, selectedSet],
  );

  const handleRangeInputChange = (value: string) => {
    setRangeInput(value);
    const parsed = parsePdfPageRanges(value, { totalPages });
    if (parsed.ok) {
      setSelectedPages(parsed.pages);
      setRangeError(null);
    } else {
      setSelectedPages(parsed.validPages);
      setRangeError(parsed.message);
    }
  };

  const handleRangeInputBlur = () => {
    const parsed = parsePdfPageRanges(rangeInput, { totalPages });
    if (parsed.ok) {
      setRangeInput(parsed.normalizedDisplay);
    }
  };

  const handleSelectAll = () => {
    anchorPageRef.current = null;
    applySelectedPages(pageNumbers);
  };

  const handleClearAll = () => {
    anchorPageRef.current = null;
    applySelectedPages([]);
  };

  if (status === "loading") {
    return (
      <div className="pdf-picker pdf-picker--loading" role="status" aria-live="polite">
        <div className="pdf-picker__loading-bar">
          <span>正在读取 PDF 页面信息…</span>
        </div>
        <div className="pdf-picker__grid-viewport">
          <div className="pdf-picker__grid">
            {[1, 2, 3, 4].map((index) => (
              <div key={index} className="pdf-page-tile pdf-page-tile--placeholder" aria-hidden="true">
                <span className="pdf-page-tile__paper" style={{ aspectRatio: String(defaultAspectRatio) }}>
                  <span className="pdf-page-tile__skeleton">
                    <span className="pdf-page-tile__skeleton-line is-title" />
                    <span className="pdf-page-tile__skeleton-line" />
                    <span className="pdf-page-tile__skeleton-line is-short" />
                  </span>
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  }

  if (status === "preview-error" || !handle) {
    return (
      <div className="pdf-picker__fallback-notice" role="status">
        <Icon name="info" size={16} />
        <div>
          <p className="pdf-picker__fallback-title">无法在本地生成此 PDF 的逐页预览</p>
          <p className="pdf-picker__fallback-desc">可直接点击「导入」提交整份文档，由服务端解析器读取内容。</p>
        </div>
      </div>
    );
  }

  return (
    <div className="pdf-picker">
      <div className="pdf-picker__range-section">
        <div className="pdf-picker__row-head">
          <label className="pdf-picker__label" htmlFor={rangeInputId}>
            选择页面
          </label>
          <div className="pdf-picker__range-meta">
            <span
              className={`pdf-picker__count${rangeError || noneSelected ? " is-error" : ""}`}
              aria-live="polite"
            >
              已选 {selectedPages.length} / {totalPages} 页
            </span>
            <button
              type="button"
              className="pdf-picker__quick-btn"
              disabled={disabled || allSelected}
              onClick={handleSelectAll}
            >
              全选
            </button>
            <button
              type="button"
              className="pdf-picker__quick-btn"
              disabled={disabled || noneSelected}
              onClick={handleClearAll}
            >
              清空
            </button>
          </div>
        </div>

        <input
          id={rangeInputId}
          type="text"
          className={`pdf-picker__input${rangeError ? " is-invalid" : ""}`}
          value={rangeInput}
          placeholder={`例如 1, 4-5, 8-${Math.max(8, totalPages)}`}
          disabled={disabled}
          aria-invalid={Boolean(rangeError)}
          aria-describedby={rangeHintId}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => handleRangeInputChange(event.target.value)}
          onBlur={handleRangeInputBlur}
        />

        <p
          id={rangeHintId}
          className={`pdf-picker__hint${rangeError ? " is-error" : ""}`}
          role={rangeError ? "alert" : undefined}
        >
          {rangeError ?? "输入页码或范围，用逗号分隔（例如 1-10, 12）。点击缩略图可增删，按住 Shift 可连选。"}
        </p>
      </div>

      <div className="pdf-picker__preview-section">
        <div className="pdf-picker__row-head">
          <span className="pdf-picker__label">预览</span>
          {!allSelected && selectedPages.length > 0 ? (
            <span className="pdf-picker__savings-hint">仅解析并导入所选页面，未选页不消耗解析与翻译额度</span>
          ) : null}
        </div>

        <div ref={setScrollRoot} className="pdf-picker__grid-viewport">
          <div className="pdf-picker__grid" role="group" aria-label="PDF 页面缩略图预览">
            {pageNumbers.map((pageNumber) => (
              <PdfPageThumbnailTile
                key={pageNumber}
                pageNumber={pageNumber}
                selected={selectedSet.has(pageNumber)}
                disabled={disabled}
                aspectRatio={defaultAspectRatio}
                handle={handle}
                scrollRoot={scrollRoot}
                onSelect={handleTogglePage}
              />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
