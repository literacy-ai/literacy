// y-prosemirror (1.3.7, the latest) redraws the document on every remote change and then puts
// the local selection back from positions it worked out in the shared document. Rarely (two
// people typing at once on a busy machine) that position lies past the end of the redrawn
// document, ProseMirror throws "RangeError: Position N out of range", and the remote change is
// not drawn at all until the next one. Here the redraw is run again without the saved selection,
// and the selection the editor had is kept, clamped to the new document. Any other error, and a
// second failure, still surface.

import { createExtension } from "@blocknote/core";
import { Plugin, PluginKey, TextSelection } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";

const OUT_OF_RANGE = /^Position -?\d+ out of range$/;

type Mux = (f: () => void, g?: () => void) => void;
type Binding = { mux: Mux; beforeTransactionSelection: unknown; litGuarded?: boolean };

function guard(view: EditorView) {
  const sync = view.state.plugins.find((p) => (p as any).key === "y-sync$");
  const binding: Binding | undefined = sync?.getState(view.state)?.binding;
  if (!binding || binding.litGuarded) return;
  binding.litGuarded = true;
  const mux = binding.mux;
  binding.mux = (f, g) =>
    mux(() => {
      try {
        f();
      } catch (e) {
        const restoring = binding.beforeTransactionSelection !== null;
        if (!restoring || !(e instanceof RangeError) || !OUT_OF_RANGE.test(e.message)) throw e;
        console.warn("[collab] selection restore failed, keeping the cursor in place:", e.message);
        const before = view.state.selection;
        binding.beforeTransactionSelection = null;
        f();
        if (!(before instanceof TextSelection)) return;
        const doc = view.state.doc;
        const at = (pos: number) => doc.resolve(Math.max(0, Math.min(pos, doc.content.size)));
        view.dispatch(view.state.tr.setSelection(TextSelection.between(at(before.anchor), at(before.head))).setMeta("addToHistory", false));
      }
    }, g);
}

export const SyncSelectionGuardExtension = createExtension(() => ({
  key: "litSyncSelectionGuard",
  prosemirrorPlugins: [
    new Plugin({
      key: new PluginKey("litSyncSelectionGuard"),
      view: (view) => {
        guard(view);
        return {};
      },
    }),
  ],
}));
