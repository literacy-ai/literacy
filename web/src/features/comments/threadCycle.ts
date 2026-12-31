// Cmd+Shift+C on commented text opens its comment instead of starting a new one, and pressed
// again goes to the next comment on the same text. Text can carry several comments (one on a
// sentence, another on a word in it); they come most specific first: the shortest commented
// text, then the newest. A click on such text opens the first one the same way.
import { useSyncExternalStore } from "react";
import { createExtension, type BlockNoteEditor } from "@blocknote/core";
import { Plugin } from "prosemirror-state";
import type { Node as PMNode } from "prosemirror-model";
import { CommentsExtension } from "@blocknote/core/comments";

type Editor = BlockNoteEditor<any, any, any>;

/** The open (unresolved, not deleted) comments on a piece of text. */
function threadsOf(node: PMNode | null | undefined): string[] {
  if (!node) return [];
  return node.marks.filter((m) => m.type.name === "comment" && !m.attrs.orphan && m.attrs.threadId).map((m) => m.attrs.threadId as string);
}

/** Most specific first: the shortest commented text, then the newest comment. */
function ordered(editor: Editor, ids: Iterable<string>): string[] {
  const comments = editor.getExtension(CommentsExtension);
  if (!comments) return [];
  const at = comments.store.state.threadPositions;
  const threads = comments.threadStore.getThreads();
  const span = (id: string) => {
    const p = at.get(id);
    return p ? p.to - p.from : Number.MAX_SAFE_INTEGER;
  };
  const made = (id: string) => threads.get(id)?.createdAt.getTime() ?? 0;
  return [...new Set(ids)].filter((id) => threads.has(id)).sort((a, b) => span(a) - span(b) || made(b) - made(a));
}

/**
 * The comments on the text from..to. A caret counts the text on either side of it; a selection
 * counts the comments that cover all of its text.
 */
export function threadsAt(editor: Editor, from: number, to: number): string[] {
  const doc = editor.prosemirrorState.doc;
  if (from === to) {
    const $pos = doc.resolve(from);
    if (!$pos.parent.inlineContent) return [];
    return ordered(editor, [...threadsOf($pos.nodeBefore), ...threadsOf($pos.nodeAfter)]);
  }
  let common: Set<string> | null = null;
  doc.nodesBetween(from, to, (node) => {
    if (!node.isText) return true;
    const own = new Set(threadsOf(node));
    common = common ? new Set([...(common as Set<string>)].filter((id) => own.has(id))) : own;
    return false;
  });
  return common ? ordered(editor, common) : [];
}

/** The comments on the text right after a clicked position (as BlockNote reads a click). */
export function threadsAtClick(editor: Editor, pos: number): string[] {
  return ordered(editor, threadsOf(editor.prosemirrorState.doc.nodeAt(pos)));
}

// ---- the comments being stepped through, for the "1 of 2" line in the open comment

let cycle: { editor: Editor; ids: string[] } | null = null;
const listeners = new Set<() => void>();
const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => void listeners.delete(cb);
};

/** Where a comment is among the comments on its text, if there are several. */
export function useThreadPlace(editor: Editor, threadId: string): { index: number; count: number } | null {
  const ids = useSyncExternalStore(subscribe, () => (cycle?.editor === editor ? cycle.ids : null));
  const index = ids ? ids.indexOf(threadId) : -1;
  return ids && index >= 0 ? { index, count: ids.length } : null;
}

/** The comment whose reply box should take the focus once it is drawn. */
let replyFocus: string | null = null;
/** Counts the asks for a reply box's focus: asked again for the open comment, its box takes the focus again. */
let replyFocusAsks = 0;
const focusListeners = new Set<() => void>();
const subscribeFocus = (cb: () => void) => {
  focusListeners.add(cb);
  return () => void focusListeners.delete(cb);
};

/** True once for the comment opened from the keyboard, so its reply box can take the focus. */
export function takeReplyFocus(threadId: string) {
  if (replyFocus !== threadId) return false;
  replyFocus = null;
  return true;
}

/** Changes each time a reply box is asked to take the focus (for the comment that is already open, too). */
export function useReplyFocusAsks() {
  return useSyncExternalStore(subscribeFocus, () => replyFocusAsks);
}

// A reply box takes the focus as its card slides beside its text. Its editor then scrolled the page to
// where the card was a moment before, undoing the scroll that brought the text into view. For a moment
// after a comment is selected, reply boxes don't scroll the page (typing in one later does).
let quietUntil = 0;
export const quietReplyScroll = () => {
  quietUntil = performance.now() + 700;
};
export const QuietReplyScroll = createExtension(() => ({
  key: "litQuietReplyScroll",
  prosemirrorPlugins: [new Plugin({ props: { handleScrollToSelection: () => performance.now() < quietUntil } })],
}));

/**
 * Select a comment without moving the page while its text is in view (BlockNote's selectThread
 * centers it every time). Text off screen is brought into view, as little as needed.
 */
export function selectThread(editor: Editor, id: string | undefined) {
  const comments = editor.getExtension(CommentsExtension);
  if (!comments) return;
  quietReplyScroll();
  comments.selectThread(id, false);
  if (id) revealThread(editor, id);
}

