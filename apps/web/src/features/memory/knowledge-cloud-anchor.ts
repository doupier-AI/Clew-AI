export interface KnowledgeAnchor { x: number; y: number; radius: number; visible: boolean; }

/** Keep the card beside its originating node, choosing the available side of the viewport. */
export function placeKnowledgeCard(anchor: KnowledgeAnchor, width: number, height: number, viewportWidth: number, viewportHeight: number) {
  const margin = 16, gap = anchor.radius + 40;
  let left = anchor.x + gap, top = anchor.y - height * 0.3;
  if (viewportWidth < 640) {
    const verticalGap = anchor.radius + 36;
    left = anchor.x - width / 2; top = anchor.y + verticalGap;
    if (top + height > viewportHeight - margin && anchor.y - verticalGap - height >= margin) top = anchor.y - verticalGap - height;
  } else if (left + width > viewportWidth - margin) left = anchor.x - gap - width;
  return { left: Math.max(margin, Math.min(viewportWidth - width - margin, left)), top: Math.max(margin, Math.min(viewportHeight - height - margin, top)) };
}
