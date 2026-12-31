// Enter or ArrowDown in a page title moves the caret into the page's editor. The editor may not
// be there yet: a page just made binds its editor once the server's copy has arrived, which can
// take longer than typing a short title. The request then waits here for the editor to mount.

const EVENT = "literacy:focus-editor";
/** How long a request waits for its editor: longer, and the person has moved on. */
const WAIT_MS = 5_000;

let pending: { pageId: string; at: number } | null = null;

/** Ask the page's editor to take the caret, now or as soon as it mounts. */
export function requestEditorFocus(pageId: string) {
  pending = { pageId, at: Date.now() };
  window.dispatchEvent(new CustomEvent(EVENT, { detail: { pageId } }));
}

/** Whether a request for this page waits (and take it). */
export function takeEditorFocus(pageId: string): boolean {
  const p = pending;
  if (!p || p.pageId !== pageId) return false;
  pending = null;
  return Date.now() - p.at < WAIT_MS;
}

/** Listen for requests made while the editor is mounted. */
export function onEditorFocus(fn: (pageId: string) => void) {
  const on = (e: Event) => fn((e as CustomEvent<{ pageId: string }>).detail?.pageId);
  window.addEventListener(EVENT, on);
  return () => window.removeEventListener(EVENT, on);
}

// Enter in the middle of a title: the text after the caret becomes the page's first block. Like
// the focus request, it waits for an editor that is not drawn yet, so the text is never lost.
const SPLIT_EVENT = "literacy:split-title";
let pendingSplit: { pageId: string; text: string } | null = null;

/** Hand the rest of a split title to the page's editor, now or as soon as it mounts. */
export function requestTitleSplit(pageId: string, text: string) {
  pendingSplit = { pageId, text: pendingSplit?.pageId === pageId ? text + pendingSplit.text : text };
  window.dispatchEvent(new CustomEvent(SPLIT_EVENT, { detail: { pageId } }));
}

/** The split-off title text that waits for this page's editor (and take it). */
export function takeTitleSplit(pageId: string): string | null {
  const p = pendingSplit;
  if (!p || p.pageId !== pageId) return null;
  pendingSplit = null;
  return p.text;
}

/** Listen for title splits made while the editor is mounted. */
export function onTitleSplit(fn: (pageId: string) => void) {
  const on = (e: Event) => fn((e as CustomEvent<{ pageId: string }>).detail?.pageId);
  window.addEventListener(SPLIT_EVENT, on);
  return () => window.removeEventListener(SPLIT_EVENT, on);
}
