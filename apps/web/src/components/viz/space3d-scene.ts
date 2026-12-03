import * as THREE from "three";
import { createInitialVizParams, expandVizScene } from "./dsl-parser";
import { resolveVizCanvasTheme, resolveVizColor } from "./palette";
import {
  VIZ_LIMITS,
  type Viz3DPrimitiveNode,
  type VizCurve3DNode,
  type VizExpandedPrimitive,
  type VizPoint3DNode,
  type VizRuntimeState,
  type VizSegment3DNode,
  type VizSpace3DScene,
  type VizSurface3DNode,
  type VizVector3DNode,
} from "./types";

/**
 * 显式数学右手 Z-up 坐标到 Three.js 右手 Y-up 坐标映射：
 * `(x, y, z) -> (x, z, -y)`（行列式 +1，保持右手系与圆弧方向不变）。
 */
export function mathToThreeCoords(x: number, y: number, z: number): readonly [number, number, number] {
  return [x, z, -y];
}

export function mathToThreeVector(
  x: number,
  y: number,
  z: number,
  out: THREE.Vector3 = new THREE.Vector3(),
): THREE.Vector3 {
  return out.set(x, z, -y);
}

export function threeToMathCoords(tx: number, ty: number, tz: number): readonly [number, number, number] {
  return [tx, -tz, ty];
}

export interface Space3DDomainBounds {
  readonly xMin: number;
  readonly xMax: number;
  readonly yMin: number;
  readonly yMax: number;
  readonly zMin: number;
  readonly zMax: number;
  readonly centerX: number;
  readonly centerY: number;
  readonly centerZ: number;
  readonly spanX: number;
  readonly spanY: number;
  readonly spanZ: number;
  readonly radius: number;
}

export interface Space3DCameraPreset {
  readonly position: THREE.Vector3;
  readonly target: THREE.Vector3;
  readonly distance: number;
  /** Three.js Spherical theta（水平方位角，绕 +Y / 数学 +z 轴旋转） */
  readonly azimuth: number;
  /** Three.js Spherical phi（极角，从 +Y 向下量测） */
  readonly polar: number;
  readonly near: number;
  readonly far: number;
}

export interface Space3DLabelAnchor {
  readonly id: string;
  readonly kind: "axis" | "point";
  readonly text: string;
  readonly color: string;
  readonly worldPos: THREE.Vector3;
}

export interface Space3DProjectedLabel {
  readonly id: string;
  readonly kind: "axis" | "point";
  readonly text: string;
  readonly color: string;
  readonly x: number;
  readonly y: number;
}

export interface Space3DSceneStats {
  readonly attemptedCount: number;
  readonly validCount: number;
  readonly totalVertices: number;
  readonly surfaceCount: number;
  readonly curveCount: number;
  readonly pointCount: number;
  readonly segmentCount: number;
  readonly vectorCount: number;
  readonly geometryCreations: number;
  readonly materialCreations: number;
}

export type Space3DUpdateResult =
  | { readonly ok: true; readonly stats: Space3DSceneStats; readonly bounds: Space3DDomainBounds }
  | { readonly ok: false; readonly error: string };

// 默认数学第一卦限视角（+x 向左下、+y 向右下、+z 竖直向上）
const DEFAULT_CAMERA_AZIMUTH = 2.28;
const DEFAULT_CAMERA_POLAR = 1.12;
const UP_AXIS = new THREE.Vector3(0, 1, 0);

interface SurfaceSlot {
  readonly kind: "surface3d";
  readonly mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
  readonly geometry: THREE.BufferGeometry;
  readonly material: THREE.MeshStandardMaterial;
  readonly capU: number;
  readonly capV: number;
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly indices: Uint16Array | Uint32Array;
  readonly validMask: Uint8Array;
  readonly posAttr: THREE.BufferAttribute;
  readonly normAttr: THREE.BufferAttribute;
  readonly idxAttr: THREE.BufferAttribute;
  readonly wireframe: boolean;
  readonly doubleSided: boolean;
}

interface CurveSlot {
  readonly kind: "curve3d";
  readonly line: THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial | THREE.LineDashedMaterial>;
  readonly geometry: THREE.BufferGeometry;
  readonly material: THREE.LineBasicMaterial | THREE.LineDashedMaterial;
  readonly capSegments: number;
  readonly positions: Float32Array;
  readonly lineDistances: Float32Array;
  readonly posAttr: THREE.BufferAttribute;
  readonly distAttr: THREE.BufferAttribute;
  readonly dashed: boolean;
}

interface PointSlot {
  readonly kind: "point3d";
  readonly mesh: THREE.Mesh<THREE.SphereGeometry, THREE.MeshStandardMaterial>;
  readonly geometry: THREE.SphereGeometry;
  readonly material: THREE.MeshStandardMaterial;
  readonly vertexCount: number;
}

interface SegmentSlot {
  readonly kind: "segment3d";
  readonly line: THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial | THREE.LineDashedMaterial>;
  readonly geometry: THREE.BufferGeometry;
  readonly material: THREE.LineBasicMaterial | THREE.LineDashedMaterial;
  readonly positions: Float32Array;
  readonly lineDistances: Float32Array;
  readonly posAttr: THREE.BufferAttribute;
  readonly distAttr: THREE.BufferAttribute;
  readonly dashed: boolean;
}

interface VectorSlot {
  readonly kind: "vector3d";
  readonly group: THREE.Group;
  readonly shaft: THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial | THREE.LineDashedMaterial>;
  readonly shaftGeometry: THREE.BufferGeometry;
  readonly shaftMaterial: THREE.LineBasicMaterial | THREE.LineDashedMaterial;
  readonly positions: Float32Array;
  readonly lineDistances: Float32Array;
  readonly posAttr: THREE.BufferAttribute;
  readonly distAttr: THREE.BufferAttribute;
  readonly head: THREE.Mesh<THREE.ConeGeometry, THREE.MeshStandardMaterial>;
  readonly headGeometry: THREE.ConeGeometry;
  readonly headMaterial: THREE.MeshStandardMaterial;
  readonly headVertexCount: number;
  readonly dashed: boolean;
}

type PrimitiveSlot = SurfaceSlot | CurveSlot | PointSlot | SegmentSlot | VectorSlot;

function clampOpacity(raw: number | undefined, fallback: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return fallback;
  return Math.min(1, Math.max(0, raw));
}

function readDarkSpaceBgHex(): string {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") return "#202426";
  const value = getComputedStyle(document.documentElement).getPropertyValue("--space-bg").trim();
  return value || "#202426";
}

function computeNiceTicks(min: number, max: number, targetCount: number): { step: number; values: number[] } {
  const span = max - min;
  if (!Number.isFinite(span) || span <= 0) return { step: 1, values: [] };
  const rawStep = span / Math.max(2, targetCount);
  const mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const norm = rawStep / mag;
  let step: number;
  if (norm <= 1.5) step = 1 * mag;
  else if (norm <= 3.5) step = 2 * mag;
  else if (norm <= 7.5) step = 5 * mag;
  else step = 10 * mag;

  const start = Math.ceil(min / step - 1e-9) * step;
  const values: number[] = [];
  for (let i = 0; i < 40; i += 1) {
    const val = start + i * step;
    if (val > max + step * 1e-6) break;
    values.push(Math.abs(val) < step * 1e-7 ? 0 : val);
  }
  return { step, values };
}

/**
 * 零分配原地计算有效三角面的平滑顶点法线：
 * 仅遍历 `[0, activeIndexCount)`，绝不引入 drawRange 外的过期索引或 NaN。
 */
