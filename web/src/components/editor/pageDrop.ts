import type { BlockNoteEditor } from "@blocknote/core";
import { TextSelection } from "prosemirror-state";
import { useEffect } from "react";
import { treeNode } from "../../lib/api";
import { editorKeys } from "../../lib/editorKeys";
import { pageLinkParagraph } from "../../lib/linkFormatting";
import { PAGE_DRAG, sidebarPage } from "./pageDrag";
import "./pageDrop.css";

type Editor = BlockNoteEditor<any, any, any>;
type Target = ({ pos: number } | { block: string; side: "before" | "after" }) &
  { x: number; y: number; width: number; height: number };

function emptyParagraph(block: any) {
  return block?.type === "paragraph" && !block.content?.length && !block.children?.length;
}

function reference(id: string) {
  return treeNode(id)?.kind === "database"
    ? { type: "page", props: { pageId: id, display: "embedded" } }
    : pageLinkParagraph(id);
}

// Show a caret for inline mentions and a full-width line for block references.
function targetAt(editor: Editor, el: Element, x: number, y: number): Target | undefined {
  const view = editor.prosemirrorView;
  const root = view.dom;
  const box = root.getBoundingClientRect();
  const below = y >= box.bottom && x >= box.left && x <= box.right;
  const block = below
    ? root.querySelector<HTMLElement>(":scope > .bn-block-group > .bn-block-outer:nth-last-child(1 of .bn-block-outer:not(.lit-folded)) > .bn-block")
    : el.closest<HTMLElement>('[data-node-type="blockContainer"]');
  const rect = block?.querySelector(".bn-block-content")?.getBoundingClientRect();
  if (!block?.dataset.id || !rect) return;
  if (emptyParagraph(editor.getBlock(block.dataset.id))) {
    return { block: block.dataset.id, side: "before", x: rect.left, y: rect.top - 1, width: rect.width, height: 3 };
  }
  if (y >= rect.top + 3 && y <= rect.bottom - 3) {
    const hit = view.posAtCoords({ left: x, top: y });
    if (hit) {
      const { doc, schema } = view.state;
      const point = doc.resolve(hit.pos);
      const index = point.index();
      if (point.parent.inlineContent && point.parent.canReplaceWith(index, index, schema.nodes.pageMention)) {
        const caret = view.coordsAtPos(hit.pos);
        return { pos: hit.pos, x: caret.left - 1, y: caret.top, width: 2, height: caret.bottom - caret.top };
      }
    }
  }
  const before = y < rect.top + rect.height / 2;
  return {
    block: block.dataset.id, side: before ? "before" : "after", x: rect.left,
    y: (before ? rect.top : block.getBoundingClientRect().bottom) - 1, width: rect.width, height: 3,
  };
}

function insertPage(editor: Editor, id: string, target: Target) {
  editorKeys(editor)?.clearSelection();
  const view = editor.prosemirrorView;
  if ("pos" in target) {
    const { schema, tr } = view.state;
    const mention = schema.nodes.pageMention.create({ pageId: id });
    tr.insert(target.pos, mention);
    tr.setSelection(TextSelection.create(tr.doc, target.pos + mention.nodeSize));
    view.dispatch(tr.setMeta("uiEvent", "drop").scrollIntoView());
  } else {
    const [inserted] = editor.insertBlocks([reference(id)], target.block, target.side);
    const next = editor.getNextBlock(inserted);
    if (next && Array.isArray(next.content)) editor.setTextCursorPosition(next, "start");
    else {
      const [line] = editor.insertBlocks([{ type: "paragraph" }], inserted, "after");
      editor.setTextCursorPosition(line, "start");
    }
  }
  view.focus();
}

export function usePageDrop(editor: Editor, pageId: string, editable: boolean) {
  useEffect(() => {
    const indicator = document.createElement("div");
    indicator.className = "lit-page-drop";
    const hide = () => indicator.remove();
    function handle(e: DragEvent) {
      const data = e.dataTransfer;
      if (!data?.types.includes(PAGE_DRAG) || !(e.target instanceof Element)) return;
      const root = editor.prosemirrorView.dom;
      const here = root.contains(e.target) ||
        (e.target.matches(".lit-scroller, .lit-page-body, .lit-editor-wrap, .lit-editor") && e.target.contains(root));
      if (!here) return hide();

      // Capture before BlockNote can interpret the URL as a normal text drop,
      // including on locked pages and when the source is gone or inaccessible.
      e.preventDefault();
      e.stopPropagation();
      const id = sidebarPage();
      const target = id && id !== pageId && editable && editor.isEditable
        ? targetAt(editor, e.target, e.clientX, e.clientY) : undefined;
      data.dropEffect = target ? "copy" : "none";
      if (e.type === "drop") {
        hide();
        if (target && id && data.getData(PAGE_DRAG) === id) insertPage(editor, id, target);
      } else if (target) {
        const { x, y, width, height } = target;
        Object.assign(indicator.style, { left: x + "px", top: y + "px", width: width + "px", height: height + "px" });
        if (!indicator.isConnected) document.body.appendChild(indicator);
      } else hide();
    }
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    window.addEventListener("dragover", handle, options);
    window.addEventListener("drop", handle, options);
    window.addEventListener("dragend", hide, options);
    window.addEventListener("dragleave", e => { if (!e.relatedTarget) hide(); }, options);
    return () => {
      controller.abort();
      hide();
    };
  }, [editor, pageId, editable]);
}
