// View groups for any groupable property type: one group per option, person,
// distinct value or date bucket, plus a "No {property}" group for empty values.
import { calendarDay } from "../../../../shared/calendar";
import {
  TITLE_PROP_ID,
  type DatabaseSchema,
  type DatabaseView,
  type DateGrouping,
  type Page,
  type PropValue,
  type PropertyDef,
  type SelectColor,
  type SelectOption,
  type User,
} from "../../../../shared/types";
import { between, canGroupBy, formatNumber, getValue, isReadOnly, isSelectType, keepReminder, parseDate, toISODate, UNAVAILABLE_RELATION } from "./model";

type Targets = ReadonlyMap<string, Page>;

export type Group = {
  /** "" is the "No {property}" group. Option id, user id, "true"/"false", text, or a date bucket. */
  key: string;
  label: string;
  color: SelectColor;
  /** Select, multi-select and status groups. */
  option?: SelectOption;
  user?: User;
  /** Sorts groups in their natural order (dates by time, numbers by value). */
  order: number | string;
};

/** Only boards group by default. Other layouts opt in per view. */
export function groupPropOf(schema: DatabaseSchema, view: DatabaseView): PropertyDef | undefined {
  const chosen = schema.properties.find((p) => p.id === view.groupBy);
  if (chosen && canGroupBy(chosen.type)) return chosen;
  if (view.type !== "board") return undefined;
  return schema.properties.find((p) => p.type === "select" || p.type === "status");
}

export const isDateType = (p: PropertyDef) => p.type === "date" || p.type === "created_time" || p.type === "last_edited_time";
const isPersonType = (p: PropertyDef) => p.type === "person" || p.type === "created_by" || p.type === "last_edited_by";
const isTextType = (p: PropertyDef) => p.type === "text" || p.type === "url" || p.type === "email" || p.type === "phone";

/** Group dates relative to today by default. */
export const dateGroupingOf = (view: DatabaseView): DateGrouping => view.dateGrouping ?? "relative";

const DAY = 86400000;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A row's date as a local day, or null. */
function dateOf(row: Page, prop: PropertyDef): Date | null {
  const v = getValue(row, prop);
  if (prop.type === "created_time" || prop.type === "last_edited_time") return typeof v === "number" ? calendarDay(v) : null;
  if (v && typeof v === "object" && !Array.isArray(v) && v.start) {
    const d = parseDate(v.start.slice(0, 10));
    return isNaN(d.getTime()) ? null : d;
  }
  return null;
}

// Relative buckets, in time order. Days outside 30 days group by month.
const RELATIVE: { key: string; label: string; from: number; to: number }[] = [
  { key: "rel:prev30", label: "Previous 30 days", from: -30, to: -8 },
  { key: "rel:prev7", label: "Previous 7 days", from: -7, to: -2 },
  { key: "rel:yesterday", label: "Yesterday", from: -1, to: -1 },
  { key: "rel:today", label: "Today", from: 0, to: 0 },
  { key: "rel:tomorrow", label: "Tomorrow", from: 1, to: 1 },
  { key: "rel:next7", label: "Next 7 days", from: 2, to: 7 },
  { key: "rel:next30", label: "Next 30 days", from: 8, to: 30 },
];

/** The bucket a date falls in: its key, label and time-order position. */
function dateBucket(d: Date, how: DateGrouping): { key: string; label: string; order: number } {
  const ymd = toISODate(d);
  switch (how) {
    case "day":
      return { key: `d:${ymd}`, label: `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`, order: d.getTime() };
    case "week": {
      const s = new Date(d.getFullYear(), d.getMonth(), d.getDate() - d.getDay());
      const e = new Date(s.getFullYear(), s.getMonth(), s.getDate() + 6);
      const label =
        s.getMonth() === e.getMonth()
          ? `${SHORT[s.getMonth()]} ${s.getDate()} - ${e.getDate()}, ${e.getFullYear()}`
          : `${SHORT[s.getMonth()]} ${s.getDate()} - ${SHORT[e.getMonth()]} ${e.getDate()}, ${e.getFullYear()}`;
      return { key: `w:${toISODate(s)}`, label, order: s.getTime() };
    }
    case "month":
      return { key: `m:${ymd.slice(0, 7)}`, label: `${MONTHS[d.getMonth()]} ${d.getFullYear()}`, order: new Date(d.getFullYear(), d.getMonth(), 1).getTime() };
    case "year":
      return { key: `y:${d.getFullYear()}`, label: String(d.getFullYear()), order: new Date(d.getFullYear(), 0, 1).getTime() };
  }
  const today = calendarDay();
  const days = Math.round((d.getTime() - today.getTime()) / DAY);
  const i = RELATIVE.findIndex((b) => days >= b.from && days <= b.to);
  if (i >= 0) return { key: RELATIVE[i].key, label: RELATIVE[i].label, order: today.getTime() + RELATIVE[i].from * DAY };
  // Older or later than 30 days: by month (a month that overlaps the 30 days sorts at its edge).
  const m = dateBucket(d, "month");
  return { ...m, order: days < 0 ? Math.min(m.order, today.getTime() - 31 * DAY) : Math.max(m.order, today.getTime() + 31 * DAY) };
}

