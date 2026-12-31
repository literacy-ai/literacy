// Imports that are big, slow or odd: they finish, they do not hold up other work while they
// write, and they leave no stray files behind.
//
// Each describe block starts its own server (startFresh in fresh.ts: E2E_PORT+10, empty data)
// and stops it afterwards. Calls go over plain HTTP. No browser.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { test, expect } from "@playwright/test";
import { query } from "./pg";
import { DB, E2E, BASE, T, attachServerOutputOnFailure, dupes, ok, range, signIn, sleep, startFresh, type Node, type Res, type Srv, type Who } from "./fresh";

attachServerOutputOnFailure();

/** The fresh server's uploads folder (DATA_DIR/uploads). */
const UPLOADS = path.resolve(`e2e-runs/${E2E}/fresh/uploads`);

type ZipFile = { name: string; data: string | Buffer; corrupt?: boolean; truncated?: boolean };

/**
 * A zip of the given files, stored without compression. A file marked `truncated` is
 * compressed and then cut in half, so reading it fails part way through.
 */
function makeZip(files: ZipFile[]): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const n = Buffer.from(f.name, "utf8");
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data, "utf8");
    const raw = f.truncated ? zlib.deflateRawSync(data).subarray(0, Math.floor(data.length / 4)) : data;
    const method = f.truncated ? 8 : 0;
    const crc = f.corrupt ? 0 : zlib.crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4); // version needed
    head.writeUInt16LE(0x0800, 6); // UTF-8 names
    head.writeUInt16LE(method, 8);
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(raw.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(n.length, 26);
    local.push(head, n, raw);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0x0800, 8);
    dir.writeUInt16LE(method, 10);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(raw.length, 20);
    dir.writeUInt32LE(data.length, 24);
    dir.writeUInt16LE(n.length, 28);
    dir.writeUInt32LE(offset, 42);
    central.push(dir, n);
    offset += head.length + n.length + raw.length;
  }
  const size = central.reduce((a, b) => a + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(size, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

const hex = (k: string) => crypto.createHash("md5").update(k).digest("hex");

/** A Markdown export from Notion: a page titled `title` with sub-pages ([title, body] each). */
function notionExport(title: string, body: string, children: [string, string][] = []): ZipFile[] {
  const root = `${title} ${hex(title)}`;
  const files: ZipFile[] = [{ name: `${root}.md`, data: `# ${title}\n\n${body}\n` }];
  for (const [t, b] of children) files.push({ name: `${root}/${t} ${hex(t)}.md`, data: `# ${t}\n\n${b}\n` });
  return files;
}

/** `count` different words (each its own search term), space separated. */
function words(count: number, seed: string): string {
  const out: string[] = [];
  for (let i = 0; out.length < count; i++) {
    const h = hex(`${seed}:${i}`);
    for (let j = 0; j + 8 <= h.length && out.length < count; j += 8) out.push(`w${h.slice(j, j + 8)}`);
  }
  return out.join(" ");
}

async function importZip(who: Who, name: string, files: ZipFile[], isPrivate = false): Promise<Res> {
  const form = new FormData();
  if (isPrivate) form.append("isPrivate", "true");
  form.append("file", new Blob([new Uint8Array(makeZip(files))], { type: "application/zip" }), name);
  const r = await fetch(`${BASE}/api/import`, { method: "POST", headers: { cookie: who.cookie }, body: form });
  const text = await r.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: r.status, json, text };
}

test.describe("imports: slow, odd and broken", () => {
  let srv: Srv;
  let owner: Who;
  test.beforeAll(async () => {
    srv = await startFresh();
    owner = await signIn({ name: `Ira${T} Owner` });
    expect((await ok(owner, "GET", "/api/bootstrap")).role).toBe("owner");
  });
  test.afterAll(async () => {
    await srv?.stop();
  });

  test("a top-level page made while an import writes does not wait for the import", async () => {
    const SLEEP = 4;
    const title = `Slow import ${T}`;
    // The import's search entries are written near its end: make that statement take SLEEP
    // seconds, so the import is busy writing while the page is made.
    await query(DB, `CREATE FUNCTION e2e_slow_search() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(${SLEEP}); RETURN NULL; END $$`);
    await query(DB, `CREATE TRIGGER e2e_slow_search AFTER INSERT ON search FOR EACH ROW WHEN (NEW.title = '${title}') EXECUTE FUNCTION e2e_slow_search()`);
    try {
      const importing = importZip(owner, `Export-slow-${T}.zip`, notionExport(title, "The parent page.", range(20).map((i) => [`Slow child ${i} ${T}`, `Text ${i}.`])));
      // Wait until the import sleeps in its transaction.
      for (let i = 0; ; i++) {
        const [{ n }] = await query<{ n: number }>(DB, "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND wait_event = 'PgSleep'", [DB]);
        if (n > 0) break;
        expect(i, "the import reached its slow statement").toBeLessThan(300);
        await sleep(50);
      }
      const t0 = Date.now();
      const page = await ok(owner, "POST", "/api/pages", { title: `Made during the import ${T}` });
      const waited = Date.now() - t0;
      const imported = await importing;
      expect(imported.status, imported.text.slice(0, 300)).toBe(200);
      expect(waited, "ms the new page waited (the import sleeps for 4000)").toBeLessThan(1500);

      // Both are at the top level, each at its own position: the import after the page.
      const tree = (await ok(owner, "GET", "/api/tree")) as Node[];
      const tops = tree.filter((n) => n.parentId === null);
      const root = tops.find((n) => n.id === imported.json.rootId);
      const made = tops.find((n) => n.id === page.id);
      expect(root && made, "the import and the page at the top level").toBeTruthy();
      expect(root!.position).toBeGreaterThan(made!.position);
      expect(dupes(tops.map((n) => n.position)), "top-level positions used twice").toEqual([]);
      expect(tree.filter((n) => n.parentId === root!.id)).toHaveLength(20);
    } finally {
      await query(DB, "DROP TRIGGER IF EXISTS e2e_slow_search ON search");
      await query(DB, "DROP FUNCTION IF EXISTS e2e_slow_search()");
    }
  });

  test("an attachment that fails to copy leaves no file behind", async () => {
    const good = crypto.randomBytes(200_000);
    const bad = crypto.randomBytes(400_000);
    const r = await importZip(owner, `Files-${T}.zip`, [
      { name: "Good.md", data: "# Good\n\n![](good.png)\n" },
      { name: "Bad.md", data: "# Bad\n\n![](bad.png)\n" },
      { name: "good.png", data: good },
      { name: "bad.png", data: bad, truncated: true },
      { name: "damaged.pdf", data: bad, corrupt: true },
    ]);
    expect(r.status, r.text.slice(0, 300)).toBe(200);
    expect(r.json.attachments).toBe(1);
    expect((r.json.warnings as string[]).join("\n")).toContain("Bad.md");
    expect((r.json.warnings as string[]).join("\n")).toContain("damaged.pdf: ZIP size or checksum mismatch");
    // Every file in the uploads folder is recorded (none left over from the failed copy).
    const files = fs.readdirSync(UPLOADS).sort();
    const recorded = (await query<{ name: string }>(DB, "SELECT name FROM uploads ORDER BY name")).map((u) => u.name);
    expect(files).toEqual(recorded);
    expect(files).toHaveLength(1);
    expect(fs.readFileSync(path.join(UPLOADS, files[0])).equals(good), "the good attachment, copied whole").toBe(true);
  });

  test("a private imported file follows access to either page using it @smoke", async () => {
    const member = await signIn({ name: `Member ${T}` });
    const result = await importZip(owner, "Personal.zip", [
      { name: "First.md", data: "# First\n\n![](shared.png)\n" },
      { name: "Second.md", data: "# Second\n\n![](shared.png)\n" },
      { name: "shared.png", data: Buffer.from("picture") },
    ], true);
    expect(result.status).toBe(200);
    expect(result.json.attachments).toBe(1);
    const [file] = await query<{ name: string; import_pages: string[] }>(DB, "SELECT name, import_pages FROM uploads WHERE import_pages IS NOT NULL");
    expect(file.import_pages).toHaveLength(2);
    const read = () => fetch(`${BASE}/uploads/${file.name}`, { headers: { cookie: member.cookie } });
    expect((await read()).status).toBe(404);
    await ok(owner, "POST", `/api/pages/${file.import_pages[1]}/sharing/invite`, { people: [{ userId: member.user.id }], level: "view" });
    const response = await read();
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("picture");
  });

  async function fileUrl(pageId: string, name: string) {
    const { blocks } = await ok(owner, "GET", `/api/agent/pages/${pageId}/content?format=blocks`);
    const files = blocks.filter((b: any) => b.type === "file" && b.props.name === name);
    expect(files, name).toHaveLength(1);
    return files[0].props.url as string;
  }

  async function expectBytes(url: string, expected: Buffer) {
    expect(url).toMatch(/^\/uploads\//);
    const response = await fetch(`${BASE}${url}`, { headers: { cookie: owner.cookie } });
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(expected);
  }

  test("a notes ZIP keeps file-only folders, same-named files and empty directories", async () => {
    const east = Buffer.from([0, 1, 255]);
    const west = Buffer.from([2, 3, 254]);
    const photo = Buffer.from("linked from two notes");
    const before = fs.existsSync(UPLOADS) ? fs.readdirSync(UPLOADS).length : 0;
    const r = await importZip(owner, "Notes.zip", [
      { name: "Summary.md", data: "# Summary\n\n![](photo.png)" },
      { name: "Details.md", data: "# Details\n\n![](photo.png)" },
      { name: "photo.png", data: photo },
      { name: "Documents/East/report.pdf", data: east },
      { name: "Documents/West/report.pdf", data: west },
      { name: "Documents/Empty/", data: "" },
      { name: ".git/config", data: "hidden" },
      { name: ".env", data: "hidden" },
    ], true);
    expect(r.status, r.text.slice(0, 300)).toBe(200);
    expect(r.json.attachments).toBe(3);
    expect(fs.readdirSync(UPLOADS)).toHaveLength(before + 3);
    const tree = (await ok(owner, "GET", "/api/tree")) as Node[];
    function child(parentId: string, title: string) {
      const matches = tree.filter(n => n.parentId === parentId && n.title === title);
      expect(matches, title).toHaveLength(1);
      return matches[0].id;
    }
    const documents = child(r.json.rootId, "Documents");
    child(documents, "Empty");
    await expectBytes(await fileUrl(child(documents, "East"), "report.pdf"), east);
    await expectBytes(await fileUrl(child(documents, "West"), "report.pdf"), west);
    const image = async (title: string) => {
      const id = child(r.json.rootId, title);
      const { blocks } = await ok(owner, "GET", `/api/agent/pages/${id}/content?format=blocks`);
      return blocks.find((b: any) => b.type === "image").props.url;
    };
    const url = await image("Summary");
    expect(await image("Details")).toBe(url);
    await expectBytes(url, photo);
  });

  test("a ZIP of attachments alone keeps both the root file and the nested file", async () => {
    const rootFile = Buffer.from("root");
    const nestedFile = Buffer.from("nested");
    const r = await importZip(owner, "Records.zip", [
      { name: "report.pdf", data: rootFile },
      { name: "Archive/report.pdf", data: nestedFile },
    ]);
    expect(r.status, r.text.slice(0, 300)).toBe(200);
    expect(r.json.attachments).toBe(2);
    const tree = (await ok(owner, "GET", "/api/tree")) as Node[];
    const folder = tree.find(n => n.parentId === r.json.rootId && n.title === "Archive");
    expect(folder).toBeDefined();
    await expectBytes(await fileUrl(r.json.rootId, "report.pdf"), rootFile);
    await expectBytes(await fileUrl(folder!.id, "report.pdf"), nestedFile);
  });
});

test.describe("imports on a server with a short statement time limit", () => {
  const LIMIT_MS = 300;
  let srv: Srv;
  let owner: Who;
  test.beforeAll(async () => {
    srv = await startFresh({ DATABASE_STATEMENT_TIMEOUT_MS: String(LIMIT_MS) });
    owner = await signIn({ name: `Ivo${T} Owner` });
    expect((await ok(owner, "GET", "/api/bootstrap")).role).toBe("owner");
  });
  test.afterAll(async () => {
    await srv?.stop();
  });

  test("an import whose statements take longer than the limit still lands whole", async () => {
    test.setTimeout(120_000);
    const N = 40;
    const tag = `Wordy ${T}`;
    const children = range(N).map((i): [string, string] => [`Wordy child ${i} ${T}`, words(16_000, `${tag}:${i}`)]);
    const r = await importZip(owner, `Export-wordy-${T}.zip`, notionExport(tag, "Many words below.", children));
    expect(r.status, r.text.slice(0, 300)).toBe(200);
    expect(r.json.pages).toBe(N + 1);
    const [{ n }] = await query<{ n: number }>(DB, "SELECT count(*)::int AS n FROM search s JOIN pages p ON p.id = s.page_id WHERE p.title LIKE $1", [`%${T}`]);
    expect(n, "search entries of the imported pages").toBe(N + 1);
  });
});
