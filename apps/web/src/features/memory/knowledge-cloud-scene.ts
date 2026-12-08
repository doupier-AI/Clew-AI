import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { KNOWLEDGE_CLOUD_OVERVIEW_DIRECTION, type KnowledgeCloudView, type KnowledgeUnit } from "@clew/capture-contracts";
import { constellationLineGeometry, constellationLineMaterial, NEURON_RADIUS, type CloudMotion } from "./knowledge-cloud-neural";
import { cloudCircleOfConfusion } from "./knowledge-cloud-lens";
import { cloudSphereMaterial } from "./knowledge-cloud-sphere";
import type { KnowledgeAnchor } from "./knowledge-cloud-anchor";
import { cloudOverviewDirection } from "./knowledge-cloud-framing";
import { onRadialTransitionIdle } from "../../app/radial-view-transition";

type Item = { mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>; label: HTMLButtonElement; base: THREE.Vector3; offset: THREE.Vector3; phase: number; groupId: string; color: THREE.Color; vis: number };
type Filament = { mesh: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>; sourceId: string; targetId: string; strong: boolean };
type Label = { element: HTMLButtonElement; point: THREE.Vector3; nodeId?: string; groupId: string };
type Transition = { start: number; from: THREE.Vector3; to: THREE.Vector3; targetFrom: THREE.Vector3; targetTo: THREE.Vector3; fovFrom: number; fovTo: number };

const FALLBACK_CLUSTER_PALETTE = ["#dbd5cd", "#b5afa7", "#918b84"] as const;

let activeCloudScene: KnowledgeCloudScene | null = null;
let activeCloudSceneGeneration = 0;

/**
 * 退出 /knowledge 转场前调用：保持 preserveDrawingBuffer: false，
 * 仅在抓拍前同步补渲染 1 帧，并返回在 transition.ready 后停 rAF 的代次守卫回调。
 */
export function prepareActiveKnowledgeCloudForTransition(): { generation: number; pauseAfterReady: () => void } {
  const scene = activeCloudScene;
  const generation = activeCloudSceneGeneration;
  scene?.renderFrameForTransition();
  return {
    generation,
    pauseAfterReady: () => {
      if (activeCloudScene === scene && activeCloudSceneGeneration === generation) {
        scene?.pauseForTransition();
      }
    },
  };
}

/** Fits portrait and landscape viewports without changing world-space node sizes. */
export function cloudCameraDistance(radius: number, aspect: number, fov = 45): number {
  const vertical = THREE.MathUtils.degToRad(fov) / 2;
  const horizontal = Math.atan(Math.tan(vertical) * aspect);
  return Math.max(radius, 2.4) / Math.sin(Math.min(vertical, horizontal)) * 1.15;
}

/** Bounds OrbitControls maxDistance well below camera.far so zooming out never clips the particle cloud. */
export function cloudCameraMaxDistance(overviewDistance = 24, cameraFar = 1000): number {
  const safeDistance = Number.isFinite(overviewDistance) && overviewDistance > 0 ? overviewDistance : 24;
  const safeFar = Number.isFinite(cameraFar) && cameraFar > 10 ? cameraFar : 1000;
  const upperBound = Math.max(10, safeFar * 0.45);
  return Math.min(upperBound, Math.max(80, safeDistance * 3.2));
}

export class KnowledgeCloudScene {
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(45, 1, 0.1, 1000);
  private readonly renderer = new THREE.WebGLRenderer({ antialias: true });
  private readonly controls: OrbitControls;
  private readonly geometry = new THREE.PlaneGeometry(1, 1);
  private readonly content = new THREE.Group();
  private readonly overlay = document.createElement("div");
  private readonly items = new Map<string, Item>();
  private readonly adjacent = new Map<string, Set<string>>();
  private filaments: Filament[] = [];
  private referenceRing?: THREE.LineLoop<THREE.BufferGeometry, THREE.LineBasicMaterial>;
  private nebulaSprites: THREE.Sprite[] = [];
  private nebulaTexture?: THREE.CanvasTexture;
  private readonly motion: CloudMotion = {
    time: { value: 0 },
    projectionScale: { value: 1 },
    focusDepth: { value: 20 },
    blurScale: { value: 0 },
    viewRotation: { value: new THREE.Matrix3() },
    dark: { value: 1 },
  };
  private readonly themeObserver = new MutationObserver(() => this.updateTheme());
  private readonly darkScheme = window.matchMedia("(prefers-color-scheme: dark)");
  private accent = new THREE.Color("#e7793b");
  private palette: THREE.Color[] = FALLBACK_CLUSTER_PALETTE.map((hex) => new THREE.Color(hex));
  private visibleLabels = new Set<HTMLButtonElement>();
  private nextLabelUpdate = 0;
  private focusAmount = 0;
  private focalDepth = 20;
  private focusedNode?: string;
  private focusedGroupId: string | null = null;
  private focusDepthEnabled = true;
  private isDragging = false;
  private dragFade = 0;
  private lastFrame = performance.now();
  private labels: Label[] = [];
  private view?: KnowledgeCloudView;
  private signature = "";
  private selected?: string;
  private hovered?: string;
  private matches?: Set<string>;
  private transition?: Transition;
  private frame = 0;
  private readonly resize: ResizeObserver;
  private clickStart?: { x: number; y: number };
  private readonly pointers = new Set<number>();
  private readonly reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  private hadGroups = false;
  private overviewDirection = new THREE.Vector3(...KNOWLEDGE_CLOUD_OVERVIEW_DIRECTION);
  private readonly generation = ++activeCloudSceneGeneration;
  private disposed = false;
  private glReleased = false;
  private contextLost = false;
  private hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
  private cancelDeferredRelease?: () => void;

