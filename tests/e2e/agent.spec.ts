// AI agent access: personal tokens, REST with Bearer, MCP tools, OAuth for
// connectors, live editing seen by an open editor, and visibility.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { test, expect, apiPage, newPage, editor, uniq, watchErrors, pageErrors } from "./fixtures";
import { ALL_TOOLS, connect, devLogin, exerciseAllTools, toolCaller } from "../agent/mcp-tools";
import { isPrivateAddress, safeDownload } from "../../server/features/agent/safefetch";
import { e2eDbName, e2eDbUrl, query, resetDatabase, withDb } from "./pg";

const base = () => `http://localhost:${process.env.E2E_PORT ?? 3100}`;

async function tokenFor(page: import("@playwright/test").Page, name = "e2e") {
  const res = await page.request.post("/api/tokens", { data: { name } });
  expect(res.ok(), await res.text()).toBeTruthy();
  return (await res.json()) as { token: string; id: string; prefix: string };
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

test.describe("agents: tokens and REST", () => {
  test("a personal token works on the REST API and cannot manage tokens", async ({ user }) => {
    const t = await tokenFor(user, "REST test");
    expect(t.token).toMatch(/^lit_pat_/);

    // The raw token is shown once: listing only has the prefix.
    const list = await (await user.request.get("/api/tokens")).json();
    const row = list.tokens.find((x: any) => x.id === t.id);
    expect(row.name).toBe("REST test");
    expect(t.token.startsWith(row.prefix)).toBe(true);
    expect(JSON.stringify(list)).not.toContain(t.token);
    expect(list.mcpUrl).toBe(`${base()}/mcp`);
    expect(list.openapiUrl).toBe(`${base()}/api/openapi.json`);

    const me = await fetch(`${base()}/api/agent/me`, { headers: bearer(t.token) });
    expect(me.status).toBe(200);
    expect((await me.json()).authVia).toBe("pat");
    // The whole existing API accepts the token.
    const tree = await fetch(`${base()}/api/tree`, { headers: bearer(t.token) });
    expect(tree.status).toBe(200);
    const created = await fetch(`${base()}/api/pages`, {
      method: "POST",
      headers: { ...bearer(t.token), "content-type": "application/json" },
      body: JSON.stringify({ title: uniq("Made with a token") }),
    });
    expect(created.status).toBe(200);

    // Tokens can never create, list or revoke tokens.
    expect((await fetch(`${base()}/api/tokens`, { headers: bearer(t.token) })).status).toBe(403);
    expect(
      (await fetch(`${base()}/api/tokens`, { method: "POST", headers: { ...bearer(t.token), "content-type": "application/json" }, body: '{"name":"x"}' })).status,
    ).toBe(403);
    // A bad token is rejected even when a session cookie is also present.
    expect((await fetch(`${base()}/api/tree`, { headers: bearer("lit_pat_nope") })).status).toBe(401);
    expect((await user.request.get("/api/tree", { headers: bearer("lit_pat_nope") })).status()).toBe(401);
    // Other schemes (e.g. Basic from a reverse proxy) do not disturb the browser session.
    expect((await user.request.get("/api/tree", { headers: { authorization: "Basic dXNlcjpwYXNz" } })).status()).toBe(200);

    // lastUsedAt is recorded, and revoking cuts access.
    const again = await (await user.request.get("/api/tokens")).json();
    expect(again.tokens.find((x: any) => x.id === t.id).lastUsedAt).toBeGreaterThan(0);
    expect((await user.request.delete(`/api/tokens/${t.id}`)).ok()).toBeTruthy();
    expect((await fetch(`${base()}/api/tree`, { headers: bearer(t.token) })).status).toBe(401);
  });
});

test.describe("agents: MCP", () => {
  test("every MCP tool works through a real MCP client", async () => {
    test.setTimeout(180_000);
    const steps: string[] = [];
    await exerciseAllTools(base(), (s) => steps.push(s));
    expect(steps).toContain("visibility ok");
  });

  test("an agent's edits appear live in an open editor", async ({ user }) => {
    const p = await newPage(user, { title: uniq("Live agent") });
    const ed = await editor(user);
    await ed.click();
    await user.keyboard.type("typed by a human");
    await user.waitForTimeout(1200); // let the server store the human's edit

    const A = toolCaller(await connect(base(), (await tokenFor(user)).token));
    await A.call("insert_blocks", { page_id: p.id, markdown: "Hello from the agent\n\n- [ ] agent task" });
    await expect(ed).toContainText("Hello from the agent");
    await expect(ed.locator('[data-content-type="checkListItem"]')).toContainText("agent task");
    await expect(ed).toContainText("typed by a human");

    await A.call("insert_blocks", { page_id: p.id, at: "start", markdown: "# Agent heading" });
    await expect(ed.locator('[data-content-type="heading"]').first()).toContainText("Agent heading");

    const page = await A.getPage(p.id);
    const task = page.blocks.find((b: any) => b.type === "checkListItem");
    await A.call("update_block", { page_id: p.id, block_id: task.id, props: { checked: true } });
    await expect(ed.locator('[data-content-type="checkListItem"] input[type="checkbox"]')).toBeChecked();

    await A.call("add_comment", { page_id: p.id, text: "Nice wording", quote: "human" });
    await expect(ed.locator(".bn-thread-mark")).toHaveText("human");

    const human = page.blocks.find((b: any) => b.content === "typed by a human");
    await A.call("move_blocks", { page_id: p.id, block_ids: [human.id], at: "end" });
    await expect(ed.locator(".bn-thread-mark")).toHaveText("human");
    await A.call("update_block", { page_id: p.id, block_id: human.id, markdown: "rewritten by the agent" });
    await expect(ed).toContainText("rewritten by the agent");
    await expect(ed).not.toContainText("typed by a human");

    await A.call("delete_blocks", { page_id: p.id, block_ids: [task.id] });
    await expect(ed.locator('[data-content-type="checkListItem"]')).toHaveCount(0);

    // The human keeps typing after the agent's edits and both survive.
    const beforeTyping = await A.getPage(p.id, "markdown");
    await ed.locator('[data-content-type="heading"]').first().click();
    await user.keyboard.press("End");
    await user.keyboard.type(" (edited)");
    await expect.poll(async () => (await A.getPage(p.id, "markdown")).markdown).toContain("# Agent heading (edited)");
    const conflict = await A.fail("replace_page_content", { page_id: p.id, markdown: "Stale overwrite", if_revision: beforeTyping.revision });
    expect(conflict).toMatch(/revision|stale|changed|conflict/i);
    await expect(ed).toContainText("Agent heading (edited)");
    const md = (await A.getPage(p.id, "markdown")).markdown;
    expect(md).toContain("# Agent heading (edited)");
    expect(md).toContain("rewritten by the agent");
    expect(md).toContain("Hello from the agent");

    await A.call("replace_page_content", { page_id: p.id, markdown: "All new" });
    await expect(ed).toHaveText("All new");
    // Still no reload, and the sidebar title did not change.
    await expect(user).toHaveURL(new RegExp(`/p/${p.id}`));
  });
});

// ---------------------------------------------------------------------------
// OAuth

class TestOAuthProvider implements OAuthClientProvider {
  info?: OAuthClientInformationMixed;
  saved?: OAuthTokens;
  verifier = "";
  authUrl?: URL;
  constructor(readonly redirect: string) {}
  get redirectUrl() {
    return this.redirect;
  }
  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "E2E Connector",
      redirect_uris: [this.redirect],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "client_secret_post",
    };
  }
  clientInformation() {
    return this.info;
  }
  saveClientInformation(i: OAuthClientInformationMixed) {
    this.info = i;
  }
  tokens() {
    return this.saved;
  }
  saveTokens(t: OAuthTokens) {
    this.saved = t;
  }
  redirectToAuthorization(url: URL) {
    this.authUrl = url;
  }
  saveCodeVerifier(v: string) {
    this.verifier = v;
  }
  codeVerifier() {
    return this.verifier;
  }
}

