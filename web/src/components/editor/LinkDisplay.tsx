import { uploadAttachment } from "./attachments";
import type { Transaction } from "prosemirror-state";
import type { Mark } from "prosemirror-model";
import { embedSrc } from "../../../../shared/blocks";
import type { PageDisplay, ReferenceSlot } from "../../../../shared/schema";
import { api, treeNode } from "../../lib/api";
import { pageLinkParagraph, pageMentionAttrs } from "../../lib/linkFormatting";
import { openHref } from "../../lib/openEditorLink";
import { currentPageId } from "../../lib/router";
import { I } from "../Icons";
import { MenuItem } from "../Popover";
import { copyLink, NewTabIcon } from "../PageMenu";
import { toast } from "../Toast";
import { BI } from "./blockTypes";

type DisplayOptions = {
  current: PageDisplay | "url";
  canEmbed: boolean;
  external?: boolean;
  onChange: (mode: PageDisplay) => void;
};

// The block menu renders searchable rows. The page and overflow menus use
// normal buttons. Both get their choices, check marks and actions here.
export function displayRows({ current, canEmbed, external, onChange }: DisplayOptions) {
  const rows = [
    { mode: "link", label: current === "url" ? "Use title" : "Link", icon: <I.Link /> },
    { mode: "preview", label: "Preview", icon: <BI.Preview /> },
    { mode: "embedded", label: "Embedded", icon: external ? <BI.Embed /> : <I.Database /> },
  ] as const;
  return rows.filter(row => canEmbed || row.mode !== "embedded").map(({ mode, label, icon }) => ({
    id: "display-" + mode, label, icon, checked: mode === current, run: () => onChange(mode),
  }));
}

export function webLinkActions(url: string) {
  return [
    { id: "open-web-link", label: "Open in new tab", icon: <NewTabIcon />, run: () => openHref(url) },
    { id: "copy-web-link", label: "Copy link", icon: <I.Copy />, run: () => copyLink(url) },
  ];
}

export function LinkDisplay(options: DisplayOptions) {
  return <>
    {displayRows(options).map(row =>
      <MenuItem key={row.id} label={row.label} icon={row.icon} hint={row.checked ? <BI.Check /> : undefined} onClick={row.run} />)}
  </>;
}

export function changeReference(editor: any, id: string, target: string, props: Partial<Pick<ReferenceSlot["props"], "display" | "viewId">>) {
  const block = editor.getBlock(id);
  if (!editor.isEditable || block?.type !== "page" || block.props.pageId !== target) return;
  if (props.display !== "link") return editor.updateBlock(id, { props });
  editor.transact(() => {
    editor.updateBlock(id, pageLinkParagraph(target, block.props.viewId));
    editor.setTextCursorPosition(id, "end");
  });
  editor.focus();
}

export type LinkRange = {
  blockId: string;
  from: number;
  to: number;
  url: string;
  target: string | null;
  preview?: ReturnType<typeof pastedPreview>;
  element?: HTMLAnchorElement;
};

export function canEmbedLink({ url, target }: Pick<LinkRange, "url" | "target">, pageId: string) {
  return target ? target !== pageId && treeNode(target)?.kind === "database"
    : URL.parse(url)?.origin !== location.origin && !!embedSrc(url);
}

// Use the clicked link, never the caret (which can be in another paragraph).
export function inlineLink(editor: any, element: HTMLAnchorElement, atom: number | null): LinkRange | null {
  const view = editor.prosemirrorView;
  const blockId = element.closest<HTMLElement>('[data-node-type="blockContainer"]')?.dataset.id;
  if (!blockId || !view.dom.contains(element) || !/^https?:$/.test(element.protocol)) return null;
  const url = element.href;
  const target = ownPageId(url);
  // A custom page label can point to a database row outside the sidebar
  // tree. Keep it editable without treating it as a resolved page.
  if (!target && element.origin === location.origin && !currentPageId(element.pathname) && !uploadAttachment(url)) return null;
  if (element.matches(".lit-mention,.lit-link-mention")) {
    if (atom === null) return null;
    return { blockId, url, target, element, from: atom, to: atom + 1 };
  }
  if (!element.closest(".bn-inline-content")) return null;
  // Bold or colored words can split one link across multiple DOM anchors.
  const range = editor.getLinkMarkAtPos(view.posAtDOM(element, 0));
  if (!range || range.href !== element.getAttribute("href")) return null;
  return { blockId, url, target, element, from: range.from, to: range.to };
}

