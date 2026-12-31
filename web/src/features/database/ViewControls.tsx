// Filter and sort controls: the chips row, the filter editor, the sort menu and the property picker.
import { calendarDay } from "../../../../shared/calendar";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import "./filters.css";
import { MenuDivider, MenuItem, Popover } from "../../components/Popover";
import { I } from "../../components/Icons";
import { useBootstrap, useUsers } from "../../lib/api";
import { useDeferredSave } from "../../lib/saveTracker";
import { isPhone } from "../../lib/phone";
import {
  TITLE_PROP_ID,
  type DatabaseSchema,
  type DatabaseView,
  type FilterGroup,
  type FilterOp,
  type PropValue,
  type PropertyDef,
  type ViewFilter,
} from "../../../../shared/types";
import {
  countRules,
  filterOps,
  isFilterGroup,
  filterValues,
  formatDate,
  isSelectType,
  opLabel,
  opNeedsValue,
  orderedProps,
  parseRelative,
  RELATIVE_DAY_LABEL,
  RELATIVE_DAYS,
  STATUS_GROUPS,
  statusGroups,
  statusGroupOf,
  toISODate,
  type RelDir,
  type RelUnit,
} from "./model";
import { updateView } from "./data";
import { DI, PropIcon } from "./icons";
import { Avatar, Tag, useRelationRows } from "./cells";
import { Dropdown } from "./Dropdown";

const propOf = (schema: DatabaseSchema, id: string) => schema.properties.find((p) => p.id === id);
const DATE_TYPES = ["date", "created_time", "last_edited_time"];
const PERSON_TYPES = ["person", "created_by", "last_edited_by"];
const isBlank = (v: PropValue | undefined) => v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length);

/** Text filters start at "contains", checkbox filters at "Is Checked" and other types at their first operator. */
function newFilter(prop: PropertyDef): ViewFilter {
  if (prop.type === "checkbox") return { propId: prop.id, op: "is", value: true };
  const ops = filterOps(prop.type, prop.id === TITLE_PROP_ID);
  const op = ops.includes("contains") && ["text", "url", "email", "phone"].includes(prop.type) ? "contains" : ops[0];
  return { propId: prop.id, op };
}

/** `openFilter` value that opens the advanced filter's panel instead of a chip's editor. */
export const ADVANCED = -1;

export function addFilter(dbId: string, view: DatabaseView, prop: PropertyDef): number {
  const f = newFilter(prop);
  updateView(dbId, view.id, (v) => ({ filters: [...v.filters, f] }));
  return view.filters.length;
}

/** A filter that filters something (an operator without a value, or a value). */
export const filterActive = (f: ViewFilter) => !opNeedsValue(f.op) || !isBlank(f.value);

// ---------------------------------------------------------------------------
// Chips row under the toolbar

