import { getNodeById } from "@blocknote/core";

export const CELL_ALIGNMENTS = ["left", "center", "right", "justify"] as const;
export type CellAlignment = (typeof CELL_ALIGNMENTS)[number];

export const CELL_ALIGNMENT_LABELS: Record<CellAlignment, string> = {
  left: "Left",
  center: "Center",
  right: "Right",
  justify: "Justify",
};

type Editor = any;

/** The alignment stored on a table cell, defaulting to left. */
export function cellAlignment(cell: any): CellAlignment {
  const value = cell && typeof cell === "object" && "props" in cell ? cell.props?.textAlignment : undefined;
  return (CELL_ALIGNMENTS as readonly string[]).includes(value) ? (value as CellAlignment) : "left";
}

/**
 * Walk the cells of a table block in ProseMirror order. Each callback gets the
 * table's row and cell indices, matching BlockNote's row/column handle state.
 */
export function tableCells(editor: Editor, blockId: string, visit: (row: number, cell: number, pos: number, node: any) => void) {
  const { state } = editor.prosemirrorView;
  const found = getNodeById(blockId, state.doc);
  if (!found) return;
  let table: any;
  let tablePos = -1;
  found.node.forEach((child: any, offset: number) => {
    if (!table && child.type.name === "table") {
      table = child;
      tablePos = found.posBeforeNode + 1 + offset;
    }
  });
  if (!table || tablePos < 0) return;
  let rowIndex = -1;
  table.forEach((row: any, rowOffset: number) => {
    if (row.type.name !== "tableRow") return;
    rowIndex++;
    const rowPos = tablePos + 1 + rowOffset;
    let cellIndex = -1;
    row.forEach((cell: any, cellOffset: number) => {
      if (!["tableCell", "tableHeader"].includes(cell.type.name)) return;
      cellIndex++;
      visit(rowIndex, cellIndex, rowPos + 1 + cellOffset, cell);
    });
  });
}

/**
 * Change the alignment of matching cells in place. A ProseMirror transaction keeps
 * everything else in the cells, including edited paragraphs and their formatting.
 */
export function setCellAlignment(editor: Editor, blockId: string, match: (row: number, cell: number) => boolean, alignment: CellAlignment) {
  const { state, dispatch } = editor.prosemirrorView;
  const tr = state.tr;
  tableCells(editor, blockId, (row, cell, pos, node) => {
    if (match(row, cell) && node.attrs.textAlignment !== alignment) {
      tr.setNodeMarkup(pos, undefined, { ...node.attrs, textAlignment: alignment });
    }
  });
  if (tr.docChanged) dispatch(tr);
}
