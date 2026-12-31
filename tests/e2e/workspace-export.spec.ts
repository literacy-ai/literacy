import fs from "node:fs/promises";
import { createRequire } from "node:module";
import { query } from "./pg";
import { BASE, DB, E2E, PEER, startFresh, startPeer, type Srv } from "./fresh";
import { test, expect, signIn, apiPage, uniq, DEMO_URL } from "./fixtures";

// Keep JSZip's circular CommonJS imports out of Playwright's ESM loader on Node 22.
const JSZip: typeof import("jszip") = createRequire(import.meta.url)("jszip");
let server: Srv;
test.beforeAll(async () => {
  server = await startFresh({ DIST_DIR: `e2e-runs/${E2E}/dist` });
});
test.afterAll(async () => { await server?.stop(); });
// signIn opens independent sessions for each person on each server.
test.afterEach(async ({ browser }) => {
  await Promise.all(browser.contexts().map(context => context.close()));
});

test("export keeps the free-space reserve while staging files and while writing the archive", async ({ browser }) => {
  const owner = await signIn(browser, uniq("Writer"), BASE);
  // An empty workspace stages only workspace.json, then its ZIP.
  const empty = await emptyWorkspace(owner);
  // Only the second space check has room. Both requests should fail, the
  // first before staging and the next before creating the ZIP.
  const disk = Buffer.from(`
    import fs from "node:fs";
    const stat = fs.statfsSync;
    let checks = 0;
    fs.statfsSync = (dir, ...opts) => String(dir).includes("literacy-export-")
      ? { bsize: 1024 ** 3, bavail: ++checks === 2 ? 2 : 1 } : stat(dir, ...opts);
  `).toString("base64");
  const peer = await startPeer({ NODE_OPTIONS: "--import=data:text/javascript;base64," + disk, LITERACY_BACKUP_RESERVE_GIB: "1" });
  try {
    for (let i = 0; i < 2; i++) {
      const response = await owner.request.post(PEER + "/api/export", { headers: { "X-Workspace": empty } });
      expect(response.status(), peer.output().slice(-1000)).toBe(507);
      expect((await response.json()).error).toContain("disk space");
    }
  } finally {
    await peer.stop();
  }
});

test("a missing or corrupt attachment stops export and only readers learn its filename", async ({ browser }) => {
  const owner = await signIn(browser, uniq("Owner"), BASE);
  const other = await signIn(browser, uniq("Other"), BASE);
  const page = await apiPage(owner, { title: uniq("Private"), isPrivate: true });
  const name = "private-recovery.txt";
  const buffer = Buffer.from("test attachment");
  const upload = await owner.request.post("/api/uploads?pageId=" + page.id, {
    multipart: { file: { name, mimeType: "text/plain", buffer } },
  });
  expect(upload.ok()).toBeTruthy();
  const { url } = await upload.json();
  const file = `e2e-runs/${E2E}/fresh${url}`;
  await fs.unlink(file);
  try {
    const missing = await owner.request.post("/api/export");
    expect(missing.status()).toBe(409);
    expect(missing.headers()["cache-control"]).toContain("no-store");
    expect((await missing.json()).error).toContain(name);
    const copy = await exported(other);
    expect(JSON.stringify(copy.manifest)).not.toContain(name);
    await fs.writeFile(file, "corrupt");
    const corrupt = await owner.request.post("/api/export");
    expect(corrupt.status()).toBe(502);
    expect((await corrupt.json()).error).toContain(name);
    expect(server.output()).not.toContain(name);
  } finally {
    await fs.writeFile(file, buffer);
  }
  expect(JSON.stringify((await exported(owner)).manifest)).toContain(name);
});