function computeIndexedVertexNormals(
  positions: Float32Array,
  indices: Uint16Array | Uint32Array,
  activeIndexCount: number,
  vertexCount: number,
  normals: Float32Array,
): void {
  const usedFloats = vertexCount * 3;
  normals.fill(0, 0, usedFloats);

  for (let i = 0; i < activeIndexCount; i += 3) {
    const ia = indices[i]! * 3;
    const ib = indices[i + 1]! * 3;
    const ic = indices[i + 2]! * 3;

    const ax = positions[ia]!;
    const ay = positions[ia + 1]!;
    const az = positions[ia + 2]!;
    const abx = positions[ib]! - ax;
    const aby = positions[ib + 1]! - ay;
    const abz = positions[ib + 2]! - az;
    const acx = positions[ic]! - ax;
    const acy = positions[ic + 1]! - ay;
    const acz = positions[ic + 2]! - az;

    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;

    normals[ia]! += nx;
    normals[ia + 1]! += ny;
    normals[ia + 2]! += nz;

    normals[ib]! += nx;
    normals[ib + 1]! += ny;
    normals[ib + 2]! += nz;

    normals[ic]! += nx;
    normals[ic + 1]! += ny;
    normals[ic + 2]! += nz;
  }

  for (let i = 0; i < usedFloats; i += 3) {
    const nx = normals[i]!;
    const ny = normals[i + 1]!;
    const nz = normals[i + 2]!;
    const len = Math.hypot(nx, ny, nz);
    if (len > 1e-12 && Number.isFinite(len)) {
      const inv = 1 / len;
      normals[i] = nx * inv;
      normals[i + 1] = ny * inv;
      normals[i + 2] = nz * inv;
    } else {
      normals[i] = 0;
      normals[i + 1] = 1;
      normals[i + 2] = 0;
    }
  }
}

interface VertexAllocationPlan {
  readonly surfaceGrids: Map<number, { readonly uSegs: number; readonly vSegs: number }>;
  readonly curveSamples: Map<number, number>;
  readonly pointSphereW: number;
  readonly pointSphereH: number;
  readonly pointVertexCount: number;
}

const VECTOR_HEAD_RADIAL = 6;
// ConeGeometry(r, h, 6, 1) 固定顶点数: (6 + 1) * 2 + (6 + 2) = 22，加轴线 2 顶点 = 24
const VECTOR_ESTIMATED_VERTS = 24;

function planVertexBudget(
  primitives: readonly VizExpandedPrimitive<Viz3DPrimitiveNode>[],
  maxVertices: number,
): VertexAllocationPlan {
  let segmentCount = 0;
  let vectorCount = 0;
  let pointCount = 0;
  const curves: { idx: number; requested: number; closed: boolean }[] = [];
  const surfaces: { idx: number; uSegs: number; vSegs: number }[] = [];

  for (let i = 0; i < primitives.length; i += 1) {
    const node = primitives[i]!.node;
    if (node.kind === "segment3d") segmentCount += 1;
    else if (node.kind === "vector3d") vectorCount += 1;
    else if (node.kind === "point3d") pointCount += 1;
    else if (node.kind === "curve3d") {
      curves.push({
        idx: i,
        requested: Math.min(node.samples, VIZ_LIMITS.maxCurveSamples),
        closed: node.closed,
      });
    } else if (node.kind === "surface3d") {
      surfaces.push({
        idx: i,
        uSegs: Math.min(node.uSegments, VIZ_LIMITS.maxSurfaceGrid),
        vSegs: Math.min(node.vSegments, VIZ_LIMITS.maxSurfaceGrid),
      });
    }
  }

  // 根据点数选择球体细分数，确保即使满额 400 个 <Point> 总顶点也严格 <= 12,000
  let pointSphereW = 10;
  let pointSphereH = 8;
  let pointVertsEach = (pointSphereW + 1) * (pointSphereH + 1);
  if (pointCount * pointVertsEach > maxVertices * 0.25) {
    pointSphereW = 6;
    pointSphereH = 4;
    pointVertsEach = (pointSphereW + 1) * (pointSphereH + 1);
  }
  if (pointCount * pointVertsEach > maxVertices * 0.65) {
    pointSphereW = 4;
    pointSphereH = 3;
    pointVertsEach = (pointSphereW + 1) * (pointSphereH + 1);
  }
  const fixedVerts = segmentCount * 2 + vectorCount * VECTOR_ESTIMATED_VERTS + pointCount * pointVertsEach;
  const remainingAfterFixed = Math.max(0, maxVertices - fixedVerts);

  // 分配曲线采样点数（LineSegments 每段 2 顶点）
  const curveSamples = new Map<number, number>();
  let requestedCurveVerts = 0;
  for (const c of curves) {
    const segs = Math.max(1, c.requested - 1 + (c.closed ? 1 : 0));
    requestedCurveVerts += segs * 2;
  }

  const curveBudgetCap = surfaces.length > 0
    ? Math.floor(remainingAfterFixed * 0.45)
    : remainingAfterFixed;
  let usedCurveVerts = 0;
  if (requestedCurveVerts > 0) {
    const curveScale = requestedCurveVerts > curveBudgetCap
      ? curveBudgetCap / requestedCurveVerts
      : 1;
    for (const c of curves) {
      const scaledSamples = Math.max(2, Math.min(c.requested, Math.floor(c.requested * curveScale)));
      const segs = Math.max(1, scaledSamples - 1 + (c.closed ? 1 : 0));
      const verts = segs * 2;
      if (usedCurveVerts + verts <= remainingAfterFixed) {
        curveSamples.set(c.idx, scaledSamples);
        usedCurveVerts += verts;
      } else {
        const affordableSegs = Math.floor((remainingAfterFixed - usedCurveVerts) / 2);
        if (affordableSegs >= 1) {
          const finalSamples = Math.max(2, affordableSegs + 1 - (c.closed ? 1 : 0));
          curveSamples.set(c.idx, finalSamples);
          usedCurveVerts += Math.max(1, finalSamples - 1 + (c.closed ? 1 : 0)) * 2;
        } else {
          curveSamples.set(c.idx, 0);
        }
      }
    }
  }

  // 均摊分配曲面网格分辨率，硬锁总顶点数 ≤ maxVertices (12,000)
  const surfaceGrids = new Map<number, { readonly uSegs: number; readonly vSegs: number }>();
  const surfaceBudget = Math.max(0, remainingAfterFixed - usedCurveVerts);
  if (surfaces.length > 0 && surfaceBudget >= 4) {
    let requestedSurfaceVerts = 0;
    for (const s of surfaces) {
      requestedSurfaceVerts += (s.uSegs + 1) * (s.vSegs + 1);
    }

    const linearScale = requestedSurfaceVerts > surfaceBudget
      ? Math.sqrt(surfaceBudget / requestedSurfaceVerts)
      : 1;

    const planned = surfaces.map((s) => ({
      idx: s.idx,
      uSegs: Math.max(1, Math.min(s.uSegs, Math.floor((s.uSegs + 1) * linearScale) - 1)),
      vSegs: Math.max(1, Math.min(s.vSegs, Math.floor((s.vSegs + 1) * linearScale) - 1)),
    }));

    const totalSurfaceVerts = () =>
      planned.reduce((acc, item) => acc + (item.uSegs > 0 && item.vSegs > 0 ? (item.uSegs + 1) * (item.vSegs + 1) : 0), 0);

    // 确定性收敛：若取整后仍超出预算，优先收缩最大网格维度直到严格 <= surfaceBudget
    let total = totalSurfaceVerts();
    while (total > surfaceBudget) {
      let best: (typeof planned)[number] | undefined;
      let bestDim = 1;
      for (const item of planned) {
        const maxDim = Math.max(item.uSegs, item.vSegs);
        if (maxDim > bestDim) {
          bestDim = maxDim;
          best = item;
        }
      }
      if (!best) break;
      if (best.uSegs >= best.vSegs && best.uSegs > 1) best.uSegs -= 1;
      else if (best.vSegs > 1) best.vSegs -= 1;
      else break;
      total = totalSurfaceVerts();
    }

    // 极端多曲面情况（即使 1×1 网格 4 顶点仍超限）：按预算截断超出曲面
    let allocated = 0;
    for (const item of planned) {
      const verts = (item.uSegs + 1) * (item.vSegs + 1);
      if (allocated + verts <= surfaceBudget) {
        surfaceGrids.set(item.idx, { uSegs: item.uSegs, vSegs: item.vSegs });
        allocated += verts;
      } else {
        surfaceGrids.set(item.idx, { uSegs: 0, vSegs: 0 });
      }
    }
  } else {
    for (const s of surfaces) {
      surfaceGrids.set(s.idx, { uSegs: 0, vSegs: 0 });
    }
  }

  return {
    surfaceGrids,
    curveSamples,
    pointSphereW,
    pointSphereH,
    pointVertexCount: pointVertsEach,
  };
}

