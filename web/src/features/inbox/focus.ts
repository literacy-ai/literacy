// After opening a page from the Inbox: scroll to the block (a mention, or the text a comment
// is attached to), highlight it briefly, and open the comment thread.
import { revealBlock } from "../../lib/headingFolds";
import { currentPageId } from "../../lib/router";

let pending = 0;

export function focusInPage(pageId: string, target: { blockId: string | null; threadId: string | null }) {
  if (!target.blockId && !target.threadId) return;
  const run = ++pending;
  const started = Date.now();
  let readySince = 0;
  const tick = () => {
    if (run !== pending || currentPageId(location.pathname) !== pageId) return;
    const root = document.querySelector<HTMLElement>(`.lit-page .lit-editor[data-editor-page="${CSS.escape(pageId)}"]:not(.lit-loading) .bn-editor`);
    if (root) {
      readySince ||= Date.now();
      const mark = target.threadId ? root.querySelector<HTMLElement>(`[data-bn-thread-id="${CSS.escape(target.threadId)}"]`) : null;
      const blockSel = target.blockId ? `.bn-block-outer[data-id="${CSS.escape(target.blockId)}"] .bn-block-content` : "";
      const block = blockSel ? root.querySelector<HTMLElement>(blockSel) : null;
      if (block || mark) {
        const el = block ?? mark!;
        revealBlock(el);
        el.scrollIntoView({ block: "center" });
        flash(() => (blockSel ? root.querySelector<HTMLElement>(blockSel) : null) ?? (el.isConnected ? el : null));
        if (mark && target.threadId) {
          // The editor may not be listening yet, or may drop the selection while it still
          // settles (a page shown from the cache): ask again until the thread is open.
          const threadId = target.threadId;
          const select = (tries: number) => {
            if (run !== pending || currentPageId(location.pathname) !== pageId) return;
            if (document.querySelector(".lit-page .bn-thread.selected, .lit-thread-floating")) return;
            window.dispatchEvent(new CustomEvent("literacy:select-thread", { detail: { pageId, threadId } }));
            if (tries > 1) setTimeout(() => select(tries - 1), 150);
          };
          select(12);
        }
        return;
      }
      // The block is gone, or the comment is on the page as a whole: show all comments instead.
      if (Date.now() - readySince > 1500) {
        if (target.threadId) document.querySelector<HTMLElement>(".lit-topbar [title='View all comments']")?.click();
        return;
      }
    }
    if (Date.now() - started < 10_000) setTimeout(tick, 100);
  };
  setTimeout(tick, 60);
}

let clearFlash: (() => void) | null = null;

/**
 * Highlight the target for a moment. The highlight is an overlay that follows the target
 * while the page scrolls, not a class on the block: the editor may redraw the block's DOM
 * (live edits from others) and would drop a class.
 */
function flash(find: () => HTMLElement | null) {
  clearFlash?.();
  const box = document.createElement("div");
  box.className = "lit-inbox-flash";
  box.setAttribute("aria-hidden", "true");
  document.body.appendChild(box);
  const place = () => {
    const r = find()?.getBoundingClientRect();
    if (!r) return void (box.style.display = "none");
    Object.assign(box.style, { display: "", top: `${r.top - 2}px`, left: `${r.left - 4}px`, width: `${r.width + 8}px`, height: `${r.height + 4}px` });
  };
  place();
  document.addEventListener("scroll", place, true);
  window.addEventListener("resize", place);
  const timer = setTimeout(() => clearFlash?.(), 2000);
  clearFlash = () => {
    clearTimeout(timer);
    box.remove();
    document.removeEventListener("scroll", place, true);
    window.removeEventListener("resize", place);
    clearFlash = null;
  };
}
