import { apiPage, expect, test, uniq } from "./fixtures";

test.beforeEach(async ({ page }) => {
  expect((await page.request.post("/auth/dev", { data: { name: uniq("Reader") } })).ok()).toBeTruthy();
});

test("a slow database and row preview show controls, then retry together without losing the open row", async ({ page }) => {
  const db = await apiPage(page, { title: uniq("Tasks"), kind: "database" });
  const row = await apiPage(page, { title: uniq("Task"), parentId: db.id });
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const url = `**/api/databases/${db.id}`;
  await page.route(url, async route => {
    await hold;
    await route.fulfill({ status: 503 });
  });
  const preview = page.getByRole("dialog", { name: "Page preview" });
  const body = page.locator(".lit-db-body");
  try {
    await page.goto(`/p/${db.id}?p=${row.id}`, { waitUntil: "domcontentloaded" });
    await expect(body.getByRole("status")).toHaveText("Loading rows…");
    await expect(preview.getByRole("status")).toHaveText("Loading page…");
    await expect(preview.locator(".lit-db-peek-title")).toHaveValue(row.title);
    await expect(preview.locator(".lit-db-peek-title")).not.toBeEditable();
    await expect(page.locator(".lit-db-tab.lit-active")).toBeVisible();
    await expect(preview.getByTitle("Close (Esc)")).toBeVisible();
    await expect(body.locator(".lit-db-table-outer")).toHaveCount(0);
  } finally {
    release();
  }
  await expect(body.getByRole("alert")).toContainText("Couldn’t load rows.");
  await expect(preview.getByRole("alert")).toContainText("Couldn’t load rows.");
  await page.unroute(url);
  await preview.getByRole("button", { name: "Retry" }).click();
  await expect(preview.locator(".lit-db-peek-title")).toHaveValue(row.title);
  await expect(preview.locator(".lit-db-peek-title")).toBeEditable();
  await expect(body.locator(".lit-db-title-text")).toHaveText(row.title);
  await expect(page.locator(".lit-load-error, .lit-loading-body")).toHaveCount(0);
});

test("a failed refresh keeps the table and focus, revoked access hides rows even if the next refresh is offline", async ({ page }) => {
  const db = await apiPage(page, { title: uniq("Projects"), kind: "database" });
  const row = await apiPage(page, { parentId: db.id, title: uniq("Record") });
  let refresh!: () => void;
  await page.routeWebSocket(/\/events$/, ws => {
    refresh = () => ws.send(JSON.stringify({ type: "database", id: db.id }));
  });
  await page.goto(`/p/${db.id}`);
  const table = page.locator(".lit-db-table-outer");
  await expect(table.locator(".lit-db-title-text")).toHaveText(row.title);
  await table.focus();
  let status = 503;
  let failed = 0;
  await page.route(`**/api/databases/${db.id}`, route => {
    failed++;
    return route.fulfill({ status });
  });
  refresh();
  await expect.poll(() => failed).toBe(2);
  await expect(table).toBeFocused();
  await expect(table.locator(".lit-db-title-text")).toHaveText(row.title);
  await expect(page.locator(".lit-load-error, .lit-loading-body")).toHaveCount(0);
  status = 403;
  refresh();
  await expect(page.locator(".lit-db-body .lit-load-error")).toBeVisible();
  await expect(table).toHaveCount(0);
  status = 503;
  failed = 0;
  refresh();
  await expect.poll(() => failed).toBe(2);
  await expect(table).toHaveCount(0);
});

test("a preview outside the sidebar can retry a failure and closes on lost access", async ({ page }) => {
  const host = await apiPage(page, { title: uniq("Host") });
  const db = await apiPage(page, { title: uniq("Projects"), kind: "database" });
  const target = await apiPage(page, { parentId: db.id, title: uniq("Record") });
  let refresh!: () => void;
  await page.routeWebSocket(/\/events$/, ws => {
    refresh = () => ws.send(JSON.stringify({ type: "page", id: target.id }));
  });
  const url = `**/api/pages/${target.id}`;
  await page.route(url, route => route.fulfill({ status: 503 }));
  await page.goto(`/p/${host.id}?peek=${target.id}`);
  const preview = page.getByRole("dialog", { name: "Page preview" });
  await expect(preview.getByRole("status")).toHaveText("Loading page…");
  await expect(preview.getByRole("alert")).toContainText("Couldn’t load page.");
  await page.unroute(url);
  await preview.getByRole("button", { name: "Retry" }).click();
  await expect(preview.locator(".lit-db-peek-title")).toHaveValue(target.title);
  await page.route(url, route => route.fulfill({ status: 404 }));
  refresh();
  await expect(page.locator(".lit-page-peek")).toHaveCount(0);
  await expect(page).not.toHaveURL(/\?peek=/);
});