test("portable workspace export respects visibility and imports again", async ({ browser }) => {
  const a = await signIn(browser, uniq("Exporter"), BASE);
  const b = await signIn(browser, uniq("Member"), BASE);
  const root = await apiPage(a, { title: uniq("../Project") });
  const child = await apiPage(a, { title: uniq("Child"), parentId: root.id });
  const secret = await apiPage(a, { title: uniq("Secret"), isPrivate: true });
  const db = await apiPage(a, { title: uniq("Roadmap"), kind: "database" });
  expect((await a.request.post(`/api/databases/${db.id}/rows`, { data: { title: "=1+2" } })).ok()).toBeTruthy();
  async function upload(id: string) {
    const r = await a.request.post(`/api/uploads?pageId=${id}`, {
      multipart: { file: { name: "note.txt", mimeType: "text/plain", buffer: Buffer.from(id) } },
    });
    return (await r.json()).url as string;
  }
  const source = new JSZip();
  const pdf = Buffer.from("%PDF-1.7\n%\x00\xff\n%%EOF", "latin1");
  source.file("Documents/North-West/Report (2026).pdf", pdf);
  source.folder("Documents/Empty");
  const initial = await a.request.post("/api/import", {
    multipart: { isPrivate: "false", file: {
      name: "Notes.zip", mimeType: "application/zip", buffer: await source.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }),
    } },
  });
  expect(initial.status(), await initial.text()).toBe(200);
  const publicFile = await upload(child.id);
  const privateFile = await upload(secret.id);
  const reports = await apiPage(a, { title: "C#", parentId: child.id });
  const report = await upload(reports.id);
  const saved = await a.request.put(`/api/agent/pages/${reports.id}/content`, {
    data: { blocks: [
      { type: "file", props: { name: "Budget.txt", url: report, caption: "Annual budget" } },
      { type: "page", props: { pageId: root.id } },
      { type: "codeBlock", content: "[example](" + report + ")" },
    ] },
  });
  expect(saved.ok()).toBeTruthy();
  const write = await a.request.put(`/api/agent/pages/${child.id}/content`, {
    data: { markdown: `Read [note](${publicFile})` },
  });
  expect(write.ok()).toBeTruthy();
  await b.locator(".lit-sidebar .lit-workspace").click();
  await b.locator(".lit-ws-menu").getByRole("button", { name: "Settings" }).click();
  await b.getByRole("tab", { name: "Import & export" }).click();
  const download = b.waitForEvent("download");
  const exporting = b.waitForResponse(r => r.url().endsWith("/api/export"));
  await b.getByRole("button", { name: "Download .literacy" }).click();
  const response = await exporting;
  expect(response.status(), server.output().slice(-1400)).toBe(200);
  const fileDownload = await download;
  expect(fileDownload.suggestedFilename()).toMatch(/\.literacy$/);
  const buffer = await fs.readFile(await fileDownload.path());
  const zip = await JSZip.loadAsync(buffer, { checkCRC32: true });
  const names = Object.keys(zip.files);
  expect(names.some(n => n.startsWith("/") || n.includes("../") || n.includes(secret.title) || n.endsWith(privateFile.slice(9)))).toBeFalsy();
  const manifest = JSON.parse(await zip.file("workspace.json")!.async("string"));
  expect(manifest).toMatchObject({ format: "literacy", version: 1 });
  expect(JSON.stringify(manifest)).not.toContain(secret.title);
  expect(await zip.file("attachments/" + publicFile.slice(9))!.async("string")).toBe(child.id);
  const destination = await signIn(browser, uniq("Restorer"));
  const previous = (await (await destination.request.get("/api/bootstrap")).json()).workspace.id;
  await destination.locator(".lit-sidebar .lit-workspace").click();
  await destination.locator(".lit-ws-menu").getByRole("button", { name: "Settings" }).click();
  await destination.locator(".lit-ws-nav").getByRole("tab", { name: "Import & export", exact: true }).click();
  const panel = destination.locator(".lit-import");
  await panel.getByRole("radio", { name: /Literacy/ }).click();
  await expect(panel.getByText("Import as private", { exact: true })).toHaveCount(0);
  const importing = destination.waitForResponse(r => r.url().endsWith("/api/import"));
  await panel.locator("input[type=file]").setInputFiles({ name: "Transfer.literacy", mimeType: "application/octet-stream", buffer });
  const imported = await importing;
  expect(imported.status(), await imported.text()).toBe(200);
  const { workspaceId, attachments } = await imported.json();
  expect(attachments).toBeGreaterThanOrEqual(3);
  const headers = { "X-Workspace": workspaceId };
  const get = async (url: string) => destination.request.get(url, { headers });
  await panel.getByRole("button", { name: "Open workspace" }).click();
  await expect(destination.locator(".lit-sidebar")).toContainText(root.title);
  // Simulate a late sidebar refresh in the original workspace after switching.
  const refresh = await destination.request.get("/api/bootstrap?refresh=1", { headers: { "X-Workspace": previous } });
  expect((await refresh.json()).workspace.id).toBe(previous);
  await destination.reload();
  await expect(destination.locator(".lit-sidebar")).toContainText(root.title);
  const tree = await (await get("/api/tree")).json();
  expect(tree).toHaveLength(manifest.pages.filter((p: any) => !p.deletedAt && !p.databaseId).length);
  expect(tree.some((p: any) => p.id === root.id || p.title === secret.title)).toBe(false);
  const docs = tree.find((n: any) => n.title === "Documents");
  expect(docs).toBeDefined();
  const folders = tree.filter((n: any) => n.parentId === docs.id);
  expect(folders.map((n: any) => n.title).sort()).toEqual(["Empty", "North-West"]);
  const region = folders.find((n: any) => n.title === "North-West");
  const restoredFiles = await (await get(`/api/agent/pages/${region.id}/content?format=blocks`)).json();
  const pdfBlock = restoredFiles.blocks.find((block: any) => block.type === "file");
  expect(pdfBlock?.props.name).toBe("Report (2026).pdf");
  expect(await (await get(pdfBlock.props.url)).body()).toEqual(pdf);
  const restored = tree.find((n: any) => n.title === "C#" && n.id !== reports.id);
  expect(restored).toBeDefined();
  const restoredChild = tree.find((n: any) => n.id === restored.parentId);
  expect(restoredChild.title).toBe(child.title);
  const { blocks } = await (await get(`/api/agent/pages/${restored.id}/content?format=blocks`)).json();
  const file = blocks.find((block: any) => block.type === "file");
  expect(file.props).toMatchObject({ name: "Budget.txt", caption: "Annual budget" });
  expect(file.props.url).not.toBe(report);
  expect(await (await get(file.props.url)).text()).toBe(reports.id);
  const issue = `/api/agent/uploads?fileId=${encodeURIComponent(file.props.url)}`;
  expect((await get(issue)).status()).toBe(403);
  const { token } = await (await destination.request.post("/api/tokens", { headers, data: { name: "Transfer test" } })).json();
  const restoredDownload = await destination.request.get(issue, { headers: { authorization: `Bearer ${token}` } });
  const metadata = await restoredDownload.json();
  expect(metadata).toMatchObject({ filename: "Budget.txt", content_type: "text/plain", workspace_id: workspaceId });
  expect(metadata).not.toHaveProperty("base64");
  expect(await (await fetch(metadata.download_url)).text()).toBe(reports.id);
  expect(JSON.stringify(blocks)).toContain(restoredChild.parentId);
  expect(JSON.stringify(blocks)).toContain("[example](" + report + ")");
  const copy = tree.find((n: { title: string; id: string }) => n.title === db.title && n.id !== db.id);
  const data = await (await get(`/api/databases/${copy.id}`)).json();
  expect(data.rows.filter((row: { title: string }) => row.title.includes("1+2"))).toHaveLength(1);

  const member = (await (await b.request.get("/api/bootstrap")).json()).user.id;
  await query(DB, "UPDATE workspace_members SET role = 'guest' WHERE user_id = $1", [member]);
  expect((await b.request.post("/api/export")).status()).toBe(403);
});

