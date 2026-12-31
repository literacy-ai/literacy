// Pieces shared by the board, list, gallery and calendar views.
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { MenuDivider, MenuItem, Popover } from "../../components/Popover";
import { I } from "../../components/Icons";
import { useBootstrap, useUsers } from "../../lib/api";
import { toggleFavorite } from "../../lib/pageActions";
import { EmojiPicker } from "../../components/EmojiPicker";
import { toast } from "../../components/Toast";
import { atLeast, usePageAccess } from "../sharing/access";
import { openPagePeek } from "./Peek";
import { openPageTab } from "../../lib/pageTabs";
import { backgroundClick, navigate, openPage } from "../../lib/router";
import { hintOf as hint, isComposing, matches } from "../../lib/shortcuts";
import { TABLE_COMMAND, type TableCommandId } from "../../lib/commands";
import { copyPageLink } from "../../components/PageMenu";
import { isPhone } from "../../lib/phone";
import { TITLE_PROP_ID, type DatabaseSchema, type DatabaseView, type Page, type PropValue, type PropertyDef } from "../../../../shared/types";
import { getValue, isEmptyValue, isReadOnly, visibleProps } from "./model";
import { deleteRow, duplicateRow, undoGroup, updateRow, updateRows, useDatabase } from "./data";
import { CellEditor, CellValue } from "./cells";
import { DI, PropIcon } from "./icons";
import "./cardSelection.css";

// Nested cards, groups and views share one context event. Only the innermost
// handler should open a menu. Popovers rendered in portals are outside the view.
export function menuPoint(e: React.MouseEvent) {
  const target = e.target as HTMLElement;
  if (e.defaultPrevented || e.shiftKey || !e.currentTarget.contains(target) ||
      target.isContentEditable || target.closest("input, textarea, select, a[href]")) return null;
  e.preventDefault();
  return new DOMRect(e.clientX, e.clientY, 0, 0);
}

export type ViewProps = {
  selection: {
    root: React.RefObject<HTMLElement | null>;
    anchor: React.MutableRefObject<string | null>;
    rows: Page[];
    rowSel: Set<string>;
    setRowSel: React.Dispatch<React.SetStateAction<Set<string>>>;
  };
  dbId: string;
  schema: DatabaseSchema;
  view: DatabaseView;
  rows: Page[];
  /** Values that new rows should get so they match the view's filters. */
  newRowDefaults: Record<string, PropValue>;
  /** The view's default template: every way to add a row here starts from it. */
  newRowTemplate?: string;
  /** A grouped section can supply a title, or omit New for an unassignable group. */
  newRowTitle?: string;
  allowNew?: boolean;
  onAddFilter: (propId: string) => void;
  /** Open a row in the view’s preferred destination. */
  onOpen: (rowId: string) => void;
  /** Can view or Can comment: rows, properties and views can't be changed. */
  readOnly?: boolean;
  /** A locked database (or read only): properties and views stay as they are; rows may still change. */
  schemaLocked?: boolean;
};

/**
 * Rows just added on this client, shown before the database query re-renders with them.
 * Query updates reach React a tick later; without this, keys typed right after "New page"
 * would land on the button instead of the new row's title.
 */
