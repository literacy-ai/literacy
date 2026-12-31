import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import type { Page } from "@playwright/test";
import type { DatabaseSchema, Page as Row, TreeNode } from "../../shared/types";
import type { ImportResult } from "../../server/features/import";
import { apiTree, editor, expect, test, uniq } from "./fixtures";

// Keep JSZip's CommonJS cycle out of Playwright's ESM loader.
const JSZip: typeof import("jszip") = createRequire(import.meta.url)("jszip");
const id = (key: string) => createHash("md5").update(key).digest("hex");
const stem = (title: string) => `${title} ${id(title)}`;
const link = (path: string, title: string) => `<a href="${encodeURI(path)}">${title}</a>`;
const child = (parent: string, title: string) =>
  `<figure class="link-to-page">${link(`${parent}/${stem(title)}.html`, title)}</figure>`;
const status = (name: string, color: string) =>
  `<span class="status-value select-value-color-${color}"><span class="status-dot"></span>${name}</span>`;

// Notion puts these rules in every HTML file, even pages that contain no tables.
function html(title: string, body: string, header = "", icon = "") {
  return `<html><head><title>${title}</title><style>table.collection-content { width: 100% }</style></head>
    <body><article class="page" id="${id(title)}" ${icon ? `data-notion-page-icon="${icon}"` : ""}>
    <header><h1 class="page-title">${title}</h1>${header}</header><div class="page-body">${body}</div></article></body></html>`;
}

async function importZip(page: Page, files: Record<string, string>) {
  const before = new Set((await apiTree(page)).map(n => n.id));
  const zip = new JSZip();
  for (const [path, content] of Object.entries(files)) zip.file(path, content);
  const file = { name: "Export.zip", mimeType: "application/zip", buffer: await zip.generateAsync({ type: "nodebuffer" }) };
  const res = await page.request.post("/api/import", { multipart: { file, isPrivate: "true" } });
  expect(res.status(), await res.text()).toBe(200);
  const result: ImportResult = await res.json();
  const tree = (await apiTree(page) as TreeNode[]).filter(n => !before.has(n.id));
  expect(tree.filter(n => !n.parentId)).toEqual([expect.objectContaining({ id: result.rootId, isPrivate: true })]);
  const get = (title: string) => {
    const hits = tree.filter(n => n.title === title);
    expect(hits, title).toHaveLength(1);
    return hits[0];
  };
  return { result, tree, get };
}

async function database(page: Page, node: TreeNode) {
  expect(node.kind).toBe("database");
  const res = await page.request.get(`/api/databases/${node.id}`);
  expect(res.ok()).toBeTruthy();
  const { schema, rows }: { schema: DatabaseSchema; rows: Row[] } = await res.json();
  const prop = (name: string) => {
    const found = schema.properties.find(p => p.name === name);
    expect(found, name).toBeDefined();
    return found!;
  };
  return { rows, prop, views: schema.views };
}

