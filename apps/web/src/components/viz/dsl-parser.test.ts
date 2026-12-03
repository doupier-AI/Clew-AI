import { describe, expect, it } from "vitest";
import { createInitialVizParams, expandVizScene, parseVizDsl } from "./dsl-parser";
import type { VizPoint2DNode, VizSegment2DNode, VizSpace2DScene, VizSpace3DScene } from "./types";

const CONVOLUTION_2D_DSL = `
<Space2D title="卷积的几何过程" xDomain={[-4, 6]} yDomain={[-3.5, 4.5]} labels={["τ/t", "value"]} grid>
  <Param name="shift" label="额外平移 shift" min={-2.5} max={2.5} value={0} />
  <Let name="ts" value="shift - 1.5 + mod(t * 0.75, 5.5)" />
  <Function y="2.7 + exp(-x^2)" color="1" label="f(τ)" />
  <Function y="2.7 + exp(-(x - ts)^2)" color="3" label="g(t-τ): 已翻转并平移" />
  <Area y="exp(-x^2) * exp(-(x - ts)^2)" y0={0} color="2" opacity={0.28} label="乘积 f(τ)g(t-τ)" />
  <Repeat count={100} var="i">
    <Let name="xi" value="-4 + i * 0.1" />
    <Segment from={[xi, 0]} to={[xi, exp(-xi^2) * exp(-(xi - ts)^2)]} color="2" opacity={0.45} layer="乘积 f(τ)g(t-τ)" />
  </Repeat>
  <Function y="-2.7 + sqrt(pi / 2) * exp(-(x^2) / 2)" color="4" label="卷积结果 (f*g)(t)" />
  <Point x={ts} y="-2.7 + sqrt(pi / 2) * exp(-(ts^2) / 2)" color="4" label="当前 t 处的卷积值" />
  <Segment from={[ts, -2.7]} to={[ts, -2.7 + sqrt(pi / 2) * exp(-(ts^2) / 2)]} color="4" dashed layer="当前 t 处的卷积值" />
</Space2D>
`;

const BLACK_HOLE_3D_DSL = `
<Space3D title="史瓦西黑洞 Flamm 抛物面" xDomain={[-6, 6]} yDomain={[-6, 6]} zDomain={[0, 6]} grid>
  <Param name="rs" label="史瓦西半径 rs" min={1} max={3} value={2} />
  <Surface x="u*cos(v)" y="u*sin(v)" z="2*sqrt(2*(u-rs))" uDomain={[rs, 6]} vDomain={[0, 2*pi]} color="1" opacity={0.75} label="时空嵌入曲面" />
  <Step title="1. 事件视界" description="r = rs 处光锥完全向内倾斜">
    <Curve x="rs*cos(u)" y="rs*sin(u)" z={0} domain={[0, 2*pi]} color="danger" label="事件视界" />
  </Step>
  <Step title="2. 光子球" description="r = 1.5 rs 处存在不稳定光子圆轨道">
    <Curve x="1.5*rs*cos(u)" y="1.5*rs*sin(u)" z="2*sqrt(2*(1.5*rs-rs))" domain={[0, 2*pi]} color="warning" label="光子球" />
  </Step>
  <Step title="3. ISCO 与吸积盘" description="r = 3 rs 为最内稳定圆轨道">
    <Curve x="3*rs*cos(u)" y="3*rs*sin(u)" z="2*sqrt(2*(3*rs-rs))" domain={[0, 2*pi]} color="accent" label="ISCO 轨道" />
  </Step>
</Space3D>
`;

