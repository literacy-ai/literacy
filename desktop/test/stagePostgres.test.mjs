import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { backupPackage, postgresPackage } from "../scripts/stagePostgres.mjs";
import { stageWindowsRuntime } from "../scripts/windowsRuntime.mjs";

test("PostgreSQL is native except for the x64 child on Windows 11 Arm", () => {
  for (const arch of ["x64", "arm64"]) {
    assert.equal(postgresPackage("darwin", arch), "darwin-" + arch);
    assert.equal(postgresPackage("linux", arch), "linux-" + arch);
    assert.equal(postgresPackage("win32", arch), "windows-x64");
    assert.equal(backupPackage("darwin", arch), "darwin-" + arch);
    assert.equal(backupPackage("linux", arch), "linux-" + arch + "-gnu");
    assert.equal(backupPackage("win32", arch), "win32-x64");
  }
  assert.throws(() => postgresPackage("win32", "ia32"), /No bundled PostgreSQL/);
  assert.throws(() => postgresPackage("freebsd", "x64"), /No bundled PostgreSQL/);
  assert.throws(() => backupPackage("win32", "ia32"), /No bundled PostgreSQL/);
  assert.throws(() => backupPackage("linux", "riscv64"), /No bundled PostgreSQL/);
});

test("Windows staging rejects incomplete or incompatible CRT files", t => {
  const root = mkdtempSync(join(tmpdir(), "Literacy CRT "));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const bin = join(root, "bin");
  mkdirSync(bin);
  assert.throws(() => stageWindowsRuntime(bin, root), /VCToolsRedistDir/);
  const source = join(root, "x64", "Microsoft.VC143.CRT");
  mkdirSync(source, { recursive: true });
  const dll = Buffer.alloc(128);
  dll.writeUInt32LE(64, 60);
  dll.writeUInt32LE(0x4550, 64);
  dll.writeUInt16LE(0xaa64, 68);
  writeFileSync(join(source, "VCRUNTIME140.dll"), dll);
  assert.throws(() => stageWindowsRuntime(bin, root), /msvcp140.dll/);
  writeFileSync(join(source, "MSVCP140.dll"), dll);
  assert.throws(() => stageWindowsRuntime(bin, root), /vcruntime140_1.dll/);
  writeFileSync(join(source, "VCRUNTIME140_1.dll"), dll);
  assert.throws(() => stageWindowsRuntime(bin, root), /Expected an x64/);
  if (process.platform === "win32") {
    dll.writeUInt16LE(0x8664, 68);
    for (const name of ["VCRUNTIME140.dll", "MSVCP140.dll", "VCRUNTIME140_1.dll"]) writeFileSync(join(source, name), dll);
    // The exception message echoes the entire script even if its module failed to load.
    assert.throws(() => stageWindowsRuntime(bin, root), error =>
      /Invalid Microsoft signature on (MSVCP140|VCRUNTIME140)\.dll/i.test(error.stderr?.toString()));
  }
  assert.deepEqual(readdirSync(bin), []);
});
