import { createExtension, type BlockNoteEditor } from "@blocknote/core";
import { Plugin, PluginKey, type EditorState, type Transaction } from "prosemirror-state";
import { AddMarkStep, RemoveMarkStep, ReplaceStep } from "prosemirror-transform";
import { ySyncPluginKey, yUndoPluginKey } from "y-prosemirror";
import type { UndoManager } from "yjs";
import { editorKeys } from "../../lib/editorKeys";
import { onHistoryBoundary, recordUndo } from "../../lib/undo";

type Editor = BlockNoteEditor<any, any, any>;

function undoManager(state: EditorState): UndoManager | undefined {
  return yUndoPluginKey.getState(state)?.undoManager;
}

// Yjs normally merges *all* local changes within 500 ms. Only ordinary typing
// should inherit that behavior. A drag, checkbox, format, block move or table
// command is a separate action even when followed immediately by another one.
function typing(tr: Transaction) {
  if (tr.getMeta("uiEvent") || tr.getMeta("paste")) return false;
  return tr.steps.every((step, i) => {
    if (!(step instanceof ReplaceStep)) return false;
    const doc = tr.docs[i];
    const from = doc.resolve(step.from);
    return from.parent.inlineContent && from.sameParent(doc.resolve(step.to)) &&
      step.slice.content.content.every(node => node.isText) &&
      (step.from === step.to || doc.slice(step.from, step.to).content.content.every(node => node.isText));
  });
}

function track(editor: Editor, pageId: string, manager: UndoManager, dom: HTMLElement, hasLocalChange: () => boolean) {
  const onAdded = ({ type, origin, stackItem }: { type: string; origin: unknown; stackItem: object }) => {
    // Redo pushes an undo item too. A typing burst updates the same item in
    // place, so only 'added' needs an entry in the page's history.
    if (type !== "undo" || origin !== ySyncPluginKey || !editor.isEditable || !hasLocalChange()) return;
    let expected: object | undefined = stackItem;
    const replay = (direction: "undo" | "redo") => {
      const key = direction === "undo" ? "undoStack" : "redoStack";
      const stack = manager[key];
      const item = stack.at(-1);
      if (!dom.isConnected || !editor.isEditable || !item || item !== expected) return false;
      editorKeys(editor)?.clearSelection();
      manager.stopCapturing();
      // Yjs automatically pops until a change sticks. If a collaborator
      // deleted our target, the previous editor step could predate a page
      // action. Let the shared history choose which step should come next.
      manager[key] = [item];
      try {
        const applied = manager[direction]();
        stack.pop();
        if (!applied) return "obsolete";
        expected = (direction === "undo" ? manager.redoStack : manager.undoStack).at(-1);
        return true;
      } finally {
        manager[key] = stack;
      }
    };
    recordUndo({ pageId, editor, undo: () => replay("undo"), redo: () => replay("redo") });
  };
  manager.on("stack-item-added", onAdded);
  const off = onHistoryBoundary(pageId, () => {
    manager.stopCapturing();
    manager.clear(false, true);
  });
  return () => {
    off();
    manager.off("stack-item-added", onAdded);
  };
}

export const EditorHistoryExtension = createExtension(({ editor, options }: { editor: Editor; options: { pageId: string } }) => {
  let group: "typing" | Element | null = null;
  let endDrag: (() => void) | undefined;
  let command: Event | undefined;
  let localChange = false;
  return {
    key: "litEditorHistory",
    // Paste can create an empty paragraph first. A slash command removes its
    // query before applying a block. Keep those dispatches one undoable edit.
    beginCommand(event: Event) {
      undoManager(editor.prosemirrorState)?.stopCapturing();
      group = null;
      command = event;
      setTimeout(() => { if (command === event) command = undefined; }, 0);
    },
    // The row/column "+" handle updates on every mousemove. Group the entire
    // gesture even if the user pauses while deciding how far to extend it.
    beginTableDrag() {
      endDrag?.();
      const manager = undoManager(editor.prosemirrorState);
      if (!manager) return;
      const timeout = manager.captureTimeout;
      manager.stopCapturing();
      manager.captureTimeout = Infinity;
      const controller = new AbortController();
      endDrag = () => {
        controller.abort();
        manager.captureTimeout = timeout;
        manager.stopCapturing();
        endDrag = undefined;
      };
      for (const type of ["pointerup", "mouseup", "pointercancel", "blur", "keydown"]) {
        window.addEventListener(type, endDrag, { signal: controller.signal });
      }
    },
    prosemirrorPlugins: [new Plugin({
      key: new PluginKey("litEditorHistory"),
      filterTransaction(tr) {
        // Thread creation and resolution live separately in the thread store.
        // Undoing just the matching text mark would orphan the discussion.
        if (tr.docChanged && tr.steps.every(step =>
          (step instanceof AddMarkStep || step instanceof RemoveMarkStep) && step.mark.type.name === "comment"
        )) tr.setMeta("addToHistory", false);
        return true;
      },
      appendTransaction(transactions, _old, state) {
        // Run before the sync plugin writes this batch to Yjs. Ignore
        // collaborator updates, history replay and synthetic follow-up steps.
        const tr = transactions.find(t => t.docChanged && !t.getMeta("appendedTransaction"));
        if (!tr) return null;
        localChange = !tr.getMeta(ySyncPluginKey) && tr.getMeta("addToHistory") !== false;
        if (!localChange || endDrag || command?.eventPhase) return null;
        const input = document.activeElement;
        const next = typing(tr) ? "typing" : input?.matches(".lit-equation-input") ? input : null;
        if (!next || group !== next) undoManager(state)?.stopCapturing();
        group = next;
        return null;
      },
      // Register on the plugin view. Loading a lazy extension (such as syntax
      // highlighting) recreates plugin views and clears Yjs event listeners.
      view(view) {
        // Initial sync can normalize a blank Yjs fragment without a user edit.
        localChange = false;
        const manager = undoManager(view.state);
        const off = manager && track(editor, options.pageId, manager, view.dom, () => localChange);
        return { destroy() { endDrag?.(); off?.(); } };
      },
    })],
  };
});
