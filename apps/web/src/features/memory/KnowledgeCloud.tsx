import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import type { KnowledgeCloudView, KnowledgeUnit } from "@clew/capture-contracts";
import { isRadialTransitionActive, onRadialTransitionIdle } from "../../app/radial-view-transition";
import { KnowledgeCloudScene } from "./knowledge-cloud-scene";
import type { KnowledgeAnchor } from "./knowledge-cloud-anchor";

export interface KnowledgeCloudHandle {
  overview(): void;
  focusNode(id: string): void;
  focusGroup(id: string): void;
  zoom(factor: number): void;
  anchor(id: string): KnowledgeAnchor | undefined;
  pauseForTransition(): void;
}

export const KnowledgeCloud = forwardRef<
  KnowledgeCloudHandle,
  {
    view: KnowledgeCloudView;
    units: KnowledgeUnit[];
    selected?: string;
    matches?: Set<string>;
    focusDepthEnabled?: boolean;
    onSelect(id: string): void;
  }
>(function KnowledgeCloud(props, ref) {
  const host = useRef<HTMLDivElement>(null);
  const scene = useRef<KnowledgeCloudScene>(undefined);
  const select = useRef(props.onSelect);
  select.current = props.onSelect;
  const latestProps = useRef(props);
  latestProps.current = props;
  const [error, setError] = useState(false);
  const [sceneReady, setSceneReady] = useState(() => !isRadialTransitionActive());

  useImperativeHandle(
    ref,
    () => ({
      overview: () => scene.current?.overview(),
      focusNode: (id) => scene.current?.focusNode(id),
      focusGroup: (id) => scene.current?.focusGroup(id),
      zoom: (factor) => scene.current?.zoom(factor),
      anchor: (id) => scene.current?.anchor(id),
      pauseForTransition: () => scene.current?.pauseForTransition(),
    }),
    [],
  );

  // 将 WebGL 上下文初始化与 GLSL 着色器编译与 460ms 圆形扩散动画完全解耦，避免动画中途卡顿掉帧。
  useEffect(() => {
    let cancelled = false;
    let rafId: number | undefined;

    const mountScene = () => {
      if (cancelled || !host.current || scene.current) return;
      try {
        const instance = new KnowledgeCloudScene(
          host.current,
          (id) => select.current(id),
          (lost) => setError(lost),
        );
        scene.current = instance;
        const current = latestProps.current;
        instance.setData(current.view, current.units);
        instance.setFocusDepthEnabled(current.focusDepthEnabled ?? true);
        instance.setSelection(current.selected, current.matches);
        setSceneReady(true);
      } catch {
        setError(true);
      }
    };

    let cancelIdle: (() => void) | undefined;
    if (isRadialTransitionActive()) {
      cancelIdle = onRadialTransitionIdle(() => {
        if (cancelled) return;
        rafId = window.requestAnimationFrame(() => {
          if (!cancelled) mountScene();
        });
      });
    } else {
      mountScene();
    }

    return () => {
      cancelled = true;
      cancelIdle?.();
      if (rafId !== undefined) window.cancelAnimationFrame(rafId);
      const current = scene.current;
      scene.current = undefined;
      if (current) {
        current.dispose(isRadialTransitionActive());
      }
    };
  }, []);

  useEffect(() => {
    scene.current?.setData(props.view, props.units);
  }, [props.view, props.units]);

  useEffect(() => {
    scene.current?.setFocusDepthEnabled(props.focusDepthEnabled ?? true);
  }, [props.focusDepthEnabled]);

  useEffect(() => {
    scene.current?.setSelection(props.selected, props.matches);
  }, [props.selected, props.matches, props.view]);

  return (
    <div
      className="brain-cloud__viewport"
      ref={host}
      style={{
        opacity: sceneReady || error ? 1 : 0,
        transition: "opacity 200ms ease-out",
      }}
    >
      {error ? (
        <p role="status" className="brain-cloud__canvas-error">
          当前浏览器无法显示三维画面。仍可使用知识列表查看、回溯和发起对话。
        </p>
      ) : null}
    </div>
  );
});