const CALLBACK = "http://127.0.0.1:59999/oauth-callback";

/** Follow an authorization URL in the browser, click a consent button, return the callback URL. */
async function consent(page: import("@playwright/test").Page, url: string, button: "Allow" | "Cancel") {
  // The redirect to the client's callback is a navigation to a closed port: catch the request itself.
  await page.goto(url);
  await expect(page.locator("h1")).toContainText("Connect E2E Connector?");
  const req = page.waitForRequest((r) => r.url().startsWith(CALLBACK));
  await page.getByRole("button", { name: button }).click();
  const callback = new URL((await req).url());
  // Firefox shows its error page for the closed port a moment after the request fails, as a
  // navigation of its own; a goto started before that is reported as interrupted by it.
  await page.waitForURL((u) => u.href.startsWith(CALLBACK), { waitUntil: "commit", timeout: 3_000 }).catch(() => {});
  return callback;
}

test.describe("agents: OAuth", () => {
  test("claude.ai-style connector flow: discovery, registration, PKCE, consent, tokens, refresh, revoke", async ({ user }) => {
    const provider = new TestOAuthProvider(CALLBACK);
    const mcpUrl = new URL(`${base()}/mcp`);
    const client = new Client({ name: "oauth-e2e", version: "1.0.0" });
    let transport = new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider });
    // First connect: 401 -> discovery -> dynamic registration -> redirect to authorize.
    await expect(client.connect(transport)).rejects.toBeInstanceOf(UnauthorizedError);
    expect(provider.info?.client_id).toBeTruthy();
    expect(provider.authUrl!.href).toContain(`${base()}/oauth/authorize`);
    expect(provider.authUrl!.searchParams.get("code_challenge_method")).toBe("S256");

    const cb = await consent(user, provider.authUrl!.href, "Allow");
    const code = cb.searchParams.get("code")!;
    expect(code).toBeTruthy();
    expect(cb.searchParams.get("state")).toBe(provider.authUrl!.searchParams.get("state"));

    await transport.finishAuth(code);
    expect(provider.saved?.access_token).toMatch(/^lit_oat_/);
    expect(provider.saved?.refresh_token).toMatch(/^lit_ort_/);
    // (Replaying a code is covered in "replayed codes and refresh tokens end the grant".)

    transport = new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider });
    await client.connect(transport);
    const me = await toolCaller(client).call("whoami");
    const browserUser = await (await user.request.get("/auth/me")).json();
    expect(me.user.id).toBe(browserUser.user.id);
    expect(me.authVia).toBe("oauth");
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual([...ALL_TOOLS, "list_workspaces"].sort());
    await client.close();

    // OAuth access tokens work on the REST API too (custom GPT Actions with OAuth).
    expect((await fetch(`${base()}/api/tree`, { headers: bearer(provider.saved!.access_token) })).status).toBe(200);

    // Refresh rotates: the new pair works, the old refresh token and access token stop working.
    const old = provider.saved!;
    const form = (extra: Record<string, string>) =>
      new URLSearchParams({ client_id: provider.info!.client_id, client_secret: (provider.info as any).client_secret ?? "", ...extra });
    const r1 = await fetch(`${base()}/oauth/token`, { method: "POST", body: form({ grant_type: "refresh_token", refresh_token: old.refresh_token! }) });
    expect(r1.status).toBe(200);
    const fresh = await r1.json();
    expect(fresh.access_token).not.toBe(old.access_token);
    expect((await fetch(`${base()}/api/tree`, { headers: bearer(old.access_token) })).status).toBe(401);
    expect((await fetch(`${base()}/api/tree`, { headers: bearer(fresh.access_token) })).status).toBe(200);

    // client_secret_basic is accepted as well.
    const basic = Buffer.from(`${provider.info!.client_id}:${(provider.info as any).client_secret}`).toString("base64");
    const r2 = await fetch(`${base()}/oauth/token`, {
      method: "POST",
      headers: { authorization: `Basic ${basic}`, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: fresh.refresh_token }),
    });
    expect(r2.status).toBe(200);
    const fresh2 = await r2.json();

    // The app is listed for the user, and disconnecting it revokes its tokens.
    const list = await (await user.request.get("/api/tokens")).json();
    const app = list.apps.find((a: any) => a.clientId === provider.info!.client_id);
    expect(app.name).toBe("E2E Connector");
    // "Last used" outlives the hour-long access tokens: a use stamps the refresh token too, so it
    // still shows once the access tokens are rotated away or cleaned up after expiring.
    await mainRow("UPDATE oauth_tokens SET last_used_at = 1 WHERE client_id = $1", app.clientId);
    expect((await fetch(`${base()}/api/tree`, { headers: bearer(fresh2.access_token) })).status).toBe(200);
    await expect.poll(async () => Number((await mainRow("SELECT max(last_used_at) AS t FROM oauth_tokens WHERE client_id = $1 AND kind = 'access'", app.clientId))?.t ?? 0)).toBeGreaterThan(1);
    await mainRow("DELETE FROM oauth_tokens WHERE client_id = $1 AND kind = 'access'", app.clientId);
    const listed = (await (await user.request.get("/api/tokens")).json()).apps.find((a: any) => a.clientId === app.clientId);
    expect(listed.lastUsedAt).toBeGreaterThan(Date.now() - 60_000);
    expect((await user.request.delete(`/api/tokens/apps/${encodeURIComponent(app.clientId)}`)).ok()).toBeTruthy();
    expect((await fetch(`${base()}/api/tree`, { headers: bearer(fresh2.access_token) })).status).toBe(401);
    expect((await fetch(`${base()}/oauth/token`, { method: "POST", body: form({ grant_type: "refresh_token", refresh_token: fresh2.refresh_token }) })).status).toBe(400);
  });

  test("consent sends a signed-out user to sign in and back; Cancel denies", async ({ browser }) => {
    const reg = await (
      await fetch(`${base()}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: "E2E Connector", redirect_uris: [CALLBACK], token_endpoint_auth_method: "none" }),
      })
    ).json();
    const ctx = await browser.newContext({ baseURL: base() });
    const page = await ctx.newPage();
    watchErrors(page);
    const authUrl = `${base()}/oauth/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: reg.client_id,
      redirect_uri: CALLBACK,
      code_challenge: crypto.createHash("sha256").update("v".repeat(50)).digest("base64url"),
      code_challenge_method: "S256",
      state: "st",
    })}`;
    await page.goto(authUrl);
    await expect(page.locator("h1")).toHaveText("Sign in to Literacy");
    await page.locator("input[name=name]").fill(uniq("Signed out user"));
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.locator("h1")).toHaveText("Connect E2E Connector?");
    const cb = await consent(page, page.url(), "Cancel");
    expect(cb.searchParams.get("error")).toBe("access_denied");
    expect(cb.searchParams.get("state")).toBe("st");
    expect(cb.searchParams.get("code")).toBeNull();
    expect(pageErrors(page)).toEqual([]);
    await ctx.close();
  });

  test("unknown client and unregistered redirect URI are refused before any redirect", async () => {
    const r1 = await fetch(`${base()}/oauth/authorize?client_id=nope&redirect_uri=${encodeURIComponent(CALLBACK)}&response_type=code&code_challenge=x&code_challenge_method=S256`, { redirect: "manual" });
    expect(r1.status).toBe(400);
    const reg = await (
      await fetch(`${base()}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: "Evil", redirect_uris: [CALLBACK], token_endpoint_auth_method: "none" }),
      })
    ).json();
    const r2 = await fetch(`${base()}/oauth/authorize?client_id=${reg.client_id}&redirect_uri=${encodeURIComponent("https://evil.example/cb")}&response_type=code&code_challenge=x&code_challenge_method=S256`, { redirect: "manual" });
    expect(r2.status).toBe(400);
    // Plain http is only for this computer, and a script address never works.
    for (const uri of ["javascript:alert(1)", "http://evil.example/cb"]) {
      expect((await registerClient(base(), { redirect_uris: [uri] })).status, uri).toBe(400);
    }
    // A token can't be asked for another server.
    const foreign = await fetch(authorizeUrl(base(), reg.client_id, pkce().challenge, { resource: "https://evil.example/mcp" }), { redirect: "manual" });
    const back = new URL(foreign.headers.get("location")!);
    expect(back.href.startsWith(CALLBACK)).toBe(true);
    expect(back.searchParams.get("error")).toBe("invalid_target");
  });
});

