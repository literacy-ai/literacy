// Row, column and cell menus for simple tables: Header row/column, Align, Color,
// Insert above/below (left/right), Clear contents, Split cell, Delete.
import { TableHandlesExtension } from "@blocknote/core/extensions";
import {
  ColorPickerButton,
  ExtendButton,
  SplitButton,
  TableCellButton,
  TableHandle,
  useBlockNoteEditor,
  useComponentsContext,
  useExtension,
  useExtensionState,
  usePortalElement,
  type TableCellButtonProps,
} from "@blocknote/react";
import { useLayoutEffect, useRef, type ComponentProps, type ReactNode } from "react";
import {
  CELL_ALIGNMENTS,
  CELL_ALIGNMENT_LABELS,
  cellAlignment,
  setCellAlignment,
  type CellAlignment,
} from "../../lib/tableCells";

type Orientation = "row" | "column";

function ClearContents({ orientation }: { orientation: Orientation }) {
  const Components = useComponentsContext()!;
  const editor = useBlockNoteEditor<any, any, any>();
  const tableHandles = useExtension(TableHandlesExtension);
  const { block, index } = useExtensionState(TableHandlesExtension, {
    selector: (s) => ({ block: s?.block, index: orientation === "column" ? s?.colIndex : s?.rowIndex }),
  });
  if (!tableHandles || !block || index === undefined) return null;
  return (
    <Components.Generic.Menu.Item
      className="bn-menu-item"
      onClick={() => {
        const content = structuredClone(block.content);
        const clear = (cell: any) => (Array.isArray(cell) ? [] : { ...cell, content: [] });
        content.rows.forEach((row: any, r: number) => {
          row.cells = row.cells.map((cell: any, c: number) => ((orientation === "row" ? r : c) === index ? clear(cell) : cell));
        });
        editor.updateBlock(block, { content });
      }}
    >
      Clear contents
    </Components.Generic.Menu.Item>
  );
}

function Item({ label, onClick }: { label: string; onClick: () => void }) {
  const Components = useComponentsContext()!;
  return (
    <Components.Generic.Menu.Item className="bn-menu-item" onClick={onClick}>
      {label}
    </Components.Generic.Menu.Item>
  );
}

function HeaderToggle({ orientation }: { orientation: Orientation }) {
  const Components = useComponentsContext()!;
  const editor = useBlockNoteEditor<any, any, any>();
  const { block, index } = useExtensionState(TableHandlesExtension, {
    selector: (s) => ({ block: s?.block, index: orientation === "column" ? s?.colIndex : s?.rowIndex }),
  });
  if (!block || index !== 0) return null;
  const key = orientation === "row" ? "headerRows" : "headerCols";
  const on = Boolean(block.content[key]);
  return (
    <Components.Generic.Menu.Item
      className="bn-menu-item"
      checked={on}
      onClick={() => editor.updateBlock(block, { content: { ...block.content, [key]: on ? undefined : 1 } })}
    >
      {orientation === "row" ? "Header row" : "Header column"}
    </Components.Generic.Menu.Item>
  );
}

/** Align the text in one cell, or in every cell of a row or column. */
function CellAlignMenu({ orientation }: { orientation?: Orientation }) {
  const Components = useComponentsContext()!;
  const editor = useBlockNoteEditor<any, any, any>();
  const portalElement = usePortalElement();
  const { block, rowIndex, colIndex } = useExtensionState(TableHandlesExtension, {
    selector: (s) => ({ block: s?.block, rowIndex: s?.rowIndex, colIndex: s?.colIndex }),
  });
  if (!block || rowIndex === undefined || colIndex === undefined) return null;
  const inTarget = (r: number, c: number) =>
    orientation === "row" ? r === rowIndex : orientation === "column" ? c === colIndex : r === rowIndex && c === colIndex;
  const targets: { row: number; cell: number; alignment: CellAlignment }[] = [];
  block.content.rows.forEach((row: any, r: number) => {
    row.cells.forEach((cell: any, c: number) => {
      if (inTarget(r, c)) targets.push({ row: r, cell: c, alignment: cellAlignment(cell) });
    });
  });
  if (!targets.length) return null;
  const isAligned = (value: CellAlignment) => targets.every((t) => t.alignment === value);
  const rtl = !!editor.prosemirrorView && getComputedStyle(editor.prosemirrorView.dom).direction === "rtl";
  return (
    <Components.Generic.Menu.Root position={rtl ? "left" : "right"} sub={true} portalElement={portalElement}>
      <Components.Generic.Menu.Trigger sub={true}>
        <Components.Generic.Menu.Item className="bn-menu-item" subTrigger={true}>
          Align
        </Components.Generic.Menu.Item>
      </Components.Generic.Menu.Trigger>
      <Components.Generic.Menu.Dropdown sub={true} className="bn-menu-dropdown">
        {CELL_ALIGNMENTS.map((value) => (
          <Components.Generic.Menu.Item
            key={value}
            className="bn-menu-item"
            checked={isAligned(value)}
            onClick={() => {
              setCellAlignment(editor, block.id, inTarget, value);
            }}
          >
            {CELL_ALIGNMENT_LABELS[value]}
          </Components.Generic.Menu.Item>
        ))}
      </Components.Generic.Menu.Dropdown>
    </Components.Generic.Menu.Root>
  );
}

