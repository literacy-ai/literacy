import { test, expect, signIn, pageErrors, uniq, newPage, editor, docText, openPageMenu } from "./fixtures";
import type { Page } from "@playwright/test";

async function openHistory(page: Page) {
  const menu = await openPageMenu(page);
  await menu.locator(".lit-menu-item", { hasText: "Version history" }).click();
  const dialog = page.locator(".lit-history");
  await expect(dialog).toBeVisible();
  return dialog;
}

test.describe("page history", () => {
  test("restore brings back an older version, live for others, and the restore can be undone @smoke", async ({ browser }) => {
    const a = await signIn(browser, "Alice History");
    const b = await signIn(browser, "Bob History");
    const p = await newPage(a, { title: uniq("Versioned") });
    const edA = await editor(a);
    await edA.click();
    await a.keyboard.type("Version one.");
    await a.waitForTimeout(1800); // first save takes a snapshot
    await a.keyboard.type(" Then version two.");
    await a.waitForTimeout(1800);

    await b.goto(`/p/${p.id}`);
    const edB = await editor(b);
    await expect.poll(() => docText(edB)).toContain("Then version two.");

    let dialog = await openHistory(a);
    const versions = dialog.locator(".lit-history-item");
    await expect(versions).toHaveCount(1);
    await expect(versions.first()).toContainText("Alice History");
    // Named "Version history" (not "Page history"), versions under their day, with the editor's avatar.
    await expect(dialog).toHaveAttribute("aria-label", "Version history");
    await expect(dialog.locator(".lit-panel-title")).toHaveText("Version history");
    await expect(dialog.locator(".lit-history-day")).toHaveText(["Today"]);
    await expect(versions.first().locator(".lit-avatar")).toHaveText("A");
    await expect(versions.first().locator(".lit-history-time")).toHaveText(/^\d{1,2}:\d{2}/);
    await expect(dialog.locator(".lit-history-text")).toHaveText("Version one.");
    await expect(dialog.locator(".lit-history-preview .bn-editor")).toHaveAttribute("contenteditable", "false");
    await dialog.getByRole("button", { name: "Restore", exact: true }).click();
    await expect(a.locator(".lit-toast", { hasText: "Version restored" })).toBeVisible();
    await expect(dialog).toHaveCount(0);

    // Both editors update in place.
    await expect.poll(() => docText(edA)).toBe("Version one.");
    await expect.poll(() => docText(edB)).toBe("Version one.");

    // The version before the restore was kept, so the restore can be undone.
    dialog = await openHistory(a);
    await expect(versions).toHaveCount(2);
    await expect(dialog.locator(".lit-history-text")).toContainText("Then version two.");
    await dialog.getByRole("button", { name: "Restore", exact: true }).click();
    await expect.poll(() => docText(edB)).toContain("Then version two.");

    // Picking another version in the list previews it.
    dialog = await openHistory(a);
    await versions.last().click();
    await expect(versions.last()).toHaveClass(/lit-active/);
    await expect(dialog.locator(".lit-history-text")).toHaveText("Version one.");
    await a.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);

    // Survives a reload.
    await b.reload();
    await expect.poll(async () => docText(await editor(b))).toContain("Then version two.");
    for (const pg of [a, b]) {
      expect(pageErrors(pg)).toEqual([]);
      await pg.context().close();
    }
  });

  test("Changes compares adjacent saved versions on demand and returns to the selected preview", async ({ user: page }) => {
    const p = await newPage(page, { title: uniq("Changes") });
    // Keep a stable block ID across three edits without waiting through the snapshot interval.
    const days = ["Friday", "Tuesday", "Monday"];
    const versions = days.map((day, i) => ({
      id: day, createdAt: Date.now() - i * 600_000, author: "Editor", preview: `Launch on ${day}.`,
    }));
    const requests: string[] = [];
    const path = `**/api/pages/${p.id}/history`;
    await page.route(path, route => route.fulfill({ json: versions }));
    await page.route(`${path}/*`, route => {
      const id = new URL(route.request().url()).pathname.split("/").pop()!;
      const version = versions.find(v => v.id === id)!;
      requests.push(id);
      const blocks = [{ id: "launch", type: "paragraph", content: [{ type: "text", text: version.preview, styles: {} }], children: [] }];
      return route.fulfill({ json: { ...version, blocks } });
    });

    const dialog = await openHistory(page);
    const preview = dialog.locator(".lit-history-preview");
    const items = dialog.locator(".lit-history-item");
    await expect(preview).toContainText("Launch on Friday.");
    expect(requests).toEqual(["Friday"]);
    await dialog.getByRole("button", { name: "Changes", exact: true }).click();
    await expect(preview.locator("del")).toHaveText("Tuesday");
    await expect(preview.locator("ins")).toHaveText("Friday");
    await dialog.getByLabel("Compare from").selectOption("Monday");
    await expect(preview.locator("del")).toHaveText("Monday");
    await expect(preview.locator("ins")).toHaveText("Friday");
    await items.nth(1).click();
    await expect(preview.locator("del")).toHaveText("Monday");
    await expect(preview.locator("ins")).toHaveText("Tuesday");
    await items.last().click();
    await expect(dialog).toContainText("No earlier version");
    await expect(preview.locator("ins, del")).toHaveCount(0);
    await items.nth(1).click();
    await dialog.getByRole("button", { name: "Preview", exact: true }).click();
    await expect(preview.locator(".bn-editor")).toHaveText("Launch on Tuesday.");
    expect(requests).toEqual(days);
  });

  test("a version's content needs edit access to the page, and its own page", async ({ browser }) => {
    const a = await signIn(browser, "Ann Versions");
    const p = await newPage(a, { title: uniq("Guarded"), isPrivate: true });
    const other = await newPage(a, { title: uniq("Other page") });
    await a.goto(`/p/${p.id}`);
    const ed = await editor(a);
    await ed.click();
    await a.keyboard.type("Secret draft");
    await a.waitForTimeout(1800);
    const list = await (await a.request.get(`/api/pages/${p.id}/history`)).json();
    expect(list).toHaveLength(1);
    expect(list[0].by.name).toBe("Ann Versions");
    const own = await a.request.get(`/api/pages/${p.id}/history/${list[0].id}`);
    expect(own.status()).toBe(200);
    // (What the blocks hold is checked through the preview above; the first version may be
    // saved before or after the typing.)
    expect((await own.json()).blocks[0].type).toBe("paragraph");
    // Not through another page's address.
    expect((await a.request.get(`/api/pages/${other.id}/history/${list[0].id}`)).status()).toBe(404);
    // Someone who cannot see the private page gets nothing.
    const b = await signIn(browser, "Bo Versions");
    expect((await b.request.get(`/api/pages/${p.id}/history/${list[0].id}`)).status()).toBe(404);
    for (const pg of [a, b]) await pg.context().close();
  });
});
