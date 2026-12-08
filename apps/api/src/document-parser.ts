import type { ResearchAttachmentRecord, ResearchContentBlock, ResearchContentSnapshotRecord } from "@clew/capture-contracts";
import { LocalMineruParser } from "./document-parser-local.js";
import { OfficialMineruParser } from "./document-parser-official.js";

export interface DocumentParseInput {
  attachment: ResearchAttachmentRecord;
  bytes: Uint8Array;
  /** Private per-attachment directory, inside the owning user's object store. */
  workDirectory: string;
  signal: AbortSignal;
  taskId?: string;
  audit?: (event: ParserHttpEvent) => void;
  onProgress?: (completed: number, total: number) => Promise<void>;
  /** Optional streaming asset persister so large multi-image documents do not retain all image bytes in RAM. */
  persistAsset?: (asset: import("./document-assets.js").ParsedDocumentAsset) => Promise<NonNullable<ResearchContentSnapshotRecord["resources"]>[number]>;
}

export interface DocumentParseResult {
  assets?: import("./document-assets.js").ParsedDocumentAsset[];
  persistedResources?: NonNullable<ResearchContentSnapshotRecord["resources"]>;
  blocks: ResearchContentBlock[];
  parser: NonNullable<ResearchContentSnapshotRecord["parser"]>;
}

export interface DocumentParser { readonly providerId?: "mineru-local" | "mineru-api"; parse(input: DocumentParseInput): Promise<DocumentParseResult> }
export interface ParserHttpEvent { physicalRequestId: string; endpoint: string; createdAt: string; completedAt?: string; status: "started" | "completed" | "unknown" | "rejected"; httpStatus?: number; providerRequestId?: string }

/** Only this error's prewritten message may be returned to the client. */
export class DocumentParseError extends Error {
  readonly retryable: boolean;
  constructor(message: string, options: { retryable?: boolean } = {}) {
    super(message);
    this.retryable = options.retryable ?? true;
  }
}

export function createDocumentParserFromEnvironment(options: { fetch?: typeof fetch } = {}): DocumentParser {
  const provider = process.env.CLEW_DOCUMENT_PARSER?.trim() || "mineru-local";
  if (provider === "mineru-local") return new LocalMineruParser();
  if (provider === "mineru-api") return new OfficialMineruParser({ token: process.env.CLEW_MINERU_API_TOKEN?.trim(), ...(options.fetch ? { fetch: options.fetch } : {}) });
  return { async parse() { throw new DocumentParseError("文档解析服务配置无效，请检查 CLEW_DOCUMENT_PARSER。", { retryable: false }); } };
}
