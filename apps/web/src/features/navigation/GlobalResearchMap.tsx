import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";
import { Link } from "react-router-dom";
import {
  PROJECT_COLOR_ROLES,
  resolveResearchNodeKind,
  type ResearchGraphObservation,
  type ResearchGraphObservationConnectivity,
  type ResearchGraphObservationNode,
  type ResearchNodeKind,
  type ResearchPermanentEdgeKind,
} from "@clew/capture-contracts";
import { stableNodePath } from "../../app/paths";
import { Button } from "../../components/ui";
import { fitViewBoxToPoints, screenBoundedUserFontSize, screenPointToSvgPoint, svgPointFromClient, type SvgScreenMatrix, type MapPoint as GraphPoint } from "./research-map-geometry";
import { DEFAULT_MAP_PHYSICS, type MapPhysicsSettings } from "./research-map-physics";
import { useResearchMapPhysics } from "./useResearchMapPhysics";
import { type MapSearchScene } from "./research-map-ui-state";
import { focusResearchMapObservation, parentChildLineageNodeIds, researchMapRootMarkerNodeIds } from "./research-map-observation";
import { placeResearchMapLabels } from "./research-map-labels";
import { type ResearchMapFilterState } from "./research-map-filters";
import { ResearchMapNodeLabelStack } from "./ResearchMapNodeLabelStack";

interface ViewBoxState {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface DragState {
  pointerId: number;
  clientX: number;
  clientY: number;
  startSvg: GraphPoint;
  screenMatrix: SvgScreenMatrix;
  viewBox: ViewBoxState;
  moved: boolean;
}

interface NodeDragState {
  pointerId: number;
  nodeId: string;
  grabOffset: GraphPoint;
  lastSvg: GraphPoint;
  moved: boolean;
}

const KEYBOARD_NUDGE_STEP = 12;
const TITLE_SCREEN_PIXELS = 12;

export function computeMapZoomBounds(worldWidth: number, aspectRatio = 1): { minWidth: number; maxWidth: number } {
  const safeWorldWidth = Number.isFinite(worldWidth) && worldWidth > 0 ? worldWidth : 320;
  const safeAspect = Number.isFinite(aspectRatio) && aspectRatio > 0 ? clamp(aspectRatio, 0.35, 3.2) : 1;
  const minFloor = Math.max(48, Math.min(Math.round(72 * Math.max(1, safeAspect)), Math.round(safeWorldWidth * 0.3)));
  const minWidth = clamp(Math.round(safeWorldWidth * 0.2), minFloor, 420);
  const overviewMarginFactor = safeAspect < 1 ? Math.max(1.5, 1.35 / safeAspect) : 1.5;
  const maxWidth = Math.max(
    Math.round(safeWorldWidth * overviewMarginFactor),
    Math.min(1_440, Math.round(safeWorldWidth * 2.5)),
    Math.round(minWidth * 2),
  );
  return { minWidth, maxWidth };
}

function nodeKindFor(summary: ResearchGraphObservationNode): ResearchNodeKind {
  return summary.nodeKind ?? resolveResearchNodeKind(summary.node);
}

function nodeKindLabel(kind: ResearchNodeKind): string {
  if (kind === "fork") return "分支节点";
  if (kind === "divergent") return "发散节点";
  if (kind === "focus") return "下钻节点";
  return "研究节点";
}

function forkTurnSummary(summary: ResearchGraphObservationNode): string | undefined {
  const turns = summary.forkOrigin?.forkedTurnCount ?? summary.node.forkOrigin?.forkedTurnCount;
  return turns && turns > 0 ? `承接前 ${turns} 轮` : undefined;
}

function nodeStatus(summary: ResearchGraphObservationNode): string {
  const kind = nodeKindFor(summary);
  return [
    summary.projectName ?? "未分类",
    nodeKindLabel(kind),
    kind === "fork" ? forkTurnSummary(summary) : undefined,
    summary.lifecycle === "archived" ? "已归档" : "活跃",
    externalScopePresentation(summary)?.label,
  ].filter(Boolean).join("，");
}

/** 当前范围节点不需要额外标记；范围边界与范围外桥接必须分别向用户说明保留原因。 */
function externalScopePresentation(summary: ResearchGraphObservationNode): { label: string; modifier: "outside-boundary" | "outside-bridge" } | undefined {
  if (summary.scope === "outside-boundary") return { label: "范围边界", modifier: "outside-boundary" };
  if (summary.scope === "outside-bridge") return { label: "范围外桥接", modifier: "outside-bridge" };
  return undefined;
}

function projectColorClass(summary: ResearchGraphObservationNode, prefix = "global-map__node"): string {
  return summary.projectColorRole && PROJECT_COLOR_ROLES.includes(summary.projectColorRole)
    ? `${prefix}--project-${summary.projectColorRole}`
    : "";
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, value));
}

function charVisualUnits(character: string): number {
  return (character.codePointAt(0) ?? 0) > 255 ? 1 : 0.58;
}

/** 将超长节点标题约束为最多两行（窄屏更紧凑），避免 SVG 画布文字溢出视口或遮挡邻近节点。 */
function formatCanvasNodeTitle(label: string, maxUnitsPerLine: number): [string, string | undefined] {
  const trimmed = label.trim();
  if (!trimmed) return ["", undefined];
  const chars = [...trimmed];
  const takeLine = (startIndex: number, budget: number): { text: string; nextIndex: number } => {
    let units = 0;
    let end = startIndex;
    while (end < chars.length) {
      const w = charVisualUnits(chars[end]!);
      if (end > startIndex && units + w > budget) break;
      units += w;
      end += 1;
    }
    return { text: chars.slice(startIndex, end).join(""), nextIndex: end };
  };

  const first = takeLine(0, maxUnitsPerLine);
  if (first.nextIndex >= chars.length) return [first.text, undefined];

  const second = takeLine(first.nextIndex, maxUnitsPerLine);
  if (second.nextIndex >= chars.length) return [first.text, second.text];

  const secondClamped = takeLine(first.nextIndex, Math.max(2, maxUnitsPerLine - 1));
  return [first.text, `${secondClamped.text.trimEnd()}…`];
}

function nodeRadius(_summary: ResearchGraphObservationNode, scale: number, screenUnit: number): number {
  return 7 * clamp(scale, 0.1, 2) * screenUnit;
}

function colorClass(summary: ResearchGraphObservationNode, mode: "project" | "node-type" | "lifecycle", prefix = "global-map__node"): string {
  return mode === "project" ? projectColorClass(summary, prefix) : `${prefix}--color-${mode}`;
}

