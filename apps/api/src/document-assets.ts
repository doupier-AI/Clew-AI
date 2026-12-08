import { createHash, randomUUID } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { ResearchContentBlock, ResearchImportMimeType, ResearchPdfPageSelection } from "@clew/capture-contracts";
import { DocumentParseError, type DocumentParseResult } from "./document-parser.js";
import { normalizeMineruResult } from "./document-parser-result.js";

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const EXIF_HEADER = Buffer.from([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]);

export interface ParsedDocumentAsset {
  id: string;
  bytes: Uint8Array;
  mimeType: string;
  checksum: string;
  width?: number;
  height?: number;
}

export function normalizeImageDimensions(
  width: unknown,
  height: unknown,
): { width: number; height: number } | undefined {
  if (
    typeof width !== "number" ||
    typeof height !== "number" ||
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return undefined;
  }
  return { width, height };
}

function pngDimensions(data: Buffer): { width: number; height: number } | undefined {
  if (data.length < 24 || !data.subarray(0, 8).equals(PNG_SIGNATURE)) return undefined;
  if (data.subarray(12, 16).toString("ascii") !== "IHDR") return undefined;
  return normalizeImageDimensions(data.readUInt32BE(16), data.readUInt32BE(20));
}

function gifDimensions(data: Buffer): { width: number; height: number } | undefined {
  if (data.length < 10) return undefined;
  const header = data.subarray(0, 6).toString("ascii");
  if (header !== "GIF87a" && header !== "GIF89a") return undefined;
  return normalizeImageDimensions(data.readUInt16LE(6), data.readUInt16LE(8));
}

function webpDimensions(data: Buffer): { width: number; height: number } | undefined {
  if (data.length < 16) return undefined;
  if (data.subarray(0, 4).toString("ascii") !== "RIFF" || data.subarray(8, 12).toString("ascii") !== "WEBP") {
    return undefined;
  }
  const chunk = data.subarray(12, 16).toString("ascii");
  if (chunk === "VP8X") {
    if (data.length < 30) return undefined;
    const width = 1 + (data[24]! | (data[25]! << 8) | (data[26]! << 16));
    const height = 1 + (data[27]! | (data[28]! << 8) | (data[29]! << 16));
    return normalizeImageDimensions(width, height);
  }
  if (chunk === "VP8L") {
    if (data.length < 25 || data[20] !== 0x2f) return undefined;
    const bits = data.readUInt32LE(21);
    const width = 1 + (bits & 0x3fff);
    const height = 1 + ((bits >>> 14) & 0x3fff);
    return normalizeImageDimensions(width, height);
  }
  if (chunk === "VP8 ") {
    if (data.length < 30) return undefined;
    if ((data[20]! & 1) !== 0 || data[23] !== 0x9d || data[24] !== 0x01 || data[25] !== 0x2a) {
      return undefined;
    }
    const width = data.readUInt16LE(26) & 0x3fff;
    const height = data.readUInt16LE(28) & 0x3fff;
    return normalizeImageDimensions(width, height);
  }
  return undefined;
}

function parseExifOrientation(data: Buffer, segmentStart: number, segmentEnd: number): number | undefined {
  if (segmentEnd - segmentStart < 14) return undefined;
  if (!data.subarray(segmentStart, segmentStart + 6).equals(EXIF_HEADER)) return undefined;
  const tiffStart = segmentStart + 6;
  const byteOrder = data.subarray(tiffStart, tiffStart + 2).toString("ascii");
  if (byteOrder !== "II" && byteOrder !== "MM") return undefined;
  const littleEndian = byteOrder === "II";
  const readU16 = (offset: number) => (littleEndian ? data.readUInt16LE(offset) : data.readUInt16BE(offset));
  const readU32 = (offset: number) => (littleEndian ? data.readUInt32LE(offset) : data.readUInt32BE(offset));
  if (readU16(tiffStart + 2) !== 42) return undefined;
  const ifd0Offset = readU32(tiffStart + 4);
  if (ifd0Offset < 8) return undefined;
  const ifdPos = tiffStart + ifd0Offset;
  if (ifdPos + 2 > segmentEnd) return undefined;
  const entryCount = readU16(ifdPos);
  for (let i = 0; i < entryCount; i++) {
    const entryPos = ifdPos + 2 + i * 12;
    if (entryPos + 12 > segmentEnd) break;
    if (readU16(entryPos) !== 0x0112) continue;
    const fieldType = readU16(entryPos + 2);
    const count = readU32(entryPos + 4);
    if (fieldType !== 3 || count !== 1) return undefined;
    const orientation = readU16(entryPos + 8);
    return orientation >= 1 && orientation <= 8 ? orientation : undefined;
  }
  return undefined;
}