export function useLocalRows(rows: Page[], sorted: boolean) {
  const [local, setLocal] = useState<Page[]>([]);
  const pending = local.filter((l) => !rows.some((r) => r.id === l.id));
  useEffect(() => {
    if (local.length && pending.length !== local.length) setLocal(pending);
  });
  const all = useMemo(() => {
    if (!pending.length) return rows;
    if (sorted) return [...rows, ...pending];
    const out = [...rows];
    for (const p of pending) {
      const i = out.findIndex((r) => r.position > p.position);
      out.splice(i < 0 ? out.length : i, 0, p);
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, pending.map((p) => p.id).join(","), sorted]);
  return [all, (r: Page) => setLocal((l) => [...l, r])] as const;
}

/** How many cards/items a board column, list or gallery shows before "Load more". */
export const PAGE_SIZE = 50;

export function LoadMore({ hidden, onClick, className = "" }: { hidden: number; onClick: () => void; className?: string }) {
  if (hidden <= 0) return null;
  return (
    <button className={`lit-db-loadmore ${className}`} onClick={onClick}>
      <DI.ArrowDown size={14} />
      <span>Load {Math.min(hidden, PAGE_SIZE)} more</span>
      <span className="lit-db-loadmore-count">{hidden} hidden</span>
    </button>
  );
}

/** Textarea used to type the title of a just-created card or list item. */
export function InlineTitleInput({ dbId, row, onDone, className = "" }: { dbId: string; row: Page; onDone: () => void; className?: string }) {
  const [text, setText] = useState(row.title);
  const ref = useRef<HTMLTextAreaElement>(null);
  const done = useRef(false);
  const commit = () => {
    if (done.current) return;
    done.current = true;
    if (text !== row.title) updateRow(dbId, row.id, { title: text });
    onDone();
  };
  useLayoutEffect(() => {
    ref.current?.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);
  return (
    <textarea
      ref={ref}
      dir="auto"
      className={`lit-db-inline-title ${className}`}
      rows={1}
      value={text}
      placeholder="Type a name..."
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => setText(e.target.value.replace(/\n/g, ""))}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === "Escape") {
          e.preventDefault();
          commit();
        }
      }}
    />
  );
}

/** Non-empty visible properties of a row (title excluded), for cards and list items. */
export function shownProps(schema: DatabaseSchema, view: DatabaseView, row: Page, exclude: string[] = []): PropertyDef[] {
  return visibleProps(schema, view).filter(
    (p) => p.id !== TITLE_PROP_ID && !exclude.includes(p.id) && (p.type === "checkbox" ? getValue(row, p) === true : !isEmptyValue(getValue(row, p), p)),
  );
}

export function CardProps({
  dbId,
  schema,
  view,
  row,
  exclude,
  readOnly,
}: {
  dbId: string;
  schema: DatabaseSchema;
  view: DatabaseView;
  row: Page;
  exclude?: string[];
  readOnly?: boolean;
}) {
  const props = shownProps(schema, view, row, exclude);
  if (!props.length) return null;
  return (
    <div className="lit-db-card-props">
      {props.map((p) => (
        <div key={p.id} className="lit-db-card-prop" title={p.name}>
          {p.type === "checkbox" ? (
            <span className="lit-db-card-check">
              <CellValue row={row} prop={p} onCheck={readOnly || row.locked ? undefined : (v) => updateRow(dbId, row.id, { props: { [p.id]: v } })} />
              <span>{p.name}</span>
            </span>
          ) : (
            <CellValue row={row} prop={p} wrap />
          )}
        </div>
      ))}
    </div>
  );
}

/** "Today at 3:04 PM", "Yesterday at ...", else "Dec 3, 2026, 3:04 PM" (the row menu's footer). */
function editedAt(ms: number) {
  const d = new Date(ms);
  const time = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  const today = new Date();
  const days = Math.round((new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime() - new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()) / 86400000);
  if (days === 0) return `Today at ${time}`;
  if (days === 1) return `Yesterday at ${time}`;
  return `${d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}, ${time}`;
}

/** Set one property on several rows at once (bulk edit), as one undo step. */
export function setOnRows(dbId: string, rows: Page[], prop: PropertyDef, v: PropValue) {
  const list = rows.filter((r) => !r.locked);
  return updateRows(
    dbId,
    list.map((r) => (prop.id === TITLE_PROP_ID ? { id: r.id, title: String(v ?? "") } : { id: r.id, props: { [prop.id]: v } })),
  );
}

/**
 * Edit one property of one or more rows: the property's own picker, anchored at `rect`.
 * Checkboxes toggle right away (all checked becomes all unchecked, else all checked).
 */