type Client = import("@playwright/test").Page;

async function emptyWorkspace(owner: Client): Promise<string> {
  const response = await owner.request.post("/api/workspaces", { data: { name: "Empty", icon: "🌱" } });
  expect(response.status()).toBe(200);
  return (await response.json()).id;
}

async function exported(page: Client, ws = "default") {
  const response = await page.request.post("/api/export", { headers: { "X-Workspace": ws } });
  expect(response.status(), server.output().slice(-1000)).toBe(200);
  expect(response.headers()["cache-control"]).toContain("no-store");
  const buffer = await response.body();
  const zip = await JSZip.loadAsync(buffer, { checkCRC32: true });
  const manifest = JSON.parse(await zip.file("workspace.json")!.async("string"));
  return { buffer, zip, manifest };
}

function restore(page: Client, buffer: Buffer, headers: Record<string, string> = {}) {
  return page.request.post("/api/import", {
    headers: { "X-Workspace": "default", ...headers },
    multipart: { file: { name: "Example.LITERACY", mimeType: "application/octet-stream", buffer } },
  });
}

test("two independent copies preserve private pages, rich content, history, threads and relational views", async ({ browser }) => {
  const source = await signIn(browser, uniq("Writer"), BASE);
  const reader = await signIn(browser, uniq("Reader"), BASE);
  const api = source.request;
  const sourceId = (await (await api.get("/api/bootstrap")).json()).user.id;
  const root = await apiPage(source, { title: uniq("תכנון פרטי"), isPrivate: true });
  const db = await apiPage(source, { title: uniq("תקציב"), parentId: root.id, kind: "database" });
  const bin = await apiPage(source, { title: uniq("Archived"), parentId: root.id });
  const template = await apiPage(source, { title: uniq("Template"), parentId: root.id, isTemplate: true });
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><circle r="1"/></svg>');
  const upload = await api.post("/api/uploads?pageId=" + root.id, {
    multipart: { file: { name: "drawing.svg", mimeType: "image/svg+xml", buffer: svg } },
  });
  const { url } = await upload.json();
  const patch = await api.patch("/api/pages/" + root.id, { data: {
    fullWidth: true, font: "serif", smallText: true, icon: url, cover: url,
  } });
  expect(patch.ok(), await patch.text()).toBe(true);
  expect((await api.post("/api/favorites/" + root.id)).ok()).toBe(true);
  expect((await api.delete("/api/pages/" + bin.id)).ok()).toBe(true);
  const body = await api.put("/api/agent/pages/" + root.id + "/content", { data: { blocks: [
    { type: "paragraph", content: [
      { type: "text", text: "שלום עולם", styles: { bold: true, italic: true } },
      { type: "pageMention", props: { pageId: db.id } },
      { type: "mention", props: { user: sourceId } },
      { type: "link", href: BASE + "/p/" + template.id + "/old-title?peek=" + db.id + "#anchor", content: "Link" },
    ] },
    { type: "image", props: { url, name: "drawing.svg", caption: "Picture", previewWidth: 213 } },
    { type: "callout", props: { emoji: url }, content: "Look here" },
  ] } });
  expect(body.ok(), await body.text()).toBe(true);
  const comment = await api.post("/api/agent/pages/" + root.id + "/comments", { data: { text: "Review", quote: "עולם" } });
  expect(comment.ok(), await comment.text()).toBe(true);
  const { threadId } = await comment.json();
  const thread = "/api/agent/pages/" + root.id + "/comments/" + threadId;
  expect((await api.post(thread + "/replies", { data: { text: "Done" } })).ok()).toBe(true);
  expect((await api.post(thread + "/resolve", { data: { resolved: true } })).ok()).toBe(true);
  await query(DB, "INSERT INTO snapshots (id,page_id,state,created_at,created_by) SELECT '0123456789abcdef',page_id,state,$2,$3 FROM docs WHERE page_id=$1",
    [root.id, Date.now(), sourceId]);
  const endpoint = "/api/databases/" + db.id;
  const properties = [
    { id: "title", type: "text", name: "שם" },
    { id: "cost", type: "number", name: "מחיר", numberFormat: "shekel" },
    { id: "owner", type: "person", name: "Person" },
    { id: "ref", type: "relation", name: "Related", relationDatabaseId: db.id },
    { id: "date", type: "date", name: "Date" },
  ];
  expect((await api.patch(endpoint, { data: { properties } })).ok()).toBe(true);
  const row = await (await api.post(endpoint + "/rows", { data: { title: "One" } })).json();
  const next = await api.post(endpoint + "/rows", { data: { title: "Two", props: {
    cost: 123.45, owner: [sourceId], ref: [row.id], date: { start: "2026-04-01", end: "2026-05-01" },
  } } });
  expect(next.ok(), await next.text()).toBe(true);
  const views = [
    { id: "budget", type: "table", name: "Budget", widths: { cost: 231 }, sorts: [{ propId: "cost", dir: "desc" }],
      filters: [{ propId: "ref", op: "contains", value: row.id }] },
    { id: "cards", type: "gallery", name: "Gallery", cardPreview: "none" },
  ];
  expect((await api.patch(endpoint, { data: { views } })).ok()).toBe(true);
  const { buffer, manifest } = await exported(source);
  expect(manifest.pages.find((p: any) => p.id === root.id).history.length).toBeGreaterThan(0);
  const newOwner = (await (await reader.request.get("/api/bootstrap")).json()).user.id;
  const seen = new Set([root.id]);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await restore(reader, buffer);
    expect(result.status(), await result.text()).toBe(200);
    const { workspaceId } = await result.json();
    const headers = { "X-Workspace": workspaceId };
    const get = async (url: string) => {
      const r = await reader.request.get(url, { headers });
      expect(r.status(), await r.text()).toBe(200);
      return r.json();
    };
    const boot = await get("/api/bootstrap");
    expect(boot.role).toBe("owner");
    expect(boot.users.map((u: any) => u.id)).toEqual([newOwner]);
    const copy = boot.tree.find((p: any) => p.title === root.title);
    expect(seen.has(copy.id)).toBe(false);
    seen.add(copy.id);
    expect(copy).toMatchObject({ isPrivate: true, fullWidth: true, smallText: true, font: "serif" });
    expect(copy.icon).toBe(copy.cover);
    expect(copy.icon).not.toBe(url);
    const attachment = await reader.request.get(copy.icon);
    expect(await attachment.body()).toEqual(svg);
    expect(attachment.headers()["content-disposition"]).toContain("drawing.svg");
    const denied = await api.get(copy.icon);
    expect(denied.status()).toBe(404);
    expect(denied.headers()["content-disposition"]).toBeUndefined();
    expect((await api.get("/api/tree", { headers })).status()).toBe(403);
    expect(boot.favorites.map((f: any) => f.id)).toContain(copy.id);
    const newDb = boot.tree.find((p: any) => p.title === db.title);
    const newTemplate = boot.tree.find((p: any) => p.title === template.title);
    expect(newTemplate.isTemplate).toBe(true);
    expect(newDb.parentId).toBe(copy.id);
    const restored = await get("/api/databases/" + newDb.id);
    const one = restored.rows.find((r: any) => r.title === "One");
    expect(restored.rows.find((r: any) => r.title === "Two").props).toEqual({
      cost: 123.45, ref: [one.id], owner: [newOwner], date: { start: "2026-04-01", end: "2026-05-01" },
    });
    expect(restored.schema.properties[1].numberFormat).toBe("shekel");
    expect(restored.schema.properties[3].relationDatabaseId).toBe(newDb.id);
    expect(restored.schema.views[0]).toMatchObject({ ...views[0], filters: [{ propId: "ref", op: "contains", value: one.id }] });
    expect(restored.schema.views[1].type).toBe("gallery");
    const { blocks } = await get("/api/agent/pages/" + copy.id + "/content?format=blocks");
    expect(blocks[0].content[0].styles).toMatchObject({ bold: true, italic: true });
    expect(JSON.stringify(blocks)).toContain("/p/" + newTemplate.id + "?peek=" + newDb.id + "#anchor");
    expect(JSON.stringify(blocks)).toContain(newOwner);
    expect(blocks[1].props).toMatchObject({ url: copy.icon, name: "drawing.svg", caption: "Picture", previewWidth: 213 });
    expect(blocks[2].props.emoji).toBe(copy.icon);
    const { threads } = await get("/api/agent/pages/" + copy.id + "/comments?includeResolved=true");
    expect(threads[0]).toMatchObject({ resolved: true, anchor: { text: "עולם" },
      comments: [{ text: "Review", authorId: newOwner }, { text: "Done", authorId: newOwner }] });
    const versions = await get("/api/pages/" + copy.id + "/history");
    expect(versions.some((v: any) => v.preview.includes("שלום עולם"))).toBe(true);
    expect(JSON.stringify(await get("/api/trash"))).toContain(bin.title);
    expect((await query(DB, "SELECT page_id FROM search WHERE page_id=$1 AND body LIKE '%עולם%'", [copy.id]))).toHaveLength(1);
    expect((await query(DB, "SELECT source_id FROM links WHERE source_id=$1 AND target_id=$2", [copy.id, newDb.id]))).toHaveLength(1);
    const again = await exported(reader, workspaceId);
    expect(again.manifest.pages).toHaveLength(manifest.pages.length);
    expect(again.manifest.attachments).toHaveLength(manifest.attachments.length);
  }
});

