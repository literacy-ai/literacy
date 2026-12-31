import { createHash, randomBytes } from "node:crypto";
import { test, expect } from "@playwright/test";
import { BASE, DB, E2E, PEER, attachServerOutputOnFailure, call, callOn, ok, signIn, startFresh, startPeer, type Who } from "./fresh";
import { query } from "./pg";

attachServerOutputOnFailure();

test("local names keep separate accounts and reopen their own workspaces", async () => {
  const server = await startFresh({ AUTO_JOIN_WORKSPACE: "" });
  try {
    const config = await ok(null, "GET", "/auth/config");
    for (const platform of ["desktop", "mobile"]) {
      expect(config).not.toHaveProperty(platform + "SignIn");
      expect((await call(null, "GET", `/auth/${platform}/start`)).status).toBe(404);
      expect((await call(null, "POST", `/auth/${platform}/exchange`, {})).status).toBe(404);
    }
    const local = async (name: string) => ok(await signIn({ name }), "GET", "/api/bootstrap");
    const [original, one, two] = await Promise.all([local("דנה"), local("מיכל"), local("נועם")]);
    expect(new Set([original.user.id, one.user.id, two.user.id]).size).toBe(3);
    expect(new Set([original.workspace.id, one.workspace.id, two.workspace.id]).size).toBe(3);
    expect((await local("דנה")).workspace.id).toBe(original.workspace.id);
    expect((await local(" מיכל ")).workspace.id).toBe(one.workspace.id);
    expect((await local(two.user.email)).user.id).toBe(two.user.id);
    const accent = await local("Renée");
    expect((await local("RENE\u0301E")).user.id).toBe(accent.user.id);
    expect((await local("Alex דנה")).user.id).not.toBe((await local("Alex נועם")).user.id);
    const plain = await local("Ada Lovelace");
    expect(plain.user.email).toBe("ada.lovelace@local");
    expect((await local(plain.user.email)).user.name).toBe("Ada Lovelace");
    expect((await local("ada lovelace")).user.id).toBe(plain.user.id);
    expect((await local("Ada-Lovelace")).user.id).not.toBe(plain.user.id);
  } finally {
    await server.stop();
  }
});

const path = "/auth/oidc";
const signInDenied = "This account doesn't have access to Literacy. Please sign in with an approved account.";
const providerEnv = {
  NODE_OPTIONS: "--import=./tests/e2e/oidc-provider.mjs",
  AUTO_JOIN_WORKSPACE: "",
  OIDC_CLIENT_ID: "fixture-client",
  OIDC_CLIENT_SECRET: "unused",
};
const googleEnv = { ...providerEnv, OIDC_ISSUER: "https://accounts.google.com" };
const oidcEnv = {
  ...providerEnv,
  OIDC_ISSUER: "https://id.example.test/realms/literacy",
  OIDC_PROVIDER_NAME: "Library ID",
};

function providerCallback(base: string, authorizationUrl: string, claims: Record<string, unknown>) {
  const params = new URL(authorizationUrl).searchParams;
  expect(params.get("state")).toBeTruthy();
  expect(params.get("nonce")).toBeTruthy();
  expect(params.get("code_challenge_method")).toBe("S256");
  const callback = new URLSearchParams({
    state: params.get("state")!,
    code: JSON.stringify({ challenge: params.get("code_challenge"), nonce: params.get("nonce"), ...claims }),
  });
  return base + path + "/callback?" + callback;
}

async function providerSignIn(base: string, claims: Record<string, unknown>, expected = 302) {
  const start = await fetch(base + path, { redirect: "manual" });
  expect(start.status).toBe(302);
  const cookie = start.headers.getSetCookie().map(s => s.split(";")[0]).join("; ");
  const callback = providerCallback(base, start.headers.get("location")!, claims);
  const result = await fetch(callback, { redirect: "manual", headers: { cookie } });
  expect(result.status).toBe(expected);
  const session = result.headers.getSetCookie().find(s => s.startsWith("lit_session="))?.split(";")[0];
  if (expected === 302) expect(session).toBeTruthy();
  else expect(session).toBeUndefined();
  if (expected === 303) expect(result.headers.get("location")).toBe("/?signin=denied");
  return session!;
}

