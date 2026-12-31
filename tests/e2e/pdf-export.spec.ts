import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { extractImages, extractText } from "unpdf";
import { apiPage, editor, expect, modKey, openPageMenu, pageErrors, signIn, test } from "./fixtures";

async function exportPdf(page: Page, fromPreview = false, includeSubpages = false) {
  if (fromPreview) {
    await page.keyboard.press(`${await modKey(page)}+p`);
    const palette = page.getByRole("dialog", { name: "Command palette" });
    await palette.getByRole("combobox").fill("pdf");
    await palette.getByRole("listbox").getByText("Export page", { exact: true }).click();
  } else {
    const menu = await openPageMenu(page);
    await menu.getByRole("button", { name: "Export", exact: true }).click();
  }
  const dialog = page.getByRole("dialog", { name: "Export" });
  await dialog.getByLabel("Export format").selectOption("pdf");
  if (includeSubpages) await dialog.getByLabel("Include subpages").check();
  const download = page.waitForEvent("download", { timeout: 10_000 });
  await dialog.getByRole("button", { name: "Export" }).click();
  const file = await download.catch(e => { throw new Error(pageErrors(page).join("\n") || e.message); });
  await expect(dialog).toHaveCount(0);
  const path = test.info().outputPath(file.suggestedFilename());
  await file.saveAs(path);
  const bytes = new Uint8Array(await readFile(path));
  return { path, name: file.suggestedFilename(), ...await extractText(bytes, { mergePages: true }) };
}

test("PDF downloads the foreground preview without the page behind it", async ({ user: page }) => {
  const host = await apiPage(page, { title: "Private background" });
  const res = await page.request.post("/api/agent/pages", { data: {
    title: "CON.Notes\u202e 2026",
    blocks: [
      { type: "heading", content: "Agenda" },
      { type: "paragraph", content: "Preview only" },
      { type: "paragraph", content: "תוכנית עבודה לשנת 2026 בתקציב ₪400" },
    ],
  } });
  expect(res.ok(), await res.text()).toBeTruthy();
  const id = (await res.json()).id;
  await page.goto(`/p/${host.id}?peek=${id}`);
  const preview = page.getByRole("dialog", { name: "Page preview" });
  await expect(preview.locator(".bn-editor")).toContainText("Agenda");
  const result = await exportPdf(page, true);
  expect(result.name).toBe("_CON.Notes 2026.pdf");
  expect(result.text).toContain("CON.Notes 2026");
  expect(result.text).toContain("Preview only");
  expect(result.text).toContain("תוכנית");
  expect(result.text).toContain("₪");
  expect(result.text).not.toContain(host.title);
  await expect(preview).toBeVisible();
});

test("PDF includes only the open database row and its visible properties", async ({ user: page }) => {
  const db = await apiPage(page, { title: "Background database", kind: "database" });
  const schema = await page.request.patch(`/api/databases/${db.id}`, { data: {
    properties: [
      { id: "title", name: "Name", type: "text" },
      { id: "owner", name: "Lead", type: "text" },
      { id: "internal", name: "Internal", type: "text", visibility: "hide" },
    ],
    views: [{ id: "table", name: "Table", type: "table", hidden: ["internal"], sorts: [], filters: [], widths: {}, order: [] }],
  } });
  expect(schema.ok(), await schema.text()).toBeTruthy();
  const row = await apiPage(page, { parentId: db.id, title: "Progress", props: { owner: "Morgan", internal: "Unlisted" } });
  await apiPage(page, { parentId: db.id, title: "Other record" });
  await page.goto(`/p/${db.id}?p=${row.id}`);
  const peek = page.getByRole("dialog", { name: "Page preview" });
  await expect(peek.locator(".lit-db-rowprop-value")).toContainText("Morgan");
  const ed = await editor(page);
  await ed.click();
  await page.keyboard.type("New draft");
  const pdf = await exportPdf(page, true);
  expect(pdf.name).toBe("Progress.pdf");
  for (const value of ["Morgan", "Lead", "Progress", "New draft"]) expect(pdf.text).toContain(value);
  for (const value of ["Other record", "Unlisted", db.title]) expect(pdf.text).not.toContain(value);
  await peek.getByTitle("Close (Esc)").click();
  await page.locator(".lit-db-search button").click();
  await page.locator(".lit-db-search-input").fill("Progress");
  await expect(page.locator(".lit-db-body-table")).not.toContainText("Other record");
  const view = await exportPdf(page);
  for (const value of [db.title, "Morgan", "Progress"]) expect(view.text).toContain(value);
  for (const value of ["Other record", "Unlisted", "New draft"]) expect(view.text).not.toContain(value);
});

