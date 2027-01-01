import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readlink, rename, rm, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";

if (process.platform !== "darwin") throw new Error("Build this disk image on macOS.");

export async function makeDiskImage(arch, publisher) {
  const dist = resolve(import.meta.dirname, "../dist");
  const bundle = "Literacy.app";
  const source = join(dist, arch === "arm64" ? "mac-arm64" : "mac", bundle);
  const output = join(dist, `Literacy-${arch}.dmg`);
  const temp = await mkdtemp(join(dist, ".dmg-"));
  const contents = join(temp, "Literacy");
  const image = join(temp, "Literacy.dmg");
  const mount = join(temp, "check");
  // Compressing the app takes over two minutes on slower Intel Macs.
  const hdiutil = (...args) => execFileSync("/usr/bin/hdiutil", args, { timeout: 600000 });

  let mounted = false;
  try {
    await mkdir(contents);
    // Leave Finder metadata, extended attributes and local ACLs out of the copy.
    execFileSync("/usr/bin/ditto", ["--norsrc", source, join(contents, bundle)]);
    execFileSync("/bin/chmod", ["-R", "a+rX,go-w", join(contents, bundle)]);
    await symlink("/Applications", join(contents, "Applications"));

    // Hosted Intel Macs sometimes stall here for over ten minutes. One more try usually finishes in two.
    for (let attempt = 1; ; attempt++) {
      try {
        hdiutil("create", "-volname", "Literacy", "-srcfolder", contents,
          "-fs", "HFS+",
          "-anyowners", "-nospotlight", "-format", "UDZO", image);
        break;
      } catch (e) {
        if (attempt > 1 || e?.code !== "ETIMEDOUT") throw e;
        console.warn("hdiutil create timed out. Trying once more.");
        await rm(image, { force: true });
      }
    }
    if (publisher) {
      // The app in the update ZIP has already been notarized by electron-builder.
      // The disk image is a separate download and needs its own ticket.
      const { notarize } = await import("@electron/notarize");
      execFileSync("/usr/bin/codesign", ["--timestamp", "--sign", publisher, image]);
      await notarize({
        appPath: image, appleApiKey: process.env.APPLE_API_KEY,
        appleApiKeyId: process.env.APPLE_API_KEY_ID, appleApiIssuer: process.env.APPLE_API_ISSUER,
      });
      execFileSync("/usr/bin/codesign", ["--verify", "--strict", image]);
      execFileSync("/usr/bin/xcrun", ["stapler", "validate", image]);
    }
    hdiutil("verify", image);
    await mkdir(mount);
    hdiutil("attach", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", mount, image);
    mounted = true;
    if (await readlink(join(mount, "Applications")) !== "/Applications") {
      throw new Error("Unexpected Applications link in disk image.");
    }
    execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", join(mount, bundle)]);
    if (publisher) execFileSync("/usr/bin/xcrun", ["stapler", "validate", join(mount, bundle)]);
    // Never let an identity from the local keychain into an unsigned build.
    else if (!/^Signature=adhoc$/m.test(spawnSync("/usr/bin/codesign", ["-dv", join(mount, bundle)], { encoding: "utf8" }).stderr)) {
      throw new Error("Expected an ad hoc signature.");
    }
    hdiutil("detach", mount);
    mounted = false;
    await rename(image, output);
    console.log(output);
  } finally {
    if (mounted) hdiutil("detach", mount);
    await rm(temp, { recursive: true, force: true });
  }
}
