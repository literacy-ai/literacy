import { createRequire } from "node:module";
import type { Page } from "@playwright/test";
import type { ImportResult } from "../../server/features/import";
import { pageRoute, apiPage, apiTree, editor, expect, test, uniq } from "./fixtures";

const JSZip: typeof import("jszip") = createRequire(import.meta.url)("jszip");
const root = "a".repeat(32), child = "b".repeat(32);
const html = (title: string, body: string) => `<html><body><article class="page">
  <header><h1 class="page-title">${title}</h1></header><div class="page-body">${body}</div>
  </article></body></html>`;

// Inspect the persisted blocks before the editor can normalize them on first open.
async function importContent(page: Page, body: string, files: Record<string, string | Buffer> = {}) {
  const zip = new JSZip();
  zip.file(`Field notes ${root}.html`, html("Field notes", body));
  for (const [name, data] of Object.entries(files)) zip.file(`Field notes/${name}`, data);
  const file = { name: "Export.zip", mimeType: "application/zip", buffer: await zip.generateAsync({ type: "nodebuffer" }) };
  const res = await page.request.post("/api/import", { multipart: { file, isPrivate: "true" } });
  expect(res.status(), await res.text()).toBe(200);
  const result: ImportResult = await res.json();
  expect(result.warnings.join(" ")).not.toMatch(/could not (convert|save) content/i);
  const saved = await page.request.get(`/api/agent/pages/${result.rootId}/content?format=blocks`);
  expect(saved.ok()).toBeTruthy();
  const { blocks } = await saved.json();
  const ofType = (type: string) => blocks.filter((b: { type: string }) => b.type === type);
  return { result, blocks, ofType };
}

test("a guest with page access cannot import, and a member's private import stays private", async ({ user: peer, request: member, playwright, baseURL }) => {
  const note = await apiPage(peer, { title: uniq("Shared note"), isPrivate: true });
  const email = `reader-${Date.now()}@example.test`;
  const grant = await peer.request.post(`/api/pages/${note.id}/sharing/invite`, { data: { people: [{ email }], level: "view" } });
  expect(grant.ok()).toBeTruthy();
  const guest = await playwright.request.newContext({ baseURL });
  try {
    expect((await guest.post("/auth/dev", { data: { email } })).ok()).toBeTruthy();
    expect((await member.post("/auth/dev", { data: { name: uniq("Importer") } })).ok()).toBeTruthy();
    const { workspace } = await (await peer.request.get("/api/bootstrap")).json();
    expect(await (await guest.get("/api/bootstrap")).json()).toMatchObject({ role: "guest", workspace: { id: workspace.id } });
    expect(await (await member.get("/api/bootstrap")).json()).toMatchObject({ role: "member", workspace: { id: workspace.id } });
    expect(await (await guest.get(`/api/pages/${note.id}`)).json()).toMatchObject({ access: "view" });
    const zip = new JSZip().file(`Journal ${root}.html`, html("Journal", "<p>Private entry</p>"));
    const file = { name: "Export.zip", mimeType: "application/zip", buffer: await zip.generateAsync({ type: "nodebuffer" }) };
    for (const isPrivate of ["true", "false"]) {
      expect((await guest.post("/api/import", { multipart: { file, isPrivate } })).status()).toBe(403);
    }
    const imported = await member.post("/api/import", { multipart: { file, isPrivate: "true" } });
    expect(imported.status()).toBe(200);
    const { rootId } = await imported.json();
    expect(await (await member.get(`/api/pages/${rootId}`)).json()).toMatchObject({ page: { id: rootId, isPrivate: true } });
    expect((await peer.request.get(`/api/pages/${rootId}`)).status()).toBe(404);
    expect((await apiTree(peer)).some(n => n.id === rootId)).toBe(false);
  } finally {
    await guest.dispose();
  }
});

