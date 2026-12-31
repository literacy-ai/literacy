// shared/reminders.ts: when reminders go off, "@remind" words, and who a row's reminder belongs to.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fitReminder, parseWhen, reminderAt, stampReminders, zonedInstant } from "../shared/reminders.ts";

const at = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

test("a date without a time reminds at 9:00 AM where it was set, whole days before", () => {
  assert.equal(at(reminderAt("2026-12-28", "", "0", "Asia/Jerusalem")), "2026-12-28T07:00:00.000Z");
  assert.equal(at(reminderAt("2026-12-28", "", "1d", "Asia/Jerusalem")), "2026-12-27T07:00:00.000Z");
  // A week before, across the change to summer time: still 9:00 AM on the wall.
  assert.equal(at(reminderAt("2026-03-30", "", "1w", "Europe/Paris")), "2026-03-23T08:00:00.000Z");
});

test("a date with a time reminds at it, or minutes to days before", () => {
  assert.equal(at(reminderAt("2026-12-28", "15:00", "0", "UTC")), "2026-12-28T15:00:00.000Z");
  assert.equal(at(reminderAt("2026-12-28", "15:00", "30m", "UTC")), "2026-12-28T14:30:00.000Z");
  assert.equal(at(reminderAt("2026-12-28", "15:00", "2d", "America/New_York")), "2026-12-26T20:00:00.000Z");
});

test("no reminder, or a date that is not one, never goes off", () => {
  assert.equal(reminderAt("2026-12-28", "", "", "UTC"), null);
  assert.equal(reminderAt("2026-12-28", "", "soon", "UTC"), null);
  assert.equal(reminderAt("not a date", "", "0", "UTC"), null);
});

test("wall times skipped or repeated by a clock change", () => {
  // 2:30 does not happen in New York on 2026-03-08: just after the jump.
  assert.equal(at(zonedInstant("2026-03-08", "02:30", "America/New_York")), "2026-03-08T07:30:00.000Z");
  // 1:30 happens twice on 2026-11-01: the first.
  assert.equal(at(zonedInstant("2026-11-01", "01:30", "America/New_York")), "2026-11-01T05:30:00.000Z");
});

test("turning the time on or off keeps a reminder that fits", () => {
  assert.equal(fitReminder("1w", true), "0");
  assert.equal(fitReminder("5m", false), "0");
  assert.equal(fitReminder("1d", true), "1d");
  assert.equal(fitReminder("", true), "");
});

test("@remind words", () => {
  const now = { date: "2026-12-27", time: "10:15" }; // a Sunday
  const cases: [string, { date: string; time: string } | null][] = [
    ["tomorrow", { date: "2026-12-28", time: "" }],
    ["7pm", { date: "2026-12-27", time: "19:00" }],
    ["9am", { date: "2026-12-28", time: "09:00" }], // passed today: tomorrow
    ["wednesday at 1pm", { date: "2026-12-30", time: "13:00" }],
    ["sunday", { date: "2027-01-03", time: "" }],
    ["this sunday", { date: "2026-12-27", time: "" }],
    ["dec 20", { date: "2027-12-20", time: "" }], // passed this year: next year
    ["12/31", { date: "2026-12-31", time: "" }],
    ["in 2 hours", { date: "2026-12-27", time: "12:15" }],
    ["in 3 days", { date: "2026-12-30", time: "" }],
    ["tomorrow at 7:30pm", { date: "2026-12-28", time: "19:30" }],
    ["noon", { date: "2026-12-27", time: "12:00" }],
    ["garbage", null],
    ["", null],
  ];
  for (const [words, want] of cases) assert.deepEqual(parseWhen(words, now), want, words);
});

test("a row's reminder belongs to whoever set it; nobody sets one for someone else", () => {
  const value = { start: "2026-12-28", reminder: "1d", tz: "UTC", by: "sam", extra: 1 };
  // New: the caller's, whatever it claims.
  assert.deepEqual(stampReminders({ due: { ...value } }, null, "maya").due, { start: "2026-12-28", reminder: "1d", tz: "UTC", by: "maya" });
  // Someone else moving Sam's reminder keeps it Sam's.
  const stored = { due: { start: "2026-12-20", reminder: "1d", tz: "UTC", by: "sam" } };
  assert.equal((stampReminders({ due: { ...value } }, stored, "maya").due as { by: string }).by, "sam");
  // Invalid reminder fields are dropped, the date stays.
  assert.deepEqual(stampReminders({ due: { start: "2026-12-28", reminder: "later", tz: "Mars/Base" } }, null, "maya").due, { start: "2026-12-28" });
  // Other values are left alone.
  assert.deepEqual(stampReminders({ tags: ["a"], n: 3 }, null, "maya"), { tags: ["a"], n: 3 });
});
