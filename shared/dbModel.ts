// Pure helpers for databases: property metadata, value formatting, filtering, sorting.
import { calendarDay, calendarTime, calendarZone, numericDate, preferredDate, preferredNumber } from "./calendar.ts";
import { digest } from "lib0/hash/sha256";
import {
  TITLE_PROP_ID,
  type CalcFn,
  type ColorRule,
  type DatabaseSchema,
  type DateFormat,
  type FilterGroup,
  type NumberFormat,
  type DatabaseView,
  type FilterOp,
  type Page,
  type PropType,
  type PropValue,
  type PropertyDef,
  type SelectColor,
  type SelectOption,
  type StatusGroup,
  type User,
  type ViewFilter,
} from "./types.ts";

export const COLORS: SelectColor[] = ["default", "gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"];
export const COLOR_LABEL: Record<SelectColor, string> = {
  default: "Default",
  gray: "Gray",
  brown: "Brown",
  orange: "Orange",
  yellow: "Yellow",
  green: "Green",
  blue: "Blue",
  purple: "Purple",
  pink: "Pink",
  red: "Red",
};

export const TYPE_LABEL: Record<PropType, string> = {
  text: "Text",
  number: "Number",
  select: "Select",
  multi_select: "Multi-select",
  status: "Status",
  date: "Date",
  checkbox: "Checkbox",
  url: "URL",
  email: "Email",
  phone: "Phone",
  person: "Person",
  relation: "Relation",
  created_time: "Created time",
  last_edited_time: "Last edited time",
  created_by: "Created by",
  last_edited_by: "Last edited by",
};

export const TYPE_ORDER: PropType[] = [
  "text",
  "number",
  "select",
  "multi_select",
  "status",
  "date",
  "person",
  "checkbox",
  "url",
  "email",
  "phone",
  "relation",
  "created_time",
  "last_edited_time",
  "created_by",
  "last_edited_by",
];

export const SELECT_TYPES: PropType[] = ["select", "multi_select", "status"];
export const READONLY_TYPES: PropType[] = ["created_time", "last_edited_time", "created_by", "last_edited_by"];
export const isSelectType = (t: PropType) => SELECT_TYPES.includes(t);
export const isReadOnly = (t: PropType) => READONLY_TYPES.includes(t);

export function randomColor(i?: number): SelectColor {
  const c = COLORS.slice(1);
  return c[(i ?? Math.floor(Math.random() * c.length)) % c.length];
}

export function newId() {
  const a = "0123456789abcdefghijklmnopqrstuvwxyz";
  let s = "";
  const r = crypto.getRandomValues(new Uint8Array(16));
  for (const b of r) s += a[b % 36];
  return s;
}

/** A new Status property's options: one per group, gray (default), blue and green. */
export function defaultStatusOptions(): SelectOption[] {
  return [
    { id: newId(), name: "Not started", color: "default", group: "todo" },
    { id: newId(), name: "In progress", color: "blue", group: "in_progress" },
    { id: newId(), name: "Done", color: "green", group: "complete" },
  ];
}

/** Status groups, in order. */
export const STATUS_GROUPS: { id: StatusGroup; name: string }[] = [
  { id: "todo", name: "To-do" },
  { id: "in_progress", name: "In progress" },
  { id: "complete", name: "Complete" },
];
const GROUP_IDS = STATUS_GROUPS.map((g) => g.id);
export const isStatusGroup = (g: unknown): g is StatusGroup => GROUP_IDS.includes(g as StatusGroup);

/**
 * The group of a status option. Options without a group get one from their name ("Done" is
 * Complete, "In progress" is In progress), else To-do.
 */
export function statusGroupOf(o: SelectOption): StatusGroup {
  if (isStatusGroup(o.group)) return o.group;
  const n = o.name.trim().toLowerCase();
  if (/^(not started|to ?-?do|backlog|new|open|planned|idea|queued)\b/.test(n)) return "todo";
  if (/\b(done|complete|completed|finished|shipped|closed|resolved|released|launched|cancell?ed|archived)\b/.test(n)) return "complete";
  if (/\b(in progress|doing|started|active|ongoing|review|reviewing|testing|blocked|wip)\b/.test(n)) return "in_progress";
  return "todo";
}

/** Status options by group, in group order (each group keeps the options' own order). */
export function statusGroups(prop: PropertyDef): { group: (typeof STATUS_GROUPS)[number]; options: SelectOption[] }[] {
  const opts = prop.options ?? [];
  return STATUS_GROUPS.map((group) => ({ group, options: opts.filter((o) => statusGroupOf(o) === group.id) }));
}

/** Options with every status group written out (so a guessed group sticks once saved). */
export function withStatusGroups(options: SelectOption[]): SelectOption[] {
  return options.map((o) => (isStatusGroup(o.group) ? o : { ...o, group: statusGroupOf(o) }));
}

/** Read a row's value for a property, including computed ones. */
export function getValue(row: Page, prop: PropertyDef): PropValue | undefined {
  switch (prop.type) {
    case "created_time":
      return row.createdAt;
    case "last_edited_time":
      return row.updatedAt;
    case "created_by":
      return row.createdBy ? [row.createdBy] : [];
    case "last_edited_by":
      return row.updatedBy ? [row.updatedBy] : [];
  }
  if (prop.id === TITLE_PROP_ID) return row.title;
  return row.props?.[prop.id];
}

export function isEmptyValue(v: PropValue | undefined, prop?: PropertyDef): boolean {
  if (v === undefined || v === null || v === "") return true;
  if (Array.isArray(v)) return v.length === 0;
  if (prop?.type === "checkbox") return v !== true;
  if (typeof v === "object" && !("start" in v && v.start)) return true;
  if (prop && isSelectType(prop.type) && typeof v === "string") return !prop.options?.some((o) => o.id === v);
  return false;
}

export function asArray(v: PropValue | undefined): string[] {
  return Array.isArray(v) ? v : [];
}

export function optionList(prop: PropertyDef, v: PropValue | undefined): SelectOption[] {
  const ids = Array.isArray(v) ? v : typeof v === "string" ? [v] : [];
  const out: SelectOption[] = [];
  for (const id of ids) {
    const o = prop.options?.find((x) => x.id === id);
    if (o) out.push(o);
  }
  return out;
}

// ---- formatting