test("OIDC keeps memberships on address changes and rejects conflicts @smoke", async () => {
  const email = "original@example.test";
  const renamed = "renamed@example.test";
  const other = "other@example.test";
  const sub = "subject-123";
  const server = await startFresh({
    ...googleEnv,
    ALLOWED_EMAILS: [email, renamed, other].join(","),
    DEV_LOGIN: "true",
  });
  try {
    // A provider turns local sign-in off, even when the settings ask for it.
    expect((await call(null, "POST", "/auth/dev", { name: "Local" })).status).toBe(404);
    await query(DB, `INSERT INTO users(id,email,name,color,created_at,oidc_issuer,oidc_sub)
      VALUES ('existing',$1,'Original','blue',1,$2,$3)`, [email, googleEnv.OIDC_ISSUER, sub]);
    await query(DB, "INSERT INTO workspace_members(workspace_id,user_id,role,created_at) VALUES ('default','existing','member',1)");
    for (const invalid of [{ badSignature: true }, { email_verified: false }, { sub: "" }, { nonce: "wrong" },
      { iss: "https://invalid.example" }, { aud: "another-client" }, { exp: 1 }]) {
      await providerSignIn(BASE, { email, sub, ...invalid }, 400);
    }
    await providerSignIn(BASE, { email: "refused@example.test", sub }, 303);
    const boot = async (claims: Record<string, unknown>) =>
      ok(null, "GET", "/api/bootstrap", undefined, { cookie: await providerSignIn(BASE, claims) });
    const original = await boot({ email, sub });
    expect(original).toMatchObject({ user: { id: "existing", email }, role: "member", workspace: { id: "default" } });
    expect(original).not.toHaveProperty("backups");
    expect(original.workspaces).toHaveLength(1);
    expect(original.user).not.toHaveProperty("oidc_issuer");
    expect(original.user).not.toHaveProperty("oidc_sub");
    const { token } = await ok(null, "POST", "/api/tokens", { name: "Verified" }, { cookie: await providerSignIn(BASE, { email, sub }) });
    await providerSignIn(BASE, { email, sub: "different-account" }, 303);
    const owner = await boot({ email: other, sub: "other-account" });
    expect(owner.role).toBe("owner");
    expect(owner.backups).toBeUndefined();
    expect(owner.workspace.id).not.toBe("default");
    await providerSignIn(BASE, { email: other, sub }, 303);
    const changed = await boot({ email: renamed, sub });
    expect(changed.user).toMatchObject({ email: renamed, id: "existing" });
    expect(changed.workspaces).toEqual(original.workspaces);
    expect((await call(null, "GET", "/api/tree", undefined, { authorization: "Bearer " + token })).status).toBe(200);
    expect(await query(DB, "SELECT id, oidc_issuer FROM users WHERE oidc_sub = $1", [sub]))
      .toEqual([{ id: "existing", oidc_issuer: googleEnv.OIDC_ISSUER }]);
  } finally {
    await server.stop();
  }
});

test("private Google access limits sign-in, sharing and existing sessions to approved accounts", async () => {
  const config = { ...googleEnv, PUBLIC_URL: "https://notes.example.test", DEV_LOGIN: "false" };
  const email = "friend@example.test";
  const outside = "outside@example.test";
  const server = await startFresh({ ...config, ALLOWED_EMAILS: "owner@example.test, " + email });
  try {
    const owner = { cookie: await providerSignIn(BASE, { email: "owner@example.test", sub: "owner" }) };
    const friend = { cookie: await providerSignIn(BASE, { email, sub: "friend" }) };
    const a = await ok(null, "GET", "/api/bootstrap", undefined, owner);
    const b = await ok(null, "GET", "/api/bootstrap", undefined, friend);
    expect(a.workspace.id).not.toBe(b.workspace.id);
    const note = await ok(null, "POST", "/api/pages", { title: "First draft" }, owner);
    expect((await call(null, "GET", "/api/pages/" + note.id, undefined, friend)).status).toBe(404);
    const invites = "/api/workspaces/" + a.workspace.id + "/invites";
    expect((await call(null, "POST", invites, { emails: [outside] }, owner)).status).toBe(403);
    expect((await call(null, "POST", invites, { emails: [outside], role: "owner", confirmOwner: true }, owner)).status).toBe(403);
    expect((await call(null, "POST", "/api/pages/" + note.id + "/sharing/invite", {
      people: [{ email: outside }], level: "view",
    }, owner)).status).toBe(403);
    await providerSignIn(BASE, { email: outside, sub: "outside" }, 303);
    await ok(null, "POST", invites, { emails: [email], role: "member" }, owner);
    const pending = "/api/workspace-invitations";
    expect(await ok(null, "GET", "/api/workspaces", undefined, friend)).toHaveLength(1);
    expect(await ok(null, "GET", pending, undefined, owner)).toEqual([]);
    const [invitation] = await ok(null, "GET", pending, undefined, friend);
    expect(invitation).toMatchObject({ workspaceId: a.workspace.id, role: "member" });
    const answer = pending + "/" + invitation.id;
    expect((await call(null, "POST", answer, { action: "accept" }, owner)).status).toBe(404);
    const { token } = await ok(null, "POST", "/api/tokens", { name: "Personal" }, friend);
    const auth = { authorization: "Bearer " + token };
    expect((await call(null, "GET", pending, undefined, auth)).status).toBe(403);
    expect((await call(null, "POST", answer, { action: "accept" }, auth)).status).toBe(403);
    expect((await call(null, "GET", "/api/pages/" + note.id, undefined, friend)).status).toBe(404);
    await ok(null, "POST", answer, { action: "accept" }, friend);
    expect(await ok(null, "GET", "/api/workspaces", undefined, friend)).toHaveLength(2);
    expect(await ok(null, "GET", pending, undefined, friend)).toEqual([]);
    expect((await call(null, "GET", "/api/pages/" + note.id, undefined, auth)).status).toBe(404);
    expect((await call(null, "GET", "/api/tree", undefined, auth)).status).toBe(200);

    // Same data after the operator takes the friend off the list.
    await server.stop();
    const restricted = await startPeer({ ...config, ALLOWED_EMAILS: "owner@example.test" });
    try {
      for (const headers of [friend, auth]) {
        expect((await callOn(PEER, null, "GET", "/api/tree", undefined, headers)).status).toBe(401);
      }
      expect((await callOn(PEER, null, "GET", "/api/tree", undefined, owner)).status).toBe(200);
    } finally {
      await restricted.stop();
    }
  } finally {
    await server.stop();
  }
});