function straightPath(from: GraphPoint, to: GraphPoint): string { return `M ${from.x} ${from.y} L ${to.x} ${to.y}`; }

function clippedStraightPath(from: GraphPoint, to: GraphPoint, fromRadius: number, toRadius: number, withArrow: boolean, screenUnit: number): string {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.hypot(dx, dy);
  if (distance <= 0) return straightPath(from, to);
  const unit = { x: dx / distance, y: dy / distance };
  const desiredFromTrim = fromRadius + 2 * screenUnit;
  const desiredToTrim = toRadius + (withArrow ? 5 : 2) * screenUnit;
  const trimScale = Math.min(1, Math.max(0, distance - 1) / (desiredFromTrim + desiredToTrim));
  const start = { x: from.x + unit.x * desiredFromTrim * trimScale, y: from.y + unit.y * desiredFromTrim * trimScale };
  const end = { x: to.x - unit.x * desiredToTrim * trimScale, y: to.y - unit.y * desiredToTrim * trimScale };
  return straightPath(start, end);
}

function openArrowPath(from: GraphPoint, to: GraphPoint, fromRadius: number, toRadius: number, screenUnit: number): string | undefined {
  const dx = to.x - from.x, dy = to.y - from.y, length = Math.hypot(dx, dy);
  if (length <= fromRadius + toRadius + 18 * screenUnit) return undefined;
  const ux = dx / length, uy = dy / length;
  const tip = { x: to.x - ux * (toRadius + 5 * screenUnit), y: to.y - uy * (toRadius + 5 * screenUnit) };
  const back = 6 * screenUnit, halfWidth = 2.5 * screenUnit;
  return `M ${tip.x - ux * back - uy * halfWidth} ${tip.y - uy * back + ux * halfWidth} L ${tip.x} ${tip.y} L ${tip.x - ux * back + uy * halfWidth} ${tip.y - uy * back - ux * halfWidth}`;
}

function relationshipName(kind: ResearchPermanentEdgeKind): string {
  if (kind === "fork") return "平行分支";
  return "父子下钻";
}

function connectivityStatus(connectivity: ResearchGraphObservationConnectivity): string | undefined {
  if (connectivity === "focus") return "当前专注";
  if (connectivity === "connected") return "与焦点连通";
  if (connectivity === "unconnected") return "未与焦点连通";
  return undefined;
}

interface GlobalMapVisualEdge {
  id: string;
  fromNodeId: string;
  toNodeId: string;
  kinds: ResearchPermanentEdgeKind[];
  connectivity: ResearchGraphObservationConnectivity;
  directionConsistent: boolean;
  facts: Array<{ kind: ResearchPermanentEdgeKind; fromNodeId: string; toNodeId: string; forkedTurnCount?: number }>;
}

function visualEdgesFor(observation: ResearchGraphObservation): GlobalMapVisualEdge[] {
  const visualEdges = new Map<string, GlobalMapVisualEdge>();
  for (const { edge, connectivity } of observation.edges) {
    if (edge.kind !== "parent-child" && edge.kind !== "fork") continue;
    const key = [edge.fromNodeId, edge.toNodeId].sort().join("::");
    const current = visualEdges.get(key);
    const fact = {
      kind: edge.kind,
      fromNodeId: edge.fromNodeId,
      toNodeId: edge.toNodeId,
      ...(edge.forkMetadata?.forkedTurnCount ? { forkedTurnCount: edge.forkMetadata.forkedTurnCount } : {}),
    };
    if (current) {
      if (!current.kinds.includes(edge.kind)) current.kinds.push(edge.kind);
      current.facts.push(fact);
      current.directionConsistent = current.directionConsistent
        && current.fromNodeId === edge.fromNodeId
        && current.toNodeId === edge.toNodeId;
      if (connectivity === "connected" || (connectivity === "default" && current.connectivity === "unconnected")) {
        current.connectivity = connectivity;
      }
    } else {
      visualEdges.set(key, {
        id: key,
        fromNodeId: edge.fromNodeId,
        toNodeId: edge.toNodeId,
        kinds: [edge.kind],
        connectivity,
        directionConsistent: true,
        facts: [fact],
      });
    }
  }
  return [...visualEdges.values()];
}

interface GlobalResearchMapProps {
  observation: ResearchGraphObservation;
  /** 系统布局始终读取专注裁边前的完整观察；observation 只负责当前显示关系。 */
  baseObservation?: ResearchGraphObservation;
  /** 根节点色标来自筛选前的完整正式图，不能随当前可见投影改变。 */
  rootMarkerNodeIds?: ReadonlySet<string>;
  onFocusNode?: (nodeId: string) => void;
  onExitFocus?: () => void;
  onOpenNode?: (nodeId: string) => void;
  nodeHref?: (nodeId: string) => string;
  filters?: ResearchMapFilterState;
  /** 只有搜索结果定位才提供；普通点图专注不会强制移动用户视口。 */
  revealNodeId?: string;
  /** 每次用户主动点击搜索结果都会变化，同一结果也可在平移后重新居中。 */
  revealRequestId?: number;
  /** 定位动画和焦点转移完成后清除瞬态请求，避免刷新或新 entry 重放。 */
  onRevealHandled?: (nodeId: string, requestId: number) => void;
  search?: MapSearchScene;
  /** 全屏图谱在窄屏可在同一份观察结果上切换画布/列表，不改变 Map Scene。 */
  presentation?: "canvas" | "list";
  /** 沉浸式页面把摘要、专注和关系工具移到边缘工具坞。 */
  immersive?: boolean;
  /** 用户开始操作地图表面时关闭外层悬浮工具。 */
  onSurfaceInteraction?: (restoreToolFocus: boolean) => void;
  showArrows?: boolean;
  nodeScale?: number;
  titleOpacity?: number;
  lineWidth?: number;
  physicsSettings?: Readonly<MapPhysicsSettings>;
  physicsAdjusting?: boolean;
  colorMode?: "project" | "node-type" | "lifecycle";
  layoutResetToken?: number;
  cachedPositions?: ReadonlyMap<string, GraphPoint>;
  onPositionsSettled?: (positions: Map<string, GraphPoint>) => void;
}