/** Number formats in menu order, with the currency code (if any). */
export const NUMBER_FORMATS: { id: NumberFormat; label: string; currency?: string }[] = [
  { id: "number", label: "Number" },
  { id: "number_with_commas", label: "Number with commas" },
  { id: "percent", label: "Percent" },
  { id: "dollar", label: "US dollar", currency: "USD" },
  { id: "canadian_dollar", label: "Canadian dollar", currency: "CAD" },
  { id: "singapore_dollar", label: "Singapore dollar", currency: "SGD" },
  { id: "euro", label: "Euro", currency: "EUR" },
  { id: "pound", label: "Pound", currency: "GBP" },
  { id: "yen", label: "Yen", currency: "JPY" },
  { id: "ruble", label: "Ruble", currency: "RUB" },
  { id: "rupee", label: "Rupee", currency: "INR" },
  { id: "won", label: "Won", currency: "KRW" },
  { id: "yuan", label: "Yuan", currency: "CNY" },
  { id: "real", label: "Real", currency: "BRL" },
  { id: "lira", label: "Lira", currency: "TRY" },
  { id: "rupiah", label: "Rupiah", currency: "IDR" },
  { id: "franc", label: "Franc", currency: "CHF" },
  { id: "hong_kong_dollar", label: "Hong Kong dollar", currency: "HKD" },
  { id: "new_zealand_dollar", label: "New Zealand dollar", currency: "NZD" },
  { id: "krona", label: "Krona", currency: "SEK" },
  { id: "norwegian_krone", label: "Norwegian krone", currency: "NOK" },
  { id: "mexican_peso", label: "Mexican peso", currency: "MXN" },
  { id: "rand", label: "Rand", currency: "ZAR" },
  { id: "new_taiwan_dollar", label: "New Taiwan dollar", currency: "TWD" },
  { id: "danish_krone", label: "Danish krone", currency: "DKK" },
  { id: "zloty", label: "Zloty", currency: "PLN" },
  { id: "baht", label: "Baht", currency: "THB" },
  { id: "forint", label: "Forint", currency: "HUF" },
  { id: "koruna", label: "Koruna", currency: "CZK" },
  { id: "shekel", label: "Shekel", currency: "ILS" },
  { id: "chilean_peso", label: "Chilean peso", currency: "CLP" },
  { id: "philippine_peso", label: "Philippine peso", currency: "PHP" },
  { id: "dirham", label: "Dirham", currency: "AED" },
  { id: "colombian_peso", label: "Colombian peso", currency: "COP" },
  { id: "riyal", label: "Riyal", currency: "SAR" },
  { id: "ringgit", label: "Ringgit", currency: "MYR" },
  { id: "leu", label: "Leu", currency: "RON" },
  { id: "argentine_peso", label: "Argentine peso", currency: "ARS" },
  { id: "uruguayan_peso", label: "Uruguayan peso", currency: "UYU" },
  { id: "peruvian_sol", label: "Peruvian sol", currency: "PEN" },
];
const CURRENCY: Record<string, string> = Object.fromEntries(NUMBER_FORMATS.filter((f) => f.currency).map((f) => [f.id, f.currency!]));

// toLocaleString / toLocaleDateString with options build a new Intl formatter on every call, which
// is slow for thousands of cells. These keep one formatter per format; the output is the same.
const numberFormats = new Map<string, Intl.NumberFormat>();
function numberFormat(key: string, opts: Intl.NumberFormatOptions): Intl.NumberFormat {
  let f = numberFormats.get(key);
  if (!f) numberFormats.set(key, (f = new Intl.NumberFormat("en-US", opts)));
  return f;
}

/**
 * Plain numbers use the viewer's display choice. Explicit formats are shared.
 * `decimals` fixes the decimal places (0-8); without it, as many as needed (currencies: 2).
 */
export function formatNumber(n: number, fmt: PropertyDef["numberFormat"], decimals?: number): string {
  const fixed = typeof decimals === "number" && decimals >= 0 && decimals <= 8 ? decimals : undefined;
  const digits = (max: number) => (fixed === undefined ? { maximumFractionDigits: max } : { minimumFractionDigits: fixed, maximumFractionDigits: fixed });
  if (fmt === "percent") return `${numberFormat(`percent:${fixed}`, { useGrouping: false, ...digits(2) }).format(n * 100)}%`;
  if (fmt && CURRENCY[fmt]) {
    const opts: Intl.NumberFormatOptions = { style: "currency", currency: CURRENCY[fmt], ...(fixed === undefined ? {} : digits(fixed)) };
    return numberFormat(`currency:${fmt}:${fixed}`, opts).format(n);
  }
  if (fmt === "number_with_commas" || preferredNumber() === "commas") return numberFormat(`commas:${fixed}`, digits(8)).format(n);
  if (preferredNumber() === "spaces") return numberFormat(`commas:${fixed}`, digits(8)).format(n).replaceAll(",", "\u202f").replace(".", ",");
  return numberFormat(`number:${fixed}`, { useGrouping: false, ...digits(8) }).format(n);
}

// Editing uses the exact stored precision, without thousands separators or rounding.
function decimalComma(fmt: PropertyDef["numberFormat"]) {
  return (!fmt || fmt === "number") && preferredNumber() === "spaces";
}
export function numberInput(value: number, fmt: PropertyDef["numberFormat"]) {
  return decimalComma(fmt) ? String(value).replace(".", ",") : String(value);
}
export function parseNumberInput(value: string, fmt: PropertyDef["numberFormat"]) {
  const raw = decimalComma(fmt) && !value.includes(".") ? value.replace(",", ".") : value;
  return parseFloat(raw.replace(/[^0-9.\-eE]/g, ""));
}

/** "2026-12-14" -> Date in local time. Datetimes are parsed as-is. */
export function parseDate(s: string): Date {
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const [y, m, d] = s.split("-").map(Number);
    return new Date(y, m - 1, d);
  }
  return new Date(s);
}

export function toISODate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

let dateFmt: Intl.DateTimeFormat | undefined;
let timeFmt: Intl.DateTimeFormat | undefined;
let time24Fmt: Intl.DateTimeFormat | undefined;
/** Same text as d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" }). */
function longDate(d: Date): string {
  if (isNaN(d.getTime())) return "Invalid Date"; // format() throws where toLocaleDateString returned this
  return (dateFmt ??= new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric", year: "numeric" })).format(d);
}
/** Same text as d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }). */
function shortTime(d: Date, h24 = false): string {
  if (isNaN(d.getTime())) return "Invalid Date";
  if (h24) return (time24Fmt ??= new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })).format(d);
  return (timeFmt ??= new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" })).format(d);
}

