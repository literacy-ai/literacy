import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import zlib from "node:zlib";
import express from "express";
import { compressJson } from "../server/compress.ts";

test("API JSON respects encoding preferences, thresholds and cache validation", async t => {
  const app = express();
  app.use(compressJson);
  app.get("/:n", (req, res) => res.vary("Origin").json("x".repeat(Number(req.params.n) - 2)));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const port = addr.port;

  async function get(coding?: string, size = 1024, etag?: string) {
    const headers: Record<string, string> = {};
    if (coding) headers["Accept-Encoding"] = coding;
    if (etag) headers["If-None-Match"] = etag;
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/" + size, headers }, resolve).on("error", reject);
    });
    const parts = [];
    for await (const part of res) parts.push(part);
    const raw = Buffer.concat(parts);
    const encoding = res.headers["content-encoding"];
    assert.equal(res.headers.vary, "Origin, Accept-Encoding");
    if (res.statusCode === 200) {
      const body = encoding === "br" ? zlib.brotliDecompressSync(raw) : encoding === "gzip" ? zlib.gunzipSync(raw) : raw;
      assert.equal(JSON.parse(body.toString()), "x".repeat(size - 2));
    } else assert.equal(raw.length, 0);
    return { status: res.statusCode, encoding, etag: res.headers.etag };
  }

  const plain = await get();
  assert.equal(plain.status, 200);
  assert.ok(plain.etag);
  assert.equal(plain.encoding, undefined);
  assert.equal((await get("br;q=0, gzip")).encoding, "gzip");
  assert.equal((await get("gzip;q=0.2, br;q=0.7")).encoding, "br");
  assert.equal((await get("br;q=0, *")).encoding, "gzip");
  assert.equal((await get("br;q=0, gzip;q=0")).encoding, undefined);
  assert.equal((await get("identity, gzip;q=0.3")).encoding, undefined);
  assert.equal((await get("*;q=0")).status, 406);
  assert.equal((await get("gzip", 1023)).encoding, undefined);
  assert.equal((await get("gzip, identity;q=0", 1023)).encoding, "gzip");
  assert.equal((await get("gzip")).etag, plain.etag);
  assert.equal((await get("br", 1024, plain.etag)).status, 304);
});
