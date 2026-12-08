import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import {
  resolveResearchNodeKind,
  type ProjectRecord,
  type ResearchGraphObservation,
  type ResearchSearchMatch,
} from "@clew/capture-contracts";
import { apiErrorCopy, isUnauthorized } from "../../api/errors";
import { stableNodePath } from "../../app/paths";
import {
  isRadialTransitionActive,
  onRadialTransitionIdle,
  resolveMapTriggerOrigin,
  resolveRadialReturnPath,
  runRadialViewTransition,
} from "../../app/radial-view-transition";
import {
  clearCachedMapPositions,
  getCachedMapData,
  setCachedMapObservation,
  setCachedMapPositions,
  setCachedMapProjects,
} from "./map-view-cache";
import { useServices } from "../../app/services";
import { useMediaQuery } from "../../app/useMediaQuery";
import { Icon, type IconName } from "../../components/ui";
import { SessionGate } from "../auth/LocalSession";
import { useRouteFeatureGuide } from "../guides";
import { GlobalResearchMap } from "./GlobalResearchMap";
import { ResearchMapFilters } from "./ResearchMapFilters";
import { ResearchMapSearch } from "./ResearchMapSearch";
import {
  loadMapVisualSettings,
  ResearchMapVisualSettings,
  saveMapVisualSettings,
  type MapVisualSettings,
} from "./ResearchMapVisualSettings";
import { consumeMapEntryIntent } from "./map-entry-intent";
import {
  filterResearchMapObservation,
  focusResearchMapObservation,
  researchMapRootMarkerNodeIds,
  withResearchMapIsolates,
  withResearchMapRevealTarget,
} from "./research-map-observation";
import { researchSearchMatchTarget } from "./research-search-navigation";
import { type MapSearchScene } from "./research-map-ui-state";
import {
  DEFAULT_RESEARCH_MAP_FILTER_STATE,
  isDefaultResearchMapFilterState,
  reconcileResearchMapFilterProjects,
  serializeResearchMapFilters,
  type ResearchMapFilterState,
} from "./research-map-filters";

type MapTool = "search" | "filters" | "visual";
type MapPresentation = "canvas" | "list";

function MapStateChrome({ onBack }: { onBack: () => void }) {
  return (
    <>
      <header className="map-landing__heading">
        <h1 className="map-landing__title">研究图谱</h1>
      </header>
      <nav className="map-tool-dock" aria-label="研究图谱工具">
        <button type="button" className="map-tool-button" aria-label="搜索研究内容" title="搜索研究内容" disabled>
          <Icon name="search" size={16} />
        </button>
        <button type="button" className="map-tool-button" aria-label="筛选地图" title="筛选地图" disabled>
          <Icon name="filter" size={16} />
        </button>
        <button type="button" className="map-tool-button" aria-label="图谱呈现与布局" title="图谱呈现与布局" disabled>
          <Icon name="sliders" size={16} />
        </button>
      </nav>
      <button
        type="button"
        className="map-return-button"
        data-radial-origin="map"
        aria-label="退出研究图谱"
        title="返回上一页 (Esc)"
        onClick={onBack}
      >
        <Icon name="map-graph" size={16} />
      </button>
    </>
  );
}

/**
 * 稳定 /map 入口消费服务端统一只读全局观察结果。
 * 画布与窄屏列表只替换呈现，不各自请求或重算图范围。
 */
