import { createReadStream, type Stats } from "node:fs";
import { cp, mkdir, readFile, readdir, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import react from "@vitejs/plugin-react";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

const require = createRequire(import.meta.url);
const pdfjsRoot = dirname(require.resolve("pdfjs-dist/package.json"));

const PDFJS_STATIC_DIRS: Readonly<Record<string, { source: string; filter?: (name: string) => boolean }>> = {
  cmaps: { source: join(pdfjsRoot, "cmaps") },
  standard_fonts: { source: join(pdfjsRoot, "standard_fonts") },
  wasm: { source: join(pdfjsRoot, "wasm"), filter: (name) => name.endsWith("_nowasm_fallback.js") },
};

const PDFJS_MIME: Readonly<Record<string, string>> = {
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".bcmap": "application/octet-stream",
  ".pfb": "application/octet-stream",
  ".ttf": "font/ttf",
};

/**
 * 同源托管 PDF.js 静态资源（CMap / 标准字体 / 无 Wasm 图像解码回退），
 * 零外链 CDN、零 wasm-unsafe-eval，严格满足 Clew CSP。
 */
function pdfjsStaticAssetsPlugin(): Plugin {
  let outDir = "dist";
  return {
    name: "clew-pdfjs-static-assets",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const urlPath = (req.url ?? "").split("?", 1)[0];
        if (!urlPath.startsWith("/pdfjs/")) return next();
        const rest = urlPath.slice("/pdfjs/".length);
        const slash = rest.indexOf("/");
        if (slash <= 0) return next();
        const bucket = rest.slice(0, slash);
        const entry = PDFJS_STATIC_DIRS[bucket];
        if (!entry) return next();
        let fileName: string;
        try {
          fileName = decodeURIComponent(rest.slice(slash + 1));
        } catch {
          return next();
        }
        if (!fileName || fileName.includes("\0")) return next();
        const target = resolve(entry.source, fileName);
        const rel = relative(entry.source, target);
        if (!rel || rel.startsWith("..") || isAbsolute(rel)) return next();
        if (entry.filter && !entry.filter(fileName)) return next();
        try {
          const data = await readFile(target);
          res.statusCode = 200;
          res.setHeader("Content-Type", PDFJS_MIME[extname(target).toLowerCase()] ?? "application/octet-stream");
          res.end(data);
        } catch {
          next();
        }
      });
    },
    async writeBundle() {
      for (const [bucket, entry] of Object.entries(PDFJS_STATIC_DIRS)) {
        const dest = join(outDir, "pdfjs", bucket);
        await mkdir(dest, { recursive: true });
        if (!entry.filter) {
          await cp(entry.source, dest, { recursive: true });
          continue;
        }
        const names = await readdir(entry.source);
        await Promise.all(
          names
            .filter((name) => entry.filter!(name))
            .map((name) => cp(join(entry.source, name), join(dest, name))),
        );
      }
    },
  };
}

const ONBOARDING_MEDIA_MIME: Readonly<Record<string, string>> = {
  ".webm": "video/webm",
  ".mp4": "video/mp4",
  ".webp": "image/webp",
};

type ParsedByteRange =
  | { kind: "none" }
  | { kind: "invalid" }
  | { kind: "range"; start: number; end: number };

function parseByteRange(rangeHeader: string | undefined, totalSize: number): ParsedByteRange {
  if (!rangeHeader) return { kind: "none" };
  const trimmed = rangeHeader.trim();
  if (!trimmed.startsWith("bytes=") || trimmed.includes(",")) {
    return { kind: "none" };
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(trimmed);
  if (!match || (match[1] === "" && match[2] === "")) {
    return { kind: "invalid" };
  }
  if (totalSize <= 0) {
    return { kind: "invalid" };
  }
  const startRaw = match[1]!;
  const endRaw = match[2]!;
  let start: number;
  let end: number;
  if (startRaw === "") {
    const suffixLength = Number(endRaw);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return { kind: "invalid" };
    }
    start = Math.max(0, totalSize - suffixLength);
    end = totalSize - 1;
  } else {
    start = Number(startRaw);
    end = endRaw === "" ? totalSize - 1 : Math.min(Number(endRaw), totalSize - 1);
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= totalSize || start > end) {
    return { kind: "invalid" };
  }
  return { kind: "range", start, end };
}

/**
 * 开发期专用功能引导本地媒体中间件（仅 configureServer，绝不实现 writeBundle）：
 * 从 apps/web/.local-onboarding-media/ 按需提供 /onboarding-media/*，支持 MIME 与 HTTP Range 流式读取，
 * 确保大体积演示视频永不进入 apps/web/dist/ 或容器镜像。
 */
