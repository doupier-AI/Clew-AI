import type { ArtifactRecord, CaptureLocator, FileLocator } from "@clew/capture-contracts";

const MAX_FRAGMENT_CHARS = 2_000;

export interface ParsedFragment {
  text: string;
  locator?: CaptureLocator;
}

export function splitPlainText(value: string, baseLocator?: CaptureLocator): ParsedFragment[] {
  const lines = value.replace(/\r\n?/g, "\n").split("\n");
  const blocks: ParsedFragment[] = [];
  let start = 0;
  let buffer: string[] = [];
  const flush = (end: number) => {
    const text = buffer.join("\n").trim();
    if (text) {
      for (const part of chunkText(text)) blocks.push({ text: part, locator: lineLocator(baseLocator, start + 1, end + 1) });
    }
    buffer = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].trim()) { flush(index - 1); start = index + 1; }
    else {
      if (!buffer.length) start = index;
      buffer.push(lines[index]);
      if (buffer.join("\n").length >= MAX_FRAGMENT_CHARS) { flush(index); start = index + 1; }
    }
  }
  flush(lines.length - 1);
  return blocks;
}

export function parseMarkdown(value: string, artifact?: ArtifactRecord): ParsedFragment[] {
  const lines = value.replace(/\r\n?/g, "\n").split("\n");
  const result: ParsedFragment[] = [];
  let heading: string | undefined;
  let index = 0;
  while (index < lines.length) {
    if (!lines[index].trim()) { index += 1; continue; }
    const start = index;
    let blockType: NonNullable<FileLocator["blockType"]> = "paragraph";
    const headingMatch = lines[index].match(/^#{1,6}\s+(.+)$/);
    if (headingMatch) {
      heading = headingMatch[1].trim(); blockType = "heading"; index += 1;
    } else if (/^\s*```/.test(lines[index])) {
      blockType = "code"; index += 1;
      while (index < lines.length && !/^\s*```/.test(lines[index])) index += 1;
      if (index < lines.length) index += 1;
    } else if (/^\s*(?:[-*+] |\d+\. )/.test(lines[index])) {
      blockType = "list"; index += 1;
      while (
        index < lines.length
        && (/^\s*(?:[-*+] |\d+\. )/.test(lines[index]) || /^\s{2,}\S/.test(lines[index]))
      ) index += 1;
    } else {
      index += 1;
      while (
        index < lines.length
        && lines[index].trim()
        && !/^#{1,6}\s+/.test(lines[index])
        && !/^\s*```/.test(lines[index])
        && !/^\s*(?:[-*+] |\d+\. )/.test(lines[index])
      ) index += 1;
    }
    const text = lines.slice(start, index).join("\n").trim();
    if (!text) continue;
    const locator = artifact
      ? { ...fileLocator(artifact), startLine: start + 1, endLine: index, heading, blockType }
      : { kind: "text" as const, startLine: start + 1, endLine: index, heading, blockType };
    for (const part of chunkText(text)) result.push({ text: part, locator });
  }
  return result;
}

function fileLocator(artifact: ArtifactRecord): FileLocator {
  return { kind: "file", fileName: artifact.fileName, mimeType: artifact.mimeType, checksum: artifact.checksum };
}

function lineLocator(base: CaptureLocator | undefined, startLine: number, endLine: number): CaptureLocator {
  if (base?.kind === "file") return { ...base, startLine, endLine };
  if (base?.kind === "browser") return base;
  return { kind: "text", startLine, endLine };
}

function chunkText(text: string): string[] {
  if (text.length <= MAX_FRAGMENT_CHARS) return [text];
  const chunks: string[] = [];
  for (let start = 0; start < text.length; start += MAX_FRAGMENT_CHARS) chunks.push(text.slice(start, start + MAX_FRAGMENT_CHARS));
  return chunks;
}