test("workspace invitations survive workspace switches, reject stale responses and preserve guest access", async () => {
  const server = await startFresh({ AUTO_JOIN_WORKSPACE: "" });
  try {
    const owner = await signIn({ name: "Organizer" });
    const { workspace } = await ok(owner, "GET", "/api/bootstrap");
    const email = "guest@example.test";
    const invites = `/api/workspaces/${workspace.id}/invites`;
    const inbox = "/api/workspace-invitations";
    await ok(owner, "POST", invites, { emails: [email], role: "guest" });
    const guest = await signIn({ email });
    const initial = await ok(guest, "GET", "/api/bootstrap");
    expect(initial.role).toBe("owner");
    expect(initial.workspaces).toHaveLength(1);
    const [first] = await ok(guest, "GET", inbox);
    const second = await ok(guest, "POST", "/api/workspaces", { name: "Another workspace" });
    expect(await ok(guest, "GET", inbox, undefined, { "x-workspace": second.id })).toEqual([first]);
    const respond = (id: string, action = "accept") => call(guest, "POST", inbox + "/" + id, { action });
    await ok(owner, "DELETE", invites, { email });
    expect(await ok(guest, "GET", inbox)).toEqual([]);
    await ok(owner, "POST", invites, { emails: [email], role: "guest" });
    expect((await respond(first.id)).status).toBe(404);
    const [replacement] = await ok(guest, "GET", inbox);
    expect((await respond(replacement.id)).status).toBe(200);
    const role = async () => (await ok(guest, "GET", "/api/bootstrap", undefined, { "x-workspace": workspace.id })).role;
    expect(await role()).toBe("guest");
    await ok(owner, "POST", invites, { emails: [email], role: "member" });
    const [upgrade] = await ok(guest, "GET", inbox);
    expect(await role()).toBe("guest");
    expect((await respond(upgrade.id, "decline")).status).toBe(200);
    expect((await respond(upgrade.id)).status).toBe(404);
    expect(await role()).toBe("guest");
    await ok(owner, "POST", invites, { emails: [email] });
    const [next] = await ok(guest, "GET", inbox);
    expect((await respond(next.id)).status).toBe(200);
    expect(await role()).toBe("member");
  } finally {
    await server.stop();
  }
});

