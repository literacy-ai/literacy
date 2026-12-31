// Captures the screenshots and short videos used by the marketing site.
//
//   npx tsx website/scripts/capture.mts <app-folder> [--port 4310] [--build] [--only hero,board] [--keep-data]
//
// <app-folder> is a Literacy checkout (the repo itself, or a clean copy made with
// `git archive HEAD | tar -x -C <dir>` plus a node_modules symlink). The script:
//   1. builds the web app there if it has no dist/ yet (or with --build),
//   2. starts a Literacy server on its own port with a fresh, temporary data folder and
//      Postgres database (literacy_capture_<pid>; both removed afterwards unless --keep-data),
//      the full sample content (SAMPLE_CONTENT=full) and name-only sign-in on localhost. The
//      database goes on the Postgres server of CAPTURE_DATABASE_URL, else
//      the local test container; that URL's role must be allowed to create databases,
//   3. signs in the fictional sample people (Maya Chen, Sam Rivera, Alex Kim) and adds the
//      extra data the screenshots need (a launch plan page, comments, inbox items, a shared
//      page, a gallery database, templates, a token),
//   4. saves 2x WebP screenshots in light and dark to website/assets/shots/, and short MP4
//      loops to website/assets/video/ when ffmpeg is on the PATH.
//
// Nothing here needs packages beyond the app's own dependencies (Playwright, pg).
// No real people: every name and email below is fictional (example.com and demo.literacy).

import { chromium, devices, webkit, type Browser, type BrowserContext, type Page, type APIRequestContext } from "playwright";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

// ---------------------------------------------------------------------------
// Arguments

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(`--${name}`);
const opt = (name: string) => {
  const i = argv.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (i < 0) return undefined;
  return argv[i].includes("=") ? argv[i].split("=").slice(1).join("=") : argv[i + 1];
};
if (flag("sync-html")) {
  const m = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "assets", "shots", "manifest.json"), "utf8"));
  syncHtmlSizes(m);
  process.exit(0);
}
const positional = argv.filter((a, i) => !a.startsWith("--") && !(i > 0 && /^--(port|only)$/.test(argv[i - 1])));
if (!positional[0]) {
  console.error("Usage: npx tsx website/scripts/capture.mts <app-folder> [--port 4310] [--build] [--only a,b] [--keep-data]");
  console.error("       npx tsx website/scripts/capture.mts --sync-html   (only update image sizes in index.html)");
  process.exit(1);
}
const APP = path.resolve(positional[0]);
const PORT = Number(opt("port") ?? 4310);
if (!(PORT >= 4300 && PORT <= 4330)) throw new Error("Use a port between 4300 and 4330");
const ONLY = opt("only")?.split(",").map((s) => s.trim()).filter(Boolean) ?? null;
const BASE = `http://localhost:${PORT}`;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SITE = path.resolve(HERE, "..");
const SHOTS = path.join(SITE, "assets", "shots");
const VIDEO = path.join(SITE, "assets", "video");
fs.mkdirSync(SHOTS, { recursive: true });
fs.mkdirSync(VIDEO, { recursive: true });

/**
 * Keep the width and height attributes of the site's <img> tags in step with the screenshots,
 * so the page reserves the right space while images load. Sizes are in CSS pixels (half the
 * 2x image). Runs after every capture, or alone with --sync-html.
 */
function syncHtmlSizes(sizes: Record<string, { width: number; height: number }>) {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "index.html");
  if (!fs.existsSync(file)) return;
  let changed = 0;
  const html = fs.readFileSync(file, "utf8").replace(/<img\b[^>]*>/g, (tag) => {
    const m = tag.match(/src="assets\/shots\/([a-z0-9-]+?)-(?:light|dark)\.webp"/);
    const size = m && sizes[m[1]];
    if (!size) return tag;
    const next = tag
      .replace(/\bwidth="\d+"/, `width="${Math.round(size.width / 2)}"`)
      .replace(/\bheight="\d+"/, `height="${Math.round(size.height / 2)}"`);
    if (next !== tag) changed++;
    return next;
  });
  fs.writeFileSync(file, html);
  console.log(`[capture] index.html: updated the size of ${changed} image(s)`);
}

const W = 1280; // CSS viewport for full-window shots
const H = 800;
const SMALL = { width: 960, height: 720 }; // window for shots the site shows smaller
const SCALE = 2;
const THEMES = ["light", "dark"] as const;
type Theme = (typeof THEMES)[number];

const want = (name: string) => !ONLY || ONLY.includes(name);
const log = (...a: unknown[]) => console.log("[capture]", ...a);
const problems: string[] = [];

// ---------------------------------------------------------------------------
// Build and start the app

if (!fs.existsSync(path.join(APP, "server", "index.ts"))) throw new Error(`${APP} does not look like a Literacy checkout`);
if (flag("build") || !fs.existsSync(path.join(APP, "dist", "index.html"))) {
  log("building the web app in", APP);
  const r = spawnSync("npm", ["run", "build"], { cwd: APP, stdio: "inherit" });
  if (r.status !== 0) throw new Error("npm run build failed");
}

// Refuse to run if something already listens on the port: the script would talk to that
// server (with other data) instead of its own.
async function portInUse(port: number) {
  const net = await import("node:net");
  return new Promise<boolean>((resolve) => {
    const probe = net.createServer().once("error", () => resolve(true)).once("listening", () => probe.close(() => resolve(false)));
    probe.listen(port, "127.0.0.1");
  });
}
if (await portInUse(PORT)) throw new Error(`Port ${PORT} is already in use. Stop that process or pass --port <4300-4330>.`);

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "literacy-capture-"));

// A temporary database of its own, on the server of CAPTURE_DATABASE_URL or local development PostgreSQL.
const PG_ADMIN = process.env.CAPTURE_DATABASE_URL || "postgres://literacy:literacy@127.0.0.1:54329/literacy";
const DB_NAME = `literacy_capture_${process.pid}`;
const DB_URL = (() => {
  const u = new URL(PG_ADMIN);
  u.pathname = `/${DB_NAME}`;
  return u.toString();
})();
async function adminQuery(sql: string) {
  const c = new pg.Client({ connectionString: PG_ADMIN });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}