/** Scroll the commented text into view, to the middle, if it is off screen. Its card moves level with it. */
export function revealThread(editor: Editor, id: string) {
  const at = editor.getExtension(CommentsExtension)?.store.state.threadPositions.get(id);
  const view = editor.prosemirrorView;
  if (!at || !view) return;
  let el: Element | null = null;
  try {
    const node = view.domAtPos(at.from).node;
    el = node instanceof Element ? node : node.parentElement;
  } catch {
    return;
  }
  if (!el) return;
  const r = el.getBoundingClientRect();
  // Hidden (in a folded section): nothing to show.
  if (!r.width && !r.height) return;
  const scroller = el.closest(".lit-scroller")?.getBoundingClientRect() ?? { top: 0, bottom: window.innerHeight };
  if (r.top >= scroller.top && r.bottom <= scroller.bottom) return;
  el.scrollIntoView({ behavior: "smooth", block: "center" });
}

// ---- phones: a tap on commented text

/**
 * On a phone, a tap on commented text while the page isn't being typed in opens its comment
 * without putting the cursor there, so the keyboard doesn't cover half the screen. While typing,
 * the tap only moves the cursor, so editing commented text doesn't open sheets over it.
 */
let typingAtTouch = false;
export const typingOnPhone = () => typingAtTouch;
export function phoneTaps(editor: Editor, isPhone: () => boolean) {
  let start: { x: number; y: number } | null = null;
  const onStart = (e: TouchEvent) => {
    const root = editor.domElement;
    start = null;
    if (!root || !(e.target instanceof Node) || !root.contains(e.target)) return;
    typingAtTouch = isPhone() && root.contains(document.activeElement);
    if (e.touches.length === 1) start = { x: e.touches[0].clientX, y: e.touches[0].clientY };
  };
  const onEnd = (e: TouchEvent) => {
    const from = start;
    start = null;
    if (!from || typingAtTouch || !isPhone() || !e.cancelable) return;
    const t = e.changedTouches[0];
    if (!t || Math.hypot(t.clientX - from.x, t.clientY - from.y) > 10) return;
    const mark = e.target instanceof Element ? e.target.closest(".bn-thread-mark:not([data-orphan])") : null;
    const view = editor.prosemirrorView;
    if (!mark || !view || !editor.domElement?.contains(mark)) return;
    let pos: number;
    try {
      pos = view.posAtDOM(mark, 0);
    } catch {
      return;
    }
    const ids = ordered(editor, threadsOf(editor.prosemirrorState.doc.nodeAt(pos)));
    if (!ids.length) return;
    // No click follows, so no focus and no keyboard.
    e.preventDefault();
    const open = editor.getExtension(CommentsExtension)?.store.state.selectedThreadId;
    if (!open || !ids.includes(open)) openThreadOf(editor, ids, ids[0]);
  };
  document.addEventListener("touchstart", onStart, { passive: true, capture: true });
  document.addEventListener("touchend", onEnd, { passive: false, capture: true });
  return () => {
    document.removeEventListener("touchstart", onStart, { capture: true });
    document.removeEventListener("touchend", onEnd, { capture: true });
  };
}

/** Open one of the comments on a text, remembering the others for the next step. */
export function openThreadOf(editor: Editor, ids: string[], id: string, { focusReply = false } = {}) {
  const comments = editor.getExtension(CommentsExtension);
  if (!comments) return;
  cycle = ids.length > 1 ? { editor, ids } : null;
  listeners.forEach((l) => l());
  const thread = comments.threadStore.getThreads().get(id);
  replyFocus = focusReply && thread && comments.threadStore.auth.canAddComment(thread) ? id : null;
  if (replyFocus) {
    replyFocusAsks++;
    focusListeners.forEach((l) => l());
  }
  selectThread(editor, id);
}

/**
 * Cmd+Shift+C with the caret or selection on commented text: open its comment, or the next one
 * if one of them is already open. False when the text has no comment (start a new one then).
 */
export function openThreadAt(editor: Editor, from: number, to: number): boolean {
  const ids = threadsAt(editor, from, to);
  if (!ids.length) return false;
  const open = editor.getExtension(CommentsExtension)?.store.state.selectedThreadId;
  const i = open ? ids.indexOf(open) : -1;
  openThreadOf(editor, ids, ids[(i + 1) % ids.length], { focusReply: true });
  return true;
}

/** Cmd+Shift+C in an open comment: the next comment on the same text. */
export function nextThread(editor: Editor, threadId: string) {
  let ids = cycle?.editor === editor && cycle.ids.includes(threadId) ? cycle.ids : null;
  if (!ids) {
    // Opened some other way (the panel, a margin bubble): the comments on its text.
    const at = editor.getExtension(CommentsExtension)?.store.state.threadPositions.get(threadId);
    ids = at ? threadsAt(editor, at.from, at.to) : [];
    if (!ids.includes(threadId)) ids = [threadId, ...ids];
  }
  if (ids.length < 2) return false;
  openThreadOf(editor, ids, ids[(ids.indexOf(threadId) + 1) % ids.length], { focusReply: true });
  return true;
}