/** The keys of the groups a row belongs to ("" for none). Multi-value cells are in several groups. */
export function groupKeysOf(row: Page, prop: PropertyDef, view: DatabaseView, targets?: Targets): string[] {
  const v = getValue(row, prop);
  if (prop.type === "checkbox") return [v === true ? "true" : "false"];
  if (prop.type === "select" || prop.type === "status") {
    return typeof v === "string" && prop.options?.some((o) => o.id === v) ? [v] : [""];
  }
  if (prop.type === "multi_select") {
    const ids = Array.isArray(v) ? v.filter((id) => prop.options?.some((o) => o.id === id)) : [];
    return ids.length ? [...new Set(ids)] : [""];
  }
  if (prop.type === "relation") {
    if (!Array.isArray(v) || !v.length) return [""];
    return [...new Set(v.map(id => targets && !targets.has(id) ? UNAVAILABLE_RELATION : id))];
  }
  if (isPersonType(prop)) {
    const ids = Array.isArray(v) ? v : [];
    return ids.length ? [...new Set(ids)] : [""];
  }
  if (isDateType(prop)) {
    const d = dateOf(row, prop);
    return d ? [dateBucket(d, dateGroupingOf(view)).key] : [""];
  }
  if (prop.type === "number") return typeof v === "number" ? [String(v)] : [""];
  const t = typeof v === "string" ? v.trim() : "";
  return [t];
}

/** Partition after filtering and sorting. A multi-value row can appear in several sections. */
export function rowsByGroup(rows: Page[], prop: PropertyDef | undefined, view: DatabaseView, targets?: Targets) {
  const groups = new Map<string, Page[]>();
  if (prop) for (const row of rows) {
    for (const key of groupKeysOf(row, prop, view, targets)) {
      const list = groups.get(key);
      if (list) list.push(row);
      else groups.set(key, [row]);
    }
  }
  return groups;
}

/** Where the "No ..." group of a select property goes among its options in manual order. */
export function emptyGroupAt(prop: PropertyDef) {
  return Math.min(Math.max(prop.emptyGroupIndex ?? 0, 0), prop.options?.length ?? 0);
}

/**
 * The property change for dragging one group of a select property before or after another, in
 * manual order: the options' order and where "No ..." ("" here) goes. Null if nothing changes.
 */
export function moveGroup(prop: PropertyDef, id: string, over: string, after: boolean): Pick<PropertyDef, "options" | "emptyGroupIndex"> | null {
  const options = prop.options ?? [];
  const keys = options.map((o) => o.id);
  keys.splice(emptyGroupAt(prop), 0, "");
  if (id === over || !keys.includes(id) || !keys.includes(over)) return null;
  const rest = keys.filter((k) => k !== id);
  const at = rest.indexOf(over);
  rest.splice(after ? at + 1 : at, 0, id);
  if (rest.every((k, i) => k === keys[i])) return null;
  const byId = new Map(options.map((o) => [o.id, o]));
  return { options: rest.filter((k) => k).map((k) => byId.get(k)!), emptyGroupIndex: rest.indexOf("") };
}

/** Whether a group can be dragged while the order is manual: an option, or a related page that can be reordered. */
export function movableGroup(g: Group, prop: PropertyDef, targets?: Targets): boolean {
  if (isSelectType(prop.type)) return !!g.option;
  return prop.type === "relation" && !!g.key && !!targets?.has(g.key);
}

/**
 * Relation groups in manual order follow the related rows' order, shared by every view of their
 * database. The position that puts page `id` right before or after `over` there. Null if nothing changes.
 */
export function relationGroupPosition(targets: Targets, id: string, over: string, after: boolean): number | null {
  const moved = targets.get(id);
  const rest = [...targets.values()].filter((r) => r.id !== id).sort((a, b) => a.position - b.position);
  const at = rest.findIndex((r) => r.id === over);
  if (!moved || at < 0) return null;
  const i = after ? at + 1 : at;
  const position = between(rest[i - 1]?.position, rest[i]?.position);
  return position === moved.position ? null : position;
}

