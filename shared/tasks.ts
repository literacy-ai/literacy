// Task databases and repeating due dates. Shared by the server (new task databases, repeating,
// who is reminded or notified) and the web app (the Tasks setting, the Repeat menu).
//
// - Any database can be a task database: one switch, plus which properties say who it is
//   assigned to (a Person property), whether it is done (a Status property's Complete group, or
//   a Checkbox) and when it is due (a Date property). guessTaskSettings fills them in.
// - In a task database the Due date can repeat. The rule is kept on the row's Due value
//   ({ start, ..., repeat }). Marking a repeating task done adds a new row with the next date;
//   the done row stays, without the rule, as history. Only the newest row of a series repeats.
// - Next date: the first date of the series after both the old due date and today, so a task
//   done late gives one new task (not a pile of overdue ones) and one done early is not due again
//   the same week. "Count from when it's done" instead counts the interval from the day it was done.
import { statusGroupOf } from "./dbModel.ts";
import type { DatabaseSchema, DatabaseView, Page, PropValue, PropertyDef } from "./types.ts";

/** A database's task setting. Kept when switched off, so switching back on restores it. */
export type TaskSettings = {
  enabled: boolean;
  /** A Person property: who the task is assigned to. */
  assignee: string;
  /** A Status property (done = an option in its Complete group) or a Checkbox (done = ticked). */
  done: string;
  /** A Date property: when the task is due. Only this date can repeat. */
  due: string;
};

export const MY_TASKS_VIEW = "My tasks";

/**
 * The view a task database brings: the open tasks assigned to whoever looks, soonest due first.
 * `doneProp`: the database's done property (a checkbox filters on unticked, a status on its
 * groups other than Complete).
 */
export function myTasksView(id: string, t: Pick<TaskSettings, "assignee" | "done" | "due">, doneProp: PropertyDef | undefined): DatabaseView {
  const open = doneProp?.type === "checkbox"
    ? { propId: t.done, op: "is" as const, value: false }
    : { propId: t.done, op: "is_not" as const, value: ["group:complete"] };
  return {
    id,
    name: MY_TASKS_VIEW,
    type: "table",
    filters: [{ propId: t.assignee, op: "contains", value: ["me"] }, open],
    sorts: [{ propId: t.due, dir: "asc" }],
    hidden: [],
    widths: {},
    order: [],
  };
}

export type RepeatUnit = "day" | "week" | "month" | "year";

/** How a due date repeats. Kept on the Due value of a task row. */
export type Repeat = {
  /** Every N units (1-99). */
  every: number;
  unit: RepeatUnit;
  /** week: the days of the week (0 Sunday ... 6 Saturday). Missing: the due date's own day. */
  days?: number[];
  /** month: on the nth weekday of the month (1-4, or -1 for the last) instead of the same day. */
  nth?: number;
  /** month/year: the day of the month the series is on (1-31). Shorter months use their last day. */
  monthDay?: number;
  /** Stops after this date (YYYY-MM-DD): no task is due after it. */
  until?: string;
  /** How many tasks are left in the series, this one included (After N times). */
  left?: number;
  /** Count from when it's done: the next is due the interval after the day it was marked done. */
  fromDone?: boolean;
};

export const MAX_EVERY = 99;
export const MAX_TIMES = 999;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isDate = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
const int = (v: unknown, min: number, max: number) => (typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : undefined);

// ---------------------------------------------------------------------------
// Settings

/** The task setting from storage or a client, checked. null: not a valid setting. */
export function cleanTaskSettings(v: unknown): TaskSettings | null {
  if (!isObj(v)) return null;
  const s = (x: unknown) => (typeof x === "string" && x.length <= 64 ? x : "");
  return { enabled: v.enabled === true, assignee: s(v.assignee), done: s(v.done), due: s(v.due) };
}

/** The task setting if the database is a task database now (switched on). */
export function activeTasks(schema: Pick<DatabaseSchema, "tasks"> | null | undefined): TaskSettings | null {
  return schema?.tasks?.enabled ? schema.tasks : null;
}

/** The properties a setting may point at, by role. */
export const fitsAssignee = (p: PropertyDef) => p.type === "person";
export const fitsDone = (p: PropertyDef) => p.type === "status" || p.type === "checkbox";
export const fitsDue = (p: PropertyDef) => p.type === "date";

const pick = (props: PropertyDef[], fits: (p: PropertyDef) => boolean, names: RegExp) => {
  const all = props.filter(fits);
  return (all.find((p) => names.test(p.name.trim())) ?? all[0])?.id ?? "";
};

