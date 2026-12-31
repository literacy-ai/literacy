import test from "node:test";
import assert from "node:assert/strict";
import { desktopSignInError, discoverLocalServer } from "../app/discovery.mjs";

const config = { devLogin: true, demo: false };
const personal = { ...config, devLogin: false, autoLogin: true, oidc: null };

test("discovery makes one anonymous request to the default server without following redirects", async () => {
  const calls = [];
  const result = await discoverLocalServer(async (url, options) => {
    calls.push({ url, options });
    return Response.json(personal);
  });
  assert.equal(result, "localhost:18370");
  assert.equal(calls.length, 1);
  const [{ url, options }] = calls;
  assert.equal(url, "http://localhost:18370/auth/config");
  assert.equal(options.redirect, "error");
  assert.equal(options.credentials, "omit");
  assert.ok(options.signal instanceof AbortSignal);
});

test("discovery supports manual sign-in and the demo", async () => {
  for (const overrides of [
    {},
    { autoLogin: false, oidc: null },
    { devLogin: false, demo: true, demoHours: 12 },
  ]) {
    assert.equal(await discoverLocalServer(() => Response.json({ ...config, ...overrides })), "localhost:18370");
  }
});

test("provider sign-in in Desktop follows the server's desktop sign-in setting", async () => {
  const origin = "https://notes.example.org";
  const config = { oidc: { label: "Example ID" }, devLogin: false, demo: false };
  assert.equal(desktopSignInError(origin, { ...config, desktopSignIn: true }), null);
  assert.match(desktopSignInError(origin, config), /use Literacy in your browser/i);
});

test("personal sign-in stays local and provider sign-in requires desktop support on the server", async () => {
  const origin = "http://localhost:18370";
  assert.equal(desktopSignInError(origin, personal), null);
  assert.ok(desktopSignInError("https://notes.example.org", personal));
  for (const oidc of [{ label: "Google", google: true }, { label: "Example ID", google: false }]) {
    const options = { ...personal, autoLogin: false, oidc };
    assert.equal(desktopSignInError(origin, options), `Use Literacy in your browser to sign in with ${oidc.label}.`);
    assert.equal(await discoverLocalServer(() => Response.json(options)), null);
    const compatible = { ...options, desktopSignIn: true };
    assert.equal(desktopSignInError("https://notes.example.org", compatible), null);
    assert.equal(await discoverLocalServer(() => Response.json(compatible)), "localhost:18370");
    assert.ok(desktopSignInError(origin, { ...compatible, desktopSignIn: "true" }));
    assert.ok(desktopSignInError(origin, { ...compatible, autoLogin: true }));
    assert.ok(desktopSignInError(origin, { ...compatible, devLogin: true }));
    assert.ok(desktopSignInError(origin, { ...compatible, demo: true }));
  }
});

test("discovery ignores unrelated or incompatible services and network failures", async () => {
  for (const response of [
    Response.json({ devLogin: true }),
    Response.json({ demo: false }),
    Response.json({ ...config, demo: true, demoHours: 12 }),
    Response.json({ ...personal, devLogin: true }),
    Response.json({ ...personal, autoLogin: "true" }),
    Response.json({ ...personal, oidc: { label: "Sign in", google: false } }),
    Response.json({ ...config, devLogin: "false" }),
    Response.json({ ...config, devLogin: false }),
    Response.json({ ...config, extra: "x".repeat(4096) }),
    Response.json(config, { status: 503 }),
    new Response(JSON.stringify(config), { headers: { "content-type": "text/html" } }),
    new Response("invalid", { headers: { "content-type": "application/json" } }),
  ]) {
    assert.equal(await discoverLocalServer(() => response), null);
  }
  assert.equal(await discoverLocalServer(() => { throw new Error("Connection refused"); }), null);
});
