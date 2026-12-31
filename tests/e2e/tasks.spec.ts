// Task databases: ready ones (a Board and My tasks), the Tasks switch, repeating due dates, and
// who is reminded or notified.
import type { Browser, Page } from "@playwright/test";
import { test, expect, signIn, apiPage, modKey, newPage, treeItem, uniq } from "./fixtures";
import { O, api, cell, iso, makeDb, openDb, popover, rowsOf as dbOf, tableTitles } from "./dbHelpers";

const addDays = (n: number) => {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return iso(d);
};
const meOf = async (page: Page) => (await (await page.request.get("/auth/me")).json()).user as { id: string };
const rowsOf = async (page: Page, dbId: string) => (await dbOf(page, dbId)).rows;
const tasksOn = { enabled: true, assignee: "owner", done: "status", due: "due" };

async function person(browser: Browser, first: string) {
  const page = await signIn(browser, `${first} ${Date.now().toString(36)}`);
  return { page, me: await meOf(page) };
}

test("Tasks on a new page makes a ready task database: the team's Board, and My tasks (mine, open, soonest first)", async ({ user: page }) => {
  const me = await meOf(page);
  const parent = await newPage(page, { title: uniq("Team") });
  const item = treeItem(page, parent.title, "Workspace");
  await item.hover();
  await item.getByTitle("Add a page inside").click();
  await page.locator(".lit-new-hint").getByRole("button", { name: "Tasks", exact: true }).click();
  // The board comes first, by Status.
  await expect(page.locator(".lit-db-col-head", { hasText: "To-do" })).toBeVisible();
  const id = new URL(page.url()).pathname.split("/")[2];
  // Untitled, ready to be named, like a new Database.
  await expect(page.locator(".lit-title")).toHaveAttribute("placeholder", "Untitled database");
  await expect(page.locator(".lit-db-tab[data-view]")).toHaveText(["Board", "My tasks"]);
  const { schema } = await api(page, "GET", `databases/${id}`);
  const t = schema.tasks;
  expect(t.enabled).toBe(true);
  expect(schema.properties.map((p: { name: string }) => p.name)).toEqual(["Name", "Status", "Assignee", "Due"]);
  expect(schema.views.map((v: { name: string; type: string }) => [v.name, v.type])).toEqual([["Board", "board"], ["My tasks", "table"]]);
  const [todo, , done] = schema.properties.find((p: { id: string }) => p.id === t.done).options.map((o: { id: string }) => o.id);
  const add = (title: string, props: Record<string, unknown>) => api(page, "POST", `databases/${id}/rows`, { title, props });
  await add("Later", { [t.assignee]: [me.id], [t.done]: todo, [t.due]: { start: addDays(5) } });
  await add("Sooner", { [t.assignee]: [me.id], [t.done]: todo, [t.due]: { start: addDays(1) } });
  await add("Finished", { [t.assignee]: [me.id], [t.done]: done, [t.due]: { start: addDays(0) } });
  await add("Nobody's", { [t.done]: todo, [t.due]: { start: addDays(0) } });

  // My tasks: only mine, only open, soonest first.
  await page.locator(".lit-db-tab[data-view]", { hasText: "My tasks" }).click();
  await expect.poll(() => tableTitles(page)).toEqual(["Sooner", "Later"]);
  // A task added here is mine.
  await page.locator(".lit-db-newrow").click();
  await page.keyboard.type("Mine too");
  await page.keyboard.press("Enter");
  const added = async () => (await rowsOf(page, id)).find((r: { title: string }) => r.title === "Mine too");
  await expect.poll(async () => (await added())?.props[t.assignee]).toEqual([me.id]);
});

test("the command palette's New task database makes the same ready task database", async ({ user: page }) => {
  await page.goto("/");
  await page.keyboard.press(`${await modKey(page)}+p`);
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await palette.getByRole("combobox").fill("task database");
  await palette.getByRole("option", { name: /New task database/ }).click();
  await expect(page.locator(".lit-db-tab[data-view]")).toHaveText(["Board", "My tasks"]);
  await expect(page.locator(".lit-title")).toHaveValue("Tasks");
  // The Tasks page is gone: no sidebar entry.
  await expect(page.locator(".lit-tasks-btn")).toHaveCount(0);
});

