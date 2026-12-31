import { test, expect } from "@playwright/test";
import { BASE, DB, E2E, PEER, call, ok, signIn, startFresh, startPeer } from "./fresh";
import { query } from "./pg";

const personal = { AUTO_JOIN_WORKSPACE: "", DEV_LOGIN: "", DIST_DIR: `e2e-runs/${E2E}/dist` };

test("a fresh personal install opens one owner automatically and preserves the profile and page @smoke", async ({ page, browser }) => {
  const server = await startFresh(personal);
  const other = await browser.newPage();
  try {
    expect(await ok(null, "GET", "/auth/config")).toMatchObject({ autoLogin: true, devLogin: false, oidc: null, demo: false });
    expect(await ok(null, "GET", "/auth/me")).toEqual({ user: null, autoLogin: true });
    expect((await call(null, "POST", "/auth/dev", { name: "Another account" })).status).toBe(404);
    expect((await call(null, "POST", "/auth/local", {}, { origin: "https://unrelated.example" })).status).toBe(403);
    expect(await query(DB, "SELECT id FROM users")).toEqual([]);
    await Promise.all([page, other].map(async p => {
      await p.goto(BASE);
      await expect(p.locator(".lit-sidebar")).toBeVisible();
      await expect(p.locator(".lit-login")).toHaveCount(0);
    }));
    const boot = await (await page.request.get(BASE + "/api/bootstrap")).json();
    expect(boot).toMatchObject({ role: "owner", workspace: { name: "My workspace" } });
    expect(boot).not.toHaveProperty("backups");
    expect(boot.workspaces).toHaveLength(1);
    expect(await query(DB, "SELECT id FROM users")).toEqual([{ id: boot.user.id }]);
    expect((await (await other.request.get(BASE + "/auth/me")).json()).user.id).toBe(boot.user.id);
    await page.locator(".lit-sidebar .lit-workspace").click();
    const menu = page.locator(".lit-ws-menu");
    await expect(menu.getByText("Log out")).toHaveCount(0);
    await menu.getByRole("button", { name: "Settings" }).click();
    const settings = page.locator(".lit-ws-settings");
    await settings.getByRole("tab", { name: boot.user.name, exact: true }).click();
    await expect(settings.getByText("Automatic sign-in")).toBeVisible();
    await expect(settings.getByText("Delete my account")).toHaveCount(0);
    const input = settings.locator("input[name=preferred-name]");
    await input.fill("דנה");
    await input.press("Enter");
    await expect(settings.getByRole("tab", { name: "דנה", exact: true })).toBeVisible();
    const note = await (await page.request.post(BASE + "/api/pages", { data: { title: "Private draft", isPrivate: true } })).json();
    await page.context().clearCookies();
    await page.goto(BASE + "/p/" + note.id);
    await expect(page.locator(".lit-title")).toHaveValue("Private draft");
    expect(await (await page.request.get(BASE + "/auth/me")).json()).toMatchObject({ user: { id: boot.user.id, name: "דנה" } });
  } finally {
    await other.close();
    await server.stop();
  }
});

for (const count of [1, 2]) {
  test(`an existing server switched to personal use with ${count} account(s) preserves ownership without guessing`, async ({ page }) => {
    const old = await startFresh({ AUTO_JOIN_WORKSPACE: "" });
    const first = await signIn({ name: "Existing" });
    const note = await ok(first, "POST", "/api/pages", { title: "Kept notes", isPrivate: true });
    if (count === 2) await signIn({ name: "Other" });
    await old.stop();
    const server = await startPeer(personal);
    try {
      await page.goto(PEER + "/p/" + note.id);
      if (count === 2) {
        const name = page.getByPlaceholder("Your name or email");
        await expect(name).toBeVisible();
        expect((await page.request.post(PEER + "/auth/local")).status()).toBe(404);
        await name.fill("Existing");
        await name.press("Enter");
      }
      await expect(page.locator(".lit-title")).toHaveValue("Kept notes");
      expect(await (await page.request.get(PEER + "/auth/me")).json()).toMatchObject({ user: { id: first.user.id }, autoLogin: count === 1 });
      expect(await query(DB, "SELECT id FROM users")).toHaveLength(count);
    } finally {
      await server.stop();
    }
  });
}
