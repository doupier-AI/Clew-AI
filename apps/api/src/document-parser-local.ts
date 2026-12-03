import { spawn } from "node:child_process";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DocumentParseError, type DocumentParseInput, type DocumentParseResult, type DocumentParser } from "./document-parser.js";
import { DOCUMENT_PARSER_ADAPTER_VERSION, normalizeMineruResult } from "./document-parser-result.js";
import { normalizeMineruDocument, readLocalDocumentAsset } from "./document-assets.js";

export const LOCAL_MINERU_VERSION = "4.2.3";
const DEFAULT_LOCAL_MINERU_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_FORCE_KILL_GRACE_MS = 5_000;
const projectRoot = fileURLToPath(new URL("../../../", import.meta.url));
interface LocalSettings {
  python?: string;
  mineruHome?: string;
  huggingfaceHome?: string;
  timeoutMs?: number;
  forceKillGraceMs?: number;
  scriptPath?: string;
}

export class LocalMineruParser implements DocumentParser {
  readonly providerId = "mineru-local";
  constructor(private readonly settings: LocalSettings = {}) {}

  async parse(input: DocumentParseInput): Promise<DocumentParseResult> {
    input.signal.throwIfAborted();
    let saved: LocalSettings = {};
    try { saved = JSON.parse(await readFile(join(projectRoot, ".runtime", "mineru.json"), "utf8")) as LocalSettings; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new DocumentParseError("MinerU 本地配置无法读取，请重新运行安装配置命令。"); }
    const python = this.settings.python || process.env.CLEW_MINERU_PYTHON || saved.python || join(projectRoot, ".runtime", "mineru-4.2.3", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
    const mineruHome = this.settings.mineruHome || process.env.CLEW_MINERU_HOME || saved.mineruHome;
    const huggingfaceHome = this.settings.huggingfaceHome || process.env.CLEW_MINERU_HF_HOME || saved.huggingfaceHome;
    const scriptPath = this.settings.scriptPath || join(projectRoot, "scripts", "mineru", "parse.py");
    const envTimeoutMs = Number(process.env.CLEW_MINERU_LOCAL_TIMEOUT_MS);
    const timeoutMs = this.settings.timeoutMs ?? (Number.isFinite(envTimeoutMs) && envTimeoutMs > 0 ? envTimeoutMs : DEFAULT_LOCAL_MINERU_TIMEOUT_MS);
    const forceKillGraceMs = this.settings.forceKillGraceMs ?? DEFAULT_FORCE_KILL_GRACE_MS;
    await mkdir(input.workDirectory, { recursive: true });
    const extension = input.attachment.mimeType === "application/pdf" ? "pdf" : "docx";
    const source = join(input.workDirectory, `source.${extension}`);
    const output = join(input.workDirectory, "local-result.json");
    await writeFile(source, input.bytes);
    const log = await open(join(input.workDirectory, "local-parser.log"), "w");
    try {
      const pageRangeArg = input.attachment.mimeType === "application/pdf" && input.attachment.pdfPages?.mode === "parser-filter"
        ? [input.attachment.pdfPages.pageRanges]
        : [];
      let timedOut = false;
      const code = await new Promise<number | null>((accept, reject) => {
        const child = spawn(python, [scriptPath, resolve(source), resolve(output), ...pageRangeArg], {
          windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", log.fd, log.fd],
          env: { ...process.env, PYTHONUTF8: "1", ...(mineruHome ? { MINERU_HOME: mineruHome } : {}), ...(huggingfaceHome ? { HF_HOME: huggingfaceHome } : {}) },
        });
        let settled = false;
        let executionTimer: ReturnType<typeof setTimeout> | undefined;
        let killTimer: ReturnType<typeof setTimeout> | undefined;
        const clearTimers = () => {
          if (executionTimer !== undefined) { clearTimeout(executionTimer); executionTimer = undefined; }
          if (killTimer !== undefined) { clearTimeout(killTimer); killTimer = undefined; }
        };
        const terminateChild = (signalName: "SIGTERM" | "SIGKILL", forceWin32Tree: boolean) => {
          if (!child.pid) return;
          if (process.platform === "win32") {
            if (forceWin32Tree) {
              // MinerU starts local inference children; terminate the process tree on cancellation or forced timeout.
              spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" })
                .on("error", () => { try { child.kill(signalName); } catch {} });
            } else {
              try { child.kill(signalName); } catch {}
            }
          } else {
            try { process.kill(-child.pid, signalName); } catch { try { child.kill(signalName); } catch {} }
          }
        };
        const scheduleKillEscalation = (forceWin32Immediately: boolean) => {
          terminateChild("SIGTERM", forceWin32Immediately);
          if (killTimer !== undefined) return;
          killTimer = setTimeout(() => {
            if (!settled) terminateChild("SIGKILL", true);
          }, forceKillGraceMs);
          killTimer.unref?.();
        };
        const abort = () => {
          if (settled) return;
          clearTimers();
          scheduleKillEscalation(true);
        };
        const cleanup = () => {
          clearTimers();
          input.signal.removeEventListener("abort", abort);
        };
        if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
          executionTimer = setTimeout(() => {
            if (settled || input.signal.aborted) return;
            timedOut = true;
            scheduleKillEscalation(false);
          }, timeoutMs);
          executionTimer.unref?.();
        }
        input.signal.addEventListener("abort", abort, { once: true });
        if (input.signal.aborted) abort();
        child.once("error", error => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        });
        child.once("close", exitCode => {
          if (settled) return;
          settled = true;
          cleanup();
          accept(exitCode);
        });
      }).catch(error => {
        if (error instanceof DocumentParseError) throw error;
        throw new DocumentParseError("MinerU 本地环境不可用（需 >= 4.2.3），请运行安装命令或配置 CLEW_MINERU_PYTHON。");
      });
      input.signal.throwIfAborted();
      if (timedOut) throw new DocumentParseError("MinerU 本地解析超时，原文件已保留，请重试或缩小页码范围。");
      if (code === 42) throw new DocumentParseError("本地 MinerU 版本过低，至少需要 4.2.3。请更新解析环境后重试。");
      if (code !== 0) throw new DocumentParseError("MinerU 本地解析失败，原文件已保留。请检查本地解析环境后重试。");
      const raw = JSON.parse(await readFile(output, "utf8"));
      return { ...await normalizeMineruDocument(raw, input.attachment.mimeType, reference => readLocalDocumentAsset(join(input.workDirectory, "export"), reference), input.attachment.pdfPages), parser: {
        provider: "mineru-local", engineVersion: LOCAL_MINERU_VERSION, adapterVersion: DOCUMENT_PARSER_ADAPTER_VERSION,
      } };
    } finally { await log.close(); }
  }
}
