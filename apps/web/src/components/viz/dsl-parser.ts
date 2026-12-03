import {
  compileMathExpr,
  createConstantMathExpr,
  evaluateConstantMathExpr,
  isBuiltinVizConstant,
  isBuiltinVizFunction,
  isForbiddenVizIdentifier,
  VizMathExprError,
} from "./math-expr";
import { normalizeVizColorToken } from "./palette";
import {
  VIZ_LIMITS,
  type CompiledMathExpr,
  type VizArea2DNode,
  type VizCommonStyle,
  type VizCurve2DNode,
  type VizCurve3DNode,
  type VizExpandedPrimitive,
  type VizExpandResult,
  type VizFunction2DNode,
  type VizLayerMeta,
  type VizLetNode,
  type VizParamDef,
  type VizParseResult,
  type VizPoint2DNode,
  type VizPoint3DNode,
  type VizPrimitiveNode,
  type VizRepeatNode,
  type VizRuntimeState,
  type VizScene,
  type VizSegment2DNode,
  type VizSegment3DNode,
  type VizSpace2DScene,
  type VizSpace3DScene,
  type VizStatementNode,
  type VizStepMeta,
  type VizStepNode,
  type VizSurface3DNode,
  type VizText2DNode,
  type VizTuple2Expr,
  type VizTuple3Expr,
  type VizVector2DNode,
  type VizVector3DNode,
} from "./types";

class VizDslParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VizDslParseError";
  }
}

type RawAttrValue =
  | { readonly kind: "boolean"; readonly value: boolean }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "expr"; readonly raw: string }
  | { readonly kind: "array"; readonly items: readonly RawArrayItem[] };

type RawArrayItem =
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "expr"; readonly raw: string };

interface RawElement {
  readonly tag: string;
  readonly attrs: ReadonlyMap<string, RawAttrValue>;
  readonly children: readonly RawElement[];
  readonly textContent: string;
}

const VALID_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_PARAM_NAMES = new Set(["t", "x", "y", "z", "u", "v", "pi", "e", "tau"]);
const RESERVED_VAR_NAMES = new Set(["t", "pi", "e", "tau"]);

const COMMON_STYLE_ATTRS = ["id", "color", "opacity", "label", "layer", "visible"] as const;

const ALLOWED_ATTRS_BY_TAG: Readonly<Record<string, ReadonlySet<string>>> = {
  Space2D: new Set([
    "title",
    "xDomain",
    "yDomain",
    "x",
    "y",
    "xLabel",
    "yLabel",
    "labels",
    "axesLabels",
    "aspect",
    "grid",
    "axes",
    "duration",
    "speed",
    "loop",
    "legend",
    "padding",
  ]),
  Space3D: new Set([
    "title",
    "xDomain",
    "yDomain",
    "zDomain",
    "x",
    "y",
    "z",
    "xLabel",
    "yLabel",
    "zLabel",
    "labels",
    "axesLabels",
    "grid",
    "axes",
    "camera",
    "target",
    "autoRotate",
    "duration",
    "speed",
    "loop",
    "legend",
  ]),
  Param: new Set(["name", "min", "max", "value", "default", "step", "label", "unit"]),
  Let: new Set(["name", "value", "expr"]),
  Step: new Set(["title", "label", "description", "caption", "text", "mode"]),
  Repeat: new Set(["count", "var", "as", "name", "index", "from", "start", "to", "end", "step"]),
  Function: new Set([...COMMON_STYLE_ATTRS, "y", "fn", "expr", "domain", "xDomain", "samples", "width", "strokeWidth", "dashed"]),
  Curve: new Set([
    ...COMMON_STYLE_ATTRS,
    "x",
    "y",
    "z",
    "domain",
    "uDomain",
    "tDomain",
    "param",
    "var",
    "samples",
    "width",
    "strokeWidth",
    "dashed",
    "closed",
  ]),
  Area: new Set([
    ...COMMON_STYLE_ATTRS,
    "y",
    "y1",
    "upper",
    "top",
    "y0",
    "lower",
    "bottom",
    "baseline",
    "domain",
    "xDomain",
    "samples",
    "stroke",
    "outline",
    "width",
    "strokeWidth",
  ]),
  Point: new Set([
    ...COMMON_STYLE_ATTRS,
    "x",
    "y",
    "z",
    "at",
    "pos",
    "radius",
    "size",
    "hollow",
    "labelOffset",
    "showLabel",
  ]),
  Segment: new Set([
    ...COMMON_STYLE_ATTRS,
    "from",
    "to",
    "x1",
    "y1",
    "z1",
    "x2",
    "y2",
    "z2",
    "width",
    "strokeWidth",
    "dashed",
  ]),
  Vector: new Set([
    ...COMMON_STYLE_ATTRS,
    "from",
    "origin",
    "to",
    "dir",
    "delta",
    "width",
    "strokeWidth",
    "dashed",
  ]),
  Text: new Set([
    ...COMMON_STYLE_ATTRS,
    "x",
    "y",
    "at",
    "pos",
    "text",
    "content",
    "value",
    "size",
    "align",
    "baseline",
  ]),
  Surface: new Set([
    ...COMMON_STYLE_ATTRS,
    "x",
    "y",
    "z",
    "uDomain",
    "vDomain",
    "u",
    "v",
    "xDomain",
    "yDomain",
    "uSegments",
    "vSegments",
    "uSteps",
    "vSteps",
    "resolution",
    "wireframe",
    "doubleSided",
  ]),
};

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function unescapeQuotedString(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1]!;
      if (next === "n") out += "\n";
      else if (next === "t") out += "\t";
      else if (next === "r") out += "\r";
      else out += next;
      i += 1;
    } else {
      out += ch;
    }
  }
  return out;
}

function splitTopLevelArrayItems(inner: string): RawArrayItem[] {
  const items: RawArrayItem[] = [];
  let start = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let quote: '"' | "'" | undefined;

  const pushSlice = (end: number) => {
    const piece = inner.slice(start, end).trim();
    if (!piece) {
      throw new VizDslParseError("数组字面量中不允许空元素");
    }
    if (
      (piece.startsWith('"') && piece.endsWith('"'))
      || (piece.startsWith("'") && piece.endsWith("'"))
    ) {
      if (isSingleQuotedLiteral(piece)) {
        items.push({ kind: "string", value: unescapeQuotedString(piece.slice(1, -1)) });
        return;
      }
    }
    items.push({ kind: "expr", raw: piece });
  };

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (quote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth -= 1;
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth -= 1;
    else if (ch === "{") braceDepth += 1;
    else if (ch === "}") braceDepth -= 1;
    else if (ch === "," && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      pushSlice(i);
      start = i + 1;
    }
  }

  if (quote || parenDepth !== 0 || bracketDepth !== 0 || braceDepth !== 0) {
    throw new VizDslParseError("数组属性存在未闭合的引号或括号");
  }
  if (inner.trim().length > 0) {
    pushSlice(inner.length);
  }
  return items;
}