// ---------------------------------------------------------------------------
// Hardening: OAuth state, replay detection, consent CSRF, registration limits

const pkce = () => {
  const verifier = crypto.randomBytes(32).toString("base64url");
  return { verifier, challenge: crypto.createHash("sha256").update(verifier).digest("base64url") };
};

async function registerClient(baseUrl: string, body: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return fetch(`${baseUrl}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ client_name: "E2E Connector", redirect_uris: [CALLBACK], token_endpoint_auth_method: "none", ...body }),
  });
}

const authorizeUrl = (baseUrl: string, clientId: string, challenge: string, extra: Record<string, string> = {}) =>
  `${baseUrl}/oauth/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CALLBACK,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "s1",
    ...extra,
  })}`;

/** GET /oauth/authorize; returns the consent path it redirects to. */
async function startAuthorize(url: string, headers: Record<string, string> = {}) {
  const r = await fetch(url, { redirect: "manual", headers });
  expect(r.status).toBe(302);
  return r.headers.get("location")!;
}

/** The consent form's hidden fields, as the signed-in user sees them. */
async function consentForm(baseUrl: string, cookie: string, consentPath: string, headers: Record<string, string> = {}) {
  const r = await fetch(new URL(consentPath, baseUrl), { headers: { cookie, ...headers } });
  const html = await r.text();
  expect(r.status, html).toBe(200);
  return { request: /name="request" value="([^"]+)"/.exec(html)![1], csrf: /name="csrf" value="([^"]+)"/.exec(html)![1] };
}

function postConsent(baseUrl: string, cookie: string, form: { request: string; csrf: string }, opts: { decision?: string; origin?: string; headers?: Record<string, string> } = {}) {
  return fetch(`${baseUrl}/oauth/consent`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, origin: opts.origin ?? baseUrl, "content-type": "application/x-www-form-urlencoded", ...opts.headers },
    body: new URLSearchParams({ ...form, decision: opts.decision ?? "allow" }),
  });
}

const codeFrom = (r: Response) => new URL(r.headers.get("location")!).searchParams.get("code")!;

function exchangeCode(baseUrl: string, clientId: string, code: string, verifier: string, headers: Record<string, string> = {}) {
  return fetch(`${baseUrl}/oauth/token`, {
    method: "POST",
    headers,
    body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: CALLBACK }),
  });
}

const refreshWith = (baseUrl: string, clientId: string, refresh: string) =>
  fetch(`${baseUrl}/oauth/token`, { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh, client_id: clientId }) });

/** Full HTTP-only connect: register, authorize, consent, exchange. */
async function connectOverHttp(cookie: string) {
  const reg = await (await registerClient(base())).json();
  const { verifier, challenge } = pkce();
  const form = await consentForm(base(), cookie, await startAuthorize(authorizeUrl(base(), reg.client_id, challenge)));
  const allowed = await postConsent(base(), cookie, form);
  expect(allowed.status).toBe(303);
  const code = codeFrom(allowed);
  const res = await exchangeCode(base(), reg.client_id, code, verifier);
  expect(res.status).toBe(200);
  return { clientId: reg.client_id as string, code, verifier, tokens: (await res.json()) as OAuthTokens };
}

/** The first row a query returns on the main test server's database (undefined when none). */
async function mainRow(sql: string, ...params: unknown[]) {
  return (await query(e2eDbName(Number(process.env.E2E_PORT ?? 3100)), sql, params))[0];
}

const status = async (url: string, token: string) => (await fetch(url, { headers: bearer(token) })).status;

test.describe("agents: OAuth hardening", () => {
  test("pending sign-ins and codes are stored in the database, codes and client secrets only as hashes", async () => {
    const cookie = await devLogin(base(), uniq("Stored state"));
    const reg = await (await registerClient(base(), { token_endpoint_auth_method: "client_secret_post" })).json();
    expect(reg.client_secret).toBeTruthy();
    const { verifier, challenge } = pkce();
    const consentPath = await startAuthorize(authorizeUrl(base(), reg.client_id, challenge));
    const requestId = new URL(consentPath, base()).searchParams.get("request")!;
    // The pending request survives a restart because it is in the database, not in memory.
    expect(await mainRow("SELECT client_id FROM oauth_requests WHERE id = $1", requestId)).toEqual({ client_id: reg.client_id });
    // info::text: the same whether the column is text or json.
    const client = await mainRow("SELECT info::text AS info FROM oauth_clients WHERE client_id = $1", reg.client_id);
    expect(client, "the registered client").toBeTruthy();
    const info = String(client!.info);
    expect(info).not.toContain(reg.client_secret);
    expect(JSON.parse(info).client_secret_hash).toBe(crypto.createHash("sha256").update(reg.client_secret).digest("hex"));

    const allowed = await postConsent(base(), cookie, await consentForm(base(), cookie, consentPath));
    const code = codeFrom(allowed);
    expect(await mainRow("SELECT 1 FROM oauth_requests WHERE id = $1", requestId)).toBeUndefined(); // one decision per request
    expect(await mainRow("SELECT 1 FROM oauth_codes WHERE code_hash = $1", code)).toBeUndefined();
    expect(await mainRow("SELECT 1 AS x FROM oauth_codes WHERE code_hash = $1", crypto.createHash("sha256").update(code).digest("hex"))).toEqual({ x: 1 });

    // Confidential client: a wrong or missing secret is invalid_client, the right one works.
    const tok = (secret?: string) =>
      fetch(`${base()}/oauth/token`, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          client_id: reg.client_id,
          redirect_uri: CALLBACK,
          ...(secret === undefined ? {} : { client_secret: secret }),
        }),
      });
    const wrong = await tok("nope");
    expect(wrong.status).toBe(401);
    expect((await wrong.json()).error).toBe("invalid_client");
    expect((await tok()).status).toBe(401);
    expect((await tok(reg.client_secret)).status).toBe(200);
  });

  test("replayed codes and refresh tokens end the grant", async () => {
    const cookie = await devLogin(base(), uniq("Replay"));
    // Code replay: the tokens it already produced are revoked.
    const a = await connectOverHttp(cookie);
    expect(await status(`${base()}/api/tree`, a.tokens.access_token)).toBe(200);
    expect((await exchangeCode(base(), a.clientId, a.code, a.verifier)).status).toBe(400);
    expect(await status(`${base()}/api/tree`, a.tokens.access_token)).toBe(401);
    expect((await refreshWith(base(), a.clientId, a.tokens.refresh_token!)).status).toBe(400);

    // Refresh token reuse: rotation works, but replaying the old refresh token ends the grant.
    const b = await connectOverHttp(cookie);
    const r1 = await refreshWith(base(), b.clientId, b.tokens.refresh_token!);
    expect(r1.status).toBe(200);
    const fresh = (await r1.json()) as OAuthTokens;
    expect(await status(`${base()}/api/tree`, fresh.access_token)).toBe(200);
    expect((await refreshWith(base(), b.clientId, b.tokens.refresh_token!)).status).toBe(400);
    expect(await status(`${base()}/api/tree`, fresh.access_token)).toBe(401);
    expect((await refreshWith(base(), b.clientId, fresh.refresh_token!)).status).toBe(400);
    // A refresh token only works for the client it was issued to.
    const c = await connectOverHttp(cookie);
    expect((await refreshWith(base(), a.clientId, c.tokens.refresh_token!)).status).toBe(400);
    expect((await refreshWith(base(), c.clientId, c.tokens.refresh_token!)).status).toBe(200);
    // A code is worth nothing without its PKCE verifier.
    const form = await consentForm(base(), cookie, await startAuthorize(authorizeUrl(base(), a.clientId, pkce().challenge)));
    const stolen = codeFrom(await postConsent(base(), cookie, form));
    expect((await exchangeCode(base(), a.clientId, stolen, pkce().verifier)).status).toBe(400);
  });

  test("consent is bound to the signed-in session and to same-origin posts", async () => {
    const alice = await devLogin(base(), uniq("Consent Alice"));
    const bob = await devLogin(base(), uniq("Consent Bob"));
    const reg = await (await registerClient(base())).json();
    const consentPath = await startAuthorize(authorizeUrl(base(), reg.client_id, pkce().challenge));
    const aliceForm = await consentForm(base(), alice, consentPath);
    // An attacker who loaded the consent page with their own session cannot reuse its token for someone else.
    const bobForm = await consentForm(base(), bob, consentPath);
    expect(bobForm.csrf).not.toBe(aliceForm.csrf);
    expect((await postConsent(base(), alice, bobForm)).status).toBe(400);
    // Cross-site form posts are refused.
    expect((await postConsent(base(), alice, aliceForm, { origin: "https://evil.example" })).status).toBe(403);
    expect((await postConsent(base(), alice, aliceForm, { origin: "null" })).status).toBe(403);
    // The real post works once.
    const ok = await postConsent(base(), alice, aliceForm);
    expect(ok.status).toBe(303);
    expect(codeFrom(ok)).toBeTruthy();
    expect((await postConsent(base(), alice, aliceForm)).status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Privacy holes closed in the agent tools

test.describe("agents: privacy", () => {
  test("relations cannot point at or probe someone else's private database", async () => {
    const alice = await devLogin(base(), uniq("Rel Alice"));
    const bob = await devLogin(base(), uniq("Rel Bob"));
    const tokenOf = async (cookie: string) =>
      (await (await fetch(`${base()}/api/tokens`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: '{"name":"rel"}' })).json()).token as string;
    const at = await tokenOf(alice);
    const bt = await tokenOf(bob);
    const api = (token: string, method: string, p: string, body?: unknown) =>
      fetch(`${base()}/api/agent${p}`, { method, headers: { ...bearer(token), "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

    const secretRow = uniq("Secret row");
    const priv = await (await api(at, "POST", "/databases", { title: uniq("Private DB"), isPrivate: true })).json();
    expect((await api(at, "POST", `/databases/${priv.id}/rows`, { rows: [{ title: secretRow }] })).status).toBe(200);
    // Bob cannot build a relation to it, neither at creation nor later.
    const viaCreate = await api(bt, "POST", "/databases", { title: uniq("Bob DB"), properties: [{ name: "Link", type: "relation", relationDatabaseId: priv.id }] });
    expect(viaCreate.status).toBe(404);
    const bobDb = await (await api(bt, "POST", "/databases", { title: uniq("Bob DB") })).json();
    expect((await api(bt, "POST", `/databases/${bobDb.id}/properties`, { name: "Link", type: "relation", relationDatabaseId: priv.id })).status).toBe(404);

    // Alice links a shared database to her private one. Bob cannot use row titles to probe it.
    const shared = await (await api(at, "POST", "/databases", { title: uniq("Shared DB"), properties: [{ name: "Link", type: "relation", relationDatabaseId: priv.id }] })).json();
    const probe = await api(bt, "POST", `/databases/${shared.id}/rows`, { rows: [{ title: "probe", properties: { Link: secretRow } }] });
    expect(probe.status).toBe(400);
    expect((await probe.json()).error).toMatch(/not found/);
    const own = await api(at, "POST", `/databases/${shared.id}/rows`, { rows: [{ title: "mine", properties: { Link: secretRow } }] });
    expect(own.status).toBe(200);
    expect((await own.json()).rows[0].properties.Link[0].title).toBe(secretRow);
    // Bob reading Alice's row sees no title of the private row.
    const q = await (await api(bt, "POST", `/databases/${shared.id}/query`, {})).json();
    expect(JSON.stringify(q)).not.toContain(secretRow);
  });

  test("uploads into a page the caller cannot see store nothing", async () => {
    const alice = await devLogin(base(), uniq("Up Alice"));
    const bob = await devLogin(base(), uniq("Up Bob"));
    const secret = await (await fetch(`${base()}/api/pages`, { method: "POST", headers: { cookie: alice, "content-type": "application/json" }, body: JSON.stringify({ title: uniq("Up secret"), isPrivate: true }) })).json();
    const bt = (await (await fetch(`${base()}/api/tokens`, { method: "POST", headers: { cookie: bob, "content-type": "application/json" }, body: '{"name":"up"}' })).json()).token;
    const uploads = path.resolve(`e2e-runs/${process.env.E2E_PORT ?? 3100}/data/uploads`);
    const before = fs.readdirSync(uploads).length;
    const r = await fetch(`${base()}/api/agent/uploads`, {
      method: "POST",
      headers: { ...bearer(bt), "content-type": "application/json" },
      body: JSON.stringify({ base64: "aGk=", filename: "a.txt", pageId: secret.id }),
    });
    expect(r.status).toBe(404);
    expect(fs.readdirSync(uploads).length).toBe(before);
  });
});

const setCookie = (r: Response, name: string) => r.headers.getSetCookie().find((c) => c.startsWith(`${name}=`)) ?? "";

// ---------------------------------------------------------------------------
// URL uploads: DNS pinning and private-address checks (unit tests of the fetch helper)

async function localHttp(handler: http.RequestListener) {
  const hits: string[] = [];
  const srv = http.createServer((req, res) => {
    hits.push(`${req.headers.host} ${req.url}`);
    handler(req, res);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as import("node:net").AddressInfo).port;
  return {
    port,
    hits,
    close: () =>
      new Promise<void>((r) => {
        srv.closeAllConnections();
        srv.close(() => r());
      }),
  };
}

test.describe("agents: safe URL download", () => {
  test("private and special addresses are recognized", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fe80::1%en0", "fd00::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "64:ff9b::a00:1", "2002:7f00:1::1", "[::1]", "not-an-ip"])
      expect(isPrivateAddress(ip), ip).toBe(true);
    for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "::ffff:8.8.8.8", "64:ff9b::808:808", "2002:808:808::1"]) expect(isPrivateAddress(ip), ip).toBe(false);
  });

  test("the connection is pinned to the checked address (DNS rebinding)", async () => {
    const srv = await localHttp((req, res) => res.end(req.url === "/file.txt" ? "hello" : "secret"));
    try {
      // A rebinding resolver: a "public" answer for the check, then a private one.
      const answers = ["127.0.0.1", "10.9.9.9"];
      const calls: string[] = [];
      const resolve = async (host: string) => {
        calls.push(host);
        return [answers[Math.min(calls.length - 1, answers.length - 1)]];
      };
      // For this test 127.0.0.1 stands in for a public address; everything else private is still refused.
      const isBlocked = (ip: string) => ip !== "127.0.0.1" && isPrivateAddress(ip);
      const got = await safeDownload(`http://rebind.invalid:${srv.port}/file.txt`, { resolve, isBlocked });
      expect(got.data.toString()).toBe("hello");
      expect(got.name).toBe("file.txt");
      // One resolution per hop, and the request went to that address (rebind.invalid has no real DNS).
      expect(calls).toEqual(["rebind.invalid"]);
      expect(srv.hits).toEqual([`rebind.invalid:${srv.port} /file.txt`]);
      // The second answer is private: refused before any connection.
      await expect(safeDownload(`http://rebind.invalid:${srv.port}/secret`, { resolve, isBlocked })).rejects.toThrow(/private network/);
      expect(srv.hits.length).toBe(1);
      // With the default checks, this computer and a mixed answer are refused.
      await expect(safeDownload(`http://127.0.0.1:${srv.port}/`)).rejects.toThrow(/private network/);
      await expect(safeDownload(`http://mixed.invalid:${srv.port}/`, { resolve: async () => ["8.8.8.8", "127.0.0.1"] })).rejects.toThrow(/private network/);
      expect(srv.hits.length).toBe(1);
    } finally {
      await srv.close();
    }
  });

  test("every redirect hop is checked again", async () => {
    const srv = await localHttp((req, res) => {
      if (req.url === "/to-private") return res.writeHead(302, { location: `http://internal.invalid:${(req.socket.localPort)}/secret` }).end();
      if (req.url === "/to-ip") return res.writeHead(301, { location: `http://169.254.169.254/latest/meta-data/` }).end();
      if (req.url === "/to-ok") return res.writeHead(307, { location: "/ok.txt" }).end();
      if (req.url?.startsWith("/loop")) return res.writeHead(302, { location: `/loop${Number(req.url.slice(5) || 0) + 1}` }).end();
      if (req.url === "/chunked") {
        res.write("x".repeat(60));
        return void setTimeout(() => res.end("y".repeat(60)), 20);
      }
      res.end("fine");
    });
    try {
      const resolve = async (host: string) => (host === "public.invalid" ? ["127.0.0.1"] : ["10.0.0.7"]);
      const isBlocked = (ip: string) => ip !== "127.0.0.1" && isPrivateAddress(ip);
      const u = (p: string) => `http://public.invalid:${srv.port}${p}`;
      await expect(safeDownload(u("/to-private"), { resolve, isBlocked })).rejects.toThrow(/private network/);
      await expect(safeDownload(u("/to-ip"), { resolve, isBlocked })).rejects.toThrow(/private network/);
      expect(srv.hits.some((h) => h.includes("/secret"))).toBe(false);
      expect((await safeDownload(u("/to-ok"), { resolve, isBlocked })).data.toString()).toBe("fine");
      await expect(safeDownload(u("/loop0"), { resolve, isBlocked, maxRedirects: 3 })).rejects.toThrow(/too many redirects/);
      await expect(safeDownload(u("/chunked"), { resolve, isBlocked, maxBytes: 50 })).rejects.toMatchObject({ status: 413 });
    } finally {
      await srv.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Behind a reverse proxy (own server processes)

type Srv = { url: string; stop: () => Promise<void>; output: () => string };

/**
 * Start the app as its own process (as in production: node --import tsx), on the database of
 * its port. A restart on the same port keeps the data; freshData() wipes it first.
 */
async function startServer(port: number, dataDir: string, env: Record<string, string>): Promise<Srv> {
  const out: string[] = [];
  const proc = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      DATABASE_URL: e2eDbUrl(port),
      DIST_DIR: path.join(dataDir, "no-dist"),
      TRUST_PROXY: "",
      AGENT_RATE_LIMIT: "",
      DEMO_MODE: "",
      OIDC_ISSUER: "",
      OIDC_CLIENT_ID: "",
      OIDC_CLIENT_SECRET: "",
      OIDC_PROVIDER_NAME: "",
      DEV_LOGIN: "",
      ALLOWED_EMAILS: "",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout!.on("data", (d) => out.push(String(d)));
  proc.stderr!.on("data", (d) => out.push(String(d)));
  let exited = false;
  proc.on("exit", () => (exited = true));
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (exited) throw new Error(`server exited:\n${out.join("")}`);
    try {
      if ((await fetch(`http://127.0.0.1:${port}/auth/config`)).ok) break;
    } catch {}
    if (Date.now() > deadline) {
      proc.kill("SIGKILL");
      throw new Error(`server did not start:\n${out.join("")}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    url: `http://127.0.0.1:${port}`,
    output: () => out.join(""),
    stop: async () => {
      if (exited) return;
      const done = new Promise((r) => proc.once("exit", r));
      proc.kill("SIGKILL"); // a crash, not a clean shutdown
      await done;
    },
  };
}

/** Empty data for the servers on these ports: their (shared) data folder and their databases. */
async function freshData(dataDir: string, ...ports: number[]) {
  fs.rmSync(dataDir, { recursive: true, force: true });
  for (const port of ports) await resetDatabase(e2eDbName(port));
}

const PROXY_PUBLIC = "https://literacy.test";

test.describe("agents: behind a proxy", () => {
  test.describe.configure({ mode: "serial" });
  const port = Number(process.env.E2E_PORT ?? 3100) + 5;
  const dataDir = path.resolve(`e2e-runs/${process.env.E2E_PORT ?? 3100}/proxy`);
  const env = { TRUST_PROXY: "1", PUBLIC_URL: PROXY_PUBLIC, DEMO_MODE: "true", DEMO_SANDBOXES_PER_IP_HOUR: "30", AGENT_RATE_LIMIT: "5" };
  let srv: Srv;
  const xff = (ip: string) => ({ "x-forwarded-for": ip });
  const guest = async (ip: string) => {
    const r = await fetch(`${srv.url}/auth/demo`, { method: "POST", headers: xff(ip) });
    expect(r.status).toBe(200);
    return setCookie(r, "lit_session").split(";")[0];
  };

  test.beforeAll(async () => {
    await freshData(dataDir, port);
    srv = await startServer(port, dataDir, env);
  });
  test.afterAll(async () => {
    await srv?.stop();
  });

  test("secure cookies and absolute URLs come from PUBLIC_URL, not forwarded headers", async () => {
    const r = await fetch(`${srv.url}/auth/demo`, { method: "POST", headers: { ...xff("198.51.100.1"), "x-forwarded-proto": "http" } });
    const c = setCookie(r, "lit_session");
    expect(c).toMatch(/; Secure/);
    expect(c).toMatch(/HttpOnly/);
    expect(c).toMatch(/SameSite=Lax/);
    const spoof = { "x-forwarded-host": "evil.example", "x-forwarded-proto": "http", host: "evil.example" };
    const as = await (await fetch(`${srv.url}/.well-known/oauth-authorization-server`, { headers: spoof })).json();
    expect(as.issuer).toBe(PROXY_PUBLIC);
    expect(as.token_endpoint).toBe(`${PROXY_PUBLIC}/oauth/token`);
    const prm = await (await fetch(`${srv.url}/.well-known/oauth-protected-resource/mcp`, { headers: spoof })).json();
    expect(prm.resource).toBe(`${PROXY_PUBLIC}/mcp`);
    const spec = await (await fetch(`${srv.url}/api/openapi.json`, { headers: spoof })).json();
    expect(spec.servers[0].url).toBe(PROXY_PUBLIC);
    const unauth = await fetch(`${srv.url}/mcp`, { method: "POST", headers: { ...spoof, ...xff("198.51.100.2"), "content-type": "application/json" }, body: "{}" });
    expect(unauth.headers.get("www-authenticate")).toContain(`resource_metadata="${PROXY_PUBLIC}/.well-known/oauth-protected-resource/mcp"`);
  });

  test("OAuth and agent limits are per client IP", async () => {
    for (let i = 0; i < 30; i++) await guest(`203.0.113.10:${40000 + i}`); // ports are ignored
    // The 31st from the same client is refused, also when the client prepends a fake address.
    expect((await fetch(`${srv.url}/auth/demo`, { method: "POST", headers: xff("1.2.3.4, 203.0.113.10") })).status).toBe(429);
    const cookie = await guest("203.0.113.11");

    for (let i = 0; i < 60; i++) expect((await registerClient(srv.url, {}, xff("203.0.113.20"))).status).toBe(201);
    expect((await registerClient(srv.url, {}, xff("203.0.113.20"))).status).toBe(429);
    expect((await registerClient(srv.url, {}, xff("203.0.113.21"))).status).toBe(201);

    const mcp = (ip: string) => fetch(`${srv.url}/mcp`, { method: "POST", headers: { ...xff(ip), "content-type": "application/json" }, body: "{}" });
    for (let i = 0; i < 5; i++) expect((await mcp("203.0.113.30")).status).toBe(401);
    const limited = await mcp("203.0.113.30");
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await mcp("203.0.113.31")).status).toBe(401);

    // Tools reach /api over loopback; those internal hops do not count against the per-IP limit (5 here).
    const made = await fetch(`${srv.url}/api/tokens`, {
      method: "POST", headers: { cookie, ...xff("203.0.113.40"), "content-type": "application/json" }, body: JSON.stringify({ name: "Guest" }),
    });
    const { token } = await made.json();
    for (let i = 0; i < 6; i++) {
      const r = await fetch(`${srv.url}/mcp`, {
        method: "POST",
        headers: { ...bearer(token), ...xff(`203.0.113.${50 + i}`), "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_pages", arguments: { depth: 1 } } }),
      });
      const body = await r.json();
      expect(body.result?.content?.length, JSON.stringify(body).slice(0, 300)).toBeTruthy();
      expect(body.result.isError).toBeFalsy();
    }
  });
});

