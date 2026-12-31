// Review the website in a real browser and save screenshots.
//
//   npx tsx website/scripts/review.mts [--port 4320] [--sections]
//   node website/scripts/review.mts --stage NEW_DIRECTORY [--verify-downloads]
//
// Serves website/ on its own port, opens it in Chromium at 1440 px and 390 px wide, in light
// and dark, and saves the whole page, in parts from top to bottom, to website/scripts/review/
// (gitignored), for example 1440-light-1.png, 1440-light-2.png. With
// --sections it also saves one screenshot per section, which is easier to inspect.
// It fails if an image does not load, the page scrolls sideways, or the console shows errors.

import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { latest, releaseAssets } from "../../desktop/app/releaseAssets.mjs";

const argv = process.argv.slice(2);
const portArg = argv.indexOf("--port");
const PORT = Number(portArg >= 0 ? argv[portArg + 1] : 4320);
if (!(PORT >= 4300 && PORT <= 4330)) throw new Error("Use a port between 4300 and 4330");
const SECTIONS = argv.includes("--sections");

const SOURCE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const html = fs.readFileSync(path.join(SOURCE, "index.html"), "utf8");
const verifyDownloads = argv.includes("--verify-downloads");
const stageArg = argv.indexOf("--stage");
const staged = stageArg >= 0;
if (staged && (!argv[stageArg + 1] || SECTIONS)) throw new Error("Use --stage NEW_DIRECTORY without --sections");
const SITE = staged ? path.resolve(argv[stageArg + 1]) : SOURCE;
const OUT = path.join(SOURCE, "scripts", "review");
if (staged) {
  // Build a fresh public directory. Keep review output, source scripts,
  // unused photos and capture metadata outside the Pages artifact.
  const files = new Set(["index.html", "styles.css", "main.js", "apple-touch-icon.png", "favicon.svg",
    "assets/logo.svg", "assets/og.png"]);
  for (const match of html.matchAll(/"(assets\/(?:shots\/[\w-]+\.webp|video\/[\w-]+\.mp4))"/g)) files.add(match[1]);
  fs.mkdirSync(SITE);
  for (const file of files) {
    const source = path.join(SOURCE, file);
    assert.equal(fs.realpathSync(source), source, `Refusing symlink: ${file}`);
    const stat = fs.statSync(source);
    assert.ok(stat.isFile() && stat.size > 0, file);
    const target = path.join(SITE, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
  }
} else fs.mkdirSync(OUT, { recursive: true });

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".json": "application/json",
};

// A tiny static file server, with byte ranges for video.
const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  let file = path.normalize(path.join(SITE, decodeURIComponent(url.pathname)));
  if (file !== SITE && !file.startsWith(SITE + path.sep)) return res.writeHead(403).end();
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, "index.html");
  if (!fs.existsSync(file)) return res.writeHead(404).end("Not found");
  const size = fs.statSync(file).size;
  const type = TYPES[path.extname(file)] ?? "application/octet-stream";
  const range = req.headers.range?.match(/bytes=(\d*)-(\d*)/);
  if (range) {
    const start = range[1] ? Number(range[1]) : 0;
    const end = range[2] ? Number(range[2]) : size - 1;
    res.writeHead(206, { "Content-Type": type, "Content-Range": `bytes ${start}-${end}/${size}`, "Accept-Ranges": "bytes", "Content-Length": end - start + 1 });
    fs.createReadStream(file, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { "Content-Type": type, "Content-Length": size, "Accept-Ranges": "bytes" });
  fs.createReadStream(file).pipe(res);
});
await new Promise<void>((resolve, reject) => server.once("error", reject).listen(PORT, "127.0.0.1", resolve));
const BASE = `http://127.0.0.1:${PORT}/`;

