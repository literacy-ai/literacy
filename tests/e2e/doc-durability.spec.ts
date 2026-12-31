// Page content is never lost when saves fail for a while (a database outage) or when two
// servers edit the same page (a deploy overlap). Saves of one page are made to fail by a
// trigger on docs that this spec installs and drops. Storage tests use the browser, other
// tests use the collaboration client in yclient.ts to stand in for an open tab.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import * as Y from "yjs";
import { test, expect, type Page } from "@playwright/test";
import { adminUrl, e2eDbUrl, query, withDb } from "./pg";
import { BASE, DB, E2E, PORT, T, attachServerOutputOnFailure, call, expectAlive, ok, signIn, sleep, startFresh, type Srv } from "./fresh";
import { yAppendParagraph, yConnect, yText, type YClient } from "./yclient";

attachServerOutputOnFailure();
test.describe.configure({ mode: "serial" });

/** The text of a page as stored in the database. */
async function storedText(pageId: string): Promise<string> {
  const rows = await query<{ state: Buffer }>(DB, "SELECT state FROM docs WHERE page_id = $1", [pageId]);
  if (!rows.length) return "";
  const doc = new Y.Doc();
  Y.applyUpdate(doc, new Uint8Array(rows[0].state));
  return yText(doc);
}

/** From now on every save of this page fails, until allowSaves(). */
async function failSaves(pageId: string) {
  if (!/^[a-z0-9]+$/.test(pageId)) throw new Error("unexpected page id");
  await withDb(DB, async (c) => {
    await c.query(`CREATE OR REPLACE FUNCTION e2e_fail_save() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.page_id = '${pageId}' THEN RAISE EXCEPTION 'e2e outage: saves of this page fail'; END IF; RETURN NEW; END $$`);
    await c.query("DROP TRIGGER IF EXISTS e2e_fail_save ON docs");
    await c.query("CREATE TRIGGER e2e_fail_save BEFORE INSERT OR UPDATE ON docs FOR EACH ROW EXECUTE FUNCTION e2e_fail_save()");
  });
}

async function allowSaves() {
  await withDb(DB, async (c) => {
    await c.query("DROP TRIGGER IF EXISTS e2e_fail_save ON docs");
    await c.query("DROP FUNCTION IF EXISTS e2e_fail_save()");
  });
}

/** Wait until the server has every change the client sent. */
async function sent(c: YClient) {
  await expect.poll(() => c.provider.hasUnsyncedChanges, { timeout: 10_000 }).toBe(false);
}

/** Count of failed saves in the server log (Hocuspocus logs each one). */
const failures = (srv: Srv) => srv.output().split("e2e outage").length - 1;

/** A second server on the fresh server's database (another data folder), on E2E_PORT+9. */
async function startSecond(): Promise<{ base: string; stop: (hard?: boolean) => Promise<void> }> {
  const port = E2E + 9;
  const base = `http://localhost:${port}`;
  const dir = path.resolve(`e2e-runs/${E2E}/second`);
  fs.rmSync(dir, { recursive: true, force: true });
  const out: string[] = [];
  const proc = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dir,
      DATABASE_URL: e2eDbUrl(PORT),
      DIST_DIR: path.resolve(`e2e-runs/${E2E}/dist`),
      PUBLIC_URL: base,
      TRUST_PROXY: "",
      AGENT_RATE_LIMIT: "",
      DEMO_MODE: "",
      DEV_LOGIN: "",
      AUTO_JOIN_WORKSPACE: "default",
      SAMPLE_CONTENT: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout!.on("data", (d) => out.push(String(d)));
  proc.stderr!.on("data", (d) => out.push(String(d)));
  let exited = false;
  proc.on("exit", () => (exited = true));
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (exited) throw new Error(`second server exited:\n${out.join("")}`);
    try {
      if ((await fetch(`${base}/auth/config`)).ok) break;
    } catch {}
    if (Date.now() > deadline) {
      proc.kill("SIGKILL");
      throw new Error(`second server did not start:\n${out.join("")}`);
    }
    await sleep(100);
  }
  return {
    base,
    stop: async (hard = false) => {
      if (exited) return;
      const done = new Promise((r) => proc.once("exit", r));
      proc.kill(hard ? "SIGKILL" : "SIGTERM");
      const killer = setTimeout(() => proc.kill("SIGKILL"), 10_000);
      await done;
      clearTimeout(killer);
    },
  };
}

const desktopOptions = { userAgent: "Mozilla/5.0 LiteracyDesktop/1" };
const editorOf = (view: Page) => view.locator(".lit-editor:not(.lit-loading) .bn-editor");
const warned = (view: Page) => view.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));