test("corrupt, renamed and unsupported archives fail without changing the database or file store", async ({ browser }) => {
  const user = await signIn(browser, uniq("Validation"), BASE);
  const root = await apiPage(user, { title: uniq("Validation"), isPrivate: true });
  const upload = await user.request.post("/api/uploads?pageId=" + root.id, {
    multipart: { file: { name: "test.bin", mimeType: "application/octet-stream", buffer: Buffer.from("Corruption check 90210") } },
  });
  expect(upload.ok()).toBe(true);
  expect((await user.request.put("/api/agent/pages/" + root.id + "/content", { data: { markdown: "Keep this text" } })).ok()).toBe(true);
  const { buffer, manifest } = await exported(user);
  const snapshot = async () => ({
    files: (await fs.readdir("e2e-runs/" + E2E + "/fresh/uploads")).sort(),
    counts: await query(DB, `SELECT (SELECT count(*) FROM workspaces) AS ws, (SELECT count(*) FROM pages) AS pages,
      (SELECT count(*) FROM uploads) AS uploads, (SELECT count(*) FROM docs) AS docs,
      (SELECT count(*) FROM snapshots) AS versions, (SELECT count(*) FROM workspace_members) AS memberships`),
  });
  const before = await snapshot();
  const corrupt = Buffer.from(buffer);
  const pos = corrupt.indexOf("Corruption check 90210");
  expect(pos).toBeGreaterThan(0);
  corrupt[pos] ^= 1;
  expect((await restore(user, corrupt)).status()).toBe(400);
  expect((await restore(user, buffer.subarray(0, buffer.length - 12))).status()).toBe(400);
  expect((await restore(user, Buffer.from("not a zip"))).status()).toBe(400);
  const renamed = await user.request.post("/api/import", {
    multipart: { isPrivate: "false", file: { name: "Renamed.zip", mimeType: "application/zip", buffer } },
  });
  expect(renamed.status()).toBe(400);
  expect(await renamed.text()).toContain(".literacy");
  const malformed = async (change: (m: any, zip: import("jszip")) => void) => {
    const data = structuredClone(manifest);
    const zip = await JSZip.loadAsync(buffer);
    change(data, zip);
    zip.file("workspace.json", JSON.stringify(data));
    const result = await restore(user, await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }));
    expect(result.status(), await result.text()).toBe(400);
    return result.text();
  };
  expect(await malformed(m => m.version = 999)).toContain("Unsupported");
  await malformed(m => m.pages.push(m.pages[0]));
  await malformed(m => m.pages[0].parentId = m.pages[0].id);
  await malformed(m => m.pages[0].parentId = "0000000000000000");
  await malformed(m => m.members = [{ role: "owner" }]);
  await malformed(m => m.attachments[0].name = "../test.bin");
  await malformed(m => m.attachments[0].size++);
  await malformed(m => m.attachments[0].pages.push("0000000000000000"));
  await malformed((m, z) => z.remove("attachments/" + m.attachments[0].name));
  await malformed((_, z) => z.file("../surprise", "unexpected", { createFolders: false }));
  // Attachment storage succeeded and an import transaction began before the invalid editor node.
  await malformed((_, z) => z.file("documents/" + root.id + ".json",
    JSON.stringify({ content: { type: "doc", content: [{ type: "unknown" }] }, threads: {}, blockEdits: {} }), { createFolders: false }));
  await malformed((_, z) => z.file("documents/" + root.id + ".json", '{"__proto__":{"unsafe":true}}', { createFolders: false }));
  expect(await snapshot()).toEqual(before);
  expect(await (await user.request.get("/api/agent/pages/" + root.id + "/content")).text()).toContain("Keep this text");
});

