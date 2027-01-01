import assert from "node:assert/strict";
import test from "node:test";
import type { DatabaseView, Page, PropertyDef } from "../shared/types.ts";
import { cleanViewExtras } from "../shared/dbModel.ts";
import { movableGroup, relationGroupPosition, rowsByGroup, viewGroups } from "../web/src/features/database/grouping.ts";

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

const page = (id: string, title: string, position: number) => ({ id, title, position }) as Page;
const projects = new Map([page("p1", "Zeta", 1), page("p2", "Alpha", 2), page("p3", "Mid", 3)].map((p) => [p.id, p]));
const project: PropertyDef = { id: "project", name: "Project", type: "relation", relationDatabaseId: "projects" };
const task = (id: string, related: string[]) => ({ id, title: id, position: 0, props: { project: related } }) as unknown as Page;
const tasks = [task("t1", ["p1"]), task("t2", ["p2"]), task("t3", ["p3"]), task("t4", ["gone"])];
const relOrder = (v: DatabaseView, targets = projects) =>
  viewGroups(project, tasks, { ...v, groupBy: "project" }, [], rowsByGroup(tasks, project, { ...v, groupBy: "project" }, targets), targets).shown.map((g) => g.label);

test("relation groups follow the related database's row order", () => {
  assert.deepEqual(relOrder(view()), ["No Project", "Zeta", "Alpha", "Mid", "Unavailable page"]);
  assert.deepEqual(relOrder(view("manual_reverse")), ["No Project", "Unavailable page", "Mid", "Alpha", "Zeta"]);
  assert.deepEqual(relOrder(view("alphabetical")), ["No Project", "Alpha", "Mid", "Unavailable page", "Zeta"]);
});

test("dragging a relation group moves the related row between its neighbours", () => {
  assert.equal(relationGroupPosition(projects, "p3", "p1", false), 0);
  assert.equal(relationGroupPosition(projects, "p1", "p2", true), 2.5);
  assert.equal(relationGroupPosition(projects, "p1", "p3", true), 4);
  assert.equal(relationGroupPosition(projects, "p2", "p1", true), null);
  assert.equal(relationGroupPosition(projects, "gone", "p1", false), null);
  assert.equal(relationGroupPosition(projects, "p1", "gone", false), null);
});

test("only options and related pages the user can see can be dragged", () => {
  const groups = viewGroups(project, tasks, { ...view(), groupBy: "project" }, [], rowsByGroup(tasks, project, { ...view(), groupBy: "project" }, projects), projects).shown;
  assert.deepEqual(groups.filter((g) => movableGroup(g, project, projects)).map((g) => g.label), ["Zeta", "Alpha", "Mid"]);
  const options = viewGroups(status, [], view(), [], new Map()).shown;
  assert.deepEqual(options.filter((g) => movableGroup(g, status)).map((g) => g.key), ["", "backlog", "ready", "doing"]);
});
