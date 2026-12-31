import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { test, expect, editor, modKey, signIn, uniq, pageErrors } from "./fixtures";
import { api, makeDb, popover, rowsOf, viewOf } from "./dbHelpers";

const JSZip: typeof import("jszip") = createRequire(import.meta.url)("jszip");

test("restoring a workspace rekeys linked blocks and their relation filters", async ({ browser }) => {
  const page = await signIn(browser, uniq("Restore"));
  try {
    const workspace = await api(page, "POST", "workspaces", { name: uniq("Original") });
    const headers = { "X-Workspace": workspace.id };
    const post = async (path: string, data: object) => (await page.request.post("/api/" + path, { headers, data, failOnStatusCode: true })).json();
    const db = await post("pages", { kind: "database", title: "Calendar" });
    const row = await post("pages", { parentId: db.id, title: "Meeting" });
    const host = await post("agent/pages", { title: "Schedule", blocks: [
      { type: "page", props: { pageId: db.id, display: "embedded" } },
    ] });
    const digest = (v: string) => createHash("sha256").update(v).digest("hex").slice(0, 32);
    const content = await page.request.get("/api/agent/pages/" + host.id + "/content?format=blocks", { headers });
    const block = (await content.json()).blocks[0].id;
    const key = (id: string) => digest(id) + "." + digest(block);
    const rule = (id: string) => ({
      groupBy: "parent", hiddenGroups: [id], sorts: [], filters: [{ propId: "parent", op: "contains", value: id }],
    });
    const data = {
      properties: [{ id: "title", type: "text" }, { id: "parent", name: "Parent", type: "relation", relationDatabaseId: db.id, pinned: true }],
      views: [{ id: "table", type: "table", name: "Table", linked: { [key(host.id)]: rule(row.id) } }],
    };
    await page.request.patch("/api/databases/" + db.id, { headers, data, failOnStatusCode: true });
    const buffer = await (await page.request.post("/api/export", { headers, failOnStatusCode: true })).body();
    const result = await page.request.post("/api/import", {
      headers, failOnStatusCode: true, multipart: { file: { name: "copy.literacy", mimeType: "application/octet-stream", buffer } },
    });
    const restored = { "X-Workspace": (await result.json()).workspaceId };
    const read = async (url: string) => (await page.request.get("/api/" + url, { headers: restored, failOnStatusCode: true })).json();
    const tree = await read("tree");
    const copy = await read("databases/" + tree.find((p: any) => p.title === "Calendar").id);
    const newHost = tree.find((p: any) => p.title === "Schedule").id;
    expect(copy.schema.properties[1]).toMatchObject({ relationDatabaseId: copy.schema.pageId, pinned: true });
    expect(copy.schema.views[0].linked).toEqual({ [key(newHost)]: rule(copy.rows[0].id) });
    expect(copy.rows[0].id).not.toBe(row.id);
  } finally {
    await page.context().close();
  }
});

test("two linked blocks save their own rules, separate from temporary edits and source changes", async ({ user: page }) => {
  const db = await makeDb(page);
  const block = { type: "page", props: { pageId: db.id, display: "embedded" } };
  const host = await api(page, "POST", "agent/pages", { title: uniq("Plans"), blocks: [block, block] });
  await page.goto("/p/" + host.id);
  const ed = await editor(page);
  const [a, b] = [0, 1].map(i => ed.locator(".lit-reference").nth(i));
  await expect(b.locator(".lit-db-tr")).toHaveCount(3);
  await a.getByTitle("Sort", { exact: true }).click();
  await popover(page).getByRole("button", { name: "Estimate" }).click();
  await page.keyboard.press("Escape");
  await a.locator(".lit-db-chip-add").click();
  await popover(page).getByRole("button", { name: "Priority" }).click();
  await popover(page).locator(".lit-db-pickrow", { hasText: "High" }).click();
  await page.keyboard.press("Escape");
  await expect(a.locator(".lit-db-tr")).toHaveCount(2);
  await a.getByTitle("View settings").click();
  await expect(popover(page)).not.toContainText("Edit properties");
  await popover(page).getByRole("button", { name: /^Group/ }).click();
  await popover(page).getByRole("button", { name: /^Group by/ }).click();
  await popover(page).getByRole("button", { name: "Status", exact: true }).click();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(a.locator(".lit-db-section")).toHaveCount(3);
  await expect(b.locator(".lit-db-section")).toHaveCount(0);
  const save = a.getByRole("button", { name: "Save for this linked view" });
  const saved = () => viewOf(page, db.id, db.views.table);
  expect((await saved()).linked).toBeUndefined();
  await save.click();
  await expect(save).toHaveCount(0);
  const original = await saved();
  expect(original).toMatchObject({ filters: [], sorts: [] });
  expect(original.groupBy).toBeUndefined();
  expect(Object.values(original.linked)).toMatchObject([{ filters: [{ propId: "priority" }], sorts: [{ propId: "estimate" }], groupBy: "status" }]);
  expect(JSON.stringify(original.linked)).not.toContain(host.id);
  await page.keyboard.press(`${await modKey(page)}+z`);
  await expect.poll(async () => (await saved()).linked).toBeUndefined();
  await expect(save).toBeVisible();
  await page.keyboard.press(`${await modKey(page)}+Shift+z`);
  await expect.poll(async () => (await saved()).linked).toEqual(original.linked);
  await api(page, "PATCH", `agent/databases/${db.id}/views/${db.views.table}`, { name: "Tasks" });
  expect((await saved()).linked).toEqual(original.linked);
  await page.reload();
  await expect(a.locator(".lit-db-tr")).toHaveCount(2);
  await expect(a.locator(".lit-db-section")).toHaveCount(3);
  await expect(b.locator(".lit-db-tr")).toHaveCount(3);
  await expect(b.locator(".lit-db-section")).toHaveCount(0);
  await a.locator(".lit-db-chip-add").click();
  await popover(page).getByRole("button", { name: "Done", exact: true }).click();
  await page.keyboard.press("Escape");
  await a.getByRole("button", { name: "Reset", exact: true }).click();
  await expect(a.locator(".lit-db-tr")).toHaveCount(2);
  const { schema } = await rowsOf(page, db.id);
  await api(page, "PATCH", "databases/" + db.id, { views: schema.views.map(v => v.id === db.views.table ?
    { ...v, groupBy: "priority", filters: [{ propId: "priority", op: "is", value: "pr_low" }] } : v) });
  await expect(b.locator(".lit-db-tr")).toHaveCount(1);
  await expect(a.locator(".lit-db-tr")).toHaveCount(2);
  await a.getByTitle("View settings").click();
  await popover(page).getByText("Use source settings").click();
  await expect(a.locator(".lit-db-tr")).toHaveCount(1);
  await expect.poll(async () => (await saved()).linked).toBeUndefined();
  expect(pageErrors(page)).toEqual([]);
});