test("an imported unlinked page stays independent when someone is invited to its parent", async ({ browser }) => {
  const owner = await signIn(browser, uniq("Owner"), BASE);
  const guest = await signIn(browser, uniq("Visitor"), BASE);
  const { user } = await (await guest.request.get("/api/bootstrap")).json();
  const parent = await apiPage(owner, { title: uniq("Parent"), isPrivate: true });
  const child = await apiPage(owner, { title: uniq("Separate"), parentId: parent.id });
  const data = { people: [{ userId: user.id }], level: "view" };
  expect((await owner.request.post(`/api/pages/${parent.id}/sharing/invite`, { data })).ok()).toBe(true);
  const change = await owner.request.patch(`/api/pages/${child.id}/sharing/people`, {
    data: { type: "user", id: user.id, level: "none" },
  });
  expect(change.ok(), await change.text()).toBe(true);
  const { buffer } = await exported(owner);
  const result = await restore(owner, buffer);
  expect(result.ok(), await result.text()).toBe(true);
  const headers = { "X-Workspace": (await result.json()).workspaceId };
  const tree = await (await owner.request.get("/api/tree", { headers })).json();
  const copy = tree.find((p: { title: string }) => p.title === child.title);
  const granted = await owner.request.post(`/api/pages/${copy.parentId}/sharing/invite`, { data, headers });
  expect(granted.ok(), await granted.text()).toBe(true);
  expect((await guest.request.get(`/api/pages/${copy.parentId}`, { headers })).status()).toBe(200);
  expect((await guest.request.get(`/api/pages/${copy.id}`, { headers })).status()).toBe(404);
});