/** Every group of the property in natural order, before hiding and sorting. Empty groups of options are included. */
export function allGroups(prop: PropertyDef, rows: Page[], view: DatabaseView, users: User[], targets?: Targets): Group[] {
  const none: Group = { key: "", label: `No ${prop.name}`, color: "default", order: -Infinity };
  if (isSelectType(prop.type)) {
    const opts = prop.options ?? [];
    const groups: Group[] = opts.map((o, i) => ({ key: o.id, label: o.name, color: o.color, option: o, order: i }));
    groups.splice(emptyGroupAt(prop), 0, { ...none, option: { id: "", name: none.label, color: "default" } });
    return groups;
  }
  if (prop.type === "checkbox") {
    return [
      { key: "true", label: "Checked", color: "default", order: 0 },
      { key: "false", label: "Unchecked", color: "default", order: 1 },
    ];
  }
  const seen = new Map<string, Group>();
  for (const r of rows) {
    for (const k of groupKeysOf(r, prop, view, targets)) {
      if (!k || seen.has(k)) continue;
      if (prop.type === "relation") {
        const page = targets?.get(k);
        const label = page ? page.title || "Untitled" : "Unavailable page";
        // Related pages keep the order of their own database's rows; pages the user can't see go last.
        seen.set(k, { key: k, label, color: "default", order: page ? page.position : Infinity });
      } else if (isPersonType(prop)) {
        const u = users.find((x) => x.id === k);
        seen.set(k, { key: k, label: u?.name ?? "Unknown", color: "default", user: u, order: u?.name.toLowerCase() ?? k });
      } else if (isDateType(prop)) {
        const d = dateOf(r, prop)!;
        const b = dateBucket(d, dateGroupingOf(view));
        seen.set(k, { key: k, label: b.label, color: "default", order: b.order });
      } else if (prop.type === "number") {
        seen.set(k, { key: k, label: formatNumber(Number(k), prop.numberFormat, prop.decimals), color: "default", order: Number(k) });
      } else {
        seen.set(k, { key: k, label: k, color: "default", order: k.toLowerCase() });
      }
    }
  }
  const list = [...seen.values()].sort((a, b) =>
    typeof a.order === "number" && typeof b.order === "number" ? a.order - b.order : String(a.order).localeCompare(String(b.order), undefined, { numeric: true }),
  );
  return [none, ...list];
}

/**
 * The view's groups as shown: sorted by view.groupSort ("No ..." goes first when sorted by name and keeps
 * its place when the manual order is reversed), then split into
 * shown and hidden. Empty "No ..." groups of non-select types are left out; view.hideEmptyGroups
 * leaves out every empty group.
 */
export function viewGroups(prop: PropertyDef, rows: Page[], view: DatabaseView, users: User[], byGroup: Map<string, Page[]>, targets?: Targets) {
  let groups = allGroups(prop, rows, view, users, targets);
  // Keep empty "No ..." groups visible for selects so cards can be dropped there.
  groups = groups.filter((g) => g.key !== "" || prop.type === "select" || prop.type === "multi_select" || prop.type === "relation" || byGroup.has(""));
  if (view.groupSort === "alphabetical" || view.groupSort === "reverse") {
    const dir = view.groupSort === "reverse" ? -1 : 1;
    const first = groups.find((g) => g.key === "");
    const rest = groups.filter((g) => g.key !== "");
    rest.sort((a, b) => dir * a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: "base" }));
    groups = first ? [first, ...rest] : rest;
  } else if (view.groupSort === "manual_reverse") {
    const at = groups.findIndex((g) => g.key === "");
    const none = groups[at];
    groups = groups.filter((g) => g.key !== "").reverse();
    if (none) groups.splice(at, 0, none);
  }
  if (view.hideEmptyGroups) groups = groups.filter((g) => byGroup.has(g.key));
  const hiddenKeys = new Set(view.hiddenGroups ?? []);
  return { shown: groups.filter((g) => !hiddenKeys.has(g.key)), hidden: groups.filter((g) => hiddenKeys.has(g.key)) };
}

/** Whether dropping a card on another group can change the row's value. */
export function canSetGroup(prop: PropertyDef, view: DatabaseView): boolean {
  if (isReadOnly(prop.type)) return false;
  if (isDateType(prop)) return prop.type === "date" && dateGroupingOf(view) === "day";
  return true;
}

/**
 * The row change for moving a card from one group to another, or null to leave the value alone.
 * Multi-value cells swap the group it was dragged from for the new one.
 */