/**
 * 独立的 3D 数学场景控制器：
 * 内联卡片与展开大弹窗各自实例化，绝不共享任何 `BufferGeometry` / `Material`；
 * `t` 动画与 `<Param>` 变化原地更新 `Float32Array` + `needsUpdate = true`，不重建几何体与网格。
 */
export class Space3DSceneController {
  readonly scene = new THREE.Scene();
  private readonly sceneDef: VizSpace3DScene;
  private readonly helpersGroup = new THREE.Group();
  private readonly contentGroup = new THREE.Group();
  private readonly slots = new Map<string, PrimitiveSlot>();
  private readonly nodeKeyIds = new WeakMap<Viz3DPrimitiveNode, number>();
  private nextNodeKeyId = 1;

  private readonly axisLabelAnchors: Space3DLabelAnchor[] = [];
  private readonly pointLabelAnchors: Space3DLabelAnchor[] = [];
  private readonly helperGeometries: THREE.BufferGeometry[] = [];
  private readonly helperMaterials: THREE.Material[] = [];

  private currentBoundsKey = "";
  private currentBounds: Space3DDomainBounds;
  private cameraPreset: Space3DCameraPreset;
  private lastStats: Space3DSceneStats;
  private geometryCreations = 0;
  private materialCreations = 0;
  private disposed = false;

  // 供表面容量预分配的基线计划（全步骤全图层 dry-run），避免切步时反复重建几何体
  private readonly baselineSurfaceCaps = new WeakMap<VizSurface3DNode, { uSegs: number; vSegs: number }>();