test("owner invitations require confirmation, survive member links and expire when the sender loses ownership", async () => {
  const server = await startFresh({ AUTO_JOIN_WORKSPACE: "default" });
  try {
    const owner = await signIn({ name: "Founder" });
    const member = await signIn({ name: "Colleague" });
    const email = "partner@example.test";
    const base = "/api/workspaces/default";
    const invites = base + "/invites";
    const inbox = "/api/workspace-invitations";
    const offer = { emails: [email], role: "owner", confirmOwner: true };
    expect((await call(member, "POST", invites, offer)).status).toBe(403);
    expect((await call(owner, "POST", invites, { emails: [email], role: "owner" })).status).toBe(400);
    expect((await call(owner, "POST", invites, { ...offer, confirmOwner: "true" })).status).toBe(400);
    expect((await ok(owner, "GET", base + "/members")).invites).toEqual([]);
    await ok(owner, "POST", invites, offer);
    const recipient = await signIn({ email });
    const role = async () => (await ok(recipient, "GET", "/api/workspaces")).find((w: { id: string }) => w.id === "default")?.role;
    expect(await role()).toBeUndefined();
    const [pending] = await ok(recipient, "GET", inbox);
    expect(pending.role).toBe("owner");
    const reply = inbox + "/" + pending.id;
    expect((await call(member, "POST", reply, { action: "accept" })).status).toBe(404);
    const { url } = await ok(owner, "PUT", base + "/invite-link", { enabled: true });
    const joined = await fetch(url, { method: "POST", headers: { cookie: recipient.cookie, origin: BASE }, redirect: "manual" });
    expect(joined.status).toBe(200);
    expect(await role()).toBe("member");
    expect(await ok(recipient, "GET", inbox)).toEqual([pending]);
    await ok(recipient, "POST", reply, { action: "decline" });
    expect(await role()).toBe("member");
    await ok(owner, "POST", invites, offer);
    const [replacement] = await ok(recipient, "GET", inbox);
    expect((await call(recipient, "POST", reply, { action: "accept" })).status).toBe(404);
    await ok(recipient, "POST", inbox + "/" + replacement.id, { action: "accept" });
    expect(await role()).toBe("owner");

    await ok(recipient, "POST", invites, { ...offer, emails: [member.user.email] });
    const [fromPartner] = await ok(member, "GET", inbox);
    const partner = base + "/members/" + recipient.user.id;
    await ok(owner, "PATCH", partner, { role: "member" });
    await ok(owner, "PATCH", partner, { role: "owner" });
    expect(await ok(member, "GET", inbox)).toEqual([]);
    expect((await call(member, "POST", inbox + "/" + fromPartner.id, { action: "accept" })).status).toBe(404);
    await ok(recipient, "POST", invites, { ...offer, emails: [member.user.email] });
    await ok(owner, "DELETE", partner);
    expect(await ok(member, "GET", inbox)).toEqual([]);

    // A later explicit demotion must supersede an earlier offer of ownership.
    await ok(owner, "POST", invites, { ...offer, emails: [member.user.email] });
    const [beforeDemotion] = await ok(member, "GET", inbox);
    await ok(owner, "PATCH", base + "/members/" + member.user.id, { role: "guest" });
    expect((await call(member, "POST", inbox + "/" + beforeDemotion.id, { action: "accept" })).status).toBe(404);
    expect((await ok(member, "GET", "/api/bootstrap")).role).toBe("guest");

    // Automatic enrollment cannot override a declined guest invitation.
    const visitor = "guest@example.test";
    await ok(owner, "POST", invites, { emails: [visitor], role: "guest" });
    const guest = await signIn({ email: visitor });
    const [asGuest] = await ok(guest, "GET", inbox);
    await ok(guest, "POST", inbox + "/" + asGuest.id, { action: "decline" });
    const again = await signIn({ email: visitor });
    expect((await call(again, "GET", "/api/tree", undefined, { "x-workspace": "default" })).status).toBe(403);
  } finally {
    await server.stop();
  }
});

test("OIDC requires verified identities and keeps the same subject separate across issuers", async () => {
  const sub = "same-subject";
  const first = "first@example.test";
  const second = "second@example.test";
  const ALLOWED_EMAILS = [first, second].join(",");
  const server = await startFresh({ ...googleEnv, ALLOWED_EMAILS });
  try {
    const old = { cookie: await providerSignIn(BASE, { email: first, sub }) };
    const previous = await ok(null, "GET", "/api/bootstrap", undefined, old);
    const { token } = await ok(null, "POST", "/api/tokens", { name: "Before issuer change" }, old);
    const note = await ok(null, "POST", "/api/pages", { title: "Original workspace" }, old);
    await server.stop();

    const changed = await startPeer({ ...oidcEnv, ALLOWED_EMAILS });
    try {
      expect((await callOn(PEER, null, "GET", "/api/bootstrap", undefined, old)).status).toBe(401);
      expect((await callOn(PEER, null, "GET", "/api/tree", undefined, { authorization: "Bearer " + token })).status).toBe(401);
      for (const invalid of [{ email_verified: "true" }, { email: "invalid" }, { iss: "https://accounts.google.com" }]) {
        await providerSignIn(PEER, { email: second, sub, ...invalid }, 400);
      }
      await providerSignIn(PEER, { sub, email: "unlisted@example.test" }, 303);
      await providerSignIn(PEER, { sub, email: first }, 303);
      expect(await query(DB, "SELECT id FROM users")).toEqual([{ id: previous.user.id }]);

      const current = { cookie: await providerSignIn(PEER, { sub, email: second }) };
      const boot = await callOn(PEER, null, "GET", "/api/bootstrap", undefined, current);
      expect(boot.status).toBe(200);
      expect(boot.json.user.id).not.toBe(previous.user.id);
      expect(boot.json.workspace.id).not.toBe(previous.workspace.id);
      expect((await callOn(PEER, null, "GET", "/api/pages/" + note.id, undefined, current)).status).toBe(404);
      expect(await query(DB, "SELECT email, oidc_issuer FROM users WHERE oidc_sub = $1 ORDER BY email", [sub])).toEqual([
        { email: first, oidc_issuer: "https://accounts.google.com" },
        { email: second, oidc_issuer: oidcEnv.OIDC_ISSUER },
      ]);
    } finally {
      await changed.stop();
    }
  } finally {
    await server.stop();
  }
});

const platforms = ["desktop", "mobile"] as const;
type Platform = typeof platforms[number];
const randomToken = () => randomBytes(32).toString("base64url");

