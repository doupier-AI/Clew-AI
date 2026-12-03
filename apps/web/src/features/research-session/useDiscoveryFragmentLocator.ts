import { useEffect, useRef, useState, type RefObject } from "react";
import type { ResearchNodeView } from "@clew/capture-contracts";
import type { ApiClient } from "../../api/client";
import { usePrefersReducedMotion } from "../../app/usePrefersReducedMotion";
import { scrollElementInContainer } from "../selection/selection-scroll";
import {
  FOCUS_DURATION_MS,
  FRAGMENT_LOCATOR_FALLBACK_TEXT,
  fetchBodyVersionCached,
  locateFragment,
  parseFragmentId,
  type FragmentLocatorFailureKind,
  type FragmentTarget,
} from "./fragment-locator";

export interface DiscoveryFragmentFocus {
  messageId: string;
  target: FragmentTarget;
  nonce: number;
}

export function useDiscoveryFragmentLocator(input: {
  api: Pick<ApiClient, "getResearchBodyVersion">;
  nodeId: string;
  view?: ResearchNodeView;
  fragmentId: string | null;
  fragmentStart: string | null;
  fragmentEnd: string | null;
  locationKey: string;
  announce: (message: string) => void;
  scrollContainerRef?: RefObject<HTMLElement | null>;
  contentRootRef?: RefObject<HTMLElement | null>;
}): { focus: DiscoveryFragmentFocus | null; fallback: FragmentLocatorFailureKind | "fetch-failed" | null } {
  const { scrollContainerRef, contentRootRef } = input;
  const reducedMotion = usePrefersReducedMotion();
  const [focus, setFocus] = useState<DiscoveryFragmentFocus | null>(null);
  const [fallback, setFallback] = useState<FragmentLocatorFailureKind | "fetch-failed" | null>(null);
  const locatedKeyRef = useRef("");
  const nonceRef = useRef(0);

  useEffect(() => {
    if (!input.fragmentId) {
      setFocus(null);
      setFallback(null);
      locatedKeyRef.current = "";
      return;
    }
    if (!input.view) return;
    const key = `${input.nodeId}|${input.locationKey}|${input.fragmentId}`;
    if (locatedKeyRef.current === key) return;
    let stale = false;
    void (async () => {
      const parsed = parseFragmentId(input.fragmentId!);
      if (!parsed) {
        locatedKeyRef.current = key;
        setFallback("invalid-id");
        input.announce(FRAGMENT_LOCATOR_FALLBACK_TEXT["invalid-id"]);
        return;
      }
      try {
        const body = await fetchBodyVersionCached(input.api, parsed.bodyVersionId);
        const located = locateFragment({
          currentNodeId: input.nodeId,
          fragmentId: input.fragmentId!,
          version: body.version,
          fragments: body.fragments,
          messages: input.view!.messages,
          slicesByMessage: input.view!.slices,
          ...((input.fragmentStart !== null || input.fragmentEnd !== null) ? {
            range: {
              startOffset: input.fragmentStart === null ? Number.NaN : Number(input.fragmentStart),
              endOffset: input.fragmentEnd === null ? Number.NaN : Number(input.fragmentEnd),
            },
            currentBodyVersionId: input.view!.bodyVersions?.[body.version.messageId]?.id,
          } : {}),
        });
        if (stale) return;
        locatedKeyRef.current = key;
        if (located.kind === "failure") {
          setFocus(null);
          setFallback(located.failure);
          input.announce(FRAGMENT_LOCATOR_FALLBACK_TEXT[located.failure]);
          return;
        }
        setFallback(null);
        setFocus({ messageId: located.slice.messageId, target: located.target, nonce: ++nonceRef.current });
        input.announce("已定位到关联提示引用的旧内容。");
      } catch {
        if (stale) return;
        locatedKeyRef.current = key;
        setFocus(null);
        setFallback("fetch-failed");
        input.announce(FRAGMENT_LOCATOR_FALLBACK_TEXT["fetch-failed"]);
      }
    })();
    return () => { stale = true; };
  }, [input.api, input.nodeId, input.view, input.fragmentId, input.fragmentStart, input.fragmentEnd, input.locationKey, input.announce]);

  useEffect(() => {
    if (!focus) return;
    const element = document.getElementById(focus.target.elementId);
    if (!element) return;
    const stopScroll = scrollElementInContainer({
      container: scrollContainerRef?.current ?? null,
      contentRoot: contentRootRef?.current ?? null,
      target: element,
      reducedMotion,
      align: "center",
    });
    element.focus({ preventScroll: true });
    const timer = window.setTimeout(() => setFocus(null), FOCUS_DURATION_MS);
    return () => {
      stopScroll();
      window.clearTimeout(timer);
    };
  }, [focus, reducedMotion, scrollContainerRef, contentRootRef]);

  return { focus, fallback };
}
