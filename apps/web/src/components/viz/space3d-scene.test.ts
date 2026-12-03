import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import { createInitialVizParams, parseVizDsl } from "./dsl-parser";
import {
  mathToThreeCoords,
  mathToThreeVector,
  Space3DSceneController,
  threeToMathCoords,
} from "./space3d-scene";
import { VIZ_LIMITS, type VizSpace3DScene } from "./types";

function parseSpace3D(dsl: string): VizSpace3DScene {
  const parsed = parseVizDsl(dsl);
  if (!parsed.ok || parsed.scene.kind !== "space3d") {
    throw new Error(parsed.ok ? "expected space3d" : parsed.error);
  }
  return parsed.scene;
}

const BLACK_HOLE_3D_DSL = `
<Space3D title="史瓦西黑洞 Flamm 抛物面" xDomain={[-6, 6]} yDomain={[-6, 6]} zDomain={[0, 6]} grid>
  <Param name="rs" label="史瓦西半径 rs" min={1} max={3} value={2} />
  <Surface x="u*cos(v)" y="u*sin(v)" z="2*sqrt(2*(u-rs))" uDomain={[rs, 6]} vDomain={[0, 2*pi]} color="1" opacity={0.75} label="嵌入曲面" />
  <Step title="1. 事件视界" description="r = rs 处事件视界">
    <Curve x="rs*cos(u)" y="rs*sin(u)" z={0} domain={[0, 2*pi]} color="danger" label="事件视界 r = 2M" />
  </Step>
  <Step title="2. 光子球" description="r = 1.5 rs 光子球">
    <Curve x="1.5*rs*cos(u)" y="1.5*rs*sin(u)" z="2*sqrt(2*(1.5*rs-rs))" domain={[0, 2*pi]} color="warning" label="光子球 r = 3M" />
  </Step>
  <Step title="3. ISCO 与吸积盘" description="最内稳定圆轨道">
    <Curve x="3*rs*cos(u)" y="3*rs*sin(u)" z="2*sqrt(2*(3*rs-rs))" domain={[0, 2*pi]} color="3" label="ISCO r = 6M" />
    <Curve x="4.5*rs*cos(u)" y="4.5*rs*sin(u)" z="2*sqrt(2*(4.5*rs-rs))" domain={[0, 2*pi]} color="muted" dashed label="吸积盘外区" />
  </Step>
</Space3D>
`;

