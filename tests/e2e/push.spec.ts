// Push notifications: turning them on (the sidebar card, Settings), what the server sends and
// when (not while you look at Literacy, not after signing out), and opening a notification.
//
// Browsers' real push services aren't reachable from tests. A receiver on 127.0.0.1 stands in
// for one (the test servers allow it), and decrypts each message the way a browser does.
import http from "node:http";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Browser, Page } from "@playwright/test";
import { test, expect, signIn, newPage, pageErrors, startEmpty } from "./fixtures";

type Me = { id: string; name: string };
type Message = { title: string; body: string; tag: string; open?: { id: string; pageId: string; blockId: string | null; threadId: string | null } };
type Received = { path: string; headers: http.IncomingHttpHeaders; message: Message };

let n = 0;
async function person(browser: Browser, first: string) {
  const name = `${first} ${Date.now().toString(36).slice(-5)}${(n++).toString(36)}`;
  const page = await signIn(browser, name);
  const me = (await (await page.request.get("/auth/me")).json()).user as Me;
  return { page, me, name };
}

/** A push service on 127.0.0.1 for one browser: its keys, and what arrived (decrypted). */
async function receiver(status = 201) {
  const ecdh = crypto.createECDH("prime256v1");
  const pub = ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  const received: Received[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        received.push({ path: req.url ?? "", headers: req.headers, message: JSON.parse(decrypt(Buffer.concat(chunks))) });
      } catch (e) {
        received.push({ path: req.url ?? "", headers: req.headers, message: { title: `undecryptable: ${(e as Error).message}`, body: "", tag: "" } });
      }
      res.statusCode = status;
      res.end();
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const decrypt = (body: Buffer) => {
    const salt = body.subarray(0, 16);
    const idlen = body[20];
    const asPublic = body.subarray(21, 21 + idlen);
    const ikm = Buffer.from(crypto.hkdfSync("sha256", ecdh.computeSecret(asPublic), auth, Buffer.concat([Buffer.from("WebPush: info\0"), pub, asPublic]), 32));
    const cek = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
    const nonce = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
    const data = body.subarray(21 + idlen);
    const d = crypto.createDecipheriv("aes-128-gcm", cek, nonce);
    d.setAuthTag(data.subarray(data.length - 16));
    const plain = Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()]);
    return plain.subarray(0, -1).toString();
  };
  const port = (server.address() as AddressInfo).port;
  return {
    subscription: { endpoint: `http://127.0.0.1:${port}/push/${crypto.randomUUID()}`, keys: { p256dh: pub.toString("base64url"), auth: auth.toString("base64url") } },
    received,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}
type Receiver = Awaited<ReturnType<typeof receiver>>;

/**
 * The browser's question "Allow notifications?" is answered Allow. (Test browsers are like private
 * windows, where Chrome always says no.)
 */
async function allowNotifications(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(Notification, "permission", { get: () => localStorage.getItem("test:permission") ?? "default" });
    Notification.requestPermission = async () => (localStorage.setItem("test:permission", "granted"), "granted");
  });
  await page.reload();
  await expect(page.locator(".lit-sidebar")).toBeVisible();
}

/**
 * In this browser, the push service is the receiver: the page's PushManager hands out its
 * subscription (the rest is real: the service worker, the requests, the server).
 */
async function usePushService(page: Page, r: Receiver) {
  await page.addInitScript((sub) => {
    const fake = {
      endpoint: sub.endpoint,
      options: { applicationServerKey: null },
      toJSON: () => sub,
      unsubscribe: async () => (localStorage.removeItem("test:push-sub"), true),
    };
    PushManager.prototype.getSubscription = async () => (localStorage.getItem("test:push-sub") ? (fake as unknown as PushSubscription) : null);
    PushManager.prototype.subscribe = async () => (localStorage.setItem("test:push-sub", "1"), fake as unknown as PushSubscription);
  }, r.subscription);
  await allowNotifications(page);
}

/**
 * Notifications this window shows itself ("live": desktop apps, browsers without push) are recorded
 * in window.__shown instead of on screen. window.__focus(false) puts the window in the background
 * (the server then counts the person as away).
 */