export function ResearchMapLandingPage() {
  const { api } = useServices();
  const location = useLocation();
  const navigate = useNavigate();
  useRouteFeatureGuide("research_map", { waitForRadialIdle: true });
  const { focusNodeId: legacyFocusNodeId } = useParams();
  const entryIntentRef = useRef(consumeMapEntryIntent());
  const [focusNodeId, setFocusNodeId] = useState<string | undefined>(() => (
    legacyFocusNodeId || entryIntentRef.current?.preferFocus ? (legacyFocusNodeId ?? entryIntentRef.current?.nodeId) : undefined
  ));
  const [highlightNodeId] = useState<string | undefined>(() => (
    legacyFocusNodeId ?? entryIntentRef.current?.nodeId
  ));
  const wide = useMediaQuery("(min-width: 900px)");
  const [activeTool, setActiveTool] = useState<MapTool | null>(null);
  const [presentation, setPresentation] = useState<MapPresentation>("canvas");
  const [visualSettings, setVisualSettingsState] = useState<MapVisualSettings>(() => loadMapVisualSettings());
  const setVisualSettings = useCallback((next: MapVisualSettings) => {
    setVisualSettingsState(next);
    saveMapVisualSettings(next);
  }, []);
  const [physicsAdjusting, setPhysicsAdjusting] = useState(false);
  const { showArrows, nodeScale, titleOpacity, lineWidth, physics, colorMode, showIsolates } = visualSettings;
  const [layoutResetToken, setLayoutResetToken] = useState(0);
  const toolButtonRefs = useRef(new Map<MapTool, HTMLButtonElement>());
  const toolPanelRef = useRef<HTMLDivElement>(null);
  const mapEntryKey = "current-map";
  const initialMapCache = useMemo(() => getCachedMapData(api), [api]);
  const [observationEntry, setObservationEntry] = useState<{ entryKey: string; filters: ResearchMapFilterState; value: ResearchGraphObservation } | null>(() =>
    initialMapCache.observation
      ? { entryKey: mapEntryKey, filters: DEFAULT_RESEARCH_MAP_FILTER_STATE, value: initialMapCache.observation }
      : null,
  );
  const [projects, setProjects] = useState<ProjectRecord[] | null>(() => initialMapCache.projects ?? null);
  const [error, setError] = useState<unknown>(null);
  const [projectError, setProjectError] = useState<unknown>(null);
  const [refreshError, setRefreshError] = useState<unknown>(null);
  const [updating, setUpdating] = useState(!initialMapCache.observation);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [filterEntry, setFilterEntry] = useState(() => ({ entryKey: mapEntryKey, value: DEFAULT_RESEARCH_MAP_FILTER_STATE }));
  const filters = filterEntry.value;
  const setFilters = useCallback((next: SetStateAction<ResearchMapFilterState>) => {
    setFilterEntry((current) => {
      const base = current.value;
      return { entryKey: mapEntryKey, value: typeof next === "function" ? next(base) : next };
    });
  }, [mapEntryKey]);
  const serializedFilters = useMemo(() => serializeResearchMapFilters(filters), [filters]);
  const projectsReady = projects !== null;
  const lastValidFiltersRef = useRef<ResearchMapFilterState>(DEFAULT_RESEARCH_MAP_FILTER_STATE);
  const sceneFilters = serializedFilters.valid ? serializedFilters.state : lastValidFiltersRef.current;
  const [searchEntry, setSearchEntry] = useState<{ entryKey: string; value?: MapSearchScene }>({ entryKey: mapEntryKey });
  const search = searchEntry.value;
  const baseObservation = useMemo(() => {
    if (!observationEntry) return null;
    const filtered = filterResearchMapObservation(
      observationEntry.value,
      serializedFilters.valid ? serializedFilters.input : {},
    );
    const revealed = withResearchMapRevealTarget(filtered, observationEntry.value, search?.selectedNodeId);
    return withResearchMapIsolates(revealed, showIsolates, focusNodeId);
  }, [focusNodeId, observationEntry, search?.selectedNodeId, serializedFilters, showIsolates]);
  const observation = useMemo(
    () => baseObservation ? focusResearchMapObservation(baseObservation, focusNodeId) : null,
    [baseObservation, focusNodeId],
  );
  const rootMarkerNodeIds = useMemo(
    () => observationEntry ? researchMapRootMarkerNodeIds(observationEntry.value) : new Set<string>(),
    [observationEntry],
  );
  const forkNodeIds = useMemo(() => {
    const ids = new Set<string>();
    for (const summary of observationEntry?.value.nodes ?? []) {
      const kind = summary.nodeKind ?? resolveResearchNodeKind(summary.node);
      if (kind === "fork") ids.add(summary.node.id);
    }
    return ids;
  }, [observationEntry]);

  const mapBackButtonRef = useRef<HTMLButtonElement | null>(null);
  const closeTool = useCallback((restoreFocus = false) => {
    setActiveTool((current) => {
      if (restoreFocus && current) requestAnimationFrame(() => toolButtonRefs.current.get(current)?.focus());
      return null;
    });
  }, []);

  useEffect(() => {
    if (!activeTool || activeTool === "visual") return;
    const frame = requestAnimationFrame(() => {
      const selector = activeTool === "search"
        ? "input[type='search']"
        : "button, input, a[href]";
      toolPanelRef.current?.querySelector<HTMLElement>(selector)?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [activeTool]);

  const setSceneSearch = useCallback((next: MapSearchScene | undefined) => {
    setSearchEntry({ entryKey: mapEntryKey, value: next });
  }, [mapEntryKey]);

  useEffect(() => {
    if (serializedFilters.valid) lastValidFiltersRef.current = serializedFilters.state;
  }, [serializedFilters]);

  useEffect(() => {
    if (!legacyFocusNodeId) return;
    navigate("/map", { replace: true });
  }, [legacyFocusNodeId, navigate]);

  const pushFocus = useCallback((nodeId: string) => {
    setFocusNodeId(nodeId);
  }, []);

  const revealSequenceRef = useRef(0);
  const [revealRequest, setRevealRequest] = useState<{ nodeId: string; requestId: number } | null>(null);
  useEffect(() => {
    if (!highlightNodeId) return;
    revealSequenceRef.current += 1;
    setRevealRequest({ nodeId: highlightNodeId, requestId: revealSequenceRef.current });
  }, [highlightNodeId]);
  const revealSearchNode = useCallback((nodeId: string) => {
    const next = { query: search?.query ?? "", matchedNodeIds: search?.matchedNodeIds, selectedNodeId: nodeId };
    if (!next.query) return;
    setFocusNodeId(undefined);
    setSceneSearch(next);
    revealSequenceRef.current += 1;
    setRevealRequest({ nodeId, requestId: revealSequenceRef.current });
  }, [search?.matchedNodeIds, search?.query, setSceneSearch]);
  const finishReveal = useCallback((nodeId: string, requestId: number) => {
    setRevealRequest((current) => current?.nodeId === nodeId && current.requestId === requestId ? null : current);
  }, []);

  const exitFocus = useCallback(() => setFocusNodeId(undefined), []);

  const openNode = useCallback((nodeId: string) => {
    navigate(stableNodePath(nodeId), { replace: true });
  }, [navigate]);

  const openSearchMatch = useCallback((nodeId: string, match: ResearchSearchMatch) => {
    const target = researchSearchMatchTarget(nodeId, match);
    navigate(target.path, {
      replace: true,
      state: target.fallback ? { searchLocatorFallback: target.fallback } : undefined,
    });
  }, [navigate]);

  const returnTo = resolveRadialReturnPath("map", location.state, "/map", "/");
  const leaveMap = useCallback(() => {
    const origin = resolveMapTriggerOrigin();
    void runRadialViewTransition({
      ...origin,
      direction: "collapse",
      target: "map",
      backdropColor: "#202426",
      updateDom: () => {
        navigate(returnTo, { replace: true });
      },
    });
  }, [navigate, returnTo]);

  // 统一 Esc 优先级链：关面板 → 取消节点拖拽 → 退出专注 → 离开图谱
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (activeTool) {
        event.preventDefault();
        closeTool(true);
        return;
      }
      if (document.querySelector('[data-node-dragging="true"]')) {
        // 交由 GlobalResearchMap 的 window 监听取消当前拖拽并回弹原位。
        return;
      }
      if (focusNodeId) {
        event.preventDefault();
        exitFocus();
        return;
      }
      event.preventDefault();
      leaveMap();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [activeTool, closeTool, exitFocus, focusNodeId, leaveMap]);

  const toggleTool = useCallback((tool: MapTool) => {
    setActiveTool((current) => current === tool ? null : tool);
  }, []);

  useEffect(() => {
    let stale = false;
    let cancelIdleWait: (() => void) | undefined;
    setProjectError(null);
    const hasCachedProjects = Boolean(getCachedMapData(api).projects);
    const runFetch = () => {
      api.listProjects().then(
        (nextProjects) => {
          if (stale) return;
          const sorted = [...nextProjects].sort((left, right) => left.name.localeCompare(right.name, "zh-CN") || left.id.localeCompare(right.id));
          setCachedMapProjects(api, sorted);
          setProjects(sorted);
          setFilters((current) => reconcileResearchMapFilterProjects(current, sorted.map((project) => project.id)));
        },
        (nextError) => {
          if (!stale) {
            if (!hasCachedProjects) setProjectError(nextError);
            else setRefreshError(nextError);
          }
        },
      );
    };
    if (hasCachedProjects && reloadNonce === 0 && isRadialTransitionActive()) {
      cancelIdleWait = onRadialTransitionIdle(() => {
        if (!stale) runFetch();
      });
    } else {
      runFetch();
    }
    return () => {
      stale = true;
      cancelIdleWait?.();
    };
  }, [api, reloadNonce, setFilters]);

  useEffect(() => {
    if (!projectsReady) {
      setUpdating(false);
      return;
    }
    let stale = false;
    let cancelIdleWait: (() => void) | undefined;
    setError(null);
    setRefreshError(null);
    const hasCachedObservation = Boolean(getCachedMapData(api).observation);
    if (!hasCachedObservation) setUpdating(true);
    const runFetch = () => {
      api.getResearchMap({}).then(
        (observation) => {
          if (!stale) {
            setCachedMapObservation(api, observation);
            setObservationEntry({ entryKey: mapEntryKey, filters: DEFAULT_RESEARCH_MAP_FILTER_STATE, value: observation });
            setRefreshError(null);
            setUpdating(false);
          }
        },
        (error) => {
          if (!stale) {
            if (!hasCachedObservation) setError(error);
            else setRefreshError(error);
            setUpdating(false);
          }
        },
      );
    };
    if (hasCachedObservation && reloadNonce === 0 && isRadialTransitionActive()) {
      cancelIdleWait = onRadialTransitionIdle(() => {
        if (!stale) runFetch();
      });
    } else {
      runFetch();
    }
    return () => {
      stale = true;
      cancelIdleWait?.();
    };
  }, [api, mapEntryKey, projectsReady, reloadNonce]);

  if ((!observation || !projects) && !projectError && !error) {
    return (
      <div className="map-landing map-landing--immersive map-landing--state surface-dark" aria-busy="true" aria-label="正在打开研究图谱">
        <MapStateChrome onBack={leaveMap} />
        <div className="map-landing__loading" role="status">
          <span className="map-landing__loading-dot" aria-hidden="true" />
          <span className="map-landing__loading-text">正在展开研究图谱…</span>
        </div>
      </div>
    );
  }

  const initialError = projectError ?? error;
  if ((!observation || !projects) && initialError) {
    if (isUnauthorized(initialError)) {
      return (
        <div className="map-landing map-landing--immersive map-landing--state surface-dark">
          <MapStateChrome onBack={leaveMap} />
          <div className="map-landing__state-card">
            <SessionGate onConnected={() => setReloadNonce((nonce) => nonce + 1)} />
          </div>
        </div>
      );
    }
    const copy = apiErrorCopy(initialError);
    return (
      <div className="map-landing map-landing--immersive map-landing--state surface-dark">
        <MapStateChrome onBack={leaveMap} />
        <div className="map-landing__state-card">
          <h2 className="page__title">暂时无法打开研究图谱</h2>
          <p className="page__lead">{copy.body}</p>
          <div className="map-landing__error-actions">
            <button type="button" className="clew-ui-btn clew-ui-btn--primary" onClick={() => setReloadNonce((nonce) => nonce + 1)}>
              重试
            </button>
            <Link className="clew-ui-btn clew-ui-btn--secondary" to="/research/new">
              开始新研究
            </Link>
          </div>
        </div>
      </div>
    );
  }

  if (!observation || !projects) return null;

  const filterValidation = serializedFilters.valid ? undefined : serializedFilters.reason;
  const hasFilters = !isDefaultResearchMapFilterState(filters);
  const focusSummary = focusNodeId ? observation.nodes.find((item) => item.node.id === focusNodeId) : undefined;
  const focusIsFork = focusSummary ? (focusSummary.nodeKind ?? resolveResearchNodeKind(focusSummary.node)) === "fork" : false;
  const focusForkTurns = focusSummary?.forkOrigin?.forkedTurnCount ?? focusSummary?.node.forkOrigin?.forkedTurnCount;
  const visibleEdgeCount = (baseObservation ?? observation).edges.filter(({ edge }) => edge.kind === "parent-child" || edge.kind === "fork").length;
  const toolDefinitions: Array<{ tool: MapTool; label: string; icon: IconName; controlsId: string; active?: boolean }> = [
    { tool: "search", label: "搜索研究内容", icon: "search", controlsId: "map-tool-panel", active: Boolean(search?.query) },
    { tool: "filters", label: "筛选地图", icon: "filter", controlsId: "map-tool-panel", active: hasFilters },
    { tool: "visual", label: "图谱呈现与布局", icon: "sliders", controlsId: "map-visual-settings-panel" },
  ];

  const hasAnyWorkspaceNodes = (observationEntry?.value.nodes.length ?? 0) > 0;
  const liveCachedPositions = getCachedMapData(api).positions;

  return (
    <div className="map-landing map-landing--immersive surface-dark">
      <header className="map-landing__heading">
        <h1 className="map-landing__title">研究图谱</h1>
        <span className="map-landing__count">{observation.nodes.length} 个节点 · {visibleEdgeCount} 条关系</span>
      </header>

      <nav className="map-tool-dock" aria-label="研究图谱工具">
        {!wide ? (
          <button
            type="button"
            className="map-presentation-toggle"
            aria-label={presentation === "canvas" ? "切换到节点列表" : "切换到地图画布"}
            title={presentation === "canvas" ? "节点列表" : "地图画布"}
            onClick={() => setPresentation((current) => current === "canvas" ? "list" : "canvas")}
          >
            <Icon name={presentation === "canvas" ? "list" : "map-graph"} size={16} />
          </button>
        ) : null}
        {toolDefinitions.map(({ tool, label, icon, controlsId, active }) => (
          <button
            key={tool}
            type="button"
            ref={(element) => { if (element) toolButtonRefs.current.set(tool, element); else toolButtonRefs.current.delete(tool); }}
            className={`map-tool-button${active ? " map-tool-button--has-state" : ""}`}
            aria-label={label}
            title={label}
            aria-expanded={activeTool === tool}
            aria-controls={controlsId}
            onClick={() => toggleTool(tool)}
          >
            <Icon name={icon} size={16} />
          </button>
        ))}
      </nav>

      <button
        ref={mapBackButtonRef}
        type="button"
        className="map-return-button"
        data-radial-origin="map"
        aria-label="退出研究图谱"
        title="返回上一页 (Esc)"
        onClick={leaveMap}
      >
        <Icon name="map-graph" size={16} />
      </button>

      <p className="map-landing__gesture">拖动画布平移 · 滚轮缩放 · 单击专注 · 双击打开</p>

      {focusSummary ? (
        <div className="map-focus-status" aria-label="当前专注节点">
          <span className="map-focus-status__label">
            正在专注：
            {focusIsFork ? <span className="map-focus-status__fork-badge">⑂ 分支</span> : null}
            <strong>{focusSummary.label}</strong>
            {focusIsFork && focusForkTurns ? <em className="map-focus-status__meta">承接前 {focusForkTurns} 轮</em> : null}
          </span>
          <button type="button" className="map-panel-close" aria-label="退出专注" onClick={exitFocus}>
            <Icon name="close" size={14} />
          </button>
        </div>
      ) : null}

      {updating ? <div className="map-update-status" role="status">正在更新地图…</div> : null}
      {!updating && refreshError ? (
        <div className="map-update-status" role="alert">
          <span>图谱刷新失败，当前显示缓存数据。</span>
          <button type="button" className="btn-ghost btn-ghost--sm" onClick={() => setReloadNonce((nonce) => nonce + 1)}>
            重试
          </button>
        </div>
      ) : null}

      {activeTool === "search" || activeTool === "filters" ? (
        <div
          ref={toolPanelRef}
          id="map-tool-panel"
          className={`map-tool-panel map-tool-panel--${activeTool}`}
          role="region"
          aria-label={toolDefinitions.find((item) => item.tool === activeTool)?.label}
        >
          <div className="map-tool-panel__topline">
            <strong>{toolDefinitions.find((item) => item.tool === activeTool)?.label}</strong>
            <button type="button" className="map-panel-close" aria-label="关闭工具面板" onClick={() => closeTool(true)}>
              <Icon name="close" size={14} />
            </button>
          </div>
          {activeTool === "filters" ? (
            <ResearchMapFilters projects={projects} value={filters} onChange={setFilters} validationMessage={filterValidation} />
          ) : null}
          {activeTool === "search" ? (
            <ResearchMapSearch
              search={search}
              insideNodeIds={observation.nodes.filter((node) => node.scope === "inside-current-filter").map((node) => node.node.id)}
              forkNodeIds={forkNodeIds}
              onSearchChange={setSceneSearch}
              onRevealNode={(nodeId) => { closeTool(false); revealSearchNode(nodeId); }}
              onOpenMatch={openSearchMatch}
            />
          ) : null}
        </div>
      ) : null}

      <ResearchMapVisualSettings
        open={activeTool === "visual"}
        settings={visualSettings}
        nodeCount={observation.nodes.length}
        edgeCount={visibleEdgeCount}
        onChange={setVisualSettings}
        onPhysicsAdjustment={setPhysicsAdjusting}
        onResetLayout={() => {
          clearCachedMapPositions(api);
          setLayoutResetToken((token) => token + 1);
        }}
        onClose={() => closeTool(true)}
      />

      {projectError ? (
        <div className="map-landing__update-error map-landing__update-error--floating" role="alert">
          <span>项目列表暂时无法更新，地图继续使用上一次加载的项目。</span>
          <button type="button" className="clew-ui-btn clew-ui-btn--secondary" onClick={() => setReloadNonce((nonce) => nonce + 1)}>重试</button>
        </div>
      ) : null}

      {error ? (
        <div className="map-landing__update-error map-landing__update-error--floating" role="alert">
          <span>{apiErrorCopy(error).body}</span>
          <button type="button" className="clew-ui-btn clew-ui-btn--secondary" onClick={() => setReloadNonce((nonce) => nonce + 1)}>重试</button>
        </div>
      ) : null}

      {hasAnyWorkspaceNodes ? (
        <div className="map-landing__surface" aria-busy={updating}>
          <GlobalResearchMap
            observation={observation}
            baseObservation={baseObservation ?? undefined}
            rootMarkerNodeIds={rootMarkerNodeIds}
            onFocusNode={pushFocus}
            onExitFocus={exitFocus}
            onOpenNode={openNode}
            nodeHref={stableNodePath}
            filters={sceneFilters}
            search={search}
            immersive
            presentation={wide ? "canvas" : presentation}
            onSurfaceInteraction={(restoreToolFocus) => closeTool(restoreToolFocus)}
            revealNodeId={revealRequest?.nodeId}
            revealRequestId={revealRequest?.requestId}
            onRevealHandled={finishReveal}
            showArrows={showArrows}
            nodeScale={nodeScale}
            titleOpacity={titleOpacity}
            lineWidth={lineWidth}
            physicsSettings={physics}
            physicsAdjusting={physicsAdjusting}
            colorMode={colorMode}
            layoutResetToken={layoutResetToken}
            cachedPositions={liveCachedPositions}
            onPositionsSettled={(settled) => setCachedMapPositions(api, settled)}
          />
        </div>
      ) : null}

      {observation.nodes.length === 0 ? (
        <div className="map-landing__empty map-landing__empty--immersive" role="status">
          {hasFilters ? (
            <>
              <p>当前筛选没有匹配的研究节点，地图事实没有被删除。</p>
              <button type="button" className="clew-ui-btn clew-ui-btn--secondary" onClick={() => setFilters(DEFAULT_RESEARCH_MAP_FILTER_STATE)}>清除筛选</button>
            </>
          ) : !showIsolates && hasAnyWorkspaceNodes ? (
            <>
              <p>当前仅隐藏了孤立节点，地图事实没有被删除。</p>
              <button
                type="button"
                className="clew-ui-btn clew-ui-btn--secondary"
                onClick={() => setVisualSettings({ ...visualSettings, showIsolates: true })}
              >
                显示孤立节点
              </button>
            </>
          ) : (
            <>
              <p>还没有研究节点。从一个问题开始，完成后的节点会出现在这里。</p>
              <Link className="map-landing__empty-link" to="/research/new">开始第一次研究</Link>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}
