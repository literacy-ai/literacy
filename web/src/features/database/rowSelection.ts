import { createMarquee } from "../../lib/marquee";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Page } from "../../../../shared/types";
import { isComposing, isMac } from "../../lib/shortcuts";
import { ROW_H } from "./TableView";

const controls = 'input, textarea, select, button, a, [role="button"], [role="checkbox"], .lit-popover, .lit-db-handle, .lit-db-rowcheck, .lit-db-hscroll, .lit-db-th, .lit-db-tfoot, .lit-db-col-head, [draggable="true"]';
const scrollers = ".lit-scroller, .lit-db-peek-scroll";

// Read the layout only when a drag begins. A row can occur in more than
// one group or calendar week. Virtual tables expose their whole row order.
function measure(body: HTMLElement) {
  const origin = body.getBoundingClientRect();
  const items = [];
  for (const el of body.querySelectorAll<HTMLElement>("[data-row], [data-virtual-rows]")) {
    if (el.dataset.row && el.closest("[data-virtual-rows]")) continue;
    const rect = el.getBoundingClientRect();
    if (!rect.height || !rect.width) continue;
    const ids = el.dataset.virtualRows?.split(",") ?? [el.dataset.row!];
    const height = el.dataset.virtualRows ? ROW_H : rect.height;
    items.push({ ids, height, left: rect.left - origin.left, right: rect.right - origin.left, top: rect.top - origin.top });
  }
  return items;
}

function startDrag(e: MouseEvent, body: HTMLElement, scroll: HTMLElement, select: (ids: Set<string>) => void) {
  const abort = new AbortController();
  const { signal } = abort;
  const origin = body.getBoundingClientRect();
  const x = e.clientX - origin.left, y = e.clientY - origin.top;
  let marquee: ReturnType<typeof createMarquee> | undefined;
  let items: ReturnType<typeof measure> | undefined;
  let px = e.clientX, py = e.clientY;
  const stop = () => {
    abort.abort();
    marquee?.remove();
  };
  const update = () => {
    if (!marquee || !items) return;
    if (!body.isConnected) return stop();
    const { left, right, top, bottom } = marquee.draw(body.getBoundingClientRect(), px, py);
    const ids = new Set<string>();
    for (const item of items) {
      if (item.right < left || item.left > right || item.top > bottom) continue;
      const first = Math.max(0, Math.floor((top - item.top) / item.height));
      const last = Math.min(item.ids.length - 1, Math.floor((bottom - item.top) / item.height));
      for (let i = first; i <= last; i++) ids.add(item.ids[i]);
    }
    select(ids);
  };
  window.addEventListener("mousemove", m => {
    if (!(m.buttons & 1)) return stop();
    if (!items) {
      if (Math.hypot(m.clientX - e.clientX, m.clientY - e.clientY) < 5) return;
      items = measure(body);
      marquee = createMarquee(scroll, x, y);
      scroll.addEventListener("scroll", update, { signal });
    }
    m.preventDefault();
    px = m.clientX;
    py = m.clientY;
    update();
  }, { capture: true, signal });
  window.addEventListener("mouseup", () => {
    stop();
    if (!items) return;
    // A drag ending on the starting calendar day must not create a page.
    const cancel = (click: MouseEvent) => { click.preventDefault(); click.stopPropagation(); };
    window.addEventListener("click", cancel, { capture: true, once: true });
    setTimeout(() => window.removeEventListener("click", cancel, true), 0);
  }, { capture: true, signal });
  window.addEventListener("keydown", event => {
    if (event.key !== "Escape" || !items) return;
    event.preventDefault();
    marquee?.remove();
    marquee = undefined;
    select(new Set());
  }, { capture: true, signal });
  window.addEventListener("blur", stop, { signal });
  return stop;
}

