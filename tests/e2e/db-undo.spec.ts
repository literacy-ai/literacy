import { test, expect, modKey } from "./fixtures";
import type { Page } from "@playwright/test";
import { api, cell, makeDb, openDb, popover, rowsOf, tableTitles, viewOf } from "./dbHelpers";

const header = (page: Page, name: string) => page.locator(".lit-db-th", { hasText: name });
const undo = async (page: Page) => page.keyboard.press(`${await modKey(page)}+z`);
const redo = async (page: Page) => page.keyboard.press(`${await modKey(page)}+Shift+z`);

async function drag(page: Page, x: number, y: number, end: number) {
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(end, y, { steps: 8 });
  await page.mouse.up();
}

test("column order, width and visibility undo and redo in gesture order", { tag: "@browsers" }, async ({ user: page }) => {
  const db = await makeDb(page);
  await openDb(page, db);
  const saved = () => viewOf(page, db.id, db.views.table);
  const columns = async () => (await page.locator(".lit-db-th-name").allInnerTexts()).slice(0, 4);
  const status = header(page, "Status");
  const before = (await status.boundingBox())!;
  const from = (await header(page, "Tags").boundingBox())!;
  await drag(page, from.x + 40, from.y + 15, before.x + 10);
  await expect.poll(columns).toEqual(["Name", "Tags", "Status", "Priority"]);
  const grip = (await status.locator(".lit-db-resizer").boundingBox())!;
  await drag(page, grip.x + grip.width / 2, grip.y + grip.height / 2, grip.x + 80);
  await expect.poll(async () => (await status.boundingBox())!.width).toBeGreaterThan(before.width + 50);
  await undo(page);
  await expect.poll(async () => (await status.boundingBox())!.width).toBe(before.width);
  await undo(page);
  await expect.poll(columns).toEqual(["Name", "Status", "Priority", "Tags"]);
  await expect.poll(saved).toMatchObject({ order: [], widths: {} });
  await redo(page);
  await redo(page);
  await expect.poll(async () => (await saved()).widths.status).toBeGreaterThan(before.width + 50);
  await header(page, "Priority").click();
  await popover(page).getByText("Hide in view").click();
  await expect(header(page, "Priority")).toHaveCount(0);
  await undo(page);
  await expect.poll(columns).toEqual(["Name", "Tags", "Status", "Priority"]);
  await expect.poll(async () => (await saved()).hidden).toEqual([]);
  await page.reload();
  await expect.poll(columns).toEqual(["Name", "Tags", "Status", "Priority"]);
  await expect.poll(async () => (await status.boundingBox())!.width).toBeGreaterThan(before.width + 50);
});

test("deleting and converting a populated property restores exact values, including lost data", async ({ user: page }) => {
  const db = await makeDb(page);
  await openDb(page, db);
  await api(page, "PATCH", `pages/${db.rows[0].id}`, { props: { notes: "Blue" } });
  const values = async () => (await rowsOf(page, db.id)).rows.map(r => r.props.estimate);
  await header(page, "Estimate").click();
  await popover(page).getByText("Delete property").click();
  // Both answers are centered in their buttons, like every confirmation.
  for (const name of ["Delete property", "Cancel"]) {
    const button = page.locator(".lit-db-confirm").getByRole("button", { name });
    const [box, label] = await button.evaluate((b) => {
      const r = document.createRange();
      r.selectNodeContents(b);
      return [b.getBoundingClientRect(), r.getBoundingClientRect()].map(x => ({ left: x.left, right: x.right }));
    });
    expect(Math.abs((label.left - box.left) - (box.right - label.right))).toBeLessThan(2);
  }
  await page.locator(".lit-db-confirm").getByRole("button", { name: "Delete property" }).click();
  await expect(header(page, "Estimate")).toHaveCount(0);
  await undo(page);
  await expect(header(page, "Estimate")).toBeVisible();
  await expect.poll(values).toEqual([3, 1, 8]);
  await redo(page);
  await expect.poll(values).toEqual([undefined, undefined, undefined]);
  await undo(page);
  await expect.poll(values).toEqual([3, 1, 8]);
  await header(page, "Estimate").click();
  await popover(page).getByText("Change type").click();
  await popover(page).getByRole("button", { name: "Checkbox", exact: true }).click();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect.poll(values).toEqual([undefined, true, undefined]);
  await undo(page);
  await expect.poll(values).toEqual([3, 1, 8]);
  await redo(page);
  await expect.poll(values).toEqual([undefined, true, undefined]);
  await undo(page);
  await expect.poll(values).toEqual([3, 1, 8]);
  // Text to Select keeps the text as an option.
  await expect(cell(page, "Alpha task", "notes")).toHaveText("Blue");
  await header(page, "Notes").click();
  await popover(page).getByText("Change type").click();
  await popover(page).getByRole("button", { name: "Select", exact: true }).click();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  const tag = cell(page, "Alpha task", "notes").locator(".lit-db-tag");
  await expect(tag).toHaveText("Blue");
  await page.reload();
  await expect(tag).toHaveText("Blue");
  await expect(cell(page, "Gamma task", "estimate")).toHaveText("8");
});