export function BulkValueEditor({ dbId, rows, prop, rect, onClose }: { dbId: string; rows: Page[]; prop: PropertyDef; rect: DOMRect; onClose: () => void }) {
  const done = useRef(false);
  useEffect(() => {
    if (prop.type !== "checkbox" || done.current) return;
    done.current = true;
    const all = rows.every((r) => getValue(r, prop) === true);
    setOnRows(dbId, rows, prop, !all);
    onClose();
  });
  if (prop.type === "checkbox" || !rows.length) return null;
  return <CellEditor dbId={dbId} target={{ row: rows[0], prop, rect }} onClose={() => onClose()} onSet={(v) => setOnRows(dbId, rows, prop, v)} />;
}

type RowAction = {
  key: string;
  label: string;
  icon: React.ReactNode;
  shortcut?: string;
  danger?: boolean;
  sub?: boolean;
  run: (el: HTMLElement, focus?: boolean) => void;
};

/** Right-click, the row handle and Mod+/ all act on the same row selection. */
export function RowMenu({
  dbId,
  row,
  rows,
  anchor,
  onClose,
  onDone,
  readOnly,
  onRename,
}: {
  dbId: string;
  row: Page;
  /** Several selected rows: the menu acts on all of them. */
  rows?: Page[];
  anchor: HTMLElement | DOMRect | { x: number; y: number };
  onClose: () => void;
  /** After an action that changes the rows (duplicate, delete). */
  onDone?: () => void;
  /** Viewers and commenters cannot change a row. */
  readOnly?: boolean;
  /** "Rename": edit the title where the row is shown (table cell, card). */
  onRename?: () => void;
}) {
  const list = rows?.length ? rows : [row];
  const many = list.length > 1;
  const { data } = useDatabase(dbId);
  const schema = data?.schema;
  const users = useUsers();
  const canComment = atLeast(usePageAccess(), "comment");
  const favorite = !!useBootstrap().data?.favorites.some(f => f.id === row.id);
  const [q, setQ] = useState("");
  const [sub, setSub] = useState<{ kind: "edit" | "open"; el: HTMLElement; focus?: boolean } | null>(null);
  const [icon, setIcon] = useState(false);
  const [editing, setEditing] = useState<{ prop: PropertyDef; rect: DOMRect } | null>(null);
  const [active, setActive] = useState(0);
  const menuId = useId();
  const menu = useRef<HTMLDivElement>(null);
  const [searching, setSearching] = useState(false);
  const searchVisible = !many || searching;
  useLayoutEffect(() => {
    if (!searchVisible) menu.current?.focus({ preventScroll: true });
  }, [searchVisible]);
  const editable = !readOnly && !list.every((r) => r.locked);
  const editProps = (schema?.properties ?? []).filter((p) => !isReadOnly(p.type) && p.id !== TITLE_PROP_ID);
  const finish = () => {
    onDone?.();
    onClose();
  };
  const closeThen = (action: () => void) => () => {
    onClose();
    action();
  };

  const edit: RowAction[] = [];
  if (!many) {
    edit.push({
      key: "favorite", label: favorite ? "Remove from Favorites" : "Add to Favorites", icon: <I.Star filled={favorite} />,
      run: closeThen(() => void toggleFavorite(row.id, favorite).catch(e => toast(e.message))),
    });
    if (editable) {
      edit.push({ key: "icon", label: "Edit icon", icon: <I.Smile />, run: () => setIcon(true) });
      if (onRename) edit.push({ key: "rename", label: "Rename", icon: <I.Edit />, run: closeThen(onRename) });
    }
  }
  if (editable && editProps.length)
    edit.push({ key: "edit", label: "Edit property", icon: <DI.Text />, sub: true, run: (el, focus) => setSub({ kind: "edit", el, focus }) });

  const open: RowAction[] = [];
  const actions: RowAction[] = [];
  if (!many) {
    open.push({ key: "open", label: "Open in", icon: <DI.Open />, sub: true, run: (el, focus) => setSub({ kind: "open", el, focus }) });
    if (canComment) open.push({
      key: "comment", label: "Comment", icon: <I.Comment />, shortcut: "Mod+Shift+C",
      run: closeThen(() => navigate(`/p/${row.id}?comment=1`)),
    });
    actions.push({ key: "link", label: "Copy link", icon: <I.Link />, run: closeThen(() => copyPageLink(row.id, row.title)) });
  }
  if (!readOnly) {
    actions.push({
      key: "dup", label: "Duplicate", icon: <DI.Duplicate />, shortcut: "Mod+D",
      run: () => {
        undoGroup(() => list.forEach((r) => duplicateRow(dbId, r.id)));
        finish();
      },
    }, {
      key: "delete", label: "Move to Trash", icon: <I.Trash />, shortcut: "Delete", danger: true,
      run: () => {
        undoGroup(() => list.forEach((r) => deleteRow(dbId, r.id)));
        finish();
      },
    });
  }

  const needle = q.trim().toLowerCase();
  const shown = [edit, open, actions].map(g => g.filter(a =>
    a.label.toLowerCase().includes(needle) || (a.key === "delete" && "delete".includes(needle))
  )).filter(g => g.length);
  const flat = shown.flat();
  const current = flat[Math.min(active, flat.length - 1)];
  const button = (item: RowAction) => menu.current?.querySelector<HTMLButtonElement>(`[data-action="${item.key}"]`);
  const onKey = (e: React.KeyboardEvent) => {
    if (e.defaultPrevented || isComposing(e.nativeEvent) || !menu.current?.contains(e.target as Node)) return;
    const input = e.target instanceof HTMLInputElement;
    const action = flat.find(a => a.shortcut && matches(e.nativeEvent, a.shortcut));
    // Delete inside a non-empty search field edits the query.
    if (action && !(input && q && e.key === "Delete")) {
      e.preventDefault();
      if (!e.repeat) action.run(button(action)!);
      return;
    }
    if (!input && !e.metaKey && !e.ctrlKey && !e.altKey && e.key.length === 1 && e.key.trim()) {
      e.preventDefault();
      setSub(null);
      setActive(0);
      setQ(e.key);
      setSearching(true);
      menu.current?.querySelector("input")?.focus();
      return;
    }
    if (!input || e.shiftKey || e.metaKey || e.altKey || e.ctrlKey) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setSub(null);
      if (!flat.length) return;
      const next = (flat.indexOf(current) + (e.key === "ArrowDown" ? 1 : -1) + flat.length) % flat.length;
      setActive(next);
      button(flat[next])?.scrollIntoView({ block: "nearest" });
    } else if (current && (e.key === "Enter" || (e.key === "ArrowRight" && current.sub && !q))) {
      e.preventDefault();
      const el = button(current);
      if (el) current.run(el, true);
    }
  };

  if (editing && editable) return (
    <BulkValueEditor dbId={dbId} rows={list} prop={editing.prop} rect={editing.rect} onClose={finish} />
  );
  if (icon && editable && !many) {
    const choose = (value: string | null) => {
      void updateRow(dbId, row.id, { icon: value });
      onClose();
    };
    return (
      <Popover anchor={anchor} onClose={onClose} width={400}>
        <EmojiPicker onPick={choose} onRemove={row.icon ? () => choose(null) : undefined} />
      </Popover>
    );
  }
  return (
    <Popover anchor={anchor} onClose={onClose} width={265} className="lit-db-rowmenu">
      <div ref={menu} tabIndex={many ? -1 : undefined} onKeyDown={onKey}>
        {many && <div className="lit-menu-label-row">{list.length} pages selected</div>}
        {searchVisible && (
          <div className="lit-db-menu-input">
            <input
              className="lit-input"
              // Phones: the keyboard would cover the actions.
              autoFocus={!isPhone()}
              placeholder="Search actions…"
              aria-label="Search actions"
              aria-activedescendant={current ? menuId + current.key : undefined}
              value={q}
              onChange={(e) => { setQ(e.target.value); setActive(0); setSub(null); }}
            />
          </div>
        )}
        {shown.map((group, index) => (
          <div key={index}>
            {index > 0 && <MenuDivider />}
            {group.map(a => (
              <button
                key={a.key}
                id={menuId + a.key}
                data-action={a.key}
                aria-haspopup={a.sub ? "menu" : undefined}
                aria-expanded={a.sub ? sub?.kind === a.key : undefined}
                className={`lit-menu-item ${a.danger ? "lit-danger" : ""} ${searchVisible && current === a ? "lit-active" : ""}`}
                onMouseEnter={e => {
                  setActive(flat.indexOf(a));
                  if (a.sub) a.run(e.currentTarget);
                  else setSub(null);
                }}
                onClick={e => a.run(e.currentTarget, true)}
              >
                <span className="lit-menu-icon">{a.icon}</span>
                <span className="lit-menu-label">{a.label}</span>
                {a.shortcut && <span className="lit-menu-hint">{hint(a.shortcut)}</span>}
                {a.sub && <span className="lit-menu-hint lit-db-sub-arrow">›</span>}
              </button>
            ))}
          </div>
        ))}
        {!flat.length && <div className="lit-db-pickempty">No results</div>}
        {!many && (
          <>
            <MenuDivider />
            <div className="lit-db-rowmenu-foot">
              <div>Last edited by {users.find((u) => u.id === row.updatedBy)?.name ?? "Unknown"}</div>
              <div>{editedAt(row.updatedAt)}</div>
            </div>
          </>
        )}
      </div>
      {sub?.kind === "open" && !many && (
        <Popover focusMenu={sub.focus} anchor={sub.el} placement="right-start" onClose={() => setSub(null)} width={200}>
          <MenuItem icon={<DI.Expand />} label="New tab" onClick={closeThen(() => openPageTab(row.id))} />
          <MenuItem icon={<DI.Open />} label="Side peek" onClick={closeThen(() => openPagePeek(row.id))} />
          <MenuItem icon={<I.Page />} label="Full page" onClick={closeThen(() => openPage(row.id))} />
        </Popover>
      )}
      {sub?.kind === "edit" && editable && (
        <Popover focusMenu={sub.focus} anchor={sub.el} placement="right-start" onClose={() => setSub(null)} width={240}>
          {editProps.map(p => (
            <MenuItem
              key={p.id}
              icon={<PropIcon type={p.type} />}
              label={p.name}
              onClick={() => {
                const panel = menu.current?.closest(".lit-db-rowmenu");
                setEditing({ prop: p, rect: (panel ?? sub.el).getBoundingClientRect() });
              }}
            />
          ))}
        </Popover>
      )}
    </Popover>
  );
}

