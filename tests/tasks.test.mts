// shared/tasks.ts: task settings, done values and when a repeating task is next due.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cleanRepeat,
  doneValue,
  fitTaskSettings,
  guessTaskSettings,
  isDoneValue,
  nextDue,
  nextDueValue,
  nthOf,
  presetOf,
  repeatLabel,
  repeatPresets,
  type Repeat,
} from "../shared/tasks.ts";
import { stampReminders } from "../shared/reminders.ts";
import type { PropertyDef } from "../shared/types.ts";

const status: PropertyDef = {
  id: "s",
  name: "Status",
  type: "status",
  options: [
    { id: "t", name: "Not started", color: "gray", group: "todo" },
    { id: "p", name: "Doing", color: "blue", group: "in_progress" },
    { id: "d", name: "Done", color: "green", group: "complete" },
  ],
};

test("the setting is guessed from names first, then the first property of the right type", () => {
  const props: PropertyDef[] = [
    { id: "title", name: "Name", type: "text" },
    { id: "rev", name: "Reviewer", type: "person" },
    { id: "own", name: "Owner", type: "person" },
    status,
    { id: "start", name: "Start", type: "date" },
    { id: "due", name: "Deadline", type: "date" },
  ];
  assert.deepEqual(guessTaskSettings(props), { assignee: "own", done: "s", due: "due" });
  // Nothing named like the role: the first of the type. None of the type: "".
  assert.deepEqual(guessTaskSettings([props[0], props[1], { id: "c", name: "Ok", type: "checkbox" }]), { assignee: "rev", done: "c", due: "" });
  // A property that changed type is cleared.
  const fit = fitTaskSettings({ enabled: true, assignee: "own", done: "s", due: "title" }, props);
  assert.deepEqual(fit, { enabled: true, assignee: "own", done: "s", due: "" });
});

test("done is the Complete group of a status, or a ticked checkbox; open again is the first To-do", () => {
  assert.equal(isDoneValue(status, "d"), true);
  assert.equal(isDoneValue(status, "p"), false);
  assert.equal(isDoneValue(status, null), false);
  assert.equal(isDoneValue({ id: "c", name: "Done", type: "checkbox" }, true), true);
  assert.equal(doneValue(status, true), "d");
  assert.equal(doneValue(status, false), "t");
  assert.equal(doneValue({ id: "c", name: "Done", type: "checkbox" }, false), false);
  // Options without a group: guessed from the name.
  assert.equal(doneValue({ ...status, options: [{ id: "x", name: "Todo", color: "gray" }, { id: "y", name: "Finished", color: "green" }] }, true), "y");
});

test("rules from clients are checked", () => {
  assert.equal(cleanRepeat({ every: 0, unit: "day" }), undefined);
  assert.equal(cleanRepeat({ every: 1, unit: "hour" }), undefined);
  assert.equal(cleanRepeat("weekly"), undefined);
  assert.deepEqual(cleanRepeat({ every: 2, unit: "week", days: [5, 1, 1, 9], junk: 1 }), { every: 2, unit: "week", days: [1, 5] });
  assert.deepEqual(cleanRepeat({ every: 1, unit: "month", nth: -1, monthDay: 30 }), { every: 1, unit: "month", nth: -1 });
  // An end date wins over a count; counting from done drops the days.
  assert.deepEqual(cleanRepeat({ every: 1, unit: "week", days: [1], until: "2027-03-01", left: 3, fromDone: true }), { every: 1, unit: "week", until: "2027-03-01", fromDone: true });
});

test("the menu is written from the picked date", () => {
  // Wednesday, December 30, 2026: the last Wednesday of the month.
  const labels = repeatPresets("2026-12-30").map((p) => p.label);
  assert.deepEqual(labels, ["Every day", "Every weekday (Mon–Fri)", "Every week on Wednesday", "Every month on the 30th", "Every year on December 30"]);
  assert.equal(nthOf("2026-12-30"), -1);
  assert.equal(nthOf("2026-12-09"), 2);
  assert.equal(presetOf({ every: 1, unit: "week", days: [3] }, "2026-12-30"), "week");
  assert.equal(presetOf({ every: 1, unit: "week" }, "2026-12-30"), "week");
  assert.equal(presetOf({ every: 2, unit: "week" }, "2026-12-30"), null);
  assert.equal(presetOf(undefined, "2026-12-30"), "never");
  assert.equal(repeatLabel({ every: 2, unit: "month", nth: -1 }, "2026-12-30"), "Every 2 months on the last Wednesday");
  assert.equal(repeatLabel({ every: 1, unit: "week", days: [1, 2, 3, 4, 5] }, "2026-12-30"), "Every weekday");
  assert.equal(repeatLabel({ every: 3, unit: "day", fromDone: true }, "2026-12-30"), "3 days after it's done");
  assert.equal(repeatLabel({ every: 1, unit: "week", fromDone: true, left: 4 }, "2026-12-30"), "A week after it's done, 4 times");
});

