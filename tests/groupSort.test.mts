import assert from "node:assert/strict";
import test from "node:test";
import type { DatabaseView, PropertyDef } from "../shared/types.ts";
import { cleanViewExtras } from "../shared/dbModel.ts";
import { viewGroups } from "../web/src/features/database/grouping.ts";

const status: PropertyDef = {
  id: "status", name: "Status", type: "select",
  options: [
    { id: "backlog", name: "Backlog", color: "gray" },
    { id: "ready", name: "Ready", color: "blue" },
    { id: "doing", name: "In progress", color: "yellow" },
  ],
};
const view = (groupSort?: DatabaseView["groupSort"]) =>
  ({ id: "v", name: "View", type: "table", groupBy: "status", groupSort, filters: [], sorts: [], hidden: [], widths: {}, order: [] }) as DatabaseView;
const order = (prop: PropertyDef, v: DatabaseView) => viewGroups(prop, [], v, [], new Map()).shown.map((g) => g.key);

test("each view orders groups on its own", () => {
  assert.deepEqual(order(status, view()), ["", "backlog", "ready", "doing"]);
  assert.deepEqual(order(status, view("manual_reverse")), ["", "doing", "ready", "backlog"]);
  assert.deepEqual(order(status, view("alphabetical")), ["", "backlog", "doing", "ready"]);
  assert.deepEqual(order(status, view("reverse")), ["", "ready", "doing", "backlog"]);
});

test("reversing the manual order keeps the empty group in place", () => {
  assert.deepEqual(order({ ...status, emptyGroupIndex: 3 }, view("manual")), ["backlog", "ready", "doing", ""]);
  assert.deepEqual(order({ ...status, emptyGroupIndex: 3 }, view("manual_reverse")), ["doing", "ready", "backlog", ""]);
  assert.deepEqual(order({ ...status, emptyGroupIndex: 1 }, view("manual_reverse")), ["doing", "", "ready", "backlog"]);
});

test("the reversed manual order is kept when a view is saved", () => {
  assert.equal(cleanViewExtras({ groupSort: "manual_reverse" }, new Map()).groupSort, "manual_reverse");
  assert.equal(cleanViewExtras({ groupSort: "sideways" }, new Map()).groupSort, undefined);
});
