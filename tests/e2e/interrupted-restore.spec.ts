import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { BASE, DB, E2E, PORT, signIn, startFresh } from "./fresh";
import { e2eDbUrl, query } from "./pg";

const JSZip: typeof import("jszip") = createRequire(import.meta.url)("jszip");

test("on-device startup removes only verified, uncommitted workspace import files", async () => {
  const srv = await startFresh();
  const { user } = await signIn({ name: "Restorer" }).finally(srv.stop);
  const data = path.resolve(`e2e-runs/${E2E}/fresh`);
  const uploads = path.join(data, "uploads");
  const staging = path.join(uploads, ".workspace-imports");
  const fixture = path.join(data, "example.literacy");
  const name = "abcdefghijklmnop.xyz";
  const bytes = Buffer.from("synthetic file");
  const zip = new JSZip();
  zip.file("workspace.json", JSON.stringify({
    format: "literacy", version: 1, name: "Example", icon: null, exportedBy: user.id, origin: BASE, pages: [],
    attachments: [{ name, pages: [], size: bytes.length, createdAt: Date.now(), createdBy: user.id }],
  }));
  zip.file("attachments/" + name, bytes, { createFolders: false });
  await fs.writeFile(fixture, await zip.generateAsync({ type: "nodebuffer" }));

  // Stop the process between linking the bytes and registering their owner.
  // The second run simulates a stop after COMMIT, before removing the link.
  function run(mode: string, code: number) {
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import fs from "node:fs/promises";
      import { listening } from "./server/index.ts";
      import { restoreWorkspace } from "./server/features/restoreWorkspace.ts";
      import { Zip } from "./server/features/import.ts";
      const server = await listening;
      const { MODE, USER_ID, FIXTURE } = process.env;
      if (MODE !== "restart") {
        const { link, unlink } = fs;
        if (MODE === "before") fs.link = async (...args) => { await link(...args); process.exit(41); };
        if (MODE === "after") fs.unlink = async file => {
          if (file.includes(".workspace-imports")) process.exit(42);
          await unlink(file);
        };
        if (MODE === "copy") fs.link = async () => { throw Object.assign(new Error(), { code: "EPERM" }); };
        const zip = await Zip.open(FIXTURE, { entries: 0, directoryBytes: 0, expandedBytes: 0 });
        await restoreWorkspace(zip, USER_ID, "default");
        await zip.close();
      }
      await server.destroy();
      process.exit(0);
    `], {
      env: { ...process.env, DATA_DIR: data, DATABASE_URL: e2eDbUrl(PORT), PORT: String(PORT), PUBLIC_URL: BASE,
        LITERACY_DESKTOP_KEY: "test", MODE: mode, USER_ID: user.id, FIXTURE: fixture },
      encoding: "utf8", timeout: 10_000,
    });
    expect(child.status, child.stderr).toBe(code);
  }
  run("before", 41);
  const [interrupted] = await fs.readdir(staging);
  expect(await fs.readFile(path.join(uploads, interrupted))).toEqual(bytes);
  // An unregistered upload with the same name but different bytes must stay.
  await fs.writeFile(path.join(staging, name), "staged");
  await fs.writeFile(path.join(uploads, name), "unrelated");
  run("after", 42);
  expect(await fs.readdir(uploads)).not.toContain(interrupted);
  const [{ name: registered }] = await query<{ name: string }>(DB, "SELECT name FROM uploads");
  expect(await fs.readdir(staging)).toContain(registered);
  run("restart", 0);
  expect(await fs.readdir(staging)).toEqual([name]);
  expect(await fs.readFile(path.join(uploads, registered))).toEqual(bytes);
  expect(await fs.readFile(path.join(uploads, name), "utf8")).toBe("unrelated");
  run("copy", 0);
  expect(await query(DB, "SELECT name FROM uploads")).toHaveLength(2);
  expect(await fs.readdir(staging)).toEqual([name]);
});
