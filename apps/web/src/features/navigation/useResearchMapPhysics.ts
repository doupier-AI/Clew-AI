import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ResearchGraphObservation } from "@clew/capture-contracts";
import { isRadialTransitionActive, onRadialTransitionIdle } from "../../app/radial-view-transition";
import type { MapPoint } from "./research-map-geometry";
import { createResearchMapPhysics, type MapPhysicsSettings, type ResearchMapPhysics } from "./research-map-physics";

export function useResearchMapPhysics(
  observation: ResearchGraphObservation,
  settings: Readonly<MapPhysicsSettings>,
  focusId: string | undefined,
  resetToken: number,
  adjusting = false,
  cachedPositions?: ReadonlyMap<string, MapPoint>,
  onPositionsSettled?: (positions: Map<string, MapPoint>) => void,
) {
  const engineRef = useRef<ResearchMapPhysics | null>(null);
  if (!engineRef.current) {
    engineRef.current = createResearchMapPhysics(observation, settings, {
      initialPositions: cachedPositions,
      deferWarmup: isRadialTransitionActive(),
    });
  }
  const [positions, setPositions] = useState(() => engineRef.current!.positions());
  const [framingPositions, setFramingPositions] = useState(() => engineRef.current!.activePositions());
  const [active, setActive] = useState(engineRef.current.active || engineRef.current.warmupPending);
  const frameRef = useRef<number | undefined>(undefined);
  const resetRef = useRef(resetToken);
  const onSettledRef = useRef(onPositionsSettled);
  onSettledRef.current = onPositionsSettled;

  const publish = useCallback(() => {
    const nextPositions = engineRef.current!.positions();
    const isActive = engineRef.current!.active;
    setPositions(nextPositions);
    setActive(isActive || engineRef.current!.warmupPending);
    if (!isActive && !engineRef.current!.warmupPending) {
      onSettledRef.current?.(nextPositions);
    }
  }, []);

  const start = useCallback(() => {
    if (frameRef.current !== undefined || !engineRef.current!.active) return;
    const tick = () => {
      frameRef.current = undefined;
      engineRef.current!.step();
      publish();
      if (engineRef.current!.active) frameRef.current = requestAnimationFrame(tick);
    };
    setActive(true);
    frameRef.current = requestAnimationFrame(tick);
  }, [publish]);

  useLayoutEffect(() => {
    if (resetRef.current !== resetToken) {
      engineRef.current!.dispose();
      engineRef.current = createResearchMapPhysics(observation, settings);
      resetRef.current = resetToken;
      setFramingPositions(engineRef.current.activePositions());
      publish();
    } else if (engineRef.current!.sync(observation)) {
      publish();
    }
    engineRef.current!.focus(focusId);
    start();
  }, [observation, focusId, resetToken, settings, publish, start]);

  useLayoutEffect(() => {
    if (engineRef.current!.setSettings(settings)) start();
  }, [settings, start]);

  useLayoutEffect(() => {
    engineRef.current!.setAdjusting(adjusting);
    start();
  }, [adjusting, resetToken, start]);

  // 圆形扩散转场结束后再执行延后的冷启动物理冷却，不与 460ms clip-path 抢主线程。
  useEffect(() => {
    if (!engineRef.current?.warmupPending) {
      if (!engineRef.current?.active) {
        onSettledRef.current?.(engineRef.current!.positions());
      }
      return;
    }
    let cancelled = false;
    let rafId: number | undefined;
    const cancelIdle = onRadialTransitionIdle(() => {
      if (cancelled || !engineRef.current) return;
      rafId = requestAnimationFrame(() => {
        if (cancelled || !engineRef.current) return;
        if (engineRef.current.runDeferredWarmup()) {
          setFramingPositions(engineRef.current.activePositions());
          publish();
        }
      });
    });
    return () => {
      cancelled = true;
      cancelIdle();
      if (rafId !== undefined) cancelAnimationFrame(rafId);
    };
  }, [publish]);

  useEffect(() => {
    start();
    return () => {
      if (frameRef.current !== undefined) cancelAnimationFrame(frameRef.current);
      frameRef.current = undefined;
      if (engineRef.current) {
        // 卸载清理前主动冲刷当前节点坐标，早退不丢拖拽结果。
        if (!engineRef.current.warmupPending) {
          onSettledRef.current?.(engineRef.current.positions());
        }
        engineRef.current.dispose();
      }
    };
  }, [start]);

  return { engine: engineRef.current, positions, framingPositions, active, publish, start };
}