export function FilterBar({
  dbId,
  schema,
  view,
  openFilter,
  setOpenFilter,
  sortRef,
  sortOpen,
  openSort,
}: {
  dbId: string;
  schema: DatabaseSchema;
  view: DatabaseView;
  openFilter: number | null;
  setOpenFilter: (i: number | null) => void;
  sortRef: (button: HTMLButtonElement | null) => void;
  sortOpen: boolean;
  openSort: (button: HTMLButtonElement) => void;
}) {
  const chipRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [addAnchor, setAddAnchor] = useState<HTMLElement | null>(null);
  // The chip of a just-added filter only exists after render, so resolve the anchor in an effect.
  const [filterAnchor, setFilterAnchor] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    setFilterAnchor(openFilter === null ? null : chipRefs.current[openFilter] ?? null);
  }, [openFilter, view.filters.length]);

  // The advanced filter's panel; its chip may only exist after the render that adds it.
  const advRef = useRef<HTMLButtonElement | null>(null);
  const advOpen = openFilter === ADVANCED;
  const setAdvOpen = (open: boolean) => setOpenFilter(open ? ADVANCED : null);
  // A stable close: Popover re-subscribes its Escape listener when onClose changes, and the panel's
  // listener must stay ahead of its nested menus' so one Escape closes only the topmost.
  const setOpenRef = useRef(setOpenFilter);
  setOpenRef.current = setOpenFilter;
  const closeAdv = useCallback(() => setOpenRef.current(null), []);
  const [advAnchor, setAdvAnchor] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    setAdvAnchor(advOpen ? advRef.current : null);
  }, [advOpen, !!view.advanced]);
  const rules = countRules(view.advanced);

  const sorts = view.sorts.filter((s) => propOf(schema, s.propId));
  return (
    <div className="lit-db-filterbar">
      {sorts.length > 0 && (
        <button ref={sortRef} className="lit-db-chip lit-db-chip-active lit-db-sort-chip" aria-expanded={sortOpen} onClick={(e) => openSort(e.currentTarget)}
          title={sorts.length === 1 ? (sorts[0].dir === "asc" ? "Ascending" : "Descending") : "Edit sorts"}>
          {sorts.length > 1 ? <DI.Sort size={16} /> : sorts[0].dir === "asc" ? <DI.ArrowUp size={16} /> : <DI.ArrowDown size={16} />}
          <span className="lit-db-chip-label">{sorts.length === 1 ? propOf(schema, sorts[0].propId)!.name : `${sorts.length} sorts`}</span>
          <I.ChevronDown size={12} />
        </button>
      )}
      {sorts.length > 0 && <span className="lit-db-chip-sep" />}
      {view.filters.map((f, i) => {
        const prop = propOf(schema, f.propId);
        if (!prop) return null;
        return (
          <button
            key={i}
            ref={(el) => {
              chipRefs.current[i] = el;
            }}
            className={`lit-db-chip ${filterActive(f) ? "lit-db-chip-active" : ""}`}
            aria-expanded={openFilter === i}
            onClick={() => setOpenFilter(i)}
          >
            <PropIcon type={prop.type} title={prop.id === TITLE_PROP_ID} size={16} />
            <FilterChipLabel prop={prop} filter={f} />
            <I.ChevronDown size={12} />
          </button>
        );
      })}
      {view.advanced && (
        <button
          ref={advRef}
          className={`lit-db-chip lit-db-chip-adv ${rules ? "lit-db-chip-active" : ""}`}
          aria-expanded={advOpen}
          onClick={() => setAdvOpen(true)}
        >
          <DI.Filter size={14} />
          <span className="lit-db-chip-label">
            {rules} {rules === 1 ? "rule" : "rules"}
          </span>
          <I.ChevronDown size={12} />
        </button>
      )}
      <button className="lit-db-chip lit-db-chip-add" aria-label="Add filter" aria-expanded={!!addAnchor} onClick={(e) => setAddAnchor(e.currentTarget)}>
        <I.Plus size={14} />
        <span>Filter</span>
      </button>
      {openFilter !== null && view.filters[openFilter] && filterAnchor && (
        <FilterEditor
          dbId={dbId}
          schema={schema}
          view={view}
          index={openFilter}
          anchor={filterAnchor}
          onClose={() => setOpenFilter(null)}
          onToAdvanced={() => setAdvOpen(true)}
        />
      )}
      {advOpen && view.advanced && advAnchor && (
        <AdvancedFilterPanel dbId={dbId} schema={schema} view={view} anchor={advAnchor} onClose={closeAdv} />
      )}
      {addAnchor && (
        <PropertyPicker
          schema={schema}
          view={view}
          anchor={addAnchor}
          onClose={() => setAddAnchor(null)}
          onPick={(p) => {
            setAddAnchor(null);
            setOpenFilter(addFilter(dbId, view, p));
          }}
          footer={
            <>
              <MenuDivider />
              <MenuItem
                icon={<I.Plus />}
                label="Add advanced filter"
                onClick={() => {
                  setAddAnchor(null);
                  addAdvancedRule(dbId, schema, view);
                  setAdvOpen(true);
                }}
              />
            </>
          }
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Advanced filter: rules joined by And / Or, groups nested up to 3 levels

const MAX_DEPTH = 3;
const EMPTY_GROUP: FilterGroup = { op: "and", items: [] };

/** New rules default to the title property. */
function newRule(schema: DatabaseSchema, view: DatabaseView): ViewFilter {
  const p = orderedProps(schema, view)[0] ?? schema.properties[0];
  return newFilter(p);
}

/** Apply `fn` to the group at `path` (indexes of nested groups from the top). */
function editAt(g: FilterGroup, path: number[], fn: (g: FilterGroup) => FilterGroup): FilterGroup {
  if (!path.length) return fn(g);
  const [i, ...rest] = path;
  return { ...g, items: g.items.map((x, j) => (j === i && isFilterGroup(x) ? editAt(x, rest, fn) : x)) };
}

function setAdvanced(dbId: string, view: DatabaseView, fn: (g: FilterGroup | undefined) => FilterGroup | undefined) {
  return updateView(dbId, view.id, (v) => ({ advanced: fn(v.advanced) }));
}

/** "Add advanced filter": start one with a rule, or add a rule to the existing one. */
export function addAdvancedRule(dbId: string, schema: DatabaseSchema, view: DatabaseView, rule?: ViewFilter) {
  const r = rule ?? newRule(schema, view);
  return setAdvanced(dbId, view, (g) => ({ ...(g ?? EMPTY_GROUP), items: [...(g ?? EMPTY_GROUP).items, r] }));
}

function AdvancedFilterPanel({
  dbId,
  schema,
  view,
  anchor,
  onClose,
}: {
  dbId: string;
  schema: DatabaseSchema;
  view: DatabaseView;
  anchor: HTMLElement;
  onClose: () => void;
}) {
  const g = view.advanced ?? EMPTY_GROUP;
  const edit = (path: number[], fn: (g: FilterGroup) => FilterGroup) => setAdvanced(dbId, view, (a) => editAt(a ?? EMPTY_GROUP, path, fn));
  return (
    <Popover anchor={anchor} onClose={onClose} width={640} className="lit-db-advpop">
      <div className="lit-db-adv" role="group" aria-label="Advanced filter">
        <GroupRows schema={schema} view={view} group={g} path={[]} depth={1} edit={edit} />
        <AddRule schema={schema} view={view} path={[]} depth={1} edit={edit} />
      </div>
      <MenuDivider />
      <MenuItem
        icon={<I.Trash />}
        label="Delete filter"
        danger
        onClick={() => {
          setAdvanced(dbId, view, () => undefined);
          onClose();
        }}
      />
    </Popover>
  );
}

type EditGroup = (path: number[], fn: (g: FilterGroup) => FilterGroup) => void;

function GroupRows({ schema, view, group, path, depth, edit }: { schema: DatabaseSchema; view: DatabaseView; group: FilterGroup; path: number[]; depth: number; edit: EditGroup }) {
  const word = group.op === "and" ? "And" : "Or";
  const setItem = (i: number, item: ViewFilter | FilterGroup | null, extra?: ViewFilter | FilterGroup) =>
    edit(path, (g) => {
      const items = [...g.items];
      if (item === null) items.splice(i, 1);
      else items.splice(i, 1, item, ...(extra ? [extra] : []));
      return { ...g, items };
    });
  if (!group.items.length) return <div className="lit-db-adv-empty">{depth === 1 ? "No filter rules yet" : "Empty filter group"}</div>;
  return (
    <>
      {group.items.map((item, i) => (
        <div key={i} className="lit-db-adv-row" data-depth={depth}>
          <div className="lit-db-adv-conj">
            {i === 0 ? (
              "Where"
            ) : i === 1 ? (
              <Dropdown
                variant="box"
                label="And or Or"
                value={group.op}
                options={[
                  { value: "and", label: "And" },
                  { value: "or", label: "Or" },
                ]}
                onChange={(op) => edit(path, (g) => ({ ...g, op }))}
                width={120}
              />
            ) : (
              word
            )}
          </div>
          {isFilterGroup(item) ? (
            <div className="lit-db-adv-group">
              <div className="lit-db-adv-group-body">
                <GroupRows schema={schema} view={view} group={item} path={[...path, i]} depth={depth + 1} edit={edit} />
                <AddRule schema={schema} view={view} path={[...path, i]} depth={depth + 1} edit={edit} />
              </div>
              <RowMenuButton
                items={[
                  { label: "Delete filter group", danger: true, icon: <I.Trash />, run: () => setItem(i, null) },
                  { label: "Duplicate filter group", icon: <DI.Duplicate />, run: () => setItem(i, item, structuredClone(item)) },
                ]}
              />
            </div>
          ) : (
            <RuleRow
              key={`${i}:${item.propId}:${item.op}`}
              schema={schema}
              view={view}
              rule={item}
              onChange={(r) => setItem(i, r)}
              menu={[
                { label: "Delete filter", danger: true, icon: <I.Trash />, run: () => setItem(i, null) },
                { label: "Duplicate filter", icon: <DI.Duplicate />, run: () => setItem(i, item, { ...item }) },
                ...(depth < MAX_DEPTH ? [{ label: "Turn into filter group", icon: <DI.Group />, run: () => setItem(i, { op: "and" as const, items: [item] }) }] : []),
              ]}
            />
          )}
        </div>
      ))}
    </>
  );
}

type MenuEntry = { label: string; icon: ReactNode; danger?: boolean; run: () => void };

function RowMenuButton({ items }: { items: MenuEntry[] }) {
  const [el, setEl] = useState<HTMLElement | null>(null);
  return (
    <>
      <button className="lit-db-mini-btn lit-db-adv-more" title="More actions" aria-label="More actions" onClick={(e) => setEl(e.currentTarget)}>
        <I.Dots size={14} />
      </button>
      {el && (
        <Popover anchor={el} onClose={() => setEl(null)} width={220}>
          {items.map((it) => (
            <MenuItem
              key={it.label}
              icon={it.icon}
              label={it.label}
              danger={it.danger}
              onClick={() => {
                setEl(null);
                it.run();
              }}
            />
          ))}
        </Popover>
      )}
    </>
  );
}

/** "+ Add filter rule": a menu with "Add filter rule" and, while groups can nest deeper, "Add filter group". */
function AddRule({ schema, view, path, depth, edit }: { schema: DatabaseSchema; view: DatabaseView; path: number[]; depth: number; edit: EditGroup }) {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const add = (item: ViewFilter | FilterGroup) => edit(path, (g) => ({ ...g, items: [...g.items, item] }));
  return (
    <>
      <button className="lit-db-adv-add" onClick={(e) => setEl(e.currentTarget)}>
        <I.Plus size={14} />
        <span>Add filter rule</span>
        <I.ChevronDown size={12} />
      </button>
      {el && (
        <Popover anchor={el} onClose={() => setEl(null)} width={260}>
          <MenuItem
            icon={<I.Plus />}
            label="Add filter rule"
            onClick={() => {
              setEl(null);
              add(newRule(schema, view));
            }}
          />
          {depth < MAX_DEPTH && (
            <MenuItem
              icon={<DI.Group />}
              label="Add filter group"
              onClick={() => {
                setEl(null);
                add({ op: "and", items: [newRule(schema, view)] });
              }}
            />
          )}
        </Popover>
      )}
    </>
  );
}

/** One rule: property, operator, value and its "•••". */
function RuleRow({ schema, view, rule, onChange, menu }: { schema: DatabaseSchema; view: DatabaseView; rule: ViewFilter; onChange: (r: ViewFilter) => void; menu: MenuEntry[] }) {
  const prop = propOf(schema, rule.propId);
  const [valueEl, setValueEl] = useState<HTMLElement | null>(null);
  // The latest rule sent: a second change can come before the view re-renders with the first.
  const latest = useRef(rule);
  useEffect(() => {
    latest.current = rule;
  }, [rule]);
  const set = (patch: Partial<ViewFilter>) => {
    const n = { ...latest.current, ...patch };
    if ("value" in patch && patch.value === undefined) delete n.value;
    latest.current = n;
    onChange(n);
  };
  const text = useFilterText(prop ?? schema.properties[0], rule);
  if (!prop) return null;
  const ops = filterOps(prop.type, prop.id === TITLE_PROP_ID);
  const op = prop.type === "checkbox" && (rule.op === "is_checked" || rule.op === "is_not_checked") ? "is" : rule.op;
  const checkValue = rule.op === "is_not_checked" ? false : rule.value !== false;
  const inline = !DATE_TYPES.includes(prop.type) && !isSelectType(prop.type) && !PERSON_TYPES.includes(prop.type) && prop.type !== "relation";
  let value: ReactNode = <span className="lit-db-adv-value lit-db-adv-novalue" />;
  if (prop.type === "checkbox")
    value = (
      <Dropdown
        variant="box"
        label="Value"
        className="lit-db-adv-value"
        value={checkValue ? "checked" : "unchecked"}
        options={[
          { value: "checked", label: "Checked" },
          { value: "unchecked", label: "Unchecked" },
        ]}
        onChange={(v) => set({ op, value: v === "checked" })}
      />
    );
  else if (opNeedsValue(rule.op) && inline)
    value = (
      <span className="lit-db-adv-value">
        <DebouncedInput
          autoFocus={false}
          type={prop.type === "number" ? "number" : "text"}
          value={isBlank(rule.value) ? "" : String(rule.value)}
          onChange={(s) => set({ value: s === "" ? undefined : prop.type === "number" ? Number(s) : s })}
        />
      </span>
    );
  else if (opNeedsValue(rule.op))
    value = (
      <button className="lit-dd lit-dd-box lit-db-adv-value" aria-label="Value" onClick={(e) => setValueEl(e.currentTarget)}>
        <span className={`lit-dd-value ${text ? "" : "lit-db-adv-placeholder"}`}>{text || "Value"}</span>
        <I.ChevronDown size={12} />
      </button>
    );
  return (
    <div className="lit-db-adv-rule">
      <Dropdown
        variant="box"
        label="Property"
        className="lit-db-adv-prop"
        value={prop.id}
        options={orderedProps(schema, view).map((p) => ({ value: p.id, label: p.name, icon: <PropIcon type={p.type} title={p.id === TITLE_PROP_ID} size={14} /> }))}
        onChange={(id) => {
          const p = propOf(schema, id);
          if (p) onChange(newFilter(p));
        }}
      />
      <Dropdown
        variant="box"
        label="Operator"
        className="lit-db-adv-op"
        value={op}
        options={ops.map((o) => ({ value: o, label: opLabel(o, prop.type) }))}
        onChange={(o) => set(prop.type === "checkbox" ? { op: o, value: checkValue } : valueForOp(prop, latest.current, o))}
      />
      {value}
      <RowMenuButton items={menu} />
      {valueEl && (
        <Popover anchor={valueEl} onClose={() => setValueEl(null)} width={prop.type === "status" ? 264 : 300} className="lit-db-filterpop">
          <FilterValue prop={prop} filter={rule} onChange={set} />
        </Popover>
      )}
    </div>
  );
}

const UNIT_LABEL: Record<RelUnit, string> = { day: "day", week: "week", month: "month", year: "year" };
const DIR_LABEL: Record<RelDir, string> = { past: "Past", next: "Next", this: "This" };

/** "Past 2 weeks", "Next day", "This month". */
export function relativeText(v: unknown): string {
  const r = parseRelative(v);
  if (!r) return "";
  if (r.dir === "this") return `This ${UNIT_LABEL[r.unit]}`;
  return `${DIR_LABEL[r.dir]} ${r.n} ${UNIT_LABEL[r.unit]}${r.n === 1 ? "" : "s"}`;
}

/** A date filter value as text: "Today", "One week ago", "December 14, 2026". */
export function dayText(v: unknown): string {
  if (typeof v !== "string" || !v) return "";
  if (v in RELATIVE_DAY_LABEL) return RELATIVE_DAY_LABEL[v as keyof typeof RELATIVE_DAY_LABEL];
  return formatDate(v.slice(0, 10));
}

/** The chip text after "Property: ". */
export function useFilterText(prop: PropertyDef, f: ViewFilter): string {
  const users = useUsers();
  const rel = useRelationRows(prop);
  if (f.op === "is_empty") return "Is empty";
  if (f.op === "is_not_empty") return "Is not empty";
  if (f.op === "is_checked") return "Checked";
  if (f.op === "is_not_checked") return "Unchecked";
  if (prop.type === "checkbox") return (f.op === "is") === (f.value !== false) ? "Checked" : "Unchecked";
  const v = f.value;
  if (isBlank(v)) return "";
  let label: string;
  if (DATE_TYPES.includes(prop.type)) {
    if (f.op === "relative") return relativeText(v);
    if (f.op === "between") {
      const o = typeof v === "object" && !Array.isArray(v) ? (v as { start?: string; end?: string }) : null;
      return `${dayText(o?.start) || "..."} → ${dayText(o?.end) || "..."}`;
    }
    label = dayText(v);
  } else if (isSelectType(prop.type)) {
    const values = filterValues(v);
    label = values
      .map((id) => {
        if (id.startsWith("group:")) return STATUS_GROUPS.find((g) => `group:${g.id}` === id)?.name;
        const option = prop.options?.find((o) => o.id === id);
        if (prop.type === "status" && option && values.includes(`group:${statusGroupOf(option)}`)) return;
        return option?.name;
      })
      .filter(Boolean)
      .join(", ");
  } else if (PERSON_TYPES.includes(prop.type)) {
    label = filterValues(v)
      .map((id) => (id === "me" ? "Me" : users.find((u) => u.id === id)?.name))
      .filter(Boolean)
      .join(", ");
  } else if (prop.type === "relation") {
    label = filterValues(v)
      .map((id) => rel.find((r) => r.id === id)?.title || "Untitled")
      .join(", ");
  } else label = String(v);
  if (!label) return "";
  const prefix: Partial<Record<FilterOp, string>> =
    prop.type === "number"
      ? { is_not: "≠ ", gt: "> ", lt: "< ", gte: "≥ ", lte: "≤ " }
      : {
          is_not: "Not ",
          does_not_contain: "Not ",
          starts_with: "Starts with ",
          ends_with: "Ends with ",
          before: "Before ",
          after: "After ",
          on_or_before: "On or before ",
          on_or_after: "On or after ",
        };
  return (prefix[f.op] ?? "") + label;
}

function FilterChipLabel({ prop, filter }: { prop: PropertyDef; filter: ViewFilter }) {
  const text = useFilterText(prop, filter);
  return (
    <span className="lit-db-chip-label">
      {prop.name}
      {text && <span className="lit-db-chip-value">: {text}</span>}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Filter editor

function FilterEditor({
  dbId,
  schema,
  view,
  index,
  anchor,
  onClose,
  onToAdvanced,
}: {
  dbId: string;
  schema: DatabaseSchema;
  view: DatabaseView;
  index: number;
  anchor: HTMLElement;
  onClose: () => void;
  /** After "Add to advanced filter": open the advanced filter. */
  onToAdvanced?: () => void;
}) {
  const f = view.filters[index];
  const prop = propOf(schema, f.propId)!;
  const [more, setMore] = useState<HTMLElement | null>(null);
  const set = (patch: Partial<ViewFilter>) =>
    updateView(dbId, view.id, (v) => ({
      filters: v.filters.map((x, i) => {
        if (i !== index) return x;
        const n = { ...x, ...patch };
        if ("value" in patch && patch.value === undefined) delete n.value;
        return n;
      }),
    }));
  return (
    <Popover anchor={anchor} onClose={onClose} width={prop.type === "status" ? 264 : 300} className="lit-db-filterpop">
      <FilterValueEditor
        schema={schema}
        prop={prop}
        filter={f}
        onChange={set}
        actions={
          <button className="lit-db-mini-btn lit-db-filter-more" title="More actions" aria-label="More actions" onClick={(e) => setMore(e.currentTarget)}>
            <I.Dots size={14} />
          </button>
        }
      />
      {more && (
        <Popover anchor={more} onClose={() => setMore(null)} width={220}>
          <MenuItem
            icon={<DI.Group />}
            label="Add to advanced filter"
            onClick={() => {
              setMore(null);
              // One view change: the rule leaves the chips and joins the advanced filter.
              updateView(dbId, view.id, (v) => {
                const rule = v.filters[index];
                const g = v.advanced ?? EMPTY_GROUP;
                return { filters: v.filters.filter((_, i) => i !== index), advanced: rule ? { ...g, items: [...g.items, rule] } : g };
              });
              onClose();
              onToAdvanced?.();
            }}
          />
          <MenuItem
            icon={<I.Trash />}
            label="Delete filter"
            danger
            onClick={() => {
              setMore(null);
              updateView(dbId, view.id, (v) => ({ filters: v.filters.filter((_, i) => i !== index) }));
              onClose();
            }}
          />
        </Popover>
      )}
    </Popover>
  );
}

/** What an operator change does to the value: date ranges and relative dates have their own shapes. */
function valueForOp(prop: PropertyDef, f: ViewFilter, op: FilterOp): Partial<ViewFilter> {
  if (prop.type === "checkbox") return { op, value: f.value === false ? false : true };
  if (!opNeedsValue(op)) return { op, value: undefined };
  if (DATE_TYPES.includes(prop.type)) {
    const wasRange = f.op === "between" || f.op === "relative";
    if (op === "relative") return { op, value: parseRelative(f.value) ? f.value : "past:1:week" };
    if (op === "between") {
      const start = typeof f.value === "string" && !parseRelative(f.value) ? f.value : undefined;
      return { op, value: start ? { start } : undefined };
    }
    if (wasRange) return { op, value: undefined };
  }
  return { op };
}

/**
 * A filter's operator and value, without the popover around it: "{Property} {operator}", then the
 * value picker. Used by the filter chips, and reusable for rules that need a filter (conditional color).
 */
export function FilterValueEditor({
  schema,
  prop,
  filter: f,
  onChange,
  actions,
}: {
  schema: DatabaseSchema;
  prop: PropertyDef;
  filter: ViewFilter;
  onChange: (patch: Partial<ViewFilter>) => void;
  /** Shown at the right of the header (the filter's "•••"). */
  actions?: ReactNode;
}) {
  void schema;
  const ops = filterOps(prop.type, prop.id === TITLE_PROP_ID);
  const op = prop.type === "checkbox" && (f.op === "is_checked" || f.op === "is_not_checked") ? "is" : f.op;
  const checkValue = f.op === "is_not_checked" ? false : f.value !== false;
  return (
    <div className="lit-db-filter">
      <div className="lit-db-filter-head">
        <span className="lit-db-filter-name">{prop.name}</span>
        <Dropdown
          label="Operator"
          className="lit-db-filter-op"
          value={op}
          options={ops.map((o) => ({ value: o, label: opLabel(o, prop.type) }))}
          onChange={(o) => onChange(prop.type === "checkbox" ? { op: o, value: checkValue } : valueForOp(prop, f, o))}
        />
        {actions && <span className="lit-db-filter-actions">{actions}</span>}
      </div>
      {prop.type === "checkbox" ? (
        <div className="lit-db-filter-row">
          <Dropdown
            variant="box"
            label="Value"
            value={checkValue ? "checked" : "unchecked"}
            options={[
              { value: "checked", label: "Checked" },
              { value: "unchecked", label: "Unchecked" },
            ]}
            onChange={(v) => onChange({ op, value: v === "checked" })}
          />
        </div>
      ) : (
        opNeedsValue(f.op) && <FilterValue prop={prop} filter={f} onChange={onChange} />
      )}
    </div>
  );
}

function FilterValue({ prop, filter: f, onChange }: { prop: PropertyDef; filter: ViewFilter; onChange: (patch: Partial<ViewFilter>) => void }) {
  const range = typeof f.value === "object" && f.value && !Array.isArray(f.value) ? (f.value as { start?: string; end?: string }) : {};
  // The latest range sent: setting the end right after the start must not drop the start.
  const latestRange = useRef(range);
  useEffect(() => {
    latestRange.current = range;
  }, [f.value]); // eslint-disable-line react-hooks/exhaustive-deps
  if (DATE_TYPES.includes(prop.type)) {
    if (f.op === "relative") return <RelativeEditor value={f.value} onChange={(value) => onChange({ value })} />;
    if (f.op === "between") {
      const o = range;
      const put = (k: "start" | "end", d: string | undefined) => {
        const n: { start?: string; end?: string } = { ...latestRange.current, [k]: d };
        latestRange.current = n;
        if (!n.start && !n.end) return onChange({ value: undefined });
        onChange({ value: { start: n.start ?? "", ...(n.end ? { end: n.end } : {}) } });
      };
      return (
        <div className="lit-db-filter-body lit-db-filter-dates">
          <DayEditor value={o.start || undefined} onChange={(d) => put("start", d)} label="Start date" />
          <DayEditor value={o.end || undefined} onChange={(d) => put("end", d)} label="End date" />
        </div>
      );
    }
    return (
      <div className="lit-db-filter-body lit-db-filter-dates">
        <DayEditor value={typeof f.value === "string" ? f.value : undefined} onChange={(value) => onChange({ value })} label="Date" />
      </div>
    );
  }
  if (isSelectType(prop.type) || PERSON_TYPES.includes(prop.type) || prop.type === "relation") return <MultiPick prop={prop} filter={f} onChange={onChange} />;
  return (
    <DebouncedInput
      type={prop.type === "number" ? "number" : "text"}
      value={isBlank(f.value) ? "" : String(f.value)}
      onChange={(s) => onChange({ value: s === "" ? undefined : prop.type === "number" ? Number(s) : s })}
    />
  );
}

type Day = (typeof RELATIVE_DAYS)[number] | "exact";

/** Today, Tomorrow, ..., or Exact date with a date field. */
function DayEditor({ value, onChange, label }: { value: string | undefined; onChange: (v: string | undefined) => void; label: string }) {
  const relative = !!value && (RELATIVE_DAYS as readonly string[]).includes(value);
  const kind: Day = relative ? (value as Day) : "exact";
  return (
    <div className="lit-db-filter-row">
      <Dropdown<Day>
        variant="box"
        label={label}
        className="lit-db-filter-day"
        value={kind}
        options={[...RELATIVE_DAYS.map((d) => ({ value: d as Day, label: RELATIVE_DAY_LABEL[d] })), { value: "exact" as Day, label: "Exact date" }]}
        onChange={(d) => onChange(d === "exact" ? toISODate(calendarDay()) : d)}
      />
      {kind === "exact" && (
        <input
          className="lit-input lit-db-filter-date"
          type="date"
          aria-label={label}
          value={value ? value.slice(0, 10) : ""}
          onChange={(e) => onChange(e.target.value || undefined)}
        />
      )}
    </div>
  );
}

/** Past / Next / This, a number, and day / week / month / year. */
function RelativeEditor({ value, onChange }: { value: PropValue | undefined; onChange: (v: string) => void }) {
  const r = parseRelative(value) ?? { dir: "past" as RelDir, n: 1, unit: "week" as RelUnit };
  const [n, setN] = useState(String(r.n));
  useEffect(() => setN(String(r.n)), [r.n]);
  // The latest value sent: a second change can come before the view re-renders with the first.
  const latest = useRef(r);
  useEffect(() => {
    latest.current = r;
  }, [value]); // eslint-disable-line react-hooks/exhaustive-deps
  const put = (p: Partial<typeof r>) => {
    const x = { ...latest.current, ...p };
    latest.current = x;
    onChange(`${x.dir}:${x.dir === "this" ? 1 : x.n}:${x.unit}`);
  };
  const plural = r.dir !== "this" && r.n !== 1;
  return (
    <div className="lit-db-filter-body">
      <div className="lit-db-filter-row lit-db-filter-rel">
        <Dropdown<RelDir>
          variant="box"
          label="Direction"
          value={r.dir}
          options={(["past", "next", "this"] as RelDir[]).map((d) => ({ value: d, label: DIR_LABEL[d] }))}
          onChange={(dir) => put({ dir })}
          width={120}
        />
        {r.dir !== "this" && (
          <input
            className="lit-input lit-db-filter-num"
            type="number"
            min={1}
            aria-label="Number"
            value={n}
            onChange={(e) => {
              setN(e.target.value);
              const v = parseInt(e.target.value, 10);
              if (v >= 1) put({ n: Math.min(999, v) });
            }}
          />
        )}
        <Dropdown<RelUnit>
          variant="box"
          label="Unit"
          value={r.unit}
          options={(["day", "week", "month", "year"] as RelUnit[]).map((u) => ({ value: u, label: UNIT_LABEL[u] + (plural ? "s" : "") }))}
          onChange={(unit) => put({ unit })}
          width={120}
        />
      </div>
    </div>
  );
}

/** Options, people or pages to pick from; several can be picked (any of them matches). */
function MultiPick({ prop, filter: f, onChange }: { prop: PropertyDef; filter: ViewFilter; onChange: (patch: Partial<ViewFilter>) => void }) {
  const users = useUsers();
  const me = useBootstrap().data?.user;
  const rel = useRelationRows(prop);
  const [q, setQ] = useState("");
  const picked = filterValues(f.value);
  // The latest picks sent: a quick second click can come before the view re-renders with the first.
  const latest = useRef(picked);
  useEffect(() => {
    latest.current = filterValues(f.value);
  }, [f.value]);
  const update = (next: string[]) => {
    latest.current = next;
    onChange({ value: next.length ? next : undefined });
  };
  const query = q.trim().toLowerCase();
  const items = useMemo(() => {
    const out: { id: string; node: ReactNode; text: string; children?: string[]; parent?: string }[] = [];
    if (prop.type === "status") {
      for (const { group, options } of statusGroups(prop)) {
        const id = `group:${group.id}`;
        out.push({
          id, text: group.name, children: options.map(o => o.id),
          node: <span className={`lit-db-filter-group lit-group-${group.id}`}>
            <span aria-hidden>{group.id === "complete" ? <DI.Check size={13} /> : group.id === "in_progress" ? "▶" : null}</span>
            {group.name}
          </span>,
        });
        for (const o of options) out.push({ id: o.id, text: o.name, parent: id, node: <Tag option={o} dot /> });
      }
    } else if (isSelectType(prop.type))
      for (const o of prop.options ?? []) out.push({ id: o.id, text: o.name, node: <Tag option={o} /> });
    else if (PERSON_TYPES.includes(prop.type)) {
      out.push({
        id: "me",
        text: "Me",
        node: (
          <>
            <Avatar user={me} />
            <span className="lit-db-pickrow-title">Me</span>
          </>
        ),
      });
      for (const u of users)
        out.push({
          id: u.id,
          text: u.name,
          node: (
            <>
              <Avatar user={u} />
              <span className="lit-db-pickrow-title">{u.name}</span>
            </>
          ),
        });
    } else for (const r of rel.slice(0, 200)) out.push({ id: r.id, text: r.title || "Untitled", node: <span className="lit-db-pickrow-title">{r.title || "Untitled"}</span> });
    return out;
  }, [prop, users, me, rel]);
  const checked = (item: typeof items[number], values: string[]) => {
    if (values.includes(item.id) || (item.parent && values.includes(item.parent))) return true;
    const count = item.children?.filter(id => values.includes(id)).length;
    if (!count) return false;
    return count === item.children?.length ? true : "mixed";
  };
  const toggle = (item: typeof items[number]) => {
    const cur = latest.current;
    if (item.children) {
      const rest = cur.filter(id => id !== item.id && !item.children?.includes(id));
      update(checked(item, cur) === true ? rest : [...rest, item.id]);
    } else if (item.parent && cur.includes(item.parent)) {
      // Unchecking one member turns a whole-group rule into explicit remaining options.
      const siblings = items.find(i => i.id === item.parent)?.children ?? [];
      update([...cur.filter(id => id !== item.parent && !siblings.includes(id)), ...siblings.filter(id => id !== item.id)]);
    } else update(cur.includes(item.id) ? cur.filter(id => id !== item.id) : [...cur, item.id]);
  };
  const shown = query ? items.filter((i) => i.text.toLowerCase().includes(query)) : items;
  const placeholder = isSelectType(prop.type) ? "Search for an option..." : PERSON_TYPES.includes(prop.type) ? "Search for a person..." : "Search for a page...";
  return (
    <>
      {(prop.type !== "status" || items.length > 10 || q) && (
        <div className="lit-db-menu-input">
          <input className="lit-input" autoFocus={!isPhone()} placeholder={placeholder} value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
      )}
      <div className="lit-db-filter-body">
        {shown.map(it => {
          const state = checked(it, picked);
          return (
            <button key={it.id} type="button" className={`lit-db-pickrow lit-db-filter-option ${it.parent && !query ? "lit-group-member" : ""}`}
              role="checkbox" aria-checked={state} onClick={() => toggle(it)}>
              <span className={`lit-db-filter-check ${state ? "lit-on" : ""}`} aria-hidden>
                {state === "mixed" ? "−" : state && <DI.Check size={12} />}
              </span>
              <span className="lit-db-pickrow-main">{it.node}</span>
            </button>
          );
        })}
        {!shown.length && <div className="lit-db-pickempty">{isSelectType(prop.type) && !items.length ? "No options" : "No results"}</div>}
      </div>
      {picked.length > 0 && (
        <>
          <MenuDivider />
          <MenuItem label="Clear selection" onClick={() => update([])} />
        </>
      )}
    </>
  );
}

function DebouncedInput({ value, onChange, type, autoFocus = true }: { value: string; onChange: (s: string) => void; type: string; autoFocus?: boolean }) {
  const [s, setS] = useState(value);
  const save = useDeferredSave(300);
  useEffect(() => save.flush, [save]);
  return (
    <div className="lit-db-menu-input">
      <input
        className="lit-input"
        autoFocus={autoFocus}
        type={type}
        placeholder="Type a value..."
        value={s}
        onChange={(e) => {
          const nv = e.target.value;
          setS(nv);
          save.schedule(() => onChange(nv));
        }}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------

export function PropertyPicker({
  schema,
  view,
  anchor,
  onClose,
  onPick,
  exclude = [],
  label = "Filter by",
  footer,
}: {
  schema: DatabaseSchema;
  view: DatabaseView;
  anchor: HTMLElement;
  onClose: () => void;
  onPick: (p: PropertyDef) => void;
  exclude?: string[];
  label?: string;
  /** Under the list (the filter picker's "Add advanced filter"). */
  footer?: ReactNode;
}) {
  const [q, setQ] = useState("");
  const props = orderedProps(schema, view).filter((p) => !exclude.includes(p.id) && p.name.toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <Popover anchor={anchor} onClose={onClose} width={240}>
      <div className="lit-db-menu-input">
        <input
          className="lit-input"
          // Phones: the keyboard would cover the list.
          autoFocus={!isPhone()}
          placeholder={`${label}...`}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && props[0] && onPick(props[0])}
        />
      </div>
      {props.map((p) => (
        <MenuItem key={p.id} icon={<PropIcon type={p.type} title={p.id === TITLE_PROP_ID} />} label={p.name} onClick={() => onPick(p)} />
      ))}
      {!props.length && <div className="lit-db-pickempty">No properties</div>}
      {footer}
    </Popover>
  );
}

export function SortMenu({
  dbId,
  schema,
  view,
  anchor,
  returnFocusTo,
  onClose,
}: {
  dbId: string;
  schema: DatabaseSchema;
  view: DatabaseView;
  anchor: HTMLElement;
  returnFocusTo?: HTMLElement;
  onClose: () => void;
}) {
  const [adding, setAdding] = useState<HTMLElement | null>(null);
  const sorts = view.sorts.filter((s) => propOf(schema, s.propId));
  const setSorts = (fn: (s: DatabaseView["sorts"]) => DatabaseView["sorts"]) => updateView(dbId, view.id, (v) => ({ sorts: fn(v.sorts.filter((s) => propOf(schema, s.propId))) }));
  const props = orderedProps(schema, view);
  // Dragging a row by its handle: which row, and the slot it would drop into (0..n).
  const [drag, setDrag] = useState<{ from: number; to: number } | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const startDrag = (from: number) => (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    let cur = { from, to: from };
    setDrag(cur);
    const slotAt = (y: number) => {
      const rows = [...(listRef.current?.querySelectorAll<HTMLElement>(".lit-db-sortrow") ?? [])];
      let slot = 0;
      for (const r of rows) {
        const b = r.getBoundingClientRect();
        if (y > b.top + b.height / 2) slot++;
      }
      return slot;
    };
    const move = (ev: PointerEvent) => {
      const to = slotAt(ev.clientY);
      if (to !== cur.to) setDrag((cur = { from, to }));
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      setDrag(null);
      const { to } = cur;
      if (to === from || to === from + 1) return;
      setSorts((all) => {
        const next = [...all];
        const [m] = next.splice(from, 1);
        next.splice(to > from ? to - 1 : to, 0, m);
        return next;
      });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  if (!sorts.length && !adding) {
    return <PropertyPicker schema={schema} view={view} anchor={anchor} label="Sort by" onClose={onClose} onPick={(p) => setSorts(() => [{ propId: p.id, dir: "asc" }])} />;
  }
  return (
    <Popover anchor={anchor} returnFocusTo={returnFocusTo} onClose={onClose} width={343} className="lit-db-sort-menu">
      <div ref={listRef} className={`lit-db-sortlist ${drag ? "lit-sorting" : ""}`}>
        {sorts.map((s, i) => {
          const type = propOf(schema, s.propId)!.type;
          const [asc, desc] = ["text", "url", "email"].includes(type)
            ? ["Sort A → Z", "Sort Z → A"]
            : DATE_TYPES.includes(type)
              ? ["Oldest first", "Newest first"]
              : ["Ascending", "Descending"];
          const dropClass = drag && drag.to !== drag.from && drag.to !== drag.from + 1 ? (drag.to === i ? "lit-drop-before" : drag.to === i + 1 && i === sorts.length - 1 ? "lit-drop-after" : "") : "";
          return (
            <div key={s.propId} className={`lit-db-sortrow ${drag?.from === i ? "lit-dragging" : ""} ${dropClass}`}>
              <span className="lit-db-sort-handle" title="Drag to reorder" aria-label="Drag to reorder" role="button" onPointerDown={startDrag(i)}>
                <DI.Handle size={14} />
              </span>
              <Dropdown
                variant="box"
                label="Sort property"
                className="lit-db-sort-prop"
                value={s.propId}
                options={props
                  .filter((p) => p.id === s.propId || !sorts.some((x) => x.propId === p.id))
                  .map((p) => ({ value: p.id, label: p.name, icon: <PropIcon type={p.type} title={p.id === TITLE_PROP_ID} size={14} /> }))}
                onChange={(id) => setSorts((all) => all.map((x, j) => (j === i ? { ...x, propId: id } : x)))}
              />
              <Dropdown<"asc" | "desc">
                variant="box"
                label="Sort direction"
                className="lit-db-sort-dir"
                value={s.dir}
                width={140}
                options={[
                  { value: "asc", label: asc },
                  { value: "desc", label: desc },
                ]}
                onChange={(dir) => setSorts((all) => all.map((x, j) => (j === i ? { ...x, dir } : x)))}
              />
              <button className="lit-db-mini-btn" title="Remove sort" aria-label="Remove sort" onClick={() => {
                setSorts((all) => all.filter((_, j) => j !== i));
                if (sorts.length === 1) onClose();
              }}>
                <I.Close size={14} />
              </button>
            </div>
          );
        })}
      </div>
      {sorts.length < props.length && (
        <button className="lit-menu-item" onClick={(e) => setAdding(e.currentTarget)}>
          <span className="lit-menu-icon">
            <I.Plus />
          </span>
          <span className="lit-menu-label">Add sort</span>
        </button>
      )}
      <MenuItem
        icon={<I.Trash />}
        label={sorts.length === 1 ? "Delete sort" : "Delete all sorts"}
        onClick={() => {
          setSorts(() => []);
          onClose();
        }}
      />
      {adding && (
        <PropertyPicker
          schema={schema}
          view={view}
          anchor={adding}
          label="Sort by"
          exclude={sorts.map((s) => s.propId)}
          onClose={() => setAdding(null)}
          onPick={(p) => {
            setSorts((all) => [...all, { propId: p.id, dir: "asc" }]);
            setAdding(null);
          }}
        />
      )}
    </Popover>
  );
}
