import type { Page } from "@playwright/test";
import { pageRoute, apiPage, editor, expect, modKey, openPageMenu, pageErrors, signIn, test, uniq } from "./fixtures";

async function commands(page: Page) {
  await page.keyboard.press(`${await modKey(page)}+p`);
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await expect(palette.getByRole("combobox")).toBeFocused();
  return palette;
}

async function run(page: Page, label: string) {
  const palette = await commands(page);
  await palette.getByRole("combobox").fill(label);
  await palette.getByRole("listbox").getByText(label, { exact: true }).click();
  await expect(palette).toHaveCount(0);
}

test("focused page preview follows a live rename until the user edits", async ({ user: page }) => {
  const host = await apiPage(page, { title: uniq("Host") });
  const target = await apiPage(page, { title: uniq("Preview") });
  await page.goto(`/p/${host.id}?peek=${target.id}`);
  const title = page.locator(".lit-db-peek-title");
  await title.click();
  const path = `/api/pages/${target.id}`;
  expect((await page.request.patch(path, { data: { title: "Remote rename" } })).ok()).toBeTruthy();
  await expect(title).toHaveValue("Remote rename");
  await expect(title).toBeFocused();
  await title.fill("My edit");
  await title.press("Escape");
  await expect(title).not.toBeFocused();
  await expect.poll(async () => (await (await page.request.get(path)).json()).page.title).toBe("My edit");
});

