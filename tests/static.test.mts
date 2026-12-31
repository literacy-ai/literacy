import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import express from "express";
import { build } from "vite";
import { serveApp } from "../server/static.ts";

test("static files are compressed at build time and streamed only from the current release", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "literacy-assets-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dist = path.join(root, "dist");
  const assets = path.join(dist, "assets");
  fs.mkdirSync(assets, { recursive: true });
  const stale = path.join(assets, "old.js");
  fs.writeFileSync(stale, "old release");
  const html = "<head></head><div>" + "שלום".repeat(600) + "</div>";
  fs.writeFileSync(path.join(root, "index.html"), html);
  fs.mkdirSync(path.join(root, "public/assets"), { recursive: true });
  const script = "console.log(123);\n".repeat(150);
  fs.writeFileSync(path.join(root, "public/assets/main.js"), script);
  fs.writeFileSync(path.join(root, "public/assets/test.woff"), "font");
  await build({ configFile: path.resolve("vite.config.ts"), root, logLevel: "silent", build: { outDir: dist } });
  assert.equal(fs.existsSync(stale), false);
  // Simulate copying a release on top of a previous installation.
  fs.writeFileSync(stale, "stale asset");
  const read = t.mock.method(fs, "readFileSync");
  const scan = t.mock.method(fs, "readdirSync");
  const middleware = serveApp(dist);
  await new Promise((resolve) => setImmediate(resolve));
  const reads = read.mock.calls.map(({ arguments: [file] }) => file);
  read.mock.restore();
  scan.mock.restore();
  assert.deepEqual(reads, [path.join(dist, ".static.json")]);
  assert.equal(scan.mock.callCount(), 0);

  const app = express().use(middleware);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise((resolve) => server.once("listening", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  async function request(url: string, coding = "identity", method = "GET") {
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: url, method, headers: { "Accept-Encoding": coding } }, resolve).on("error", reject);
    });
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    return { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) };
  }

  for (const [coding, decode] of [["br", zlib.brotliDecompressSync], ["gzip", zlib.gunzipSync]] as const) {
    const js = await request("/assets/main.js?v=1", coding);
    assert.equal(js.status, 200);
    assert.equal(js.headers["content-encoding"], coding);
    assert.equal(js.headers.vary, "Accept-Encoding");
    assert.match(js.headers["content-type"]!, /javascript/);
    assert.match(js.headers["cache-control"]!, /immutable/);
    assert.equal(decode(js.body).toString(), script);
    const head = await request("/assets/main.js", coding, "HEAD");
    assert.equal(head.headers["content-length"], String(js.body.length));
    assert.equal(head.body.length, 0);
  }
  const page = await request("/p/abc", "br;q=0, gzip");
  assert.equal(page.headers["cache-control"], "no-cache");
  const marker = await request("/version.json");
  assert.equal(marker.headers["cache-control"], "no-store");
  const { version } = JSON.parse(marker.body.toString());
  assert.match(version, /^[a-f0-9]{16}$/);
  assert.equal(zlib.gunzipSync(page.body).toString(), html.replace("</head>", `<meta name="literacy-version" content="${version}" />\n  </head>`));
  assert.equal((await request("/index.html")).headers["cache-control"], "no-cache");
  assert.equal((await request("/assets/test.woff")).headers["content-type"], "font/woff");
  assert.equal((await request("/assets/main.js")).body.toString(), script);
  assert.equal((await request("/download")).status, 200);
  for (const route of ["/assets/old.js", "/assets/main.js.br", "/.static.json", "/api/x", "/auth/x", "/uploads/x", "/assets/%2e%2e/index.html"]) {
    assert.equal((await request(route)).status, 404, route);
  }
  assert.equal((await request("/%zz")).status, 400);
  assert.equal((await request("/assets/main.js", "identity;q=0, *;q=0")).status, 406);

  // A second request must read from disk, not a permanently cached buffer.
  fs.unlinkSync(path.join(assets, "main.js"));
  assert.equal((await request("/assets/main.js")).status, 404);

  const rebuild = async () => {
    await build({ configFile: path.resolve("vite.config.ts"), root, logLevel: "silent", build: { outDir: dist } });
    return JSON.parse(fs.readFileSync(path.join(dist, "version.json"), "utf8")).version;
  };
  assert.equal(await rebuild(), version);
  fs.writeFileSync(path.join(root, "public/assets/main.js"), script.replace("123", "124"));
  assert.notEqual(await rebuild(), version);
});
