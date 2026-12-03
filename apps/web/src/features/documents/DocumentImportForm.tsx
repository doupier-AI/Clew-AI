import { useCallback, useId, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { RESEARCH_IMPORT_MAX_BYTES, formatPdfPageRanges, type ResearchDocumentTranslationMode, type ResearchDocumentView } from "@clew/capture-contracts";
import { useServices } from "../../app/services";
import { Icon } from "../../components/ui";
import { IMPORT_ACCEPT, IMPORT_MAX_BYTES_LABEL, importUploadErrorCopy, resolveImportMimeType, validateImportFile } from "../imports/import-file";
import { notifySessionsChanged } from "../navigation/session-events";
import { preparePdfForUpload, type PdfPreviewHandle } from "./pdf-client";
import { PdfPagePicker, type PdfPagePickerState } from "./PdfPagePicker";

export interface DocumentImportFormProps {
  variant: "modal" | "page";
  /** 文件 input 的无障碍名称（独立页保持「文档」以稳定兼容既有选择器）。 */
  fileInputLabel?: string;
  onCancel?: () => void;
  onBusyChange?: (busy: boolean) => void;
  onPdfModeChange?: (isPdf: boolean) => void;
  onImported?: (view: ResearchDocumentView) => void;
  /** 测试注入用预览打开器，生产默认使用浏览器 pdfjs-dist。 */
  openPdfPreview?: (file: File) => Promise<PdfPreviewHandle>;
}

const INITIAL_PDF_STATE: PdfPagePickerState = {
  status: "loading",
  totalPages: 0,
  selectedPages: [],
  valid: false,
};

/**
 * 统一文档阅读导入表单：供侧栏「精读文档」弹窗与 `/documents/new` 独立页共用。
 * - 选文件时即严格校验格式与 20 MiB 上限；
 * - 选中 PDF 后展开逐页缩略图预览与页码范围双向联动，并在提交前裁剪未选页；
 * - 全格式统一主按钮文案「导入」。
 */
export function DocumentImportForm({
  variant,
  fileInputLabel = "选择文档",
  onCancel,
  onBusyChange,
  onPdfModeChange,
  onImported,
  openPdfPreview,
}: DocumentImportFormProps) {
  const { api } = useServices();
  const navigate = useNavigate();
  const radioName = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [file, setFile] = useState<File | null>(null);
  const [translationMode, setTranslationMode] = useState<ResearchDocumentTranslationMode>("none");
  const [dragActive, setDragActive] = useState(false);
  const [busyPhase, setBusyPhase] = useState<"idle" | "cropping" | "uploading">("idle");
  const [error, setError] = useState<string | null>(null);
  const [pdfState, setPdfState] = useState<PdfPagePickerState>(INITIAL_PDF_STATE);
  const submissionRef = useRef<{ signature: string; idempotencyKey: string } | null>(null);

  const busy = busyPhase !== "idle";
  const resolvedMime = file ? resolveImportMimeType(file.name, file.type) : null;
  const isPdf = resolvedMime === "application/pdf";

  const updateBusy = useCallback(
    (next: "idle" | "cropping" | "uploading") => {
      setBusyPhase(next);
      onBusyChange?.(next !== "idle");
    },
    [onBusyChange],
  );

  const chooseFile = useCallback(
    (candidate: File | undefined) => {
      if (!candidate) return;
      const problem = validateImportFile(candidate.name, candidate.type, candidate.size);
      if (problem) {
        setError(problem);
        return;
      }
      const mime = resolveImportMimeType(candidate.name, candidate.type);
      if (!mime) {
        setError("仅支持 TXT、Markdown、DOCX 和文本型 PDF 文件。");
        return;
      }
      setError(null);
      setFile(candidate);
      submissionRef.current = null;
      const nextIsPdf = mime === "application/pdf";
      setPdfState(INITIAL_PDF_STATE);
      onPdfModeChange?.(nextIsPdf);
    },
    [onPdfModeChange],
  );

  const handlePdfStateChange = useCallback((next: PdfPagePickerState) => {
    setPdfState(next);
  }, []);

  const canSubmit = Boolean(file) && !busy && (!isPdf || pdfState.valid);

  async function submit() {
    if (!file || busy) return;
    const mime = resolveImportMimeType(file.name, file.type);
    if (!mime) {
      setError("仅支持 TXT、Markdown、DOCX 和文本型 PDF 文件。");
      return;
    }
    if (mime === "application/pdf" && !pdfState.valid) {
      setError(pdfState.errorMessage ?? "请先选择有效的 PDF 页码范围。");
      return;
    }

    const pdfSelectionKey =
      mime === "application/pdf" && pdfState.status === "ready"
        ? formatPdfPageRanges(pdfState.selectedPages, { spaced: false })
        : "all";
    const signature = `${file.name}:${file.size}:${file.lastModified}:${translationMode}:${pdfSelectionKey}`;
    if (!submissionRef.current || submissionRef.current.signature !== signature) {
      submissionRef.current = { signature, idempotencyKey: crypto.randomUUID() };
    }

    setError(null);
    try {
      let uploadBlob: Blob = file;
      let pdfOptions: import("../../api/client").DocumentSessionPdfOptions | undefined;

      if (mime === "application/pdf" && pdfState.status === "ready" && pdfState.totalPages > 0) {
        const isPartial = pdfState.selectedPages.length < pdfState.totalPages;
        updateBusy(isPartial ? "cropping" : "uploading");
        const prepared = await preparePdfForUpload(file, pdfState.selectedPages, pdfState.totalPages);
        if (prepared.blob.size > RESEARCH_IMPORT_MAX_BYTES) {
          throw new Error(`裁剪后的 PDF 仍超过 ${IMPORT_MAX_BYTES_LABEL} 上限，请减少所选页数后重试。`);
        }
        uploadBlob = prepared.blob;
        pdfOptions = prepared.pdfOptions;
      }

      updateBusy("uploading");
      const view = await api.createDocumentSession(
        uploadBlob,
        file.name,
        mime,
        translationMode,
        submissionRef.current.idempotencyKey,
        pdfOptions,
      );
      notifySessionsChanged();
      onImported?.(view);
      navigate(`/nodes/${encodeURIComponent(view.document.rootNodeId)}/documents/${encodeURIComponent(view.document.id)}`);
    } catch (cause) {
      setError(cause instanceof Error && cause.message.startsWith("裁剪后的 PDF") ? cause.message : importUploadErrorCopy(cause));
    } finally {
      updateBusy("idle");
    }
  }

  const submitLabel =
    busyPhase === "cropping"
      ? "正在裁剪页面…"
      : busyPhase === "uploading"
        ? "正在导入…"
        : "导入";

  return (
    <div
      className={`doc-import-form doc-import-form--${variant}${isPdf ? " is-pdf" : ""}`}
      onDragEnter={(event) => {
        if (!busy) {
          event.preventDefault();
          setDragActive(true);
        }
      }}
      onDragOver={(event) => {
        if (!busy) event.preventDefault();
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setDragActive(false);
        }
      }}
      onDrop={(event) => {
        event.preventDefault();
        setDragActive(false);
        if (!busy) chooseFile(event.dataTransfer.files[0]);
      }}
    >
      <input
        ref={fileInputRef}
        className="sr-only"
        type="file"
        aria-label={fileInputLabel}
        accept={`${IMPORT_ACCEPT},text/plain,text/markdown,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document`}
        disabled={busy}
        onChange={(event) => {
          chooseFile(event.currentTarget.files?.[0]);
          event.currentTarget.value = "";
        }}
      />

      {!isPdf ? (
        <>
          {variant === "modal" ? (
            <p className="doc-import-form__desc">
              导入 TXT / Markdown / DOCX / 文本型 PDF 作为独立阅读会话（单文件上限 {IMPORT_MAX_BYTES_LABEL}）；导入不会自动提问或生成回答。
            </p>
          ) : null}

          <button
            type="button"
            className={`doc-import-dropzone${dragActive ? " is-drag" : ""}${file ? " has-file" : ""}`}
            disabled={busy}
            onClick={() => fileInputRef.current?.click()}
          >
            <Icon name="file-text" size={20} className="doc-import-dropzone__icon" />
            <span className="doc-import-dropzone__text">
              {file ? `${file.name}（${formatFileSize(file.size)}）` : "点击选择本地文件，或将文档拖到这里"}
            </span>
            <span className="doc-import-dropzone__sub">
              {file ? "点击更换文件" : `支持 TXT、Markdown、DOCX、PDF，最大 ${IMPORT_MAX_BYTES_LABEL}`}
            </span>
          </button>

          <div className="doc-import-translation-row">
            <span className="doc-import-translation-row__label">阅读正文</span>
            <div className="clew-ui-segmented" role="radiogroup" aria-label="阅读正文选项">
              <label className={`clew-ui-segmented__item doc-import-seg-option${translationMode === "none" ? " is-active" : ""}`}>
                <input
                  className="sr-only"
                  type="radio"
                  name={radioName}
                  value="none"
                  checked={translationMode === "none"}
                  disabled={busy}
                  onChange={() => setTranslationMode("none")}
                />
                <span>不翻译（保留原文）</span>
              </label>
              <label className={`clew-ui-segmented__item doc-import-seg-option${translationMode === "zh-CN" ? " is-active" : ""}`}>
                <input
                  className="sr-only"
                  type="radio"
                  name={radioName}
                  value="zh-CN"
                  checked={translationMode === "zh-CN"}
                  disabled={busy}
                  onChange={() => setTranslationMode("zh-CN")}
                />
                <span>翻译为中文</span>
              </label>
            </div>
          </div>
        </>
      ) : (
        <>
          <div className={`doc-import-pdf-bar${dragActive ? " is-drag" : ""}`}>
            <div className="doc-import-pdf-bar__file">
              <Icon name="file-text" size={16} className="doc-import-pdf-bar__icon" />
              <div className="doc-import-pdf-bar__meta">
                <span className="doc-import-pdf-bar__name" title={file!.name}>
                  {file!.name}
                </span>
                <span className="doc-import-pdf-bar__sub">
                  {formatFileSize(file!.size)}
                  {pdfState.totalPages > 0 ? ` · 共 ${pdfState.totalPages} 页` : ""}
                </span>
              </div>
              <button
                type="button"
                className="clew-ui-btn clew-ui-btn--secondary doc-import-pdf-bar__change"
                disabled={busy}
                onClick={() => fileInputRef.current?.click()}
              >
                更换文件
              </button>
            </div>

            <div className="clew-ui-segmented clew-ui-segmented--sm" role="radiogroup" aria-label="阅读正文选项">
              <label className={`clew-ui-segmented__item doc-import-seg-option${translationMode === "none" ? " is-active" : ""}`}>
                <input
                  className="sr-only"
                  type="radio"
                  name={radioName}
                  value="none"
                  checked={translationMode === "none"}
                  disabled={busy}
                  onChange={() => setTranslationMode("none")}
                />
                <span>保留原文</span>
              </label>
              <label className={`clew-ui-segmented__item doc-import-seg-option${translationMode === "zh-CN" ? " is-active" : ""}`}>
                <input
                  className="sr-only"
                  type="radio"
                  name={radioName}
                  value="zh-CN"
                  checked={translationMode === "zh-CN"}
                  disabled={busy}
                  onChange={() => setTranslationMode("zh-CN")}
                />
                <span>翻译为中文</span>
              </label>
            </div>
          </div>

          <PdfPagePicker
            file={file!}
            disabled={busy}
            openPreview={openPdfPreview}
            onStateChange={handlePdfStateChange}
          />
        </>
      )}

      {error ? (
        <p className="doc-import-form__error" role="alert">
          {error}
        </p>
      ) : null}

      <div className="doc-import-form__foot">
        {onCancel ? (
          <button type="button" className="clew-ui-btn clew-ui-btn--secondary" disabled={busy} onClick={onCancel}>
            取消
          </button>
        ) : null}
        <button
          type="button"
          className="clew-ui-btn clew-ui-btn--primary"
          disabled={!canSubmit}
          onClick={() => void submit()}
        >
          {submitLabel}
        </button>
      </div>
    </div>
  );
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