async function beginApp(platform: Platform, claims: Record<string, unknown>, browser = "") {
  const state = randomToken(), verifier = randomToken();
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const params = new URLSearchParams({ state, challenge });
  if (platform === "desktop") params.set("port", "51234");
  const start = await fetch(`${BASE}/auth/${platform}/start?` + params, { redirect: "manual", headers: { cookie: browser } });
  expect(start.status).toBe(302);
  const authorization = start.headers.get("location")!;
  expect(new URL(authorization).searchParams.get("redirect_uri")).toBe(BASE + path + "/callback");
  for (const value of [state, verifier, challenge]) expect(authorization).not.toContain(value);
  const cookies = start.headers.getSetCookie().map(s => s.split(";")[0]);
  const cookie = [browser, ...cookies].filter(Boolean).join("; ");
  const callback = providerCallback(BASE, authorization, claims);
  const submit = (url = callback) => fetch(url, { redirect: "manual", headers: { cookie } });
  const callbackUrl = platform === "desktop" ? "http://127.0.0.1:51234/callback" : "so.literacy.mobile://signin";
  const target = `${callbackUrl}?state=${state}&`;
  return { verifier, cookie, callback, submit, target };
}

test.describe("mobile webview", () => {
  test.use({ userAgent: "LiteracyMobile/1.0", hasTouch: true, viewport: { width: 390, height: 844 } });

  test("mobile sign-in can cancel, retry and restore its session after a reload", async ({ page }) => {
    const claims = { email: "reader@example.test", sub: "reader" };
    const server = await startFresh({ ...googleEnv, ALLOWED_EMAILS: claims.email, DIST_DIR: `e2e-runs/${E2E}/dist` });
    try {
      await page.goto(BASE);
      // Stand in for the native navigation handler and the event it sends to the webview.
      // The system browser's OIDC state and cookies stay in beginApp, separate from page.
      await page.evaluate(() => document.addEventListener("click", e => {
        if (e.target instanceof Element && e.target.closest('a[href^="/auth/mobile/"]')) e.preventDefault();
      }, true));
      const finish = (detail: Record<string, string>) => page.evaluate(detail => {
        window.dispatchEvent(new CustomEvent("literacy:mobile-sign-in", { detail }));
      }, detail);
      const connect = page.getByRole("link", { name: "Continue with Google" });
      const cancel = page.getByRole("link", { name: "Cancel" });
      await expect(connect).toHaveAttribute("href", "/auth/mobile/connect");
      await connect.tap();
      await expect(cancel).toHaveAttribute("href", "/auth/mobile/cancel");
      await cancel.tap();
      await expect(connect).toBeVisible();
      await connect.tap();
      await expect(cancel).toBeVisible();
      await finish({ error: "denied" });
      await expect(page.getByRole("alert")).toHaveText(signInDenied);
      await connect.tap();
      await expect(cancel).toBeVisible();
      await finish({ code: "invalid", verifier: "invalid" });
      await expect(page.getByRole("alert")).toContainText("Try again");
      await connect.tap();
      const flow = await beginApp("mobile", claims);
      const redirect = (await flow.submit()).headers.get("location")!;
      const code = new URL(redirect).searchParams.get("code")!;
      expect(redirect).toBe(flow.target + "code=" + code);
      // Returning from the system browser must not tear down the loaded client.
      const documents: string[] = [];
      page.on("request", r => { if (r.isNavigationRequest()) documents.push(r.url()); });
      const exchanged = page.waitForResponse(BASE + "/auth/mobile/exchange");
      await finish({ code, verifier: flow.verifier });
      expect((await exchanged).ok()).toBe(true);
      await expect(page.getByRole("navigation", { name: "Quick actions" })).toBeVisible();
      expect(documents).toEqual([]);
      await page.reload();
      await expect(page.getByRole("navigation", { name: "Quick actions" })).toBeVisible();
      const me = await page.request.get(BASE + "/auth/me");
      expect((await me.json()).user.email).toBe(claims.email);
    } finally {
      await server.stop();
    }
  });
});

