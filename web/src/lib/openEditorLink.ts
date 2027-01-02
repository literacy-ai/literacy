import type { Node } from "prosemirror-model";
import type { Selection } from "prosemirror-state";
import { currentPageId, pageHref } from "../../../shared/pageUrl";
import { openPageTab } from "./pageTabs";

// Use the same tab routing and page access checks as a click. References
// can point at database rows that aren't in the sidebar tree.
export function openEditorPage(id: string) {
  if (typeof id !== "string" || currentPageId(pageHref(id)) !== id) return false;
  openPageTab(id);
  return true;
}

// Keep the fragment separate from the page identity so a block link
// survives both normal navigation and opening a new app tab. A database
// view link (?v=<view id>) opens in the app too, at that view.
export function editorPageTarget(href: string) {
  const url = URL.parse(href, location.href);
  if (!url || url.origin !== location.origin || url.username || url.password) return null;
  const view = url.searchParams.get("v");
  if (url.search && !(view && [...url.searchParams.keys()].length === 1)) return null;
  const id = currentPageId(url.pathname);
  return id ? { id, hash: (view ? `?v=${encodeURIComponent(view)}` : "") + url.hash } : null;
}

export function openHref(href: string | undefined, background = false) {
  if (!href) return false;
  const url = URL.parse(href, location.href);
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) return false;
  const target = editorPageTarget(href);
  if (target) {
    openPageTab(target.id, background, target.hash);
    return true;
  }
  window.open(url.href, "_blank", "noopener,noreferrer");
  return true;
}

function nodeHref(node: Node | null): string | undefined {
  if (!node) return;
  if (node.type.name === "pageMention") {
    const id = node.attrs.pageId;
    if (id && currentPageId(pageHref(id)) === id) return pageHref(id);
    return;
  }
  if (node.type.name === "linkMention") return node.attrs.url;
  return node.marks.find(mark => mark.type.name === "link")?.attrs.href;
}

export function openEditorLink({ $from, $to, empty }: Selection) {
  if (!$from.sameParent($to) || !$from.parent.inlineContent) return false;
  // Open a reference from either edge as well as from inside its live title.
  if (empty) return openHref(nodeHref($from.nodeBefore) ?? nodeHref($from.nodeAfter));
  // A single link can span several text nodes with different formatting.
  const href = nodeHref($from.nodeAfter);
  if (!href) return false;
  let mixed = false;
  $from.parent.nodesBetween($from.parentOffset, $to.parentOffset, node => {
    if (nodeHref(node) !== href) mixed = true;
    return false;
  });
  return !mixed && openHref(href);
}

export function openEditorBlock(block?: { type: string; props: any; content?: unknown }) {
  if (!block) return false;
  if (block.type === "page") return openEditorPage(block.props.pageId);
  // A selected toggle or checklist retains its own block-level action.
  if (!Array.isArray(block.content) || block.type === "toggleListItem" ||
      block.type === "checkListItem") return false;
  const items = block.content.filter(item => item.type !== "text" || item.text.trim());
  if (items.length !== 1) return false;
  const [item] = items;
  if (item.type === "pageMention") return openEditorPage(item.props.pageId);
  if (item.type === "linkMention") return openHref(item.props.url);
  return item.type === "link" && openHref(item.href);
}