test("restore keeps each page's workspace access level, and pages without one get the defaults", async ({ browser }) => {
  const owner = await signIn(browser, uniq("Owner"), BASE);
  const root = await apiPage(owner, { title: uniq("Viewable") });
  const child = await apiPage(owner, { title: uniq("Commentable"), parentId: root.id });
  const inherits = await apiPage(owner, { title: uniq("Inherits"), parentId: root.id });
  const editable = await apiPage(owner, { title: uniq("Editable") });
  for (const [page, level] of [[root, "view"], [child, "comment"], [editable, "edit"]] as const) {
    const r = await owner.request.put(`/api/pages/${page.id}/sharing/general`, { data: { level } });
    expect(r.ok(), await r.text()).toBe(true);
  }
  const { buffer, manifest } = await exported(owner);
  const levels = async (body: Buffer) => {
    const result = await restore(owner, body);
    expect(result.ok(), await result.text()).toBe(true);
    const headers = { "X-Workspace": (await result.json()).workspaceId };
    const tree = await (await owner.request.get("/api/tree", { headers })).json();
    const out: Record<string, unknown> = {};
    for (const page of [root, child, inherits, editable]) {
      const copy = tree.find((p: { title: string }) => p.title === page.title);
      const info = await (await owner.request.get(`/api/pages/${copy.id}/sharing`, { headers })).json();
      // The restorer can still share every page.
      expect(info.level).toBe("full");
      out[page.title] = info.workspace.level;
    }
    return out;
  };
  expect(await levels(buffer)).toEqual({ [root.title]: "view", [child.title]: "comment", [inherits.title]: "view", [editable.title]: "edit" });
  // Without stored levels: shared top-level pages get full, unlinked sub-pages none.
  const zip = await JSZip.loadAsync(buffer);
  for (const p of manifest.pages) delete p.general;
  zip.file("workspace.json", JSON.stringify(manifest));
  const bare = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  expect(await levels(bare)).toEqual({ [root.title]: "full", [child.title]: null, [inherits.title]: "full", [editable.title]: "full" });
});

