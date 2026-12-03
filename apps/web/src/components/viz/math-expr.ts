import { VIZ_LIMITS, type CompiledMathExpr } from "./types";

export class VizMathExprError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VizMathExprError";
  }
}

type TokenKind =
  | "number"
  | "ident"
  | "plus"
  | "minus"
  | "star"
  | "slash"
  | "percent"
  | "pow"
  | "lt"
  | "lte"
  | "gt"
  | "gte"
  | "eq"
  | "neq"
  | "and"
  | "or"
  | "not"
  | "question"
  | "colon"
  | "lparen"
  | "rparen"
  | "comma"
  | "eof";

interface Token {
  readonly kind: TokenKind;
  readonly text: string;
  readonly value?: number;
  readonly pos: number;
}

type EvalFn = (scope: Readonly<Record<string, number>>) => number;

interface CompiledNode {
  readonly fn: EvalFn;
  readonly depth: number;
}

const FORBIDDEN_IDENTIFIERS = new Set([
  "constructor",
  "__proto__",
  "prototype",
  "window",
  "globalthis",
  "self",
  "document",
  "eval",
  "function",
  "process",
  "require",
  "import",
  "this",
  "new",
  "delete",
  "typeof",
  "void",
  "in",
  "instanceof",
  "tostring",
  "valueof",
  "hasownproperty",
  "__definegetter__",
  "__definesetter__",
  "__lookupgetter__",
  "__lookupsetter__",
]);

const BUILTIN_CONSTANTS: Readonly<Record<string, number>> = Object.freeze({
  pi: Math.PI,
  e: Math.E,
  tau: Math.PI * 2,
});

interface MathFunctionSpec {
  readonly minArgs: number;
  readonly maxArgs: number;
  readonly call: (args: readonly number[]) => number;
}

const UNARY_FUNCTIONS: Readonly<Record<string, (x: number) => number>> = Object.freeze({
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  asin: Math.asin,
  acos: Math.acos,
  atan: Math.atan,
  sinh: Math.sinh,
  cosh: Math.cosh,
  tanh: Math.tanh,
  exp: Math.exp,
  log: Math.log,
  log10: Math.log10,
  log2: Math.log2,
  sqrt: Math.sqrt,
  cbrt: Math.cbrt,
  abs: Math.abs,
  sign: Math.sign,
  floor: Math.floor,
  ceil: Math.ceil,
  round: Math.round,
});

