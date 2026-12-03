import { useEffect, useRef } from "react";
import {
  emitBrainOrbImpact,
  getBrainOrbCenter,
  isElementVisibleInContainer,
  resolveSedimentationMode,
  subscribeSedimentation,
} from "./sediment-bus";

interface LineRect {
  left: number;
  top: number;
  right: number;
  width: number;
  height: number;
}

interface Particle {
  sx: number;
  sy: number;
  c1x: number;
  c1y: number;
  c2x: number;
  c2y: number;
  tx: number;
  ty: number;
  start: number;
  duration: number;
  size: number;
  trail: Array<{ x: number; y: number }>;
}

const PARTICLE_COUNT = 60;
const SOURCE_DIM_DURATION_MS = 760;
const ORB_IMPACT_DELAY_MS = 1100;

function measureVisibleLineRects(sourceEl: HTMLElement, container?: HTMLElement | null): LineRect[] {
  const bounds =
    container && container.isConnected
      ? container.getBoundingClientRect()
      : { top: 0, bottom: window.innerHeight };
  const clipTop = bounds.top + 8;
  const clipBottom = bounds.bottom - 8;

  let raw: DOMRect[] = [];
  if (typeof document.createRange === "function") {
    try {
      const range = document.createRange();
      range.selectNodeContents(sourceEl);
      if (typeof range.getClientRects === "function") {
        raw = Array.from(range.getClientRects());
      }
    } catch {
      raw = [];
    }
  }

  const lines: LineRect[] = [];
  for (const rect of raw) {
    if (rect.width <= 4 || rect.height <= 4) continue;
    if (rect.bottom <= clipTop || rect.top >= clipBottom) continue;
    const last = lines[lines.length - 1];
    if (last && Math.abs(last.top - rect.top) < 6) {
      const left = Math.min(last.left, rect.left);
      const right = Math.max(last.right, rect.right);
      last.left = left;
      last.right = right;
      last.width = right - left;
      last.height = Math.max(last.height, rect.height);
    } else {
      lines.push({
        left: rect.left,
        top: rect.top,
        right: rect.right,
        width: rect.width,
        height: rect.height,
      });
    }
  }

  if (!lines.length) {
    const fallback = sourceEl.getBoundingClientRect();
    const top = Math.max(fallback.top, clipTop);
    const bottom = Math.min(fallback.bottom, clipBottom);
    if (fallback.width > 4 && bottom - top > 8) {
      lines.push({
        left: fallback.left,
        top,
        right: fallback.right,
        width: fallback.width,
        height: Math.min(28, bottom - top),
      });
    }
  }

  return lines.slice(0, 6);
}

/**
 * Overlay rendering the transient "text-to-dots" sedimentation arc into the bottom-right brain orb.
 * Real message prose stays untouched aside from a temporary dim class.
 */
