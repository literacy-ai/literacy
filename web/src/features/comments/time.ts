// Relative comment times: "Just now", "2m ago", "3h ago", "Yesterday",
// then a short date. The full date and time is the tooltip.
import { useEffect, useState } from "react";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const startOfDay = (t: number) => {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

export function relativeTime(at: number, now = Date.now()): string {
  const diff = Math.max(0, now - at);
  if (diff < MIN) return "Just now";
  if (diff < HOUR) return `${Math.floor(diff / MIN)}m ago`;
  if (diff < DAY) return `${Math.floor(diff / HOUR)}h ago`;
  const days = Math.round((startOfDay(now) - startOfDay(at)) / DAY);
  if (days <= 1) return "Yesterday";
  if (days < 7) return `${days}d ago`;
  const d = new Date(at);
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return d.toLocaleDateString(undefined, sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
}

export const fullTime = (at: number) => new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

// One timer for every comment on screen.
const listeners = new Set<() => void>();
let timer = 0;

/** The current time, refreshed every 30 seconds, so "Just now" turns into "1m ago" on its own. */
export function useNow(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const on = () => setNow(Date.now());
    listeners.add(on);
    if (!timer) timer = window.setInterval(() => listeners.forEach((f) => f()), 30_000);
    return () => {
      listeners.delete(on);
      if (!listeners.size) {
        clearInterval(timer);
        timer = 0;
      }
    };
  }, []);
  return now;
}