try {
  await adminQuery(`CREATE DATABASE "${DB_NAME}"`);
} catch (e) {
  fs.rmSync(DATA, { recursive: true, force: true });
  throw new Error(`Could not create the database ${DB_NAME} on ${new URL(PG_ADMIN).host} (CAPTURE_DATABASE_URL): ${(e as Error).message}`);
}

const env: NodeJS.ProcessEnv = { ...process.env };
for (const k of ["DEMO_MODE", "DEV_LOGIN", "ALLOWED_EMAILS", "TRUST_PROXY"]) delete env[k];
for (const k of Object.keys(env)) if (k.startsWith("LITERACY_") || k.startsWith("OIDC_")) delete env[k];
Object.assign(env, {
  AUTO_JOIN_WORKSPACE: "default",
  NODE_ENV: "production",
  PORT: String(PORT),
  DATA_DIR: DATA,
  DATABASE_URL: DB_URL,
  DIST_DIR: path.join(APP, "dist"),
  SAMPLE_CONTENT: "full",
  PUBLIC_URL: BASE,
});
const tsxBin = path.join(APP, "node_modules", ".bin", "tsx");
const server: ChildProcess = spawn(fs.existsSync(tsxBin) ? tsxBin : "npx", fs.existsSync(tsxBin) ? ["server/index.ts"] : ["tsx", "server/index.ts"], {
  cwd: APP,
  env,
  stdio: ["ignore", "pipe", "pipe"],
  // Own process group, so cleanup stops tsx and the node process it starts.
  detached: true,
});
let serverExited = false;
server.on("exit", () => (serverExited = true));
server.stdout!.on("data", (d) => process.env.CAPTURE_VERBOSE && process.stdout.write(d));
server.stderr!.on("data", (d) => process.stderr.write(`[server] ${d}`));

let browser: Browser | null = null;
async function cleanup() {
  await browser?.close().catch(() => {});
  try {
    process.kill(-server.pid!, "SIGTERM");
  } catch {
    server.kill("SIGTERM");
  }
  if (flag("keep-data")) {
    log(`kept the data folder ${DATA} and the database ${DB_NAME}`);
    return;
  }
  fs.rmSync(DATA, { recursive: true, force: true });
  // FORCE ends the server's connections if it has not exited yet.
  await adminQuery(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`).catch((e) =>
    console.error(`[capture] could not drop the database ${DB_NAME}: ${(e as Error).message}`),
  );
}
process.on("SIGINT", () => void cleanup().then(() => process.exit(130)));

async function waitForServer() {
  for (let i = 0; i < 120; i++) {
    if (serverExited) throw new Error("The server exited during startup (see the [server] lines above)");
    try {
      const r = await fetch(`${BASE}/auth/config`);
      if (r.ok) return (await r.json()) as { devLogin?: boolean };
    } catch {}
    await sleep(250);
  }
  throw new Error("The server did not start");
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Images: PNG from Playwright, encoded to WebP by Chromium's canvas (no extra tools)

let encoder: Page;
async function toWebp(png: Buffer, quality = 0.88): Promise<Buffer> {
  const dataUrl = await encoder.evaluate(
    async ({ b64, q }) => {
      const img = new Image();
      img.src = "data:image/png;base64," + b64;
      await img.decode();
      const c = document.createElement("canvas");
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      c.getContext("2d")!.drawImage(img, 0, 0);
      return c.toDataURL("image/webp", q);
    },
    { b64: png.toString("base64"), q: quality },
  );
  return Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
}

const manifestFile = path.join(SHOTS, "manifest.json");
const manifest: Record<string, { width: number; height: number }> = fs.existsSync(manifestFile)
  ? JSON.parse(fs.readFileSync(manifestFile, "utf8"))
  : {};

type Clip = { x: number; y: number; width: number; height: number };
async function savePng(name: string, theme: Theme, png: Buffer, clip?: Clip) {
  const file = path.join(SHOTS, `${name}-${theme}.webp`);
  fs.writeFileSync(file, await toWebp(png));
  const width = Math.round((clip?.width ?? W) * SCALE);
  const height = Math.round((clip?.height ?? H) * SCALE);
  manifest[name] = { width, height };
  log("saved", path.relative(SITE, file), `${width}x${height}`, `${Math.round(fs.statSync(file).size / 1024)} KB`);
}

async function setTheme(page: Page, theme: Theme) {
  await page.emulateMedia({ colorScheme: theme });
  await page.waitForTimeout(350);
}

/** Screenshot the page (or a clip of it) in light and dark. `prepare` runs once per theme. */
async function shoot(page: Page, name: string, opts: { clip?: Clip | ((p: Page) => Promise<Clip>); prepare?: (p: Page, t: Theme) => Promise<void> } = {}) {
  if (!want(name)) return;
  for (const theme of THEMES) {
    await setTheme(page, theme);
    if (opts.prepare) await opts.prepare(page, theme);
    const clip = typeof opts.clip === "function" ? await opts.clip(page) : opts.clip;
    const png = await page.screenshot({ clip, caret: "hide" });
    await savePng(name, theme, png, clip);
  }
  await setTheme(page, "light");
}

/**
 * Hide the page content behind a dialog or menu, so the padding around a cropped dialog shows
 * an empty page instead of cut-off words. Returns a function that shows it again.
 */
async function hidePageBehind(page: Page, opts: { sidebar?: boolean } = {}) {
  const tag = await page.addStyleTag({
    content:
      ".lit-scroller { visibility: hidden !important; } .lit-modal-backdrop { background: transparent !important; backdrop-filter: none !important; }" +
      (opts.sidebar ? " .lit-sidebar { visibility: hidden !important; }" : ""),
  });
  return () => tag.evaluate((el) => { el.parentNode?.removeChild(el); }).catch(() => {});
}

/** A box around one or more elements, padded and kept inside the viewport. */
async function around(page: Page, selectors: string[], pad = 24, min?: { width?: number; height?: number }): Promise<Clip> {
  const boxes = [];
  for (const s of selectors) {
    const b = await page.locator(s).first().boundingBox();
    if (!b) throw new Error(`Nothing to clip: ${s}`);
    boxes.push(b);
  }
  let x0 = Math.min(...boxes.map((b) => b.x)) - pad;
  let y0 = Math.min(...boxes.map((b) => b.y)) - pad;
  let x1 = Math.max(...boxes.map((b) => b.x + b.width)) + pad;
  let y1 = Math.max(...boxes.map((b) => b.y + b.height)) + pad;
  if (min?.width && x1 - x0 < min.width) x1 = x0 + min.width;
  if (min?.height && y1 - y0 < min.height) y1 = y0 + min.height;
  const vp = page.viewportSize() ?? { width: W, height: H };
  x0 = Math.max(0, x0);
  y0 = Math.max(0, y0);
  x1 = Math.min(vp.width, x1);
  y1 = Math.min(vp.height, y1);
  return { x: Math.round(x0), y: Math.round(y0), width: Math.round(x1 - x0), height: Math.round(y1 - y0) };
}

// Short loops: frames as PNG, then ffmpeg (if installed) to H.264 MP4. Without ffmpeg the
// site shows the poster image instead, so the script still succeeds.
const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;
class Recorder {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "literacy-frames-"));
  n = 0;
  last: Buffer | null = null;
  poster: Buffer | null = null;
  constructor(
    private page: Page,
    private clip: Clip,
  ) {}
  async frame(hold = 1, poster = false) {
    this.last = await this.page.screenshot({ clip: this.clip, caret: "initial" });
    if (poster) this.poster = this.last;
    for (let i = 0; i < hold; i++) fs.writeFileSync(path.join(this.dir, `f${String(this.n++).padStart(4, "0")}.png`), this.last);
  }
  async finish(name: string, theme: Theme, fps = 12) {
    const poster = this.poster ?? this.last;
    if (poster) await savePng(`${name}-poster`, theme, poster, this.clip);
    if (!hasFfmpeg) {
      problems.push(`ffmpeg not found: ${name} video not made (the poster image is used instead)`);
    } else {
      const out = path.join(VIDEO, `${name}-${theme}.mp4`);
      const r = spawnSync(
        "ffmpeg",
        ["-y", "-loglevel", "error", "-framerate", String(fps), "-i", path.join(this.dir, "f%04d.png"),
         "-vf", "scale=trunc(iw*0.75/2)*2:trunc(ih*0.75/2)*2:flags=lanczos", "-c:v", "libx264", "-preset", "slow",
         "-crf", "24", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an", out],
        { stdio: "inherit" },
      );
      if (r.status !== 0) problems.push(`ffmpeg failed for ${name}`);
      else log("saved", path.relative(SITE, out), `${Math.round(fs.statSync(out).size / 1024)} KB`, `${this.n} frames`);
    }
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// People and API helpers

type Person = { name: string; email: string; color: string; ctx?: BrowserContext; api?: APIRequestContext; id?: string };
// Fictional sample people (the same ones the app's sample content uses). Fixed colors so
// cursors and avatars look the same on every run.
const maya: Person = { name: "Maya Chen", email: "maya@demo.literacy", color: "#0b6e99" };
const sam: Person = { name: "Sam Rivera", email: "sam@demo.literacy", color: "#d9730d" };
const alex: Person = { name: "Alex Kim", email: "alex@demo.literacy", color: "#6940a5" };

async function call<T = any>(who: Person, method: string, url: string, data?: unknown): Promise<T> {
  const r = await who.api!.fetch(BASE + url, { method, data: data === undefined ? undefined : data, headers: { "content-type": "application/json" } });
  const text = await r.text();
  if (!r.ok()) throw new Error(`${who.name}: ${method} ${url} -> ${r.status()} ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : null) as T;
}

