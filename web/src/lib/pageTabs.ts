import { useSyncExternalStore } from "react";
import type { Bootstrap } from "./api";
import { currentPageId, navigate } from "./router";
import { usePhone } from "./phone";
import { isDesktopWindow } from "./shortcuts";
export { isDesktopWindow };

const preference = "lit:page-tabs";

function tabMode() {
  if (isDesktopWindow()) return "required";
  try { return localStorage.getItem(preference) === "on" ? "on" : "off"; }
  catch { return "off"; }
}

export function setPageTabsEnabled(value: boolean) {
  localStorage.setItem(preference, value ? "on" : "off");
  window.dispatchEvent(new Event("literacy:tabs-change"));
}

function subscribe(refresh: () => void) {
  const storage = (e: StorageEvent) => {
    if (e.key === preference || !e.key) refresh();
  };
  window.addEventListener("storage", storage);
  window.addEventListener("literacy:tabs-change", refresh);
  return () => {
    window.removeEventListener("storage", storage);
    window.removeEventListener("literacy:tabs-change", refresh);
  };
}

export function usePageTabMode() {
  const mode = useSyncExternalStore(subscribe, tabMode);
  const narrow = usePhone();
  // Keep the tab strip in narrow desktop windows, but hide it on mobile web.
  if (narrow && mode !== "required") return "hidden";
  return mode;
}

export function usePageTabsEnabled() {
  const mode = usePageTabMode();
  return mode === "on" || mode === "required";
}

// Only IDs are stored. Titles and access always come from this user's workspace.
// Each window has its own strip. An active index of -1 means no page is open.
// Pinned slots form a prefix, so duplicate URLs still count as distinct tabs.
export type Strip = { pages: string[]; active: number; pinned: number };

export const emptyStrip: Strip = { pages: [], active: -1, pinned: 0 };

export const validIds = (ids: unknown): ids is string[] =>
  Array.isArray(ids) && ids.every(id => typeof id === "string" && /^[a-z0-9]*$/.test(id));

export function readTabs(key: string): Strip {
  try {
    const saved: Strip = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (validIds(saved?.pages) && saved.pages.every(Boolean) && Number.isInteger(saved.active) && saved.active >= -1 && saved.active < saved.pages.length) {
      const { pages, active, pinned } = saved;
      return { pages, active, pinned: Number.isInteger(pinned) && pinned > 0 && pinned <= pages.length ? pinned : 0 };
    }
  } catch { /* Storage may be disabled. */ }
  try {
    const pins = JSON.parse(localStorage.getItem(key + ":pins") ?? "null");
    if (validIds(pins) && pins.every(Boolean)) return { pages: pins, active: -1, pinned: pins.length };
  } catch { /* Storage may be disabled. */ }
  return emptyStrip;
}

export const tabKey = (boot: Bootstrap) => `lit:tabs:${boot.user.id}:${boot.workspace?.id ?? ""}`;

// A slot is reused when a window closes. The random suffix distinguishes a
// relaunch from a newly created window, even in the same workspace.
function desktopSlot() {
  const id = document.documentElement.dataset.desktopWindow;
  if (!isDesktopWindow() || !id || !/^\d+:[a-f0-9-]{36}$/.test(id)) return;
  return { id, key: "lit:window:" + id.split(":")[0] };
}

export function rememberWindow(boot: Bootstrap, strip: Strip) {
  const slot = desktopSlot();
  if (!slot || !boot.workspace) return;
  try {
    localStorage.setItem(slot.key, JSON.stringify({
      id: slot.id, user: boot.user.id, workspace: boot.workspace.id, strip,
    }));
  } catch { /* Storage may be disabled or full. */ }
}

export function savedWindow(boot: Bootstrap): { workspace: string; strip: Strip } | undefined {
  const slot = desktopSlot();
  if (!slot || location.pathname !== "/" || location.search || location.hash) return;
  try {
    if (sessionStorage.getItem("lit:desktop-workspace")) return;
    const saved = JSON.parse(localStorage.getItem(slot.key) ?? "null");
    if (saved?.id !== slot.id || saved.user !== boot.user.id ||
        !boot.workspaces?.some(w => w.id === saved.workspace)) return;
    const { pages, active, pinned } = saved.strip;
    if (!validIds(pages) || !pages.every(Boolean) || !Number.isInteger(active) || active < -1 ||
        active >= pages.length || !Number.isInteger(pinned) || pinned < 0 || pinned > pages.length) return;
    return { workspace: saved.workspace, strip: { pages, active, pinned } };
  } catch { /* Ignore damaged or unavailable local state. */ }
}

