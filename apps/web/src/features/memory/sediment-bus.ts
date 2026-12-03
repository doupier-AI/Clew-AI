import type { KnowledgeSnapshot } from "@clew/capture-contracts";

export type SedimentationMode = "full" | "offscreen" | "reduced";

export interface SedimentationRequest {
  knowledge: KnowledgeSnapshot;
  sourceElement?: HTMLElement | null;
  scrollContainer?: HTMLElement | null;
  modeOverride?: SedimentationMode;
}

export interface BrainOrbImpact {
  knowledge: KnowledgeSnapshot;
  mode: SedimentationMode;
}

const sedimentationListeners = new Set<(request: SedimentationRequest) => void>();
const impactListeners = new Set<(impact: BrainOrbImpact) => void>();
const knowledgeChangedListeners = new Set<() => void>();

export function emitSedimentation(request: SedimentationRequest): void {
  for (const listener of [...sedimentationListeners]) listener(request);
}

export function subscribeSedimentation(listener: (request: SedimentationRequest) => void): () => void {
  sedimentationListeners.add(listener);
  return () => {
    sedimentationListeners.delete(listener);
  };
}

export function emitBrainOrbImpact(impact: BrainOrbImpact): void {
  for (const listener of [...impactListeners]) listener(impact);
}

export function subscribeBrainOrbImpact(listener: (impact: BrainOrbImpact) => void): () => void {
  impactListeners.add(listener);
  return () => {
    impactListeners.delete(listener);
  };
}

export function emitKnowledgeChanged(): void {
  for (const listener of [...knowledgeChangedListeners]) listener();
}

export function subscribeKnowledgeChanged(listener: () => void): () => void {
  knowledgeChangedListeners.add(listener);
  return () => {
    knowledgeChangedListeners.delete(listener);
  };
}

/**
 * Checks whether an element has non-zero geometry and at least 14px vertical overlap
 * inside the active scroll container (or viewport).
 */
export function isElementVisibleInContainer(
  element: HTMLElement | null | undefined,
  container?: HTMLElement | null,
): boolean {
  if (!element || !element.isConnected) return false;
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const bounds =
    container && container.isConnected
      ? container.getBoundingClientRect()
      : {
          top: 0,
          bottom: window.innerHeight,
          left: 0,
          right: window.innerWidth,
          width: window.innerWidth,
          height: window.innerHeight,
        };
  if (bounds.width <= 0 || bounds.height <= 0) return false;
  const overlapY = Math.min(rect.bottom, bounds.bottom) - Math.max(rect.top, bounds.top);
  return overlapY >= 14;
}

function findMessageBodyElement(
  container: HTMLElement | null | undefined,
  messageId?: string,
): HTMLElement | null {
  if (!container || !messageId) return null;
  for (const candidate of container.querySelectorAll<HTMLElement>("[data-message-id]")) {
    if (candidate.dataset.messageId === messageId) {
      return candidate.querySelector<HTMLElement>(".direct-message__body") ?? candidate;
    }
  }
  return null;
}

/**
 * Prefers the user message that demonstrated understanding; falls back to the
 * paired assistant answer when the user message is offscreen or absent.
 */
export function selectSedimentationSourceElement(
  container: HTMLElement | null | undefined,
  userMessageId?: string,
  assistantMessageId?: string,
): HTMLElement | null {
  const userEl = findMessageBodyElement(container, userMessageId);
  const assistantEl = findMessageBodyElement(container, assistantMessageId);
  if (userEl && isElementVisibleInContainer(userEl, container)) return userEl;
  if (assistantEl && isElementVisibleInContainer(assistantEl, container)) return assistantEl;
  return userEl ?? assistantEl ?? null;
}

export function resolveSedimentationMode(options: {
  sourceVisible: boolean;
  reducedMotion: boolean;
  viewportWidth: number;
}): SedimentationMode {
  if (options.reducedMotion || options.viewportWidth < 900) return "reduced";
  if (!options.sourceVisible) return "offscreen";
  return "full";
}

export function getBrainOrbCenter(): { x: number; y: number } {
  if (typeof document !== "undefined") {
    const target = document.querySelector<HTMLElement>("[data-brain-orb-target]");
    const rect = target?.getBoundingClientRect();
    if (rect && rect.width > 0 && rect.height > 0) {
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }
  }
  return {
    x: (typeof window !== "undefined" ? window.innerWidth : 1280) - 52,
    y: (typeof window !== "undefined" ? window.innerHeight : 800) - 52,
  };
}
