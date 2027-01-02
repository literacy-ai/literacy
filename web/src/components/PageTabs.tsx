import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { watchTabPreview } from "../lib/collab";
import { editorMode } from "../features/sharing/access";
import { useQuery } from "@tanstack/react-query";
import { keys, queryClient, tabLabelsQuery, treeMap, treeNode, type Bootstrap, type PageDetail } from "../lib/api";
import type { DbData } from "../features/database/data";
import {
  canMoveTabsToWindows, emptyStrip, isDesktopWindow, moveToken, openTabInNewWindow, readTabs, rememberWindow, registerOpenTabs,
  tabDrag, tabKey, tabMoveChannel, validDropAt, validIds, type Strip as SavedStrip, type TabCommand, type TabDropAt, type TabMove,
  type TabMoveMessage,
} from "../lib/pageTabs";
import { editorPageTarget } from "../lib/openEditorLink";
import { backgroundClick, navigate, pageHref } from "../lib/router";
import { bindGlobalShortcuts, workspaceKeys } from "../lib/shortcuts";
import { ContextMenu, useContextMenu } from "./ContextMenu";
import { MenuDivider, MenuItem } from "./Popover";
import { copyPageLink, hintOf } from "./PageMenu";
import { SidebarToggle } from "./Sidebar";
import { HistoryButtons } from "./HistoryButtons";
import { I, PageIcon } from "./Icons";
import "./pageTabs.css";

// Keep pending block jumps per slot, even for duplicate tabs on the same page.
// They belong to the live window only and are consumed on first selection.
const jumps = Symbol("pending block jumps");
type Strip = SavedStrip & { [jumps]?: string[] };

function remap(strip: Strip, slots: number[], active: number, pinned: number): Strip {
  const pending = strip[jumps];
  return { pages: slots.map(i => strip.pages[i]), active, pinned, [jumps]: pending && slots.map(i => pending[i]) };
}

function insertTab(strip: Strip, id: string, background = false, hash = ""): Strip {
  const { pages, active, pinned } = strip;
  // Keep pins together. With no active tab, preserve the saved order.
  const index = active < 0 ? pages.length : Math.max(pinned, active + 1);
  const next = pages.slice();
  next.splice(index, 0, id);
  const pending = strip[jumps]?.slice() ?? (hash ? pages.map(() => "") : undefined);
  pending?.splice(index, 0, hash);
  return { pages: next, active: background && active >= 0 ? active : index, pinned, [jumps]: pending };
}

function follow(strip: Strip, current: string | null): Strip {
  const { pages, active, pinned } = strip;
  // Back to "/" removes the foreground slot. Keep pins and background tabs.
  if (!current) return remap(strip, pages.map((_, i) => i).filter(i => i !== active || i < pinned), -1, pinned);
  if (pages[active] === current) return strip;
  const pin = pages.indexOf(current);
  if (pin >= 0 && pin < pinned) return { ...strip, active: pin };
  if (active < pinned) {
    const existing = pages.indexOf(current, pinned);
    if (existing >= 0) return { ...strip, active: existing };
    return insertTab(strip, current);
  }
  const next = pages.slice();
  next[active] = current;
  return { ...strip, pages: next };
}

function restore(key: string, current: string | null, startEmpty: boolean): Strip {
  const strip = readTabs(key);
  if (current) return follow(strip, current);
  const pages = startEmpty ? strip.pages.slice(0, strip.pinned) : strip.pages;
  return { ...strip, pages, active: -1 };
}

function withoutPages(strip: Strip, gone: ReadonlySet<string>): Strip {
  const { pages, active, pinned } = strip;
  const kept = pages.map((_, i) => i).filter(i => !gone.has(pages[i]));
  if (kept.length === pages.length) return strip;
  if (!kept.length) return emptyStrip;
  const before = (end: number) => pages.slice(0, end).filter(page => !gone.has(page)).length;
  return remap(strip, kept, active < 0 ? -1 : Math.min(before(active), kept.length - 1), before(pinned));
}

// sessionStorage survives a web reload but not a full desktop restart. Only
// restore a recent, explicit handoff to another version of the same client.
export function tabsAfterRestart(boot: Bootstrap): { key?: string; strip: Strip } | undefined {
  if (boot.reopenedTabs) return { strip: boot.reopenedTabs };
  const version = document.documentElement.dataset.desktopVersion;
  if (!version || !isDesktopWindow()) return;
  const key = tabKey(boot) + ":restart";
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "null");
    if (!saved || !saved.version || saved.version === version || !(Date.now() - saved.at < 15 * 60_000)) return;
    const { pages, pinned, active } = saved.strip;
    if (validIds(pages) && Number.isInteger(pinned) && pinned >= 0 && pinned <= pages.length &&
        Number.isInteger(active) && active >= -1 && active < pages.length) return { key, strip: { pages, pinned, active } };
  } catch { /* No trusted tab state to restore. */ }
}