function isSingleQuotedLiteral(raw: string): boolean {
  if (raw.length < 2) return false;
  const quote = raw[0];
  if (quote !== '"' && quote !== "'") return false;
  for (let i = 1; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === quote) {
      return i === raw.length - 1;
    }
  }
  return false;
}

function isWrappedArrayLiteral(raw: string): boolean {
  if (!raw.startsWith("[") || !raw.endsWith("]")) return false;
  let depth = 0;
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0 && i < raw.length - 1) return false;
    }
  }
  return depth === 0;
}

class JsxLikeParser {
  private readonly src: string;
  private pos = 0;
  nodeCount = 0;

  constructor(src: string) {
    this.src = src;
  }

  private eof(): boolean {
    return this.pos >= this.src.length;
  }

  private skipTrivia(): void {
    while (!this.eof()) {
      const ch = this.src[this.pos]!;
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
        this.pos += 1;
        continue;
      }
      if (this.src.startsWith("<!--", this.pos)) {
        const end = this.src.indexOf("-->", this.pos + 4);
        if (end < 0) throw new VizDslParseError("存在未闭合的注释 <!--");
        this.pos = end + 3;
        continue;
      }
      if (this.src.startsWith("{/*", this.pos)) {
        const end = this.src.indexOf("*/}", this.pos + 3);
        if (end < 0) throw new VizDslParseError("存在未闭合的 JSX 注释 {/*");
        this.pos = end + 3;
        continue;
      }
      break;
    }
  }

  private readIdent(): string {
    const start = this.pos;
    while (!this.eof() && /[A-Za-z0-9_-]/.test(this.src[this.pos]!)) {
      this.pos += 1;
    }
    return this.src.slice(start, this.pos);
  }

  private readQuotedString(quote: '"' | "'"): string {
    this.pos += 1; // opening quote
    const start = this.pos;
    while (!this.eof()) {
      const ch = this.src[this.pos]!;
      if (ch === "\\") {
        this.pos += 2;
        continue;
      }
      if (ch === quote) {
        const raw = this.src.slice(start, this.pos);
        this.pos += 1;
        return unescapeQuotedString(raw);
      }
      this.pos += 1;
    }
    throw new VizDslParseError(`属性字符串缺少闭合引号 ${quote}`);
  }

  private readBracedValue(): RawAttrValue {
    this.pos += 1; // '{'
    const start = this.pos;
    let braceDepth = 1;
    let quote: '"' | "'" | undefined;

    while (!this.eof()) {
      const ch = this.src[this.pos]!;
      if (quote) {
        if (ch === "\\") {
          this.pos += 2;
          continue;
        }
        if (ch === quote) quote = undefined;
        this.pos += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        this.pos += 1;
        continue;
      }
      if (ch === "{") {
        braceDepth += 1;
      } else if (ch === "}") {
        braceDepth -= 1;
        if (braceDepth === 0) {
          const raw = this.src.slice(start, this.pos).trim();
          this.pos += 1;
          if (!raw) throw new VizDslParseError("花括号属性值不能为空 {}");
          if (raw === "true") return { kind: "boolean", value: true };
          if (raw === "false") return { kind: "boolean", value: false };
          if (isSingleQuotedLiteral(raw)) {
            return { kind: "string", value: unescapeQuotedString(raw.slice(1, -1)) };
          }
          if (isWrappedArrayLiteral(raw)) {
            return { kind: "array", items: splitTopLevelArrayItems(raw.slice(1, -1)) };
          }
          return { kind: "expr", raw };
        }
      }
      this.pos += 1;
    }
    throw new VizDslParseError("花括号属性缺少闭合 '}'");
  }

  parseDocument(): RawElement {
    this.skipTrivia();
    if (this.eof()) {
      throw new VizDslParseError("viz 源码为空");
    }
    if (this.src[this.pos] !== "<") {
      throw new VizDslParseError("viz 必须以 <Space2D> 或 <Space3D> 根标签开头");
    }
    const root = this.parseElement();
    this.skipTrivia();
    if (!this.eof()) {
      throw new VizDslParseError("viz 仅允许单一根容器，根标签后存在多余内容");
    }
    return root;
  }

  private parseElement(): RawElement {
    this.nodeCount += 1;
    if (this.nodeCount > VIZ_LIMITS.maxStaticNodes) {
      throw new VizDslParseError(`viz 静态元素数量超过上限 (${VIZ_LIMITS.maxStaticNodes})`);
    }

    if (this.src[this.pos] !== "<") {
      throw new VizDslParseError(`期望起始标签 '<' (位置 ${this.pos})`);
    }
    this.pos += 1;

    const tag = this.readIdent();
    if (!tag) {
      throw new VizDslParseError(`起始标签缺少标签名 (位置 ${this.pos})`);
    }

    const attrs = new Map<string, RawAttrValue>();
    let selfClosing = false;

    while (!this.eof()) {
      this.skipTrivia();
      if (this.eof()) throw new VizDslParseError(`标签 <${tag}> 未闭合`);
      if (this.src.startsWith("/>", this.pos)) {
        this.pos += 2;
        selfClosing = true;
        break;
      }
      if (this.src[this.pos] === ">") {
        this.pos += 1;
        break;
      }

      const attrName = this.readIdent();
      if (!attrName) {
        throw new VizDslParseError(`标签 <${tag}> 属性语法错误 (位置 ${this.pos})`);
      }
      if (attrs.has(attrName)) {
        throw new VizDslParseError(`标签 <${tag}> 重复声明属性 "${attrName}"`);
      }

      this.skipTrivia();
      if (!this.eof() && this.src[this.pos] === "=") {
        this.pos += 1;
        this.skipTrivia();
        if (this.eof()) throw new VizDslParseError(`属性 "${attrName}" 缺少值`);
        const ch = this.src[this.pos]!;
        if (ch === '"' || ch === "'") {
          attrs.set(attrName, { kind: "string", value: this.readQuotedString(ch) });
        } else if (ch === "{") {
          attrs.set(attrName, this.readBracedValue());
        } else {
          throw new VizDslParseError(`属性 "${attrName}" 的值必须使用引号或花括号包裹`);
        }
      } else {
        // Bare boolean attribute (e.g., grid, dashed, wireframe)
        attrs.set(attrName, { kind: "boolean", value: true });
      }
    }

    if (selfClosing) {
      return { tag, attrs, children: [], textContent: "" };
    }

    const children: RawElement[] = [];
    let textContent = "";

    while (!this.eof()) {
      if (this.src.startsWith("<!--", this.pos) || this.src.startsWith("{/*", this.pos)) {
        this.skipTrivia();
        continue;
      }
      if (this.src.startsWith("</", this.pos)) {
        this.pos += 2;
        this.skipTrivia();
        const closeTag = this.readIdent();
        this.skipTrivia();
        if (this.eof() || this.src[this.pos] !== ">") {
          throw new VizDslParseError(`闭合标签 </${closeTag}> 缺少 '>'`);
        }
        this.pos += 1;
        if (closeTag !== tag) {
          throw new VizDslParseError(`标签未正确配对：期望 </${tag}>，但遇到 </${closeTag}>`);
        }
        return { tag, attrs, children, textContent: decodeXmlEntities(textContent).trim() };
      }
      if (this.src[this.pos] === "<") {
        children.push(this.parseElement());
        continue;
      }
      // Read text until next '<' or '{/*'
      const textStart = this.pos;
      while (!this.eof() && this.src[this.pos] !== "<" && !this.src.startsWith("{/*", this.pos)) {
        this.pos += 1;
      }
      const chunk = this.src.slice(textStart, this.pos);
      if (tag === "Text") {
        textContent += chunk;
      } else if (chunk.trim()) {
        throw new VizDslParseError(`标签 <${tag}> 内不允许直接出现纯文本内容`);
      }
    }

    throw new VizDslParseError(`标签 <${tag}> 缺少闭合标签 </${tag}>`);
  }
}

