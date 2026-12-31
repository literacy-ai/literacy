// Where comment cards go in the right margin of a page (pure layout, no DOM).

/** Space between cards. */
export const CARD_SPACE = 10;

/** A card in the margin: its thread (or the new comment), how far down its text starts, and its order among cards on the same line. */
export type Card = { id: string; anchor: number; order: number };

/**
 * Where each card goes: level with its text when there is room, else just below the card above.
 * The selected card (or the new comment) stays level with its text, and the others make way above and below it,
 * even past `min` (the top of the page): those are hidden until nothing is selected (see `pushedOut`). Without a
 * selection cards never rise above their text.
 */
export function placeCards(cards: Card[], heights: Map<string, number>, selected: string | undefined, min = 0, space = CARD_SPACE): Map<string, number> {
  const list = [...cards].sort((a, b) => a.anchor - b.anchor || a.order - b.order);
  const h = (id: string) => heights.get(id) ?? 80;
  const top = new Map<string, number>();
  const at = selected ? list.findIndex((c) => c.id === selected) : -1;
  if (at < 0) {
    let next = 0;
    for (const c of list) {
      const t = Math.max(c.anchor, next);
      top.set(c.id, t);
      next = t + h(c.id) + space;
    }
    return top;
  }
  const level = Math.max(list[at].anchor, min);
  top.set(list[at].id, level);
  let limit = level - space;
  for (let i = at - 1; i >= 0; i--) {
    const t = Math.min(list[i].anchor, limit - h(list[i].id));
    top.set(list[i].id, t);
    limit = t - space;
  }
  let next = level + h(list[at].id) + space;
  for (let i = at + 1; i < list.length; i++) {
    const t = Math.max(list[i].anchor, next);
    top.set(list[i].id, t);
    next = t + h(list[i].id) + space;
  }
  return top;
}

/** Cards pushed above the top of the page to make way for the selected one: hidden meanwhile. */
export const pushedOut = (top: number, min: number) => top < min;