/** Pasting and changing an existing inline link use the same conversion. */
export async function displayLink(editor: any, pageId: string, link: LinkRange, display: PageDisplay) {
  const { url, from, to, element, blockId } = link;
  const view = editor.prosemirrorView;
  const valid = () => {
    const doc = view.state.doc;
    if (!view.dom.isConnected || !editor.isEditable || to > doc.content.size) return false;
    if (!element) return doc.textBetween(from, to) === url;
    if (!view.dom.contains(element) || element.href !== url) return false;
    if (element.matches(".lit-mention,.lit-link-mention")) return view.nodeDOM(from)?.contains(element);
    const range = inlineLink(editor, element, null);
    return range?.from === from && range.to === to;
  };
  if (!valid() || (display === "embedded" && !canEmbedLink(link, pageId))) return;
  const target = link.target && treeNode(link.target);
  if (link.target && !target) return;
  if (target && target.id === pageId && display !== "link") return;
  if (display === "link" && element?.closest('.lit-mention,.lit-link-mention,[data-style-type="linkIcon"]')) return;
  const preview = target || display === "embedded" ? null : await (link.preview ?? pastedPreview(url));
  if (!valid()) return;
  const block = editor.getBlock(blockId);
  if (!block) return;
  // @ inserts a trailing space. Ignore only whitespace, never another inline
  // atom, a list item, nested children or a table cell.
  const start = view.state.doc.resolve(from);
  if (!start.sameParent(view.state.doc.resolve(to))) return;
  let depth = start.depth;
  while (depth && start.node(depth).type.name !== "blockContainer") depth--;
  if (!depth || start.node(depth).attrs.id !== blockId) return;
  const rest = start.parent.textBetween(0, start.parentOffset, "", "\uFFFC") +
    start.parent.textBetween(start.parentOffset + to - from, start.parent.content.size, "", "\uFFFC");
  const standalone = block.type === "paragraph" && !rest.trim() && !block.children?.length;
  if (display === "link") {
    const { schema, doc } = view.state;
    if (target) {
      const attrs = pageMentionAttrs(target.id, doc.nodeAt(from)?.marks ?? []);
      editor.transact((tr: Transaction) => {
        tr.replaceRangeWith(from, to, schema.nodes.pageMention.create(attrs));
        if (!element && standalone) focusBlankLineAfter(editor, block);
      });
    } else if (preview?.title) {
      const marks = (doc.nodeAt(from)?.marks ?? []).filter((m: Mark) => m.type !== schema.marks.link && m.type !== schema.marks.linkIcon);
      marks.push(schema.marks.link.create({ href: url }));
      if (preview.icon) marks.push(schema.marks.linkIcon.create({ stringValue: preview.icon }));
      view.dispatch(view.state.tr.replaceRangeWith(from, to, schema.text(preview.title, marks)));
    } else {
      if (element) toast("Title unavailable. Kept the original link.");
      return;
    }
  } else {
    const source = view.state.doc.nodeAt(from);
    const viewId = target && source?.type.name === "pageMention" && source.attrs.pageId === target.id ? source.attrs.viewId : "";
    const next = target ? { type: "page", props: { pageId: target.id, display, viewId } }
      : display === "preview" ? { type: "bookmark", props: { url, ...preview, title: preview?.title || element?.textContent || url } }
      : { type: "embed", props: { url } };
    editor.transact((tr: Transaction) => {
      if (standalone) {
        editor.updateBlock(block, next);
        if (!element || !editor.getNextBlock(block)) focusBlankLineAfter(editor, block);
      } else {
        tr.delete(from, to);
        editor.insertBlocks([next], block, "after");
        editor.setTextCursorPosition(block, "end");
      }
    });
  }
  editor.focus();
}

function focusBlankLineAfter(editor: any, block: any) {
  const next = editor.getNextBlock(block);
  const line = next?.type === "paragraph" && !next.content?.length && !next.children?.length
    ? next : editor.insertBlocks([{ type: "paragraph" }], block, "after")[0];
  editor.setTextCursorPosition(line, "start");
}

export async function displayWebBlock(editor: any, block: any, display: PageDisplay) {
  const { url, title, icon } = block.props;
  const preview = display === "embedded" || title ? null : await pastedPreview(url);
  const current = editor.getBlock(block.id);
  if (!editor.isEditable || !editor.prosemirrorView.dom.isConnected || current?.type !== block.type || current.props.url !== url) return;
  if (display === "link") {
    const favicon = icon || preview?.icon;
    const content = [{ type: "link", href: url, content: [
      { type: "text", text: title || preview?.title || url, styles: favicon ? { linkIcon: favicon } : {} },
    ] }];
    editor.updateBlock(current, { type: "paragraph", content });
  } else {
    editor.updateBlock(current, display === "embedded" ? { type: "embed", props: { url } }
      : { type: "bookmark", props: { url, ...preview } });
  }
  editor.focus();
}

// One request per paste, shared by the suggestion and the selected action.
// Keep local, credential-bearing and sensitive links out of automatic lookups.
export function pastedPreview(url: string) {
  const target = URL.parse(url);
  if (!target || target.origin === location.origin || target.username || target.password ||
    !target.hostname.includes(".") || /\.(localhost|local)$/.test(target.hostname) ||
    [...target.searchParams.keys()].some(k => /token|secret|pass(word)?|signature|^sig$|key|^code$/i.test(k))) return null;
  target.hash = "";
  return linkPreview(target.href).then(result => {
    if (!result || result.title === target.hostname || result.title === target.href || result.title === url) return null;
    return result;
  });
}

export async function linkPreview(url: string): Promise<{ title: string; description: string; icon: string; image: string } | null> {
  try {
    return await api(`link-preview?url=${encodeURIComponent(url)}`);
  } catch {
    return null;
  }
}

/** The id of one of our pages a URL points to (only resolve accessible pages in this workspace). */
export function ownPageId(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.origin !== location.origin || u.search || u.hash) return null;
  const id = currentPageId(u.pathname);
  if (!id) return null;
  return treeNode(id) ? id : null;
}