const problems: string[] = [];
const browser = await chromium.launch();
try {
  for (const width of [1440, 390]) {
    for (const scheme of ["light", "dark"] as const) {
      const tag = `${width}-${scheme}`;
      const context = await browser.newContext({
        viewport: { width, height: width > 800 ? 900 : 844 },
        deviceScaleFactor: width > 800 ? 1 : 2,
        colorScheme: scheme,
        // Videos then show their poster, so the screenshots do not depend on playback timing.
        reducedMotion: "reduce",
        // isMobile is left off: Chromium's full-page capture in mobile emulation can paint
        // parts of the page out of order. A narrow window shows the same layout.
        hasTouch: width < 800,
      });
      const page = await context.newPage();
      page.on("console", (m) => m.type() === "error" && problems.push(`${tag} console: ${m.text()}`));
      page.on("pageerror", (e) => problems.push(`${tag} page error: ${e.message}`));
      page.on("requestfailed", (r) => problems.push(`${tag} request failed: ${r.url()}`));
      page.on("response", (r) => r.status() >= 400 && problems.push(`${tag} HTTP ${r.status()}: ${r.url()}`));
      await page.goto(BASE, { waitUntil: "load" });

      // Link previews use metadata and images that the page itself never renders.
      if (tag === "1440-light") {
        const meta = (key: string) =>
          page.locator(`meta[property="${key}"], meta[name="${key}"]`).getAttribute("content", { timeout: 1000 });
        assert.equal(await meta("og:url"), "https://literacy.so/");
        assert.equal(await page.locator('link[rel="canonical"]').getAttribute("href"), await meta("og:url"));
        assert.equal(await meta("og:title"), await page.title());
        assert.equal(await meta("og:description"), await meta("description"));
        assert.equal(await meta("twitter:card"), "summary_large_image");
        assert.equal(await meta("twitter:image:alt"), await meta("og:image:alt"));
        const image = new URL((await meta("og:image")) ?? "");
        assert.equal(image.origin, "https://literacy.so");
        assert.equal(await meta("twitter:image"), image.href);
        const preview = await page.request.get(BASE + image.pathname.slice(1));
        assert.equal(preview.status(), 200);
        assert.equal(preview.headers()["content-type"], await meta("og:image:type"));
        const original = fs.readFileSync(path.join(SOURCE, "../brand/social-preview.png"));
        assert.ok((await preview.body()).equals(original), "Website and GitHub preview images must match");
      }

      // Scroll through the page so lazy images load, then come back to the top.
      const height = await page.evaluate(() => document.documentElement.scrollHeight);
      for (let y = 0; y < height; y += 600) {
        await page.evaluate((top) => window.scrollTo(0, top), y);
        await page.waitForTimeout(60);
      }
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.waitForFunction(() => [...document.images].filter((i) => i.offsetParent).every((i) => i.complete), null, { timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(400);

      const broken = await page.evaluate(() =>
        [...document.images].filter((i) => i.offsetParent && i.complete && i.naturalWidth === 0).map((i) => i.currentSrc || i.src),
      );
      for (const b of broken) problems.push(`${tag} broken image: ${b}`);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (overflow > 0) {
        const wide = await page.evaluate(() =>
          [...document.querySelectorAll("body *")]
            .filter((el) => el.getBoundingClientRect().right > document.documentElement.clientWidth + 1)
            .slice(0, 5)
            .map((el) => `${el.tagName.toLowerCase()}.${(el as HTMLElement).className}`),
        );
        problems.push(`${tag} scrolls sideways by ${overflow}px: ${wide.join(", ")}`);
      }

      // One capture of the whole page came out with sections repeated or out of order (the
      // page is over 16,000 device pixels tall), so save it in numbered parts instead.
      const total = await page.evaluate(() => document.documentElement.scrollHeight);
      const step = width > 800 ? 5000 : 3000;
      for (let y = 0, n = 1; !staged && y < total; y += step, n++) {
        const file = `${tag}-${n}.png`;
        await page.screenshot({ path: path.join(OUT, file), fullPage: true, clip: { x: 0, y, width, height: Math.min(step, total - y) } });
        console.log(`[review] saved scripts/review/${file}`);
      }

      if (SECTIONS) {
        const dir = path.join(OUT, "sections");
        fs.mkdirSync(dir, { recursive: true });
        // Keep the sticky header from covering the top of each section shot.
        await page.addStyleTag({ content: ".site-header { position: static !important; }" });
        const parts = await page.$$("main > section, footer");
        let n = 0;
        for (const part of parts) {
          const id = (await part.getAttribute("id")) ?? (await part.getAttribute("class"))?.split(" ")[0] ?? "part";
          await part.screenshot({ path: path.join(dir, `${tag}-${String(++n).padStart(2, "0")}-${id}.png`) });
        }
      }
      for (const area of [".site-header", ".hero", ".final"]) {
        const primary = page.locator(area).getByRole("link", { name: "Download app", exact: true });
        assert.ok(await primary.isVisible(), `${tag}: ${area} needs a download link`);
        assert.equal(await primary.getAttribute("href"), "#desktop");
        if (area !== ".site-header") {
          const demo = page.locator(area).getByRole("link", { name: "Try now", exact: true });
          assert.equal(await demo.getAttribute("href"), "https://demo.literacy.so/");
        }
      }
      for (const anchor of await page.locator('a[href^="#"]').all()) {
        const href = await anchor.getAttribute("href");
        if (href && href !== "#") assert.equal(await page.locator(href).count(), 1, href);
      }
      // The setup guides work on small screens, and Copy matches the displayed steps.
      for (const id of ["local", "self-host"]) {
        const option = page.locator(`#get-started #${id}`);
        await option.locator("summary").click();
        const commands = option.locator("pre code");
        assert.ok(await commands.isVisible(), tag);
        const displayed = (await commands.innerText()).split("\n").join(" && ");
        assert.equal(await option.locator("[data-copy]").getAttribute("data-copy"), displayed, tag);
        if (id === "local") assert.equal(displayed, "npm ci && cd desktop && npm ci && npm run build");
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${tag}: ${id} overflow`);
        await option.locator("summary").click();
      }

      const phones = page.locator("#mobile");
      await phones.scrollIntoViewIfNeeded();
      for (const platform of ["iphone", "android"]) {
        if (width === 390) await phones.locator(`input[value="${platform}"]`).tap();
        const screen = phones.locator(`#${platform} img`);
        assert.ok(await screen.isVisible(), `${tag}: ${platform} preview`);
        assert.equal(await phones.locator(".phone:visible").count(), width === 390 ? 1 : 2);
        const url = await screen.evaluate(async (img: HTMLImageElement) => {
          await img.decode();
          return img.currentSrc;
        });
        assert.ok(url.endsWith(`/${platform}-${scheme}.webp`), url);
      }

      // The inactive examples are hidden and lazy-loaded, so scrolling alone misses them.
      const examples = page.locator("#databases");
      const tabs = examples.getByRole("tab");
      assert.deepEqual(await tabs.allTextContents(), ["Board", "Table", "Calendar", "Gallery", "List", "Side peek"]);
      await tabs.first().focus();
      for (const tab of await tabs.all()) {
        assert.equal(await tab.getAttribute("aria-selected"), "true", tag);
        const panel = examples.getByRole("tabpanel");
        assert.equal(await panel.getAttribute("id"), await tab.getAttribute("aria-controls"), tag);
        await panel.scrollIntoViewIfNeeded();
        await panel.locator("img").evaluate((img: HTMLImageElement) => img.decode());
        await tab.press("ArrowRight");
      }
      assert.equal(await tabs.first().getAttribute("aria-selected"), "true", tag);

      // Previews check asset names offline. Publication also checks the public files.
      const downloads = page.locator('a[href*="/releases/latest/download/"]');
      assert.equal(await downloads.count(), 6, tag);
      const desktop = page.locator("#desktop");
      await desktop.getByRole("tab").first().press("Home");
      for (const [os, platform] of [["mac", "darwin"], ["win", "win32"], ["linux", "linux"]]) {
        const panel = desktop.getByRole("tabpanel");
        assert.equal(await panel.getAttribute("id"), `download-${os}`, tag);
        assert.equal(await panel.getByRole("link").count(), 2, tag);
        for (const arch of ["arm64", "x64"]) {
          const href = latest + releaseAssets(platform, arch).installer;
          assert.ok(await panel.locator(`a[href="${href}"]`).isVisible(), href);
          if (verifyDownloads && tag === "1440-light") {
            const file = await fetch(href, { method: "HEAD", credentials: "omit", signal: AbortSignal.timeout(15000) });
            assert.ok(file.ok && Number(file.headers.get("content-length")) > 0
              && !file.headers.get("content-type")?.includes("text/html"), `Missing public download: ${href}`);
          }
        }
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${tag}: ${os} overflow`);
        await desktop.getByRole("tab", { selected: true }).press("ArrowRight");
      }
      const windows = desktop.getByRole("tab", { name: "Windows" });
      if (width === 390) await windows.tap();
      else await windows.click();
      assert.ok(await desktop.locator("#download-win").isVisible(), tag);
      await desktop.getByRole("tab", { name: "macOS" }).click();
      if (SECTIONS) {
        await page.addStyleTag({ content: ".site-header { position: static !important; }" });
        await page.locator("#get-started").screenshot({ path: path.join(OUT, "sections", `${tag}-downloads.png`) });
      }

      await context.close();
    }
  }
} finally {
  await browser.close();
  server.close();
}

if (problems.length) {
  console.log("\n[review] Problems:");
  for (const p of [...new Set(problems)]) console.log("  -", p);
  process.exitCode = 1;
} else console.log("\n[review] No broken images, sideways scrolling or console errors.");