test("view access excludes history, inaccessible parents and attachments, and never carries over grants", async ({ browser }) => {
  const author = await signIn(browser, uniq("Author"), BASE);
  const viewer = await signIn(browser, uniq("Viewer"), BASE);
  const { user } = await (await viewer.request.get("/api/bootstrap")).json();
  const secret = await apiPage(author, { title: uniq("Hidden"), isPrivate: true });
  const visible = await apiPage(author, { title: uniq("Visible"), parentId: secret.id });
  const removed = await apiPage(author, { title: uniq("Deleted"), parentId: visible.id });
  expect((await author.request.delete("/api/pages/" + removed.id)).ok()).toBe(true);
  const privateUpload = await author.request.post("/api/uploads?pageId=" + secret.id, {
    multipart: { file: { name: "private.txt", mimeType: "text/plain", buffer: Buffer.from("hidden attachment") } },
  });
  const { url } = await privateUpload.json();
  const write = await author.request.put("/api/agent/pages/" + visible.id + "/content", {
    data: { blocks: [{ type: "page", props: { pageId: secret.id } }, { type: "file", props: { url, name: "Unavailable" } }] },
  });
  expect(write.ok(), await write.text()).toBe(true);
  await query(DB, "INSERT INTO snapshots (id,page_id,state,created_at) SELECT 'aaaaaaaaaaaaaaaa',page_id,state,$2 FROM docs WHERE page_id=$1", [visible.id, Date.now()]);
  await query(DB, "INSERT INTO page_permissions(page_id,principal_type,principal_id,level,created_at) VALUES ($1,'user',$2,'view',$3)",
    [visible.id, user.id, Date.now()]);
  const { manifest, buffer } = await exported(viewer);
  expect(JSON.stringify(manifest)).not.toContain(secret.title);
  expect(JSON.stringify(manifest)).not.toContain(removed.title);
  expect(manifest.attachments.map((f: any) => f.name)).not.toContain(url.slice(9));
  expect(manifest.pages.find((p: any) => p.id === visible.id)).toMatchObject({ history: [], parentId: null, isPrivate: true });
  const result = await restore(viewer, buffer);
  expect(result.status(), await result.text()).toBe(200);
  const { workspaceId, warnings } = await result.json();
  expect(warnings.length).toBeGreaterThan(0);
  const headers = { "X-Workspace": workspaceId };
  const tree = await (await viewer.request.get("/api/tree", { headers })).json();
  const copy = tree.find((p: any) => p.title === visible.title);
  expect(copy.isPrivate).toBe(true);
  const body = await (await viewer.request.get("/api/agent/pages/" + copy.id + "/content?format=blocks", { headers })).text();
  expect(body).not.toContain(secret.id);
  expect(body).not.toContain(url);
  expect(await query(DB, "SELECT user_id, role FROM workspace_members WHERE workspace_id=$1", [workspaceId]))
    .toEqual([{ user_id: user.id, role: "owner" }]);
  expect((await author.request.get("/api/pages/" + copy.id)).status()).toBe(404);
});

