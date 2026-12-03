const MAX_HEADING_LENGTH = 36;

/** 普通列表散文或长句子的句末/从句标点（编号小节严格过滤）。 */
const LIST_PROSE_PUNCTUATION = /[。；？！，,;?!]/;

/** 独立加粗/标题中提示“正文句子而非小节标题”的标点。 */
const SENTENCE_PROSE_PUNCTUATION = /[。；，]/;

const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/;
const ATX_HEADING_RE = /^#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?$/;
const STANDALONE_BOLD_STAR_RE = /^\*\*([^*]+(?:\*(?!\*)[^*]*)*)\*\*$/;
const STANDALONE_BOLD_UNDERSCORE_RE = /^__([^_]+(?:_(?!_)[^_]*)*)__$/;
const NUMBERED_DOT_SECTION_RE = /^(\d+[.)]|\d+(?:\.\d+)+[.)]?)[ \t]+(.+)$/;
const NUMBERED_CN_SECTION_RE = /^(\d+|[一二三四五六七八九十]+)、[ \t]*(.+)$/;

function stripLightInlineMarkdown(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanTrailingColon(text: string): string {
  return text.replace(/[:：]+$/, "").trim();
}

function isPurePunctuationOrDigits(text: string): boolean {
  return /^[\d\s\p{P}\p{S}]+$/u.test(text);
}

function extractHeadingFromLine(rawLine: string): string | undefined {
  const line = rawLine.trim();
  if (!line) return undefined;

  // 1. Markdown `#` 标题
  const atxMatch = ATX_HEADING_RE.exec(line);
  if (atxMatch) {
    const cleaned = cleanTrailingColon(stripLightInlineMarkdown(atxMatch[1]!));
    if (
      !cleaned
      || cleaned.length > MAX_HEADING_LENGTH
      || SENTENCE_PROSE_PUNCTUATION.test(cleaned)
      || isPurePunctuationOrDigits(cleaned)
    ) {
      return undefined;
    }
    return cleaned;
  }

  // 2. 独立加粗行 `**...**` 或 `__...__`（严格排除 `**注意**：正文` 等行内加粗）
  const boldMatch = STANDALONE_BOLD_STAR_RE.exec(line) ?? STANDALONE_BOLD_UNDERSCORE_RE.exec(line);
  if (boldMatch) {
    const cleaned = cleanTrailingColon(stripLightInlineMarkdown(boldMatch[1]!));
    if (
      !cleaned
      || cleaned.length > MAX_HEADING_LENGTH
      || SENTENCE_PROSE_PUNCTUATION.test(cleaned)
      || /\.$/.test(cleaned)
      || isPurePunctuationOrDigits(cleaned)
    ) {
      return undefined;
    }
    return cleaned;
  }

  // 3. 短编号小节（如 `8. 未解问题`、`1.2 边界核验`、`2、核心原理`）
  const dotNumMatch = NUMBERED_DOT_SECTION_RE.exec(line);
  if (dotNumMatch) {
    const prefix = dotNumMatch[1]!;
    const body = cleanTrailingColon(stripLightInlineMarkdown(dotNumMatch[2]!));
    if (
      !body
      || LIST_PROSE_PUNCTUATION.test(body)
      || /\.$/.test(body)
      || isPurePunctuationOrDigits(body)
    ) {
      return undefined;
    }
    const candidate = `${prefix} ${body}`;
    return candidate.length <= MAX_HEADING_LENGTH ? candidate : undefined;
  }

  const cnNumMatch = NUMBERED_CN_SECTION_RE.exec(line);
  if (cnNumMatch) {
    const prefix = cnNumMatch[1]!;
    const body = cleanTrailingColon(stripLightInlineMarkdown(cnNumMatch[2]!));
    if (
      !body
      || LIST_PROSE_PUNCTUATION.test(body)
      || /\.$/.test(body)
      || isPurePunctuationOrDigits(body)
    ) {
      return undefined;
    }
    const candidate = `${prefix}、${body}`;
    return candidate.length <= MAX_HEADING_LENGTH ? candidate : undefined;
  }

  return undefined;
}

/**
 * 零成本前端思考流副标题提取器：
 * - 维护围栏代码块状态（``` / ~~~），忽略代码块内的 `# comment` 等伪标题；
 * - 流式阶段（`isCompleted === false`）仅扫描已以 `\n` 闭合的行，避免半词流与行内加粗闪烁；
 * - 完成后（`isCompleted === true`）允许检查最后一行完整闭合的标题或独立加粗行；
 * - 匹配 `#` 标题、独立加粗行 `**...**` 与短编号小节，过滤超长（>36 字）或含句末标点的普通列表散文；
 * - 纯散文返回 `undefined`，绝不生硬截断半句话。
 */
export function extractLiveReasoningHeading(
  text: string,
  isCompleted: boolean,
): string | undefined {
  if (!text) return undefined;

  const normalized = text.replace(/\r\n?/g, "\n");
  const rawLines = normalized.split("\n");
  // 未完成时，最后一段尚未以 `\n` 闭合，必须跳过以防止半词/行内加粗误触发。
  const scanCount = isCompleted ? rawLines.length : Math.max(0, rawLines.length - 1);

  let activeFenceChar: "`" | "~" | null = null;
  let activeFenceLen = 0;
  let latestHeading: string | undefined;

  for (let i = 0; i < scanCount; i += 1) {
    const line = rawLines[i]!;

    if (activeFenceChar !== null) {
      const closeMatch = FENCE_CLOSE_RE.exec(line);
      if (
        closeMatch
        && closeMatch[1]![0] === activeFenceChar
        && closeMatch[1]!.length >= activeFenceLen
      ) {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
      continue;
    }

    const openMatch = FENCE_OPEN_RE.exec(line);
    if (openMatch) {
      const marker = openMatch[1]!;
      const info = openMatch[2] ?? "";
      // CommonMark：反引号围栏的 info string 不能包含反引号（排除行内 ```code```）。
      if (marker[0] === "`" && info.includes("`")) {
        // Not a fenced code block opener; fall through to normal line inspection.
      } else {
        activeFenceChar = marker[0] as "`" | "~";
        activeFenceLen = marker.length;
        continue;
      }
    }

    const heading = extractHeadingFromLine(line);
    if (heading !== undefined) {
      latestHeading = heading;
    }
  }

  return latestHeading;
}