test("linked rules follow source permissions and stay out of host content and row-only exports", async ({ user: owner, browser }) => {
  const db = await makeDb(owner);
  const host = await api(owner, "POST", "agent/pages", { title: uniq("Brief"), blocks: [
    { type: "page", props: { pageId: db.id, display: "embedded" } },
  ] });
  await owner.goto("/p/" + host.id);
  const view = (await editor(owner)).locator(".lit-reference");
  await view.getByTitle("Sort", { exact: true }).click();
  await popover(owner).getByRole("button", { name: "Priority" }).click();
  await owner.keyboard.press("Escape");
  const button = "Save for this linked view";
  await view.getByRole("button", { name: button }).click();
  await expect(view.getByRole("button", { name: button })).toHaveCount(0);
  const key = Object.keys((await viewOf(owner, db.id, db.views.table)).linked)[0];
  const member = await signIn(browser, uniq("Reader"));
  try {
    await member.goto("/p/" + host.id);
    const linked = (await editor(member)).locator(".lit-reference");
    await expect(linked.locator(".lit-db-chip").first()).toContainText("Priority");
    await api(owner, "PUT", `pages/${host.id}/sharing/general`, { level: "view" });
    await expect(linked.getByTitle("View settings")).toHaveCount(0);
    await expect(linked.locator(".lit-db-tr")).toHaveCount(3);
    await linked.locator(".lit-db-chip-add").click();
    await popover(member).getByRole("button", { name: "Priority" }).click();
    await member.keyboard.press("Escape");
    await expect(linked.getByText(button)).toHaveCount(0);
    await linked.getByRole("button", { name: "Reset", exact: true }).click();
    await api(owner, "PUT", `pages/${db.id}/sharing/general`, { level: "view" });
    await api(owner, "PUT", `pages/${host.id}/sharing/general`, { level: "edit" });
    await expect(linked.locator(".lit-db-new")).toHaveCount(0);
    await linked.locator(".lit-db-chip-add").click();
    await popover(member).getByRole("button", { name: "Priority" }).click();
    await member.keyboard.press("Escape");
    await expect(linked.getByText("Reset", { exact: true })).toBeVisible();
    await expect(linked.getByText(button)).toHaveCount(0);
    const write = await member.request.patch("/api/databases/" + db.id, { data: { views: [] } });
    expect(write.status()).toBe(403);
    const userId = (await api(member, "GET", "bootstrap")).user.id;
    await api(owner, "POST", `pages/${db.rows[0].id}/sharing/invite`, { people: [{ userId }], level: "view" });
    await api(owner, "PUT", `pages/${db.id}/sharing/general`, { level: "none" });
    await expect(linked.locator(".lit-db")).toHaveCount(0);
    expect((await api(member, "GET", "pages/" + db.rows[0].id)).database.views).toEqual([]);
    const result = await member.request.post("/api/export");
    expect(result.ok()).toBeTruthy();
    const zip = await JSZip.loadAsync(await result.body());
    const manifest = await zip.file("workspace.json")!.async("string");
    expect(manifest).toContain(db.rows[0].id);
    expect(manifest).not.toContain(key);
    const doc = await zip.file("documents/" + host.id + ".json")!.async("string");
    expect(doc).not.toContain(key);
    expect(doc).not.toContain("priority");
  } finally {
    await member.context().close();
  }
});
