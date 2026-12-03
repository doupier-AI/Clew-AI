import { useEffect, useState, type RefObject } from "react";
import { Dialog } from "../../components/ui";
import { DocumentImportForm } from "./DocumentImportForm";
import type { PdfPreviewHandle } from "./pdf-client";

export interface DocumentImportModalProps {
  open: boolean;
  onClose: () => void;
  returnFocusTo?: RefObject<HTMLElement | null>;
  /** 测试注入用预览打开器 */
  openPdfPreview?: (file: File) => Promise<PdfPreviewHandle>;
}

/**
 * 全局「精读文档」弹窗：在任意页面通过侧栏书本入口唤起，
 * 选定 PDF 时自动展开逐页缩略图与页码范围选择器，幂等创建文档阅读会话。
 */
export function DocumentImportModal({
  open,
  onClose,
  returnFocusTo,
  openPdfPreview,
}: DocumentImportModalProps) {
  const [busy, setBusy] = useState(false);
  const [isPdf, setIsPdf] = useState(false);

  useEffect(() => {
    if (!open) {
      setBusy(false);
      setIsPdf(false);
    }
  }, [open]);

  return (
    <Dialog
      open={open}
      onClose={busy ? undefined : onClose}
      dismissible={!busy}
      size={isPdf ? "lg" : "md"}
      title="精读文档"
      returnFocusTo={returnFocusTo}
      className={isPdf ? "doc-import-dialog doc-import-dialog--pdf" : "doc-import-dialog"}
    >
      <div className="doc-import-dialog__body">
        <DocumentImportForm
          variant="modal"
          fileInputLabel="选择文档"
          onCancel={onClose}
          onBusyChange={setBusy}
          onPdfModeChange={setIsPdf}
          onImported={() => onClose()}
          openPdfPreview={openPdfPreview}
        />
      </div>
    </Dialog>
  );
}
