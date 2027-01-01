// Board layout: columns grouped by a property (any groupable type), drag cards between and within
// columns, column menus, hidden groups, per-column calculations and card options.
import { calendarZone } from "../../../../shared/calendar";
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import "./board.css";
import { I, PageIcon } from "../../components/Icons";
import { MenuDivider, MenuItem, Popover } from "../../components/Popover";
import { coverStyle } from "../../components/PageView";
import { useUsers } from "../../lib/api";
import { rowColorClass, useRowColors } from "./colors";
import { TITLE_PROP_ID, type CalcFn, type DatabaseSchema, type DatabaseView, type Page, type PropValue, type PropertyDef, type SelectColor, type User } from "../../../../shared/types";
import { between, CALC_LABEL, CALC_SHORT, calcGroups, COLOR_LABEL, COLORS, computeCalc, isSelectType, newId, orderedProps, randomColor } from "./model";
import { addRow, updateProperty, updateRow, updateSchema, updateView } from "./data";
import { Avatar, CellDataProvider, CheckboxBox, Tag, useGroupTargets } from "./cells";
import { CardProps, EmptyState, InlineTitleInput, LoadMoreBy, PAGE_SIZE, RowMenu, menuPoint, type ViewProps, cardSelection, useLocalRows } from "./common";
import { createGroupProperty } from "./viewOps";
import { SubMenuItem } from "./PropertyMenu";
import { GroupSettings } from "./GroupMenu";
import { viewGroups, rowsByGroup, groupDefaults, groupPropOf, moveToGroup, valueForNew, type Group, movedGroupOrder } from "./grouping";
import { DI, PropIcon } from "./icons";

type Drag = { id: string; from: string; col: string; index: number };

export function BoardView(props: ViewProps) {
  return (
    <CellDataProvider schema={props.schema} view={props.view}>
      <Board {...props} />
    </CellDataProvider>
  );
}

/** How a group's heading reads: an option tag, a person, a checkbox, or plain text. */
export function GroupLabel({ group, prop }: { group: Group; prop: PropertyDef }) {
  if (group.option) return <Tag option={group.option} dot={prop.type === "status"} />;
  if (group.key && group.user) {
    return (
      <span className="lit-db-group-label">
        <Avatar user={group.user} size={18} />
        <span>{group.label}</span>
      </span>
    );
  }
  if (prop.type === "checkbox") {
    return (
      <span className="lit-db-group-label">
        <CheckboxBox checked={group.key === "true"} />
        <span>{group.label}</span>
      </span>
    );
  }
  return <span className={`lit-db-group-label ${group.key ? "" : "lit-db-group-none"}`}>{group.label}</span>;
}

/** The page cover at the top of a board or gallery card. */
export function CardPreview({ row, view, fallback, className = "" }: { row: Page; view: DatabaseView; fallback?: React.ReactNode; className?: string }) {
  if (!row.cover && !fallback) return null;
  return (
    <div className={`${className} ${view.fitImage ? "lit-fit" : ""}`} style={row.cover ? coverStyle(row.cover) : undefined}>
      {!row.cover && fallback}
    </div>
  );
}