describe("viz JSX-like DSL 解析器与展开预算守卫 (dsl-parser)", () => {
  it("零报错一次解析 Explore 卷积 2D 样例并正确展开 <Let> 循环作用域与图层去重", () => {
    const parsed = parseVizDsl(CONVOLUTION_2D_DSL);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const scene = parsed.scene as VizSpace2DScene;
    expect(scene.kind).toBe("space2d");
    expect(scene.title).toBe("卷积的几何过程");
    expect(scene.xLabel).toBe("τ/t");
    expect(scene.yLabel).toBe("value");
    expect(scene.grid).toBe(true);
    expect(scene.usesTime).toBe(true);
    expect(scene.params).toHaveLength(1);
    expect(scene.params[0]).toMatchObject({ name: "shift", min: -2.5, max: 2.5, value: 0 });
    // 100 条 Segment 复用 "乘积 f(τ)g(t-τ)" 图层，去重后应为 5 个图层
    expect(scene.layers.map((l) => l.label)).toEqual([
      "f(τ)",
      "g(t-τ): 已翻转并平移",
      "乘积 f(τ)g(t-τ)",
      "卷积结果 (f*g)(t)",
      "当前 t 处的卷积值",
    ]);

    const expanded = expandVizScene(scene, {
      time: 2,
      params: createInitialVizParams(scene),
      activeStep: 0,
      hiddenLayers: new Set(),
    });
    expect(expanded.ok).toBe(true);
    if (!expanded.ok) return;
    // 3 Function + 1 Area + 100 Segment + 1 Point + 1 Segment = 106
    expect(expanded.primitives).toHaveLength(106);

    const firstLoopSeg = expanded.primitives.find(
      (item) => item.node.kind === "segment2d" && item.layerId === "乘积 f(τ)g(t-τ)",
    );
    expect(firstLoopSeg).toBeDefined();
    expect(firstLoopSeg!.scope.i).toBe(0);
    expect(firstLoopSeg!.scope.xi).toBeCloseTo(-4, 10);
    expect(firstLoopSeg!.scope.ts).toBeCloseTo(0, 10); // -1.5 + mod(1.5, 5.5) = 0

    // 循环内 <Let name="xi"> 严禁泄漏到循环外图元作用域
    const pointAfterLoop = expanded.primitives.find((item) => item.node.kind === "point2d");
    expect(pointAfterLoop).toBeDefined();
    expect("xi" in pointAfterLoop!.scope).toBe(false);
    expect((pointAfterLoop!.node as VizPoint2DNode).x.evaluate(pointAfterLoop!.scope)).toBeCloseTo(0, 10);
  });

  it("零报错解析黑洞 3D 样例，支持动态区间 {[rs, 6]} 与 3 个 <Step> 分步显现", () => {
    const parsed = parseVizDsl(BLACK_HOLE_3D_DSL);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const scene = parsed.scene as VizSpace3DScene;
    expect(scene.kind).toBe("space3d");
    expect(scene.usesTime).toBe(false);
    expect(scene.params[0]).toMatchObject({ name: "rs", min: 1, max: 3, value: 2 });
    expect(scene.steps).toHaveLength(3);
    expect(scene.layers.map((l) => l.label)).toEqual([
      "时空嵌入曲面",
      "事件视界",
      "光子球",
      "ISCO 轨道",
    ]);

    // Step 0（cumulative）仅显示嵌入曲面 + 事件视界
    const step0 = expandVizScene(scene, {
      time: 0,
      params: { rs: 2.5 },
      activeStep: 0,
      hiddenLayers: new Set(),
    });
    expect(step0.ok).toBe(true);
    if (!step0.ok) return;
    expect(step0.primitives).toHaveLength(2);
    const surface = step0.primitives[0]!;
    expect(surface.node.kind).toBe("surface3d");
    if (surface.node.kind === "surface3d") {
      expect(surface.node.uDomain?.[0].evaluate(surface.scope)).toBeCloseTo(2.5, 10);
      expect(surface.node.uDomain?.[1].evaluate(surface.scope)).toBeCloseTo(6, 10);
    }

    // Step 2 显示全部 4 个图元
    const step2 = expandVizScene(scene, {
      time: 0,
      params: { rs: 2 },
      activeStep: 2,
      hiddenLayers: new Set(),
    });
    expect(step2.ok).toBe(true);
    if (step2.ok) expect(step2.primitives).toHaveLength(4);
  });

  it("支持引号内 < > <= >=、花括号表达式/数字/数组与无值布尔属性", () => {
    const dsl = `
      <Space2D xDomain={[-3, 3]} yDomain={[-2, 2]} aspect="equal" grid>
        <Function y="x < 0 ? -1 : x >= 1 ? 1 : x" dashed color="unknown-color" />
        <Function y={x > 0 && x <= 2 ? cos(t + x) : 0} color={2} />
        <Text x={1} y={1}>分段函数 &lt;演示&gt;</Text>
      </Space2D>
    `;
    const parsed = parseVizDsl(dsl);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.scene.kind).toBe("space2d");
    if (parsed.scene.kind !== "space2d") return;
    expect(parsed.scene.aspect).toBe("equal");
    expect(parsed.scene.usesTime).toBe(true);
    const firstFn = parsed.scene.body[0];
    expect(firstFn?.kind).toBe("function2d");
    if (firstFn?.kind === "function2d") {
      // 未知色值回退 "1"
      expect(firstFn.color).toBe("1");
      expect(firstFn.dashed).toBe(true);
      expect(firstFn.y.evaluate({ x: -2 })).toBe(-1);
      expect(firstFn.y.evaluate({ x: 1.5 })).toBe(1);
    }
    const textNode = parsed.scene.body[2];
    expect(textNode?.kind).toBe("text2d");
    if (textNode?.kind === "text2d") {
      expect(textNode.text).toBe("分段函数 <演示>");
    }
  });

  it("硬拦截 3 层 <Repeat count={200}> 组合爆炸（静态仅 5 节点）以及空循环爆炸", () => {
    const nestedBomb = `
      <Space2D>
        <Repeat count={200} var="i">
          <Repeat count={200} var="j">
            <Repeat count={200} var="k">
              <Point x={i} y={j} />
            </Repeat>
          </Repeat>
        </Repeat>
      </Space2D>
    `;
    const res1 = parseVizDsl(nestedBomb);
    expect(res1.ok).toBe(false);
    if (!res1.ok) expect(res1.error).toMatch(/上限/);

    const emptyBomb = `
      <Space2D>
        <Repeat count={200} var="i">
          <Repeat count={200} var="j">
            <Repeat count={200} var="k" />
          </Repeat>
        </Repeat>
      </Space2D>
    `;
    const res2 = parseVizDsl(emptyBomb);
    expect(res2.ok).toBe(false);
    if (!res2.ok) expect(res2.error).toMatch(/上限/);
  });

  it("在 <Repeat> 中按词法顺序隔离求值多个 <Let>，并正确处理动态 count 超限", () => {
    const dsl = `
      <Space2D>
        <Param name="n" min={1} max={500} value={3} />
        <Let name="base" value="10" />
        <Repeat count={n} var="k" from={0} to={2}>
          <Let name="a" value="base + k" />
          <Let name="b" value="a * 2" />
          <Segment from={[k, a]} to={[k, b]} />
        </Repeat>
      </Space2D>
    `;
    const parsed = parseVizDsl(dsl);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const okRun = expandVizScene(parsed.scene, {
      time: 0,
      params: { n: 3 },
      activeStep: 0,
      hiddenLayers: new Set(),
    });
    expect(okRun.ok).toBe(true);
    if (okRun.ok) {
      expect(okRun.primitives).toHaveLength(3);
      const last = okRun.primitives[2]!;
      const seg = last.node as VizSegment2DNode;
      expect(seg.from[1].evaluate(last.scope)).toBeCloseTo(12, 10);
      expect(seg.to[1].evaluate(last.scope)).toBeCloseTo(24, 10);
    }

    // 运行时参数把展开推过 400 硬限同样被拦下
    const overflowRun = expandVizScene(parsed.scene, {
      time: 0,
      params: { n: 450 },
      activeStep: 0,
      hiddenLayers: new Set(),
    });
    expect(overflowRun.ok).toBe(false);
  });

  it.each([
    ["恶意 script 根标签", "<script>alert(1)</script>"],
    ["恶意 iframe 子标签", "<Space2D><iframe /></Space2D>"],
    ["2D 中误放 Surface", '<Space2D><Surface z="x+y" /></Space2D>'],
    ["3D 中误放 Function", '<Space3D><Function y="x" /></Space3D>'],
    ["未知事件属性 onclick", '<Space2D><Point x={0} y={0} onclick="alert(1)" /></Space2D>'],
    ["未知自定义属性", '<Space2D foo="bar"><Point x={0} y={0} /></Space2D>'],
    ["标签不配对", "<Space2D><Step title='A'></Repeat></Space2D>"],
    ["多根容器", "<Space2D /><Space2D />"],
    ["禁止参数名 constructor", '<Space2D><Param name="constructor" min={0} max={1} /></Space2D>'],
  ])("拒绝恶意标签、跨域标签与未知属性：%s", (_label, source) => {
    const parsed = parseVizDsl(source);
    expect(parsed.ok).toBe(false);
  });
});
