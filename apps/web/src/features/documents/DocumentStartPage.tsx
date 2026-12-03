import { useState } from "react";
import { PageHeader } from "../../components/ui";
import { useRouteFeatureGuide } from "../guides";
import { DocumentImportForm } from "./DocumentImportForm";
import type { PdfPreviewHandle } from "./pdf-client";

export interface DocumentStartPageProps {
  /** 测试注入用预览打开器 */
  openPdfPreview?: (file: File) => Promise<PdfPreviewHandle>;
}

export function DocumentStartPage({ openPdfPreview }: DocumentStartPageProps = {}) {
  const [isPdf, setIsPdf] = useState(false);
  useRouteFeatureGuide("document_reading");

  return (
    <main className={`page document-start${isPdf ? " is-pdf" : ""}`}>
      <PageHeader
        eyebrow="精读文档"
        title="导入文档并开始阅读"
        lead="一篇文档建立一个独立会话，支持 TXT、Markdown、DOCX 与 PDF（选择 PDF 后可预览并挑选需要导入的页码）。"
      />
      <section className="document-start__card">
        <DocumentImportForm
          variant="page"
          fileInputLabel="文档"
          onPdfModeChange={setIsPdf}
          openPdfPreview={openPdfPreview}
        />
      </section>
    </main>
  );
}