export const DATE_FORMATS: { id: DateFormat; label: string }[] = [
  { id: "full", label: "Full date" },
  { id: "mdy", label: "Month/Day/Year" },
  { id: "dmy", label: "Day/Month/Year" },
  { id: "ymd", label: "Year/Month/Day" },
  { id: "relative", label: "Relative" },
];

const DAY_MS = 86400000;
const WEEKDAY = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** Format the date portion of a value. Relative: Today, Tomorrow, Yesterday, a weekday this week, else the full date. */
function datePart(d: Date, fmt: DateFormat): string {
  switch (fmt) {
    case "mdy":
    case "dmy":
    case "ymd":
      return numericDate(d, fmt);
    case "relative": {
      const now = calendarDay();
      const t0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      const t1 = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
      const days = Math.round((t1 - t0) / DAY_MS);
      if (days === 0) return "Today";
      if (days === 1) return "Tomorrow";
      if (days === -1) return "Yesterday";
      if (days > 1 && days < 7) return WEEKDAY[d.getDay()];
      if (days < -1 && days > -7) return `Last ${WEEKDAY[d.getDay()]}`;
      return longDate(d);
    }
  }
  return longDate(d);
}

// Views show the same few dates over and over: keep the text per date string (bounded).
const dateTexts = new Map<string, string>();

export type DateOpts = { dateFormat?: DateFormat; timeFormat?: "12" | "24" };

export function formatDate(s: string, o: DateOpts = {}): string {
  const fmt = o.dateFormat ?? preferredDate();
  const h24 = o.timeFormat === "24";
  const key = fmt === "full" && !h24 ? s : `${fmt}|${h24 ? 24 : 12}|${s}`;
  let out = fmt === "relative" ? undefined : dateTexts.get(key);
  if (out !== undefined) return out;
  const d = parseDate(s);
  if (isNaN(d.getTime())) return s;
  out = datePart(d, fmt);
  if (s.includes("T")) out = `${out} ${shortTime(d, h24)}`;
  if (dateTexts.size >= 5000) dateTexts.clear();
  if (fmt !== "relative") dateTexts.set(key, out);
  return out;
}

export function formatDateValue(v: PropValue | undefined, o: DateOpts = {}): string {
  if (!v || typeof v !== "object" || Array.isArray(v) || !v.start) return "";
  return v.end ? `${formatDate(v.start, o)} → ${formatDate(v.end, o)}` : formatDate(v.start, o);
}

export function formatTimestamp(ms: number, o: DateOpts = {}): string {
  const zone = calendarZone();
  const fmt = o.dateFormat ?? preferredDate();
  if (zone && Number.isFinite(ms)) return `${datePart(calendarDay(ms, zone), fmt)} ${calendarTime(ms, zone, o.timeFormat === "24")}`;
  const d = new Date(ms);
  return `${datePart(d, fmt)} ${shortTime(d, o.timeFormat === "24")}`;
}

/** Plain-text rendering of any value, used for search and sorting text. */
export function valueText(row: Page, prop: PropertyDef, users: User[]): string {
  const v = getValue(row, prop);
  if (v === undefined || v === null) return "";
  switch (prop.type) {
    case "select":
    case "status":
    case "multi_select":
      return optionList(prop, v)
        .map((o) => o.name)
        .join(", ");
    case "date":
      return formatDateValue(v, prop);
    case "created_time":
    case "last_edited_time":
      return formatTimestamp(v as number, prop);
    case "person":
    case "created_by":
    case "last_edited_by":
      return Array.isArray(v) ? v.map((id) => users.find((u) => u.id === id)?.name ?? "").join(", ") : "";
    case "checkbox":
      return v ? "Checked" : "";
    case "number":
      return typeof v === "number" ? formatNumber(v, prop.numberFormat, prop.decimals) : "";
    case "relation":
      return "";
  }
  return typeof v === "string" ? v : String(v);
}

// ---- view helpers

/** Properties in the view's order (title first unless reordered). */
export function orderedProps(schema: DatabaseSchema, view: DatabaseView): PropertyDef[] {
  const idx = new Map(view.order.map((id, i) => [id, i]));
  return schema.properties
    .map((p, i) => ({ p, i }))
    .sort((a, b) => (idx.get(a.p.id) ?? 1000 + a.i) - (idx.get(b.p.id) ?? 1000 + b.i))
    .map((x) => x.p);
}

export function visibleProps(schema: DatabaseSchema, view: DatabaseView): PropertyDef[] {
  return orderedProps(schema, view).filter((p) => p.id === TITLE_PROP_ID || !view.hidden.includes(p.id));
}

// ---- filters

const TEXT_OPS: FilterOp[] = ["is", "is_not", "contains", "does_not_contain", "starts_with", "ends_with", "is_empty", "is_not_empty"];
const DATE_OPS: FilterOp[] = ["is", "before", "after", "on_or_before", "on_or_after", "between", "relative"];

/** Filter operators for a property type, in its menu order. */
export function filterOps(t: PropType, isTitle = false): FilterOp[] {
  if (isTitle) return TEXT_OPS;
  switch (t) {
    case "text":
    case "url":
    case "email":
    case "phone":
      return TEXT_OPS;
    case "number":
      return ["is", "is_not", "gt", "lt", "gte", "lte", "is_empty", "is_not_empty"];
    case "select":
    case "status":
      return ["is", "is_not", "is_empty", "is_not_empty"];
    case "multi_select":
    case "person":
    case "relation":
    case "created_by":
    case "last_edited_by":
      return ["contains", "does_not_contain", "is_empty", "is_not_empty"];
    case "date":
      return [...DATE_OPS, "is_empty", "is_not_empty"];
    case "created_time":
    case "last_edited_time":
      return DATE_OPS;
    case "checkbox":
      return ["is", "is_not"];
  }
}