async function signIn(who: Person) {
  who.ctx = await browser!.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: SCALE, colorScheme: "light", locale: "en-US", timezoneId: "America/Los_Angeles" });
  who.api = who.ctx.request;
  const r = await call<{ user: { id: string } }>(who, "POST", "/auth/dev", { name: who.name, email: who.email });
  who.id = r.user.id;
  await call(who, "GET", "/api/bootstrap"); // first sign-in seeds the sample workspace
}

const consoleErrors: string[] = [];
async function openPage(who: Person, url = "/"): Promise<Page> {
  const page = await who.ctx!.newPage();
  page.on("console", (m) => {
    if (m.type() === "error") consoleErrors.push(`${who.name} ${page.url().replace(BASE, "")}: ${m.text().slice(0, 300)}`);
  });
  page.on("pageerror", (e) => consoleErrors.push(`${who.name} ${page.url().replace(BASE, "")}: ${e.message}`));
  await page.goto(BASE + url);
  await page.waitForLoadState("networkidle").catch(() => {});
  return page;
}

/** Delete the blocks of a page whose text is one of `lines` (agent API, as `who`). */
async function removeLines(who: Person, pageId: string, lines: string[]) {
  const c = await call<{ blocks?: { id: string; content?: unknown }[] }>(who, "GET", `/api/agent/pages/${pageId}/content?format=blocks`);
  const flat: { id: string; content?: unknown }[] = [];
  const walk = (bs: any[]) => bs.forEach((b) => (flat.push(b), b.children && walk(b.children)));
  walk(c.blocks ?? []);
  const text = (b: { content?: unknown }) =>
    Array.isArray(b.content) ? b.content.map((x: any) => x.text ?? "").join("") : typeof b.content === "string" ? b.content : "";
  const ids = flat.filter((b) => lines.includes(text(b).trim())).map((b) => b.id);
  if (ids.length) await call(who, "POST", `/api/agent/pages/${pageId}/blocks/delete`, { ids });
  return ids.length;
}

const END_OF_LINE = process.platform === "darwin" ? "Meta+ArrowRight" : "End";

/** Put the caret at the end of the block that contains `text`. */
async function caretAtEnd(page: Page, text: string) {
  await page.locator(".bn-block-content").filter({ hasText: text }).first().locator(".bn-inline-content").first().click();
  await page.keyboard.press(END_OF_LINE);
}

async function scrollPage(page: Page, top: number) {
  await page.evaluate((t) => {
    const s = document.querySelector(".lit-scroller");
    if (s) s.scrollTop = t;
  }, top);
  await page.waitForTimeout(250);
}

