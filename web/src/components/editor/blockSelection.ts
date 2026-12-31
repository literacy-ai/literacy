import { createMarquee } from "../../lib/marquee";
import type { BlockNoteEditor } from "@blocknote/core";
import { useEffect } from "react";
import { editorKeys } from "../../lib/editorKeys";

type Editor = BlockNoteEditor<any, any, any>;
const SCROLLER = ".lit-scroller, .lit-db-peek-scroll";
const CONTAINER = '[data-node-type="blockContainer"]';

// A text block spans the column, even on a short line. Test the actual text
// fragments so wrapped lines, inline formatting and RTL all work the same way.
function blankBesideText(target: Element, x: number, y: number) {
  const block = target.closest<HTMLElement>(".bn-block-content");
  if (!block?.matches('[data-content-type="paragraph"], [data-content-type="heading"], [data-content-type="quote"], [data-content-type$="ListItem"]')) return false;
  const inline = block.querySelector(".bn-inline-content");
  if (!inline || (target !== block && target !== inline)) return false;
  const range = document.createRange();
  range.selectNodeContents(inline);
  for (const rect of range.getClientRects()) {
    if (x >= rect.left - 3 && x <= rect.right + 3 && y >= rect.top - 4 && y <= rect.bottom + 4) return false;
  }
  return true;
}

// Measure once per drag in document coordinates. A parent's content is just
// its own row, so dragging across children doesn't also select their parent.
function measure(root: HTMLElement, origin: DOMRect) {
  const rows: { id: string; top: number; bottom: number; left: number; right: number }[] = [];
  for (const el of root.querySelectorAll(".bn-block-content")) {
    const rect = el.getBoundingClientRect();
    if (!rect.height) continue;
    const id = el.closest<HTMLElement>(CONTAINER)?.dataset.id;
    if (id) rows.push({
      id, top: rect.top - origin.top, bottom: rect.bottom - origin.top,
      left: rect.left - origin.left, right: rect.right - origin.left,
    });
  }
  return rows;
}

/** Space around the editor, including the empty parts of its sub-pages footer (not its links). */
function below(target: Element, root: Element) {
  if (target.contains(root)) return true;
  const footer = target.closest(".lit-subpages-footer");
  return !!footer && !target.closest("a") && !!footer.parentElement?.contains(root);
}

