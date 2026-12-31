import { test, expect, editor, modKey, newPage, signIn, pageErrors } from "./fixtures";
import { api, makeDb } from "./dbHelpers";

test("page references switch in place, isolate view settings and edit the source rows", async ({ user: page }) => {
  const db = await makeDb(page);
  await newPage(page, { title: "Project brief" });
  const ed = await editor(page);
  await ed.click();
  await page.keyboard.type("/database");
  await page.keyboard.press("Enter");
  await page.locator(".lit-ref-input").fill(db.title);
  await page.locator(".lit-ref-input").press("Enter");
  const ref = ed.locator(".lit-reference").first();
  await expect(ref.locator(".lit-page-block")).toContainText(db.title);
  const change = async (mode: string) => {
    await ref.hover();
    await ref.getByRole("button", { name: "Change display" }).click();
    await page.locator(".lit-popover").getByRole("button", { name: mode, exact: true }).click();
  };
  await expect(ref).toHaveAttribute("data-display", "embedded");
  const block = ed.locator('[data-node-type="blockContainer"]').first();
  const id = await block.getAttribute("data-id");
  await change("Link");
  const mention = block.locator(".bn-inline-content .lit-mention");
  await expect(mention).toHaveText(db.title);
  await mention.click({ button: "right" });
  await page.locator(".lit-link-menu").getByText("Display as").hover();
  await page.locator(".lit-page-submenu").getByText("Preview").click();
  await expect(block).toHaveAttribute("data-id", id!);
  await expect(ref.locator(".lit-ref-summary")).toContainText("Board");
  await change("Embedded");
  await expect(ref.locator(".lit-db-tr")).toHaveCount(3);
  await ref.locator(".lit-db-tab", { hasText: "Board" }).click();
  await expect(ref.locator(".lit-db-body-board")).toBeVisible();
  await expect(ed.locator(".ProseMirror-selectednode")).toHaveCount(0);
  await ref.locator(".lit-db-tab", { hasText: "Table" }).click();
  await ref.getByTitle("Sort", { exact: true }).click();
  await page.locator(".lit-popover").getByRole("button", { name: "Priority" }).click();
  await page.keyboard.press("Escape");
  await expect(ref.locator(".lit-db-filterbar").first()).toContainText("only for you");
  expect((await api(page, "GET", "databases/" + db.id)).schema.views[0].sorts).toEqual([]);
  await ref.locator(".lit-db-chip-add").click();
  await page.locator(".lit-popover").getByRole("button", { name: "Priority" }).click();
  await page.locator(".lit-popover .lit-db-pickrow", { hasText: "High" }).click();
  await page.keyboard.press("Escape");
  await expect(ref.locator(".lit-db-tr")).toHaveCount(2);
  await expect(ref).not.toContainText("Beta task");
  expect((await api(page, "GET", "databases/" + db.id)).schema.views[0].filters).toEqual([]);
  const cell = ref.locator('[data-cell$=":notes"]').first();
  await cell.click();
  const box = page.locator(".lit-db-textpop textarea");
  await box.fill("From the brief");
  await box.press("Enter");
  await expect.poll(async () => (await api(page, "GET", "databases/" + db.id)).rows.some((r: any) => r.props.notes === "From the brief")).toBe(true);
  await page.reload();
  await expect(ref.locator(".lit-db-tr")).toHaveCount(3);
  await change("Board");
  await expect(ref.locator(".lit-db-body-board")).toBeVisible();
  await page.reload();
  await expect(ref.locator(".lit-db-body-board")).toBeVisible();
  await change("Link");
  await expect(ref.locator(".lit-db")).toHaveCount(0);
  await expect(mention).toHaveText(db.title);
  await page.reload();
  await mention.click({ button: "right" });
  await page.locator(".lit-link-menu").getByText("Display as").hover();
  await page.locator(".lit-page-submenu").getByText("Embedded").click();
  await expect(block).toHaveAttribute("data-id", id!);
  await expect(ref.locator(".lit-db-body-board")).toBeVisible();
});