async function recordNotifications(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __shown: { title: string; body: string; tag: string; data: unknown; click?: () => void }[]; __focus: (on: boolean) => void };
    w.__shown = [];
    let focused = true;
    document.hasFocus = () => focused;
    w.__focus = (on) => {
      focused = on;
      window.dispatchEvent(new Event(on ? "focus" : "blur"));
    };
    ServiceWorkerRegistration.prototype.showNotification = async function (title: string, o?: NotificationOptions) {
      w.__shown.push({ title, body: o?.body ?? "", tag: o?.tag ?? "", data: o?.data ?? null });
    };
    class Recorded {
      static get permission() {
        return "granted";
      }
      static requestPermission = async () => "granted";
      onclick: (() => void) | null = null;
      constructor(title: string, o?: NotificationOptions) {
        w.__shown.push({ title, body: o?.body ?? "", tag: o?.tag ?? "", data: null, click: () => this.onclick?.() });
      }
      close() {}
    }
    if (navigator.userAgent.includes("LiteracyDesktop/1")) (window as unknown as { Notification: unknown }).Notification = Recorded;
  });
}
const shown = (page: Page) => page.evaluate(() => (window as unknown as { __shown: { title: string; body: string; tag: string; data: unknown }[] }).__shown.map(({ title, body, tag, data }) => ({ title, body, tag, data })));
const setFocus = (page: Page, on: boolean) => page.evaluate((on) => (window as unknown as { __focus: (on: boolean) => void }).__focus(on), on);

/** Signed in in the desktop app (its user agent). */
async function desktopPerson(browser: Browser, first: string) {
  const name = `${first} ${Date.now().toString(36).slice(-5)}${(n++).toString(36)}`;
  const context = await browser.newContext({
    baseURL: `http://localhost:${process.env.E2E_PORT ?? 3100}`,
    viewport: { width: 1440, height: 900 },
    userAgent: "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/140.0 Safari/537.36 LiteracyDesktop/1",
  });
  await startEmpty(context);
  const page = await context.newPage();
  await recordNotifications(page);
  expect((await page.request.post("/auth/dev", { data: { name } })).ok()).toBeTruthy();
  await page.goto("/");
  await expect(page.locator(".lit-sidebar")).toBeVisible();
  const me = (await (await page.request.get("/auth/me")).json()).user as Me;
  return { page, me, name };
}

async function mention(page: Page, pageId: string, userId: string, text: string) {
  const r = await page.request.post(`/api/agent/pages/${pageId}/blocks`, {
    data: { blocks: [{ type: "paragraph", content: [`${text} `, { type: "mention", props: { user: userId } }] }] },
  });
  expect(r.ok(), await r.text()).toBeTruthy();
}

async function inboxItems(page: Page) {
  return ((await (await page.request.get("/api/inbox")).json()).items ?? []) as { id: string; readAt: number | null; snippet: string }[];
}

async function openNotificationSettings(page: Page) {
  await page.locator(".lit-sidebar .lit-workspace").click();
  await page.locator(".lit-ws-menu").getByRole("button", { name: "Settings" }).click();
  const settings = page.locator(".lit-ws-settings");
  await settings.locator(".lit-ws-nav").getByRole("tab", { name: "Notifications", exact: true }).click();
  return settings;
}

