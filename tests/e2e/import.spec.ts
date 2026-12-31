import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test, expect, signIn, pageErrors, apiTree, editor, treeItem } from "./fixtures";
import type { Browser, Locator, Page } from "@playwright/test";

const port = Number(process.env.E2E_PORT ?? 3100);
const FIX = path.resolve(`e2e-runs/${port}/import-fixtures`);

test.beforeAll(() => {
  fs.rmSync(FIX, { recursive: true, force: true });
  execFileSync("npx", ["tsx", "server/features/__fixtures__/import/make-fixtures.mts", FIX], { stdio: "ignore" });
});

async function openImport(page: Page) {
  await page.locator(".lit-sidebar-bottom").getByRole("button", { name: "Settings", exact: true }).click();
  await page.locator(".lit-ws-nav").getByRole("tab", { name: "Import & export", exact: true }).click();
  const dialog = page.locator(".lit-import");
  await expect(dialog).toBeVisible();
  return dialog;
}

async function importFile(page: Page, file: string, opts: { private?: boolean } = {}) {
  const dialog = await openImport(page);
  const privacy = dialog.locator(".lit-import-private input");
  await expect(privacy).toBeChecked();
  if (!opts.private) {
    await privacy.uncheck();
    await expect(dialog.locator(".lit-import-private-hint")).toContainText("Everyone in this workspace");
  }
  await dialog.locator("input[type=file]").setInputFiles(path.join(FIX, file));
  await expect(dialog.locator(".lit-import-result-title")).toContainText(`Imported ${file}`, { timeout: 30_000 });
  return dialog;
}

const stat = (dialog: Locator, label: string) =>
  dialog.locator(".lit-import-stat", { has: dialog.page().locator(".lit-import-stat-label", { hasText: new RegExp(`^${label}$`) }) }).locator(".lit-import-stat-n");

