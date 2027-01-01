// The "Group" panel of the view settings: group by, date grouping, group order, hide empty groups,
// and which groups are shown.
import { useMemo, useRef, useState } from "react";
import "./board.css";
import "./settings.css";
import { MenuDivider, MenuItem, Popover } from "../../components/Popover";
import { I } from "../../components/Icons";
import { useUsers } from "../../lib/api";
import { TITLE_PROP_ID, type DatabaseSchema, type DatabaseView, type Page } from "../../../../shared/types";
import { canGroupBy, isSelectType, orderedProps } from "./model";
import { updateView } from "./data";
import { SubMenuItem } from "./PropertyMenu";
import { DATE_GROUPINGS, dateGroupingOf, rowsByGroup, viewGroups, groupPropOf, isDateType, movableGroup } from "./grouping";
import { GroupLabel } from "./BoardView";
import { useCanReorderTargets, useGroupTargets } from "./cells";
import { reorderGroup } from "./viewOps";
import { DI, PropIcon } from "./icons";

const SORTS: { id: NonNullable<DatabaseView["groupSort"]>; label: string }[] = [
  { id: "manual", label: "Manual" },
  { id: "manual_reverse", label: "Manual, reversed" },
  { id: "alphabetical", label: "A to Z" },
  { id: "reverse", label: "Z to A" },
];

type GroupDrag = { id: string; over: string | null; after: boolean };