test("the date picker says who a task's reminder goes to, and that it comes each time", async ({ browser }) => {
  const sam = await person(browser, "Sam");
  const page = await signIn(browser, `Dana ${Date.now().toString(36)}`);
  const me = await meOf(page);
  const db = await makeDb(page, { rows: 0 });
  await api(page, "PATCH", `databases/${db.id}`, { tasks: tasksOn });
  const tz = "UTC";
  await api(page, "POST", `databases/${db.id}/rows`, { title: "Shared chore", props: { owner: [me.id, sam.me.id], due: { start: addDays(3), reminder: "1d", tz, repeat: { every: 1, unit: "day" } } } });
  await api(page, "POST", `databases/${db.id}/rows`, { title: "Lone chore", props: { due: { start: addDays(3), reminder: "0", tz } } });
  await openDb(page, db);
  await cell(page, "Shared chore", "due").click();
  await expect(popover(page).locator(".lit-db-remind-who")).toHaveText(new RegExp(`^Reminds you and Sam \\S+ 1 day before, each time\\.$`));
  await page.keyboard.press("Escape");
  await cell(page, "Lone chore", "due").click();
  await expect(popover(page).locator(".lit-db-remind-who")).toHaveText("Reminds you on the day.");
  await page.context().close();
  await sam.page.context().close();
});

test("View settings turns a database into a task database with the properties filled in", async ({ user: page }) => {
  const db = await makeDb(page, { rows: 1 });
  await openDb(page, db);
  await page.getByRole("button", { name: "View settings" }).click();
  await popover(page).locator(".lit-menu-item", { hasText: /^Tasks/ }).click();
  const panel = page.locator(".lit-db-tasks-panel");
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("Turning this on adds a My tasks view (your open tasks, soonest due first).");
  const views = async () => (await api(page, "GET", `databases/${db.id}`)).schema.views as { name: string; filters: unknown[]; sorts: unknown[] }[];
  const before = (await views()).length;
  // Guessed: Owner, Status, Due. Switching on saves them.
  await panel.getByRole("switch", { name: "Use as a task database" }).click();
  await expect.poll(async () => (await api(page, "GET", `databases/${db.id}`)).schema.tasks).toEqual(tasksOn);
  await expect(panel.getByRole("switch")).toHaveAttribute("aria-checked", "true");
  // With a My tasks view: open tasks assigned to whoever looks, soonest due first.
  const mine = (await views()).filter((v) => v.name === "My tasks");
  expect((await views()).length).toBe(before + 1);
  expect(mine).toHaveLength(1);
  expect(mine[0].filters).toEqual([{ propId: "owner", op: "contains", value: ["me"] }, { propId: "status", op: "is_not", value: ["group:complete"] }]);
  expect(mine[0].sorts).toEqual([{ propId: "due", dir: "asc" }]);
  // Off keeps the fields.
  await panel.getByRole("switch").click();
  await expect.poll(async () => (await api(page, "GET", `databases/${db.id}`)).schema.tasks).toEqual({ ...tasksOn, enabled: false });
  // On again: still one My tasks view.
  await panel.getByRole("switch").click();
  await expect.poll(async () => (await api(page, "GET", `databases/${db.id}`)).schema.tasks).toEqual(tasksOn);
  expect((await views()).filter((v) => v.name === "My tasks")).toHaveLength(1);
});

test("the server refuses a task setting without its three properties", async ({ user: page }) => {
  const db = await makeDb(page, { rows: 0 });
  const res = await page.request.patch(`/api/databases/${db.id}`, { data: { tasks: { ...tasksOn, due: "notes" } } });
  expect(res.status()).toBe(400);
  // Deleting the Due property switches the setting off.
  await api(page, "PATCH", `databases/${db.id}`, { tasks: tasksOn });
  const { schema } = await api(page, "GET", `databases/${db.id}`);
  await api(page, "PATCH", `databases/${db.id}`, { properties: schema.properties.filter((p: { id: string }) => p.id !== "due") });
  expect((await api(page, "GET", `databases/${db.id}`)).schema.tasks).toEqual({ ...tasksOn, due: "", enabled: false });
});

test("the Due date picker sets a repeat, written from the date, and the cell shows it", async ({ user: page }) => {
  const db = await makeDb(page, { rows: 1 });
  await api(page, "PATCH", `databases/${db.id}`, { tasks: tasksOn });
  const T = "Alpha task";
  await openDb(page, db);
  // Not shown on other dates or before Tasks is on: here it is the Due of a task database.
  await cell(page, T, "due").click();
  const picker = popover(page);
  await picker.getByRole("button", { name: "Repeat" }).click();
  const start = (await rowsOf(page, db.id)).find((r: { title: string }) => r.title === T).props.due.start as string;
  const weekday = new Date(`${start}T00:00:00`).toLocaleDateString("en-US", { weekday: "long" });
  await popover(page).locator(".lit-menu-item", { hasText: `Every week on ${weekday}` }).click();
  await expect.poll(async () => (await rowsOf(page, db.id)).find((r: { title: string }) => r.title === T).props.due.repeat).toEqual({
    every: 1,
    unit: "week",
    days: [new Date(`${start}T00:00:00`).getDay()],
  });
  // It says what a repeat makes.
  await expect(picker.locator(".lit-db-repeat-how")).toHaveText("When it’s done, the next one is a copy of this task as it is then, with checklists unticked.");
  await page.keyboard.press("Escape");
  await expect(page.locator(".lit-popover")).toHaveCount(0);
  await expect(cell(page, T, "due").getByRole("img", { name: `Repeats: Every week on ${weekday}` })).toBeVisible();
});