/** Open the import result and return the pages under its root, looked up by title. */
async function openResult(page: Page, dialog: Locator) {
  await dialog.getByRole("button", { name: "Open" }).click();
  await expect(dialog).toBeHidden();
  const rootId = page.url().split("/p/")[1].split(/[/?#]/)[0];
  const tree = await apiTree(page);
  const inImport = new Set([rootId]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const n of tree) if (n.parentId && inImport.has(n.parentId) && !inImport.has(n.id)) inImport.add(n.id), (grew = true);
  }
  const mine = tree.filter((n) => inImport.has(n.id));
  const byTitle = (t: string) => {
    const hit = mine.find((n) => n.title === t);
    expect(hit, `imported page "${t}"`).toBeTruthy();
    return hit as (typeof mine)[number] & { icon?: string | null };
  };
  return { rootId, mine, byTitle };
}

type Prop = { id: string; name: string; type: string; numberFormat?: string; relationDatabaseId?: string; options?: { id: string; name: string; color: string }[] };
type Row = { id: string; title: string; icon: string | null; props: Record<string, any> };

async function database(page: Page, id: string) {
  const res = await page.request.get(`/api/databases/${id}`);
  expect(res.ok()).toBeTruthy();
  const data = (await res.json()) as { schema: { properties: Prop[] }; rows: Row[] };
  const prop = (name: string) => {
    const p = data.schema.properties.find((x) => x.name === name);
    expect(p, `property "${name}"`).toBeTruthy();
    return p!;
  };
  const row = (title: string) => {
    const r = data.rows.find((x) => x.title === title);
    expect(r, `row "${title}"`).toBeTruthy();
    return r!;
  };
  const value = (title: string, name: string) => row(title).props[prop(name).id];
  const types = () => Object.fromEntries(data.schema.properties.map((p) => [p.name, p.type]));
  return { ...data, prop, row, value, types };
}

async function pageInfo(page: Page, id: string) {
  const res = await page.request.get(`/api/pages/${id}`);
  expect(res.ok()).toBeTruthy();
  return ((await res.json()) as { page: { icon: string | null; cover: string | null } }).page;
}

/** Workspace users that the exports mention by name (or email). */
async function ensureUsers(browser: Browser) {
  for (const name of ["Ada Lovelace", "Grace Hopper"]) {
    const p = await signIn(browser, name);
    expect(pageErrors(p)).toEqual([]);
    await p.context().close();
  }
}

async function userIds(page: Page) {
  const users = (await (await page.request.get("/api/users")).json()) as { id: string; name: string }[];
  return { ada: users.find((u) => u.name === "Ada Lovelace")!.id, grace: users.find((u) => u.name === "Grace Hopper")!.id };
}

test.describe("import", () => {
  test("a Notion Markdown & CSV export keeps the hierarchy, files, links, relations and people", async ({ user: page, browser }) => {
    await ensureUsers(browser);
    const dialog = await importFile(page, "notion-export.zip");
    // Projects + Tasks; the linked view of Tasks on the Alpha page is not imported as a copy.
    await expect(stat(dialog, "databases?")).toHaveText("2");
    await expect(stat(dialog, "rows?")).toHaveText("6");
    // 4 images, a PDF and a 6 MB file streamed from the zip.
    await expect(stat(dialog, "files?")).toHaveText("6");
    const { rootId, mine, byTitle } = await openResult(page, dialog);

    // Three top-level items (two pages and a database) are wrapped in one "Imported pages" page.
    await expect(page.locator(".lit-title")).toHaveValue("Imported pages");
    // The wrapper organizes pages in the sidebar without adding links to its body.
    await expect((await editor(page)).locator('[data-content-type="page"]')).toHaveCount(0);
    const home = byTitle("Workspace Home");
    expect(home.parentId).toBe(rootId);
    expect(byTitle("Second Root").parentId).toBe(rootId);
    expect(byTitle("Tasks").parentId).toBe(rootId);
    expect(byTitle("Notes").parentId).toBe(home.id);
    expect(byTitle("Deep Dive").parentId).toBe(byTitle("Notes").id);
    expect(byTitle("Projects").parentId).toBe(home.id);
    // Same title, different Notion ids: both kept. Notion's index.html is not a page.
    expect(mine.filter((n) => n.title === "Meeting notes" && n.parentId === byTitle("Notes").id)).toHaveLength(2);
    expect(mine.some((n) => /index/i.test(n.title))).toBe(false);
    expect(mine.filter((n) => n.title === "Tasks")).toHaveLength(1);

    // Workspace Home: callout, images with encoded names, files, links to sub-pages.
    await page.goto(`/p/${home.id}`);
    const ed = await editor(page);
    await expect(ed.locator(".lit-callout")).toContainText("Tip: this is a callout");
    const images = ed.locator('[data-content-type="image"] img');
    await expect(images).toHaveCount(3);
    for (const img of await images.all()) await expect(img).toHaveAttribute("src", /^\/uploads\/[a-z0-9]+\.png$/);
    await expect(ed.locator('[data-content-type="file"]')).toHaveCount(2); // brief.pdf, dataset.bin
    const files = await page.request.get("/api/search?q=brief.pdf");
    expect(await files.json()).toContainEqual(expect.objectContaining({ id: home.id, snippet: "<mark>brief.pdf</mark>" }));
    await expect(ed.locator(".lit-mention, .lit-page-block").filter({ hasText: "Notes" }).first()).toBeVisible();
    await expect(ed.locator(".lit-mention", { hasText: "Tasks" })).toBeVisible();
    await expect(treeItem(page, "Workspace Home")).toBeVisible();

    // A link from Second Root reaches the nested Deep Dive page.
    await page.goto(`/p/${byTitle("Second Root").id}`);
    await (await editor(page)).locator(".lit-mention", { hasText: "Deep Dive" }).click();
    await expect(page).toHaveURL(new RegExp(byTitle("Deep Dive").id));

    // Property types from the _all.csv (CSV has no types: they are inferred).
    const proj = await database(page, byTitle("Projects").id);
    const tasks = await database(page, byTitle("Tasks").id);
    expect(proj.types()).toMatchObject({
      Name: "text",
      Status: "status", // a "Status" column becomes a Status property
      Priority: "select",
      Tags: "multi_select",
      Done: "checkbox",
      Budget: "number",
      Completion: "number",
      Due: "date",
      Dates: "date",
      Website: "url",
      Contact: "email",
      Owner: "person",
      Reviewer: "text", // "Linus Unknown" is not a user here
      Tasks: "relation",
      "Blocked By": "relation",
      Client: "text", // related page is outside the export
      "Created by": "text",
    });
    expect(proj.rows.map((r) => r.title)).toEqual(["Alpha", "Beta", "Gamma"]);
    // Markdown exports omit colors. Statuses use the default gray, blue and green.
    const statusOpts = Object.fromEntries(proj.prop("Status").options!.map((o) => [o.name, [o.color, o.group]]));
    expect(statusOpts).toEqual({
      "In progress": ["blue", "in_progress"],
      Done: ["green", "complete"],
      "Not started": ["default", "todo"],
    });
    // Notion's CSV holds raw numbers: a percent column has 0.25 (Literacy stores percents as fractions too).
    expect(proj.value("Alpha", "Completion")).toBe(0.25);
    expect(proj.value("Alpha", "Dates")).toEqual({ start: "2024-04-23", end: "2024-05-22" });

    // Relations point at the right rows, in the other database and in the same one.
    expect(proj.prop("Tasks").relationDatabaseId).toBe(byTitle("Tasks").id);
    expect(proj.value("Alpha", "Tasks")).toEqual([tasks.row("Write spec").id, tasks.row("Ship it").id]);
    expect(proj.value("Beta", "Tasks")).toEqual([tasks.row("Polish").id]);
    expect(proj.prop("Blocked By").relationDatabaseId).toBe(byTitle("Projects").id);
    expect(proj.value("Gamma", "Blocked By")).toEqual([proj.row("Alpha").id, proj.row("Beta").id]);
    expect(tasks.prop("Project").relationDatabaseId).toBe(byTitle("Projects").id);
    expect(tasks.value("Ship it", "Project")).toEqual([proj.row("Alpha").id]);
    expect(proj.value("Alpha", "Client")).toBe("Acme Corp");

    // People: matched by name, or by email ("grace.hopper@local").
    const { ada, grace } = await userIds(page);
    expect(proj.value("Alpha", "Owner")).toEqual([ada]);
    expect(proj.value("Beta", "Owner")).toEqual([ada, grace]);
    expect(proj.value("Gamma", "Owner")).toEqual([grace]);
    expect(tasks.prop("Assignee").type).toBe("person");
    expect(proj.value("Alpha", "Reviewer")).toBe("Linus Unknown");

    // The table shows related rows and people by name.
    await page.goto(`/p/${byTitle("Projects").id}`);
    for (const r of ["Alpha", "Beta", "Gamma"]) await expect(page.locator(".lit-page")).toContainText(r);
    await expect(page.locator(".lit-db-relation-title", { hasText: "Write spec" }).first()).toBeVisible();
    await expect(page.locator(".lit-db-person-name", { hasText: "Ada Lovelace" }).first()).toBeVisible();

    // The Alpha row page: its body, and a link to the Tasks database instead of a copy of the view.
    await page.goto(`/p/${proj.row("Alpha").id}`);
    const alpha = await editor(page);
    await expect(alpha).toContainText("Alpha body text");
    await expect(alpha.locator('[data-content-type="image"] img')).toHaveAttribute("src", /\/uploads\//);
    await alpha.locator(".lit-mention", { hasText: "Tasks" }).click();
    await expect(page).toHaveURL(new RegExp(byTitle("Tasks").id));
  });

  test("a Notion HTML export keeps icons, covers, colors, property types, relations and people", async ({ user: page, browser }) => {
    await ensureUsers(browser);
    const dialog = await importFile(page, "notion-html.zip");
    await expect(stat(dialog, "databases?")).toHaveText("2");
    await expect(stat(dialog, "rows?")).toHaveText("4");
    await expect(stat(dialog, "files?")).toHaveText("3");
    const { rootId, byTitle } = await openResult(page, dialog);

    const wiki = byTitle("Team Wiki");
    expect(wiki.parentId).toBe(rootId);
    expect(byTitle("Onboarding").parentId).toBe(wiki.id);
    expect(byTitle("Roadmap").parentId).toBe(wiki.id); // inline database
    expect(byTitle("People").parentId).toBe(rootId); // full-page database

    // Icons (emoji and uploaded image) and covers.
    expect(wiki.icon).toBe("📚");
    expect(byTitle("People").icon).toBe("👥");
    const wikiPage = await pageInfo(page, wiki.id);
    expect(wikiPage.cover).toMatch(/^\/uploads\/[a-z0-9]+\.png$/);
    expect((await pageInfo(page, byTitle("Onboarding").id)).icon).toMatch(/^\/uploads\/[a-z0-9]+\.png$/);
    // The import's top page is open; its sub-pages show in the tree once it is expanded.
    const root = page.locator(`.lit-sidebar .lit-tree-item[data-id="${rootId}"]`).first();
    if ((await root.locator(".lit-tree-toggle").getAttribute("title")) === "Expand") await root.locator(".lit-tree-toggle").click();
    await expect(treeItem(page, "Team Wiki")).toContainText("📚");

    // Blocks: callout with its emoji and color, toggles, colors, code, image, sub-page and database blocks.
    await page.goto(`/p/${wiki.id}`);
    await expect(page.locator(".lit-cover")).toBeVisible();
    const ed = await editor(page);
    const callout = ed.locator(".lit-callout");
    await expect(callout).toHaveClass(/lit-callout-blue/);
    await expect(callout.locator(".lit-callout-icon")).toHaveText("🚀");
    await expect(callout).toContainText("Callout from HTML");
    await expect(ed).toContainText("Toggle me");
    await expect(ed).toContainText("Toggle heading");
    await expect(ed.locator('[data-style-type="textColor"][data-value="red"]')).toHaveText("Red text");
    await expect(ed.locator('[data-style-type="backgroundColor"][data-value="yellow"]')).toHaveText("a highlight");
    await expect(ed.locator('[data-content-type="checkListItem"][data-checked="true"]')).toContainText("Checked task");
    await expect(ed.locator("pre")).toContainText('console.log("hi");');
    await expect(ed.locator('[data-content-type="image"] img')).toHaveAttribute("src", /^\/uploads\//);
    await expect(ed.locator(".lit-reference a", { hasText: "Onboarding" })).toBeVisible();
    await expect(ed.locator(".lit-reference a", { hasText: "Roadmap" })).toBeVisible();

    // Property types come from the HTML (svg "typesX" icons), along with the exported select colors.
    const people = await database(page, byTitle("People").id);
    const roadmap = await database(page, byTitle("Roadmap").id);
    expect(people.types()).toMatchObject({
      Name: "text",
      Stage: "status",
      Team: "select",
      Skills: "multi_select",
      Score: "number",
      Share: "number",
      Salary: "number",
      Rate: "number",
      Start: "date",
      Active: "checkbox",
      Site: "url",
      Email: "email",
      Phone: "phone",
      Manager: "person",
      Buddy: "text", // "Linus Unknown" is not a user here
      Roadmap: "relation",
      Created: "text",
      Notes: "text",
      Level: "number", // formula, typed from its values
    });
    expect(people.prop("Stage").options!.map((o) => [o.name, o.color, o.group])).toEqual([["In progress", "blue", "in_progress"], ["Done", "green", "complete"]]);
    expect(people.prop("Team").options!.find((o) => o.name === "Design")!.color).toBe("purple");
    expect(roadmap.prop("Quarter").options!.map((o) => o.color)).toEqual(["green", "orange"]);

    // Number formats: "25%" -> percent 0.25, "$1,200.00" -> dollar 1200, "£40.00" -> plain number.
    expect(people.prop("Share").numberFormat).toBe("percent");
    expect(people.value("Ada", "Share")).toBe(0.25);
    expect(people.prop("Salary").numberFormat).toBe("dollar");
    expect(people.value("Ada", "Salary")).toBe(1200);
    expect(people.prop("Rate").numberFormat).toBe("number");
    expect(people.value("Ada", "Rate")).toBe(40);
    expect(roadmap.prop("Progress").numberFormat).toBe("percent");
    expect(roadmap.value("Beta launch", "Progress")).toBe(0.125);
    expect(people.value("Ada", "Start")).toEqual({ start: "2024-03-01" });
    expect(people.value("Ada", "Active")).toBe(true);
    expect(people.value("Grace", "Active")).toBe(false);

    // Relations and people.
    const { ada, grace } = await userIds(page);
    expect(people.prop("Roadmap").relationDatabaseId).toBe(byTitle("Roadmap").id);
    expect(people.value("Ada", "Roadmap")).toEqual([roadmap.row("Launch").id]);
    expect(people.value("Grace", "Roadmap")).toEqual([roadmap.row("Launch").id, roadmap.row("Beta launch").id]);
    expect(people.value("Ada", "Manager")).toEqual([ada]);
    expect(people.value("Grace", "Manager")).toEqual([grace, ada]);
    expect(people.value("Ada", "Buddy")).toBe("Linus Unknown");

    // Row icons from the table, row bodies from the row pages.
    expect(people.row("Ada").icon).toBe("👩‍💻");
    expect(roadmap.row("Launch").icon).toBe("🚀");

    // The table shows formatted values.
    await page.goto(`/p/${byTitle("People").id}`);
    await expect(page.locator(".lit-db-number", { hasText: "25%" }).first()).toBeVisible();
    await expect(page.locator(".lit-db-number", { hasText: "$1,200.00" }).first()).toBeVisible();
    await expect(page.locator(".lit-db-relation-title", { hasText: "Launch" }).first()).toBeVisible();
    await expect(page.locator(".lit-db-person-name", { hasText: "Ada Lovelace" }).first()).toBeVisible();
    await page.goto(`/p/${people.row("Ada").id}`);
    await expect(await editor(page)).toContainText("Ada's page body.");
  });

  test("Markdown and CSV files import as a page and a database @smoke", async ({ user: page }) => {
    let dialog = await importFile(page, "single.md");
    await dialog.getByRole("button", { name: "Open" }).click();
    await expect(page.locator(".lit-title")).toHaveValue("Single Page");
    await expect(await editor(page)).toContainText("Just one page.");

    dialog = await importFile(page, "table.csv");
    await expect(stat(dialog, "rows?")).toHaveText("3");
    await dialog.getByRole("button", { name: "Open" }).click();
    await expect(page.locator(".lit-title")).toHaveValue("table");
    await expect(page.locator(".lit-page")).toContainText("Write docs");

    dialog = await importFile(page, "plain-markdown.zip");
    await dialog.getByRole("button", { name: "Import another" }).click();
    await expect(dialog.locator(".lit-import-drop")).toBeVisible();
    await page.locator(".lit-ws-settings .lit-ws-close").click();
    await expect(dialog).toBeHidden();
    await expect(page.locator(".lit-sidebar")).toContainText("My Notes");
  });

  test("multi-file imports report failures separately and preserve the private destination", async ({ browser }) => {
    const page = await signIn(browser, "Batch importer");
    const dialog = await openImport(page);
    const input = dialog.locator("input[type=file]");
    await expect(input).toHaveAttribute("multiple", "");
    await input.setInputFiles([
      { name: "a.md", mimeType: "text/markdown", buffer: Buffer.from("# My first imported note\n\nText") },
      { name: "bad.zip", mimeType: "application/zip", buffer: Buffer.from("invalid") },
      { name: "Things.csv", mimeType: "text/csv", buffer: Buffer.from("Name,Count\nPen,3") },
    ]);
    await expect(dialog.getByRole("status")).toHaveText("Imported 2 of 3 files");
    await expect(dialog.locator(".lit-import-files > li", { hasText: "bad.zip" }).locator(".lit-import-error")).toBeVisible();
    const tree = await apiTree(page);
    expect(tree.filter(p => p.title === "My first imported note" || p.title === "Things"))
      .toEqual(expect.arrayContaining([expect.objectContaining({ kind: "page", isPrivate: true }), expect.objectContaining({ kind: "database", isPrivate: true })]));
    await dialog.locator(".lit-import-files > li", { hasText: "Things.csv" }).getByText("Open").click();
    await expect(page.locator(".lit-title")).toHaveValue("Things");
    await page.context().close();
  });

  test("drop accepts multiple files and rejects mixed workspace imports before writing", async ({ user: page }) => {
    const dialog = await openImport(page);
    const uploads: string[] = [];
    page.on("request", r => { if (r.url().endsWith("/api/import")) uploads.push(r.url()); });
    const drop = async (names: string[]) => {
      const dataTransfer = await page.evaluateHandle(names => {
        const data = new DataTransfer();
        for (const name of names) data.items.add(new File(["# " + name], name));
        return data;
      }, names);
      await dialog.locator(".lit-import-drop").dispatchEvent("drop", { dataTransfer });
      await dataTransfer.dispose();
    };
    await drop(["first.md", "other.literacy"]);
    await expect(dialog.locator(".lit-import-error")).toBeVisible();
    expect(uploads).toHaveLength(0);
    await drop(["first.md", "second.md"]);
    await expect(dialog.getByRole("status")).toHaveText("Imported 2 of 2 files");
    expect(uploads).toHaveLength(2);
    await dialog.getByRole("button", { name: "Open second.md" }).click();
    await expect(page.locator(".lit-title")).toHaveValue("second.md");
  });
});