test("the next one is due after both the old due date and today", () => {
  const weekly: Repeat = { every: 1, unit: "week", days: [3] };
  // Done on time or early: the next week.
  assert.equal(nextDue(weekly, "2026-12-30", "2026-12-28"), "2027-01-06");
  assert.equal(nextDue(weekly, "2026-12-30", "2026-12-30"), "2027-01-06");
  // Done three weeks late: one new task, the next Wednesday after today.
  assert.equal(nextDue(weekly, "2026-12-02", "2026-12-27"), "2026-12-30");
  // Weekdays: Friday's is next due on Monday.
  assert.equal(nextDue({ every: 1, unit: "week", days: [1, 2, 3, 4, 5] }, "2027-01-01", "2027-01-01"), "2027-01-04");
  // Every 2 weeks on Monday and Thursday, from a Monday: the same week's Thursday, then two weeks on.
  const biweekly: Repeat = { every: 2, unit: "week", days: [1, 4] };
  assert.equal(nextDue(biweekly, "2027-01-04", "2027-01-04"), "2027-01-07");
  assert.equal(nextDue(biweekly, "2027-01-07", "2027-01-07"), "2027-01-18");
  // Every 3 days stays on its own rhythm.
  assert.equal(nextDue({ every: 3, unit: "day" }, "2026-12-20", "2026-12-27"), "2026-12-29");
});

test("months keep their day, shorter months use their last day", () => {
  const monthly: Repeat = { every: 1, unit: "month", monthDay: 31 };
  assert.equal(nextDue(monthly, "2027-01-31", "2027-01-31"), "2027-02-28");
  // No drift: the 31st again after February.
  assert.equal(nextDue(monthly, "2027-02-28", "2027-02-28"), "2027-03-31");
  // The last Wednesday of the month.
  assert.equal(nextDue({ every: 1, unit: "month", nth: -1 }, "2026-12-30", "2026-12-30"), "2027-01-27");
  // The second Wednesday.
  assert.equal(nextDue({ every: 1, unit: "month", nth: 2 }, "2026-12-09", "2026-12-09"), "2027-01-13");
  // February 29 in a year without one.
  assert.equal(nextDue({ every: 1, unit: "year", monthDay: 29 }, "2028-02-29", "2028-02-29"), "2029-02-28");
});

test("counting from when it's done, and series that end", () => {
  assert.equal(nextDue({ every: 3, unit: "day", fromDone: true }, "2026-12-20", "2026-12-27"), "2026-12-30");
  assert.equal(nextDue({ every: 1, unit: "month", fromDone: true }, "2026-12-01", "2027-01-31"), "2027-02-28");
  assert.equal(nextDue({ every: 1, unit: "week", until: "2027-01-01" }, "2026-12-30", "2026-12-30"), null);
  assert.equal(nextDue({ every: 1, unit: "week", left: 1 }, "2026-12-30", "2026-12-30"), null);
  assert.equal(nextDue({ every: 1, unit: "week", left: 2 }, "2026-12-30", "2026-12-30"), "2027-01-06");
});

test("the next Due value keeps its time, length, reminder and one fewer left", () => {
  const v = { start: "2026-12-30T15:00", end: "2027-01-01T10:00", reminder: "1h" as const, tz: "UTC", by: "u1", repeat: { every: 1, unit: "week" as const, left: 3 } };
  assert.deepEqual(nextDueValue(v, "2026-12-30"), {
    start: "2027-01-06T15:00",
    end: "2027-01-08T10:00",
    reminder: "1h",
    tz: "UTC",
    by: "u1",
    repeat: { every: 1, unit: "week", left: 2 },
  });
  assert.equal(nextDueValue({ start: "2026-12-30" }, "2026-12-30"), null);
});

test("row writes keep a checked repeat rule on date values", () => {
  const props = stampReminders({ due: { start: "2026-12-30", repeat: { every: 1, unit: "day", bogus: true } } } as Record<string, unknown>, null, "u1");
  assert.deepEqual(props.due, { start: "2026-12-30", repeat: { every: 1, unit: "day" } });
  const bad = stampReminders({ due: { start: "2026-12-30", repeat: { every: -1, unit: "day" } } } as Record<string, unknown>, null, "u1");
  assert.deepEqual(bad.due, { start: "2026-12-30" });
});