export function useRowSelection(dbId: string, viewId: string | undefined, rows: Page[], embedded: boolean, peek: boolean) {
  const root = useRef<HTMLDivElement>(null);
  const anchor = useRef<string | null>(null);
  const [rowSel, setRowSel] = useState(new Set<string>());
  useLayoutEffect(() => {
    anchor.current = null;
    setRowSel(prev => prev.size ? new Set() : prev);
  }, [dbId, viewId, peek]);
  useEffect(() => {
    setRowSel(prev => {
      if (!prev.size) return prev;
      const kept = new Set(rows.filter(r => prev.has(r.id)).map(r => r.id));
      return kept.size === prev.size ? prev : kept;
    });
  }, [rows]);
  useEffect(() => {
    const db = root.current;
    const scroll = db?.closest<HTMLElement>(scrollers);
    const body = db?.querySelector<HTMLElement>(".lit-db-body");
    if (!scroll || !body || !db || peek) return;
    let stop: (() => void) | undefined;
    const focus = () => (body.querySelector<HTMLElement>(".lit-db-table-outer") ?? body).focus({ preventScroll: true });
    const select = (ids: Set<string>) => {
      if (ids.size && !document.activeElement?.matches(".lit-db-body, .lit-db-table-outer")) focus();
      anchor.current = ids.values().next().value ?? null;
      setRowSel(prev => prev.size === ids.size && [...ids].every(id => prev.has(id)) ? prev : ids);
    };
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isComposing(e) || e.shiftKey || e.altKey || !(isMac ? e.metaKey : e.ctrlKey) || (e.code !== "KeyA" && e.key.toLowerCase() !== "a")) return;
      const target = e.target;
      if (!(target instanceof HTMLElement) || target.isContentEditable || target.closest("input, textarea, select, .lit-popover, .lit-sidebar")) return;
      if (embedded ? !body.contains(target) : target !== document.body && !scroll.contains(target)) return;
      if (target.closest(".lit-db") && target.closest(".lit-db") !== db) return;
      if (document.querySelector('.lit-popover, [aria-modal="true"], .lit-db-peek') && !db.closest('.lit-db-peek')) return;
      // Include rows beyond Load more and virtual table rows. Skip collapsed
      // groups and calendar items outside the current date range.
      const ids = new Set<string>();
      for (const el of body.querySelectorAll<HTMLElement>("[data-row], [data-virtual-rows], [data-more-rows]")) {
        const batch = el.dataset.virtualRows || el.dataset.moreRows;
        if (batch) for (const id of batch.split(",")) ids.add(id);
        else if (el.dataset.row) ids.add(el.dataset.row);
      }
      if (!ids.size) return;
      e.preventDefault();
      focus();
      select(ids);
    };
    const down = (e: MouseEvent) => {
      const target = e.target;
      if (!(target instanceof Element) || target.closest(".lit-popover")) return;
      const inside = body.contains(target);
      if (!inside || !target.closest("[data-row], .lit-db-selbar, .lit-db-selection-actions, .lit-db-check-all, .lit-db-hscroll")) {
        select(new Set());
      }
      if (e.defaultPrevented || e.button || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || !scroll.contains(target)) return;
      if (!inside && (embedded || !target.contains(body))) return;
      if (target.closest(controls)) return;
      if (target.closest("[data-row]") && !target.closest(".lit-db-row-rail, .lit-db-td-fill")) return;
      const rect = body.getBoundingClientRect();
      if (e.clientY < rect.top || (embedded && e.clientY > rect.bottom)) return;
      if (target === scroll && e.clientX >= scroll.getBoundingClientRect().left + scroll.clientWidth) return;
      e.preventDefault();
      if (inside && target.closest("[data-row]")) select(new Set());
      stop?.();
      stop = startDrag(e, body, scroll, select);
    };
    document.addEventListener("keydown", key);
    document.addEventListener("mousedown", down);
    return () => {
      stop?.();
      document.removeEventListener("keydown", key);
      document.removeEventListener("mousedown", down);
    };
  }, [dbId, viewId, embedded, peek]);
  return { root, anchor, rows, rowSel, setRowSel };
}
