import { useEffect, useLayoutEffect, useRef } from "react";
import { useAnchor } from "./Popover";

// Act on pointer movement, not a layout change under a stationary pointer.
// Otherwise Escape can immediately reopen the submenu it just closed.
export function useSubmenu() {
  const { anchor, open, close } = useAnchor();
  const panel = useRef<HTMLDivElement>(null);
  // Leave a short grace period to cross another row on the way to the panel.
  useEffect(() => {
    const menu = anchor?.closest<HTMLElement>(".lit-popover");
    if (!menu || !anchor) return;
    let timer: number | undefined;
    const cancel = () => { window.clearTimeout(timer); timer = undefined; };
    const leave = (e: Event) => {
      if (anchor.contains(e.target as Node)) cancel();
      else if (e.type === "focusin") close();
      else timer ??= window.setTimeout(close, 160);
    };
    const child = panel.current?.closest(".lit-popover");
    menu.addEventListener("mousemove", leave);
    menu.addEventListener("focusin", leave);
    child?.addEventListener("mouseenter", cancel);
    return () => {
      cancel();
      menu.removeEventListener("mousemove", leave);
      menu.removeEventListener("focusin", leave);
      child?.removeEventListener("mouseenter", cancel);
    };
  }, [anchor, close]);
  // Commit keyboard focus together with the panel, before the next keypress.
  const enter = useRef(false);
  const focusFirst = () => panel.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  useLayoutEffect(() => {
    if (anchor && enter.current) focusFirst();
    enter.current = false;
  }, [anchor]);
  const trigger = {
    "aria-expanded": !!anchor,
    "aria-haspopup": "menu" as const,
    onMouseMove: (e: React.MouseEvent) => { if (anchor !== e.currentTarget) open(e); },
    onClick: (e: React.MouseEvent) => {
      if (!e.detail) {
        if (anchor === e.currentTarget) focusFirst();
        else enter.current = true;
      }
      open(e);
    },
  };
  return { anchor, trigger, panel: { ref: panel, className: "lit-page-submenu" }, close: () => {
    if (panel.current?.contains(document.activeElement)) anchor?.focus({ preventScroll: true });
    close();
  } };
}

// A labeled header can announce the menu before the first arrow moves to an item.
export function useMenuKeys() {
  const header = useRef<HTMLDivElement>(null);
  useEffect(() => {
    header.current?.focus({ preventScroll: true });
  }, []);
  return header;
}
