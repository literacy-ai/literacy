import type { Page } from "@playwright/test";
import { test, expect, apiPage, signIn, uniq } from "./fixtures";

async function setup(page: Page) {
  const target = await apiPage(page, { title: uniq("Projects"), kind: "database" });
  const rows = [];
  for (const title of ["Project Alpha", "Project Beta", "Private project"]) rows.push(await apiPage(page, { parentId: target.id, title }));
  const db = await apiPage(page, { title: uniq("Tasks"), kind: "database" });
  const properties = [
    { id: "title", name: "Name", type: "text" },
    { id: "project", name: "Project", type: "relation", relationDatabaseId: target.id },
    { id: "owner", name: "Owner", type: "person" },
  ];
  const url = `/api/databases/${db.id}`;
  const save = (limitOne: boolean) => page.request.patch(url, { data: { properties: properties.map(p => ({ ...p, limitOne })) } });
  expect((await save(false)).ok()).toBe(true);
  const task = await apiPage(page, { parentId: db.id, title: "Write proposal" });
  const read = async () => (await page.request.get(url)).json();
  return { target, rows, db, task, url, save, read };
}

test("one-page and one-person pickers replace the selection and respect target row access", async ({ user, browser }) => {
  const { target, rows, db, read } = await setup(user);
  const secret = await apiPage(user, { kind: "database", title: uniq("Private list"), isPrivate: true });
  const hidden = await user.request.put(`/api/pages/${rows[2].id}/sharing/general`, { data: { level: "none" } });
  expect(hidden.ok(), await hidden.text()).toBe(true);
  const page = await signIn(browser, uniq("Link editor"));
  try {
    const visible = await (await page.request.get(`/api/databases/${target.id}`)).json();
    expect(visible.rows.map((r: any) => r.id)).toEqual([rows[0].id, rows[1].id]);
    const properties = (await read()).schema.properties.map((p: any) => p.type === "relation" ? { ...p, relationDatabaseId: secret.id } : p);
    const denied = await page.request.patch(`/api/databases/${db.id}`, { data: { properties } });
    expect(denied.status()).toBe(400);
    await page.goto(`/p/${db.id}`);
    for (const [title, label] of [["Project", "page"], ["Owner", "person"]]) {
      await page.locator(".lit-db-th", { hasText: title }).click();
      await page.getByText("Edit property", { exact: true }).click();
      await page.getByRole("switch", { name: "Limit to one " + label }).click();
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
    }
    await expect.poll(async () => (await read()).schema.properties.filter((p: any) => p.limitOne).length).toBe(2);
    const project = page.locator('[data-cell$=":project"]');
    await project.click({ position: { x: 2, y: 4 } });
    const picker = page.locator(".lit-db-picker");
    await expect(picker.locator(".lit-db-pickrow")).toHaveCount(2);
    await expect(picker).not.toContainText("Private project");
    await picker.getByText("Project Alpha").click();
    await picker.getByPlaceholder("Link or search a page...").fill("bEtA");
    await picker.getByText("Project Beta").click();
    await page.keyboard.press("Escape");
    await page.locator('[data-cell$=":owner"]').click();
    await picker.locator(".lit-db-pickrow").first().click();
    await picker.locator(".lit-db-pickrow").nth(1).click();
    await page.keyboard.press("Escape");
    await expect.poll(async () => (await read()).rows[0].props).toEqual({ project: [rows[1].id], owner: [expect.any(String)] });
    await page.reload();
    await expect(project).toHaveText(/Project Beta/);
    await expect(page.locator('[data-cell$=":owner"] .lit-db-person')).toHaveCount(1);
    await user.request.put(`/api/pages/${rows[1].id}/sharing/general`, { data: { level: "none" } });
    await expect(project).toContainText("Unavailable page");
    await expect(project).not.toContainText("Project Beta");
    await project.click({ position: { x: 2, y: 4 } });
    await expect(picker.getByText("Project Alpha")).toBeVisible();
    const revoke = await user.request.put(`/api/pages/${target.id}/sharing/general`, { data: { level: "none" } });
    expect(revoke.ok()).toBe(true);
    await expect(picker.getByText("No pages found")).toBeVisible();
    await expect(picker).not.toContainText("Project Alpha");
  } finally {
    await page.context().close();
  }
});

test("limits never truncate data and reject conflicting writes atomically", async ({ user: page }) => {
  const { rows, db, task, url, save, read } = await setup(page);
  const path = `/api/pages/${task.id}`;
  const project = rows.slice(0, 2).map(r => r.id);
  const props = { project };
  expect((await page.request.patch(path, { data: { props } })).ok()).toBe(true);
  expect((await save(true)).status()).toBe(400);
  expect((await read()).rows[0].props).toEqual(props);
  expect((await page.request.patch(path, { data: { props: { project: [] } } })).ok()).toBe(true);
  expect((await save(true)).ok()).toBe(true);
  expect((await page.request.patch(path, { data: { props } })).status()).toBe(400);
  expect((await page.request.post("/api/pages", { data: { parentId: db.id, props } })).status()).toBe(400);
  expect((await page.request.post(url + "/rows", { data: { props: { owner: ["a", "b"] } } })).status()).toBe(400);
  const loose = await apiPage(page, { title: "Outside", props });
  expect((await page.request.post(`/api/pages/${loose.id}/move`, { data: { parentId: db.id } })).status()).toBe(400);
  const second = await apiPage(page, { parentId: db.id, title: "Other" });
  const batch = [{ id: task.id, title: "Wrong" }, { id: second.id, props }];
  expect((await page.request.patch(url + "/rows", { data: { rows: batch } })).status()).toBe(400);
  const agent = await page.request.post(`/api/agent/databases/${db.id}/rows`, {
    data: { rows: [{ title: "First" }, { title: "Wrong", properties: { Project: project } }] },
  });
  expect(agent.status(), await agent.text()).toBe(400);
  expect((await read()).rows.map((r: any) => r.title)).toEqual([task.title, second.title]);
  expect((await save(false)).ok()).toBe(true);
  expect((await page.request.patch(path, { data: { props } })).ok()).toBe(true);
});

test("a new limit and a concurrent multi-page write cannot both commit", async ({ user: page }) => {
  const { rows, task, save, read } = await setup(page);
  const project = rows.slice(0, 2).map((r) => r.id);
  const responses = await Promise.all([
    save(true),
    page.request.patch(`/api/pages/${task.id}`, { data: { props: { project } } }),
  ]);
  expect(responses.map((r) => r.status()).sort()).toEqual([200, 400]);
  const result = await read();
  expect(result.rows[0].props.project).toEqual(result.schema.properties[1].limitOne ? undefined : project);
});
