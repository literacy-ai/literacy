import { apiPage, editor, expect, test, uniq } from "./fixtures";

test.describe("Server connection", () => {
  test("retry /api/bootstrap without reloading the window", async ({ page }) => {
    expect((await page.request.post("/auth/dev", { data: { name: uniq("Reader") } })).ok()).toBeTruthy();
    await page.route("**/api/bootstrap", route => route.fulfill({ status: 503 }));
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Couldn’t reach Literacy" })).toBeVisible();
    await expect(page.getByPlaceholder("Your name or email")).toHaveCount(0);
    await page.evaluate(() => { document.body.dataset.started = "once"; });
    await page.unroute("**/api/bootstrap");
    await page.getByRole("button", { name: "Retry" }).click();
    await expect(page.locator(".lit-sidebar")).toBeVisible();
    await expect(page.locator("body")).toHaveAttribute("data-started", "once");
  });

  test("a failed page load can retry, a failed refresh keeps the editor, and a 404 hides it", async ({ page }) => {
    expect((await page.request.post("/auth/dev", { data: { name: uniq("Writer") } })).ok()).toBeTruthy();
    const { id } = await apiPage(page, { title: uniq("Draft") });
    let refresh: () => void;
    await page.routeWebSocket(/\/events$/, ws => {
      refresh = () => ws.send(JSON.stringify({ type: "page", id }));
    });
    let status = 503;
    let failed = 0;
    await page.route(`**/api/pages/${id}`, route => {
      if (!status) return route.continue();
      failed++;
      return route.fulfill({ status });
    });
    await page.goto(`/p/${id}`);
    await expect(page.getByRole("alert")).toContainText("Couldn’t load page details.");
    await expect(page.locator(".lit-sidebar")).toBeVisible();
    const original = await (await editor(page)).elementHandle();
    status = 0;
    const loaded = page.waitForResponse(r => r.url().endsWith(`/api/pages/${id}`) && r.ok());
    await page.getByRole("button", { name: "Retry" }).click();
    await loaded;
    await expect(page.getByRole("alert")).toHaveCount(0);
    expect(await original!.evaluate(el => el.isConnected)).toBe(true);
    status = 503;
    failed = 0;
    refresh!();
    await expect.poll(() => failed).toBe(2); // React Query retries a failed read once.
    await expect(page.locator(".lit-notfound")).toHaveCount(0);
    expect(await original!.evaluate(el => el.isConnected)).toBe(true);
    status = 404;
    refresh!();
    await expect(page.locator(".lit-notfound")).toBeVisible();
    await expect(page.locator(".bn-editor")).toHaveCount(0);
    status = 503;
    refresh!();
    await expect(page.getByRole("heading", { name: "Couldn’t reach Literacy" })).toBeVisible();
    await expect(page.locator(".bn-editor")).toHaveCount(0);
  });
});