test.describe("push notifications", () => {
  test("turning them on from the sidebar; a mention arrives encrypted, and opening it goes to the text @smoke", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const sam = await person(browser, "Sam");
    const r = await receiver();
    await usePushService(sam.page, r);

    // The card asks first; the browser's own question comes with the click.
    const card = sam.page.locator(".lit-push-card");
    await expect(card).toContainText("Get notified");
    await card.getByRole("button", { name: "Turn on notifications" }).click();
    await expect(sam.page.getByText("Notifications are on in this browser")).toBeVisible();
    await expect(card).toHaveCount(0);

    // Sam isn't looking at Literacy: Maya's mention becomes a notification.
    await sam.page.goto("about:blank");
    const p = await newPage(maya.page, { title: "Launch plan" });
    await mention(maya.page, p.id, sam.me.id, "Kickoff notes for");
    await expect.poll(() => r.received.length, { timeout: 10_000 }).toBe(1);
    const got = r.received[0];
    expect(got.message.title).toBe(`${maya.name} mentioned you in Launch plan`);
    expect(got.message.body).toContain("Kickoff notes for");
    expect(got.message.tag).toBe(`page:${p.id}`);
    expect(got.message.open?.pageId).toBe(p.id);
    expect(got.message.open?.blockId).toBeTruthy();
    expect(got.headers["content-encoding"]).toBe("aes128gcm");
    expect(got.headers.authorization).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]{87}$/);
    expect(got.headers.ttl).toBe("86400");

    // A click opens a window at the page (sw.js): the text shows, and the notification is read.
    const open = got.message.open!;
    await sam.page.goto(`/p/${p.id}?push=${open.id}&push-block=${open.blockId}`);
    await expect(sam.page.locator(".lit-page .lit-user-mention")).toBeVisible();
    await expect(sam.page).not.toHaveURL(/push=/);
    await expect.poll(async () => (await inboxItems(sam.page)).find((it) => it.id === open.id)?.readAt ?? null).not.toBeNull();

    // Settings shows it on, sends a test, and turns it off.
    const settings = await openNotificationSettings(sam.page);
    const row = settings.locator('[data-setting="push"]');
    await expect(row.getByRole("switch")).toBeChecked();
    await settings.locator('[data-setting="push-test"]').getByRole("button", { name: "Send test" }).click();
    await expect(sam.page.getByText("Sent to 1 browser")).toBeVisible();
    expect(r.received.at(-1)?.message.title).toBe("Notifications are on");
    await row.getByRole("switch").click();
    await expect(row.getByRole("switch")).not.toBeChecked();
    expect((await sam.page.request.post("/api/push/test")).status()).toBe(409);
    await expect(sam.page.locator(".lit-push-card")).toBeVisible();

    expect(pageErrors(maya.page)).toEqual([]);
    expect(pageErrors(sam.page)).toEqual([]);
    await r.close();
    await maya.page.context().close();
    await sam.page.context().close();
  });

  test("nothing is sent while you look at Literacy, and signing out stops them", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const sam = await person(browser, "Sam");
    const r = await receiver();
    expect((await sam.page.request.post("/api/push/subscription", { data: r.subscription })).ok()).toBeTruthy();
    const p = await newPage(maya.page, { title: "Roadmap" });

    // Sam has Literacy in front of him: the Inbox gets it, no notification.
    await sam.page.bringToFront();
    await expect.poll(() => sam.page.evaluate(() => document.hasFocus())).toBe(true);
    await sam.page.waitForTimeout(300);
    await mention(maya.page, p.id, sam.me.id, "While looking");
    await expect.poll(async () => (await inboxItems(sam.page)).length).toBe(1);
    await sam.page.waitForTimeout(1500);
    expect(r.received).toHaveLength(0);

    // Away from Literacy: it arrives.
    await sam.page.goto("about:blank");
    await mention(maya.page, p.id, sam.me.id, "While away");
    await expect.poll(() => r.received.length, { timeout: 10_000 }).toBe(1);
    expect(r.received[0].message.body).toContain("While away");

    // Signed out, this browser hears nothing more about Sam.
    expect((await sam.page.request.post("/auth/logout")).ok()).toBeTruthy();
    await mention(maya.page, p.id, sam.me.id, "After sign-out");
    await maya.page.waitForTimeout(1500);
    expect(r.received).toHaveLength(1);

    await r.close();
    await maya.page.context().close();
    await sam.page.context().close();
  });

  test("only browsers' push services are accepted, and an ended subscription is forgotten", async ({ browser }) => {
    const sam = await person(browser, "Sam");
    const r = await receiver(410);
    const bad = await sam.page.request.post("/api/push/subscription", { data: { ...r.subscription, endpoint: "https://evil.example/push" } });
    expect(bad.status()).toBe(400);
    expect((await sam.page.request.post("/api/push/subscription", { data: r.subscription })).ok()).toBeTruthy();
    // The push service says the subscription ended (410): the server drops it.
    expect(await (await sam.page.request.post("/api/push/test")).json()).toEqual({ sent: 0, browsers: 1 });
    expect((await sam.page.request.post("/api/push/test")).status()).toBe(409);
    await r.close();
    await sam.page.context().close();
  });

  test("without a push service (Brave), an open tab shows them, and Settings says how to get push", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const sam = await person(browser, "Sam");
    // Brave with "Use Google services for push messaging" off: subscribing fails.
    await sam.page.addInitScript(() => {
      Object.defineProperty(navigator, "brave", { value: { isBrave: async () => true } });
      PushManager.prototype.subscribe = async () => {
        throw new DOMException("Registration failed - push service error", "AbortError");
      };
    });
    await recordNotifications(sam.page);
    await allowNotifications(sam.page);
    await sam.page.locator(".lit-push-card").getByRole("button", { name: "Turn on notifications" }).click();
    await expect(sam.page.getByText("Notifications are on while Literacy is open.")).toBeVisible();
    await expect(sam.page.locator(".lit-push-card")).toHaveCount(0);

    // In the background, the tab shows Maya's mention itself.
    const p = await newPage(maya.page, { title: "Brave plan" });
    await setFocus(sam.page, false);
    await sam.page.waitForTimeout(300);
    await mention(maya.page, p.id, sam.me.id, "In the background");
    await expect.poll(() => shown(sam.page)).toEqual([
      { title: `${maya.name} mentioned you in Brave plan`, body: expect.stringContaining("In the background"), tag: `page:${p.id}`, data: expect.objectContaining({ pageId: p.id }) },
    ]);
    // In front: nothing.
    await setFocus(sam.page, true);
    await sam.page.waitForTimeout(300);
    await mention(maya.page, p.id, sam.me.id, "In front");
    await expect.poll(async () => (await inboxItems(sam.page)).length).toBe(2);
    await sam.page.waitForTimeout(1000);
    expect(await shown(sam.page)).toHaveLength(1);

    // Settings: on, explains Brave's setting, and the test shows here.
    const settings = await openNotificationSettings(sam.page);
    const row = settings.locator('[data-setting="push"]');
    await expect(row.getByRole("switch")).toBeChecked();
    await expect(row).toContainText("Use Google services for push messaging");
    await settings.locator('[data-setting="push-test"]').getByRole("button", { name: "Send test" }).click();
    await expect(sam.page.getByText("Sent a test notification")).toBeVisible();
    expect((await shown(sam.page)).at(-1)?.title).toBe("Notifications are on");

    expect(pageErrors(maya.page)).toEqual([]);
    expect(pageErrors(sam.page)).toEqual([]);
    await maya.page.context().close();
    await sam.page.context().close();
  });

  test("the desktop app: on by default, shows them in the background, opens the page, and badges unread", async ({ browser }) => {
    const maya = await person(browser, "Maya");
    const sam = await desktopPerson(browser, "Sam");
    // On without asking: no card, Settings shows it on.
    await expect(sam.page.locator(".lit-push-card")).toHaveCount(0);
    await expect(sam.page.locator("html")).toHaveAttribute("data-inbox-unread", "0");

    const p = await newPage(maya.page, { title: "Desktop plan" });
    await setFocus(sam.page, false);
    await sam.page.waitForTimeout(300);
    await mention(maya.page, p.id, sam.me.id, "For the desktop");
    await expect.poll(() => shown(sam.page)).toEqual([{ title: `${maya.name} mentioned you in Desktop plan`, body: expect.stringContaining("For the desktop"), tag: `page:${p.id}`, data: null }]);
    await expect(sam.page.locator("html")).toHaveAttribute("data-inbox-unread", "1");

    // A click brings the window forward (the app listens for literacy:focus-window) and opens the text.
    await sam.page.evaluate(() => {
      const w = window as unknown as { __focusAsked: number; __shown: { click?: () => void }[] };
      w.__focusAsked = 0;
      window.addEventListener("literacy:focus-window", () => w.__focusAsked++);
      w.__shown[0].click!();
    });
    await expect(sam.page).toHaveURL(new RegExp(`/p/${p.id}`));
    await expect(sam.page.locator(".lit-page .lit-user-mention")).toBeVisible();
    expect(await sam.page.evaluate(() => (window as unknown as { __focusAsked: number }).__focusAsked)).toBe(1);
    await expect(sam.page.locator("html")).toHaveAttribute("data-inbox-unread", "0");

    // The badge counts every workspace, not just the one on screen.
    const side = await (await maya.page.request.post("/api/workspaces", { data: { name: "Side project" } })).json();
    const email = (await (await sam.page.request.get("/auth/me")).json()).user.email;
    expect((await maya.page.request.post(`/api/workspaces/${side.id}/invites`, { data: { emails: [email], role: "member" } })).ok()).toBeTruthy();
    const invite = ((await (await sam.page.request.get("/api/workspace-invitations")).json()) as { id: string; workspaceId: string }[]).find((i) => i.workspaceId === side.id)!;
    expect((await sam.page.request.post(`/api/workspace-invitations/${invite.id}`, { data: { action: "accept" } })).ok()).toBeTruthy();
    const sidePage = await (await maya.page.request.post("/api/pages", { headers: { "x-workspace": side.id }, data: { title: "Side notes" } })).json();
    await mention(maya.page, sidePage.id, sam.me.id, "Elsewhere");
    await expect(sam.page.locator("html")).toHaveAttribute("data-inbox-unread", "1");

    // Turned off in Settings: nothing more.
    const settings = await openNotificationSettings(sam.page);
    const row = settings.locator('[data-setting="push"]');
    await expect(row).toContainText("Desktop notifications");
    await expect(row.getByRole("switch")).toBeChecked();
    await row.getByRole("switch").click();
    await expect(row.getByRole("switch")).not.toBeChecked();
    await sam.page.keyboard.press("Escape");
    await setFocus(sam.page, false);
    await sam.page.waitForTimeout(300);
    await mention(maya.page, p.id, sam.me.id, "After turning off");
    await expect.poll(async () => (await inboxItems(sam.page)).length).toBe(2);
    await sam.page.waitForTimeout(1000);
    // Only the two from before: Desktop plan and Side notes.
    expect(await shown(sam.page)).toHaveLength(2);

    expect(pageErrors(maya.page)).toEqual([]);
    expect(pageErrors(sam.page)).toEqual([]);
    await maya.page.context().close();
    await sam.page.context().close();
  });

  test("the phone app says notifications are coming, without sending people elsewhere", async ({ browser }) => {
    const name = `Pat ${Date.now().toString(36).slice(-5)}${(n++).toString(36)}`;
    // The native apps' webviews add LiteracyMobile to the user agent (mobile/ios, mobile/android).
    const context = await browser.newContext({
      baseURL: `http://localhost:${process.env.E2E_PORT ?? 3100}`,
      viewport: { width: 1440, height: 900 },
      userAgent: "Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 LiteracyMobile/1.0",
    });
    await startEmpty(context);
    const page = await context.newPage();
    expect((await page.request.post("/auth/dev", { data: { name } })).ok()).toBeTruthy();
    await page.goto("/");
    await expect(page.locator(".lit-sidebar")).toBeVisible();
    await expect(page.locator(".lit-push-card")).toHaveCount(0);
    const row = (await openNotificationSettings(page)).locator('[data-setting="push"]');
    await expect(row).toContainText("Notifications aren’t supported in the phone app yet. They’re coming soon.");
    await expect(row).not.toContainText("Safari");
    await expect(row.getByRole("switch")).toBeDisabled();
    expect(pageErrors(page)).toEqual([]);
    await context.close();
  });

  test("Not now hides the sidebar card for a week", async ({ browser }) => {
    const sam = await person(browser, "Sam");
    await allowNotifications(sam.page);
    const card = sam.page.locator(".lit-push-card");
    await expect(card).toBeVisible();
    await card.getByRole("button", { name: "Not now" }).click();
    await expect(card).toHaveCount(0);
    await sam.page.reload();
    await expect(sam.page.locator(".lit-sidebar")).toBeVisible();
    await expect(card).toHaveCount(0);
    // The Inbox still offers it.
    await sam.page.locator(".lit-sidebar .lit-inbox-btn").click();
    await expect(sam.page.locator(".lit-push-banner")).toContainText("Get a notification when something lands here.");
    expect(pageErrors(sam.page)).toEqual([]);
    await sam.page.context().close();
  });
});
