import { currentPageId, pageHref } from "../../../shared/pageUrl";
import type React from "react";
import { useLayoutEffect, useSyncExternalStore } from "react";
import { isMac } from "./shortcuts";

export { currentPageId, pageHref };

// Only completed click/auxclick events should open a tab. On press, this
// also lets us prevent middle-button autoscroll without starting navigation.
export function backgroundClick(e: Pick<MouseEvent, "button" | "altKey" | "shiftKey" | "metaKey" | "ctrlKey">) {
  return !e.altKey && !e.shiftKey && (e.button === 1 || (e.button === 0 && (isMac ? e.metaKey : e.ctrlKey)));
}

const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());
/** The last navigation was Back or Forward (the page then reopens where it was scrolled to). */
let fromHistory = false;
window.addEventListener("popstate", () => {
  fromHistory = true;
  notify();
});

export function cameFromHistory() {
  return fromHistory;
}

// Older browsers don't expose the neighboring history entries. Count only
// in-app pushes, including side previews. Replacing a tab keeps its position.
const historyIndex = () => history.state?.litIndex ?? 0;
let lastIndex = historyIndex();

// The browser owns the history, including previews. Do not navigate to a
// sign-in flow, public share, or other non-workspace entry behind this one.
export function canStepInApp(delta: -1 | 1) {
  const nav = window.navigation;
  if (!nav) return delta < 0 ? historyIndex() > 0 : historyIndex() < lastIndex;
  if (!nav.currentEntry || !(delta < 0 ? nav.canGoBack : nav.canGoForward)) return false;
  const url = nav.entries()[nav.currentEntry.index + delta]?.url;
  if (!url) return false;
  const { origin, pathname } = new URL(url);
  return origin === location.origin && (pathname === "/" || !!currentPageId(pathname));
}

export function pushInApp(to: string, state: Record<string, unknown> | null = null) {
  if (window.navigation) return history.pushState(state, "", to);
  const litIndex = historyIndex() + 1;
  history.pushState({ ...state, litIndex }, "", to);
  lastIndex = litIndex;
  window.dispatchEvent(new Event("literacy:history"));
}

export function navigate(to: string, replace = false, restoreScroll = false) {
  // The open database's view (?v=) is part of the same page: a plain link to it isn't a new step.
  const search = to.includes("?") ? location.search : location.search.replace(/^\?v=[^&]*$/, "");
  if (routePath() + search === to || location.pathname + search === to) return;
  fromHistory = restoreScroll;
  if (replace) history.replaceState(window.navigation ? null : { litIndex: historyIndex() }, "", to);
  else pushInApp(to);
  notify();
}

/** Called after every in-app navigation and Back/Forward (the side peek listens, lib code too). */
export function onNavigate(cb: () => void) {
  listeners.add(cb);
  return () => void listeners.delete(cb);
}

// A title edit should neither navigate nor reset the current page's UI.
function routePath() {
  const id = currentPageId(location.pathname);
  return id ? pageHref(id) : location.pathname;
}

/** A click the browser should handle itself: Cmd/Ctrl/Shift+click (new tab or window), or not the main button. */
export function isNewTabClick(e: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; button: number }) {
  return e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0;
}

/**
 * Click handler for a real link to a page (`<a href="/p/id">`). A plain click opens the page in the
 * app; Cmd/Ctrl+click and middle-click are left to the browser (new tab); Alt+click opens the page
 * in the side peek.
 */
export function pageLinkClick(id: string, open: () => void = () => openPage(id)) {
  return (e: React.MouseEvent) => {
    if (e.defaultPrevented) return;
    if (isNewTabClick(e)) return;
    e.preventDefault();
    if (e.altKey) {
      window.dispatchEvent(new CustomEvent("literacy:peek", { detail: { pageId: id } }));
      return;
    }
    open();
  };
}

/** Props that make an element a link to a page: href plus the click handling above. */
export function pageLink(id: string, open?: () => void) {
  return { href: pageHref(id), onClick: pageLinkClick(id, open) };
}

export function openPage(id: string, replace = false) {
  navigate(pageHref(id), replace);
}

/** Use the open page's own title. A restored sidebar can still have the pre-rename title. */
export function usePageAddress(id: string, title: string | undefined) {
  useLayoutEffect(() => {
    if (title === undefined) return;
    const path = pageHref(id, title);
    function sync() {
      if (currentPageId(location.pathname) !== id || location.pathname === path) return;
      history.replaceState(history.state, "", path + location.search + location.hash);
    }
    sync();
    // Back/Forward and side previews can change the URL without remounting the page.
    return onNavigate(sync);
  }, [id, title]);
}

export function usePath() {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    routePath,
  );
}

// Links rendered inside the editor dispatch this event.
window.addEventListener("literacy:navigate", (e) => openPage((e as CustomEvent).detail.pageId));

/** Show the page menu (the sidebar's) at a point: right-click on page links outside React (App.tsx shows it). */
export function showPageContextMenu(pageId: string, x: number, y: number) {
  window.dispatchEvent(new CustomEvent("literacy:page-context", { detail: { pageId, x, y } }));
}