function assertAllowedAttrs(el: RawElement): void {
  const allowed = ALLOWED_ATTRS_BY_TAG[el.tag];
  if (!allowed) {
    throw new VizDslParseError(`不支持的 viz 标签 <${el.tag}>`);
  }
  for (const key of el.attrs.keys()) {
    if (!allowed.has(key)) {
      throw new VizDslParseError(`标签 <${el.tag}> 不支持属性 "${key}"`);
    }
  }
}

function getAttr(el: RawElement, ...names: string[]): RawAttrValue | undefined {
  for (const name of names) {
    const val = el.attrs.get(name);
    if (val !== undefined) return val;
  }
  return undefined;
}

function readStringAttr(el: RawElement, names: string[], fallback?: string): string | undefined {
  const raw = getAttr(el, ...names);
  if (!raw) return fallback;
  if (raw.kind === "string") return raw.value;
  if (raw.kind === "expr" && /^\d+$/.test(raw.raw)) return raw.raw;
  throw new VizDslParseError(`<${el.tag}> 属性 "${names[0]}" 期望字符串`);
}

function readBooleanAttr(el: RawElement, names: string[], fallback: boolean): boolean {
  const raw = getAttr(el, ...names);
  if (!raw) return fallback;
  if (raw.kind === "boolean") return raw.value;
  if (raw.kind === "string") {
    const lowered = raw.value.trim().toLowerCase();
    if (lowered === "true") return true;
    if (lowered === "false") return false;
  }
  throw new VizDslParseError(`<${el.tag}> 属性 "${names[0]}" 期望布尔值`);
}

function readConstantNumberAttr(el: RawElement, names: string[], fallback?: number): number | undefined {
  const raw = getAttr(el, ...names);
  if (!raw) return fallback;
  if (raw.kind === "expr" || raw.kind === "string") {
    const text = raw.kind === "expr" ? raw.raw : raw.value;
    try {
      return evaluateConstantMathExpr(text);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new VizDslParseError(`<${el.tag}> 属性 "${names[0]}" 数值无效：${msg}`);
    }
  }
  throw new VizDslParseError(`<${el.tag}> 属性 "${names[0]}" 期望常量数值`);
}

function readMathExprAttr(
  el: RawElement,
  names: string[],
  trackExpr: (expr: CompiledMathExpr) => CompiledMathExpr,
): CompiledMathExpr | undefined {
  const raw = getAttr(el, ...names);
  if (!raw) return undefined;
  if (raw.kind === "expr" || raw.kind === "string") {
    const text = raw.kind === "expr" ? raw.raw : raw.value;
    try {
      return trackExpr(compileMathExpr(text));
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new VizDslParseError(`<${el.tag}> 属性 "${names[0]}" 表达式错误：${msg}`);
    }
  }
  if (raw.kind === "boolean") {
    return trackExpr(createConstantMathExpr(raw.value ? 1 : 0));
  }
  throw new VizDslParseError(`<${el.tag}> 属性 "${names[0]}" 期望数学表达式`);
}

function readTupleExprAttr(
  el: RawElement,
  names: string[],
  length: 2 | 3,
  trackExpr: (expr: CompiledMathExpr) => CompiledMathExpr,
): readonly CompiledMathExpr[] | undefined {
  const raw = getAttr(el, ...names);
  if (!raw) return undefined;
  let items: readonly RawArrayItem[];
  if (raw.kind === "array") {
    items = raw.items;
  } else if (raw.kind === "string" && isWrappedArrayLiteral(raw.value.trim())) {
    items = splitTopLevelArrayItems(raw.value.trim().slice(1, -1));
  } else {
    throw new VizDslParseError(`<${el.tag}> 属性 "${names[0]}" 期望长度为 ${length} 的数组表达式`);
  }
  if (items.length !== length) {
    throw new VizDslParseError(`<${el.tag}> 属性 "${names[0]}" 期望 ${length} 个元素，实际收到 ${items.length}`);
  }
  return items.map((item, idx) => {
    const text = item.kind === "expr" ? item.raw : item.value;
    try {
      return trackExpr(compileMathExpr(text));
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new VizDslParseError(`<${el.tag}> 属性 "${names[0]}[${idx}]" 表达式错误：${msg}`);
    }
  });
}

function readStringArrayAttr(el: RawElement, names: string[], length: 2 | 3): readonly string[] | undefined {
  const raw = getAttr(el, ...names);
  if (!raw) return undefined;
  if (raw.kind !== "array" || raw.items.length !== length) {
    throw new VizDslParseError(`<${el.tag}> 属性 "${names[0]}" 期望长度为 ${length} 的字符串数组`);
  }
  return raw.items.map((item) => (item.kind === "string" ? item.value : item.raw));
}

function readCommonStyle(
  el: RawElement,
  trackExpr: (expr: CompiledMathExpr) => CompiledMathExpr,
): VizCommonStyle {
  const id = readStringAttr(el, ["id"]);
  const colorRaw = getAttr(el, "color");
  let colorValue: string | number | undefined;
  if (colorRaw) {
    if (colorRaw.kind === "string") colorValue = colorRaw.value;
    else if (colorRaw.kind === "expr") colorValue = colorRaw.raw;
    else throw new VizDslParseError(`<${el.tag}> color 属性无效`);
  }
  const color = normalizeVizColorToken(colorValue);
  const opacity = readMathExprAttr(el, ["opacity"], trackExpr);
  const label = readStringAttr(el, ["label"]);
  const layer = readStringAttr(el, ["layer"]);
  const visible = readMathExprAttr(el, ["visible"], trackExpr);
  return { id, color, opacity, label, layer, visible };
}