test("a public server without an identity provider refuses startup even with DEV_LOGIN=true", async () => {
  const base = Number(process.env.E2E_PORT ?? 3100) + 8;
  const dir = path.resolve(`e2e-runs/${process.env.E2E_PORT ?? 3100}/devlogin`);
  await freshData(dir, base);
  for (const DEV_LOGIN of ["", "true"]) {
    await expect(startServer(base, dir, { PUBLIC_URL: "https://notes.example.org", DEV_LOGIN }))
      .rejects.toThrow(/No sign-in method enabled/);
  }
});

test("agent creation rejects bad input without leaving pages, rows or select options", async ({ user }) => {
  const headers = bearer((await tokenFor(user)).token);
  const title = uniq("Atomic");
  const post = (path: string, data: unknown) => user.request.post("/api/agent/" + path, { headers, data });
  const db = await apiPage(user, { kind: "database" });
  for (let i = 0; i < 2; i++) expect((await post("pages", { title, blocks: "invalid" })).status()).toBe(400);
  expect((await post("pages", { title, blocks: [{ type: "page", props: { pageId: "missing", display: "preview" } }] })).status()).toBe(404);
  expect((await post("databases", { title, properties: [{ name: "Wrong", type: "unknown" }] })).status()).toBe(400);
  // Web previews never store a script address.
  const blocks = `pages/${(await apiPage(user)).id}/blocks`;
  const preview = (url: string) => ({ blocks: [{ type: "bookmark", props: { url } }] });
  expect((await post(blocks, preview("javascript:void(0)"))).status()).toBe(400);
  const [blockId] = (await (await post(blocks, preview("https://example.org/"))).json()).blockIds;
  expect((await user.request.patch(`/api/agent/${blocks}/${blockId}`, { headers, data: { props: { url: "javascript:void(0)" } } })).status()).toBe(400);
  const read = async () => (await user.request.get("/api/databases/" + db.id)).json();
  const before = await read();
  const result = await post("databases/" + db.id + "/rows", { rows: [
    { title, properties: { Tags: ["New choice"] }, markdown: "A valid first row" },
    { title, templateId: "missingtemplate1" },
  ] });
  expect(result.status()).toBe(404);
  expect(await read()).toEqual(before);
  const database = e2eDbName(Number(process.env.E2E_PORT ?? 3100));
  expect(await query(database, "SELECT id FROM pages WHERE title=$1", [title])).toEqual([]);
});