test("Done on a repeating task makes the next one, a copy with its checklist unticked; Undo takes it back", async ({ user: page }) => {
  const me = await meOf(page);
  const db = await makeDb(page, { rows: 0 });
  await api(page, "PATCH", `databases/${db.id}`, { tasks: tasksOn });
  const late = await api(page, "POST", `databases/${db.id}/rows`, {
    title: "Water plants",
    props: { owner: [me.id], status: O.todo.id, due: { start: addDays(-10), repeat: { every: 1, unit: "week" } } },
  });
  // A checklist, half done.
  await api(page, "PUT", `agent/pages/${late.id}/content`, { markdown: "- [x] Fill the can\n- [ ] Water the ferns" });
  const checks = async (id: string) =>
    ((await api(page, "GET", `agent/pages/${id}/content?format=blocks`)).blocks as { type: string; props: { checked?: boolean } }[])
      .filter((b) => b.type === "checkListItem").map((b) => !!b.props.checked);
  expect(await checks(late.id)).toEqual([true, false]);

  await openDb(page, db);
  const done = async () => {
    await cell(page, "Water plants", "status").click();
    await popover(page).locator(".lit-db-picklist .lit-db-tag", { hasText: /^Done$/ }).click();
    await page.keyboard.press("Escape");
    await expect(page.locator(".lit-popover")).toHaveCount(0);
  };
  const series = async () => (await rowsOf(page, db.id)).filter((r: { title: string }) => r.title === "Water plants");

  // Ten days late, weekly: one next task, due within the coming week (not a pile of overdue ones).
  await done();
  await expect.poll(async () => (await series()).length).toBe(2);
  const [old, next] = [(await series()).find((r: { id: string }) => r.id === late.id), (await series()).find((r: { id: string }) => r.id !== late.id)];
  expect(old.props.status).toBe(O.done.id);
  expect(old.props.due.repeat).toBeUndefined();
  expect(next.props.status).toBe(O.todo.id);
  expect(next.props.owner).toEqual([me.id]);
  expect(next.props.due.repeat).toEqual({ every: 1, unit: "week" });
  expect(next.props.due.start > addDays(0) && next.props.due.start <= addDays(7)).toBe(true);
  // The next one is a copy, with its checklist unticked; the done one keeps its ticks.
  expect(await checks(next.id)).toEqual([false, false]);
  expect(await checks(late.id)).toEqual([true, false]);

  // Undo: the old one is open again with its rule, the next one is in the trash.
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(async () => (await series()).length).toBe(1);
  const back = (await series())[0];
  expect(back.id).toBe(late.id);
  expect(back.props.status).toBe(O.todo.id);
  expect(back.props.due.repeat).toEqual({ every: 1, unit: "week" });
});

test("marking a repeating task done anywhere else also makes the next one, once", async ({ user: page }) => {
  const me = await meOf(page);
  const db = await makeDb(page, { rows: 0 });
  await api(page, "PATCH", `databases/${db.id}`, { tasks: tasksOn });
  const due = addDays(2);
  const row = await api(page, "POST", `databases/${db.id}/rows`, {
    title: "Pay rent",
    props: { owner: [me.id], status: O.todo.id, due: { start: due, repeat: { every: 1, unit: "month", left: 2 } } },
  });
  // A status cell edit (the bulk path), sent twice.
  await api(page, "PATCH", `databases/${db.id}/rows`, { rows: [{ id: row.id, props: { status: O.done.id } }] });
  await api(page, "PATCH", `databases/${db.id}/rows`, { rows: [{ id: row.id, props: { status: O.done.id } }] });
  await expect.poll(async () => (await rowsOf(page, db.id)).length).toBe(2);
  const next = (await rowsOf(page, db.id)).find((r: { id: string }) => r.id !== row.id);
  expect(next.props.due.repeat).toEqual({ every: 1, unit: "month", left: 1 });
  // The last of the series: done, and nothing comes after it.
  await api(page, "PATCH", `pages/${next.id}`, { props: { status: O.done.id } });
  await expect.poll(async () => (await rowsOf(page, db.id)).find((r: { id: string }) => r.id === next.id).props.due.repeat).toBeUndefined();
  expect((await rowsOf(page, db.id)).length).toBe(2);
});

