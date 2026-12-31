import { useState } from "react";
import type { BlockNoteEditor } from "@blocknote/core";
import { TextSelection } from "prosemirror-state";
import { pageHref } from "../../../../shared/pageUrl";
import { isPageLink, pageLinkParagraph, pageMentionAttrs } from "../../lib/linkFormatting";
import { Popover, type Anchor } from "../Popover";
import { inlineLink, ownPageId, type LinkRange } from "./LinkDisplay";
import { inlinePos } from "./popups";

type Editor = BlockNoteEditor<any, any, any>;
export type LinkToEdit = LinkRange | { blockId: string; pageId: string };

function destination(input: string) {
  const value = input.trim();
  if (!value || /[\s\\]/.test(value)) return null;
  const url = URL.parse(value.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(value) ? value : "https://" + value, location.origin);
  return url && /^https?:$/.test(url.protocol) && !url.username && !url.password ? url : null;
}

export function saveLink(editor: Editor, link: LinkToEdit, original: string, label: string, url: URL) {
  if (!editor.isEditable) return false;
  const target = !url.search && ownPageId(url.href);
  const href = url.origin === location.origin ? url.pathname + url.search + url.hash : url.href;
  // A live label is never materialized from the current viewer's permissions.
  // Only text the author explicitly supplies becomes a fixed label.
  const live = !label && target;
  if ("pageId" in link) {
    const block = editor.getBlock(link.blockId);
    if (!block || !isPageLink(block) || block.props.pageId !== link.pageId) return false;
    if (live) {
      if (live !== link.pageId) editor.updateBlock(block, pageLinkParagraph(live));
    } else {
      editor.updateBlock(block, { type: "paragraph", content: [{ type: "link", href, content: label || url.href }] });
    }
    return true;
  }
  const el = link.element;
  if (!el?.isConnected || el.href !== link.url) return false;
  const linkMention = el.classList.contains("lit-link-mention");
  const atom = linkMention || el.classList.contains("lit-mention");
  const range = inlineLink(editor, el, atom ? inlinePos(editor, el) : null);
  if (!range || range.blockId !== link.blockId) return false;
  const { from, to } = range;
  const view = editor.prosemirrorView;
  const { doc, schema, tr } = view.state;
  const first = doc.nodeAt(from);
  if (!first || (!atom && doc.textBetween(from, to) !== original)) return false;
  const mark = schema.marks.link;
  const sameUrl = url.href === link.url;
  if (live) {
    if (first.type.name === "pageMention" && first.attrs.pageId === live) return true;
    tr.replaceWith(from, to, schema.nodes.pageMention.create(pageMentionAttrs(live, first.marks)));
  } else if (!atom && label && label === original) {
    if (sameUrl) return true;
    // A URL-only edit keeps per-character styles, including mixed selections.
    tr.removeMark(from, to, mark);
    tr.removeMark(from, to, schema.marks.linkIcon);
    tr.addMark(from, to, mark.create({ href }));
  } else {
    const marks = first.marks.filter(m => m.type !== mark && (sameUrl || m.type !== schema.marks.linkIcon));
    if (linkMention && sameUrl && first.attrs.icon) marks.push(schema.marks.linkIcon.create({ stringValue: first.attrs.icon }));
    tr.replaceWith(from, to, schema.text(label || url.href, [...marks, mark.create({ href })]));
  }
  tr.setSelection(TextSelection.create(tr.doc, tr.mapping.map(to)));
  view.dispatch(tr);
  return true;
}

export function EditLink({ editor, link, anchor, close }: {
  editor: Editor; link: LinkToEdit; anchor: Anchor; close: () => void;
}) {
  const [original] = useState(() => {
    if ("pageId" in link) return { url: location.origin + pageHref(link.pageId), label: "" };
    const node = editor.prosemirrorState.doc.nodeAt(link.from);
    const label = node?.type.name === "pageMention" ? "" :
      node?.type.name === "linkMention" ? node.attrs.title || link.url : editor.prosemirrorState.doc.textBetween(link.from, link.to);
    return { url: link.url, label };
  });
  const [label, setLabel] = useState<string>(original.label);
  const [address, setAddress] = useState(original.url);
  const [error, setError] = useState("");
  const url = destination(address);
  const page = url && !url.search && ownPageId(url.href);
  return <Popover anchor={anchor} width={336} onClose={close}>
    <form className="lit-edit-link" aria-label="Edit link" onSubmit={e => {
      e.preventDefault();
      if (!url) return setError("Enter an HTTP or HTTPS URL.");
      if (!original.label && !label.trim() && url.href === original.url) {
        close();
        editor.focus();
        return;
      }
      if (!saveLink(editor, link, original.label, label.trim(), url)) return setError("This link changed. Reopen it to edit.");
      close();
      editor.focus();
    }}>
      <label>Label<input className="lit-input" autoFocus dir="auto" value={label}
        placeholder={page ? "Use page title" : "Use URL"} onChange={e => setLabel(e.target.value)} /></label>
      <label>URL<input className="lit-input" dir="ltr" spellCheck={false} value={address}
        onChange={e => { setAddress(e.target.value); setError(""); }} /></label>
      {page && <small>Leave the label blank to follow the page title.</small>}
      {error && <small role="alert">{error}</small>}
      <footer>
        <button type="button" className="lit-btn" onClick={close}>Cancel</button>
        <button className="lit-btn lit-btn-primary" type="submit">Save</button>
      </footer>
    </form>
  </Popover>;
}