export function SedimentationOverlay() {
  const ghostLayerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const isJsdom = typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent);
    const timeouts = new Set<ReturnType<typeof setTimeout>>();
    let particles: Particle[] = [];
    let rafId = 0;

    const scheduleTimeout = (fn: () => void, ms: number) => {
      const timer = setTimeout(() => {
        timeouts.delete(timer);
        fn();
      }, ms);
      timeouts.add(timer);
      return timer;
    };

    const syncCanvasSize = () => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const width = Math.max(1, Math.round(window.innerWidth * dpr));
      const height = Math.max(1, Math.round(window.innerHeight * dpr));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
    };

    const renderParticles = (now: number) => {
      rafId = 0;
      const canvas = canvasRef.current;
      if (!canvas || isJsdom || typeof canvas.getContext !== "function") {
        particles = [];
        return;
      }
      syncCanvasSize();
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        particles = [];
        return;
      }
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = canvas.width / dpr;
      const h = canvas.height / dpr;

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, w, h);

      const alive: Particle[] = [];
      for (const p of particles) {
        if (now < p.start) {
          alive.push(p);
          continue;
        }
        const rawT = (now - p.start) / p.duration;
        if (rawT >= 1) continue;
        alive.push(p);

        const t = rawT < 0.5 ? 2 * rawT * rawT : 1 - Math.pow(-2 * rawT + 2, 2) / 2;
        const inv = 1 - t;
        const x = inv * inv * inv * p.sx + 3 * inv * inv * t * p.c1x + 3 * inv * t * t * p.c2x + t * t * t * p.tx;
        const y = inv * inv * inv * p.sy + 3 * inv * inv * t * p.c1y + 3 * inv * t * t * p.c2y + t * t * t * p.ty;

        p.trail.push({ x, y });
        if (p.trail.length > 7) p.trail.shift();

        if (p.trail.length > 1) {
          for (let i = 1; i < p.trail.length; i++) {
            const frac = i / p.trail.length;
            ctx.strokeStyle = `rgba(231, 121, 59, ${(frac * 0.42 * (1 - rawT * 0.35)).toFixed(3)})`;
            ctx.lineWidth = p.size * frac * 0.85;
            ctx.beginPath();
            ctx.moveTo(p.trail[i - 1]!.x, p.trail[i - 1]!.y);
            ctx.lineTo(p.trail[i]!.x, p.trail[i]!.y);
            ctx.stroke();
          }
        }

        const alpha = rawT < 0.12 ? rawT / 0.12 : rawT > 0.88 ? (1 - rawT) / 0.12 : 1;
        const curSize = p.size * (1 - rawT * 0.35);

        const glow = ctx.createRadialGradient(x, y, 0, x, y, curSize * 3.1);
        glow.addColorStop(0, `rgba(255, 206, 173, ${alpha.toFixed(3)})`);
        glow.addColorStop(0.4, `rgba(231, 121, 59, ${(alpha * 0.85).toFixed(3)})`);
        glow.addColorStop(1, "rgba(231, 121, 59, 0)");
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(x, y, curSize * 3.1, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = `rgba(255, 232, 214, ${alpha.toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(x, y, curSize * 0.65, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.restore();
      particles = alive;
      if (particles.length > 0) {
        rafId = window.requestAnimationFrame(renderParticles);
      } else if (ghostLayerRef.current && ghostLayerRef.current.childElementCount === 0) {
        ghostLayerRef.current.removeAttribute("data-sediment-active");
      }
    };

    const spawnGhostLines = (sourceEl: HTMLElement, rects: LineRect[]) => {
      const layer = ghostLayerRef.current;
      if (!layer) return;
      const fullText = (sourceEl.textContent ?? "").trim();
      if (!fullText) return;
      const computed = getComputedStyle(sourceEl);
      const totalWidth = rects.reduce((sum, rect) => sum + rect.width, 0) || 1;
      let cursor = 0;

      layer.setAttribute("data-sediment-active", "true");
      rects.forEach((rect, index) => {
        const share = Math.max(1, Math.round((rect.width / totalWidth) * fullText.length));
        const slice =
          index === rects.length - 1
            ? fullText.slice(cursor, cursor + Math.max(share, 32))
            : fullText.slice(cursor, cursor + share);
        cursor += share;
        if (!slice) return;

        const ghost = document.createElement("div");
        ghost.className = "sediment-ghost-line";
        ghost.textContent = slice;
        ghost.style.left = `${rect.left}px`;
        ghost.style.top = `${rect.top}px`;
        ghost.style.width = `${rect.width + 4}px`;
        ghost.style.height = `${rect.height}px`;
        ghost.style.fontSize = computed.fontSize || "14px";
        ghost.style.fontFamily = computed.fontFamily;
        ghost.style.lineHeight = `${rect.height}px`;
        layer.append(ghost);

        const duration = 360 + index * 55;
        if (typeof ghost.animate === "function") {
          const anim = ghost.animate(
            [
              { opacity: 0.92, transform: "translateY(0) scale(1)", filter: "blur(0px)" },
              { opacity: 0.84, transform: "translateY(-2px) scale(1.005)", filter: "blur(0.4px)", offset: 0.45 },
              { opacity: 0, transform: "translate(10px, -6px) scale(0.98)", filter: "blur(2px)" },
            ],
            { duration, easing: "cubic-bezier(0.32, 0, 0.7, 0.2)", fill: "forwards" },
          );
          anim.onfinish = () => {
            ghost.remove();
            if (layer.childElementCount === 0 && particles.length === 0) {
              layer.removeAttribute("data-sediment-active");
            }
          };
        } else {
          scheduleTimeout(() => ghost.remove(), duration);
        }
      });
    };

    const unsubscribe = subscribeSedimentation((request) => {
      const reducedMotion =
        typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const sourceVisible = isElementVisibleInContainer(request.sourceElement, request.scrollContainer);
      const mode =
        request.modeOverride ??
        resolveSedimentationMode({
          sourceVisible,
          reducedMotion,
          viewportWidth: window.innerWidth,
        });

      if (mode !== "full" || !request.sourceElement) {
        emitBrainOrbImpact({ knowledge: request.knowledge, mode });
        return;
      }

      const rects = measureVisibleLineRects(request.sourceElement, request.scrollContainer);
      if (!rects.length) {
        emitBrainOrbImpact({ knowledge: request.knowledge, mode: "offscreen" });
        return;
      }

      const sourceEl = request.sourceElement;
      sourceEl.classList.add("is-sedimenting");
      scheduleTimeout(() => sourceEl.classList.remove("is-sedimenting"), SOURCE_DIM_DURATION_MS);

      spawnGhostLines(sourceEl, rects);

      const destination = getBrainOrbCenter();
      const now = performance.now();
      const totalWidth = rects.reduce((sum, rect) => sum + rect.width, 0) || 1;

      for (let i = 0; i < PARTICLE_COUNT; i++) {
        let pick = Math.random() * totalWidth;
        let chosen = rects[0]!;
        for (const rect of rects) {
          if (pick <= rect.width) {
            chosen = rect;
            break;
          }
          pick -= rect.width;
        }
        const sx = chosen.left + Math.random() * chosen.width;
        const sy = chosen.top + chosen.height * (0.25 + Math.random() * 0.55);
        const c1x = sx + (destination.x - sx) * (0.35 + Math.random() * 0.25) + (Math.random() - 0.3) * 110;
        const c1y = Math.min(sy, destination.y) - 35 - Math.random() * 85;
        const c2x = destination.x - 35 + (Math.random() - 0.5) * 70;
        const c2y = destination.y - 55 - Math.random() * 45;
        const delay = (i / PARTICLE_COUNT) * 210 + Math.random() * 65;
        const duration = 960 + Math.random() * 210;

        particles.push({
          sx,
          sy,
          c1x,
          c1y,
          c2x,
          c2y,
          tx: destination.x,
          ty: destination.y,
          start: now + delay,
          duration,
          size: 1.7 + Math.random() * 2.1,
          trail: [],
        });
      }

      if (!isJsdom && !rafId) {
        rafId = window.requestAnimationFrame(renderParticles);
      }

      scheduleTimeout(() => {
        emitBrainOrbImpact({ knowledge: request.knowledge, mode: "full" });
      }, ORB_IMPACT_DELAY_MS);
    });

    window.addEventListener("resize", syncCanvasSize);
    return () => {
      unsubscribe();
      window.removeEventListener("resize", syncCanvasSize);
      if (rafId) window.cancelAnimationFrame(rafId);
      for (const timer of timeouts) clearTimeout(timer);
      timeouts.clear();
      ghostLayerRef.current?.replaceChildren();
    };
  }, []);

  return (
    <>
      <div ref={ghostLayerRef} className="sediment-ghost-layer" aria-hidden="true" />
      <canvas ref={canvasRef} className="sediment-canvas" aria-hidden="true" />
    </>
  );
}
