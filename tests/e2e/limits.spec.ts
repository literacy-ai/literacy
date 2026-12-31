import { test, expect } from "@playwright/test";
import { BASE, attachServerOutputOnFailure, call, ok, signIn, startFresh, type Srv } from "./fresh";

attachServerOutputOnFailure();

test.describe("configured code and import limits", () => {
  let server: Srv;
  test.beforeAll(async () => { server = await startFresh(); });
  test.afterAll(async () => { await server?.stop(); });

  test("agent page ids cannot traverse the internal API path", async () => {
    const owner = await signIn({ name: "Traversal owner" });
    const page = await ok(owner, "POST", "/api/pages", { title: "Traversal target" });
    expect((await call(owner, "GET", `/api/agent/pages/${page.id}`)).status).toBe(200);
    expect((await call(owner, "GET", `/api/agent/pages/x%2F..%2F..%2Fpages%2F${page.id}`)).status).toBe(404);
    expect((await call(owner, "GET", "/api/agent/pages/x%2F..%2F..%2F..%2Fauth%2Fme")).status).toBe(404);
  });

  test("schema changes do not rewrite rows hidden from the editor", async () => {
    const owner = await signIn({ name: "Schema owner" });
    const editor = await signIn({ name: "Schema editor" });
    const db = await ok(owner, "POST", "/api/pages", { title: "Hidden rows database", kind: "database" });
    const title = { id: "title", name: "Name", type: "text" };
    const cost = { id: "cost", name: "Cost", type: "number" };
    await ok(owner, "PATCH", `/api/databases/${db.id}`, { properties: [title, cost] });
    const row = await ok(owner, "POST", `/api/databases/${db.id}/rows`, { title: "Narrow", props: { cost: 2 } });
    await ok(owner, "PUT", `/api/pages/${row.id}/sharing/general`, { level: "none" });
    expect((await call(editor, "GET", `/api/pages/${row.id}`)).status).toBe(404);
    const patch = await call(editor, "PATCH", `/api/databases/${db.id}`, { properties: [title] });
    expect(patch.status).toBe(400);
    expect(patch.json.error).toMatch(/hidden from you/);
    expect((await ok(owner, "GET", `/api/pages/${row.id}`)).page.props.cost).toBe(2);
  });

  test("CSV imports stop at the row limit", async () => {
    const owner = await signIn({ name: "Import rows" });
    const csv = "Name\n" + "row\n".repeat(50_001);
    const form = new FormData();
    form.set("file", new Blob([csv], { type: "text/csv" }), "rows.csv");
    const res = await fetch(BASE + "/api/import", { method: "POST", headers: { cookie: owner.cookie }, body: form });
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(413);
    expect(body.error).toMatch(/50,000/);
  });

  test("link previews have a per-user request limit and bounded URLs", async () => {
    const owner = await signIn({ name: "Preview limit" });
    const preview = (url: string) => call(owner, "GET", `/api/link-preview?url=${encodeURIComponent(url)}`);
    const long = "https://example.org/" + "a".repeat(4100);
    expect((await preview(long)).status).toBe(400);
    for (let i = 0; i < 60; i++) expect((await preview(`https://127.0.0.1/${i}`)).status).toBe(200);
    expect((await preview("https://127.0.0.1/over")).status).toBe(429);
  });
});

test.describe("published pages' limits", () => {
  let server: Srv;
  test.beforeAll(async () => { server = await startFresh({ PUBLISH_PAGES_PER_MINUTE: "5", PUBLISH_FILES_PER_MINUTE: "4" }); });
  test.afterAll(async () => { await server?.stop(); });

  test("each visitor gets a few pages and files a minute, then 429; unknown pages count too", async () => {
    const owner = await signIn({ name: "Publisher" });
    const page = await ok(owner, "POST", "/api/pages", { title: "Public notes" });
    const form = new FormData();
    form.set("file", new Blob([Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64")], { type: "image/png" }), "dot.png");
    const up = await fetch(`${BASE}/api/uploads?pageId=${page.id}`, { method: "POST", headers: { cookie: owner.cookie }, body: form });
    expect(up.status, await up.clone().text()).toBe(200);
    const image = (await up.json()).url as string;
    await ok(owner, "PATCH", `/api/pages/${page.id}`, { icon: image });
    await ok(owner, "PUT", `/api/pages/${page.id}/publish`, {});

    const get = (path: string) => fetch(BASE + path);
    const pages = [];
    for (let i = 0; i < 4; i++) pages.push((await get(`/api/public/pages/${page.id}`)).status);
    // A made-up page uses up a try as well, so guessing addresses is as slow as reading.
    pages.push((await get("/api/public/pages/zzzzzzzzzzzzzzzz")).status);
    const over = await get(`/api/public/pages/${page.id}`);
    expect([...pages, over.status]).toEqual([200, 200, 200, 200, 404, 429]);
    expect(over.headers.get("retry-after")).toBe("60");
    // Signed in changes nothing: the limit is per visitor address.
    expect((await call(owner, "GET", `/api/public/pages/${page.id}`)).status).toBe(429);

    const file = `/p/${page.id}/f/${image.split("/").pop()}`;
    const files = [];
    for (let i = 0; i < 5; i++) files.push((await get(file)).status);
    expect(files).toEqual([200, 200, 200, 200, 429]);
  });
});
