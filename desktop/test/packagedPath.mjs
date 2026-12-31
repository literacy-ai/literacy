import { join, resolve } from "node:path";
import { test } from "node:test";
import { _electron } from "@playwright/test";

// Local runs default to the full set of checks in the selected files.
const scope = process.env.DESKTOP_TEST_SCOPE ?? "all";
if (!["all", "os", "launch"].includes(scope)) throw new Error("Unknown desktop test scope: " + scope);
export const launchOnly = scope === "launch";
export const perOS = launchOnly ? test.skip : test;
export const oncePerRelease = scope === "all" ? test : test.skip;

export function packagedPath(dist = join(import.meta.dirname, "../dist")) {
  const suffix = process.arch === "x64" ? "" : "-" + process.arch;
  return resolve(dist, {
    darwin: `mac${suffix}/Literacy.app/Contents/MacOS/Literacy`,
    win32: `win${suffix}-unpacked/Literacy.exe`,
    linux: `linux${suffix}-unpacked/literacy`,
  }[process.platform]);
}

export const updateBuild = process.env.LITERACY_TEST_UPDATES === "1";

// Keep packaged tests off the real release feed. Only loopback fixtures are used.
export async function launchPackaged(profile, dist) {
  // A direct run of test/*.smoke.mjs must not take over the user's desktop.
  if (process.env.npm_lifecycle_event !== "test:packaged:interactive") {
    throw new Error("These checks open and focus real windows. Use npm run test:packaged:interactive on a dedicated desktop.");
  }
  const env = { ...process.env };
  if (updateBuild && process.platform === "linux") env.APPIMAGE = join(profile, "Literacy.AppImage");
  const app = await _electron.launch({
    executablePath: packagedPath(dist), chromiumSandbox: true, env,
    args: ["--user-data-dir=" + profile, "--proxy-server=http://127.0.0.1:1", "--proxy-bypass-list=localhost;127.0.0.1"],
  });
  // Node's test runner doesn't set Playwright's usual action deadline. A
  // missing selector should fail the check rather than hang the whole job.
  app.context().setDefaultTimeout(30_000);
  await app.evaluate(async ({ app, session }) => {
    await app.whenReady();
    function isolated(original) {
      return function (url, ...args) {
        if (String(url?.url ?? url).startsWith("https:")) return Promise.resolve(new Response(null, { status: 401 }));
        return original.call(this, url, ...args);
      };
    }
    const proto = Object.getPrototypeOf(session.defaultSession);
    proto.fetch = isolated(proto.fetch);
    globalThis.fetch = isolated(globalThis.fetch);
  });
  return app;
}
