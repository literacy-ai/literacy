// Narrow screens and landscape phones keep the drawer, menus become bottom
// sheets and dialogs fill the screen. The CSS for it lives in web/src/mobile.css.
import { useEffect, useRef, useSyncExternalStore } from "react";

/** Keep in step with the @media rules in mobile.css. */
export const PHONE_QUERY = "(max-width: 767.98px), (pointer: coarse) and (max-height: 500px) and (max-width: 960px)";

const media = window.matchMedia(PHONE_QUERY);

/** True while the window is phone sized. */
export function isPhone() {
  return media.matches;
}

export function usePhone() {
  return useSyncExternalStore(
    (cb) => {
      media.addEventListener("change", cb);
      return () => media.removeEventListener("change", cb);
    },
    isPhone,
  );
}

/**
 * --lit-kb: how much of the layout viewport the on-screen keyboard covers, and
 * --lit-vvh: the height that is left. iOS Safari keeps the layout viewport when
 * the keyboard opens, so bottom sheets would sit behind it; they add --lit-kb
 * to their bottom offset instead.
 */
export function trackKeyboardInset() {
  const vv = window.visualViewport;
  if (!vv) return;
  const root = document.documentElement;
  const update = () => {
    // Pinch zoom is not an on-screen keyboard.
    if (vv.scale !== 1) return;
    const covered = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
    root.toggleAttribute("data-keyboard-open", covered > 80);
    root.style.setProperty("--lit-vv-top", `${Math.max(0, Math.round(vv.offsetTop))}px`);
    root.style.setProperty("--lit-kb", `${covered}px`);
    root.style.setProperty("--lit-vvh", `${Math.round(vv.height)}px`);
  };
  update();
  vv.addEventListener("resize", update);
  vv.addEventListener("scroll", update);
}

// The drawer and bottom sheets share direction locking, drag and release.
export function usePanelSwipe(
  host: HTMLElement | null,
  onCommit: () => void,
  { direction, enabled = true, panel }: { direction: "left" | "down"; enabled?: boolean; panel?: string },
) {
  const commit = useRef(onCommit);
  commit.current = onCommit;
  useEffect(() => {
    if (!host || !enabled) return;
    const vertical = direction === "down";
    const el = (panel ? host.querySelector<HTMLElement>(panel) : host) ?? host;
    const shade = vertical ? null : host.parentElement?.querySelector<HTMLElement>(".lit-drawer-shade");
    let start: { x: number; y: number; time: number; size: number } | null = null;
    let moved = 0;
    let dragging = false;
    const reset = () => {
      start = null;
      if (!dragging) return;
      dragging = false;
      el.style.transition = "";
      el.style.transform = "";
      if (shade) {
        shade.style.transition = "";
        shade.style.opacity = "";
      }
    };
    const onStart = (e: TouchEvent) => {
      reset();
      if (e.touches.length !== 1 || e.defaultPrevented) return;
      const { clientX: x, clientY: y } = e.touches[0];
      // A sheet scrolled down scrolls back up before pulling it closed.
      if (vertical) {
        for (let n = e.target as HTMLElement | null; n && n !== host.parentElement; n = n.parentElement) if (n.scrollTop > 0) return;
      }
      start = { x, y, time: e.timeStamp, size: vertical ? el.offsetHeight : el.offsetWidth };
      moved = 0;
    };
    const onMove = (e: TouchEvent) => {
      if (!start) return;
      if (e.touches.length !== 1 || e.defaultPrevented || !e.cancelable) return reset();
      const dx = e.touches[0].clientX - start.x;
      const dy = e.touches[0].clientY - start.y;
      const distance = vertical ? dy : -dx;
      if (!dragging) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return;
        if (distance <= Math.abs(vertical ? dx : dy) * 1.25) return reset();
        dragging = true;
        el.style.transition = "none";
        if (shade) shade.style.transition = "none";
      }
      e.preventDefault();
      moved = Math.max(0, Math.min(start.size, distance));
      el.style.transform = vertical ? `translateY(${moved}px)` : `translateX(${-moved}px)`;
      if (shade) shade.style.opacity = String(1 - moved / start.size);
    };
    const onEnd = (e: TouchEvent) => {
      if (!start) return;
      const fast = e.timeStamp - start.time < 250 && moved > 30;
      if (dragging && (fast || moved > start.size / 3)) commit.current();
      reset();
    };
    host.addEventListener("touchstart", onStart, { passive: true });
    // WebKit decides whether a swipe can be cancelled before touchstart fires.
    host.addEventListener("touchmove", onMove, { passive: false });
    host.addEventListener("touchend", onEnd);
    host.addEventListener("touchcancel", reset);
    window.addEventListener("blur", reset);
    return () => {
      host.removeEventListener("touchstart", onStart);
      host.removeEventListener("touchmove", onMove);
      host.removeEventListener("touchend", onEnd);
      host.removeEventListener("touchcancel", reset);
      window.removeEventListener("blur", reset);
      reset();
    };
  }, [host, direction, enabled, panel]);
}
