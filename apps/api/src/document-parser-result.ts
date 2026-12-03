import { randomUUID } from "node:crypto";
import { parseHTML } from "linkedom";
import type { ResearchContentBlock, ResearchImportMimeType, ResearchPdfPageSelection } from "@clew/capture-contracts";

export const DOCUMENT_PARSER_ADAPTER_VERSION = 4;
type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue => value && typeof value === "object" && !Array.isArray(value) ? value as ObjectValue : {};
const items = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const string = (value: unknown): string => typeof value === "string" ? value : "";

function literal(value: string): string { return value.replace(/[\\`*_\[\]<>#$|]/g, "\\$&"); }
function script(value: string, superscript: boolean): string {
  const escaped = value.replace(/\\/g, "\\backslash ").replace(/[{}%&#_$]/g, "\\$&");
  return `$${superscript ? "^" : "_"}{\\text{${escaped}}}$`;
}

/** 4.2.3 middle-schema inline runs; formulas and superscripts remain semantic. */
function inline(value: unknown): string {
  if (typeof value === "string") return literal(value);
  if (Array.isArray(value)) return value.map(inline).join("");
  const run = object(value);
  const content = run.content;
  if (string(run.type).includes("equation")) return `$${string(content)}$`;
  const styles = items(run.styles);
  if (typeof content === "string" && (styles.includes("superscript") || styles.includes("subscript"))) return script(content, styles.includes("superscript"));
  let text = inline(content);
  if (styles.includes("bold") && text.trim()) text = `**${text}**`;
  if (styles.includes("italic") && text.trim()) text = `*${text}*`;
  return text;
}

/** Only copy text/inline semantics. Parser-provided HTML never reaches a browser. */
function htmlMarkdown(node: Node, image?: (reference: string) => string): string {
  if (node.nodeType === 3) return node.textContent ?? "";
  if (node.nodeType !== 1) return "";
  const element = node as Element;
  const tag = element.tagName.toLowerCase();
  if (tag === "img") return image?.(element.getAttribute("src") ?? "") ?? "";
  if (["script", "style", "iframe", "svg", "object"].includes(tag)) return "";
  const text = Array.from(node.childNodes).map(child => htmlMarkdown(child, image)).join("");
  if (tag === "br") return "\n";
  if (tag === "sup" || tag === "sub") return script(element.textContent ?? "", tag === "sup");
  if ((tag === "b" || tag === "strong") && text.trim()) return `**${text}**`;
  if ((tag === "i" || tag === "em") && text.trim()) return `*${text}*`;
  return text + (["p", "div", "li"].includes(tag) ? "\n" : "");
}

function cloudText(value: unknown): string {
  if (Array.isArray(value)) return value.map(cloudText).join("\n");
  const text = string(value);
  if (!/<\/?[a-z][^>]*>/i.test(text)) return text;
  const { document } = parseHTML(`<html><body>${text}</body></html>`);
  return Array.from(document.body.childNodes).map(child => htmlMarkdown(child)).join("").replace(/\n$/, "");
}

interface NativeBlock { item: ObjectValue; page: number; ref: string; modern: boolean }

export function normalizeMineruResult(
  raw: unknown,
  mimeType: ResearchImportMimeType,
  imageResource?: (reference: string) => string,
  pdfPages?: ResearchPdfPageSelection,
): ResearchContentBlock[] {
  const document = object(raw);
  const native: NativeBlock[] = [];
  if (Array.isArray(document.pages)) {
    document.pages.forEach((value, pageIndex) => {
      const page = object(value);
      items(page.blocks).forEach((value, blockIndex) => native.push({ item: object(value),
        page: typeof page.page_idx === "number" ? page.page_idx + 1 : pageIndex + 1,
        ref: `/pages/${pageIndex}/blocks/${blockIndex}`, modern: true }));
    });
  } else if (Array.isArray(raw)) {
    raw.forEach((value, index) => {
      const entries = Array.isArray(value) ? value : [value];
      entries.forEach((entry, subIndex) => {
        const item = object(entry);
        native.push({ item, page: typeof item.page_idx === "number" ? item.page_idx + 1 : Array.isArray(value) ? index + 1 : 1,
          ref: Array.isArray(value) ? `/${index}/${subIndex}` : `/${index}`, modern: false });
      });
    });
  } else throw new Error("Unsupported MinerU result schema");

  if (mimeType === "application/pdf" && pdfPages?.selectedPages.length) {
    const selectedPages = pdfPages.selectedPages;
    const selectedSet = new Set(selectedPages);
    const parserPreservedOriginalNumbers =
      pdfPages.mode === "parser-filter"
      && native.length > 0
      && native.every(entry => selectedSet.has(entry.page))
      && native.some(entry => entry.page > selectedPages.length);
    if (!parserPreservedOriginalNumbers) {
      for (const entry of native) {
        const mapped = selectedPages[entry.page - 1];
        if (mapped !== undefined) entry.page = mapped;
      }
    }
  }

  // A single-column footnote group has an unambiguous vertical reading order.
  // Keep parser order for multi-column groups and retain the original native refs.
  for (let start = 0; start < native.length; start++) {
    if (native[start].item.type !== "page_footnote") continue;
    let end = start + 1;
    while (end < native.length && native[end].page === native[start].page && native[end].item.type === "page_footnote") end++;
    const group = native.slice(start, end);
    const boxes = group.map(entry => items(entry.item.bbox));
    if (boxes.every(box => box.length === 4 && box.every(n => typeof n === "number" && Number.isFinite(n)))
      && Math.max(...boxes.map(box => box[0] as number)) < Math.min(...boxes.map(box => box[2] as number))) {
      group.sort((a, b) => Number(items(a.item.bbox)[1]) - Number(items(b.item.bbox)[1]));
      native.splice(start, group.length, ...group);
    }
    start = end - 1;
  }
  const blocks: ResearchContentBlock[] = [];
  let heading: string | undefined;
  for (const source of native) {
    const { item, page, ref, modern } = source;
    const type = string(item.type);
    // Headers and footers can contain unique publication or source information.
    if (type === "page_number") continue;
    const add = (text: string, structureKind: ResearchContentBlock["structureKind"], suffix = "", tableCell?: ResearchContentBlock["tableCell"], extras: Partial<ResearchContentBlock> = {}, location = item) => {
      if (!text.trim() && !tableCell) return;
      if (structureKind === "heading") heading = text.replace(/^#+\s+/, "");
      const blockType = structureKind === "heading" ? "heading" : structureKind === "list" ? "list" : structureKind === "table-cell" ? "table" : "paragraph";
      const bbox = items(location.bbox ?? item.bbox);
      blocks.push({ id: randomUUID(), ordinal: blocks.length, text, format: "markdown", structureKind,
        anchor: mimeType === "application/pdf"
          ? { kind: "pdf", pageNumber: page, exact: text.slice(0, 500) }
          : { kind: "docx", paragraphIndex: blocks.length, blockType, ...(heading ? { heading } : {}), exact: text.slice(0, 500) },
        source: { nativeRef: ref + suffix, ...(mimeType === "application/pdf" && bbox.length === 4 && bbox.every(n => typeof n === "number" && Number.isFinite(n))
          ? { bbox: bbox as [number, number, number, number], coordinateSystem: modern ? "normalized-0-1-top-left" as const : "normalized-0-1000-top-left" as const } : {}) },
        ...(tableCell ? { tableCell } : {}),
        ...extras,
      });
    };
    const children = items(item.content).map(object);
    if (type === "table") {
      const firstTableId = randomUUID();
      const ordered = modern ? children : [{ type: "table_caption", content: cloudText(item.table_caption) },
        { type: "table_body", content: string(item.table_body) }, { type: "table_footnote", content: cloudText(item.table_footnote) }];
      const bodies = ordered.filter(child => child.type === "table_body");
      if (!bodies.length || bodies.some(body => !string(body.content).trim())) throw new Error("MinerU table body is missing");
      ordered.forEach((child, index) => {
        if (child.type !== "table_body") {
          if (string(child.type).includes("caption") || string(child.type).includes("footnote")) add(modern ? inline(child.content) : string(child.content),
            string(child.type).includes("footnote") ? "footnote" : "caption", `/content/${index}`, undefined, { captionFor: { kind: "table", id: firstTableId } }, child);
          return;
        }
        const bodyIndex = bodies.indexOf(child), html = string(child.content);
        const tableId = bodyIndex === 0 ? firstTableId : randomUUID();
        const { document } = parseHTML(`<html><body>${html}</body></html>`);
        const table = document.querySelector("table");
        if (!table) throw new Error("MinerU table structure is missing");
        const rows = Array.from(table.querySelectorAll("tr")).filter(row => row.closest("table") === table);
        const occupied = new Set<string>();
        const cells: Array<{ text: string; cell: NonNullable<ResearchContentBlock["tableCell"]>; images?: ResearchContentBlock["images"] }> = [];
        let columns = 0;
        rows.forEach((row, rowIndex) => {
          let column = 0;
          for (const element of Array.from(row.children).filter(e => ["td", "th"].includes(e.localName))) {
            while (occupied.has(`${rowIndex}:${column}`)) column++;
            const span = (name: string) => {
              const n = Number(element.getAttribute(name) ?? 1);
              if (!Number.isSafeInteger(n) || n <= 0) throw new Error("MinerU table span is invalid");
              return n;
            };
            const rowSpan = span("rowspan"), colSpan = span("colspan");
            if (rowIndex + rowSpan > rows.length) throw new Error("MinerU table row span exceeds table");
            for (let r = rowIndex; r < rowIndex + rowSpan; r++) for (let c = column; c < column + colSpan; c++) {
              if (occupied.has(`${r}:${c}`)) throw new Error("MinerU table cells overlap");
              occupied.add(`${r}:${c}`);
            }
            const images: NonNullable<ResearchContentBlock["images"]> = [];
            const text = Array.from(element.childNodes).map(node => htmlMarkdown(node, imageResource ? reference => {
              const resourceId = imageResource(reference), inlineToken = `![图片](clew-resource/${resourceId})`;
              images.push({ resourceId, inlineToken }); return inlineToken;
            } : undefined)).join("").replace(/\n$/, "");
            cells.push({ text, ...(images?.length ? { images } : {}), cell: { tableId, row: rowIndex, column, rowSpan, colSpan, rows: rows.length, columns: 0,
              header: element.localName === "th", state: text ? "present" : "explicit-empty",
              ...(item.continues_prev === true ? { continuesPrevious: true } : {}) } });
            column += colSpan;
            columns = Math.max(columns, column);
          }
        });
        // Some OCR tables divide a single scientific literal at a column boundary.
        // Repair only an incomplete numeric coefficient + multiplication sign followed
        // by a power of ten, within one explicitly spanning parent column group.
        for (let index = 0; index + 1 < cells.length; index++) {
          const left = cells[index], right = cells[index + 1];
          if (left.cell.row !== right.cell.row || left.cell.rowSpan !== 1 || right.cell.rowSpan !== 1
            || right.cell.column !== left.cell.column + left.cell.colSpan
            || !/^\s*\d+(?:\.\d+)?\s*[·×]\s*$/.test(left.text)
            || !/^\s*10\$\^\{\\text\{[+-]?\d+\}\}\$\s*$/.test(right.text)) continue;
          const parent = cells.some(candidate => candidate.cell.row < left.cell.row && candidate.cell.column <= left.cell.column
            && candidate.cell.colSpan > 1 && candidate.cell.column + candidate.cell.colSpan >= right.cell.column + right.cell.colSpan);
          if (!parent) continue;
          left.text = `${left.text.trimEnd()} ${right.text.trimStart()}`;
          left.cell.colSpan += right.cell.colSpan;
          cells.splice(index + 1, 1);
        }
        for (let row = 0; row < rows.length; row++) for (let column = 0; column < columns; column++) {
          if (!occupied.has(`${row}:${column}`)) cells.push({ text: "", cell: { tableId, row, column, rowSpan: 1, colSpan: 1,
            rows: rows.length, columns, header: false, state: "not-emitted" } });
        }
        cells.sort((a, b) => a.cell.row - b.cell.row || a.cell.column - b.cell.column).forEach(({ text, cell, images }) => {
          add(text, "table-cell", `/table/${bodyIndex}/cell/${cell.row}/${cell.column}`, { ...cell, columns }, images ? { images } : {});
        });
      });
    } else if (["image", "chart"].includes(type)) {
      const bodies = modern ? children.filter(child => ["image_body", "chart_body"].includes(string(child.type))) : [item];
      const bodyIds = new Map(bodies.map(body => [body, randomUUID()]));
      const relatedId = imageResource ? bodyIds.values().next().value as string | undefined : undefined;
      if (imageResource && !bodies.length) throw new Error("MinerU image body is missing");
      const ordered = modern ? children : [item, { type: "image_caption", content: cloudText(item.image_caption) }];
      ordered.forEach((child, index) => {
        if (bodyIds.has(child) && imageResource) {
          add("[图片]", "image", `/content/${index}`, undefined, { id: bodyIds.get(child),
            images: [{ resourceId: imageResource(string(child.image_path ?? child.img_path)) }] }, child);
        } else if (string(child.type).includes("caption") || string(child.type).includes("footnote")) {
          add(modern ? inline(child.content) : string(child.content), string(child.type).includes("footnote") ? "footnote" : "caption",
            `/content/${index}`, undefined, relatedId ? { captionFor: { kind: "image", id: relatedId } } : {}, child);
        }
      });
    } else if (type.includes("equation")) {
      const latex = modern ? (typeof item.content === "string" ? item.content : children.map(c => string(c.content)).join("")) : string(item.text);
      add(`$$\n${latex.trim().replace(/^\$\$?|\$\$?$/g, "").trim()}\n$$`, "formula");
    } else {
      const isHeading = ["doc_title", "paragraph_title", "title", "heading"].includes(type) || typeof item.text_level === "number" && item.text_level > 0;
      const text = modern ? type === "list" ? items(item.content).map(inline).join("\n") : inline(item.content)
        : type === "list" ? cloudText(item.list_items ?? item.text) : cloudText(item.text);
      const level = item.level ?? item.text_level;
      const headingLevel = typeof level === "number" && Number.isInteger(level) && level >= 1 && level <= 6 ? level : 2;
      add(isHeading ? `${"#".repeat(headingLevel)} ${text}` : text, isHeading ? "heading" : type === "list" ? "list" : type.includes("footnote") ? "footnote" : "paragraph");
    }
  }
  return blocks;
}
