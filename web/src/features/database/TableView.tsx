// Table layout: sticky header, resizable columns, inline editing, keyboard cell navigation,
// range selection with copy / paste / fill, row selection,
// drag to reorder rows, a horizontal scrollbar pinned to the window, and row virtualization.
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useUserSettings } from "../../lib/settings";
import { RowLayout, RowSection, SharedHScroll } from "./RowGroups";
import { I, PageIcon } from "../../components/Icons";
import { copyText as copyToClipboard } from "../../components/PageMenu";
import { toast } from "../../components/Toast";
import { TITLE_PROP_ID, type Page, type PropValue, type PropertyDef } from "../../../../shared/types";
import { useUsers } from "../../lib/api";
import { isMac } from "../../lib/shortcuts";
import { TABLE_COMMAND, type TableCommandId } from "../../lib/commands";
import { isPhone, usePhone } from "../../lib/phone";
import { between, calcOf, CALC_SHORT, computeCalc, getValue, isReadOnly, orderedProps, visibleProps } from "./model";
import { addRow, deleteRow, duplicateRow, undoGroup, updateRow, updateRows, updateSchema, updateView } from "./data";
import { cellText, convertValue, emptyValue, fromTSV, parseText, setCell, toTSV, type NewOptions, type RowEdit } from "./tableOps";
import { CheckMark, CellEditor, CellValue, type EditTarget, type CloseHow } from "./cells";
import { AddPropertyMenu, CalcMenu, PropertyMenu } from "./PropertyMenu";
import { BulkValueEditor, RowMenu, menuPoint, type ViewProps, useLocalRows } from "./common";
import { cellColorClass, rowColorClass, useRowColors, type RowColors } from "./colors";
import { usePeekId } from "./Peek";
import { DI, PropIcon } from "./icons";

const DEFAULT_WIDTH = 200;
const TITLE_WIDTH = 280;
/** Every row is exactly this tall, which makes virtualization simple. */
export const ROW_H = 37; // 36px cell + 1px line
const HEAD_H = 38; // 36px header between two lines
/** Below this many rows everything is rendered (keeps small tables simple and searchable with Ctrl+F). */
const VIRTUALIZE_AFTER = 80;
const OVERSCAN = 12;

type Cell = { rowId: string; propId: string };
/** A block of cells by index: rows r0..r1 and columns c0..c1 of the view. */
type Rect = { r0: number; r1: number; c0: number; c1: number };
const NO_ROWS = new Set<string>();
const sameCell = (a: Cell | null, b: Cell | null) => !!a && !!b && a.rowId === b.rowId && a.propId === b.propId;
function cellOf(el: Element | null): Cell | null {
  const v = (el?.closest("[data-cell]") as HTMLElement | null)?.dataset.cell;
  const i = v ? v.indexOf(":") : -1;
  return v && i > 0 ? { rowId: v.slice(0, i), propId: v.slice(i + 1) } : null;
}
type Editing = Cell & { rect: DOMRect; text?: string };
/** `foreign`: a row dragged in from another group of a grouped table. */
type DragState = { id: string; over: string | null; after: boolean; foreign?: boolean };

/** Nearest scrolling ancestor (the page scroller). */
function scrollParent(el: HTMLElement | null): HTMLElement | null {
  for (let p = el?.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if (o === "auto" || o === "scroll") return p;
  }
  return null;
}

export function TableView(props: ViewProps) {
  return <RowLayout layout={Table} {...props} />;
}

