import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { isPhone, usePanelSwipe } from "../lib/phone";

export type Anchor = HTMLElement | DOMRect | { x: number; y: number };

// Which popover opened which. A submenu belongs to the menu it was opened from: a click or Escape
// in the submenu must never close that menu under it. The order of the panels on the page does
// not tell: a menu drawn again (its content swapped) lands after its own submenu. So each panel
// records its opener: the popover it is rendered inside (React context, which survives the
// opener being drawn again), else the popover its anchor element sits in.
type PanelRef = { current: HTMLElement | null };
const ParentPopover = createContext<PanelRef | null>(null);
const openers = new WeakMap<Element, () => Element | null>();

/** Whether popover panel `el` was opened (directly or through other popovers) from `ancestor`. */
function openedFrom(el: Element, ancestor: Element): boolean {
  const seen = new Set<Element>();
  for (let p = openers.get(el)?.() ?? null; p && !seen.has(p); p = openers.get(p)?.() ?? null) {
    if (p === ancestor) return true;
    seen.add(p);
  }
  return false;
}

function rectOf(a: Anchor): DOMRect {
  if (a instanceof HTMLElement) return a.getBoundingClientRect();
  if (a instanceof DOMRect) return a;
  return new DOMRect(a.x, a.y, 0, 0);
}

// Keyboard focus is the highlight. Leave pickers with their own active item and
// fields with a caret alone. Events from portal children bubble through React.
function navigateActions(e: React.KeyboardEvent<HTMLDivElement>, closeChild?: () => void) {
  const root = e.currentTarget;
  const target = e.target as HTMLElement;
  if (e.defaultPrevented || e.nativeEvent.isComposing || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey ||
      target.closest(".lit-popover") !== root) return;
  const search = target.matches("input[data-menu-search]");
  if (!search && (target.isContentEditable || target.closest("input,textarea,select,[role=slider]"))) return;
  if (e.key === "ArrowRight" && target.matches('button[aria-haspopup="menu"]')) {
    e.preventDefault();
    target.click();
    return;
  }
  if (e.key === "ArrowLeft" && closeChild && !search) {
    e.preventDefault();
    closeChild();
    return;
  }
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp" &&
      !(search ? e.key === "Enter" : e.key === "Home" || e.key === "End")) return;
  const items = [...root.querySelectorAll<HTMLElement>(".lit-menu-item, [data-menu-action]")]
    .filter(item => !item.matches(":disabled, [aria-disabled=true]") && item.getClientRects().length);
  if (!items.length) return;
  e.preventDefault();
  e.stopPropagation();
  if (e.key === "Enter") {
    items[0].click();
    return;
  }
  const index = items.indexOf(target);
  const last = items.length - 1;
  const next = e.key === "Home" ? 0 : e.key === "End" ? last :
    e.key === "ArrowUp" ? (index <= 0 ? last : index - 1) : (index + 1) % items.length;
  items[next].focus();
}

/**
 * Floating panel anchored to an element, closes on outside click / Escape.
 * On a phone it is a bottom sheet over a dimmed page instead unless `sheet` is false.
 */
