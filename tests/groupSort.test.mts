import assert from "node:assert/strict";
import test from "node:test";
import type { DatabaseView, Page, PropertyDef, User } from "../shared/types.ts";
import { cleanViewExtras } from "../shared/dbModel.ts";
import { movedGroupOrder, rowsByGroup, viewGroups } from "../web/src/features/database/grouping.ts";

const status: PropertyDef = {
  id: "status", name: "Status", type: "select",
  options: [
    { id: "backlog", name: "Backlog", color: "gray" },
    { id: "ready", name: "Ready", color: "blue" },
    { id: "doing", name: "In progress", color: "yellow" },
  ],
};
const view = (extra: Partial<DatabaseView> = {}) =>
  ({ id: "v", name: "View", type: "table", groupBy: "status", filters: [], sorts: [], hidden: [], widths: {}, order: [], ...extra }) as DatabaseView;
const groupsOf = (prop: PropertyDef, v: DatabaseView, rows: Page[] = [], users: User[] = []) =>
  viewGroups(prop, rows, v, users, rowsByGroup(rows, prop, v), undefined).shown;
const order = (prop: PropertyDef, v: DatabaseView, rows: Page[] = [], users: User[] = []) => groupsOf(prop, v, rows, users).map((g) => g.key);

test("without an order of its own, a view shows the natural order or sorts by name", () => {
  assert.deepEqual(order(status, view()), ["", "backlog", "ready", "doing"]);
  assert.deepEqual(order({ ...status, emptyGroupIndex: 3 }, view()), ["backlog", "ready", "doing", ""]);
  assert.deepEqual(order(status, view({ groupSort: "alphabetical" })), ["", "backlog", "doing", "ready"]);
  assert.deepEqual(order(status, view({ groupSort: "reverse" })), ["", "ready", "doing", "backlog"]);
});

test("a view's own order comes first, then groups it doesn't list in their natural order", () => {
  assert.deepEqual(order(status, view({ groupOrder: ["doing", "ready", "backlog", ""] })), ["doing", "ready", "backlog", ""]);
  // A new option, or a key that no longer exists, changes nothing for the rest.
  assert.deepEqual(order(status, view({ groupOrder: ["doing", "gone", "backlog"] })), ["doing", "backlog", "", "ready"]);
  // Sorting by name ignores the manual order.
  assert.deepEqual(order(status, view({ groupSort: "alphabetical", groupOrder: ["doing", "ready"] })), ["", "backlog", "doing", "ready"]);
});

test("dragging a group moves it in this view's order only", () => {
  const groups = groupsOf(status, view());
  assert.deepEqual(movedGroupOrder(groups, "doing", "", false), ["doing", "", "backlog", "ready"]);
  assert.deepEqual(movedGroupOrder(groups, "", "doing", true), ["backlog", "ready", "doing", ""]);
  assert.equal(movedGroupOrder(groups, "ready", "backlog", true), null);
  assert.equal(movedGroupOrder(groups, "gone", "backlog", true), null);
  assert.deepEqual(status.options!.map((o) => o.id), ["backlog", "ready", "doing"]);
});

test("people and related pages can be ordered by hand too", () => {
  const owner: PropertyDef = { id: "owner", name: "Assignee", type: "person" };
  const users = [{ id: "u1", name: "Ada" }, { id: "u2", name: "Ben" }] as User[];
  const rows = [{ id: "r1", props: { owner: ["u1"] } }, { id: "r2", props: { owner: ["u2"] } }, { id: "r3", props: {} }] as unknown as Page[];
  const v = view({ groupBy: "owner" });
  assert.deepEqual(order(owner, v, rows, users), ["", "u1", "u2"]);
  assert.deepEqual(order(owner, { ...v, groupOrder: ["u2", "u1", ""] }, rows, users), ["u2", "u1", ""]);
  const next = movedGroupOrder(groupsOf(owner, v, rows, users), "u2", "", false);
  assert.deepEqual(order(owner, { ...v, groupOrder: next! }, rows, users), ["u2", "", "u1"]);
});

test("a saved group order is kept, without duplicates or other values", () => {
  assert.deepEqual(cleanViewExtras({ groupOrder: ["b", "a", "b", 3, ""] }, new Map()).groupOrder, ["b", "a", ""]);
  assert.equal(cleanViewExtras({ groupOrder: [] }, new Map()).groupOrder, undefined);
  assert.equal(cleanViewExtras({ groupOrder: Array.from({ length: 900 }, (_, i) => `k${i}`) }, new Map()).groupOrder!.length, 500);
  assert.equal(cleanViewExtras({ groupSort: "sideways" }, new Map()).groupSort, undefined);
});