test("private sorts stay private through undo, publish, and unpublish", async ({ user: page }) => {
  const db = await makeDb(page);
  await openDb(page, db);
  const sorts = async () => (await viewOf(page, db.id, db.views.table)).sorts;
  await header(page, "Estimate").click();
  await popover(page).getByText("Sort", { exact: true }).click();
  await popover(page).getByRole("button", { name: "Descending" }).click();
  await expect.poll(() => tableTitles(page)).toEqual(["Gamma task", "Alpha task", "Beta task"]);
  await undo(page);
  await expect.poll(() => tableTitles(page)).toEqual(["Alpha task", "Beta task", "Gamma task"]);
  await redo(page);
  await expect.poll(() => tableTitles(page)).toEqual(["Gamma task", "Alpha task", "Beta task"]);
  expect(await sorts()).toEqual([]);
  const publish = page.getByRole("button", { name: "Save for everyone" });
  await publish.click();
  await expect.poll(sorts).toHaveLength(1);
  await undo(page);
  await expect(publish).toBeVisible();
  await expect.poll(sorts).toEqual([]);
  await expect.poll(() => tableTitles(page)).toEqual(["Gamma task", "Alpha task", "Beta task"]);
  await redo(page);
  await expect(publish).toHaveCount(0);
  await expect.poll(sorts).toHaveLength(1);
});

test("schema replay refuses changed cells, unauthorized and invalid inverses, or a stale schema", async ({ user: page }) => {
  const db = await makeDb(page);
  const path = `databases/${db.id}`;
  const { schema } = await rowsOf(page, db.id);
  const properties = schema.properties.map(p => p.id === "estimate" ? { ...p, type: "checkbox" } : p);
  const { inverse, ...expected } = await api(page, "PATCH", path, { expected: schema, properties });
  expect(inverse).toBeTruthy();
  const apply = (replay: string) => page.request.patch(`/api/${path}`, { data: { expected, properties: schema.properties, replay } });
  expect((await apply("invalid")).status()).toBe(400);
  expect((await apply("")).status()).toBe(400);
  await api(page, "PATCH", `pages/${db.rows[0].id}`, { props: { estimate: true } });
  expect((await apply(inverse)).status()).toBe(400);
  expect((await rowsOf(page, db.id)).rows[0].props.estimate).toBe(true);
  await api(page, "PATCH", `pages/${db.rows[0].id}`, { props: { estimate: null }, locked: true });
  expect((await apply(inverse)).status()).toBe(400);
  const current = await rowsOf(page, db.id);
  const views = current.schema.views.map(v => ({ ...v, name: "Changed" }));
  await api(page, "PATCH", path, { views });
  expect((await apply(inverse)).status()).toBe(400);
  expect((await rowsOf(page, db.id)).schema.views[0].name).toBe("Changed");
  await api(page, "PATCH", `pages/${db.rows[1].id}`, { locked: true });
  const result = await api(page, "PATCH", path, { expected: (await rowsOf(page, db.id)).schema, properties: schema.properties });
  expect(result.inverse).toBeNull();
});