const BUILTIN_FUNCTIONS: Readonly<Record<string, MathFunctionSpec>> = (() => {
  const map: Record<string, MathFunctionSpec> = Object.create(null) as Record<string, MathFunctionSpec>;
  for (const [name, fn] of Object.entries(UNARY_FUNCTIONS)) {
    map[name] = {
      minArgs: 1,
      maxArgs: 1,
      call: (args) => fn(args[0]!),
    };
  }
  map.atan2 = {
    minArgs: 2,
    maxArgs: 2,
    call: (args) => Math.atan2(args[0]!, args[1]!),
  };
  map.pow = {
    minArgs: 2,
    maxArgs: 2,
    call: (args) => Math.pow(args[0]!, args[1]!),
  };
  map.mod = {
    minArgs: 2,
    maxArgs: 2,
    call: (args) => {
      const a = args[0]!;
      const b = args[1]!;
      if (!Number.isFinite(a) || !Number.isFinite(b) || b === 0) return Number.NaN;
      return a - b * Math.floor(a / b);
    },
  };
  map.step = {
    minArgs: 2,
    maxArgs: 2,
    call: (args) => {
      const edge = args[0]!;
      const x = args[1]!;
      if (Number.isNaN(edge) || Number.isNaN(x)) return Number.NaN;
      return x < edge ? 0 : 1;
    },
  };
  map.clamp = {
    minArgs: 3,
    maxArgs: 3,
    call: (args) => {
      const x = args[0]!;
      const lo = args[1]!;
      const hi = args[2]!;
      if (Number.isNaN(x) || Number.isNaN(lo) || Number.isNaN(hi)) return Number.NaN;
      return Math.min(hi, Math.max(lo, x));
    },
  };
  map.lerp = {
    minArgs: 3,
    maxArgs: 3,
    call: (args) => {
      const a = args[0]!;
      const b = args[1]!;
      const t = args[2]!;
      return a + (b - a) * t;
    },
  };
  map.smoothstep = {
    minArgs: 3,
    maxArgs: 3,
    call: (args) => {
      const edge0 = args[0]!;
      const edge1 = args[1]!;
      const x = args[2]!;
      if (Number.isNaN(edge0) || Number.isNaN(edge1) || Number.isNaN(x) || edge0 === edge1) {
        return Number.NaN;
      }
      const u = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
      return u * u * (3 - 2 * u);
    },
  };
  map.gauss = {
    minArgs: 1,
    maxArgs: 3,
    call: (args) => {
      if (args.length === 1) {
        const x = args[0]!;
        return Math.exp(-(x * x));
      }
      if (args.length === 2) {
        const x = args[0]!;
        const sigma = args[1]!;
        if (!Number.isFinite(sigma) || sigma === 0) return Number.NaN;
        const z = x / sigma;
        return Math.exp(-0.5 * z * z);
      }
      const x = args[0]!;
      const mu = args[1]!;
      const sigma = args[2]!;
      if (!Number.isFinite(sigma) || sigma === 0) return Number.NaN;
      const z = (x - mu) / sigma;
      return Math.exp(-0.5 * z * z);
    },
  };
  map.min = {
    minArgs: 2,
    maxArgs: 16,
    call: (args) => Math.min(...args),
  };
  map.max = {
    minArgs: 2,
    maxArgs: 16,
    call: (args) => Math.max(...args),
  };
  return map;
})();

const HAS_OWN = Object.prototype.hasOwnProperty;

export function isForbiddenVizIdentifier(name: string): boolean {
  return FORBIDDEN_IDENTIFIERS.has(name.toLowerCase());
}

export function isBuiltinVizConstant(name: string): boolean {
  return HAS_OWN.call(BUILTIN_CONSTANTS, name);
}

export function isBuiltinVizFunction(name: string): boolean {
  return HAS_OWN.call(BUILTIN_FUNCTIONS, name);
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || isDigit(code);
}

function isTruthy(value: number): boolean {
  return !Number.isNaN(value) && value !== 0;
}