test("Notion formatting survives nested lists, toggles, callouts, columns and code", async ({ user: page }) => {
  const tex = String.raw`\frac{1}{2} + \frac{1}{2} = 1`;
  const { result, blocks, ofType } = await importContent(page, `
    <h1>Reading</h1><h2 class="block-color-purple">Examples</h2><h3 dir="rtl">תרגיל</h3>
    <p><strong><em>Both</em></strong> <u>Line</u> <s>Old</s> <code>token</code> <mark class="highlight-red">Red</mark> <mark class="highlight-yellow_background">Caution</mark> <a href="https://example.org/notes?edition=2#sources">Manual</a></p>
    <ol class="numbered-list"><li>One<ul class="bulleted-list"><li>Inside</li></ul></li></ol>
    <ul class="to-do-list">
      <li><div class="checkbox checkbox-on"></div><span class="to-do-children-checked">Completed</span>
        <div class="indented"><p>Evidence</p></div></li>
      <li><div class="checkbox checkbox-off"></div>Pending</li>
    </ul>
    <ul class="toggle"><li><details><summary>Solution</summary><p>Nested answer</p></details></li></ul>
    <details open><summary style="font-size:1.5em">Appendix</summary><div class="indented"><p>Nested note</p></div></details>
    <figure class="callout block-color-green_background"><div><span class="icon" data-emoji="🧭"></span></div>
      <div><p>Compass</p><p>Second paragraph</p></div></figure>
    <div class="column-list"><div class="column"><p>First column</p></div><div class="column"><p>Second column</p></div></div>
    <blockquote>Quote</blockquote><hr/>
    <pre class="code"><code class="language-Python">if x &lt; 3:\n    print(x)</code></pre>
    <figure class="equation" data-notion-equation="${tex}"><style>@import url("theme.css")</style>
      <span class="katex"><span class="katex-html">12+12=1</span></span></figure>
    <aside class="block-color-yellow_background callout" data-notion-callout="" data-notion-callout-icon="💡"
      data-notion-callout-background="yellow_background" dir="ltr">
      <div style="font-size:1.5em"><span class="icon" data-emoji="💡"></span></div>
      <div style="width:100%"><p dir="auto">A <strong>sample</strong> callout</p><p dir="auto">Callout detail</p></div></aside>
    <div class="unknown"><section><p>Keep unfamiliar wrappers readable.</p></section></div>
    <p><a href="javascript:ignoreThisText()">Keep the label</a> <time>@February 30, 2025</time></p>
    <script>ignoreThisText()</script>
  `);

  expect(ofType("heading")).toMatchObject([
    { props: { level: 1 }, content: "Reading" },
    { props: { level: 2, textColor: "purple" }, content: "Examples" },
    { props: { level: 3 }, content: "תרגיל" },
    { props: { level: 2, isToggleable: false }, content: "Appendix", children: [{ content: "Nested note" }] },
  ]);
  const rich = ofType("paragraph")[0].content;
  for (const [text, styles] of Object.entries({
    Both: { bold: true, italic: true }, Line: { underline: true }, Old: { strike: true }, token: { code: true },
    Red: { textColor: "red" }, Caution: { backgroundColor: "yellow" },
  })) expect(rich).toContainEqual(expect.objectContaining({ text, styles }));
  expect(rich).toContainEqual({ type: "link", href: "https://example.org/notes?edition=2#sources", content: "Manual" });
  expect(ofType("numberedListItem")).toMatchObject([{ content: "One", children: [{ type: "bulletListItem", content: "Inside" }] }]);
  expect.soft(ofType("checkListItem")).toMatchObject([
    { props: { checked: true }, content: "Completed", children: [{ content: "Evidence" }] },
    { props: { checked: false }, content: "Pending" },
  ]);
  expect(ofType("toggleListItem")).toMatchObject([{ content: "Solution", children: [{ content: "Nested answer" }] }]);
  expect(ofType("callout")).toMatchObject([{
    props: { emoji: "🧭", backgroundColor: "green" }, content: "Compass", children: [{ content: "Second paragraph" }],
  }, {
    props: { emoji: "💡", backgroundColor: "yellow" },
    content: expect.arrayContaining([expect.objectContaining({ text: "sample", styles: { bold: true } })]),
    children: [{ content: "Callout detail" }],
  }]);
  expect(ofType("equation")).toMatchObject([{ props: { expression: tex } }]);
  expect(JSON.stringify(blocks)).not.toContain("@import");
  expect(ofType("paragraph").slice(1, 3)).toMatchObject([{ content: "First column" }, { content: "Second column" }]);
  expect(ofType("quote")).toMatchObject([{ content: "Quote" }]);
  expect(ofType("divider")).toHaveLength(1);
  expect(ofType("codeBlock")).toMatchObject([{ props: { language: "python" }, content: "if x < 3:\n    print(x)" }]);
  expect(JSON.stringify(blocks)).not.toContain("ignoreThisText");
  expect(ofType("paragraph").at(-1)).toMatchObject({ content: "Keep the label @February 30, 2025" });
  await page.goto(`/p/${result.rootId}`);
  const ed = await editor(page);
  await expect(ed.locator(".lit-callout-green .lit-callout-icon")).toHaveText("🧭");
  await expect(ed).toContainText("Keep unfamiliar wrappers readable.");
});