test("creating an option and assigning it are a single undo step, even before the save returns", async ({ user: page }) => {
  const db = await makeDb(page);
  await openDb(page, db);
  const priority = cell(page, "Alpha task", "priority");
  const saved = async () => {
    const { schema, rows } = await rowsOf(page, db.id);
    const options = schema.properties.find(p => p.id === "priority")!.options!;
    return [options.map(o => o.name), options.find(o => o.id === rows[0].props.priority)?.name];
  };
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/api/databases/${db.id}`, async route => {
    if (route.request().method() === "PATCH") await held;
    await route.continue();
  });
  try {
    await priority.click();
    await page.keyboard.type("Urgent");
    await page.keyboard.press("Enter");
    await expect(priority).toHaveText("Urgent");
    await undo(page);
    await expect(priority).toHaveText("High");
    await redo(page);
    await expect(priority).toHaveText("Urgent");
  } finally {
    release();
  }
  await expect.poll(saved).toEqual([["High", "Low", "Urgent"], "Urgent"]);
  await undo(page);
  await expect.poll(saved).toEqual([["High", "Low"], "High"]);
});

test("undoing a resize preserves unrelated live changes to the same view", async ({ user: page }) => {
  const db = await makeDb(page);
  await openDb(page, db);
  const grip = (await header(page, "Status").locator(".lit-db-resizer").boundingBox())!;
  await drag(page, grip.x + grip.width / 2, grip.y + grip.height / 2, grip.x + 60);
  const table = () => viewOf(page, db.id, db.views.table);
  await expect.poll(async () => (await table()).widths.status).toBeGreaterThan(100);
  const { schema } = await rowsOf(page, db.id);
  await api(page, "PATCH", `databases/${db.id}`, {
    views: schema.views.map(v => v.id === db.views.table ? { ...v, hidden: ["priority"], widths: { ...v.widths, tags: 251 } } : v),
  });
  await expect(header(page, "Priority")).toHaveCount(0);
  await undo(page);
  await expect.poll(async () => (await table()).widths).toEqual({ tags: 251 });
  expect((await table()).hidden).toEqual(["priority"]);
  await redo(page);
  await expect.poll(async () => (await table()).widths.status).toBeGreaterThan(100);
  expect((await table()).widths.tags).toBe(251);
});

test("property drag from a row page undoes in the row, preserving table columns", async ({ user: page }) => {
  const db = await makeDb(page);
  await page.goto(`/p/${db.rows[0].id}`);
  const names = async () => (await page.locator(".lit-db-rowprop-name span").allInnerTexts()).slice(0, 3);
  const tags = page.locator('.lit-db-rowprop[data-prop="tags"]');
  await tags.hover();
  const grip = (await tags.locator(".lit-db-rowprop-handle").boundingBox())!;
  const status = (await page.locator('.lit-db-rowprop[data-prop="status"]').boundingBox())!;
  await page.mouse.move(grip.x + 8, grip.y + 8);
  await page.mouse.down();
  await page.mouse.move(grip.x + 8, status.y + 4, { steps: 8 });
  await page.mouse.up();
  await expect.poll(names).toEqual(["Tags", "Status", "Priority"]);
  await undo(page);
  await expect.poll(names).toEqual(["Status", "Priority", "Tags"]);
  await redo(page);
  await expect.poll(names).toEqual(["Tags", "Status", "Priority"]);
  await expect.poll(async () => (await viewOf(page, db.id, db.views.table)).order.slice(0, 4)).toEqual(["title", "status", "priority", "tags"]);
});

test("locked database allows cell history, and stale single and bulk edits preserve other sessions' values", async ({ user: page }) => {
  const db = await makeDb(page);
  await api(page, "PATCH", `pages/${db.id}`, { locked: true });
  await openDb(page, db);
  const estimate = cell(page, "Alpha task", "estimate");
  await estimate.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("22");
  await page.keyboard.press("Enter");
  await expect(estimate).toHaveText("22");
  await undo(page);
  await expect(estimate).toHaveText("3");
  await redo(page);
  await expect(estimate).toHaveText("22");
  await expect.poll(async () => (await rowsOf(page, db.id)).rows[0].props.estimate).toBe(22);
  await api(page, "PATCH", `pages/${db.rows[0].id}`, { props: { estimate: 77 } });
  await expect(estimate).toHaveText("77");
  await undo(page);
  await expect(estimate).toHaveText("77");
  const patch = { props: { estimate: 3 }, expected: { props: { estimate: 22 }, databaseId: db.id } };
  const single = await page.request.patch(`/api/pages/${db.rows[0].id}`, { data: patch });
  expect(single.status()).toBe(409);
  const bulk = await page.request.patch(`/api/databases/${db.id}/rows`, {
    data: { rows: [{ id: db.rows[0].id, ...patch }, { id: db.rows[1].id, props: { estimate: 99 }, expected: { props: { estimate: 1 } } }] },
  });
  expect(bulk.status()).toBe(409);
  expect((await rowsOf(page, db.id)).rows.map(r => r.props.estimate)).toEqual([77, 1, 8]);
});

test("New row can be undone from the database, never from inside its document", async ({ user: page }) => {
  const db = await makeDb(page);
  await openDb(page, db);
  await page.locator(".lit-db-new-main").click();
  const preview = page.locator(".lit-db-peek");
  const editor = preview.locator(".lit-editor:not(.lit-loading) .bn-editor");
  await editor.click();
  await undo(page);
  await expect(preview).toBeVisible();
  const id = await preview.getAttribute("data-page-id");
  const exists = async () => (await rowsOf(page, db.id)).rows.some(r => r.id === id);
  expect(await exists()).toBe(true);
  await preview.getByTitle("Close (Esc)").click();
  await expect(preview).toHaveCount(0);
  await undo(page);
  await expect.poll(exists).toBe(false);
  await redo(page);
  await expect.poll(exists).toBe(true);
});

test("a paste spanning new rows and new select options is one reversible change", async ({ user: page }) => {
  const db = await makeDb(page);
  await openDb(page, db);
  const saved = async () => {
    const { rows, schema } = await rowsOf(page, db.id);
    const options = schema.properties.find(p => p.id === "priority")!.options!;
    return [options.map(o => o.name), rows.map(r => options.find(o => o.id === r.props.priority)?.name)];
  };
  await cell(page, "Gamma task", "priority").click();
  await page.keyboard.press("Escape");
  await page.locator(".lit-db-clip").evaluate(node => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "Medium\nUrgent");
    // Firefox ignores clipboardData passed to the ClipboardEvent constructor.
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: clipboardData });
    node.dispatchEvent(event);
  });
  const pasted = [["High", "Low", "Medium", "Urgent"], ["High", "Low", "Medium", "Urgent"]];
  await expect.poll(saved).toEqual(pasted);
  await undo(page);
  await expect.poll(saved).toEqual([["High", "Low"], ["High", "Low", "High"]]);
  await redo(page);
  await expect.poll(saved).toEqual(pasted);
});