test("desktop sign-in rejects invalid destinations, unverified identities and stale browser state", async () => {
  const claims = { email: "desktop@example.test", sub: "desktop" };
  const server = await startFresh({ ...oidcEnv, ALLOWED_EMAILS: claims.email });
  try {
    const start = `${BASE}/auth/desktop/start?`;
    const valid = new URLSearchParams({ state: randomToken(), challenge: randomToken(), port: "51234" });
    for (const [key, value] of [
      ["port", "1023"], ["port", "65536"], ["port", "1234@host.test"], ["port", "3e4"],
      ["redirect_uri", "https://example.test"], ["host", "example.test"], ["next", "/"], ["state", "short"], ["challenge", "/".repeat(43)],
    ]) {
      const params = new URLSearchParams(valid);
      params.set(key, value);
      expect((await fetch(start + params, { redirect: "manual" })).status).toBe(400);
    }
    expect((await fetch(start + valid + "&port=4567", { redirect: "manual" })).status).toBe(400);
    const attempt = await beginApp("desktop", claims);
    const invalid = await attempt.submit(attempt.callback.replace("state=", "state=bad"));
    expect(invalid.status).toBe(400);
    expect(invalid.headers.has("location")).toBe(false);
    expect((await attempt.submit()).status).toBe(400);
    const replaced = await beginApp("desktop", claims);
    const web = await fetch(BASE + path, { redirect: "manual", headers: { cookie: replaced.cookie } });
    expect(web.status).toBe(302);
    expect((await replaced.submit()).status).toBe(400);
    for (const [extra, reason] of [
      [{ email_verified: false }, "failed"], [{ badSignature: true }, "failed"], [{ nonce: "wrong" }, "failed"],
      [{ email: "other@example.test" }, "denied"],
    ] as const) {
      const flow = await beginApp("desktop", { ...claims, ...extra });
      const failed = await flow.submit();
      expect(failed.headers.get("location")).toBe(flow.target + "error=" + reason);
      expect(failed.headers.get("set-cookie")).not.toContain("lit_session=");
    }
    const canceled = await beginApp("desktop", claims);
    const denied = await canceled.submit(canceled.callback.split("&code=")[0] + "&error=access_denied");
    expect(denied.headers.get("location")).toBe(canceled.target + "error=denied");
    expect(await query(DB, "SELECT id FROM users")).toEqual([]);
    expect(await query(DB, "SELECT id FROM sessions")).toEqual([]);
  } finally {
    await server.stop();
  }
});

for (const platform of platforms) test(`Google ${platform} sign-in binds a one-use code to its app and preserves the browser account`, async () => {
  const browser = { email: "browser@example.test", sub: "browser" };
  const desktop = { email: "desktop@example.test", sub: "desktop" };
  const server = await startFresh({ ...googleEnv, ALLOWED_EMAILS: [browser.email, desktop.email].join(",") });
  try {
    expect((await ok(null, "GET", "/auth/config"))[platform + "SignIn"]).toBe(true);
    const exchange = `${BASE}/auth/${platform}/exchange`;
    const other = platform === "desktop" ? "mobile" : "desktop";
    const cookie = await providerSignIn(BASE, browser);
    const flow = await beginApp(platform, desktop, cookie);
    const result = await flow.submit();
    expect(result.status).toBe(302);
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(result.headers.get("referrer-policy")).toBe("no-referrer");
    expect(result.headers.get("set-cookie")).not.toContain("lit_session=");
    const location = result.headers.get("location")!;
    const code = new URL(location).searchParams.get("code");
    expect(code).toMatch(/^[\w-]{43}$/);
    expect(location).toBe(flow.target + "code=" + code);
    expect((await flow.submit()).status).toBe(400);
    const redeem = (verifier: string, headers: Record<string, string> = {}) => fetch(exchange, {
      method: "POST", headers: { origin: BASE, "content-type": "application/json", ...headers }, body: JSON.stringify({ code, verifier }),
    });
    const swapped = await call(null, "POST", `/auth/${other}/exchange`, { code, verifier: flow.verifier });
    expect(swapped.status).toBe(400);
    expect((await redeem(randomToken())).status).toBe(400);
    expect((await redeem(flow.verifier, { origin: "https://elsewhere.test" })).status).toBe(403);
    expect((await redeem(flow.verifier, { authorization: "Bearer unused" })).status).toBe(403);
    expect((await redeem(flow.verifier, { "content-type": "text/plain" })).status).toBe(415);
    const malformed = await fetch(exchange, {
      method: "POST", headers: { "content-type": "application/json" }, body: '{"verifier":"' + flow.verifier,
    });
    expect(malformed.status).toBe(400);
    expect(server.output()).not.toContain(flow.verifier);
    expect(await query(DB, "SELECT id FROM sessions")).toHaveLength(1);
    const pair = await Promise.all([redeem(flow.verifier), redeem(flow.verifier)]);
    expect(pair.map(r => r.status).sort()).toEqual([200, 400]);
    const success = pair.find(r => r.ok)!;
    expect(await success.json()).toEqual({ ok: true });
    expect(success.headers.get("cache-control")).toBe("no-store");
    const issued = success.headers.getSetCookie()[0];
    expect(issued).toMatch(/^lit_session=\w+;.*HttpOnly; SameSite=Lax/);
    const appCookie = issued.split(";")[0];
    const who = (cookie: string) => ok(null, "GET", "/api/bootstrap", undefined, { cookie });
    const appUser = await who(appCookie), browserUser = await who(cookie);
    expect(appUser.user.email).toBe(desktop.email);
    expect(browserUser.user.email).toBe(browser.email);
    expect(appUser.workspace.id).not.toBe(browserUser.workspace.id);
    expect((await call(null, "GET", "/api/tree", undefined, {
      cookie: appCookie, "x-workspace": browserUser.workspace.id,
    })).status).toBe(403);
    expect((await redeem(flow.verifier)).status).toBe(400);
    const changed = await beginApp(platform, desktop);
    const staleCode = new URL((await changed.submit()).headers.get("location")!).searchParams.get("code");
    await query(DB, "UPDATE users SET oidc_sub = 'new-subject' WHERE id = $1", [appUser.user.id]);
    const stale = await call(null, "POST", `/auth/${platform}/exchange`, { code: staleCode, verifier: changed.verifier });
    expect(stale.status).toBe(403);
    expect(await query(DB, "SELECT id FROM sessions")).toHaveLength(2);
  } finally {
    await server.stop();
  }
});

