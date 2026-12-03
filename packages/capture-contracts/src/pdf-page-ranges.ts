import type { ResearchImportMimeType } from "./index.js";

export const PDF_PAGE_RANGE_MAX_PAGE = 10_000;
export const PDF_PAGE_RANGE_MAX_SELECTED_PAGES = 2_000;
export const PDF_PAGE_RANGE_MAX_HEADER_LENGTH = 2_048;

export interface ResearchPdfPageSelection {
  /** Sorted unique 1-based original PDF page numbers to import. */
  selectedPages: number[];
  /** Canonical compact wire format without spaces, e.g. "1,4-5,8-15". */
  pageRanges: string;
  /**
   * "pre-trimmed": uploaded PDF bytes already contain only selectedPages in order.
   * "parser-filter": uploaded PDF bytes are the full original PDF; parser filters via native page_range(s).
   */
  mode: "pre-trimmed" | "parser-filter";
  /** Original total page count before selection when known. */
  totalPages?: number;
}

export type PdfPageRangeErrorCode =
  | "empty"
  | "invalid_syntax"
  | "invalid_page"
  | "reversed_range"
  | "out_of_bounds"
  | "too_many_pages";

export type PdfPageRangeParseResult =
  | {
      ok: true;
      pages: number[];
      normalizedDisplay: string;
      normalizedWire: string;
    }
  | {
      ok: false;
      code: PdfPageRangeErrorCode;
      message: string;
      /** Best-effort valid pages parsed from valid segments so UI preview stays responsive while typing. */
      validPages: number[];
    };

export interface ParsePdfPageRangesOptions {
  totalPages?: number;
  maxPage?: number;
  maxSelectedPages?: number;
}

/**
 * Formats 1-based page numbers into compact ranges such as "1, 4-5, 8-15" (display)
 * or "1,4-5,8-15" (wire / MinerU syntax).
 */
export function formatPdfPageRanges(
  pages: readonly number[],
  options: { spaced?: boolean } = {},
): string {
  const unique = [...new Set(pages.filter((n) => Number.isSafeInteger(n) && n >= 1))].sort((a, b) => a - b);
  if (unique.length === 0) return "";
  const parts: string[] = [];
  let start = unique[0]!;
  let end = start;
  for (let i = 1; i < unique.length; i += 1) {
    const current = unique[i]!;
    if (current === end + 1) {
      end = current;
    } else {
      parts.push(start === end ? String(start) : `${start}-${end}`);
      start = current;
      end = current;
    }
  }
  parts.push(start === end ? String(start) : `${start}-${end}`);
  return parts.join(options.spaced === false ? "," : ", ");
}

/**
 * Parses and validates user or wire page range input such as "1, 4-5, 8-15".
 * Accepts both ASCII and Chinese fullwidth punctuation ("," / "，" / "、", "-" / "–" / "—" / "~" / "～").
 */
