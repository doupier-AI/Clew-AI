import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { KnowledgeCloudView, KnowledgeUnit } from "@clew/capture-contracts";
import {
  isRadialTransitionActive,
  onRadialTransitionIdle,
  resolveBrainOrbOrigin,
  resolveRadialReturnPath,
  runRadialViewTransition,
} from "../../app/radial-view-transition";
import { useServices } from "../../app/services";
import { Button } from "../../components/ui";
import { apiErrorCopy } from "../../api/errors";
import { useRouteFeatureGuide } from "../guides";
import { KnowledgeDialog } from "./KnowledgeDialog";
import { KnowledgeCloud, type KnowledgeCloudHandle } from "./KnowledgeCloud";
import { getCachedKnowledgeCloud, setCachedKnowledgeCloud } from "./knowledge-cloud-cache";
import { prepareActiveKnowledgeCloudForTransition } from "./knowledge-cloud-scene";
import { emitKnowledgeChanged, subscribeKnowledgeChanged } from "./sediment-bus";

const UPDATING_BACKOFF_MS = [1000, 2000, 3000] as const;
const ERROR_BACKOFF_MS = [2000, 4000, 8000] as const;
const SEARCH_DEBOUNCE_MS = 250;

const CLUSTER_SWATCHES = ["#dbd5cd", "#b5afa7", "#918b84"] as const;

function clusterSwatch(groupId: string): string {
  let hash = 0;
  for (let i = 0; i < groupId.length; i++) {
    hash = (Math.imul(hash, 31) + groupId.charCodeAt(i)) >>> 0;
  }
  return CLUSTER_SWATCHES[hash % CLUSTER_SWATCHES.length]!;
}

