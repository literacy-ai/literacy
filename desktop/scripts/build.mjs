import { execFileSync } from "node:child_process";
import { copyFileSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { downloadArtifact } from "@electron/get";
import { build, Platform, Arch } from "electron-builder";
import checksums from "electron/checksums.json" with { type: "json" };
import electron from "electron/package.json" with { type: "json" };
import { latest } from "../app/releaseAssets.mjs";
import { readBuildInfo } from "../../shared/buildInfo.mjs";
import { stageServer } from "./stageServer.mjs";
import { stagePostgres } from "./stagePostgres.mjs";

// PostgreSQL, backup tools and the server's native dependencies are staged
// and exercised on this host. Never ship them inside another target's client.
const platform = Platform.fromString(process.argv[2] || process.platform);
const arch = process.argv[3] || process.arch;
if (platform !== Platform.current() || arch !== process.arch) {
  throw new Error("Build Literacy on the target operating system and processor.");
}
if (!["x64", "arm64"].includes(arch)) throw new Error("Choose x64 or arm64.");
const mac = platform === Platform.MAC;
const win = platform === Platform.WINDOWS;

// Only release builds check GitHub Releases for updates. Source builds stay independent.
const release = process.env.LITERACY_RELEASE === "1";
const name = process.env.CSC_NAME?.trim();
const identity = mac ? name?.toUpperCase() : name;
const unsigned = process.env.LITERACY_UNSIGNED === "1";
if (unsigned && (name || process.env.CSC_LINK || process.env.WIN_CSC_LINK)) {
  throw new Error("Remove the signing certificate settings from an unsigned build.");
}
const publisherSigning = release && !unsigned && (mac || win);
if (publisherSigning && (!identity || identity === "-")) {
  throw new Error("Set CSC_NAME to the approved desktop signing identity.");
}
if (publisherSigning && mac && !/^[0-9A-F]{40}$/.test(identity)) {
  throw new Error("Set CSC_NAME to the Mac signing certificate fingerprint.");
}
// Only a deliberate public Mac build can submit software to Apple. Avoid
// electron-builder silently skipping notarization or using a personal Apple ID.
const notarize = publisherSigning && mac;
if (notarize && (process.env.LITERACY_NOTARIZE !== "1" || process.env.APPLE_ID || process.env.APPLE_APP_SPECIFIC_PASSWORD ||
  !process.env.APPLE_API_KEY || !process.env.APPLE_API_KEY_ID || !process.env.APPLE_API_ISSUER)) {
  throw new Error("Public Mac builds require LITERACY_NOTARIZE=1 and only the approved App Store Connect API key, key ID and issuer.");
}
if (!publisherSigning) process.env.CSC_IDENTITY_AUTO_DISCOVERY = "false";
const targets = mac ? [release ? "zip" : "dir"] : [win ? "nsis" : "AppImage"];
const electronDist = await downloadArtifact({ artifactName: "electron", version: electron.version, platform: platform.nodeName, arch, checksums });

await build({
  targets: platform.createTarget(targets, Arch[arch]),
  publish: "never",
  config: {
    appId: "so.literacy.desktop",
    electronDist, electronVersion: electron.version,
    asar: true, npmRebuild: false,
    files: ["app/*.{mjs,cjs,js,html,css,svg}", "!app/.*", "!app/localWorker.mjs", "!app/localPostgres.mjs"],
    extraResources: [{ from: "../LICENSE", to: "LICENSE" }],
    extraMetadata: {
      literacyCommit: readBuildInfo().commit, literacyLocal: true, ...(release && { literacyUpdates: true }),
      // macOS only replaces an app with one from the same publisher.
      ...(release && mac && unsigned && { literacyManualUpdates: true }),
    },
    publish: release ? { provider: "generic", url: latest } : null,
    forceCodeSigning: publisherSigning,
    artifactName: "${productName}-${version}-${os}-${arch}.${ext}",
    icon: "../brand/logo-1024.png",
    mac: {
      category: "public.app-category.productivity", type: "distribution",
      identity: notarize ? identity : null, notarize, hardenedRuntime: true,
      // Sign these helpers separately so they don't inherit Electron's JIT entitlements.
      signIgnore: "/Contents/Resources/local/",
    },
    win: { signExecutable: publisherSigning, ...(publisherSigning && win && {
      signtoolOptions: {
        // A subject lookup would bypass the supplied PFX and search the local certificate store.
        ...(!(process.env.WIN_CSC_LINK || process.env.CSC_LINK) && { certificateSubjectName: identity }),
        publisherName: identity, signingHashAlgorithms: ["sha256"],
      },
    }) },
    nsis: { oneClick: true, perMachine: false },
    linux: { executableName: "literacy", syncDesktopName: true, category: "Office", icon: "../brand/logo-512.png",
      extraResources: [{ from: "../brand/logo-512.png", to: "icon.png" }] },
    toolsets: { appimage: "1.0.3" },
    afterPack: async ({ appOutDir }) => {
      const resources = mac ? "Literacy.app/Contents/Resources" : "resources";
      rmSync(join(appOutDir, resources, "default_app.asar"), { force: true });
      const dest = join(appOutDir, resources, "local");
      await stageServer(dest);
      await stagePostgres(join(dest, "postgres"));
      for (const file of ["localWorker.mjs", "localPostgres.mjs", "backupSettings.mjs"]) {
        copyFileSync(join(import.meta.dirname, "../app", file), join(dest, file));
      }
      if (notarize) {
        const binaries = [];
        for (const dir of ["postgres/bin", "postgres/lib", "postgres/lib/postgresql", "pgtools/bin", "pgtools/lib"]) {
          for (const entry of readdirSync(join(dest, dir), { withFileTypes: true })) {
            if (entry.isFile() && (dir.endsWith("/bin") || entry.name.endsWith(".dylib"))) {
              binaries.push(join(dest, dir, entry.name));
            }
          }
        }
        execFileSync("/usr/bin/codesign", ["--force", "--options", "runtime", "--timestamp", "--sign", identity, ...binaries]);
        execFileSync("/usr/bin/codesign", ["--verify", "--strict", ...binaries]);
      } else if (mac) {
        const bundle = join(appOutDir, "Literacy.app");
        execFileSync("/usr/bin/codesign", ["--force", "--deep", "--timestamp=none", "--sign", "-", bundle]);
        execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle]);
      }
    },
  },
});

if (mac) {
  const { makeDiskImage } = await import("./dmg-mac.mjs");
  await makeDiskImage(arch, notarize ? identity : undefined);
}
