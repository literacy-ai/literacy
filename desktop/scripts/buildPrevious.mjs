// Build the previous desktop tag in a disposable directory, never in the
// release checkout. A shallow clone could silently skip an actual upgrade.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { latestDesktop, setBuildVersion } from "./release.mjs";

const git = (...args) => execFileSync("git", args, {
  cwd: resolve(import.meta.dirname, "../.."), encoding: "utf8",
}).trim();

export function previousCommit(run = git) {
  assert.equal(run("rev-parse", "--is-shallow-repository"), "false", "Fetch full history for the upgrade test");
  const version = latestDesktop(run("tag", "--list", "desktop-v*").split("\n"));
  if (!version) return;
  const sha = run("rev-parse", "--verify", "refs/tags/desktop-v" + version + "^{commit}");
  run("merge-base", "--is-ancestor", sha, "refs/remotes/origin/main");
  run("merge-base", "--is-ancestor", sha, "HEAD");
  return { sha, version };
}

if (import.meta.main) {
  const previous = previousCommit();
  if (!previous) {
    console.log("::notice::No previous Desktop release. Testing profile recovery with the candidate twice.");
  } else {
    const cwd = resolve(process.argv[2]);
    mkdirSync(cwd);
    git("archive", "--format=tar", "--output=" + join(cwd, "source.tar"), previous.sha);
    execFileSync("tar", ["-xf", "source.tar"], { cwd });
    setBuildVersion(join(cwd, "desktop"), previous.version);
    // Do not pass publisher credentials, update settings or GitHub tokens to old builds.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(PATH|HOME|LANG|TMPDIR|TMP|TEMP|USERPROFILE|APPDATA|LOCALAPPDATA|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|VCToolsRedistDir)$/i.test(key)));
    for (const [dir, ...args] of [[".", "ci"], ["desktop", "ci"], ["desktop", "run", "build"]]) {
      execFileSync("npm", args, { cwd: join(cwd, dir), env, stdio: "inherit", shell: process.platform === "win32" });
    }
    assert(existsSync(join(cwd, "desktop", "dist")), "Missing previous desktop build");
  }
}