function tokenizeMathExpr(source: string): Token[] {
  if (source.length > VIZ_LIMITS.maxExprChars) {
    throw new VizMathExprError(`数学表达式长度超过上限 (${VIZ_LIMITS.maxExprChars})`);
  }
  const tokens: Token[] = [];
  let i = 0;
  const len = source.length;

  const pushToken = (token: Token) => {
    if (tokens.length >= VIZ_LIMITS.maxExprTokens) {
      throw new VizMathExprError(`数学表达式词元数量超过上限 (${VIZ_LIMITS.maxExprTokens})`);
    }
    tokens.push(token);
  };

  while (i < len) {
    const ch = source[i]!;
    const code = source.charCodeAt(i);
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i += 1;
      continue;
    }

    const start = i;

    // Number literal: digits, .digits, or scientific notation
    if (isDigit(code) || (ch === "." && i + 1 < len && isDigit(source.charCodeAt(i + 1)))) {
      let seenDot = false;
      while (i < len) {
        const c = source[i]!;
        if (isDigit(source.charCodeAt(i))) {
          i += 1;
        } else if (c === "." && !seenDot) {
          seenDot = true;
          i += 1;
        } else {
          break;
        }
      }
      if (i < len && (source[i] === "e" || source[i] === "E")) {
        const expStart = i;
        i += 1;
        if (i < len && (source[i] === "+" || source[i] === "-")) i += 1;
        let expDigits = 0;
        while (i < len && isDigit(source.charCodeAt(i))) {
          i += 1;
          expDigits += 1;
        }
        if (expDigits === 0) {
          throw new VizMathExprError(`无效科学计数法数字 (位置 ${expStart})`);
        }
      }
      const text = source.slice(start, i);
      const value = Number(text);
      if (!Number.isFinite(value)) {
        throw new VizMathExprError(`无效数值字面量 "${text}"`);
      }
      pushToken({ kind: "number", text, value, pos: start });
      continue;
    }

    // Identifier
    if (isIdentStart(code)) {
      i += 1;
      while (i < len && isIdentPart(source.charCodeAt(i))) i += 1;
      const text = source.slice(start, i);
      if (isForbiddenVizIdentifier(text)) {
        throw new VizMathExprError(`禁止使用的标识符 "${text}"`);
      }
      pushToken({ kind: "ident", text, pos: start });
      continue;
    }

    // Two-character operators
    const two = source.slice(i, i + 2);
    if (two === "**") {
      pushToken({ kind: "pow", text: two, pos: start });
      i += 2;
      continue;
    }
    if (two === "<=") {
      pushToken({ kind: "lte", text: two, pos: start });
      i += 2;
      continue;
    }
    if (two === ">=") {
      pushToken({ kind: "gte", text: two, pos: start });
      i += 2;
      continue;
    }
    if (two === "==") {
      pushToken({ kind: "eq", text: two, pos: start });
      i += 2;
      continue;
    }
    if (two === "!=") {
      pushToken({ kind: "neq", text: two, pos: start });
      i += 2;
      continue;
    }
    if (two === "&&") {
      pushToken({ kind: "and", text: two, pos: start });
      i += 2;
      continue;
    }
    if (two === "||") {
      pushToken({ kind: "or", text: two, pos: start });
      i += 2;
      continue;
    }

    // Single-character operators
    switch (ch) {
      case "+": pushToken({ kind: "plus", text: ch, pos: start }); i += 1; break;
      case "-": pushToken({ kind: "minus", text: ch, pos: start }); i += 1; break;
      case "*": pushToken({ kind: "star", text: ch, pos: start }); i += 1; break;
      case "/": pushToken({ kind: "slash", text: ch, pos: start }); i += 1; break;
      case "%": pushToken({ kind: "percent", text: ch, pos: start }); i += 1; break;
      case "^": pushToken({ kind: "pow", text: ch, pos: start }); i += 1; break;
      case "<": pushToken({ kind: "lt", text: ch, pos: start }); i += 1; break;
      case ">": pushToken({ kind: "gt", text: ch, pos: start }); i += 1; break;
      case "!": pushToken({ kind: "not", text: ch, pos: start }); i += 1; break;
      case "?": pushToken({ kind: "question", text: ch, pos: start }); i += 1; break;
      case ":": pushToken({ kind: "colon", text: ch, pos: start }); i += 1; break;
      case "(": pushToken({ kind: "lparen", text: ch, pos: start }); i += 1; break;
      case ")": pushToken({ kind: "rparen", text: ch, pos: start }); i += 1; break;
      case ",": pushToken({ kind: "comma", text: ch, pos: start }); i += 1; break;
      default:
        throw new VizMathExprError(`数学表达式包含不支持的字符 "${ch}" (位置 ${start})`);
    }
  }

  tokens.push({ kind: "eof", text: "", pos: len });
  return tokens;
}

class MathExprParser {
  private readonly tokens: readonly Token[];
  private cursor = 0;
  private recursionDepth = 0;
  readonly freeVars = new Set<string>();

  constructor(tokens: readonly Token[]) {
    this.tokens = tokens;
  }

  private peek(): Token {
    return this.tokens[this.cursor] ?? this.tokens[this.tokens.length - 1]!;
  }

  private consume(): Token {
    const token = this.peek();
    if (this.cursor < this.tokens.length - 1) this.cursor += 1;
    return token;
  }