export const OP_LABEL: Record<FilterOp, string> = {
  is: "Is",
  is_not: "Is not",
  contains: "Contains",
  does_not_contain: "Does not contain",
  starts_with: "Starts with",
  ends_with: "Ends with",
  is_empty: "Is empty",
  is_not_empty: "Is not empty",
  gt: ">",
  lt: "<",
  gte: "≥",
  lte: "≤",
  before: "Is before",
  after: "Is after",
  on_or_before: "Is on or before",
  on_or_after: "Is on or after",
  between: "Is between",
  relative: "Is relative to today",
  is_checked: "Is checked",
  is_not_checked: "Is not checked",
};

const NUMBER_OP_LABEL: Partial<Record<FilterOp, string>> = { is: "=", is_not: "≠" };

/** An operator's name for a property type (numbers use =, ≠, >, <, ≥, ≤). */
export function opLabel(op: FilterOp, t: PropType): string {
  return (t === "number" && NUMBER_OP_LABEL[op]) || OP_LABEL[op];
}

export const opNeedsValue = (op: FilterOp) => !["is_empty", "is_not_empty", "is_checked", "is_not_checked"].includes(op);

/** Relative days a date filter can use, in menu order (then "Exact date"). */
export const RELATIVE_DAYS = ["today", "tomorrow", "yesterday", "one_week_ago", "one_week_from_now", "one_month_ago", "one_month_from_now"] as const;
export const RELATIVE_DAY_LABEL: Record<(typeof RELATIVE_DAYS)[number], string> = {
  today: "Today",
  tomorrow: "Tomorrow",
  yesterday: "Yesterday",
  one_week_ago: "One week ago",
  one_week_from_now: "One week from now",
  one_month_ago: "One month ago",
  one_month_from_now: "One month from now",
};

export type RelUnit = "day" | "week" | "month" | "year";
export type RelDir = "past" | "next" | "this";
/** "past:2:week" -> { dir, n, unit }; null when it isn't one. */
export function parseRelative(v: unknown): { dir: RelDir; n: number; unit: RelUnit } | null {
  if (typeof v !== "string") return null;
  const m = /^(past|next|this):(\d*):(day|week|month|year)$/.exec(v);
  if (!m) return null;
  return { dir: m[1] as RelDir, n: Math.max(1, Math.min(999, parseInt(m[2] || "1", 10) || 1)), unit: m[3] as RelUnit };
}

/** What a filter needs from the world, worked out once per applyView: today's date and the viewer. */
export type FilterCtx = { today: Date; me?: string; monday?: boolean; timezone?: string };
export const filterCtx = (me?: string, monday = false, timezone = calendarZone()): FilterCtx => {
  return { today: calendarDay(Date.now(), timezone), me, monday, timezone };
};

function shiftDays(d: Date, days: number, months = 0) {
  return new Date(d.getFullYear(), d.getMonth() + months, d.getDate() + days);
}

/** A date filter value ("YYYY-MM-DD" or a relative day) as "YYYY-MM-DD", or "" if there is none. */
export function resolveDay(v: unknown, today: Date): string {
  if (typeof v === "object" && v && !Array.isArray(v) && "start" in v) v = (v as { start: string }).start;
  if (typeof v !== "string" || !v) return "";
  switch (v) {
    case "today":
      return toISODate(today);
    case "tomorrow":
      return toISODate(shiftDays(today, 1));
    case "yesterday":
      return toISODate(shiftDays(today, -1));
    case "one_week_ago":
      return toISODate(shiftDays(today, -7));
    case "one_week_from_now":
      return toISODate(shiftDays(today, 7));
    case "one_month_ago":
      return toISODate(shiftDays(today, 0, -1));
    case "one_month_from_now":
      return toISODate(shiftDays(today, 0, 1));
  }
  return /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : "";
}

/** The days "Is relative to today" covers, inclusive. */
export function relativeRange(r: { dir: RelDir; n: number; unit: RelUnit }, today: Date, monday = false): [string, string] {
  const add = (n: number) =>
    r.unit === "day" ? shiftDays(today, n) : r.unit === "week" ? shiftDays(today, 7 * n) : shiftDays(today, 0, r.unit === "month" ? n : 12 * n);
  if (r.dir === "past") return [toISODate(add(-r.n)), toISODate(today)];
  if (r.dir === "next") return [toISODate(today), toISODate(add(r.n))];
  if (r.unit === "day") return [toISODate(today), toISODate(today)];
  if (r.unit === "week") {
    const s = shiftDays(today, -((today.getDay() + (monday ? 6 : 0)) % 7));
    return [toISODate(s), toISODate(shiftDays(s, 6))];
  }
  if (r.unit === "month")
    return [toISODate(new Date(today.getFullYear(), today.getMonth(), 1)), toISODate(new Date(today.getFullYear(), today.getMonth() + 1, 0))];
  return [`${today.getFullYear()}-01-01`, `${today.getFullYear()}-12-31`];
}

/** A filter's picked values as a list (a single id counts as a list of one). "me" becomes the viewer. */
export function filterValues(v: PropValue | undefined, me?: string): string[] {
  const list = Array.isArray(v) ? v : v === undefined || v === null || v === "" ? [] : [String(v)];
  return me ? list.map((x) => (x === "me" ? me : x)) : list;
}

function dayOf(v: PropValue | undefined, prop: PropertyDef, timezone?: string): string | null {
  if (v === undefined || v === null) return null;
  if (prop.type === "created_time" || prop.type === "last_edited_time") return toISODate(calendarDay(v as number, timezone));
  if (typeof v === "object" && !Array.isArray(v) && v.start) return v.start.slice(0, 10);
  return null;
}