test("Notion tables keep local page targets, formatting and monetary text alongside math and bookmarks", async ({ user: page }) => {
  const formula = (tex: string) => `<span class="katex"><math><semantics><annotation encoding="application/x-tex">${tex}</annotation></semantics></math>
    <span class="katex-html">duplicate render</span></span>`;
  const { result, blocks, ofType } = await importContent(page, `
    <nav class="table_of_contents"><a href="#budget">Stale label</a></nav><h2 id="budget">Budget</h2>
    <table class="simple-table"><thead><tr><th>Details</th><th>Cost</th></tr></thead><tbody>
      <tr><td><a href="Field%20notes/Prices%20${child}.html">Prices</a></td><td><strong>₪120</strong></td></tr>
      <tr><td>Not quoted</td></tr>
    </tbody></table>
    <p>Area: <span class="notion-text-equation-token">${formula("r^2")}</span> on <time>@September 4, 2025</time></p>
    <p>More on <a href="https://example.org/math">${formula("2x")}</a></p>
    <figure class="equation">${formula("E=mc^2")}</figure>
    <figure class="bookmark"><a href="https://example.org/rates"><div class="bookmark-title">Rates</div>
      <div class="bookmark-description">Seasonal costs</div></a></figure>
  `, { [`Prices ${child}.html`]: html("Prices", "<p>Itemized costs</p>") });

  expect(result).toMatchObject({ pages: 2, databases: 0 });
  const target = (await apiTree(page)).find(n => n.parentId === result.rootId && n.title === "Prices")!;
  const table = ofType("table")[0].content;
  expect(table.headerRows).toBe(1);
  expect(table.rows).toHaveLength(3);
  expect(table.rows[1].cells[0]).toMatchObject([{ type: "pageMention", props: { pageId: target.id } }]);
  expect(table.rows[1].cells[1]).toMatchObject([{ text: "₪120", styles: { bold: true } }]);
  expect(table.rows[2].cells).toHaveLength(2);
  expect(JSON.stringify(blocks)).not.toMatch(/duplicate render|Stale label/);
  expect.soft(ofType("toc")).toHaveLength(1);
  expect.soft(ofType("equation")).toMatchObject([{ props: { expression: "E=mc^2" } }]);
  expect.soft(ofType("paragraph")[0].content).toContainEqual(expect.objectContaining({ type: "inlineEquation", props: { expression: "r^2" } }));
  expect.soft(ofType("paragraph")[0].content).toContainEqual({ type: "dateMention", props: { date: "2025-09-04" } });
  expect(ofType("paragraph")[1].content).toContainEqual({ type: "link", href: "https://example.org/math", content: "2x" });
  expect.soft(ofType("bookmark")).toMatchObject([{ props: { url: "https://example.org/rates", title: "Rates", description: "Seasonal costs" } }]);
  await page.goto(`/p/${result.rootId}`);
  const ed = await editor(page);
  await expect(ed.locator(".lit-toc-item")).toHaveText(["Budget"]);
  await expect(ed.locator(".lit-equation annotation")).toHaveText("E=mc^2");
  await expect(ed.locator(".lit-inline-equation annotation")).toHaveText("r^2");
  await expect(ed.getByRole("link", { name: /Rates Seasonal costs/ })).toHaveAttribute("href", "https://example.org/rates");
  await ed.locator("table .lit-mention").click();
  await expect(page).toHaveURL(pageRoute(target.id));
  await expect(await editor(page)).toHaveText(/Itemized costs/);
});