export function useBlockSelection(editor: Editor, editable: boolean) {
  useEffect(() => {
    if (!editable) return;
    let cleanup: (() => void) | undefined;
    const onDown = (e: MouseEvent) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || !(e.target instanceof Element)) return;
      const target = e.target;
      const root = editor.prosemirrorView?.dom;
      const scroller = root?.closest<HTMLElement>(SCROLLER);
      if (!root || !scroller || !scroller.contains(target) || !editor.isEditable) return;
      const x = e.clientX;
      const y = e.clientY;
      const beside = root.contains(target) && blankBesideText(target, x, y);
      // Only the editor's own whitespace. Skip the header, controls, table
      // cells, resize handles, comments and other editors behind a preview.
      if (!beside && !below(target, root) &&
          !(root.contains(target) && target.matches(".bn-block-group, .bn-block-outer, .bn-block, .bn-toggle-frame, .bn-toggle-slot"))) return;
      if (target === scroller && x >= scroller.getBoundingClientRect().left + scroller.clientWidth) return;

      cleanup?.();
      const outside = !root.contains(target);
      if (outside) {
        if (e.defaultPrevented) return;
        // Stop the browser anchoring a text selection in the margin. Otherwise
        // it can resume when Escape cancels the box before mouseup.
        e.preventDefault();
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      }
      const controller = new AbortController();
      const { signal } = controller;
      const origin = root.getBoundingClientRect();
      const anchorX = x - origin.left;
      const anchorY = y - origin.top;
      let phase: "pending" | "dragging" | "cancelled" = "pending";
      let pointerX = x, pointerY = y;
      let marquee: ReturnType<typeof createMarquee> | undefined;
      let rows: ReturnType<typeof measure> = [];
      let height = -1, width = -1;
      let doc = editor.prosemirrorState.doc;
      let previous: string[] | undefined;
      const endDrag = () => {
        scroller.removeEventListener("scroll", update);
        marquee?.remove();
      };
      const stop = () => {
        controller.abort();
        if (phase === "dragging") endDrag();
        cleanup = undefined;
      };
      const update = () => {
        if (!marquee || !root.isConnected || !editor.isEditable) return stop();
        const rect = root.getBoundingClientRect();
        if (height !== rect.height || width !== rect.width || doc !== editor.prosemirrorState.doc) {
          height = rect.height;
          width = rect.width;
          doc = editor.prosemirrorState.doc;
          rows = measure(root, rect);
          previous = undefined;
        }
        const { left, right, top, bottom, headY } = marquee.draw(rect, pointerX, pointerY);
        // Move the box on every pointer event but only dispatch a selection
        // transaction when a block enters or leaves the rectangle.
        const ids = rows.filter(row => row.bottom >= top && row.top <= bottom &&
          row.right >= left && row.left <= right).map(row => row.id);
        if (previous?.length === ids.length && previous.every((id, i) => id === ids[i])) return;
        previous = ids;
        const keys = editorKeys(editor);
        if (!ids.length) return keys?.clearSelection();
        // The same controller handles keyboard selection, including reducing
        // nested selections to their roots and extending from the moving end.
        keys?.selectBlocks(ids, headY < anchorY ? ids[0] : ids.at(-1));
      };
      const move = (m: MouseEvent) => {
        if (!(m.buttons & 1)) return stop();
        if (phase === "pending") {
          // Let clicks place the caret and horizontal drags select words.
          if (beside && !editor.prosemirrorState.selection.empty) return stop();
          if ((beside ? Math.abs(m.clientY - y) : Math.hypot(m.clientX - x, m.clientY - y)) < 5) return;
          phase = "dragging";
          marquee = createMarquee(scroller, anchorX, anchorY);
          scroller.addEventListener("scroll", update);
        }
        // ProseMirror also tracks mousemove on document. Leave mouseup alone
        // so it can finish the gesture without selecting a second text range.
        m.preventDefault();
        m.stopPropagation();
        if (phase === "cancelled") return;
        pointerX = m.clientX;
        pointerY = m.clientY;
        update();
      };
      const up = (m: MouseEvent) => {
        stop();
        if (phase !== "pending" || !outside || m.button !== 0 || !root.isConnected || !editor.isEditable) return;
        if (m.target !== target || !below(target, root)) return;
        const { left, right, bottom } = root.getBoundingClientRect();
        if (x < left || x > right || y < bottom) return;
        const last = editor.document.at(-1);
        if (!last) return;
        editorKeys(editor)?.clearSelection();
        // A page link, image or nested block needs a writable line after it.
        const next = last.type === "paragraph" && !last.children.length
          ? last
          : editor.insertBlocks([{ type: "paragraph" }], last, "after")[0];
        editor.setTextCursorPosition(next, "end");
        editor.focus();
      };
      cleanup = stop;
      window.addEventListener("blur", stop, { signal });
      window.addEventListener("mousemove", move, { capture: true, signal });
      window.addEventListener("mouseup", up, { capture: true, signal });
      window.addEventListener("keydown", event => {
        if (event.key !== "Escape" || phase !== "dragging") return;
        // Keep consuming moves until mouseup, or the text drag resumes.
        event.preventDefault();
        event.stopPropagation();
        phase = "cancelled";
        endDrag();
        editorKeys(editor)?.clearSelection();
      }, { capture: true, signal });
    };
    document.addEventListener("mousedown", onDown);
    return () => {
      cleanup?.();
      document.removeEventListener("mousedown", onDown);
    };
  }, [editor, editable]);
}