  constructor(sceneDef: VizSpace3DScene) {
    this.sceneDef = sceneDef;
    this.scene.background = new THREE.Color(readDarkSpaceBgHex());

    // 柔和暗场工作室三点光照（贴合 .surface-dark 深石墨底色）
    const ambient = new THREE.AmbientLight(0xffffff, 0.72);
    const hemi = new THREE.HemisphereLight(0xf2f6fa, 0x202426, 0.52);
    const keyLight = new THREE.DirectionalLight(0xfff5e6, 0.98);
    keyLight.position.set(10, 16, 12);
    const rimLight = new THREE.DirectionalLight(0xaac8e4, 0.44);
    rimLight.position.set(-10, -6, -10);
    this.scene.add(ambient, hemi, keyLight, rimLight);

    this.helpersGroup.name = "viz3d-helpers";
    this.contentGroup.name = "viz3d-content";
    this.scene.add(this.helpersGroup, this.contentGroup);

    // 预计算各曲面在全步骤下均摊后的稳定容量上限
    const initialState: VizRuntimeState = {
      time: 0,
      params: createInitialVizParams(sceneDef),
      activeStep: Math.max(0, sceneDef.steps.length - 1),
      hiddenLayers: new Set(),
    };
    const dryRun = expandVizScene<Viz3DPrimitiveNode>(sceneDef, initialState, {
      includeAllSteps: true,
      ignoreHiddenLayers: true,
    });
    if (dryRun.ok) {
      const plan = planVertexBudget(dryRun.primitives, VIZ_LIMITS.max3dTotalVertices);
      for (let i = 0; i < dryRun.primitives.length; i += 1) {
        const node = dryRun.primitives[i]!.node;
        if (node.kind === "surface3d") {
          const planned = plan.surfaceGrids.get(i);
          if (planned && planned.uSegs > 0 && planned.vSegs > 0) {
            const existing = this.baselineSurfaceCaps.get(node);
            if (!existing) {
              this.baselineSurfaceCaps.set(node, { uSegs: planned.uSegs, vSegs: planned.vSegs });
            } else {
              this.baselineSurfaceCaps.set(node, {
                uSegs: Math.max(existing.uSegs, planned.uSegs),
                vSegs: Math.max(existing.vSegs, planned.vSegs),
              });
            }
          }
        }
      }
    }

    const fallbackBounds: Space3DDomainBounds = {
      xMin: -5,
      xMax: 5,
      yMin: -5,
      yMax: 5,
      zMin: -4,
      zMax: 4,
      centerX: 0,
      centerY: 0,
      centerZ: 0,
      spanX: 10,
      spanY: 10,
      spanZ: 8,
      radius: Math.hypot(10, 10, 8) * 0.5,
    };
    this.currentBounds = fallbackBounds;
    this.cameraPreset = this.computeCameraPreset(fallbackBounds, Object.create(null) as Record<string, number>);
    this.lastStats = {
      attemptedCount: 0,
      validCount: 0,
      totalVertices: 0,
      surfaceCount: 0,
      curveCount: 0,
      pointCount: 0,
      segmentCount: 0,
      vectorCount: 0,
      geometryCreations: 0,
      materialCreations: 0,
    };
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  getCameraPreset(): Space3DCameraPreset {
    return this.cameraPreset;
  }

  getBounds(): Space3DDomainBounds {
    return this.currentBounds;
  }

  getStats(): Space3DSceneStats {
    return this.lastStats;
  }

  /** 暴露当前内容槽位对象，供单测验证原地更新几何体引用不变与独立销毁隔离。 */
  getPrimitiveObjects(): readonly THREE.Object3D[] {
    const out: THREE.Object3D[] = [];
    for (const slot of this.slots.values()) {
      if (slot.kind === "surface3d") out.push(slot.mesh);
      else if (slot.kind === "curve3d") out.push(slot.line);
      else if (slot.kind === "point3d") out.push(slot.mesh);
      else if (slot.kind === "segment3d") out.push(slot.line);
      else out.push(slot.group);
    }
    return out;
  }

  private getNodeKeyId(node: Viz3DPrimitiveNode): number {
    let id = this.nodeKeyIds.get(node);
    if (id === undefined) {
      id = this.nextNodeKeyId++;
      this.nodeKeyIds.set(node, id);
    }
    return id;
  }

  private evaluateBounds(rootScope: Readonly<Record<string, number>>): Space3DDomainBounds | undefined {
    const xMin = this.sceneDef.xDomain[0].evaluate(rootScope);
    const xMax = this.sceneDef.xDomain[1].evaluate(rootScope);
    const yMin = this.sceneDef.yDomain[0].evaluate(rootScope);
    const yMax = this.sceneDef.yDomain[1].evaluate(rootScope);
    const zMin = this.sceneDef.zDomain[0].evaluate(rootScope);
    const zMax = this.sceneDef.zDomain[1].evaluate(rootScope);
    if (
      !Number.isFinite(xMin) || !Number.isFinite(xMax) || xMax <= xMin
      || !Number.isFinite(yMin) || !Number.isFinite(yMax) || yMax <= yMin
      || !Number.isFinite(zMin) || !Number.isFinite(zMax) || zMax <= zMin
    ) {
      return undefined;
    }
    const spanX = xMax - xMin;
    const spanY = yMax - yMin;
    const spanZ = zMax - zMin;
    const radius = Math.max(1e-3, Math.hypot(spanX, spanY, spanZ) * 0.5);
    return {
      xMin,
      xMax,
      yMin,
      yMax,
      zMin,
      zMax,
      centerX: (xMin + xMax) * 0.5,
      centerY: (yMin + yMax) * 0.5,
      centerZ: (zMin + zMax) * 0.5,
      spanX,
      spanY,
      spanZ,
      radius,
    };
  }

  private computeCameraPreset(
    bounds: Space3DDomainBounds,
    rootScope: Readonly<Record<string, number>>,
  ): Space3DCameraPreset {
    let target = mathToThreeVector(bounds.centerX, bounds.centerY, bounds.centerZ);
    if (this.sceneDef.target) {
      const tx = this.sceneDef.target[0].evaluate(rootScope);
      const ty = this.sceneDef.target[1].evaluate(rootScope);
      const tz = this.sceneDef.target[2].evaluate(rootScope);
      if (Number.isFinite(tx) && Number.isFinite(ty) && Number.isFinite(tz)) {
        target = mathToThreeVector(tx, ty, tz);
      }
    }

    let position: THREE.Vector3 | undefined;
    if (this.sceneDef.camera) {
      const cx = this.sceneDef.camera[0].evaluate(rootScope);
      const cy = this.sceneDef.camera[1].evaluate(rootScope);
      const cz = this.sceneDef.camera[2].evaluate(rootScope);
      if (Number.isFinite(cx) && Number.isFinite(cy) && Number.isFinite(cz)) {
        position = mathToThreeVector(cx, cy, cz);
      }
    }

    let distance: number;
    let azimuth: number;
    let polar: number;

    if (position && position.distanceTo(target) > 1e-4) {
      const offset = position.clone().sub(target);
      const spherical = new THREE.Spherical().setFromVector3(offset);
      distance = spherical.radius;
      azimuth = spherical.theta;
      polar = Math.min(Math.PI - 0.06, Math.max(0.06, spherical.phi));
    } else {
      distance = Math.max(bounds.radius * 2.25, 2.4);
      azimuth = DEFAULT_CAMERA_AZIMUTH;
      polar = DEFAULT_CAMERA_POLAR;
      const offset = new THREE.Vector3().setFromSphericalCoords(distance, polar, azimuth);
      position = target.clone().add(offset);
    }

    const near = Math.max(1e-3, distance * 0.01);
    const far = Math.max(200, distance * 32);
    return { position, target, distance, azimuth, polar, near, far };
  }

  private disposeHelpers(): void {
    this.helpersGroup.clear();
    for (const geo of this.helperGeometries) geo.dispose();
    for (const mat of this.helperMaterials) mat.dispose();
    this.helperGeometries.length = 0;
    this.helperMaterials.length = 0;
    this.axisLabelAnchors.length = 0;
  }

  private rebuildHelpers(bounds: Space3DDomainBounds): void {
    this.disposeHelpers();
    const theme = resolveVizCanvasTheme("dark");
    const { xMin, xMax, yMin, yMax, zMin, zMax, spanX, spanY, spanZ, radius } = bounds;

    // 1. 暗场底面网格（位于 z = zMin 平面，保证在 z=[0,6] 等正域恰好贴合 z=0）
    if (this.sceneDef.grid) {
      const gridZ = zMin;
      const xTicks = computeNiceTicks(xMin, xMax, 8);
      const yTicks = computeNiceTicks(yMin, yMax, 8);
      const gridCoords: number[] = [];

      const pushSeg = (ax: number, ay: number, az: number, bx: number, by: number, bz: number) => {
        const [t1x, t1y, t1z] = mathToThreeCoords(ax, ay, az);
        const [t2x, t2y, t2z] = mathToThreeCoords(bx, by, bz);
        gridCoords.push(t1x, t1y, t1z, t2x, t2y, t2z);
      };

      for (const xv of xTicks.values) {
        pushSeg(xv, yMin, gridZ, xv, yMax, gridZ);
      }
      for (const yv of yTicks.values) {
        pushSeg(xMin, yv, gridZ, xMax, yv, gridZ);
      }
      // 底面外框
      pushSeg(xMin, yMin, gridZ, xMax, yMin, gridZ);
      pushSeg(xMax, yMin, gridZ, xMax, yMax, gridZ);
      pushSeg(xMax, yMax, gridZ, xMin, yMax, gridZ);
      pushSeg(xMin, yMax, gridZ, xMin, yMin, gridZ);

      if (gridCoords.length > 0) {
        const geo = new THREE.BufferGeometry();
        geo.setAttribute("position", new THREE.Float32BufferAttribute(gridCoords, 3));
        const mat = new THREE.LineBasicMaterial({
          color: new THREE.Color(theme.grid),
          transparent: true,
          opacity: 0.6,
        });
        const gridLines = new THREE.LineSegments(geo, mat);
        gridLines.renderOrder = 0;
        this.helpersGroup.add(gridLines);
        this.helperGeometries.push(geo);
        this.helperMaterials.push(mat);
      }
    }

    // 2. 三轴线、刻度短线、轴端圆锥箭头与屏幕投影标签锚点
    if (this.sceneDef.axes) {
      const ox = Math.min(xMax, Math.max(xMin, 0));
      const oy = Math.min(yMax, Math.max(yMin, 0));
      const oz = Math.min(zMax, Math.max(zMin, 0));

      const extX = spanX * 0.05;
      const extY = spanY * 0.05;
      const extZ = spanZ * 0.05;
      const tickHalf = radius * 0.018;

      const axisCoords: number[] = [];
      const pushSeg = (ax: number, ay: number, az: number, bx: number, by: number, bz: number) => {
        const [t1x, t1y, t1z] = mathToThreeCoords(ax, ay, az);
        const [t2x, t2y, t2z] = mathToThreeCoords(bx, by, bz);
        axisCoords.push(t1x, t1y, t1z, t2x, t2y, t2z);
      };

      // X / Y / Z 主轴
      pushSeg(xMin, oy, oz, xMax + extX, oy, oz);
      pushSeg(ox, yMin, oz, ox, yMax + extY, oz);
      pushSeg(ox, oy, zMin, ox, oy, zMax + extZ);

      // 坐标刻度短线
      const xTicks = computeNiceTicks(xMin, xMax, 6);
      const yTicks = computeNiceTicks(yMin, yMax, 6);
      const zTicks = computeNiceTicks(zMin, zMax, 5);

      for (const xv of xTicks.values) {
        if (Math.abs(xv - ox) < xTicks.step * 1e-4) continue;
        pushSeg(xv, oy - tickHalf, oz, xv, oy + tickHalf, oz);
      }
      for (const yv of yTicks.values) {
        if (Math.abs(yv - oy) < yTicks.step * 1e-4) continue;
        pushSeg(ox - tickHalf, yv, oz, ox + tickHalf, yv, oz);
      }
      for (const zv of zTicks.values) {
        if (Math.abs(zv - oz) < zTicks.step * 1e-4) continue;
        pushSeg(ox - tickHalf, oy, zv, ox + tickHalf, oy, zv);
      }

      const axisGeo = new THREE.BufferGeometry();
      axisGeo.setAttribute("position", new THREE.Float32BufferAttribute(axisCoords, 3));
      const axisMat = new THREE.LineBasicMaterial({
        color: new THREE.Color(theme.axis),
        transparent: true,
        opacity: 0.78,
      });
      const axisLines = new THREE.LineSegments(axisGeo, axisMat);
      axisLines.renderOrder = 1;
      this.helpersGroup.add(axisLines);
      this.helperGeometries.push(axisGeo);
      this.helperMaterials.push(axisMat);

      // 轴端圆锥箭头（使用独立几何与材质）
      const arrowLen = Math.max(radius * 0.055, 0.14);
      const arrowRad = arrowLen * 0.34;
      const addArrow = (tipMath: readonly [number, number, number], dirThree: THREE.Vector3) => {
        const coneGeo = new THREE.ConeGeometry(arrowRad, arrowLen, 10);
        const coneMat = new THREE.MeshBasicMaterial({
          color: new THREE.Color(theme.axis),
          transparent: true,
          opacity: 0.85,
        });
        const cone = new THREE.Mesh(coneGeo, coneMat);
        const tip = mathToThreeVector(tipMath[0], tipMath[1], tipMath[2]);
        cone.position.copy(tip).addScaledVector(dirThree, arrowLen * 0.5);
        cone.quaternion.setFromUnitVectors(UP_AXIS, dirThree);
        cone.renderOrder = 1;
        this.helpersGroup.add(cone);
        this.helperGeometries.push(coneGeo);
        this.helperMaterials.push(coneMat);
      };

      addArrow([xMax + extX, oy, oz], new THREE.Vector3(1, 0, 0)); // math +x -> Three +X
      addArrow([ox, yMax + extY, oz], new THREE.Vector3(0, 0, -1)); // math +y -> Three -Z
      addArrow([ox, oy, zMax + extZ], new THREE.Vector3(0, 1, 0)); // math +z -> Three +Y

      const labelGap = arrowLen * 1.15;
      if (this.sceneDef.xLabel) {
        this.axisLabelAnchors.push({
          id: "axis-x",
          kind: "axis",
          text: this.sceneDef.xLabel,
          color: theme.tickText,
          worldPos: mathToThreeVector(xMax + extX + labelGap, oy, oz),
        });
      }
      if (this.sceneDef.yLabel) {
        this.axisLabelAnchors.push({
          id: "axis-y",
          kind: "axis",
          text: this.sceneDef.yLabel,
          color: theme.tickText,
          worldPos: mathToThreeVector(ox, yMax + extY + labelGap, oz),
        });
      }
      if (this.sceneDef.zLabel) {
        this.axisLabelAnchors.push({
          id: "axis-z",
          kind: "axis",
          text: this.sceneDef.zLabel,
          color: theme.tickText,
          worldPos: mathToThreeVector(ox, oy, zMax + extZ + labelGap),
        });
      }
    }
  }

  private getOrCreateSurfaceSlot(key: string, node: VizSurface3DNode, capU: number, capV: number): SurfaceSlot {
    const existing = this.slots.get(key);
    if (
      existing
      && existing.kind === "surface3d"
      && existing.capU >= capU
      && existing.capV >= capV
      && existing.wireframe === node.wireframe
      && existing.doubleSided === node.doubleSided
    ) {
      return existing;
    }
    if (existing) {
      this.disposeSlot(existing);
      this.slots.delete(key);
    }

    const vertCount = (capU + 1) * (capV + 1);
    const maxIndices = capU * capV * 6;
    const positions = new Float32Array(vertCount * 3);
    const normals = new Float32Array(vertCount * 3);
    const indices = vertCount > 65_535 ? new Uint32Array(maxIndices) : new Uint16Array(maxIndices);
    const validMask = new Uint8Array(vertCount);

    const geometry = new THREE.BufferGeometry();
    const posAttr = new THREE.BufferAttribute(positions, 3);
    const normAttr = new THREE.BufferAttribute(normals, 3);
    const idxAttr = new THREE.BufferAttribute(indices, 1);
    posAttr.setUsage(THREE.DynamicDrawUsage);
    normAttr.setUsage(THREE.DynamicDrawUsage);
    idxAttr.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute("position", posAttr);
    geometry.setAttribute("normal", normAttr);
    geometry.setIndex(idxAttr);
    geometry.setDrawRange(0, 0);

    const color = new THREE.Color(resolveVizColor(node.color, "dark"));
    const material = new THREE.MeshStandardMaterial({
      color,
      emissive: color.clone(),
      emissiveIntensity: 0.12,
      roughness: 0.52,
      metalness: 0.08,
      side: node.doubleSided ? THREE.DoubleSide : THREE.FrontSide,
      wireframe: node.wireframe,
      transparent: true,
      opacity: 0.78,
      depthWrite: false,
    });

    const mesh = new THREE.Mesh(geometry, material);
    mesh.renderOrder = 1;
    mesh.frustumCulled = false;
    this.contentGroup.add(mesh);
    this.geometryCreations += 1;
    this.materialCreations += 1;

    const slot: SurfaceSlot = {
      kind: "surface3d",
      mesh,
      geometry,
      material,
      capU,
      capV,
      positions,
      normals,
      indices,
      validMask,
      posAttr,
      normAttr,
      idxAttr,
      wireframe: node.wireframe,
      doubleSided: node.doubleSided,
    };
    this.slots.set(key, slot);
    return slot;
  }

  private getOrCreateCurveSlot(key: string, node: VizCurve3DNode, capSegments: number, dashScale: number): CurveSlot {
    const existing = this.slots.get(key);
    if (
      existing
      && existing.kind === "curve3d"
      && existing.capSegments >= capSegments
      && existing.dashed === node.dashed
    ) {
      return existing;
    }
    if (existing) {
      this.disposeSlot(existing);
      this.slots.delete(key);
    }

    const maxVerts = Math.max(2, capSegments * 2);
    const positions = new Float32Array(maxVerts * 3);
    const lineDistances = new Float32Array(maxVerts);

    const geometry = new THREE.BufferGeometry();
    const posAttr = new THREE.BufferAttribute(positions, 3);
    const distAttr = new THREE.BufferAttribute(lineDistances, 1);
    posAttr.setUsage(THREE.DynamicDrawUsage);
    distAttr.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute("position", posAttr);
    geometry.setAttribute("lineDistance", distAttr);
    geometry.setDrawRange(0, 0);

    const color = new THREE.Color(resolveVizColor(node.color, "dark"));
    const material = node.dashed
      ? new THREE.LineDashedMaterial({
        color,
        dashSize: Math.max(0.08, dashScale * 0.045),
        gapSize: Math.max(0.05, dashScale * 0.03),
        transparent: true,
        opacity: 1,
      })
      : new THREE.LineBasicMaterial({
        color,
        transparent: true,
        opacity: 1,
      });

    const line = new THREE.LineSegments(geometry, material);
    line.renderOrder = 2;
    line.frustumCulled = false;
    this.contentGroup.add(line);
    this.geometryCreations += 1;
    this.materialCreations += 1;

    const slot: CurveSlot = {
      kind: "curve3d",
      line,
      geometry,
      material,
      capSegments,
      positions,
      lineDistances,
      posAttr,
      distAttr,
      dashed: node.dashed,
    };
    this.slots.set(key, slot);
    return slot;
  }

  private getOrCreatePointSlot(key: string, node: VizPoint3DNode, sphereW: number, sphereH: number): PointSlot {
    const existing = this.slots.get(key);
    if (existing && existing.kind === "point3d") {
      return existing;
    }
    if (existing) {
      this.disposeSlot(existing);
      this.slots.delete(key);
    }

    const geometry = new THREE.SphereGeometry(1, sphereW, sphereH);
    const color = new THREE.Color(resolveVizColor(node.color, "dark"));
    const material = new THREE.MeshStandardMaterial({
      color,
      emissive: color.clone(),
      emissiveIntensity: 0.25,
      roughness: 0.35,
      metalness: 0.1,
      transparent: true,
      opacity: 1,
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.renderOrder = 3;
    this.contentGroup.add(mesh);
    this.geometryCreations += 1;
    this.materialCreations += 1;

    const slot: PointSlot = {
      kind: "point3d",
      mesh,
      geometry,
      material,
      vertexCount: geometry.attributes.position.count,
    };
    this.slots.set(key, slot);
    return slot;
  }

  private getOrCreateSegmentSlot(key: string, node: VizSegment3DNode, dashScale: number): SegmentSlot {
    const existing = this.slots.get(key);
    if (existing && existing.kind === "segment3d" && existing.dashed === node.dashed) {
      return existing;
    }
    if (existing) {
      this.disposeSlot(existing);
      this.slots.delete(key);
    }

    const positions = new Float32Array(6);
    const lineDistances = new Float32Array(2);
    const geometry = new THREE.BufferGeometry();
    const posAttr = new THREE.BufferAttribute(positions, 3);
    const distAttr = new THREE.BufferAttribute(lineDistances, 1);
    posAttr.setUsage(THREE.DynamicDrawUsage);
    distAttr.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute("position", posAttr);
    geometry.setAttribute("lineDistance", distAttr);

    const color = new THREE.Color(resolveVizColor(node.color, "dark"));
    const material = node.dashed
      ? new THREE.LineDashedMaterial({
        color,
        dashSize: Math.max(0.08, dashScale * 0.045),
        gapSize: Math.max(0.05, dashScale * 0.03),
        transparent: true,
        opacity: 1,
      })
      : new THREE.LineBasicMaterial({
        color,
        transparent: true,
        opacity: 1,
      });

    const line = new THREE.LineSegments(geometry, material);
    line.renderOrder = 2;
    line.frustumCulled = false;
    this.contentGroup.add(line);
    this.geometryCreations += 1;
    this.materialCreations += 1;

    const slot: SegmentSlot = {
      kind: "segment3d",
      line,
      geometry,
      material,
      positions,
      lineDistances,
      posAttr,
      distAttr,
      dashed: node.dashed,
    };
    this.slots.set(key, slot);
    return slot;
  }

  private getOrCreateVectorSlot(key: string, node: VizVector3DNode, dashScale: number): VectorSlot {
    const existing = this.slots.get(key);
    if (existing && existing.kind === "vector3d" && existing.dashed === node.dashed) {
      return existing;
    }
    if (existing) {
      this.disposeSlot(existing);
      this.slots.delete(key);
    }

    const group = new THREE.Group();
    const positions = new Float32Array(6);
    const lineDistances = new Float32Array(2);
    const shaftGeometry = new THREE.BufferGeometry();
    const posAttr = new THREE.BufferAttribute(positions, 3);
    const distAttr = new THREE.BufferAttribute(lineDistances, 1);
    posAttr.setUsage(THREE.DynamicDrawUsage);
    distAttr.setUsage(THREE.DynamicDrawUsage);
    shaftGeometry.setAttribute("position", posAttr);
    shaftGeometry.setAttribute("lineDistance", distAttr);

    const color = new THREE.Color(resolveVizColor(node.color, "dark"));
    const shaftMaterial = node.dashed
      ? new THREE.LineDashedMaterial({
        color,
        dashSize: Math.max(0.08, dashScale * 0.045),
        gapSize: Math.max(0.05, dashScale * 0.03),
        transparent: true,
        opacity: 1,
      })
      : new THREE.LineBasicMaterial({
        color,
        transparent: true,
        opacity: 1,
      });

    const shaft = new THREE.LineSegments(shaftGeometry, shaftMaterial);
    shaft.renderOrder = 2;
    shaft.frustumCulled = false;

    // 单位高度沿 +Y 朝向的圆锥，运行时仅调整 position / quaternion / scale，不重建几何体
    const headGeometry = new THREE.ConeGeometry(1, 1, VECTOR_HEAD_RADIAL);
    const headMaterial = new THREE.MeshStandardMaterial({
      color,
      emissive: color.clone(),
      emissiveIntensity: 0.22,
      roughness: 0.4,
      metalness: 0.08,
      transparent: true,
      opacity: 1,
    });
    const head = new THREE.Mesh(headGeometry, headMaterial);
    head.renderOrder = 3;

    group.add(shaft, head);
    this.contentGroup.add(group);
    this.geometryCreations += 2;
    this.materialCreations += 2;

    const slot: VectorSlot = {
      kind: "vector3d",
      group,
      shaft,
      shaftGeometry,
      shaftMaterial,
      positions,
      lineDistances,
      posAttr,
      distAttr,
      head,
      headGeometry,
      headMaterial,
      headVertexCount: headGeometry.attributes.position.count,
      dashed: node.dashed,
    };
    this.slots.set(key, slot);
    return slot;
  }

  private disposeSlot(slot: PrimitiveSlot): void {
    if (slot.kind === "surface3d") {
      this.contentGroup.remove(slot.mesh);
      slot.geometry.dispose();
      slot.material.dispose();
    } else if (slot.kind === "curve3d") {
      this.contentGroup.remove(slot.line);
      slot.geometry.dispose();
      slot.material.dispose();
    } else if (slot.kind === "point3d") {
      this.contentGroup.remove(slot.mesh);
      slot.geometry.dispose();
      slot.material.dispose();
    } else if (slot.kind === "segment3d") {
      this.contentGroup.remove(slot.line);
      slot.geometry.dispose();
      slot.material.dispose();
    } else {
      this.contentGroup.remove(slot.group);
      slot.shaftGeometry.dispose();
      slot.shaftMaterial.dispose();
      slot.headGeometry.dispose();
      slot.headMaterial.dispose();
    }
  }

  /**
   * 依据当前运行态（`t` / `params` / `activeStep` / `hiddenLayers`）原地更新 3D 场景几何。
   * 复用已有 `BufferGeometry` 与 `Float32Array`，不重建网格。
   */
  update(state: VizRuntimeState): Space3DUpdateResult {
    if (this.disposed) {
      return { ok: false, error: "3D 场景已销毁" };
    }

    const expanded = expandVizScene<Viz3DPrimitiveNode>(this.sceneDef, state);
    if (!expanded.ok) {
      return { ok: false, error: expanded.error };
    }

    const rootScope: Record<string, number> = Object.create(null) as Record<string, number>;
    for (const param of this.sceneDef.params) {
      const provided = Object.prototype.hasOwnProperty.call(state.params, param.name)
        ? state.params[param.name]!
        : param.value;
      rootScope[param.name] = Number.isFinite(provided) ? provided : param.value;
    }
    rootScope.t = Number.isFinite(state.time) ? state.time : 0;

    const bounds = this.evaluateBounds(rootScope);
    if (!bounds) {
      return { ok: false, error: "3D 坐标轴范围求值无效（要求 min < max）" };
    }
    this.currentBounds = bounds;
    const boundsKey = `${bounds.xMin}:${bounds.xMax}:${bounds.yMin}:${bounds.yMax}:${bounds.zMin}:${bounds.zMax}`;
    if (boundsKey !== this.currentBoundsKey) {
      this.currentBoundsKey = boundsKey;
      this.cameraPreset = this.computeCameraPreset(bounds, rootScope);
      this.rebuildHelpers(bounds);
    }

    const clipLimit = Math.max(
      Math.abs(bounds.xMin),
      Math.abs(bounds.xMax),
      Math.abs(bounds.yMin),
      Math.abs(bounds.yMax),
      Math.abs(bounds.zMin),
      Math.abs(bounds.zMax),
      bounds.radius,
    ) * 25 + 1e4;

    const budget = planVertexBudget(expanded.primitives, VIZ_LIMITS.max3dTotalVertices);

    // 先将现有槽位默认隐藏，本帧命中的槽位再原地激活更新
    for (const slot of this.slots.values()) {
      if (slot.kind === "surface3d") slot.mesh.visible = false;
      else if (slot.kind === "curve3d") slot.line.visible = false;
      else if (slot.kind === "point3d") slot.mesh.visible = false;
      else if (slot.kind === "segment3d") slot.line.visible = false;
      else slot.group.visible = false;
    }
    this.pointLabelAnchors.length = 0;

    const nodeOccurrences = new Map<number, number>();
    let attemptedCount = 0;
    let validCount = 0;
    let totalVertices = 0;
    let surfaceCount = 0;
    let curveCount = 0;
    let pointCount = 0;
    let segmentCount = 0;
    let vectorCount = 0;

    const tmpStart = new THREE.Vector3();
    const tmpEnd = new THREE.Vector3();
    const tmpDir = new THREE.Vector3();

    for (let i = 0; i < expanded.primitives.length; i += 1) {
      const { node, scope } = expanded.primitives[i]!;
      attemptedCount += 1;

      const nodeId = this.getNodeKeyId(node);
      const occ = nodeOccurrences.get(nodeId) ?? 0;
      nodeOccurrences.set(nodeId, occ + 1);
      const slotKey = `${node.kind}:${nodeId}:${occ}`;
      const opacityRaw = node.opacity ? node.opacity.evaluate(scope) : undefined;

      if (node.kind === "surface3d") {
        const planned = budget.surfaceGrids.get(i);
        if (!planned || planned.uSegs < 1 || planned.vSegs < 1) continue;

        const baseCap = this.baselineSurfaceCaps.get(node);
        const capU = Math.max(planned.uSegs, baseCap?.uSegs ?? planned.uSegs);
        const capV = Math.max(planned.vSegs, baseCap?.vSegs ?? planned.vSegs);
        const uSegs = Math.min(planned.uSegs, capU);
        const vSegs = Math.min(planned.vSegs, capV);

        let uMin: number;
        let uMax: number;
        let vMin: number;
        let vMax: number;
        if (node.parametric) {
          uMin = node.uDomain ? node.uDomain[0].evaluate(scope) : 0;
          uMax = node.uDomain ? node.uDomain[1].evaluate(scope) : 1;
          vMin = node.vDomain ? node.vDomain[0].evaluate(scope) : 0;
          vMax = node.vDomain ? node.vDomain[1].evaluate(scope) : 1;
        } else {
          uMin = node.xDomain ? node.xDomain[0].evaluate(scope) : bounds.xMin;
          uMax = node.xDomain ? node.xDomain[1].evaluate(scope) : bounds.xMax;
          vMin = node.yDomain ? node.yDomain[0].evaluate(scope) : bounds.yMin;
          vMax = node.yDomain ? node.yDomain[1].evaluate(scope) : bounds.yMax;
        }
        if (
          !Number.isFinite(uMin) || !Number.isFinite(uMax) || uMax === uMin
          || !Number.isFinite(vMin) || !Number.isFinite(vMax) || vMax === vMin
        ) {
          continue;
        }

        const slot = this.getOrCreateSurfaceSlot(slotKey, node, capU, capV);
        const rows = uSegs + 1;
        const cols = vSegs + 1;
        const usedVerts = rows * cols;
        const evalScope: Record<string, number> = Object.assign(Object.create(null), scope);

        let vi = 0;
        for (let iu = 0; iu < rows; iu += 1) {
          const uVal = uMin + ((uMax - uMin) * iu) / uSegs;
          for (let iv = 0; iv < cols; iv += 1) {
            const vVal = vMin + ((vMax - vMin) * iv) / vSegs;
            let mx: number;
            let my: number;
            let mz: number;
            if (node.parametric) {
              evalScope.u = uVal;
              evalScope.v = vVal;
              mx = node.x!.evaluate(evalScope);
              my = node.y!.evaluate(evalScope);
              mz = node.z.evaluate(evalScope);
            } else {
              evalScope.x = uVal;
              evalScope.y = vVal;
              mx = uVal;
              my = vVal;
              mz = node.z.evaluate(evalScope);
            }

            const pOffset = vi * 3;
            if (
              Number.isFinite(mx) && Number.isFinite(my) && Number.isFinite(mz)
              && Math.abs(mx) <= clipLimit && Math.abs(my) <= clipLimit && Math.abs(mz) <= clipLimit
            ) {
              slot.validMask[vi] = 1;
              slot.positions[pOffset] = mx;
              slot.positions[pOffset + 1] = mz;
              slot.positions[pOffset + 2] = -my;
            } else {
              slot.validMask[vi] = 0;
              slot.positions[pOffset] = 0;
              slot.positions[pOffset + 1] = 0;
              slot.positions[pOffset + 2] = 0;
            }
            vi += 1;
          }
        }

        // 跳过任何含非法/NaN 顶点的三角面，防止黑洞边界或奇点崩坏网格
        let writeIdx = 0;
        for (let iu = 0; iu < uSegs; iu += 1) {
          const row0 = iu * cols;
          const row1 = (iu + 1) * cols;
          for (let iv = 0; iv < vSegs; iv += 1) {
            const a = row0 + iv;
            const b = row1 + iv;
            const c = row1 + iv + 1;
            const d = row0 + iv + 1;
            if (slot.validMask[a] && slot.validMask[b] && slot.validMask[d]) {
              slot.indices[writeIdx++] = a;
              slot.indices[writeIdx++] = b;
              slot.indices[writeIdx++] = d;
            }
            if (slot.validMask[b] && slot.validMask[c] && slot.validMask[d]) {
              slot.indices[writeIdx++] = b;
              slot.indices[writeIdx++] = c;
              slot.indices[writeIdx++] = d;
            }
          }
        }

        if (writeIdx > 0) {
          computeIndexedVertexNormals(slot.positions, slot.indices, writeIdx, usedVerts, slot.normals);
          slot.posAttr.needsUpdate = true;
          slot.normAttr.needsUpdate = true;
          slot.idxAttr.needsUpdate = true;
          slot.geometry.setDrawRange(0, writeIdx);

          const opacity = clampOpacity(opacityRaw, 0.78);
          slot.material.opacity = opacity;
          slot.material.transparent = opacity < 0.999;
          slot.material.depthWrite = opacity >= 0.999;
          slot.mesh.visible = true;

          validCount += 1;
          surfaceCount += 1;
          totalVertices += usedVerts;
        }
        continue;
      }

      if (node.kind === "curve3d") {
        const samples = budget.curveSamples.get(i) ?? 0;
        if (samples < 2) continue;
        const uMin = node.domain[0].evaluate(scope);
        const uMax = node.domain[1].evaluate(scope);
        if (!Number.isFinite(uMin) || !Number.isFinite(uMax) || uMax === uMin) continue;

        const maxSegs = Math.max(1, samples - 1 + (node.closed ? 1 : 0));
        const slot = this.getOrCreateCurveSlot(slotKey, node, maxSegs, bounds.radius);
        const evalScope: Record<string, number> = Object.assign(Object.create(null), scope);

        let writeVert = 0;
        let cumDist = 0;
        let hasPrev = false;
        let prevX = 0;
        let prevY = 0;
        let prevZ = 0;
        let hasFirst = false;
        let firstX = 0;
        let firstY = 0;
        let firstZ = 0;

        const maxDrawableVerts = slot.capSegments * 2;
        const pushSegment = (ax: number, ay: number, az: number, bx: number, by: number, bz: number) => {
          if (writeVert + 2 > maxDrawableVerts) return;
          const segLen = Math.hypot(bx - ax, by - ay, bz - az);
          const o = writeVert * 3;
          slot.positions[o] = ax;
          slot.positions[o + 1] = ay;
          slot.positions[o + 2] = az;
          slot.positions[o + 3] = bx;
          slot.positions[o + 4] = by;
          slot.positions[o + 5] = bz;
          slot.lineDistances[writeVert] = cumDist;
          cumDist += segLen;
          slot.lineDistances[writeVert + 1] = cumDist;
          writeVert += 2;
        };

        for (let s = 0; s < samples; s += 1) {
          const uv = uMin + ((uMax - uMin) * s) / (samples - 1);
          evalScope[node.paramVar] = uv;
          const mx = node.x.evaluate(evalScope);
          const my = node.y.evaluate(evalScope);
          const mz = node.z.evaluate(evalScope);
          if (
            Number.isFinite(mx) && Number.isFinite(my) && Number.isFinite(mz)
            && Math.abs(mx) <= clipLimit && Math.abs(my) <= clipLimit && Math.abs(mz) <= clipLimit
          ) {
            const [tx, ty, tz] = mathToThreeCoords(mx, my, mz);
            if (!hasFirst) {
              hasFirst = true;
              firstX = tx;
              firstY = ty;
              firstZ = tz;
            }
            if (hasPrev) {
              pushSegment(prevX, prevY, prevZ, tx, ty, tz);
            }
            prevX = tx;
            prevY = ty;
            prevZ = tz;
            hasPrev = true;
          } else {
            hasPrev = false;
          }
        }

        if (node.closed && hasPrev && hasFirst) {
          pushSegment(prevX, prevY, prevZ, firstX, firstY, firstZ);
        }

        if (writeVert >= 2) {
          slot.posAttr.needsUpdate = true;
          slot.distAttr.needsUpdate = true;
          slot.geometry.setDrawRange(0, writeVert);
          const opacity = clampOpacity(opacityRaw, 1);
          slot.material.opacity = opacity;
          slot.material.transparent = opacity < 0.999;
          slot.line.visible = true;

          validCount += 1;
          curveCount += 1;
          totalVertices += writeVert;
        }
        continue;
      }

      if (node.kind === "point3d") {
        const mx = node.x.evaluate(scope);
        const my = node.y.evaluate(scope);
        const mz = node.z.evaluate(scope);
        if (
          !Number.isFinite(mx) || !Number.isFinite(my) || !Number.isFinite(mz)
          || Math.abs(mx) > clipLimit || Math.abs(my) > clipLimit || Math.abs(mz) > clipLimit
        ) {
          continue;
        }
        const slot = this.getOrCreatePointSlot(slotKey, node, budget.pointSphereW, budget.pointSphereH);
        const [tx, ty, tz] = mathToThreeCoords(mx, my, mz);
        const r = Math.max(1e-4, Number.isFinite(node.radius) ? node.radius : 0.14);
        slot.mesh.position.set(tx, ty, tz);
        slot.mesh.scale.setScalar(r);
        const opacity = clampOpacity(opacityRaw, 1);
        slot.material.opacity = opacity;
        slot.material.transparent = opacity < 0.999;
        slot.mesh.visible = true;

        if (node.showLabel && node.label) {
          this.pointLabelAnchors.push({
            id: `pt:${slotKey}`,
            kind: "point",
            text: node.label,
            color: resolveVizColor(node.color, "dark"),
            worldPos: new THREE.Vector3(tx, ty + r * 1.4, tz),
          });
        }

        validCount += 1;
        pointCount += 1;
        totalVertices += slot.vertexCount;
        continue;
      }

      if (node.kind === "segment3d") {
        const x1 = node.from[0].evaluate(scope);
        const y1 = node.from[1].evaluate(scope);
        const z1 = node.from[2].evaluate(scope);
        const x2 = node.to[0].evaluate(scope);
        const y2 = node.to[1].evaluate(scope);
        const z2 = node.to[2].evaluate(scope);
        if (
          !Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(z1)
          || !Number.isFinite(x2) || !Number.isFinite(y2) || !Number.isFinite(z2)
        ) {
          continue;
        }
        const slot = this.getOrCreateSegmentSlot(slotKey, node, bounds.radius);
        const [t1x, t1y, t1z] = mathToThreeCoords(x1, y1, z1);
        const [t2x, t2y, t2z] = mathToThreeCoords(x2, y2, z2);
        slot.positions[0] = t1x;
        slot.positions[1] = t1y;
        slot.positions[2] = t1z;
        slot.positions[3] = t2x;
        slot.positions[4] = t2y;
        slot.positions[5] = t2z;
        slot.lineDistances[0] = 0;
        slot.lineDistances[1] = Math.hypot(t2x - t1x, t2y - t1y, t2z - t1z);
        slot.posAttr.needsUpdate = true;
        slot.distAttr.needsUpdate = true;
        const opacity = clampOpacity(opacityRaw, 1);
        slot.material.opacity = opacity;
        slot.material.transparent = opacity < 0.999;
        slot.line.visible = true;

        validCount += 1;
        segmentCount += 1;
        totalVertices += 2;
        continue;
      }

      if (node.kind === "vector3d") {
        const x1 = node.from[0].evaluate(scope);
        const y1 = node.from[1].evaluate(scope);
        const z1 = node.from[2].evaluate(scope);
        let x2: number;
        let y2: number;
        let z2: number;
        if (node.to) {
          x2 = node.to[0].evaluate(scope);
          y2 = node.to[1].evaluate(scope);
          z2 = node.to[2].evaluate(scope);
        } else {
          x2 = x1 + node.dir![0].evaluate(scope);
          y2 = y1 + node.dir![1].evaluate(scope);
          z2 = z1 + node.dir![2].evaluate(scope);
        }
        if (
          !Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(z1)
          || !Number.isFinite(x2) || !Number.isFinite(y2) || !Number.isFinite(z2)
        ) {
          continue;
        }
        mathToThreeVector(x1, y1, z1, tmpStart);
        mathToThreeVector(x2, y2, z2, tmpEnd);
        tmpDir.subVectors(tmpEnd, tmpStart);
        const len = tmpDir.length();
        if (!Number.isFinite(len) || len < 1e-6) continue;
        tmpDir.divideScalar(len);

        const slot = this.getOrCreateVectorSlot(slotKey, node, bounds.radius);
        const headLen = Math.min(len * 0.3, Math.max(bounds.radius * 0.08, 0.16));
        const headRad = headLen * 0.36;
        const shaftLen = Math.max(0, len - headLen);

        const shaftEndX = tmpStart.x + tmpDir.x * shaftLen;
        const shaftEndY = tmpStart.y + tmpDir.y * shaftLen;
        const shaftEndZ = tmpStart.z + tmpDir.z * shaftLen;

        slot.positions[0] = tmpStart.x;
        slot.positions[1] = tmpStart.y;
        slot.positions[2] = tmpStart.z;
        slot.positions[3] = shaftEndX;
        slot.positions[4] = shaftEndY;
        slot.positions[5] = shaftEndZ;
        slot.lineDistances[0] = 0;
        slot.lineDistances[1] = shaftLen;
        slot.posAttr.needsUpdate = true;
        slot.distAttr.needsUpdate = true;

        slot.head.position.set(
          tmpEnd.x - tmpDir.x * (headLen * 0.5),
          tmpEnd.y - tmpDir.y * (headLen * 0.5),
          tmpEnd.z - tmpDir.z * (headLen * 0.5),
        );
        slot.head.quaternion.setFromUnitVectors(UP_AXIS, tmpDir);
        slot.head.scale.set(headRad, headLen, headRad);

        const opacity = clampOpacity(opacityRaw, 1);
        slot.shaftMaterial.opacity = opacity;
        slot.shaftMaterial.transparent = opacity < 0.999;
        slot.headMaterial.opacity = opacity;
        slot.headMaterial.transparent = opacity < 0.999;
        slot.group.visible = true;

        validCount += 1;
        vectorCount += 1;
        totalVertices += 2 + slot.headVertexCount;
      }
    }

    this.lastStats = {
      attemptedCount,
      validCount,
      totalVertices,
      surfaceCount,
      curveCount,
      pointCount,
      segmentCount,
      vectorCount,
      geometryCreations: this.geometryCreations,
      materialCreations: this.materialCreations,
    };

    if (attemptedCount > 0 && validCount === 0) {
      return { ok: false, error: "当前表达式或参数未产出任何有效 3D 图形" };
    }

    return { ok: true, stats: this.lastStats, bounds };
  }

  /** 将三维坐标轴标签与 `<Point>` 标注投影至 2D 屏幕 CSS 像素坐标（供 HTML 覆盖层与导出使用）。 */
  projectLabels(camera: THREE.Camera, width: number, height: number): Space3DProjectedLabel[] {
    if (width <= 0 || height <= 0) return [];
    camera.updateMatrixWorld();
    const out: Space3DProjectedLabel[] = [];
    const projected = new THREE.Vector3();

    const process = (anchors: readonly Space3DLabelAnchor[]) => {
      for (const anchor of anchors) {
        projected.copy(anchor.worldPos).project(camera);
        if (!Number.isFinite(projected.x) || !Number.isFinite(projected.y) || !Number.isFinite(projected.z)) {
          continue;
        }
        if (projected.z < -1 || projected.z > 1) continue;
        const sx = (projected.x * 0.5 + 0.5) * width;
        const sy = (-projected.y * 0.5 + 0.5) * height;
        if (sx < -24 || sx > width + 24 || sy < -20 || sy > height + 20) continue;
        out.push({
          id: anchor.id,
          kind: anchor.kind,
          text: anchor.text,
          color: anchor.color,
          x: sx,
          y: sy,
        });
      }
    };

    process(this.axisLabelAnchors);
    process(this.pointLabelAnchors);
    return out;
  }

  /** 完整释放本场景实例自持的全部 Geometry 与 Material，不影响任何其他内联/弹窗实例。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const slot of this.slots.values()) {
      this.disposeSlot(slot);
    }
    this.slots.clear();
    this.disposeHelpers();
    this.pointLabelAnchors.length = 0;
    this.scene.clear();
  }
}
