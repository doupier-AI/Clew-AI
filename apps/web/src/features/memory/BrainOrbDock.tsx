import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import type { KnowledgeCloudView, KnowledgeUnit } from "@clew/capture-contracts";
import {
  getElementCenter,
  isPrimaryUnmodifiedClick,
  isRadialTransitionActive,
  onRadialTransitionIdle,
  rememberRadialEntry,
  resolveBrainOrbOrigin,
  resolveRadialReturnPath,
  runRadialViewTransition,
  stripOneShotLocationParams,
} from "../../app/radial-view-transition";
import { useServices } from "../../app/services";
import { SESSION_READY_EVENT } from "../auth/session-event";
import { KnowledgeDialog } from "./KnowledgeDialog";
import { getCachedKnowledgeCloud, prefetchKnowledgeCloud, setCachedKnowledgeCloud } from "./knowledge-cloud-cache";
import { prepareActiveKnowledgeCloudForTransition } from "./knowledge-cloud-scene";
import { SedimentationOverlay } from "./SedimentationOverlay";
import { emitKnowledgeChanged, subscribeBrainOrbImpact, subscribeKnowledgeChanged } from "./sediment-bus";

const CLUSTER_COLORS = ["#dbd5cd", "#b5afa7", "#918b84"] as const;
const CLUSTER_CENTERS = [
  { x: -0.44, y: 0.14, z: 0.22 },
  { x: 0.45, y: 0.08, z: 0.05 },
  { x: -0.02, y: -0.38, z: -0.18 },
] as const;

interface OrbNode {
  id: string;
  x: number;
  y: number;
  z: number;
  colorIndex: number;
  isNew: boolean;
  glow: number;
}

interface OrbLink {
  a: number;
  b: number;
}

interface OrbRipple {
  node: OrbNode;
  start: number;
  duration: number;
}

function hashIndex(id: string): number {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = (Math.imul(hash, 31) + id.charCodeAt(i)) >>> 0;
  }
  return hash % CLUSTER_COLORS.length;
}

function buildOrbGraph(units: KnowledgeUnit[], cloud?: KnowledgeCloudView): { nodes: OrbNode[]; links: OrbLink[] } {
  if (!units.length) return { nodes: [], links: [] };

  const nodes: OrbNode[] = [];
  const indexById = new Map<string, number>();

  if (cloud && cloud.nodes.length > 0) {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const node of cloud.nodes) {
      minX = Math.min(minX, node.position[0]);
      maxX = Math.max(maxX, node.position[0]);
      minY = Math.min(minY, node.position[1]);
      maxY = Math.max(maxY, node.position[1]);
      minZ = Math.min(minZ, node.position[2]);
      maxZ = Math.max(maxZ, node.position[2]);
    }
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    const cz = (minZ + maxZ) * 0.5;
    let maxRadius = 0.001;
    for (const node of cloud.nodes) {
      maxRadius = Math.max(maxRadius, Math.hypot(node.position[0] - cx, node.position[1] - cy, node.position[2] - cz));
    }
    const scale = 0.78 / maxRadius;
    for (const node of cloud.nodes) {
      indexById.set(node.knowledgeId, nodes.length);
      nodes.push({
        id: node.knowledgeId,
        x: (node.position[0] - cx) * scale,
        y: (node.position[1] - cy) * scale,
        z: (node.position[2] - cz) * scale,
        colorIndex: hashIndex(node.groupId),
        isNew: false,
        glow: 0,
      });
    }
  }

  for (let i = 0; i < units.length; i++) {
    const unit = units[i]!;
    if (indexById.has(unit.id)) continue;
    const cluster = hashIndex(unit.id);
    const center = CLUSTER_CENTERS[cluster]!;
    const angle = i * 2.39996;
    const elev = ((i % 3) - 1) * 0.42;
    const r = 0.16 + (i % 3) * 0.06;
    indexById.set(unit.id, nodes.length);
    nodes.push({
      id: unit.id,
      x: center.x + Math.cos(angle) * Math.cos(elev) * r,
      y: center.y + Math.sin(elev) * r,
      z: center.z + Math.sin(angle) * Math.cos(elev) * r,
      colorIndex: cluster,
      isNew: false,
      glow: 0,
    });
  }

  const links: OrbLink[] = [];
  if (cloud && cloud.links.length > 0) {
    for (const link of cloud.links) {
      if (link.strength !== "strong") continue;
      const a = indexById.get(link.sourceId);
      const b = indexById.get(link.targetId);
      if (a !== undefined && b !== undefined && a !== b) {
        links.push({ a, b });
      }
    }
  }
  if (links.length === 0 && nodes.length > 1) {
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        if (nodes[i]!.colorIndex !== nodes[j]!.colorIndex) continue;
        const dist = Math.hypot(
          nodes[i]!.x - nodes[j]!.x,
          nodes[i]!.y - nodes[j]!.y,
          nodes[i]!.z - nodes[j]!.z,
        );
        if (dist < 0.56) links.push({ a: i, b: j });
      }
    }
  }

  return { nodes, links };
}