export function Popover({
  anchor,
  focusMenu,
  returnFocusTo,
  toggleOnAnchorClick,
  onClose,
  children,
  placement = "bottom-start",
  className = "",
  width,
  sheet: sheetProp,
  portal = document.body,
}: {
  anchor: Anchor;
  /** Start arrow navigation here. Text fields and hover panels manage their own focus. */
  focusMenu?: boolean;
  /** The opening control can differ from the element used for positioning. */
  returnFocusTo?: HTMLElement;
  /** Let the trigger's own click handler toggle the panel. */
  toggleOnAnchorClick?: boolean;
  onClose: () => void;
  children: ReactNode;
  placement?: "bottom-start" | "bottom-end" | "right-start" | "center";
  className?: string;
  width?: number;
  /** Bottom sheet on phones (default) or always anchored (false). */
  sheet?: boolean;
  /** A modal dialog makes everything outside it inert, including body portals. */
  portal?: HTMLElement;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const parent = useContext(ParentPopover);
  const backdrop = useRef<HTMLDivElement>(null);
  /** Which side of the anchor the panel opened on; kept while its content changes size. */
  const side = useRef<"below" | "above" | null>(null);
  const lastRect = useRef<DOMRect | null>(null);
  const [sheet] = useState(() => (sheetProp ?? true) && isPhone());
  const [panel, setPanel] = useState<HTMLDivElement | null>(null);
  const setSheetRef = useCallback((el: HTMLDivElement | null) => {
    ref.current = el;
    setPanel(el);
  }, []);
  usePanelSwipe(panel, onClose, { direction: "down", enabled: sheet });
  const closeChild = placement === "right-start" && anchor instanceof HTMLElement && anchor.closest(".lit-popover")
    ? () => { anchor.focus({ preventScroll: true }); onClose(); }
    : undefined;
  const onMenuKey = (e: React.KeyboardEvent<HTMLDivElement>) => navigateActions(e, closeChild);
  useLayoutEffect(() => {
    const el = ref.current;
    if (focusMenu && el && !el.contains(document.activeElement)) el.focus({ preventScroll: true });
  }, [focusMenu]);
  // An open panel can outlive a resize from a desktop window to phone width.
  const w = width ? `min(${width}px, 100vw - 16px)` : width;

  // Placed before the first paint, and again whenever the panel changes size (content loading in,
  // a list filtering, a section opening), so it never shows at a stale spot. The position is
  // written to the element directly: a state update from the observer could paint a frame late.
  const place = useCallback(() => {
    const el = ref.current;
    if (!el || sheet) return;
    // An anchor that left the page (re-rendered away) keeps its last known spot.
    const r = anchor instanceof HTMLElement && !anchor.isConnected && lastRect.current ? lastRect.current : rectOf(anchor);
    lastRect.current = r;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const topEdge = document.documentElement.hasAttribute("data-desktop")
      ? (document.querySelector(".lit-tabs-bar")?.getBoundingClientRect().bottom ?? 0) + 8
      : 8;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    let left = r.left;
    let top: number;
    let origin = "center";
    if (placement === "center") {
      left = (vw - w) / 2;
      top = Math.max(60, vh * 0.12);
    } else if (placement === "right-start") {
      // Submenus open to the right, or to the left when there's no room.
      const flip = r.right + 4 + w > vw - 8;
      left = flip ? Math.max(8, r.left - w - 4) : r.right + 4;
      top = r.top;
      origin = flip ? "right top" : "left top";
    } else {
      if (placement === "bottom-end") left = r.right - w;
      // Below the anchor, or above it when it fits better there (decided once, so a menu
      // whose content changes stays on its side).
      const below = vh - 8 - (r.bottom + 4);
      const above = r.top - 4 - topEdge;
      if (!side.current) side.current = h <= below || below >= above ? "below" : "above";
      top = side.current === "below" ? r.bottom + 4 : r.top - 4 - h;
      origin = `${placement === "bottom-end" ? "right" : "left"} ${side.current === "below" ? "top" : "bottom"}`;
    }
    // Keep it on screen, sliding it along rather than off the edge.
    left = Math.max(8, Math.min(left, vw - w - 8));
    top = Math.max(topEdge, Math.min(top, vh - h - 8));
    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
    el.style.transformOrigin = origin;
  }, [anchor, placement, sheet]);

  useLayoutEffect(() => {
    place();
    const el = ref.current;
    if (!el || sheet) return;
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(place) : null;
    ro?.observe(el);
    // The anchor can move without changing the size of the panel.
    const resize = () => {
      side.current = null;
      place();
    };
    window.addEventListener("resize", resize);
    return () => {
      window.removeEventListener("resize", resize);
      ro?.disconnect();
    };
  }, [place, sheet]);

  // Record the opener while the panel is on the page (see openers above).
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const byAnchor = anchor instanceof HTMLElement ? anchor.closest(".lit-popover") : null;
    openers.set(el, () => parent?.current ?? (byAnchor?.isConnected ? byAnchor : null));
    return () => void openers.delete(el);
  }, [anchor, parent, panel]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      // The sheet's backdrop closes it on click (not on mousedown, so the tap can't land on the page below).
      if (ref.current?.contains(t) || t === backdrop.current) return;
      if (toggleOnAnchorClick && anchor instanceof HTMLElement && anchor.contains(t)) return;
      // Clicks inside nested popovers (rendered later in body) do not close us.
      const later = (t as HTMLElement).closest?.(".lit-popover");
      if (later && later !== ref.current && ref.current) {
        if (openedFrom(later, ref.current)) return;
        // A popover with no known opener: one drawn after this one counts as opened from it.
        // Never the other way round: this popover's own opener is not "nested" in it.
        if (!openedFrom(ref.current, later) && isAfter(later, ref.current)) return;
      }
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Only the topmost popover closes; nested menus close one at a time.
      const me = ref.current;
      if (!me) return;
      // Popovers that have another one opened from them wait for it to close first.
      const all = [...document.querySelectorAll(".lit-popover")];
      const open = all.filter((p) => !all.some((o) => o !== p && openedFrom(o, p)));
      if (open[open.length - 1] !== me) return;
      if (portal instanceof HTMLDialogElement) e.preventDefault();
      e.stopPropagation();
      // A focused menu control disappears on Escape. Give the opener focus
      // only if the caller did not already redirect it (e.g. to search).
      const opener = returnFocusTo ?? anchor;
      const restore = me.contains(document.activeElement) && opener instanceof HTMLElement ? opener : null;
      onClose();
      if (restore) {
        requestAnimationFrame(() => {
          if (!me.isConnected && restore.isConnected && document.activeElement === document.body) {
            restore.focus({ preventScroll: true });
          }
        });
      }
    };
    const t = setTimeout(() => document.addEventListener("mousedown", onDown, true), 0);
    document.addEventListener("keydown", onKey, true);
    return () => {
      clearTimeout(t);
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [anchor, returnFocusTo, toggleOnAnchorClick, onClose, portal]);

  if (sheet) {
    // The backdrop is a .lit-popover too: code that ignores clicks inside menus ignores it as well.
    return createPortal(
      <>
        <div ref={backdrop} className="lit-popover lit-sheet-backdrop" onClick={onClose} onMouseDown={(e) => e.stopPropagation()} />
        <div
          ref={setSheetRef}
          className={`lit-popover lit-sheet ${className}`}
          tabIndex={focusMenu ? -1 : undefined}
          onKeyDown={onMenuKey}
          role="dialog"
          onMouseDown={(e) => e.stopPropagation()}
        >
          <div className="lit-sheet-grip" aria-hidden />
          <ParentPopover.Provider value={ref}>{children}</ParentPopover.Provider>
        </div>
      </>,
      portal,
    );
  }

  return createPortal(
    <div
      ref={ref}
      className={`lit-popover ${className}`}
      tabIndex={focusMenu ? -1 : undefined}
      onKeyDown={onMenuKey}
      // Off screen until place() runs (before the first paint); React never rewrites left/top after that.
      style={{ left: -9999, top: -9999, width: w }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <ParentPopover.Provider value={ref}>{children}</ParentPopover.Provider>
    </div>,
    portal,
  );
}

function isAfter(a: Element, b: Element | null) {
  if (!b) return false;
  return !!(b.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING);
}

export function MenuItem({
  icon,
  label,
  hint,
  onClick,
  danger,
  active,
}: {
  icon?: ReactNode;
  label: ReactNode;
  hint?: ReactNode;
  onClick?: () => void;
  danger?: boolean;
  active?: boolean;
}) {
  return (
    <button className={`lit-menu-item ${danger ? "lit-danger" : ""} ${active ? "lit-active" : ""}`} onClick={onClick}>
      {icon && <span className="lit-menu-icon">{icon}</span>}
      <span className="lit-menu-label">{label}</span>
      {hint && <span className="lit-menu-hint">{hint}</span>}
    </button>
  );
}

export function MenuDivider() {
  return <div className="lit-menu-divider" />;
}

export function useAnchor<T extends HTMLElement = HTMLElement>() {
  const [anchor, setAnchor] = useState<T | null>(null);
  return {
    anchor,
    open: (e: { currentTarget: EventTarget }) => setAnchor(e.currentTarget as T),
    close: useCallback(() => setAnchor(null), []),
  };
}