function validateIdentifierName(name: string | undefined, tag: string, reserved: ReadonlySet<string>): string {
  if (!name || !VALID_IDENT_RE.test(name)) {
    throw new VizDslParseError(`<${tag}> 名称 "${name ?? ""}" 不是合法标识符`);
  }
  if (isForbiddenVizIdentifier(name) || reserved.has(name) || isBuiltinVizConstant(name) || isBuiltinVizFunction(name)) {
    throw new VizDslParseError(`<${tag}> 名称 "${name}" 为保留或禁止标识符`);
  }
  return name;
}

function assertLeafElement(el: RawElement): void {
  if (el.children.length > 0) {
    throw new VizDslParseError(`<${el.tag}> 不允许包含子元素`);
  }
}

function clampSampleCount(raw: number | undefined, fallback: number, max: number): number {
  const value = raw === undefined ? fallback : Math.round(raw);
  if (!Number.isFinite(value) || value < 2) {
    throw new VizDslParseError(`采样数必须为不小于 2 的有限整数，收到 ${raw}`);
  }
  return Math.min(max, value);
}

function compileScene(root: RawElement, staticNodeCount: number): VizScene {
  if (root.tag !== "Space2D" && root.tag !== "Space3D") {
    throw new VizDslParseError(`viz 根标签必须为 <Space2D> 或 <Space3D>，收到 <${root.tag}>`);
  }
  assertAllowedAttrs(root);

  const is2D = root.tag === "Space2D";
  let usesTime = false;
  const trackExpr = (expr: CompiledMathExpr): CompiledMathExpr => {
    if (expr.freeVars.has("t")) usesTime = true;
    return expr;
  };

  const title = readStringAttr(root, ["title"]);
  const grid = readBooleanAttr(root, ["grid"], true);
  const axes = readBooleanAttr(root, ["axes"], true);
  const legend = readBooleanAttr(root, ["legend"], true);
  const duration = readConstantNumberAttr(root, ["duration"], 10)!;
  if (duration <= 0) throw new VizDslParseError(`<${root.tag}> duration 必须大于 0`);
  const speed = readConstantNumberAttr(root, ["speed"], 1)!;
  if (speed <= 0 || speed > 8) throw new VizDslParseError(`<${root.tag}> speed 须在 (0, 8] 范围内`);
  const loop = readBooleanAttr(root, ["loop"], true);

  const params: VizParamDef[] = [];
  const paramNames = new Set<string>();
  const steps: VizStepMeta[] = [];
  const layersMap = new Map<string, VizLayerMeta>();

  const registerLayer = (style: VizCommonStyle) => {
    const key = (style.layer ?? style.label)?.trim();
    if (!key) return;
    if (!layersMap.has(key)) {
      layersMap.set(key, { id: key, label: key, color: style.color });
    }
  };

  const compilePrimitive = (el: RawElement): VizPrimitiveNode => {
    assertAllowedAttrs(el);
    const style = readCommonStyle(el, trackExpr);

    if (is2D) {
      switch (el.tag) {
        case "Function": {
          assertLeafElement(el);
          const y = readMathExprAttr(el, ["y", "fn", "expr"], trackExpr);
          if (!y) throw new VizDslParseError("<Function> 缺少必需属性 y");
          const domain = readTupleExprAttr(el, ["domain", "xDomain"], 2, trackExpr) as VizTuple2Expr | undefined;
          const samples = clampSampleCount(readConstantNumberAttr(el, ["samples"]), 240, VIZ_LIMITS.maxCurveSamples);
          const width = readConstantNumberAttr(el, ["width", "strokeWidth"], 2.2)!;
          const dashed = readBooleanAttr(el, ["dashed"], false);
          registerLayer(style);
          return { kind: "function2d", ...style, y, domain, samples, width, dashed } satisfies VizFunction2DNode;
        }
        case "Curve": {
          assertLeafElement(el);
          if (el.attrs.has("z")) throw new VizDslParseError("2D <Curve> 不支持 z 属性");
          const x = readMathExprAttr(el, ["x"], trackExpr);
          const y = readMathExprAttr(el, ["y"], trackExpr);
          if (!x || !y) throw new VizDslParseError("2D <Curve> 缺少必需属性 x 或 y");
          const paramVar = validateIdentifierName(readStringAttr(el, ["param", "var"], "u"), "Curve", RESERVED_VAR_NAMES);
          const domain = (readTupleExprAttr(el, ["domain", "uDomain", "tDomain"], 2, trackExpr) as VizTuple2Expr | undefined)
            ?? ([createConstantMathExpr(0), createConstantMathExpr(1)] as const);
          const samples = clampSampleCount(readConstantNumberAttr(el, ["samples"]), 200, VIZ_LIMITS.maxCurveSamples);
          const width = readConstantNumberAttr(el, ["width", "strokeWidth"], 2.2)!;
          const dashed = readBooleanAttr(el, ["dashed"], false);
          const closed = readBooleanAttr(el, ["closed"], false);
          registerLayer(style);
          return { kind: "curve2d", ...style, paramVar, x, y, domain, samples, width, dashed, closed } satisfies VizCurve2DNode;
        }
        case "Area": {
          assertLeafElement(el);
          const y = readMathExprAttr(el, ["y", "y1", "upper", "top"], trackExpr);
          if (!y) throw new VizDslParseError("<Area> 缺少必需属性 y");
          const y0 = readMathExprAttr(el, ["y0", "lower", "bottom", "baseline"], trackExpr) ?? createConstantMathExpr(0);
          const domain = readTupleExprAttr(el, ["domain", "xDomain"], 2, trackExpr) as VizTuple2Expr | undefined;
          const samples = clampSampleCount(readConstantNumberAttr(el, ["samples"]), 200, VIZ_LIMITS.maxCurveSamples);
          const stroke = readBooleanAttr(el, ["stroke", "outline"], false);
          const width = readConstantNumberAttr(el, ["width", "strokeWidth"], 1.8)!;
          registerLayer(style);
          return { kind: "area2d", ...style, y, y0, domain, samples, stroke, width } satisfies VizArea2DNode;
        }
        case "Point": {
          assertLeafElement(el);
          if (el.attrs.has("z")) throw new VizDslParseError("2D <Point> 不支持 z 属性");
          const at = readTupleExprAttr(el, ["at", "pos"], 2, trackExpr) as VizTuple2Expr | undefined;
          const x = at ? at[0] : readMathExprAttr(el, ["x"], trackExpr);
          const y = at ? at[1] : readMathExprAttr(el, ["y"], trackExpr);
          if (!x || !y) throw new VizDslParseError("2D <Point> 缺少坐标属性 x/y 或 at");
          const radius = readConstantNumberAttr(el, ["radius", "size"], 5)!;
          const hollow = readBooleanAttr(el, ["hollow"], false);
          const showLabel = readBooleanAttr(el, ["showLabel"], true);
          const offsetTuple = readTupleExprAttr(el, ["labelOffset"], 2, trackExpr);
          const labelOffset = offsetTuple
            ? ([offsetTuple[0]!.evaluate({}), offsetTuple[1]!.evaluate({})] as const)
            : undefined;
          registerLayer(style);
          return { kind: "point2d", ...style, x, y, radius, hollow, showLabel, labelOffset } satisfies VizPoint2DNode;
        }
        case "Segment": {
          assertLeafElement(el);
          if (el.attrs.has("z1") || el.attrs.has("z2")) throw new VizDslParseError("2D <Segment> 不支持 z1/z2 属性");
          let from = readTupleExprAttr(el, ["from"], 2, trackExpr) as VizTuple2Expr | undefined;
          let to = readTupleExprAttr(el, ["to"], 2, trackExpr) as VizTuple2Expr | undefined;
          if (!from) {
            const x1 = readMathExprAttr(el, ["x1"], trackExpr);
            const y1 = readMathExprAttr(el, ["y1"], trackExpr);
            if (x1 && y1) from = [x1, y1];
          }
          if (!to) {
            const x2 = readMathExprAttr(el, ["x2"], trackExpr);
            const y2 = readMathExprAttr(el, ["y2"], trackExpr);
            if (x2 && y2) to = [x2, y2];
          }
          if (!from || !to) throw new VizDslParseError("2D <Segment> 缺少端点属性 from/to 或 x1/y1/x2/y2");
          const width = readConstantNumberAttr(el, ["width", "strokeWidth"], 1.8)!;
          const dashed = readBooleanAttr(el, ["dashed"], false);
          registerLayer(style);
          return { kind: "segment2d", ...style, from, to, width, dashed } satisfies VizSegment2DNode;
        }
        case "Vector": {
          assertLeafElement(el);
          const from = (readTupleExprAttr(el, ["from", "origin"], 2, trackExpr) as VizTuple2Expr | undefined)
            ?? ([createConstantMathExpr(0), createConstantMathExpr(0)] as const);
          const to = readTupleExprAttr(el, ["to"], 2, trackExpr) as VizTuple2Expr | undefined;
          const dir = readTupleExprAttr(el, ["dir", "delta"], 2, trackExpr) as VizTuple2Expr | undefined;
          if (!to && !dir) throw new VizDslParseError("2D <Vector> 缺少目标属性 to 或 dir");
          const width = readConstantNumberAttr(el, ["width", "strokeWidth"], 2.2)!;
          const dashed = readBooleanAttr(el, ["dashed"], false);
          registerLayer(style);
          return { kind: "vector2d", ...style, from, to, dir, width, dashed } satisfies VizVector2DNode;
        }
        case "Text": {
          assertLeafElement(el);
          const at = readTupleExprAttr(el, ["at", "pos"], 2, trackExpr) as VizTuple2Expr | undefined;
          const x = at ? at[0] : readMathExprAttr(el, ["x"], trackExpr);
          const y = at ? at[1] : readMathExprAttr(el, ["y"], trackExpr);
          if (!x || !y) throw new VizDslParseError("<Text> 缺少坐标属性 x/y 或 at");
          const text = readStringAttr(el, ["text", "content", "value"], el.textContent) ?? "";
          if (!text) throw new VizDslParseError("<Text> 缺少文本内容");
          const size = readConstantNumberAttr(el, ["size"], 12)!;
          const alignRaw = readStringAttr(el, ["align"], "left")!;
          const align = alignRaw === "center" || alignRaw === "right" ? alignRaw : "left";
          const baselineRaw = readStringAttr(el, ["baseline"], "middle")!;
          const baseline = baselineRaw === "top" || baselineRaw === "bottom" ? baselineRaw : "middle";
          registerLayer(style);
          return { kind: "text2d", ...style, x, y, text, size, align, baseline } satisfies VizText2DNode;
        }
        default:
          throw new VizDslParseError(`<Space2D> 不支持子标签 <${el.tag}>`);
      }
    }

    // 3D primitives
    switch (el.tag) {
      case "Surface": {
        assertLeafElement(el);
        const x = readMathExprAttr(el, ["x"], trackExpr);
        const y = readMathExprAttr(el, ["y"], trackExpr);
        const z = readMathExprAttr(el, ["z"], trackExpr);
        if (!z) throw new VizDslParseError("<Surface> 缺少必需属性 z");
        const uDomain = readTupleExprAttr(el, ["uDomain", "u"], 2, trackExpr) as VizTuple2Expr | undefined;
        const vDomain = readTupleExprAttr(el, ["vDomain", "v"], 2, trackExpr) as VizTuple2Expr | undefined;
        const xDomain = readTupleExprAttr(el, ["xDomain"], 2, trackExpr) as VizTuple2Expr | undefined;
        const yDomain = readTupleExprAttr(el, ["yDomain"], 2, trackExpr) as VizTuple2Expr | undefined;
        const parametric = Boolean(x || y || uDomain || vDomain);
        if (parametric && (!x || !y)) {
          throw new VizDslParseError("参数曲面 <Surface> 必须同时提供 x、y、z 表达式");
        }
        const sharedRes = readConstantNumberAttr(el, ["resolution"]);
        const uSegments = clampSampleCount(
          readConstantNumberAttr(el, ["uSegments", "uSteps"], sharedRes),
          32,
          VIZ_LIMITS.maxSurfaceGrid,
        );
        const vSegments = clampSampleCount(
          readConstantNumberAttr(el, ["vSegments", "vSteps"], sharedRes),
          32,
          VIZ_LIMITS.maxSurfaceGrid,
        );
        const wireframe = readBooleanAttr(el, ["wireframe"], false);
        const doubleSided = readBooleanAttr(el, ["doubleSided"], true);
        registerLayer(style);
        return {
          kind: "surface3d",
          ...style,
          parametric,
          x,
          y,
          z,
          uDomain,
          vDomain,
          xDomain,
          yDomain,
          uSegments,
          vSegments,
          wireframe,
          doubleSided,
        } satisfies VizSurface3DNode;
      }
      case "Curve": {
        assertLeafElement(el);
        const x = readMathExprAttr(el, ["x"], trackExpr);
        const y = readMathExprAttr(el, ["y"], trackExpr);
        const z = readMathExprAttr(el, ["z"], trackExpr);
        if (!x || !y || !z) throw new VizDslParseError("3D <Curve> 缺少必需属性 x、y 或 z");
        const paramVar = validateIdentifierName(readStringAttr(el, ["param", "var"], "u"), "Curve", RESERVED_VAR_NAMES);
        const domain = (readTupleExprAttr(el, ["domain", "uDomain", "tDomain"], 2, trackExpr) as VizTuple2Expr | undefined)
          ?? ([createConstantMathExpr(0), createConstantMathExpr(1)] as const);
        const samples = clampSampleCount(readConstantNumberAttr(el, ["samples"]), 180, VIZ_LIMITS.maxCurveSamples);
        const width = readConstantNumberAttr(el, ["width", "strokeWidth"], 2)!;
        const dashed = readBooleanAttr(el, ["dashed"], false);
        const closed = readBooleanAttr(el, ["closed"], false);
        registerLayer(style);
        return { kind: "curve3d", ...style, paramVar, x, y, z, domain, samples, width, dashed, closed } satisfies VizCurve3DNode;
      }
      case "Point": {
        assertLeafElement(el);
        const at = readTupleExprAttr(el, ["at", "pos"], 3, trackExpr) as VizTuple3Expr | undefined;
        const x = at ? at[0] : readMathExprAttr(el, ["x"], trackExpr);
        const y = at ? at[1] : readMathExprAttr(el, ["y"], trackExpr);
        const z = at ? at[2] : readMathExprAttr(el, ["z"], trackExpr);
        if (!x || !y || !z) throw new VizDslParseError("3D <Point> 缺少坐标属性 x/y/z 或 at");
        const radius = readConstantNumberAttr(el, ["radius", "size"], 0.14)!;
        const showLabel = readBooleanAttr(el, ["showLabel"], true);
        registerLayer(style);
        return { kind: "point3d", ...style, x, y, z, radius, showLabel } satisfies VizPoint3DNode;
      }
      case "Segment": {
        assertLeafElement(el);
        let from = readTupleExprAttr(el, ["from"], 3, trackExpr) as VizTuple3Expr | undefined;
        let to = readTupleExprAttr(el, ["to"], 3, trackExpr) as VizTuple3Expr | undefined;
        if (!from) {
          const x1 = readMathExprAttr(el, ["x1"], trackExpr);
          const y1 = readMathExprAttr(el, ["y1"], trackExpr);
          const z1 = readMathExprAttr(el, ["z1"], trackExpr);
          if (x1 && y1 && z1) from = [x1, y1, z1];
        }
        if (!to) {
          const x2 = readMathExprAttr(el, ["x2"], trackExpr);
          const y2 = readMathExprAttr(el, ["y2"], trackExpr);
          const z2 = readMathExprAttr(el, ["z2"], trackExpr);
          if (x2 && y2 && z2) to = [x2, y2, z2];
        }
        if (!from || !to) throw new VizDslParseError("3D <Segment> 缺少端点属性 from/to 或 x1/y1/z1/x2/y2/z2");
        const width = readConstantNumberAttr(el, ["width", "strokeWidth"], 1.8)!;
        const dashed = readBooleanAttr(el, ["dashed"], false);
        registerLayer(style);
        return { kind: "segment3d", ...style, from, to, width, dashed } satisfies VizSegment3DNode;
      }
      case "Vector": {
        assertLeafElement(el);
        const from = (readTupleExprAttr(el, ["from", "origin"], 3, trackExpr) as VizTuple3Expr | undefined)
          ?? ([createConstantMathExpr(0), createConstantMathExpr(0), createConstantMathExpr(0)] as const);
        const to = readTupleExprAttr(el, ["to"], 3, trackExpr) as VizTuple3Expr | undefined;
        const dir = readTupleExprAttr(el, ["dir", "delta"], 3, trackExpr) as VizTuple3Expr | undefined;
        if (!to && !dir) throw new VizDslParseError("3D <Vector> 缺少目标属性 to 或 dir");
        const width = readConstantNumberAttr(el, ["width", "strokeWidth"], 2)!;
        const dashed = readBooleanAttr(el, ["dashed"], false);
        registerLayer(style);
        return { kind: "vector3d", ...style, from, to, dir, width, dashed } satisfies VizVector3DNode;
      }
      default:
        throw new VizDslParseError(`<Space3D> 不支持子标签 <${el.tag}>`);
    }
  };

  const compileStatements = (
    elements: readonly RawElement[],
    context: { allowParam: boolean; allowStep: boolean; repeatDepth: number },
  ): VizStatementNode[] => {
    const out: VizStatementNode[] = [];
    for (const el of elements) {
      if (el.tag === "Param") {
        if (!context.allowParam) {
          throw new VizDslParseError("<Param> 只能声明在根容器顶层");
        }
        assertAllowedAttrs(el);
        assertLeafElement(el);
        if (params.length >= VIZ_LIMITS.maxParams) {
          throw new VizDslParseError(`<Param> 参数数量超过上限 (${VIZ_LIMITS.maxParams})`);
        }
        const name = validateIdentifierName(readStringAttr(el, ["name"]), "Param", RESERVED_PARAM_NAMES);
        if (paramNames.has(name)) {
          throw new VizDslParseError(`重复声明参数 "${name}"`);
        }
        paramNames.add(name);
        const min = readConstantNumberAttr(el, ["min"]);
        const max = readConstantNumberAttr(el, ["max"]);
        if (min === undefined || max === undefined || max <= min) {
          throw new VizDslParseError(`<Param name="${name}"> 必须指定有效区间 min < max`);
        }
        const rawValue = readConstantNumberAttr(el, ["value", "default"], (min + max) / 2)!;
        const value = Math.min(max, Math.max(min, rawValue));
        const step = readConstantNumberAttr(el, ["step"], Number(((max - min) / 100).toPrecision(4)))!;
        if (step <= 0) throw new VizDslParseError(`<Param name="${name}"> step 必须大于 0`);
        const label = readStringAttr(el, ["label"], name)!;
        const unit = readStringAttr(el, ["unit"]);
        params.push({ name, label, min, max, value, step, unit });
        continue;
      }

      if (el.tag === "Let") {
        assertAllowedAttrs(el);
        assertLeafElement(el);
        const name = validateIdentifierName(readStringAttr(el, ["name"]), "Let", RESERVED_VAR_NAMES);
        const expr = readMathExprAttr(el, ["value", "expr"], trackExpr);
        if (!expr) throw new VizDslParseError(`<Let name="${name}"> 缺少必需属性 value`);
        out.push({ kind: "let", name, expr } satisfies VizLetNode);
        continue;
      }

      if (el.tag === "Step") {
        if (!context.allowStep) {
          throw new VizDslParseError("<Step> 只能声明在根容器顶层，不可嵌套");
        }
        assertAllowedAttrs(el);
        if (steps.length >= VIZ_LIMITS.maxSteps) {
          throw new VizDslParseError(`<Step> 步骤数量超过上限 (${VIZ_LIMITS.maxSteps})`);
        }
        const stepIndex = steps.length;
        const stepTitle = readStringAttr(el, ["title", "label"], `步骤 ${stepIndex + 1}`)!;
        const description = readStringAttr(el, ["description", "caption", "text"]);
        const modeRaw = readStringAttr(el, ["mode"], "cumulative")!;
        if (modeRaw !== "cumulative" && modeRaw !== "exclusive") {
          throw new VizDslParseError(`<Step> mode 仅支持 "cumulative" 或 "exclusive"`);
        }
        steps.push({ index: stepIndex, title: stepTitle, description, mode: modeRaw });
        const children = compileStatements(el.children, {
          allowParam: false,
          allowStep: false,
          repeatDepth: context.repeatDepth,
        });
        out.push({ kind: "step", stepIndex, title: stepTitle, description, mode: modeRaw, children } satisfies VizStepNode);
        continue;
      }

      if (el.tag === "Repeat") {
        assertAllowedAttrs(el);
        const nextRepeatDepth = context.repeatDepth + 1;
        if (nextRepeatDepth > VIZ_LIMITS.maxRepeatDepth) {
          throw new VizDslParseError(`<Repeat> 嵌套层级超过上限 (${VIZ_LIMITS.maxRepeatDepth})`);
        }
        const loopVar = validateIdentifierName(
          readStringAttr(el, ["var", "as", "name", "index"], "i"),
          "Repeat",
          RESERVED_VAR_NAMES,
        );
        const count = readMathExprAttr(el, ["count"], trackExpr);
        const from = readMathExprAttr(el, ["from", "start"], trackExpr);
        const to = readMathExprAttr(el, ["to", "end"], trackExpr);
        const step = readMathExprAttr(el, ["step"], trackExpr);
        if (!count && !(from && to && step)) {
          throw new VizDslParseError("<Repeat> 必须提供 count，或同时提供 from/to/step");
        }
        const children = compileStatements(el.children, {
          allowParam: false,
          allowStep: false,
          repeatDepth: nextRepeatDepth,
        });
        out.push({ kind: "repeat", loopVar, count, from, to, step, children } satisfies VizRepeatNode);
        continue;
      }

      out.push(compilePrimitive(el));
    }
    return out;
  };

  const body = compileStatements(root.children, { allowParam: true, allowStep: true, repeatDepth: 0 });
  const layers = [...layersMap.values()];

  if (is2D) {
    const xDomain = (readTupleExprAttr(root, ["xDomain", "x"], 2, trackExpr) as VizTuple2Expr | undefined)
      ?? ([createConstantMathExpr(-5), createConstantMathExpr(5)] as const);
    const yDomain = (readTupleExprAttr(root, ["yDomain", "y"], 2, trackExpr) as VizTuple2Expr | undefined)
      ?? ([createConstantMathExpr(-4), createConstantMathExpr(4)] as const);
    const labelsArr = readStringArrayAttr(root, ["labels", "axesLabels"], 2);
    const xLabel = readStringAttr(root, ["xLabel"], labelsArr?.[0] ?? "x")!;
    const yLabel = readStringAttr(root, ["yLabel"], labelsArr?.[1] ?? "y")!;
    const aspectRaw = readStringAttr(root, ["aspect"], "auto")!;
    if (aspectRaw !== "auto" && aspectRaw !== "equal") {
      throw new VizDslParseError(`<Space2D> aspect 仅支持 "auto" 或 "equal"`);
    }
    const padding = readConstantNumberAttr(root, ["padding"]);
    return {
      kind: "space2d",
      title,
      xDomain,
      yDomain,
      xLabel,
      yLabel,
      aspect: aspectRaw,
      padding,
      grid,
      axes,
      legend,
      duration,
      speed,
      loop,
      usesTime,
      params,
      steps,
      layers,
      body,
      staticNodeCount,
    } satisfies VizSpace2DScene;
  }

  const xDomain = (readTupleExprAttr(root, ["xDomain", "x"], 2, trackExpr) as VizTuple2Expr | undefined)
    ?? ([createConstantMathExpr(-5), createConstantMathExpr(5)] as const);
  const yDomain = (readTupleExprAttr(root, ["yDomain", "y"], 2, trackExpr) as VizTuple2Expr | undefined)
    ?? ([createConstantMathExpr(-5), createConstantMathExpr(5)] as const);
  const zDomain = (readTupleExprAttr(root, ["zDomain", "z"], 2, trackExpr) as VizTuple2Expr | undefined)
    ?? ([createConstantMathExpr(-4), createConstantMathExpr(4)] as const);
  const labelsArr = readStringArrayAttr(root, ["labels", "axesLabels"], 3);
  const xLabel = readStringAttr(root, ["xLabel"], labelsArr?.[0] ?? "x")!;
  const yLabel = readStringAttr(root, ["yLabel"], labelsArr?.[1] ?? "y")!;
  const zLabel = readStringAttr(root, ["zLabel"], labelsArr?.[2] ?? "z")!;
  const camera = readTupleExprAttr(root, ["camera"], 3, trackExpr) as VizTuple3Expr | undefined;
  const target = readTupleExprAttr(root, ["target"], 3, trackExpr) as VizTuple3Expr | undefined;
  const autoRotate = readBooleanAttr(root, ["autoRotate"], true);

  return {
    kind: "space3d",
    title,
    xDomain,
    yDomain,
    zDomain,
    xLabel,
    yLabel,
    zLabel,
    camera,
    target,
    autoRotate,
    grid,
    axes,
    legend,
    duration,
    speed,
    loop,
    usesTime,
    params,
    steps,
    layers,
    body,
    staticNodeCount,
  } satisfies VizSpace3DScene;
}

