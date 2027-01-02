// List and gallery layouts.
import { useContext, useEffect, useRef, useState } from "react";
import { RowLayout, RowSection } from "./RowGroups";
import { I, PageIcon } from "../../components/Icons";
import { toast } from "../../components/Toast";
import { TITLE_PROP_ID, type Page, type PropValue } from "../../../../shared/types";
import { between } from "./model";
import { addRow, updateRow } from "./data";
import { CellDataProvider, CellValue } from "./cells";
import { CardProps, InlineTitleInput, LoadMoreBy, PAGE_SIZE, RowMenu, menuPoint, shownProps, type ViewProps, cardSelection, useLocalRows } from "./common";
import { CardPreview } from "./BoardView";
import { DI } from "./icons";
import { cellColorClass, rowColorClass, useRowColors } from "./colors";


/** `foreign`: an item dragged in from another group of a grouped list. */
type Drop = { id: string; over: string | null; after: boolean; foreign?: boolean };

/**
 * Drag items to reorder them (writes positions). Blocked while the view is sorted, like the table.
 * `horizontal`: the gallery's cards, where the drop side is left or right.
 */
function useReorder(dbId: string, rows: Page[], sorted: boolean, horizontal = false) {
  const [drag, setDragState] = useState<Drop | null>(null);
  // Handlers read the ref: WebKit and Firefox can send dragover and drop before a re-render.
  const ref = useRef<Drop | null>(null);
  const set = (d: Drop | null) => {
    ref.current = d;
    setDragState(d);
  };
  const section = useContext(RowSection);
  useEffect(() => section?.onLeave(() => {
    const d = ref.current;
    if (d) set(d.foreign ? null : { ...d, over: null });
  }), [section]);
  const sideOf = (e: React.DragEvent, el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    return horizontal ? e.clientX > r.left + r.width / 2 : e.clientY > r.top + r.height / 2;
  };
  return {
    drag,
    start: (row: Page, e: React.DragEvent, image?: HTMLElement | null) => {
      // Sorted: items keep their order, but in a grouped list they can still change group.
      if (sorted && !section?.canMove) {
        e.preventDefault();
        toast("Remove sorts to reorder by dragging");
        return;
      }
      e.stopPropagation();
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", row.id);
      if (image) e.dataTransfer.setDragImage(image, 40, 16);
      set({ id: row.id, over: null, after: false });
      section?.start(row.id);
    },
    end: () => {
      set(null);
      section?.end();
    },
    over: (row: Page, e: React.DragEvent<HTMLElement>) => {
      let d = ref.current;
      if (!d) {
        const id = section?.incoming();
        if (!id) return;
        d = { id, over: null, after: false, foreign: true };
      }
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      const after = sideOf(e, e.currentTarget);
      if (d.over !== row.id || d.after !== after) {
        set({ ...d, over: row.id, after });
        section?.hover();
      }
    },
    drop: (row: Page, e: React.DragEvent<HTMLElement>) => {
      const d = ref.current;
      if (!d) return;
      e.preventDefault();
      const after = sideOf(e, e.currentTarget);
      set(null);
      if (row.id === d.id) return;
      const list = rows.filter((r) => r.id !== d.id);
      const i = list.findIndex((r) => r.id === row.id);
      const idx = after ? i + 1 : i;
      const position = between(list[idx - 1]?.position, list[idx]?.position);
      // From another group: its value changes to this group's.
      if (d.foreign) return section?.drop(position);
      if (sorted) return toast("Remove sorts to reorder by dragging");
      updateRow(dbId, d.id, { position });
    },
    cls: (row: Page) => (drag?.id === row.id ? "lit-dragging" : drag?.over === row.id && drag.id !== row.id ? (drag.after ? "lit-drop-after" : "lit-drop-before") : ""),
  };
}

export function ListView(props: ViewProps) {
  return (
    <CellDataProvider schema={props.schema} view={props.view}>
      <RowLayout layout={List} {...props} />
    </CellDataProvider>
  );
}

