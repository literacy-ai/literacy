import { test, expect } from "./fixtures";
import { api, makeDb, openDb, popover, rowsOf } from "./dbHelpers";
import { e2eDbName, query } from "./pg";
import { call, callOn, ok, PEER, signIn, startFresh, startPeer } from "./fresh";

test("restoring a deleted property brings back its values on live, locked and trashed rows", async ({ user: page }) => {
  const db = await makeDb(page);
  const url = `databases/${db.id}`;
  const { schema } = await rowsOf(page, db.id);
  await api(page, "DELETE", `pages/${db.rows[1].id}`);
  await api(page, "PATCH", `pages/${db.rows[2].id}`, { locked: true });
  const saved = await api(page, "PATCH", url, {
    expected: schema, properties: schema.properties.filter(p => p.id !== "estimate"),
  });
  expect(saved.inverse).toBeNull();
  const entries = await api(page, "GET", url + "/property-history");
  const entry = entries.find((p: any) => p.name === "Estimate");
  expect(entry.deleted).toBe(true);
  expect(entry).not.toHaveProperty("values");
  const other = await makeDb(page, { rows: 0 });
  expect((await page.request.post(`/api/databases/${other.id}/property-history/${entry.id}/restore`)).status()).toBe(404);
  await openDb(page, db);
  await page.getByRole("button", { name: "View settings" }).click();
  await popover(page).getByText("Restore properties").click();
  await popover(page).getByRole("button", { name: /Estimate/ }).click();
  await expect(page.locator(".lit-db-th", { hasText: "Estimate" })).toBeVisible();
  await api(page, "POST", `pages/${db.rows[1].id}/restore`);
  const { rows } = await rowsOf(page, db.id);
  expect(db.rows.map(r => rows.find(row => row.id === r.id)!.props.estimate)).toEqual([3, 1, 8]);
  expect((await page.request.post(`/api/${url}/property-history/${entry.id}/restore`)).status()).toBe(404);
});

test("conversion recovery never overwrites newer values and expires after 30 days", async ({ user: page }) => {
  const db = await makeDb(page);
  const url = `databases/${db.id}`;
  const { schema } = await rowsOf(page, db.id);
  await api(page, "PATCH", url, { properties: schema.properties.map(p => p.id === "estimate" ? { ...p, type: "checkbox" } : p) });
  await api(page, "PATCH", `pages/${db.rows[0].id}`, { props: { estimate: true } });
  const history = url + "/property-history";
  const entries = await api(page, "GET", history);
  const entry = entries.find((p: any) => p.name === "Estimate");
  expect(entry.deleted).toBe(false);
  const path = `${history}/${entry.id}/restore`;
  await api(page, "PATCH", `pages/${db.id}`, { locked: true });
  expect((await page.request.post("/api/" + path)).ok()).toBe(false);
  await api(page, "PATCH", `pages/${db.id}`, { locked: false });
  const recovered = await api(page, "POST", path);
  expect(recovered.id).not.toBe("estimate");
  expect(recovered.type).toBe("number");
  const { rows, schema: next } = await rowsOf(page, db.id);
  expect(rows[0].props).toMatchObject({ estimate: true, [recovered.id]: 3 });
  await api(page, "PATCH", url, { properties: next.properties.filter(p => p.id !== recovered.id) });
  const expired = (await api(page, "GET", history))[0];
  await query(e2eDbName(Number(process.env.E2E_PORT ?? 3100)), "UPDATE property_archives SET created_at=1 WHERE id=$1", [expired.id]);
  expect((await page.request.post(`/api/${history}/${expired.id}/restore`)).status()).toBe(404);
});

