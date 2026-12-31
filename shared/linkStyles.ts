// Yjs stores marks on text, but a live link is an inline node. Keep its
// formatting on the node so that copies, collaborators and exports see it.
export const linkStyles = {
  bold: { default: false },
  italic: { default: false },
  underline: { default: false },
  strike: { default: false },
  code: { default: false },
  textColor: { default: "default" },
  backgroundColor: { default: "default" },
} as const;

export function isLinkMention(type?: string) {
  return type === "pageMention" || type === "linkMention";
}

// A link on its own line is still a live inline link. Only previews and
// embedded databases need a separate block.
export function pageLinkParagraph(pageId: string, viewId = "") {
  return {
    type: "paragraph" as const,
    content: [{ type: "pageMention" as const, props: { pageId, viewId } }],
  };
}

// BlockNote reparses its internal HTML when a block is dragged or pasted.
// A top-level <a href> matches the plain-text link rule first, freezing a
// live title. Put the inline node's type and attributes on a neutral span.
export function linkNode(anchor: HTMLAnchorElement) {
  const dom = document.createElement("span");
  dom.contentEditable = "false";
  dom.append(anchor);
  return dom;
}