function jpegDimensions(data: Buffer): { width: number; height: number } | undefined {
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return undefined;
  let offset = 2;
  let orientation: number | undefined;
  let rawDimensions: { width: number; height: number } | undefined;

  while (offset < data.length) {
    if (data[offset] !== 0xff) break;
    while (offset < data.length && data[offset] === 0xff) offset++;
    if (offset >= data.length) break;
    const marker = data[offset++]!;
    if (marker === 0x00 || marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;

    if (offset + 2 > data.length) break;
    const segmentLength = data.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > data.length) break;
    const segmentStart = offset + 2;
    const segmentEnd = offset + segmentLength;

    if (marker === 0xe1 && orientation === undefined) {
      orientation = parseExifOrientation(data, segmentStart, segmentEnd);
    } else if (!rawDimensions && (marker === 0xc0 || marker === 0xc1 || marker === 0xc2)) {
      if (segmentStart + 5 <= segmentEnd) {
        const height = data.readUInt16BE(segmentStart + 1);
        const width = data.readUInt16BE(segmentStart + 3);
        rawDimensions = normalizeImageDimensions(width, height);
      }
    }

    if (rawDimensions && orientation !== undefined) break;
    offset = segmentEnd;
  }

  if (!rawDimensions) return undefined;
  if (orientation !== undefined && orientation >= 5 && orientation <= 8) {
    return { width: rawDimensions.height, height: rawDimensions.width };
  }
  return rawDimensions;
}

export function documentImageDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
  try {
    const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (data.length < 4) return undefined;
    if (data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return pngDimensions(data);
    if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return jpegDimensions(data);
    if (data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46) return gifDimensions(data);
    if (data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46) return webpDimensions(data);
    return undefined;
  } catch {
    return undefined;
  }
}

export function backfillBlockImageDimensions(
  blocks: readonly ResearchContentBlock[],
  dimensionsById: ReadonlyMap<string, { width: number; height: number }>,
): void {
  if (dimensionsById.size === 0) return;
  for (const block of blocks) {
    if (!block.images?.length) continue;
    for (const image of block.images) {
      if (normalizeImageDimensions(image.width, image.height)) continue;
      const dimensions = dimensionsById.get(image.resourceId);
      if (!dimensions) continue;
      image.width = dimensions.width;
      image.height = dimensions.height;
    }
  }
}

export function safeAssetReference(value: string): string {
  if (!value || value.includes("\\") || value.includes("\0") || value.includes(":") || value.startsWith("/") || value.split("/").some(part => !part || part === "." || part === "..")) throw new DocumentParseError("解析结果中的图片路径无效，文档尚未完整保存。");
  return value;
}
export async function readLocalDocumentAsset(root: string, reference: string): Promise<Uint8Array> {
  const safe = safeAssetReference(reference);
  const parent = await realpath(root), path = await realpath(resolve(parent, safe));
  const offset = relative(parent, path);
  if (!offset || isAbsolute(offset) || offset.startsWith("..")) throw new DocumentParseError("解析结果中的图片越过了文档目录。");
  return readFile(path);
}
export function documentImageMime(bytes: Uint8Array): string {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (data.length >= 8 && data.subarray(0, 8).equals(PNG_SIGNATURE)) return "image/png";
  if (data.length >= 3 && data[0] === 255 && data[1] === 216 && data[2] === 255) return "image/jpeg";
  if (["GIF87a", "GIF89a"].includes(data.subarray(0, 6).toString("ascii"))) return "image/gif";
  if (data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  throw new DocumentParseError("解析结果包含无法展示的图片格式，文档尚未完整保存。");
}
export async function normalizeMineruDocument(
  raw: unknown,
  mimeType: ResearchImportMimeType,
  read: (reference: string) => Promise<Uint8Array>,
  pdfPages?: ResearchPdfPageSelection,
  options?: { persistAsset?: import("./document-parser.js").DocumentParseInput["persistAsset"] },
): Promise<Pick<DocumentParseResult, "blocks" | "assets" | "persistedResources">> {
  const references = new Map<string, string>();
  const blocks = normalizeMineruResult(raw, mimeType, reference => {
    const safe = safeAssetReference(reference);
    let id = references.get(safe);
    if (!id) { id = randomUUID(); references.set(safe, id); }
    return id;
  }, pdfPages);
  const assets: ParsedDocumentAsset[] = [];
  const persistedResources: NonNullable<DocumentParseResult["persistedResources"]> = [];
  const dimensionsById = new Map<string, { width: number; height: number }>();
  for (const [reference, id] of references) {
    let bytes: Uint8Array;
    try { bytes = await read(reference); } catch (error) {
      if (error instanceof DocumentParseError) throw error;
      throw new DocumentParseError("解析结果声明的图片资源缺失，文档尚未完整保存，请重试或重新导入。");
    }
    const mime = documentImageMime(bytes);
    const dimensions = documentImageDimensions(bytes);
    if (dimensions) dimensionsById.set(id, dimensions);
    const asset: ParsedDocumentAsset = {
      id,
      bytes,
      mimeType: mime,
      checksum: createHash("sha256").update(bytes).digest("hex"),
      ...(dimensions ?? {}),
    };
    if (options?.persistAsset) {
      persistedResources.push(await options.persistAsset(asset));
    } else {
      assets.push(asset);
    }
  }
  backfillBlockImageDimensions(blocks, dimensionsById);
  return options?.persistAsset ? { blocks, assets: [], persistedResources } : { blocks, assets };
}