test("in a task database only the Assignee property sends assignment notifications", async ({ browser }) => {
  const maya = await person(browser, "Maya");
  const bob = await person(browser, "Bob");
  const dbp = await apiPage(maya.page, { title: "Launch tasks", kind: "database" });
  const { schema } = await api(maya.page, "GET", `databases/${dbp.id}`);
  await api(maya.page, "PATCH", `databases/${dbp.id}`, {
    properties: [
      ...schema.properties,
      { id: "status", name: "Status", type: "status", options: [O.todo, O.doing, O.done] },
      { id: "owner", name: "Owner", type: "person" },
      { id: "reviewer", name: "Reviewer", type: "person" },
      { id: "due", name: "Due", type: "date" },
    ],
    tasks: tasksOn,
  });
  const inbox = async () => ((await (await bob.page.request.get("/api/inbox?view=all")).json()).items as { type: string; page: { id: string } }[]);
  const reviewed = await api(maya.page, "POST", `databases/${dbp.id}/rows`, { title: "Review copy", props: { reviewer: [bob.me.id] } });
  const owned = await api(maya.page, "POST", `databases/${dbp.id}/rows`, { title: "Write copy", props: { owner: [bob.me.id] } });
  await expect.poll(async () => (await inbox()).some((i) => i.type === "assigned" && i.page.id === owned.id), { timeout: 15_000 }).toBe(true);
  expect((await inbox()).some((i) => i.type === "assigned" && i.page.id === reviewed.id)).toBe(false);
  await maya.page.context().close();
  await bob.page.context().close();
});

test("in a task database an open task past its due day shows its date in red, a done one doesn't", async ({ user: page }) => {
  const db = await makeDb(page, { rows: 0 });
  await api(page, "PATCH", `databases/${db.id}`, { tasks: tasksOn });
  await api(page, "POST", `databases/${db.id}/rows`, { title: "Late open", props: { status: O.todo.id, due: { start: addDays(-2) } } });
  await api(page, "POST", `databases/${db.id}/rows`, { title: "Late done", props: { status: O.done.id, due: { start: addDays(-2) } } });
  await api(page, "POST", `databases/${db.id}/rows`, { title: "Coming", props: { status: O.todo.id, due: { start: addDays(2) } } });
  await openDb(page, db);
  await expect(cell(page, "Late open", "due").locator(".lit-db-date-value.lit-due")).toBeVisible();
  await expect(cell(page, "Late done", "due").locator(".lit-due")).toHaveCount(0);
  await expect(cell(page, "Coming", "due").locator(".lit-due")).toHaveCount(0);
  // Not a task database: plain dates stay plain.
  await api(page, "PATCH", `databases/${db.id}`, { tasks: { ...tasksOn, enabled: false } });
  await expect(cell(page, "Late open", "due").locator(".lit-due")).toHaveCount(0);
});

test("one click on the Tasks switch adds what is missing and turns it on", async ({ user: page }) => {
  const db = await apiPage(page, { kind: "database", title: uniq("Reading list"), isPrivate: true });
  await page.goto(`/p/${db.id}`);
  await page.getByRole("button", { name: "View settings" }).click();
  await popover(page).locator(".lit-menu-item", { hasText: /^Tasks/ }).click();
  const panel = page.locator(".lit-db-tasks-panel");
  await expect(panel).toContainText("Turning this on adds an Assignee, a Status and a Due property, and a My tasks view (your open tasks, soonest due first).");
  await panel.getByRole("switch", { name: "Use as a task database" }).click();
  await expect(panel.getByRole("switch")).toHaveAttribute("aria-checked", "true");
  // The switch turns on at once; the save follows.
  await expect.poll(async () => (await api(page, "GET", `databases/${db.id}`)).schema.tasks?.enabled).toBe(true);
  const { schema } = await api(page, "GET", `databases/${db.id}`);
  const byId = new Map(schema.properties.map((p: { id: string; name: string; type: string }) => [p.id, p]));
  expect(byId.get(schema.tasks.assignee)).toMatchObject({ name: "Assignee", type: "person" });
  expect(byId.get(schema.tasks.done)).toMatchObject({ name: "Status", type: "status" });
  expect(byId.get(schema.tasks.due)).toMatchObject({ name: "Due", type: "date" });
});