test("Notion workspace HTML uses the linked CSV and matches row pages in folders without IDs", async ({ user: page, request }) => {
  const base = `Export-${id("archive")}/Workshop/${id("space")}`;
  const book = `${base}/Handbook`;
  const records = `${book}/${stem("Records")}`;
  const csv = `${stem("Records")}_all.csv`;
  const linked = `<div class="collection-content"><h4 class="collection-title">Records</h4>
    ${link(`Handbook/${stem("Records")}.html`, "Records")}<br/></div>`;
  const rowHeader = (name: string, color: string) =>
    `<table class="properties"><tr class="property-row property-row-status"><th>Status</th><td>${status(name, color)}</td></tr></table>`;
  const { result, tree, get } = await importZip(page, {
    [`${base}/${stem("Handbook")}.html`]: html("Handbook", linked + child("Handbook", "Records") + child("Handbook", "Reference"), "", "📒"),
    [`${book}/${stem("Reference")}.html`]: html("Reference", "<p>Guide</p>",
      '<div class="page-header-icon"><span class="icon" data-emoji="🔎"></span></div>'),
    [`${records}.html`]: html("Records", `${link(csv, `<code>${csv}</code>`)}<br/>
      <div><b>Metadata: Filters &amp; Sorts</b><table><tbody>
      <tr><td>Status</td><td>Filter</td><td></td></tr>
      <tr><td>Name</td><td>Sort</td><td>Ascending</td></tr></tbody></table></div>`),
    [`${records}_all.csv`]: "\uFEFFName,Assignee,Status\r\nLabel prints,,Ready\r\nScan photos,,Done\r\n",
    // ZIP order differs from CSV order. Match metadata and body to the right row.
    [`${book}/Records/${stem("Scan photos")}.html`]: html("Scan photos", "<p>Scan the negatives</p>", rowHeader("Done", "green")),
    [`${book}/Records/${stem("Label prints")}.html`]: html("Label prints", '<p dir="rtl">תמונות ישנות</p>', rowHeader("Ready", "yellow")),
  });

  expect(result).toMatchObject({ databases: 1, rows: 2 });
  expect(result.warnings.join(" ")).toMatch(/view|relation|option/i);
  expect(result.warnings.join(" ")).toContain("filters");
  expect(tree.map(n => n.title).sort()).toEqual(["Handbook", "Records", "Reference", "Workshop"]);
  expect(get("Workshop").id).toBe(result.rootId);
  const handbook = get("Handbook");
  expect(handbook).toMatchObject({ parentId: result.rootId, icon: "📒" });
  expect(get("Reference")).toMatchObject({ parentId: handbook.id, icon: "🔎" });
  const recordsPage = get("Records");
  expect(recordsPage.parentId).toBe(handbook.id);
  const db = await database(page, recordsPage);
  expect(db.rows.map(r => r.title)).toEqual(["Label prints", "Scan photos"]);
  expect(db.prop("Assignee").type).toBe("person");
  const state = db.prop("Status");
  expect(state.type).toBe("status");
  expect(db.rows.map(r => {
    const option = state.options!.find(o => o.id === r.props[state.id]);
    return [option?.name, option?.color];
  })).toEqual([["Ready", "yellow"], ["Done", "green"]]);
  expect(db.views[0].type).toBe("table");
  expect(db.views[0].sorts).toEqual([{ propId: db.prop("Name").id, dir: "asc" }]);
  expect(db.views).toContainEqual(expect.objectContaining({ type: "board", groupBy: state.id }));
  const body = await page.request.get(`/api/agent/pages/${recordsPage.id}/content?format=blocks`);
  expect(body.ok()).toBeTruthy();
  expect(JSON.stringify((await body.json()).blocks)).not.toContain(recordsPage.id);
  // A second member must not see the database or its rows under the private root.
  expect((await request.post("/auth/dev", { data: { name: uniq("Reader") } })).ok()).toBeTruthy();
  expect((await request.get(`/api/databases/${recordsPage.id}`)).status()).toBe(404);
  expect((await request.get(`/api/pages/${db.rows[0].id}`)).status()).toBe(404);
  await page.goto(`/p/${handbook.id}`);
  const recordsLink = (await editor(page)).locator(".lit-page-block, .lit-mention").filter({ hasText: "Records" });
  await expect(recordsLink).toHaveCount(1);
  await recordsLink.click();
  await expect(page).toHaveURL(new RegExp(recordsPage.id));
  await expect(page.locator(".lit-db-table-outer")).toBeVisible();
  await page.goto(`/p/${db.rows[0].id}`);
  await expect(await editor(page)).toContainText("תמונות ישנות");
});

