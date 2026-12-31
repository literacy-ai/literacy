// Reminders: a date (an @date in a page, or a Date property of a database row) can remind
// people at a chosen time before it. Shared by the server (which schedules and sends them) and
// the web app (which sets and shows them). Keep in sync on both sides.
//
// - A date without a time reminds at 9:00 AM: on the day, or 1 day, 2 days or 1 week before.
// - A date with a time reminds at the time, or 5 minutes to 2 days before.
// - Dates are stored as wall-clock values ("2026-12-20", "15:30"), so a reminder also keeps the
//   time zone it was set in: the server needs it to know when 9:00 AM is.

/** How long before the date a reminder goes off. "" means no reminder. */
export type Reminder = "" | "0" | "5m" | "10m" | "15m" | "30m" | "1h" | "2h" | "1d" | "2d" | "1w";

import { cleanRepeat, type Repeat } from "./tasks.ts";

const MINUTE = 60_000;
const OFFSET_MS: Record<Exclude<Reminder, "">, number> = {
  "0": 0,
  "5m": 5 * MINUTE,
  "10m": 10 * MINUTE,
  "15m": 15 * MINUTE,
  "30m": 30 * MINUTE,
  "1h": 60 * MINUTE,
  "2h": 120 * MINUTE,
  "1d": 1440 * MINUTE,
  "2d": 2880 * MINUTE,
  "1w": 10080 * MINUTE,
};

/** The hour a reminder for a date without a time goes off. */
export const DAY_REMINDER_TIME = "09:00";

export const DAY_OPTIONS: { id: Reminder; label: string }[] = [
  { id: "", label: "None" },
  { id: "0", label: "On day of event (9:00 AM)" },
  { id: "1d", label: "1 day before (9:00 AM)" },
  { id: "2d", label: "2 days before (9:00 AM)" },
  { id: "1w", label: "1 week before (9:00 AM)" },
];

export const TIME_OPTIONS: { id: Reminder; label: string }[] = [
  { id: "", label: "None" },
  { id: "0", label: "At time of event" },
  { id: "5m", label: "5 minutes before" },
  { id: "10m", label: "10 minutes before" },
  { id: "15m", label: "15 minutes before" },
  { id: "30m", label: "30 minutes before" },
  { id: "1h", label: "1 hour before" },
  { id: "2h", label: "2 hours before" },
  { id: "1d", label: "1 day before" },
  { id: "2d", label: "2 days before" },
];

export const reminderOptions = (hasTime: boolean) => (hasTime ? TIME_OPTIONS : DAY_OPTIONS);

export const isReminder = (v: unknown): v is Exclude<Reminder, ""> => typeof v === "string" && Object.hasOwn(OFFSET_MS, v);

/**
 * The reminder as it applies to a date with or without a time. Turning the time on or off keeps
 * a reminder: one that has no match ("1w" with a time, "5m" without) becomes "on the day / at the time".
 */
export function fitReminder(r: unknown, hasTime: boolean): Reminder {
  if (!isReminder(r)) return "";
  return reminderOptions(hasTime).some((o) => o.id === r) ? r : "0";
}

export function reminderLabel(r: Reminder, hasTime: boolean): string {
  return reminderOptions(hasTime).find((o) => o.id === r)?.label ?? "None";
}

export function isTimeZone(v: unknown): v is string {
  if (typeof v !== "string" || !v || v.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: v });
    return true;
  } catch {
    return false;
  }
}