function List({ dbId, schema, view, selection, rows: queryRows, newRowDefaults, newRowTemplate, newRowTitle, allowNew = true, onOpen, readOnly }: ViewProps) {
  const sorted = view.sorts.length > 0;
  const [rows, addLocal] = useLocalRows(queryRows, sorted);
  const colorOf = useRowColors(view, schema);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ row: Page; el: HTMLElement | DOMRect; rows?: Page[] } | null>(null);
  const cards = cardSelection(selection);
  const pageSize: number = view.loadLimit ?? PAGE_SIZE;
  // Items loaded past the load limit ("Load more").
  const [extra, setExtra] = useState(0);
  const limit = pageSize + extra;
  const reorder = useReorder(dbId, rows, sorted);
  const visible = rows.length > limit ? rows.filter((r, i) => i < limit || r.id === editingId) : rows;
  const newRow = () => {
    const r = addRow(dbId, { title: newRowTitle, props: newRowDefaults, templateId: newRowTemplate });
    if (r) addLocal(r);
    if (r) setEditingId(r.id);
  };
  return (
    <div className="lit-db-list" data-more-rows={rows.length > limit ? rows.slice(limit).map(r => r.id).join(",") : undefined}>
      {visible.map((r) => (
        <div
          key={r.id}
          data-row={r.id}
          className={`lit-db-listrow ${reorder.cls(r)} ${rowColorClass(colorOf(r))} ${cards.selected.has(r.id) ? "lit-card-selected" : ""}`}
          onClick={(e) => !cards.click(e, r) && editingId !== r.id && onOpen(r.id)}
          onContextMenu={(e) => {
            const el = menuPoint(e);
            if (el) setMenu({ row: r, rows: cards.menuRows(r), el });
          }}
          onDragOver={(e) => reorder.over(r, e)}
          onDrop={(e) => reorder.drop(r, e)}
        >
          {!readOnly && (
            <span
              role="button"
              className="lit-db-list-handle"
              title="Drag to move, click to open menu"
              draggable={!r.locked && editingId !== r.id}
              onDragStart={(e) => reorder.start(r, e, e.currentTarget.closest<HTMLElement>(".lit-db-listrow"))}
              onDragEnd={reorder.end}
              onClick={(e) => {
                e.stopPropagation();
                setMenu({ row: r, rows: cards.menuRows(r), el: e.currentTarget });
              }}
            >
              <DI.Handle size={14} />
            </span>
          )}
          {view.showIcon !== false && (
            <span className="lit-db-listrow-icon">
              <PageIcon icon={r.icon} size={16} />
            </span>
          )}
          <span dir="auto" className="lit-db-listrow-title">
            {editingId === r.id ? <InlineTitleInput dbId={dbId} row={r} onDone={() => setEditingId(null)} /> : r.title || "Untitled"}
          </span>
          <span className="lit-db-listrow-props">
            {shownProps(schema, view, r).map((p) => (
              <span key={p.id} className={`lit-db-listrow-prop ${cellColorClass(colorOf(r), p.id)}`} title={p.name}>
                <CellValue row={r} prop={p} onCheck={readOnly || r.locked ? undefined : (v) => updateRow(dbId, r.id, { props: { [p.id]: v } })} />
              </span>
            ))}
          </span>
        </div>
      ))}
      <LoadMoreBy hidden={rows.length - visible.length} by={pageSize} onClick={() => setExtra((x) => x + pageSize)} />
      {!readOnly && allowNew && (
        <button className="lit-db-list-new" onClick={newRow}>
          <I.Plus size={14} />
          <span>New page</span>
        </button>
      )}
      {menu && (
        <RowMenu
          dbId={dbId}
          row={menu.row}
          rows={menu.rows}
          anchor={menu.el}
          onDone={cards.clear}
          onClose={() => setMenu(null)}
          readOnly={readOnly}
          onRename={() => setEditingId(menu.row.id)}
        />
      )}
    </div>
  );
}

export function GalleryView(props: ViewProps) {
  return (
    <CellDataProvider schema={props.schema} view={props.view}>
      <Gallery {...props} />
    </CellDataProvider>
  );
}