export function KnowledgePage() {
  const { api } = useServices();
  const location = useLocation();
  const navigate = useNavigate();
  const returnTo = resolveRadialReturnPath("knowledge", location.state, "/knowledge", "/");
  const initialCache = useMemo(() => getCachedKnowledgeCloud(api), [api]);
  const [query, setQuery] = useState("");
  const [units, setUnits] = useState<KnowledgeUnit[]>(() => initialCache?.units ?? []);
  const [results, setResults] = useState<KnowledgeUnit[]>(() => initialCache?.units ?? []);
  const [cloud, setCloud] = useState<KnowledgeCloudView | undefined>(() => initialCache?.cloud);
  const [selected, setSelected] = useState<string>();
  const [focusedGroupId, setFocusedGroupId] = useState<string | null>(null);
  const [focusDepthEnabled, setFocusDepthEnabled] = useState(true);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");
  const [cloudError, setCloudError] = useState("");
  const [loading, setLoading] = useState(() => !initialCache);
  const [searching, setSearching] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const scene = useRef<KnowledgeCloudHandle>(null);
  const retryCloud = useRef(false);
  const selfEmittingKnowledgeChangeRef = useRef(false);

  useRouteFeatureGuide("brain_cloud", { waitForRadialIdle: true });

  useEffect(() => {
    return subscribeKnowledgeChanged(() => {
      if (selfEmittingKnowledgeChangeRef.current) return;
      setRevision((value) => value + 1);
    });
  }, []);

  useEffect(() => {
    let stale = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelIdleWait: (() => void) | undefined;
    let inFlight = false;
    let updatingAttempt = 0;
    let errorAttempt = 0;
    let shouldKeepPolling = false;
    setError("");
    setCloudError("");
    const hasWarmCache = Boolean(getCachedKnowledgeCloud(api)?.cloud);

    const clearPollTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    const scheduleNext = (delayMs: number) => {
      if (stale) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      clearPollTimer();
      timer = setTimeout(() => {
        timer = undefined;
        void load();
      }, delayMs);
    };

    const load = async () => {
      if (stale || inFlight) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      inFlight = true;
      try {
        const next = await api.listMemoryKnowledge();
        if (stale) return;
        setUnits(next);
        setLoading(false);
        setError("");
        try {
          const view = await api.getKnowledgeCloud(retryCloud.current);
          retryCloud.current = false;
          if (stale) return;
          errorAttempt = 0;
          setCachedKnowledgeCloud(api, { units: next, cloud: view });
          setCloud(view);
          setCloudError("");
          if (view.status === "updating") {
            shouldKeepPolling = true;
            const delay = UPDATING_BACKOFF_MS[Math.min(updatingAttempt, UPDATING_BACKOFF_MS.length - 1)]!;
            updatingAttempt += 1;
            scheduleNext(delay);
          } else {
            shouldKeepPolling = false;
          }
        } catch (reason) {
          if (stale) return;
          if (!hasWarmCache) setCloudError(apiErrorCopy(reason).body);
          if (errorAttempt < ERROR_BACKOFF_MS.length) {
            shouldKeepPolling = true;
            const delay = ERROR_BACKOFF_MS[errorAttempt]!;
            errorAttempt += 1;
            scheduleNext(delay);
          } else {
            shouldKeepPolling = false;
          }
        }
      } catch (reason) {
        if (stale) return;
        if (!hasWarmCache) setError(apiErrorCopy(reason).body);
        setLoading(false);
        if (errorAttempt < ERROR_BACKOFF_MS.length) {
          shouldKeepPolling = true;
          const delay = ERROR_BACKOFF_MS[errorAttempt]!;
          errorAttempt += 1;
          scheduleNext(delay);
        } else {
          shouldKeepPolling = false;
        }
      } finally {
        inFlight = false;
      }
    };

    const onVisibilityChange = () => {
      if (stale) return;
      if (document.visibilityState === "hidden") {
        clearPollTimer();
        return;
      }
      if (document.visibilityState === "visible" && shouldKeepPolling && timer === undefined && !inFlight) {
        void load();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    if (hasWarmCache && revision === 0 && isRadialTransitionActive()) {
      cancelIdleWait = onRadialTransitionIdle(() => {
        if (!stale) void load();
      });
    } else {
      void load();
    }
    return () => {
      stale = true;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      cancelIdleWait?.();
      clearPollTimer();
    };
  }, [api, revision]);

  useEffect(() => {
    if (!query.trim()) {
      setResults(units);
      setSearching(false);
    }
  }, [query, units]);

  useEffect(() => {
    if (!query.trim()) return;
    let stale = false;
    setSearching(true);
    const timer = setTimeout(() => {
      void api.listMemoryKnowledge(query).then(
        (value) => {
          if (!stale) {
            setResults(value);
            setSearching(false);
          }
        },
        (reason) => {
          if (!stale) {
            setError(apiErrorCopy(reason).body);
            setSearching(false);
          }
        },
      );
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [api, query, revision]);

  const matches = useMemo(() => (query.trim() ? new Set(results.map((unit) => unit.id)) : undefined), [query, results]);
  const visibleGroups = useMemo(
    () => (cloud?.groups ?? []).filter((group) => group.id !== "pending"),
    [cloud?.groups],
  );

  const choose = (id: string) => {
    setSelected(id);
    setFocusedGroupId(null);
    setBrowsing(false);
    scene.current?.focusNode(id);
  };

  const resetOverview = useCallback(() => {
    setSelected(undefined);
    setFocusedGroupId(null);
    scene.current?.overview();
  }, []);

  const leaveKnowledge = useCallback(() => {
    const { pauseAfterReady } = prepareActiveKnowledgeCloudForTransition();
    const origin = resolveBrainOrbOrigin();
    void runRadialViewTransition({
      ...origin,
      direction: "collapse",
      target: "knowledge",
      backdropColor: "#202426",
      onReady: pauseAfterReady,
      updateDom: () => {
        navigate(returnTo);
      },
    });
  }, [navigate, returnTo]);

  // 统一 Esc 优先级链：关知识详情 → 关查找抽屉 → 退出主题聚焦 → 退出脑云空间
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (selected) {
        event.preventDefault();
        setSelected(undefined);
        return;
      }
      if (browsing) {
        event.preventDefault();
        setBrowsing(false);
        return;
      }
      if (focusedGroupId) {
        event.preventDefault();
        resetOverview();
        return;
      }
      event.preventDefault();
      leaveKnowledge();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [browsing, focusedGroupId, leaveKnowledge, resetOverview, selected]);

  const failedGrouping = cloud?.status === "failed";
  const pending = cloud?.status === "updating";

  return (
    <section className="brain-cloud">
      <header className="brain-cloud__header">
        <div className="brain-cloud__heading">
          <h1>脑云</h1>
          <span className="brain-cloud__count">{units.length} 个知识点</span>
        </div>
        <div className="brain-cloud__actions">
          <Button
            variant="ghost"
            size="sm"
            className={`brain-cloud__dof-toggle${focusDepthEnabled ? " is-active" : ""}`}
            aria-pressed={focusDepthEnabled}
            onClick={() => setFocusDepthEnabled((value) => !value)}
          >
            <span className="brain-cloud__dof-dot" aria-hidden="true" />
            聚焦景深：{focusDepthEnabled ? "开" : "关"}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            aria-expanded={browsing}
            aria-controls="cloud-browse"
            onClick={() => setBrowsing((value) => !value)}
          >
            {browsing ? "收起列表" : "查找知识"}
          </Button>
        </div>
      </header>

      <div className="brain-cloud__workspace">
        <div className="brain-cloud__stage">
          {cloud && units.length ? (
            <KnowledgeCloud
              ref={scene}
              view={cloud}
              units={units}
              selected={selected}
              matches={matches}
              focusDepthEnabled={focusDepthEnabled}
              onSelect={choose}
            />
          ) : (
            <div className="brain-cloud__empty" role="status">
              <strong>{loading ? "正在读取知识…" : "你的知识会在这里逐渐形成"}</strong>
              <p>{loading ? "" : "在对话中用自己的话解释或应用所学内容，符合条件的理解会整理保存到这里。"}</p>
            </div>
          )}

          <div className="brain-cloud__tools" aria-label="空间视图操作">
            <Button variant="ghost" size="sm" disabled={!units.length} onClick={resetOverview}>
              回到总览
            </Button>
            <Button
              variant="ghost"
              size="sm"
              aria-label="放大知识空间"
              disabled={!units.length}
              onClick={() => scene.current?.zoom(0.8)}
            >
              ＋
            </Button>
            <Button
              variant="ghost"
              size="sm"
              aria-label="缩小知识空间"
              disabled={!units.length}
              onClick={() => scene.current?.zoom(1.2)}
            >
              −
            </Button>
          </div>

          <p className="brain-cloud__gesture">
            拖动旋转 · 右键拖动平移 · 滚轮缩放<span>触屏：单指旋转 · 双指缩放或平移</span>
          </p>

          <div className="brain-cloud__status">
            {pending ? <p role="status">正在整理主题与语义连线，仍可查看知识。</p> : null}
            {error ? (
              <p role="alert">
                {error}{" "}
                <button type="button" onClick={() => setRevision((value) => value + 1)}>
                  重试
                </button>
              </p>
            ) : null}
            {failedGrouping || cloudError ? (
              <p role="status">
                {failedGrouping ? "主题暂时未整理完成，知识仍可正常查看。" : "三维布局暂时无法读取。"}{" "}
                <button
                  type="button"
                  onClick={() => {
                    retryCloud.current = true;
                    setRevision((value) => value + 1);
                  }}
                >
                  重试分组
                </button>
              </p>
            ) : null}
          </div>
        </div>

        {browsing ? (
          <aside id="cloud-browse" className="brain-cloud__browse" aria-label="查找与浏览知识">
            <label className="memory-search">
              查找知识
              <input
                autoFocus
                type="search"
                value={query}
                placeholder="搜索标题或正文关键词"
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setBrowsing(false);
                  }
                }}
                onChange={(event) => {
                  setError("");
                  setQuery(event.target.value);
                }}
              />
            </label>

            {!query.trim() && visibleGroups.length ? (
              <section className="brain-cloud__topics-section" aria-label="知识主题">
                <div className="brain-cloud__list-heading">
                  <h2>知识主题</h2>
                  <span>{visibleGroups.length} 个主题</span>
                </div>
                <ul className="brain-cloud__topic-list">
                  <li>
                    <button
                      type="button"
                      className="brain-cloud__topic-row"
                      aria-pressed={focusedGroupId === null}
                      onClick={resetOverview}
                    >
                      <span className="brain-cloud__topic-swatch is-all" aria-hidden="true" />
                      <span className="brain-cloud__topic-name">全部总览</span>
                      <span className="brain-cloud__topic-count">{units.length}</span>
                    </button>
                  </li>
                  {visibleGroups.map((group) => (
                    <li key={group.id}>
                      <button
                        type="button"
                        className="brain-cloud__topic-row"
                        aria-pressed={focusedGroupId === group.id}
                        onClick={() => {
                          setSelected(undefined);
                          setFocusedGroupId(group.id);
                          scene.current?.focusGroup(group.id);
                        }}
                      >
                        <span
                          className="brain-cloud__topic-swatch"
                          style={{ background: clusterSwatch(group.id) }}
                          aria-hidden="true"
                        />
                        <span className="brain-cloud__topic-name">{group.title}</span>
                        <span className="brain-cloud__topic-count">{group.knowledgeIds.length}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            <div className="brain-cloud__list-heading">
              <h2>{query.trim() ? "搜索结果" : "全部知识"}</h2>
              <span role="status">{searching ? "正在查找…" : `${results.length} 项`}</span>
            </div>

            <ul className="memory-list brain-cloud__list">
              {results.map((unit) => (
                <li key={unit.id}>
                  <button
                    type="button"
                    data-knowledge-id={unit.id}
                    aria-pressed={selected === unit.id}
                    onClick={() => choose(unit.id)}
                  >
                    <strong>{unit.title}</strong>
                    <span>{unit.summary}</span>
                    <small>{new Date(unit.createdAt).toLocaleDateString()} · 查看知识</small>
                  </button>
                </li>
              ))}
            </ul>

            {!loading && !searching && !results.length && query.trim() && !error ? (
              <p role="status" className="brain-cloud__no-results">
                没有找到匹配的知识。
              </p>
            ) : null}
          </aside>
        ) : null}
      </div>

      {selected ? (
        <KnowledgeDialog
          key={selected}
          id={selected}
          floating
          getAnchor={() => scene.current?.anchor(selected)}
          onClose={() => setSelected(undefined)}
          onForgotten={() => {
            selfEmittingKnowledgeChangeRef.current = true;
            try {
              emitKnowledgeChanged();
            } finally {
              selfEmittingKnowledgeChangeRef.current = false;
            }
            setRevision((value) => value + 1);
            setBrowsing(true);
          }}
        />
      ) : null}
    </section>
  );
}