test("page references respect source permissions and private pages", async ({ browser }) => {
  const a = await signIn(browser, "Reference owner");
  const b = await signIn(browser, "Reference reader");
  try {
    const db = await makeDb(a);
    await api(a, "PATCH", "pages/" + db.id, { isPrivate: true });
    const page = await api(a, "POST", "agent/pages", { title: "Shared", blocks: [
      { type: "page", props: { pageId: db.id, display: "embedded" } },
    ] });
    await b.goto("/p/" + page.id);
    const ed = await editor(b);
    await expect(ed.locator(".lit-ref-summary")).toHaveText("Page unavailable");
    await expect(ed).not.toContainText(db.title);
    await expect(ed.locator(".lit-db")).toHaveCount(0);
    await api(a, "PUT", "pages/" + db.id + "/sharing/general", { level: "view" });
    await expect(ed.locator(".lit-db-tr")).toHaveCount(3);
    await expect(ed.locator(".lit-db-new")).toHaveCount(0);
    await api(a, "PUT", "pages/" + db.id + "/sharing/general", { level: "none" });
    await expect(ed.locator(".lit-db")).toHaveCount(0);
    await expect(ed).not.toContainText("Alpha task");
    expect(pageErrors(b)).toEqual([]);
  } finally {
    await a.context().close();
    await b.context().close();
  }
});