/**
 * The setting Literacy proposes for a database: the properties named like the role first
 * (Assignee, Owner; Status, Done; Due, Deadline), else the first of the right type. "" where the
 * database has none (the app then offers to add one).
 */
export function guessTaskSettings(properties: PropertyDef[]): Omit<TaskSettings, "enabled"> {
  return {
    assignee: pick(properties, fitsAssignee, /^(assignees?|assigned( to)?|owners?|responsible|who)$/i),
    done: pick(properties, fitsDone, /^(status|state|done|complete[d]?|finished)$/i),
    due: pick(properties, fitsDue, /^(due( date)?|deadline|due on|date|when)$/i),
  };
}

/** The setting with any property that is gone or of the wrong type cleared. */
export function fitTaskSettings(s: TaskSettings, properties: PropertyDef[]): TaskSettings {
  const byId = new Map(properties.map((p) => [p.id, p]));
  const ok = (id: string, fits: (p: PropertyDef) => boolean) => (byId.has(id) && fits(byId.get(id)!) ? id : "");
  return { enabled: s.enabled, assignee: ok(s.assignee, fitsAssignee), done: ok(s.done, fitsDone), due: ok(s.due, fitsDue) };
}

/** A setting is complete when all three properties are set (it must be, to switch it on). */
export const isCompleteSetting = (s: Omit<TaskSettings, "enabled">) => !!(s.assignee && s.done && s.due);

// ---------------------------------------------------------------------------
// Rows

/** Whether a row's Done property says it is done. */
export function isDoneValue(prop: PropertyDef | undefined, v: PropValue | undefined): boolean {
  if (!prop) return false;
  if (prop.type === "checkbox") return v === true;
  if (prop.type === "status" && typeof v === "string") {
    const opt = prop.options?.find((o) => o.id === v);
    return !!opt && statusGroupOf(opt) === "complete";
  }
  return false;
}

export function isTaskDone(row: Pick<Page, "props">, schema: DatabaseSchema): boolean {
  const t = schema.tasks;
  if (!t?.done) return false;
  return isDoneValue(schema.properties.find((p) => p.id === t.done), row.props?.[t.done]);
}

/** The value that marks a task done (done = true) or open again (done = false). undefined: no such value. */
export function doneValue(prop: PropertyDef | undefined, done: boolean): PropValue | undefined {
  if (!prop) return undefined;
  if (prop.type === "checkbox") return done;
  if (prop.type !== "status") return undefined;
  const opts = prop.options ?? [];
  if (done) return opts.find((o) => statusGroupOf(o) === "complete")?.id;
  // Open again: the first To-do option, else the first that is not Complete, else empty.
  return opts.find((o) => statusGroupOf(o) === "todo")?.id ?? opts.find((o) => statusGroupOf(o) !== "complete")?.id ?? null;
}

