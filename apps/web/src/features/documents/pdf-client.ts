import { RESEARCH_IMPORT_MAX_BYTES, formatPdfPageRanges } from "@clew/capture-contracts";
import type { DocumentSessionPdfOptions } from "../../api/client";

export interface PdfPreviewHandle {
  readonly pageCount: number;
  readonly defaultAspectRatio: number;
  renderPageToCanvas(
    pageNumber: number,
    canvas: HTMLCanvasElement,
    targetCssWidth: number,
    signal?: AbortSignal,
  ): Promise<{ aspectRatio: number }>;
  destroy(): Promise<void>;
}

export interface PreparedPdfUpload {
  blob: Blob;
  pdfOptions?: DocumentSessionPdfOptions;
  trimmed: boolean;
}

const DEFAULT_A4_ASPECT_RATIO = 210 / 297;
const MAX_CONCURRENT_RENDERS = 3;

let workerConfigured = false;

async function loadPdfJs() {
  const [pdfjs, workerModule] = await Promise.all([
    import("pdfjs-dist"),
    import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
  ]);
  if (!workerConfigured) {
    pdfjs.GlobalWorkerOptions.workerSrc = workerModule.default;
    workerConfigured = true;
  }
  return pdfjs;
}

function clampAspectRatio(width: number, height: number): number {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return DEFAULT_A4_ASPECT_RATIO;
  }
  return Math.min(2.1, Math.max(0.45, width / height));
}

