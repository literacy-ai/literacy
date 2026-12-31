// Block handle: "+" (click adds below, Option-click adds above) and ⋮⋮ (drag to move,
// click or right-click to open the block menu), each with a tooltip.
import type { Node } from "prosemirror-model";
import type { Selection } from "prosemirror-state";
import { useRef, useState, type ReactNode } from "react";
import { SideMenuExtension, SuggestionMenu } from "@blocknote/core/extensions";
import { useBlockNoteEditor, useComponentsContext, useEditorState, useExtension, useExtensionState } from "@blocknote/react";
import { editorKeys } from "../../lib/editorKeys";
import { headingFolds } from "../../lib/headingFolds";
import { hintOf, isMac } from "../../lib/shortcuts";
import { keysOf } from "../../lib/commands";

const alt = isMac ? "Option" : "Alt";

export function LitSideMenu({ onMenu }: { onMenu: (blockId: string, anchor: DOMRect) => void }) {
  const Components = useComponentsContext()!;
  const editor = useBlockNoteEditor<any, any, any>();
  const sideMenu = useExtension(SideMenuExtension);
  const suggestion = useExtension(SuggestionMenu);
  const blockId = useExtensionState(SideMenuExtension, { editor, selector: (s) => s?.blockId });
  const editable = useEditorState({ editor, selector: ({ editor }) => editor.isEditable });
  const pressed = useRef<string[]>([]);
  if (!editable || blockId === undefined) return null;

  const add = (above: boolean) => {
    const block = editor.getBlock(blockId);
    if (!block) return;
    const empty = Array.isArray(block.content) && block.content.length === 0 && block.type === "paragraph";
    const target = empty && !above ? block : editor.insertBlocks([{ type: "paragraph" }], block, above ? "before" : "after")[0];
    editor.setTextCursorPosition(target);
    editor.focus();
    suggestion.openSuggestionMenu("/");
  };
  const menu = (el: HTMLElement) => onMenu(blockId, el.getBoundingClientRect());

  return (
    <Components.SideMenu.Root className="bn-side-menu lit-side-menu">
      <Tip
        lines={[
          ["Click", " to add below"],
          [alt + "-click", " to add a block above"],
        ]}
      >
        <button type="button" className="lit-handle-btn" aria-label="Add block" onMouseDown={(e) => e.preventDefault()} onClick={(e) => add(e.altKey)}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
            <path d="M8 2.5v11M2.5 8h11" />
          </svg>
        </button>
      </Tip>
      <Tip
        lines={[
          ["Drag", " to move"],
          ["Click", ` or ${hintOf(keysOf("blockMenu")!)} to open menu`],
        ]}
      >
        <button
          type="button"
          className="lit-handle-btn lit-drag-handle"
          aria-label="Drag to move, click to open menu"
          draggable
          data-side-menu-block-id={blockId}
          onPointerDown={(e) => {
            // Fast movement can retarget the hover menu before dragstart.
            if (e.button === 0) e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onMouseDown={() => {
            // Canceling mousedown prevents native dragstart. Save the block selection
            // before the button takes focus and the editor clears its decorations.
            pressed.current = editorKeys(editor)?.selectedIds() ?? [];
          }}
          onDragStart={(e) => {
            // BlockNote moves a single range. Never pull unselected siblings along, but a
            // folded heading always brings the section it hides.
            const folds = headingFolds(editor);
            const all = folds.withSections(pressed.current);
            const together = all.includes(blockId) && all.every((id, i) => i === 0 || editor.getNextBlock(all[i - 1])?.id === id);
            const ids = together ? all : folds.withSections([blockId]);
            sideMenu.blockDragStart(e, blockId);
            if (ids.length > 1) {
              // The first call selected the block BlockNote's way. Widen that selection, which
              // also works for blocks without text, and start again with the whole range.
              const { from, to } = folds.range(ids);
              const view = editor.prosemirrorView;
              const Blocks = view.state.selection.constructor as unknown as { create: (doc: Node, from: number, to: number) => Selection };
              view.dispatch(view.state.tr.setSelection(Blocks.create(view.state.doc, from, to)));
              sideMenu.blockDragStart(e, blockId);
            }
            e.dataTransfer.effectAllowed = "move";
          }}
          onDragEnd={sideMenu.blockDragEnd}
          onClick={(e) => {
            if (e.detail && pressed.current.includes(blockId)) editorKeys(editor)?.selectBlocks(pressed.current);
            menu(e.currentTarget);
          }}
          onContextMenu={(e) => {
            if (e.shiftKey) return;
            e.preventDefault();
            menu(e.currentTarget);
          }}
        >
          <svg width="10" height="16" viewBox="0 0 10 16" fill="currentColor">
            <circle cx="2.5" cy="3" r="1.4" />
            <circle cx="7.5" cy="3" r="1.4" />
            <circle cx="2.5" cy="8" r="1.4" />
            <circle cx="7.5" cy="8" r="1.4" />
            <circle cx="2.5" cy="13" r="1.4" />
            <circle cx="7.5" cy="13" r="1.4" />
          </svg>
        </button>
      </Tip>
    </Components.SideMenu.Root>
  );
}

/** Dark two-line tooltip: the action word in white, the rest in gray. */
function Tip({ lines, children }: { lines: [string, string][]; children: ReactNode }) {
  const [show, setShow] = useState(false);
  return (
    <span
      className="lit-side-tip-wrap"
      onMouseEnter={() => setShow(true)}
      onMouseLeave={() => setShow(false)}
      onMouseDown={() => setShow(false)}
      onDragStart={() => setShow(false)}
    >
      {children}
      {show && (
        <span className="lit-side-tip" role="tooltip">
          {lines.map(([b, rest]) => (
            <span key={b} className="lit-side-tip-line">
              <b>{b}</b>
              {rest}
            </span>
          ))}
        </span>
      )}
    </span>
  );
}
