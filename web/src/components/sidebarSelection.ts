import { useEffect, useLayoutEffect, useMemo, useState, type RefObject } from "react";
import { currentWorkspaceId } from "../lib/api";
import { isMac } from "../lib/shortcuts";
import type { Anchor } from "./Popover";

type Row = HTMLAnchorElement;
type Selection = { rows: Row[]; anchor: Row };
type Menu = { anchor: Anchor; row: Row };
const selector = "a.lit-tree-item";
const section = (row: Row) => row.closest<HTMLElement>("[data-section]")!;
const id = (row: Row) => (row.dataset.id ?? row.dataset.favId ?? row.dataset.recentId)!;
const rowsIn = (container: HTMLElement) => [...container.querySelectorAll<Row>(selector)];

function eventRow(e: React.SyntheticEvent<HTMLElement>) {
  const el = e.target as Element;
  return e.currentTarget.contains(el) ? el.closest<Row>(selector) : null;
}

/** Ranges follow the visible rows in one section. A page can appear in several
 * sections, but only the occurrence picked by the user participates in a drag. */
export function useSidebarSelection(
  scroller: RefObject<HTMLElement | null>, currentId: string | null, visible: boolean,
  startDrag: (ids: string[]) => boolean,
) {
  const [selection, setSelection] = useState<Selection | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [moving, setMoving] = useState(false);
  const clear = () => {
    setSelection(null);
    setMenu(null);
    setMoving(false);
  };
  const workspace = currentWorkspaceId();
  useLayoutEffect(clear, [workspace, currentId, visible]);
  useLayoutEffect(() => {
    // A collapsed branch, a remote deletion or a permission change must never
    // leave invisible pages in an action.
    if (selection?.rows.some(row => !scroller.current?.contains(row))) clear();
  });
  useEffect(() => {
    if (!selection || moving) return;
    const outside = (e: PointerEvent) => {
      if (menu && (e.target as Element).closest(".lit-page-menu")) return;
      if (!scroller.current?.contains(e.target as Node)) clear();
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [selection, menu, moving, scroller]);

  const selected = useMemo(() => new Map(selection?.rows.map(row => [id(row), section(row).dataset.section])), [selection]);
  const ids = useMemo(() => [...selected.keys()], [selected]);
  const isSelected = (page: string, group: string) => selected.get(page) === group;
  const inGroup = (row: Row) => ids.length > 1 && isSelected(id(row), section(row).dataset.section!);

  function range(to: Row, from?: Row) {
    const rows = rowsIn(section(to));
    const anchor = selection && rows.includes(selection.anchor) ? selection.anchor
      : from ?? rows.find(r => id(r) === currentId) ?? to;
    const a = rows.indexOf(anchor), b = rows.indexOf(to);
    setSelection({ rows: rows.slice(Math.min(a, b), Math.max(a, b) + 1), anchor });
  }

  function toggle(row: Row) {
    const picked = new Set(selection?.rows);
    const previous = selection?.rows.find(r => id(r) === id(row));
    if (previous) picked.delete(previous);
    else picked.add(row);
    // Keep tree order even when the user clicked from bottom to top.
    const rows = rowsIn(scroller.current!).filter(r => picked.has(r));
    setSelection(rows.length ? { rows, anchor: row } : null);
  }

  function openMenu(e: React.MouseEvent, row: Row, anchor: Anchor) {
    e.preventDefault();
    e.stopPropagation();
    row.focus({ preventScroll: true });
    setMenu({ row, anchor });
  }

  function onClickCapture(e: React.MouseEvent<HTMLElement>) {
    if (e.defaultPrevented || !e.currentTarget.contains(e.target as Node)) return;
    const row = eventRow(e);
    const target = e.target as Element;
    const actions = target.closest(".lit-tree-actions");
    const more = actions?.querySelector("button");
    if (row && more?.contains(target) && inGroup(row)) return openMenu(e, row, more);
    if (!row || actions || target.closest(".lit-tree-toggle") || !e.shiftKey || e.altKey || e.button !== 0) {
      if (selection) clear();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    row.focus({ preventScroll: true });
    if (isMac ? e.metaKey : e.ctrlKey) toggle(row);
    else range(row);
  }

  function onContextMenuCapture(e: React.MouseEvent<HTMLElement>) {
    if (e.shiftKey || !e.currentTarget.contains(e.target as Node)) return;
    const row = eventRow(e);
    if (row && inGroup(row)) openMenu(e, row, { x: e.clientX, y: e.clientY });
    else if (selection) clear();
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLElement>) {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
    if (selection && !menu && !moving && e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      clear();
      return;
    }
    const row = eventRow(e);
    if (!row || row !== e.target || !e.shiftKey || !["ArrowUp", "ArrowDown"].includes(e.key)) return;
    e.preventDefault();
    e.stopPropagation();
    const rows = rowsIn(section(row));
    const next = rows[rows.indexOf(row) + (e.key === "ArrowDown" ? 1 : -1)];
    if (!next) return;
    range(next, row);
    next.focus();
  }

  function onDragStartCapture(e: React.DragEvent<HTMLElement>) {
    const row = eventRow(e);
    if (!row || !inGroup(row)) {
      if (selection) clear();
      return;
    }
    // Never advertise a single link to the editor for a multi-page drag.
    e.stopPropagation();
    e.dataTransfer.clearData();
    if ([...selected.values()].some(s => s === "favorites" || s === "recents")) {
      e.preventDefault();
      return;
    }
    const ordered = [...new Set(rowsIn(scroller.current!).filter(inGroup).map(id))];
    if (ordered.length !== ids.length || !startDrag(ordered)) {
      e.preventDefault();
      return;
    }
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("application/x-literacy-pages", String(ordered.length));
    const badge = document.createElement("div");
    badge.className = "lit-page-drag-count";
    badge.textContent = `${ordered.length} pages`;
    document.body.append(badge);
    e.dataTransfer.setDragImage(badge, 12, 12);
    requestAnimationFrame(() => badge.remove());
  }

  return {
    ids, isSelected, clear, menu, moving, onKeyDown,
    closeMenu: () => {
      if (document.activeElement?.closest(".lit-page-menu")) menu?.row.focus({ preventScroll: true });
      setMenu(null);
    },
    move: () => { setMenu(null); setMoving(true); },
    events: { onClickCapture, onContextMenuCapture, onDragStartCapture },
  };
}