type TabsProps = { boot: Bootstrap; restart?: Strip; pageId: string | null; onOpenSidebar?: () => void; onNewTab: () => void };

export function PageTabs({ boot, restart, pageId: current, onOpenSidebar, onNewTab }: TabsProps) {
  const key = tabKey(boot);
  const [initial] = useState(() => restart ?? restore(key, current, (boot.settings?.startPage ?? "last") !== "last"));
  const [strip, saveStrip] = useState(initial);
  useEffect(() => {
    if (document.documentElement.dataset.desktopWindow) return;
    const remember = () => {
      const version = document.documentElement.dataset.desktopVersion;
      if (!version) return;
      try { localStorage.setItem(key + ":restart", JSON.stringify({ version, at: Date.now(), strip })); }
      catch { /* Fall back to normal startup. */ }
    };
    window.addEventListener("literacy:prepare-restart", remember);
    return () => window.removeEventListener("literacy:prepare-restart", remember);
  }, [key, strip]);
  const { pages, active, pinned } = strip;
  // Only restored tabs need the batch lookup. New tabs have a live page or database.
  const labels = useQuery(tabLabelsQuery(boot, initial.pages)).data;
  if (!restart && (pages[active] ?? null) !== current) saveStrip(follow(strip, current));
  else if (labels) {
    const gone = pages.filter(id => id !== current && labels[id]?.exists === false);
    if (gone.length) saveStrip(withoutPages(strip, new Set(gone)));
  }

  const setStrip = (next: Strip) => {
    const hash = next[jumps]?.[next.active];
    if (hash) {
      const pending = next[jumps]!.slice();
      pending[next.active] = "";
      next = { ...next, [jumps]: pending.some(Boolean) ? pending : undefined };
    }
    saveStrip(next);
    const id = next.pages[next.active] ?? null;
    if (id !== current || hash) navigate(id ? pageHref(id) + (hash || "") : "/", true, !hash);
  };
  const closed = useRef<{ id: string; index: number; pinned: boolean; hash?: string }[]>([]);
  const pins = JSON.stringify(pages.slice(0, pinned));
  const lastPins = useRef(pins);
  useEffect(() => {
    if (pins === lastPins.current) return;
    lastPins.current = pins;
    try { localStorage.setItem(key + ":pins", pins); } catch { /* in-memory only */ }
  }, [pins, key]);
  useEffect(() => {
    try {
      rememberWindow(boot, strip);
      sessionStorage.setItem(key, JSON.stringify(strip));
    } catch { /* in-memory only */ }
  }, [strip, key]);

  const discard = (gone: ReadonlySet<string>) => {
    closed.current = closed.current.filter(tab => !gone.has(tab.id));
    const next = withoutPages(strip, gone);
    if (next !== strip) setStrip(next);
  };
  const menu = useContextMenu<number>();
  const index = menu.at?.item ?? -1;
  const target = pages[index];
  useEffect(() => menu.close(), [strip]);
  const drag = useRef<number | null>(null);
  const [dropAt, setDropAt] = useState<number | null>(null);
  const list = useRef<HTMLDivElement>(null);
  // Moving tabs to and from other desktop windows of this workspace (lib/pageTabs).
  const workspace = boot.workspace?.id ?? "";
  const movable = !!workspace && canMoveTabsToWindows();
  // Tabs offered to another window: each leaves once that window confirms it took it.
  const offered = useRef(new Map<string, { id: string; index: number }>());
  // Tabs already gone from this strip while their move is confirmed (restore timers).
  const leaving = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const channel = useRef<BroadcastChannel | null>(null);
  // Handlers from the latest render, for listeners that outlive it.
  const live = useRef<{
    putBack: (id: string, index: number) => void;
    message: (message: TabMoveMessage) => void;
    pointer: (e: PointerEvent) => void;
    hover: (at: TabDropAt | null) => void;
    drop: (at: TabDropAt) => void;
  }>(null!);
  // A tab dragged with the mouse (desktop app). The pointer stays captured by the tab list,
  // so moves keep coming after the cursor leaves the window.
  const pointer = useRef<{
    id: number; index: number; x: number; y: number; grab: { x: number; y: number };
    started: boolean; last?: PointerEvent; move?: TabMove;
  } | null>(null);
  const dragged = useRef(false);
  useEffect(() => {
    if (!movable) return;
    const ch = channel.current = tabMoveChannel();
    ch.onmessage = e => live.current.message(e.data);
    // This window was opened for a moved tab: confirm it, so the old window lets it go.
    const token = new URLSearchParams(location.search).get("moved");
    if (token && /^[a-f0-9]{32}$/.test(token)) {
      ch.postMessage({ type: "taken", token } satisfies TabMoveMessage);
      const sp = new URLSearchParams(location.search);
      sp.delete("moved");
      history.replaceState(history.state, "", location.pathname + (sp.size ? `?${sp}` : "") + location.hash);
    }
    // The desktop app reports a tab dragged from another window over this one's strip.
    const read = (e: Event) => {
      try { return JSON.parse((e as CustomEvent).detail) as unknown; } catch { return null; }
    };
    const hover = (e: Event) => live.current.hover(validDropAt(read(e)) ? read(e) as TabDropAt : null);
    const drop = (e: Event) => { const at = read(e); if (validDropAt(at)) live.current.drop(at); };
    window.addEventListener("literacy:tab-hover", hover);
    window.addEventListener("literacy:tab-drop", drop);
    return () => {
      ch.close();
      channel.current = null;
      window.removeEventListener("literacy:tab-hover", hover);
      window.removeEventListener("literacy:tab-drop", drop);
    };
  }, [movable]);
  const restoreTabFocus = useRef(false);
  // Select slots, not page IDs. Any navigation or change to the strip ends
  // the range, so stale indices can never close newly opened tabs.
  const [range, setRange] = useState<{ strip: Strip; end: number } | null>(null);
  const end = range?.strip === strip ? range.end : active;
  const first = Math.min(active, end);
  const last = Math.max(active, end);
  const inRange = (i: number) => first !== last && i >= first && i <= last;
  const bounds = (i: number) => inRange(i) ? [first, last] : [i, i];
  const closeLabel = (i: number) => inRange(i) ? `Close ${last - first + 1} tabs` : "Close tab";
  useEffect(() => {
    if (!range) return;
    if (range.strip !== strip) return setRange(null);
    const clearOutside = (e: PointerEvent) => {
      if (e.target instanceof Element && !list.current?.contains(e.target) &&
          !e.target.closest(".lit-context-menu, .lit-command-palette")) setRange(null);
    };
    document.addEventListener("pointerdown", clearOutside, true);
    return () => document.removeEventListener("pointerdown", clearOutside, true);
  }, [strip, range]);
  // Page and row previews are portaled to body. Keep them below the tab strip.
  useLayoutEffect(() => {
    const bar = list.current!.parentElement!;
    const measure = () => document.body.style.setProperty("--lit-tabs-bottom", bar.getBoundingClientRect().bottom + "px");
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    return () => {
      observer.disconnect();
      document.body.style.removeProperty("--lit-tabs-bottom");
    };
  }, []);
  useLayoutEffect(() => {
    // Shortcuts can switch pages while the previously clicked tab still owns
    // focus. Arrow navigation already focuses the newly selected tab.
    list.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="false"]:focus')?.blur();
    const selected = list.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (restoreTabFocus.current) {
      restoreTabFocus.current = false;
      selected?.focus({ preventScroll: true });
    }
    selected?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active, pages.length, pinned]);

  const select = (index: number) => setStrip({ ...strip, active: index });
  const add = (id: string, background = false, hash = "") => {
    if (id) setStrip(insertTab(strip, id, background, hash));
  };
  const remember = (index: number) => {
    closed.current.unshift({ id: pages[index], index, pinned: index < pinned, hash: strip[jumps]?.[index] });
    closed.current.length = Math.min(20, closed.current.length);
  };
  const reopen = () => {
    const last = closed.current.shift();
    if (!last) return;
    const next = pages.slice();
    const index = last.pinned ? Math.min(last.index, pinned) : Math.max(pinned, Math.min(last.index, next.length));
    next.splice(index, 0, last.id);
    const pending = strip[jumps]?.slice() ?? (last.hash ? pages.map(() => "") : undefined);
    pending?.splice(index, 0, last.hash || "");
    setStrip({ pages: next, active: index, pinned: pinned + Number(last.pinned), [jumps]: pending });
  };
  const close = (index: number) => {
    if (!pages[index]) return;
    const [from, to] = bounds(index);
    for (let i = to; i >= from; i--) remember(i);
    const next = pages.map((_, i) => i).filter(i => i < from || i > to);
    restoreTabFocus.current = next.length > 0 && !!list.current?.querySelector('[role="tab"]:focus');
    const nextActive = active >= from && active <= to ? Math.min(from, next.length - 1) : next.indexOf(active);
    setStrip(remap(strip, next, nextActive, next.filter(i => i < pinned).length));
  };
  const closeMany = (keep: number, side: "left" | "right" | "others") => {
    const [from, to] = bounds(keep);
    const retained = (i: number) => i < pinned || (i >= from && i <= to) ||
      (side === "left" && i > to) || (side === "right" && i < from);
    for (let i = pages.length - 1; i >= 0; i--) if (!retained(i)) remember(i);
    // Two tabs can show the same page. Keep the active slot if it survives.
    const slots = pages.map((_, i) => i).filter(retained);
    setStrip(remap(strip, slots, active < 0 ? -1 : slots.indexOf(retained(active) ? active : keep), pinned));
  };
  const endDrag = () => {
    drag.current = null;
    setDropAt(null);
  };
  const offer = (move: TabMove, index: number) => {
    offered.current.set(move.token, { id: move.id, index });
    setTimeout(() => offered.current.delete(move.token), 30_000);
  };
  // The tab now lives in another window: drop it here, without offering to reopen it.
  const letGo = (id: string, index: number) => {
    const at = pages[index] === id && index >= pinned ? index : pages.indexOf(id, pinned);
    if (at < 0) return pages.length;
    const next = pages.map((_, i) => i).filter(i => i !== at);
    const nextActive = active === at ? Math.min(at, next.length - 1) : next.indexOf(active);
    setStrip(remap(strip, next, nextActive, pinned));
    return next.length;
  };
  // A move is underway: the tab leaves right away. Should no window confirm taking it,
  // it comes back where it was, so a failed move never loses a tab.
  const leave = (token: string) => {
    const move = offered.current.get(token);
    if (!move || leaving.current.has(token)) return;
    letGo(move.id, move.index);
    leaving.current.set(token, setTimeout(() => {
      leaving.current.delete(token);
      if (offered.current.delete(token)) live.current.putBack(move.id, move.index);
    }, 10_000));
  };
  const putBack = (id: string, index: number) => {
    const at = Math.max(pinned, Math.min(index, pages.length));
    const next = pages.slice();
    next.splice(at, 0, id);
    const pending = strip[jumps]?.slice();
    pending?.splice(at, 0, "");
    setStrip({ pages: next, active: active >= at ? active + 1 : active, pinned, [jumps]: pending });
  };
  // A tab dragged here from another window of this workspace.
  const take = (move: TabMove, slot: number) => {
    const index = Math.max(pinned, Math.min(slot, pages.length));
    const next = pages.slice();
    next.splice(index, 0, move.id);
    const pending = strip[jumps]?.slice();
    pending?.splice(index, 0, "");
    setStrip({ pages: next, active: index, pinned, [jumps]: pending });
    channel.current?.postMessage({ type: "taken", token: move.token } satisfies TabMoveMessage);
    // The desktop app then closes the window the tab was dragged in, if it's now empty.
    window.dispatchEvent(new CustomEvent("literacy:tab-taken", { detail: move.token }));
  };
  const message = (message: TabMoveMessage) => {
    if (message?.type !== "taken" || typeof message.token !== "string") return;
    const move = offered.current.get(message.token);
    if (!move) return;
    offered.current.delete(message.token);
    const left = leaving.current.get(message.token);
    if (left) clearTimeout(left);
    leaving.current.delete(message.token);
    const remaining = left ? pages.length : letGo(move.id, move.index);
    // A window left with no tabs after moving its last one away closes.
    if (!remaining) window.dispatchEvent(new Event("literacy:close-window"));
  };
  const moveToWindow = (i: number): TabCommand | null => movable && i >= pinned && pages.length > 1 ? {
    icon: <I.MoveToWindow />, label: "Move tab to new window", keywords: "detach split",
    description: "Open this tab in a new window. Drag it back onto a tab bar to merge it again.",
    run: () => {
      const move = { id: pages[i], token: moveToken() };
      offer(move, i);
      openTabInNewWindow(move);
      leave(move.token);
    },
  } : null;
  /** Where a tab dropped at this x lands among the tabs. */
  const slotAt = (x: number) => {
    const tabs = list.current?.querySelectorAll<HTMLElement>(":scope > .lit-page-tab") ?? [];
    for (let i = 0; i < tabs.length; i++) {
      const r = tabs[i].getBoundingClientRect();
      if (x < r.left + r.width / 2) return i;
    }
    return tabs.length;
  };
  /** The slot for a drop at this x: pinned tabs reorder among pins, others after them. */
  const dropSlot = (x: number) => {
    const slot = slotAt(x);
    return drag.current !== null && drag.current < pinned ? Math.min(slot, pinned) : Math.max(slot, pinned);
  };
  const reorder = (from: number, slot: number, count = pinned, length = 1) => {
    // Track indices because several tabs can show the same page.
    const order = pages.map((_, i) => i);
    const moved = order.splice(from, length);
    order.splice(slot > from ? slot - length : slot, 0, ...moved);
    const nextActive = order.indexOf(active);
    restoreTabFocus.current = (nextActive !== active || count !== pinned) && !!list.current?.querySelector('[role="tab"]:focus');
    setStrip(remap(strip, order, nextActive, count));
  };
  // Within the strip a dragged tab reorders. Pulled off it, a regular tab goes to a new
  // window that follows the cursor; a window's only tab takes its whole window along.
  // Released over another window's strip, it moves there (the desktop app finds that window).
  const nearStrip = (e: PointerEvent) => {
    const bar = list.current!.parentElement!.getBoundingClientRect();
    return e.clientX >= 0 && e.clientX <= innerWidth && e.clientY >= bar.top - 16 && e.clientY <= bar.bottom + 16;
  };
  const onPointer = (e: PointerEvent) => {
    const p = pointer.current;
    if (!p || p.id !== e.pointerId) return;
    if (e.type === "pointermove") {
      if (!p.started) {
        if (Math.hypot(e.clientX - p.x, e.clientY - p.y) < 5) return;
        p.started = true;
        list.current!.setPointerCapture(p.id);
      }
      p.last = e;
      drag.current = p.index;
      if (p.move) return tabDrag({ phase: "move", x: e.screenX, y: e.screenY });
      if (nearStrip(e)) return setDropAt(dropSlot(e.clientX));
      setDropAt(null);
      if (!movable || p.index < pinned) return;
      const move = { id: pages[p.index], token: moveToken() };
      const self = pages.length < 2;
      // Where the cursor sits in the new window: on its tab, which starts the strip there.
      const first = list.current!.querySelector(".lit-page-tab")!.getBoundingClientRect();
      const grab = self ? { x: e.clientX, y: e.clientY } : { x: first.left + p.grab.x, y: first.top + p.grab.y };
      p.move = move;
      offer(move, p.index);
      tabDrag({ phase: "out", path: `/p/${move.id}?moved=${move.token}`, workspace, self, x: e.screenX, y: e.screenY, dx: grab.x, dy: grab.y });
      if (!self) leave(move.token);
      return;
    }
    // Released, or the capture ended some other way.
    if (e.type === "lostpointercapture" && e.target !== list.current) return;
    pointer.current = null;
    if (p.started) {
      dragged.current = true;
      setTimeout(() => { dragged.current = false; });
      const last = e.type === "pointerup" ? e : p.last!;
      if (p.move) tabDrag({ phase: "end", x: last.screenX, y: last.screenY });
      else if (nearStrip(last)) reorder(p.index, dropSlot(last.clientX));
    }
    drag.current = null;
    setDropAt(null);
  };
  const startPointer = (e: React.PointerEvent, i: number) => {
    if (!movable || e.button !== 0 || e.pointerType !== "mouse" || pointer.current ||
      (e.target as Element).closest(".lit-tab-close")) return;
    const r = e.currentTarget.getBoundingClientRect();
    pointer.current = { id: e.pointerId, index: i, x: e.clientX, y: e.clientY, grab: { x: e.clientX - r.left, y: e.clientY - r.top }, started: false };
  };
  useEffect(() => {
    const types = ["pointermove", "pointerup", "pointercancel", "lostpointercapture"];
    const handle = (e: Event) => live.current.pointer(e as PointerEvent);
    for (const type of types) window.addEventListener(type, handle, true);
    return () => { for (const type of types) window.removeEventListener(type, handle, true); };
  }, []);
  live.current = {
    putBack, message, pointer: onPointer,
    hover: at => { if (!pointer.current) setDropAt(at && at.workspace === workspace ? Math.max(slotAt(at.x), pinned) : null); },
    drop: at => {
      setDropAt(null);
      if (at.workspace === workspace && !pointer.current) take(at, Math.max(slotAt(at.x), pinned));
    },
  };
  const step = (delta: number) => {
    if (pages.length) select(active < 0 ? (delta > 0 ? 0 : pages.length - 1) : (active + delta + pages.length) % pages.length);
  };

  // The menu targets the clicked tab and the palette targets the active tab.
  // Keep browser tab shortcuts native, even with the optional strip enabled.
  const desktop = isDesktopWindow();
  const newTab: TabCommand = {
    icon: <I.Plus />, label: "New tab", description: "Choose a page to open in a new tab.",
    shortcut: desktop ? workspaceKeys.newTab : undefined, run: onNewTab,
  };
  const reopenTab: TabCommand | null = closed.current.length ? {
    icon: <I.Restore />, label: "Reopen closed tab", keywords: "restore",
    description: "Bring back the last tab you closed in this workspace.",
    shortcut: desktop ? workspaceKeys.reopenTab : undefined, run: reopen,
  } : null;
  const pinTab = (i: number): TabCommand => {
    const [from, to] = bounds(i);
    const unpin = to < pinned;
    // A mixed selection already straddles the boundary. Only move its
    // unpinned suffix, leaving existing pins in their original order.
    const start = unpin ? from : Math.max(from, pinned);
    const length = to - start + 1;
    const verb = unpin ? "Unpin" : "Pin";
    return {
      icon: unpin ? <I.Unpin /> : <I.Pin />,
      label: length === 1 ? `${verb} tab` : `${verb} ${length} tabs`,
      description: unpin
        ? `Move ${length === 1 ? "this tab" : "these tabs"} back to the start of the regular tabs.`
        : `Keep ${length === 1 ? "this tab" : "these tabs"} at the left of the tab bar.`,
      shortcut: desktop ? workspaceKeys.pinTab : undefined,
      run: () => reorder(start, pinned, pinned + (unpin ? -length : length), length),
    };
  };
  const closeCommands = (i: number): TabCommand[] => {
    const commands: TabCommand[] = [
      { icon: <I.Close />, label: closeLabel(i),
        description: inRange(i) ? "Close the selected tabs without deleting their pages." : "Close this tab without deleting the page.",
        shortcut: desktop ? workspaceKeys.closeTab : undefined, run: () => close(i) },
    ];
    const [from, to] = bounds(i);
    const hasLeft = from > pinned;
    const hasRight = Math.max(pinned, to + 1) < pages.length;
    if (hasLeft || hasRight) commands.push({
      icon: <I.CloseOthers />, label: "Close other tabs", run: () => closeMany(i, "others"),
      description: inRange(i) ? "Keep only the selected tabs and any pinned tabs." : "Keep only this tab and any pinned tabs.",
    });
    if (hasLeft) commands.push({
      icon: <I.CloseRight style={{ transform: "scaleX(-1)" }} />, label: "Close tabs to the left", run: () => closeMany(i, "left"),
      description: "Close all unpinned tabs to the left of the selection.",
    });
    if (hasRight) commands.push({
      icon: <I.CloseRight />, label: "Close tabs to the right", run: () => closeMany(i, "right"),
      description: "Close all unpinned tabs to the right of the selection.",
    });
    return commands;
  };
  const tabCommands = (i: number) => [
    newTab, ...(pages[i] ? [pinTab(i), ...(moveToWindow(i) ? [moveToWindow(i)!] : []), ...closeCommands(i)] : []),
    ...(reopenTab ? [reopenTab] : []),
  ];
  // Holding these keys keeps stepping, so they are bound below without the check for repeats.
  const stepCommands = [
    { icon: <I.Chevron style={{ transform: "scaleX(-1)" }} />, label: "Previous tab", keywords: "switch left",
      description: "Go to the tab on the left, or from the first tab to the last.", shownKeys: workspaceKeys.previousTab, run: () => step(-1) },
    { icon: <I.Chevron />, label: "Next tab", keywords: "switch right",
      description: "Go to the tab on the right, or from the last tab to the first.", shownKeys: workspaceKeys.nextTab, run: () => step(1) },
  ];
  useLayoutEffect(() => registerOpenTabs({
    pages, active, select, discard,
    commands: [...tabCommands(active), ...(pages.length > 1 ? stepCommands.map(c => desktop ? c : { ...c, shownKeys: undefined }) : [])],
  }), [strip, end, onNewTab]);

  useLayoutEffect(() => {
    const open = (event: Event) => {
      event.preventDefault();
      const { id, background, hash } = (event as CustomEvent).detail;
      add(id, background, hash);
    };
    // Links inside editor blocks are native anchors, outside React's router.
    const link = (e: MouseEvent) => {
      if (!backgroundClick(e) || !(e.target instanceof Element)) return;
      const href = e.target.closest("a")?.getAttribute("href");
      const target = href && editorPageTarget(href);
      if (!target) return;
      e.preventDefault();
      if (e.type === "mousedown") return;
      e.stopPropagation();
      add(target.id, true, target.hash);
    };
    const shortcutTab = index >= 0 ? index : active;
    const unbind = desktop && bindGlobalShortcuts([
      ...tabCommands(shortcutTab).flatMap(({ shortcut, run }) => shortcut
        ? [{ combo: shortcut, run: (e: KeyboardEvent) => { if (!e.repeat) run(); } }]
        : []),
      // A second Close must never fall through to the desktop window.
      { combo: workspaceKeys.closeTab, run: () => {} },
      ...stepCommands.map(({ shownKeys, run }) => ({ combo: shownKeys, run })),
      ...pages.slice(0, 8).map((_, index) => ({
        combo: `Mod+${index + 1}`,
        run: () => select(index),
      })),
      { combo: "Mod+9", run: () => { if (pages.length) select(pages.length - 1); } },
    ]);
    window.addEventListener("literacy:open-tab", open);
    document.addEventListener("mousedown", link, true);
    document.addEventListener("click", link, true);
    document.addEventListener("auxclick", link, true);
    return () => {
      if (unbind) unbind();
      window.removeEventListener("literacy:open-tab", open);
      document.removeEventListener("mousedown", link, true);
      document.removeEventListener("click", link, true);
      document.removeEventListener("auxclick", link, true);
    };
  }, [strip, end, index, onNewTab]);

  const tree = treeMap(boot.tree);
  const menuItem = (action: TabCommand) => (
    <MenuItem key={action.label} icon={action.icon} label={action.label} onClick={action.run}
      hint={action.shortcut ? hintOf(action.shortcut) : undefined} />
  );
  return (
    <div className="lit-tabs-bar" onContextMenu={e => menu.open(e, -1)}
      onDragOver={e => {
        if (drag.current === null) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        setDropAt(dropSlot(e.clientX));
      }}
      onDrop={e => {
        if (drag.current === null) return;
        e.preventDefault();
        reorder(drag.current, dropSlot(e.clientX));
        endDrag();
      }}>
      {onOpenSidebar && <SidebarToggle open={false} toggle={onOpenSidebar} />}
      <HistoryButtons />
      <div ref={list} role={pages.length ? "tablist" : undefined} aria-label={pages.length ? "Page tabs" : undefined} className="lit-page-tabs"
        onKeyDown={e => {
          if (!pages.length) return;
          const focused = Math.max(active, 0);
          if (e.key === "Escape" && range) {
            e.preventDefault();
            e.stopPropagation();
            setRange(null);
            list.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
            return;
          }
          if (e.key === "Delete") { e.preventDefault(); if (!e.repeat) close(focused); return; }
          if (e.altKey || e.ctrlKey || e.metaKey) return;
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
          e.preventDefault();
          const index = e.key === "Home" ? 0 : e.key === "End" ? pages.length - 1 :
            (focused + (e.key === "ArrowLeft" ? -1 : 1) + pages.length) % pages.length;
          select(index);
          list.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[index].focus();
        }}>
        {pages.map((id, i) => (
          <Tab key={i} pinned={i < pinned} label={labels?.[id]?.exists ? labels[id] : undefined}
            dragProps={{
              "data-drop": dropAt === i ? "before" : dropAt === pages.length && i === pages.length - 1 ? "after" : undefined,
              // The desktop app tracks the mouse instead (see onPointer).
              draggable: !movable,
              onPointerDown: e => startPointer(e, i),
              onClickCapture: e => {
                // A drag ends with a click on the tab list; it isn't one on this tab.
                if (!dragged.current) return;
                dragged.current = false;
                e.preventDefault();
                e.stopPropagation();
              },
              onDragStart: e => {
                if (movable) return e.preventDefault();
                drag.current = i;
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("application/x-literacy-tab", String(i));
              },
              onDragEnd: endDrag,
            }} id={id} node={tree.get(id)} selected={active === i} focusable={i === Math.max(active, 0)}
            rangeSize={inRange(i) ? last - first + 1 : 0} closeLabel={closeLabel(i)}
            context={e => menu.open(e, i)} select={e => {
              if (e.shiftKey && active >= 0 && active !== i) setRange({ strip, end: i });
              else if (active !== i) select(i);
              else setRange(null);
            }} close={() => close(i)} />
        ))}
      </div>
      <button className="lit-icon-btn lit-tab-new" title={desktop ? `New tab ${hintOf(workspaceKeys.newTab)}` : "New tab"} aria-label="New tab" onClick={onNewTab}>
        <I.Plus size={21} />
      </button>
      {menu.at && (
        <ContextMenu at={menu.at} close={menu.close} width={260}>
          {target && <>
            <MenuItem icon={<I.Link />} label="Copy link" onClick={() => void copyPageLink(target)} />
            {menuItem(pinTab(index))}
            {moveToWindow(index) && menuItem(moveToWindow(index)!)}
          </>}
          {menuItem(newTab)}
          {target && <>
            <MenuDivider />
            {closeCommands(index).map(menuItem)}
          </>}
          {reopenTab && menuItem(reopenTab)}
        </ContextMenu>
      )}
    </div>
  );
}