export function GroupSettings({
  dbId,
  schema,
  view,
  rows,
  anchor,
  onClose,
  canReorder = true,
}: {
  dbId: string;
  schema: DatabaseSchema;
  view: DatabaseView;
  rows: Page[];
  anchor: HTMLElement;
  onClose: () => void;
  /** Manual order of a select changes the property's options: not allowed from an embedded view. */
  canReorder?: boolean;
}) {
  const users = useUsers();
  const [sub, setSub] = useState<{ kind: "prop" | "date" | "sort"; el: HTMLElement } | null>(null);
  const prop = groupPropOf(schema, view);
  const targets = useGroupTargets(prop);
  const canMoveTargets = useCanReorderTargets(prop);
  const set = (patch: Partial<DatabaseView>) => updateView(dbId, view.id, patch);
  const groups = useMemo(() => {
    if (!prop) return [];
    const { shown } = viewGroups(prop, rows, { ...view, hiddenGroups: [], hideEmptyGroups: false }, users, rowsByGroup(rows, prop, view, targets), targets);
    return shown;
  }, [prop, rows, view, users, targets]);
  const hidden = new Set(view.hiddenGroups ?? []);
  const toggle = (key: string) =>
    updateView(dbId, view.id, (v) => {
      const h = v.hiddenGroups ?? [];
      return { hiddenGroups: h.includes(key) ? h.filter((k) => k !== key) : [...h, key] };
    });
  const allHidden = groups.length > 0 && groups.every((g) => hidden.has(g.key));
  const open = (kind: "prop" | "date" | "sort") => (e: React.MouseEvent<HTMLElement>) => setSub({ kind, el: e.currentTarget });
  const candidates = orderedProps(schema, view).filter((p) => canGroupBy(p.type));

  // Manual order is the property's option order, with where "No ..." goes, like dragging board columns.
  // Relation groups follow the related database's rows, which its editors can reorder from here too.
  const reorderable = !!prop && (view.groupSort ?? "manual") === "manual" &&
    (isSelectType(prop.type) ? !!canReorder : prop.type === "relation" && canMoveTargets);
  const [drag, setDrag] = useState<GroupDrag | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const startDrag = (id: string) => (e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0 || !prop) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.focus({ preventScroll: true });
    let cur: GroupDrag = { id, over: null, after: false };
    setDrag(cur);
    const onMove = (ev: PointerEvent) => {
      const rows = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-option]") ?? [])];
      // "No ..." is the group with key "".
      let over: string | null = null;
      let after = false;
      for (const r of rows) {
        const b = r.getBoundingClientRect();
        if (ev.clientY >= b.top && ev.clientY < b.bottom) {
          over = r.dataset.option!;
          after = ev.clientY > b.top + b.height / 2;
        }
      }
      if (over === null && rows.length) {
        const first = rows[0].getBoundingClientRect();
        const last = rows[rows.length - 1].getBoundingClientRect();
        if (ev.clientY < first.top) over = rows[0].dataset.option!;
        else if (ev.clientY >= last.bottom) (over = rows[rows.length - 1].dataset.option!), (after = true);
      }
      if (over !== cur.over || after !== cur.after) setDrag((cur = { id, over, after }));
    };
    const onUp = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      setDrag(null);
      if (cur.over === null || cur.over === id || ev.type === "pointercancel") return;
      reorderGroup(dbId, prop, targets, id, cur.over, cur.after);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  return (
    <Popover focusMenu anchor={anchor} onClose={onClose} placement="right-start" width={280}>
      <div className="lit-menu-label-row">Group</div>
      <SubMenuItem
        icon={<DI.Group />}
        label="Group by"
        hint={<span className="lit-db-hint">{prop?.name ?? "None"} ›</span>}
        onClick={open("prop")}
      />
      {prop && isDateType(prop) && (
        <SubMenuItem
          icon={<DI.Date />}
          label="Date by"
          hint={<span className="lit-db-hint">{DATE_GROUPINGS.find((d) => d.id === dateGroupingOf(view))!.label} ›</span>}
          onClick={open("date")}
        />
      )}
      {prop && (
        <>
          <SubMenuItem
            icon={<DI.Sort />}
            label="Sort"
            hint={<span className="lit-db-hint">{SORTS.find((s) => s.id === (view.groupSort ?? "manual"))!.label} ›</span>}
            onClick={open("sort")}
          />
          <button className="lit-menu-item" aria-pressed={!!view.hideEmptyGroups} onClick={() => set({ hideEmptyGroups: !view.hideEmptyGroups })}>
            <span className="lit-menu-icon">
              <DI.EyeOff />
            </span>
            <span className="lit-menu-label">Hide empty groups</span>
            <span className={`lit-switch ${view.hideEmptyGroups ? "lit-on" : ""}`}>
              <span />
            </span>
          </button>
          <MenuDivider />
          <div className="lit-menu-label-row lit-db-groupset-head">
            <span>Groups</span>
            <button
              className="lit-db-link-btn"
              onClick={() => set({ hiddenGroups: allHidden ? [] : groups.map((g) => g.key) })}
            >
              {allHidden ? "Show all" : "Hide all"}
            </button>
          </div>
          <div ref={listRef}>
          {groups.map((g) => {
            const movable = reorderable && movableGroup(g, prop, targets);
            const mark = movable && drag && drag.over === g.key && drag.id !== g.key ? (drag.after ? "lit-drop-after" : "lit-drop-before") : "";
            return (
            <div
              key={g.key}
              className={`lit-db-groupset-row ${reorderable ? "lit-db-groupset-sortable" : ""} ${drag?.id === g.key ? "lit-dragging" : ""} ${mark}`}
              data-group={g.label}
              data-option={movable ? g.key : undefined}
            >
              {reorderable &&
                (movable ? (
                  <span className="lit-db-vis-handle" tabIndex={-1} title="Drag to reorder" aria-label={`Reorder ${g.label}`} onPointerDown={startDrag(g.key)}>
                    <DI.Handle size={14} />
                  </span>
                ) : (
                  <span className="lit-db-groupset-handle-space" />
                ))}
              <GroupLabel group={g} prop={prop} />
              <button
                className="lit-db-mini-btn"
                title={hidden.has(g.key) ? "Show group" : "Hide group"}
                aria-label={hidden.has(g.key) ? "Show group" : "Hide group"}
                onClick={() => toggle(g.key)}
              >
                {hidden.has(g.key) ? <DI.EyeOff size={14} /> : <DI.Eye size={14} />}
              </button>
            </div>
            );
          })}
          </div>
          {view.type !== "board" && (
            <>
              <MenuDivider />
              <MenuItem
                icon={<I.Trash />}
                label="Remove grouping"
                onClick={() => {
                  set({ groupBy: undefined, hiddenGroups: undefined });
                  onClose();
                }}
              />
            </>
          )}
        </>
      )}
      {sub?.kind === "prop" && (
        <Popover focusMenu anchor={sub.el} placement="right-start" onClose={() => setSub(null)} width={220}>
          {candidates.map((p) => (
            <MenuItem
              key={p.id}
              icon={<PropIcon type={p.type} title={p.id === TITLE_PROP_ID} />}
              label={p.name}
              hint={prop?.id === p.id ? <DI.Check size={14} /> : undefined}
              onClick={() => {
                // Hidden groups belong to the old grouping.
                if (p.id !== prop?.id) set({ groupBy: p.id, hiddenGroups: undefined });
                setSub(null);
              }}
            />
          ))}
        </Popover>
      )}
      {sub?.kind === "date" && (
        <Popover focusMenu anchor={sub.el} placement="right-start" onClose={() => setSub(null)} width={200}>
          {DATE_GROUPINGS.map((d) => (
            <MenuItem
              key={d.id}
              label={d.label}
              hint={dateGroupingOf(view) === d.id ? <DI.Check size={14} /> : undefined}
              onClick={() => {
                set({ dateGrouping: d.id, hiddenGroups: undefined });
                setSub(null);
              }}
            />
          ))}
        </Popover>
      )}
      {sub?.kind === "sort" && (
        <Popover focusMenu anchor={sub.el} placement="right-start" onClose={() => setSub(null)} width={220}>
          {SORTS.map((s) => (
            <MenuItem
              key={s.id}
              label={s.label}
              hint={(view.groupSort ?? "manual") === s.id ? <DI.Check size={14} /> : undefined}
              onClick={() => {
                set({ groupSort: s.id });
                setSub(null);
              }}
            />
          ))}
        </Popover>
      )}
    </Popover>
  );
}
