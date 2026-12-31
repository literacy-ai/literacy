// Cut and paste moves commented text with its comments. Pastes never carry
// comment marks (BlockNote leaves them out of its clipboard format), which is right for copy:
// a copy must not put a second highlight on the same thread. But after a cut, the comment's text
// is gone, so the thread showed "Commented text was deleted". On cut, remember which parts of the
// cut text each comment covered; when the same text is pasted in the same page and those
// comments have no text left, put their highlights back on the pasted text.
import type { EditorView } from "prosemirror-view";
import type { Mark, Node as PMNode } from "prosemirror-model";

type Part = { threadId: string; offset: number; text: string };
type Cut = { text: string; parts: Part[]; at: number };

/** Only a paste soon after the cut counts. */
const KEEP_MS = 10 * 60_000;
const squash = (s: string) => s.replace(/\s+/g, "");

/** The text between two positions with "\n" between blocks, and each character's position. */
function textWithPositions(doc: PMNode, from: number, to: number) {
  let text = "";
  const at: number[] = [];
  doc.nodesBetween(from, to, (node, pos) => {
    if (node.isText) {
      const start = Math.max(from, pos), end = Math.min(to, pos + node.nodeSize);
      for (let p = start; p < end; p++) {
        text += node.text![p - pos];
        at.push(p);
      }
    } else if (node.isTextblock && text) {
      text += "\n";
      at.push(-1);
    }
    return true;
  });
  return { text, at };
}

const comments = (marks: readonly Mark[]) => marks.filter((m) => m.type.name === "comment" && m.attrs.threadId && !m.attrs.orphan);

function threadsInDoc(doc: PMNode) {
  const ids = new Set<string>();
  doc.descendants((node) => {
    for (const m of comments(node.marks)) ids.add(m.attrs.threadId);
    return true;
  });
  return ids;
}

export function cutComments(view: () => EditorView | undefined) {
  let last: Cut | null = null;

  /** Call on the editor's cut event, before the text is removed. */
  function cut() {
    const v = view();
    if (!v) return;
    const { from, to, empty } = v.state.selection;
    last = null;
    if (empty) return;
    const { text, at } = textWithPositions(v.state.doc, from, to);
    const parts: Part[] = [];
    let open = new Map<string, Part>();
    at.forEach((pos, i) => {
      const here = new Map<string, Part>();
      for (const m of pos < 0 ? [] : comments(v.state.doc.nodeAt(pos)?.marks ?? [])) {
        const id = m.attrs.threadId as string;
        const part = open.get(id) ?? { threadId: id, offset: i, text: "" };
        if (!open.has(id)) parts.push(part);
        part.text += text[i];
        here.set(id, part);
      }
      open = here;
    });
    if (parts.length) last = { text, parts, at: Date.now() };
  }

  /**
   * Call around a paste: before it with the clipboard's plain text; returns what to call right
   * after the paste went in, or null when this paste isn't the cut text.
   */
  function paste(plain: string): (() => void) | null {
    const v = view();
    if (!v || !last || Date.now() - last.at > KEEP_MS || squash(plain) !== squash(last.text)) return null;
    const cutNow = last;
    const from = v.state.selection.from;
    return () => {
      const v2 = view();
      if (!v2) return;
      last = null;
      const { state } = v2;
      const type = state.schema.marks.comment;
      if (!type) return;
      // Threads still on text elsewhere (the cut was undone, say) keep their place.
      const onText = threadsInDoc(state.doc);
      const lost = cutNow.parts.filter((p) => !onText.has(p.threadId));
      if (!lost.length) return;
      const end = Math.min(state.doc.content.size, Math.max(state.selection.to, from) + 2);
      const { text, at } = textWithPositions(state.doc, Math.max(0, from - 2), end);
      // The pasted text, found in the window around the paste: its offsets line up with the cut's.
      // Not found as it was cut (the paste changed it): leave the comments off rather than guess.
      const start = text.indexOf(cutNow.text);
      if (start < 0) return;
      const tr = state.tr;
      for (const p of lost) {
        const i = start + p.offset;
        if (text.slice(i, i + p.text.length) !== p.text) continue;
        // Mark each run of characters inside one block.
        let runFrom = -1, prev = -1;
        const flush = () => {
          if (runFrom >= 0) tr.addMark(runFrom, prev + 1, type.create({ threadId: p.threadId, orphan: false }));
          runFrom = -1;
        };
        for (let k = i; k < i + p.text.length; k++) {
          const pos = at[k];
          if (pos < 0 || pos !== prev + 1) flush();
          if (pos >= 0) {
            if (runFrom < 0) runFrom = pos;
            prev = pos;
          }
        }
        flush();
      }
      if (tr.docChanged) v2.dispatch(tr);
    };
  }

  return { cut, paste };
}
