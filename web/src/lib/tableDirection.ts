import { createExtension } from "@blocknote/core";
import { Extension } from "@tiptap/core";
import { Plugin } from "prosemirror-state";

export type CellFormat = "h1" | "h2" | "h3" | "bullet" | "numbered" | "todo" | "toggle" | "quote";

type CellRule = { find: RegExp; format: CellFormat; checked?: boolean };

// The markdown block shortcuts that work in a page. A cell holds tableParagraph
// nodes rather than BlockNote blocks, so it needs its own small set.
const CELL_RULES: CellRule[] = [
  { find: /^\s?[-+*]\s$/, format: "bullet" },
  { find: /^\s?\d+\.\s$/, format: "numbered" },
  { find: /^\s?[aAiI]\.\s$/, format: "numbered" },
  { find: /^\s?\[\s*\]\s$/, format: "todo", checked: false },
  { find: /^\s?\[[xX]\]\s$/, format: "todo", checked: true },
  { find: /^#\s$/, format: "h1" },
  { find: /^##\s$/, format: "h2" },
  { find: /^###\s$/, format: "h3" },
  { find: /^>\s$/, format: "toggle" },
  { find: /^["“”]\s$/, format: "quote" },
];

const CellFormatAttributes = Extension.create({
  name: "litTableCellFormatting",
  addGlobalAttributes() {
    return [{
      types: ["tableParagraph"],
      attributes: {
        cellFormat: {
          default: null,
          parseHTML: (el) => el.getAttribute("data-cell-format"),
          renderHTML: (attrs) => attrs.cellFormat ? { "data-cell-format": attrs.cellFormat } : {},
        },
        cellChecked: {
          default: false,
          parseHTML: (el) => el.getAttribute("data-cell-checked") === "true",
          renderHTML: (attrs) => attrs.cellChecked ? { "data-cell-checked": "true" } : {},
        },
      },
    }];
  },
});

function paintCellBlock(dom: HTMLElement, marker: HTMLElement, checkbox: HTMLInputElement, view: any, node: any) {
  const format = node.attrs.cellFormat as CellFormat | null;
  if (format) dom.dataset.cellFormat = format;
  else delete dom.dataset.cellFormat;
  if (node.attrs.cellChecked) dom.dataset.cellChecked = "true";
  else delete dom.dataset.cellChecked;
  if (format === "todo") {
    marker.replaceChildren(checkbox);
    checkbox.disabled = !view.editable;
    checkbox.checked = !!node.attrs.cellChecked;
    checkbox.setAttribute("aria-label", checkbox.checked ? "Mark as not done" : "Mark as done");
  } else {
    marker.replaceChildren();
  }
}

function cellParagraphView(node: any, view: any, getPos: () => number | undefined) {
  let current = node;
  // A plain cell paragraph keeps the same <p> it always had. A formatted one
  // (list, to-do, heading, quote) gets a wrapper with room for its marker, the
  // way BlockNote's own list blocks do, while the <p> still owns the editable
  // content and its own direction.
  if (!current.attrs.cellFormat) {
    const p = document.createElement("p");
    p.className = "lit-cell-paragraph";
    p.dir = "auto";
    return {
      dom: p,
      contentDOM: p,
      update(updated: any) {
        return updated.type === current.type && !updated.attrs.cellFormat;
      },
    };
  }
  const dom = document.createElement("div");
  dom.className = "lit-cell-block";
  dom.dir = "auto";
  const marker = document.createElement("span");
  marker.className = "lit-cell-marker";
  marker.contentEditable = "false";
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.tabIndex = -1;
  checkbox.addEventListener("mousedown", (e) => e.stopPropagation());
  checkbox.addEventListener("change", () => {
    const pos = typeof getPos === "function" ? getPos() : undefined;
    if (typeof pos !== "number") return;
    const live = view.state.doc.nodeAt(pos);
    if (!live || live.type.name !== "tableParagraph") return;
    view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...live.attrs, cellChecked: checkbox.checked }));
  });
  const p = document.createElement("p");
  p.className = "lit-cell-paragraph";
  p.dir = "auto";
  dom.append(marker, p);
  paintCellBlock(dom, marker, checkbox, view, current);
  return {
    dom,
    contentDOM: p,
    update(updated: any) {
      if (updated.type !== current.type || !updated.attrs.cellFormat) return false;
      current = updated;
      paintCellBlock(dom, marker, checkbox, view, updated);
      return true;
    },
  };
}

/** Markdown block shortcuts inside table cells. */
const cellFormatPlugin = new Plugin({
  props: {
    handleTextInput(view, from, to, text) {
      if (text !== " ") return false;
      const { state } = view;
      const { $from, empty } = state.selection;
      if (!empty || from !== to || $from.pos !== from) return false;
      if ($from.parent.type.name !== "tableParagraph") return false;
      const before = $from.parent.textBetween(0, $from.parentOffset, undefined, "\n") + text;
      const rule = CELL_RULES.find((r) => r.find.test(before));
      if (!rule) return false;
      const tr = state.tr.delete($from.start(), $from.pos);
      tr.setNodeMarkup($from.before(), undefined, { ...$from.parent.attrs, cellFormat: rule.format, cellChecked: !!rule.checked });
      view.dispatch(tr.scrollIntoView());
      return true;
    },
  },
});

// A table cell renders a plain <p> outside BlockNote's blockContent attributes.
// Resolve each paragraph independently without changing saved data or column order.
export const TableDirection = createExtension(() => ({
  key: "litTableDirection",
  tiptapExtensions: [CellFormatAttributes],
  prosemirrorPlugins: [new Plugin({
    props: {
      nodeViews: {
        tableParagraph(node, view, getPos) {
          return cellParagraphView(node, view, getPos);
        },
      },
    },
  }), cellFormatPlugin],
}));