  private expect(kind: TokenKind, message: string): Token {
    const token = this.peek();
    if (token.kind !== kind) {
      throw new VizMathExprError(message);
    }
    return this.consume();
  }

  private checkDepth(depth: number): number {
    if (depth > VIZ_LIMITS.maxExprDepth) {
      throw new VizMathExprError(`数学表达式嵌套深度超过上限 (${VIZ_LIMITS.maxExprDepth})`);
    }
    return depth;
  }

  private withRecursionGuard<T>(fn: () => T): T {
    this.recursionDepth += 1;
    if (this.recursionDepth > VIZ_LIMITS.maxExprDepth) {
      throw new VizMathExprError(`数学表达式嵌套深度超过上限 (${VIZ_LIMITS.maxExprDepth})`);
    }
    try {
      return fn();
    } finally {
      this.recursionDepth -= 1;
    }
  }

  parse(): CompiledNode {
    const node = this.parseTernary();
    if (this.peek().kind !== "eof") {
      throw new VizMathExprError(`数学表达式存在多余词元 "${this.peek().text}" (位置 ${this.peek().pos})`);
    }
    this.checkDepth(node.depth);
    return node;
  }

  private parseTernary(): CompiledNode {
    const condition = this.parseOr();
    if (this.peek().kind !== "question") return condition;
    this.consume();
    return this.withRecursionGuard(() => {
      const whenTrue = this.parseTernary();
      this.expect("colon", "三元表达式缺少冒号 ':'");
      const whenFalse = this.parseTernary();
      const depth = this.checkDepth(1 + Math.max(condition.depth, whenTrue.depth, whenFalse.depth));
      const condFn = condition.fn;
      const trueFn = whenTrue.fn;
      const falseFn = whenFalse.fn;
      return {
        depth,
        fn: (scope) => (isTruthy(condFn(scope)) ? trueFn(scope) : falseFn(scope)),
      };
    });
  }

  private parseOr(): CompiledNode {
    let left = this.parseAnd();
    while (this.peek().kind === "or") {
      this.consume();
      const right = this.parseAnd();
      const lFn = left.fn;
      const rFn = right.fn;
      const depth = this.checkDepth(1 + Math.max(left.depth, right.depth));
      left = {
        depth,
        fn: (scope) => (isTruthy(lFn(scope)) || isTruthy(rFn(scope)) ? 1 : 0),
      };
    }
    return left;
  }

  private parseAnd(): CompiledNode {
    let left = this.parseEquality();
    while (this.peek().kind === "and") {
      this.consume();
      const right = this.parseEquality();
      const lFn = left.fn;
      const rFn = right.fn;
      const depth = this.checkDepth(1 + Math.max(left.depth, right.depth));
      left = {
        depth,
        fn: (scope) => (isTruthy(lFn(scope)) && isTruthy(rFn(scope)) ? 1 : 0),
      };
    }
    return left;
  }

  private parseEquality(): CompiledNode {
    let left = this.parseComparison();
    while (this.peek().kind === "eq" || this.peek().kind === "neq") {
      const op = this.consume().kind;
      const right = this.parseComparison();
      const lFn = left.fn;
      const rFn = right.fn;
      const depth = this.checkDepth(1 + Math.max(left.depth, right.depth));
      left = {
        depth,
        fn: op === "eq"
          ? (scope) => (lFn(scope) === rFn(scope) ? 1 : 0)
          : (scope) => (lFn(scope) !== rFn(scope) ? 1 : 0),
      };
    }
    return left;
  }