function LitTableHandleMenu({ orientation }: { orientation: Orientation }) {
  const Components = useComponentsContext()!;
  const tableHandles = useExtension(TableHandlesExtension);
  const index = useExtensionState(TableHandlesExtension, { selector: (s) => (orientation === "column" ? s?.colIndex : s?.rowIndex) });
  if (!tableHandles || index === undefined) return null;
  const add = (side: "above" | "below" | "left" | "right") =>
    tableHandles.addRowOrColumn(index, orientation === "row" ? { orientation: "row", side: side as "above" | "below" } : { orientation: "column", side: side as "left" | "right" });
  return (
    <Components.Generic.Menu.Dropdown className="bn-table-handle-menu lit-table-menu">
      <HeaderToggle orientation={orientation} />
      <CellAlignMenu orientation={orientation} />
      <ColorPickerButton />
      <Components.Generic.Menu.Divider />
      {orientation === "row" ? (
        <>
          <Item label="Insert above" onClick={() => add("above")} />
          <Item label="Insert below" onClick={() => add("below")} />
        </>
      ) : (
        <>
          <Item label="Insert left" onClick={() => add("left")} />
          <Item label="Insert right" onClick={() => add("right")} />
        </>
      )}
      <ClearContents orientation={orientation} />
      <Item label="Delete" onClick={() => tableHandles.removeRowOrColumn(index, orientation)} />
    </Components.Generic.Menu.Dropdown>
  );
}

function LitTableCellMenu() {
  const Components = useComponentsContext()!;
  return (
    <Components.Generic.Menu.Dropdown className="bn-menu-dropdown bn-table-handle-menu">
      <SplitButton />
      <CellAlignMenu />
      <ColorPickerButton />
    </Components.Generic.Menu.Dropdown>
  );
}

/** The small dropdown on a cell: split it, align its text or pick its colors. */
export function LitTableCellButton(props: TableCellButtonProps) {
  return <TableCellButton {...props} tableCellMenu={LitTableCellMenu} />;
}

/**
 * BlockNote places these at the whole table, also the part scrolled out of sight.
 * Keep them at the part that shows: a row's handle and the bar at its edges, a column's handle above the column.
 */
function InSight({ of, children }: { of: Orientation | "rows"; children: ReactNode }) {
  const editor = useBlockNoteEditor<any, any, any>();
  const { id, row, col } = useExtensionState(TableHandlesExtension, {
    selector: (s) => ({ id: s?.block?.id, row: s?.rowIndex, col: s?.colIndex }),
  });
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const wrapper = id && editor.domElement?.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"] .tableWrapper`);
    const table = wrapper && wrapper.querySelector("table");
    if (!wrapper || !table) return;
    const update = () => {
      const el = ref.current;
      if (!el) return;
      const seen = wrapper.getBoundingClientRect();
      const all = table.getBoundingClientRect();
      const [left, right] = [Math.max(seen.left, all.left), Math.min(seen.right, all.right)];
      let x = left - all.left;
      if (of === "column") {
        const cell = table.rows[row ?? 0]?.cells[col ?? 0]?.getBoundingClientRect();
        // The middle of the column's visible part.
        x = cell ? (Math.max(cell.left, left) + Math.min(cell.right, right)) / 2 - (cell.left + cell.right) / 2 : 0;
      }
      el.style.transform = x ? `translateX(${x}px)` : "";
      if (of === "rows") el.style.width = `${right - left}px`;
    };
    update();
    wrapper.addEventListener("scroll", update, { passive: true });
    const observer = new ResizeObserver(update);
    observer.observe(wrapper);
    observer.observe(table);
    return () => {
      wrapper.removeEventListener("scroll", update);
      observer.disconnect();
    };
  }, [editor, id, row, col, of]);
  return <div ref={ref} className="lit-table-control">{children}</div>;
}

export function LitTableHandle(props: ComponentProps<typeof TableHandle>) {
  return <InSight of={props.orientation}><TableHandle {...props} tableHandleMenu={LitTableHandleMenu as any} /></InSight>;
}

/** The bar that adds rows is as wide as the visible part of the table. */
export function LitExtendButton(props: ComponentProps<typeof ExtendButton>) {
  return props.orientation === "addOrRemoveRows" ? <InSight of="rows"><ExtendButton {...props} /></InSight> : <ExtendButton {...props} />;
}
