import { test, expect, signIn, uniq, apiPage, editor } from "./fixtures";

test.describe("presence and offline", () => {

  test("the top bar says Offline while the connection is lost, and clears when it is back", { tag: "@browsers" }, async ({ browser }) => {
    const me = await signIn(browser, "Otto Offline");
    const p = await apiPage(me, { title: uniq("Offline page") });
    await me.goto(`/p/${p.id}`);
    const ed = await editor(me);
    const chip = me.locator(".lit-topbar .lit-offline");
    // Connected: nothing shown, also not while the page was connecting.
    await me.waitForTimeout(3000);
    await expect(chip).toHaveCount(0);

    await me.context().setOffline(true);
    await expect(chip).toBeVisible();
    await expect(chip).toHaveText("Offline");
    await expect(chip).toHaveAttribute("title", /Keep this tab open/);
    // Typing still works offline.
    await ed.click();
    await me.keyboard.type("Written offline");

    await me.context().setOffline(false);
    await expect(chip).toHaveCount(0, { timeout: 20_000 });
    // And what was typed reaches the server.
    await expect
      .poll(async () => JSON.stringify(await (await me.request.get(`/api/pages/${p.id}/markdown`)).text()), { timeout: 20_000 })
      .toContain("Written offline");
    await me.context().close();
  });

  test("pending edits survive idle eviction and a confirmed refresh @smoke", { tag: "@browsers" }, async ({ browser }) => {
    const me = await signIn(browser, "Draft Writer");
    const p = await apiPage(me, { title: uniq("Interrupted edit") });
    // Keep HTTP working while simulating a lost editing connection.
    let block = false;
    await me.routeWebSocket(/\/collab/, ws => {
      const server = ws.connectToServer();
      ws.onMessage(message => { if (!block) server.send(message); });
    });
    await me.goto(`/p/${p.id}`);
    const ed = await editor(me);
    await ed.click();
    block = true;
    await me.keyboard.type("Recover this draft");
    const chip = me.locator(".lit-topbar .lit-offline");
    await expect(chip).toHaveText("Unsynced edits");
    await me.locator(".lit-sidebar .lit-workspace").click();
    await me.getByText("Log out", { exact: true }).click();
    const warning = me.getByRole("alertdialog");
    await expect(warning).toContainText("discard unsynced edits");
    await warning.getByRole("button", { name: "Cancel" }).click();
    await expect(warning).toHaveCount(0);
    await me.keyboard.press("Escape");
    await me.locator(".lit-tree-item", { hasText: "Welcome to Literacy" }).first().click();
    await expect(ed).toHaveCount(0);
    const held = await me.evaluate(() => {
      const collab = (window as any).literacyDebug.collab;
      collab.sweep(Date.now() + 600_000);
      return collab.stats().docs.map((d: { pageId: string }) => d.pageId);
    });
    expect(held).toContain(p.id);
    block = false;
    me.once("dialog", dialog => dialog.accept());
    await me.goto(`/p/${p.id}`);
    await expect(await editor(me)).toContainText("Recover this draft");
    await expect.poll(async () => (await me.request.get(`/api/pages/${p.id}/markdown`)).text()).toContain("Recover this draft");
    await expect(chip).toHaveCount(0);
    await me.context().close();
  });

  test("a revoked session keeps unsynced edits for the same account only", { tag: "@browsers" }, async ({ browser }) => {
    const name = uniq("Draft owner");
    const page = await signIn(browser, name);
    const otherDevice = await signIn(browser, name);
    const p = await apiPage(page, { title: uniq("Private draft"), isPrivate: true });
    let hold = false;
    await page.routeWebSocket(/\/collab/, ws => {
      const server = ws.connectToServer();
      ws.onMessage(message => { if (!hold) server.send(message); });
    });
    await page.goto(`/p/${p.id}`);
    await (await editor(page)).click();
    hold = true;
    const draft = "Interrupted by session expiry";
    await page.keyboard.type(draft);
    await expect(page.locator(".lit-topbar .lit-offline")).toHaveText("Unsynced edits");
    expect((await otherDevice.request.post("/api/account/logout-all")).ok()).toBeTruthy();
    await expect(page.locator(".lit-login")).toBeVisible();
    expect(await (await otherDevice.request.get(`/api/pages/${p.id}/markdown`)).text()).not.toContain(draft);
    hold = false;

    const login = async (as: string) => {
      await page.getByPlaceholder("Your name or email").fill(as);
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      await expect(page.locator(".lit-sidebar")).toBeVisible();
    };
    await login(uniq("Other account"));
    await expect(page.locator(".lit-sidebar")).not.toContainText(p.title);
    await expect(page.locator("body")).not.toContainText(draft);
    await page.locator(".lit-sidebar .lit-workspace").click();
    await page.getByText("Log out", { exact: true }).click();
    await expect(page.locator(".lit-login")).toBeVisible();

    await login(name);
    await page.goto(`/p/${p.id}`);
    await expect(await editor(page)).toContainText(draft);
    await expect.poll(async () => (await otherDevice.request.get(`/api/pages/${p.id}/markdown`)).text()).toContain(draft);
    await otherDevice.context().close();
    await page.context().close();
  });
});
