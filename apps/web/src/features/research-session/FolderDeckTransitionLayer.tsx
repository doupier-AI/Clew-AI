import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { usePrefersReducedMotion } from "../../app/usePrefersReducedMotion";
import { FolderTab } from "./FolderTab";
import {
  buildRiffleDelays,
  computeTabLayout,
  getDepth,
  riffleCountForHops,
  sampleSequence,
  type SessionTree,
  type TreePath,
} from "./folder-deck-utils";

export interface DeckTransitionSpec {
  id: number;
  tree: SessionTree;
  fromId: string;
  toId: string;
  path: TreePath;
  /** 离场真卡的只读 DOM 快照与滚动位置，避免切卡动画期出现假灰杠幽灵卡。 */
  outgoingSnapshot?: HTMLElement | null;
  outgoingScrollTop?: number;
}

/**
 * 在路由切走前同步截取当前活跃真卡的只读 DOM 快照（剥离 id / testid / 交互语义），
 * 使离场真卡与入场真卡能在动画期同台进行纯 GPU transform + opacity 位移。
 */
export function captureLiveCardSnapshot(
  stageEl: HTMLElement | null,
): { clone: HTMLElement; scrollTop: number } | null {
  if (!stageEl) return null;
  const liveActive = stageEl.querySelector<HTMLElement>('[data-live-card="active"]');
  if (
    !liveActive ||
    liveActive.closest(".is-pane-hidden, [data-pane-hidden='true']") ||
    liveActive.querySelector(".skeleton-stack")
  ) {
    return null;
  }
  const scroller = liveActive.querySelector<HTMLElement>(".direct-chat__messages");
  const scrollTop = scroller?.scrollTop ?? 0;
  const clone = liveActive.cloneNode(true) as HTMLElement;
  clone.removeAttribute("data-live-card");
  clone.removeAttribute("id");
  clone.removeAttribute("data-testid");
  clone.removeAttribute("aria-current");
  clone.setAttribute("aria-hidden", "true");
  clone.classList.remove("folder-card--active");
  clone.classList.add("folder-card--anim", "folder-card--snapshot-out");
  if ("inert" in clone) {
    (clone as HTMLElement & { inert: boolean }).inert = true;
  }
  const descendants = clone.querySelectorAll(
    "[id], [data-testid], [data-live-card], [aria-current], [role], [data-selection-mark]",
  );
  for (const el of descendants) {
    el.removeAttribute("id");
    el.removeAttribute("data-testid");
    el.removeAttribute("data-live-card");
    el.removeAttribute("aria-current");
    el.removeAttribute("role");
    el.removeAttribute("data-selection-mark");
  }
  return { clone, scrollTop };
}

interface GhostSheetSpec {
  key: string;
  role: "parent" | "riffle" | "active-out" | "lca";
  nodeId: string;
  label: string;
  title: string;
  depth: number;
  zIndex: number;
  keyframes: Keyframe[];
  options: KeyframeAnimationOptions;
}

function runElementAnim(
  el: Element | null | undefined,
  keyframes: Keyframe[],
  options: KeyframeAnimationOptions,
  sink: Animation[],
): void {
  if (!el || typeof (el as HTMLElement).animate !== "function") return;
  try {
    const anim = (el as HTMLElement).animate(keyframes, { fill: "forwards", ...options });
    sink.push(anim);
  } catch {
    // Ignore animation errors in headless/synthetic DOM environments.
  }
}

/**
 * Renders lightweight transient fling & riffle paper ghosts alongside WAAPI
 * choreography on the live `.folder-card--active` / `.folder-card--parent`
 * elements. Interactive state always belongs to the live React cards.
 */