/** The people a task is assigned to (user ids). */
export function assigneesOf(row: Pick<Page, "props">, settings: Pick<TaskSettings, "assignee">): string[] {
  const v = row.props?.[settings.assignee];
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/** The due date value of a row, if any. */
export function dueOf(row: Pick<Page, "props">, settings: Pick<TaskSettings, "due">) {
  const v = row.props?.[settings.due];
  return isObj(v) && typeof v.start === "string" ? (v as { start: string; end?: string; reminder?: string; tz?: string; repeat?: Repeat }) : null;
}

// ---------------------------------------------------------------------------
// Repeat rules

/** A repeat rule from storage or a client, checked. undefined: no rule. */
export function cleanRepeat(v: unknown): Repeat | undefined {
  if (!isObj(v)) return undefined;
  const every = int(v.every, 1, MAX_EVERY);
  const unit = (["day", "week", "month", "year"] as const).find((u) => u === v.unit);
  if (!every || !unit) return undefined;
  const r: Repeat = { every, unit };
  if (unit === "week" && Array.isArray(v.days)) {
    const days = [...new Set(v.days.filter((d): d is number => int(d, 0, 6) !== undefined))].sort();
    if (days.length) r.days = days;
  }
  if (unit === "month") {
    const nth = typeof v.nth === "number" && (v.nth === -1 || int(v.nth, 1, 4)) ? v.nth : undefined;
    if (nth) r.nth = nth;
  }
  if ((unit === "month" || unit === "year") && !r.nth) {
    const md = int(v.monthDay, 1, 31);
    if (md) r.monthDay = md;
  }
  if (isDate(v.until)) r.until = v.until;
  const left = int(v.left, 1, MAX_TIMES);
  if (left && !r.until) r.left = left;
  if (v.fromDone === true) {
    r.fromDone = true;
    delete r.days;
    delete r.nth;
  }
  return r;
}

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const SHORT_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export { WEEKDAY_NAMES, SHORT_DAYS };

const dayOf = (s: string) => new Date(`${s}T00:00:00Z`);
const pad = (n: number) => String(n).padStart(2, "0");
const iso = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const addDays = (s: string, n: number) => {
  const d = dayOf(s);
  d.setUTCDate(d.getUTCDate() + n);
  return iso(d);
};
const daysBetween = (a: string, b: string) => Math.round((dayOf(b).getTime() - dayOf(a).getTime()) / 86_400_000);
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();

export function ordinal(n: number): string {
  const s = n % 100 >= 11 && n % 100 <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th";
  return `${n}${s}`;
}

/** Which weekday of its month a date is: 1-4, or -1 when it is the last one (e.g. the last Wednesday). */
export function nthOf(date: string): number {
  const d = dayOf(date);
  const n = Math.ceil(d.getUTCDate() / 7);
  return d.getUTCDate() + 7 > lastDay(d.getUTCFullYear(), d.getUTCMonth()) ? -1 : Math.min(n, 4);
}

const nthLabel = (n: number) => (n === -1 ? "last" : ["first", "second", "third", "fourth"][n - 1]);

/** The quick choices of the Repeat menu, written from the picked date. */
export function repeatPresets(date: string): { id: string; label: string; repeat: Repeat }[] {
  const d = dayOf(date);
  const wd = d.getUTCDay();
  const md = d.getUTCDate();
  return [
    { id: "day", label: "Every day", repeat: { every: 1, unit: "day" } },
    { id: "weekday", label: "Every weekday (Mon–Fri)", repeat: { every: 1, unit: "week", days: [1, 2, 3, 4, 5] } },
    { id: "week", label: `Every week on ${WEEKDAY_NAMES[wd]}`, repeat: { every: 1, unit: "week", days: [wd] } },
    { id: "month", label: `Every month on the ${ordinal(md)}`, repeat: { every: 1, unit: "month", monthDay: md } },
    { id: "year", label: `Every year on ${MONTH_NAMES[d.getUTCMonth()]} ${md}`, repeat: { every: 1, unit: "year", monthDay: md } },
  ];
}

/** The preset a rule is, if it is one (for the check mark in the menu). */
export function presetOf(r: Repeat | undefined, date: string): string | null {
  if (!r) return "never";
  const same = (a: Repeat, b: Repeat) => JSON.stringify(normal(a, date)) === JSON.stringify(normal(b, date));
  return repeatPresets(date).find((p) => same(p.repeat, r))?.id ?? null;
}

/** A rule with its defaults filled in from the date, and without its end (for comparing). */
function normal(r: Repeat, date: string) {
  const d = dayOf(date);
  return {
    every: r.every,
    unit: r.unit,
    days: r.unit === "week" && !r.fromDone ? (r.days?.length ? r.days : [d.getUTCDay()]) : null,
    nth: r.unit === "month" ? r.nth ?? null : null,
    monthDay: (r.unit === "month" && !r.nth) || r.unit === "year" ? r.monthDay ?? d.getUTCDate() : null,
    fromDone: !!r.fromDone,
    until: r.until ?? null,
    left: r.left ?? null,
  };
}

/** The rule in words: "Every week on Wednesday", "Every 2 months on the last Friday, 3 more times". */
export function repeatLabel(r: Repeat, date: string): string {
  const d = dayOf(date);
  const n = normal(r, date);
  const unitWord = (u: string) => (r.every === 1 ? u : `${r.every} ${u}s`);
  let s: string;
  if (r.fromDone) s = `${r.every === 1 ? `1 ${r.unit}` : `${r.every} ${r.unit}s`} after it's done`.replace(/^1 day/, "A day").replace(/^1 (\w+)/, "A $1");
  else if (r.unit === "day") s = r.every === 1 ? "Every day" : `Every ${r.every} days`;
  else if (r.unit === "week") {
    const days = n.days!;
    const weekdays = days.length === 5 && [1, 2, 3, 4, 5].every((x) => days.includes(x));
    const names = weekdays ? "weekdays" : days.length === 7 ? "every day" : days.map((x) => (days.length > 2 ? SHORT_DAYS[x] : WEEKDAY_NAMES[x])).join(days.length === 2 ? " and " : ", ");
    if (weekdays && r.every === 1) s = "Every weekday";
    else s = `Every ${unitWord("week")} on ${names}`;
  } else if (r.unit === "month") {
    s = `Every ${unitWord("month")} on the ${n.nth ? `${nthLabel(n.nth)} ${WEEKDAY_NAMES[d.getUTCDay()]}` : ordinal(n.monthDay!)}`;
  } else s = `Every ${unitWord("year")} on ${MONTH_NAMES[d.getUTCMonth()]} ${n.monthDay}`;
  if (r.until) s += `, until ${MONTH_NAMES[dayOf(r.until).getUTCMonth()].slice(0, 3)} ${dayOf(r.until).getUTCDate()}, ${r.until.slice(0, 4)}`;
  else if (r.left) s += r.left === 1 ? ", last time" : `, ${r.left} times`;
  return s;
}

/** The date in month `m` (0-11) of year `y` that a monthly or yearly series is on. */
function dateInMonth(r: Repeat, anchor: string, y: number, m: number): string {
  const a = dayOf(anchor);
  if (r.unit === "month" && r.nth) {
    const wd = a.getUTCDay();
    if (r.nth === -1) {
      const last = lastDay(y, m);
      const back = (new Date(Date.UTC(y, m, last)).getUTCDay() - wd + 7) % 7;
      return iso(new Date(Date.UTC(y, m, last - back)));
    }
    const first = (wd - new Date(Date.UTC(y, m, 1)).getUTCDay() + 7) % 7;
    return iso(new Date(Date.UTC(y, m, 1 + first + 7 * (r.nth - 1))));
  }
  const day = Math.min(r.monthDay ?? a.getUTCDate(), lastDay(y, m));
  return iso(new Date(Date.UTC(y, m, day)));
}

/**
 * The next due date of a series (YYYY-MM-DD), or null when it has ended.
 * `due`: the due date of the task just done. `today`: the day it was done, where the person is.
 */
export function nextDue(r: Repeat, due: string, today: string): string | null {
  if (r.left !== undefined && r.left <= 1) return null;
  let next: string | null = null;
  if (r.fromDone) {
    if (r.unit === "day") next = addDays(today, r.every);
    else if (r.unit === "week") next = addDays(today, 7 * r.every);
    else {
      const t = dayOf(today);
      const months = r.unit === "month" ? r.every : 12 * r.every;
      const total = t.getUTCMonth() + months;
      const y = t.getUTCFullYear() + Math.floor(total / 12);
      const m = total % 12;
      next = iso(new Date(Date.UTC(y, m, Math.min(t.getUTCDate(), lastDay(y, m)))));
    }
  } else {
    const after = today > due ? today : due;
    if (r.unit === "day") {
      const k = Math.floor(daysBetween(due, after) / r.every) + 1;
      next = addDays(due, k * r.every);
    } else if (r.unit === "week") {
      const days = r.days?.length ? r.days : [dayOf(due).getUTCDay()];
      // Weeks start on Sunday; the series is on every `every`th week from the due date's week.
      const week0 = addDays(due, -dayOf(due).getUTCDay());
      for (let i = 1; i <= 7 * r.every + 7; i++) {
        const c = addDays(after, i);
        const weeks = Math.round(daysBetween(week0, addDays(c, -dayOf(c).getUTCDay())) / 7);
        if (weeks % r.every === 0 && days.includes(dayOf(c).getUTCDay())) {
          next = c;
          break;
        }
      }
    } else {
      const a = dayOf(due);
      const step = r.unit === "month" ? r.every : 12 * r.every;
      for (let k = 1; k <= 2400; k++) {
        const total = a.getUTCMonth() + k * step;
        const c = dateInMonth(r, due, a.getUTCFullYear() + Math.floor(total / 12), total % 12);
        if (c > after) {
          next = c;
          break;
        }
      }
    }
  }
  if (!next || (r.until && next > r.until)) return null;
  return next;
}

/** The rule the next task of a series carries (one fewer left). */
export function nextRepeat(r: Repeat): Repeat {
  return r.left !== undefined ? { ...r, left: r.left - 1 } : r;
}

/**
 * The Due value of the next task: the same time and length (a date range keeps its length), the
 * reminder and the rule. null when the series has ended.
 */
export function nextDueValue<T extends { start: string; end?: string; repeat?: Repeat }>(v: T, today: string): T | null {
  const r = cleanRepeat(v.repeat);
  if (!r) return null;
  const date = v.start.slice(0, 10);
  const next = nextDue(r, date, today);
  if (!next) return null;
  const shift = daysBetween(date, next);
  const out: T = { ...v, start: next + v.start.slice(10), repeat: nextRepeat(r) };
  if (v.end) out.end = addDays(v.end.slice(0, 10), shift) + v.end.slice(10);
  return out;
}
