export const VIZ_LIMITS = {
  maxSourceChars: 16_000,
  maxStaticNodes: 120,
  maxExprDepth: 32,
  maxExprChars: 1_024,
  maxExprTokens: 256,
  maxExpandedPrimitives: 400,
  maxRepeatIterations: 1_200,
  maxRepeatDepth: 4,
  max2dTotalSamples: 4_000,
  maxCurveSamples: 360,
  max3dTotalVertices: 12_000,
  maxSurfaceGrid: 56,
  maxParams: 12,
  maxSteps: 12,
} as const;

export type VizColorToken =
  | "1"
  | "2"
  | "3"
  | "4"
  | "5"
  | "6"
  | "accent"
  | "danger"
  | "warning"
  | "success"
  | "muted";

export type VizSurfaceMode = "light" | "dark";

export interface CompiledMathExpr {
  readonly source: string;
  readonly freeVars: ReadonlySet<string>;
  readonly depth: number;
  evaluate(scope: Readonly<Record<string, number>>): number;
}

export type VizTuple2Expr = readonly [CompiledMathExpr, CompiledMathExpr];
export type VizTuple3Expr = readonly [CompiledMathExpr, CompiledMathExpr, CompiledMathExpr];

export interface VizParamDef {
  readonly name: string;
  readonly label: string;
  readonly min: number;
  readonly max: number;
  readonly value: number;
  readonly step: number;
  readonly unit?: string;
}

export interface VizStepMeta {
  readonly index: number;
  readonly title: string;
  readonly description?: string;
  readonly mode: "cumulative" | "exclusive";
}

export interface VizLayerMeta {
  readonly id: string;
  readonly label: string;
  readonly color: VizColorToken;
}

export interface VizCommonStyle {
  readonly id?: string;
  readonly color: VizColorToken;
  readonly opacity?: CompiledMathExpr;
  readonly label?: string;
  readonly layer?: string;
  readonly visible?: CompiledMathExpr;
}

export interface VizLetNode {
  readonly kind: "let";
  readonly name: string;
  readonly expr: CompiledMathExpr;
}

export interface VizRepeatNode {
  readonly kind: "repeat";
  readonly loopVar: string;
  readonly count?: CompiledMathExpr;
  readonly from?: CompiledMathExpr;
  readonly to?: CompiledMathExpr;
  readonly step?: CompiledMathExpr;
  readonly children: readonly VizStatementNode[];
}

export interface VizStepNode {
  readonly kind: "step";
  readonly stepIndex: number;
  readonly title: string;
  readonly description?: string;
  readonly mode: "cumulative" | "exclusive";
  readonly children: readonly VizStatementNode[];
}

export interface VizFunction2DNode extends VizCommonStyle {
  readonly kind: "function2d";
  readonly y: CompiledMathExpr;
  readonly domain?: VizTuple2Expr;
  readonly samples: number;
  readonly width: number;
  readonly dashed: boolean;
}

export interface VizCurve2DNode extends VizCommonStyle {
  readonly kind: "curve2d";
  readonly paramVar: string;
  readonly x: CompiledMathExpr;
  readonly y: CompiledMathExpr;
  readonly domain: VizTuple2Expr;
  readonly samples: number;
  readonly width: number;
  readonly dashed: boolean;
  readonly closed: boolean;
}

export interface VizArea2DNode extends VizCommonStyle {
  readonly kind: "area2d";
  readonly y: CompiledMathExpr;
  readonly y0: CompiledMathExpr;
  readonly domain?: VizTuple2Expr;
  readonly samples: number;
  readonly stroke: boolean;
  readonly width: number;
}

export interface VizPoint2DNode extends VizCommonStyle {
  readonly kind: "point2d";
  readonly x: CompiledMathExpr;
  readonly y: CompiledMathExpr;
  readonly radius: number;
  readonly hollow: boolean;
  readonly showLabel: boolean;
  readonly labelOffset?: readonly [number, number];
}

export interface VizSegment2DNode extends VizCommonStyle {
  readonly kind: "segment2d";
  readonly from: VizTuple2Expr;
  readonly to: VizTuple2Expr;
  readonly width: number;
  readonly dashed: boolean;
}

export interface VizVector2DNode extends VizCommonStyle {
  readonly kind: "vector2d";
  readonly from: VizTuple2Expr;
  readonly to?: VizTuple2Expr;
  readonly dir?: VizTuple2Expr;
  readonly width: number;
  readonly dashed: boolean;
}

export interface VizText2DNode extends VizCommonStyle {
  readonly kind: "text2d";
  readonly x: CompiledMathExpr;
  readonly y: CompiledMathExpr;
  readonly text: string;
  readonly size: number;
  readonly align: "left" | "center" | "right";
  readonly baseline: "top" | "middle" | "bottom";
}