async function interruptEdit(view: Page, url: string, draft: string) {
  let hold = false;
  await view.routeWebSocket(/\/collab/, ws => {
    const server = ws.connectToServer();
    ws.onMessage(message => { if (!hold) server.send(message); });
  });
  await view.goto(url);
  const editor = editorOf(view);
  await expect(editor).toContainText("Baseline");
  await editor.click();
  await view.keyboard.press("End");
  hold = true;
  await view.keyboard.insertText(draft);
  await expect(editor).toContainText(draft);
  expect(await warned(view)).toBe(true);
  return () => { hold = false; };
}

test.describe("document durability", () => {
  let srv: Srv;
  test.beforeAll(async () => {
    srv = await startFresh();
  });
  test.afterAll(async () => {
    await allowSaves().catch(() => {});
    await srv?.stop();
  });

  test("typing during a database outage is stored once it ends, with the tab open and after it closes @smoke", async () => {
    test.setTimeout(120_000);
    const me = await signIn({ name: `Olga ${T}` });
    const page = await ok(me, "POST", "/api/pages", { title: `Outage ${T}` });
    const tab = yConnect(BASE, me.cookie, page.id);
    await tab.synced;
    yAppendParagraph(tab.doc, "Before the outage");
    await expect.poll(() => storedText(page.id)).toContain("Before the outage");

    // 1. The tab stays open: once saves work again, the server stores it without more typing.
    await failSaves(page.id);
    let seen = failures(srv);
    try {
      yAppendParagraph(tab.doc, "Typed during outage one");
      await sent(tab);
      await expect.poll(() => failures(srv), { timeout: 15_000 }).toBeGreaterThan(seen);
      expect(await storedText(page.id)).not.toContain("Typed during outage one");
    } finally {
      await allowSaves();
    }
    await expect.poll(() => storedText(page.id), { timeout: 30_000 }).toContain("Typed during outage one");

    // 2. The tab closes while the page is unsaved: the server keeps it until a save works.
    await failSaves(page.id);
    seen = failures(srv);
    try {
      yAppendParagraph(tab.doc, "Typed during outage two");
      await sent(tab);
      await expect.poll(() => failures(srv), { timeout: 15_000 }).toBeGreaterThan(seen);
      tab.close();
      await sleep(2000); // Hocuspocus would unload the page now
    } finally {
      await allowSaves();
    }
    await expect.poll(() => storedText(page.id), { timeout: 30_000 }).toContain("Typed during outage two");
    const text = await storedText(page.id);
    for (const t of ["Before the outage", "Typed during outage one", "Typed during outage two"]) expect(text).toContain(t);

    const again = yConnect(BASE, me.cookie, page.id);
    await again.synced;
    expect(yText(again.doc)).toContain("Typed during outage two");
    again.close();
    await expectAlive(srv);
  });

  test("agent edits, comments and restores answer 503 during an outage and change nothing", async () => {
    test.setTimeout(90_000);
    const me = await signIn({ name: `Abe ${T}` });
    const page = await ok(me, "POST", "/api/pages", { title: `Agent outage ${T}` });
    await ok(me, "PUT", `/api/agent/pages/${page.id}/content`, { markdown: "First version." });
    await expect.poll(() => storedText(page.id)).toContain("First version.");
    const versions = await ok(me, "GET", `/api/pages/${page.id}/history`);
    expect(versions.length).toBeGreaterThan(0);

    // Not open anywhere (a direct connection only), then open in a tab.
    for (const open of [false, true]) {
      const tab = open ? yConnect(BASE, me.cookie, page.id) : null;
      await tab?.synced;
      await failSaves(page.id);
      try {
        const put = await call(me, "PUT", `/api/agent/pages/${page.id}/content`, { markdown: `Agent text ${open}` });
        expect(put.status, put.text).toBe(503);
        const add = await call(me, "POST", `/api/agent/pages/${page.id}/blocks`, { markdown: `Added text ${open}` });
        expect(add.status, add.text).toBe(503);
        const thread = await call(me, "POST", `/api/pages/${page.id}/threads`, {
          initialComment: { body: [{ type: "paragraph", content: [{ type: "text", text: "A comment", styles: {} }] }] },
        });
        expect(thread.status, thread.text).toBe(503);
        const restore = await call(me, "POST", `/api/pages/${page.id}/history/${versions[0].id}/restore`);
        expect(restore.status, restore.text).toBe(503);
        // Nothing reached the live document either.
        const live = await ok(me, "GET", `/api/agent/pages/${page.id}?format=markdown`);
        expect(live.markdown).not.toContain("Agent text");
        expect(live.markdown).not.toContain("Added text");
        if (tab) expect(yText(tab.doc)).not.toContain("Agent text");
      } finally {
        await allowSaves();
      }
      tab?.close();
    }
    await sleep(1500);
    const text = await storedText(page.id);
    expect(text).toContain("First version.");
    expect(text).not.toContain("Agent text");
    expect(text).not.toContain("Added text");
    // Saves work again.
    await ok(me, "PUT", `/api/agent/pages/${page.id}/content`, { markdown: "After the outage." });
    await expect.poll(() => storedText(page.id)).toContain("After the outage.");
  });

  test("a restore keeps the live document, not the stored one, as the version to undo it", async () => {
    const me = await signIn({ name: `Rhea ${T}` });
    const page = await ok(me, "POST", "/api/pages", { title: `Restore ${T}` });
    const tab = yConnect(BASE, me.cookie, page.id);
    await tab.synced;
    yAppendParagraph(tab.doc, "Version one");
    await expect.poll(() => storedText(page.id)).toContain("Version one");
    const [v1] = await ok(me, "GET", `/api/pages/${page.id}/history`);

    // Typed a moment ago: not stored yet (saves wait for a pause in typing).
    yAppendParagraph(tab.doc, "Just typed");
    await sent(tab);
    await ok(me, "POST", `/api/pages/${page.id}/history/${v1.id}/restore`);
    const list = await ok(me, "GET", `/api/pages/${page.id}/history`);
    expect(list[0].preview).toContain("Just typed");
    await expect.poll(() => yText(tab.doc)).not.toContain("Just typed");
    tab.close();
  });

  test("a draft survives a hard crash after delivery but before PostgreSQL commits", { tag: "@browsers" }, async ({ page: browser }) => {
    const me = await signIn({ name: `Recovery ${T}` });
    const page = await ok(me, "POST", "/api/pages", { title: `Crash ${T}` });
    let writer = await startSecond();
    const editor = browser.locator(".lit-editor:not(.lit-loading) .bn-editor");
    const warning = browser.locator(".lit-topbar .lit-offline");
    try {
      await browser.context().addCookies([{ name: "lit_session", value: me.cookie.split("=")[1], url: writer.base }]);
      await browser.goto(`${writer.base}/p/${page.id}`);
      await editor.click();
      await browser.keyboard.type("Baseline ", { delay: 325 });
      await expect(warning).toHaveCount(0);
      await expect.poll(() => storedText(page.id)).toContain("Baseline");
      await failSaves(page.id);
      await browser.keyboard.type("Recover me");
      await expect(warning).toHaveText("Unsynced edits");
      expect(await browser.evaluate(() => Object.keys(sessionStorage).some(k => k.startsWith("lit:pending:")))).toBe(true);
      expect(await storedText(page.id)).not.toContain("Recover me");
      // Lose the server copy and the client document. Only the session
      // checkpoint should bring the edit back when the page reloads.
      await writer.stop(true);
      browser.once("dialog", d => d.accept());
      await browser.goto("about:blank");
      await allowSaves();
      writer = await startSecond();
      await browser.goto(`${writer.base}/p/${page.id}`);
      await expect(editor).toContainText("Recover me");
      await expect.poll(() => storedText(page.id)).toContain("Recover me");
      await expect.poll(() => browser.evaluate(() => Object.keys(sessionStorage).filter(k => k.startsWith("lit:pending:")))).toEqual([]);
      await expect(warning).toHaveCount(0);
      await writer.stop(true);
      expect((await storedText(page.id)).match(/Recover me/g)).toHaveLength(1);
    } finally {
      await allowSaves();
      await writer.stop();
    }
  });

  for (const mode of ["web", "desktop"]) {
    // The desktop app is always Chromium.
    test(`${mode} protects a draft through a failed checkpoint, workspace switch and reload, then saves it`, { tag: mode === "web" ? "@browsers" : [] }, async ({ browser }) => {
      const me = await signIn({ name: `Draft ${mode} ${T}` });
      const { workspace } = await ok(me, "GET", "/api/bootstrap");
      const page = await ok(me, "POST", "/api/pages", { title: `Draft ${mode}` });
      await ok(me, "PUT", `/api/agent/pages/${page.id}/content`, { markdown: "Baseline" });
      const team = await ok(me, "POST", "/api/workspaces", { name: `Separate ${mode}` });
      const writer = await startSecond();
      const url = `${writer.base}/p/${page.id}`;
      const draft = "Recovered שלום";
      const options = mode === "web" ? {} : desktopOptions;
      let app = await browser.newContext(options);
      try {
        await app.addCookies([{ name: "lit_session", value: me.cookie.split("=")[1], url: writer.base }]);
        let view = await app.newPage();
        await view.addInitScript(() => {
          const write = Storage.prototype.setItem;
          Storage.prototype.setItem = function (key, value) {
            if (key.startsWith("lit:pending:") && !sessionStorage.getItem("allowDrafts")) throw new DOMException("Full", "QuotaExceededError");
            write.call(this, key, value);
          };
        });
        const resume = await interruptEdit(view, url, draft);
        const switchTo = async (id: string) => {
          await view.locator(".lit-sidebar .lit-workspace").click();
          await view.locator(`.lit-ws-menu [data-workspace-id="${id}"]`).click();
        };
        await switchTo(team.id);
        await expect(view.locator(".lit-toast")).toContainText("Couldn’t store your draft");
        await expect(editorOf(view)).toContainText(draft);
        expect(await warned(view)).toBe(true);
        await view.evaluate(() => sessionStorage.setItem("allowDrafts", "1"));
        await switchTo(team.id);
        await expect(view.locator(".lit-workspace-name")).toHaveText(team.name);
        await expect(editorOf(view)).toHaveCount(0);
        expect(await warned(view)).toBe(true);
        expect(await storedText(page.id)).not.toContain(draft);
        if (mode === "web") {
          expect(await view.evaluate(() => Object.keys(localStorage).some(k => k.startsWith("lit:pending:")))).toBe(false);
          resume();
          view.once("dialog", d => d.accept());
          await view.reload();
        } else {
          // A fresh renderer has neither session storage nor the old window ID.
          const storageState = await app.storageState();
          await app.close();
          app = await browser.newContext({ ...options, storageState });
          view = await app.newPage();
          await view.goto(writer.base);
        }
        await expect(view.locator(".lit-workspace-name")).toHaveText(team.name);
        // Saved in the background, from the other workspace, without opening the page.
        await expect.poll(() => storedText(page.id)).toContain(draft);
        await expect.poll(() => warned(view)).toBe(false);
        await expect(view.locator(".lit-topbar .lit-offline")).toHaveCount(0);
        await switchTo(workspace.id);
        await view.locator(`.lit-tree-item[data-id="${page.id}"]`).first().click();
        await expect(editorOf(view)).toContainText(draft);
        await view.reload();
        await expect(editorOf(view)).toContainText(draft);
        for (const text of ["Baseline", draft]) expect((await storedText(page.id)).split(text)).toHaveLength(2);
      } finally {
        await app.close();
        await writer.stop();
      }
    });
  }

  test("desktop drafts stay separate between live windows and replay only after renewed write access", async ({ browser }) => {
    const me = await signIn({ name: `Desktop author ${T}` });
    const other = await signIn({ name: `Desktop reader ${T}` });
    const page = await ok(me, "POST", "/api/pages", { title: "Two windows" });
    await ok(me, "PUT", `/api/agent/pages/${page.id}/content`, { markdown: "Baseline" });
    const writer = await startSecond();
    const url = `${writer.base}/p/${page.id}`;
    const cookie = (who: typeof me) => ({ name: "lit_session", value: who.cookie.split("=")[1], url: writer.base });
    const app = await browser.newContext(desktopOptions);
    const keys = (view: Page) => view.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith("lit:pending:")));
    try {
      await app.addCookies([cookie(me)]);
      const a = await app.newPage();
      await interruptEdit(a, url, "First writer");
      const b = await app.newPage();
      await interruptEdit(b, url, "Second writer");
      await expect(editorOf(b)).not.toContainText("First writer");
      expect(await keys(b)).toHaveLength(2);
      await a.close();
      await b.close();
      for (const who of [other, me]) {
        if (who === me) await ok(me, "PATCH", `/api/pages/${page.id}`, { locked: true });
        await app.addCookies([cookie(who)]);
        const view = await app.newPage();
        await view.goto(url);
        await expect(editorOf(view)).toContainText("Baseline");
        await expect(editorOf(view)).not.toContainText("writer");
        expect(await keys(view)).toHaveLength(2);
        await view.close();
      }
      await ok(me, "PATCH", `/api/pages/${page.id}`, { locked: false });
      const view = await app.newPage();
      await view.goto(url);
      await expect(editorOf(view)).toContainText("First writer");
      await expect(editorOf(view)).toContainText("Second writer");
      await expect.poll(() => keys(view)).toEqual([]);
      for (const text of ["Baseline", "First writer", "Second writer"]) expect((await storedText(page.id)).split(text)).toHaveLength(2);
    } finally {
      await app.close();
      await writer.stop();
    }
  });

  test("a mobile draft survives a killed WebView and replays only for its writer with current edit access", { tag: "@browsers" }, async ({ browser }) => {
    const me = await signIn({ name: `Mobile author ${T}` });
    const other = await signIn({ name: `Mobile teammate ${T}` });
    const { workspace } = await ok(me, "GET", "/api/bootstrap");
    const page = await ok(me, "POST", "/api/pages", { title: `Phone notes ${T}` });
    const key = `lit:pending:${me.user.id}:${workspace.id}:${page.id}`;
    const writer = await startSecond();
    const url = `${writer.base}/p/${page.id}`;
    const options = { userAgent: "Mozilla/5.0 Mobile LiteracyMobile/1.0", viewport: { width: 390, height: 844 } };
    const cookie = (who: typeof me) => ({ name: "lit_session", value: who.cookie.split("=")[1], url: writer.base });
    const draft = "Unsynced שלום";
    let app = await browser.newContext(options);
    try {
      await app.addCookies([cookie(me)]);
      const first = await app.newPage();
      let hold = false;
      await first.routeWebSocket(/\/collab/, ws => {
        const server = ws.connectToServer();
        ws.onMessage(message => { if (!hold) server.send(message); });
      });
      await first.goto(url);
      await first.locator(".lit-editor:not(.lit-loading) .bn-editor").click();
      hold = true;
      await first.keyboard.insertText(draft);
      // Snapshot *before* a chance to flush at pagehide. The next WebView has
      // no sessionStorage, in-memory document or edits on the server to use.
      const state = await app.storageState();
      await app.close();
      expect(state.origins[0].localStorage.find(item => item.name === key)?.value).toBeTruthy();
      expect(await storedText(page.id)).not.toContain(draft);
      app = await browser.newContext({ ...options, storageState: state });
      const open = async (who: typeof me, recover: boolean) => {
        await app.addCookies([cookie(who)]);
        const view = await app.newPage();
        await view.goto(url);
        const editor = view.locator(".lit-editor:not(.lit-loading) .bn-editor");
        await expect(editor).toBeVisible();
        const saved = () => view.evaluate(k => localStorage.getItem(k), key);
        if (recover) {
          await expect(editor).toContainText(draft);
          await expect.poll(saved).toBeNull();
          expect((await storedText(page.id)).split(draft)).toHaveLength(2);
        } else {
          await expect(editor).not.toContainText(draft);
          expect(await saved()).toBeTruthy();
        }
        await view.close();
      };
      await open(other, false);
      await ok(me, "PATCH", `/api/pages/${page.id}`, { locked: true });
      await open(me, false);
      await ok(me, "PATCH", `/api/pages/${page.id}`, { locked: false });
      await open(me, true);
    } finally {
      await app.close();
      await writer.stop();
    }
  });

  test("desktop keeps other workspace drafts separate and logout discards only the current account's edits", async ({ browser }) => {
    const me = await signIn({ name: `Travel writer ${T}` });
    const page = await ok(me, "POST", "/api/pages", { title: `Home notes ${T}` });
    const draft = new Y.Doc();
    yAppendParagraph(draft, "Other workspace text");
    const key = `lit:pending:${me.user.id}:otherworkspace:${page.id}:closedwindow`;
    const other = `lit:pending:otheruser:otherworkspace:${page.id}:closedwindow`;
    const writer = await startSecond();
    const app = await browser.newContext(desktopOptions);
    try {
      await app.addCookies([{ name: "lit_session", value: me.cookie.split("=")[1], url: writer.base }]);
      const view = await app.newPage();
      await view.goto(writer.base + "/auth/config");
      await view.evaluate(([a, b, payload]) => {
        localStorage.setItem(a, payload);
        localStorage.setItem(b, payload);
      }, [key, other, Buffer.from(Y.encodeStateAsUpdate(draft)).toString("base64")]);
      await view.goto(`${writer.base}/p/${page.id}`);
      const editor = view.locator(".lit-editor:not(.lit-loading) .bn-editor");
      await expect(editor).toBeVisible();
      await expect(editor).not.toContainText("Other workspace text");
      await view.locator(".lit-sidebar .lit-workspace").click();
      await view.getByText("Log out", { exact: true }).click();
      const confirm = view.getByRole("alertdialog");
      await expect(confirm).toContainText("discard unsynced edits");
      await confirm.getByRole("button", { name: "Log out" }).click();
      await expect(view.locator(".lit-login")).toBeVisible();
      expect(await view.evaluate(k => localStorage.getItem(k), key)).toBeNull();
      expect(await view.evaluate(k => localStorage.getItem(k), other)).toBeTruthy();
    } finally {
      await app.close();
      await writer.stop();
    }
  });

  test("a leftover draft saves in the background; one that can't is listed and can be discarded", async ({ page: browser }) => {
    const me = await signIn({ name: `Leftover ${T}` });
    const { workspace } = await ok(me, "GET", "/api/bootstrap");
    const notes = await ok(me, "POST", "/api/pages", { title: `Leftover notes ${T}` });
    const locked = await ok(me, "POST", "/api/pages", { title: `Locked notes ${T}` });
    const elsewhere = await ok(me, "POST", "/api/pages", { title: `Somewhere else ${T}` });
    const writer = await startSecond();
    const peer = yConnect(writer.base, me.cookie, notes.id);
    const key = (id: string) => `lit:pending:${me.user.id}:${workspace.id}:${id}`;
    try {
      await peer.synced;
      yAppendParagraph(peer.doc, "Baseline");
      await expect.poll(() => storedText(notes.id)).toContain("Baseline");
      // An edit whose save receipt never arrived (a restart, say): still stored in this tab.
      const copy = new Y.Doc();
      Y.applyUpdate(copy, Y.encodeStateAsUpdate(peer.doc));
      yAppendParagraph(copy, "Saved in the background");
      const update = Buffer.from(Y.encodeStateAsUpdate(copy, Y.encodeStateVector(peer.doc))).toString("base64");
      // And one for a page nobody can edit now.
      const other = new Y.Doc();
      yAppendParagraph(other, "Never saved");
      await ok(me, "PATCH", `/api/pages/${locked.id}`, { locked: true });
      await browser.context().addCookies([{ name: "lit_session", value: me.cookie.split("=")[1], url: writer.base }]);
      await browser.addInitScript(([a, b, x, y]) => {
        if (sessionStorage.getItem("seeded")) return;
        sessionStorage.setItem("seeded", "1");
        sessionStorage.setItem(a, x);
        sessionStorage.setItem(b, y);
      }, [key(notes.id), key(locked.id), update, Buffer.from(Y.encodeStateAsUpdate(other)).toString("base64")]);
      // Open a different page: the drafts are not for it.
      await browser.goto(`${writer.base}/p/${elsewhere.id}`);
      await expect(browser.locator(".lit-editor:not(.lit-loading) .bn-editor")).toBeVisible();
      await expect.poll(() => storedText(notes.id)).toContain("Saved in the background");
      await expect.poll(() => browser.evaluate(k => sessionStorage.getItem(k), key(notes.id))).toBeNull();
      expect((await storedText(notes.id)).split("Saved in the background")).toHaveLength(2);
      // The locked page's draft stays, and the label says which page and why.
      const chip = browser.locator(".lit-topbar .lit-offline");
      await expect(chip).toHaveText("Unsynced edits");
      await chip.click();
      const list = browser.locator(".lit-unsynced");
      await expect(list.locator("li")).toHaveCount(1);
      await expect(list.locator(".lit-unsynced-page")).toHaveText(locked.title);
      await expect(list.locator(".lit-unsynced-state")).toHaveText("You can’t edit this page now.");
      await list.getByRole("button", { name: "Discard" }).click();
      const confirm = browser.getByRole("alertdialog");
      await expect(confirm).toContainText(`Discard the unsaved edits on “${locked.title}”?`);
      await confirm.getByRole("button", { name: "Discard" }).click();
      await expect(chip).toHaveCount(0);
      expect(await browser.evaluate(k => sessionStorage.getItem(k), key(locked.id))).toBeNull();
      expect(await storedText(locked.id)).not.toContain("Never saved");
    } finally {
      peer.close();
      await writer.stop();
    }
  });

  test("a recovered draft waits for missing collaborative dependencies before clearing", async ({ page: browser }) => {
    const me = await signIn({ name: `Dependency ${T}` });
    const { workspace } = await ok(me, "GET", "/api/bootstrap");
    const page = await ok(me, "POST", "/api/pages", { title: `Dependency ${T}` });
    const writer = await startSecond();
    const peer = yConnect(writer.base, me.cookie, page.id);
    const key = `lit:pending:${me.user.id}:${workspace.id}:${page.id}`;
    try {
      await peer.synced;
      yAppendParagraph(peer.doc, "Baseline");
      await expect.poll(() => storedText(page.id)).toContain("Baseline");
      // Only the second writer's draft survived in this tab. It depends
      // on another tab's unsaved paragraph that will arrive later.
      const first = new Y.Doc();
      Y.applyUpdate(first, Y.encodeStateAsUpdate(peer.doc));
      yAppendParagraph(first, "First writer");
      const second = new Y.Doc();
      Y.applyUpdate(second, Y.encodeStateAsUpdate(first));
      yAppendParagraph(second, "Dependent edit");
      const update = Y.encodeStateAsUpdate(second, Y.encodeStateVector(first));
      await browser.context().addCookies([{ name: "lit_session", value: me.cookie.split("=")[1], url: writer.base }]);
      await browser.addInitScript(([k, value]) => sessionStorage.setItem(k, value), [key, Buffer.from(update).toString("base64")]);
      await browser.goto(`${writer.base}/p/${page.id}`);
      await expect(browser.locator(".lit-topbar .lit-offline")).toHaveText("Unsynced edits");
      expect(await browser.evaluate(k => sessionStorage.getItem(k), key)).toBeTruthy();
      Y.applyUpdate(peer.doc, Y.encodeStateAsUpdate(first));
      await expect.poll(() => storedText(page.id)).toContain("Dependent edit");
      await expect.poll(() => browser.evaluate(k => sessionStorage.getItem(k), key)).toBeNull();
      await expect(browser.locator(".lit-topbar .lit-offline")).toHaveCount(0);
    } finally {
      peer.close();
      await writer.stop();
    }
  });

  test("a server restart (a deploy) keeps the open page, its editor and an unsent comment", async ({ browser }) => {
    test.setTimeout(120_000);
    const me = await signIn({ name: `Deploy ${T}` });
    const page = await ok(me, "POST", "/api/pages", { title: `Deploy ${T}` });
    await ok(me, "POST", `/api/agent/pages/${page.id}/blocks`, { markdown: "We ship the beta in March." });
    let server = await startSecond();
    const app = await browser.newContext();
    try {
      await app.addCookies([{ name: "lit_session", value: me.cookie.split("=")[1], url: server.base }]);
      const view = await app.newPage();
      await view.goto(`${server.base}/p/${page.id}`);
      const ed = editorOf(view).first(); // the comment box is an editor too
      await expect(ed).toContainText("beta");
      await ed.evaluate((el) => el.setAttribute("data-before-restart", ""));
      // A comment being written on "beta".
      await ed.getByText("We ship the beta in March.").click();
      await ed.evaluate((root) => {
        const text = root.querySelector("p")!.firstChild!;
        const at = text.textContent!.indexOf("beta");
        const range = document.createRange();
        range.setStart(text, at);
        range.setEnd(text, at + 4);
        const sel = getSelection()!;
        sel.removeAllRanges();
        sel.addRange(range);
      });
      await view.locator(".bn-formatting-toolbar button[aria-label*='omment']").first().click();
      const box = view.locator(".lit-thread-new .bn-comment-editor .bn-editor[contenteditable='true']");
      await expect(box).toBeFocused();
      await view.keyboard.type("Is this the date?");

      await server.stop();
      const chip = view.locator(".lit-topbar .lit-offline");
      await expect(chip).toHaveText("Reconnecting…");
      await expect(chip).toHaveAttribute("title", /Can’t reach the server/);
      // The page stays as it was: no loading placeholder, the same editor, the box and its text.
      await expect(view.locator(".lit-editor.lit-loading")).toHaveCount(0);
      await expect(ed).toContainText("beta");
      await expect(box).toHaveText("Is this the date?");

      server = await startSecond();
      await expect(chip).toHaveCount(0, { timeout: 20_000 });
      await expect(view.locator(".lit-editor.lit-loading")).toHaveCount(0);
      await expect(view.locator(".bn-editor[data-before-restart]")).toHaveCount(1);
      await box.click();
      await view.keyboard.press("End");
      await view.keyboard.type(" Yes.");
      await view.keyboard.press("Enter");
      await expect(ed.locator(".bn-thread-mark")).toHaveText("beta");
      // And it reached the server.
      await expect.poll(async () => JSON.stringify((await call(me, "GET", `/api/agent/pages/${page.id}/comments`)).json)).toContain("Is this the date? Yes.");
    } finally {
      await app.close();
      await server.stop();
    }
  });

  test("a graceful restart flushes the last acknowledged edit before the normal save delay", async () => {
    const me = await signIn({ name: `Restart ${T}` });
    const page = await ok(me, "POST", "/api/pages", { title: `Shutdown ${T}` });
    const writer = await startSecond();
    const tab = yConnect(writer.base, me.cookie, page.id);
    try {
      await tab.synced;
      yAppendParagraph(tab.doc, "Last edit before shutdown");
      await sent(tab);
    } finally {
      // Stop while the editor is still connected. Closing the tab would trigger a save.
      await writer.stop();
      tab.close();
    }
    expect(await storedText(page.id)).toContain("Last edit before shutdown");
    const reopened = yConnect(BASE, me.cookie, page.id);
    try {
      await reopened.synced;
      expect(yText(reopened.doc)).toContain("Last edit before shutdown");
    } finally {
      reopened.close();
    }
  });

  test("two servers on one database keep each other's edits", async () => {
    test.setTimeout(120_000);
    const me = await signIn({ name: `Tess ${T}` });
    const page = await ok(me, "POST", "/api/pages", { title: `Two servers ${T}` });
    const second = await startSecond();
    try {
      const one = yConnect(BASE, me.cookie, page.id);
      await one.synced;
      yAppendParagraph(one.doc, "Alpha from one");
      await expect.poll(() => storedText(page.id)).toContain("Alpha from one");

      const two = yConnect(second.base, me.cookie, page.id);
      await two.synced;
      expect(yText(two.doc)).toContain("Alpha from one");
      yAppendParagraph(two.doc, "Bravo from two");
      await expect.poll(() => storedText(page.id)).toContain("Bravo from two");

      // Server one never saw Bravo: its next save must not drop it.
      yAppendParagraph(one.doc, "Charlie from one");
      await expect.poll(() => storedText(page.id)).toContain("Charlie from one");
      await sleep(1500);
      let text = await storedText(page.id);
      for (const t of ["Alpha from one", "Bravo from two", "Charlie from one"]) expect(text).toContain(t);

      // And server two's next save keeps Charlie.
      yAppendParagraph(two.doc, "Delta from two");
      await expect.poll(() => storedText(page.id)).toContain("Delta from two");
      await sleep(1500);
      text = await storedText(page.id);
      for (const t of ["Alpha from one", "Bravo from two", "Charlie from one", "Delta from two"]) expect(text).toContain(t);
      one.close();
      two.close();
    } finally {
      await second.stop();
    }
    await expectAlive(srv);
  });
});