// Every view marks its pages with data-row, including the calendar's No date popover.
// Capture before a cell starts a drag or an edit, but only open on a completed click.
export function captureRowTabClick(e: React.MouseEvent) {
  if (!backgroundClick(e)) return;
  if (!(e.target instanceof Element)) return;
  const id = e.target.closest<HTMLElement>("[data-row]")?.dataset.row;
  if (!id || e.target.closest('a, button, [role="button"], input, textarea, select, .lit-db-rowcheck, .lit-db-cal-edge')) return;
  e.preventDefault();
  e.stopPropagation();
  if (e.type === "click" || e.type === "auxclick") openPageTab(id, true);
}

/** Shift-click toggles individual cards. Cmd-click still opens a background tab. */
export function cardSelection({ rowSel: selected, setRowSel: setSel, rows }: ViewProps["selection"]) {
  const clear = () => setSel((s) => (s.size ? new Set() : s));
  const click = (e: React.MouseEvent, r: Page) => {
    if (!e.shiftKey) {
      clear();
      return false;
    }
    e.preventDefault();
    e.stopPropagation();
    setSel((current) => {
      const next = new Set(current);
      if (next.has(r.id)) next.delete(r.id);
      else next.add(r.id);
      return next;
    });
    return true;
  };
  const menuRows = (r: Page) => selected.has(r.id) ? rows.filter(row => selected.has(row.id)) : undefined;
  return { selected, click, clear, menuRows };
}

