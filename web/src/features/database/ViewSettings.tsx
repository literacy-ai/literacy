// Current view settings come first, followed by actions affecting the whole database.
export { copyViewLink, createDateProperty, createGroupProperty, deleteView, viewLink } from "./viewOps";
import { useMondayStart } from "../../lib/settings";
import { isPhone } from "../../lib/phone";
import { copyViewLink, createDateProperty } from "./viewOps";
import { usePageAccess } from "../sharing/access";
import { useQuery } from "@tanstack/react-query";
import { api, keys, patchPage, queryClient } from "../../lib/api";
import { toast } from "../../components/Toast";
import { useCallback, useRef, useState, type ReactNode } from "react";
import "./settings.css";
import { MenuDivider, MenuItem, Popover } from "../../components/Popover";
import { I } from "../../components/Icons";
import {
  TITLE_PROP_ID,
  type ColorRule,
  type DatabaseSchema,
  type DatabaseView,
  type FilterOp,
  type Page,
  type PropType,
  type PropertyDef,
  type SelectColor,
} from "../../../../shared/types";
import { fitTaskSettings, fitsAssignee, fitsDone, fitsDue, guessTaskSettings, MY_TASKS_VIEW, myTasksView } from "../../../../shared/tasks";
import { COLOR_LABEL, COLORS, filterOps, newId, orderedProps, statusGroupOf } from "./model";
import { updateSchema, updateView } from "./data";
import { DI, PropIcon, VIEW_LABEL, VIEW_TYPES, ViewIcon } from "./icons";
import { EditProperties, newProperty, SubMenuItem, ToggleItem } from "./PropertyMenu";
import { FilterValueEditor, PropertyPicker, SortMenu, useFilterText } from "./ViewControls";
import { groupPropOf } from "./grouping";
import { GroupSettings } from "./GroupMenu";
import { Dropdown } from "./Dropdown";

const propOf = (schema: DatabaseSchema, id: string) => schema.properties.find((p) => p.id === id);

/** A menu row showing the current value on the right with ›, opening a list to pick from. */
function ChoiceItem<T extends string | number>({
  icon,
  label,
  value,
  options,
  onChange,
}: {
  icon?: ReactNode;
  label: string;
  value: T;
  options: { id: T; label: string }[];
  onChange: (v: T) => void;
}) {
  const [el, setEl] = useState<HTMLElement | null>(null);
  return (
    <>
      <SubMenuItem
        icon={icon}
        label={label}
        hint={<span className="lit-db-hint">{options.find((o) => o.id === value)?.label} ›</span>}
        onClick={(e) => setEl(e.currentTarget)}
      />
      {el && (
        <Popover focusMenu anchor={el} placement="right-start" onClose={() => setEl(null)} width={200}>
          {options.map((o) => (
            <MenuItem
              key={String(o.id)}
              label={o.label}
              hint={o.id === value ? <DI.Check size={14} /> : undefined}
              onClick={() => {
                onChange(o.id);
                setEl(null);
              }}
            />
          ))}
        </Popover>
      )}
    </>
  );
}

type Sub = "layout" | "props" | "filter" | "sort" | "group" | "date" | "colors" | "editprops" | "recovery" | "tasks";