const FOCUS_REFRESH_TTL_MS = 15_000;
const IDLE_COOLDOWN_MS = 6_000;

/**
 * 右下角常驻微缩 3D 脑云球入口（蓝图 I5 / B1-B3）。
 * 实时投影当前知识星座并承接「文字化点」沉淀粒子、橙光波纹与标题浮条。
 */
export function BrainOrbDock() {
  const { api } = useServices();
  const location = useLocation();
  const navigate = useNavigate();
  const initialCache = getCachedKnowledgeCloud(api);
  const [count, setCount] = useState<number | null>(() => (initialCache ? initialCache.units.length : null));
  const [countPopping, setCountPopping] = useState(false);
  const [callout, setCallout] = useState<{ id: string; title: string } | null>(null);
  const [openKnowledgeId, setOpenKnowledgeId] = useState<string>();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const hoveredRef = useRef(false);
  const calloutHoveredRef = useRef(false);
  const calloutTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastFetchedAtRef = useRef(0);
  const wakeOrbRef = useRef<(() => void) | undefined>(undefined);
  const graphRef = useRef<{ nodes: OrbNode[]; links: OrbLink[] }>(
    initialCache ? buildOrbGraph(initialCache.units, initialCache.cloud) : { nodes: [], links: [] },
  );
  const ripplesRef = useRef<OrbRipple[]>([]);
  const knownIdsRef = useRef(new Set<string>(initialCache ? initialCache.units.map((u) => u.id) : []));

  useEffect(() => {
    if (typeof api.listMemoryKnowledge !== "function") return;
    let stale = false;
    let cancelIdleWait: (() => void) | undefined;
    const refresh = () => {
      lastFetchedAtRef.current = Date.now();
      void Promise.all([
        api.listMemoryKnowledge(),
        typeof api.getKnowledgeCloud === "function"
          ? api.getKnowledgeCloud().catch(() => undefined)
          : Promise.resolve(undefined),
      ]).then(
        ([units, cloud]) => {
          if (stale) return;
          setCachedKnowledgeCloud(api, { units, cloud });
          const existingGlow = new Map(graphRef.current.nodes.map((node) => [node.id, { glow: node.glow, isNew: node.isNew }]));
          const nextGraph = buildOrbGraph(units, cloud);
          for (const node of nextGraph.nodes) {
            const prev = existingGlow.get(node.id);
            if (prev) {
              node.glow = prev.glow;
              node.isNew = prev.isNew;
            }
            knownIdsRef.current.add(node.id);
          }
          graphRef.current = nextGraph;
          wakeOrbRef.current?.();
          setCount((prev) => Math.max(units.length, prev !== null && knownIdsRef.current.size > units.length ? knownIdsRef.current.size : units.length));
          if (units.length === 0) {
            knownIdsRef.current.clear();
            setCount(0);
          }
        },
        () => undefined,
      );
    };
    const onFocusRefresh = () => {
      if (Date.now() - lastFetchedAtRef.current < FOCUS_REFRESH_TTL_MS) return;
      refresh();
    };
    if (getCachedKnowledgeCloud(api) && isRadialTransitionActive()) {
      cancelIdleWait = onRadialTransitionIdle(() => {
        if (!stale) refresh();
      });
    } else {
      refresh();
    }
    const unsubChanged = subscribeKnowledgeChanged(refresh);
    window.addEventListener(SESSION_READY_EVENT, refresh);
    window.addEventListener("focus", onFocusRefresh);
    return () => {
      stale = true;
      cancelIdleWait?.();
      unsubChanged();
      window.removeEventListener(SESSION_READY_EVENT, refresh);
      window.removeEventListener("focus", onFocusRefresh);
    };
  }, [api]);

  useEffect(() => {
    let popTimer: ReturnType<typeof setTimeout> | undefined;
    const unsub = subscribeBrainOrbImpact(({ knowledge, mode }) => {
      const isNewId = !knownIdsRef.current.has(knowledge.id);
      knownIdsRef.current.add(knowledge.id);

      let targetNode = graphRef.current.nodes.find((node) => node.id === knowledge.id);
      if (!targetNode) {
        const index = graphRef.current.nodes.length;
        const cluster = hashIndex(knowledge.id);
        const center = CLUSTER_CENTERS[cluster]!;
        const angle = index * 2.39996;
        const r = 0.22 + (index % 4) * 0.05;
        targetNode = {
          id: knowledge.id,
          x: center.x + Math.cos(angle) * r,
          y: center.y + Math.sin(angle) * r * 0.85,
          z: center.z + Math.sin(angle * 0.7) * r,
          colorIndex: cluster,
          isNew: true,
          glow: 1.35,
        };
        const nodes = [...graphRef.current.nodes, targetNode];
        const newIdx = nodes.length - 1;
        const links = [...graphRef.current.links];
        const sameCluster = nodes
          .map((candidate, idx) => ({ idx, dist: Math.hypot(candidate.x - targetNode!.x, candidate.y - targetNode!.y, candidate.z - targetNode!.z), same: candidate.colorIndex === cluster }))
          .filter((entry) => entry.idx !== newIdx && entry.same)
          .sort((a, b) => a.dist - b.dist);
        for (const neighbor of sameCluster.slice(0, 2)) {
          links.push({ a: newIdx, b: neighbor.idx });
        }
        graphRef.current = { nodes, links };
      } else {
        targetNode.isNew = true;
        targetNode.glow = 1.35;
      }

      if (mode !== "reduced") {
        ripplesRef.current.push({ node: targetNode, start: performance.now(), duration: 850 });
        setCountPopping(false);
        clearTimeout(popTimer);
        popTimer = setTimeout(() => {
          setCountPopping(true);
          popTimer = setTimeout(() => setCountPopping(false), 320);
        }, 16);
        setCallout({ id: knowledge.id, title: knowledge.title });
      }

      wakeOrbRef.current?.();
      setCount((prev) => (isNewId ? (prev ?? 0) + 1 : (prev ?? knownIdsRef.current.size)));
    });
    return () => {
      unsub();
      clearTimeout(popTimer);
    };
  }, []);

  const clearCalloutTimer = useCallback(() => {
    if (calloutTimerRef.current !== undefined) {
      clearTimeout(calloutTimerRef.current);
      calloutTimerRef.current = undefined;
    }
  }, []);

  const scheduleCalloutDismiss = useCallback(() => {
    clearCalloutTimer();
    if (!callout || calloutHoveredRef.current) return;
    calloutTimerRef.current = setTimeout(() => {
      calloutTimerRef.current = undefined;
      if (!calloutHoveredRef.current) {
        setCallout(null);
      }
    }, 4500);
  }, [callout, clearCalloutTimer]);

  useEffect(() => {
    scheduleCalloutDismiss();
    return clearCalloutTimer;
  }, [scheduleCalloutDismiss, clearCalloutTimer]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof canvas.getContext !== "function") return;
    if (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent)) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reducedMotion =
      typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    let disposed = false;
    let rafId = 0;
    let angleY = 0.38;
    let angleX = 0.22;
    let lastActiveAt = performance.now();
    let last = performance.now();

    const project = (point: { x: number; y: number; z: number }, cx: number, cy: number, scale: number) => {
      const cosY = Math.cos(angleY);
      const sinY = Math.sin(angleY);
      const cosX = Math.cos(angleX);
      const sinX = Math.sin(angleX);
      const x1 = point.x * cosY + point.z * sinY;
      const z1 = -point.x * sinY + point.z * cosY;
      const y2 = point.y * cosX - z1 * sinX;
      const z2 = point.y * sinX + z1 * cosX;
      const persp = 2.85 / Math.max(0.85, 2.85 - z2);
      return {
        sx: cx + x1 * scale * persp,
        sy: cy + y2 * scale * persp,
        z: z2,
        persp,
      };
    };

    const draw = (now: number) => {
      const w = canvas.width;
      const h = canvas.height;
      const cx = w / 2;
      const cy = h / 2;
      const radius = w * 0.34;

      ctx.fillStyle = "#202426";
      ctx.fillRect(0, 0, w, h);

      ctx.strokeStyle = "rgba(193, 196, 197, 0.11)";
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(cx, cy, w * 0.44, 0, Math.PI * 2);
      ctx.stroke();

      ctx.strokeStyle = "rgba(193, 196, 197, 0.12)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.ellipse(cx, cy, radius * 1.05, radius * 0.34, -0.18, 0, Math.PI * 2);
      ctx.stroke();

      const { nodes, links } = graphRef.current;
      if (nodes.length === 0) {
        for (const speck of CLUSTER_CENTERS) {
          const p = project(speck, cx, cy, radius);
          ctx.fillStyle = "rgba(193, 196, 197, 0.28)";
          ctx.beginPath();
          ctx.arc(p.sx, p.sy, 1.8, 0, Math.PI * 2);
          ctx.fill();
        }
        return;
      }

      const projected = nodes.map((node) => ({
        node,
        ...project(node, cx, cy, radius),
      }));

      for (const link of links) {
        const a = projected[link.a];
        const b = projected[link.b];
        if (!a || !b) continue;
        const active = a.node.glow > 0.35 || b.node.glow > 0.35;
        ctx.strokeStyle = active ? "rgba(231, 121, 59, 0.38)" : "rgba(202, 207, 210, 0.14)";
        ctx.lineWidth = active ? 1.05 : 0.7;
        ctx.beginPath();
        ctx.moveTo(a.sx, a.sy);
        ctx.lineTo(b.sx, b.sy);
        ctx.stroke();
      }

      projected.sort((u, v) => u.z - v.z);
      for (const p of projected) {
        const { node, sx, sy, z, persp } = p;
        const depthN = Math.max(0, Math.min(1, (z + 1) / 2));
        if (node.glow > 0.55) {
          node.glow = Math.max(0.55, node.glow - 0.008);
        }
        const glowAmt = node.isNew ? Math.max(0.55, node.glow) : 0;
        const r = Math.max(1.8, (node.isNew ? 3.8 : 1.9 + depthN * 2.1) * (0.76 + persp * 0.28));

        if (glowAmt > 0) {
          const haloR = r * 3.4;
          const halo = ctx.createRadialGradient(sx, sy, 0, sx, sy, haloR);
          halo.addColorStop(0, `rgba(231, 121, 59, ${Math.min(0.75, glowAmt * 0.65).toFixed(2)})`);
          halo.addColorStop(1, "rgba(231, 121, 59, 0)");
          ctx.fillStyle = halo;
          ctx.beginPath();
          ctx.arc(sx, sy, haloR, 0, Math.PI * 2);
          ctx.fill();
        }

        ctx.beginPath();
        ctx.arc(sx, sy, r, 0, Math.PI * 2);
        if (node.isNew) {
          ctx.fillStyle = "#e7793b";
          ctx.globalAlpha = Math.max(0.86, depthN);
        } else {
          ctx.fillStyle = CLUSTER_COLORS[node.colorIndex % CLUSTER_COLORS.length]!;
          ctx.globalAlpha = 0.46 + depthN * 0.54;
        }
        ctx.fill();
        ctx.globalAlpha = 1;
      }

      if (ripplesRef.current.length > 0) {
        ripplesRef.current = ripplesRef.current.filter((ripple) => now - ripple.start < ripple.duration);
        for (const ripple of ripplesRef.current) {
          const t = (now - ripple.start) / ripple.duration;
          const p = project(ripple.node, cx, cy, radius);
          ctx.strokeStyle = `rgba(231, 121, 59, ${((1 - t) * 0.85).toFixed(2)})`;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(p.sx, p.sy, 4 + t * 28, 0, Math.PI * 2);
          ctx.stroke();
        }
      }
    };

    const stopLoop = () => {
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    const tick = (now: number) => {
      if (disposed || (typeof document !== "undefined" && document.visibilityState === "hidden")) {
        rafId = 0;
        return;
      }
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const hasMotion =
        hoveredRef.current ||
        ripplesRef.current.length > 0 ||
        graphRef.current.nodes.some((node) => node.glow > 0.55);
      if (hasMotion) lastActiveAt = now;
      if (!isRadialTransitionActive()) {
        angleY += dt * (hoveredRef.current ? 0.08 : 0.24);
        angleX = 0.22 + Math.sin(now * 0.00018) * 0.04;
        draw(now);
        if (!hasMotion && now - lastActiveAt >= IDLE_COOLDOWN_MS) {
          rafId = 0;
          return;
        }
      }
      rafId = window.requestAnimationFrame(tick);
    };

    const startLoop = () => {
      if (disposed || reducedMotion || rafId !== 0) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      last = performance.now();
      rafId = window.requestAnimationFrame(tick);
    };

    wakeOrbRef.current = () => {
      if (disposed) return;
      if (reducedMotion) {
        draw(performance.now());
        return;
      }
      lastActiveAt = performance.now();
      startLoop();
    };

    const onVisibilityChange = () => {
      if (disposed) return;
      if (document.visibilityState === "hidden") {
        stopLoop();
      } else if (document.visibilityState === "visible") {
        wakeOrbRef.current?.();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    draw(performance.now());
    if (!reducedMotion) {
      startLoop();
    }

    return () => {
      disposed = true;
      stopLoop();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      wakeOrbRef.current = undefined;
    };
  }, []);

  const isInKnowledge = location.pathname === "/knowledge";
  const returnTo = isInKnowledge ? resolveRadialReturnPath("knowledge", location.state, "/knowledge", "/") : "/";

  return (
    <>
      {!isInKnowledge ? <SedimentationOverlay /> : null}
      <div className="brain-orb-dock">
        {!isInKnowledge && callout ? (
          <div
            className="brain-orb-callout"
            role="status"
            aria-live="polite"
            onMouseEnter={() => {
              calloutHoveredRef.current = true;
              clearCalloutTimer();
            }}
            onMouseLeave={() => {
              calloutHoveredRef.current = false;
              scheduleCalloutDismiss();
            }}
          >
            <button
              type="button"
              className="brain-orb-callout__trigger"
              onClick={() => {
                setOpenKnowledgeId(callout.id);
                setCallout(null);
              }}
            >
              <span className="brain-orb-callout__dot" aria-hidden="true" />
              <span className="brain-orb-callout__label">已沉淀</span>
              <span className="brain-orb-callout__title">{callout.title}</span>
            </button>
          </div>
        ) : null}
        <Link
          to={isInKnowledge ? returnTo : "/knowledge"}
          className={`brain-orb${isInKnowledge ? " brain-orb--active" : ""}`}
          data-brain-orb-target="true"
          aria-label={isInKnowledge ? "退出三维脑云" : "打开三维脑云"}
          title={isInKnowledge ? "返回上一页 (Esc)" : "脑云 · 点击进入深色知识空间"}
          onClick={(event) => {
            if (!isPrimaryUnmodifiedClick(event)) return;
            event.preventDefault();
            const origin = getElementCenter(event.currentTarget, 32) ?? resolveBrainOrbOrigin();
            if (isInKnowledge) {
              const { pauseAfterReady } = prepareActiveKnowledgeCloudForTransition();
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
              return;
            }
            const from = stripOneShotLocationParams(`${location.pathname}${location.search}${location.hash}`);
            const nextReturnTo = from.startsWith("/knowledge") ? "/" : from;
            rememberRadialEntry("knowledge", { origin, returnTo: nextReturnTo });
            void runRadialViewTransition({
              ...origin,
              direction: "expand",
              target: "knowledge",
              backdropColor: "#202426",
              updateDom: () => {
                navigate("/knowledge", { state: { radialReturnTo: nextReturnTo } });
              },
            });
          }}
          onPointerEnter={() => {
            hoveredRef.current = true;
            wakeOrbRef.current?.();
            if (!isInKnowledge) prefetchKnowledgeCloud(api);
          }}
          onFocus={() => {
            wakeOrbRef.current?.();
            if (!isInKnowledge) prefetchKnowledgeCloud(api);
          }}
          onPointerLeave={() => {
            hoveredRef.current = false;
          }}
        >
          <canvas ref={canvasRef} className="brain-orb__canvas" width={124} height={124} aria-hidden="true" />
          {count !== null ? (
            <span className={`brain-orb__count${countPopping ? " is-popping" : ""}`}>{count}</span>
          ) : null}
        </Link>
      </div>
      {openKnowledgeId ? (
        <KnowledgeDialog
          key={openKnowledgeId}
          id={openKnowledgeId}
          onClose={() => setOpenKnowledgeId(undefined)}
          onForgotten={() => emitKnowledgeChanged()}
        />
      ) : null}
    </>
  );
}