// A row opened in the background may only be in the database cache. Use its
// current title and icon without fetching the page or saving either in storage.
function watchRows(refresh: () => void) {
  return queryClient.getQueryCache().subscribe(event => {
    if ((event.type === "updated" || event.type === "removed") && event.query.queryKey[0] === "database") refresh();
  });
}

const skipRows = () => () => {};

function cachedRow(id: string) {
  for (const [, db] of queryClient.getQueriesData<DbData>({ queryKey: ["database"], predicate: q => q.state.status === "success" })) {
    if (!db || !treeNode(db.schema.pageId)) continue;
    const row = db.rows.find(r => r.id === id);
    if (row) return row;
  }
}

function Tab({ id, node, label, pinned, selected, focusable, select, close, context, dragProps, rangeSize, closeLabel }: {
  label?: { title: string; icon: string | null };
  pinned: boolean;
  rangeSize: number;
  closeLabel: string;
  dragProps: React.HTMLAttributes<HTMLDivElement> & { "data-drop"?: string };
  context: React.MouseEventHandler;
  id: string; node?: Bootstrap["tree"][number]; selected: boolean; focusable: boolean; select: React.MouseEventHandler; close: () => void;
}) {
  // Database rows are outside the tree. Observe existing page details without fetching inactive pages.
  const detail = useQuery<PageDetail>({ queryKey: keys.page(id), enabled: false });
  const needRow = !node && !detail.data && !detail.isError;
  const row = useSyncExternalStore(needRow ? watchRows : skipRows, () => needRow ? cachedRow(id) : undefined);
  const page = node ?? (!detail.isError && detail.data?.page.databaseId ? detail.data.page : row);
  const [hover, setHover] = useState<HTMLButtonElement | null>(null);
  const dismiss = useCallback(() => setHover(null), []);
  useEffect(dismiss, [id, selected]);
  const info = page ?? (!detail.isError ? label : undefined);
  const title = info ? info.title.trim() || "Untitled" : "Page";
  return (
    <div {...dragProps} className={`lit-page-tab${pinned ? " lit-tab-pinned" : ""}${selected ? " lit-selected" : ""}`}
      onContextMenu={context} onAuxClick={e => { if (e.button === 1) close(); }}>
      <button role="tab" aria-label={title} data-in-range={rangeSize ? true : undefined}
        aria-description={[pinned && "Pinned", rangeSize > 0 && `${rangeSize} tabs selected`].filter(Boolean).join(", ") || undefined} aria-selected={selected} tabIndex={focusable ? 0 : -1} title={selected || !node ? title : undefined}
        onPointerEnter={e => {
          if (selected || !node || e.pointerType === "touch" || e.buttons) return;
          setHover(e.currentTarget);
        }}
        onPointerDown={dismiss} onPointerLeave={dismiss}
        onClick={select}>
        <PageIcon icon={info?.icon} kind={page?.kind} size={15} />
        {!pinned && <span className="lit-tab-label" dir="auto">{title}</span>}
      </button>
      {hover && node && !selected && <TabPreview key={id} node={node} title={title} button={hover} dismiss={dismiss} />}
      {!pinned && <button className="lit-icon-btn lit-tab-close" title={isDesktopWindow() ? `${closeLabel} ${hintOf(workspaceKeys.closeTab)}` : closeLabel} aria-label={rangeSize ? closeLabel : `Close tab: ${title}`}
        tabIndex={-1} onClick={e => {
          // The next tab can reuse this button. Enter must not close it too.
          e.currentTarget.blur();
          close();
        }}><I.Close size={17} /></button>}
    </div>
  );
}

function TabPreview({ node, title, button, dismiss }: {
  node: Bootstrap["tree"][number]; title: string; button: HTMLButtonElement; dismiss: () => void;
}) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [text, setText] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    for (const event of ["keydown", "blur", "scroll", "resize"]) window.addEventListener(event, dismiss, options);
    const timer = window.setTimeout(() => setAnchor(button.getBoundingClientRect()), 400);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [button, dismiss]);
  useEffect(() => {
    setText("");
    if (anchor && node.kind === "page" && node.level) return watchTabPreview(node.id, editorMode(node.level, node.locked), setText);
  }, [anchor, node.id, node.kind, node.level, node.locked]);
  if (!anchor) return null;
  return createPortal(
    <div role="tooltip" className="lit-tab-preview" style={{ top: anchor.bottom + 8, left: Math.max(8, Math.min(anchor.left, innerWidth - 296)) }}>
      <strong><PageIcon icon={node.icon} kind={node.kind} size={17} /><bdi>{title}</bdi></strong>
      {text && <p dir="auto">{text}</p>}
    </div>, document.body,
  );
}