test("PDF paginates rich content, keeps SVG as an image and omits private references", { tag: "@browsers" }, async ({ browser }) => {
  const owner = await signIn(browser, "Author");
  const page = await signIn(browser, "Reader");
  const privatePage = await apiPage(owner, { title: "Hidden title", isPrivate: true });
  const { id } = await apiPage(owner, { title: "Trip / review: June?" });
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="80"><rect width="320" height="80" fill="teal"/><circle cx="160" cy="40" r="30" fill="gold"/></svg>';
  const res = await owner.request.post(`/api/uploads?pageId=${id}`, {
    multipart: { file: { name: "Chart.svg", mimeType: "image/svg+xml", buffer: Buffer.from(svg) } },
  });
  expect(res.ok()).toBeTruthy();
  const { url } = await res.json();
  const badge = await owner.request.post(`/api/uploads?pageId=${id}`, {
    multipart: { file: { name: "Badge.svg", mimeType: "image/svg+xml", buffer: Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="purple"/></svg>',
    ) } },
  });
  expect(badge.ok()).toBeTruthy();
  const { url: icon } = await badge.json();
  const saved = await owner.request.put(`/api/agent/pages/${id}/content`, { data: { blocks: [
    { type: "heading", props: { level: 2 }, content: "Overview" },
    { type: "paragraph", content: ["Summary of ", { type: "text", text: "decisions", styles: { bold: true, italic: true } }, " on ",
      { type: "pageMention", props: { pageId: privatePage.id } }] },
    { type: "callout", props: { emoji: "💡" }, content: "Bring an umbrella" },
    { type: "callout", props: { emoji: icon }, content: "Bring a hat" },
    { type: "checkListItem", props: { checked: true }, content: "Book tickets",
      children: [{ type: "bulletListItem", content: "Keep receipts" }] },
    { type: "table", content: { type: "tableContent", rows: [
      { cells: [["Task"], ["Owner"]] }, { cells: [["Reservations"], ["Sam"]] },
    ] } },
    { type: "image", props: { name: "Chart.svg", url, caption: "Figure one" } },
    { type: "image", props: { name: "Chart.svg", url, crop: "250,0,750,1000", previewWidth: 140 } },
    { type: "file", props: { name: "Attachment.svg", url } },
    { type: "codeBlock", content: "const foo = 3;" },
    { type: "paragraph", content: "This long paragraph should wrap over the page boundary. ".repeat(95) },
    { type: "paragraph", content: "a".repeat(250) + "last" },
    { type: "paragraph", content: "Final line" },
  ] } });
  expect(saved.ok(), await saved.text()).toBeTruthy();
  await page.goto(`/p/${id}`);
  const ed = await editor(page);
  await expect(ed).toContainText("Final line");
  const result = await exportPdf(page);
  expect(result.name).toBe("Trip review June.pdf");
  expect(result.totalPages).toBeGreaterThan(1);
  expect(result.text.replace(/\s/g, "")).toContain("a".repeat(250) + "last");
  for (const value of ["decisions", "Deleted page", "Keep receipts", "Reservations", "Figure one", "Attachment.svg", "Final line"])
    expect(result.text).toContain(value);
  expect(result.text).not.toContain(privatePage.title);
  expect(result.text).toContain("Bring a hat");
  expect(result.text).not.toContain("/uploads/");
  const images = await extractImages(new Uint8Array(await readFile(result.path)), 1);
  expect(images.some(img => img.width >= 320 && img.width === img.height * 4)).toBeTruthy();
  expect(images.some(img => img.width === 60 && img.height === 60)).toBeTruthy();
  expect(images.some(img => img.width === 480 && img.height === 240)).toBeTruthy();
  expect(pageErrors(page)).toEqual([]);
  await owner.context().close();
  await page.context().close();
});