export function GlobalResearchMap({
  observation,
  baseObservation,
  rootMarkerNodeIds,
  onFocusNode,
  onExitFocus,
  onOpenNode,
  nodeHref = stableNodePath,
  revealNodeId,
  revealRequestId,
  onRevealHandled,
  search,
  presentation = "canvas",
  immersive = false,
  onSurfaceInteraction,
  showArrows = false,
  nodeScale = 1,
  titleOpacity = .65,
  lineWidth = .7,
  physicsSettings = DEFAULT_MAP_PHYSICS,
  physicsAdjusting = false,
  colorMode = "project",
  layoutResetToken = 0,
  cachedPositions,
  onPositionsSettled,
}: GlobalResearchMapProps) {
  const initialAspectRatioRef = useRef(typeof window === "undefined" ? 16 / 9 : window.innerWidth / Math.max(1, window.innerHeight));
  const [canvasAspectRatio, setCanvasAspectRatio] = useState(initialAspectRatioRef.current);
  const [canvasWidth, setCanvasWidth] = useState(typeof window === "undefined" ? 1280 : window.innerWidth);
  const layoutObservation = baseObservation ?? observation;
  const { positions, framingPositions, active: nodePhysicsActive, engine: physicsEngine, publish: publishPhysics, start: startPhysics } = useResearchMapPhysics(
    layoutObservation,
    physicsSettings,
    observation.focusNodeId,
    layoutResetToken,
    physicsAdjusting,
    cachedPositions,
    onPositionsSettled,
  );
  const persistPositions = positions;
  const horizontalFitPadding = canvasAspectRatio < 1
    ? Math.round(180 / Math.max(0.42, canvasAspectRatio))
    : 180;
  const defaultViewBox = useMemo(
    () => fitViewBoxToPoints(framingPositions.values(), canvasAspectRatio, horizontalFitPadding),
    [canvasAspectRatio, framingPositions, horizontalFitPadding],
  );
  const world = { width: defaultViewBox.width, height: defaultViewBox.height };
  const visibleNodeIds = useMemo(() => new Set(observation.nodes.map((item) => item.node.id)), [observation.nodes]);
  const [viewBox, setViewBox] = useState<ViewBoxState>(defaultViewBox);
  const [dragging, setDragging] = useState(false);
  const [draggingNode, setDraggingNode] = useState(false);
  const dragRef = useRef<DragState | null>(null);
  const nodeDragRef = useRef<NodeDragState | null>(null);
  const lastDragMovedRef = useRef(false);
  const pendingFocusTimer = useRef<number | undefined>(undefined);
  const derivedRootMarkerNodeIds = useMemo(() => researchMapRootMarkerNodeIds(layoutObservation), [layoutObservation]);
  const resolvedRootMarkerNodeIds = rootMarkerNodeIds ?? derivedRootMarkerNodeIds;
  const visualEdges = useMemo(() => {
    if (!observation.focusNodeId) return visualEdgesFor(observation);
    const focusedEdges = new Set(focusResearchMapObservation(layoutObservation, observation.focusNodeId).edges.map(({ edge }) => edge.id));
    return visualEdgesFor({
      ...layoutObservation,
      edges: layoutObservation.edges.map((item) => ({ ...item, connectivity: focusedEdges.has(item.edge.id) ? "connected" : "unconnected" })),
    });
  }, [layoutObservation, observation]);
  const searchMatchIds = useMemo(() => new Set(search?.matchedNodeIds ?? (search?.selectedNodeId ? [search.selectedNodeId] : [])), [search?.matchedNodeIds, search?.selectedNodeId]);
  const hasSearchFeedback = Boolean(search?.matchedNodeIds || search?.selectedNodeId);
  const nodeLabelsById = useMemo(
    () => new Map(observation.nodes.map((summary) => [summary.node.id, summary.label])),
    [observation.nodes],
  );
  const nodeSummariesById = useMemo(
    () => new Map(observation.nodes.map((summary) => [summary.node.id, summary])),
    [observation.nodes],
  );
  const persistPositionsRef = useRef(persistPositions);
  persistPositionsRef.current = persistPositions;
  const [rovingNodeId, setRovingNodeId] = useState(observation.nodes[0]?.node.id ?? "");
  const resolvedRovingNodeId = observation.nodes.some((summary) => summary.node.id === rovingNodeId)
    ? rovingNodeId
    : observation.nodes.find((summary) => summary.node.id === observation.focusNodeId)?.node.id
      ?? observation.nodes[0]?.node.id
      ?? "";
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [keyboardNodeId, setKeyboardNodeId] = useState<string | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const [titleUserFontSize, setTitleUserFontSize] = useState(TITLE_SCREEN_PIXELS);
  const screenUnit = titleUserFontSize / TITLE_SCREEN_PIXELS;
  const updateTitleUserFontSize = useCallback(() => {
    const svg = svgRef.current;
    const matrix = svg && typeof svg.getScreenCTM === "function" ? svg.getScreenCTM() : undefined;
    if (!matrix) return;
    const next = screenBoundedUserFontSize(Math.hypot(matrix.a, matrix.b), TITLE_SCREEN_PIXELS);
    setTitleUserFontSize((current) => Math.abs(current - next) < 0.001 ? current : next);
  }, []);
  const updateCanvasAspectRatio = useCallback(() => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;
    const next = rect.width / rect.height;
    setCanvasAspectRatio((current) => Math.abs(current - next) < 0.001 ? current : next);
    setCanvasWidth((current) => Math.abs(current - rect.width) < 1 ? current : rect.width);
  }, []);
  useLayoutEffect(updateTitleUserFontSize, [updateTitleUserFontSize, viewBox]);
  const previousFramingRef = useRef(framingPositions);
  useLayoutEffect(() => {
    if (previousFramingRef.current === framingPositions) return;
    previousFramingRef.current = framingPositions;
    setViewBox(defaultViewBox);
  }, [defaultViewBox, framingPositions]);
  const previousCanvasAspectRatioRef = useRef(canvasAspectRatio);
  const measuredCanvasRef = useRef(false);
  useLayoutEffect(() => {
    if (Math.abs(previousCanvasAspectRatioRef.current - canvasAspectRatio) < .001) return;
    previousCanvasAspectRatioRef.current = canvasAspectRatio;
    if (!measuredCanvasRef.current) {
      measuredCanvasRef.current = true;
      setViewBox(defaultViewBox);
      return;
    }
    setViewBox((current) => {
      const width = current.height * canvasAspectRatio;
      return { ...current, x: current.x + (current.width - width) / 2, width };
    });
  }, [canvasAspectRatio, defaultViewBox]);
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const update = () => { updateTitleUserFontSize(); updateCanvasAspectRatio(); };
    update();
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(update);
      observer.observe(svg);
      return () => observer.disconnect();
    }
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [updateCanvasAspectRatio, updateTitleUserFontSize]);
  const viewBoxRef = useRef(viewBox);
  viewBoxRef.current = viewBox;
  const canvasNodeRefs = useRef(new Map<string, SVGGElement>());
  const listNodeRefs = useRef(new Map<string, HTMLButtonElement>());
  const lastRevealKey = useRef<string | undefined>(undefined);
  const interactionNodeId = hoveredNodeId ?? keyboardNodeId;
  // 悬停高亮与点击专注使用同一套仅沿 parent-child 遍历的完整树脉络，绝不跨越 fork 虚线。
  const hoverLineage = useMemo(
    () => (interactionNodeId ? parentChildLineageNodeIds(layoutObservation, interactionNodeId) : new Set<string>()),
    [interactionNodeId, layoutObservation],
  );
  const zoomScale = viewBox.width > 0 && Number.isFinite(viewBox.width) ? world.width / viewBox.width : 1;
  const focusedNodeId = observation.focusNodeId;
  const focusSummary = focusedNodeId ? observation.nodes.find((summary) => summary.node.id === focusedNodeId) : undefined;
  const maxLabelUnitsPerLine = canvasWidth < 520 ? 9 : canvasWidth < 800 ? 13 : 18;
  const labelSlotsRef = useRef(new Map<string, number>());
  const labelOffsets = useMemo(() => {
    if (!focusedNodeId) { labelSlotsRef.current.clear(); return new Map<string, GraphPoint>(); }
    const widthOf = (text: string, size: number) => [...text].reduce((sum, character) => sum + charVisualUnits(character) * size, 0);
    const nodes = observation.nodes.filter((summary) => summary.node.id === focusedNodeId || summary.connectivity === "connected")
      .sort((a, b) => Number(b.node.id === focusedNodeId) - Number(a.node.id === focusedNodeId))
      .flatMap((summary) => {
        const point = positions.get(summary.node.id);
        if (!point) return [];
        const annotations = [externalScopePresentation(summary)?.label].filter((label): label is string => Boolean(label));
        const [primaryLine, secondaryLine] = formatCanvasNodeTitle(summary.label, maxLabelUnitsPerLine);
        const titleWidth = Math.max(
          widthOf(primaryLine, titleUserFontSize),
          secondaryLine ? widthOf(secondaryLine, titleUserFontSize) : 0,
        );
        const width = Math.max(titleWidth, ...annotations.map((label) => widthOf(label, titleUserFontSize * 10 / 13)));
        const radius = nodeRadius(summary, nodeScale, screenUnit);
        const titleLinesCount = secondaryLine ? 2 : 1;
        return [{ id: summary.node.id, point, radius, width, height: titleLinesCount * 14 * screenUnit + annotations.length * titleUserFontSize * 1.7, top: radius + 5 * screenUnit }];
      });
    return placeResearchMapLabels(nodes, labelSlotsRef.current, screenUnit);
  }, [focusedNodeId, maxLabelUnitsPerLine, observation.nodes, positions, titleUserFontSize, nodeScale, screenUnit]);

  useEffect(() => {
    if (resolvedRovingNodeId !== rovingNodeId) setRovingNodeId(resolvedRovingNodeId);
  }, [resolvedRovingNodeId, rovingNodeId]);

  const pendingRevealRef = useRef<{ nodeId: string; requestId: number | undefined } | undefined>(undefined);
  const onRevealHandledRef = useRef(onRevealHandled);
  onRevealHandledRef.current = onRevealHandled;
  const positionsRef = useRef(positions);
  positionsRef.current = positions;
  const presentationRef = useRef(presentation);
  presentationRef.current = presentation;
  const revealTargetAvailable = revealNodeId ? visibleNodeIds.has(revealNodeId) : false;

  useEffect(() => {
    if (!revealNodeId) {
      pendingRevealRef.current = undefined;
      return;
    }
    const revealKey = revealRequestId === undefined ? revealNodeId : `${revealNodeId}:${revealRequestId}`;
    if (lastRevealKey.current === revealKey) return;
    // 只有显式搜索定位移动镜头；普通专注始终沿用当前视口。
    const point = persistPositionsRef.current.get(revealNodeId) ?? positionsRef.current.get(revealNodeId);
    if (!point) return;
    lastRevealKey.current = revealKey;
    pendingRevealRef.current = { nodeId: revealNodeId, requestId: revealRequestId };
    const handled = () => {
      pendingRevealRef.current = undefined;
      if (revealRequestId !== undefined) onRevealHandledRef.current?.(revealNodeId, revealRequestId);
    };
    setRovingNodeId(revealNodeId);
    const start = viewBoxRef.current;
    const target = { ...start, x: point.x - start.width / 2, y: point.y - start.height / 2 };
    const focusTarget = () => {
      const refs = presentationRef.current === "list" ? listNodeRefs : canvasNodeRefs;
      refs.current.get(revealNodeId)?.focus();
    };
    if (typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setViewBox(target);
      const frame = requestAnimationFrame(() => {
        focusTarget();
        handled();
      });
      return () => {
        cancelAnimationFrame(frame);
        if (pendingRevealRef.current?.nodeId === revealNodeId && pendingRevealRef.current.requestId === revealRequestId) handled();
      };
    }
    const startedAt = performance.now();
    let frame = 0;
    const animate = (now: number) => {
      const progress = Math.min(1, (now - startedAt) / 220);
      const eased = 1 - (1 - progress) ** 3;
      setViewBox({
        ...start,
        x: start.x + (target.x - start.x) * eased,
        y: start.y + (target.y - start.y) * eased,
      });
      if (progress < 1) frame = requestAnimationFrame(animate);
      else {
        focusTarget();
        handled();
      }
    };
    frame = requestAnimationFrame(animate);
    return () => {
      cancelAnimationFrame(frame);
      if (pendingRevealRef.current?.nodeId === revealNodeId && pendingRevealRef.current.requestId === revealRequestId) handled();
    };
  }, [revealNodeId, revealRequestId, revealTargetAvailable]);

  const finishNodeDrag = useCallback((cancelled: boolean) => {
    const drag = nodeDragRef.current;
    if (!drag) return;
    nodeDragRef.current = null;
    setDraggingNode(false);
    if (cancelled) lastDragMovedRef.current = false;
    if (drag.moved) { physicsEngine.release(cancelled); publishPhysics(); startPhysics(); }
  }, [physicsEngine, publishPhysics, startPhysics]);

  const toSvgPoint = useCallback((clientX: number, clientY: number): GraphPoint | undefined => {
    const svg = svgRef.current;
    return svg ? svgPointFromClient(svg, clientX, clientY) : undefined;
  }, []);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      const drag = nodeDragRef.current;
      if (event.key !== "Escape" || event.defaultPrevented || !drag) return;
      event.preventDefault();
      finishNodeDrag(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [finishNodeDrag]);

  const selectNode = useCallback((nodeId: string) => {
    onFocusNode?.(nodeId);
  }, [onFocusNode]);

  const resetOverview = useCallback(() => {
    setViewBox(defaultViewBox);
    if (focusedNodeId) onExitFocus?.();
  }, [defaultViewBox, focusedNodeId, onExitFocus]);

  const cancelPendingFocus = useCallback(() => {
    if (pendingFocusTimer.current !== undefined) window.clearTimeout(pendingFocusTimer.current);
    pendingFocusTimer.current = undefined;
  }, []);

  useEffect(() => cancelPendingFocus, [cancelPendingFocus]);

  const selectCanvasNode = useCallback((nodeId: string, event: ReactMouseEvent<SVGGElement>) => {
    // SVG 双击会先派发两次 click。短暂延后单击专注，避免“打开正文”额外制造一层 focus history entry。
    if (event.detail === 0) {
      selectNode(nodeId);
      return;
    }
    cancelPendingFocus();
    pendingFocusTimer.current = window.setTimeout(() => {
      pendingFocusTimer.current = undefined;
      selectNode(nodeId);
    }, 180);
  }, [cancelPendingFocus, selectNode]);

  const moveFocus = (event: KeyboardEvent, direction: -1 | 1, refs: ReadonlyMap<string, Element>) => {
    event.preventDefault();
    const current = Math.max(0, observation.nodes.findIndex((item) => item.node.id === resolvedRovingNodeId));
    const next = observation.nodes[Math.max(0, Math.min(observation.nodes.length - 1, current + direction))];
    if (!next) return;
    setRovingNodeId(next.node.id);
    requestAnimationFrame(() => (refs.get(next.node.id) as HTMLElement | SVGElement | undefined)?.focus());
  };

  const nudgeNode = (nodeId: string, key: string) => {
    if (nodeDragRef.current) return;
    const start = positions.get(nodeId);
    if (!start) return;
    const delta = { x: 0, y: 0 };
    if (key === "ArrowLeft") delta.x = -KEYBOARD_NUDGE_STEP;
    if (key === "ArrowRight") delta.x = KEYBOARD_NUDGE_STEP;
    if (key === "ArrowUp") delta.y = -KEYBOARD_NUDGE_STEP;
    if (key === "ArrowDown") delta.y = KEYBOARD_NUDGE_STEP;
    physicsEngine.beginDrag(nodeId);
    physicsEngine.hold(nodeId, { x: start.x + delta.x, y: start.y + delta.y });
    physicsEngine.release();
    publishPhysics();
    startPhysics();
  };

  const handleKey = (event: KeyboardEvent, nodeId: string, refs: ReadonlyMap<string, Element>) => {
    if (event.shiftKey && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
      event.preventDefault();
      nudgeNode(nodeId, event.key);
      return;
    }
    if (event.key === "ArrowRight" || event.key === "ArrowDown") moveFocus(event, 1, refs);
    if (event.key === "ArrowLeft" || event.key === "ArrowUp") moveFocus(event, -1, refs);
    if (event.key === "Enter") {
      event.preventDefault();
      cancelPendingFocus();
      onOpenNode?.(nodeId);
    }
    if (event.key === " ") {
      event.preventDefault();
      selectNode(nodeId);
    }
  };

  const zoomAt = useCallback((factor: number, centerX: number, centerY: number) => {
    setViewBox((current) => {
      const aspectRatio = current.height > 0 && current.width > 0 ? current.width / current.height : 1;
      const { minWidth, maxWidth } = computeMapZoomBounds(world.width, aspectRatio);
      const safeCurrentWidth = current.width > 0 ? current.width : Math.max(minWidth, world.width);
      const safeCurrentHeight = current.height > 0 ? current.height : safeCurrentWidth / Math.max(0.1, aspectRatio);
      const width = clamp(safeCurrentWidth * factor, minWidth, maxWidth);
      const height = width * (safeCurrentHeight / safeCurrentWidth);
      const ratioX = (centerX - current.x) / safeCurrentWidth;
      const ratioY = (centerY - current.y) / safeCurrentHeight;
      return {
        x: centerX - width * ratioX,
        y: centerY - height * ratioY,
        width,
        height,
      };
    });
  }, [world.width]);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      const center = svgPointFromClient(svg, event.clientX, event.clientY);
      if (center) zoomAt(event.deltaY > 0 ? 1.12 : 0.88, center.x, center.y);
    };
    svg.addEventListener("wheel", handleWheel, { passive: false });
    return () => svg.removeEventListener("wheel", handleWheel);
  }, [zoomAt]);

  const startPan = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || (event.target as Element).closest("[data-node-id], button, a")) return;
    const svg = svgRef.current;
    const matrix = svg && typeof svg.getScreenCTM === "function" ? svg.getScreenCTM() : undefined;
    if (!matrix) return;
    const screenMatrix = { a: matrix.a, b: matrix.b, c: matrix.c, d: matrix.d, e: matrix.e, f: matrix.f };
    const startSvg = screenPointToSvgPoint(screenMatrix, { x: event.clientX, y: event.clientY });
    if (!startSvg) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY, startSvg, screenMatrix, viewBox, moved: false };
    setDragging(true);
  };

  const continuePan = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const currentSvg = screenPointToSvgPoint(drag.screenMatrix, { x: event.clientX, y: event.clientY });
    if (!currentSvg) return;
    drag.moved = drag.moved || Math.hypot(event.clientX - drag.clientX, event.clientY - drag.clientY) > 3;
    if (!drag.moved) return;
    setViewBox({
      ...drag.viewBox,
      x: drag.viewBox.x - (currentSvg.x - drag.startSvg.x),
      y: drag.viewBox.y - (currentSvg.y - drag.startSvg.y),
    });
  };

  const endPan = (event: ReactPointerEvent<HTMLDivElement>) => {
    // 子元素（节点拖动）的 pointerup 会冒泡到这里；没有进行中的平移时直接忽略。
    if (!dragRef.current || dragRef.current.pointerId !== event.pointerId) return;
    const wasClick = !dragRef.current.moved;
    dragRef.current = null;
    setDragging(false);
    const target = event.currentTarget;
    if (typeof target.hasPointerCapture === "function" && target.hasPointerCapture(event.pointerId)) {
      target.releasePointerCapture(event.pointerId);
    }
    if (wasClick && focusedNodeId) onExitFocus?.();
  };

  return (
    <section
      className={["global-map", immersive ? "global-map--immersive" : "", `global-map--presentation-${presentation}`].filter(Boolean).join(" ")}
      style={{ "--global-map-title-opacity": titleOpacity, "--global-map-line-width": `${lineWidth}px` } as React.CSSProperties}
      aria-labelledby="global-map-title"
    >
      {!immersive ? (
        <div className="global-map__summary" aria-label="地图摘要">
          <span><strong>{observation.nodes.length}</strong> 个节点</span>
          <span><strong>{observation.edges.length}</strong> 条关系</span>
          <span><strong>{observation.nodes.filter((item) => item.lifecycle === "archived").length}</strong> 个已归档</span>
        </div>
      ) : null}

      {!immersive && focusSummary ? (
        <div className="global-map__focus-controls" aria-label="专注地图操作">
          <p>正在专注：<strong>{focusSummary.label}</strong>。当前树脉络保持清晰，其余节点留在原位置。</p>
          <Button variant="secondary" size="sm" onClick={onExitFocus}>退出专注</Button>
        </div>
      ) : null}

      <div
        className={`global-map__canvas${dragging ? " global-map__canvas--dragging" : ""}`}
        data-testid="global-map-canvas"
        data-entry-animation={nodePhysicsActive ? "running" : "complete"}
        data-focus-orchestration="complete"
        data-node-physics={nodePhysicsActive ? "active" : "idle"}
        data-node-dragging={draggingNode ? "true" : undefined}
        onPointerDownCapture={(event) => {
          if ((event.target as Element).closest(".global-map__zoom-controls")) return;
          onSurfaceInteraction?.(!(event.target as Element).closest("[data-node-id], button, a[href]"));
        }}
        onPointerDown={startPan}
        onPointerMove={continuePan}
        onPointerUp={endPan}
        onPointerCancel={endPan}
      >
        <h2 id="global-map-title" className="global-map__view-title">全部研究节点</h2>
        <div className="global-map__zoom-controls" role="group" aria-label="地图缩放">
          <button type="button" className="global-map__overview-btn" onClick={resetOverview}>回到总览</button>
          <span className="global-map__zoom-divider" aria-hidden="true" />
          <button type="button" aria-label="缩小地图" onClick={() => zoomAt(1.2, viewBox.x + viewBox.width / 2, viewBox.y + viewBox.height / 2)}>−</button>
          <output aria-live="polite" aria-label="当前缩放比例">{Math.round(zoomScale * 100)}%</output>
          <button type="button" aria-label="放大地图" onClick={() => zoomAt(0.82, viewBox.x + viewBox.width / 2, viewBox.y + viewBox.height / 2)}>+</button>
        </div>
        <svg
          ref={svgRef}
          role="group"
          aria-label="跨会话研究关系画布"
          className={zoomScale < 0.72 ? "global-map__viewport--zoomed-out" : ""}
          viewBox={`${viewBox.x} ${viewBox.y} ${viewBox.width} ${viewBox.height}`}
        >
          <rect className="global-map__pan-surface" x={viewBox.x} y={viewBox.y} width={viewBox.width} height={viewBox.height} />
          {visualEdges.map(({ id, fromNodeId, toNodeId, kinds, connectivity, directionConsistent, facts }) => {
            const growth = focusedNodeId && connectivity === "connected"
              ? facts.find((fact) => fact.kind === "parent-child")
              : undefined;
            const drawnFrom = growth?.fromNodeId ?? fromNodeId;
            const drawnTo = growth?.toNodeId ?? toNodeId;
            const from = positions.get(drawnFrom);
            const to = positions.get(drawnTo);
            if (!from || !to) return null;
            const isParentChildEdge = kinds.includes("parent-child");
            // 悬停高亮只沿 parent-child 实线遍历，绝不跨越 fork 虚线。
            const emphasized = Boolean(
              interactionNodeId
              && isParentChildEdge
              && hoverLineage.has(fromNodeId)
              && hoverLineage.has(toNodeId),
            );
            const edgeClasses = [
              "global-map__edge",
              ...kinds.map((kind) => `global-map__edge--${kind}`),
              `global-map__edge--${connectivity}`,
              interactionNodeId
                ? (emphasized ? "global-map__edge--emphasized" : focusedNodeId && connectivity === "connected" ? "" : "global-map__edge--muted")
                : "",
            ].filter(Boolean).join(" ");
            const directionDescription = facts.map((fact) => {
              const factFrom = nodeLabelsById.get(fact.fromNodeId) ?? fact.fromNodeId;
              const factTo = nodeLabelsById.get(fact.toNodeId) ?? fact.toNodeId;
              const suffix = fact.kind === "fork" && fact.forkedTurnCount ? `（承接前 ${fact.forkedTurnCount} 轮）` : "";
              return `${relationshipName(fact.kind)}：${factFrom} 指向 ${factTo}${suffix}`;
            }).join("；");
            const showDirection = Boolean(growth) || (showArrows && directionConsistent);
            const fromSummary = nodeSummariesById.get(drawnFrom);
            const toSummary = nodeSummariesById.get(drawnTo);
            const fromRadius = fromSummary ? nodeRadius(fromSummary, nodeScale, screenUnit) : 7 * nodeScale * screenUnit;
            const toRadius = toSummary ? nodeRadius(toSummary, nodeScale, screenUnit) : 7 * nodeScale * screenUnit;
            const arrowPath = showDirection ? openArrowPath(from, to, fromRadius, toRadius, screenUnit) : undefined;
            const edgePath = clippedStraightPath(
              from,
              to,
              fromRadius,
              toRadius,
              Boolean(arrowPath),
              screenUnit,
            );
            return (
              <g
                key={id}
                data-connection-id={id}
                role="img"
                aria-label={`${directionDescription}，${connectivity === "connected" ? "当前专注脉络" : connectivity === "unconnected" ? "当前未连通" : "全局关系"}`}
              >
                <title>{directionDescription}</title>
                <path data-edge-kind={kinds.join(" ")} className={edgeClasses} d={edgePath} vectorEffect="non-scaling-stroke" />
                {arrowPath ? <path aria-hidden="true" className={`${edgeClasses} global-map__edge-arrow`} d={arrowPath} vectorEffect="non-scaling-stroke" /> : null}
              </g>
            );
          })}
          {observation.nodes.map((summary) => {
            const position = positions.get(summary.node.id);
            if (!position) return null; // New particles are synchronized before the next paint.
            const radius = nodeRadius(summary, nodeScale, screenUnit);
            const ringScale = clamp(nodeScale, 0.1, 2) * screenUnit;
            const labelOffset = labelOffsets.get(summary.node.id);
            const rootNode = resolvedRootMarkerNodeIds.has(summary.node.id);
            const kind = nodeKindFor(summary);
            const isFork = kind === "fork";
            const current = summary.node.id === resolvedRovingNodeId;
            const externalScope = externalScopePresentation(summary);
            const interactionClass = interactionNodeId
              ? summary.node.id === interactionNodeId
                ? "global-map__node--emphasized"
                : hoverLineage.has(summary.node.id)
                  ? "global-map__node--neighbor"
                  : focusedNodeId && summary.connectivity === "connected"
                    ? ""
                    : "global-map__node--muted"
              : "";
            const searchClass = hasSearchFeedback
              ? searchMatchIds.has(summary.node.id) ? "global-map__node--search-match" : "global-map__node--search-muted"
              : "";
            const classes = [
              "global-map__node",
              `global-map__node--${summary.role}`,
              `global-map__node--kind-${kind}`,
              isFork ? "global-map__node--fork" : "",
              `global-map__node--${summary.lifecycle}`,
              `global-map__node--${summary.connectivity}`,
              rootNode ? "global-map__node--root" : "",
              externalScope ? `global-map__node--${externalScope.modifier}` : "",
              colorClass(summary, colorMode),
              interactionClass,
              searchClass,
              search?.selectedNodeId === summary.node.id ? "global-map__node--search-selected" : "",
              focusedNodeId === summary.node.id ? "global-map__node--selected" : "",
            ].filter(Boolean).join(" ");
            return (
              <g
                key={summary.node.id}
                data-node-id={summary.node.id}
                data-node-kind={kind}
                data-layout-x={position.x}
                data-layout-y={position.y}
                data-root-node={rootNode ? "true" : undefined}
                ref={(element) => { if (element) canvasNodeRefs.current.set(summary.node.id, element); else canvasNodeRefs.current.delete(summary.node.id); }}
                className={classes}
                transform={`translate(${position.x} ${position.y})`}
                role="button"
                tabIndex={current ? 0 : -1}
                aria-pressed={focusedNodeId === summary.node.id}
                aria-label={[summary.label, rootNode ? "根节点" : undefined, nodeStatus(summary), connectivityStatus(summary.connectivity), "单击或 Space 专注", "双击或 Enter 打开"].filter(Boolean).join("，")}
                onFocus={() => { setRovingNodeId(summary.node.id); setKeyboardNodeId(summary.node.id); }}
                onBlur={() => setKeyboardNodeId((nodeId) => nodeId === summary.node.id ? null : nodeId)}
                onPointerEnter={() => setHoveredNodeId(summary.node.id)}
                onPointerLeave={() => setHoveredNodeId((nodeId) => nodeId === summary.node.id ? null : nodeId)}
                onPointerDown={(event) => {
                  if (event.button !== 0) return;
                  event.stopPropagation();
                  const svgPoint = toSvgPoint(event.clientX, event.clientY);
                  const nodePoint = positions.get(summary.node.id);
                  if (!svgPoint || !nodePoint) return;
                  event.currentTarget.setPointerCapture?.(event.pointerId);
                  lastDragMovedRef.current = false;
                  nodeDragRef.current = {
                    pointerId: event.pointerId,
                    nodeId: summary.node.id,
                    grabOffset: { x: svgPoint.x - nodePoint.x, y: svgPoint.y - nodePoint.y },
                    lastSvg: svgPoint,
                    moved: false,
                  };
                }}
                onPointerMove={(event) => {
                  const drag = nodeDragRef.current;
                  if (!drag || drag.pointerId !== event.pointerId) return;
                  const point = toSvgPoint(event.clientX, event.clientY);
                  if (!point || Math.hypot(point.x - drag.lastSvg.x, point.y - drag.lastSvg.y) <= .5) return;
                  if (!drag.moved) {
                    physicsEngine.beginDrag(drag.nodeId);
                    setDraggingNode(true);
                  }
                  drag.moved = true;
                  drag.lastSvg = point;
                  lastDragMovedRef.current = true;
                  physicsEngine.hold(drag.nodeId, { x: point.x - drag.grabOffset.x, y: point.y - drag.grabOffset.y });
                  publishPhysics();
                  startPhysics();
                }}
                onPointerUp={(event) => {
                  event.stopPropagation();
                  if (nodeDragRef.current?.pointerId !== event.pointerId) return;
                  if (event.currentTarget.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
                  finishNodeDrag(false);
                }}
                onPointerCancel={() => finishNodeDrag(true)}
                onClick={(event) => {
                  event.stopPropagation();
                  if (lastDragMovedRef.current) {
                    lastDragMovedRef.current = false;
                    return;
                  }
                  selectCanvasNode(summary.node.id, event);
                }}
                onDoubleClick={() => { cancelPendingFocus(); onOpenNode?.(summary.node.id); }}
                onKeyDown={(event) => { handleKey(event, summary.node.id, canvasNodeRefs.current); }}
              >
                <circle className="global-map__node-hit-area" r={Math.max(radius, 8 * screenUnit)} fill="transparent" />
                <circle className="global-map__node-selection-halo" r={radius + 7 * ringScale} />
                <circle className="global-map__node-focus-ring" r={radius + 10 * ringScale} />
                <circle className="global-map__node-core" r={radius} />
                {rootNode ? <circle className="global-map__root-marker" r={radius + 4.5 * ringScale} aria-hidden="true" /> : null}
                {isFork && nodeScale >= 0.35 ? (
                  <g
                    className="global-map__fork-badge"
                    transform={`translate(${radius + 4.5 * screenUnit} ${-radius - 2.5 * screenUnit}) scale(${screenUnit})`}
                    aria-hidden="true"
                  >
                    <path
                      d="M -1.5 2.8 L -1.5 -2.6 M -1.5 0.5 L 1.6 -1.2 L 1.6 -2.6"
                      fill="none"
                      vectorEffect="non-scaling-stroke"
                    />
                  </g>
                ) : null}
                <title>{summary.label}{rootNode ? "，根节点" : ""}，{nodeStatus(summary)}</title>
                <g className={labelOffset ? "global-map__focus-labels" : undefined} transform={labelOffset ? `translate(${labelOffset.x} ${labelOffset.y})` : undefined}>
                  <ResearchMapNodeLabelStack
                    title={formatCanvasNodeTitle(summary.label, maxLabelUnitsPerLine)}
                    titleFontSize={titleUserFontSize}
                    startY={radius + 16 * screenUnit}
                    scopeLabel={externalScope?.label}
                  />
                </g>
              </g>
            );
          })}
        </svg>
        <p className="global-map__keyboard-hint">拖动画布平移 · 滚轮缩放 · 按住节点拖动整理（周边联动）· Shift+方向键微调 · 单击或 Space 专注 · 双击或 Enter 打开节点</p>
      </div>

      <div className="global-map__list" data-testid="global-map-list" onPointerDownCapture={(event) => onSurfaceInteraction?.(!(event.target as Element).closest("button, a[href]"))}>
        <h2 className="global-map__view-title">全部研究节点</h2>
        <ul>
          {observation.nodes.map((summary) => {
            const externalScope = externalScopePresentation(summary);
            const rootNode = resolvedRootMarkerNodeIds.has(summary.node.id);
            const kind = nodeKindFor(summary);
            const isFork = kind === "fork";
            const turnMeta = isFork ? forkTurnSummary(summary) : undefined;
            return (
              <li key={summary.node.id} className="global-map__list-row">
                <button
                  ref={(element) => { if (element) listNodeRefs.current.set(summary.node.id, element); else listNodeRefs.current.delete(summary.node.id); }}
                  type="button"
                  data-node-kind={kind}
                  className={[
                    "global-map__list-link",
                    `global-map__list-link--${summary.connectivity}`,
                    isFork ? "global-map__list-link--fork" : "",
                    externalScope ? `global-map__list-link--${externalScope.modifier}` : "",
                  ].filter(Boolean).join(" ")}
                  aria-current={focusedNodeId === summary.node.id ? "true" : undefined}
                  aria-pressed={focusedNodeId === summary.node.id}
                  aria-label={[summary.label, rootNode ? "根节点" : undefined, nodeStatus(summary), connectivityStatus(summary.connectivity), "单击或 Space 专注", "Enter 打开"].filter(Boolean).join("，")}
                  onClick={() => { selectNode(summary.node.id); }}
                  onFocus={() => setRovingNodeId(summary.node.id)}
                  onKeyDown={(event) => { handleKey(event, summary.node.id, listNodeRefs.current); }}
                >
                  <span
                    className={[
                      "global-map__list-dot",
                      rootNode ? "global-map__list-dot--root" : "",
                      isFork ? "global-map__list-dot--fork" : "",
                      `global-map__list-dot--kind-${kind}`,
                      `global-map__list-dot--${summary.lifecycle}`,
                      externalScope ? `global-map__list-dot--${externalScope.modifier}` : "",
                      colorClass(summary, colorMode, "global-map__list-dot"),
                    ].filter(Boolean).join(" ")}
                    aria-hidden="true"
                  />
                  <span className="global-map__list-text">
                    <span className="global-map__list-title-row">
                      <strong>{summary.label}</strong>
                      {isFork ? <span className="global-map__fork-pill">⑂ 分支</span> : null}
                    </span>
                    <small>
                      {summary.projectName ?? "未分类"} · {summary.sessionTitle}
                      {rootNode ? " · 根节点" : ""}
                      {turnMeta ? ` · ${turnMeta}` : ""}
                      {summary.lifecycle === "archived" ? " · 已归档" : ""}
                      {summary.connectivity === "focus" ? " · 当前专注" : summary.connectivity === "connected" ? " · 已连通" : summary.connectivity === "unconnected" ? " · 未连通" : ""}
                    </small>
                    {externalScope ? <span className="global-map__scope-badge">{externalScope.label}</span> : null}
                  </span>
                </button>
                <Link
                  className="global-map__list-open"
                  to={nodeHref(summary.node.id)}
                  aria-label={`打开节点：${summary.label}`}
                  onClick={(event) => {
                    if (!onOpenNode || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                    event.preventDefault();
                    cancelPendingFocus();
                    onOpenNode(summary.node.id);
                  }}
                >
                  打开
                </Link>
              </li>
            );
          })}
        </ul>
        <ul className="global-map__relations" data-testid="global-map-relations" aria-label="直接关系">
          {observation.edges
            .filter(({ edge }) => edge.kind === "parent-child" || edge.kind === "fork")
            .map(({ edge, connectivity }) => {
              const from = observation.nodes.find((node) => node.node.id === edge.fromNodeId);
              const to = observation.nodes.find((node) => node.node.id === edge.toNodeId);
              if (!from || !to) return null;
              const type = relationshipName(edge.kind);
              const forkTurnSuffix = edge.kind === "fork" && edge.forkMetadata?.forkedTurnCount
                ? `（承接前 ${edge.forkMetadata.forkedTurnCount} 轮）`
                : "";
              return (
                <li key={edge.id}>
                  <Link
                    className={`global-map__relation-link global-map__relation-link--${edge.kind} global-map__relation-link--${connectivity}`}
                    to={nodeHref(to.node.id)}
                    onClick={(event) => {
                      if (!onOpenNode || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                      event.preventDefault();
                      cancelPendingFocus();
                      onOpenNode(to.node.id);
                    }}
                    aria-label={`${type}：${from.label} 指向 ${to.label}${forkTurnSuffix}`}
                  >
                    <span className={`global-map__relation-tag global-map__relation-tag--${edge.kind}`}>{type}</span>
                    <span className="global-map__relation-path">{from.label} → {to.label}{forkTurnSuffix}{connectivity === "unconnected" ? "（未连通）" : ""}</span>
                  </Link>
                </li>
              );
            })}
        </ul>
        <p className="global-map__keyboard-hint">上下方向键移动 · 单击或 Space 专注 · Enter 打开节点</p>
      </div>

      {!immersive ? (
        <div className="global-map__legend" aria-label="地图图例">
          <span><i className="global-map__legend-node" aria-hidden="true" />普通节点</span>
          <span><i className="global-map__legend-root" aria-hidden="true" />根节点</span>
          <span><i className="global-map__legend-fork" aria-hidden="true" />分支节点</span>
          <span><i className="global-map__legend-line" aria-hidden="true" />父子下钻</span>
          <span><i className="global-map__legend-line global-map__legend-line--fork" aria-hidden="true" />平行分支</span>
        </div>
      ) : null}
    </section>
  );
}