// ---------------------------------------------------------------------------
// A save stuck on a database connection that died without a word (a network drop): the
// database is gone from the other end, but the server's query never gets an answer or an error.
// A TCP proxy between the server and Postgres cuts one connection that way.

type Proxy = { port: number; cutWaiting: () => number; close: () => Promise<void> };

/**
 * Forward E2E_PORT+7 to the test database server. cutWaiting() turns the connections that wait
 * for an answer (sent last, nothing back since) into black holes.
 */
async function startProxy(): Promise<Proxy> {
  const target = new URL(adminUrl());
  const port = E2E + 7;
  const pairs = new Set<{ down: net.Socket; up: net.Socket; dead: boolean; waiting: boolean }>();
  const all = new Set<net.Socket>();
  const server = net.createServer((down) => {
    const up = net.connect(Number(target.port || 5432), target.hostname);
    all.add(down).add(up);
    const pair = { down, up, dead: false, waiting: false };
    pairs.add(pair);
    down.on("data", (d) => {
      if (pair.dead) return;
      pair.waiting = true;
      up.write(d);
    });
    up.on("data", (d) => {
      if (pair.dead) return;
      pair.waiting = false;
      down.write(d);
    });
    const end = () => {
      if (pair.dead) return; // the server's side stays open and silent
      down.destroy();
      up.destroy();
    };
    down.on("close", end).on("error", end);
    up.on("close", end).on("error", end);
  });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  return {
    port,
    cutWaiting: () => {
      let n = 0;
      for (const pair of pairs) {
        if (pair.dead || !pair.waiting) continue;
        pair.dead = true;
        pair.up.destroy(); // Postgres sees the client leave; the server hears nothing
        n++;
      }
      return n;
    },
    close: async () => {
      for (const s of all) s.destroy();
      await new Promise((r) => server.close(r));
    },
  };
}