async function goto(page: Page, url: string) {
  await page.goto(BASE + url);
  await page.waitForLoadState("networkidle").catch(() => {});
  if (url.startsWith("/p/")) await page.locator(".lit-title, .lit-db-tabs").first().waitFor({ timeout: 15000 });
  await page.waitForTimeout(700);
  await page.mouse.move(W - 2, H - 2);
}

// Use the same client and user-agent marker as the native WebViews. Capture only
// the content area. The website draws the device frames and system insets.
async function captureMobile(name: "iphone" | "android", id: string) {
  const ios = name === "iphone";
  const device = devices[ios ? "iPhone 15" : "Pixel 7"];
  // iPhone 15 and Pixel 7, excluding the status and navigation bars.
  const viewport = ios ? { width: 393, height: 759 } : { width: 412, height: 859 };
  const engine = ios ? await webkit.launch() : browser!;
  try {
    const ctx = await engine.newContext({
      ...device, viewport, deviceScaleFactor: SCALE, userAgent: device.userAgent + " LiteracyMobile/1.0",
      storageState: await maya.ctx!.storageState(), locale: "en-US", timezoneId: "America/Los_Angeles",
    });
    const phone = await ctx.newPage();
    await goto(phone, `/p/${id}`);
    await phone.locator(ios ? ".bn-editor" : ".lit-db-board .lit-db-card-title").first().waitFor({ timeout: 10000 });
    await phone.evaluate(() => document.fonts.ready);
    if (ios) await scrollPage(phone, 125);
    await shoot(phone, name, { clip: { x: 0, y: 0, ...viewport } });
    await ctx.close();
  } finally {
    if (ios) await engine.close();
  }
}

// Inline content helpers (BlockNote JSON, as the agent API accepts it)
const tx = (text: string, styles: Record<string, unknown> = {}) => ({ type: "text", text, styles });
const who = (p: Person) => ({ type: "mention", props: { user: p.id } });
const pageRef = (id: string) => ({ type: "pageMention", props: { pageId: id } });
const para = (...content: unknown[]) => ({ type: "paragraph", content });
const h2 = (text: string) => ({ type: "heading", props: { level: 2 }, content: text });
const h3 = (text: string) => ({ type: "heading", props: { level: 3 }, content: text });
const bullet = (...content: unknown[]) => ({ type: "bulletListItem", content });
const todo = (checked: boolean, ...content: unknown[]) => ({ type: "checkListItem", props: { checked }, content });
const callout = (emoji: string, color: string, ...content: unknown[]) => ({ type: "callout", props: { emoji, backgroundColor: color }, content });
const toggle = (text: string, children: unknown[]) => ({ type: "toggleListItem", content: text, children });
const table = (rows: string[][]) => ({ type: "table", content: { type: "tableContent", headerRows: 1, rows: rows.map((cells) => ({ cells })) } });

// ---------------------------------------------------------------------------
// Main