// Moving tabs between desktop windows: drag one off the strip and a new window follows the
// cursor; release it over another window's strip to move it there. Windows of one server
// share the session, so they confirm moves over a BroadcastChannel; the desktop app moves
// the windows and finds the one under the cursor. A tab leaves its window for good once the
// receiving window confirms the move.
export const canMoveTabsToWindows = () =>
  isDesktopWindow() && document.documentElement.hasAttribute("data-desktop-tab-windows");

export type TabMove = { id: string; token: string };
export type TabMoveMessage = { type: "taken"; token: string };
/** A tab from another window over (or dropped on) this window's strip, at x in CSS pixels. */
export type TabDropAt = TabMove & { x: number; workspace: string };

export const tabMoveChannel = () => new BroadcastChannel("lit-tab-moves");
export const moveToken = () => crypto.randomUUID().replace(/-/g, "");
export const validMove = (m: unknown): m is TabMove =>
  !!m && typeof (m as TabMove).id === "string" && /^[a-z0-9]{1,64}$/.test((m as TabMove).id) &&
  typeof (m as TabMove).token === "string" && /^[a-f0-9]{32}$/.test((m as TabMove).token);
export const validDropAt = (m: unknown): m is TabDropAt =>
  validMove(m) && Number.isFinite((m as TabDropAt).x) && typeof (m as TabDropAt).workspace === "string";

/** Ask the desktop app for a new window showing this tab. */
export function openTabInNewWindow(move: TabMove) {
  const detail = JSON.stringify({ path: `/p/${move.id}?moved=${move.token}` });
  window.dispatchEvent(new CustomEvent("literacy:tab-window", { detail }));
}

/** A tab dragged off the strip: "out" starts a window following the cursor (screen CSS pixels). */
export type TabDrag =
  | { phase: "out"; path: string; workspace: string; self: boolean; x: number; y: number; dx: number; dy: number }
  | { phase: "move" | "end"; x: number; y: number };
export function tabDrag(drag: TabDrag) {
  window.dispatchEvent(new CustomEvent("literacy:tab-drag", { detail: JSON.stringify(drag) }));
}

// Only resume tabs when this window actually shows a strip.
export function workspaceTabs(boot: Bootstrap) {
  return mounted ? readTabs(tabKey(boot)) : undefined;
}

// Use the browser when the strip isn't mounted (including phones).
export function openPageTab(id: string, background = false, hash = "") {
  if (!id) return;
  const event = new CustomEvent("literacy:open-tab", { cancelable: true, detail: { id, background, hash } });
  if (window.dispatchEvent(event)) window.open(`/p/${id}${hash}`, "_blank", "noopener");
}

// Search can switch to an existing tab without replacing the page the user came from.
// Share only the mounted strip, never a previous workspace's stored tabs.
export type TabCommand = { icon: React.ReactNode; label: string; description: string; shortcut?: string; shownKeys?: string | string[]; keywords?: string; run: () => void };
type OpenTabs = {
  pages: readonly string[];
  active: number;
  select: (index: number) => void;
  discard: (ids: ReadonlySet<string>) => void;
  commands: TabCommand[];
};
let mounted: OpenTabs | null = null;
const subscribers = new Set<() => void>();
function subscribeTabs(fn: () => void) {
  subscribers.add(fn);
  return () => { subscribers.delete(fn); };
}
export function registerOpenTabs(tabs: OpenTabs) {
  mounted = tabs;
  subscribers.forEach(fn => fn());
  return () => {
    if (mounted !== tabs) return;
    mounted = null;
    subscribers.forEach(fn => fn());
  };
}
export function useOpenTabs() {
  return useSyncExternalStore(subscribeTabs, () => mounted);
}

// Only the window that deleted the page should close it. Opening Trash is still allowed.
export function closeDeletedPage(id: string) {
  closeDeletedPages([id]);
}

export function closeDeletedPages(ids: string[]) {
  const gone = new Set(ids);
  if (mounted) mounted.discard(gone);
  else if (gone.has(currentPageId(location.pathname) ?? "")) navigate("/", true);
}