function Table({ selection, dbId, schema, view, rows: queryRows, newRowDefaults, newRowTemplate, newRowTitle, allowNew = true, onAddFilter, onOpen, readOnly = false, schemaLocked = false }: ViewProps) {
  // Properties, column widths and the header menus are the schema's and the view's.
  const fixed = readOnly || schemaLocked;
  const [rows, addLocal] = useLocalRows(queryRows, view.sorts.length > 0);
  // Memoized rows compare columns by identity. Refresh display text when this
  // viewer changes formats too, without storing preferences in the schema.
  const formats = useUserSettings().data;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const props = useMemo(() => visibleProps(schema, view),
    [schema.properties, view.order, view.hidden, formats?.dateFormat, formats?.numberStyle, formats?.timezone]);
  const [live, setLive] = useState<Record<string, number>>({});
  // Phones: the title column stays put while the table scrolls sideways (unless the view freezes
  // its own columns), narrowed so the other columns keep most of the screen.
  const pinTitle = usePhone() && !view.freezeTo && props.length > 1 && props[0].id === TITLE_PROP_ID;
  const widthOf = (p: PropertyDef) => {
    const w = live[p.id] ?? view.widths[p.id] ?? (p.id === TITLE_PROP_ID ? TITLE_WIDTH : DEFAULT_WIDTH);
    return pinTitle && p.id === TITLE_PROP_ID ? Math.min(w, Math.max(120, Math.round(window.innerWidth * 0.4))) : w;
  };
  const widths = props.map(widthOf);
  const total = widths.reduce((s, w) => s + w, 0);
  // Wrapped columns make rows as tall as their content (no virtualization then: rows differ in height).
  const wrapKey = view.wrapAll ? "*" : (view.wrap ?? []).filter((id) => props.some((p) => p.id === id)).join(",");
  const anyWrap = wrapKey !== "";
  // Columns up to and including view.freezeTo stay put while the table scrolls sideways.
  const frozen = view.freezeTo ? props.findIndex((p) => p.id === view.freezeTo) + 1 : pinTitle ? 1 : 0;
  const lefts = widths.map((_, i) => widths.slice(0, i).reduce((a, w) => a + w, 0));
  const showIcon = view.showIcon !== false;
  const colorOf = useRowColors(view, schema);
  const users = useUsers();
  /** The active cell (where editing and typing go). */
  const [sel, setSel] = useState<Cell | null>(null);
  /** The other corner of a range selection (Shift+arrows, Shift+click, drag); null for one cell. */
  const [ext, setExt] = useState<Cell | null>(null);
  /** Selected rows (checkboxes in the gutter, the row handle, Cmd+A). */
  const { rowSel, setRowSel } = selection;
  const [editing, setEditing] = useState<Editing | null>(null);
  const [pendingEdit, setPendingEdit] = useState<string | null>(null);
  const [headerMenu, setHeaderMenu] = useState<{ propId: string; el: HTMLElement | DOMRect; focus?: boolean } | null>(null);
  const [addAnchor, setAddAnchor] = useState<HTMLElement | null>(null);
  const [rowMenu, setRowMenu] = useState<{ row: Page; rows: Page[]; el: HTMLElement | DOMRect | { x: number; y: number } } | null>(
    null,
  );
  /** A property being set on every selected row (the selection bar's property buttons). */
  const [bulk, setBulk] = useState<{ prop: PropertyDef; rect: DOMRect } | null>(null);
  /** A footer calculation menu. */
  const [calcMenu, setCalcMenu] = useState<{ propId: string; el: HTMLElement | DOMRect } | null>(null);
  /** Dragging a column header: the column and where it would go (before `before`; null: at the end). */
  const [colDrag, setColDrag] = useState<{ id: string; before: string | null } | null>(null);
  const [drag, setDragState] = useState<DragState | null>(null);
  const section = useContext(RowSection);
  // The drag as of the last event: WebKit and Firefox can send dragover and drop before React
  // re-renders, so handlers read this ref, never the state.
  const dragRef = useRef<DragState | null>(null);
  const setDrag = (d: DragState | null) => {
    dragRef.current = d;
    setDragState(d);
  };

  const outerRef = useRef<HTMLDivElement>(null);
  const headRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const tbodyRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  /** Grouped tables share one bar under all the groups (RowGroups). */
  const sharedBar = useContext(SharedHScroll);
  const clipRef = useRef<HTMLTextAreaElement>(null);
  /** Last row whose checkbox was clicked (Shift+click selects the rows in between). */
  const lastRowClick = selection.anchor;
  /** Set by a Shift+click or a drag selection so the click that ends it does not open the editor. */
  const noClick = useRef(false);

  // ---- horizontal scrolling: the table's own scrollbar is hidden; a copy of it sticks to the bottom
  // of the window while the table is in view, so wide tables scroll without first
  // scrolling down to the last row.
  // A programmatic scroll fires later. Never echo that stale position back
  // to the element the user is still scrolling, interrupting momentum.
  const mirrored = useRef(new WeakMap<HTMLElement, number>());
  const mirrorScroll = (source: HTMLElement, target: HTMLElement | null) => {
    const expected = mirrored.current.get(source);
    mirrored.current.delete(source);
    if (!target || source.scrollLeft === expected || source.scrollLeft === target.scrollLeft) return;
    target.scrollLeft = source.scrollLeft;
    mirrored.current.set(target, target.scrollLeft);
  };
  const onScroll = () => {
    const body = bodyRef.current;
    if (!body) return;
    if (headRef.current) {
      headRef.current.style.transform = `translateX(${-body.scrollLeft}px)`;
      // Frozen header cells move back by the same amount (body cells are position: sticky).
      headRef.current.style.setProperty("--lit-db-sx", `${body.scrollLeft}px`);
    }
    mirrorScroll(body, barRef.current);
  };
  const onBarScroll = () => {
    if (barRef.current) mirrorScroll(barRef.current, bodyRef.current);
  };
  /** The table's scroll width when it overflows (the sticky bar's content width), else null. */
  const [barWidth, setBarWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    let raf = 0;
    const measure = () => {
      raf = 0;
      const w = body.scrollWidth > body.clientWidth + 1 ? body.scrollWidth : null;
      setBarWidth((old) => (old === w ? old : w));
    };
    measure();
    // Measured in a frame, not in the observer callback, so it never loops.
    const ro = new ResizeObserver(() => {
      if (!raf) raf = requestAnimationFrame(measure);
    });
    ro.observe(body);
    if (body.firstElementChild) ro.observe(body.firstElementChild);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, []);
  useLayoutEffect(() => {
    if (barRef.current && bodyRef.current) barRef.current.scrollLeft = bodyRef.current.scrollLeft;
  }, [barWidth]);

  // ---- virtualization
  const virtual = rows.length > VIRTUALIZE_AFTER && !anyWrap;
  const virtualRows = useMemo(() => virtual ? rows.map(r => r.id).join(",") : undefined, [rows, virtual]);
  const [range, setRange] = useState<[number, number]>([0, 60]);
  const measure = useCallback(() => {
    const tb = tbodyRef.current;
    const sc = scrollParent(tb);
    if (!tb || !sc) return;
    const top = tb.getBoundingClientRect().top - sc.getBoundingClientRect().top;
    const first = Math.max(0, Math.floor(-top / ROW_H) - OVERSCAN);
    const last = Math.max(first, Math.ceil((sc.clientHeight - top) / ROW_H) + OVERSCAN);
    setRange((r) => (r[0] === first && r[1] === last ? r : [first, last]));
  }, []);
  useLayoutEffect(() => {
    if (!virtual) return;
    const sc = scrollParent(tbodyRef.current);
    if (!sc) return;
    let raf = 0;
    const on = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        measure();
      });
    };
    measure();
    sc.addEventListener("scroll", on, { passive: true });
    window.addEventListener("resize", on);
    return () => {
      cancelAnimationFrame(raf);
      sc.removeEventListener("scroll", on);
      window.removeEventListener("resize", on);
    };
  }, [virtual, measure]);
  const start = virtual ? Math.min(range[0], rows.length) : 0;
  const end = virtual ? Math.min(range[1], rows.length) : rows.length;

  // ---- selection geometry
  const rowIndex = useMemo(() => {
    const m = new Map<string, number>();
    rows.forEach((r, i) => m.set(r.id, i));
    return m;
  }, [rows]);
  const colIndex = (id: string) => props.findIndex((p) => p.id === id);
  /** The selected block of cells (one cell when there is no range), or null. */
  const rect: Rect | null = (() => {
    if (!sel) return null;
    const a = rowIndex.get(sel.rowId);
    const c = colIndex(sel.propId);
    if (a === undefined || c < 0) return null;
    const b = ext ? rowIndex.get(ext.rowId) : a;
    const d = ext ? colIndex(ext.propId) : c;
    if (b === undefined || d < 0) return { r0: a, r1: a, c0: c, c1: c };
    return { r0: Math.min(a, b), r1: Math.max(a, b), c0: Math.min(c, d), c1: Math.max(c, d) };
  })();
  const isRange = !!rect && (rect.r1 > rect.r0 || rect.c1 > rect.c0);

  // ---- latest values for stable callbacks (rows are memoized)
  const latest = useRef({ rows, props, sel, ext, rect, rowSel, editing, view, frozen, anyWrap, widths, lefts });
  latest.current = { rows, props, sel, ext, rect, rowSel, editing, view, frozen, anyWrap, widths, lefts };

  const cellEl = (c: Cell) => bodyRef.current?.querySelector<HTMLElement>(`[data-cell="${c.rowId}:${c.propId}"]`) ?? null;

  /** Scroll sideways so a cell is visible and not under the frozen columns. */
  const revealX = useCallback((c: Cell) => {
    const { props, frozen, widths, lefts } = latest.current;
    const body = bodyRef.current;
    const j = props.findIndex((p) => p.id === c.propId);
    if (body && j >= frozen) {
      const cs = getComputedStyle(body);
      const padL = parseFloat(cs.paddingLeft) || 0;
      // A cell can be inside the viewport but obscured by sticky columns.
      const pinned = lefts[frozen];
      const left = padL + lefts[j];
      const right = left + widths[j];
      if (left < body.scrollLeft + padL + pinned) body.scrollLeft = Math.max(0, lefts[j] - pinned);
      // Its start stays clear of the frozen columns when it is wider than the room beside them (phones).
      else if (right > body.scrollLeft + body.clientWidth) {
        const end = right - body.clientWidth + 8;
        body.scrollLeft = frozen ? Math.min(end, lefts[j] - pinned) : end;
      }
    }
  }, []);

  /** Scroll so a cell is visible (works for rows that are not rendered yet). */
  const reveal = useCallback((c: Cell) => {
    const { rows, anyWrap } = latest.current;
    const tb = tbodyRef.current;
    const sc = scrollParent(tb);
    const i = rows.findIndex((r) => r.id === c.rowId);
    if (tb && sc && i >= 0) {
      const scRect = sc.getBoundingClientRect();
      // Wrapped rows have variable heights and are always mounted.
      const bounds = anyWrap ? cellEl(c)?.closest(".lit-db-tr")?.getBoundingClientRect() : undefined;
      const rowTop = (bounds?.top ?? tb.getBoundingClientRect().top + i * ROW_H) - scRect.top;
      const height = Math.min(bounds?.height ?? ROW_H, sc.clientHeight - HEAD_H);
      if (rowTop < HEAD_H) sc.scrollTop += rowTop - HEAD_H;
      else if (rowTop + height > sc.clientHeight) sc.scrollTop += rowTop + height - sc.clientHeight;
    }
    revealX(c);
  }, [revealX]);

  const focusTable = () => outerRef.current?.focus({ preventScroll: true });

  const select = useCallback((c: Cell | null) => {
    setSel(c);
    setExt(null);
    setRowSel(NO_ROWS);
    if (c) {
      reveal(c);
      outerRef.current?.focus({ preventScroll: true });
    }
  }, [reveal]);

  /** Grow or shrink the range to end at `c` (the active cell stays where it is). */
  const extend = useCallback((c: Cell) => {
    const { sel } = latest.current;
    if (!sel) return select(c);
    setExt(sameCell(c, sel) ? null : c);
    setRowSel(NO_ROWS);
    reveal(c);
    outerRef.current?.focus({ preventScroll: true });
  }, [reveal, select]);

  /** Open the editor of a cell (or toggle a checkbox). `text` replaces the value (typing on a selected cell). */
  const edit = useCallback((c: Cell, text?: string) => {
    const { rows } = latest.current;
    const row = rows.find((r) => r.id === c.rowId);
    const p = schema.properties.find((x) => x.id === c.propId);
    if (!row || !p) return;
    setSel(c);
    setExt(null);
    setRowSel(NO_ROWS);
    if (readOnly || row.locked || isReadOnly(p.type)) return;
    if (p.type === "checkbox") {
      updateRow(dbId, row.id, { props: { [p.id]: getValue(row, p) !== true } });
      return;
    }
    reveal(c);
    const el = cellEl(c);
    if (el) setEditing({ ...c, rect: el.getBoundingClientRect(), text });
    else
      // The row was virtualized away; it renders after the reveal scroll.
      requestAnimationFrame(() => {
        const el = cellEl(c);
        if (el) setEditing({ ...c, rect: el.getBoundingClientRect(), text });
      });
  }, [dbId, schema.properties, reveal, readOnly]);

  // Start editing a just-created row's title once it is rendered.
  useLayoutEffect(() => {
    if (!pendingEdit) return;
    if (rows.some((r) => r.id === pendingEdit)) {
      setPendingEdit(null);
      edit({ rowId: pendingEdit, propId: TITLE_PROP_ID });
    }
  });

  // Row selection spans groups. Each table still owns its cell range.
  const anySel = !!sel;
  useEffect(() => {
    if (!anySel) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement;
      if (outerRef.current?.contains(t) || t.closest?.(".lit-popover, .lit-palette")) return;
      setSel(null);
      setExt(null);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [anySel]);

  // Drop cell focus when its row disappears or the database selects whole rows.
  if (sel && (rowSel.size || !rowIndex.has(sel.rowId) || !props.some((p) => p.id === sel.propId))) {
    setSel(null);
    setExt(null);
  }

  const move = (dr: number, dc: number, wrap = false) => {
    if (!sel) return;
    let i = rows.findIndex((r) => r.id === sel.rowId);
    let j = props.findIndex((p) => p.id === sel.propId);
    j += dc;
    if (wrap && j >= props.length) {
      j = 0;
      i++;
    } else if (wrap && j < 0) {
      j = props.length - 1;
      i--;
    }
    i = Math.max(0, Math.min(rows.length - 1, i + dr));
    j = Math.max(0, Math.min(props.length - 1, j));
    if (rows[i] && props[j]) select({ rowId: rows[i].id, propId: props[j].id });
  };

  // ---- operations on the selected cells and rows

  /** Rows the row menu and row shortcuts act on, in view order. */
  const selectedList = useMemo(() => rowSel.size ? selection.rows.filter(r => rowSel.has(r.id)) : [], [selection.rows, rowSel]);

  /** Save cell edits in one request; new select options are added to the schema first. Locked rows are skipped. */
  const commit = (edits: Map<string, RowEdit>, added: NewOptions) => undoGroup(() => {
    for (const r of rows) if (r.locked) edits.delete(r.id);
    if (added.size) {
      updateSchema(dbId, (s) => ({
        ...s,
        properties: s.properties.map((p) => (added.has(p.id) ? { ...p, options: [...(p.options ?? []), ...added.get(p.id)!] } : p)),
      }));
    }
    if (edits.size) updateRows(dbId, [...edits.values()]);
  });

  /** Delete / Backspace on cells: empty every editable cell of the block. */
  const clearCells = (r: Rect) => {
    const edits = new Map<string, RowEdit>();
    for (let i = r.r0; i <= r.r1; i++)
      for (let j = r.c0; j <= r.c1; j++) {
        const p = props[j];
        if (!isReadOnly(p.type)) setCell(edits, rows[i].id, p, emptyValue(p));
      }
    if (edits.size === 1 && r.r0 === r.r1 && r.c0 === r.c1) {
      // One cell: the plain row update (same request as an inline edit).
      const e = [...edits.values()][0];
      if (rows[r.r0]?.locked) return;
      updateRow(dbId, e.id, e.title !== undefined ? { title: e.title } : { props: e.props });
    } else commit(edits, new Map());
  };

  /**
   * Cmd+D fills down (the top row of the block into the rows below it), Cmd+R fills right (the
   * left column into the columns to its right). With one row (or column) selected, the cell above
   * (or to the left) is copied in, like spreadsheets do.
   */
  const fill = (dir: "down" | "right") => {
    if (!rect) return;
    const { r0, r1, c0, c1 } = rect;
    const added: NewOptions = new Map();
    const edits = new Map<string, RowEdit>();
    if (dir === "down") {
      const src = r0 === r1 ? r0 - 1 : r0;
      if (src < 0) return;
      for (let j = c0; j <= c1; j++) {
        const p = props[j];
        if (isReadOnly(p.type)) continue;
        for (let i = src + 1; i <= r1; i++) {
          const v = convertValue(rows[src], p, p, users, added);
          if (v !== undefined) setCell(edits, rows[i].id, p, v);
        }
      }
    } else {
      const src = c0 === c1 ? c0 - 1 : c0;
      if (src < 0) return;
      for (let i = r0; i <= r1; i++)
        for (let j = src + 1; j <= c1; j++) {
          const v = convertValue(rows[i], props[src], props[j], users, added);
          if (v !== undefined) setCell(edits, rows[i].id, props[j], v);
        }
    }
    commit(edits, added);
  };

  /** Text for Cmd+C: the selected rows or block of cells, tab-separated. */
  const copyText = (): string | null => {
    if (rowSel.size) return toTSV(selectedList.map((r) => props.map((p) => cellText(r, p, users))));
    if (!rect) return null;
    const grid: string[][] = [];
    for (let i = rect.r0; i <= rect.r1; i++) {
      const line: string[] = [];
      for (let j = rect.c0; j <= rect.c1; j++) line.push(cellText(rows[i], props[j], users));
      grid.push(line);
    }
    return toTSV(grid);
  };

  /**
   * Cmd+V: tab-separated text goes in from the active cell (top-left of the block); one value fills
   * the whole block. Lines past the last row become new rows; columns past the last are dropped.
   */
  const paste = (text: string) => undoGroup(() => pasteText(text));
  const pasteText = (text: string) => {
    if (!rect) return;
    const grid = fromTSV(text);
    const added: NewOptions = new Map();
    const edits = new Map<string, RowEdit>();
    if (grid.length === 1 && grid[0].length === 1 && isRange) {
      for (let i = rect.r0; i <= rect.r1; i++)
        for (let j = rect.c0; j <= rect.c1; j++) {
          const v = parseText(grid[0][0], props[j], users, added);
          if (v !== undefined) setCell(edits, rows[i].id, props[j], v);
        }
      return commit(edits, added);
    }
    const created: Page[] = [];
    let lastCol = rect.c0;
    grid.forEach((line, n) => {
      const i = rect.r0 + n;
      const fresh: RowEdit = { id: "" };
      line.forEach((t, m) => {
        const p = props[rect.c0 + m];
        if (!p) return;
        lastCol = Math.max(lastCol, rect.c0 + m);
        const v = parseText(t, p, users, added);
        if (v === undefined) return;
        if (i < rows.length) setCell(edits, rows[i].id, p, v);
        else if (p.id === TITLE_PROP_ID) fresh.title = String(v);
        else (fresh.props ??= {})[p.id] = v;
      });
      if (i >= rows.length && allowNew) {
        // Set newly created options in the same batch as existing rows.
        // Undo can then clear them before removing their definitions, even
        // from a pasted row that will subsequently move to the trash.
        const initial = { ...newRowDefaults, ...fresh.props };
        const later: Record<string, PropValue> = {};
        for (const [key, value] of Object.entries(fresh.props ?? {})) {
          if (!added.has(key)) continue;
          later[key] = value;
          delete initial[key];
        }
        const r = addRow(dbId, { title: fresh.title ?? newRowTitle, props: initial });
        if (r) {
          if (Object.keys(later).length) edits.set(r.id, { id: r.id, props: later });
          addLocal(r);
          created.push(r);
        }
      }
    });
    commit(edits, added);
    // Select what was pasted.
    const lastRow = rect.r0 + grid.length - 1;
    const endRow = lastRow < rows.length ? rows[lastRow] : created[created.length - 1] ?? rows[rows.length - 1];
    const end = endRow && props[lastCol] ? { rowId: endRow.id, propId: props[lastCol].id } : null;
    if (end && sel) setExt(sameCell(end, sel) ? null : end);
  };

  const deleteRows = (list: Page[]) => {
    undoGroup(() => list.forEach((r) => deleteRow(dbId, r.id)));
    setRowSel(NO_ROWS);
  };

  /** The row menu for some rows, next to the first one's handle (or the selection). */
  const openRowMenu = (list: Page[]) => {
    if (!list.length) return;
    const handle = outerRef.current?.closest(".lit-db-body")?.querySelector<HTMLElement>(`.lit-db-tr[data-row="${list[0].id}"] .lit-db-handle`);
    const cell = sel ? cellEl(sel) : null;
    const el = handle ?? cell?.getBoundingClientRect() ?? outerRef.current!.getBoundingClientRect();
    setRowMenu({ row: list[0], rows: list, el });
  };

  const toggleRow = (row: Page, shift: boolean) => {
    const { rows, rowSel } = latest.current;
    setSel(null);
    setExt(null);
    const next = new Set(rowSel);
    // Group order can differ from the query order. Include unmounted virtual rows.
    const groups = shift && outerRef.current?.closest(".lit-db-sections");
    const ids = groups ? Array.from(groups.querySelectorAll<HTMLElement>(".lit-db-tbody")).flatMap(body =>
      body.dataset.virtualRows?.split(",") ?? Array.from(body.querySelectorAll<HTMLElement>(".lit-db-tr"), el => el.dataset.row!),
    ) : rows.map(r => r.id);
    const from = lastRowClick.current ? ids.indexOf(lastRowClick.current) : -1;
    const to = ids.indexOf(row.id);
    if (shift && from >= 0 && to >= 0) {
      for (let i = Math.min(from, to); i <= Math.max(from, to); i++) next.add(ids[i]);
    } else if (next.has(row.id)) next.delete(row.id);
    else next.add(row.id);
    lastRowClick.current = row.id;
    setRowSel(next);
    outerRef.current?.focus({ preventScroll: true });
  };

  /** Cmd+C / Cmd+X / Cmd+V go through a hidden textarea: browsers only copy and paste with a text field focused. */
  const viaClipboard = (kind: "copy" | "cut" | "paste") => {
    const ta = clipRef.current;
    if (!ta) return false;
    if (kind === "paste") ta.value = "";
    else {
      const text = copyText();
      if (text === null) return false;
      ta.value = text;
    }
    ta.focus({ preventScroll: true });
    ta.select();
    if (kind === "paste") {
      // The paste event (below) normally comes right away; don't leave focus stuck if it doesn't.
      setTimeout(() => {
        if (document.activeElement === ta) outerRef.current?.focus({ preventScroll: true });
      }, 300);
    } else {
      // The browser copies the textarea's selection right after this keydown.
      setTimeout(() => {
        if (document.activeElement === ta) outerRef.current?.focus({ preventScroll: true });
        if (kind === "cut") {
          const { rect, rowSel } = latest.current;
          if (!rowSel.size && rect) clearCells(rect);
        }
      }, 0);
    }
    return true;
  };

  /** What the keys below and the command menu do to the selected cells or rows. */
  const run = (id: TableCommandId) => {
    if (rowSel.size && selectedList.length && id === "rowMenu") {
      openRowMenu(selectedList);
      return true;
    }
    if (!sel || !rect) return false;
    if (id === "rowMenu") openRowMenu(rows.slice(rect.r0, rect.r1 + 1));
    else if (readOnly) return false;
    else if (id === "clearCells") clearCells(rect);
    else fill(id === "fillDown" ? "down" : "right");
    return true;
  };
  const anySelected = anySel || rowSel.size > 0;
  const runCommand = useRef(run);
  runCommand.current = run;
  useEffect(() => {
    const database = outerRef.current?.closest(".lit-db");
    if (!anySelected || !database) return;
    const on = (e: Event) => {
      if (!e.defaultPrevented && runCommand.current((e as CustomEvent<TableCommandId>).detail)) e.preventDefault();
    };
    database.addEventListener(TABLE_COMMAND, on);
    return () => database.removeEventListener(TABLE_COMMAND, on);
  }, [anySelected]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    // Only keys aimed at the table itself (menus and editors are rendered inside this React tree too).
    if (e.target !== e.currentTarget || editing) return;
    const k = e.key;
    const lower = k.length === 1 ? k.toLowerCase() : k;
    /** Cmd on Mac, Ctrl elsewhere. */
    const cmd = (isMac ? e.metaKey : e.ctrlKey) && !e.altKey;
    const slash = k === "/" || e.code === "Slash";

    // Selected rows.
    if (rowSel.size) {
      const list = selectedList;
      if (cmd && slash) {
        e.preventDefault();
        run("rowMenu");
      } else if (k === "Escape") {
        e.preventDefault();
        setRowSel(NO_ROWS);
      } else if ((k === "Delete" || k === "Backspace") && !cmd) {
        e.preventDefault();
        if (!readOnly) deleteRows(list);
      } else if (cmd && lower === "d" && !e.shiftKey) {
        e.preventDefault();
        if (!readOnly) undoGroup(() => list.forEach((r) => duplicateRow(dbId, r.id)));
      } else if (cmd && (lower === "c" || lower === "x")) {
        viaClipboard("copy");
      }
      return;
    }

    if (!sel || !rect) return;
    const p = props.find((x) => x.id === sel.propId);
    const row = rows.find((r) => r.id === sel.rowId);
    if (!p || !row) return;
    const mod = e.metaKey || e.ctrlKey || e.altKey;
    if (cmd && slash) {
      e.preventDefault();
      run("rowMenu");
    } else if (cmd && (lower === "d" || lower === "r") && !e.shiftKey) {
      e.preventDefault();
      run(lower === "d" ? "fillDown" : "fillRight");
    } else if (cmd && (lower === "c" || lower === "x" || lower === "v") && !e.shiftKey) {
      if (readOnly && lower !== "c") return;
      if (lower === "x" && isReadOnly(p.type) && !isRange) return;
      viaClipboard(lower === "c" ? "copy" : lower === "x" ? "cut" : "paste");
    } else if ((k === "Home" || k === "End") && !e.altKey) {
      e.preventDefault();
      const end = k === "End";
      const rowId = cmd ? rows[end ? rows.length - 1 : 0].id : (e.shiftKey && ext ? ext : sel).rowId;
      (e.shiftKey ? extend : select)({ rowId, propId: props[end ? props.length - 1 : 0].id });
    } else if (k === "ArrowUp" || k === "ArrowDown" || k === "ArrowLeft" || k === "ArrowRight") {
      e.preventDefault();
      if (e.shiftKey) {
        // Shift+arrows grow or shrink the range from its moving corner; with Cmd, to the edge.
        const end = ext ?? sel;
        let i = rowIndex.get(end.rowId) ?? 0;
        let j = colIndex(end.propId);
        if (k === "ArrowUp") i = cmd ? 0 : i - 1;
        if (k === "ArrowDown") i = cmd ? rows.length - 1 : i + 1;
        if (k === "ArrowLeft") j = cmd ? 0 : j - 1;
        if (k === "ArrowRight") j = cmd ? props.length - 1 : j + 1;
        i = Math.max(0, Math.min(rows.length - 1, i));
        j = Math.max(0, Math.min(props.length - 1, j));
        if (rows[i] && props[j]) extend({ rowId: rows[i].id, propId: props[j].id });
        return;
      }
      if (mod && (k === "ArrowUp" || k === "ArrowDown")) {
        const r = k === "ArrowUp" ? rows[0] : rows[rows.length - 1];
        if (r) select({ rowId: r.id, propId: sel.propId });
        return;
      }
      move(k === "ArrowUp" ? -1 : k === "ArrowDown" ? 1 : 0, k === "ArrowLeft" ? -1 : k === "ArrowRight" ? 1 : 0);
    } else if (k === "Tab") {
      e.preventDefault();
      move(0, e.shiftKey ? -1 : 1, true);
    } else if (k === "Enter" || (k === " " && p.type === "checkbox" && !isRange)) {
      e.preventDefault();
      if (k === "Enter" && mod && p.id === TITLE_PROP_ID) return onOpen(row.id);
      edit(sel);
    } else if (k === "Escape") {
      e.preventDefault();
      setSel(null);
      setExt(null);
      outerRef.current?.blur();
    } else if (k === "Delete" || k === "Backspace") {
      e.preventDefault();
      run("clearCells");
    } else if (k.length === 1 && !mod) {
      // Typing on a selected cell starts editing with that character, like a spreadsheet.
      if (readOnly || isReadOnly(p.type) || p.type === "checkbox") return;
      e.preventDefault();
      edit(sel, k);
    }
  };

  const onEditorClose = (how?: CloseHow) => {
    setEditing(null);
    if (how === "tab" || how === "shift-tab") {
      // `sel` is still the edited cell; move from there.
      const c = latest.current.editing;
      if (c) {
        const i = rows.findIndex((r) => r.id === c.rowId);
        let j = props.findIndex((p) => p.id === c.propId) + (how === "tab" ? 1 : -1);
        let ri = i;
        if (j >= props.length) (j = 0), ri++;
        if (j < 0) (j = props.length - 1), ri--;
        ri = Math.max(0, Math.min(rows.length - 1, ri));
        if (rows[ri] && props[j]) return select({ rowId: rows[ri].id, propId: props[j].id });
      }
    }
    focusTable();
  };

  const startResize = (p: PropertyDef) => (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    focusTable();
    const startX = e.clientX;
    const start = widthOf(p);
    let w = start;
    document.body.classList.add("lit-resizing");
    const move = (ev: PointerEvent) => {
      w = Math.min(2000, Math.max(80, Math.round(start + ev.clientX - startX)));
      setLive((l) => ({ ...l, [p.id]: w }));
    };
    const up = (ev: PointerEvent) => {
      document.body.classList.remove("lit-resizing");
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (ev.type === "pointerup" && w !== start) updateView(dbId, view.id, (v) => ({ widths: { ...v.widths, [p.id]: w } }));
      setLive({});
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  // ---- column reorder: drag a header left or right (pointer events, so it works the same everywhere)
  const colMoved = useRef(false);
  const startColDrag = (p: PropertyDef) => (e: React.PointerEvent) => {
    if (e.button !== 0 || fixed || (e.target as HTMLElement).closest(".lit-db-resizer")) return;
    const startX = e.clientX;
    const startY = e.clientY;
    let dragging = false;
    let before: string | null = null;
    colMoved.current = false;
    const targetAt = (x: number) => {
      const ths = [...(headRef.current?.querySelectorAll<HTMLElement>(".lit-db-th[data-prop]") ?? [])];
      for (const th of ths) {
        const r = th.getBoundingClientRect();
        if (x < r.left + r.width / 2) return th.dataset.prop!;
      }
      return null;
    };
    const move = (ev: PointerEvent) => {
      if (!dragging && Math.abs(ev.clientX - startX) < 4 && Math.abs(ev.clientY - startY) < 4) return;
      if (!dragging) {
        focusTable();
        dragging = true;
        colMoved.current = true;
        document.body.classList.add("lit-col-dragging");
      }
      before = targetAt(ev.clientX);
      setColDrag((d) => (d && d.id === p.id && d.before === before ? d : { id: p.id, before }));
    };
    const up = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      document.body.classList.remove("lit-col-dragging");
      setColDrag(null);
      if (!dragging || before === p.id || ev.type === "pointercancel") return;
      const original = orderedProps(schema, view).map((x) => x.id);
      const all = original.filter((id) => id !== p.id);
      let at: number;
      if (before) at = all.indexOf(before);
      else {
        // After the last shown column (hidden ones after it stay after it).
        const last = props.filter((x) => x.id !== p.id).at(-1);
        at = last ? all.indexOf(last.id) + 1 : all.length;
      }
      all.splice(at < 0 ? all.length : at, 0, p.id);
      if (!all.every((id, i) => id === original[i])) updateView(dbId, view.id, { order: all });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  // The row opened in the side peek is marked; the one it was opened from drops its hover
  // buttons (OPEN, the handle) until the pointer leaves it.
  const peekId = usePeekId();
  const [quietRow, setQuietRow] = useState<string | null>(null);
  useEffect(() => {
    if (!peekId) setQuietRow(null);
  }, [peekId]);
  const openRow = (row: Page) => {
    setQuietRow(row.id);
    onOpen(row.id);
  };

  const newRow = (after?: Page) => {
    let position: number | undefined;
    if (after && !view.sorts.length) {
      const i = rows.findIndex((r) => r.id === after.id);
      position = between(after.position, rows[i + 1]?.position);
    }
    const r = addRow(dbId, { title: newRowTitle, props: newRowDefaults, position, templateId: newRowTemplate });
    if (r) addLocal(r);
    if (r) setPendingEdit(r.id);
  };

  // ---- row drag and drop
  const onDrop = (e: React.DragEvent) => {
    let d = dragRef.current;
    // Where it was dropped, even if no dragover was handled for that spot yet.
    const tr = (e.target as Element).closest?.<HTMLElement>(".lit-db-tr");
    if (d && tr?.dataset.row) {
      const r = tr.getBoundingClientRect();
      d = { ...d, over: tr.dataset.row, after: e.clientY > r.top + r.height / 2 };
    }
    if (!d || !d.over || d.over === d.id) return setDrag(null);
    const list = rows.filter((r) => r.id !== d.id);
    const i = list.findIndex((r) => r.id === d.over);
    const idx = d.after ? i + 1 : i;
    const position = between(list[idx - 1]?.position, list[idx]?.position);
    setDrag(null);
    // From another group: its value changes to this group's.
    if (d.foreign) return section?.drop(position);
    if (view.sorts.length) return toast("Remove sorts to reorder rows by dragging");
    updateRow(dbId, d.id, { position });
  };
  useEffect(() => section?.onLeave(() => {
    const d = dragRef.current;
    if (d) setDrag(d.foreign ? null : { ...d, over: null });
  }), [section]);

  // Stable handlers for memoized rows.
  const handlers = useRef<RowHandlers>(null!);
  handlers.current = {
    onCellMouseDown: (row, p, e) => {
      if (e.button !== 0) return;
      noClick.current = false;
      // Keep focus handling to us; the editor focuses itself.
      if (!(e.target as HTMLElement).closest("a, button, .lit-db-checkbox")) e.preventDefault();
      const start = { rowId: row.id, propId: p.id };
      if (e.shiftKey && latest.current.sel) {
        e.preventDefault();
        noClick.current = true;
        extend(start);
        return;
      }
      if ((e.target as HTMLElement).closest("a, button, .lit-db-checkbox")) return;
      // Dragging across cells selects a range.
      let last: Cell | null = null;
      const onMove = (ev: MouseEvent) => {
        const c = cellOf(ev.target as Element);
        if (!c || sameCell(c, last) || !bodyRef.current?.contains(ev.target as Node)) return;
        if (!last && sameCell(c, start)) return;
        if (!last) {
          setSel(start);
          setRowSel(NO_ROWS);
          setEditing(null);
          outerRef.current?.focus({ preventScroll: true });
        }
        last = c;
        noClick.current = true;
        setExt(sameCell(c, start) ? null : c);
      };
      const onUp = () => {
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
      };
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    },
    onCellClick: (row, p, e, onLink) => {
      if (!onLink && (e.target as HTMLElement).closest("a")) return;
      if (e.detail > 1) return;
      if (noClick.current) {
        noClick.current = false;
        return;
      }
      setExt(null);
      setRowSel(NO_ROWS);
      const c = { rowId: row.id, propId: p.id };
      // A click on a title opens the row; the title is renamed there, or from the keyboard
      // (Enter or typing on the selected title cell). Other cells only select when read only.
      if (p.id === TITLE_PROP_ID) return openRow(row);
      if (readOnly || row.locked || isReadOnly(p.type)) return select(c);
      if (p.type === "checkbox") {
        select(c);
        if (!(e.target as HTMLElement).closest(".lit-db-checkbox")) updateRow(dbId, row.id, { props: { [p.id]: getValue(row, p) !== true } });
        return;
      }
      setSel(c);
      // A cell partly under the frozen columns scrolls out first, so its editor doesn't cover them.
      if (latest.current.frozen) revealX(c);
      setEditing({ ...c, rect: e.currentTarget.getBoundingClientRect() });
    },
    onCheck: (row, p, v) => {
      setSel({ rowId: row.id, propId: p.id });
      setRowSel(NO_ROWS);
      if (!readOnly && !row.locked) updateRow(dbId, row.id, { props: { [p.id]: v } });
    },
    onOpen: (row) => openRow(row),
    onLeave: (row) => setQuietRow((q) => (q === row.id ? null : q)),
    onMenu: (row, el) => {
      // The handle selects its row. With multiple rows selected the menu acts on all of them.
      const list = rowSel.has(row.id) ? selectedList : [row];
      if (!rowSel.has(row.id)) {
        setSel(null);
        setExt(null);
        setRowSel(new Set([row.id]));
        lastRowClick.current = row.id;
      }
      setRowMenu({ row, rows: list, el });
    },
    onContext: (row, e) => {
      // Right-click opens the row menu at the pointer (never the browser's). Inside a
      // selection it acts on every selected row; elsewhere it selects the row first.
      const el = menuPoint(e);
      if (!el) return;
      const list = rowSel.has(row.id) ? selectedList : [row];
      if (!rowSel.has(row.id)) {
        setSel(null);
        setExt(null);
        setRowSel(new Set([row.id]));
        lastRowClick.current = row.id;
      }
      setEditing(null);
      setRowMenu({ row, rows: list, el });
    },
    onRowCheck: (row, shift) => toggleRow(row, shift),
    onAddBelow: (row) => !readOnly && newRow(row),
    onDragStart: (row, e) => {
      if (readOnly) return e.preventDefault();
      // Sorted: rows keep their order, but in a grouped table they can still change group.
      if (latest.current.view.sorts.length && !section?.canMove) {
        e.preventDefault();
        toast("Remove sorts to reorder rows by dragging");
        return;
      }
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", row.id);
      const tr = (e.currentTarget as HTMLElement).closest(".lit-db-tr") as HTMLElement | null;
      if (tr) e.dataTransfer.setDragImage(tr, 40, 16);
      setDrag({ id: row.id, over: null, after: false });
      section?.start(row.id);
    },
    onDragEnd: () => {
      setDrag(null);
      section?.end();
    },
    onDragOver: (row, e) => {
      let d = dragRef.current;
      if (!d) {
        const id = section?.incoming();
        if (!id) return;
        d = { id, over: null, after: false, foreign: true };
      }
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      const r = e.currentTarget.getBoundingClientRect();
      const after = e.clientY > r.top + r.height / 2;
      if (d.over !== row.id || d.after !== after) {
        setDrag({ ...d, over: row.id, after });
        section?.hover();
      }
    },
  };
  const stable = useRef<RowHandlers>({
    onCellMouseDown: (...a) => handlers.current.onCellMouseDown(...a),
    onCellClick: (...a) => handlers.current.onCellClick(...a),
    onCheck: (...a) => handlers.current.onCheck(...a),
    onOpen: (...a) => handlers.current.onOpen(...a),
    onLeave: (...a) => handlers.current.onLeave(...a),
    onMenu: (...a) => handlers.current.onMenu(...a),
    onContext: (...a) => handlers.current.onContext(...a),
    onRowCheck: (...a) => handlers.current.onRowCheck(...a),
    onAddBelow: (...a) => handlers.current.onAddBelow(...a),
    onDragStart: (...a) => handlers.current.onDragStart(...a),
    onDragEnd: () => handlers.current.onDragEnd(),
    onDragOver: (...a) => handlers.current.onDragOver(...a),
  }).current;

  const editRow = editing ? rows.find((r) => r.id === editing.rowId) : undefined;
  const editProp = editing ? schema.properties.find((p) => p.id === editing.propId) : undefined;
  const menuProp = headerMenu ? schema.properties.find((p) => p.id === headerMenu.propId) : undefined;
  const widthKey = widths.join(",");
  // The range box is drawn over the rows (rows don't re-render while a range grows).
  const rangeBox =
    rect && isRange
      ? {
          top: rect.r0 * ROW_H,
          height: (rect.r1 - rect.r0 + 1) * ROW_H - 1,
          left: widths.slice(0, rect.c0).reduce((a, w) => a + w, 0),
          width: widths.slice(rect.c0, rect.c1 + 1).reduce((a, w) => a + w, 0),
        }
      : null;

  /** Open a just-created column's menu so it can be named right away. */
  const openNewColumnMenu = (propId: string) => {
    let tries = 0;
    const find = () => {
      const el = headRef.current?.querySelector<HTMLElement>(`.lit-db-th[data-prop="${propId}"]`);
      if (el) setHeaderMenu({ propId, el, focus: true });
      else if (tries++ < 20) setTimeout(find, 25);
    };
    setTimeout(find, 0);
  };

  // Footer results, per shown column.
  const calcKey = props.map((p) => calcOf(view, p.id)).join(",");
  const calcs = useMemo(
    () => props.map((p) => computeCalc(rows, p, calcOf(view, p.id), users)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rows, props, calcKey, users],
  );
  // With wrapped columns, rows differ in height: the range box follows the rendered rows.
  if (rangeBox && anyWrap && rect) {
    const trs = tbodyRef.current?.querySelectorAll<HTMLElement>(".lit-db-tr");
    const a = trs?.[rect.r0];
    const b = trs?.[rect.r1];
    if (a && b) {
      rangeBox.top = a.offsetTop;
      rangeBox.height = b.offsetTop + b.offsetHeight - a.offsetTop - 1;
    }
  }
  /** Shown, editable properties for the selection bar's quick buttons. */
  const quickProps = props.filter((p) => p.id !== TITLE_PROP_ID && !isReadOnly(p.type)).slice(0, 3);


  const checked = rowSel.size ? rows.filter(row => rowSel.has(row.id)).length : 0;
  const header = (
    <div className="lit-db-thead" ref={headRef} style={{ minWidth: total + 40 }}>
      {props.map((p, i) => (
        <div
          key={p.id}
          data-prop={p.id}
          className={`lit-db-th ${headerMenu?.propId === p.id ? "lit-active" : ""} ${fixed ? "lit-readonly" : ""} ${i < frozen ? "lit-frozen" : ""} ${
            i === frozen - 1 ? "lit-frozen-last" : ""
          } ${colDrag?.id === p.id ? "lit-col-dragged" : ""} ${colDrag && colDrag.id !== p.id && colDrag.before === p.id ? "lit-col-drop-before" : ""} ${
            colDrag && colDrag.before === null && i === props.length - 1 && colDrag.id !== p.id ? "lit-col-drop-after" : ""
          }`}
          style={{ width: widths[i] }}
          onPointerDown={startColDrag(p)}
          onContextMenu={(e) => {
            const el = !fixed && menuPoint(e);
            if (el) setHeaderMenu({ propId: p.id, el });
          }}
          onClick={(e) => {
            if (colMoved.current) return void (colMoved.current = false);
            if (!fixed) setHeaderMenu({ propId: p.id, el: e.currentTarget });
          }}
        >
          <span className="lit-db-th-icon">
            <PropIcon type={p.type} title={p.id === TITLE_PROP_ID} size={16} />
          </span>
          <span dir="auto" className="lit-db-th-name">{p.name}</span>
          {!fixed && <span className="lit-db-resizer" onPointerDown={startResize(p)} onClick={(e) => e.stopPropagation()} />}
        </div>
      ))}
      {!fixed && (
        <button className="lit-db-th lit-db-th-add" onClick={(e) => setAddAnchor(e.currentTarget)} title="Add a property">
          <I.Plus size={16} />
        </button>
      )}
    </div>
  );

  return (
    <div
      className={`lit-db-table-outer ${rowSel.size ? "lit-rows-selected" : ""} ${view.verticalLines === false ? "lit-db-novlines" : ""} ${
        anyWrap ? "lit-db-wrapped" : ""
      }`}
      ref={outerRef}
      tabIndex={-1}
      onKeyDown={onKeyDown}
    >
      <div className="lit-db-thead-sticky">
        {header}
        {rows.length > 0 && (
          <button
            type="button"
            role="checkbox"
            aria-label={view.groupBy ? "Select all rows in group" : "Select all rows"}
            aria-checked={checked === rows.length ? true : checked ? "mixed" : false}
            className="lit-db-check-all"
            onClick={() => {
              const next = new Set(rowSel);
              for (const row of rows) {
                if (checked === rows.length) next.delete(row.id);
                else next.add(row.id);
              }
              lastRowClick.current = null;
              setRowSel(next);
              focusTable();
            }}
          >
            <span className={`lit-db-rowcheck ${checked ? "lit-checked" : ""}`} aria-hidden>
              {checked > 0 && <CheckMark mixed={checked !== rows.length} />}
            </span>
          </button>
        )}
        {selectedList.length > 0 && rowIndex.has(selectedList[0].id) && !readOnly && (
          <div className="lit-db-selbar" role="toolbar" aria-label="Selected rows">
            <button
              className="lit-db-selbar-count"
              title="Clear selection"
              onClick={() => {
                setRowSel(NO_ROWS);
                focusTable();
              }}
            >
              {selectedList.length} selected
            </button>
            {quickProps.map((p) => (
              <button
                key={p.id}
                className="lit-db-selbar-btn"
                onClick={(e) => setBulk({ prop: p, rect: e.currentTarget.getBoundingClientRect() })}
              >
                <PropIcon type={p.type} size={14} />
                <span dir="auto">{p.name}</span>
              </button>
            ))}
            <button className="lit-db-selbar-btn lit-db-selbar-icon" title="Delete" aria-label="Delete" onClick={() => deleteRows(selectedList)}>
              <I.Trash size={16} />
            </button>
            <button
              className="lit-db-selbar-btn lit-db-selbar-icon"
              title="More actions"
              aria-label="More actions"
              onClick={(e) => setRowMenu({ row: selectedList[0], rows: selectedList, el: e.currentTarget })}
            >
              <I.Dots size={16} />
            </button>
          </div>
        )}
      </div>
      <div className="lit-db-table-scroll" ref={bodyRef} onScroll={onScroll}>
        <div className="lit-db-table" style={{ minWidth: total + 40 }}>
          <div
            className="lit-db-tbody"
            ref={tbodyRef}
            data-virtual-rows={virtualRows}
            style={virtual ? { height: rows.length * ROW_H } : undefined}
            onDragOver={(e) => dragRef.current && e.preventDefault()}
            onDrop={(e) => {
              // Nothing dragged here yet: the group's section takes the drop.
              if (!dragRef.current) return;
              e.preventDefault();
              onDrop(e);
            }}
          >
            {rangeBox && <div className="lit-db-range" style={rangeBox} />}
            {virtual && start > 0 && <div style={{ height: start * ROW_H }} />}
            {rows.slice(start, end).map((row) => (
              <TableRow
                key={row.id}
                row={row}
                props={props}
                widthKey={widthKey}
                widths={widths}
                selProp={sel?.rowId === row.id && !isRange ? sel.propId : null}
                selected={rowSel.has(row.id)}
                editProp={editing?.rowId === row.id ? editing.propId : null}
                dragState={drag?.id === row.id ? "dragging" : drag?.over === row.id ? (drag.after ? "after" : "before") : null}
                peeked={peekId === row.id}
                quiet={quietRow === row.id}
                readOnly={readOnly}
                allowNew={allowNew}
                frozen={frozen}
                lefts={lefts}
                wrapKey={wrapKey}
                showIcon={showIcon}
                colors={colorOf(row)}
                h={stable}
              />
            ))}
          </div>
          {!readOnly && allowNew && (
            <button className="lit-db-newrow" style={{ width: "100%" }} onClick={() => newRow()}>
              <I.Plus size={16} />
              <span>New page</span>
            </button>
          )}
          <div className="lit-db-tfoot" style={{ width: total }}>
            {props.map((p, i) => {
              const fn = calcOf(view, p.id);
              const value = calcs[i];
              return (
                <div
                  key={p.id}
                  className={`lit-db-calc ${fn === "none" ? "lit-db-calc-none" : ""} ${fixed ? "lit-readonly" : ""} ${i < frozen ? "lit-frozen" : ""} ${
                    i === frozen - 1 ? "lit-frozen-last" : ""
                  } ${calcMenu?.propId === p.id ? "lit-active" : ""}`}
                  data-calc={p.id}
                  style={{ width: widths[i], ...(i < frozen ? { left: lefts[i] } : null) }}
                  onContextMenu={(e) => {
                    const el = !fixed && menuPoint(e);
                    if (el) setCalcMenu({ propId: p.id, el });
                  }}
                  onClick={(e) => !fixed && setCalcMenu({ propId: p.id, el: e.currentTarget })}
                >
                  {fn === "none" ? (
                    !fixed && (
                      <span className="lit-db-calc-hint">
                        Calculate <I.ChevronDown size={12} />
                      </span>
                    )
                  ) : (
                    <>
                      <span className="lit-db-calc-label">{CALC_SHORT[fn]}</span>
                      <span className="lit-db-calc-value">{value}</span>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>
      {!sharedBar && (
        <div className="lit-db-hscroll" ref={barRef} onScroll={onBarScroll} hidden={barWidth === null} aria-hidden>
          <div style={{ width: barWidth ?? 0, height: 1 }} />
        </div>
      )}
      <textarea
        ref={clipRef}
        className="lit-db-clip"
        tabIndex={-1}
        aria-hidden
        readOnly={false}
        onPaste={(e) => {
          const text = e.clipboardData.getData("text/plain");
          e.preventDefault();
          outerRef.current?.focus({ preventScroll: true });
          if (text && !readOnly) paste(text);
        }}
        onKeyDown={(e) => {
          // Keys other than the clipboard shortcut go back to the table.
          if (!(e.metaKey || e.ctrlKey)) outerRef.current?.focus({ preventScroll: true });
        }}
      />

      {editing && editRow && editProp && (
        <CellEditor
          dbId={dbId}
          target={{ row: editRow, prop: editProp, rect: editing.rect, text: editing.text } as EditTarget}
          onClose={onEditorClose}
        />
      )}
      {headerMenu && menuProp && (
        <PropertyMenu
          key={menuProp.id}
          dbId={dbId}
          schema={schema}
          view={view}
          prop={menuProp}
          anchor={headerMenu.el}
          focusName={headerMenu.focus}
          onClose={() => setHeaderMenu(null)}
          onAddFilter={onAddFilter}
          onCreated={(p) => openNewColumnMenu(p.id)}
        />
      )}
      {addAnchor && (
        <AddPropertyMenu
          dbId={dbId}
          schema={schema}
          anchor={addAnchor}
          onClose={() => setAddAnchor(null)}
          onCreated={(p) => openNewColumnMenu(p.id)}
        />
      )}
      {rowMenu && (
        <RowMenu
          dbId={dbId}
          row={rowMenu.row}
          rows={rowMenu.rows}
          anchor={rowMenu.el}
          onClose={() => {
            setRowMenu(null);
            outerRef.current?.focus({ preventScroll: true });
          }}
          onDone={() => setRowSel(NO_ROWS)}
          readOnly={readOnly}
          onRename={() => edit({ rowId: rowMenu.row.id, propId: TITLE_PROP_ID })}
        />
      )}
      {bulk && selectedList.length > 0 && (
        <BulkValueEditor
          dbId={dbId}
          rows={selectedList}
          prop={bulk.prop}
          rect={bulk.rect}
          onClose={() => {
            setBulk(null);
            focusTable();
          }}
        />
      )}
      {calcMenu && props.some((p) => p.id === calcMenu.propId) && (
        <CalcMenu
          dbId={dbId}
          view={view}
          prop={props.find((p) => p.id === calcMenu.propId)!}
          anchor={calcMenu.el}
          onClose={() => setCalcMenu(null)}
        />
      )}
    </div>
  );
}

type RowHandlers = {
  onCellMouseDown: (row: Page, p: PropertyDef, e: React.MouseEvent<HTMLDivElement>) => void;
  /** `onLink`: a tap on a link in the cell that should edit the cell instead (phones). */
  onCellClick: (row: Page, p: PropertyDef, e: React.MouseEvent<HTMLDivElement>, onLink?: boolean) => void;
  onCheck: (row: Page, p: PropertyDef, v: boolean) => void;
  onOpen: (row: Page) => void;
  onLeave: (row: Page) => void;
  onMenu: (row: Page, el: HTMLElement) => void;
  onContext: (row: Page, e: React.MouseEvent) => void;
  onRowCheck: (row: Page, shift: boolean) => void;
  onAddBelow: (row: Page) => void;
  onDragStart: (row: Page, e: React.DragEvent) => void;
  onDragEnd: () => void;
  onDragOver: (row: Page, e: React.DragEvent<HTMLDivElement>) => void;
};

/** One table row. Memoized: re-renders only when its row object, columns or selection change. */
const TableRow = memo(
  function TableRow({
    row,
    props,
    widths,
    selProp,
    selected,
    editProp,
    dragState,
    peeked,
    quiet,
    readOnly,
    allowNew,
    frozen,
    lefts,
    wrapKey,
    showIcon,
    colors,
    h,
  }: {
    row: Page;
    props: PropertyDef[];
    widthKey: string;
    widths: number[];
    selProp: string | null;
    selected: boolean;
    editProp: string | null;
    dragState: "dragging" | "before" | "after" | null;
    /** Open in the side peek. */
    peeked: boolean;
    /** Just opened from here: no hover buttons until the pointer leaves the row. */
    quiet: boolean;
    readOnly: boolean;
    allowNew: boolean;
    /** The first `frozen` columns stick to the left (at `lefts`). */
    frozen: number;
    lefts: number[];
    /** Wrapped column ids ("*": all), comma separated; "" for none. */
    wrapKey: string;
    showIcon: boolean;
    /** Conditional colors of this row. */
    colors: RowColors;
    h: RowHandlers;
  }) {
    const wrapped = (id: string) => wrapKey === "*" || (wrapKey !== "" && wrapKey.split(",").includes(id));
    return (
      <div
        className={`lit-db-tr ${dragState === "dragging" ? "lit-dragging" : dragState === "before" ? "lit-drop-before" : dragState === "after" ? "lit-drop-after" : ""} ${
          selProp ? "lit-has-sel" : ""
        } ${selected ? "lit-row-selected" : ""} ${peeked ? "lit-row-peeked" : ""} ${quiet ? "lit-hover-quiet" : ""} ${rowColorClass(colors)}`}
        data-row={row.id}
        onDragOver={(e) => h.onDragOver(row, e)}
        onContextMenu={(e) => h.onContext(row, e)}
        onPointerLeave={quiet ? () => h.onLeave(row) : undefined}
      >
        <div className="lit-db-row-rail">
          <div className="lit-db-gutter">
            {!readOnly && (
              <>
                {allowNew && (
                  <button className="lit-db-gutter-btn" title="Insert below" tabIndex={-1} onClick={() => h.onAddBelow(row)}>
                    <I.Plus size={16} />
                  </button>
                )}
                <div
                  role="button"
                  className="lit-db-handle"
                  draggable
                  aria-label="Drag to move, click to open menu"
                  data-hint={isMac ? "Click or ⌘/ to open menu" : "Click or Ctrl+/ to open menu"}
                  onDragStart={(e) => h.onDragStart(row, e)}
                  onDragEnd={h.onDragEnd}
                  onClick={(e) => h.onMenu(row, e.currentTarget)}
                >
                  <DI.Handle size={18} />
                </div>
              </>
            )}
            <span
              role="checkbox"
              aria-checked={selected}
              aria-label="Select row"
              className={`lit-db-rowcheck ${selected ? "lit-checked" : ""}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={(e) => h.onRowCheck(row, e.shiftKey)}
            >
              {selected && <CheckMark />}
            </span>
          </div>
        </div>
        {props.map((p, i) => {
          const isTitle = p.id === TITLE_PROP_ID;
          const contact = p.type === "url" || p.type === "email" || p.type === "phone" ? row.props[p.id] : null;
          return (
            <div
              key={p.id}
              data-cell={`${row.id}:${p.id}`}
              className={`lit-db-td ${isTitle ? "lit-db-td-title" : ""} lit-db-td-${p.type} ${editProp === p.id ? "lit-editing" : selProp === p.id ? "lit-selected" : ""} ${
                i < frozen ? "lit-frozen" : ""
              } ${i === frozen - 1 ? "lit-frozen-last" : ""} ${wrapped(p.id) ? "lit-wrap" : ""} ${cellColorClass(colors, p.id)}`}
              style={i < frozen ? { width: widths[i], left: lefts[i] } : { width: widths[i] }}
              onMouseDown={(e) => h.onCellMouseDown(row, p, e)}
              onClick={(e) => h.onCellClick(row, p, e)}
              onClickCapture={(e) => {
                // Phones: a first tap on a link or linked page edits the cell (no hover to aim
                // past it). On the selected cell, the link opens.
                if (readOnly || row.locked || selProp === p.id || !(e.target as Element).closest("a") || !isPhone()) return;
                e.preventDefault();
                e.stopPropagation();
                h.onCellClick(row, p, e, true);
              }}
            >
              {isTitle ? (
                <>
                  {row.icon && showIcon && (
                    <span className="lit-db-title-icon">
                      <PageIcon icon={row.icon} size={18} />
                    </span>
                  )}
                  <span dir="auto" className="lit-db-title-text">{row.title || <span className="lit-db-untitled">Untitled</span>}</span>
                </>
              ) : (
                <CellValue row={row} prop={p} wrap={wrapped(p.id)} onCheck={readOnly || row.locked ? undefined : (v) => h.onCheck(row, p, v)} />
              )}
              {typeof contact === "string" && contact && (
                <button
                  className="lit-db-copy-cell"
                  title={`Copy ${p.name}`}
                  onMouseDown={(e) => e.stopPropagation()}
                  onKeyDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    void copyToClipboard(contact).then(() => toast("Copied"), () => toast("Couldn't copy value"));
                  }}
                >
                  <I.Copy size={14} />
                </button>
              )}
            </div>
          );
        })}
        <div className="lit-db-td lit-db-td-fill" />
      </div>
    );
  },
  (a, b) =>
    a.row === b.row &&
    a.props === b.props &&
    a.widthKey === b.widthKey &&
    a.selProp === b.selProp &&
    a.selected === b.selected &&
    a.editProp === b.editProp &&
    a.dragState === b.dragState &&
    a.peeked === b.peeked &&
    a.quiet === b.quiet &&
    a.readOnly === b.readOnly &&
    a.allowNew === b.allowNew &&
    a.frozen === b.frozen &&
    (a.frozen === 0 || a.widthKey === b.widthKey) &&
    a.wrapKey === b.wrapKey &&
    a.showIcon === b.showIcon &&
    a.colors === b.colors &&
    a.h === b.h,
);
