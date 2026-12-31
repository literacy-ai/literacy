import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { expect, test, type APIRequestContext } from "@playwright/test";
import type { ImportResult } from "../../server/features/import";
import type { DatabaseSchema, Page, TreeNode } from "../../shared/types";

const JSZip: typeof import("jszip") = createRequire(import.meta.url)("jszip");
const id = (s: string) => createHash("md5").update(s).digest("hex");
const file = (name: string) => `${name} ${id(name)}.html`;
const link = (href: string, label: string) => `<a href="${href}">${label}</a>`;
const tag = (value: string, color: string) => `<span class="selected-value select-value-color-${color}">${value}</span>`;

function table(name: string, fields: [string, string][], rows: string[][]) {
  const headers = fields.map(([label, type]) =>
    `<th>${type ? `<svg class="types${type}"></svg>` : ""}${label}</th>`).join("");
  const body = rows.map(([title, ...cells]) => `<tr><td class="cell-title">${title}</td>${
    cells.map(value => `<td>${value}</td>`).join("")
  }</tr>`).join("");
  return `<article><header><h1 class="page-title">${name}</h1></header><div class="page-body">
    <table class="collection-content"><thead><tr><th>Name</th>${headers}</tr></thead><tbody>${body}</tbody></table>
  </div></article>`;
}

async function upload(request: APIRequestContext, files: Record<string, string>) {
  const login = await request.post("/auth/dev", { data: { name: "Example Archivist" } });
  expect(login.ok()).toBeTruthy();
  const zip = new JSZip();
  for (const [path, html] of Object.entries(files)) zip.file(path, html);
  const archive = { name: "Export.zip", mimeType: "application/zip", buffer: await zip.generateAsync({ type: "nodebuffer" }) };
  const res = await request.post("/api/import", { multipart: { file: archive, isPrivate: "true" } });
  expect(res.status(), await res.text()).toBe(200);
  return await res.json() as ImportResult;
}

async function readDb(request: APIRequestContext, id: string) {
  const res = await request.get(`/api/databases/${id}`);
  expect(res.status()).toBe(200);
  const { schema, rows }: { schema: DatabaseSchema; rows: Page[] } = await res.json();
  const props = Object.fromEntries(schema.properties.map(p => [p.name, p]));
  const column = (name: string) => rows.map(row => row.props[props[name].id]);
  return { props, column, rows };
}

test("Notion choices keep commas, colors and order, and calculated columns keep their exported results", async ({ request }) => {
  const labels = tag("Art, print", "blue") + tag("דפוס", "green");
  const result = await upload(request, {
    [file("Catalog")]: table("Catalog", [
      ["Format", "Select"], ["Topics", "MultipleSelect"], ["Share", "Formula"], ["Summary", "Rollup"], ["Quantity", "Rollup"],
    ], [
      ["East", tag("Yes", "pink"), labels, "12.5%", "Small, medium", "0"],
      ["West", tag("No", "orange"), tag("דפוס", "green"), "0%", "Small, medium", "1,250"],
      ["Central", "", "", "", "", ""],
    ]),
  });
  const { props, column } = await readDb(request, result.rootId);
  expect(props.Format.type).toBe("select");
  expect(props.Format.options!.map(o => [o.name, o.color])).toEqual([["Yes", "pink"], ["No", "orange"]]);
  expect(column("Format")).toEqual([...props.Format.options!.map(o => o.id), null]);
  expect(props.Topics.type).toBe("multi_select");
  const tags = props.Topics.options!;
  expect(tags.map(o => [o.name, o.color])).toEqual([["Art, print", "blue"], ["דפוס", "green"]]);
  expect(column("Topics")).toEqual([[tags[0].id, tags[1].id], [tags[1].id], []]);
  expect(props.Share).toMatchObject({ type: "number", numberFormat: "percent" });
  expect(column("Share")).toEqual([0.125, 0, null]);
  expect(props.Summary.type).toBe("text");
  expect(column("Summary")).toEqual(["Small, medium", "Small, medium", ""]);
  expect(column("Quantity")).toEqual([0, 1250, null]);
  expect(result.warnings.join(" ")).toMatch(/formula/i);
  expect(result.warnings.join(" ")).toMatch(/rollup/i);
});

