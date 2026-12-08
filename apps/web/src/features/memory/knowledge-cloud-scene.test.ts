import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as THREE from "three";
import type { KnowledgeCloudView, KnowledgeUnit } from "@clew/capture-contracts";

interface MockOrbitControlsHandle {
  enableDamping: boolean;
  dampingFactor: number;
  minDistance: number;
  maxDistance: number;
  target: THREE.Vector3;
  emitChangeOnUpdate: boolean;
  dispatch(type: string): void;
}

const { mockControlsInstances, mockRendererRender, mockRendererDispose } = vi.hoisted(() => ({
  mockControlsInstances: [] as MockOrbitControlsHandle[],
  mockRendererRender: vi.fn(),
  mockRendererDispose: vi.fn(),
}));

vi.mock("three", async (importOriginal) => {
  const actual = await importOriginal<typeof import("three")>();
  class MockWebGLRenderer {
    readonly domElement = document.createElement("canvas");
    setClearColor = vi.fn();
    setPixelRatio = vi.fn();
    setSize = vi.fn();
    render = mockRendererRender;
    dispose = mockRendererDispose;
  }
  return {
    ...actual,
    WebGLRenderer: MockWebGLRenderer,
  };
});

vi.mock("three/addons/controls/OrbitControls.js", async () => {
  const actualThree = await vi.importActual<typeof import("three")>("three");
  class MockOrbitControls implements MockOrbitControlsHandle {
    enableDamping = false;
    dampingFactor = 0.1;
    minDistance = 0;
    maxDistance = 1000;
    target = new actualThree.Vector3();
    emitChangeOnUpdate = false;
    private listeners = new Map<string, Set<() => void>>();

    constructor(_camera: THREE.Camera, _domElement: HTMLElement) {
      mockControlsInstances.push(this);
    }

    listenToKeyEvents() {}

    addEventListener(type: string, listener: () => void) {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(listener);
    }

    removeEventListener(type: string, listener: () => void) {
      this.listeners.get(type)?.delete(listener);
    }

    dispatch(type: string) {
      for (const listener of this.listeners.get(type) ?? []) {
        listener();
      }
    }

    update() {
      // Reproduces real three/addons/controls/OrbitControls.js L916 synchronous "change" dispatch during damping/transition.
      if (this.emitChangeOnUpdate) {
        this.dispatch("change");
      }
      return this.emitChangeOnUpdate;
    }

    dispose() {
      this.listeners.clear();
    }
  }
  return {
    OrbitControls: MockOrbitControls,
  };
});

import { KnowledgeCloudScene } from "./knowledge-cloud-scene";

const SAMPLE_UNITS: KnowledgeUnit[] = [
  {
    id: "k1",
    title: "精确率与召回率",
    summary: "分类指标权衡",
    version: "v1",
    status: "active",
    taskId: "t1",
    promptVersion: "v1",
    createdAt: "2026-12-01T00:00:00Z",
    source: {
      sessionId: "s1",
      nodeId: "n1",
      assistantMessageId: "a1",
      assistantVersion: "v1",
      assistantUpdatedAt: "2026-12-01T00:00:00Z",
      userMessageId: "u1",
      userVersion: "v1",
      userUpdatedAt: "2026-12-01T00:00:00Z",
    },
  },
  {
    id: "k2",
    title: "正则化与泛化",
    summary: "约束模型复杂度",
    version: "v1",
    status: "active",
    taskId: "t2",
    promptVersion: "v1",
    createdAt: "2026-12-02T00:00:00Z",
    source: {
      sessionId: "s1",
      nodeId: "n2",
      assistantMessageId: "a2",
      assistantVersion: "v1",
      assistantUpdatedAt: "2026-12-02T00:00:00Z",
      userMessageId: "u2",
      userVersion: "v1",
      userUpdatedAt: "2026-12-02T00:00:00Z",
    },
  },
];

const SAMPLE_VIEW: KnowledgeCloudView = {
  status: "ready",
  groups: [
    { id: "g1", title: "机器学习基础", knowledgeIds: ["k1", "k2"], center: [0, 0, 0], radius: 4 },
  ],
  nodes: [
    { knowledgeId: "k1", groupId: "g1", position: [-2, 0, 0] },
    { knowledgeId: "k2", groupId: "g1", position: [2, 0, 0] },
  ],
  links: [
    { sourceId: "k1", targetId: "k2", strength: "strong" },
  ],
};

