import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useBootstrap } from "../../lib/api";
import { pageLink, showPageContextMenu } from "../../lib/router";
import { PageIcon } from "../Icons";

/** The sub-pages the reader can see, in sidebar order (the server filters the tree by access). */
export function useSubpages(pageId: string) {
  const tree = useBootstrap().data?.tree;
  return useMemo(
    () => (tree ?? []).filter((n) => n.parentId === pageId && !n.isTemplate).sort((a, b) => a.position - b.position),
    [tree, pageId],
  );
}

// The footers on screen, by page, so the page's header can offer a way down to one.
const footers = new Map<string, Set<HTMLElement>>();
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
};
function track(pageId: string, el: HTMLElement) {
  const set = footers.get(pageId) ?? new Set();
  footers.set(pageId, set.add(el));
  listeners.forEach((fn) => fn());
  return () => {
    set.delete(el);
    if (!set.size) footers.delete(pageId);
    listeners.forEach((fn) => fn());
  };
}

/**
 * The full page's sub-pages box while it is out of view (null when there is none, or it shows),
 * so a long page can say it has sub-pages before the reader reaches the end.
 */
export function useSubpagesBelow(pageId: string) {
  const el = useSyncExternalStore(subscribe, () =>
    [...(footers.get(pageId) ?? [])].find((e) => e.closest(".lit-scroller")) ?? null);
  const [shown, setShown] = useState(true);
  useEffect(() => {
    if (!el) return;
    const observer = new IntersectionObserver(([entry]) => setShown(entry.isIntersecting));
    observer.observe(el);
    return () => {
      observer.disconnect();
      setShown(true);
    };
  }, [el]);
  return el && !shown ? el : null;
}

/** Bring the box into view and put keyboard focus on its first sub-page. */
export function jumpToSubpages(el: HTMLElement) {
  const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  el.scrollIntoView({ behavior: still ? "instant" : "smooth", block: "center" });
  el.querySelector<HTMLElement>("a")?.focus({ preventScroll: true });
}

/**
 * Every sub-page the reader can see, below the page's text. The sidebar does not show
 * database rows, so without this a row's sub-pages could not be reached by clicking.
 * Comes from the sidebar tree (it also holds sub-pages of rows), which the server
 * filters by access. Not part of the document: nobody edits it.
 *
 * Keyboard: Down from the text's last line comes here (lib/editorKeys.ts). Up and Down move
 * between sub-pages, Home and End go to the first and last, Enter opens one (Cmd+Enter in a new
 * tab). Up from the first, or Escape, goes back to the end of the text (`onLeave`).
 */
export function SubpagesFooter({ pageId, onLeave }: { pageId: string; onLeave?: () => void }) {
  const children = useSubpages(pageId);
  const nav = useRef<HTMLElement>(null);
  useLayoutEffect(() => (children.length && nav.current ? track(pageId, nav.current) : undefined), [pageId, children.length > 0]);
  if (!children.length) return null;
  return (
    <nav
      ref={nav}
      className="lit-subpages-footer"
      aria-label="Sub-pages"
      contentEditable={false}
      onKeyDown={(e) => {
        if (e.shiftKey || e.altKey || e.metaKey || e.ctrlKey || e.nativeEvent.isComposing) return;
        const links = [...e.currentTarget.querySelectorAll<HTMLElement>("a.lit-backlink")];
        const at = links.indexOf(document.activeElement as HTMLElement);
        if (at < 0) return;
        let to: number | null = null;
        if (e.key === "ArrowDown") to = Math.min(at + 1, links.length - 1);
        else if (e.key === "ArrowUp" && at > 0) to = at - 1;
        else if (e.key === "Home") to = 0;
        else if (e.key === "End") to = links.length - 1;
        else if ((e.key === "ArrowUp" || e.key === "Escape") && onLeave) {
          e.preventDefault();
          onLeave();
          return;
        }
        if (to === null) return;
        e.preventDefault();
        links[to].scrollIntoView({ block: "nearest" });
        links[to].focus({ preventScroll: true });
      }}
    >
      <div className="lit-subpages-footer-label" aria-hidden="true">
        Sub-pages<span className="lit-subpages-footer-count">{children.length}</span>
      </div>
      {children.map((c) => (
        <a
          key={c.id}
          className="lit-backlink"
          data-page-id={c.id}
          {...pageLink(c.id)}
          onContextMenu={(e) => {
            e.preventDefault();
            showPageContextMenu(c.id, e.clientX, e.clientY);
          }}
        >
          <PageIcon icon={c.icon} kind={c.kind} size={14} />
          <span dir="auto">{c.title || (c.kind === "database" ? "Untitled database" : "Untitled")}</span>
        </a>
      ))}
    </nav>
  );
}
