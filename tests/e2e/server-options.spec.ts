// Server settings that turn features off (server/serverOptions.ts), on any server, and the
// public demo's own limits.
import { test, expect } from "@playwright/test";
import { DB, BASE, attachServerOutputOnFailure, call, ok, signIn, startFresh, type Srv, type Who } from "./fresh";
import { query } from "./pg";

attachServerOutputOnFailure();
let srv: Srv | null = null;
test.afterEach(async () => {
  await srv?.stop();
  srv = null;
});

test("PUBLISHING, UPLOADS, INVITES and MAX_WORKSPACES_PER_USER apply to everyone", async () => {
  srv = await startFresh({ AUTO_JOIN_WORKSPACE: "", PUBLISHING: "false", UPLOADS: "false", INVITES: "false", MAX_WORKSPACES_PER_USER: "1" });
  const ann = await signIn({ name: "Ann" });
  const bob = await signIn({ name: "Bob" });
  const boot = await ok(ann, "GET", "/api/bootstrap");
  expect(boot).toMatchObject({ invites: false, uploads: false });
  const ws = boot.workspace.id;
  const page = await ok(ann, "POST", "/api/pages", { title: "Notes" });

  const upload = await fetch(BASE + "/api/uploads", { method: "POST", headers: { cookie: ann.cookie }, body: new FormData() });
  expect(upload.status).toBe(403);
  expect((await call(ann, "POST", "/api/import", {})).status).toBe(403);
  expect((await call(ann, "PUT", `/api/pages/${page.id}/publish`, {})).status).toBeGreaterThanOrEqual(400);
  expect((await call(ann, "POST", `/api/workspaces/${ws}/invites`, { emails: ["bob@example.com"], role: "member" })).status).toBe(403);
  expect((await call(ann, "PUT", `/api/workspaces/${ws}/invite-link`, { enabled: true })).status).toBe(403);
  expect((await call(ann, "POST", `/api/pages/${page.id}/sharing/invite`, { people: [{ userId: bob.user.id }] })).status).toBe(403);
  const second = await call(ann, "POST", "/api/workspaces", { name: "Second" });
  expect(second.status).toBe(400);
  expect(second.json.error).toContain("one workspace");
});

test("a demo sandbox stops at the page limit, and the demo at its sandbox limit", async () => {
  srv = await startFresh({ DEMO_MODE: "true", AUTO_JOIN_WORKSPACE: "", MAX_PAGES_PER_WORKSPACE: "29", DEMO_MAX_SANDBOXES: "1" });
  const start = await fetch(BASE + "/auth/demo", { method: "POST" });
  expect(start.status).toBe(200);
  const cookie = start.headers.getSetCookie().map((c) => c.split(";")[0]).find((c) => c.startsWith("lit_session="))!;
  const guest: Who = { cookie, user: (await start.json()).user };
  const ws = (await ok(guest, "GET", "/api/bootstrap")).workspace.id;
  expect(await query(DB, "SELECT COUNT(*)::int AS n FROM pages WHERE workspace_id = $1", [ws])).toEqual([{ n: 27 }]);

  const one = await ok(guest, "POST", "/api/pages", { title: "One" });
  await ok(guest, "POST", "/api/pages", { title: "Two" });
  for (const [method, url, body] of [
    ["POST", "/api/pages", { title: "Three" }],
    ["POST", "/api/agent/pages", { title: "From an agent" }],
    ["POST", "/api/pages/bulk/duplicate", { ids: [one.id] }],
  ] as const) {
    const r = await call(guest, method, url, body);
    expect(r.status, `${url}: ${r.text}`).toBe(429);
    expect(r.json.error).toBe("This workspace has reached its page limit.");
  }
  expect(await query(DB, "SELECT COUNT(*)::int AS n FROM pages WHERE workspace_id = $1", [ws])).toEqual([{ n: 29 }]);

  const busy = await fetch(BASE + "/auth/demo", { method: "POST" });
  expect(busy.status).toBe(503);
  expect((await busy.json()).error).toContain("busy");
});
