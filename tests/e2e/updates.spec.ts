import type { Locator, Page } from "@playwright/test";
import { pageRoute, editor, expect, newPage, test, uniq } from "./fixtures";

const versionURL = /\/version\.json(?:\?.*)?$/;
const reload = (page: Page) => page.getByRole("button", { name: "Reload to update", exact: true });

async function expectBesideSettings(indicator: Locator) {
  const settings = indicator.page().locator('.lit-sidebar-bottom > :is(.lit-update-badge, .lit-update-progress) + [aria-label="Settings"]');
  await expect(indicator).toBeInViewport({ ratio: 1 });
  await expect(settings).toBeInViewport({ ratio: 1 });
  const badge = (await indicator.boundingBox())!;
  const gear = (await settings.boundingBox())!;
  expect(badge.x + badge.width).toBeLessThanOrEqual(gear.x);
  expect(Math.abs(badge.y + badge.height / 2 - gear.y - gear.height / 2)).toBeLessThan(1);
}

async function currentVersion(page: Page) {
  const meta = page.locator('meta[name="literacy-version"]');
  await expect(meta).toHaveAttribute("content", /^[a-f0-9]{16}$/);
  return (await meta.getAttribute("content"))!;
}

async function offerUpdate(page: Page) {
  const current = await currentVersion(page);
  const version = (current.startsWith("0") ? "1" : "0") + current.slice(1);
  await page.route(versionURL, route => route.fulfill({ json: { version } }));
}

async function openAbout(page: Page) {
  await page.locator(".lit-sidebar-bottom").getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("tab", { name: "About", exact: true }).click();
  return settings;
}

async function manualCheck(page: Page) {
  const settings = await openAbout(page);
  const [response] = await Promise.all([
    page.waitForResponse(versionURL),
    settings.getByRole("button", { name: "Check for updates", exact: true }).click(),
  ]);
  expect(response.ok()).toBe(true);
  return { settings, response };
}

test("a manual update waits for a click, rechecks the build and reloads the same page", async ({ user: page }) => {
  const item = await newPage(page, { title: uniq("Release notes") });
  await editor(page);
  await expect(page.locator(".lit-tabs-bar")).toHaveCount(0);
  await offerUpdate(page);
  const url = page.url();
  const requests: string[] = [];
  page.on("request", request => {
    if (versionURL.test(request.url())) requests.push("version");
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) requests.push("document");
  });
  const { settings } = await manualCheck(page);
  await page.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);
  await expectBesideSettings(reload(page));
  expect(requests).toEqual(["version"]);
  await Promise.all([
    page.waitForEvent("framenavigated", frame => frame === page.mainFrame()),
    reload(page).click(),
  ]);
  await expect(page).toHaveURL(url);
  await expect(page.locator(".lit-title")).toHaveValue(item.title);
  expect(requests).toEqual(["version", "version", "document"]);
  await expect(reload(page)).toHaveCount(0);
});

test("returning to the app detects a new build but protects unsynced editor changes", async ({ user: page }) => {
  const queued: (() => void)[] = [];
  let hold = false;
  await page.routeWebSocket(/\/collab$/, ws => {
    const server = ws.connectToServer();
    ws.onMessage(message => {
      if (hold) queued.push(() => server.send(message));
      else server.send(message);
    });
  });
  await newPage(page, { title: uniq("Draft") });
  const ed = await editor(page);
  await ed.click();
  hold = true;
  await page.keyboard.type("Keep this edit");
  await expect(ed).toContainText("Keep this edit");
  await offerUpdate(page);
  await page.clock.setFixedTime(new Date(Date.now() + 60_000));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(reload(page)).toBeVisible();
  await expect(reload(page)).toBeDisabled();
  hold = false;
  for (const send of queued) send();
  await expect(reload(page)).toBeEnabled();
  await expect(ed).toContainText("Keep this edit");
});