test("page actions use the preview for history, export, notifications, appearance and undo", async ({ user: page }) => {
  const host = await apiPage(page, { title: uniq("Background") });
  const target = await apiPage(page, { title: uniq("Preview") });
  await page.goto(`/p/${host.id}?peek=${target.id}`);
  const preview = page.getByRole("dialog", { name: "Page preview" });
  await expect(preview.locator(".lit-db-peek-title")).toHaveValue(target.title);
  const history = page.waitForResponse(r => r.url().endsWith(`/api/pages/${target.id}/history`));
  await run(page, "Version history");
  expect((await history).ok()).toBeTruthy();
  await expect(page.getByRole("dialog", { name: "Version history" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(preview).toBeVisible();

  await run(page, "Export page");
  const dialog = page.getByRole("dialog", { name: "Export" });
  await expect(dialog.locator("option[value=pdf]")).toBeEnabled();
  const download = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Export" }).click();
  expect((await download).suggestedFilename()).toBe(target.title + ".md");

  await run(page, "Notify me");
  const options = page.getByRole("menuitemradio");
  await expect(options).toHaveCount(2);
  const save = page.waitForResponse(r => r.url().endsWith(`/inbox/follow/${target.id}`) && r.request().method() === "PUT");
  await page.locator(".lit-inbox-notify-option[aria-checked=false]:enabled").click();
  expect((await save).ok()).toBeTruthy();

  await run(page, "Use serif font");
  await expect(preview.locator(".lit-db-peek-body")).toHaveClass(/lit-font-serif/);
  await expect(page.locator(".lit-page")).toHaveClass(/lit-font-default/);
  await run(page, "Undo");
  await expect(preview.locator(".lit-db-peek-body")).toHaveClass(/lit-font-default/);
  await run(page, "Rename page");
  await expect(preview.locator(".lit-db-peek-title")).toBeFocused();
  await expect(page.locator(".lit-title")).toHaveValue(host.title);
});

test("a read-only guest sees page details and no editing, history or workspace import commands", async ({ browser, user: owner }) => {
  const email = `reader-${Date.now()}@example.com`;
  const note = await apiPage(owner, { title: uniq("Shared note"), isPrivate: true });
  const invited = await owner.request.post(`/api/pages/${note.id}/sharing/invite`, { data: { people: [{ email }], level: "view" } });
  expect(invited.ok()).toBeTruthy();
  const page = await signIn(browser, email);
  try {
    const history: string[] = [];
    page.on("request", r => { if (r.url().includes(`/pages/${note.id}/history`)) history.push(r.url()); });
    await page.goto(`/p/${note.id}`);
    await expect(page.locator(".lit-title")).toHaveAttribute("readonly", "");
    await expect(page.locator(".lit-topbar [title='Version history']")).toHaveCount(0);
    await page.keyboard.press(`${await modKey(page)}+Shift+m`);
    await expect(page.getByRole("combobox", { name: "Move page to" })).toHaveCount(0);
    await expect(page.getByText("No movable page is open")).toHaveCount(0);
    const menu = await openPageMenu(page);
    await expect(menu.locator(".lit-page-details")).toContainText("Created by");
    await expect(menu.locator(".lit-page-details")).toContainText("Last edited by");
    await expect(menu.getByText("Version history")).toHaveCount(0);
    await page.keyboard.press("Escape");
    const palette = await commands(page);
    await expect(palette.getByText("Copy page contents", { exact: true })).toBeVisible();
    const unavailable = [
      "Save as template", "Move page to…", "New private page", "New database", "New page", "Version history", "Import pages",
      "Use full width", "Use serif font", "Lock page", "Move page to Trash", "Rename page", "Undo",
    ];
    for (const label of unavailable) await expect(palette.getByText(label, { exact: true })).toHaveCount(0);
    expect((await page.request.post(`/api/pages/${note.id}/database`)).status()).toBe(403);
    expect(history).toEqual([]);
    expect(pageErrors(page)).toEqual([]);
  } finally {
    await page.context().close();
  }
});

test("New page defaults to Private only with no tab, never with an unavailable page", async ({ user: page }) => {
  await expect(page.locator(".lit-empty-workspace")).toBeVisible();
  const created = page.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith("/api/pages"));
  await run(page, "New page");
  const item = await (await created).json();
  expect(item).toMatchObject({ parentId: null, isPrivate: true, kind: "page" });
  await expect(page).toHaveURL(pageRoute(item.id));
  await page.goto("/p/missingpage");
  await expect(page.locator(".lit-notfound")).toBeVisible();
  const palette = await commands(page);
  await expect(palette.getByText("New private page", { exact: true })).toBeVisible();
  await expect(palette.locator(".lit-qs-title").filter({ hasText: /^New (page|database)$/ })).toHaveCount(0);
});

test("desktop New page protects the old title and editor until creation finishes", { tag: "@browsers" }, async ({ user: page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "userAgent", { value: navigator.userAgent + " LiteracyDesktop/1" }));
  const note = await apiPage(page, { title: uniq("Current") });
  await page.goto(`/p/${note.id}`);
  const title = page.locator(".lit-title");
  const ed = await editor(page);
  const key = `${await modKey(page)}+n`;
  const palette = await commands(page);
  const create = palette.getByRole("option", { name: /^New page/ });
  await expect(create.locator("kbd")).toHaveText(key.startsWith("Meta") ? "⌘N" : "Ctrl+N");
  await expect(palette.getByRole("option", { name: /^New (private page|database)/ }).locator("kbd")).toHaveCount(0);
  await page.keyboard.press("Escape");
  for (const field of [ed, title]) {
    const fail = field === ed;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/pages", async route => {
      await gate;
      if (fail) await route.fulfill({ status: 403, json: { error: "Synthetic failure" } });
      else await route.continue();
    }, { times: 1 });
    try {
      await field.click();
      await expect(field).toBeFocused();
      const request = page.waitForRequest(r => r.method() === "POST" && r.url().endsWith("/api/pages"));
      await page.keyboard.press(key);
      expect((await request).postDataJSON().parentId).toBe(note.id);
      await expect(field).not.toBeFocused();
      await page.keyboard.type("early");
      await expect(title).toHaveValue(note.title);
      await expect(ed).not.toContainText("early");
    } finally {
      release();
    }
    if (fail) {
      await expect(page.locator(".lit-toast")).toContainText("Synthetic failure");
      await expect(ed).toBeFocused();
    }
  }
  await expect(title).toHaveValue("");
  await expect(title).toBeFocused();
  expect((await (await page.request.get(`/api/pages/${note.id}`)).json()).page.title).toBe(note.title);
  await page.goto(`/p/${note.id}`);
  await expect(await editor(page)).toHaveText("");
  await expect(ed.locator(".lit-mention")).toHaveCount(0);
  const created = page.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith("/api/pages"));
  await run(page, "New private page");
  const privatePage = await (await created).json();
  expect(privatePage).toMatchObject({ parentId: null, isPrivate: true, kind: "page" });
  await expect(page).toHaveURL(pageRoute(privatePage.id));
});