test("Google cannot take over a local account by matching its email", async () => {
  const email = "existing@example.test";
  const local = await startFresh({ AUTO_JOIN_WORKSPACE: "" });
  const user = await signIn({ email });
  const { token } = await ok(user, "POST", "/api/tokens", { name: "Local" });
  await local.stop();
  const server = await startPeer({ ...googleEnv, ALLOWED_EMAILS: email });
  try {
    await providerSignIn(PEER, { email, sub: "new-subject" }, 303);
    expect((await callOn(PEER, user, "GET", "/api/bootstrap")).status).toBe(401);
    expect((await callOn(PEER, null, "GET", "/api/tree", undefined, { authorization: "Bearer " + token })).status).toBe(401);
    expect(await query(DB, "SELECT id, email, oidc_issuer, oidc_sub FROM users")).toEqual([
      { id: user.user.id, email, oidc_issuer: null, oidc_sub: null },
    ]);
  } finally {
    await server.stop();
  }
});

test("Google sign-in returns a new guest to the shared page, query and block", async ({ page }) => {
  const email = "reader@example.test";
  const server = await startFresh({
    ...googleEnv,
    DIST_DIR: `e2e-runs/${E2E}/dist`,
    ALLOWED_EMAILS: `owner@example.test,${email}`,
  });
  try {
    const config = await ok(null, "GET", "/auth/config");
    expect(config).toMatchObject({ devLogin: false, autoLogin: false });
    expect(config).not.toHaveProperty("google");
    expect(config.oidc).toEqual({ label: "Google", google: true });
    expect((await call(null, "POST", "/auth/local")).status).toBe(404);
    expect((await call(null, "POST", "/auth/dev", { name: "Local" })).status).toBe(404);
    const owner = { cookie: await providerSignIn(BASE, { email: "owner@example.test", sub: "owner" }) };
    const note = await ok(null, "POST", "/api/pages", { title: "Shared reading", isPrivate: true }, owner);
    await ok(null, "POST", `/api/pages/${note.id}/sharing/invite`, { people: [{ email }], level: "view" }, owner);
    const pagePath = `/p/${note.id}`;
    const login = page.getByRole("link", { name: "Continue with Google", exact: true });
    await page.goto(BASE + "/?next=//example.test");
    await expect(login).toHaveAttribute("href", path);
    await expect(login.locator("svg")).toHaveCount(1);
    await page.goto(BASE + pagePath + "?v=v_list&next=//example.test&token=private#access_token=private");
    await expect(login).toHaveAttribute("href", path + "?next=" + encodeURIComponent(pagePath + "?v=v_list"));

    const target = pagePath + "?thread=discussion-1#block-2";
    await page.goto(BASE + pagePath + "/old-title?thread=discussion-1#block-2");
    const href = path + "?next=" + encodeURIComponent(target);
    await expect(login).toHaveAttribute("href", href);
    // Keep the browser's cookies. Never follow the redirect to the provider.
    const first = await page.request.get(BASE + href, { maxRedirects: 0 });
    expect(first.status()).toBe(302);
    const refused = providerCallback(BASE, first.headers().location, { email: "outside@example.test", sub: "outside" });
    const [denied] = await Promise.all([page.waitForResponse(refused), page.goto(refused)]);
    expect(denied.status()).toBe(303);
    expect(denied.headers().location).toBe(pagePath + "?thread=discussion-1&signin=denied#block-2");
    expect((await page.context().cookies(BASE)).some(cookie => cookie.name === "lit_session")).toBe(false);
    await expect(page.getByRole("alert")).toHaveText(signInDenied);
    await expect(page).toHaveURL(BASE + target);
    await expect(login).toBeVisible();
    await expect(login).toHaveAttribute("href", href);

    const start = await page.request.get(BASE + href, { maxRedirects: 0 });
    expect(start.status()).toBe(302);
    const auth = new URL(start.headers().location);
    expect(auth.origin + auth.pathname).toBe(googleEnv.OIDC_ISSUER + "/o/oauth2/v2/auth");
    expect(auth.searchParams.get("redirect_uri")).toBe(BASE + path + "/callback");
    expect(auth.searchParams.get("response_type")).toBe("code");
    expect(auth.searchParams.get("scope")?.split(" ")).toEqual(expect.arrayContaining(["openid", "email"]));
    await page.goto(providerCallback(BASE, auth.href, { email, sub: "reader" }));
    await expect(page).toHaveURL(BASE + pagePath + "/shared-reading?thread=discussion-1#block-2");
    await expect(page.locator(".lit-title")).toHaveValue(note.title);
    await expect(page.locator(".lit-title")).toHaveAttribute("readonly", "");
    expect(await (await page.request.get(BASE + "/api/bootstrap")).json()).toMatchObject({ role: "guest", user: { email } });
  } finally {
    await server.stop();
  }
});

