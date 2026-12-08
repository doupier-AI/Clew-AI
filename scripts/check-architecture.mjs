/**
 * 架构级静态 Lint 守卫（L1–L7），零外部新依赖，基于仓库已有 TypeScript Compiler API。
 * 由 scripts/check-project.ps1 调用并自动纳入 npm run check / npm run gate:fast。
 *
 * 覆盖规则：
 *   L1: 本地控制面策略错误 vs 上游供应商错误隔离（禁止 website/ 抛 429/5xx ModelProviderHttpError、禁止业务层散落裸 error.status===402/429）
 *   L2: 免登录公开路由声明式安全策略清单（PUBLIC_ROUTE_POLICIES 强校验，严禁裸露无保护公开写库路由）
 *   L3: SQLite 线上性能与隐私红线（禁止在线路径 VACUUM、禁止管理查询新增 WHERE json_extract、防白嫖/奖励/遥测表禁裸敏感列名）
 *   L4: 额度写入与永久删除日志单一入口（website_wallets 仅允许 billing.ts 白名单方法写、GET 路由禁调用发额方法、deletions.jsonl 仅 deletions.ts 写、*_claims 强制主键/唯一键）
 *   L5: 大陆零外网前端依赖检查（禁止 apps/web/src 与 index.html 硬编码海外 CDN/验证/字体域名）
 *   L6: 前端认证启动路径超时卫生（apps/web/src/features/auth 禁止裸 Promise.race+setTimeout 与未包裹 withTimeout 的 indexedDB.open）
 *   L7: 前端动画帧循环防重入分裂卫生（*-scene.ts 与 OrbitControls+change 路径禁止裸 requestAnimationFrame，类内禁止跨多成员分叉调度同一 rAF 回调，须经 createFrameLoop 收口）
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseCliArgs(argv) {
  let root = defaultRoot;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root" && argv[i + 1]) {
      root = resolve(argv[i + 1]);
      i += 1;
    }
  }
  return { root };
}

function collectFiles(dir, exts, predicate = () => true) {
  if (!existsSync(dir)) return [];
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "dist-tests") continue;
      results.push(...collectFiles(full, exts, predicate));
    } else if (exts.some((ext) => entry.name.endsWith(ext)) && predicate(full, entry.name)) {
      results.push(full);
    }
  }
  return results;
}

function relPath(root, fullPath) {
  return relative(root, fullPath).replace(/\\/g, "/");
}

function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function parseSource(fullPath, text) {
  const kind = fullPath.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : fullPath.endsWith(".mjs") || fullPath.endsWith(".js")
      ? ts.ScriptKind.JS
      : ts.ScriptKind.TS;
  return ts.createSourceFile(fullPath, text, ts.ScriptTarget.Latest, true, kind);
}

function getStringLiteralText(node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isTemplateExpression(node)) {
    let out = node.head.text;
    for (const span of node.templateSpans) {
      out += "${...}" + span.literal.text;
    }
    return out;
  }
  return null;
}

function isStringLikeNode(node) {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node);
}

function findEnclosingMethodName(node) {
  let cur = node.parent;
  while (cur) {
    if (ts.isMethodDeclaration(cur) && cur.name) return cur.name.getText();
    if (ts.isFunctionDeclaration(cur) && cur.name) return cur.name.text;
    if (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name) && cur.initializer && (ts.isArrowFunction(cur.initializer) || ts.isFunctionExpression(cur.initializer))) {
      return cur.name.text;
    }
    cur = cur.parent;
  }
  return "<top-level>";
}

function visit(node, fn) {
  fn(node);
  ts.forEachChild(node, (child) => visit(child, fn));
}

export function runArchitectureChecks(root = defaultRoot) {
  const issues = [];
  const addIssue = (code, file, line, message) => {
    issues.push({ code, file, line, message });
  };

  const apiSrcRoot = join(root, "apps", "api", "src");
  const websiteSrcRoot = join(apiSrcRoot, "website");
  const webSrcRoot = join(root, "apps", "web", "src");
  const scriptsRoot = join(root, "scripts");

  const apiFiles = collectFiles(apiSrcRoot, [".ts"]);
  const websiteFiles = collectFiles(websiteSrcRoot, [".ts"]);

  // ── L1: 本地控制面策略错误 vs 上游供应商错误隔离 ────────────────────
  for (const file of websiteFiles) {
    const text = readFileSync(file, "utf8");
    const sf = parseSource(file, text);
    const rel = relPath(root, file);
    visit(sf, (node) => {
      if (ts.isNewExpression(node) && node.expression.getText(sf) === "ModelProviderHttpError" && node.arguments && node.arguments.length >= 2) {
        const statusArg = node.arguments[1];
        if (ts.isNumericLiteral(statusArg)) {
          const status = Number(statusArg.text);
          if (status === 429 || status >= 500) {
            addIssue(
              "L1-local-provider-error-status",
              rel,
              lineOf(sf, node),
              `Do not throw ModelProviderHttpError with status ${status} from website control-plane code; 429/5xx is reserved for upstream provider failures and pollutes health telemetry.`,
            );
          }
        }
      }
    });
  }

  const L1_RAW_STATUS_ALLOWED = new Set([
    "apps/api/src/answer-errors.ts",
    "apps/api/src/website/runtimes.ts", // 只读健康监控上报真实上游 429/5xx
  ]);
  for (const file of apiFiles) {
    const rel = relPath(root, file);
    if (L1_RAW_STATUS_ALLOWED.has(rel)) continue;
    const text = readFileSync(file, "utf8");
    const sf = parseSource(file, text);
    visit(sf, (node) => {
      if (!ts.isBinaryExpression(node)) return;
      const op = node.operatorToken.kind;
      if (
        op !== ts.SyntaxKind.EqualsEqualsEqualsToken
        && op !== ts.SyntaxKind.EqualsEqualsToken
        && op !== ts.SyntaxKind.ExclamationEqualsEqualsToken
        && op !== ts.SyntaxKind.ExclamationEqualsToken
      ) {
        return;
      }
      const pairs = [
        [node.left, node.right],
        [node.right, node.left],
      ];
      for (const [lhs, rhs] of pairs) {
        if (!ts.isNumericLiteral(rhs)) continue;
        const statusVal = Number(rhs.text);
        if (statusVal !== 402 && statusVal !== 429) continue;
        if (ts.isPropertyAccessExpression(lhs) && lhs.name.text === "status") {
          const objText = lhs.expression.getText(sf);
          if (/(?:^|\.)(?:err|error|cause|failure|hopError|providerError)$/i.test(objText)) {
            addIssue(
              "L1-raw-error-status-branch",
              rel,
              lineOf(sf, node),
              `Do not branch on raw ${objText}.status === ${statusVal} outside apps/api/src/answer-errors.ts; route local policy errors through centralized helpers.`,
            );
          }
        }
      }
    });
  }

  // ── L2: 免登录公开路由声明式安全策略清单 ────────────────────────────
  const serverFile = join(websiteSrcRoot, "server.ts");
  if (existsSync(serverFile)) {
    const text = readFileSync(serverFile, "utf8");
    const sf = parseSource(serverFile, text);
    const rel = relPath(root, serverFile);

    const policies = new Map();
    let foundPolicyDecl = false;
    visit(sf, (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "PUBLIC_ROUTE_POLICIES" && node.initializer && ts.isObjectLiteralExpression(node.initializer)) {
        foundPolicyDecl = true;
        for (const prop of node.initializer.properties) {
          if (!ts.isPropertyAssignment(prop)) continue;
          const key = ts.isStringLiteral(prop.name) ? prop.name.text : prop.name.getText(sf).replace(/^["']|["']$/g, "");
          if (!ts.isObjectLiteralExpression(prop.initializer)) continue;
          let method;
          let rateLimit;
          let writesDb;
          for (const field of prop.initializer.properties) {
            if (!ts.isPropertyAssignment(field)) continue;
            const fname = field.name.getText(sf);
            if (fname === "method" && ts.isStringLiteral(field.initializer)) method = field.initializer.text;
            if (fname === "rateLimit" && ts.isStringLiteral(field.initializer)) rateLimit = field.initializer.text;
            if (fname === "writesDb") {
              if (field.initializer.kind === ts.SyntaxKind.TrueKeyword) writesDb = true;
              else if (field.initializer.kind === ts.SyntaxKind.FalseKeyword) writesDb = false;
            }
          }
          policies.set(key, { method, rateLimit, writesDb, line: lineOf(sf, prop) });
          if (typeof writesDb !== "boolean" || !rateLimit || !method) {
            addIssue("L2-invalid-public-policy", rel, lineOf(sf, prop), `PUBLIC_ROUTE_POLICIES["${key}"] must declare method, rateLimit, and writesDb.`);
          } else if (writesDb && rateLimit !== "better-auth" && rateLimit !== "custom") {
            addIssue("L2-unthrottled-public-write", rel, lineOf(sf, prop), `Public DB-writing route "${key}" must declare rateLimit "better-auth" or "custom" (got "${rateLimit}").`);
          }
        }
      }
    });

    if (!foundPolicyDecl || policies.size === 0) {
      addIssue("L2-missing-public-policy-table", rel, 1, "apps/api/src/website/server.ts must declare PUBLIC_ROUTE_POLICIES for all unauthenticated routes.");
    } else {
      for (const required of ["/health", "/v1/site", "/v1/auth/trial-challenge", "/v1/auth/sign-in/anonymous"]) {
        if (!policies.has(required)) {
          addIssue("L2-missing-required-public-route", rel, 1, `PUBLIC_ROUTE_POLICIES is missing required public route "${required}".`);
        }
      }
    }

    // 检查 createServer 回调中位于 `const session = await getSession(...)` 之前的所有路径匹配是否全部登记在 PUBLIC_ROUTE_POLICIES 中。
    let sessionGuardPos = -1;
    let createServerHandler = null;
    visit(sf, (node) => {
      if (ts.isCallExpression(node) && node.expression.getText(sf) === "createServer" && node.arguments.length >= 1) {
        const handler = node.arguments[0];
        if (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler)) {
          createServerHandler = handler;
        }
      }
    });
    if (createServerHandler) {
      visit(createServerHandler, (node) => {
        if (
          sessionGuardPos === -1
          && ts.isVariableDeclaration(node)
          && ts.isIdentifier(node.name)
          && node.name.text === "session"
          && node.initializer
          && node.initializer.getText(sf).includes("getSession(")
        ) {
          sessionGuardPos = node.getStart(sf);
        }
      });

      if (sessionGuardPos > 0) {
        visit(createServerHandler, (node) => {
          if (node.getStart(sf) >= sessionGuardPos) return;
          // 1) url.pathname === "/..."
          if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) {
            const leftText = node.left.getText(sf);
            const rightText = node.right.getText(sf);
            let matchedLiteral = null;
            if (leftText === "url.pathname" && ts.isStringLiteral(node.right)) matchedLiteral = node.right;
            else if (rightText === "url.pathname" && ts.isStringLiteral(node.left)) matchedLiteral = node.left;
            if (matchedLiteral && !policies.has(matchedLiteral.text)) {
              addIssue(
                "L2-unregistered-public-route",
                rel,
                lineOf(sf, matchedLiteral),
                `Public route "${matchedLiteral.text}" before getSession() is not registered in PUBLIC_ROUTE_POLICIES.`,
              );
            }
          }
          // 2) url.pathname.endsWith("/...")
          if (
            ts.isCallExpression(node)
            && ts.isPropertyAccessExpression(node.expression)
            && node.expression.expression.getText(sf) === "url.pathname"
            && node.expression.name.text === "endsWith"
            && node.arguments.length === 1
            && ts.isStringLiteral(node.arguments[0])
          ) {
            const suffix = node.arguments[0].text;
            const covered = [...policies.keys()].some((k) => k.endsWith(suffix));
            if (!covered) {
              addIssue(
                "L2-unregistered-public-route-suffix",
                rel,
                lineOf(sf, node),
                `Public route suffix "${suffix}" before getSession() does not match any entry in PUBLIC_ROUTE_POLICIES.`,
              );
            }
          }
        });
      }
    }

    // 校验自定义限流公开路由 /v1/auth/trial-challenge 在 anti-abuse.ts 中确实在 BEGIN IMMEDIATE 之前执行限流。
    const antiAbuseFile = join(websiteSrcRoot, "anti-abuse.ts");
    if (existsSync(antiAbuseFile)) {
      const aaText = readFileSync(antiAbuseFile, "utf8");
      const aaSf = parseSource(antiAbuseFile, aaText);
      let issueMethod = null;
      visit(aaSf, (node) => {
        if (ts.isMethodDeclaration(node) && node.name.getText(aaSf) === "issueChallenge") issueMethod = node;
      });
      if (issueMethod && issueMethod.body) {
        let ratePos = -1;
        let txPos = -1;
        visit(issueMethod.body, (node) => {
          if (
            ratePos === -1
            && ts.isCallExpression(node)
            && ts.isPropertyAccessExpression(node.expression)
            && node.expression.name.text === "enforceChallengeRateLimit"
          ) {
            ratePos = node.getStart(aaSf);
          }
          if (txPos === -1 && isStringLikeNode(node)) {
            const textVal = getStringLiteralText(node);
            if (textVal && /\bBEGIN\s+IMMEDIATE\b/i.test(textVal)) {
              txPos = node.getStart(aaSf);
            }
          }
        });
        if (ratePos === -1 || (txPos !== -1 && ratePos > txPos)) {
          addIssue(
            "L2-custom-rate-limit-order",
            relPath(root, antiAbuseFile),
            lineOf(aaSf, issueMethod),
            "issueChallenge() must call enforceChallengeRateLimit() BEFORE BEGIN IMMEDIATE.",
          );
        }
      }
    }
  }

  // ── L3: SQLite 线上性能与隐私红线 ───────────────────────────────────
  // L3-a: 禁止 apps/api/src/** 任意代码字面量执行 VACUUM
  for (const file of apiFiles) {
    const text = readFileSync(file, "utf8");
    const sf = parseSource(file, text);
    const rel = relPath(root, file);
    visit(sf, (node) => {
      if (!isStringLikeNode(node)) return;
      const str = getStringLiteralText(node);
      if (str && /\bVACUUM\b/i.test(str)) {
        addIssue(
          "L3-online-vacuum",
          rel,
          lineOf(sf, node),
          "Never execute SQLite VACUUM inside online API source code; VACUUM is strictly offline maintenance only.",
        );
      }
    });
  }

  // L3-b: 禁止管理/账单查询对 usage_requests / website_physical_requests / telemetry_turns / telemetry_events 新增 WHERE json_extract(...)
  for (const file of websiteFiles) {
    const text = readFileSync(file, "utf8");
    const sf = parseSource(file, text);
    const rel = relPath(root, file);
    visit(sf, (node) => {
      if (!isStringLikeNode(node)) return;
      const str = getStringLiteralText(node);
      if (!str || !/json_extract\s*\(/i.test(str)) return;
      const targetsCentralTable = /\b(?:usage_requests|website_physical_requests|telemetry_turns|telemetry_events)\b/i.test(str)
        || (rel.endsWith("usage-audit.ts") && /\bFROM\s+\$\{\.\.\.\}/i.test(str));
      if (!targetsCentralTable) return;
      // 排除 ON CONFLICT ... DO UPDATE ... WHERE 中的主键冲突 revision 比较
      if (/\bON\s+CONFLICT\b/i.test(str)) return;
      const whereMatch = str.match(/\bWHERE\b([\s\S]*)$/i);
      if (whereMatch && /json_extract\s*\(/i.test(whereMatch[1])) {
        addIssue(
          "L3-unindexed-json-extract",
          rel,
          lineOf(sf, node),
          "Do not filter usage_requests / website_physical_requests / telemetry_turns / telemetry_events with WHERE json_extract(...); use indexed columns.",
        );
      }
    });
  }

  // L3-d: 诊断导出必须完全绕开 WebsiteRuntimes LRU 池（禁止在 diagnostics.ts 调用 runtimes.get()）
  const diagnosticsFile = join(websiteSrcRoot, "diagnostics.ts");
  if (existsSync(diagnosticsFile)) {
    const text = readFileSync(diagnosticsFile, "utf8");
    const sf = parseSource(diagnosticsFile, text);
    const rel = relPath(root, diagnosticsFile);
    visit(sf, (node) => {
      if (
        ts.isCallExpression(node)
        && ts.isPropertyAccessExpression(node.expression)
        && node.expression.name.text === "get"
        && /(?:^|\.)runtimes$/.test(node.expression.expression.getText(sf))
      ) {
        addIssue(
          "L3-diagnostics-lru-bypass",
          rel,
          lineOf(sf, node),
          "diagnostics.ts must open a short-lived read-only SQLite connection directly and never call runtimes.get() (must bypass 8-slot LRU pool).",
        );
      }
    });
  }

  // L3-c: 防白嫖 / 奖励 / 遥测表建表 DDL 禁止出现明文敏感列名（必须带 _hmac / _hash 后缀）
  const FORBIDDEN_RAW_PII_COLUMNS = new Set([
    "ip",
    "client_ip",
    "remote_ip",
    "subnet",
    "fingerprint",
    "visitor_id",
    "device_nonce",
    "email",
    "user_email",
    "raw_ip",
    "raw_email",
  ]);
  for (const file of websiteFiles) {
    const text = readFileSync(file, "utf8");
    const sf = parseSource(file, text);
    const rel = relPath(root, file);
    visit(sf, (node) => {
      if (!isStringLikeNode(node)) return;
      const str = getStringLiteralText(node);
      if (!str || !/CREATE\s+TABLE/i.test(str)) return;
      const tableRegex = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["'`]?([A-Za-z0-9_]+)["'`]?\s*\(([\s\S]*?)\)\s*;/gi;
      for (const match of str.matchAll(tableRegex)) {
        const tableName = match[1];
        const body = match[2];
        if (!/(?:trial_|anti_abuse|bonus_claims|telemetry)/i.test(tableName)) continue;
        for (const rawLine of body.split(",")) {
          const trimmed = rawLine.trim();
          if (!trimmed || /^(?:PRIMARY|UNIQUE|FOREIGN|CHECK|CONSTRAINT)\b/i.test(trimmed)) continue;
          const colName = trimmed.split(/\s+/)[0]?.replace(/^["'`]|["'`]$/g, "").toLowerCase();
          if (colName && FORBIDDEN_RAW_PII_COLUMNS.has(colName)) {
            addIssue(
              "L3-plaintext-pii-column",
              rel,
              lineOf(sf, node),
              `Table "${tableName}" defines plaintext sensitive column "${colName}"; persist only HMAC/hash columns (e.g. "${colName}_hmac").`,
            );
          }
        }
      }
    });
  }

  // ── L4: 额度写入与永久删除日志单一入口 + *_claims 去重表约束 ─────────
  const WALLET_GRANTED_WRITERS = new Set([
    "grantInitialTrial",
    "provisionGuestAccount",
    "provisionEmailAccount",
    "adjustWalletQuota",
    "grantEmailBindBonus",
    "grantEmailBindBonusInTransaction",
    "redeemInviteInTransaction",
  ]);
  const WALLET_CHARGED_WRITERS = new Set([
    "settleInTransaction",
    "refund",
  ]);
  const WALLET_INSERT_ZERO_WRITERS = new Set([
    "ensureWallet",
    ...WALLET_GRANTED_WRITERS,
  ]);

  const scriptFiles = collectFiles(scriptsRoot, [".mjs", ".js"], (_full, name) => !name.endsWith(".test.mjs") && name !== "check-architecture.mjs");
  for (const file of [...apiFiles, ...scriptFiles]) {
    const text = readFileSync(file, "utf8");
    const sf = parseSource(file, text);
    const rel = relPath(root, file);
    visit(sf, (node) => {
      if (!isStringLikeNode(node)) return;
      const str = getStringLiteralText(node);
      if (!str) return;

      // L4-a: website_wallets 写操作单一入口
      if (/(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM|REPLACE\s+INTO)\s+["']?website_wallets\b/i.test(str)) {
        if (rel !== "apps/api/src/website/billing.ts") {
          addIssue(
            "L4-wallet-unauthorized-writer",
            rel,
            lineOf(sf, node),
            "Only apps/api/src/website/billing.ts may write to website_wallets.",
          );
        } else {
          const methodName = findEnclosingMethodName(node);
          const isUpdateGranted = /UPDATE\s+website_wallets\s+SET\s+granted\b/i.test(str);
          const isUpdateCharged = /UPDATE\s+website_wallets\s+SET\s+charged\b/i.test(str);
          const isInsertZero = /INSERT\s+OR\s+IGNORE\s+INTO\s+website_wallets\s*\(\s*user_id\s*,\s*granted\s*,\s*charged\s*\)\s*VALUES\s*\(\s*\?\s*,\s*0\s*,\s*0\s*\)/i.test(str);
          if (isUpdateGranted && !WALLET_GRANTED_WRITERS.has(methodName)) {
            addIssue("L4-wallet-granted-writer", rel, lineOf(sf, node), `Method "${methodName}" is not whitelisted to update website_wallets.granted.`);
          } else if (isUpdateCharged && !WALLET_CHARGED_WRITERS.has(methodName)) {
            addIssue("L4-wallet-charged-writer", rel, lineOf(sf, node), `Method "${methodName}" is not whitelisted to update website_wallets.charged.`);
          } else if (isInsertZero && !WALLET_INSERT_ZERO_WRITERS.has(methodName)) {
            addIssue("L4-wallet-insert-writer", rel, lineOf(sf, node), `Method "${methodName}" is not whitelisted to insert into website_wallets.`);
          } else if (!isUpdateGranted && !isUpdateCharged && !isInsertZero) {
            addIssue("L4-wallet-unknown-mutation", rel, lineOf(sf, node), `Unrecognized website_wallets mutation in "${methodName}"; keep wallet writes strictly audited.`);
          }
        }
      }

      // L4-c: deletions.jsonl 单一入口
      if (str.includes("deletions.jsonl") && rel !== "apps/api/src/website/deletions.ts") {
        addIssue(
          "L4-deletions-journal-single-writer",
          rel,
          lineOf(sf, node),
          "Only apps/api/src/website/deletions.ts may access privacy/deletions.jsonl (never write zombie cleanups into deletions.jsonl).",
        );
      }
    });
  }

  // L4-b: server.ts 的 GET 分支严禁调用发额/调额方法
  if (existsSync(serverFile)) {
    const text = readFileSync(serverFile, "utf8");
    const sf = parseSource(serverFile, text);
    const rel = relPath(root, serverFile);
    const FORBIDDEN_GET_MUTATORS = new Set([
      "grantInitialTrial",
      "provisionGuestAccount",
      "provisionEmailAccount",
      "adjustWalletQuota",
      "grantEmailBindBonus",
      "grantEmailBindBonusInTransaction",
    ]);
    visit(sf, (node) => {
      if (!ts.isIfStatement(node)) return;
      const cond = node.expression.getText(sf);
      if (!/request\.method\s*===\s*["']GET["']/.test(cond)) return;
      visit(node.thenStatement, (inner) => {
        if (ts.isCallExpression(inner) && ts.isPropertyAccessExpression(inner.expression)) {
          const method = inner.expression.name.text;
          if (FORBIDDEN_GET_MUTATORS.has(method)) {
            addIssue(
              "L4-get-route-wallet-grant",
              rel,
              lineOf(sf, inner),
              `GET route must never invoke wallet grant/adjust method "${method}".`,
            );
          }
        }
      });
    });
  }

  // L4-d: 所有 *_claims 去重表必须在 DDL 中声明 PRIMARY KEY 或 UNIQUE
  const schemaFile = join(websiteSrcRoot, "schema.ts");
  if (existsSync(schemaFile)) {
    const text = readFileSync(schemaFile, "utf8");
    const sf = parseSource(schemaFile, text);
    const rel = relPath(root, schemaFile);
    visit(sf, (node) => {
      if (!isStringLikeNode(node)) return;
      const str = getStringLiteralText(node);
      if (!str || !/CREATE\s+TABLE/i.test(str)) return;
      const tableRegex = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["'`]?([A-Za-z0-9_]+_claims)["'`]?\s*\(([\s\S]*?)\)\s*;/gi;
      for (const match of str.matchAll(tableRegex)) {
        const tableName = match[1];
        const body = match[2];
        if (!/\bPRIMARY\s+KEY\b/i.test(body) && !/\bUNIQUE\b/i.test(body)) {
          addIssue(
            "L4-claims-table-missing-unique",
            rel,
            lineOf(sf, node),
            `Deduplication table "${tableName}" must declare PRIMARY KEY or UNIQUE constraint in DDL.`,
          );
        }
      }
    });
  }

  // ── L5: 大陆零外网前端依赖检查 ──────────────────────────────────────
  const FORBIDDEN_EXTERNAL_ORIGINS = [
    "challenges.cloudflare.com",
    "cdn.jsdelivr.net",
    "unpkg.com",
    "cdnjs.cloudflare.com",
    "fonts.googleapis.com",
    "fonts.gstatic.com",
    "esm.sh",
    "recaptcha.net",
    "google.com/recaptcha",
    "hcaptcha.com",
    "fpcdn.io",
    "fpjs.io",
  ];
  const webSourceFiles = [
    ...(existsSync(join(root, "apps", "web", "index.html")) ? [join(root, "apps", "web", "index.html")] : []),
    ...collectFiles(webSrcRoot, [".ts", ".tsx", ".css"], (_full, name) => !/\.test\.tsx?$/.test(name)),
  ];
  for (const file of webSourceFiles) {
    const text = readFileSync(file, "utf8");
    const rel = relPath(root, file);
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const lineText = lines[i];
      for (const host of FORBIDDEN_EXTERNAL_ORIGINS) {
        if (lineText.toLowerCase().includes(host)) {
          addIssue(
            "L5-external-overseas-origin",
            rel,
            i + 1,
            `Forbidden external/overseas origin "${host}" in web bundle; Clew must remain zero-external-dependency in mainland China.`,
          );
        }
      }
    }
  }

  // ── L6: 前端认证启动路径超时卫生 ────────────────────────────────────
  const authWebRoot = join(webSrcRoot, "features", "auth");
  const authWebFiles = collectFiles(authWebRoot, [".ts", ".tsx"], (_full, name) => !/\.test\.tsx?$/.test(name));
  const isFunctionLike = (node) =>
    ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node);
  const hasEnclosingWithTimeout = (node, sf) => {
    let cur = node.parent;
    while (cur) {
      if (isFunctionLike(cur) && cur.body && /\bwithTimeout\s*\(/.test(cur.body.getText(sf))) {
        return true;
      }
      cur = cur.parent;
    }
    return false;
  };
  for (const file of authWebFiles) {
    const text = readFileSync(file, "utf8");
    const sf = parseSource(file, text);
    const rel = relPath(root, file);
    visit(sf, (node) => {
      if (ts.isFunctionDeclaration(node) && node.name?.text === "withTimeout") return;
      if (isFunctionLike(node) && node.body) {
        const isNestedFn = Boolean(node.parent && (() => {
          let cur = node.parent;
          while (cur) {
            if (isFunctionLike(cur)) return true;
            cur = cur.parent;
          }
          return false;
        })());
        if (!isNestedFn) {
          const bodyText = node.body.getText(sf);
          if (/\bPromise\.race\s*\(/.test(bodyText) && /\bsetTimeout\s*\(/.test(bodyText)) {
            addIssue(
              "L6-raw-promise-race-timeout",
              rel,
              lineOf(sf, node),
              "Do not hand-roll Promise.race + setTimeout in features/auth; use withTimeout() so timers are cleared and late rejections are swallowed.",
            );
          }
        }
      }
      if (
        ts.isCallExpression(node)
        && ts.isPropertyAccessExpression(node.expression)
        && node.expression.expression.getText(sf) === "indexedDB"
        && node.expression.name.text === "open"
        && !hasEnclosingWithTimeout(node, sf)
      ) {
        addIssue(
          "L6-unbounded-idb-open",
          rel,
          lineOf(sf, node),
          "indexedDB.open() in features/auth must be bounded with withTimeout() to prevent indefinite startup deadlock.",
        );
      }
    });
  }

  // ── L7: 前端动画帧循环防重入分裂卫生 ──────────────────────────────────
  const webTsFiles = collectFiles(webSrcRoot, [".ts", ".tsx"], (_full, name) => !/\.test\.tsx?$/.test(name));
  const isRafCall = (node, sf) => {
    if (!ts.isCallExpression(node)) return false;
    if (ts.isIdentifier(node.expression) && node.expression.text === "requestAnimationFrame") return true;
    if (
      ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === "requestAnimationFrame"
      && ["window", "globalThis", "self"].includes(node.expression.expression.getText(sf))
    ) {
      return true;
    }
    return false;
  };
  const findEnclosingClassMember = (node, classNode) => {
    let cur = node.parent;
    while (cur && cur !== classNode) {
      if (
        ts.isMethodDeclaration(cur)
        || ts.isPropertyDeclaration(cur)
        || ts.isConstructorDeclaration(cur)
        || ts.isGetAccessorDeclaration(cur)
        || ts.isSetAccessorDeclaration(cur)
      ) {
        return cur;
      }
      cur = cur.parent;
    }
    return null;
  };
  const classMemberLabel = (member, sf) => {
    if (ts.isConstructorDeclaration(member)) return "constructor";
    return member.name ? member.name.getText(sf) : "<member>";
  };

  for (const file of webTsFiles) {
    const rel = relPath(root, file);
    if (rel === "apps/web/src/utils/frame-loop.ts") continue;
    const text = readFileSync(file, "utf8");
    if (!text.includes("requestAnimationFrame")) continue;
    const sf = parseSource(file, text);

    const isSceneModule = /-scene\.ts$/.test(rel);
    let usesOrbitControls = false;
    let listensControlChange = false;
    const rawRafCalls = [];

    visit(sf, (node) => {
      if (isRafCall(node, sf)) {
        rawRafCalls.push(node);
      }
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text.includes("OrbitControls")) {
        usesOrbitControls = true;
      }
      if (ts.isNewExpression(node) && node.expression.getText(sf) === "OrbitControls") {
        usesOrbitControls = true;
      }
      if (
        ts.isCallExpression(node)
        && ts.isPropertyAccessExpression(node.expression)
        && node.expression.name.text === "addEventListener"
        && node.arguments.length >= 2
        && ts.isStringLiteral(node.arguments[0])
        && node.arguments[0].text === "change"
      ) {
        const targetText = node.expression.expression.getText(sf);
        if (/controls$/i.test(targetText) || /\bcontrols\b/i.test(targetText)) {
          listensControlChange = true;
        }
      }
    });

    // L7-a: *-scene.ts 场景模块禁止裸写 requestAnimationFrame，强制经 createFrameLoop 收口
    if (isSceneModule && rawRafCalls.length > 0) {
      addIssue(
        "L7-scene-raw-raf",
        rel,
        lineOf(sf, rawRafCalls[0]),
        "Do not call raw requestAnimationFrame() inside *-scene.ts modules; use createFrameLoop() from apps/web/src/utils/frame-loop.ts.",
      );
    }

    // L7-b: OrbitControls + change 监听场景严禁裸写 requestAnimationFrame（同步 change 回调会诱发 2^N rAF 分裂）
    if (usesOrbitControls && listensControlChange && rawRafCalls.length > 0) {
      addIssue(
        "L7-orbit-controls-raw-raf",
        rel,
        lineOf(sf, rawRafCalls[0]),
        "Files combining OrbitControls with a 'change' listener must use createFrameLoop() instead of raw requestAnimationFrame() to prevent synchronous re-entry rAF forks.",
      );
    }

    // L7-c: 任意类内禁止跨 >=2 个成员对同一命名帧回调裸调 requestAnimationFrame（例如 scheduleFrame + animate 双入口分叉）
    visit(sf, (node) => {
      if (!ts.isClassDeclaration(node) && !ts.isClassExpression(node)) return;
      const callbackSites = new Map();
      visit(node, (inner) => {
        if (!isRafCall(inner, sf) || inner.arguments.length < 1) return;
        const cbArg = inner.arguments[0];
        const isNamedCb =
          ts.isIdentifier(cbArg)
          || (ts.isPropertyAccessExpression(cbArg) && cbArg.expression.kind === ts.SyntaxKind.ThisKeyword);
        if (!isNamedCb) return;
        const member = findEnclosingClassMember(inner, node);
        if (!member) return;
        const cbKey = cbArg.getText(sf);
        let sites = callbackSites.get(cbKey);
        if (!sites) {
          sites = new Map();
          callbackSites.set(cbKey, sites);
        }
        if (!sites.has(member)) {
          sites.set(member, { label: classMemberLabel(member, sf), line: lineOf(sf, inner) });
        }
      });

      for (const [cbKey, sites] of callbackSites) {
        if (sites.size >= 2) {
          const entries = [...sites.values()];
          const first = entries[0];
          const members = entries.map((e) => `${e.label}:${e.line}`).join(", ");
          addIssue(
            "L7-class-raf-split-schedule",
            rel,
            first.line,
            `Class schedules the same rAF callback "${cbKey}" from ${sites.size} distinct members (${members}); consolidate into a single scheduling entry or createFrameLoop() to prevent exponential rAF forks.`,
          );
        }
      }
    });
  }

  return issues;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { root } = parseCliArgs(process.argv.slice(2));
  const issues = runArchitectureChecks(root);
  if (issues.length === 0) {
    console.log("Clew architecture lint checks (L1-L7) passed.");
    process.exit(0);
  }
  for (const issue of issues) {
    console.error(`[${issue.code}] ${issue.file}:${issue.line} - ${issue.message}`);
  }
  console.error(`Clew architecture lint failed with ${issues.length} issue(s).`);
  process.exit(1);
}