export function moveToGroup(row: Page, prop: PropertyDef, view: DatabaseView, from: string, to: string): { title?: string; props?: Record<string, PropValue> } | null {
  if (from === to || !canSetGroup(prop, view)) return null;
  const v = getValue(row, prop);
  let next: PropValue;
  if (prop.type === "select" || prop.type === "status") next = to || null;
  else if (prop.type === "relation") {
    if (from === UNAVAILABLE_RELATION || to === UNAVAILABLE_RELATION) return null;
    // Only change the specific link that was dragged, even for a drop on
    // "No relation". Other links may point at pages the editor cannot see.
    const remaining = Array.isArray(v) ? v.filter(id => id !== from) : [];
    next = to ? [...new Set([...remaining, to])] : remaining;
  } else if (prop.type === "multi_select" || prop.type === "person") {
    const arr = Array.isArray(v) ? v : [];
    if (!to) next = [];
    else next = [...arr.filter((x) => x !== from && x !== to), to];
  } else if (prop.type === "checkbox") next = to === "true";
  else if (prop.type === "number") next = to === "" ? null : Number(to);
  else if (prop.type === "date") {
    const old = v && typeof v === "object" && !Array.isArray(v) ? v : null;
    if (!to) next = null;
    else {
      const day = to.slice(2);
      if (old?.start) {
        const shift = Math.round((parseDate(day).getTime() - parseDate(old.start.slice(0, 10)).getTime()) / DAY);
        const move = (s: string) => toISODate(new Date(parseDate(s.slice(0, 10)).getTime() + shift * DAY + 3600000)) + s.slice(10);
        next = keepReminder(old, old.end ? { start: move(old.start), end: move(old.end) } : { start: move(old.start) });
      } else next = { start: day };
    }
  } else if (isTextType(prop)) next = to;
  else return null;
  if (prop.id === TITLE_PROP_ID) return { title: String(next ?? "") };
  return { props: { [prop.id]: next } };
}

/** The value a new card created in a group gets. */
export function valueForNew(prop: PropertyDef, view: DatabaseView, key: string): PropValue | undefined {
  if (!key || isReadOnly(prop.type)) return undefined;
  if (prop.type === "select" || prop.type === "status") return key;
  if (prop.type === "multi_select" || prop.type === "person" || prop.type === "relation") return [key];
  if (prop.type === "checkbox") return key === "true";
  if (prop.type === "number") return Number(key);
  if (prop.type === "date") return dateGroupingOf(view) === "day" ? { start: key.slice(2) } : undefined;
  if (isTextType(prop) && prop.id !== TITLE_PROP_ID) return key;
  return undefined;
}

/** Defaults for a section's New page action. Never pretend a generated field can be assigned. */
export function groupDefaults(prop: PropertyDef, view: DatabaseView, key: string, defaults: Record<string, PropValue>, me?: string) {
  if (prop.type === "relation" && key === UNAVAILABLE_RELATION) return { allowNew: false, newRowDefaults: defaults };
  if (isReadOnly(prop.type)) {
    const own = isDateType(prop) ? dateBucket(calendarDay(), dateGroupingOf(view)).key : me;
    return { allowNew: key === own, newRowDefaults: defaults };
  }
  if (prop.id === TITLE_PROP_ID) return { newRowTitle: key, newRowDefaults: defaults };

  let value = valueForNew(prop, view, key);
  const initial = defaults[prop.id];
  if (prop.type === "person" || prop.type === "multi_select" || prop.type === "relation") {
    const other = !prop.limitOne && Array.isArray(initial) ? initial : [];
    value = key ? [...new Set([...other, key])] : [];
  } else if (prop.type === "date" && key) {
    // Prefer the filter date, then today. Otherwise use the start of the bucket.
    const how = dateGroupingOf(view);
    const today = calendarDay();
    const preferred = initial && typeof initial === "object" && !Array.isArray(initial) ? parseDate(initial.start) : today;
    const relative = RELATIVE.find((bucket) => bucket.key === key);
    let day = preferred;
    if (dateBucket(day, how).key !== key) {
      if (relative) {
        day = new Date(today.getFullYear(), today.getMonth(), today.getDate() + relative.from);
      } else {
        day = parseDate(key.slice(2) + (key.startsWith("m:") ? "-01" : key.startsWith("y:") ? "-01-01" : ""));
        // A month straddling the end of the relative window starts inside a different bucket.
        if (how === "relative" && dateBucket(day, how).key !== key) day = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 31);
      }
    }
    value = { start: toISODate(day) };
  }
  return { newRowDefaults: { ...defaults, [prop.id]: value ?? null } };
}

/** The "Date by" choices of the Group panel. */
export const DATE_GROUPINGS: { id: DateGrouping; label: string }[] = [
  { id: "relative", label: "Relative" },
  { id: "day", label: "Day" },
  { id: "week", label: "Week" },
  { id: "month", label: "Month" },
  { id: "year", label: "Year" },
];
