import { describe, expect, it } from "vitest";
import { compileMathExpr, evaluateConstantMathExpr, VizMathExprError } from "./math-expr";

describe("viz 安全数学编译求值器 (math-expr)", () => {
  it("满足幂运算右结合与优先级高于一元负号：-x^2 === -(x^2)、2^3^2 === 512、** 同义", () => {
    const negSquare = compileMathExpr("-x^2");
    expect(negSquare.evaluate({ x: 3 })).toBe(-9);
    expect(negSquare.evaluate({ x: -3 })).toBe(-9);

    const parenSquare = compileMathExpr("(-x)^2");
    expect(parenSquare.evaluate({ x: 3 })).toBe(9);

    // 关键红队用例：exp(-x^2) 绝不能算成 exp(x^2) 溢出 Infinity
    const gaussian = compileMathExpr("exp(-x^2)");
    expect(gaussian.evaluate({ x: 2 })).toBeCloseTo(Math.exp(-4), 10);
    expect(gaussian.evaluate({ x: 10 })).toBeCloseTo(Math.exp(-100), 12);

    const rightAssoc = compileMathExpr("2^3^2");
    expect(rightAssoc.evaluate({})).toBe(512);

    const doubleStar = compileMathExpr("2**3**2");
    expect(doubleStar.evaluate({})).toBe(512);

    const negExp = compileMathExpr("2^-3");
    expect(negExp.evaluate({})).toBeCloseTo(0.125, 10);

    const negBaseNegExp = compileMathExpr("-2**-3");
    expect(negBaseNegExp.evaluate({})).toBeCloseTo(-0.125, 10);
  });

  it("支持比较、逻辑 &&/||/! 与三元运算符 ? :，并正确短路", () => {
    const piecewise = compileMathExpr("x < 0 ? -1 : x >= 1 ? 1 : x");
    expect(piecewise.evaluate({ x: -0.5 })).toBe(-1);
    expect(piecewise.evaluate({ x: 0.4 })).toBeCloseTo(0.4, 10);
    expect(piecewise.evaluate({ x: 1 })).toBe(1);

    const logic = compileMathExpr("(x > 0 && x < 2) || x == 5 ? 10 : !flag ? 3 : 0");
    expect(logic.evaluate({ x: 1, flag: 1 })).toBe(10);
    expect(logic.evaluate({ x: 5, flag: 1 })).toBe(10);
    expect(logic.evaluate({ x: -1, flag: 0 })).toBe(3);
    expect(logic.evaluate({ x: -1, flag: 1 })).toBe(0);

    const neq = compileMathExpr("a != b ? 1 : 0");
    expect(neq.evaluate({ a: 2, b: 3 })).toBe(1);
    expect(neq.evaluate({ a: 2, b: 2 })).toBe(0);
  });

  it("覆盖全部白名单常量与函数，并准确收集自由变量集合（用于检测 t）", () => {
    const conv = compileMathExpr("shift - 1.5 + mod(t * 0.75, 5.5)");
    expect([...conv.freeVars].sort()).toEqual(["shift", "t"]);
    expect(conv.evaluate({ shift: 0, t: 0 })).toBeCloseTo(-1.5, 10);
    expect(conv.evaluate({ shift: 0.5, t: 4 })).toBeCloseTo(2.0, 10);

    expect(compileMathExpr("pi + tau + e").freeVars.size).toBe(0);
    expect(compileMathExpr("pi + tau + e").evaluate({})).toBeCloseTo(Math.PI * 3 + Math.E, 10);

    expect(compileMathExpr("sin(pi/2) + cos(0) + tan(0)").evaluate({})).toBeCloseTo(2, 10);
    expect(compileMathExpr("asin(0) + acos(1) + atan(0) + atan2(1, 1)").evaluate({})).toBeCloseTo(Math.PI / 4, 10);
    expect(compileMathExpr("sinh(0) + cosh(0) + tanh(0)").evaluate({})).toBeCloseTo(1, 10);
    expect(compileMathExpr("log(e) + log10(100) + log2(8)").evaluate({})).toBeCloseTo(6, 10);
    expect(compileMathExpr("sqrt(9) + cbrt(27) + abs(-4) + sign(-9)").evaluate({})).toBeCloseTo(9, 10);
    expect(compileMathExpr("floor(2.9) + ceil(2.1) + round(2.5)").evaluate({})).toBeCloseTo(8, 10);
    expect(compileMathExpr("min(3, 1, 2) + max(3, 1, 2) + pow(2, 4)").evaluate({})).toBeCloseTo(20, 10);
    expect(compileMathExpr("clamp(12, 0, 5) + lerp(10, 20, 0.25)").evaluate({})).toBeCloseTo(17.5, 10);
    expect(compileMathExpr("step(1, 0.5) + step(1, 1.5)").evaluate({})).toBe(1);
    expect(compileMathExpr("smoothstep(0, 1, 0.5)").evaluate({})).toBeCloseTo(0.5, 10);
    expect(compileMathExpr("gauss(0) + gauss(1, 1) + gauss(2, 2, 1)").evaluate({})).toBeCloseTo(
      1 + Math.exp(-0.5) + 1,
      10,
    );
    expect(compileMathExpr("mod(-1, 5)").evaluate({})).toBeCloseTo(4, 10);
  });

  it.each([
    ["constructor", "constructor"],
    ["__proto__", "__proto__ + 1"],
    ["prototype", "prototype"],
    ["window", "window"],
    ["globalThis", "globalThis"],
    ["eval", "eval(1)"],
    ["Function", "Function(1)"],
    ["属性访问注入", "x.constructor"],
    ["未白名单函数", "alert(1)"],
    ["分号语句注入", "1; 2"],
  ])("拒绝注入与非法标识符/函数：%s", (_label, source) => {
    expect(() => compileMathExpr(source)).toThrow(VizMathExprError);
  });

  it("拒绝嵌套深度超过 32 的表达式并安全处理 NaN 与缺失变量", () => {
    const tooDeepParens = "(".repeat(33) + "1" + ")".repeat(33);
    expect(() => compileMathExpr(tooDeepParens)).toThrow(/深度/);

    const tooDeepCalls = "sin(".repeat(33) + "x" + ")".repeat(33);
    expect(() => compileMathExpr(tooDeepCalls)).toThrow(/深度/);

    const expr = compileMathExpr("sqrt(x - 2)");
    expect(Number.isNaN(expr.evaluate({ x: 1 }))).toBe(true);
    expect(expr.evaluate({ x: 6 })).toBe(2);

    // 缺失变量返回 NaN，不读取 Object.prototype
    const missing = compileMathExpr("unknownVar + 1");
    expect(Number.isNaN(missing.evaluate({}))).toBe(true);

    expect(evaluateConstantMathExpr("2 * pi")).toBeCloseTo(Math.PI * 2, 10);
    expect(() => evaluateConstantMathExpr("x + 1")).toThrow(VizMathExprError);
  });
});