function createRenderQueue(limit: number) {
  let active = 0;
  const waiting: Array<() => void> = [];

  async function acquire(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    if (active < limit) {
      active += 1;
      return true;
    }
    return new Promise<boolean>((resolve) => {
      const onAbort = () => {
        const index = waiting.indexOf(grant);
        if (index >= 0) waiting.splice(index, 1);
        resolve(false);
      };
      const grant = () => {
        signal?.removeEventListener("abort", onAbort);
        if (signal?.aborted) {
          release();
          resolve(false);
          return;
        }
        resolve(true);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      waiting.push(grant);
    });
  }

  function release() {
    const next = waiting.shift();
    if (next) {
      next();
    } else {
      active = Math.max(0, active - 1);
    }
  }

  return { acquire, release };
}

/**
 * 浏览器端按需懒加载 pdfjs-dist 打开本地 PDF，用于缩略图网格预览。
 * 同源托管 Worker / CMap / 标准字体且关闭 Wasm，严格满足 Clew CSP。
 */
export async function openPdfPreview(file: File): Promise<PdfPreviewHandle> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const pdfjs = await loadPdfJs();
  const baseUrl = import.meta.env.BASE_URL ?? "/";
  const normalizedBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;

  const loadingTask = pdfjs.getDocument({
    data: bytes,
    cMapUrl: `${normalizedBase}pdfjs/cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${normalizedBase}pdfjs/standard_fonts/`,
    wasmUrl: `${normalizedBase}pdfjs/wasm/`,
    useWasm: false,
    useSystemFonts: true,
    verbosity: pdfjs.VerbosityLevel.ERRORS,
  });

  const doc = await loadingTask.promise;
  if (doc.numPages <= 0) {
    await loadingTask.destroy();
    throw new Error("PDF 文件不包含可预览的页面。");
  }

  let defaultAspectRatio = DEFAULT_A4_ASPECT_RATIO;
  try {
    const firstPage = await doc.getPage(1);
    const viewport = firstPage.getViewport({ scale: 1 });
    defaultAspectRatio = clampAspectRatio(viewport.width, viewport.height);
    firstPage.cleanup();
  } catch {
    // 保留 A4 默认比例
  }

  let destroyed = false;
  const queue = createRenderQueue(MAX_CONCURRENT_RENDERS);

  return {
    pageCount: doc.numPages,
    defaultAspectRatio,
    async renderPageToCanvas(pageNumber, canvas, targetCssWidth, signal) {
      if (destroyed || signal?.aborted) {
        return { aspectRatio: defaultAspectRatio };
      }
      const acquired = await queue.acquire(signal);
      if (!acquired || destroyed) {
        return { aspectRatio: defaultAspectRatio };
      }
      try {
        const page = await doc.getPage(pageNumber);
        if (destroyed || signal?.aborted) {
          page.cleanup();
          return { aspectRatio: defaultAspectRatio };
        }
        const baseViewport = page.getViewport({ scale: 1 });
        const aspectRatio = clampAspectRatio(baseViewport.width, baseViewport.height);
        const dpr = Math.min(typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1, 1.5);
        const width = Math.max(120, Math.min(420, targetCssWidth || 220));
        const scale = (width * dpr) / Math.max(1, baseViewport.width);
        const viewport = page.getViewport({ scale });

        const pixelWidth = Math.max(1, Math.round(viewport.width));
        const pixelHeight = Math.max(1, Math.round(viewport.height));
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;

        const context = canvas.getContext("2d", { alpha: false });
        if (!context) {
          page.cleanup();
          return { aspectRatio };
        }
        context.fillStyle = "#ffffff";
        context.fillRect(0, 0, pixelWidth, pixelHeight);

        const renderTask = page.render({ canvas, canvasContext: context, viewport });
        const onAbort = () => {
          try {
            renderTask.cancel();
          } catch {
            // ignore
          }
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        try {
          await renderTask.promise;
        } catch (cause) {
          const name = cause instanceof Error ? cause.name : "";
          if (name !== "RenderingCancelledException" && !signal?.aborted && !destroyed) {
            throw cause;
          }
        } finally {
          signal?.removeEventListener("abort", onAbort);
          page.cleanup();
        }
        return { aspectRatio };
      } finally {
        queue.release();
      }
    },
    async destroy() {
      if (destroyed) return;
      destroyed = true;
      await loadingTask.destroy().catch(() => undefined);
    },
  };
}

/**
 * 判断是否选中了整份 PDF 的全部页面（1..totalPages）。
 */
export function isFullPdfSelection(selectedPages: readonly number[], totalPages: number): boolean {
  if (totalPages <= 0 || selectedPages.length !== totalPages) return false;
  for (let i = 0; i < totalPages; i += 1) {
    if (selectedPages[i] !== i + 1) return false;
  }
  return true;
}

/**
 * 按用户选中的 1-based 页码准备待上传 PDF：
 * - 全选时直接上传原文件，零重编码损耗；
 * - 部分选页时优先用 pdf-lib 在浏览器端物理裁剪为仅含选中页的 PDF，并附带 X-PDF-Source-Pages 还原真实页码；
 * - 若遇加密/非标 XRef 导致 pdf-lib 无法裁剪，自动降级为上传原 PDF + X-PDF-Page-Ranges，由后端 MinerU 原生过滤。
 */
export async function preparePdfForUpload(
  file: File,
  selectedPages: readonly number[],
  totalPages: number,
): Promise<PreparedPdfUpload> {
  const uniqueSorted = [...new Set(selectedPages.filter((n) => Number.isSafeInteger(n) && n >= 1 && n <= totalPages))]
    .sort((a, b) => a - b);

  if (uniqueSorted.length === 0) {
    throw new Error("请至少选择 1 页。");
  }
  if (isFullPdfSelection(uniqueSorted, totalPages)) {
    return { blob: file, trimmed: false };
  }

  const wireRanges = formatPdfPageRanges(uniqueSorted, { spaced: false });
  try {
    const { PDFDocument } = await import("pdf-lib");
    const sourceBytes = new Uint8Array(await file.arrayBuffer());
    const sourceDoc = await PDFDocument.load(sourceBytes);
    if (sourceDoc.getPageCount() < uniqueSorted[uniqueSorted.length - 1]!) {
      throw new Error("PDF page count mismatch");
    }
    const targetDoc = await PDFDocument.create();
    const indices = uniqueSorted.map((page) => page - 1);
    const copiedPages = await targetDoc.copyPages(sourceDoc, indices);
    for (const page of copiedPages) {
      targetDoc.addPage(page);
    }
    const trimmedBytes = await targetDoc.save();
    if (trimmedBytes.byteLength === 0 || trimmedBytes.byteLength > RESEARCH_IMPORT_MAX_BYTES) {
      throw new Error("Trimmed PDF size out of bounds");
    }
    const normalizedBytes = new Uint8Array(trimmedBytes.byteLength);
    normalizedBytes.set(trimmedBytes);
    return {
      blob: new Blob([normalizedBytes], { type: "application/pdf" }),
      pdfOptions: {
        sourcePages: wireRanges,
        totalPages,
      },
      trimmed: true,
    };
  } catch {
    // 加密权限或非标 PDF：降级交由后端 MinerU 原生 page_range / page_ranges 仅解析选中页
    return {
      blob: file,
      pdfOptions: {
        pageRanges: wireRanges,
        totalPages,
      },
      trimmed: false,
    };
  }
}