test("a title edit started during the final update check prevents reload until saved", async ({ user: page }) => {
  const item = await newPage(page, { title: uniq("Before") });
  await editor(page);
  await offerUpdate(page);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(reload(page)).toBeEnabled();
  const check = Promise.withResolvers<void>();
  const patch = Promise.withResolvers<void>();
  const url = `/api/pages/${item.id}`;
  await page.route(versionURL, async route => {
    await check.promise;
    await route.fallback();
  });
  await page.route(url, async route => {
    if (route.request().method() === "PATCH") await patch.promise;
    await route.continue();
  });

  await Promise.all([page.waitForRequest(versionURL), reload(page).click()]);
  const sent = page.waitForRequest(req => req.method() === "PATCH" && new URL(req.url()).pathname === url);
  const title = uniq("Edited while checking");
  await page.locator(".lit-title").fill(title);
  check.resolve();
  await sent;
  await expect(reload(page)).toBeDisabled();
  await expect(page.locator(".lit-title")).toHaveValue(title);
  patch.resolve();
  await expect(reload(page)).toBeEnabled();
  await page.reload();
  await expect(page.locator(".lit-title")).toHaveValue(title);
});

async function desktop(page: Page, initial = "current", mode: "server" | "local" = "server") {
  await page.addInitScript(({ state, mode }) => {
    Object.defineProperty(navigator, "userAgent", { value: navigator.userAgent + " LiteracyDesktop/1" });
    const publish = () => {
      if (!document.documentElement) return;
      const upgraded = localStorage.getItem("test:upgraded");
      document.documentElement.dataset.localWorkspaces = "";
      if (mode === "local") document.documentElement.dataset.onDevice = "";
      document.documentElement.dataset.desktopVersion = upgraded ? "1.1.0" : "1.0.0";
      document.documentElement.dataset.desktopUpdate = upgraded ? "idle" : state;
      observer.disconnect();
    };
    const observer = new MutationObserver(publish);
    observer.observe(document, { childList: true });
    publish();
    // Match the installed preload. A button disabled before the click reaches
    // window would check the server but silently skip the desktop check.
    let checks = 0;
    window.addEventListener("click", event => {
      if (!event.isTrusted || event.defaultPrevented || !(event.target instanceof Element)) return;
      if (event.target.closest("button:enabled[data-check-desktop-update]")) {
        document.documentElement.dataset.testChecks = String(++checks);
      }
    });
  }, { state: initial, mode });
  await page.reload();
  await expect(page.locator(".lit-tabs-bar")).toBeVisible();
}

async function nativeState(page: Page, state: string) {
  await page.evaluate(value => { document.documentElement.dataset.desktopUpdate = value; }, state);
}

test("a local desktop update waits for a pending save before offering restart", async ({ user: page }) => {
  await desktop(page, "idle", "local");
  const item = await newPage(page, { title: uniq("Local draft") });
  const saved = Promise.withResolvers<void>();
  const title = uniq("Save before restart");
  await page.route(`/api/pages/${item.id}`, async route => {
    if (route.request().method() === "PATCH") await saved.promise;
    await route.continue();
  });
  const restart = page.getByRole("button", { name: "Restart to update" });
  try {
    const sent = page.waitForRequest(req => req.method() === "PATCH" && req.url().endsWith(item.id));
    await page.locator(".lit-title").fill(title);
    await sent;
    await nativeState(page, "ready");
    await expect(restart).toBeDisabled();
  } finally {
    saved.resolve();
  }
  await expect(restart).toBeEnabled();
  await expect(page.locator(".lit-title")).toHaveValue(title);
});