export function createInitialVizParams(scene: VizScene): Record<string, number> {
  const map: Record<string, number> = {};
  for (const param of scene.params) {
    map[param.name] = param.value;
  }
  return map;
}

interface ExpandOptions {
  readonly includeAllSteps?: boolean;
  readonly ignoreHiddenLayers?: boolean;
}

/**
 * 运行时展开器（供 2D 引擎与后续 V3 3D 引擎共用）：
 * 词法自顶向下求值 `<Let>`，按步显隐 `<Step>`，展开 `<Repeat>`，
 * 并硬锁展开总图元 ≤ 400 与总迭代次数 ≤ 1,200，彻底拦截组合爆炸。
 */
export function expandVizScene<T extends VizPrimitiveNode = VizPrimitiveNode>(
  scene: VizScene,
  state: VizRuntimeState,
  options: ExpandOptions = {},
): VizExpandResult<T> {
  const rootScope: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const param of scene.params) {
    const provided = Object.prototype.hasOwnProperty.call(state.params, param.name)
      ? state.params[param.name]!
      : param.value;
    rootScope[param.name] = Number.isFinite(provided) ? provided : param.value;
  }
  rootScope.t = Number.isFinite(state.time) ? state.time : 0;

  const primitives: VizExpandedPrimitive<T>[] = [];
  let totalEmittedForBudget = 0;
  let totalIterations = 0;

  const evalBlock = (
    statements: readonly VizStatementNode[],
    scope: Record<string, number>,
  ): string | undefined => {
    for (const stmt of statements) {
      if (stmt.kind === "let") {
        scope[stmt.name] = stmt.expr.evaluate(scope);
        continue;
      }

      if (stmt.kind === "step") {
        if (!options.includeAllSteps) {
          const isStepVisible = stmt.mode === "exclusive"
            ? stmt.stepIndex === state.activeStep
            : stmt.stepIndex <= state.activeStep;
          if (!isStepVisible) continue;
        }
        const stepScope: Record<string, number> = Object.assign(Object.create(null), scope);
        const err = evalBlock(stmt.children, stepScope);
        if (err) return err;
        continue;
      }

      if (stmt.kind === "repeat") {
        let iterations: number;
        let valueAt: (idx: number) => number;

        if (stmt.count) {
          const rawCount = stmt.count.evaluate(scope);
          if (!Number.isFinite(rawCount) || rawCount < 0) {
            return `<Repeat> count 求值无效 (${rawCount})`;
          }
          iterations = Math.floor(rawCount);
          if (stmt.from && stmt.to) {
            const fromVal = stmt.from.evaluate(scope);
            const toVal = stmt.to.evaluate(scope);
            if (!Number.isFinite(fromVal) || !Number.isFinite(toVal)) {
              return "<Repeat> from/to 区间求值不是有限实数";
            }
            valueAt = iterations <= 1
              ? () => fromVal
              : (idx) => fromVal + ((toVal - fromVal) * idx) / (iterations - 1);
          } else if (stmt.from && stmt.step) {
            const fromVal = stmt.from.evaluate(scope);
            const stepVal = stmt.step.evaluate(scope);
            if (!Number.isFinite(fromVal) || !Number.isFinite(stepVal)) {
              return "<Repeat> from/step 求值不是有限实数";
            }
            valueAt = (idx) => fromVal + idx * stepVal;
          } else {
            valueAt = (idx) => idx;
          }
        } else {
          const fromVal = stmt.from!.evaluate(scope);
          const toVal = stmt.to!.evaluate(scope);
          const stepVal = stmt.step!.evaluate(scope);
          if (!Number.isFinite(fromVal) || !Number.isFinite(toVal) || !Number.isFinite(stepVal) || stepVal === 0) {
            return "<Repeat> from/to/step 求值无效";
          }
          const span = (toVal - fromVal) / stepVal;
          if (span < -1e-9) {
            iterations = 0;
          } else {
            iterations = Math.floor(span + 1e-9) + 1;
          }
          valueAt = (idx) => fromVal + idx * stepVal;
        }

        if (iterations > VIZ_LIMITS.maxRepeatIterations || totalIterations + iterations > VIZ_LIMITS.maxRepeatIterations) {
          return `viz 循环展开次数超过上限 (${VIZ_LIMITS.maxRepeatIterations})`;
        }

        for (let idx = 0; idx < iterations; idx += 1) {
          totalIterations += 1;
          if (totalIterations > VIZ_LIMITS.maxRepeatIterations) {
            return `viz 循环展开次数超过上限 (${VIZ_LIMITS.maxRepeatIterations})`;
          }
          const iterScope: Record<string, number> = Object.assign(Object.create(null), scope);
          iterScope[stmt.loopVar] = valueAt(idx);
          const err = evalBlock(stmt.children, iterScope);
          if (err) return err;
        }
        continue;
      }

      // Primitive node
      totalEmittedForBudget += 1;
      if (totalEmittedForBudget > VIZ_LIMITS.maxExpandedPrimitives) {
        return `viz 展开后图元数量超过上限 (${VIZ_LIMITS.maxExpandedPrimitives})`;
      }

      const layerId = (stmt.layer ?? stmt.label)?.trim() || undefined;
      if (!options.ignoreHiddenLayers && layerId && state.hiddenLayers.has(layerId)) {
        continue;
      }

      if (stmt.visible) {
        const visVal = stmt.visible.evaluate(scope);
        if (Number.isNaN(visVal) || visVal === 0) continue;
      }

      const snapshot: Record<string, number> = Object.assign(Object.create(null), scope);
      primitives.push({ node: stmt as T, scope: snapshot, layerId });
    }
    return undefined;
  };

  const error = evalBlock(scene.body, rootScope);
  if (error) {
    return { ok: false, error };
  }
  return { ok: true, primitives };
}