/** One toolbar and one key listener per view, even when the list has many groups. */
export function CardShortcuts({ dbId, selection, readOnly }: ViewProps) {
  const { rowSel, rows, setRowSel, root } = selection;
  const list = useMemo(() => rowSel.size ? rows.filter(row => rowSel.has(row.id)) : [], [rowSel, rows]);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const clear = () => setRowSel(new Set());
  useEffect(() => {
    if (!list.length || anchor) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target;
      if (e.defaultPrevented || isComposing(e) || !(target instanceof HTMLElement)) return;
      if (target !== document.body && !root.current?.contains(target)) return;
      if (target.matches("input, textarea, select") || target.isContentEditable || target.closest(".lit-popover")) return;
      if (e.key === "Escape") {
        e.preventDefault();
        setRowSel(new Set());
      } else if ((e.key === "Delete" || e.key === "Backspace") && !readOnly) {
        e.preventDefault();
        undoGroup(() => list.forEach((r) => deleteRow(dbId, r.id)));
        setRowSel(new Set());
      } else if (matches(e, "Mod+/") && button.current) {
        e.preventDefault();
        setAnchor(button.current);
      }
    };
    const database = root.current;
    const onCommand = (e: Event) => {
      if (e.defaultPrevented || (e as CustomEvent<TableCommandId>).detail !== "rowMenu" || !button.current) return;
      e.preventDefault();
      setAnchor(button.current);
    };
    document.addEventListener("keydown", onKey);
    database?.addEventListener(TABLE_COMMAND, onCommand);
    return () => {
      document.removeEventListener("keydown", onKey);
      database?.removeEventListener(TABLE_COMMAND, onCommand);
    };
  }, [list, dbId, readOnly, anchor, setRowSel, root]);
  if (!list.length) return null;
  return (
    <div className="lit-db-selection-actions">
      <div className="lit-db-selbar" role="toolbar" aria-label="Selected rows">
        <button className="lit-db-selbar-count" title="Clear selection" onClick={clear}>
          {list.length} selected
        </button>
        {(!readOnly || list.length === 1) && (
          <button ref={button} className="lit-db-selbar-btn lit-db-selbar-icon" aria-label="More actions" onClick={e => setAnchor(e.currentTarget)}>
            <I.Dots size={16} />
          </button>
        )}
      </div>
      {anchor && (
        <RowMenu dbId={dbId} row={list[0]} rows={list} anchor={anchor} onDone={clear}
          onClose={() => setAnchor(null)} readOnly={readOnly} />
      )}
    </div>
  );
}

export function EmptyState({ icon, title, text, action }: { icon: React.ReactNode; title: string; text: string; action?: React.ReactNode }) {
  return (
    <div className="lit-db-emptystate">
      <div className="lit-db-emptystate-icon">{icon}</div>
      <div className="lit-db-emptystate-title">{title}</div>
      <div className="lit-db-emptystate-text">{text}</div>
      {action}
    </div>
  );
}

/** "Load N more", in steps of the view's load limit. */
export function LoadMoreBy({ hidden, by, onClick, className = "" }: { hidden: number; by: number; onClick: () => void; className?: string }) {
  if (hidden <= 0) return null;
  return (
    <button className={`lit-db-loadmore ${className}`} onClick={onClick}>
      <DI.ArrowDown size={14} />
      <span>Load {Math.min(hidden, by)} more</span>
      <span className="lit-db-loadmore-count">{hidden} hidden</span>
    </button>
  );
}