export function ViewSettings({
  dbId,
  schema,
  view,
  rows,
  anchor,
  onClose,
  onAddFilter,
  linked,
}: {
  dbId: string;
  schema: DatabaseSchema;
  view: DatabaseView;
  /** The view's rows (the Group panel lists their groups). */
  rows: Page[];
  anchor: HTMLElement;
  onClose: () => void;
  /** Add a filter on a property and open it (in the filter bar). */
  onAddFilter: (propId: string) => void;
  linked?: { useSource?: () => void };
}) {
  const [sub, setSub] = useState<{ kind: Sub; el: HTMLElement } | null>(null);
  const canLock = usePageAccess() === "full";
  const [name, setName] = useState(view.name);
  const nameRef = useRef(name);
  nameRef.current = name;
  const saveName = () => {
    const n = nameRef.current.trim();
    if (n && n !== view.name) updateView(dbId, view.id, { name: n });
  };
  const saveNameRef = useRef(saveName);
  saveNameRef.current = saveName;
  // Stable close callbacks: a Popover re-subscribes to Escape when its onClose changes, which would
  // let this menu close together with a submenu on one Escape.
  const latestClose = useRef(onClose);
  latestClose.current = onClose;
  const close = useCallback(() => {
    saveNameRef.current();
    latestClose.current();
  }, []);
  const closeSub = useCallback(() => setSub(null), []);
  const dateProps = schema.properties.filter((p) => p.type === "date" || p.type === "created_time" || p.type === "last_edited_time");
  const shown = schema.properties.filter((p) => p.id !== TITLE_PROP_ID && !view.hidden.includes(p.id)).length;
  const open = (kind: Sub) => (e: React.MouseEvent) => setSub({ kind, el: e.currentTarget as HTMLElement });
  const groupName = groupPropOf(schema, view)?.name;
  const hint = (s: string) => <span className="lit-db-hint">{s} ›</span>;

  return (
    <Popover focusMenu anchor={anchor} onClose={close} placement="bottom-end" width={290} className="lit-db-viewsettings">
      <div className="lit-menu-label-row">{linked ? "Linked view settings" : "View settings"}</div>
      {!linked && <>
        <div className="lit-db-menu-input lit-db-name-row">
          <span className="lit-db-name-icon">
            <ViewIcon type={view.type} />
          </span>
          <input
            className="lit-input"
            dir="auto"
            aria-label="View name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onBlur={saveName}
            onKeyDown={(e) => e.key === "Enter" && saveName()}
          />
        </div>
        <SubMenuItem icon={<DI.Layout />} label="Layout" hint={hint(VIEW_LABEL[view.type])} onClick={open("layout")} />
        <SubMenuItem icon={<DI.Eye />} label="Property visibility" hint={hint(`${shown} shown`)} onClick={open("props")} />
      </>}
      <SubMenuItem
        icon={<DI.Filter />}
        label="Filter"
        hint={hint(view.filters.length ? `${view.filters.length} ${view.filters.length === 1 ? "filter" : "filters"}` : "")}
        onClick={open("filter")}
      />
      <SubMenuItem
        icon={<DI.Sort />}
        label="Sort"
        hint={hint(view.sorts.length ? `${view.sorts.length} ${view.sorts.length === 1 ? "sort" : "sorts"}` : "")}
        onClick={open("sort")}
      />
      {(view.type === "board" || view.type === "table" || view.type === "list") && (
        <SubMenuItem icon={<DI.Group />} label="Group" hint={hint(groupName ?? "None")} onClick={open("group")} />
      )}
      {linked?.useSource && <>
        <MenuDivider />
        <MenuItem icon={<I.Link />} label="Use source settings" onClick={() => { linked.useSource?.(); close(); }} />
      </>}
      {!linked && <>
        {view.type === "calendar" && (
          <SubMenuItem
            icon={<DI.Date />}
            label="Show calendar by"
            hint={hint(propOf(schema, view.dateProp ?? "")?.name ?? dateProps[0]?.name ?? "None")}
            onClick={open("date")}
          />
        )}
        <SubMenuItem
          icon={<I.Color />}
          label="Conditional color"
          hint={hint(view.colors?.length ? String(view.colors.length) : "")}
          onClick={open("colors")}
        />
        <MenuItem
          icon={<I.Link />}
          label="Copy link"
          onClick={() => {
            copyViewLink(dbId, view.id);
            close();
          }}
        />
        <MenuDivider />
        <div className="lit-menu-label-row">Database</div>
        <SubMenuItem icon={<I.CircleCheck />} label="Tasks" hint={hint(schema.tasks?.enabled ? "On" : "Off")} onClick={open("tasks")} />
        <SubMenuItem icon={<DI.Sliders />} label="Edit properties" hint={hint("")} onClick={open("editprops")} />
        <SubMenuItem icon={<I.Restore />} label="Restore properties" hint={hint("")} onClick={open("recovery")} />
        {canLock && (
          <MenuItem icon={<I.Lock />} label="Lock database" onClick={() => {
            close();
            void patchPage(dbId, { locked: true }).catch(e => toast(e.message));
          }} />
        )}
      </>}
      {sub?.kind === "layout" && <LayoutMenu dbId={dbId} schema={schema} view={view} anchor={sub.el} onClose={closeSub} />}
      {sub?.kind === "props" && <PropertyVisibility dbId={dbId} schema={schema} view={view} anchor={sub.el} onClose={closeSub} />}
      {sub?.kind === "filter" && (
        <PropertyPicker
          schema={schema}
          view={view}
          anchor={sub.el}
          onClose={closeSub}
          onPick={(p) => {
            close();
            onAddFilter(p.id);
          }}
        />
      )}
      {sub?.kind === "sort" && <SortMenu dbId={dbId} schema={schema} view={view} anchor={sub.el} onClose={closeSub} />}
      {sub?.kind === "group" && <GroupSettings dbId={dbId} schema={schema} view={view} rows={rows} anchor={sub.el} onClose={closeSub} canReorder={!linked} />}
      {sub?.kind === "recovery" && <RestoreProperties dbId={dbId} anchor={sub.el} onClose={closeSub} />}
      {sub?.kind === "editprops" && <EditProperties dbId={dbId} schema={schema} anchor={sub.el} onClose={closeSub} />}
      {sub?.kind === "tasks" && <TasksPanel dbId={dbId} schema={schema} anchor={sub.el} onClose={closeSub} />}
      {sub?.kind === "colors" && <ColorRules dbId={dbId} schema={schema} view={view} anchor={sub.el} onClose={closeSub} />}
      {sub?.kind === "date" && (
        <Popover focusMenu anchor={sub.el} placement="right-start" onClose={closeSub} width={220}>
          {dateProps.map((p) => (
            <MenuItem
              key={p.id}
              icon={<PropIcon type={p.type} />}
              label={p.name}
              hint={(view.dateProp ?? dateProps[0]?.id) === p.id ? <DI.Check size={14} /> : undefined}
              onClick={() => {
                updateView(dbId, view.id, { dateProp: p.id });
                setSub(null);
              }}
            />
          ))}
          {dateProps.length > 0 && <MenuDivider />}
          <MenuItem
            icon={<I.Plus />}
            label="New Date property"
            onClick={() => {
              createDateProperty(dbId, schema, view.id);
              setSub(null);
            }}
          />
        </Popover>
      )}
    </Popover>
  );
}