// Page exports have tables as well as CSVs. Only the HTML has links and typed cells.
function table(columns: [string, string][], rows: string[][]) {
  const header = columns.map(([name, icon]) =>
    `<th><span class="icon property-icon"><img src="https://app.notion.com/icons/${icon}_gray.svg"/></span>${name}</th>`).join("");
  const body = rows.map(([title, ...cells]) =>
    `<tr><td class="cell-title">${title}</td>${cells.map(c => `<td>${c}</td>`).join("")}</tr>`).join("");
  return `<div class="collection-content-wrapper"><table class="collection-content">
    <thead><tr>${header}</tr></thead><tbody>${body}</tbody></table></div>`;
}

test("Notion page HTML keeps relations and links a filtered collection to its source database", async ({ user: page }) => {
  const base = "Private & Shared";
  const studio = `${base}/Studio`;
  const cut = `Jobs/${stem("Cut shapes")}.html`;
  const glue = `Jobs/${stem("Glue")}.html`;
  const batch = `Batches/${stem("Blue")}.html`;
  // This view precedes the source tables. It omits one job and the Status column.
  const linked = `<div class="collection-content" id="${id("linked")}"><h4 class="collection-title">Jobs</h4>
    ${table([["Job", "font"], ["Batch", "arrow-northeast"]], [
      [link(`Studio/${cut}`, "Cut shapes"), link(`Studio/${batch}`, "Blue")],
    ])}</div>`;
  const jobs = table([["Job", "font"], ["Status", "burst"], ["Batch", "arrow-northeast"], ["Assignee", "friends"]], [
    [link(cut, "Cut shapes"), status("Waiting", "purple"), link(batch, "Blue"), ""],
    [link(glue, "Glue"), status("Done", "green"), "", ""],
  ]);
  const batches = table([["Batch", "font"], ["Jobs", "arrow-northeast"]], [[link(batch, "Blue"), link(cut, "Cut shapes")]]);
  const { result, tree, get } = await importZip(page, {
    [`${base}/${stem("Studio")}.html`]: html("Studio", child("Studio", "Jobs") + linked + child("Studio", "Batches")),
    [`${studio}/${stem("Jobs")}.csv`]: "Job,Status,Assignee\nCut shapes,Waiting,\nGlue,Done,\n",
    [`${studio}/${stem("Jobs")}.html`]: html("Jobs", jobs),
    [`${studio}/${stem("Batches")}.html`]: html("Batches", batches),
    // The CSV includes a property and a record omitted by the visible table.
    [`${studio}/${stem("Batches")}.csv`]: "Material,Batch\nPaper,Blue\nCanvas,Red\n",
    [`${studio}/${cut}`]: html("Cut shapes", "<p>Start with the circles</p>"),
    [`${studio}/${glue}`]: html("Glue", "<p>Use a brush</p>"),
    [`${studio}/${batch}`]: html("Blue", "<p>For the exhibition</p>"),
  });

  expect(result).toMatchObject({ pages: 1, databases: 2, rows: 4 });
  expect(tree.map(n => n.title).sort()).toEqual(["Batches", "Jobs", "Studio"]);
  expect(get("Studio").id).toBe(result.rootId);
  const jobPage = get("Jobs"), batchPage = get("Batches");
  expect(jobPage.parentId).toBe(result.rootId);
  expect(batchPage.parentId).toBe(result.rootId);
  const jobDb = await database(page, jobPage);
  const batchDb = await database(page, batchPage);
  expect(jobDb.rows.map(r => r.title)).toEqual(["Cut shapes", "Glue"]);
  expect(batchDb.rows.map(r => [r.title, r.props[batchDb.prop("Material").id]])).toEqual([["Blue", "Paper"], ["Red", "Canvas"]]);
  expect(jobDb.prop("Batch")).toMatchObject({ type: "relation", relationDatabaseId: batchPage.id });
  expect(jobDb.rows[0].props[jobDb.prop("Batch").id]).toEqual([batchDb.rows[0].id]);
  expect(jobDb.rows[1].props[jobDb.prop("Batch").id] ?? []).toEqual([]);
  expect(batchDb.prop("Jobs")).toMatchObject({ type: "relation", relationDatabaseId: jobPage.id });
  expect(batchDb.rows[0].props[batchDb.prop("Jobs").id]).toEqual([jobDb.rows[0].id]);
  expect(jobDb.prop("Assignee").type).toBe("person");
  expect(batchDb.views.map(v => v.type)).toEqual(["table"]);
  expect(jobDb.views.map(v => v.type)).toEqual(["table", "board"]);
  expect(jobDb.views[1].groupBy).toBe(jobDb.prop("Status").id);
  await page.goto(`/p/${result.rootId}`);
  await expect((await editor(page)).locator(".lit-page-block, .lit-mention").filter({ hasText: "Jobs" })).toHaveCount(1);
  await page.goto(`/p/${jobPage.id}`);
  await page.locator(".lit-db-tab:not(.lit-db-tab-add)").nth(1).click();
  await expect(page.locator(".lit-db-col", { hasText: "Waiting" }).locator(".lit-db-card")).toHaveText([/Cut shapes/]);
  await expect(page.locator(".lit-db-col", { hasText: "Done" }).locator(".lit-db-card")).toHaveText([/Glue/]);
  await page.goto(`/p/${jobDb.rows[0].id}`);
  await expect(await editor(page)).toContainText("Start with the circles");
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.reload();
  await expect(await editor(page)).toContainText("Start with the circles");
});

