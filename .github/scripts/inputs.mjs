// Match repository-relative Git paths, including deleted paths. The planner passes
// both sides of a rename. Keep exceptions narrow: even Markdown can ship in a build.
const app = new Set([
  "package.json", "package-lock.json", ".npmrc", "vite.config.ts", "docs/agents.md",
]);
const server = new Set([
  "Dockerfile", ".dockerignore", "docker-compose.yml",
  ".github/scripts/retain-assets.Dockerfile", ".github/scripts/retain-assets.mjs",
  ".github/scripts/release.mjs", ".github/workflows/docker.yml", ".github/workflows/release.yml",
]);
const desktop = new Set([
  "LICENSE", "brand/logo-512.png", "brand/logo-1024.png", ".github/scripts/sign-desktop.sh",
  ".github/workflows/desktop-build.yml", ".github/workflows/desktop.yml",
]);
const mobile = new Set(["brand/logo.svg", ".github/scripts/mobile.mjs", ".github/workflows/mobile.yml"]);
const website = new Set([
  "brand/social-preview.png", ".github/workflows/website-check.yml", ".github/workflows/website.yml",
]);
const excluded = new Set([
  ".env.example", "playwright.config.ts", "brand/logo-inverted.svg", "brand/logo-letter.svg",
  ".github/RELEASING.md",
  ".github/scripts/automatic.mjs", ".github/scripts/inputs.mjs", ".github/scripts/test-windows.ps1",
  ".github/workflows/automatic.yml", ".github/workflows/ci.yml",
  "desktop/scripts/buildPrevious.mjs", "website/scripts/capture.mts", "website/assets/shots/manifest.json",
]);

export function affected(path) {
  // The container and offline desktop package both ship the web app and backend.
  // Docker excludes the fixture generators but the desktop compiler includes them.
  if (path.startsWith("server/features/__fixtures__/")) return ["desktop"];
  if (app.has(path) || /^(web|server|shared)\//.test(path)) return ["server", "desktop"];
  // esbuild also picks up the root tsconfig when bundling the Capacitor launcher.
  if (path === "tsconfig.json") return ["server", "desktop", "mobile"];

  if (excluded.has(path) || /^(docs|tests|\.github\/ISSUE_TEMPLATE|desktop\/test|mobile\/test)\//.test(path)) return [];
  if (path.startsWith(".github/scripts/") && path.endsWith(".test.mjs")) return [];
  if (/^[^/]+\.md$/.test(path) || /(^|\/)(README\.md|\.gitignore)$/.test(path)) return [];

  if (server.has(path)) return ["server"];
  if (desktop.has(path) || path.startsWith("desktop/")) return ["desktop"];
  if (mobile.has(path) || path.startsWith("mobile/")) return ["mobile"];
  if (website.has(path) || path.startsWith("website/")) return ["website"];
  // A new root or a checkout-wide change (.gitattributes) can affect any build.
  return ["server", "desktop", "mobile", "website"];
}
