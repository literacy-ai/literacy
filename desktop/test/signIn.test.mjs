import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { request } from "node:http";
import { desktopSignIn } from "../app/signIn.mjs";

const origin = "https://notes.example.org";
const code = randomBytes(32).toString("base64url");

function visit(url, options = {}) {
  return new Promise((resolve, reject) => {
    request(url, options, async res => {
      let body = "";
      for await (const chunk of res) body += chunk;
      resolve({ status: res.statusCode, headers: res.headers, body });
    }).on("error", reject).end();
  });
}

async function start(t, options = {}) {
  const { promise, resolve } = Promise.withResolvers();
  const controller = new AbortController();
  const cancel = () => controller.abort();
  t.after(cancel);
  const calls = [];
  const result = desktopSignIn({
    origin, signal: controller.signal, open: resolve, finishing() {},
    request: async (url, init) => { calls.push({ url, init }); return Response.json({ ok: true }); },
    ...options,
  });
  const url = new URL(await promise);
  assert.equal(url.origin + url.pathname, origin + "/auth/desktop/start");
  const { port, state, challenge } = Object.fromEntries(url.searchParams);
  assert.deepEqual([...url.searchParams.keys()].sort(), ["challenge", "port", "state"]);
  assert.match(state, /^[\w-]{43}$/);
  assert.match(challenge, /^[\w-]{43}$/);
  const target = `http://127.0.0.1:${port}/callback?state=${state}&`;
  return { cancel, result, state, challenge, target, calls };
}

test("the loopback callback rejects invalid requests without interrupting a valid sign-in", async t => {
  const { target, state, challenge, calls, result } = await start(t);
  const valid = target + "code=" + code;
  for (const url of [
    valid.replace("/callback?", "/wrong?"), valid.replace(state, "unknown"),
    valid + "&state=" + state, valid + "&code=" + code, valid + "&extra=another",
    target + "code=abc", target + "code=" + "*".repeat(43), target + "error=unknown",
  ]) assert.equal((await visit(url)).status, 400);
  for (const options of [
    { method: "POST" }, { headers: { Host: "example.org" } },
    { headers: { "Sec-Fetch-Mode": "cors" } }, { headers: { "Sec-Fetch-Dest": "iframe" } },
  ]) assert.equal((await visit(valid, options)).status, 400);
  assert.equal(calls.length, 0);
  const response = await visit(valid, { headers: { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" } });
  assert.equal(await result, "success");
  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(url, origin + "/auth/desktop/exchange");
  assert.equal(init.redirect, "error");
  assert.equal(init.credentials, "include");
  const exchange = JSON.parse(init.body);
  assert.equal(exchange.code, code);
  assert.match(exchange.verifier, /^[\w-]{43}$/);
  assert.equal(createHash("sha256").update(exchange.verifier).digest("base64url"), challenge);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.headers["referrer-policy"], "no-referrer");
  assert.match(response.headers["content-security-policy"], /default-src 'none'/);
  assert.match(response.body, /signed in/);
  for (const token of [code, state, exchange.verifier, challenge]) assert.equal(response.body.includes(token), false);
  await assert.rejects(visit(valid));
});

test("provider errors do not redeem a code, and only a successful response authorizes reload", async t => {
  for (const error of ["denied", "failed"]) {
    const { target, result, calls } = await start(t);
    assert.match((await visit(target + "error=" + error)).body, /didn’t finish/);
    assert.equal(await result, error);
    assert.equal(calls.length, 0);
  }
  for (const response of [Response.json({ ok: false }), new Response("invalid"), new Response(null, { status: 403 })]) {
    const { target, result } = await start(t, { request: async () => response });
    assert.match((await visit(target + "code=" + code)).body, /didn’t finish/);
    assert.equal(await result, "failed");
  }
});

test("timeout, cancellation and browser launch failure close the listener", async t => {
  const first = await start(t, { timeout: 50 });
  assert.equal(await first.result, "expired");
  await assert.rejects(visit(first.target));
  const next = await start(t);
  assert.notEqual(next.state, first.state);
  assert.notEqual(next.challenge, first.challenge);
  next.cancel();
  assert.equal(await next.result, "idle");
  await assert.rejects(visit(next.target));
  const invalid = { signal: new AbortController().signal, open: async () => { throw new Error("unavailable"); } };
  assert.equal(await desktopSignIn({ origin, ...invalid }), "failed");
  assert.equal(await desktopSignIn({ origin: "http://not-local.example", ...invalid }), "failed");
});

test("a canceled exchange cannot reload an old workspace or accept a second callback", async t => {
  const { resolve, promise } = Promise.withResolvers();
  const { target, result, cancel } = await start(t, {
    request: async (_url, { signal }) => {
      resolve(signal);
      return new Promise((_, reject) => signal.addEventListener("abort", reject));
    },
  });
  const pending = assert.rejects(visit(target + "code=" + code));
  const signal = await promise;
  assert.equal((await visit(target + "code=" + code)).status, 400);
  cancel();
  await pending;
  assert.equal(await result, "idle");
  assert.equal(signal.aborted, true);
});
