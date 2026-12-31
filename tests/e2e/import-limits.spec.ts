import http from "node:http";
import { createRequire } from "node:module";
import { expect, test, type APIRequestContext } from "@playwright/test";

const JSZip: typeof import("jszip") = createRequire(import.meta.url)("jszip");
const MiB = 1024 * 1024;

test.beforeEach(async ({ request }) => {
  const signedIn = await request.post("/auth/dev", { data: { name: `Import limits ${Date.now()}` } });
  expect(signedIn.ok()).toBeTruthy();
  expect((await request.get("/api/bootstrap")).ok()).toBeTruthy();
});

function send(request: APIRequestContext, buffer: Buffer, name = "Export.zip") {
  const file = { name, buffer, mimeType: "application/octet-stream" };
  return request.post("/api/import", { multipart: { file, isPrivate: "true" } });
}

// Change only the directory sizes. No large fixture or actual large extraction.
async function archive(files: Record<string, string | Buffer>, sizes: number[] = []) {
  const zip = new JSZip();
  for (const [name, data] of Object.entries(files)) zip.file(name, data);
  const bytes = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  let at = bytes.readUInt32LE(bytes.length - 6);
  for (const size of sizes) {
    expect(bytes.readUInt32LE(at)).toBe(0x02014b50);
    bytes.writeUInt32LE(size, at + 24);
    at += 46 + bytes.readUInt16LE(at + 28) + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
  }
  return bytes;
}

test("oversized imports fail as a whole, including limits shared across nested parts", async ({ request }) => {
  const before = await (await request.get("/api/tree")).json();
  const part = await archive({ "photo.bin": "image" }, [1024 * MiB]);
  const tooMany = await archive({ "note.md": "ok" });
  tooMany.writeUInt16LE(20_001, tooMany.length - 12);
  const texts = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`text${i}.md`, "a"]));
  const cases: [Buffer, RegExp][] = [
    [tooMany, /20,000 entries/],
    [await archive({ "Part-1.md": "note" }, [8 * MiB + 1]), /8 MiB/],
    [await archive(texts, Array(9).fill(8 * MiB)), /64 MiB/],
    [await archive({ "Export-Part-1.zip": part, "Export-Part-2.zip": part }), /2 GiB/],
    [await archive({ "Tiny.md": "a".repeat(1024), "Other.md": "ok" }, [1]), /declared size/],
    [await archive({ "photo.bin": "a".repeat(1024), "Other.md": "ok" }, [1]), /declared size/],
  ];
  for (const [zip, message] of cases) {
    const res = await send(request, zip);
    expect(res.status(), await res.text()).toBe(413);
    expect((await res.json()).error).toMatch(message);
  }
  expect(await (await request.get("/api/tree")).json()).toEqual(before);
  const valid = await archive({ "Export-Part-1.zip": await archive({ "Fresh.md": "# Fresh\n" }) });
  const retried = await send(request, valid);
  expect(retried.status(), await retried.text()).toBe(200);
  expect(await retried.json()).toMatchObject({ pages: 1, warnings: [] });
});

test("concurrent imports reject a third upload early and release slots on abort or completion", async ({ request, baseURL }) => {
  const cookie = (await request.storageState()).cookies.map(c => `${c.name}=${c.value}`).join("; ");
  // Leave three bodies open. Only a rejection *before* upload can respond.
  const startBatch = () => [1, 2, 3].map(i => {
    const req = http.request(new URL("/api/import", baseURL), {
      method: "POST", headers: { cookie, "content-type": "multipart/form-data; boundary=files" },
    });
    const response = new Promise<http.IncomingMessage>((resolve, reject) => {
      req.on("response", resolve).on("error", reject);
    });
    req.write(`--files\r\nContent-Disposition: form-data; name="file"; filename="Note${i}.md"\r\n\r\n# Note ${i}`);
    return { req, response };
  });
  const aborted = startBatch();
  try {
    expect((await Promise.race(aborted.map(u => u.response))).statusCode).toBe(429);
  } finally {
    for (const { req } of aborted) req.destroy();
  }
  // Wait for Multer's asynchronous abort cleanup. The next batch must get
  // both slots again, even though neither of the first two uploads finished.
  await expect.poll(async () => (await request.post("/api/import", { multipart: { isPrivate: "true" } })).status()).toBe(400);
  const uploads = startBatch();
  try {
    const first = await Promise.race(uploads.map(u => u.response));
    expect(first.statusCode).toBe(429);
    expect(first.headers["retry-after"]).toBe("30");
    let body = "";
    for await (const chunk of first) body += chunk;
    expect(JSON.parse(body).error).toMatch(/try again/i);
    for (const { req } of uploads) req.end("\r\n--files--\r\n");
    const responses = await Promise.all(uploads.map(u => u.response));
    for (const res of responses) res.resume();
    expect(responses.map(r => r.statusCode).sort()).toEqual([200, 200, 429]);
    const retry = await send(request, Buffer.from("# Retry"), "Retry.md");
    expect(retry.status()).toBe(200);
  } finally {
    for (const { req } of uploads) req.destroy();
  }
});