test("Notion media and files retain captions, bytes and repeated upload links", async ({ user: page }) => {
  const files = {
    "map 1.svg": '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><circle cx="10" cy="10" r="8"/></svg>',
    "notes.pdf": "%PDF-1.7\n%%EOF",
    "sample.mp3": "ID3 sample",
    "take.mp4": "sample video",
  };
  const { result, ofType } = await importContent(page, `
    <figure class="image"><a href="Field%20notes/map%201.svg"><img src="Field%20notes/map%201.svg"/></a><figcaption>Trail</figcaption></figure>
    <figure class="file"><a href="Field%20notes/notes.pdf">notes.pdf</a><figcaption>Checklist</figcaption></figure>
    <figure class="audio"><audio controls src="Field%20notes/sample.mp3"></audio><figcaption>Voice</figcaption></figure>
    <figure class="video"><video controls><source src="Field%20notes/take.mp4"/></video><figcaption>Scene</figcaption></figure>
    <p>Read <a href="Field%20notes/notes.pdf">the file</a> again.</p>
    <p>Unavailable: <a href="Field%20notes/absent.pdf">Missing sheet</a></p>
    <figure><iframe src="https://example.org/chart" title="Chart"></iframe><figcaption>Chart caption</figcaption></figure>
    <figure class="unknown"><div>Transcript</div><figcaption>Keep this caption</figcaption></figure>
    <figure class="image"><a href="Field%20notes/map%201.svg">Map</a><figcaption>Map again</figcaption></figure>
    <p>Before<img src="Field%20notes/map%201.svg"/>After</p>
  `, files);
  expect(result).toMatchObject({ pages: 1, attachments: 4 });
  expect(result.warnings.join(" ")).toContain("absent.pdf");
  for (const [type, name, caption] of [
    ["image", "map 1.svg", "Trail"], ["file", "notes.pdf", "Checklist"],
    ["audio", "sample.mp3", "Voice"], ["video", "take.mp4", "Scene"],
  ] as const) {
    const [media] = ofType(type);
    expect(media).toMatchObject({ props: { caption, url: expect.stringMatching(/^\/uploads\//) } });
    const response = await page.request.get(media.props.url);
    expect(response.ok()).toBeTruthy();
    expect(await response.body()).toEqual(Buffer.from(files[name]));
  }
  const url = ofType("image")[0].props.url;
  expect(ofType("image").slice(1)).toMatchObject([{ props: { caption: "Map again", url } }, { props: { url } }]);
  expect(ofType("paragraph").slice(-2)).toMatchObject([{ content: "Before" }, { content: "After" }]);
  expect(ofType("paragraph")[0].content).toContainEqual({ type: "link", href: ofType("file")[0].props.url, content: "the file" });
  expect(JSON.stringify(ofType("paragraph"))).toContain("Missing sheet");
  expect(JSON.stringify(ofType("paragraph"))).toContain("Keep this caption");
  expect(ofType("embed")).toHaveLength(0);
  expect(ofType("bookmark")).toMatchObject([{ props: { title: "Chart", url: "https://example.org/chart", description: "Chart caption" } }]);
});
