import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { RESEARCH_IMPORT_MAX_BYTES, type ResearchDocumentView } from "@clew/capture-contracts";
import type { ApiClient } from "../../api/client";
import { ApiRequestError } from "../../api/errors";
import { ServicesProvider, type AppServices } from "../../app/services";
import { DocumentImportModal } from "./DocumentImportModal";
import { DocumentStartPage } from "./DocumentStartPage";
import { preparePdfForUpload, type PdfPreviewHandle } from "./pdf-client";

function mockDocumentView(): ResearchDocumentView {
  const now = "2026-11-29T00:00:00.000Z";
  return {
    document: {
      id: "doc-1",
      sessionId: "sess-1",
      rootNodeId: "sess-1",
      attachmentId: "att-1",
      importTaskId: "task-1",
      translationMode: "none",
      translationGeneration: 0,
      status: "importing",
      createdAt: now,
      updatedAt: now,
    },
  };
}

function createFakePreviewHandle(pageCount: number): PdfPreviewHandle {
  return {
    pageCount,
    defaultAspectRatio: 210 / 297,
    renderPageToCanvas: vi.fn(async () => ({ aspectRatio: 210 / 297 })),
    destroy: vi.fn(async () => undefined),
  };
}

function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === "function") {
    return blob.arrayBuffer().then((buffer) => new Uint8Array(buffer));
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read blob"));
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.readAsArrayBuffer(blob);
  });
}

async function createRealPdfFile(pageCount: number, name = "attention.pdf"): Promise<File> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= pageCount; i += 1) {
    const page = doc.addPage([420, 595]);
    page.drawText(`Page ${i}`, { x: 40, y: 520, size: 18, font });
  }
  const bytes = await doc.save();
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new File([copy], name, { type: "application/pdf" });
}