  private parseComparison(): CompiledNode {
    let left = this.parseAdditive();
    while (
      this.peek().kind === "lt"
      || this.peek().kind === "lte"
      || this.peek().kind === "gt"
      || this.peek().kind === "gte"
    ) {
      const op = this.consume().kind;
      const right = this.parseAdditive();
      const lFn = left.fn;
      const rFn = right.fn;
      const depth = this.checkDepth(1 + Math.max(left.depth, right.depth));
      let fn: EvalFn;
      if (op === "lt") fn = (scope) => (lFn(scope) < rFn(scope) ? 1 : 0);
      else if (op === "lte") fn = (scope) => (lFn(scope) <= rFn(scope) ? 1 : 0);
      else if (op === "gt") fn = (scope) => (lFn(scope) > rFn(scope) ? 1 : 0);
      else fn = (scope) => (lFn(scope) >= rFn(scope) ? 1 : 0);
      left = { depth, fn };
    }
    return left;
  }

  private parseAdditive(): CompiledNode {
    let left = this.parseMultiplicative();
    while (this.peek().kind === "plus" || this.peek().kind === "minus") {
      const op = this.consume().kind;
      const right = this.parseMultiplicative();
      const lFn = left.fn;
      const rFn = right.fn;
      const depth = this.checkDepth(1 + Math.max(left.depth, right.depth));
      left = {
        depth,
        fn: op === "plus"
          ? (scope) => lFn(scope) + rFn(scope)
          : (scope) => lFn(scope) - rFn(scope),
      };
    }
    return left;
  }

  private parseMultiplicative(): CompiledNode {
    let left = this.parseUnary();
    while (this.peek().kind === "star" || this.peek().kind === "slash" || this.peek().kind === "percent") {
      const op = this.consume().kind;
      const right = this.parseUnary();
      const lFn = left.fn;
      const rFn = right.fn;
      const depth = this.checkDepth(1 + Math.max(left.depth, right.depth));
      let fn: EvalFn;
      if (op === "star") fn = (scope) => lFn(scope) * rFn(scope);
      else if (op === "slash") fn = (scope) => lFn(scope) / rFn(scope);
      else fn = (scope) => lFn(scope) % rFn(scope);
      left = { depth, fn };
    }
    return left;
  }

  /**
   * 一元前缀运算符优先级低于幂运算 `^`/`**`，因此 `-x^2` 解析为 `-(x^2)`，
   * 而 `2^-3` 经由 `parsePower -> parseUnary` 解析为 `2^(-3)`。
   */
  private parseUnary(): CompiledNode {
    const kind = this.peek().kind;
    if (kind === "plus" || kind === "minus" || kind === "not") {
      this.consume();
      return this.withRecursionGuard(() => {
        const operand = this.parseUnary();
        const opFn = operand.fn;
        const depth = this.checkDepth(operand.depth + 1);
        if (kind === "plus") return { depth, fn: (scope) => +opFn(scope) };
        if (kind === "minus") return { depth, fn: (scope) => -opFn(scope) };
        return { depth, fn: (scope) => (isTruthy(opFn(scope)) ? 0 : 1) };
      });
    }
    return this.parsePower();
  }

  /** 右结合幂运算：`2^3^2 === 2^(3^2) === 512`。 */
  private parsePower(): CompiledNode {
    const base = this.parsePrimary();
    if (this.peek().kind !== "pow") return base;
    this.consume();
    return this.withRecursionGuard(() => {
      const exponent = this.parseUnary();
      const bFn = base.fn;
      const eFn = exponent.fn;
      const depth = this.checkDepth(1 + Math.max(base.depth, exponent.depth));
      return {
        depth,
        fn: (scope) => Math.pow(bFn(scope), eFn(scope)),
      };
    });
  }