/** Returns true if the row passes the filter. Incomplete filters pass everything. */
export function matchFilter(row: Page, prop: PropertyDef, f: ViewFilter, users: User[], ctx: FilterCtx = filterCtx()): boolean {
  const v = getValue(row, prop);
  if (f.op === "is_checked") return v === true;
  if (f.op === "is_not_checked") return v !== true;
  if (prop.type === "checkbox") {
    // "Is Checked" / "Is not Checked" (defaults to Checked).
    const want = f.value !== false;
    if (f.op === "is") return (v === true) === want;
    if (f.op === "is_not") return (v === true) !== want;
    return true;
  }
  const empty = isEmptyValue(v, prop);
  if (f.op === "is_empty") return empty;
  if (f.op === "is_not_empty") return !empty;
  const fv = f.value;
  if (fv === undefined || fv === null || fv === "" || (Array.isArray(fv) && !fv.length)) return true;

  switch (prop.type) {
    case "number": {
      const n = typeof v === "number" ? v : null;
      const target = typeof fv === "number" ? fv : parseFloat(String(fv));
      if (!Number.isFinite(target)) return true;
      if (f.op === "is") return n === target;
      if (f.op === "is_not") return n !== target;
      if (n === null) return false;
      if (f.op === "gt") return n > target;
      if (f.op === "lt") return n < target;
      if (f.op === "gte") return n >= target;
      if (f.op === "lte") return n <= target;
      return true;
    }
    case "select":
    case "status": {
      // Any of the picked options; status can also pick a whole group ("group:todo").
      const picked = filterValues(fv);
      const opt = typeof v === "string" ? prop.options?.find((o) => o.id === v) : undefined;
      const hit = picked.some((x) => x === v || (prop.type === "status" && !!opt && x === `group:${statusGroupOf(opt)}`));
      if (f.op === "is") return hit;
      if (f.op === "is_not") return !hit;
      return true;
    }
    case "multi_select":
    case "person":
    case "relation":
    case "created_by":
    case "last_edited_by": {
      const arr = Array.isArray(v) ? v : [];
      const picked = filterValues(fv, ctx.me);
      const has = picked.some((x) => arr.includes(x));
      if (f.op === "contains") return has;
      if (f.op === "does_not_contain") return !has;
      return true;
    }
    case "date":
    case "created_time":
    case "last_edited_time": {
      const d = dayOf(v, prop, ctx.timezone);
      if (f.op === "relative") {
        const r = parseRelative(fv);
        if (!r) return true;
        if (!d) return false;
        const [lo, hi] = relativeRange(r, ctx.today, ctx.monday);
        return d >= lo && d <= hi;
      }
      if (f.op === "between") {
        const o = typeof fv === "object" && !Array.isArray(fv) ? (fv as { start?: string; end?: string }) : null;
        const lo = resolveDay(o?.start, ctx.today);
        const hi = resolveDay(o?.end, ctx.today);
        if (!lo && !hi) return true;
        if (!d) return false;
        const [a, b] = lo && hi && lo > hi ? [hi, lo] : [lo, hi];
        return (!a || d >= a) && (!b || d <= b);
      }
      const target = resolveDay(fv, ctx.today);
      if (!target) return true;
      if (!d) return false;
      if (f.op === "is") return d === target;
      if (f.op === "before") return d < target;
      if (f.op === "after") return d > target;
      if (f.op === "on_or_before") return d <= target;
      if (f.op === "on_or_after") return d >= target;
      return true;
    }
  }
  const text = valueText(row, prop, users).toLowerCase();
  const t = String(fv).toLowerCase();
  switch (f.op) {
    case "is":
      return text === t;
    case "is_not":
      return text !== t;
    case "contains":
      return text.includes(t);
    case "does_not_contain":
      return !text.includes(t);
    case "starts_with":
      return text.startsWith(t);
    case "ends_with":
      return text.endsWith(t);
  }
  return true;
}

export const isFilterGroup = (x: ViewFilter | FilterGroup): x is FilterGroup => Array.isArray((x as FilterGroup).items);

/** A rule that filters something: an operator without a value, or a value (incomplete rules are ignored). */
export function ruleActive(f: ViewFilter): boolean {
  if (!opNeedsValue(f.op)) return true;
  const v = f.value;
  if (v === undefined || v === null || v === "") return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "object" && "start" in v) return !!(v.start || v.end);
  return true;
}

/** The rules of an advanced filter, counted through its groups. */
export function countRules(g: FilterGroup | undefined): number {
  if (!g) return 0;
  return g.items.reduce((n, x) => n + (isFilterGroup(x) ? countRules(x) : 1), 0);
}

/**
 * Whether a row passes an advanced filter group. Incomplete rules and empty groups are left out,
 * so a group with nothing to check returns null (it neither passes nor fails anything).
 */
export function matchGroup(row: Page, g: FilterGroup, byId: Map<string, PropertyDef>, users: User[], ctx: FilterCtx): boolean | null {
  let any = false;
  for (const x of g.items) {
    let r: boolean | null;
    if (isFilterGroup(x)) r = matchGroup(row, x, byId, users, ctx);
    else {
      const p = byId.get(x.propId);
      r = p && ruleActive(x) ? matchFilter(row, p, x, users, ctx) : null;
    }
    if (r === null) continue;
    any = true;
    if (g.op === "and" && !r) return false;
    if (g.op === "or" && r) return true;
  }
  return any ? g.op === "and" : null;
}

/** `me`: the viewer's user id, for person filters set to "Me". */
export function applyView(rows: Page[], schema: DatabaseSchema, view: DatabaseView, users: User[], search = "", me?: string, monday = false, timezone = calendarZone()): Page[] {
  const byId = new Map(schema.properties.map((p) => [p.id, p]));
  const ctx = filterCtx(me, view.weekStartsMonday ?? monday, timezone);
  let out = view.filters.length
    ? rows.filter((r) =>
        view.filters.every((f) => {
          const p = byId.get(f.propId);
          return !p || matchFilter(r, p, f, users, ctx);
        }),
      )
    : rows;
  const adv = view.advanced;
  if (adv && countRules(adv)) out = out.filter((r) => matchGroup(r, adv, byId, users, ctx) !== false);
  const q = search.trim().toLowerCase();
  if (q) {
    out = out.filter((r) => schema.properties.some((p) => valueText(r, p, users).toLowerCase().includes(q)));
  }
  const sorts = view.sorts.filter((s) => byId.has(s.propId));
  if (sorts.length) {
    out = [...out].sort((a, b) => {
      for (const s of sorts) {
        const c = compareRows(a, b, byId.get(s.propId)!, users);
        if (c !== 0) {
          // Empty values always go last.
          if (c === Infinity || c === -Infinity) return c > 0 ? 1 : -1;
          return s.dir === "asc" ? c : -c;
        }
      }
      return a.position - b.position;
    });
  }
  return out;
}

let collator: Intl.Collator | undefined;