test("workspace creation limits, tokens, guests and the public demo cannot bypass access checks", async ({ browser }) => {
  const owner = await signIn(browser, uniq("Policy"), BASE);
  const { buffer } = await exported(owner);
  const { token } = await (await owner.request.post("/api/tokens", { data: { name: "archive" } })).json();
  expect(token).toBeTruthy();
  const authorization = "Bearer " + token;
  expect((await restore(owner, buffer, { authorization })).status()).toBe(403);
  expect((await owner.request.post("/api/export", { headers: { authorization } })).status()).toBe(403);
  const demo = await browser.newContext({ baseURL: DEMO_URL });
  expect((await demo.request.post("/auth/demo")).ok()).toBe(true);
  // A demo guest may download their own sandbox, but never bring a workspace in.
  expect((await demo.request.post("/api/export")).status()).toBe(200);
  expect((await demo.request.post("/api/import", {
    multipart: { file: { name: "Demo.literacy", mimeType: "application/octet-stream", buffer } },
  })).status()).toBe(403);
  await demo.close();
  const { user } = await (await owner.request.get("/api/bootstrap")).json();
  await query(DB, `WITH many AS (INSERT INTO workspaces (id,name,created_by,created_at,seeded_at)
    SELECT 'quota-'||i, 'Quota', $1,$2,$2 FROM generate_series(1,50) i RETURNING id)
    INSERT INTO workspace_members (workspace_id,user_id,role,created_at) SELECT id,$1,'owner',$2 FROM many`, [user.id, Date.now()]);
  const limit = await restore(owner, buffer);
  expect(limit.status()).toBe(400);
  expect(await limit.text()).toContain("50 workspaces");
  await query(DB, "UPDATE workspace_members SET role='guest' WHERE user_id=$1 AND workspace_id='default'", [user.id]);
  expect((await restore(owner, buffer)).status()).toBe(403);
});

test("individually shared rows keep properties without exporting the hidden database or its views", async ({ browser }) => {
  const author = await signIn(browser, uniq("Author"), BASE);
  const member = await signIn(browser, uniq("Member"), BASE);
  const db = await apiPage(author, { kind: "database", isPrivate: true, title: uniq("Hidden collection") });
  const endpoint = "/api/databases/" + db.id;
  const view = uniq("Confidential view");
  const schema = await author.request.patch(endpoint, { data: {
    properties: [{ id: "title", name: "Item", type: "text" }, { id: "amount", name: "Amount", type: "number" }],
    views: [{ id: "financial", name: view, type: "table" }],
  } });
  expect(schema.ok()).toBe(true);
  const secret = uniq("Unshared row");
  await author.request.post(endpoint + "/rows", { data: { title: secret } });
  const row = await (await author.request.post(endpoint + "/rows", { data: { title: "Public row", props: { amount: 41 } } })).json();
  const { user } = await (await member.request.get("/api/bootstrap")).json();
  await query(DB, "INSERT INTO page_permissions(page_id,principal_type,principal_id,level,created_at) VALUES ($1,'user',$2,'view',$3)",
    [row.id, user.id, Date.now()]);
  const { buffer, manifest } = await exported(member);
  for (const hidden of [db.title, view, secret]) expect(JSON.stringify(manifest)).not.toContain(hidden);
  const response = await restore(member, buffer);
  expect(response.status(), await response.text()).toBe(200);
  const headers = { "X-Workspace": (await response.json()).workspaceId };
  const tree = await (await member.request.get("/api/tree", { headers })).json();
  const table = tree.find((p: any) => p.title === "Shared rows");
  expect(table.isPrivate).toBe(true);
  const result = await (await member.request.get("/api/databases/" + table.id, { headers })).json();
  expect(result.rows).toMatchObject([{ title: "Public row", props: { amount: 41 } }]);
  expect(result.schema.properties[1].name).toBe("Amount");
  expect(result.schema.views.map((v: any) => v.name)).toEqual(["Table"]);
});