/**
 * 解析并校验 `viz` JSX-like DSL（零 DOMParser、零 eval），
 * 并以默认参数执行一次全量展开预算检验，静态与展开组合爆炸均在解析期拦截。
 */
export function parseVizDsl(source: string): VizParseResult {
  if (!source.trim()) {
    return { ok: false, error: "viz 源码为空" };
  }
  if (source.length > VIZ_LIMITS.maxSourceChars) {
    return { ok: false, error: `viz 源码长度超过上限 (${VIZ_LIMITS.maxSourceChars})` };
  }
  try {
    const parser = new JsxLikeParser(source);
    const root = parser.parseDocument();
    const scene = compileScene(root, parser.nodeCount);

    // 展开预算校验（默认参数 + 全步骤可见）
    const dryRun = expandVizScene(
      scene,
      {
        time: 0,
        params: createInitialVizParams(scene),
        activeStep: Math.max(0, scene.steps.length - 1),
        hiddenLayers: new Set<string>(),
      },
      { includeAllSteps: true, ignoreHiddenLayers: true },
    );
    if (!dryRun.ok) {
      return { ok: false, error: dryRun.error };
    }
    return { ok: true, scene };
  } catch (error) {
    if (error instanceof VizDslParseError || error instanceof VizMathExprError) {
      return { ok: false, error: error.message };
    }
    return { ok: false, error: "viz 源码解析失败" };
  }
}