test("CSV rows with matching titles keep the right page body and typed properties", async ({ user: page }) => {
  const row = (key: string, state: string) => html("Same title", `<p>${key} details</p>`,
    `<table class="properties"><tr class="property-row property-row-status"><th>Status</th><td>${status(state, "purple")}</td></tr>
    <tr class="property-row property-row-number"><th>Cost</th><td>₪25</td></tr></table>`);
  const file = stem("Work") + "_all.csv";
  const { result, get } = await importZip(page, {
    [file]: "Name,Status\nSame title,Planned\nSame title,Done\n",
    [stem("Work") + ".html"]: html("Work", link(file, file)),
    [`Work/${stem("Completed")}.html`]: row("Completed", "Done"),
    [`Work/${stem("Upcoming")}.html`]: row("Upcoming", "Planned"),
  });
  expect(result).toMatchObject({ databases: 1, rows: 2, pages: 0 });
  const db = await database(page, get("Work"));
  expect(db.prop("Cost")).toMatchObject({ type: "number", numberFormat: "shekel" });
  for (const [i, label] of ["Upcoming", "Completed"].entries()) {
    const content = await page.request.get(`/api/agent/pages/${db.rows[i].id}/content?format=blocks`);
    expect(JSON.stringify((await content.json()).blocks)).toContain(label + " details");
    expect(db.rows[i].props[db.prop("Cost").id]).toBe(25);
  }
});

test("a moved title column and a CSV-only property stay aligned", async ({ user: page }) => {
  const { get, result } = await importZip(page, {
    [stem("Cards") + ".html"]: html("Cards", `<table class="collection-content"><thead><tr>
      <th>Status</th><th>Subject</th></tr></thead><tbody><tr>
      <td>${status("Ready", "blue")}</td><td class="cell-title">Translation</td></tr></tbody></table>`),
    [stem("Cards") + ".csv"]: "Status,Subject,Language\nReady,Translation,Hebrew\n",
    [`Cards/${stem("Translation")}.html`]: html("Translation", "<p>Body without a title link</p>"),
  });
  expect(result).toMatchObject({ rows: 1, databases: 1 });
  const db = await database(page, get("Cards"));
  expect(db.rows[0].title).toBe("Translation");
  expect(db.rows[0].props[db.prop("Language").id]).toBe("Hebrew");
  expect(db.views.map(v => v.type)).toEqual(["table"]);
  const row = await page.request.get(`/api/agent/pages/${db.rows[0].id}/content?format=blocks`);
  expect(JSON.stringify(await row.json())).toContain("Body without a title link");
});