test("a shared row keeps its properties without disclosing private database views or titles", async () => {
  const server = await startFresh({ AUTO_JOIN_WORKSPACE: "" });
  try {
    const owner = await signIn({ name: "Owner" });
    const database = await ok(owner, "POST", "/api/pages", { kind: "database", isPrivate: true, title: "Private collection" });
    const row = await ok(owner, "POST", `/api/databases/${database.id}/rows`, { title: "Shared row" });
    const path = `/api/pages/${row.id}`;
    const email = "reader@example.test";
    await ok(owner, "POST", path + "/sharing/invite", { people: [{ email }], level: "view" });
    const guest = await signIn({ email });
    const full = await ok(owner, "GET", path);
    const shared = await ok(guest, "GET", path);
    expect(full.database.views.length).toBeGreaterThan(0);
    expect(shared.database.properties).toEqual(full.database.properties);
    expect(shared.database.views).toEqual([]);
    expect(shared.ancestors).toEqual([]);
    const agent = `/api/agent/pages/${row.id}?format=none`;
    expect((await ok(owner, "GET", agent)).database.title).toBe(database.title);
    const { token } = await ok(guest, "POST", "/api/tokens", { name: "Shared rows" }, { "x-workspace": full.page.workspaceId });
    const result = await ok(null, "GET", agent, undefined, { authorization: "Bearer " + token });
    expect(result.database.title).toBe("");
    expect(result.title).toBe(row.title);
  } finally {
    await server.stop();
  }
});

test("personal workspaces, explicit guests and server controls stay separate @smoke", async () => {
  const server = await startFresh({ AUTO_JOIN_WORKSPACE: "" });
  try {
    const first = await signIn({ name: "First" });
    const second = await signIn({ name: "Second" });
    const boot = async (who: Who) => ok(who, "GET", "/api/bootstrap");
    const a = await boot(first);
    const b = await boot(second);
    expect(a.workspaces).toHaveLength(1);
    expect(a.backups).toBeUndefined();
    expect(b.backups).toBeUndefined();
    expect((await call(first, "POST", "/api/pages", { title: "Cross-site request" }, { origin: "https://other.example" })).status).toBe(403);
    const note = await ok(first, "POST", "/api/pages", { title: "Guest note", isPrivate: true });
    const share = "/api/pages/" + note.id + "/sharing";
    await ok(first, "POST", share + "/invite", { people: [{ email: "guest@example.test" }, { email: "pending@example.test" }], level: "view" });
    const guest = await signIn({ email: "guest@example.test" });
    const guests = await boot(guest);
    expect(guests.role).toBe("owner");
    expect(guests.workspaces).toHaveLength(2);
    expect(guests.workspaces).toContainEqual(expect.objectContaining({ id: a.workspace.id, role: "guest" }));
    expect(guests.canCreateWorkspace).toBe(true);
    expect(JSON.stringify(await ok(guest, "GET", share))).not.toContain("pending@example.test");
    const photo = "data:image/png;base64,iVBORw0KGgo=";
    const { user } = await ok(first, "POST", "/api/account/photo", { image: photo });
    expect((await call(second, "GET", user.avatar)).status).toBe(404);
    expect((await call(guest, "GET", user.avatar)).status).toBe(200);

    const own = await ok(guest, "POST", "/api/workspaces", { name: "Separate notes" });
    const { token } = await ok(guest, "POST", "/api/tokens", { name: "Only my own" }, { "x-workspace": own.id });
    const bearer = { authorization: "Bearer " + token };
    expect((await call(null, "GET", user.avatar, undefined, bearer)).status).toBe(404);
    await query(DB, `INSERT INTO notifications (id,user_id,workspace_id,page_id,type,created_at)
      VALUES ('shared-note',$1,$2,$3,'shared',1)`, [guest.user.id, a.workspace.id, note.id]);
    const mark = { ids: ["shared-note"], archived: true };
    expect((await ok(null, "POST", "/api/inbox/mark", mark, bearer)).changed).toBe(0);
    expect((await ok(guest, "POST", "/api/inbox/mark", mark, { "x-workspace": a.workspace.id })).changed).toBe(1);

    const db = await ok(second, "POST", "/api/pages", { kind: "database", title: "Rows" });
    await ok(first, "DELETE", "/api/pages/" + note.id);
    await ok(first, "DELETE", "/api/pages/" + note.id + "/permanent");
    expect((await call(second, "POST", "/api/databases/" + db.id + "/rows", { id: note.id })).status).toBe(409);
  } finally {
    await server.stop();
  }
});