test("the same account can restore after restart, but readers cannot list or restore", async () => {
  let server = await startFresh();
  try {
    const owner = await signIn({ name: "Owner" });
    const reader = await signIn({ name: "Reader" });
    const db = await ok(owner, "POST", "/api/pages", { title: "Budget", kind: "database", isPrivate: true });
    const path = "/api/databases/" + db.id;
    await ok(owner, "PUT", `/api/pages/${db.id}/sharing/general`, { level: "view" });
    const title = { id: "title", name: "Name", type: "text" };
    await ok(owner, "PATCH", path, { properties: [title, { id: "price", name: "Cost", type: "number" }] });
    await ok(owner, "POST", path + "/rows", { title: "Parts", props: { price: 42 } });
    await ok(owner, "PATCH", path, { properties: [title] });
    const history = path + "/property-history";
    const entries = await ok(owner, "GET", history);
    const restore = history + "/" + entries.find((p: any) => p.name === "Cost").id + "/restore";
    expect((await call(reader, "GET", history)).status).toBe(403);
    expect((await call(reader, "POST", restore)).status).toBe(403);
    await server.stop();
    server = await startPeer();
    expect((await callOn(PEER, owner, "POST", restore)).status).toBe(200);
    expect((await callOn(PEER, owner, "GET", path)).json.rows[0].props.price).toBe(42);
  } finally {
    await server.stop();
  }
});

test("restoring needs edit access to every row that gets a value back", async () => {
  const server = await startFresh();
  try {
    const owner = await signIn({ name: "Owner" });
    const editor = await signIn({ name: "Editor" });
    const db = await ok(owner, "POST", "/api/pages", { title: "Budget", kind: "database", isPrivate: true });
    const path = "/api/databases/" + db.id;
    await ok(owner, "PUT", `/api/pages/${db.id}/sharing/general`, { level: "edit" });
    const title = { id: "title", name: "Name", type: "text" };
    await ok(owner, "PATCH", path, { properties: [title, { id: "price", name: "Cost", type: "number" }] });
    await ok(owner, "POST", path + "/rows", { title: "Open", props: { price: 1 } });
    const narrow = await ok(owner, "POST", path + "/rows", { title: "Narrow", props: { price: 2 } });
    // The narrow row is view only for the rest of the workspace.
    await ok(owner, "PUT", `/api/pages/${narrow.id}/sharing/general`, { level: "view" });
    expect((await call(editor, "PATCH", `/api/pages/${narrow.id}`, { props: { price: 9 } })).status).toBe(403);
    const prices = async () => Object.fromEntries(
      (await ok(owner, "GET", path)).rows.map((r: any) => [r.title, r.props.price ?? null]));
    // Deleting the property is a schema change: it clears the value on every row.
    await ok(editor, "PATCH", path, { properties: [title] });
    expect(await prices()).toEqual({ Open: null, Narrow: null });
    const history = path + "/property-history";
    const entry = (await ok(editor, "GET", history)).find((p: any) => p.name === "Cost");
    const restore = `${history}/${entry.id}/restore`;
    const denied = await call(editor, "POST", restore);
    expect(denied.status).toBe(403);
    expect(denied.json.error).toMatch(/No values were restored/);
    // Nothing changed, and the saved values stay available.
    expect((await ok(owner, "GET", path)).schema.properties.map((p: any) => p.id)).toEqual(["title"]);
    expect(await prices()).toEqual({ Open: null, Narrow: null });
    expect((await ok(owner, "GET", history)).some((p: any) => p.id === entry.id)).toBe(true);
    // Someone who can edit every row restores all of it.
    expect((await ok(owner, "POST", restore)).id).toBe("price");
    expect(await prices()).toEqual({ Open: 1, Narrow: 2 });
  } finally {
    await server.stop();
  }
});

test("a moved row prevents a partial restore and keeps the archive available", async ({ user: page }) => {
  const db = await makeDb(page);
  const other = await makeDb(page, { rows: 0 });
  const url = `databases/${db.id}`;
  const { schema } = await rowsOf(page, db.id);
  await api(page, "PATCH", url, { properties: schema.properties.filter(p => p.id !== "estimate") });
  const entry = (await api(page, "GET", url + "/property-history"))[0];
  const path = url + "/property-history/" + entry.id + "/restore";
  await api(page, "PATCH", "pages/" + db.rows[0].id, { parentId: other.id });
  expect((await page.request.post("/api/" + path)).status()).toBe(400);
  expect((await rowsOf(page, db.id)).schema.properties.some(p => p.id === "estimate")).toBe(false);
  expect((await rowsOf(page, other.id)).rows[0].props.estimate).toBeUndefined();
  await api(page, "PATCH", "pages/" + db.rows[0].id, { parentId: db.id });
  await api(page, "POST", path);
  expect((await rowsOf(page, db.id)).rows.find(r => r.id === db.rows[0].id)?.props.estimate).toBe(3);
});