try {
  const cfg = await waitForServer();
  if (!cfg.devLogin) throw new Error("Name-only sign-in is off on the capture server");
  browser = await chromium.launch();
  encoder = await (await browser.newContext()).newPage();

  // Maya signs in first: she owns the workspace and gets the sample content.
  await signIn(maya);
  await signIn(sam);
  await signIn(alex);

  // Fixed colors for cursors and avatars (the app picks one at random on sign-up).
  for (let attempt = 1; ; attempt++) {
    try {
      const sql = new pg.Client({ connectionString: DB_URL });
      await sql.connect();
      try {
        for (const p of [maya, sam, alex]) await sql.query("UPDATE users SET color = $1 WHERE email = $2", [p.color, p.email]);
      } finally {
        await sql.end();
      }
      break;
    } catch (e) {
      if (attempt >= 5) {
        problems.push(`Could not set fixed user colors (cursor colors are random this run): ${(e as Error).message}`);
        break;
      }
      await sleep(500);
    }
  }

  const tree = await call<any[]>(maya, "GET", "/api/tree");
  const byTitle = (t: string) => {
    const n = tree.find((x) => x.title === t);
    if (!n) throw new Error(`Sample page missing: ${t}`);
    return n.id as string;
  };
  const trip = byTitle("Trip to Japan");
  const wiki = byTitle("Team Wiki");
  const handbook = byTitle("Engineering Handbook");

  // The sample reading list names real authors; the site uses its own gallery instead.
  const reading = tree.find((x) => x.title === "Reading List");
  if (reading) {
    await call(maya, "DELETE", `/api/pages/${reading.id}`);
    await call(maya, "DELETE", `/api/pages/${reading.id}/permanent`);
  }

  // ---- A launch plan: the page most screenshots show
  const plan = await call<{ id: string }>(maya, "POST", "/api/agent/pages", {
    title: "Launch plan",
    icon: "🗺️",
    cover: "cover:4",
    blocks: [
      callout("💡", "blue", tx("Public beta on "), tx("March 4", { bold: true }), tx(". Owner: "), who(maya), tx(". Questions go in the comments.")),
      h2("Goals"),
      bullet(tx("Reach "), tx("500 teams in the first month", { bold: true })),
      bullet(tx("Every team imports its old wiki in "), tx("under ten minutes", { backgroundColor: "yellow" })),
      bullet(tx("No data-loss incidents, ever")),
      h2("Milestones"),
      todo(true, tx("Private beta with 20 teams")),
      todo(true, tx("Update the "), pageRef(wiki)),
      todo(false, tx("Docs and onboarding emails")),
      todo(false, tx("Launch day checklist for "), who(sam)),
      h2("Timeline"),
      table([
        ["Phase", "When", "Lead"],
        ["Private beta", "January", "Sam Rivera"],
        ["Public beta", "March 4", "Maya Chen"],
        ["General availability", "May", "Alex Kim"],
      ]),
      toggle("Open questions", [bullet(tx("Do we need a waitlist page?")), bullet(tx("Which import guides come first?"))]),
      h2("Related"),
      para(tx("Engineering details live in "), pageRef(handbook), tx(". See also "), pageRef(wiki), tx(".")),
    ],
  });

  // Templates for the templates panel
  for (const [title, icon, blocks] of [
    ["Weekly 1:1", "🤝", [h2("Wins"), bullet(tx("")), h2("Blockers"), bullet(tx("")), h2("Next steps"), todo(false, tx(""))]],
    ["Project brief", "📐", [callout("🎯", "gray", tx("Problem: ")), h2("Goals"), bullet(tx("")), h2("Scope"), para(tx("")), h2("Risks"), bullet(tx(""))]],
    ["Daily journal", "📓", [h2("Today"), para(tx("")), h2("One thing to remember"), para(tx(""))]],
    ["Trip plan", "🗺️", [h2("Itinerary"), bullet(tx("")), h2("Before I go"), todo(false, tx(""))]],
    ["Recipe", "🥘", [h2("Ingredients"), bullet(tx("")), h2("Method"), { type: "numberedListItem", content: "" }]],
  ] as const) {
    await call(maya, "POST", "/api/agent/pages", { title, icon, isTemplate: true, blocks });
  }

  // ---- A gallery database (fictional design system components)
  const ds = await call<{ id: string }>(maya, "POST", "/api/agent/databases", {
    title: "Design system",
    icon: "🎨",
    properties: [
      { name: "Status", type: "select", options: [{ name: "Stable", color: "green" }, { name: "Beta", color: "blue" }, { name: "Draft", color: "gray" }] },
      { name: "Owner", type: "person" },
      { name: "Updated", type: "date" },
    ],
  }).catch(async (e) => {
    problems.push(`create_database: ${(e as Error).message}`);
    return null as any;
  });
  if (ds) {
    // A gallery view first, then the default table.
    await call(maya, "POST", `/api/agent/databases/${ds.id}/views`, { name: "Gallery", type: "gallery" });
    const { schema } = await call<any>(maya, "GET", `/api/databases/${ds.id}`);
    const sv = schema.views as { id: string; type: string }[];
    await call(maya, "PATCH", `/api/databases/${ds.id}`, { views: [...sv.filter((v) => v.type === "gallery"), ...sv.filter((v) => v.type !== "gallery")] });
    const comps: [string, string, string, Person, number, number][] = [
      ["Buttons", "🔘", "Stable", maya, 1, 1],
      ["Cards", "🃏", "Stable", sam, 3, 3],
      ["Navigation", "🧭", "Beta", alex, 5, 5],
      ["Forms", "📝", "Beta", sam, 6, 6],
      ["Icons", "✨", "Stable", alex, 0, 8],
      ["Data tables", "📊", "Draft", maya, 2, 4],
    ];
    const rows = await call<{ rows: { id: string }[] }>(maya, "POST", `/api/agent/databases/${ds.id}/rows`, {
      rows: comps.map(([title, icon, status, owner, , d]) => ({ title, icon, properties: { Status: status, Owner: [owner.name], Updated: isoDays(-d) } })),
    });
    for (let i = 0; i < rows.rows.length; i++) await call(maya, "PATCH", `/api/pages/${rows.rows[i].id}`, { cover: `cover:${comps[i][4]}` });
  }

  // ---- A private page Maya shares with teammates and a guest (Share menu)
  const brief = await call<{ id: string }>(maya, "POST", "/api/agent/pages", {
    title: "Partner launch brief",
    icon: "🤝",
    isPrivate: true,
    blocks: [para(tx("What we tell launch partners before March 4.")), h2("Key dates"), bullet(tx("Press embargo lifts at 9am PT"))],
  });
  await call(maya, "POST", `/api/pages/${brief.id}/sharing/invite`, { people: [{ userId: sam.id }], level: "edit" });
  await call(maya, "POST", `/api/pages/${brief.id}/sharing/invite`, { people: [{ userId: alex.id }], level: "comment" });
  await call(maya, "POST", `/api/pages/${brief.id}/sharing/invite`, { people: [{ email: "jordan@example.com" }], level: "view" });

  // ---- Inbox for Maya, oldest first
  // Alex shares a private page with Maya.
  const hiring = await call<{ id: string }>(alex, "POST", "/api/agent/pages", {
    title: "Q2 hiring plan",
    icon: "🧑‍💼",
    isPrivate: true,
    blocks: [para(tx("Two engineers and a designer by June."))],
  });
  await call(alex, "POST", `/api/pages/${hiring.id}/sharing/invite`, { people: [{ userId: maya.id }], level: "edit" });
  // Sam assigns Maya a trip task.
  const tripRows = await call<{ rows: { id: string; title: string }[] }>(maya, "POST", `/api/agent/databases/${trip}/query`, {});
  const trainRow = tripRows.rows.find((r) => r.title === "Book a train from Tokyo");
  // Sample rows are written straight to the database, so the inbox has no baseline for them
  // yet; a schema save records one, so the next change notifies like a real edit.
  await call(maya, "PATCH", `/api/databases/${trip}`, {});
  // Spread the tasks across the first weeks of the calendar, regardless of capture date.
  const month = new Date().toLocaleDateString("sv-SE", { timeZone: "America/Los_Angeles" }).slice(0, 7);
  const owners = [maya, sam, alex];
  for (const [i, row] of tripRows.rows.entries()) {
    const day = String(2 + 2 * i).padStart(2, "0");
    await call(maya, "PATCH", `/api/agent/rows/${row.id}`, {
      properties: { Due: `${month}-${day}`, Owner: [owners[i % owners.length].name] },
    });
  }
  if (trainRow) await call(sam, "PATCH", `/api/agent/rows/${trainRow.id}`, { properties: { Owner: [maya.name] } });
  else problems.push("Book a train from Tokyo row not found for the assignment notification");
  // Maya asks Sam something; Sam replies (Maya: "replied").
  const t1 = await call<any>(maya, "POST", `/api/agent/pages/${plan.id}/comments`, {
    text: "@Sam Rivera can you own these? Draft by Friday would be great.",
    quote: "Docs and onboarding emails",
  });
  const t1id = t1.threadId;
  await call(sam, "POST", `/api/agent/pages/${plan.id}/comments/${t1id}/replies`, { text: "On it. I'll share an outline tomorrow." });
  // Sam comments on Maya's page; Alex replies in the thread.
  const t2 = await call<any>(sam, "POST", `/api/agent/pages/${plan.id}/comments`, {
    text: "Is 500 realistic? The private beta brought in about 180 teams.",
    quote: "500 teams in the first month",
  });
  const t2id = t2.threadId;
  await call(alex, "POST", `/api/agent/pages/${plan.id}/comments/${t2id}/replies`, { text: "The waitlist is already at 320, so I think we get there." });
  // Sam mentions Maya in the page.
  await call(sam, "POST", `/api/agent/pages/${plan.id}/blocks`, {
    at: "end",
    blocks: [para(who(maya), tx(" the pricing copy is ready for a final read."))],
  });

  // A personal token so "API & AI agents" lists one.
  await call(maya, "POST", "/api/tokens", { name: "OpenCode" });
  // Favorites
  await call(maya, "POST", `/api/favorites/${plan.id}`);
  await call(maya, "POST", `/api/favorites/${trip}`);

  // ---------------------------------------------------------------------------
  // Screens, as Maya
  const page = await openPage(maya, "/");
  // Visit pages so Recents and search show a realistic history.
  for (const id of [wiki, handbook, ...(ds ? [ds.id] : []), trip, plan.id]) await goto(page, `/p/${id}`);

  // Expand Team Wiki in the sidebar so nesting shows.
  async function expandWiki() {
    const row = page.locator(`.lit-sidebar [data-section="workspace"] [data-id="${wiki}"]`);
    if (await row.getAttribute("aria-expanded") === "false") await row.locator(".lit-tree-toggle").click();
  }

  // The editor: the launch plan with the sidebar, scrolled a little past the cover
  await goto(page, `/p/${plan.id}`);
  await expandWiki();
  if (want("editor")) {
    // A smaller window, so the page reads well at the size the site shows it.
    await page.setViewportSize(SMALL);
    await scrollPage(page, 120);
    await page.mouse.move(SMALL.width - 2, SMALL.height - 2);
    await shoot(page, "editor", { clip: { x: 0, y: 0, ...SMALL } });
    await page.setViewportSize({ width: W, height: H });
  }

  // Comments: click the commented text to open its thread
  if (want("comments")) {
    await goto(page, `/p/${plan.id}`);
    await scrollPage(page, 330);
    await shoot(page, "comments", {
      prepare: async (p) => {
        await p.keyboard.press("Escape");
        await p.mouse.click(W - 40, H - 120);
        await p.locator(".bn-thread-mark").filter({ hasText: "500 teams" }).first().click();
        await p.locator(".bn-thread").first().waitFor();
        await p.mouse.move(W - 2, H - 2);
        await p.waitForTimeout(500);
      },
      // The commented line and its thread, no wider than they are.
      clip: async (p) => {
        const t = (await p.locator(".bn-thread").first().boundingBox())!;
        const m = (await p.locator(".bn-thread-mark").filter({ hasText: "500 teams" }).first().boundingBox())!;
        const b = (await p.locator(".bn-block-content").filter({ hasText: "Reach 500 teams" }).first().boundingBox())!;
        const x = Math.round(Math.min(t.x, b.x) - 40);
        const y = Math.round(b.y - 4);
        const right = Math.max(t.x + t.width, m.x + m.width) + 40;
        const bottom = t.y + t.height + 24;
        return { x, y, width: Math.round(right - x), height: Math.round(bottom - y) };
      },
    });
    await page.keyboard.press("Escape");
  }

  // Slash menu on a fresh line under "Goals" (menus close when the theme changes, so open it per theme)
  if (want("slash")) {
    // A short page of its own, so the menu opens over empty space. Deleted again afterwards.
    const sync = await call<{ id: string }>(maya, "POST", "/api/agent/pages", {
      title: "Weekly sync",
      icon: "🗓️",
      blocks: [
        h2("Agenda"),
        bullet(tx("Launch status and open questions")),
        bullet(tx("Pricing page review")),
        bullet(tx("Hiring plan for Q2")),
        { type: "paragraph", content: [] },
      ],
    });
    // A taller window, so the whole menu fits below the line.
    await page.setViewportSize({ width: W, height: 1100 });
    await goto(page, `/p/${sync.id}`);
    await shoot(page, "slash", {
      prepare: async (p, theme) => {
        if (theme === THEMES[0]) {
          await p.locator(".bn-block-content").last().click();
        } else {
          // The theme change closed the menu; remove the "/" left behind and type it again.
          await p.keyboard.press("Escape");
          await p.keyboard.press("Backspace");
        }
        await p.keyboard.type("/");
        await p.locator(".bn-suggestion-menu").waitFor();
        await p.waitForTimeout(400);
      },
      // From the title down to the menu; trimmed on the right, where the page is empty.
      clip: async (p) => {
        const box = await around(p, [".bn-suggestion-menu", ".lit-title"], 32);
        const menu = (await p.locator(".bn-suggestion-menu").boundingBox())!;
        return { ...box, width: Math.min(box.width, Math.round(menu.x + menu.width + 150 - box.x)) };
      },
    });
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: W, height: H });
    await goto(page, `/p/${plan.id}`); // leave the page before deleting it
    await call(maya, "DELETE", `/api/pages/${sync.id}`);
    await call(maya, "DELETE", `/api/pages/${sync.id}/permanent`);
  }

  // Share menu on the private brief
  if (want("share")) {
    await goto(page, `/p/${brief.id}`);
    await page.getByRole("button", { name: "Share", exact: true }).click();
    await page.locator(".lit-share-list").waitFor();
    await page.waitForTimeout(500);
    const show = await hidePageBehind(page);
    await shoot(page, "share", { clip: (p) => around(p, [".lit-share"], 28, { height: 360 }) });
    await show();
    await page.keyboard.press("Escape");
  }

  // Inbox
  if (want("inbox")) {
    await goto(page, `/p/${plan.id}`);
    await page.locator(".lit-sidebar").getByText("Inbox", { exact: true }).click();
    await page.waitForTimeout(1000);
    // Just the Inbox panel, from the top of the window down.
    await shoot(page, "inbox", {
      clip: async (p) => {
        const b = (await p.locator(".lit-inbox-panel").boundingBox())!;
        return { x: Math.round(b.x), y: 0, width: Math.round(b.width), height: 640 };
      },
    });
    await page.keyboard.press("Escape");
  }

  // Import
  if (want("import")) {
    await page.locator(".lit-sidebar-bottom").getByRole("button", { name: "Settings", exact: true }).click();
    await page.locator(".lit-ws-nav").getByRole("tab", { name: "Import" }).click();
    await page.locator(".lit-import").waitFor({ state: "visible" });
    await page.waitForTimeout(600);
    const show = await hidePageBehind(page, { sidebar: true });
    await shoot(page, "import", { clip: (p) => around(p, ["#lit-ws-panel .lit-ws-title", ".lit-import-private"], 22) });
    await show();
    await page.keyboard.press("Escape");
  }

  // Templates
  if (want("templates")) {
    await page.locator(".lit-sidebar").getByText("Templates", { exact: true }).click();
    await page.waitForTimeout(600);
    const show = await hidePageBehind(page);
    await shoot(page, "templates", {
      // From the "Recents" label in the sidebar down, across to the right edge of the menu.
      clip: async (p) => {
        const menu = await p.locator(".lit-popover").filter({ hasText: "New template" }).first().boundingBox();
        const recents = await p.locator(".lit-sidebar").getByText("Recents", { exact: true }).first().boundingBox();
        if (!menu) throw new Error("The templates menu did not open");
        const y = Math.max(0, Math.round(Math.min(menu.y, recents?.y ?? menu.y) - 16));
        return { x: 0, y, width: Math.min(W, Math.round(menu.x + menu.width + 28)), height: H - y };
      },
    });
    await show();
    await page.keyboard.press("Escape");
  }

  // API & AI agents
  if (want("agents")) {
    // A taller window, so the whole dialog fits.
    await page.setViewportSize({ width: W, height: 1240 });
    await page.locator(".lit-workspace").click();
    await page.getByText("API & AI agents", { exact: true }).click();
    await page.waitForTimeout(1000);
    await page.mouse.move(W - 2, 1238);
    const show = await hidePageBehind(page, { sidebar: true });
    await shoot(page, "agents", { clip: (p) => around(p, [".lit-agent-modal, .lit-agents, [role=dialog]"], 32) });
    await show();
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: W, height: H });
  }

  // Databases
  if (want("board") || want("table") || want("calendar") || want("list") || want("peek")) {
    await goto(page, `/p/${trip}`);
    // Scroll the big icon away so the views get the room.
    const dbClip = { x: 240, y: 0, width: W - 240, height: H };
    await scrollPage(page, 210);
    await shoot(page, "board", { clip: dbClip });
    for (const [tab, name] of [["All tasks", "table"], ["Calendar", "calendar"], ["My list", "list"]] as const) {
      if (!want(name) && !(name === "table" && want("peek"))) continue;
      await page.locator(".lit-db-tabs").getByText(tab, { exact: true }).click();
      await page.waitForTimeout(700);
      await scrollPage(page, 210);
      await page.mouse.move(W - 2, H - 2);
      await shoot(page, name, { clip: dbClip });
      if (name === "table" && want("peek")) {
        const row = page.locator(".lit-db-tr").filter({ hasText: "Plan a day in Kyoto" }).first();
        await row.hover();
        await row.locator(".lit-db-open").click();
        await page.waitForTimeout(900);
        await shoot(page, "peek");
        await page.locator('.lit-db-peek button[title="Close (Esc)"]').click();
        await page.locator(".lit-db-peek").waitFor({ state: "hidden" });
      }
    }
  }
  if (want("gallery") && ds) {
    await goto(page, `/p/${ds.id}`);
    // The gallery is the first view, so it is already open (clicking its tab again opens the view menu).
    await page.waitForTimeout(700);
    await scrollPage(page, 150);
    await shoot(page, "gallery", { clip: { x: 240, y: 0, width: W - 240, height: H } });
  }

  // Nested pages: the wiki with its sub-pages open in the sidebar
  if (want("sidebar")) {
    await page.setViewportSize(SMALL);
    await goto(page, `/p/${handbook}`);
    await expandWiki();
    await page.mouse.move(SMALL.width - 2, SMALL.height - 2);
    await shoot(page, "sidebar", { clip: { x: 0, y: 0, ...SMALL } });
    await page.setViewportSize({ width: W, height: H });
  }

  // ---- Live collaboration: Sam and Alex type into the launch plan while Maya watches.
  if (want("collab")) {
    for (const theme of THEMES) {
      // Fresh copies of the two lines they will type, so both themes start the same.
      await goto(page, `/p/${plan.id}`);
      await setTheme(page, theme);
      await scrollPage(page, 300);
      const samPage = await openPage(sam, `/p/${plan.id}`);
      const alexPage = await openPage(alex, `/p/${plan.id}`);
      await setTheme(samPage, theme);
      await setTheme(alexPage, theme);
      await samPage.locator(".lit-title").waitFor();
      await alexPage.locator(".lit-title").waitFor();
      await page.waitForTimeout(800);
      const clip = { x: 240, y: 0, width: W - 240, height: 620 };
      const rec = new Recorder(page, clip);
      await rec.frame(6);
      // Sam adds a goal, Alex adds a milestone, interleaved like real typing.
      const samLine = "Publish a migration guide for every import format";
      const alexLine = "Record a two-minute product tour";
      await caretAtEnd(samPage, "No data-loss incidents, ever");
      await samPage.keyboard.press("Enter");
      await caretAtEnd(alexPage, "Docs and onboarding emails");
      await alexPage.keyboard.press("Enter");
      await page.waitForTimeout(250);
      await rec.frame(2);
      const steps = Math.max(samLine.length, alexLine.length);
      const STEP = 3;
      for (let i = 0; i < steps; i += STEP) {
        if (i < samLine.length) await samPage.keyboard.type(samLine.slice(i, i + STEP));
        if (i < alexLine.length) await alexPage.keyboard.type(alexLine.slice(i, i + STEP));
        await page.waitForTimeout(260);
        // The poster: a frame from early in the typing, while both name labels still show
        // (the app shows a teammate's name for 2 s after their cursor moves).
        await rec.frame(1, i === STEP * 3);
      }
      await page.waitForTimeout(200);
      await rec.frame(24);
      await rec.finish("collab", theme, 8);
      // Undo their lines so the next theme starts from the same text.
      await removeLines(maya, plan.id, [samLine, alexLine]);
      await page.waitForTimeout(500);
      await samPage.close();
      await alexPage.close();
    }
  }

  // ---- An AI agent writes into the page live (through the REST API, as Maya)
  if (want("agent")) {
    const tok = await call<{ token: string }>(maya, "POST", "/api/tokens", { name: "Capture script" });
    const bearer = { Authorization: `Bearer ${tok.token}`, "content-type": "application/json" };
    const agentCall = async (url: string, data: unknown, method = "POST") => {
      const r = await fetch(BASE + url, { method, headers: bearer, body: JSON.stringify(data) });
      if (!r.ok) throw new Error(`agent ${url}: ${r.status} ${await r.text()}`);
      return r.json();
    };
    for (const theme of THEMES) {
      await goto(page, `/p/${plan.id}`);
      await setTheme(page, theme);
      await page.locator(".bn-editor").first().evaluate((el) => {
        const s = el.closest(".lit-scroller");
        s?.scrollTo({ top: s.scrollHeight });
      });
      await page.waitForTimeout(500);
      // The page's text column, where the agent's blocks arrive.
      const clip = { x: 370, y: 120, width: 770, height: 560 };
      const rec = new Recorder(page, clip);
      await rec.frame(12);
      const added: string[] = [];
      const steps = [
        h2("Risks"),
        bullet(tx("Import of very large workspaces is slow on small servers")),
        bullet(tx("Launch week support load; "), who(alex), tx(" to staff the inbox")),
        bullet(tx("Pricing page needs legal review before March 1")),
      ];
      for (const b of steps) {
        const r: any = await agentCall(`/api/agent/pages/${plan.id}/blocks`, { at: "end", blocks: [b] });
        added.push(...(r.blockIds ?? []));
        await page.waitForTimeout(250);
        await page.locator(".bn-editor").first().evaluate((el) => {
          const s = el.closest(".lit-scroller");
          s?.scrollTo({ top: s.scrollHeight });
        });
        await page.waitForTimeout(150);
        await rec.frame(9);
      }
      await rec.frame(30);
      await rec.finish("agent", theme, 12);
      // Remove the section again for the next theme.
      if (added.length) await agentCall(`/api/agent/pages/${plan.id}/blocks/delete`, { ids: added });
      await page.waitForTimeout(400);
    }
  }

  // Show a private project alongside the shared workspace in the sidebar.
  if (want("android")) await captureMobile("android", trip);
  if (want("hero") || want("iphone")) {
    const trip = await call<{ id: string }>(maya, "POST", "/api/agent/pages", {
      title: "Kyoto in spring",
      icon: "🌸",
      cover: "cover:4",
      isPrivate: true,
      blocks: [
        callout("🚄", "blue", tx("April 8–12", { bold: true }), tx(" · Four nights in Kyoto, then the train to Osaka.")),
        h2("Places to explore"),
        bullet(tx("Arashiyama", { bold: true }), tx(" for a walk through the bamboo grove before breakfast.")),
        bullet(tx("Nishiki Market", { bold: true }), tx(" for lunch. Look for the "), tx("matcha doughnuts", { backgroundColor: "yellow" }), tx(".")),
        bullet(tx("The Philosopher’s Path", { bold: true }), tx(" to see the cherry blossoms along the canal.")),
        h2("Before I go"),
        todo(true, tx("Book a room near the river")),
        todo(false, tx("Reserve a spot in the pottery class")),
        todo(false, tx("Pack the film camera and an extra roll")),
      ],
    });
    if (want("hero")) {
      await call(maya, "POST", `/api/favorites/${trip.id}`);
      await goto(page, `/p/${trip.id}`);
      await page.locator(".bn-editor").getByText("Before I go").waitFor();
      await scrollPage(page, 140);
      await shoot(page, "hero");
    }
    if (want("iphone")) await captureMobile("iphone", trip.id);
  }

  // Add the search examples last to keep them out of the other sidebar shots.
  const paletteClip = (p: Page) => around(p, [".lit-palette"], 0);
  if (want("search")) {
    const product = await call<{ id: string }>(maya, "POST", "/api/pages", { title: "Product" });
    for (const title of ["Launch checklist", "Launch day roles", "Launch timeline", "Launch metrics", "Launch meeting notes", "Launch FAQ"]) {
      await call(maya, "POST", "/api/pages", { parentId: product.id, title });
    }
    await goto(page, `/p/${product.id}`);
    await page.keyboard.press("ControlOrMeta+KeyK");
    const search = page.getByRole("dialog", { name: "Search", exact: true });
    await search.getByRole("combobox").fill("launch");
    await search.getByRole("option", { name: /Launch FAQ/ }).waitFor();
    await search.locator(".lit-qs-spinner").waitFor({ state: "hidden" });
    await shoot(page, "search", { clip: paletteClip });
    await page.keyboard.press("Escape");
  }

  if (want("commands")) {
    await goto(page, `/p/${handbook}`);
    await page.keyboard.press("ControlOrMeta+KeyP");
    const commands = page.getByRole("dialog", { name: "Command palette" });
    const move = commands.getByRole("option", { name: /^Move page to…/ });
    await move.hover();
    await page.mouse.move(W - 2, H - 2);
    await move.and(commands.locator('[aria-selected="true"]')).waitFor();
    await shoot(page, "commands", { clip: paletteClip });
    await page.keyboard.press("Escape");
  }

  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + "\n");
  syncHtmlSizes(manifest);
} catch (e) {
  problems.push(`FAILED: ${(e as Error).stack ?? e}`);
} finally {
  await cleanup();
}

function isoDays(d: number) {
  const t = new Date(Date.now() + d * 86400000);
  return t.toISOString().slice(0, 10);
}

if (consoleErrors.length) {
  console.log(`\n[capture] ${consoleErrors.length} console error(s) in the app:`);
  for (const e of consoleErrors) console.log("  -", e);
}
if (problems.length) {
  console.log("\n[capture] Problems:");
  for (const p of problems) console.log("  -", p);
  process.exitCode = 1;
} else console.log("\n[capture] Done.");
