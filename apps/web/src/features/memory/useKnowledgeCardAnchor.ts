import { useEffect, useRef, type RefObject } from "react";
import { placeKnowledgeCard, type KnowledgeAnchor } from "./knowledge-cloud-anchor";

/** Follow the live camera projection while preserving a user's drag offset. */
export function useKnowledgeCardAnchor(dialog: RefObject<HTMLElement | null>, getAnchor?: () => KnowledgeAnchor | undefined) {
  const connector = useRef<SVGPathElement>(null);
  const currentAnchor = useRef(getAnchor); currentAnchor.current = getAnchor;
  const offset = useRef({ left: 0, top: 0 });
  const base = useRef({ left: 0, top: 0 });
  const enabled = Boolean(getAnchor);
  useEffect(() => {
    if (!enabled) return;
    let frame = 0;
    let disposed = false;
    const update = () => {
      frame = 0;
      if (disposed || (typeof document !== "undefined" && document.visibilityState === "hidden")) return;
      const card = dialog.current, anchor = currentAnchor.current?.();
      if (card && anchor) {
        const width = card.offsetWidth, height = card.offsetHeight;
        base.current = placeKnowledgeCard(anchor, width, height, window.innerWidth, window.innerHeight);
        const left = Math.max(16, Math.min(window.innerWidth - width - 16, base.current.left + offset.current.left));
        const top = Math.max(16, Math.min(window.innerHeight - height - 16, base.current.top + offset.current.top));
        card.style.left = `${left}px`; card.style.top = `${top}px`;
        if (connector.current) {
          const x = anchor.x < left + width / 2 ? left : left + width;
          const y = top + height / 2;
          const dx = x - anchor.x, dy = y - anchor.y, distance = Math.hypot(dx, dy);
          const radius = anchor.radius;
          connector.current.style.visibility = anchor.visible && distance > radius ? "visible" : "hidden";
          connector.current.setAttribute("d", `M ${anchor.x + dx * radius / Math.max(distance, 1)} ${anchor.y + dy * radius / Math.max(distance, 1)} L ${x} ${y}`);
        }
      }
      frame = requestAnimationFrame(update);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        cancelAnimationFrame(frame);
        frame = 0;
      } else if (!frame) {
        update();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    update();
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      cancelAnimationFrame(frame);
    };
  }, [dialog, enabled]);
  return { connector, moveTo: (left: number, top: number) => { offset.current = { left: left - base.current.left, top: top - base.current.top }; } };
}