test("different sources with matching filenames and titles keep their own data", async ({ user: page }) => {
  const { tree, result } = await importZip(page, {
    "Ledger.csv": "Name,Status\nBalance,Done\n",
    "Ledger.md": "# Ledger notes\n\nKeep me",
    "Ledger/Source.md": "# Source",
    [`A/${stem("Register")}.csv`]: "Name,Status\nRecord,Ready\n",
    [`B/Register ${id("other")}_all.csv`]: "Name,Status\nRecord,Done\n",
  });
  expect(result).toMatchObject({ databases: 3, rows: 3 });
  expect(tree.filter(p => p.title === "Register")).toHaveLength(2);
  const note = tree.find(p => p.title === "Ledger notes")!;
  expect(tree.find(p => p.title === "Source")?.parentId).toBe(note.id);
});

test("Notion inline sources share their CSV, even with no visible rows or exported row pages", async ({ user: page }) => {
  const fields: [string, string][] = [["Name", "font"], ["Area", "arrow-circle-down"], ["Count", "hashtag"],
    ["Complete", "checkmark-square"], ["When", "calendar"], ["Labels", "list"], ["Stage", "burst"]];
  const source = (name: string, rows: string[][]) =>
    `<div class="collection-content" id="${id(name)}"><h4 class="collection-title">${name}</h4>${table(fields, rows)}</div>`;
  const sample = source("Schedule", [["Gather", '<span class="selected-value select-value-color-purple">Office</span>',
    "0", '<input type="checkbox" class="checkbox checkbox-off"/>', "December 18, 2026", "A", status("Waiting", "gray")]]);
  const { result, tree, get } = await importZip(page, {
    [`${stem("Planner")}.html`]: html("Planner", sample + source("Empty", [])),
    [`Planner/${stem("Schedule")}.csv`]: "Name,Area,Count,Complete,When,Labels,Stage\nGather,Office,0,No,\"December 18, 2026\",A,Waiting\n",
    [`Planner/${stem("Empty")}_all.csv`]: "Name,Area,Count,Complete,When,Labels,Stage\n",
  });
  expect(result).toMatchObject({ pages: 1, databases: 2, rows: 1 });
  expect(tree).toHaveLength(3);
  for (const name of ["Empty", "Schedule"]) {
    const db = await database(page, get(name));
    expect(db.views.map(v => v.type)).toEqual(["table"]);
    expect(fields.map(([key]) => db.prop(key).type)).toEqual(["text", "select", "number", "checkbox", "date", "multi_select", "status"]);
    if (name === "Schedule") {
      expect(db.rows[0].props[db.prop("Count").id]).toEqual(0);
      expect(db.rows[0].props[db.prop("Complete").id]).toBe(false);
      expect(db.prop("Area").options).toMatchObject([{ name: "Office", color: "purple" }]);
    }
  }
});

test("Notion Markdown preserves both equation types without converting prices or code", async ({ user: page }) => {
  const body = [
    "# Arithmetic", "Try $x^2$ and $2x$.", "Prices $10 and $20.", "Inline `$a$`", "```txt\n$b$\n```",
    "$$\n\\frac{a}{b} = 1\n$$", "<aside>💡 A value $z$</aside>",
  ].join("\n\n");
  const { result } = await importZip(page, { [`${stem("Arithmetic")}.md`]: body });
  const response = await page.request.get(`/api/agent/pages/${result.rootId}/content?format=blocks`);
  const { blocks } = await response.json();
  const saved = JSON.stringify(blocks);
  expect(blocks).toContainEqual(expect.objectContaining({ type: "equation", props: { expression: "\\frac{a}{b} = 1" } }));
  expect(saved.match(/"type":"inlineEquation"/g)).toHaveLength(3);
  for (const expression of ["x^2", "2x", "z"]) expect(saved).toContain(`"expression":"${expression}"`);
  for (const literal of ["Prices $10 and $20.", "$a$", "$b$"]) expect(saved).toContain(literal);
});
