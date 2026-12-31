import { currentPageId } from "./router";
import { historyKeys, isComposing, isMac, isTypingTarget, matches } from "./shortcuts";
import { undoAction } from "./undo";

type Direction = "undo" | "redo";

function direction(event: KeyboardEvent): Direction | undefined {
  if (isComposing(event)) return;
  if (matches(event, historyKeys.undo)) return "undo";
  if (matches(event, historyKeys.redo) || (!isMac && matches(event, "Ctrl+Y"))) return "redo";
}

/** One handler for the whole workspace, including after focus leaves a drag handle.
 * Keep the browser's own history in inputs, comment editors and dialogs. */
export function installHistoryKeys() {
  const route = (event: Event, action?: Direction) => {
    if (!action || event.defaultPrevented) return;
    const target = event.target instanceof Element ? event.target : document.activeElement;
    if (target?.closest(".bn-comment-editor")) return;
    const editor = target?.closest(".lit-editor[data-editor-page] .bn-editor");
    if (isTypingTarget(target) && (!editor || target?.matches("input, textarea, select"))) return;
    if (document.querySelector(".lit-modal-backdrop, .lit-confirm-backdrop, dialog[open]")) return;

    const peek = document.querySelector<HTMLElement>(".lit-db-peek[data-page-id]:not(.lit-db-peek-closing)");
    // The table beside a side peek stays interactive. A cell selection
    // or a column drag there belongs to the database.
    const table = target?.closest(".lit-db") && !target.closest(".lit-db-peek");
    const pageId = (!table && peek?.dataset.pageId) || currentPageId(location.pathname);
    // Suppress the editor's independent shortcut even with an empty stack.
    // Otherwise a discarded redo can reappear from ProseMirror or Chromium.
    if (undoAction(action, pageId) || editor) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  const key = (event: KeyboardEvent) => route(event, direction(event));
  const input = (event: InputEvent) => {
    if (!event.cancelable || event.isComposing) return;
    if (event.inputType === "historyUndo") route(event, "undo");
    if (event.inputType === "historyRedo") route(event, "redo");
  };
  const menu = (event: Event) => route(event, event.type === "literacy:undo" ? "undo" : "redo");
  window.addEventListener("keydown", key, true);
  window.addEventListener("beforeinput", input, true);
  document.addEventListener("literacy:undo", menu);
  document.addEventListener("literacy:redo", menu);
  return () => {
    window.removeEventListener("keydown", key, true);
    window.removeEventListener("beforeinput", input, true);
    document.removeEventListener("literacy:undo", menu);
    document.removeEventListener("literacy:redo", menu);
  };
}
