// Builds test uploads for the importer that mirror real Notion exports.
// Usage: npx tsx server/features/__fixtures__/import/make-fixtures.mts <outDir>
//
// The layouts follow real exports (Notion's own zips used by obsidian-importer's and AppFlowy's
// test suites, and HTML exports published on GitHub):
//  - outer zip "Export-<uuid>.zip" holding "Export-<uuid>-Part-N.zip" parts; inside each part a
//    top folder "Export-<uuid>/" with an index.html (workspace tree) next to the pages
//  - pages "Title <32 hex>.md" with a sibling folder "Title <32 hex>/" for sub-pages and files
//  - databases "Title <hex>.csv" (the view's columns) + "Title <hex>_all.csv" (every property),
//    UTF-8 with BOM and CRLF; rows "Title <hex>/Row <hex>.md" with "Key: Value" lines
//  - CSV cells: numbers raw (a percent column holds 0.25), people as names, relations as
//    "Title (path%20<hex>.md)" or "Title (https://www.notion.so/…?pvs=21)" when outside the export
//  - linked database views exported as a separate CSV without rows' pages
//  - attachment links percent-encoded, file names with spaces and non-ASCII characters
//  - HTML export: <header> with cover / icon / properties table, collection tables whose header
//    icons carry the property type (svg class "typesSelect" …), select colors, formatted numbers
//
// Writes: notion-export.zip, notion-html.zip, notion-single.zip, plain-markdown.zip, single.md, table.csv
import JSZip from "jszip";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const out = process.argv[2] ?? ".";
fs.mkdirSync(out, { recursive: true });