/** The zone a browser counts in: the one picked in Settings, else the device's. */
export function deviceZone(picked?: string): string {
  if (picked && isTimeZone(picked)) return picked;
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

const zoneParts = new Map<string, Intl.DateTimeFormat>();

/** The wall clock in `tz` at instant `ms`: { date: "YYYY-MM-DD", time: "HH:MM" }. */
export function wallClock(ms: number, tz: string): { date: string; time: string } {
  let f = zoneParts.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: isTimeZone(tz) ? tz : "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    zoneParts.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(ms).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour === "24" ? "00" : p.hour}:${p.minute}` };
}

/** Minutes `tz` is ahead of UTC at instant `ms`. */
function zoneOffset(ms: number, tz: string): number {
  const w = wallClock(ms, tz);
  const [y, m, d] = w.date.split("-").map(Number);
  const [h, mi] = w.time.split(":").map(Number);
  return Math.round((Date.UTC(y, m - 1, d, h, mi) - Math.floor(ms / MINUTE) * MINUTE) / MINUTE);
}

/**
 * The instant a wall-clock time happens in `tz`. A time skipped by a clock change (2:30 on the
 * night clocks go forward) counts as just after it; a time that happens twice, as the first.
 */
export function zonedInstant(date: string, time: string, tz: string): number | null {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const tm = /^(\d{2}):(\d{2})$/.exec(time);
  if (!dm || !tm) return null;
  const local = Date.UTC(+dm[1], +dm[2] - 1, +dm[3], +tm[1], +tm[2]);
  if (!Number.isFinite(local)) return null;
  const zone = isTimeZone(tz) ? tz : "UTC";
  // Two passes settle on the offset in force at that time (it may differ from the guess's).
  const first = local - zoneOffset(local, zone) * MINUTE;
  const second = local - zoneOffset(first, zone) * MINUTE;
  if (second === first) return first;
  // Around a clock change: take the earlier instant that shows this wall time, else the later one.
  const a = Math.min(first, second);
  return wallClock(a, zone).time === time ? a : Math.max(first, second);
}

/** When a reminder goes off (ms), or null when there is none or the date is not valid. */
export function reminderAt(date: string, time: string, reminder: unknown, tz: string): number | null {
  const hasTime = !!time;
  const r = fitReminder(reminder, hasTime);
  if (!r) return null;
  const at = zonedInstant(date, hasTime ? time : DAY_REMINDER_TIME, tz);
  if (at === null) return null;
  if (hasTime) return at - OFFSET_MS[r];
  // Whole days before 9:00 AM on the day: the same wall time, also across a clock change.
  const days = Math.round(OFFSET_MS[r] / (1440 * MINUTE));
  if (!days) return at;
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return zonedInstant(d.toISOString().slice(0, 10), DAY_REMINDER_TIME, tz);
}

/** "2026-12-20T15:30" -> { date, time } (the shape of a Date property's start). */
export function splitStart(start: string): { date: string; time: string } {
  return { date: start.slice(0, 10), time: start.length > 10 && start[10] === "T" ? start.slice(11, 16) : "" };
}

/** A Date property value with a reminder (database rows). `by`: who is reminded (the server sets it). */
export type DateWithReminder = { start: string; end?: string; reminder?: Exclude<Reminder, "">; tz?: string; by?: string; repeat?: Repeat };

/** The reminder fields of a date value from a client, checked. Missing or invalid: no reminder. */
export function cleanReminderFields(v: Record<string, unknown>): Pick<DateWithReminder, "reminder" | "tz" | "by"> {
  if (!isReminder(v.reminder) || !isTimeZone(v.tz)) return {};
  return { reminder: v.reminder, tz: v.tz, ...(typeof v.by === "string" && v.by.length <= 64 ? { by: v.by } : {}) };
}

// ---------------------------------------------------------------------------
// "@remind tomorrow 7pm": a date and time typed in words.

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

const pad = (n: number) => String(n).padStart(2, "0");
const iso = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const dayOf = (s: string) => new Date(`${s}T00:00:00Z`);
const addDays = (s: string, n: number) => {
  const d = dayOf(s);
  d.setUTCDate(d.getUTCDate() + n);
  return iso(d);
};

const weekday = (w: string) => WEEKDAYS.findIndex((d) => w.length >= 3 && d.startsWith(w));
const month = (w: string) => MONTHS.findIndex((m) => w.length >= 3 && m.startsWith(w));

/** "7pm", "7:30 pm", "19:00", "noon", "midnight" -> "HH:MM". Takes it out of the text. */
function takeTime(text: string): { time: string; rest: string } | null {
  const words = /\b(noon|midday|midnight)\b/.exec(text);
  if (words) return { time: words[1] === "midnight" ? "00:00" : "12:00", rest: text.replace(words[0], " ") };
  // With am/pm, or hh:mm, or a bare hour right after "at".
  const re = /(?:\bat\s+)?\b(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.|a|p)\b|\b(?:at\s+)?(\d{1,2}):(\d{2})\b|\bat\s+(\d{1,2})\b/;
  const m = re.exec(text);
  if (!m) return null;
  let h: number;
  let min: number;
  if (m[1] !== undefined) {
    h = +m[1];
    min = m[2] ? +m[2] : 0;
    const pm = m[3].startsWith("p");
    if (h < 1 || h > 12) return null;
    if (h === 12) h = 0;
    if (pm) h += 12;
  } else if (m[4] !== undefined) {
    h = +m[4];
    min = +m[5];
  } else {
    h = +m[6];
    min = 0;
  }
  if (h > 23 || min > 59) return null;
  return { time: `${pad(h)}:${pad(min)}`, rest: text.replace(m[0], " ") };
}

/** The day named by the words left over (no time in them), counted from `today`. */
function takeDay(text: string, today: string): { date: string; time?: string } | null | "none" {
  const t = text.replace(/[,]/g, " ").replace(/\b(on|at|the|of)\b/g, " ").replace(/\s+/g, " ").trim();
  if (!t) return "none";
  if (/^(today|tod|now)$/.test(t)) return { date: today };
  if (/^(tomorrow|tmr|tmrw|tom)$/.test(t)) return { date: addDays(today, 1) };
  if (/^yesterday$/.test(t)) return { date: addDays(today, -1) };
  if (/^next week$/.test(t)) return { date: addDays(today, 7) };
  if (/^next month$/.test(t)) {
    const d = dayOf(today);
    d.setUTCMonth(d.getUTCMonth() + 1);
    return { date: iso(d) };
  }
  // "in 3 days", "in 2 weeks", "in 1 month"
  const rel = /^in (\d{1,3}|a|an|one) (day|week|month|year)s?$/.exec(t);
  if (rel) {
    const n = /^\d/.test(rel[1]) ? +rel[1] : 1;
    const d = dayOf(today);
    if (rel[2] === "day") d.setUTCDate(d.getUTCDate() + n);
    else if (rel[2] === "week") d.setUTCDate(d.getUTCDate() + 7 * n);
    else if (rel[2] === "month") d.setUTCMonth(d.getUTCMonth() + n);
    else d.setUTCFullYear(d.getUTCFullYear() + n);
    return { date: iso(d) };
  }
  // "monday", "next fri", "this wed": the next one after today.
  const wd = /^(?:(next|this|coming) )?([a-z]+)$/.exec(t);
  if (wd && weekday(wd[2]) >= 0) {
    const want = weekday(wd[2]);
    const now = dayOf(today).getUTCDay();
    let ahead = (want - now + 7) % 7;
    if (ahead === 0 && wd[1] !== "this") ahead = 7;
    return { date: addDays(today, ahead) };
  }
  // 2026-12-20
  const isoM = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(t);
  if (isoM) return valid(+isoM[1], +isoM[2], +isoM[3]);
  // "dec 20", "december 20 2026", "20 dec", "20 december 2026"
  const md = /^([a-z]+)\.? (\d{1,2})(?:st|nd|rd|th)?(?: (\d{4}))?$/.exec(t) ?? null;
  const dm = /^(\d{1,2})(?:st|nd|rd|th)? ([a-z]+)\.?(?: (\d{4}))?$/.exec(t) ?? null;
  const named = md ? { m: month(md[1]), d: +md[2], y: md[3] } : dm ? { m: month(dm[2]), d: +dm[1], y: dm[3] } : null;
  if (named && named.m >= 0) return yearAhead(named.y, named.m + 1, named.d, today);
  // 12/20 or 12/20/2026 (month first)
  const slash = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/.exec(t);
  if (slash) return yearAhead(slash[3] && slash[3].length === 2 ? `20${slash[3]}` : slash[3], +slash[1], +slash[2], today);
  return null;
}

function valid(y: number, m: number, d: number): { date: string } | null {
  const out = new Date(Date.UTC(y, m - 1, d));
  return out.getUTCFullYear() === y && out.getUTCMonth() === m - 1 && out.getUTCDate() === d ? { date: iso(out) } : null;
}

/** A day and month without a year: this year, or next year when it has passed. */
function yearAhead(y: string | undefined, m: number, d: number, today: string) {
  if (y) return valid(+y, m, d);
  const year = +today.slice(0, 4);
  const hit = valid(year, m, d);
  if (hit && hit.date < today) return valid(year + 1, m, d);
  return hit;
}

/**
 * A date and time typed in words, as `@remind` takes them: "tomorrow", "7pm", "wednesday at
 * 1pm", "dec 20", "in 2 hours". `now`: the wall clock where the person is. A time alone means
 * today, or tomorrow once that time has passed. null: not a date.
 */
export function parseWhen(input: string, now: { date: string; time: string }): { date: string; time: string } | null {
  let text = ` ${input.toLowerCase().trim()} `;
  if (!text.trim()) return null;
  // "in 30 minutes", "in 2 hours": an exact time from now.
  const soon = /^\s*in (\d{1,3}|a|an|one|half an?) (minute|min|hour|hr)s?\s*$/.exec(text);
  if (soon) {
    const n = soon[1].startsWith("half") ? 30 : /^\d/.test(soon[1]) ? +soon[1] : 1;
    const mins = soon[2].startsWith("h") && !soon[1].startsWith("half") ? n * 60 : n;
    const [h, m] = now.time.split(":").map(Number);
    const total = h * 60 + m + mins;
    return { date: addDays(now.date, Math.floor(total / 1440)), time: `${pad(Math.floor((total % 1440) / 60))}:${pad(total % 60)}` };
  }
  const t = takeTime(text);
  if (t) text = t.rest;
  const day = takeDay(text, now.date);
  if (day === null) return null;
  if (day === "none") {
    if (!t) return null;
    return { date: t.time <= now.time ? addDays(now.date, 1) : now.date, time: t.time };
  }
  return { date: day.date, time: t?.time ?? "" };
}

// ---------------------------------------------------------------------------
// Database values from clients: who a reminder belongs to is the server's to say.

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Reminder fields of incoming Date values, checked (the server calls this on every write of row
 * values): invalid ones are dropped, and `by` is the caller unless the value keeps the stored
 * reminder's owner (someone else moving the date of your reminder keeps it yours). Nobody can set
 * a reminder for someone else. Changes `props` in place.
 */
export function stampReminders<T>(props: Record<string, T>, current: Record<string, unknown> | null | undefined, userId: string): Record<string, T> {
  for (const [k, v] of Object.entries(props)) {
    if (!isRecord(v) || typeof v.start !== "string") continue;
    const { reminder, tz, by } = cleanReminderFields(v);
    const clean: DateWithReminder = typeof v.end === "string" ? { start: v.start, end: v.end } : { start: v.start };
    // A repeat rule (task databases' Due dates) is kept, checked.
    const repeat = cleanRepeat(v.repeat);
    if (repeat) clean.repeat = repeat;
    if (reminder && tz) {
      const prev = current?.[k];
      const owner = isRecord(prev) && typeof prev.by === "string" && prev.reminder ? prev.by : null;
      clean.reminder = reminder;
      clean.tz = tz;
      clean.by = by && by === owner ? owner : userId;
    }
    props[k] = clean as T;
  }
  return props;
}