function Board({ dbId, schema, view, selection, rows: queryRows, newRowDefaults, newRowTemplate, onOpen, readOnly, schemaLocked }: ViewProps) {
  // Columns of options are the property's options: adding, renaming or deleting one changes the schema.
  const fixed = readOnly || schemaLocked;
  const users = useUsers();
  const colorOf = useRowColors(view, schema);
  const [rows, addLocal] = useLocalRows(queryRows, view.sorts.length > 0);
  const groupProp = groupPropOf(schema, view);
  const targets = useGroupTargets(groupProp);
  const [drag, setDrag] = useState<Drag | null>(null);
  // The drag as of the last event. State reaches handlers only after a render, and some browsers
  // (WebKit, Firefox) fire dragover and drop before that render: handlers read this instead.
  const dragRef = useRef<Drag | null>(null);
  const setDragBoth = (d: Drag | null) => {
    dragRef.current = d;
    setDrag(d);
  };
  const [editingId, setEditingId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ row: Page; el: HTMLElement | DOMRect; rows?: Page[] } | null>(null);
  const picked = cardSelection(selection);
  const [colMenu, setColMenu] = useState<{ key: string; el: HTMLElement | DOMRect } | null>(null);
  const [calcMenu, setCalcMenu] = useState<HTMLElement | DOMRect | null>(null);
  const [addingGroup, setAddingGroup] = useState<string | null>(null);
  const [limits, setLimits] = useState<Record<string, number>>({});
  const pageSize: number = view.loadLimit ?? PAGE_SIZE;
  // Dragging a column header reorders the group property's options.
  const [colDrag, setColDragState] = useState<{ id: string; over: string | null; after: boolean } | null>(null);
  const colDragRef = useRef<{ id: string; over: string | null; after: boolean } | null>(null);
  const setColDrag = (d: { id: string; over: string | null; after: boolean } | null) => {
    colDragRef.current = d;
    setColDragState(d);
  };
  // Cards per group key ("" for none), in one pass over the rows. Drags re-render the board on
  // every move, so this is not redone per column on each render.
  const zone = calendarZone();
  const byGroup = useMemo(() => rowsByGroup(rows, groupProp, view, targets), [rows, groupProp, view, targets, zone]);

  if (!groupProp) {
    return (
      <EmptyState
        icon={<DI.Board size={28} />}
        title="Group your board"
        text="A board groups pages into columns by a property, like Status or Select."
        action={
          fixed ? undefined : (
            <button className="lit-btn" onClick={() => createGroupProperty(dbId, schema, view.id)}>
              Create a Status property
            </button>
          )
        }
      />
    );
  }

  const options = groupProp.options ?? [];
  const isOptions = isSelectType(groupProp.type);
  const { shown, hidden } = viewGroups(groupProp, rows, view, users, byGroup, targets);
  const unavailable = (key: string) => groupProp.type === "relation" && !!key && !targets.has(key);
  const cardsIn = (key: string) => byGroup.get(key) ?? [];
  // Columns can be dragged while the groups are in manual order. The order belongs to this view only.
  const canReorder = (view.groupSort ?? "manual") === "manual";
  const colored = view.colorColumns !== false;

  const drop = (to: string) => {
    const d = dragRef.current;
    setDragBoth(null);
    if (!d || readOnly || unavailable(d.from) || unavailable(to)) return;
    const row = rows.find((r) => r.id === d.id);
    if (!row || row.locked || !cardsIn(d.from).includes(row)) return;
    const patch: { title?: string; props?: Record<string, PropValue>; position?: number } = {};
    if (d.from !== to) {
      const change = moveToGroup(row, groupProp, view, d.from, to);
      // A value that can't change (a date grouped by week, a created time): the card stays put.
      if (!change) return;
      Object.assign(patch, change);
    }
    if (!view.sorts.length) {
      const list = cardsIn(to).filter((r) => r.id !== d.id);
      const idx = Math.min(d.index, list.length);
      const position = between(list[idx - 1]?.position, list[idx]?.position);
      if (position !== row.position) patch.position = position;
    }
    if (Object.keys(patch).length) updateRow(dbId, row.id, patch);
  };

  const dropColumn = () => {
    const d = colDragRef.current;
    setColDrag(null);
    // "No ..." is the column with key "": it moves like the others.
    if (!d || d.over === null || d.over === d.id) return;
    // Hidden and empty groups keep their places among the others.
    const all = viewGroups(groupProp, rows, { ...view, hiddenGroups: [], hideEmptyGroups: false }, users, byGroup, targets).shown;
    const next = movedGroupOrder(all, d.id, d.over, d.after);
    if (next) updateView(dbId, view.id, { groupOrder: next });
  };

  const indexAt = (colEl: HTMLElement, y: number) => {
    const id = dragRef.current?.id;
    const cards = [...colEl.querySelectorAll<HTMLElement>(".lit-db-card")].filter((c) => c.dataset.row !== id);
    let i = 0;
    for (const c of cards) {
      const r = c.getBoundingClientRect();
      if (y > r.top + r.height / 2) i++;
    }
    return i;
  };

  const newIn = (key: string) => {
    if (readOnly || unavailable(key)) return;
    const props = { ...(newRowDefaults as Record<string, PropValue>) };
    const v = valueForNew(groupProp, view, key);
    if (groupProp.type === "relation") Object.assign(props, groupDefaults(groupProp, view, key, props).newRowDefaults);
    else if (v !== undefined) props[groupProp.id] = v;
    else if (!key && groupProp.id !== TITLE_PROP_ID && isOptions) props[groupProp.id] = groupProp.type === "multi_select" ? [] : null;
    const r = addRow(dbId, { props, templateId: newRowTemplate });
    if (r) addLocal(r);
    if (r) setEditingId(r.id);
  };

  const setHidden = (key: string, hide: boolean) =>
    updateView(dbId, view.id, (v) => ({ hiddenGroups: hide ? [...(v.hiddenGroups ?? []).filter((k) => k !== key), key] : (v.hiddenGroups ?? []).filter((k) => k !== key) }));

  const calcText = (cards: Page[]) => groupCalcText(schema, view, cards, users);
  const openCard = (e: React.MouseEvent, r: Page) => {
    const el = menuPoint(e);
    if (el) setMenu({ row: r, rows: picked.menuRows(r), el });
  };
  const groupContext = (e: React.MouseEvent, key: string) => {
    const el = !fixed && menuPoint(e);
    if (el) setColMenu({ key, el });
  };
  const menuGroup = colMenu ? [...shown, ...hidden].find((g) => g.key === colMenu.key) : undefined;

  return (
    <BoardScroller>
      <div className={`lit-db-board lit-size-${view.cardSize ?? "medium"} ${view.wrapAll === false ? "lit-nowrap" : ""}`}>
        {shown.map((g) => {
          const all = cardsIn(g.key);
          const limit = limits[g.key] ?? pageSize;
          // Always keep a just-added or dragged card visible.
          const cards = all.length > limit ? all.filter((r, i) => i < limit || r.id === editingId || r.id === drag?.id) : all;
          const isDropCol = !!drag && drag.col === g.key;
          const draggableCol = canReorder;
          const count = calcText(all);
          const canAssign = !readOnly && !unavailable(g.key);
          let k = 0;
          return (
            <div
              key={g.key || "__none"}
              data-group={g.label}
              data-more-rows={all.length > limit ? all.slice(limit).map(r => r.id).join(",") : undefined}
              onContextMenu={(e) => groupContext(e, g.key)}
              className={`lit-db-col ${colored ? `lit-c-${g.color}` : "lit-db-col-plain"} ${isDropCol ? "lit-drop-target" : ""} ${
                colDrag?.id === g.key ? "lit-dragging" : colDrag && colDrag.over === g.key && colDrag.id !== g.key ? (colDrag.after ? "lit-col-drop-after" : "lit-col-drop-before") : ""
              }`}
              onDragOver={(e) => {
                const cd = colDragRef.current;
                const d = dragRef.current;
                if (cd) {
                  e.preventDefault();
                  const r = e.currentTarget.getBoundingClientRect();
                  const after = e.clientX > r.left + r.width / 2;
                  if (cd.over !== g.key || cd.after !== after) setColDrag({ ...cd, over: g.key, after });
                  return;
                }
                if (!d || !canAssign) return;
                e.preventDefault();
                const index = indexAt(e.currentTarget, e.clientY);
                if (d.col !== g.key || d.index !== index) setDragBoth({ ...d, col: g.key, index });
              }}
              onDrop={(e) => {
                e.preventDefault();
                if (colDragRef.current) return dropColumn();
                const d = dragRef.current;
                // Where the card is dropped, even if no dragover was handled for this spot yet.
                if (d) dragRef.current = { ...d, col: g.key, index: indexAt(e.currentTarget, e.clientY) };
                drop(g.key);
              }}
            >
              <div
                className="lit-db-col-head"
                draggable={draggableCol}
                title={draggableCol ? "Drag to reorder" : undefined}
                onDragStart={(e) => {
                  if (!draggableCol || (e.target as HTMLElement).closest(".lit-db-card, button")) return;
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("text/plain", g.label);
                  const col = e.currentTarget.closest(".lit-db-col") as HTMLElement | null;
                  if (col) e.dataTransfer.setDragImage(col, 40, 16);
                  setColDrag({ id: g.key, over: null, after: false });
                }}
                onDragEnd={() => setColDrag(null)}
              >
                <GroupLabel group={g} prop={groupProp} />
                <button
                  className="lit-db-col-count"
                  title="Calculate"
                  onContextMenu={(e) => {
                    const el = !fixed && menuPoint(e);
                    if (el) setCalcMenu(el);
                  }}
                  draggable={false}
                  onClick={(e) => !fixed && setCalcMenu(e.currentTarget)}
                >
                  {count}
                </button>
                <span className="lit-db-col-tools">
                  {!fixed && (
                    <button className="lit-db-mini-btn lit-db-col-more" title="Hide, rename, and more" onClick={(e) => setColMenu({ key: g.key, el: e.currentTarget })}>
                      <I.Dots size={14} />
                    </button>
                  )}
                  {canAssign && (
                    <button className="lit-db-mini-btn lit-db-col-add" title="New page" onClick={() => newIn(g.key)}>
                      <I.Plus size={14} />
                    </button>
                  )}
                </span>
              </div>
              <div className="lit-db-col-body">
                {cards.map((r) => {
                  const dragged = drag?.id === r.id;
                  const i = k;
                  if (!dragged) k++;
                  return (
                    <div key={r.id}>
                      {isDropCol && !dragged && drag!.index === i && <div className="lit-db-card-drop" />}
                      <div
                        className={`lit-db-card ${dragged ? "lit-dragging" : ""} ${rowColorClass(colorOf(r))} ${picked.selected.has(r.id) ? "lit-card-selected" : ""}`}
                        data-row={r.id}
                        draggable={canAssign && !r.locked && editingId !== r.id}
                        onDragStart={(e) => {
                          if (!canAssign || r.locked) return e.preventDefault();
                          e.stopPropagation();
                          e.dataTransfer.effectAllowed = "move";
                          e.dataTransfer.setData("text/plain", r.id);
                          dragRef.current = { id: r.id, from: g.key, col: g.key, index: i };
                          // Restyle after the browser took the drag image.
                          setTimeout(() => dragRef.current && setDrag(dragRef.current), 0);
                        }}
                        onDragEnd={() => setDragBoth(null)}
                        onClick={(e) => !picked.click(e, r) && editingId !== r.id && onOpen(r.id)}
                        onContextMenu={(e) => openCard(e, r)}
                      >
                        {view.cardPreview && view.cardPreview !== "none" && <CardPreview row={r} view={view} className="lit-db-card-preview" />}
                        <div className="lit-db-card-title" hidden={view.hidden.includes(TITLE_PROP_ID) && editingId !== r.id}>
                          {r.icon && view.showIcon !== false && (
                            <span className="lit-db-card-icon">
                              <PageIcon icon={r.icon} size={18} />
                            </span>
                          )}
                          {editingId === r.id ? <InlineTitleInput dbId={dbId} row={r} onDone={() => setEditingId(null)} /> : <span dir="auto">{r.title || "Untitled"}</span>}
                        </div>
                        <CardProps dbId={dbId} schema={schema} view={view} row={r} exclude={[groupProp.id]} readOnly={readOnly} />
                        <button
                          className="lit-db-mini-btn lit-db-card-more"
                          onClick={(e) => {
                            e.stopPropagation();
                            setMenu({ row: r, rows: picked.menuRows(r), el: e.currentTarget });
                          }}
                        >
                          <I.Dots size={14} />
                        </button>
                      </div>
                    </div>
                  );
                })}
                {isDropCol && drag!.index >= k && <div className="lit-db-card-drop" />}
                <LoadMoreBy hidden={all.length - cards.length} by={pageSize} onClick={() => setLimits((l) => ({ ...l, [g.key]: limit + pageSize }))} />
                {canAssign && (
                  <button className="lit-db-col-new" onClick={() => newIn(g.key)}>
                    <I.Plus size={14} />
                    <span>New page</span>
                  </button>
                )}
              </div>
            </div>
          );
        })}
        {isOptions && !fixed && (
          <div className="lit-db-col lit-db-col-ghost">
            {addingGroup === null ? (
              <button className="lit-db-col-new" onClick={() => setAddingGroup("")}>
                <I.Plus size={14} />
                <span>Add group</span>
              </button>
            ) : (
              <input
                className="lit-input"
                autoFocus
                dir="auto"
                placeholder="Group name"
                value={addingGroup}
                onChange={(e) => setAddingGroup(e.target.value)}
                onBlur={() => setAddingGroup(null)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setAddingGroup(null);
                  if (e.key === "Enter" && addingGroup.trim()) {
                    updateProperty(dbId, groupProp.id, { options: [...options, { id: newId(), name: addingGroup.trim(), color: randomColor() }] });
                    setAddingGroup(null);
                  }
                }}
              />
            )}
          </div>
        )}
        {hidden.length > 0 && (
          <div className="lit-db-col lit-db-col-hidden">
            <div className="lit-db-col-head">
              <span className="lit-db-col-hidden-title">Hidden groups</span>
            </div>
            <div className="lit-db-hidden-list">
              {hidden.map((g) => (
                <button
                  key={g.key || "__none"}
                  className="lit-db-hidden-group"
                  onContextMenu={(e) => groupContext(e, g.key)}
                  data-group={g.label}
                  onClick={(e) => !fixed && setColMenu({ key: g.key, el: e.currentTarget })}
                >
                  <GroupLabel group={g} prop={groupProp} />
                  <span className="lit-db-col-count">{cardsIn(g.key).length}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
      {menu && (
        <RowMenu
          dbId={dbId}
          row={menu.row}
          rows={menu.rows}
          anchor={menu.el}
          onDone={picked.clear}
          onClose={() => setMenu(null)}
          readOnly={readOnly}
          onRename={() => setEditingId(menu.row.id)}
        />
      )}
      {colMenu && menuGroup && (
        <GroupActionsMenu
          key={colMenu.key}
          dbId={dbId}
          schema={schema}
          view={view}
          rows={rows}
          prop={groupProp}
          group={menuGroup}
          hidden={hidden.some((g) => g.key === colMenu.key)}
          anchor={colMenu.el}
          onHide={(h) => {
            setHidden(colMenu.key, h);
            setColMenu(null);
          }}
          onClose={() => setColMenu(null)}
        />
      )}
      {calcMenu && <GroupCalcMenu dbId={dbId} schema={schema} view={view} anchor={calcMenu} onClose={() => setCalcMenu(null)} />}
    </BoardScroller>
  );
}

/** What a group heading counts (view.groupCalc): all its rows by default, nothing, or a calculation. */
export function groupCalcText(schema: DatabaseSchema, view: DatabaseView, cards: Page[], users: User[]) {
  const calc = view.groupCalc;
  const calcProp = calc ? schema.properties.find((p) => p.id === calc.propId) : undefined;
  if (!calc || !calcProp || calc.fn === "count_all") return String(cards.length);
  if (calc.fn === "none") return "";
  const v = computeCalc(cards, calcProp, calc.fn, users);
  return v ? `${CALC_SHORT[calc.fn]} ${v}` : "";
}

/**
 * A group's ••• menu, on board columns and grouped table and list sections: edit groups, hide or show,
 * and for options (when the schema can change) rename, colors and delete.
 */
export function GroupActionsMenu({
  dbId,
  schema,
  view,
  rows,
  prop,
  group,
  hidden,
  canEditOption = true,
  anchor,
  onHide,
  onClose,
}: {
  dbId: string;
  schema: DatabaseSchema;
  view: DatabaseView;
  rows: Page[];
  prop: PropertyDef;
  group: Group;
  hidden: boolean;
  canEditOption?: boolean;
  anchor: HTMLElement | DOMRect;
  onHide: (hide: boolean) => void;
  onClose: () => void;
}) {
  const option = canEditOption && group.key && group.option ? group.option : null;
  const [editGroups, setEditGroups] = useState(false);
  const [name, setName] = useState(option?.name ?? "");
  const nameRef = useRef(name);
  nameRef.current = name;
  const [confirm, setConfirm] = useState(false);
  const options = prop.options ?? [];
  // From the latest schema: a rename on close must not undo a color picked just before.
  const setOption = (patch: { name?: string; color?: SelectColor }) =>
    updateSchema(dbId, (s) => ({
      ...s,
      properties: s.properties.map((p) => (p.id === prop.id ? { ...p, options: (p.options ?? []).map((o) => (o.id === option!.id ? { ...o, ...patch } : o)) } : p)),
    }));
  const close = () => {
    const n = nameRef.current.trim();
    if (option && n && n !== option.name) setOption({ name: n });
    onClose();
  };
  if (editGroups) return <GroupSettings dbId={dbId} schema={schema} view={view} rows={rows} anchor={anchor} onClose={onClose} />;
  return (
    <Popover anchor={anchor} onClose={close} width={220}>
      {option && (
        <div className="lit-db-menu-input">
          <input dir="auto" className="lit-input" autoFocus value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && close()} />
        </div>
      )}
      <MenuItem icon={<DI.Group />} label="Edit groups" onClick={() => {
        const n = nameRef.current.trim();
        if (option && n && n !== option.name) setOption({ name: n });
        setEditGroups(true);
      }} />
      {hidden ? (
        <MenuItem icon={<DI.Eye />} label="Show group" onClick={() => onHide(false)} />
      ) : (
        <MenuItem icon={<DI.EyeOff />} label="Hide group" onClick={() => onHide(true)} />
      )}
      {option && (
        <>
          <MenuItem icon={<I.Trash />} label="Delete" onClick={() => setConfirm(true)} />
          <MenuDivider />
          <div className="lit-menu-label-row">Colors</div>
          {COLORS.map((c) => (
            <MenuItem
              key={c}
              icon={<span className={`lit-db-swatch lit-c-${c}`} />}
              label={COLOR_LABEL[c]}
              hint={option.color === c ? <DI.Check size={14} /> : undefined}
              onClick={() => setOption({ color: c, name: nameRef.current.trim() || option.name })}
            />
          ))}
        </>
      )}
      {confirm && option && (
        <Popover anchor={anchor} placement="center" onClose={() => setConfirm(false)} width={300} className="lit-db-confirm">
          <div className="lit-db-confirm-text">Are you sure you want to delete this option?</div>
          <div className="lit-db-confirm-actions">
            <button
              className="lit-btn lit-btn-danger"
              onClick={() => {
                updateProperty(dbId, prop.id, { options: options.filter((o) => o.id !== option.id) });
                onClose();
              }}
            >
              Delete
            </button>
            <button className="lit-btn" onClick={() => setConfirm(false)}>
              Cancel
            </button>
          </div>
        </Popover>
      )}
    </Popover>
  );
}

/** The count next to a group heading: Count all (default), None, or a calculation of a property. */
export function GroupCalcMenu({ dbId, schema, view, anchor, onClose }: { dbId: string; schema: DatabaseSchema; view: DatabaseView; anchor: HTMLElement | DOMRect; onClose: () => void }) {
  const [sub, setSub] = useState<{ prop: PropertyDef; el: HTMLElement } | null>(null);
  const cur = view.groupCalc;
  const set = (calc: { propId: string; fn: CalcFn } | undefined) => {
    updateView(dbId, view.id, { groupCalc: calc });
    onClose();
  };
  const isCur = (propId: string, fn: CalcFn) => !!cur && cur.propId === propId && cur.fn === fn;
  return (
    <Popover focusMenu anchor={anchor} onClose={onClose} width={240}>
      <div className="lit-menu-label-row">Calculate</div>
      <MenuItem label="None" hint={cur?.fn === "none" ? <DI.Check size={14} /> : undefined} onClick={() => set({ propId: TITLE_PROP_ID, fn: "none" })} />
      <MenuItem label="Count all" hint={!cur || cur.fn === "count_all" ? <DI.Check size={14} /> : undefined} onClick={() => set(undefined)} />
      <MenuDivider />
      {orderedProps(schema, view).map((p) => (
        <SubMenuItem
          key={p.id}
          icon={<PropIcon type={p.type} title={p.id === TITLE_PROP_ID} />}
          label={p.name}
          hint={cur && cur.propId === p.id && cur.fn !== "none" && cur.fn !== "count_all" ? <span className="lit-db-hint">{CALC_LABEL[cur.fn]} ›</span> : <span className="lit-db-hint">›</span>}
          onClick={(e) => setSub({ prop: p, el: e.currentTarget })}
        />
      ))}
      {sub && (
        <Popover anchor={sub.el} placement="right-start" onClose={() => setSub(null)} width={220}>
          {calcGroups(sub.prop.type).map((g) => (
            <div key={g.label}>
              <div className="lit-menu-label-row">{g.label}</div>
              {g.fns
                .filter((fn) => fn !== "count_all")
                .map((fn) => (
                  <MenuItem
                    key={fn}
                    label={CALC_LABEL[fn]}
                    hint={isCur(sub.prop.id, fn) ? <DI.Check size={14} /> : undefined}
                    onClick={() => set({ propId: sub.prop.id, fn })}
                  />
                ))}
            </div>
          ))}
        </Popover>
      )}
    </Popover>
  );
}

/** The board scrolls horizontally, while the page scrolls vertically. Keep the
 * controls outside the horizontal scroller so they stick to the visible page. */
function BoardScroller({ children }: { children: ReactNode }) {
  const scroll = useRef<HTMLDivElement>(null);
  const range = useRef<HTMLInputElement>(null);
  const [limits, setLimits] = useState({ left: false, right: false });

  useLayoutEffect(() => {
    const el = scroll.current!;
    const slider = range.current!;
    // Mirror native scroll without rendering cards for every pixel.
    const sync = () => {
      const x = el.scrollLeft;
      slider.value = String(x);
      const left = x > 0.5;
      const right = x < Number(slider.max) - 0.5;
      setLimits(prev => prev.left === left && prev.right === right ? prev : { left, right });
    };
    const measure = () => {
      slider.max = String(Math.max(0, el.scrollWidth - el.clientWidth));
      slider.style.setProperty("--thumb", (100 * el.clientWidth / (el.scrollWidth || 1)) + "%");
      sync();
    };
    const resize = new ResizeObserver(measure);
    resize.observe(el);
    resize.observe(el.querySelector(".lit-db-board")!);
    measure();
    el.addEventListener("scroll", sync);
    // Some browsers already translate Shift + wheel into deltaX.
    const wheel = (e: WheelEvent) => {
      if (!e.shiftKey || e.ctrlKey || e.metaKey || e.deltaX || !e.deltaY || !Number(slider.max)) return;
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientWidth : 1;
      el.scrollLeft += e.deltaY * unit;
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => {
      resize.disconnect();
      el.removeEventListener("scroll", sync);
      el.removeEventListener("wheel", wheel);
    };
  }, []);

  const step = (direction: number) => {
    const el = scroll.current!;
    const column = el.querySelector<HTMLElement>(".lit-db-col");
    const width = column ? column.offsetWidth + 12 : el.clientWidth;
    el.scrollBy({ left: direction * width, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  };

  return (
    <div className="lit-board-frame"
      onPointerMove={e => {
        if (e.pointerType !== "mouse" || (!limits.left && !limits.right)) return;
        const box = e.currentTarget.getBoundingClientRect();
        const edge = e.clientX - box.left < 72 ? "left" : box.right - e.clientX < 72 ? "right" : "";
        if (e.currentTarget.dataset.edge !== edge) e.currentTarget.dataset.edge = edge;
      }}
      onPointerLeave={e => { delete e.currentTarget.dataset.edge; }}>
      <div className="lit-db-board-scroll" ref={scroll}>{children}</div>
      <div className="lit-board-controls" hidden={!limits.left && !limits.right}>
        <button className="lit-board-left" disabled={!limits.left} aria-label="Scroll board left" onClick={() => step(-1)}>
          <I.Chevron size={20} />
        </button>
        <input ref={range} type="range" min="0" aria-label="Horizontal board scroll"
          onInput={e => { scroll.current!.scrollLeft = e.currentTarget.valueAsNumber; }} />
        <button className="lit-board-right" disabled={!limits.right} aria-label="Scroll board right" onClick={() => step(1)}>
          <I.Chevron size={20} />
        </button>
      </div>
    </div>
  );
}