/** Deterministic Notion-style ids: 32 hex chars, and the dashed UUID form. */
const H = (k: string) => createHash("md5").update(k).digest("hex");
const UUID = (k: string) => H(k).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
/** Markdown links: every path segment percent-encoded. */
const enc = (p: string) => p.split("/").map(encodeURIComponent).join("/");
/** CSV relation / file cells: Notion encodes only spaces there. */
const sp = (p: string) => p.replace(/ /g, "%20");
const csv = (rows: string[][]) =>
  "﻿" + rows.map((r) => r.map((c) => (/[",\r\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(",")).join("\r\n") + "\r\n";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const PDF = Buffer.from("%PDF-1.4\n%fake test pdf\n");
// A larger attachment, stored uncompressed, so the importer streams it from disk.
const BIG = randomBytes(6 * 1024 * 1024);

// ------------------------------------------------------------------ Markdown & CSV export

const EXPORT = `Export-${UUID("export-md")}`;
const HOME = `Workspace Home ${H("home")}`;
const PROJ = `Projects ${H("projects")}`;
const TASKS = `Tasks ${H("tasks")}`;
const TASKS_VIEW = `Tasks ${H("tasks-view")}`;
const NOTES = `Notes ${H("notes")}`;
const DEEP = `Deep Dive ${H("deep")}`;
const MEET_A = `Meeting notes ${H("meet-a")}`;
const MEET_B = `Meeting notes ${H("meet-b")}`;
const ALPHA = `Alpha ${H("alpha")}`;
const BETA = `Beta ${H("beta")}`;
const GAMMA = `Gamma ${H("gamma")}`;
const SPEC = `Write spec ${H("spec")}`;
const SHIP = `Ship it ${H("ship")}`;
const POLISH = `Polish ${H("polish")}`;
const SECOND = `Second Root ${H("second")}`;
const SHOT = "Screenshot 2026-12-01 at 10.15.32.png";
const CAFE = "café ☕.png";

const PROJ_HEADERS = [
  "Name", "Status", "Priority", "Tags", "Done", "Budget", "Completion", "Due", "Dates", "Website", "Contact", "Phone",
  "Owner", "Reviewer", "Tasks", "Blocked By", "Client", "Files & media", "Created time", "Created by", "ID",
];
const PROJ_ROWS = [
  [
    "Alpha", "In progress", "High", "Design, Research", "Yes", "1200", "0.25", "December 14, 2026", "April 23, 2024 → May 22, 2024",
    "https://alpha.example.com", "alpha@example.com", "+1 555 0100", "Ada Lovelace", "Linus Unknown",
    `Write spec (${sp(`${TASKS}/${SPEC}.md`)}), Ship it (${sp(`${TASKS}/${SHIP}.md`)})`, "",
    `Acme Corp (https://www.notion.so/Acme-Corp-${H("acme")}?pvs=21)`, sp(`${HOME}/brief.pdf`),
    "December 1, 2026 9:00 AM", "Ada Lovelace", "PRJ-1",
  ],
  [
    "Beta", "Done", "Low", "Research", "No", "300.5", "1", "December 20, 2026 3:00 PM", "", "https://beta.example.com",
    "beta@example.com", "+1 555 0101", "Ada Lovelace, Grace Hopper", "Ada Lovelace", `Polish (${sp(`${TASKS}/${POLISH}.md`)})`,
    `Alpha (${sp(`${HOME}/${PROJ}/${ALPHA}.md`)})`, "", "", "December 2, 2026 9:00 AM", "Grace Hopper", "PRJ-2",
  ],
  [
    "Gamma", "Not started", "High", "Design", "No", "45.5", "0", "2026-12-01", "", "https://gamma.example.com", "gamma@example.com",
    "", "grace.hopper@local", "", "", `Alpha (${sp(`${HOME}/${PROJ}/${ALPHA}.md`)}), Beta (${sp(`${HOME}/${PROJ}/${BETA}.md`)})`,
    `Globex (https://www.notion.so/Globex-${H("globex")}?pvs=21)`, "", "December 3, 2026 9:00 AM", "Ada Lovelace", "PRJ-3",
  ],
];
// The view CSV has only the view's columns (and its filter: no "Done" projects).
const VIEW_COLS = ["Name", "Status", "Owner", "Due"];
const projView = [VIEW_COLS, ...PROJ_ROWS.filter((r) => r[1] !== "Done").map((r) => VIEW_COLS.map((c) => r[PROJ_HEADERS.indexOf(c)]))];

const TASK_HEADERS = ["Name", "Status", "Project", "Assignee", "Estimate", "Due"];
const TASK_ROWS = [
  ["Write spec", "Done", `Alpha (${sp(`${HOME}/${PROJ}/${ALPHA}.md`)})`, "Ada Lovelace", "3", "December 10, 2026"],
  ["Ship it", "In progress", `Alpha (${sp(`${HOME}/${PROJ}/${ALPHA}.md`)})`, "Grace Hopper", "5", "December 18, 2026"],
  ["Polish", "Not started", `Beta (${sp(`${HOME}/${PROJ}/${BETA}.md`)})`, "", "1.5", ""],
];

const mdFiles: Record<string, string | Buffer> = {
  "index.html": `<!DOCTYPE html><html><head>
						<title>${EXPORT}</title>
					</head>
				<body>
					<ul id="id::${UUID("ws")}"><li><h3>Workspace details:</h3><p>Workspace identifier: ${UUID("ws")}</p><p>Workspace name: Test Workspace</p></li><li><ul id="id::${UUID("home")}"><a href="${HOME}.md">${HOME}.md</a></ul></li></ul>
				</body></html>`,
  [`${HOME}.md`]: `# Workspace Home

Welcome. See the [Projects](${enc(`${HOME}/${PROJ}.csv`)}) database and [Notes](${enc(`${HOME}/${NOTES}.md`)}) inline.

<aside>
💡 Tip: this is a callout with **bold** text.

</aside>

[Notes](${enc(`${HOME}/${NOTES}.md`)})

![Untitled](${enc(`${HOME}/Untitled.png`)})

![${SHOT}](${enc(`${HOME}/${SHOT}`)})

![${CAFE}](${enc(`${HOME}/${CAFE}`)})

[Projects](${enc(`${HOME}/${PROJ}.csv`)})

[brief.pdf](${enc(`${HOME}/brief.pdf`)})

[dataset.bin](${enc(`${HOME}/dataset.bin`)})

| Page | Link |
| --- | --- |
| Alpha | [Alpha](${enc(`${HOME}/${PROJ}/${ALPHA}.md`)}) |

- [x]  Shipped the importer
- [ ]  Write docs

Tasks live in [Tasks](${enc(`${TASKS}.csv`)}). External [site](https://example.com).
`,
  [`${HOME}/Untitled.png`]: PNG,
  [`${HOME}/${SHOT}`]: PNG,
  [`${HOME}/${CAFE}`]: PNG,
  [`${HOME}/brief.pdf`]: PDF,
  [`${HOME}/dataset.bin`]: BIG,
  [`${HOME}/${NOTES}.md`]: `# Notes

Back to [Workspace Home](${enc(`../${HOME}.md`)}), see row [Alpha](${enc(`${PROJ}/${ALPHA}.md`)}).

A notion.so link to [Deep Dive](https://www.notion.so/Deep-Dive-${H("deep")}?pvs=21).

[Meeting notes](${enc(`${NOTES}/${MEET_A}.md`)})

[Meeting notes](${enc(`${NOTES}/${MEET_B}.md`)})

- [ ]  a todo
- a bullet
`,
  [`${HOME}/${NOTES}/${DEEP}.md`]: `# Deep Dive

Nested page body. Broken link [missing](Missing%20${H("missing")}.md).
`,
  [`${HOME}/${NOTES}/${MEET_A}.md`]: "# Meeting notes\n\nMonday sync.\n",
  [`${HOME}/${NOTES}/${MEET_B}.md`]: "# Meeting notes\n\nFriday retro.\n",
  [`${HOME}/${PROJ}.csv`]: csv(projView),
  [`${HOME}/${PROJ}_all.csv`]: csv([PROJ_HEADERS, ...PROJ_ROWS]),
  [`${HOME}/${PROJ}/${ALPHA}.md`]: `# Alpha

Status: In progress
Owner: Ada Lovelace
Tasks: Write spec (${sp(`../../${TASKS}/${SPEC}.md`)}), Ship it (${sp(`../../${TASKS}/${SHIP}.md`)})
Due: December 14, 2026
Done: Yes
Completion: 0.25

Alpha body text. Chart below.

![chart.png](${enc(`${ALPHA}/chart.png`)})

Related: [Notes](${enc(`../${NOTES}.md`)})

[Tasks](${enc(`${ALPHA}/${TASKS_VIEW}.csv`)})
`,
  [`${HOME}/${PROJ}/${ALPHA}/chart.png`]: PNG,
  // A linked view of Tasks on the Alpha page: Notion exports it as its own CSV with no row pages.
  [`${HOME}/${PROJ}/${ALPHA}/${TASKS_VIEW}.csv`]: csv([
    ["Name", "Status"],
    ["Write spec", "Done"],
    ["Ship it", "In progress"],
  ]),
  [`${HOME}/${PROJ}/${BETA}.md`]: `# Beta

Status: Done
Blocked By: Alpha (${sp(`${ALPHA}.md`)})

Beta body.
`,
  [`${HOME}/${PROJ}/${GAMMA}.md`]: `# Gamma

Status: Not started
Owner: grace.hopper@local`,
  [`${TASKS}.csv`]: csv([["Name", "Status", "Assignee"], ...TASK_ROWS.map((r) => [r[0], r[1], r[3]])]),
  [`${TASKS}_all.csv`]: csv([TASK_HEADERS, ...TASK_ROWS]),
  [`${TASKS}/${SPEC}.md`]: `# Write spec\n\nStatus: Done\nProject: Alpha (${sp(`../${HOME}/${PROJ}/${ALPHA}.md`)})\n\nSpec body.\n`,
  [`${TASKS}/${SHIP}.md`]: `# Ship it\n\nStatus: In progress\n\nShip body.\n`,
  [`${TASKS}/${POLISH}.md`]: `# Polish\n\nStatus: Not started\n`,
  [`${SECOND}.md`]: `# Second Root

Points at [Deep Dive](${enc(`${HOME}/${NOTES}/${DEEP}.md`)}).
`,
};

async function zipOf(entries: Record<string, string | Buffer>, prefix = "") {
  const z = new JSZip();
  for (const [p, c] of Object.entries(entries))
    z.file(prefix + p, c, { compression: c === BIG ? "STORE" : "DEFLATE", date: new Date("2026-12-14T10:00:00Z") });
  return z.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

/** "Export-<uuid>.zip" > "Export-<uuid>-Part-N.zip" > "Export-<uuid>/…" */
async function notionZip(name: string, entries: Record<string, string | Buffer>, parts: number) {
  const names = Object.keys(entries);
  const outer = new JSZip();
  for (let i = 0; i < parts; i++) {
    const part = Object.fromEntries(names.filter((_, k) => k % parts === i).map((n) => [n, entries[n]]));
    outer.file(`${name}-Part-${i + 1}.zip`, await zipOf(part, `${name}/`), { compression: "STORE" });
  }
  return outer.generateAsync({ type: "nodebuffer" });
}

fs.writeFileSync(path.join(out, "notion-export.zip"), await notionZip(EXPORT, mdFiles, 2));

// One root page: that page becomes the top-level page.
const single = Object.fromEntries(Object.keys(mdFiles).filter((n) => n.startsWith(HOME) && n !== `${HOME}/dataset.bin`).map((n) => [n, mdFiles[n]]));
fs.writeFileSync(path.join(out, "notion-single.zip"), await zipOf(single));

// ------------------------------------------------------------------ HTML export

const HX = `Export-${UUID("export-html")}`;
const WIKI = `Team Wiki ${H("wiki")}`;
const ONB = `Onboarding ${H("onboarding")}`;
const ROAD = `Roadmap ${H("roadmap")}`;
const LAUNCH = `Launch ${H("launch")}`;
const BLAUNCH = `Beta launch ${H("blaunch")}`;
const PEOPLE = `People ${H("people")}`;
const ADA = `Ada ${H("ada")}`;
const GRACE = `Grace ${H("grace")}`;

const STYLE = `<style>/* cspell:disable-file */
/* webkit printing magic: print all background colors */
html { -webkit-print-color-adjust: exact; }
.select-value-color-purple { background-color: rgba(232, 222, 238, 1); }
.highlight-red { color: rgba(212, 76, 71, 1); }
</style>`;

const typeIcon = (cls: string) =>
  `<span class="icon property-icon"><svg aria-hidden="true" role="graphics-symbol" viewBox="0 0 16 16" style="width:14px;height:14px;display:block;fill:rgba(55, 53, 47, 0.45);flex-shrink:0" class="${cls}"><path d="M1 1h14v14H1z"></path></svg></span>`;

function htmlPage(o: { title: string; key: string; icon?: string; cover?: string; props?: string; body: string }) {
  const icon = o.icon
    ? `<div class="page-header-icon ${o.cover ? "page-header-icon-with-cover" : "undefined"}">${o.icon}</div>`
    : "";
  const cover = o.cover ? `<img class="page-cover-image" src="${o.cover}" style="object-position:center 44.82%"/>` : "";
  const props = o.props ? `<table class="properties"><tbody>${o.props}</tbody></table>` : "";
  return `<html><head><meta http-equiv="Content-Type" content="text/html; charset=utf-8"/><title>${o.title}</title>${STYLE}</head><body><article id="${UUID(o.key)}" class="page sans"><header>${cover}${icon}<h1 class="page-title">${o.title}</h1><p class="page-description"></p>${props}</header><div class="page-body">${o.body}</div></article><span class="sans" style="font-size:14px;padding-top:2em"></span></body></html>`;
}

const sel = (name: string, color: string) => `<span class="selected-value select-value-color-${color}">${name}</span>`;
const status = (name: string, color: string) =>
  `<span class="status-value select-value-color-${color}"><div class="status-dot status-dot-color-${color}"></div>${name}</span>`;
const user = (name: string) =>
  `<span class="user"><span class="icon text-icon user-icon"><span class="user-icon-inner">${name[0]}</span></span>${name}</span>`;
const propRow = (type: string, svg: string, name: string, td: string) =>
  `<tr class="property-row property-row-${type}"><th>${typeIcon(svg)}${name}</th><td>${td}</td></tr>`;

// Roadmap: an inline database on the Team Wiki page.
const roadmapTable = `<div id="${UUID("roadmap")}" class="collection-content"><h4 class="collection-title">Roadmap</h4><table class="collection-content"><thead><tr><th>${typeIcon("typesTitle")}Name</th><th>${typeIcon("typesSelect")}Quarter</th><th>${typeIcon("typesNumber")}Progress</th></tr></thead><tbody><tr id="${UUID("launch")}"><td class="cell-title"><a href="${enc(`${WIKI}/${ROAD}/${LAUNCH}.html`)}"><span class="icon">🚀</span>Launch</a></td><td class="cell-Qx;j">${sel("Q1", "green")}</td><td class="cell-p%3D">50%</td></tr><tr id="${UUID("blaunch")}"><td class="cell-title"><a href="${enc(`${WIKI}/${ROAD}/${BLAUNCH}.html`)}">Beta launch</a></td><td class="cell-Qx;j">${sel("Q2", "orange")}</td><td class="cell-p%3D">12.5%</td></tr></tbody></table></div>`;

const PEOPLE_COLS: [string, string][] = [
  ["typesTitle", "Name"], ["typesStatus", "Stage"], ["typesSelect", "Team"], ["typesMultipleSelect", "Skills"],
  ["typesNumber", "Score"], ["typesNumber", "Share"], ["typesNumber", "Salary"], ["typesNumber", "Rate"], ["typesDate", "Start"],
  ["typesCheckbox", "Active"], ["typesUrl", "Site"], ["typesEmail", "Email"], ["typesPhoneNumber", "Phone"], ["typesPerson", "Manager"],
  ["typesPerson", "Buddy"], ["typesRelation", "Roadmap"], ["typesCreatedAt", "Created"], ["typesText", "Notes"], ["typesFormula", "Level"],
];
const roadLink = (file: string, title: string) => `<a href="${enc(`${WIKI}/${ROAD}/${file}.html`)}">${title}</a>`;
const peopleRows = [
  {
    key: "ada", file: ADA, title: "Ada", icon: "👩‍💻",
    cells: [
      status("In progress", "blue"), sel("Design", "purple"), `${sel("Math", "red")}${sel("Engines", "gray")}`, "85", "25%", "$1,200.00", "£40.00",
      "<time>@March 1, 2024</time>", '<div class="checkbox checkbox-on"></div>', '<a href="https://ada.example.com" class="url-value">https://ada.example.com</a>',
      '<a href="mailto:ada@example.com">ada@example.com</a>', '<a href="tel:+15550100">+1 555 0100</a>', user("Ada Lovelace"), user("Linus Unknown"),
      roadLink(LAUNCH, "Launch"), "<time>@December 1, 2026 9:00 AM</time>", "First programmer", "42",
    ],
  },
  {
    key: "grace", file: GRACE, title: "Grace", icon: "",
    cells: [
      status("Done", "green"), sel("Engineering", "blue"), sel("Compilers", "yellow"), "92.5", "75%", "$950.50", "£12.00", "<time>@June 21, 2025</time>",
      '<div class="checkbox checkbox-off"></div>', "", "", "", `${user("Grace Hopper")}${user("Ada Lovelace")}`, "",
      `${roadLink(LAUNCH, "Launch")}, ${roadLink(BLAUNCH, "Beta launch")}`, "<time>@December 2, 2026 9:00 AM</time>", "", "7",
    ],
  },
];
const peopleTable = `<table class="collection-content"><thead><tr>${PEOPLE_COLS.map(([svg, name]) => `<th>${typeIcon(svg)}${name}</th>`).join("")}</tr></thead><tbody>${peopleRows
  .map(
    (r) =>
      `<tr id="${UUID(r.key)}"><td class="cell-title"><a href="${enc(`${PEOPLE}/${r.file}.html`)}">${r.icon ? `<span class="icon">${r.icon}</span>` : ""}${r.title}</a></td>${r.cells.map((c, i) => `<td class="cell-${H(String(i)).slice(0, 4)}">${c}</td>`).join("")}</tr>`,
  )
  .join("")}</tbody></table>`;

const htmlFiles: Record<string, string | Buffer> = {
  "index.html": `<!DOCTYPE html><html><head><title>${HX}</title></head><body><ul id="id::${UUID("ws2")}"><li><h3>Workspace details:</h3><p>Workspace name: Test Workspace</p></li></ul></body></html>`,
  [`${WIKI}.html`]: htmlPage({
    title: "Team Wiki",
    key: "wiki",
    icon: '<span class="icon">📚</span>',
    cover: enc(`${WIKI}/cover.png`),
    body: [
      `<p id="${UUID("p1")}" class="">Welcome to the <strong>wiki</strong>. <mark class="highlight-red">Red text</mark> and <mark class="highlight-yellow_background">a highlight</mark>. Start with <a href="${enc(`${WIKI}/${ONB}.html`)}">Onboarding</a>.</p>`,
      `<figure class="block-color-blue_background callout" style="white-space:pre-wrap;display:flex" id="${UUID("c1")}"><div style="font-size:1.5em"><span class="icon">🚀</span></div><div style="width:100%"><p id="${UUID("c1p")}" class="">Callout from HTML</p><p id="${UUID("c1q")}" class="">with a second paragraph</p></div></figure>`,
      `<ul id="${UUID("t1")}" class="toggle"><li><details open=""><summary>Toggle me</summary><p id="${UUID("t1p")}" class="">Hidden inside the toggle</p></details></li></ul>`,
      `<details open=""><summary style="font-weight:600;font-size:1.5em;line-height:1.3;margin:0">Toggle heading</summary><div class="indented"><p id="${UUID("th")}" class="">Under the toggle heading</p></div></details>`,
      `<ul id="${UUID("todo")}" class="to-do-list"><li><div class="checkbox checkbox-on"></div> <span class="to-do-children-checked">Checked task</span><div class="indented"></div></li></ul>`,
      `<h2 id="${UUID("h2")}" class="block-color-purple">Purple heading</h2>`,
      `<script src="https://cdnjs.cloudflare.com/ajax/libs/prism/1.29.0/prism.min.js" crossorigin="anonymous" referrerPolicy="no-referrer"></script><pre id="${UUID("code")}" class="code"><code class="language-JavaScript">console.log(&quot;hi&quot;);</code></pre>`,
      `<figure id="${UUID("img")}" class="image"><a href="${enc(`${WIKI}/diagram.png`)}"><img style="width:720px" src="${enc(`${WIKI}/diagram.png`)}"/></a><figcaption>The diagram</figcaption></figure>`,
      `<figure id="${UUID("onb")}" class="link-to-page"><a href="${enc(`${WIKI}/${ONB}.html`)}"><span class="icon">📘</span>Onboarding</a></figure>`,
      roadmapTable,
      `<table id="${UUID("st")}" class="simple-table"><thead class="simple-table-header"><tr><th class="simple-table-header-color">Key</th><th class="simple-table-header-color">Value</th></tr></thead><tbody><tr><td class="">a</td><td class="">1</td></tr></tbody></table>`,
    ].join(""),
  }),
  [`${WIKI}/cover.png`]: PNG,
  [`${WIKI}/diagram.png`]: PNG,
  [`${WIKI}/${ONB}.html`]: htmlPage({
    title: "Onboarding",
    key: "onboarding",
    icon: `<img class="icon" src="${enc(`${ONB}/badge.png`)}"/>`,
    body: `<p id="${UUID("o1")}" class="">Read this first. Back to <a href="${enc(`../${WIKI}.html`)}">Team Wiki</a>.</p>`,
  }),
  [`${WIKI}/${ONB}/badge.png`]: PNG,
  [`${WIKI}/${ROAD}/${LAUNCH}.html`]: htmlPage({
    title: "Launch",
    key: "launch",
    icon: '<span class="icon">🚀</span>',
    props: propRow("select", "typesSelect", "Quarter", sel("Q1", "green")) + propRow("number", "typesNumber", "Progress", "50%"),
    body: `<p id="${UUID("l1")}" class="">Launch plan.</p>`,
  }),
  [`${WIKI}/${ROAD}/${BLAUNCH}.html`]: htmlPage({
    title: "Beta launch",
    key: "blaunch",
    props: propRow("select", "typesSelect", "Quarter", sel("Q2", "orange")),
    body: "",
  }),
  [`${PEOPLE}.html`]: htmlPage({ title: "People", key: "people", icon: '<span class="icon">👥</span>', body: peopleTable }),
  [`${PEOPLE}/${ADA}.html`]: htmlPage({
    title: "Ada",
    key: "ada",
    icon: '<span class="icon">👩‍💻</span>',
    props:
      propRow("status", "typesStatus", "Stage", status("In progress", "blue")) +
      propRow("person", "typesPerson", "Manager", user("Ada Lovelace")) +
      propRow("number", "typesNumber", "Share", "25%"),
    body: `<p id="${UUID("a1")}" class="">Ada's page body.</p>`,
  }),
  [`${PEOPLE}/${GRACE}.html`]: htmlPage({
    title: "Grace",
    key: "grace",
    props: propRow("status", "typesStatus", "Stage", status("Done", "green")),
    body: `<p id="${UUID("g1")}" class="">Grace's page body.</p>`,
  }),
};
fs.writeFileSync(path.join(out, "notion-html.zip"), await notionZip(HX, htmlFiles, 1));

// ------------------------------------------------------------------ other formats

fs.writeFileSync(
  path.join(out, "plain-markdown.zip"),
  await zipOf({
    "My Notes/Index.md": "# Index\n\nSee [Ideas](Ideas.md) and [Daily](journal/Daily.md).\n",
    "My Notes/Ideas.md": "# Ideas\n\n- one\n- two\n",
    "My Notes/journal/Daily.md": "Daily entry without an H1.\n",
    "My Notes/journal/img/photo.png": PNG,
    "My Notes/Readme.md": "---\ntitle: Read me first\n---\n\nFront matter title.\n\n![photo](journal/img/photo.png)\n",
  }),
);
fs.writeFileSync(path.join(out, "single.md"), "# Single Page\n\nJust **one** page.\n");
fs.writeFileSync(
  path.join(out, "table.csv"),
  "Task,Priority,Estimate,Due,Shipped\nWrite docs,High,3,2026-12-15,No\nFix bug,Low,1.5,2026-12-16,Yes\nReview,High,2,2026-12-17,No\n",
);
console.log("fixtures written to", out);
