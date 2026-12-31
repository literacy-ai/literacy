import type { UserSettings } from "./types.ts";

// Keep display choices local to the browser. Never share them across server requests.
let browserZone: string | undefined;
let dateFormat: NonNullable<UserSettings["dateFormat"]> = "full";
let numberStyle: NonNullable<UserSettings["numberStyle"]> = "plain";
const listeners = new Set<() => void>();

export function setBrowserFormats(settings?: UserSettings) {
  if (typeof window === "undefined") return;
  const zone = settings?.timezone ?? undefined;
  const dates = settings?.dateFormat ?? "full";
  numberStyle = settings?.numberStyle ?? "plain";
  if (zone === browserZone && dates === dateFormat) return;
  browserZone = zone;
  dateFormat = dates;
  for (const fn of listeners) fn();
}

export const calendarZone = () => browserZone;
export const preferredDate = () => dateFormat;
export const preferredNumber = () => numberStyle;

export function numericDate(d: Date, fmt: "mdy" | "dmy" | "ymd") {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return fmt === "mdy" ? `${m}/${day}/${y}` : fmt === "dmy" ? `${day}/${m}/${y}` : `${y}/${m}/${day}`;
}

export function onCalendarChange(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// Reuse formatters across rows, including on a server serving multiple zones.
const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(zone: string, kind: "date" | "12" | "24") {
  const key = zone + ":" + kind;
  let fmt = formatters.get(key);
  if (!fmt) {
    const options: Intl.DateTimeFormatOptions = kind === "date"
      ? { year: "numeric", month: "2-digit", day: "2-digit" }
      : { hour: kind === "24" ? "2-digit" : "numeric", minute: "2-digit", hourCycle: kind === "24" ? "h23" : "h12" };
    try {
      fmt = new Intl.DateTimeFormat("en-US", { ...options, timeZone: zone });
    } catch {
      // A device may not yet recognize a newer IANA name.
      fmt = new Intl.DateTimeFormat("en-US", options);
    }
    formatters.set(key, fmt);
  }
  return fmt;
}

/** Project an instant onto a calendar day. The result is for date arithmetic
 * only. Never shift a stored date or a time entered without a zone. */
export function calendarDay(ms = Date.now(), zone = browserZone) {
  if (!zone) {
    const d = new Date(ms);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate());
  }
  const [m, d, y] = formatter(zone, "date").format(ms).split("/").map(Number);
  return new Date(y, m - 1, d);
}

export function calendarTime(ms: number, zone: string, h24: boolean) {
  return formatter(zone, h24 ? "24" : "12").format(ms);
}

/** First instant of a calendar day for search filters. Find the boundary
 * itself, since a zone may change offset at midnight or skip a day. */
export function dayBoundary(day: Date, zone = browserZone): number {
  if (!zone) return day.getTime();
  const utc = Date.UTC(day.getFullYear(), day.getMonth(), day.getDate());
  let lo = utc - 86400000;
  let hi = utc + 86400000;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (calendarDay(mid, zone) < day) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