  constructor(
    private readonly host: HTMLElement,
    private readonly onSelect: (id: string) => void,
    private readonly onContextLossChange?: (lost: boolean) => void,
  ) {
    activeCloudScene = this;
    this.renderer.setClearColor(0x202426, 1);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.domElement.style.background = "#202426";
    this.renderer.domElement.tabIndex = 0;
    this.renderer.domElement.setAttribute("aria-label", "三维知识空间。拖动旋转，右键拖动平移，滚轮缩放；也可使用旁边的知识列表。");
    this.renderer.domElement.className = "brain-cloud__canvas";
    this.overlay.className = "brain-cloud__labels";
    host.append(this.renderer.domElement, this.overlay);
    this.scene.add(this.content);
    this.updateTheme();
    this.themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "style", "class"] });
    this.darkScheme.addEventListener("change", this.updateTheme);
    this.reducedMotion.addEventListener("change", this.handleReducedMotionChange);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = !this.reducedMotion.matches;
    this.controls.dampingFactor = 0.1;
    this.controls.minDistance = 1.3;
    this.controls.maxDistance = cloudCameraMaxDistance(24, this.camera.far);
    this.controls.listenToKeyEvents(this.renderer.domElement);
    this.controls.addEventListener("start", this.handleControlStart);
    this.controls.addEventListener("end", this.handleControlEnd);
    this.controls.addEventListener("change", this.handleControlChange);
    this.renderer.domElement.addEventListener("pointerdown", this.pointerDown);
    this.renderer.domElement.addEventListener("pointerup", this.pointerUp);
    this.renderer.domElement.addEventListener("pointercancel", this.pointerCancel);
    this.renderer.domElement.addEventListener("pointermove", this.pointerMove);
    this.renderer.domElement.addEventListener("pointerleave", this.pointerLeave);
    this.renderer.domElement.addEventListener("keydown", this.keyDown);
    this.renderer.domElement.addEventListener("webglcontextlost", this.handleContextLost);
    this.renderer.domElement.addEventListener("webglcontextrestored", this.handleContextRestored);
    document.addEventListener("visibilitychange", this.handleVisibilityChange);
    this.resize = new ResizeObserver(() => {
      this.resizeCanvas();
      this.scheduleFrame();
    });
    this.resize.observe(host);
    this.resizeCanvas();
    this.scheduleFrame();
  }

  private getNebulaTexture(): THREE.CanvasTexture | undefined {
    if (this.nebulaTexture) return this.nebulaTexture;
    const canvas = document.createElement("canvas");
    canvas.width = 128;
    canvas.height = 128;
    const ctx = canvas.getContext("2d");
    if (!ctx) return undefined;
    const grad = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
    grad.addColorStop(0, "rgba(255, 255, 255, 1)");
    grad.addColorStop(0.45, "rgba(255, 255, 255, 0.32)");
    grad.addColorStop(1, "rgba(255, 255, 255, 0)");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 128, 128);
    this.nebulaTexture = new THREE.CanvasTexture(canvas);
    return this.nebulaTexture;
  }

  private updateTheme = () => {
    const style = getComputedStyle(this.host);
    const space = style.getPropertyValue("--cloud-space").trim() || "#202426";
    const accent = style.getPropertyValue("--color-ai").trim() || "#e7793b";
    this.renderer.setClearColor(new THREE.Color(space));
    this.accent.set(accent);
    this.motion.dark.value = 1;
    this.palette = FALLBACK_CLUSTER_PALETTE.map((fallback, index) => {
      const token = style.getPropertyValue(`--cloud-cluster-${index}`).trim();
      return new THREE.Color(token || fallback);
    });
    this.paintNodes();
  };

  private groupColor(id: string): THREE.Color {
    const hash = [...id].reduce((sum, char) => (Math.imul(sum, 31) + char.charCodeAt(0)) >>> 0, 0);
    return this.palette[hash % this.palette.length] ?? this.accent;
  }

  private resizeCanvas() {
    const width = this.host.clientWidth;
    const height = this.host.clientHeight;
    if (!width || !height) return;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height);
    if (this.view && !this.focusedNode) this.overview(false);
  }

  private button(text: string, className: string, action: () => void): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = className;
    button.textContent = text;
    button.addEventListener("click", action);
    this.overlay.append(button);
    return button;
  }

  setData(view: KnowledgeCloudView, units: KnowledgeUnit[]) {
    const signature = JSON.stringify([view.groups, view.nodes, view.links, units.map((unit) => [unit.id, unit.title])]);
    this.view = view;
    if (signature === this.signature) return;
    this.signature = signature;
    this.overviewDirection = cloudOverviewDirection(view.groups);
    const wasEmpty = !this.items.size;
    this.clearContent();
    const titles = new Map(units.map((unit) => [unit.id, unit.title]));
    const bounds = new THREE.Box3();

    const nebulaMap = this.getNebulaTexture();
    for (const group of view.groups) {
      const label = this.button(`${group.title} · ${group.knowledgeIds.length}`, "brain-cloud__group-label", () =>
        this.focusGroup(group.id),
      );
      label.setAttribute("aria-label", `聚焦主题：${group.title}`);
      this.labels.push({
        element: label,
        point: new THREE.Vector3(...group.center).add(new THREE.Vector3(0, group.radius + 0.7, 0)),
        groupId: group.id,
      });

      if (nebulaMap && group.id !== "pending") {
        const spriteMat = new THREE.SpriteMaterial({
          map: nebulaMap,
          color: this.groupColor(group.id),
          transparent: true,
          opacity: 0.075,
          depthWrite: false,
        });
        const sprite = new THREE.Sprite(spriteMat);
        sprite.position.fromArray(group.center);
        sprite.scale.setScalar(Math.max(5.5, (group.radius + 1.2) * 2.4));
        sprite.frustumCulled = false;
        this.content.add(sprite);
        this.nebulaSprites.push(sprite);
      }
    }

    for (const node of view.nodes) {
      const title = titles.get(node.knowledgeId);
      if (!title) continue;
      const phase = [...node.knowledgeId].reduce((sum, character, i) => sum + character.charCodeAt(0) * (i + 1), 0) * 0.37;
      const mesh = new THREE.Mesh(this.geometry, cloudSphereMaterial(this.motion, phase));
      mesh.position.fromArray(node.position);
      mesh.frustumCulled = false;
      mesh.renderOrder = 2;
      this.content.add(mesh);
      bounds.expandByPoint(mesh.position);

      const label = this.button(title, "brain-cloud__node-label", () => this.choose(node.knowledgeId));
      label.dataset.cloudNode = node.knowledgeId;
      label.setAttribute("aria-label", `查看知识：${title}`);
      label.addEventListener("pointerenter", () => {
        this.hovered = node.knowledgeId;
      });
      label.addEventListener("pointerleave", () => {
        this.hovered = undefined;
      });
      label.addEventListener("focus", () => {
        this.hovered = node.knowledgeId;
      });
      label.addEventListener("blur", () => {
        this.hovered = undefined;
      });
      this.items.set(node.knowledgeId, {
        mesh,
        label,
        base: mesh.position.clone(),
        offset: new THREE.Vector3(),
        phase,
        groupId: node.groupId,
        color: new THREE.Color(),
        vis: 1,
      });
      this.labels.push({ element: label, point: mesh.position, nodeId: node.knowledgeId, groupId: node.groupId });
    }

    if (!bounds.isEmpty()) {
      const center = bounds.getCenter(new THREE.Vector3());
      const ringRadius = Math.max(4.5, bounds.getSize(new THREE.Vector3()).length() * 0.56);
      const ringPts: THREE.Vector3[] = [];
      for (let i = 0; i < 96; i++) {
        const theta = (i / 96) * Math.PI * 2;
        ringPts.push(new THREE.Vector3(center.x + Math.cos(theta) * ringRadius, center.y, center.z + Math.sin(theta) * ringRadius));
      }
      const ringGeo = new THREE.BufferGeometry().setFromPoints(ringPts);
      const ringMat = new THREE.LineBasicMaterial({
        color: 0xc1c4c5,
        transparent: true,
        opacity: 0.09,
        depthWrite: false,
      });
      this.referenceRing = new THREE.LineLoop(ringGeo, ringMat);
      this.referenceRing.frustumCulled = false;
      this.content.add(this.referenceRing);
    }

    for (const link of view.links) {
      const from = this.items.get(link.sourceId);
      const to = this.items.get(link.targetId);
      if (!from || !to) continue;
      if (!this.adjacent.has(link.sourceId)) this.adjacent.set(link.sourceId, new Set());
      if (!this.adjacent.has(link.targetId)) this.adjacent.set(link.targetId, new Set());
      this.adjacent.get(link.sourceId)!.add(link.targetId);
      this.adjacent.get(link.targetId)!.add(link.sourceId);

      const material = constellationLineMaterial(this.motion);
      material.uniforms.sourceOffset!.value = from.offset;
      material.uniforms.targetOffset!.value = to.offset;
      const mesh = new THREE.Mesh(constellationLineGeometry(from.base, to.base), material);
      mesh.frustumCulled = false;
      mesh.renderOrder = 1;
      this.content.add(mesh);
      this.filaments.push({ mesh, sourceId: link.sourceId, targetId: link.targetId, strong: link.strength === "strong" });
    }

    if (this.focusedNode && !this.items.has(this.focusedNode)) this.focusedNode = undefined;
    this.paintNodes();
    const firstGrouping = !this.hadGroups && view.status === "ready";
    if (view.status === "ready") this.hadGroups = true;
    if (wasEmpty || firstGrouping) this.overview(false);
  }

  setFocusDepthEnabled(enabled: boolean) {
    if (this.focusDepthEnabled === enabled) return;
    this.focusDepthEnabled = enabled;
    if (enabled && this.selected) {
      this.focusedNode = undefined;
      this.focusNode(this.selected);
    } else if (!enabled) {
      this.focusedNode = undefined;
      this.paintNodes();
      if (this.camera.fov < 44) {
        this.moveTo(
          this.controls.target.clone(),
          4,
          true,
          false,
          false,
          this.camera.position.distanceTo(this.controls.target),
        );
      }
    }
  }

  setSelection(id?: string, matches?: Set<string>) {
    this.selected = id;
    this.matches = matches;
    if (!id) this.focusedNode = undefined;
    this.paintNodes();
  }

  private paintNodes() {
    const activeTarget = this.selected ?? this.focusedNode;
    const activeNeighbors = activeTarget ? this.adjacent.get(activeTarget) : undefined;
    for (const [id, item] of this.items) {
      const active = id === activeTarget;
      const inFocusGroup = !this.focusedGroupId || item.groupId === this.focusedGroupId;
      item.color.copy(this.groupColor(item.groupId));
      const uniforms = item.mesh.material.uniforms;
      uniforms.color!.value.copy(item.color);
      uniforms.accent!.value.copy(this.accent);
      uniforms.emphasis!.value = active ? 1 : id === this.hovered ? 0.5 : 0;

      let vis = active ? 1 : 0.92;
      if (this.focusedNode && this.focusDepthEnabled) {
        vis = active ? 1 : activeNeighbors?.has(id) ? 0.9 : 0.42;
      } else if (this.focusedGroupId) {
        vis = inFocusGroup ? 0.96 : 0.28;
      }
      if (this.matches && !this.matches.has(id) && !active) vis = 0.22;
      item.vis = vis;
      uniforms.visibility!.value = vis;

      item.label.setAttribute("aria-pressed", String(active));
      item.label.classList.toggle("is-selected", active);
      item.label.classList.toggle("is-match", Boolean(this.matches?.has(id)));
      item.label.classList.toggle("is-muted", Boolean(this.matches && !this.matches.has(id) && !active));
    }

    for (const item of this.filaments) {
      const active = item.sourceId === activeTarget || item.targetId === activeTarget || item.sourceId === this.hovered || item.targetId === this.hovered;
      item.mesh.material.uniforms.emphasis!.value = active ? 1 : 0;
      const sourceItem = this.items.get(item.sourceId);
      const targetItem = this.items.get(item.targetId);
      const inFocusedGroup = !this.focusedGroupId || sourceItem?.groupId === this.focusedGroupId || targetItem?.groupId === this.focusedGroupId;

      // Quiet straight constellation hairlines: suggestive whisper-subtle ties
      const restingBase = item.strong ? 0.105 : 0.028;
      const focusScale = this.focusedNode && this.focusDepthEnabled ? 0.18 : inFocusedGroup ? 1 : 0.2;
      let vis = active ? 0.34 : restingBase * focusScale;
      if (this.matches && !this.matches.has(item.sourceId) && !this.matches.has(item.targetId)) vis *= 0.3;

      item.mesh.material.uniforms.visibility!.value = vis;
      if (sourceItem) item.mesh.material.uniforms.sourceColor!.value.copy(sourceItem.color);
      if (targetItem) item.mesh.material.uniforms.targetColor!.value.copy(targetItem.color);
      item.mesh.material.uniforms.accent!.value.copy(this.accent);
    }

    for (const label of this.labels) {
      if (!label.nodeId) {
        label.element.style.setProperty("--cluster-color", `#${this.groupColor(label.groupId).getHexString()}`);
      }
    }
    this.nextLabelUpdate = 0;
    this.scheduleFrame();
  }

  private moveTo(target: THREE.Vector3, radius: number, animate = true, overview = false, focus = false, fittedDistance?: number) {
    const direction = overview ? this.overviewDirection.clone() : this.camera.position.clone().sub(this.controls.target);
    if (!direction.lengthSq()) direction.fromArray(KNOWLEDGE_CLOUD_OVERVIEW_DIRECTION);
    const fov = focus ? 26 : 45;
    let distance = fittedDistance ?? cloudCameraDistance(radius, this.camera.aspect, fov);
    if (focus) {
      const idealDistance = (NEURON_RADIUS * this.host.clientHeight) / (Math.tan(THREE.MathUtils.degToRad(fov) / 2) * 44);
      distance = Math.max(3.6, Math.min(idealDistance, this.camera.position.distanceTo(target) * 0.58));
      direction.normalize();
    }
    const to = target.clone().add(direction.normalize().multiplyScalar(distance));
    if (!animate || this.reducedMotion.matches) {
      this.transition = undefined;
      this.camera.position.copy(to);
      this.controls.target.copy(target);
      this.camera.fov = fov;
      this.camera.updateProjectionMatrix();
      this.controls.update();
    } else {
      this.transition = {
        start: performance.now(),
        from: this.camera.position.clone(),
        to,
        targetFrom: this.controls.target.clone(),
        targetTo: target,
        fovFrom: this.camera.fov,
        fovTo: fov,
      };
    }
    this.scheduleFrame();
  }

  overview(animate = true) {
    this.focusedNode = undefined;
    this.focusedGroupId = null;
    this.paintNodes();
    if (!this.view?.nodes.length) return;
    const box = new THREE.Box3();
    for (const node of this.view.nodes) box.expandByPoint(new THREE.Vector3(...node.position));
    box.expandByScalar(2.5);
    const center = box.getCenter(new THREE.Vector3());
    const radius = box.getSize(new THREE.Vector3()).length() / 2;
    this.camera.far = Math.max(1000, radius * 20);
    const direction = this.overviewDirection.clone().normalize();
    const right = new THREE.Vector3().crossVectors(this.camera.up, direction).normalize();
    const up = new THREE.Vector3().crossVectors(direction, right);
    const tan = Math.tan(THREE.MathUtils.degToRad(45) / 2);
    const distance =
      Math.max(
        8,
        ...this.view.nodes.map((node) => {
          const point = new THREE.Vector3(...node.position).sub(center);
          return (
            Math.max((Math.abs(point.dot(right)) + 1.5) / (tan * this.camera.aspect), (Math.abs(point.dot(up)) + 2.5) / tan) +
            point.dot(direction)
          );
        }),
      ) * 1.16;
    this.controls.maxDistance = cloudCameraMaxDistance(distance, this.camera.far);
    this.moveTo(center, radius, animate, true, false, distance);
  }

  focusNode(id: string) {
    const item = this.items.get(id);
    if (!item) return;
    this.focusedGroupId = null;
    if (!this.focusDepthEnabled) {
      this.focusedNode = undefined;
      this.paintNodes();
      return;
    }
    if (this.focusedNode === id) return;
    this.focusedNode = id;
    this.paintNodes();
    this.moveTo(item.mesh.position.clone(), 4, true, false, true);
  }

  private dotRadius(rawRadius: number, id: string): number {
    const activeTarget = this.selected ?? this.focusedNode;
    if (id === activeTarget) return Math.min(9.5, Math.max(6.8, rawRadius * 0.36));
    if (id === this.hovered) return Math.min(7.2, Math.max(5.2, rawRadius * 0.34));
    return Math.min(6.2, Math.max(2.1, rawRadius * 0.32));
  }

  anchor(id: string): KnowledgeAnchor | undefined {
    const item = this.items.get(id);
    if (!item) return;
    const point = item.mesh.position.clone().project(this.camera);
    const bounds = this.host.getBoundingClientRect();
    const depth = -item.mesh.position.clone().applyMatrix4(this.camera.matrixWorldInverse).z;
    const rawRadius = (NEURON_RADIUS * this.motion.projectionScale.value) / depth;
    return {
      x: bounds.left + ((point.x + 1) * bounds.width) / 2,
      y: bounds.top + ((1 - point.y) * bounds.height) / 2,
      radius: this.dotRadius(rawRadius, id),
      visible: point.z > -1 && point.z < 1 && Math.abs(point.x) < 1 && Math.abs(point.y) < 1,
    };
  }

  focusGroup(id: string) {
    const group = this.view?.groups.find((item) => item.id === id);
    if (group) {
      this.focusedNode = undefined;
      this.focusedGroupId = id;
      this.paintNodes();
      this.moveTo(new THREE.Vector3(...group.center), group.radius + 1);
    }
  }

  zoom(factor: number) {
    this.cancelTransition();
    const offset = this.camera.position.clone().sub(this.controls.target);
    const currentDistance = offset.length();
    if (currentDistance > 0) {
      const nextDistance = THREE.MathUtils.clamp(
        currentDistance * factor,
        this.controls.minDistance,
        this.controls.maxDistance,
      );
      offset.setLength(nextDistance);
      this.camera.position.copy(this.controls.target).add(offset);
    }
    this.controls.update();
    this.scheduleFrame();
  }

  private choose(id: string) {
    this.onSelect(id);
  }

  private cancelTransition = () => {
    this.transition = undefined;
  };

  private handleControlStart = () => {
    this.cancelTransition();
    this.isDragging = true;
    this.scheduleFrame();
  };

  private handleControlEnd = () => {
    this.isDragging = false;
  };

  private pointerDown = (event: PointerEvent) => {
    this.pointers.add(event.pointerId);
    this.clickStart = this.pointers.size === 1 && event.button === 0 ? { x: event.clientX, y: event.clientY } : undefined;
  };

  private pointerCancel = (event: PointerEvent) => {
    this.pointers.delete(event.pointerId);
    this.clickStart = undefined;
  };

  private hit(event: PointerEvent): string | undefined {
    const bounds = this.renderer.domElement.getBoundingClientRect();
    let nearest: string | undefined;
    let distance = Infinity;
    for (const [id, item] of this.items) {
      const point = item.mesh.position.clone().project(this.camera);
      if (point.z < -1 || point.z > 1) continue;
      const delta = Math.hypot(
        event.clientX - bounds.left - ((point.x + 1) * bounds.width) / 2,
        event.clientY - bounds.top - ((1 - point.y) * bounds.height) / 2,
      );
      if (delta < Math.max(16, (this.anchor(id)?.radius ?? 0) + 4) && delta < distance) {
        distance = delta;
        nearest = id;
      }
    }
    return nearest;
  }

  private pointerUp = (event: PointerEvent) => {
    if (this.clickStart && Math.hypot(event.clientX - this.clickStart.x, event.clientY - this.clickStart.y) < 5) {
      const id = this.hit(event);
      if (id) this.choose(id);
    }
    this.pointers.delete(event.pointerId);
    this.clickStart = undefined;
  };

  private pointerMove = (event: PointerEvent) => {
    if (this.clickStart && Math.hypot(event.clientX - this.clickStart.x, event.clientY - this.clickStart.y) >= 5) {
      this.clickStart = undefined;
    }
    if (this.pointers.size) return;
    const nextHovered = this.hit(event);
    if (nextHovered !== this.hovered) {
      this.hovered = nextHovered;
      this.scheduleFrame();
    }
    this.renderer.domElement.style.cursor = this.hovered ? "pointer" : "grab";
  };

  private pointerLeave = () => {
    if (this.hovered !== undefined) {
      this.hovered = undefined;
      this.scheduleFrame();
    }
  };

  private keyDown = (event: KeyboardEvent) => {
    if (event.key === "Home") {
      event.preventDefault();
      this.overview();
    }
    if (["+", "=", "-"].includes(event.key)) {
      event.preventDefault();
      this.zoom(event.key === "-" ? 1.2 : 0.8);
    }
  };

  private projectLabels() {
    const width = this.host.clientWidth;
    const height = this.host.clientHeight;
    const bounds = this.host.getBoundingClientRect();
    const now = performance.now();
    const updateVisibility = now >= this.nextLabelUpdate;
    if (updateVisibility) this.nextLabelUpdate = now + 240;

    const occupied: Array<{ x: number; y: number; w: number; h: number }> = [];
    // 为右下角常驻脑云球预留安全区，避免 3D 标签与 64×64px 脑云球重叠。
    const orbSafeSize = width < 900 ? 72 : 100;
    occupied.push({
      x: Math.max(0, width - orbSafeSize),
      y: Math.max(0, height - orbSafeSize),
      w: orbSafeSize,
      h: orbSafeSize,
    });
    const dialogRect = document.querySelector<HTMLElement>(".brain-cloud .memory-dialog--anchored")?.getBoundingClientRect();
    const dialogBox =
      dialogRect && dialogRect.width > 0 && dialogRect.height > 0
        ? {
            x: dialogRect.left - bounds.left - 12,
            y: dialogRect.top - bounds.top - 12,
            w: dialogRect.width + 24,
            h: dialogRect.height + 24,
          }
        : undefined;
    if (dialogBox) occupied.push(dialogBox);

    const budget = Math.max(6, Math.round((width * height) / 17000));
    const activeTarget = this.selected ?? this.focusedNode;
    const priority = (label: Label) =>
      label.element === document.activeElement || (label.nodeId === activeTarget && Boolean(label.nodeId))
        ? 0
        : label.nodeId && label.nodeId === this.hovered
          ? 1
          : label.nodeId && this.matches?.has(label.nodeId)
            ? 2
            : !label.nodeId
              ? 3
              : 4;
    const focusGroup = this.focusedGroupId ?? this.items.get(this.focusedNode ?? "")?.groupId;

    const candidates = this.labels.map((label) => {
      const uniforms = label.nodeId ? this.items.get(label.nodeId)?.mesh.material.uniforms : undefined;
      const radius = (uniforms?.radius?.value as number) ?? 0;
      const blur = (uniforms?.blur?.value as number) ?? 0;
      const point = label.point.clone().project(this.camera);
      const x = ((point.x + 1) * width) / 2;
      const nodeY = ((1 - point.y) * height) / 2;
      const y = nodeY + (label.nodeId ? radius + 9 : 0);
      const w = label.element.offsetWidth || 130;
      const h = label.element.offsetHeight || 26;
      return { label, rank: priority(label), radius, blur, point, x, nodeY, rect: { x: x - w / 2, y, w, h } };
    });

    const groupBounds = new Map<string, { minX: number; maxX: number; minY: number }>();
    for (const candidate of candidates) {
      if (candidate.label.nodeId && candidate.point.z > -1 && candidate.point.z < 1) {
        const base = this.items.get(candidate.label.nodeId)!.base;
        const projected = base.clone().project(this.camera);
        const depth = -base.clone().applyMatrix4(this.camera.matrixWorldInverse).z;
        const x = ((projected.x + 1) * width) / 2;
        const y = ((1 - projected.y) * height) / 2;
        const radius = (NEURON_RADIUS * this.motion.projectionScale.value) / depth;
        const current = groupBounds.get(candidate.label.groupId);
        groupBounds.set(candidate.label.groupId, {
          minX: Math.min(current?.minX ?? Infinity, x),
          maxX: Math.max(current?.maxX ?? -Infinity, x),
          minY: Math.min(current?.minY ?? Infinity, y - radius),
        });
      }
    }
    const topSafe = width < 768 ? 124 : 80;
    for (const candidate of candidates) {
      if (!candidate.label.nodeId) {
        const group = groupBounds.get(candidate.label.groupId);
        if (group) {
          candidate.rect.x = Math.max(8, Math.min(width - candidate.rect.w - 8, (group.minX + group.maxX - candidate.rect.w) / 2));
          candidate.rect.y = Math.max(topSafe + 4, group.minY - candidate.rect.h - 10);
        }
      }
    }

    candidates.sort(
      (a, b) =>
        a.rank - b.rank ||
        Number(b.label.groupId === focusGroup) - Number(a.label.groupId === focusGroup) ||
        Number(this.visibleLabels.has(b.label.element)) - Number(this.visibleLabels.has(a.label.element)) ||
        Math.floor(b.radius / 3) - Math.floor(a.radius / 3),
    );

    const visibleNext = new Set<HTMLButtonElement>();
    const dragMultiplier = 1 - this.dragFade * 0.72;
    for (const { label, rank, radius, blur, point, x, nodeY, rect } of candidates) {
      if (label.nodeId) {
        label.element.dataset.screenX = String(bounds.left + x);
        label.element.dataset.screenY = String(bounds.top + nodeY);
        label.element.dataset.screenRadius = String(radius);
      }
      if (rank === 0 && dialogBox && rect.y + rect.h > dialogBox.y && rect.y < dialogBox.y + dialogBox.h) {
        const dialogRight = dialogBox.x + dialogBox.w;
        if (rect.x + rect.w > dialogBox.x && rect.x < dialogRight) {
          const dialogCenter = dialogBox.x + dialogBox.w / 2;
          rect.x =
            x <= dialogCenter
              ? Math.max(8, dialogBox.x - rect.w)
              : Math.min(width - rect.w - 8, dialogRight);
        }
      }
      const retained = this.visibleLabels.has(label.element);
      const hitsOrbSafeZone = rect.x + rect.w > width - orbSafeSize && rect.y + rect.h > height - orbSafeSize;
      const onscreen =
        point.z > -1 &&
        point.z < 1 &&
        rect.x >= 8 &&
        rect.x + rect.w <= width - 8 &&
        rect.y >= topSafe &&
        rect.y + rect.h <= height - 70 &&
        !hitsOrbSafeZone;
      const eligible = rank < 3 || (!label.nodeId ? !this.focusedNode : radius >= (retained ? 2.3 : 2.8) && blur < (retained ? 9 : 7));
      const visible =
        rank === 0 ||
        (onscreen &&
          (updateVisibility
            ? eligible &&
              occupied.length < budget &&
              !occupied.some(
                (other) =>
                  rect.x < other.x + other.w + 6 &&
                  rect.x + rect.w + 6 > other.x &&
                  rect.y < other.y + other.h + 5 &&
                  rect.y + rect.h + 5 > other.y,
              )
            : retained));
      label.element.style.visibility = visible ? "visible" : "hidden";
      label.element.style.transform = `translate(${rect.x}px, ${rect.y}px)`;
      label.element.style.opacity = rank <= 1 ? "1" : dragMultiplier.toFixed(2);
      if (visible) {
        occupied.push(rect);
        visibleNext.add(label.element);
      }
    }
    this.visibleLabels = visibleNext;
  }

  private pausedForTransition = false;

  /** 转场抓拍前同步补画一帧（不开启 preserveDrawingBuffer），避免抓到清空后的黑帧。 */
  renderFrameForTransition() {
    if (this.disposed || this.glReleased || this.contextLost) return;
    this.renderer.render(this.scene, this.camera);
  }

  /** 在 transition.ready 后停 rAF，避免 420ms 收束期间与合成器争抢 GPU。 */
  pauseForTransition() {
    this.pausedForTransition = true;
    cancelAnimationFrame(this.frame);
    this.frame = 0;
  }

  private scheduleFrame() {
    if (this.disposed || this.pausedForTransition || this.contextLost || this.hidden) return;
    if (this.frame === 0) {
      this.lastFrame = performance.now();
      this.frame = requestAnimationFrame(this.animate);
    }
  }

  private handleControlChange = () => {
    this.scheduleFrame();
  };

  private handleContextLost = (event: Event) => {
    event.preventDefault();
    this.contextLost = true;
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.onContextLossChange?.(true);
  };

  private handleContextRestored = () => {
    this.contextLost = false;
    this.onContextLossChange?.(false);
    this.scheduleFrame();
  };

  private handleVisibilityChange = () => {
    this.hidden = document.visibilityState === "hidden";
    if (this.hidden) {
      cancelAnimationFrame(this.frame);
      this.frame = 0;
    } else {
      this.scheduleFrame();
    }
  };

  private handleReducedMotionChange = () => {
    this.controls.enableDamping = !this.reducedMotion.matches;
    this.scheduleFrame();
  };

  private animate = () => {
    this.frame = 0;
    if (this.pausedForTransition || this.disposed || this.contextLost || this.hidden) return;
    const now = performance.now();
    const elapsed = Math.min(0.25, Math.max(0, (now - this.lastFrame) / 1000));
    this.lastFrame = now;

    if (this.transition) {
      const t = Math.min(1, (now - this.transition.start) / 950);
      const eased = t * t * (3 - 2 * t);
      this.camera.position.lerpVectors(this.transition.from, this.transition.to, eased);
      this.controls.target.lerpVectors(this.transition.targetFrom, this.transition.targetTo, eased);
      this.camera.fov = THREE.MathUtils.lerp(this.transition.fovFrom, this.transition.fovTo, eased);
      this.camera.updateProjectionMatrix();
      if (t === 1) this.transition = undefined;
    }

    this.controls.enableDamping = !this.reducedMotion.matches;
    this.controls.update();
    this.camera.updateMatrixWorld();
    this.motion.viewRotation.value.setFromMatrix4(this.camera.matrixWorldInverse);

    if (!this.reducedMotion.matches) this.motion.time.value += elapsed;
    else this.motion.time.value = 0;

    this.dragFade = this.reducedMotion.matches
      ? 0
      : THREE.MathUtils.lerp(this.dragFade, this.isDragging ? 1 : 0, 1 - Math.exp(-elapsed * 8));

    for (const [id, item] of this.items) {
      const t = this.motion.time.value;
      const p = item.phase;
      if (this.reducedMotion.matches) item.offset.set(0, 0, 0);
      else if (id !== this.focusedNode && id !== this.hovered) {
        const speed = 0.25 + (Math.sin(p) + 1) * 0.1;
        const drift = this.selected ? 0.2 : 1;
        item.offset.lerp(
          new THREE.Vector3(
            (Math.sin(t * speed + p) - Math.sin(p)) * 0.06 * drift,
            (Math.sin(t * speed * 0.83 + p * 2) - Math.sin(p * 2)) * 0.05 * drift,
            (Math.sin(t * speed * 0.71 + p * 3) - Math.sin(p * 3)) * 0.05 * drift,
          ),
          Math.min(1, elapsed * 4),
        );
      }
      item.mesh.position.copy(item.base).add(item.offset);
      item.mesh.material.uniforms.emphasis!.value = id === (this.selected ?? this.focusedNode) ? 1 : id === this.hovered ? 0.5 : 0;
    }

    this.motion.projectionScale.value = this.host.clientHeight / (2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov) / 2));
    const focusTarget = this.items.get(this.focusedNode ?? "")?.mesh.position ?? this.controls.target;
    const depth = -focusTarget.clone().applyMatrix4(this.camera.matrixWorldInverse).z;
    this.focalDepth = this.reducedMotion.matches ? depth : THREE.MathUtils.lerp(this.focalDepth, depth, 1 - Math.exp(-elapsed * 10));
    const amount = this.focusedNode && this.focusDepthEnabled ? 1 : 0;
    this.focusAmount = this.reducedMotion.matches ? amount : THREE.MathUtils.lerp(this.focusAmount, amount, 1 - Math.exp(-elapsed * 3.5));
    this.motion.focusDepth.value = this.focalDepth;
    this.motion.blurScale.value = cloudCircleOfConfusion(1e8, this.focalDepth, this.camera.fov, this.host.clientHeight, 0.85) * this.focusAmount;

    if (this.referenceRing) {
      this.referenceRing.material.opacity = 0.09 * (1 - this.focusAmount * 0.55);
    }
    for (const sprite of this.nebulaSprites) {
      sprite.material.opacity = 0.075 * (1 - this.focusAmount * 0.5);
    }

    const activeTarget = this.selected ?? this.focusedNode;
    const activeFocusId = this.focusDepthEnabled ? this.focusedNode : undefined;
    const activeNeighbors = activeFocusId ? this.adjacent.get(activeFocusId) : undefined;
    const depthCache = new Map<string, number>();
    let minDepth = Infinity;
    let maxDepth = -Infinity;
    for (const [id, item] of this.items) {
      const objectDepth = -item.mesh.position.clone().applyMatrix4(this.camera.matrixWorldInverse).z;
      depthCache.set(id, objectDepth);
      if (objectDepth > this.camera.near) {
        minDepth = Math.min(minDepth, objectDepth);
        maxDepth = Math.max(maxDepth, objectDepth);
      }
    }

    for (const [id, item] of this.items) {
      const objectDepth = depthCache.get(id)!;
      const inFocusSet = Boolean(activeFocusId && (id === activeFocusId || activeNeighbors?.has(id)));
      const rawBlur = Math.abs(this.motion.blurScale.value * (1 - this.focalDepth / Math.max(objectDepth, 0.2)));
      const bokehFloor = activeFocusId && !inFocusSet ? 8.5 * this.focusAmount : 0;
      const blur = inFocusSet ? 0 : Math.min(64, Math.max(rawBlur, bokehFloor));
      const rawRadius = (NEURON_RADIUS * this.motion.projectionScale.value) / objectDepth;
      const radius = this.dotRadius(rawRadius, id);
      const isLit = id === activeTarget || id === this.hovered;
      const extent = radius * (isLit ? 4.4 : 2.4) + blur * 1.45 + 8;
      const depthN = maxDepth > minDepth + 0.01 ? THREE.MathUtils.clamp((maxDepth - objectDepth) / (maxDepth - minDepth), 0, 1) : 0.75;
      const depthAtten = isLit ? 1 : 0.36 + depthN * 0.64;

      item.mesh.visible = objectDepth > this.camera.near;
      item.mesh.quaternion.copy(this.camera.quaternion);
      item.mesh.scale.setScalar((2 * extent * objectDepth) / this.motion.projectionScale.value);
      const uniforms = item.mesh.material.uniforms;
      uniforms.radius!.value = radius;
      uniforms.blur!.value = blur;
      uniforms.extent!.value = extent;
      uniforms.visibility!.value = item.vis * depthAtten;
    }

    this.renderer.render(this.scene, this.camera);
    this.projectLabels();
    if (!this.reducedMotion.matches || this.transition || this.isDragging) {
      this.frame = requestAnimationFrame(this.animate);
    }
  };

  private clearContent() {
    for (const child of [...this.content.children]) {
      this.content.remove(child);
      if (child instanceof THREE.Mesh) {
        (child.material as THREE.Material).dispose();
      } else if (child instanceof THREE.Line) {
        child.geometry.dispose();
        (child.material as THREE.Material).dispose();
      } else if (child instanceof THREE.Sprite) {
        child.material.dispose();
      }
    }
    for (const item of this.filaments) item.mesh.geometry.dispose();
    this.filaments = [];
    this.referenceRing = undefined;
    this.nebulaSprites = [];
    this.adjacent.clear();
    this.overlay.replaceChildren();
    this.items.clear();
    this.labels = [];
    this.visibleLabels.clear();
  }

  dispose(deferGlRelease = false) {
    if (this.disposed) return;
    this.disposed = true;
    this.pausedForTransition = true;
    if (activeCloudScene === this) {
      activeCloudScene = null;
    }
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.resize.disconnect();
    this.controls.removeEventListener("start", this.handleControlStart);
    this.controls.removeEventListener("end", this.handleControlEnd);
    this.controls.removeEventListener("change", this.handleControlChange);
    this.controls.dispose();
    this.themeObserver.disconnect();
    this.darkScheme.removeEventListener("change", this.updateTheme);
    this.reducedMotion.removeEventListener("change", this.handleReducedMotionChange);
    document.removeEventListener("visibilitychange", this.handleVisibilityChange);
    this.renderer.domElement.removeEventListener("pointerdown", this.pointerDown);
    this.renderer.domElement.removeEventListener("pointerup", this.pointerUp);
    this.renderer.domElement.removeEventListener("pointercancel", this.pointerCancel);
    this.renderer.domElement.removeEventListener("pointermove", this.pointerMove);
    this.renderer.domElement.removeEventListener("pointerleave", this.pointerLeave);
    this.renderer.domElement.removeEventListener("keydown", this.keyDown);
    this.renderer.domElement.removeEventListener("webglcontextlost", this.handleContextLost);
    this.renderer.domElement.removeEventListener("webglcontextrestored", this.handleContextRestored);
    this.renderer.domElement.remove();
    this.overlay.remove();
    const generation = this.generation;
    const releaseGl = () => {
      if (this.glReleased) return;
      this.glReleased = true;
      this.cancelDeferredRelease = undefined;
      // 仅释放本代次自持的 WebGL 资源，绝不干扰 420ms 内重入创建的新实例。
      if (activeCloudScene?.generation === generation) {
        activeCloudScene = null;
      }
      this.clearContent();
      this.geometry.dispose();
      this.nebulaTexture?.dispose();
      this.renderer.dispose();
    };
    if (deferGlRelease) {
      this.cancelDeferredRelease = onRadialTransitionIdle(releaseGl);
    } else {
      this.cancelDeferredRelease?.();
      releaseGl();
    }
  }
}