/** Comparison for sorting. Returns ±Infinity when exactly one side is empty (always sorts last). */
function compareRows(a: Page, b: Page, prop: PropertyDef, users: User[]): number {
  const va = getValue(a, prop);
  const vb = getValue(b, prop);
  const ea = prop.type === "checkbox" ? false : isEmptyValue(va, prop);
  const eb = prop.type === "checkbox" ? false : isEmptyValue(vb, prop);
  if (ea && eb) return 0;
  if (ea) return Infinity;
  if (eb) return -Infinity;
  switch (prop.type) {
    case "number":
    case "created_time":
    case "last_edited_time":
      return (va as number) - (vb as number);
    case "checkbox":
      return (va === true ? 1 : 0) - (vb === true ? 1 : 0);
    case "select":
    case "status":
    case "multi_select": {
      const idx = (v: PropValue | undefined) => {
        const first = optionList(prop, v)[0];
        return first ? prop.options!.indexOf(first) : 1e9;
      };
      return idx(va) - idx(vb);
    }
    case "date": {
      const sa = (va as { start: string }).start;
      const sb = (vb as { start: string }).start;
      return sa < sb ? -1 : sa > sb ? 1 : 0;
    }
  }
  // Same result as a.localeCompare(b, undefined, options), without building a collator per comparison.
  collator ??= new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  return collator.compare(valueText(a, prop, users), valueText(b, prop, users));
}

/** Values a new row should get so it shows up under the view's filters. `me`: the viewer. */
export function defaultsFromFilters(schema: DatabaseSchema, view: DatabaseView, me?: string): Record<string, PropValue> {
  const out: Record<string, PropValue> = {};
  const today = filterCtx().today;
  // Rules of a top-level And advanced filter count too (Or and nested groups can't say what a new row needs).
  const rules = view.advanced?.op === "and" ? view.advanced.items.filter((x): x is ViewFilter => !isFilterGroup(x)) : [];
  for (const f of [...view.filters, ...rules]) {
    const p = schema.properties.find((x) => x.id === f.propId);
    if (!p || p.id === TITLE_PROP_ID || isReadOnly(p.type)) continue;
    if (f.op === "is_checked" || (p.type === "checkbox" && f.op === "is" && f.value !== false)) out[p.id] = true;
    else if (f.value === undefined || f.value === null || f.value === "" || (Array.isArray(f.value) && !f.value.length)) continue;
    else if ((p.type === "select" || p.type === "status") && f.op === "is") {
      // One value: the first picked option (a status group can't be a value).
      const id = filterValues(f.value).find((x) => !x.startsWith("group:") && p.options?.some((o) => o.id === x));
      if (id) out[p.id] = id;
    } else if ((p.type === "multi_select" || p.type === "person" || p.type === "relation") && f.op === "contains") {
      const vals = filterValues(f.value, me).filter((x) => x !== "me");
      if (vals.length) out[p.id] = vals;
    } else if (["text", "url", "email", "phone"].includes(p.type) && (f.op === "is" || f.op === "contains" || f.op === "starts_with" || f.op === "ends_with"))
      out[p.id] = String(f.value);
    else if (p.type === "number" && f.op === "is") out[p.id] = Number(f.value);
    else if (p.type === "date" && f.op === "is") {
      const d = resolveDay(f.value, today);
      if (d) out[p.id] = { start: d };
    }
  }
  return out;
}

export function uniqueName(base: string, taken: string[]): string {
  if (!taken.includes(base)) return base;
  let i = 1;
  while (taken.includes(`${base} ${i}`)) i++;
  return `${base} ${i}`;
}

/** Position between two neighbours (either may be missing). */
export function between(before: number | undefined, after: number | undefined): number {
  if (before === undefined && after === undefined) return 1;
  if (before === undefined) return after! - 1;
  if (after === undefined) return before + 1;
  return (before + after) / 2;
}

// ---- calculations (table footer, board group counts)

const NUMERIC_CALCS: CalcFn[] = ["sum", "average", "median", "min", "max", "range"];
const DATE_CALCS: CalcFn[] = ["earliest", "latest", "date_range"];

/**
 * The Calculate menu for a property type: "Count", "Percent" and, for numbers
 * and dates, "More options". Checkboxes count and percent checked / unchecked instead.
 */
export function calcGroups(t: PropType): { label: string; fns: CalcFn[] }[] {
  if (t === "checkbox")
    return [
      { label: "Count", fns: ["count_all", "checked", "unchecked"] },
      { label: "Percent", fns: ["percent_checked", "percent_unchecked"] },
    ];
  const out = [
    { label: "Count", fns: ["count_all", "count_values", "count_unique", "count_empty", "count_not_empty"] as CalcFn[] },
    { label: "Percent", fns: ["percent_empty", "percent_not_empty"] as CalcFn[] },
  ];
  if (t === "number") out.push({ label: "More options", fns: NUMERIC_CALCS });
  if (t === "date" || t === "created_time" || t === "last_edited_time") out.push({ label: "More options", fns: DATE_CALCS });
  return out;
}

/** Menu names of the calculations. */
export const CALC_LABEL: Record<CalcFn, string> = {
  none: "None",
  count_all: "Count all",
  count_values: "Count values",
  count_unique: "Count unique values",
  count_empty: "Count empty",
  count_not_empty: "Count not empty",
  percent_empty: "Percent empty",
  percent_not_empty: "Percent not empty",
  sum: "Sum",
  average: "Average",
  median: "Median",
  min: "Min",
  max: "Max",
  range: "Range",
  earliest: "Earliest date",
  latest: "Latest date",
  date_range: "Date range",
  checked: "Checked",
  unchecked: "Unchecked",
  percent_checked: "Percent checked",
  percent_unchecked: "Percent unchecked",
};

/** The short word shown next to a result in the footer ("Count 3", "Sum 12"). */
export const CALC_SHORT: Record<CalcFn, string> = {
  none: "",
  count_all: "Count",
  count_values: "Values",
  count_unique: "Unique",
  count_empty: "Empty",
  count_not_empty: "Not empty",
  percent_empty: "Empty",
  percent_not_empty: "Not empty",
  sum: "Sum",
  average: "Average",
  median: "Median",
  min: "Min",
  max: "Max",
  range: "Range",
  earliest: "Earliest",
  latest: "Latest",
  date_range: "Range",
  checked: "Checked",
  unchecked: "Unchecked",
  percent_checked: "Checked",
  percent_unchecked: "Unchecked",
};

export function calcAllowed(t: PropType, fn: CalcFn): boolean {
  return fn === "none" || calcGroups(t).some((g) => g.fns.includes(fn));
}