  private parsePrimary(): CompiledNode {
    const token = this.peek();

    if (token.kind === "number") {
      this.consume();
      const value = token.value!;
      return { depth: 1, fn: () => value };
    }

    if (token.kind === "lparen") {
      this.consume();
      return this.withRecursionGuard(() => {
        const inner = this.parseTernary();
        this.expect("rparen", "缺少闭合右括号 ')'");
        return {
          depth: this.checkDepth(inner.depth + 1),
          fn: inner.fn,
        };
      });
    }

    if (token.kind === "ident") {
      this.consume();
      const name = token.text;

      // Function call
      if (this.peek().kind === "lparen") {
        const spec = HAS_OWN.call(BUILTIN_FUNCTIONS, name) ? BUILTIN_FUNCTIONS[name] : undefined;
        if (!spec) {
          throw new VizMathExprError(`不支持的数学函数 "${name}"`);
        }
        this.consume(); // '('
        return this.withRecursionGuard(() => {
          const args: CompiledNode[] = [];
          if (this.peek().kind !== "rparen") {
            args.push(this.parseTernary());
            while (this.peek().kind === "comma") {
              this.consume();
              args.push(this.parseTernary());
            }
          }
          this.expect("rparen", `函数 "${name}" 缺少闭合右括号 ')'`);
          if (args.length < spec.minArgs || args.length > spec.maxArgs) {
            throw new VizMathExprError(
              `函数 "${name}" 参数个数无效：收到 ${args.length}，允许 ${spec.minArgs}–${spec.maxArgs}`,
            );
          }
          let maxArgDepth = 0;
          for (const arg of args) {
            if (arg.depth > maxArgDepth) maxArgDepth = arg.depth;
          }
          const depth = this.checkDepth(maxArgDepth + 1);
          const argFns = args.map((arg) => arg.fn);
          if (argFns.length === 1) {
            const f0 = argFns[0]!;
            const call = spec.call;
            const buf = [0];
            return {
              depth,
              fn: (scope) => {
                buf[0] = f0(scope);
                return call(buf);
              },
            };
          }
          if (argFns.length === 2) {
            const f0 = argFns[0]!;
            const f1 = argFns[1]!;
            const call = spec.call;
            const buf = [0, 0];
            return {
              depth,
              fn: (scope) => {
                buf[0] = f0(scope);
                buf[1] = f1(scope);
                return call(buf);
              },
            };
          }
          const call = spec.call;
          return {
            depth,
            fn: (scope) => call(argFns.map((f) => f(scope))),
          };
        });
      }

      // Built-in constant
      if (HAS_OWN.call(BUILTIN_CONSTANTS, name)) {
        const constantValue = BUILTIN_CONSTANTS[name]!;
        return { depth: 1, fn: () => constantValue };
      }

      // Scope variable
      this.freeVars.add(name);
      return {
        depth: 1,
        fn: (scope) => (HAS_OWN.call(scope, name) ? scope[name]! : Number.NaN),
      };
    }

    throw new VizMathExprError(
      token.kind === "eof"
        ? "数学表达式意外结束"
        : `数学表达式在 "${token.text}" 处语法错误 (位置 ${token.pos})`,
    );
  }
}

/**
 * 编译安全数学表达式（零 eval / 零 new Function）。
 * 返回不可变求值闭包、自由变量集合与表达式深度。
 */
export function compileMathExpr(source: string): CompiledMathExpr {
  const trimmed = source.trim();
  if (!trimmed) {
    throw new VizMathExprError("数学表达式不能为空");
  }
  const tokens = tokenizeMathExpr(trimmed);
  const parser = new MathExprParser(tokens);
  const compiled = parser.parse();
  return {
    source: trimmed,
    freeVars: parser.freeVars,
    depth: compiled.depth,
    evaluate: compiled.fn,
  };
}

export function createConstantMathExpr(value: number): CompiledMathExpr {
  const numeric = Number.isFinite(value) ? value : Number.NaN;
  return {
    source: String(numeric),
    freeVars: new Set<string>(),
    depth: 1,
    evaluate: () => numeric,
  };
}

export function evaluateConstantMathExpr(source: string): number {
  const compiled = compileMathExpr(source);
  if (compiled.freeVars.size > 0) {
    throw new VizMathExprError(`期望常量表达式，但包含变量: ${[...compiled.freeVars].join(", ")}`);
  }
  const result = compiled.evaluate({});
  if (!Number.isFinite(result)) {
    throw new VizMathExprError(`常量表达式 "${source}" 求值不是有限实数`);
  }
  return result;
}