describe("文档阅读导入与 PDF 逐页选页", () => {
  it("PDF 缩略图网格与页码范围输入框双向联动，支持 Shift 连选、中文标点、清空/全选与越界校验", async () => {
    const user = userEvent.setup();
    const createDocumentSession = vi.fn<ApiClient["createDocumentSession"]>(async () => mockDocumentView());
    const api = { createDocumentSession } as unknown as ApiClient;
    const handle = createFakePreviewHandle(6);
    const openPreview = vi.fn(async () => handle);
    const pdfFile = await createRealPdfFile(6, "paper.pdf");

    render(
      <ServicesProvider services={{ api } as AppServices}>
        <MemoryRouter initialEntries={["/"]}>
          <Routes>
            <Route
              path="/"
              element={
                <DocumentImportModal open onClose={() => undefined} openPdfPreview={openPreview} />
              }
            />
            <Route path="/nodes/:nodeId/documents/:documentId" element={<div>阅读页</div>} />
          </Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );

    const fileInput = screen.getByLabelText("选择文档");
    await user.upload(fileInput, pdfFile);

    const rangeInput = await screen.findByLabelText("选择页面");
    expect(rangeInput).toHaveValue("1-6");
    expect(screen.getByText("已选 6 / 6 页")).toBeInTheDocument();

    const submitBtn = screen.getByRole("button", { name: "导入" });
    expect(submitBtn).toBeEnabled();

    // 点击第 2 页取消选中 -> 同步为 "1, 3-6"
    await user.click(screen.getByRole("button", { name: "第 2 页，已选中" }));
    expect(rangeInput).toHaveValue("1, 3-6");
    expect(screen.getByText("已选 5 / 6 页")).toBeInTheDocument();

    // 点击「清空」-> 0 页且禁用导入
    await user.click(screen.getByRole("button", { name: "清空" }));
    expect(rangeInput).toHaveValue("");
    expect(screen.getByText("已选 0 / 6 页")).toBeInTheDocument();
    expect(submitBtn).toBeDisabled();

    // 点击第 1 页，再 Shift+点击第 3 页 -> 选中 1-3
    await user.click(screen.getByRole("button", { name: "第 1 页，未选中" }));
    fireEvent.click(screen.getByRole("button", { name: "第 3 页，未选中" }), { shiftKey: true });
    expect(rangeInput).toHaveValue("1-3");
    expect(screen.getByText("已选 3 / 6 页")).toBeInTheDocument();

    // 输入中文逗号 + 越界页码 -> 实时报错并禁用导入
    await user.clear(rangeInput);
    await user.type(rangeInput, "1，4-5, 9");
    expect(screen.getByRole("alert")).toHaveTextContent("第 9 页超出总页数（共 6 页）");
    expect(submitBtn).toBeDisabled();

    // 修正为有效范围并失焦格式化
    await user.clear(rangeInput);
    await user.type(rangeInput, "1，4-5");
    fireEvent.blur(rangeInput);
    expect(rangeInput).toHaveValue("1, 4-5");
    expect(screen.getByText("已选 3 / 6 页")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "第 4 页，已选中" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "第 2 页，未选中" })).toHaveAttribute("aria-pressed", "false");
    expect(submitBtn).toBeEnabled();

    // 提交裁剪并上传：验证只裁剪出 3 页且传入 X-PDF-Source-Pages="1,4-5"
    await user.click(submitBtn);
    await waitFor(() => expect(createDocumentSession).toHaveBeenCalledTimes(1));
    const [uploadedBlob, uploadedName, uploadedMime, uploadedMode, , pdfOptions] =
      createDocumentSession.mock.calls[0]!;
    expect(uploadedName).toBe("paper.pdf");
    expect(uploadedMime).toBe("application/pdf");
    expect(uploadedMode).toBe("none");
    expect(pdfOptions).toEqual({ sourcePages: "1,4-5", totalPages: 6 });

    const uploadedBytes = await readBlobBytes(uploadedBlob);
    const croppedDoc = await PDFDocument.load(uploadedBytes);
    expect(croppedDoc.getPageCount()).toBe(3);
  });

  it("优先在选文件阶段拦截超过 20 MiB 的 PDF，不进入选页预览", async () => {
    const user = userEvent.setup();
    const api = { createDocumentSession: vi.fn() } as unknown as ApiClient;
    const openPreview = vi.fn();

    render(
      <ServicesProvider services={{ api } as AppServices}>
        <MemoryRouter>
          <DocumentStartPage openPdfPreview={openPreview} />
        </MemoryRouter>
      </ServicesProvider>,
    );

    const oversized = new File([new Uint8Array(16)], "huge.pdf", { type: "application/pdf" });
    Object.defineProperty(oversized, "size", { value: RESEARCH_IMPORT_MAX_BYTES + 1 });

    await user.upload(screen.getByLabelText("文档"), oversized);
    expect(screen.getByRole("alert")).toHaveTextContent("20 MB");
    expect(openPreview).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "导入" })).toBeDisabled();
  });

  it("预览失败时温和降级为整份导入，且非 PDF 文件保持紧凑表单并统一使用「导入」按钮", async () => {
    const user = userEvent.setup();
    const createDocumentSession = vi.fn<ApiClient["createDocumentSession"]>(async () => mockDocumentView());
    const api = { createDocumentSession } as unknown as ApiClient;
    const openPreview = vi.fn(async () => {
      throw new Error("corrupt preview");
    });

    const { unmount } = render(
      <ServicesProvider services={{ api } as AppServices}>
        <MemoryRouter initialEntries={["/documents/new"]}>
          <Routes>
            <Route path="/documents/new" element={<DocumentStartPage openPdfPreview={openPreview} />} />
            <Route path="/nodes/:nodeId/documents/:documentId" element={<div>阅读页</div>} />
          </Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );

    const brokenPdf = new File(["%PDF-broken"], "broken.pdf", { type: "application/pdf" });
    await user.upload(screen.getByLabelText("文档"), brokenPdf);
    expect(await screen.findByText("无法在本地生成此 PDF 的逐页预览")).toBeInTheDocument();
    const importBtn = screen.getByRole("button", { name: "导入" });
    expect(importBtn).toBeEnabled();
    await user.click(importBtn);
    await waitFor(() => expect(createDocumentSession).toHaveBeenCalledTimes(1));
    expect(createDocumentSession.mock.calls[0]![5]).toBeUndefined();
    unmount();

    // 非 PDF（TXT）流程
    createDocumentSession.mockClear();
    render(
      <ServicesProvider services={{ api } as AppServices}>
        <MemoryRouter initialEntries={["/documents/new"]}>
          <Routes>
            <Route path="/documents/new" element={<DocumentStartPage openPdfPreview={openPreview} />} />
            <Route path="/nodes/:nodeId/documents/:documentId" element={<div>阅读页</div>} />
          </Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );

    const txt = new File(["hello"], "notes.txt", { type: "text/plain" });
    await user.upload(screen.getByLabelText("文档"), txt);
    expect(screen.queryByLabelText("选择页面")).not.toBeInTheDocument();
    await user.click(screen.getByLabelText("翻译为中文"));
    await user.click(screen.getByRole("button", { name: "导入" }));
    await waitFor(() => expect(createDocumentSession).toHaveBeenCalledTimes(1));
    expect(createDocumentSession.mock.calls[0]![3]).toBe("zh-CN");
    expect(createDocumentSession.mock.calls[0]![5]).toBeUndefined();
  });

  it("preparePdfForUpload 全选时不重编码，裁剪失败时降级为 parser-filter", async () => {
    const realPdf = await createRealPdfFile(4, "sample.pdf");
    const full = await preparePdfForUpload(realPdf, [1, 2, 3, 4], 4);
    expect(full.trimmed).toBe(false);
    expect(full.blob).toBe(realPdf);
    expect(full.pdfOptions).toBeUndefined();

    const invalidPdf = new File(["%PDF-not-parseable-by-pdflib"], "enc.pdf", { type: "application/pdf" });
    const fallback = await preparePdfForUpload(invalidPdf, [2, 4], 6);
    expect(fallback.trimmed).toBe(false);
    expect(fallback.blob).toBe(invalidPdf);
    expect(fallback.pdfOptions).toEqual({ pageRanges: "2,4", totalPages: 6 });
  });

  it("服务端返回 413 file_too_large 时展示清晰的 20 MB 超限文案", async () => {
    const user = userEvent.setup();
    const createDocumentSession = vi.fn(async () => {
      throw new ApiRequestError(413, "file_too_large", "File exceeds the 20 MiB limit");
    });
    const api = { createDocumentSession } as unknown as ApiClient;
    render(
      <ServicesProvider services={{ api } as AppServices}>
        <MemoryRouter initialEntries={["/documents/new"]}>
          <Routes>
            <Route path="/documents/new" element={<DocumentStartPage />} />
          </Routes>
        </MemoryRouter>
      </ServicesProvider>,
    );

    const txt = new File(["hello"], "big.txt", { type: "text/plain" });
    await user.upload(screen.getByLabelText("文档"), txt);
    await user.click(screen.getByRole("button", { name: "导入" }));
    expect(await screen.findByText("文件超过 20 MB 上限，请选择更小的文件。")).toBeInTheDocument();
  });
});