/** The values a calculation counts: each option, person or relation of multi-value cells separately. */
function calcValues(row: Page, prop: PropertyDef, users: User[]): string[] {
  const v = getValue(row, prop);
  if (isEmptyValue(v, prop)) return [];
  if (Array.isArray(v)) return isSelectType(prop.type) ? optionList(prop, v).map((o) => o.id) : v;
  if (prop.type === "date" && typeof v === "object" && v && "start" in v) return [formatDateValue(v)];
  if (prop.type === "created_time" || prop.type === "last_edited_time") return [toISODate(calendarDay(v as number))];
  return [valueText(row, prop, users).trim().toLowerCase() || String(v)];
}

function dayMs(row: Page, prop: PropertyDef): number | null {
  const v = getValue(row, prop);
  if (prop.type === "created_time" || prop.type === "last_edited_time") return typeof v === "number" ? v : null;
  if (v && typeof v === "object" && !Array.isArray(v) && v.start) return parseDate(v.start).getTime();
  return null;
}

function percent(n: number, of: number) {
  if (!of) return "0%";
  const p = (n / of) * 100;
  return `${Number.isInteger(p) ? p : p.toFixed(1).replace(/\.0$/, "")}%`;
}

function durationText(ms: number) {
  const days = Math.round(ms / DAY_MS);
  if (days < 1) return "0 days";
  if (days < 60) return `${days} ${days === 1 ? "day" : "days"}`;
  const months = Math.round(days / 30.44);
  if (months < 24) return `${months} months`;
  const years = Math.round(days / 365.25);
  return `${years} years`;
}

/** A calculation's result as text, or "" when there is nothing to show. */
export function computeCalc(rows: Page[], prop: PropertyDef, fn: CalcFn, users: User[]): string {
  if (fn === "none") return "";
  const total = rows.length;
  if (fn === "count_all") return String(total);
  if (prop.type === "checkbox") {
    const checked = rows.filter((r) => getValue(r, prop) === true).length;
    if (fn === "checked") return String(checked);
    if (fn === "unchecked") return String(total - checked);
    if (fn === "percent_checked") return percent(checked, total);
    if (fn === "percent_unchecked") return percent(total - checked, total);
  }
  const empty = (r: Page) => (isReadOnly(prop.type) && prop.type !== "created_by" && prop.type !== "last_edited_by" ? false : isEmptyValue(getValue(r, prop), prop));
  const emptyCount = rows.filter(empty).length;
  switch (fn) {
    case "count_empty":
      return String(emptyCount);
    case "count_not_empty":
      return String(total - emptyCount);
    case "percent_empty":
      return percent(emptyCount, total);
    case "percent_not_empty":
      return percent(total - emptyCount, total);
    case "count_values": {
      let n = 0;
      for (const r of rows) n += calcValues(r, prop, users).length;
      return String(n);
    }
    case "count_unique": {
      const s = new Set<string>();
      for (const r of rows) for (const v of calcValues(r, prop, users)) s.add(v);
      return String(s.size);
    }
  }
  if (NUMERIC_CALCS.includes(fn)) {
    const nums = rows.map((r) => getValue(r, prop)).filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    if (!nums.length) return "";
    const fmt = (n: number) => formatNumber(n, prop.numberFormat, prop.decimals);
    const sorted = [...nums].sort((a, b) => a - b);
    const sum = nums.reduce((a, b) => a + b, 0);
    switch (fn) {
      case "sum":
        return fmt(Math.round(sum * 1e8) / 1e8);
      case "average":
        return fmt(Math.round((sum / nums.length) * 100) / 100);
      case "median": {
        const m = sorted.length >> 1;
        return fmt(sorted.length % 2 ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2);
      }
      case "min":
        return fmt(sorted[0]);
      case "max":
        return fmt(sorted[sorted.length - 1]);
      case "range":
        return fmt(Math.round((sorted[sorted.length - 1] - sorted[0]) * 1e8) / 1e8);
    }
  }
  if (DATE_CALCS.includes(fn)) {
    const ms = rows.map((r) => dayMs(r, prop)).filter((v): v is number => v !== null && !isNaN(v));
    if (!ms.length) return "";
    const lo = Math.min(...ms);
    const hi = Math.max(...ms);
    const o = { dateFormat: prop.dateFormat === "relative" ? undefined : prop.dateFormat };
    if (fn === "earliest" || fn === "latest") {
      const ms = fn === "earliest" ? lo : hi;
      return formatDate(toISODate(prop.type === "date" ? new Date(ms) : calendarDay(ms)), o);
    }
    return durationText(hi - lo);
  }
  return "";
}

// ---- validation of saved settings (used by the server; keeps unknown or bad values out)

export const FILTER_OPS: FilterOp[] = [
  "is",
  "is_not",
  "contains",
  "does_not_contain",
  "starts_with",
  "ends_with",
  "is_empty",
  "is_not_empty",
  "gt",
  "lt",
  "gte",
  "lte",
  "before",
  "after",
  "on_or_before",
  "on_or_after",
  "between",
  "relative",
  "is_checked",
  "is_not_checked",
];

/** A grouped table already shows the count in its heading. Explicit calculations still apply. */
export function calcOf(view: DatabaseView, propId: string): CalcFn {
  return view.calcs?.[propId] ?? (propId === TITLE_PROP_ID && !(view.type === "table" && view.groupBy) ? "count_all" : "none");
}

/** Every property type, including multi-valued relations, can form groups. */
export const canGroupBy = (t: PropType | undefined) => !!t;
/** A single group for broken or inaccessible references, never an actual page id. */
export const UNAVAILABLE_RELATION = ":unavailable";

// Distinguish copies of a block on different pages without including a private
// page's id or URL in the referenced database. Archive restore rekeys the page.
export function linkedPageKey(id: string) {
  const bytes = digest(new TextEncoder().encode(id));
  return [...bytes.subarray(0, 16)].map(b => b.toString(16).padStart(2, "0")).join("");
}

const CALC_FNS = Object.keys(CALC_LABEL) as CalcFn[];
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const oneOf = <T extends string>(v: unknown, list: readonly T[]): T | undefined => (list.includes(v as T) ? (v as T) : undefined);

/** A filter as saved, or null if it is not valid for these properties. */
export function cleanFilter(f: unknown, byId: Map<string, PropertyDef>): ViewFilter | null {
  if (!isObj(f) || !byId.has(f.propId) || !FILTER_OPS.includes(f.op)) return null;
  return f.value === undefined ? { propId: f.propId, op: f.op } : { propId: f.propId, op: f.op, value: f.value };
}