test("a desktop build that cannot update itself still answers a check with what the server said", async ({ user: page }) => {
  await desktop(page, "disabled");
  const settings = await openAbout(page);
  const status = settings.getByRole("status");
  // The check on opening may already have answered; a click must answer either way.
  const [response] = await Promise.all([
    page.waitForResponse(versionURL),
    settings.getByRole("button", { name: "Check for updates", exact: true }).click(),
  ]);
  expect(response.ok()).toBe(true);
  await expect(status).toHaveText("The server is up to date. This build doesn’t update itself.");
  await offerUpdate(page);
  await settings.getByRole("button", { name: "Check for updates", exact: true }).click();
  await expect(settings.getByRole("button", { name: "Reload to update" })).toBeVisible();
});

test("old and unknown desktop states cannot hide server updates or falsely claim success", async ({ user: page }) => {
  await desktop(page, "signed-out");
  const settings = await openAbout(page);
  const status = settings.getByRole("status");
  await expect(status).toContainText("Couldn’t check");
  await nativeState(page, "other-version");
  await expect(status).toContainText("Couldn’t check");
  await offerUpdate(page);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(settings.getByRole("button", { name: "Reload to update" })).toBeVisible();
  await nativeState(page, "ready");
  await expect(settings.getByRole("button", { name: "Restart to update" })).toBeVisible();
});

test("desktop offers one restart after verification and restores the active tab across versions", async ({ user: page }) => {
  // Use the same draft store for the whole session, including the first page load.
  await desktop(page, "downloading");
  const item = await newPage(page, { title: uniq("Resume") });
  await editor(page);
  await expectBesideSettings(page.getByRole("status", { name: "Downloading update" }));
  const restart = page.getByRole("button", { name: "Restart to update" });
  await expect(restart).toHaveCount(0);
  await nativeState(page, "ready");
  await expectBesideSettings(restart);
  await expect(restart).toHaveAttribute("data-install-desktop-update", "");
  await restart.click();
  // Simulate the new desktop process with the same local storage, no tab session.
  await page.evaluate(() => {
    sessionStorage.clear();
    localStorage.setItem("test:upgraded", "1");
  });
  await page.goto("/");
  await expect(page).toHaveURL(pageRoute(item.id));
  await expect(page.getByRole("tab", { name: item.title })).toHaveAttribute("aria-selected", "true");
  expect(await page.evaluate(() => Object.keys(localStorage).some(k => k.endsWith(":restart")))).toBe(false);
});

test("one update reloads other outdated web windows after pending writes finish", async ({ user: first }) => {
  const second = await first.context().newPage();
  const current = await first.context().newPage();
  const saved = Promise.withResolvers<void>();
  try {
    await Promise.all([first, second, current].map(async page => {
      await page.goto("/");
      await expect(page.locator(".lit-sidebar")).toBeVisible();
    }));
    await newPage(first, { title: uniq("First") });
    const item = await newPage(second, { title: uniq("Second") });
    await editor(second);
    await offerUpdate(first);
    await offerUpdate(second);
    await first.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(reload(first)).toBeEnabled();
    const title = uniq("Pending edit");
    await second.route(`/api/pages/${item.id}`, async route => {
      if (route.request().method() === "PATCH") await saved.promise;
      await route.continue();
    });
    const sent = second.waitForRequest(req => req.method() === "PATCH" && req.url().endsWith(item.id));
    await second.locator(".lit-title").fill(title);
    await sent;
    const unchanged = current.waitForResponse(versionURL);
    let currentReloads = 0;
    current.on("load", () => currentReloads++);
    const firstURL = first.url();
    await Promise.all([first.waitForEvent("load"), reload(first).click(), unchanged]);
    await expect(first).toHaveURL(firstURL);
    await expect(reload(second)).toBeDisabled();
    await expect(second.locator(".lit-title")).toHaveValue(title);
    const reloaded = second.waitForEvent("load");
    saved.resolve();
    await reloaded;
    await expect(second).toHaveURL(pageRoute(item.id));
    await expect(second.locator(".lit-title")).toHaveValue(title);
    expect(currentReloads).toBe(0);
  } finally {
    saved.resolve();
    await second.close();
    await current.close();
  }
});