export interface VizSurface3DNode extends VizCommonStyle {
  readonly kind: "surface3d";
  readonly parametric: boolean;
  readonly x?: CompiledMathExpr;
  readonly y?: CompiledMathExpr;
  readonly z: CompiledMathExpr;
  readonly uDomain?: VizTuple2Expr;
  readonly vDomain?: VizTuple2Expr;
  readonly xDomain?: VizTuple2Expr;
  readonly yDomain?: VizTuple2Expr;
  readonly uSegments: number;
  readonly vSegments: number;
  readonly wireframe: boolean;
  readonly doubleSided: boolean;
}

export interface VizCurve3DNode extends VizCommonStyle {
  readonly kind: "curve3d";
  readonly paramVar: string;
  readonly x: CompiledMathExpr;
  readonly y: CompiledMathExpr;
  readonly z: CompiledMathExpr;
  readonly domain: VizTuple2Expr;
  readonly samples: number;
  readonly width: number;
  readonly dashed: boolean;
  readonly closed: boolean;
}

export interface VizPoint3DNode extends VizCommonStyle {
  readonly kind: "point3d";
  readonly x: CompiledMathExpr;
  readonly y: CompiledMathExpr;
  readonly z: CompiledMathExpr;
  readonly radius: number;
  readonly showLabel: boolean;
}

export interface VizSegment3DNode extends VizCommonStyle {
  readonly kind: "segment3d";
  readonly from: VizTuple3Expr;
  readonly to: VizTuple3Expr;
  readonly width: number;
  readonly dashed: boolean;
}

export interface VizVector3DNode extends VizCommonStyle {
  readonly kind: "vector3d";
  readonly from: VizTuple3Expr;
  readonly to?: VizTuple3Expr;
  readonly dir?: VizTuple3Expr;
  readonly width: number;
  readonly dashed: boolean;
}

export type Viz2DPrimitiveNode =
  | VizFunction2DNode
  | VizCurve2DNode
  | VizArea2DNode
  | VizPoint2DNode
  | VizSegment2DNode
  | VizVector2DNode
  | VizText2DNode;

export type Viz3DPrimitiveNode =
  | VizSurface3DNode
  | VizCurve3DNode
  | VizPoint3DNode
  | VizSegment3DNode
  | VizVector3DNode;

export type VizPrimitiveNode = Viz2DPrimitiveNode | Viz3DPrimitiveNode;

export type VizStatementNode = VizLetNode | VizRepeatNode | VizStepNode | VizPrimitiveNode;

export interface VizSceneBase {
  readonly title?: string;
  readonly grid: boolean;
  readonly axes: boolean;
  readonly legend: boolean;
  readonly duration: number;
  readonly speed: number;
  readonly loop: boolean;
  readonly usesTime: boolean;
  readonly params: readonly VizParamDef[];
  readonly steps: readonly VizStepMeta[];
  readonly layers: readonly VizLayerMeta[];
  readonly body: readonly VizStatementNode[];
  readonly staticNodeCount: number;
}

export interface VizSpace2DScene extends VizSceneBase {
  readonly kind: "space2d";
  readonly xDomain: VizTuple2Expr;
  readonly yDomain: VizTuple2Expr;
  readonly xLabel: string;
  readonly yLabel: string;
  readonly aspect: "auto" | "equal";
  readonly padding?: number;
}

export interface VizSpace3DScene extends VizSceneBase {
  readonly kind: "space3d";
  readonly xDomain: VizTuple2Expr;
  readonly yDomain: VizTuple2Expr;
  readonly zDomain: VizTuple2Expr;
  readonly xLabel: string;
  readonly yLabel: string;
  readonly zLabel: string;
  readonly camera?: VizTuple3Expr;
  readonly target?: VizTuple3Expr;
  readonly autoRotate: boolean;
}

export type VizScene = VizSpace2DScene | VizSpace3DScene;

export type VizParseResult =
  | { readonly ok: true; readonly scene: VizScene }
  | { readonly ok: false; readonly error: string };

export interface VizExpandedPrimitive<T extends VizPrimitiveNode = VizPrimitiveNode> {
  readonly node: T;
  readonly scope: Readonly<Record<string, number>>;
  readonly layerId?: string;
}

export type VizExpandResult<T extends VizPrimitiveNode = VizPrimitiveNode> =
  | { readonly ok: true; readonly primitives: readonly VizExpandedPrimitive<T>[] }
  | { readonly ok: false; readonly error: string };

export interface VizRuntimeState {
  readonly time: number;
  readonly params: Readonly<Record<string, number>>;
  readonly activeStep: number;
  readonly hiddenLayers: ReadonlySet<string>;
}