// ---------------------------------------------------------------------------
// Tasks: one switch, and which properties say who it is for, when it is done and when it is due.
// They are guessed from the database's properties. Switching on adds any that are missing, so
// the switch always works with one click; a missing one can also be added on its own.

type TaskField = "assignee" | "done" | "due";

const TASK_FIELDS: { key: TaskField; label: string; fits: (p: PropertyDef) => boolean; add: { label: string; type: PropType; name: string } }[] = [
  { key: "assignee", label: "Assigned to", fits: fitsAssignee, add: { label: "Add an Assignee property", type: "person", name: "Assignee" } },
  { key: "done", label: "Done when", fits: fitsDone, add: { label: "Add a Status property", type: "status", name: "Status" } },
  { key: "due", label: "Due date", fits: fitsDue, add: { label: "Add a Due date property", type: "date", name: "Due" } },
];

/** "a, b and c" */
const listOf = (items: string[]) => (items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}` : items[0] ?? "");

/** "Status is Done" (its first Complete option), "Done is checked". */
function doneLabel(p: PropertyDef) {
  if (p.type === "checkbox") return `${p.name} is checked`;
  const complete = p.options?.find((o) => statusGroupOf(o) === "complete");
  return `${p.name} is ${complete?.name ?? "Complete"}`;
}

/** " Turning this on adds a Status property and a My tasks view (...)." Nothing when nothing is added. */
function turningOnAdds(props: string[], hasMyTasks: boolean) {
  const items = [
    ...(props.length ? [`${listOf(props)} property`] : []),
    ...(hasMyTasks ? [] : [`a ${MY_TASKS_VIEW} view (your open tasks, soonest due first)`]),
  ];
  return items.length ? ` Turning this on adds ${items.join(", and ")}.` : "";
}

function TasksPanel({ dbId, schema, anchor, onClose }: { dbId: string; schema: DatabaseSchema; anchor: HTMLElement; onClose: () => void }) {
  const saved = schema.tasks ? fitTaskSettings(schema.tasks, schema.properties) : null;
  const on = !!saved?.enabled;
  const guess = guessTaskSettings(schema.properties);
  // Choices made while it is off are kept here and saved when it is switched on.
  const [draft, setDraft] = useState<Partial<Record<TaskField, string>>>({});
  const fields = {} as Record<TaskField, string>;
  for (const f of TASK_FIELDS) {
    const ok = (id: string | undefined) => !!id && schema.properties.some((p) => p.id === id && f.fits(p));
    const order = on ? [saved?.[f.key]] : [draft[f.key], saved?.[f.key], guess[f.key]];
    fields[f.key] = order.find(ok) ?? "";
  }
  const save = (enabled: boolean, next: Record<TaskField, string> = fields) => updateSchema(dbId, (s) => ({ ...s, tasks: { enabled, ...next } }));
  const setField = (key: TaskField, id: string) => {
    setDraft((d) => ({ ...d, [key]: id }));
    if (on) save(true, { ...fields, [key]: id });
  };
  const missing = TASK_FIELDS.filter((f) => !fields[f.key]);
  const hasMyTasks = schema.views.some((v) => v.name === MY_TASKS_VIEW);
  // On: whatever is missing (properties, the My tasks view) is added in the same change (one undo step).
  const switchOn = () => {
    let s1 = schema;
    const next = { ...fields };
    const added: PropertyDef[] = [];
    for (const f of missing) {
      const prop = newProperty(s1, f.add.type, f.add.name);
      added.push(prop);
      s1 = { ...s1, properties: [...s1.properties, prop] };
      next[f.key] = prop.id;
    }
    setDraft((d) => ({ ...d, ...next }));
    updateSchema(dbId, (s) => {
      const properties = [...s.properties, ...added];
      const views = s.views.some((v) => v.name === MY_TASKS_VIEW)
        ? s.views
        : [...s.views, myTasksView(newId(), next, properties.find((p) => p.id === next.done))];
      return { ...s, properties, views, tasks: { enabled: true, ...next } };
    });
  };
  const add = (f: (typeof TASK_FIELDS)[number]) => {
    const prop = newProperty(schema, f.add.type, f.add.name);
    updateSchema(dbId, (s) => ({ ...s, properties: [...s.properties, prop] }));
    setDraft((d) => ({ ...d, [f.key]: prop.id }));
  };
  return (
    <Popover focusMenu anchor={anchor} placement="right-start" onClose={onClose} width={320} className="lit-db-tasks-panel">
      <div className="lit-menu-label-row">Tasks</div>
      <button
        className="lit-menu-item"
        role="switch"
        aria-checked={on}
        onClick={() => (on ? save(false) : switchOn())}
      >
        <span className="lit-menu-label">Use as a task database</span>
        <span className={`lit-switch ${on ? "lit-on" : ""}`}>
          <span />
        </span>
      </button>
      <div className="lit-db-tasks-note">
        Each row becomes a task: the people it’s assigned to get its reminders, and its due date can repeat.
        {!on && turningOnAdds(missing.map((f) => `a${f.add.name === "Assignee" ? "n" : ""} ${f.add.name}`), hasMyTasks)}
      </div>
      <MenuDivider />
      {TASK_FIELDS.map((f) => {
        const options = schema.properties.filter(f.fits);
        return (
          <div key={f.key} className="lit-db-tasks-field">
            <span>{f.label}</span>
            {options.length ? (
              <Dropdown<string>
                label={f.label}
                value={fields[f.key]}
                options={options.map((p) => ({ value: p.id, label: f.key === "done" ? doneLabel(p) : p.name }))}
                onChange={(id) => setField(f.key, id)}
                width={220}
              />
            ) : (
              <button className="lit-db-linkbtn" onClick={() => add(f)}>
                {f.add.label}
              </button>
            )}
          </div>
        );
      })}
    </Popover>
  );
}

// ---------------------------------------------------------------------------
// Layout: the view type, then the options of that type.

const LOAD_LIMITS = [10, 25, 50, 100].map((n) => ({ id: n as 10 | 25 | 50 | 100, label: `${n} pages` }));

function LayoutMenu({ dbId, schema, view, anchor, onClose }: { dbId: string; schema: DatabaseSchema; view: DatabaseView; anchor: HTMLElement; onClose: () => void }) {
  const set = (patch: Partial<DatabaseView>) => updateView(dbId, view.id, patch);
  const monday = useMondayStart(view.weekStartsMonday);
  const t = view.type;
  const cards = t === "board" || t === "gallery";
  const dateProps = schema.properties.filter((p) => p.type === "date" || p.type === "created_time" || p.type === "last_edited_time");
  return (
    <Popover focusMenu anchor={anchor} placement="right-start" onClose={onClose} width={290}>
      <div className="lit-menu-label-row">Layout</div>
      <div className="lit-db-layouts">
        {VIEW_TYPES.map((l) => (
          <button
            key={l}
            data-menu-action
            className={`lit-db-layout ${l === t ? "lit-active" : ""}`}
            aria-pressed={l === t}
            onClick={() => set({ type: l })}
          >
            <ViewIcon type={l} size={20} />
            <span>{VIEW_LABEL[l]}</span>
          </button>
        ))}
      </div>
      <MenuDivider />
      {t === "table" && (
        <>
          <ToggleItem label="Show vertical lines" value={view.verticalLines !== false} onChange={(v) => set({ verticalLines: v })} />
          <ToggleItem label="Show page icon" value={view.showIcon !== false} onChange={(v) => set({ showIcon: v })} />
          <ToggleItem label="Wrap all columns" value={!!view.wrapAll} onChange={(v) => set({ wrapAll: v })} />
        </>
      )}
      {cards && (
        <>
          <ChoiceItem
            label="Card preview"
            value={view.cardPreview ?? (t === "gallery" ? "cover" : "none")}
            options={[
              { id: "none", label: "None" },
              { id: "cover", label: "Page cover" },
            ]}
            onChange={(v) => set({ cardPreview: v })}
          />
          <ChoiceItem
            label="Card size"
            value={view.cardSize ?? "medium"}
            options={[
              { id: "small", label: "Small" },
              { id: "medium", label: "Medium" },
              { id: "large", label: "Large" },
            ]}
            onChange={(v) => set({ cardSize: v })}
          />
          <ToggleItem label="Fit image" value={!!view.fitImage} onChange={(v) => set({ fitImage: v })} />
          {t === "board" && <ToggleItem label="Color columns" value={view.colorColumns !== false} onChange={(v) => set({ colorColumns: v })} />}
          <ToggleItem label="Show page icon" value={view.showIcon !== false} onChange={(v) => set({ showIcon: v })} />
          <ToggleItem label="Wrap all properties" value={view.wrapAll !== false} onChange={(v) => set({ wrapAll: v })} />
        </>
      )}
      {t === "list" && <ToggleItem label="Show page icon" value={view.showIcon !== false} onChange={(v) => set({ showIcon: v })} />}
      <ChoiceItem
        label="Open pages in"
        value={view.openIn ?? "side"}
        options={[
          { id: "side", label: "Side peek" },
          { id: "center", label: "Center peek" },
          { id: "full", label: "Full page" },
        ]}
        onChange={(v) => set({ openIn: v })}
      />
      {(cards || t === "list") && <ChoiceItem label="Load limit" value={view.loadLimit ?? 50} options={LOAD_LIMITS} onChange={(v) => set({ loadLimit: v })} />}
      {t === "calendar" && (
        <>
          <ChoiceItem
            label="Show calendar as"
            value={view.calendarMode ?? "month"}
            options={[
              { id: "month", label: "Month" },
              { id: "week", label: "Week" },
            ]}
            onChange={(v) => set({ calendarMode: v })}
          />
          <ToggleItem label="Show weekends" value={view.showWeekends !== false} onChange={(v) => set({ showWeekends: v })} />
          <ToggleItem label="Start week on Monday" value={monday} onChange={(v) => set({ weekStartsMonday: v })} />
          {dateProps.length > 0 && (
            <ChoiceItem
              label="Show calendar by"
              value={view.dateProp && dateProps.some((p) => p.id === view.dateProp) ? view.dateProp : dateProps[0].id}
              options={dateProps.map((p) => ({ id: p.id, label: p.name }))}
              onChange={(v) => set({ dateProp: v })}
            />
          )}
        </>
      )}
    </Popover>
  );
}

// ---------------------------------------------------------------------------
// Property visibility: shown and hidden properties, eye toggles, drag to reorder.

function PropertyVisibility({ dbId, schema, view, anchor, onClose }: { dbId: string; schema: DatabaseSchema; view: DatabaseView; anchor: HTMLElement; onClose: () => void }) {
  const [q, setQ] = useState("");
  const all = orderedProps(schema, view);
  const match = (p: PropertyDef) => p.name.toLowerCase().includes(q.trim().toLowerCase());
  // Cards can hide their name (board and gallery); other layouts always show it.
  const cards = view.type === "board" || view.type === "gallery";
  const isShown = (p: PropertyDef) => (p.id === TITLE_PROP_ID && !cards) || !view.hidden.includes(p.id);
  const shown = all.filter((p) => isShown(p) && match(p));
  const hidden = all.filter((p) => !isShown(p) && match(p));
  const toggle = (p: PropertyDef) =>
    updateView(dbId, view.id, (v) => ({ hidden: v.hidden.includes(p.id) ? v.hidden.filter((h) => h !== p.id) : [...v.hidden, p.id] }));

  // Drag by the handle: the dragged property and where it would go (before or after another one).
  const [drag, setDrag] = useState<{ id: string; over: string | null; after: boolean } | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const startDrag = (id: string) => (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).focus({ preventScroll: true });
    let cur: { id: string; over: string | null; after: boolean } = { id, over: null, after: false };
    setDrag(cur);
    const onMove = (ev: PointerEvent) => {
      const rows = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-prop]") ?? [])];
      let over: string | null = null;
      let after = false;
      for (const r of rows) {
        const b = r.getBoundingClientRect();
        if (ev.clientY >= b.top && ev.clientY < b.bottom) {
          over = r.dataset.prop!;
          after = ev.clientY > b.top + b.height / 2;
        }
      }
      if (!over && rows.length) {
        const last = rows[rows.length - 1].getBoundingClientRect();
        if (ev.clientY >= last.bottom) (over = rows[rows.length - 1].dataset.prop!), (after = true);
      }
      if (over !== cur.over || after !== cur.after) setDrag((cur = { id, over, after }));
    };
    const onUp = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      setDrag(null);
      if (!cur.over || cur.over === id || ev.type === "pointercancel") return;
      const ids = all
        .map((p) => p.id)
        .filter((x) => x !== id);
      const at = ids.indexOf(cur.over);
      if (at < 0) return;
      ids.splice(cur.after ? at + 1 : at, 0, id);
      if (!ids.every((id, i) => id === all[i].id)) updateView(dbId, view.id, { order: ids });
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const row = (p: PropertyDef) => {
    const isTitle = p.id === TITLE_PROP_ID && !cards;
    const on = isShown(p);
    const mark = drag && drag.over === p.id && drag.id !== p.id ? (drag.after ? "lit-drop-after" : "lit-drop-before") : "";
    return (
      <div key={p.id} data-prop={p.id} className={`lit-db-visrow ${drag?.id === p.id ? "lit-dragging" : ""} ${mark}`}>
        <span className="lit-db-vis-handle" tabIndex={-1} title="Drag to reorder" aria-label={`Reorder ${p.name}`} onPointerDown={startDrag(p.id)}>
          <DI.Handle size={14} />
        </span>
        <span className="lit-menu-icon">
          <PropIcon type={p.type} title={p.id === TITLE_PROP_ID} />
        </span>
        <span className="lit-db-visrow-name">{p.name}</span>
        <button
          className={`lit-db-mini-btn lit-db-vis-eye ${isTitle ? "lit-disabled" : ""}`}
          aria-label={on ? `Hide ${p.name}` : `Show ${p.name}`}
          title={isTitle ? "The title is always shown" : on ? "Hide" : "Show"}
          disabled={isTitle}
          onClick={() => toggle(p)}
        >
          {on ? <DI.Eye size={14} /> : <DI.EyeOff size={14} />}
        </button>
      </div>
    );
  };

  return (
    <Popover anchor={anchor} placement="right-start" onClose={onClose} width={290}>
      <div className="lit-menu-label-row">Property visibility</div>
      <div className="lit-db-menu-input">
        <input className="lit-input" autoFocus={!isPhone()} placeholder="Search for a property..." value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <div ref={listRef} className="lit-db-vislist">
        {shown.length > 0 && (
          <div className="lit-db-vis-section">
            <div className="lit-menu-label-row lit-db-vis-head">
              <span>Shown in {view.name}</span>
              <button
                className="lit-db-linkbtn"
                onClick={() => updateView(dbId, view.id, { hidden: schema.properties.filter((p) => p.id !== TITLE_PROP_ID).map((p) => p.id) })}
              >
                Hide all
              </button>
            </div>
            {shown.map(row)}
          </div>
        )}
        {hidden.length > 0 && (
          <div className="lit-db-vis-section">
            <div className="lit-menu-label-row lit-db-vis-head">
              <span>Hidden in {view.name}</span>
              <button className="lit-db-linkbtn" onClick={() => updateView(dbId, view.id, { hidden: [] })}>
                Show all
              </button>
            </div>
            {hidden.map(row)}
          </div>
        )}
        {!shown.length && !hidden.length && <div className="lit-db-pickempty">No properties</div>}
      </div>
    </Popover>
  );
}

// ---------------------------------------------------------------------------
// Conditional color

const RULE_COLORS = COLORS.filter((c) => c !== "default");

function defaultOp(prop: PropertyDef): FilterOp {
  const ops = filterOps(prop.type, prop.id === TITLE_PROP_ID);
  return ops.includes("contains") && ["text", "url", "email", "phone"].includes(prop.type) ? "contains" : ops[0];
}

function ColorRules({ dbId, schema, view, anchor, onClose }: { dbId: string; schema: DatabaseSchema; view: DatabaseView; anchor: HTMLElement; onClose: () => void }) {
  const rules = (view.colors ?? []).filter((r) => propOf(schema, r.filter.propId));
  const [picking, setPicking] = useState<HTMLElement | null>(null);
  const [editing, setEditing] = useState<{ id: string; el: HTMLElement } | null>(null);
  const addRule = (p: PropertyDef) => {
    const rule: ColorRule = {
      id: newId(),
      filter: { propId: p.id, op: defaultOp(p), ...(p.type === "checkbox" ? { value: true } : {}) },
      color: "red",
      apply: "row",
    };
    updateView(dbId, view.id, (v) => ({ colors: [...(v.colors ?? []), rule] }));
    setPicking(null);
    // Open the new rule's editor once its row is rendered.
    setTimeout(() => {
      const el = document.querySelector<HTMLElement>(`[data-rule="${rule.id}"]`);
      if (el) setEditing({ id: rule.id, el });
    }, 30);
  };
  const editRule = editing ? rules.find((r) => r.id === editing.id) : undefined;
  const closePicker = useCallback(() => setPicking(null), []);
  const closeEditor = useCallback(() => setEditing(null), []);
  return (
    <Popover focusMenu anchor={anchor} placement="right-start" onClose={onClose} width={300}>
      <div className="lit-menu-label-row">Conditional color</div>
      {rules.map((r) => (
        <RuleRow key={r.id} schema={schema} rule={r} onClick={(el) => setEditing({ id: r.id, el })} />
      ))}
      <button className="lit-menu-item" onClick={(e) => setPicking(e.currentTarget)}>
        <span className="lit-menu-icon">
          <I.Plus />
        </span>
        <span className="lit-menu-label">{rules.length ? "Add another" : "New color setting"}</span>
      </button>
      {picking && <PropertyPicker schema={schema} view={view} anchor={picking} label="Color by" onClose={closePicker} onPick={addRule} />}
      {editing && editRule && <RuleEditor dbId={dbId} schema={schema} view={view} rule={editRule} anchor={editing.el} onClose={closeEditor} />}
    </Popover>
  );
}

function RuleRow({ schema, rule, onClick }: { schema: DatabaseSchema; rule: ColorRule; onClick: (el: HTMLElement) => void }) {
  const prop = propOf(schema, rule.filter.propId)!;
  const text = useFilterText(prop, rule.filter);
  return (
    <button className="lit-menu-item lit-db-rule" data-rule={rule.id} onClick={(e) => onClick(e.currentTarget)}>
      <span className={`lit-db-swatch lit-cc-swatch-${rule.color}`} aria-hidden />
      <span className="lit-menu-label">
        {prop.name}
        {text && <span className="lit-db-rule-text">: {text}</span>}
      </span>
      <span className="lit-db-hint">{rule.apply === "row" ? "Row" : "Property"} ›</span>
    </button>
  );
}

function RuleEditor({
  dbId,
  schema,
  view,
  rule,
  anchor,
  onClose,
}: {
  dbId: string;
  schema: DatabaseSchema;
  view: DatabaseView;
  rule: ColorRule;
  anchor: HTMLElement;
  onClose: () => void;
}) {
  const prop = propOf(schema, rule.filter.propId)!;
  const patch = (fn: (r: ColorRule) => ColorRule) =>
    updateView(dbId, view.id, (v) => ({ colors: (v.colors ?? []).map((r) => (r.id === rule.id ? fn(r) : r)) }));
  const [more, setMore] = useState<HTMLElement | null>(null);
  return (
    <Popover anchor={anchor} placement="right-start" onClose={onClose} width={320} className="lit-db-rule-editor">
      <FilterValueEditor
        schema={schema}
        prop={prop}
        filter={rule.filter}
        onChange={(p) => patch((r) => ({ ...r, filter: { ...r.filter, ...p } }))}
        actions={
          <button className="lit-db-mini-btn" aria-label="More actions" onClick={(e) => setMore(e.currentTarget)}>
            <I.Dots size={14} />
          </button>
        }
      />
      <div className="lit-db-rule-opts">
        <label className="lit-db-rule-opt">
          <span>Color</span>
          <Dropdown<SelectColor>
            variant="box"
            label="Color"
            value={rule.color}
            options={RULE_COLORS.map((c) => ({ value: c, label: COLOR_LABEL[c], icon: <span className={`lit-db-swatch lit-cc-swatch-${c}`} /> }))}
            onChange={(c) => patch((r) => ({ ...r, color: c }))}
          />
        </label>
        <label className="lit-db-rule-opt">
          <span>Apply to</span>
          <Dropdown<"row" | "property">
            variant="box"
            label="Apply to"
            value={rule.apply}
            options={[
              { value: "row", label: "Row" },
              { value: "property", label: prop.name },
            ]}
            onChange={(a) => patch((r) => ({ ...r, apply: a }))}
          />
        </label>
      </div>
      {more && (
        <Popover focusMenu anchor={more} onClose={() => setMore(null)} width={200}>
          <MenuItem
            icon={<I.Trash />}
            danger
            label="Delete color setting"
            onClick={() => {
              updateView(dbId, view.id, (v) => ({ colors: (v.colors ?? []).filter((r) => r.id !== rule.id) }));
              setMore(null);
              onClose();
            }}
          />
        </Popover>
      )}
    </Popover>
  );
}

type ArchivedProperty = Pick<PropertyDef, "id" | "name" | "type"> & { createdAt: number; deleted: boolean };

function RestoreProperties({ dbId, anchor, onClose }: { dbId: string; anchor: HTMLElement; onClose: () => void }) {
  const path = `databases/${dbId}/property-history`;
  const history = useQuery({
    queryKey: ["property-history", dbId],
    queryFn: () => api<ArchivedProperty[]>(path),
    gcTime: 0,
  });
  const [busy, setBusy] = useState(false);
  async function restore(id: string) {
    if (busy) return;
    setBusy(true);
    try {
      const prop = await api<PropertyDef>(`${path}/${id}/restore`, { method: "POST" });
      void queryClient.invalidateQueries({ queryKey: keys.database(dbId) });
      void queryClient.invalidateQueries({ queryKey: ["page"] });
      toast(`Restored “${prop.name}”`);
      onClose();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not restore property");
      void history.refetch();
    } finally {
      setBusy(false);
    }
  }
  return (
    <Popover focusMenu anchor={anchor} placement="right-start" width={335} onClose={onClose}>
      <div className="lit-db-panel-head">Restore properties</div>
      <div className="lit-db-recovery-note">Restore a deleted or changed property from the last 30 days as a separate column.</div>
      {history.isPending && <div className="lit-db-pickempty">Loading…</div>}
      {history.isError && <MenuItem label="Could not load properties. Retry" onClick={() => void history.refetch()} />}
      {history.data?.length === 0 && <div className="lit-db-pickempty">No properties to restore</div>}
      {history.data?.map(p => (
        <MenuItem key={p.id} icon={<PropIcon type={p.type} />} label={<>
          {p.name}<small className="lit-db-recovery-date">{p.deleted ? "Deleted" : "Changed"} · {new Date(p.createdAt).toLocaleString()}</small>
        </>} hint={<I.Restore />}
          onClick={() => void restore(p.id)} />
      ))}
    </Popover>
  );
}