export function localOnboardingMediaPlugin(): Plugin {
  return {
    name: "clew-local-onboarding-media",
    apply: "serve",
    configureServer(server) {
      const mediaRoot = resolve(server.config.root, ".local-onboarding-media");
      server.middlewares.use(async (req, res, next) => {
        const urlPath = (req.url ?? "").split("?", 1)[0];
        if (!urlPath.startsWith("/onboarding-media/")) return next();
        if (req.method !== "GET" && req.method !== "HEAD") {
          res.statusCode = 405;
          res.setHeader("Allow", "GET, HEAD");
          res.end();
          return;
        }
        const rawRel = urlPath.slice("/onboarding-media/".length);
        let decoded: string;
        try {
          decoded = decodeURIComponent(rawRel);
        } catch {
          res.statusCode = 400;
          res.end();
          return;
        }
        if (!decoded || decoded.includes("\0") || decoded.startsWith("/") || decoded.startsWith("\\")) {
          res.statusCode = 404;
          res.end();
          return;
        }
        const target = resolve(mediaRoot, decoded);
        const rel = relative(mediaRoot, target);
        if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
          res.statusCode = 404;
          res.end();
          return;
        }
        const contentType = ONBOARDING_MEDIA_MIME[extname(target).toLowerCase()];
        if (!contentType) {
          res.statusCode = 404;
          res.end();
          return;
        }
        let fileStat: Stats;
        try {
          fileStat = await stat(target);
        } catch {
          res.statusCode = 404;
          res.end();
          return;
        }
        if (!fileStat.isFile()) {
          res.statusCode = 404;
          res.end();
          return;
        }

        const totalSize = fileStat.size;
        const parsedRange = parseByteRange(req.headers.range, totalSize);
        res.setHeader("Accept-Ranges", "bytes");
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("X-Content-Type-Options", "nosniff");

        if (parsedRange.kind === "invalid") {
          res.statusCode = 416;
          res.setHeader("Content-Range", `bytes */${totalSize}`);
          res.end();
          return;
        }

        res.setHeader("Content-Type", contentType);
        if (parsedRange.kind === "range") {
          const { start, end } = parsedRange;
          res.statusCode = 206;
          res.setHeader("Content-Range", `bytes ${start}-${end}/${totalSize}`);
          res.setHeader("Content-Length", String(end - start + 1));
          if (req.method === "HEAD") {
            res.end();
            return;
          }
          const stream = createReadStream(target, { start, end });
          stream.on("error", () => {
            if (!res.headersSent) res.statusCode = 500;
            res.end();
          });
          res.on("close", () => stream.destroy());
          stream.pipe(res);
          return;
        }

        res.statusCode = 200;
        res.setHeader("Content-Length", String(totalSize));
        if (req.method === "HEAD" || totalSize === 0) {
          res.end();
          return;
        }
        const stream = createReadStream(target);
        stream.on("error", () => {
          if (!res.headersSent) res.statusCode = 500;
          res.end();
        });
        res.on("close", () => stream.destroy());
        stream.pipe(res);
      });
    },
  };
}

const apiOrigin = process.env.CLEW_API_ORIGIN ?? "http://127.0.0.1:43110";

// 后端校验 loopback Host 与同源 Origin，changeOrigin 必须为 false，
// 使转发后的 Host / Origin 仍为 localhost:5173 从而通过校验。
const apiProxy = {
  "/v1": {
    target: apiOrigin,
    changeOrigin: false,
  },
};

export default defineConfig({
  plugins: [react(), pdfjsStaticAssetsPlugin(), localOnboardingMediaPlugin()],
  define: {
    // 彻底关闭 @fingerprintjs/fingerprintjs 内置的海外 npm-monitoring 统计上报并在构建期消除该 URL。
    "window.__fpjs_d_m": "true",
  },
  build: {
    // CSP 只允许同源字体；禁止 Vite 把小型 KaTeX 字体转成 data: URL。
    assetsInlineLimit: 0,
  },
  server: {
    proxy: apiProxy,
  },
  preview: {
    proxy: apiProxy,
  },
  test: {
    environment: "jsdom",
    // jsdom-shims 必须排在首位：先于 react-dom 首次求值补齐事件构造器
    setupFiles: ["src/test/jsdom-shims.ts", "src/test/setup.ts"],
    css: false,
    // 46+ 份 jsdom 单测高并发下，限制 Worker 上限并放宽单测超时，避免冷加载 lazy chunk / mermaid 饿死 1s findBy 或 5s 默认阈值
    maxWorkers: Math.min(6, availableParallelism()),
    testTimeout: 15_000,
    // e2e/ 为 Playwright 用例，由 npm run test:e2e 执行，单测跳过
    exclude: ["e2e/**", "**/node_modules/**", "dist/**"],
  },
});