test("an embedded database grows with its rows and the wheel over it scrolls the page", async ({ user: page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const db = await makeDb(page);
  for (let i = 0; i < 37; i++) await api(page, "POST", "pages", { parentId: db.id, title: `Extra row ${i + 1}` });
  const lines = (n: number) => Array.from({ length: n }, (_, i) => ({ type: "paragraph", content: `Line ${i + 1}` }));
  const host = await api(page, "POST", "agent/pages", { title: "Embed host", blocks: [
    ...lines(3), { type: "page", props: { pageId: db.id, display: "embedded" } }, ...lines(20),
  ] });
  await page.goto("/p/" + host.id);
  const embedded = (await editor(page)).locator(".lit-reference .lit-db");
  await expect(embedded.locator(".lit-db-tr")).toHaveCount(40);
  // No scroll box of its own: the page's scroller is the nearest one.
  const scrollState = () => embedded.evaluate((db) => {
    let scroller = db.parentElement;
    while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    return { own: getComputedStyle(db).overflowY, page: scroller?.scrollTop ?? -1, pageScroller: !!scroller?.contains(document.querySelector(".lit-title")) };
  });
  for (const view of ["Table", "Board"]) {
    if (view !== "Table") await embedded.locator(".lit-db-tab", { hasText: view }).click();
    await page.evaluate(() => window.scrollTo(0, 0));
    await embedded.scrollIntoViewIfNeeded();
    const before = await scrollState();
    expect(before.own).toBe("visible");
    expect(before.pageScroller).toBe(true);
    const box = (await embedded.boundingBox())!;
    await page.mouse.move(box.x + 40, Math.min(box.y + box.height - 20, 600));
    await page.mouse.wheel(0, 300);
    await expect.poll(async () => (await scrollState()).page).toBeGreaterThan(before.page + 100);
  }
  expect(pageErrors(page)).toEqual([]);
});

test("page reference picker creates a database only on confirmation and can link it again", async ({ user: page }) => {
  const host = await newPage(page, { title: "Weekly plan" });
  const ed = await editor(page);
  const picker = page.locator(".lit-ref-input");
  await ed.click();
  await page.keyboard.type("/inline database");
  await page.keyboard.press("Enter");
  // A unique name: test users share a workspace, and an existing match would be linked instead.
  const name = `Weekly tasks ${Date.now().toString(36)}`;
  await picker.fill(name);
  const created = page.waitForEvent("popup");
  await picker.press("Enter");
  const child = await created;
  await expect(child.locator(".lit-db-table-outer")).toBeVisible();
  await child.close();
  // Headless Chrome sometimes stops inserting typed text in a page after a tab it opened closes
  // (keys still arrive; no input events). Reloading gives the page its input back.
  await page.bringToFront();
  await page.reload();
  await editor(page);
  const refs = ed.locator(".lit-reference");
  await expect(refs.first().locator(".lit-db")).toBeVisible();
  const href = await refs.first().locator(".lit-page-block").getAttribute("href");
  const db = (await api(page, "GET", "pages/" + href!.split("/")[2])).page;
  expect(db.parentId).toBe(host.id);
  expect(db.title).toBe(name);
  await ed.locator('[data-content-type="paragraph"]').last().click();
  await page.keyboard.type("/linked database");
  await expect(page.locator(".bn-suggestion-menu-item[aria-selected=true]")).toContainText("Database");
  await page.keyboard.press("Enter");
  await picker.fill(db.title);
  await picker.press("Enter");
  await expect(refs).toHaveCount(2);
  expect(page.context().pages()).toHaveLength(1);
  await expect(refs.last().locator(".lit-page-block")).toHaveAttribute("href", href!);
  await refs.first().getByTitle("Sort", { exact: true }).click();
  await page.locator(".lit-popover .lit-menu-item").first().click();
  await page.keyboard.press("Escape");
  await expect(refs.first().locator(".lit-db-filterbar").first()).toBeVisible();
  await expect(refs.last().locator(".lit-db-filterbar")).toHaveCount(0);
});

test("converting a simple table keeps headers, text, order and undo history", async ({ user: page }) => {
  const host = await api(page, "POST", "agent/pages", { title: "Itinerary", blocks: [
    { type: "table", content: { type: "tableContent", headerRows: 1, columnWidths: [140, 140, 140],
      rows: [["Stop", "Time", "Time"], ["חיפה", "09:00", "10:00"], ["Cove", "", "11:30"]].map(cells => ({ cells })) } },
  ] });
  await page.goto("/p/" + host.id);
  const ed = await editor(page);
  await ed.locator("td").first().hover();
  await page.locator(".lit-drag-handle").click();
  await page.getByText("Turn into database", { exact: true }).click();
  await expect(page.getByRole("checkbox", { name: "Use first row as column names" })).toBeChecked();
  await page.getByPlaceholder("Database name").fill("Stops");
  await page.getByRole("button", { name: "Convert", exact: true }).click();
  await expect(ed.locator(".lit-db-tr")).toHaveCount(2);
  const id = (await ed.locator(".lit-page-block").getAttribute("href"))!.split("/")[2];
  const db = await api(page, "GET", "databases/" + id);
  expect(db.schema.properties.map((p: any) => p.name)).toEqual(["Stop", "Time", "Time 2"]);
  expect(db.rows.map((r: any) => r.title)).toEqual(["חיפה", "Cove"]);
  expect(db.rows[0].props[db.schema.properties[1].id]).toBe("09:00");
  await page.keyboard.press(`${await modKey(page)}+z`);
  await expect(ed.locator("td")).toHaveCount(6);
  await page.keyboard.press(`${await modKey(page)}+Shift+z`);
  await expect(ed.locator(".lit-db-tr")).toHaveCount(2);
  await page.reload();
  await expect(ed.locator(".lit-db-tr")).toHaveCount(2);
});

test("rejects table conversion on private or locked pages and malformed rows", async ({ browser }) => {
  const owner = await signIn(browser, "Table owner");
  const other = await signIn(browser, "Other reader");
  try {
    const host = await newPage(owner, { title: "Private", isPrivate: true });
    const path = "/api/pages/" + host.id + "/table-database";
    const data = { title: "Test", header: false, rows: [["One", "Two"]] };
    expect((await other.request.post(path, { data })).ok()).toBe(false);
    expect((await owner.request.post(path, { data: { ...data, rows: [["A"], ["B", "C"]] } })).status()).toBe(400);
    await api(owner, "PATCH", "pages/" + host.id, { locked: true });
    expect((await owner.request.post(path, { data })).ok()).toBe(false);
  } finally {
    await owner.context().close();
    await other.context().close();
  }
});

test("converting without headers keeps row one and cancel leaves the table intact", async ({ user: page }) => {
  const host = await api(page, "POST", "agent/pages", { title: "Packing", blocks: [
    { type: "table", content: { type: "tableContent", columnWidths: [160, 180],
      rows: [{ cells: ["Water", "2"] }, { cells: ["Tea", "1"] }] } },
  ] });
  await page.goto("/p/" + host.id);
  const ed = await editor(page);
  const start = async () => {
    await ed.locator("td").first().hover();
    await page.locator(".lit-drag-handle").click();
    await page.getByText("Turn into database", { exact: true }).click();
  };
  await start();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(ed.locator("td")).toHaveText(["Water", "2", "Tea", "1"]);
  await start();
  await expect(page.getByRole("checkbox", { name: "Use first row as column names" })).not.toBeChecked();
  await page.getByRole("button", { name: "Convert", exact: true }).click();
  await expect(ed.locator(".lit-db-tr")).toHaveCount(2);
  await expect(ed.locator(".lit-db-tr").first()).toContainText("Water");
});

test("page reference inserted with @ stays inline until right-click and opens its source", async ({ user: page }) => {
  const db = await makeDb(page);
  await newPage(page, { title: "Reading list" });
  const ed = await editor(page);
  await ed.click();
  await page.keyboard.type("@" + db.title.split(" ")[1]);
  await page.locator(".bn-suggestion-menu-item", { hasText: db.title }).first().click();
  const title = ed.locator("a.lit-mention");
  await expect(title).toContainText(db.title);
  await expect(page.locator(".lit-paste-menu, .lit-page-menu, .lit-reference")).toHaveCount(0);
  await title.click({ button: "right" });
  await page.locator(".lit-link-menu").getByText("Display as").hover();
  await page.locator(".lit-page-submenu").getByText("Embedded", { exact: true }).click();
  await expect(ed.locator(".lit-db-tr")).toHaveCount(3);
  await expect(ed.locator(".lit-mention")).toHaveCount(0);
  const source = ed.getByRole("link", { name: "Open source database" });
  await expect(source).toBeVisible();
  await expect(source).toHaveAttribute("href", new RegExp("/p/" + db.id));
  const mod = await modKey(page);
  await page.keyboard.press(mod + "+z");
  await expect(title).toContainText(db.title);
  await page.keyboard.press(mod + "+Shift+z");
  await expect(source).toBeVisible();
  await page.reload();
  await source.click();
  await expect(page).toHaveURL(new RegExp("/p/" + db.id));
  expect(pageErrors(page)).toEqual([]);
});

test("page reference inside a sentence changes only the clicked link and preserves adjacent text", async ({ user: page }) => {
  const target = await newPage(page, { title: "Hiking list" });
  const link = { type: "pageMention", props: { pageId: target.id } };
  const host = await api(page, "POST", "agent/pages", { title: "Schedule", blocks: [
    { type: "paragraph", content: ["לפני ", link, " אחרי"] },
    { type: "paragraph", content: ["Other ", link] },
  ] });
  await page.goto("/p/" + host.id);
  const ed = await editor(page);
  await ed.locator(".bn-inline-content").last().click({ position: { x: 2, y: 6 } });
  await ed.locator(".lit-mention").first().click({ button: "right" });
  await page.locator(".lit-link-menu").getByText("Display as").hover();
  const menu = page.locator(".lit-page-submenu");
  await expect(menu.getByText("Embedded", { exact: true })).toHaveCount(0);
  await menu.getByText("Preview", { exact: true }).click();
  await expect(ed.locator(".lit-ref-summary")).toBeVisible();
  await expect(ed.locator(".lit-mention")).toHaveCount(1);
  await expect(ed.locator(".bn-inline-content").first()).toHaveText("לפני אחרי");
  await expect(ed.locator(".bn-inline-content").last()).toContainText("Other Hiking list");
  await page.keyboard.press((await modKey(page)) + "+z");
  await expect(ed.locator(".lit-mention")).toHaveCount(2);
  await expect(ed.locator(".lit-ref-summary")).toHaveCount(0);
  expect(pageErrors(page)).toEqual([]);
});

test("display mode for linked images, video and audio survives reload without a new upload", async ({ user: page }) => {
  const media = ["image", "video", "audio"];
  const host = await api(page, "POST", "agent/pages", { title: "Linked media", blocks:
    media.map(type => ({ type, props: { name: "Travel " + type, url: "https://example.org/" + type } })),
  });
  let uploads = 0;
  page.on("request", req => { if (req.method() === "POST" && req.url().includes("/api/uploads")) uploads++; });
  await page.route("https://example.org/**", r => r.fulfill(r.request().url().endsWith("/image")
    ? { contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="42" height="24"/>' } : { status: 200, body: "" }));
  await page.goto("/p/" + host.id);
  const ed = await editor(page);
  const blocks = ed.locator('[data-node-type="blockContainer"]');
  for (const [i, type] of media.entries()) {
    const block = blocks.nth(i);
    await block.locator(type === "image" ? "img" : type).click({ button: "right" });
    await page.getByText("Show as file", { exact: true }).click();
    await expect(block.locator(".bn-file-name-with-icon")).toContainText("Travel " + type);
  }
  await page.reload();
  for (const [i, type] of media.entries()) {
    const block = blocks.nth(i);
    const file = block.locator(".bn-file-name-with-icon");
    await file.click();
    await expect(page.getByRole("dialog", { name: new RegExp(type + " preview", "i") })).toBeVisible();
    await page.keyboard.press("Escape");
    await file.click({ button: "right" });
    await page.getByText("Show as " + type, { exact: true }).click();
    await expect(block.locator(".bn-block-content")).toHaveAttribute("data-url", "https://example.org/" + type);
    await expect(block.locator(".bn-block-content")).toHaveAttribute("data-content-type", type);
    // The picture gets its height once it has loaded, which would move the next file during its click.
    if (type === "image") await expect(block.locator("img")).toHaveJSProperty("naturalWidth", 42);
  }
  expect(uploads).toBe(0);
  expect(pageErrors(page)).toEqual([]);
});