function Gallery({ dbId, schema, view, selection, rows: queryRows, newRowDefaults, newRowTemplate, onOpen, readOnly }: ViewProps) {
  const sorted = view.sorts.length > 0;
  const [rows, addLocal] = useLocalRows(queryRows, sorted);
  const colorOf = useRowColors(view, schema);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ row: Page; el: HTMLElement | DOMRect; rows?: Page[] } | null>(null);
  const cards = cardSelection(selection);
  const pageSize: number = view.loadLimit ?? PAGE_SIZE;
  // Items loaded past the load limit ("Load more").
  const [extra, setExtra] = useState(0);
  const limit = pageSize + extra;
  const reorder = useReorder(dbId, rows, sorted, true);
  const visible = rows.length > limit ? rows.filter((r, i) => i < limit || r.id === editingId) : rows;
  // Gallery previews default to the cover, falling back to the page icon.
  const preview = view.cardPreview ?? "cover";
  const showIcon = view.showIcon !== false;
  const newRow = () => {
    const r = addRow(dbId, { props: newRowDefaults as Record<string, PropValue>, templateId: newRowTemplate });
    if (r) addLocal(r);
    if (r) setEditingId(r.id);
  };
  return (
    <div data-more-rows={rows.length > limit ? rows.slice(limit).map(r => r.id).join(",") : undefined} className={`lit-db-gallery lit-size-${view.cardSize ?? "medium"} ${view.wrapAll === false ? "lit-nowrap" : ""}`}>
      {visible.map((r) => (
        <div
          key={r.id}
          data-row={r.id}
          className={`lit-db-gcard ${reorder.cls(r)} ${rowColorClass(colorOf(r))} ${cards.selected.has(r.id) ? "lit-card-selected" : ""}`}
          draggable={!readOnly && !r.locked && editingId !== r.id}
          onDragStart={(e) => reorder.start(r, e)}
          onDragEnd={reorder.end}
          onDragOver={(e) => reorder.over(r, e)}
          onDrop={(e) => reorder.drop(r, e)}
          onClick={(e) => !cards.click(e, r) && editingId !== r.id && onOpen(r.id)}
          onContextMenu={(e) => {
            const el = menuPoint(e);
            if (el) setMenu({ row: r, rows: cards.menuRows(r), el });
          }}
        >
          {preview !== "none" && (
            <CardPreview
              row={r}
              view={view}
              className="lit-db-gcard-preview"
              fallback={
                <span className="lit-db-gcard-bigicon">
                  <PageIcon icon={showIcon ? r.icon : null} size={40} />
                </span>
              }
            />
          )}
          <div className="lit-db-gcard-body">
            <div className="lit-db-card-title" hidden={view.hidden.includes(TITLE_PROP_ID) && editingId !== r.id}>
              {r.icon && showIcon && (r.cover || preview === "none") && (
                <span className="lit-db-card-icon">
                  <PageIcon icon={r.icon} size={14} />
                </span>
              )}
              {editingId === r.id ? <InlineTitleInput dbId={dbId} row={r} onDone={() => setEditingId(null)} /> : <span dir="auto">{r.title || "Untitled"}</span>}
            </div>
            <CardProps dbId={dbId} schema={schema} view={view} row={r} readOnly={readOnly} />
          </div>
          <button
            className="lit-db-mini-btn lit-db-card-more"
            onClick={(e) => {
              e.stopPropagation();
              setMenu({ row: r, rows: cards.menuRows(r), el: e.currentTarget });
            }}
          >
            <I.Dots size={14} />
          </button>
        </div>
      ))}
      <LoadMoreBy className="lit-db-loadmore-wide" hidden={rows.length - visible.length} by={pageSize} onClick={() => setExtra((x) => x + pageSize)} />
      {!readOnly && (
        <button className="lit-db-gcard lit-db-gcard-new" onClick={newRow}>
          <I.Plus size={16} />
          <span>New page</span>
        </button>
      )}
      {menu && (
        <RowMenu
          dbId={dbId}
          row={menu.row}
          rows={menu.rows}
          anchor={menu.el}
          onDone={cards.clear}
          onClose={() => setMenu(null)}
          readOnly={readOnly}
          onRename={() => setEditingId(menu.row.id)}
        />
      )}
    </div>
  );
}
