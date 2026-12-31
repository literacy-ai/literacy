// An assignment notification names the row's database only to people who can see the database.
// A row can be shared on its own; its private database's name must not reach that reader.
import type { Browser, Page } from "@playwright/test";
import { test, expect, signIn, apiPage, pageErrors } from "./fixtures";

type Item = { type: string; page: { id: string; path: string }; meta: Record<string, unknown> };

let n = 0;
const tag = () => `${Date.now().toString(36).slice(-5)}${(n++).toString(36)}`;

async function person(browser: Browser, first: string) {
  const t = tag();
  const name = `${first} ${t}`;
  const page = await signIn(browser, name);
  const me = (await (await page.request.get("/auth/me")).json()).user as { id: string };
  return { page, me, name, t };
}

async function assigned(page: Page, rowId: string): Promise<Item> {
  let found: Item | undefined;
  await expect
    .poll(
      async () => {
        const r = await page.request.get("/api/inbox?view=all");
        expect(r.ok(), await r.text()).toBeTruthy();
        found = ((await r.json()).items as Item[]).find((i) => i.type === "assigned" && i.page.id === rowId);
        return !!found;
      },
      { timeout: 15_000 },
    )
    .toBe(true);
  return found!;
}

test("an assignment on a row shared without its private database does not reveal the database", async ({ browser }) => {
  const maya = await person(browser, "Maya");
  const bob = await person(browser, "Bob");
  const sam = await person(browser, "Sam");
  const dbTitle = `Secret roadmap ${maya.t}`;
  const dbp = await apiPage(maya.page, { title: dbTitle, kind: "database", isPrivate: true });
  const db = await (await maya.page.request.get(`/api/databases/${dbp.id}`)).json();
  const patch = await maya.page.request.patch(`/api/databases/${dbp.id}`, {
    data: { properties: [...db.schema.properties, { id: "owner", name: "Owner", type: "person" }] },
  });
  expect(patch.ok(), await patch.text()).toBeTruthy();
  const row = await (await maya.page.request.post(`/api/databases/${dbp.id}/rows`, { data: { title: `Task ${maya.t}` } })).json();

  // Bob: only the row, view only. Sam: the whole database.
  const shareRow = await maya.page.request.post(`/api/pages/${row.id}/sharing/invite`, { data: { people: [{ userId: bob.me.id }], level: "view" } });
  expect(shareRow.ok(), await shareRow.text()).toBeTruthy();
  const shareDb = await maya.page.request.post(`/api/pages/${dbp.id}/sharing/invite`, { data: { people: [{ userId: sam.me.id }], level: "view" } });
  expect(shareDb.ok(), await shareDb.text()).toBeTruthy();
  expect([403, 404]).toContain((await bob.page.request.get(`/api/pages/${dbp.id}`)).status());

  const assign = await maya.page.request.patch(`/api/pages/${row.id}`, { data: { props: { owner: [bob.me.id, sam.me.id] } } });
  expect(assign.ok(), await assign.text()).toBeTruthy();

  // Bob sees the property (he can read the row's properties) but not the database.
  const forBob = await assigned(bob.page, row.id);
  expect(forBob.meta.property).toBe("Owner");
  expect(forBob.meta).not.toHaveProperty("database");
  expect(JSON.stringify(forBob)).not.toContain(dbTitle);

  // Sam can see the database: he gets its name.
  const forSam = await assigned(sam.page, row.id);
  expect(forSam.meta).toMatchObject({ property: "Owner", database: dbTitle });

  // The inbox still reads well without the name.
  await bob.page.locator(".lit-sidebar .lit-inbox-btn").click();
  const item = bob.page.locator(".lit-inbox-panel .lit-inbox-item", { hasText: "assigned you to" }).first();
  await expect(item.locator(".lit-inbox-prop")).toContainText("Owner");
  await expect(item.locator(".lit-inbox-prop")).toContainText("in a database");
  await expect(item).not.toContainText(dbTitle);

  // Decided when listing: once Bob may see the database, the same notification names it (as it is now).
  const later = await maya.page.request.post(`/api/pages/${dbp.id}/sharing/invite`, { data: { people: [{ userId: bob.me.id }], level: "view" } });
  expect(later.ok(), await later.text()).toBeTruthy();
  expect((await assigned(bob.page, row.id)).meta.database).toBe(dbTitle);

  for (const p of [maya, bob, sam]) expect(pageErrors(p.page), `browser errors for ${p.name}`).toEqual([]);
  for (const p of [maya, bob, sam]) await p.page.context().close();
});
