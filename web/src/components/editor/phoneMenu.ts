// Where the slash, @ and + menus go on a phone. BlockNote sizes them to the room
// between the caret and the keyboard, but the keyboard toolbar sits on top of the keyboard,
// and a landscape phone can leave too little room on either side of the caret for a menu.

/** Room for a group header and about three rows. */
const MIN_ROOM = 150;
const MAX_HEIGHT = 400;
const GAP = 4;
const EDGE = 6;

type State = {
  x: number;
  y: number;
  rects: { reference: { x: number; y: number; width: number; height: number } };
  elements: { reference: { getBoundingClientRect(): DOMRect }; floating: HTMLElement };
};

/** The part of the screen the menu may use, in client coordinates. */
function visibleArea() {
  const vv = window.visualViewport;
  const top = (vv?.offsetTop ?? 0) + EDGE;
  let bottom = (vv ? vv.offsetTop + vv.height : window.innerHeight) - EDGE;
  const left = (vv?.offsetLeft ?? 0) + 8;
  const right = (vv ? vv.offsetLeft + vv.width : window.innerWidth) - 8;
  // The keyboard toolbar (BlockNote pins it above the keyboard).
  const bar = document.querySelector(".bn-mobile-formatting-toolbar .bn-toolbar")?.getBoundingClientRect();
  if (bar && bar.height > 0 && bar.top < bottom + EDGE && bar.bottom > top) bottom = Math.min(bottom, bar.top - EDGE);
  return { top, bottom, left, right };
}

/**
 * Below the caret when the menu fits there, else above it, else on the side with more room
 * when that still shows a few rows. Otherwise it docks along the bottom of the visible
 * screen, over the text, as tall as the room allows.
 */
export const phoneMenuPlacement = {
  name: "litPhoneMenu",
  fn(state: State) {
    const { rects, elements } = state;
    const floating = elements.floating;
    const ref = elements.reference.getBoundingClientRect();
    // Client coordinates to the menu's own (it is placed in a positioned container).
    const dx = rects.reference.x - ref.left;
    const dy = rects.reference.y - ref.top;
    const area = visibleArea();
    const menu = floating.querySelector<HTMLElement>(".bn-suggestion-menu") ?? floating;
    const natural = Math.min(menu.scrollHeight || floating.scrollHeight, MAX_HEIGHT);
    const below = area.bottom - (ref.bottom + GAP);
    const above = ref.top - GAP - area.top;
    let top: number;
    let max: number;
    if (below >= natural || (below >= above && below >= MIN_ROOM)) {
      max = Math.min(MAX_HEIGHT, below);
      top = ref.bottom + GAP;
    } else if (above >= natural || above >= MIN_ROOM) {
      max = Math.min(MAX_HEIGHT, above);
      top = ref.top - GAP - Math.min(natural, max);
    } else {
      max = Math.max(0, Math.min(MAX_HEIGHT, area.bottom - area.top));
      top = area.bottom - Math.min(natural, max);
    }
    floating.style.maxHeight = `${Math.floor(max)}px`;
    floating.dataset.litPlacement = top >= ref.bottom ? "below" : top + Math.min(natural, max) <= ref.top ? "above" : "docked";
    const width = floating.offsetWidth;
    const left = Math.max(area.left, Math.min(ref.left, area.right - width));
    return { x: left + dx, y: top + dy };
  },
};

/** Floating UI options for the suggestion menus on a phone. */
export function phoneMenuOptions<T extends object>(base: T) {
  return { ...base, useFloatingOptions: { placement: "bottom-start" as const, middleware: [phoneMenuPlacement] } };
}