test("structured cells keep their choices and checkboxes when a header has no type icon", async ({ request }) => {
  const first = tag("Brass, polished", "orange");
  const second = tag("Oak", "brown");
  const result = await upload(request, {
    [file("Components")]: table("Components", [["Materials", ""], ["Inspected", ""], ["Quality", ""]], [
      ["Frame", first + second, '<div class="checkbox checkbox-on"></div>', '<span class="status-value select-value-color-green">Done</span>'],
      ["Trim", first, '<div class="checkbox checkbox-off"></div>', ""],
    ]),
  });
  const { props, column } = await readDb(request, result.rootId);
  expect.soft(props.Inspected.type).toBe("checkbox");
  expect.soft(column("Inspected")).toEqual([true, false]);
  expect(props.Quality.type).toBe("status");
  expect(props.Quality.options).toEqual([expect.objectContaining({ name: "Done", group: "complete", color: "green" })]);
  expect(props.Materials.type).toBe("multi_select");
  const values = props.Materials.options!;
  expect(values.map(o => [o.name, o.color])).toEqual([["Brass, polished", "orange"], ["Oak", "brown"]]);
  expect(column("Materials")).toEqual([[values[0].id, values[1].id], [values[0].id]]);
});

test("Notion date ranges retain time, and links retain their destination even with custom labels", async ({ request }) => {
  const result = await upload(request, {
    [file("Conferences")]: table("Conferences", [
      ["When", "Date"], ["Website", "Url"], ["Contact", "Email"], ["Office", "PhoneNumber"],
    ], [
      ["Open", "<time>@June 4, 2026 12:15 AM → 12:30 PM</time>", link("https://example.org/register?q=a&amp;y=2", "Register"),
        link("mailto:events@example.org", "Email us"), link("tel:+12025550124", "Call us")],
      ["Closing", "<time>@June 4, 2026 11:45 PM</time> → <time>@June 5, 2026 1:00 AM</time>",
        "https://example.org/close", "office@example.org", "+1 (202) 555-0140"],
    ]),
  });
  const { props, column } = await readDb(request, result.rootId);
  expect([props.When.type, props.Website.type, props.Contact.type, props.Office.type]).toEqual(["date", "url", "email", "phone"]);
  expect(column("When")).toEqual([
    { start: "2026-06-04T00:15", end: "2026-06-04T12:30" },
    { start: "2026-06-04T23:45", end: "2026-06-05T01:00" },
  ]);
  expect.soft(column("Website")).toEqual(["https://example.org/register?q=a&y=2", "https://example.org/close"]);
  expect.soft(column("Contact")).toEqual(["events@example.org", "office@example.org"]);
  expect.soft(column("Office")).toEqual(["+12025550124", "+1 (202) 555-0140"]);
});

test("unsupported typed values survive as text, and literal filenames stay in notes", async ({ request }) => {
  const result = await upload(request, {
    [file("Inventory")]: table("Inventory", [["Cost", "Number"], ["Due", "Date"], ["Memo", "Text"]], [
      ["Copper", "1.234,56 €", "23 décembre 2026", "Keep the original (revision.html)"],
      ["Silver", "100", "2026-12-24", "00123"],
    ]),
  });
  const { column } = await readDb(request, result.rootId);
  expect.soft(column("Cost")).toEqual(["1.234,56 €", "100"]);
  expect.soft(column("Due")).toEqual(["23 décembre 2026", "2026-12-24"]);
  expect.soft(column("Memo")).toEqual(["Keep the original (revision.html)", "00123"]);
  for (const prop of ["Cost", "Due"]) expect.soft(result.warnings.join(" ")).toContain(prop);
});

test("Notion CSV relations recognize linked rows without consuming ordinary URLs and filename suffixes", async ({ request }) => {
  const ref = `https://app.notion.com/p/Sheet-${id("Sheet")}?v=details`;
  const result = await upload(request, {
    [`Supplies ${id("Supplies")}_all.csv`]: "Name,Code\nSheet,A\n",
    [`Supplies/${file("Sheet")}`]: "<article><header><h1 class='page-title'>Sheet</h1></header></article>",
    [`Prints ${id("Prints")}_all.csv`]:
      `Name,Material,Guide,Phone,Postal,Reference\nPoster (setup.md),Sheet (${ref}),${ref},+12025550134,00123,9007199254740993\n`,
  });
  const tree: TreeNode[] = await (await request.get("/api/tree")).json();
  const child = (name: string) => tree.find(n => n.parentId === result.rootId && n.title === name)!;
  const supplies = await readDb(request, child("Supplies").id);
  const prints = await readDb(request, child("Prints").id);
  expect(prints.rows.map(r => r.title)).toEqual(["Poster (setup.md)"]);
  expect(prints.props.Material).toMatchObject({ type: "relation", relationDatabaseId: child("Supplies").id });
  expect(prints.column("Material")).toEqual([[supplies.rows[0].id]]);
  expect(prints.props.Guide.type).toBe("url");
  expect(prints.column("Guide")).toEqual([ref]);
  expect(prints.props.Phone.type).toBe("phone");
  expect(prints.column("Phone")).toEqual(["+12025550134"]);
  expect(prints.column("Postal")).toEqual(["00123"]);
  expect(prints.column("Reference")).toEqual(["9007199254740993"]);
});

