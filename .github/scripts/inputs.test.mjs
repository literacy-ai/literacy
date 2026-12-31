import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { test } from "node:test";
import { affected } from "./inputs.mjs";

function check(expected, paths) {
  for (const path of paths) assert.deepEqual(affected(path), expected, path);
}

test("the server image and offline app both contain the web build, backend and agent guide", () => {
  check(["server", "desktop"], [
    "web/src/App.tsx", "web/thirdPartyLicenses.ts", "web/index.html", "web/public/Noto-LICENSE.txt",
    "web/public/README.md", "web/src/old name\nremoved.css", "server/features/import.ts",
    "server/migrations/0001_init.sql", "shared/build-info.txt", "shared/schema.ts",
    "package.json", "package-lock.json", ".npmrc", "vite.config.ts", "docs/agents.md",
  ]);
  check(["server", "desktop", "mobile"], ["tsconfig.json"]);
});

test("packaging inputs and checked-in copies of brand assets affect the right channels", () => {
  check(["server"], [
    "Dockerfile", ".dockerignore", "docker-compose.yml", ".github/scripts/retain-assets.mjs",
    ".github/scripts/retain-assets.Dockerfile", ".github/workflows/docker.yml", ".github/scripts/release.mjs",
  ]);
  check(["desktop"], [
    "desktop/app/logo.svg", "desktop/package-lock.json", "desktop/scripts/licenses/POSTGRESQL.txt",
    "desktop/app/localWorker.mjs", "brand/logo-1024.png", "brand/logo-512.png", "LICENSE",
    ".github/workflows/desktop-build.yml", ".github/scripts/sign-desktop.sh",
  ]);
  check(["mobile"], [
    "brand/logo.svg", "mobile/ios/App/App/AppDelegate.swift", "mobile/android/app/build.gradle",
    "mobile/src/main.js", "mobile/capacitor.config.json", "mobile/package-lock.json", ".github/workflows/mobile.yml",
  ]);
  check(["website"], [
    "website/assets/logo.svg", "website/main.js", "website/assets/shots/hero-light.webp", "brand/social-preview.png",
    "website/scripts/review.mts", ".github/workflows/website-check.yml",
  ]);
});

test("skip guidance, tests and planning changes, but cover unknown inputs conservatively", () => {
  check([], [
    "README.md", "docs/backups.md", "docs/media/mobile.webp", "desktop/README.md", "mobile/README.md",
    "website/README.md", "website/scripts/capture.mts", "playwright.config.ts", "tests/backups/compose.yml",
    "desktop/test/local.smoke.mjs", "mobile/test/policy.test.mjs", ".github/scripts/release.test.mjs",
    ".github/workflows/ci.yml", ".github/workflows/automatic.yml", ".github/scripts/inputs.mjs",
  ]);
  check(["server", "desktop", "mobile", "website"], [".gitattributes", "new-build.config.js", "tests-new/core.ts"]);
});

test("COPY sources in the Dockerfile stay covered when new files start shipping", () => {
  const root = new URL("../../", import.meta.url);
  const dockerfile = readFileSync(new URL("Dockerfile", root), "utf8");
  for (const line of dockerfile.split("\n")) {
    if (!line.startsWith("COPY ") || line.includes("--from=")) continue;
    for (const source of line.split(/\s+/).slice(1, -1)) {
      if (source.startsWith("--")) continue;
      const path = statSync(new URL(source, root)).isDirectory() ? source + "/file" : source;
      assert(affected(path).includes("server"), "Review the release inputs for " + line);
    }
  }
});
