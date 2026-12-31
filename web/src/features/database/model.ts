// Moved to shared/ so the server (agent API) can use the same logic.
export * from "../../../../shared/dbModel";
import { TITLE_PROP_ID, type DatabaseSchema } from "../../../../shared/types";
import { fitReminder, type DateWithReminder } from "../../../../shared/reminders";
import { cleanRepeat, nthOf, type Repeat } from "../../../../shared/tasks";

/**
 * A moved or resized date keeps the reminder of the value it replaces (and its zone and owner,
 * so it stays the reminder of whoever set it). The reminder is fitted to the new value's time.
 * A repeat rule goes along too, following the new date (see followRepeat).
 */
export function keepReminder(old: unknown, next: { start: string; end?: string }): DateWithReminder {
  if (!old || typeof old !== "object" || Array.isArray(old)) return next;
  const o = old as Partial<DateWithReminder>;
  const repeat = typeof o.start === "string" ? followRepeat(o.repeat, o.start, next.start) : cleanRepeat(o.repeat);
  const out: DateWithReminder = repeat ? { ...next, repeat } : next;
  const reminder = fitReminder(o.reminder, next.start.includes("T"));
  if (!reminder || !o.tz) return out;
  return { ...out, reminder, tz: o.tz, ...(o.by ? { by: o.by } : {}) };
}

const dayOf = (s: string) => new Date(`${s.slice(0, 10)}T00:00:00Z`);

/**
 * A repeat rule after its date moved: the parts taken from the old date follow the new one, so
 * "Every week on Wednesday" becomes "Every week on Friday" when the date moves to a Friday.
 * A single weekly day, the day of the month and "the nth weekday" follow; anything else (several
 * days, a day of the month a short month had cut back) is kept as set.
 */
export function followRepeat(r: unknown, oldStart: string, newStart: string): Repeat | undefined {
  const rule = cleanRepeat(r);
  const a = oldStart.slice(0, 10);
  const b = newStart.slice(0, 10);
  if (!rule || a === b || Number.isNaN(dayOf(a).getTime()) || Number.isNaN(dayOf(b).getTime())) return rule;
  const out: Repeat = { ...rule };
  if (out.days?.length === 1 && out.days[0] === dayOf(a).getUTCDay()) out.days = [dayOf(b).getUTCDay()];
  if (out.monthDay === dayOf(a).getUTCDate()) out.monthDay = dayOf(b).getUTCDate();
  if (out.nth && out.nth === nthOf(a)) out.nth = nthOf(b);
  return cleanRepeat(out);
}

/** Row pages and their exports share the pin order, independent of table columns. */
export function rowPageProps(schema: DatabaseSchema) {
  return schema.properties.filter(p => p.id !== TITLE_PROP_ID)
    .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned));
}