test.describe("a save stuck on a dead database connection", () => {
  let srv: Srv;
  let proxy: Proxy;
  test.beforeAll(async () => {
    proxy = await startProxy();
    const url = new URL(e2eDbUrl(PORT));
    url.hostname = "127.0.0.1";
    url.port = String(proxy.port);
    srv = await startFresh({ DATABASE_URL: url.toString(), DOC_STORE_TIMEOUT_MS: "2000" });
  });
  test.afterAll(async () => {
    await srv?.stop();
    await proxy?.close();
  });

  test("does not hold back later saves: the text is stored once the database answers again @smoke", async () => {
    test.setTimeout(90_000);
    const me = await signIn({ name: `Hana ${T}` });
    const page = await ok(me, "POST", "/api/pages", { title: `Stuck save ${T}` });
    const tab = yConnect(BASE, me.cookie, page.id);
    await tab.synced;
    yAppendParagraph(tab.doc, "Before the hang");
    await expect.poll(() => storedText(page.id)).toContain("Before the hang");

    await withDb(DB, async (c) => {
      // The next save waits for this row; then its connection dies silently.
      await c.query("BEGIN");
      await c.query("SELECT 1 FROM docs WHERE page_id = $1 FOR UPDATE", [page.id]);
      yAppendParagraph(tab.doc, "Typed during the hang");
      await sent(tab);
      await expect
        .poll(async () => {
          const waiting = await query(
            DB,
            "SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock' AND query ILIKE '%INSERT INTO docs%'",
            [DB],
          );
          return waiting.length;
        }, { timeout: 15_000 })
        .toBe(1);
      // The stuck save, and any retry of it already waiting behind it (for the page's lock).
      expect(proxy.cutWaiting(), "connections cut").toBeGreaterThanOrEqual(1);
      await c.query("COMMIT");
    });

    await expect.poll(() => storedText(page.id), { timeout: 30_000 }).toContain("Typed during the hang");
    expect(srv.output()).toContain("counted as failed");
    tab.close();
    await expectAlive(srv);
  });
});
