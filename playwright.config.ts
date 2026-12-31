import { defineConfig, devices } from "@playwright/test";
import { availableParallelism } from "node:os";

// Child test servers must never inherit live storage credentials or write to
// the developer's backup repository, even when the shell exports these values.
for (const name of Object.keys(process.env)) {
  if (/^(LITERACY_(BACKUP_|UPLOAD_S3_)|ALLOWED_EMAILS|ALLOW_EXTERNAL_INVITES|ALLOW_OPEN_SIGNUP|AUTO_JOIN_WORKSPACE|WORKSPACES|OIDC_|DEV_LOGIN|DEMO_MODE)/.test(name)) delete process.env[name];
}

// Tests run against a production build with throwaway data. Each worker has its own servers,
// Postgres databases (literacy_e2e_<port>, on the server of E2E_DATABASE_URL; see tests/e2e/pg.ts)
// and block of ports, so test files run at the same time without sharing anything. Tests in one file
// run in order. E2E_PORT moves every block, for several runs at once. E2E_WORKERS sets the workers.
const workers = Number(process.env.E2E_WORKERS ?? Math.max(1, Math.min(8, Math.floor(availableParallelism() / 2))));
const first = Number(process.env.E2E_FIRST_PORT ??= process.env.E2E_PORT ?? "3100");
const block = (worker: number) => first + worker * 20;
const worker = Number(process.env.TEST_PARALLEL_INDEX ?? 0);
if (worker >= workers) throw new Error("Set E2E_WORKERS instead of --workers: each worker needs its own servers.");
// Playwright loads this file again in every worker. Specs read their port from here.
const port = block(worker);
process.env.E2E_PORT = String(port);
const ready = first + 19;
const dir = `e2e-runs/${first}`;
// E2E_BROWSER=chromium (default) | webkit | firefox
const browser = process.env.E2E_BROWSER ?? "chromium";
const device = { chromium: "Desktop Chrome", webkit: "Desktop Safari", firefox: "Desktop Firefox" }[browser];
if (!device) throw new Error(`Unknown E2E_BROWSER: ${browser}`);

// GitHub's machines are slower and shared. One slow moment there must not stop a release:
// wait longer and try once more. A test that needed the second try is listed as flaky.
const ci = !!process.env.CI;

export default defineConfig({
  testDir: "tests/e2e",
  timeout: ci ? 90_000 : 45_000,
  expect: { timeout: ci ? 15_000 : 7_000 },
  fullyParallel: false,
  workers,
  retries: ci ? 1 : 0,
  reporter: [["list"], ["html", { open: "never", outputFolder: `${dir}/report` }]],
  outputDir: `${dir}/results`,
  use: {
    ...devices[device],
    baseURL: `http://localhost:${port}`,
    viewport: { width: 1440, height: 900 },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: `npx tsx tests/e2e/servers.mts ${ready} ${Array.from({ length: workers }, (_, i) => block(i)).join(" ")}`,
    url: `http://127.0.0.1:${ready}`,
    reuseExistingServer: false,
    timeout: 180_000,
    gracefulShutdown: { signal: "SIGTERM", timeout: 8_000 },
  },
});
