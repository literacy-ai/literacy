import { latest, releaseAssets } from "../../desktop/app/releaseAssets.mjs";
import { expect, test } from "./fixtures";

test("public downloads need no workspace, sign-in, server feed or GitHub API lookup", async ({ page }) => {
  const requests: string[] = [];
  page.on("request", request => {
    const { hostname, pathname } = new URL(request.url());
    if (hostname !== "localhost" || /^\/(api|auth|desktop-updates)\//.test(pathname)) requests.push(request.url());
  });
  await page.setViewportSize({ width: 320, height: 660 });
  await page.goto("/download?token=example&next=/p/other#example");
  const links = page.getByRole("link", { name: /^Download for/ });
  await expect(links).toHaveCount(6);
  const expected = ["darwin", "win32", "linux"].flatMap(os =>
    ["x64", "arm64"].map(arch => latest + releaseAssets(os, arch).installer));
  expect((await links.evaluateAll(list => list.map(a => (a as HTMLAnchorElement).href))).sort()).toEqual(expected.sort());
  await expect(page.getByText(/Work on this computer/)).toContainText(new URL(page.url()).host);
  expect(await page.locator(".lit-downloads").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(requests).toEqual([]);

  // Intercept the click before it leaves the browser. No private server address or token in the request.
  const url = latest + "Literacy-mac-arm64.dmg";
  await page.context().route(url, route => route.fulfill({ contentType: "text/plain", body: "test" }));
  const sent = page.context().waitForEvent("request", request => request.url() === url);
  await page.getByRole("link", { name: "Download for macOS (Apple silicon)" }).click();
  const request = await sent;
  for (const header of ["referer", "cookie", "authorization"]) expect(await request.headerValue(header)).toBeNull();
});

test("the workspace menu opens the download page", async ({ user: page }) => {
  await page.locator(".lit-workspace").first().click();
  await expect(page.getByRole("link", { name: "Download desktop app" })).toHaveAttribute("href", "/download");
});