test("agent schema changes cannot overwrite a column added after the agent read", async ({ user }) => {
  const headers = bearer((await tokenFor(user)).token);
  const db = await apiPage(user, { kind: "database" });
  const database = e2eDbName(Number(process.env.E2E_PORT ?? 3100));
  const row = await apiPage(user, { parentId: db.id });
  for (const [path, data] of [
    ["properties", { name: "Proposed", type: "text" }],
    ["rows", { rows: [{ title: "Option", properties: { Tags: ["Proposed"] } }] }],
    ["views", { name: "Second", type: "table" }],
  ] as const) {
    const result = await withDb(database, async c => {
      await c.query("BEGIN");
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["database:" + db.id]);
      const pending = user.request.post(`/api/agent/databases/${db.id}/${path}`, { headers, data });
      // The agent has already read the old schema and is waiting to write it.
      await expect.poll(async () => (await c.query(`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))`)).rows[0].n).toBeGreaterThan(0);
      const field = "human_" + path;
      await c.query("UPDATE databases SET properties=properties || $2::jsonb WHERE page_id=$1",
        [db.id, JSON.stringify([{ id: field, name: field, type: "text" }])]);
      await c.query("UPDATE pages SET props=props || $2::jsonb WHERE id=$1", [row.id, JSON.stringify({[field]: "keep"})]);
      await c.query("COMMIT");
      return pending;
    });
    expect(await result.text()).toContain("database has changed");
    const current = await (await user.request.get("/api/databases/" + db.id)).json();
    expect(current.rows).toHaveLength(1);
    expect(current.rows[0].props["human_" + path]).toBe("keep");
    expect(current.schema.views).toHaveLength(1);
  }
});