export function parsePdfPageRanges(
  rawInput: string,
  options: ParsePdfPageRangesOptions = {},
): PdfPageRangeParseResult {
  const totalPages = options.totalPages;
  const maxPage = options.maxPage ?? PDF_PAGE_RANGE_MAX_PAGE;
  const maxSelectedPages = options.maxSelectedPages ?? PDF_PAGE_RANGE_MAX_SELECTED_PAGES;

  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { ok: false, code: "empty", message: "请至少选择 1 页。", validPages: [] };
  }

  const segments = trimmed.split(/[,，、]/);
  const selected = new Set<number>();
  let firstError: { code: PdfPageRangeErrorCode; message: string } | undefined;

  const recordError = (code: PdfPageRangeErrorCode, message: string) => {
    if (!firstError) firstError = { code, message };
  };

  for (const rawSegment of segments) {
    const segment = rawSegment.trim();
    if (!segment) {
      recordError("invalid_syntax", "请输入完整的页码，或去掉多余逗号。");
      continue;
    }

    const normalized = segment.replace(/[–—~～]/g, "-");
    if (normalized.includes("-")) {
      const pieces = normalized.split("-");
      if (pieces.length !== 2) {
        recordError("invalid_syntax", `「${segment}」格式无效，请使用类似 1-10 的区间格式。`);
        continue;
      }
      const leftRaw = pieces[0]!.trim();
      const rightRaw = pieces[1]!.trim();
      if (!leftRaw || !rightRaw) {
        recordError("invalid_syntax", `区间「${segment}」不完整，请输入起止页码。`);
        continue;
      }
      if (!/^\d+$/.test(leftRaw) || !/^\d+$/.test(rightRaw)) {
        recordError("invalid_syntax", `「${segment}」不是有效页码区间，请输入数字（例如 1-10, 12）。`);
        continue;
      }
      const start = Number(leftRaw);
      const end = Number(rightRaw);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < 1) {
        recordError("invalid_page", "页码必须为大于 0 的整数。");
        continue;
      }
      if (start > end) {
        recordError("reversed_range", `页码范围「${start}-${end}」起止倒序，应为 ${end}-${start}。`);
        continue;
      }
      if (totalPages !== undefined && end > totalPages) {
        recordError("out_of_bounds", `第 ${end} 页超出总页数（共 ${totalPages} 页）。`);
        continue;
      }
      if (end > maxPage) {
        recordError("out_of_bounds", `页码不能超过 ${maxPage} 页。`);
        continue;
      }
      if (selected.size + (end - start + 1) > maxSelectedPages) {
        // Re-check exact count after adding only if potentially exceeding limit.
        let added = 0;
        for (let page = start; page <= end; page += 1) {
          if (!selected.has(page)) added += 1;
          if (selected.size + added > maxSelectedPages) {
            recordError("too_many_pages", `单次最多选择 ${maxSelectedPages} 页。`);
            break;
          }
        }
        if (firstError?.code === "too_many_pages") continue;
      }
      for (let page = start; page <= end; page += 1) {
        selected.add(page);
      }
    } else {
      if (!/^\d+$/.test(normalized)) {
        recordError("invalid_syntax", `「${segment}」不是有效页码，请输入数字或区间（例如 1-10, 12）。`);
        continue;
      }
      const page = Number(normalized);
      if (!Number.isSafeInteger(page) || page < 1) {
        recordError("invalid_page", "页码必须为大于 0 的整数。");
        continue;
      }
      if (totalPages !== undefined && page > totalPages) {
        recordError("out_of_bounds", `第 ${page} 页超出总页数（共 ${totalPages} 页）。`);
        continue;
      }
      if (page > maxPage) {
        recordError("out_of_bounds", `页码不能超过 ${maxPage} 页。`);
        continue;
      }
      if (!selected.has(page) && selected.size + 1 > maxSelectedPages) {
        recordError("too_many_pages", `单次最多选择 ${maxSelectedPages} 页。`);
        continue;
      }
      selected.add(page);
    }
  }

  const pages = [...selected].sort((a, b) => a - b);
  if (firstError) {
    return { ok: false, code: firstError.code, message: firstError.message, validPages: pages };
  }
  if (pages.length === 0) {
    return { ok: false, code: "empty", message: "请至少选择 1 页。", validPages: [] };
  }
  return {
    ok: true,
    pages,
    normalizedDisplay: formatPdfPageRanges(pages, { spaced: true }),
    normalizedWire: formatPdfPageRanges(pages, { spaced: false }),
  };
}

/**
 * Validates HTTP headers for PDF page selection on document import endpoints.
 */
export function parsePdfPageSelectionHeaders(input: {
  mimeType: ResearchImportMimeType;
  sourcePagesHeader?: string;
  pageRangesHeader?: string;
  totalPagesHeader?: string;
}): ResearchPdfPageSelection | undefined {
  const sourcePages = input.sourcePagesHeader?.trim();
  const pageRanges = input.pageRangesHeader?.trim();
  const totalPagesRaw = input.totalPagesHeader?.trim();

  if (!sourcePages && !pageRanges) {
    if (totalPagesRaw && input.mimeType !== "application/pdf") {
      throw new Error("PDF page selection headers are only supported for PDF files");
    }
    return undefined;
  }
  if (input.mimeType !== "application/pdf") {
    throw new Error("PDF page selection headers are only supported for PDF files");
  }
  if (sourcePages && pageRanges) {
    throw new Error("X-PDF-Source-Pages and X-PDF-Page-Ranges cannot both be set");
  }

  const rawRange = (sourcePages ?? pageRanges)!;
  if (rawRange.length > PDF_PAGE_RANGE_MAX_HEADER_LENGTH) {
    throw new Error("PDF page selection header is too long");
  }

  let totalPages: number | undefined;
  if (totalPagesRaw) {
    if (!/^\d+$/.test(totalPagesRaw)) {
      throw new Error("X-PDF-Total-Pages must be a positive integer");
    }
    const parsedTotal = Number(totalPagesRaw);
    if (!Number.isSafeInteger(parsedTotal) || parsedTotal < 1 || parsedTotal > PDF_PAGE_RANGE_MAX_PAGE) {
      throw new Error("X-PDF-Total-Pages is out of range");
    }
    totalPages = parsedTotal;
  }

  const parsed = parsePdfPageRanges(rawRange, { totalPages });
  if (!parsed.ok) {
    throw new Error(parsed.message);
  }
  if (!/^\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/.test(parsed.normalizedWire)) {
    throw new Error("Invalid canonical PDF page range");
  }

  return {
    selectedPages: parsed.pages,
    pageRanges: parsed.normalizedWire,
    mode: sourcePages ? "pre-trimmed" : "parser-filter",
    ...(totalPages !== undefined ? { totalPages } : {}),
  };
}