/** An advanced filter group as saved: up to 3 levels deep, 50 items per group, valid rules only. */
export function cleanFilterGroup(g: unknown, byId: Map<string, PropertyDef>, depth = 1): FilterGroup | null {
  if (!isObj(g) || !Array.isArray(g.items) || depth > 3) return null;
  const items: (ViewFilter | FilterGroup)[] = [];
  for (const x of g.items.slice(0, 50)) {
    const c = isObj(x) && Array.isArray(x.items) ? cleanFilterGroup(x, byId, depth + 1) : cleanFilter(x, byId);
    if (c) items.push(c);
  }
  return { op: g.op === "or" ? "or" : "and", items };
}

/** The optional settings of a view (DatabaseView after `order`), cleaned. Unknown keys are dropped. */
export function cleanViewExtras(v: Record<string, any>, byId: Map<string, PropertyDef>): Partial<DatabaseView> {
  const out: Partial<DatabaseView> = {};
  if (v.tabDisplay === "icon" || v.tabDisplay === "text") out.tabDisplay = v.tabDisplay;
  const ids = (a: unknown) => (Array.isArray(a) ? [...new Set(a.filter((x): x is string => typeof x === "string" && byId.has(x)))] : []);
  if (isObj(v.calcs)) {
    const calcs: Record<string, CalcFn> = {};
    for (const [k, fn] of Object.entries(v.calcs)) {
      const p = byId.get(k);
      // "none" is kept: the title column counts by default, and None turns that off.
      if (p && CALC_FNS.includes(fn as CalcFn) && calcAllowed(p.type, fn as CalcFn)) calcs[k] = fn as CalcFn;
    }
    if (Object.keys(calcs).length) out.calcs = calcs;
  }
  if (typeof v.freezeTo === "string" && byId.has(v.freezeTo)) out.freezeTo = v.freezeTo;
  const wrap = ids(v.wrap);
  if (wrap.length) out.wrap = wrap;
  for (const k of ["wrapAll", "verticalLines", "showIcon", "fitImage", "colorColumns", "hideEmptyGroups", "showWeekends", "weekStartsMonday"] as const) {
    if (typeof v[k] === "boolean") out[k] = v[k];
  }
  const cardPreview = oneOf(v.cardPreview, ["none", "cover"] as const);
  if (cardPreview) out.cardPreview = cardPreview;
  const cardSize = oneOf(v.cardSize, ["small", "medium", "large"] as const);
  if (cardSize) out.cardSize = cardSize;
  const groupSort = oneOf(v.groupSort, ["manual", "alphabetical", "reverse"] as const);
  if (groupSort) out.groupSort = groupSort;
  const groupKeys = (a: unknown) =>
    Array.isArray(a) ? [...new Set(a.filter((x: unknown): x is string => typeof x === "string").map((x: string) => x.slice(0, 200)))].slice(0, 500) : [];
  const hg = groupKeys(v.hiddenGroups);
  if (hg.length) out.hiddenGroups = hg;
  const go = groupKeys(v.groupOrder);
  if (go.length) out.groupOrder = go;
  const dateGrouping = oneOf(v.dateGrouping, ["relative", "day", "week", "month", "year"] as const);
  if (dateGrouping) out.dateGrouping = dateGrouping;
  if (isObj(v.groupCalc) && byId.has(v.groupCalc.propId) && CALC_FNS.includes(v.groupCalc.fn) && calcAllowed(byId.get(v.groupCalc.propId)!.type, v.groupCalc.fn))
    out.groupCalc = { propId: v.groupCalc.propId, fn: v.groupCalc.fn };
  const calendarMode = oneOf(v.calendarMode, ["month", "week"] as const);
  if (calendarMode) out.calendarMode = calendarMode;
  if ([10, 25, 50, 100].includes(v.loadLimit)) out.loadLimit = v.loadLimit;
  const openIn = oneOf(v.openIn, ["side", "center", "full"] as const);
  if (openIn && openIn !== "side") out.openIn = openIn;
  if (typeof v.defaultTemplate === "string" && /^[a-z0-9]{1,64}$/.test(v.defaultTemplate)) out.defaultTemplate = v.defaultTemplate;
  const advanced = cleanFilterGroup(v.advanced, byId);
  if (advanced) out.advanced = advanced;
  if (Array.isArray(v.colors)) {
    const colors: ColorRule[] = [];
    for (const c of v.colors.slice(0, 50)) {
      if (!isObj(c)) continue;
      const filter = cleanFilter(c.filter, byId);
      const color = oneOf(c.color, COLORS);
      if (!filter || !color) continue;
      colors.push({ id: typeof c.id === "string" ? c.id.slice(0, 64) : newId(), filter, color, apply: c.apply === "property" ? "property" : "row" });
    }
    if (colors.length) out.colors = colors;
  }
  return out;
}

/** The optional settings of a property (number decimals, date and time format, row page visibility), cleaned. */
export function cleanPropExtras(p: Record<string, any>, type: PropType): Partial<PropertyDef> {
  const out: Partial<PropertyDef> = {};
  if (type === "number") {
    out.numberFormat = NUMBER_FORMATS.some((f) => f.id === p.numberFormat) ? p.numberFormat : "number";
    if (Number.isInteger(p.decimals) && p.decimals >= 0 && p.decimals <= 8) out.decimals = p.decimals;
  }
  if (type === "date" || type === "created_time" || type === "last_edited_time") {
    const df = oneOf(p.dateFormat, ["full", "mdy", "dmy", "ymd", "relative"] as const);
    if (df) out.dateFormat = df;
    const tf = oneOf(p.timeFormat, ["12", "24"] as const);
    if (tf) out.timeFormat = tf;
  }
  if ((type === "person" || type === "relation") && p.limitOne === true) out.limitOne = true;
  if (isSelectType(type) && Number.isInteger(p.emptyGroupIndex) && p.emptyGroupIndex > 0 && p.emptyGroupIndex <= 10_000) out.emptyGroupIndex = p.emptyGroupIndex;
  const vis = oneOf(p.visibility, ["show", "hide_empty", "hide"] as const);
  if (vis && vis !== "show") out.visibility = vis;
  if (p.id !== TITLE_PROP_ID && p.pinned === true) out.pinned = true;
  return out;
}
