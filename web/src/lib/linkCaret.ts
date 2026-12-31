import { TextSelection } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { isLinkMention } from "../../../shared/linkStyles";
import { pageHref } from "../../../shared/pageUrl";
import { knownPageTitle } from "./pageInfo";
import { editorActivateKey, isComposing, matches } from "./shortcuts";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// The editor listens in capture phase, before key events reach the label.
// Leave native typing and selection to the label. For editor commands, move
// focus back to the editor and use its existing shortcut handling.
export function insideLinkTitle(view: EditorView, e: KeyboardEvent) {
  if (!(e.target instanceof HTMLElement) || !e.target.hasAttribute("data-link-caret")) return false;
  if (isComposing(e)) return true;
  const select = matches(e, editorActivateKey) || matches(e, "Mod+b") || matches(e, "Mod+i") ||
    matches(e, "Mod+u") || matches(e, "Mod+Shift+s") || matches(e, "Mod+Shift+h");
  const start = e.key === "Home" || e.key === "ArrowUp";
  const command = (e.ctrlKey || e.metaKey) && e.key.length === 1 && !e.getModifierState("AltGraph") &&
    !["c", "v", "x", "a"].includes(e.key.toLowerCase());
  if (!select && !command && !start && !["End", "Enter", "ArrowDown", "Tab"].includes(e.key)) return true;
  const anchor = e.target.closest("a");
  if (!anchor) return true;
  const at = view.posAtDOM(anchor, 0, -1);
  if (at < 0 || !isLinkMention(view.state.doc.nodeAt(at)?.type.name)) return true;
  const { tr } = view.state;
  const edge = start ? at : at + 1;
  tr.setSelection(TextSelection.create(tr.doc, select ? at : edge, edge));
  view.dispatch(tr);
  view.focus();
  return false;
}

// A live page title is local to the reader. Moving the caret must never write
// the title to Yjs, even temporarily. Let the browser edit the rendered label
// and replace the reference with ordinary linked text only on the first edit.
export function stepIntoLink(view: EditorView, right: boolean) {
  const { selection, doc } = view.state;
  if (!(selection instanceof TextSelection) || !selection.empty) return false;
  const { nodeBefore, nodeAfter, pos } = selection.$head;
  if (!isLinkMention(nodeBefore?.type.name) && !isLinkMention(nodeAfter?.type.name)) return false;
  const host = view.domAtPos(pos).node;
  const rtl = getComputedStyle(host instanceof Element ? host : host.parentElement!).direction === "rtl";
  const forward = right !== rtl;
  const node = forward ? nodeAfter : nodeBefore;
  if (!node || !isLinkMention(node.type.name)) return false;
  const start = forward ? pos : pos - 1;
  const root = view.nodeDOM(start);
  if (!(root instanceof HTMLElement)) return false;
  const title = root.querySelector<HTMLElement>(".lit-mention-title, .lit-link-mention-title");
  const original = title?.textContent;
  if (!title || !original || !title.firstChild) return false;
  const page = node.type.name === "pageMention";
  if (page && knownPageTitle(node.attrs.pageId) !== original) return false;
  const href = page ? pageHref(node.attrs.pageId) : node.attrs.url;
  if (!page && !/^https?:\/\//i.test(href)) return false;

  const segments = graphemes.segment(original);
  const first = segments.containing(0)!.segment.length;
  const last = segments.containing(original.length - 1)!.index;
  if (!last) {
    view.dispatch(view.state.tr.setSelection(TextSelection.create(doc, forward ? start + 1 : start)));
    return true;
  }

  const events = new AbortController();
  const { signal } = events;
  // The paragraph decides which side of the link we enter or leave. The
  // label decides which character is at that edge. Keep same-direction
  // labels in the paragraph's dir=auto calculation, even when it's just a link.
  title.dir = "auto";
  const labelRtl = getComputedStyle(title).direction === "rtl";
  if (labelRtl === rtl) title.removeAttribute("dir");
  const close = () => {
    events.abort();
    title.removeAttribute("dir");
    title.removeAttribute("data-link-caret");
    title.removeAttribute("contenteditable");
    if (title.textContent !== original) title.textContent = original;
  };
  // A collaborator may have moved or replaced the reference while we were
  // editing. Never apply an input to the node that took its old position.
  const locate = () => {
    if (!view.editable || !view.dom.contains(title)) return null;
    const at = view.posAtDOM(root, 0, -1);
    if (at < 0 || view.nodeDOM(at) !== root || !view.state.doc.nodeAt(at)?.eq(node)) return null;
    if (page && knownPageTitle(node.attrs.pageId) !== original) return null;
    return at;
  };
  const leave = (after: boolean) => {
    const at = locate();
    close();
    if (at === null) return;
    const { tr } = view.state;
    tr.setSelection(TextSelection.create(tr.doc, at + Number(after)));
    view.dispatch(tr.scrollIntoView());
    view.focus();
  };
  const commit = () => {
    const at = locate();
    const value = title.textContent || "";
    const offset = document.getSelection()?.focusOffset ?? value.length;
    close();
    if (at === null) return;
    const { tr, schema } = view.state;
    if (value && value !== original) {
      const marks = [...node.marks, schema.marks.link.create({ href })];
      if (!page && node.attrs.icon) marks.push(schema.marks.linkIcon.create({ stringValue: node.attrs.icon }));
      tr.replaceWith(at, at + 1, schema.text(value, marks));
      tr.setSelection(TextSelection.create(tr.doc, at + Math.min(offset, value.length)));
    } else {
      tr.setSelection(TextSelection.create(tr.doc, at + 1));
    }
    view.dispatch(tr.scrollIntoView());
    view.focus();
  };
  title.addEventListener("blur", close, { signal });
  title.addEventListener("keydown", e => {
    e.stopPropagation();
    if (isComposing(e)) return;
    const sel = document.getSelection();
    if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && sel?.isCollapsed &&
        !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
      const movingRight = e.key === "ArrowRight";
      if (movingRight !== labelRtl ? sel.focusOffset >= last : sel.focusOffset <= first) {
        e.preventDefault();
        leave(movingRight !== rtl);
      }
    } else if (e.key === "Escape") {
      e.preventDefault();
      leave(true);
    }
  }, { signal });
  for (const event of ["beforeinput", "paste", "copy", "cut", "compositionstart", "compositionupdate"]) {
    title.addEventListener(event, e => e.stopPropagation(), { signal });
  }
  title.addEventListener("compositionend", e => { e.stopPropagation(); commit(); }, { signal });
  title.addEventListener("input", e => {
    e.stopPropagation();
    if (!(e as InputEvent).isComposing) commit();
  }, { signal });
  title.dataset.linkCaret = "";
  title.contentEditable = "plaintext-only";
  title.focus({ preventScroll: true });
  document.getSelection()?.collapse(title.firstChild, right !== labelRtl ? first : last);
  return true;
}