export function FolderDeckTransitionLayer({
  transition,
  stageWidth,
  stageRef,
  verticalOnlyParent = false,
  compactTabs = false,
  onComplete,
}: {
  transition: DeckTransitionSpec | null;
  stageWidth: number;
  stageRef: RefObject<HTMLDivElement | null>;
  verticalOnlyParent?: boolean;
  compactTabs?: boolean;
  onComplete: (id: number) => void;
}) {
  const reducedMotion = usePrefersReducedMotion();
  const [ghosts, setGhosts] = useState<GhostSheetSpec[]>([]);
  const ghostRefs = useRef(new Map<string, HTMLElement>());

  useLayoutEffect(() => {
    if (!transition) {
      setGhosts([]);
      return;
    }

    const { tree, fromId, toId, path } = transition;
    const fromNode = tree.nodes[fromId];
    const toNode = tree.nodes[toId];
    const stageEl = stageRef.current;

    if (!fromNode || !toNode || !stageEl || typeof stageEl.animate !== "function") {
      onComplete(transition.id);
      return;
    }

    const running: Animation[] = [];
    const liveActive = stageEl.querySelector<HTMLElement>('[data-live-card="active"]');
    const liveParent = stageEl.querySelector<HTMLElement>('[data-live-card="parent"]');
    const parentRestTransform = verticalOnlyParent
      ? "translate(0, -18px) scale(0.99)"
      : "translate(-12px, -22px) scale(0.99)";
    const parentRecessTransform = verticalOnlyParent
      ? "translate(0, -28px) scale(0.98)"
      : "translate(-20px, -34px) scale(0.98)";

    if (reducedMotion) {
      setGhosts([]);
      runElementAnim(liveActive, [{ opacity: 0 }, { opacity: 1 }], { duration: 120, easing: "ease" }, running);
      const timer = window.setTimeout(() => onComplete(transition.id), 140);
      return () => {
        window.clearTimeout(timer);
        running.forEach((a) => a.cancel());
      };
    }

    const isNarrow = typeof window !== "undefined" && window.innerWidth <= 960;
    const nextGhosts: GhostSheetSpec[] = [];
    const makeSheet = (
      key: string,
      role: GhostSheetSpec["role"],
      nodeId: string,
      zIndex: number,
      keyframes: Keyframe[],
      options: KeyframeAnimationOptions,
    ): void => {
      const n = tree.nodes[nodeId];
      if (!n) return;
      nextGhosts.push({
        key,
        role,
        nodeId,
        label: n.tabLabel,
        title: n.title,
        depth: getDepth(tree, nodeId),
        zIndex,
        keyframes,
        options,
      });
    };

    let finishMs = 380;

    if (isNarrow) {
      const forward = path.down.length >= path.up.length;
      makeSheet(
        `out-${fromId}`,
        "active-out",
        fromId,
        18,
        [
          { transform: "translateX(0)", opacity: 1 },
          { transform: `translateX(${forward ? "-24%" : "104%"})`, opacity: forward ? 0.5 : 0.9 },
        ],
        { duration: 250, easing: "cubic-bezier(0.32, 0, 0.72, 0.18)" },
      );
      runElementAnim(
        liveActive,
        [
          { transform: `translateX(${forward ? "100%" : "-28%"})`, opacity: forward ? 1 : 0.6 },
          { transform: "translateX(0)", opacity: 1 },
        ],
        { duration: 260, easing: "cubic-bezier(0.16, 1, 0.3, 1)" },
        running,
      );
      finishMs = 280;
    } else if (path.up.length === 0 && path.down.length === 1) {
      // Case 1: Direct Child (glide new architectural sheet in from right, push old active into parent peek)
      if (fromNode.parentId && tree.nodes[fromNode.parentId]) {
        makeSheet(
          `old-parent-${fromNode.parentId}`,
          "parent",
          fromNode.parentId,
          2,
          [
            { transform: parentRestTransform, opacity: 1 },
            { transform: parentRecessTransform, opacity: 0 },
          ],
          { duration: 280, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
        );
      }
      runElementAnim(
        liveParent,
        [
          { transform: "translate(0, 0) scale(1)" },
          { transform: parentRestTransform },
        ],
        { duration: 330, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
        running,
      );
      runElementAnim(
        liveActive,
        [
          { transform: "translateX(102%)", opacity: 0.94 },
          { transform: "translateX(0)", opacity: 1 },
        ],
        { duration: 340, easing: "cubic-bezier(0.16, 1, 0.3, 1)" },
        running,
      );
      finishMs = 360;
    } else if (path.up.length === 1 && path.down.length === 0) {
      // Case 2: Direct Parent (slide current child out right along rail, promote parent sheet forward)
      makeSheet(
        `out-child-${fromId}`,
        "active-out",
        fromId,
        24,
        [
          { transform: "translateX(0)", opacity: 1 },
          { transform: "translateX(68%)", opacity: 0.95, offset: 0.68 },
          { transform: "translateX(104%)", opacity: 0 },
        ],
        { duration: 300, easing: "cubic-bezier(0.32, 0, 0.72, 0.18)" },
      );
      runElementAnim(
        liveParent,
        [
          { transform: parentRecessTransform, opacity: 0 },
          { transform: parentRestTransform, opacity: 1 },
        ],
        { duration: 300, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
        running,
      );
      runElementAnim(
        liveActive,
        [
          { transform: parentRestTransform },
          { transform: "translate(0, 0) scale(1)" },
        ],
        { duration: 320, easing: "cubic-bezier(0.16, 1, 0.3, 1)" },
        running,
      );
      finishMs = 340;
    } else if (path.up.length === 1 && path.down.length === 1) {
      // Case 3: Sibling Jump
      makeSheet(
        `out-sibling-${fromId}`,
        "active-out",
        fromId,
        24,
        [
          { transform: "translateX(0)", opacity: 1 },
          { transform: "translateX(68%)", opacity: 0.95, offset: 0.68 },
          { transform: "translateX(104%)", opacity: 0 },
        ],
        { duration: 280, easing: "cubic-bezier(0.32, 0, 0.72, 0.18)" },
      );
      runElementAnim(
        liveActive,
        [
          { transform: "translateX(102%)", opacity: 0.94 },
          { transform: "translateX(0)", opacity: 1 },
        ],
        { delay: 100, duration: 330, easing: "cubic-bezier(0.16, 1, 0.3, 1)" },
        running,
      );
      finishMs = 450;
    } else if (path.up.length >= 2 && path.down.length === 0) {
      // Case 4: Multi-step Purely Up (compress >4 hops into 6–10 lightweight riffle sheets)
      const isDeep = path.up.length > 4;
      const keepN = riffleCountForHops(path.up.length);
      const peelSeq = sampleSequence(path.up, keepN, true, 1);
      const spanMs = isDeep ? 540 : (peelSeq.length - 1) * 120;
      const delays = buildRiffleDelays(peelSeq.length, spanMs);
      const peelDur = isDeep ? 240 : 300;

      runElementAnim(
        liveParent,
        [
          { transform: parentRecessTransform, opacity: 0 },
          { transform: parentRestTransform, opacity: 1 },
        ],
        { delay: spanMs + 50, duration: 300, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
        running,
      );
      runElementAnim(
        liveActive,
        [
          { transform: parentRestTransform },
          { transform: "translate(0, 0) scale(1)" },
        ],
        { delay: spanMs + 10, duration: 340, easing: "cubic-bezier(0.16, 1, 0.3, 1)" },
        running,
      );

      for (let i = peelSeq.length - 1; i >= 0; i -= 1) {
        const uid = peelSeq[i]!;
        const d = delays[i] ?? 0;
        if (i > 0) {
          makeSheet(
            `peel-${uid}-${i}`,
            isDeep ? "riffle" : "parent",
            uid,
            45 - i,
            [
              { transform: parentRestTransform, opacity: 1 },
              { transform: "translate(0, 0) scale(1)", opacity: 1, offset: 0.32 },
              { transform: "translateX(104%)", opacity: 0 },
            ],
            { delay: Math.max(0, d - 55), duration: peelDur + 65, easing: "cubic-bezier(0.32, 0, 0.68, 0.2)" },
          );
        } else {
          makeSheet(
            `peel-${uid}-0`,
            "active-out",
            uid,
            45,
            [
              { transform: "translateX(0)", opacity: 1 },
              { transform: "translateX(68%)", opacity: 0.95, offset: 0.68 },
              { transform: "translateX(104%)", opacity: 0 },
            ],
            { delay: 0, duration: peelDur + 30, easing: "cubic-bezier(0.32, 0, 0.72, 0.18)" },
          );
        }
      }
      finishMs = spanMs + 360;
    } else if (path.up.length === 0 && path.down.length >= 2) {
      // Case 5: Multi-step Purely Down
      const isDeep = path.down.length > 4;
      const keepN = riffleCountForHops(path.down.length);
      const dealSeq = sampleSequence(path.down, keepN, false, Math.min(2, path.down.length));
      const spanMs = isDeep ? 560 : (dealSeq.length - 1) * 135;
      const delays = buildRiffleDelays(dealSeq.length, spanMs);
      const dealDur = isDeep ? 255 : 340;

      if (fromNode.parentId && tree.nodes[fromNode.parentId]) {
        makeSheet(
          `old-p-${fromNode.parentId}`,
          "parent",
          fromNode.parentId,
          4,
          [
            { transform: parentRestTransform, opacity: 1 },
            { transform: parentRecessTransform, opacity: 0 },
          ],
          { duration: 220, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
        );
      }
      makeSheet(
        `old-a-${fromId}`,
        "active-out",
        fromId,
        12,
        [
          { transform: "translate(0, 0) scale(1)", opacity: 1 },
          { transform: parentRestTransform, opacity: 0.9, offset: 0.45 },
          { transform: parentRecessTransform, opacity: 0 },
        ],
        { duration: isDeep ? 320 : 480, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
      );

      dealSeq.forEach((did, idx) => {
        const isLast = idx === dealSeq.length - 1;
        const enterDelay = delays[idx] ?? 0;
        if (isLast) {
          runElementAnim(
            liveActive,
            [
              { transform: "translateX(102%)", opacity: 0.94 },
              { transform: "translateX(0)", opacity: 1 },
            ],
            { delay: enterDelay, duration: 350, easing: "cubic-bezier(0.16, 1, 0.3, 1)" },
            running,
          );
          if (liveParent && dealSeq.length >= 2) {
            runElementAnim(
              liveParent,
              [{ opacity: 0 }, { opacity: 1 }],
              { delay: enterDelay + 120, duration: 200, easing: "ease" },
              running,
            );
          }
          return;
        }
        const nextGap = idx < dealSeq.length - 1 ? Math.max(45, (delays[idx + 1] ?? enterDelay) - enterDelay) : 130;
        makeSheet(
          `deal-${did}-${idx}`,
          idx === dealSeq.length - 2 || !isDeep ? "parent" : "riffle",
          did,
          15 + idx * 2,
          [
            { transform: "translateX(102%)", opacity: 0.94 },
            { transform: "translateX(0)", opacity: 1, offset: 0.36 },
            { transform: parentRestTransform, opacity: 0.88, offset: 0.68 },
            { transform: parentRecessTransform, opacity: 0 },
          ],
          { delay: enterDelay, duration: dealDur + nextGap * 2 + 60, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
        );
      });
      finishMs = spanMs + 390;
    } else {
      // Case 6: Cross-Branch via LCA
      const upSeq = sampleSequence(path.up, Math.min(3, path.up.length), true, 1);
      const downSeq = sampleSequence(path.down, Math.min(4, path.down.length), false, Math.min(2, path.down.length));
      const peelStagger = 115;
      const peelDur = 280;
      const dealStagger = 135;
      const dealDur = 340;
      const lcaIsTargetParent = path.lca === toNode.parentId;
      const inStart = Math.max(0, upSeq.length - 1) * peelStagger + 140;

      if (!lcaIsTargetParent && tree.nodes[path.lca]) {
        makeSheet(
          `lca-${path.lca}`,
          "lca",
          path.lca,
          5,
          [
            { transform: parentRestTransform, opacity: 0.92 },
            { transform: parentRestTransform, opacity: 1, offset: 0.55 },
            { transform: parentRecessTransform, opacity: 0 },
          ],
          { delay: 0, duration: inStart + dealStagger + 260, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
        );
      }

      for (let i = upSeq.length - 1; i >= 0; i -= 1) {
        const uid = upSeq[i]!;
        makeSheet(
          `cb-up-${uid}-${i}`,
          i === 0 ? "active-out" : "riffle",
          uid,
          24 - i,
          [
            {
              transform: i === 0 ? "translate(0, 0) scale(1)" : parentRestTransform,
              opacity: 1,
            },
            { transform: "translateX(68%)", opacity: 0.95, offset: 0.65 },
            { transform: "translateX(104%)", opacity: 0 },
          ],
          { delay: i * peelStagger, duration: peelDur, easing: "cubic-bezier(0.32, 0, 0.72, 0.18)" },
        );
      }

      downSeq.forEach((did, idx) => {
        const isLast = idx === downSeq.length - 1;
        const dDelay = inStart + idx * dealStagger;
        if (isLast) {
          runElementAnim(
            liveActive,
            [
              { transform: "translateX(102%)", opacity: 0.94 },
              { transform: "translateX(0)", opacity: 1 },
            ],
            { delay: dDelay, duration: dealDur + 20, easing: "cubic-bezier(0.16, 1, 0.3, 1)" },
            running,
          );
          if (liveParent && !lcaIsTargetParent) {
            runElementAnim(
              liveParent,
              [{ opacity: 0 }, { opacity: 1 }],
              { delay: dDelay + 120, duration: 200, easing: "ease" },
              running,
            );
          }
          return;
        }
        makeSheet(
          `cb-down-${did}-${idx}`,
          idx === downSeq.length - 2 ? "parent" : "riffle",
          did,
          30 + idx * 2,
          [
            { transform: "translateX(102%)", opacity: 0.94 },
            { transform: "translateX(0)", opacity: 1, offset: 0.4 },
            { transform: parentRestTransform, opacity: 0.9, offset: 0.72 },
            { transform: parentRecessTransform, opacity: 0 },
          ],
          { delay: dDelay, duration: dealDur + dealStagger * 2 + 60, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
        );
      });
      finishMs = inStart + Math.max(0, downSeq.length - 1) * dealStagger + dealDur + 50;
    }

    setGhosts(nextGhosts);
    const doneTimer = window.setTimeout(() => {
      setGhosts([]);
      onComplete(transition.id);
    }, finishMs);

    return () => {
      window.clearTimeout(doneTimer);
      running.forEach((a) => a.cancel());
    };
  }, [transition, reducedMotion, stageRef, verticalOnlyParent, onComplete]);

  useLayoutEffect(() => {
    if (!ghosts.length) return;
    const running: Animation[] = [];
    for (const ghost of ghosts) {
      const el = ghostRefs.current.get(ghost.key);
      if (el && ghost.role === "active-out" && transition?.outgoingSnapshot) {
        el.replaceChildren(transition.outgoingSnapshot);
        const scroller = transition.outgoingSnapshot.querySelector<HTMLElement>(".direct-chat__messages");
        if (scroller && typeof transition.outgoingScrollTop === "number") {
          scroller.scrollTop = transition.outgoingScrollTop;
        }
      }
      runElementAnim(el, ghost.keyframes, ghost.options, running);
    }
    return () => running.forEach((a) => a.cancel());
  }, [ghosts, transition?.outgoingSnapshot, transition?.outgoingScrollTop]);

  if (!ghosts.length) return null;

  return (
    <div className="folder-deck-transition-layer" aria-hidden="true">
      {ghosts.map((ghost) => {
        if (ghost.role === "active-out" && transition?.outgoingSnapshot) {
          return (
            <div
              key={ghost.key}
              ref={(el) => {
                if (el) ghostRefs.current.set(ghost.key, el);
                else ghostRefs.current.delete(ghost.key);
              }}
              className="folder-card-snapshot-slot"
              style={{ zIndex: ghost.zIndex }}
            />
          );
        }
        const layout = computeTabLayout(ghost.depth, stageWidth);
        return (
          <div
            key={ghost.key}
            ref={(el) => {
              if (el) ghostRefs.current.set(ghost.key, el);
              else ghostRefs.current.delete(ghost.key);
            }}
            className={`folder-card folder-card--parent folder-card--riffle folder-card--anim`}
            style={{ zIndex: ghost.zIndex }}
          >
            <FolderTab role="riffle" label={ghost.label} depth={ghost.depth} layout={layout} compact={compactTabs} nodeKind={transition?.tree.nodes[ghost.nodeId]?.nodeKind} />
            <div className="folder-body folder-body--backdrop">
              <div className="riffle-sheet-head">
                <span className="riffle-sheet-title">{ghost.title}</span>
                <span className="meta-pill">L{ghost.depth + 1}</span>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