describe("Space3DSceneController 3D 场景构建与原地更新引擎 (space3d-scene)", () => {
  it("严格执行数学右手 Z-up -> Three.js Y-up 坐标映射 (x, y, z) -> (x, z, -y)", () => {
    expect(mathToThreeCoords(1, 2, 3)).toEqual([1, 3, -2]);
    expect(threeToMathCoords(...mathToThreeCoords(1, 2, 3))).toEqual([1, 2, 3]);
    const vec = mathToThreeVector(4, -5, 6);
    expect([vec.x, vec.y, vec.z]).toEqual([4, 6, 5]);

    const sceneDef = parseSpace3D(`
      <Space3D xDomain={[-5, 5]} yDomain={[-5, 5]} zDomain={[-5, 5]}>
        <Point x={1} y={2} z={3} label="目标点" />
        <Segment from={[0, 1, 2]} to={[3, 4, 5]} />
        <Vector from={[0, 0, 0]} to={[0, 2, 0]} />
      </Space3D>
    `);
    const ctrl = new Space3DSceneController(sceneDef);
    const res = ctrl.update({ time: 0, params: {}, activeStep: 0, hiddenLayers: new Set() });
    expect(res.ok).toBe(true);

    const objs = ctrl.getPrimitiveObjects();
    // Point -> Three (1, 3, -2)
    const ptMesh = objs[0] as THREE.Mesh;
    expect(ptMesh.position.toArray()).toEqual([1, 3, -2]);

    // Segment -> (0, 2, -1) to (3, 5, -4)
    const segLine = objs[1] as THREE.LineSegments;
    const segPos = segLine.geometry.attributes.position as THREE.BufferAttribute;
    expect([segPos.getX(0), segPos.getY(0), segPos.getZ(0)]).toEqual([0, 2, -1]);
    expect([segPos.getX(1), segPos.getY(1), segPos.getZ(1)]).toEqual([3, 5, -4]);

    // Vector along math +y -> Three -Z
    const vecGroup = objs[2] as THREE.Group;
    const headMesh = vecGroup.children[1] as THREE.Mesh;
    expect(headMesh.position.z).toBeLessThan(0);

    // 投影轴标签与点标签正常输出
    const preset = ctrl.getCameraPreset();
    const camera = new THREE.PerspectiveCamera(42, 16 / 9, preset.near, preset.far);
    camera.position.copy(preset.position);
    camera.lookAt(preset.target);
    const labels = ctrl.projectLabels(camera, 640, 360);
    expect(labels.some((l) => l.kind === "axis" && l.text === "x")).toBe(true);
    expect(labels.some((l) => l.kind === "axis" && l.text === "z")).toBe(true);
    expect(labels.some((l) => l.kind === "point" && l.text === "目标点")).toBe(true);

    ctrl.dispose();
  });

  it("在 NaN 边界处跳过非法三角面且不污染顶点位置与法线缓冲（含黑洞 Flamm 抛物面）", () => {
    // 半球曲面在 x^2 + y^2 > 1 区域产出 NaN
    const hemisphereDef = parseSpace3D(`
      <Space3D xDomain={[-2, 2]} yDomain={[-2, 2]} zDomain={[0, 2]}>
        <Surface z="sqrt(1 - x^2 - y^2)" uSegments={20} vSegments={20} color="2" />
      </Space3D>
    `);
    const hemiCtrl = new Space3DSceneController(hemisphereDef);
    const hemiRes = hemiCtrl.update({ time: 0, params: {}, activeStep: 0, hiddenLayers: new Set() });
    expect(hemiRes.ok).toBe(true);

    const mesh = hemiCtrl.getPrimitiveObjects()[0] as THREE.Mesh;
    const pos = mesh.geometry.attributes.position.array as Float32Array;
    const norm = mesh.geometry.attributes.normal.array as Float32Array;
    const drawCount = mesh.geometry.drawRange.count;
    // 有效三角面数应 > 0 但严格少于完整 20*20*6=2400 索引（因为四角 NaN 被剔除）
    expect(drawCount).toBeGreaterThan(0);
    expect(drawCount).toBeLessThan(20 * 20 * 6);
    for (let i = 0; i < pos.length; i += 1) {
      expect(Number.isFinite(pos[i])).toBe(true);
      expect(Number.isFinite(norm[i])).toBe(true);
    }
    hemiCtrl.dispose();

    // 黑洞样例 3 步骤与 5 图层全部正常更新
    const bhDef = parseSpace3D(BLACK_HOLE_3D_DSL);
    const bhCtrl = new Space3DSceneController(bhDef);
    const step2Res = bhCtrl.update({
      time: 0,
      params: createInitialVizParams(bhDef),
      activeStep: 2,
      hiddenLayers: new Set(),
    });
    expect(step2Res.ok).toBe(true);
    if (step2Res.ok) {
      expect(step2Res.stats.surfaceCount).toBe(1);
      expect(step2Res.stats.curveCount).toBe(4);
      expect(step2Res.stats.totalVertices).toBeLessThanOrEqual(VIZ_LIMITS.max3dTotalVertices);
    }
    bhCtrl.dispose();
  });

  it("多高密曲面与密集散点均摊降采样，硬守总顶点数 <= 12,000", () => {
    // 10 张 56x56 曲面原始需 10 * 57 * 57 = 32,490 顶点，必须自动均摊降采样至 <= 12,000
    const heavySurfaces = parseSpace3D(`
      <Space3D xDomain={[-3, 3]} yDomain={[-3, 3]} zDomain={[-3, 3]}>
        <Repeat count={10} var="k">
          <Surface z="sin(x + k * 0.3) * cos(y) + k * 0.2" uSegments={56} vSegments={56} color="1" />
        </Repeat>
      </Space3D>
    `);
    const surfCtrl = new Space3DSceneController(heavySurfaces);
    const surfRes = surfCtrl.update({ time: 0, params: {}, activeStep: 0, hiddenLayers: new Set() });
    expect(surfRes.ok).toBe(true);
    if (surfRes.ok) {
      expect(surfRes.stats.surfaceCount).toBe(10);
      expect(surfRes.stats.totalVertices).toBeLessThanOrEqual(VIZ_LIMITS.max3dTotalVertices);
      expect(surfRes.stats.totalVertices).toBeGreaterThan(2_000);
    }
    surfCtrl.dispose();

    // 400 个满额 <Point> 同样硬守 <= 12,000
    const heavyPoints = parseSpace3D(`
      <Space3D xDomain={[-5, 5]} yDomain={[-5, 5]} zDomain={[-5, 5]}>
        <Repeat count={400} var="i">
          <Point x="cos(i * 0.1)" y="sin(i * 0.1)" z="i * 0.01" />
        </Repeat>
      </Space3D>
    `);
    const ptCtrl = new Space3DSceneController(heavyPoints);
    const ptRes = ptCtrl.update({ time: 0, params: {}, activeStep: 0, hiddenLayers: new Set() });
    expect(ptRes.ok).toBe(true);
    if (ptRes.ok) {
      expect(ptRes.stats.pointCount).toBe(400);
      expect(ptRes.stats.totalVertices).toBeLessThanOrEqual(VIZ_LIMITS.max3dTotalVertices);
    }
    ptCtrl.dispose();
  });

  it("t 动画与 Param 变化原地更新 Float32Array，绝不重建 BufferGeometry 或 Material", () => {
    const animatedDef = parseSpace3D(`
      <Space3D xDomain={[-4, 4]} yDomain={[-4, 4]} zDomain={[-2, 2]}>
        <Param name="amp" min={0.2} max={2} value={1} />
        <Surface z="amp * sin(x + t) * cos(y)" uSegments={18} vSegments={18} color="1" />
        <Curve x="cos(u)" y="sin(u)" z="amp * sin(u + t)" domain={[0, 2*pi]} samples={60} color="2" dashed />
      </Space3D>
    `);
    const ctrl = new Space3DSceneController(animatedDef);
    const first = ctrl.update({ time: 0, params: { amp: 1 }, activeStep: 0, hiddenLayers: new Set() });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const initialGeoCreations = first.stats.geometryCreations;
    const initialMatCreations = first.stats.materialCreations;
    const objs = ctrl.getPrimitiveObjects();
    const surfMesh = objs[0] as THREE.Mesh;
    const curveLine = objs[1] as THREE.LineSegments;
    const surfGeoRef = surfMesh.geometry;
    const surfPosArrayRef = surfGeoRef.attributes.position.array;
    const curveGeoRef = curveLine.geometry;
    const curvePosArrayRef = curveGeoRef.attributes.position.array;
    const beforeY = surfGeoRef.attributes.position.getY(50);

    // 推进 t 与 amp 参数 10 帧，断言几何与数组引用严格不变且数值已刷新
    for (let step = 1; step <= 10; step += 1) {
      const next = ctrl.update({
        time: step * 0.25,
        params: { amp: 1.6 },
        activeStep: 0,
        hiddenLayers: new Set(),
      });
      expect(next.ok).toBe(true);
      if (next.ok) {
        expect(next.stats.geometryCreations).toBe(initialGeoCreations);
        expect(next.stats.materialCreations).toBe(initialMatCreations);
      }
    }

    expect(surfMesh.geometry).toBe(surfGeoRef);
    expect(surfMesh.geometry.attributes.position.array).toBe(surfPosArrayRef);
    expect(curveLine.geometry).toBe(curveGeoRef);
    expect(curveLine.geometry.attributes.position.array).toBe(curvePosArrayRef);
    expect(surfGeoRef.attributes.position.getY(50)).not.toBeCloseTo(beforeY, 4);
    ctrl.dispose();
  });

  it("弹窗与内联各自实例化独立场景，互不共享 Geometry/Material 且独立 dispose 互不误杀", () => {
    const def = parseSpace3D(BLACK_HOLE_3D_DSL);
    const state = { time: 0, params: { rs: 2 }, activeStep: 2, hiddenLayers: new Set<string>() };

    const inlineCtrl = new Space3DSceneController(def);
    const modalCtrl = new Space3DSceneController(def);
    expect(inlineCtrl.update(state).ok).toBe(true);
    expect(modalCtrl.update(state).ok).toBe(true);

    const inlineGeos = new Set<THREE.BufferGeometry>();
    const inlineMats = new Set<THREE.Material>();
    inlineCtrl.scene.traverse((obj) => {
      if (obj instanceof THREE.Mesh || obj instanceof THREE.Line || obj instanceof THREE.LineSegments) {
        inlineGeos.add(obj.geometry);
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of mats) inlineMats.add(m);
      }
    });

    modalCtrl.scene.traverse((obj) => {
      if (obj instanceof THREE.Mesh || obj instanceof THREE.Line || obj instanceof THREE.LineSegments) {
        expect(inlineGeos.has(obj.geometry)).toBe(false);
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of mats) expect(inlineMats.has(m)).toBe(false);
      }
    });

    // 监视内联几何 dispose：关闭弹窗调用 modalCtrl.dispose() 绝不能触碰内联几何
    const inlineDisposeSpies = [...inlineGeos].map((g) => vi.spyOn(g, "dispose"));
    modalCtrl.dispose();
    expect(modalCtrl.isDisposed).toBe(true);
    expect(inlineCtrl.isDisposed).toBe(false);
    for (const spy of inlineDisposeSpies) {
      expect(spy).not.toHaveBeenCalled();
    }

    // 内联场景仍可继续正常更新渲染
    const afterModalClose = inlineCtrl.update({ ...state, params: { rs: 2.5 } });
    expect(afterModalClose.ok).toBe(true);
    inlineCtrl.dispose();
  });

  it("全部 3D 图元产出 0 有效点时返回降级错误", () => {
    const invalidDef = parseSpace3D(`
      <Space3D xDomain={[-2, 2]} yDomain={[-2, 2]} zDomain={[-2, 2]}>
        <Surface z="sqrt(-10 - x^2 - y^2)" />
      </Space3D>
    `);
    const ctrl = new Space3DSceneController(invalidDef);
    const res = ctrl.update({ time: 0, params: {}, activeStep: 0, hiddenLayers: new Set() });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/未产出任何有效 3D 图形/);
    ctrl.dispose();
  });
});
