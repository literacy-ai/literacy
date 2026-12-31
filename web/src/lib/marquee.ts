// The anchor follows the document while scrolling. Clip only the painted
// rectangle, keeping offscreen items inside the selection.
export function createMarquee(scroller: HTMLElement, anchorX: number, anchorY: number) {
  const box = document.createElement("div");
  box.className = "lit-block-marquee";
  box.setAttribute("aria-hidden", "true");
  document.body.append(box);
  document.body.classList.add("lit-selecting-blocks");
  window.getSelection()?.removeAllRanges();
  let frame = 0, pointerY = 0;
  const scroll = () => {
    frame = 0;
    const { top, bottom } = scroller.getBoundingClientRect();
    const distance = pointerY - Math.max(top + 40, Math.min(bottom - 40, pointerY));
    if (!distance) return;
    const before = scroller.scrollTop;
    scroller.scrollTop += Math.max(-24, Math.min(24, distance / 2));
    if (scroller.scrollTop !== before) frame = requestAnimationFrame(scroll);
  };
  return {
    draw(rect: DOMRect, x: number, y: number) {
      const viewport = scroller.getBoundingClientRect();
      const headX = Math.max(viewport.left, Math.min(viewport.right, x)) - rect.left;
      const headY = Math.max(viewport.top, Math.min(viewport.bottom, y)) - rect.top;
      const left = Math.min(anchorX, headX), right = Math.max(anchorX, headX);
      const top = Math.min(anchorY, headY), bottom = Math.max(anchorY, headY);
      const x1 = Math.max(viewport.left, rect.left + left), y1 = Math.max(viewport.top, rect.top + top);
      const x2 = Math.min(viewport.right, rect.left + right), y2 = Math.min(viewport.bottom, rect.top + bottom);
      box.style.transform = `translate(${x1}px, ${y1}px)`;
      box.style.width = Math.max(1, x2 - x1) + "px";
      box.style.height = Math.max(1, y2 - y1) + "px";
      pointerY = y;
      if (!frame) frame = requestAnimationFrame(scroll);
      return { left, right, top, bottom, headY };
    },
    remove() {
      cancelAnimationFrame(frame);
      box.remove();
      document.body.classList.remove("lit-selecting-blocks");
    },
  };
}