function setupDomAndRaf(reducedMotionMatches = false) {
  let nextId = 1;
  let nowMs = 1000;
  const pending = new Map<number, FrameRequestCallback>();
  let resizeCallback: ResizeObserverCallback | undefined;

  const rafSpy = vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb: FrameRequestCallback) => {
    const id = nextId++;
    pending.set(id, cb);
    return id;
  });
  const cafSpy = vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation((id: number) => {
    pending.delete(id);
  });
  const perfSpy = vi.spyOn(performance, "now").mockImplementation(() => nowMs);

  const reducedMotionListeners = new Set<() => void>();
  let reducedMotion = reducedMotionMatches;
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      get matches() {
        return query.includes("prefers-reduced-motion") ? reducedMotion : false;
      },
      media: query,
      addEventListener: (_event: string, cb: () => void) => {
        if (query.includes("prefers-reduced-motion")) reducedMotionListeners.add(cb);
      },
      removeEventListener: (_event: string, cb: () => void) => {
        if (query.includes("prefers-reduced-motion")) reducedMotionListeners.delete(cb);
      },
    })),
  );

  class MockResizeObserver {
    constructor(cb: ResizeObserverCallback) {
      resizeCallback = cb;
    }
    observe() {}
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", MockResizeObserver);

  const host = document.createElement("div");
  Object.defineProperty(host, "clientWidth", { configurable: true, value: 1200 });
  Object.defineProperty(host, "clientHeight", { configurable: true, value: 800 });
  host.getBoundingClientRect = () =>
    ({ left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  document.body.append(host);

  const flushFrame = (stepMs = 16) => {
    nowMs += stepMs;
    const batch = [...pending.entries()];
    pending.clear();
    for (const [, cb] of batch) {
      cb(nowMs);
    }
    return batch.length;
  };

  return {
    host,
    pending,
    flushFrame,
    triggerResize: () => resizeCallback?.([], {} as ResizeObserver),
    setReducedMotion: (next: boolean) => {
      reducedMotion = next;
      for (const listener of reducedMotionListeners) listener();
    },
    cleanup: () => {
      host.remove();
      rafSpy.mockRestore();
      cafSpy.mockRestore();
      perfSpy.mockRestore();
      vi.unstubAllGlobals();
    },
  };
}

function setVisibilityState(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("KnowledgeCloudScene rAF single-track invariants", () => {
  beforeEach(() => {
    mockControlsInstances.length = 0;
    mockRendererRender.mockClear();
    mockRendererDispose.mockClear();
    setVisibilityState("visible");
  });

  afterEach(() => {
    setVisibilityState("visible");
  });

  it("never forks rAF when OrbitControls.update() synchronously dispatches change during animate()", () => {
    const env = setupDomAndRaf(false);
    try {
      const scene = new KnowledgeCloudScene(env.host, vi.fn());
      const controls = mockControlsInstances.at(-1)!;
      scene.setData(SAMPLE_VIEW, SAMPLE_UNITS);

      // Simulate active OrbitControls damping / transition: every controls.update() synchronously emits "change"
      controls.emitChangeOnUpdate = true;
      scene.focusNode("k1");
      expect(env.pending.size).toBe(1);

      for (let frame = 0; frame < 20; frame += 1) {
        const ran = env.flushFrame(16);
        expect(ran).toBe(1);
        expect(env.pending.size).toBe(1);
      }
      // Strictly 1 WebGL render pass per frame (regression guard against 2^N fork bomb from 2169cafe)
      expect(mockRendererRender).toHaveBeenCalledTimes(20);

      scene.dispose();
      expect(env.pending.size).toBe(0);
    } finally {
      env.cleanup();
    }
  });

  it("maintains pendingRafs <= 1 under same-frame event storms and leaves zero leaks on pause/contextLost/dispose", () => {
    const env = setupDomAndRaf(false);
    const onContextLossChange = vi.fn();
    try {
      const scene = new KnowledgeCloudScene(env.host, vi.fn(), onContextLossChange);
      const controls = mockControlsInstances.at(-1)!;
      controls.emitChangeOnUpdate = true;
      scene.setData(SAMPLE_VIEW, SAMPLE_UNITS);

      // Bombard every scheduling trigger in a single frame window
      controls.dispatch("start");
      controls.dispatch("change");
      env.triggerResize();
      scene.focusNode("k1");
      scene.focusGroup("g1");
      scene.overview(true);
      scene.zoom(0.8);
      scene.setSelection("k2", new Set(["k2"]));
      expect(env.pending.size).toBe(1);

      expect(env.flushFrame(16)).toBe(1);
      expect(env.pending.size).toBe(1);

      // Tab hide cancels rAF; tab show resumes with exactly 1 rAF
      setVisibilityState("hidden");
      expect(env.pending.size).toBe(0);
      setVisibilityState("visible");
      expect(env.pending.size).toBe(1);

      // WebGL context loss stops rAF and ignores incoming events until restored
      const canvas = env.host.querySelector("canvas")!;
      canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
      expect(onContextLossChange).toHaveBeenCalledWith(true);
      expect(env.pending.size).toBe(0);
      controls.dispatch("change");
      scene.zoom(0.9);
      expect(env.pending.size).toBe(0);

      canvas.dispatchEvent(new Event("webglcontextrestored"));
      expect(onContextLossChange).toHaveBeenCalledWith(false);
      expect(env.pending.size).toBe(1);

      // pauseForTransition immediately zeroes pending rAF
      scene.pauseForTransition();
      expect(env.pending.size).toBe(0);
      controls.dispatch("change");
      expect(env.pending.size).toBe(0);

      // dispose leaves zero pending rAF and ignores further events
      scene.dispose();
      setVisibilityState("hidden");
      setVisibilityState("visible");
      controls.dispatch("change");
      expect(env.pending.size).toBe(0);
    } finally {
      env.cleanup();
    }
  });

  it("renders on-demand in reduced-motion mode and settles back to 0 pending rAF", () => {
    const env = setupDomAndRaf(true);
    try {
      const scene = new KnowledgeCloudScene(env.host, vi.fn());
      const controls = mockControlsInstances.at(-1)!;
      scene.setData(SAMPLE_VIEW, SAMPLE_UNITS);
      expect(env.pending.size).toBe(1);

      expect(env.flushFrame(16)).toBe(1);
      expect(env.pending.size).toBe(0);

      // External control change wakes strictly 1 frame, then goes idle again
      controls.dispatch("change");
      expect(env.pending.size).toBe(1);
      expect(env.flushFrame(16)).toBe(1);
      expect(env.pending.size).toBe(0);

      scene.dispose();
    } finally {
      env.cleanup();
    }
  });
});