test("Notion relations use row identity and warn about unmatched rows, mixed target databases and unknown people", async ({ request }) => {
  const entry = (folder: string) => link(`${folder}/Entry%20${id(folder + " row")}.html`, "Entry");
  const missing = link(`https://www.notion.so/${id("missing")}`, "External record");
  const person = (name: string) => `<span class="user"><span class="user-icon">A</span>${name}</span>`;
  const result = await upload(request, {
    [file("Orders")]: table("Orders", [
      ["Materials", "Relation"], ["Mixed", "Relation"], ["Missing", "Relation"], ["Reviewer", "Person"],
    ], [[
      "First", [entry("Stock"), missing, entry("Stock")].join(", "), [entry("Stock"), entry("Tools")].join(", "),
      missing, person("Example Archivist") + person("Unknown Curator"),
    ]]),
    [file("Stock")]: table("Stock", [], [[entry("Stock")]]),
    [file("Tools")]: table("Tools", [], [[entry("Tools")]]),
  });
  expect(result).toMatchObject({ databases: 3, rows: 3 });
  const tree: TreeNode[] = await (await request.get("/api/tree")).json();
  const child = (name: string) => tree.find(n => n.parentId === result.rootId && n.title === name)!;
  const { props, column } = await readDb(request, child("Orders").id);
  const stock = await readDb(request, child("Stock").id);
  expect(props.Materials).toMatchObject({ type: "relation", relationDatabaseId: child("Stock").id });
  expect(column("Materials")).toEqual([[stock.rows[0].id]]);
  expect(column("Mixed")).toEqual(["Entry, Entry"]);
  expect(column("Missing")).toEqual(["External record"]);
  expect(column("Reviewer")).toEqual(["Example Archivist, Unknown Curator"]);
  for (const label of ["Materials", "Mixed", "Missing", "Unknown Curator"]) {
    expect(result.warnings.join(" ")).toContain(label);
  }
});

test("Notion file properties attach each local file to its row once and preserve remote references", async ({ request }) => {
  const result = await upload(request, {
    [file("Records")]: table("Records", [["Evidence", "File"], ["Due", "Date"]], [
      ["Draft", link("Records/map%201.pdf", "Map") + '<img src="Records/preview.svg" alt="Preview"/>',
        "May 4, 2026 5:30 PM (UTC+2)"],
      ["Final", link("Records/map%201.pdf", "Map"), ""],
      ["External", link("https://example.org/diagram.pdf", "Reference"), ""],
    ]),
    "Records/map 1.pdf": "%PDF-1.4\nsynthetic",
    "Records/preview.svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"></svg>',
  });
  expect(result).toMatchObject({ databases: 1, rows: 3, attachments: 2 });
  expect(result.warnings.join(" ")).toContain("attached to their row pages");
  expect(result.warnings.join(" ")).toContain("time zone");
  const { column, rows } = await readDb(request, result.rootId);
  expect(column("Evidence")).toEqual(["Map, Preview", "Map", "Reference (https://example.org/diagram.pdf)"]);
  expect(column("Due")[0]).toMatchObject({ start: "2026-05-04T17:30" });
  const contents = await Promise.all(rows.map(async row => {
    const r = await request.get(`/api/agent/pages/${row.id}/content?format=blocks`);
    expect(r.ok()).toBe(true);
    return (await r.json()).blocks.filter((b: { type: string }) => ["image", "file"].includes(b.type));
  }));
  expect(contents[0]).toMatchObject([{ type: "file", props: { name: "map 1.pdf" } }, { type: "image", props: { name: "preview.svg" } }]);
  expect(contents[1]).toHaveLength(1);
  expect(contents[1][0].props.url).toBe(contents[0][0].props.url);
  expect(await (await request.get(contents[0][0].props.url)).text()).toBe("%PDF-1.4\nsynthetic");
  expect(contents[2]).toHaveLength(0);
});