test("PDF can be cancelled and refuses stale content after access is lost", async ({ user: page }) => {
  const { id } = await apiPage(page, { title: "Access check" });
  await page.goto(`/p/${id}`);
  await editor(page);
  const endpoint = `**/api/pages/${id}`;
  const downloads: string[] = [];
  page.on("download", file => downloads.push(file.suggestedFilename()));
  const start = async () => {
    await (await openPageMenu(page)).getByRole("button", { name: "Export", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Export" });
    await dialog.getByLabel("Export format").selectOption("pdf");
    await dialog.getByRole("button", { name: "Export" }).click();
    return dialog;
  };
  let resume!: () => void;
  const pause = new Promise<void>(resolve => resume = resolve);
  await page.route(endpoint, async route => {
    await pause;
    await route.continue();
  }, { times: 1 });
  const request = page.waitForRequest(endpoint);
  const pending = await start();
  await request;
  await expect(pending.getByLabel("Export format")).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(pending).toHaveCount(0);
  resume();
  await page.route(endpoint, route => route.fulfill({ status: 404, json: { error: "Not found" } }), { times: 1 });
  const denied = await start();
  await expect(denied.getByRole("alert")).toBeVisible();
  expect(downloads).toEqual([]);
  const retry = page.waitForEvent("download");
  await denied.getByRole("button", { name: "Export" }).click();
  expect((await retry).suggestedFilename()).toBe("Access check.pdf");
  expect(downloads).toEqual(["Access check.pdf"]);
});

test("PDF and Markdown include readable subpages only when chosen", async ({ browser }) => {
  const owner = await signIn(browser, "Owner");
  const page = await signIn(browser, "Reader");
  const root = await apiPage(owner, { title: "Project" });
  const child = await apiPage(owner, { title: "Visible section", parentId: root.id });
  const leaf = await apiPage(owner, { title: "Nested page", parentId: child.id });
  const hidden = await apiPage(owner, { title: "Private section", parentId: root.id });
  const restrict = await owner.request.put(`/api/pages/${hidden.id}/sharing/general`, { data: { level: "none" } });
  expect(restrict.ok()).toBe(true);
  const saved = await owner.request.put(`/api/agent/pages/${leaf.id}/content`, {
    data: { blocks: [{ type: "paragraph", content: "Nested body" }] },
  });
  expect(saved.ok()).toBe(true);
  await page.goto(`/p/${root.id}`);
  await editor(page);
  async function markdown(include: boolean) {
    await (await openPageMenu(page)).getByRole("button", { name: "Export", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Export" });
    const checkbox = dialog.getByLabel("Include subpages");
    await expect(checkbox).not.toBeChecked();
    if (include) await checkbox.check();
    const download = page.waitForEvent("download");
    await dialog.getByRole("button", { name: "Export" }).click();
    const file = await download;
    expect(file.suggestedFilename()).toBe("Project.md");
    return readFile(await file.path(), "utf8");
  }
  expect(await markdown(false)).not.toContain("Nested body");
  expect((await exportPdf(page)).text).not.toContain("Nested body");
  const pdf = await exportPdf(page, false, true);
  expect(pdf.totalPages).toBe(3);
  for (const text of [pdf.text, await markdown(true)]) {
    expect(text).toContain(child.title);
    expect(text).toContain(leaf.title);
    expect(text).toContain("Nested body");
    expect(text).not.toContain(hidden.title);
    expect(text.indexOf(child.title)).toBeLessThan(text.indexOf(leaf.title));
  }
  await owner.context().close();
  await page.context().close();
});
