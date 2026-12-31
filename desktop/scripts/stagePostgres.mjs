import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { stageWindowsRuntime } from "./windowsRuntime.mjs";

const version = "17.12.0-beta.19";
const integrity = {
  "darwin-arm64": "sha512-9JObUQ/ocZG31vGTi6dRppA98Y5SaYFs2xfyEtioMTs2V79aO+kb5l2U7ElnVNcmKr+/uXLzsVkAiNEwD81BMw==",
  "darwin-x64": "sha512-zHseOdcPUfHkbUfvqSzsblUZYucSdPGUxDLOHUX4yGVpyD5r4UcWceQNaRd66URZYjhPGguL2FBRLLIQbT4C2g==",
  "linux-arm64": "sha512-bPk8zsRrSSTxWR8Hd2UMeurcEHVmebpA870mbHBkFLN8VoxRURrj3sZ0ab/KksI6AsBa0QTedHxjensGjyBokQ==",
  "linux-x64": "sha512-8N6O9R9fadbb8Fnab2DUwhjVr4zKck8+Z1kTuEKiMdPvlzySv1vVNZLCttsv3ErkIkDwvHq0eWBNi9kAmfrPcw==",
  "windows-x64": "sha512-BAbR0nRsyJZs/4wO7b5fyF3HsrhTevEo74zUr5nmFS+zX1s7MbrIOVSos0fGQoLNmpP1Ljj+Jik0B3JDz6xx9w==",
};

// The server package doesn't include backup clients. Stage just those tools
// and their own libpq, never a second server or its extensions.
const toolsVersion = "0.1.0";
const toolsIntegrity = {
  "darwin-arm64": "sha512-dYsJkvfqUeUcT9X9YydwinGZbTGvKDuXI5QkfOLgxLEe4l/UWqcpoK9FWgPSZgkAUfm/NdN3gvmPZiICFysC2A==",
  "darwin-x64": "sha512-C57N9IT/diURAIiSuCiLyllZn2eI3xOOrYEQVaLL+5JqRbH9/Rc//g4c2dzZRy53jZ9rH2T1qHlG+g1jnRs0TA==",
  "linux-arm64-gnu": "sha512-+tF4NcCrH91ekufwn2Uc4jxdYf7UQyT6OoN9/8FMM1vc596X8sOKw6TFscGCD+b8wJuGfmqnbamjjFdz139vQQ==",
  "linux-x64-gnu": "sha512-eOS+j6ghmWicxHlrMXnXd3Lg8RfJzFv+O/GlB5Wawyx9B6msXzWT0b+6Ryz+4FaztVJyqYBPv/rFh0wM94nw4g==",
  "win32-x64": "sha512-/cIMPQcDpPP01XbcOmgv67BNJHn49Pq0ae3PhDLsKaiHbYRnQSjON5GhAlD54tHmjRos9f9Q6u+YNflvk1UU2Q==",
};

// The Mac archive has two architectures and several identical copies of ICU.
// Each slice is already signed. Keep those signatures and the library aliases.
function thinMacRuntime(root) {
  const arch = process.arch === "arm64" ? "arm64" : "x86_64";
  for (const subdir of ["bin", "lib", "lib/postgresql"]) {
    const files = new Map();
    const cwd = join(root, subdir);
    for (const name of readdirSync(cwd)) {
      if (subdir !== "bin" && !name.endsWith(".dylib")) continue;
      const file = join(cwd, name);
      const hash = createHash("sha256").update(readFileSync(file)).digest("hex");
      if (files.has(hash)) {
        rmSync(file);
        symlinkSync(files.get(hash), file);
      } else {
        execFileSync("/usr/bin/lipo", ["-thin", arch, name, "-output", name], { cwd });
        files.set(hash, name);
      }
    }
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", ...files.values()], { cwd });
  }
}

export function postgresPackage(platform, arch) {
  // PostgreSQL runs in its own process. Windows 11 on Arm can run its x64
  // binaries under emulation while Electron and the backend run natively.
  const host = platform === "win32" && ["x64", "arm64"].includes(arch)
    ? "windows-x64" : `${platform}-${arch}`;
  if (!Object.hasOwn(integrity, host)) throw new Error(`No bundled PostgreSQL for ${platform}-${arch}.`);
  return host;
}

export function backupPackage(platform, arch) {
  const server = postgresPackage(platform, arch);
  const host = platform === "win32" ? "win32-x64" : platform === "linux" ? server + "-gnu" : server;
  if (!Object.hasOwn(toolsIntegrity, host)) throw new Error(`No bundled backup tools for ${platform}-${arch}.`);
  return host;
}

function unpack(cwd, name, version, expected) {
  execFileSync("npm", ["pack", "--ignore-scripts", "--silent", `${name}@${version}`],
    { cwd, shell: process.platform === "win32" });
  const archive = name.slice(1).replace("/", "-") + "-" + version + ".tgz";
  const hash = createHash("sha512").update(readFileSync(join(cwd, archive))).digest("base64");
  if (`sha512-${hash}` !== expected) throw new Error(`PostgreSQL package integrity check failed for ${name}.`);
  execFileSync("tar", ["-xzf", archive], { cwd });
  return join(cwd, "package");
}

const windows = process.platform === "win32";
const binary = (root, name) => join(root, "bin", windows ? name + ".exe" : name);
function verifyVersion(root, name, version) {
  // Test the installed layout without a global PostgreSQL or loader override.
  const env = windows ? { SystemRoot: process.env.SystemRoot, PATH: join(process.env.SystemRoot, "System32") } : {};
  const output = execFileSync(binary(root, name), ["--version"], { env, encoding: "utf8", windowsHide: true, timeout: 15000 });
  if (!output.trim().endsWith(" " + version)) throw new Error(`Unexpected ${name} version: ${output}`);
}

function stageBackupTools(cwd, server) {
  const host = backupPackage(process.platform, process.arch);
  const source = join(cwd, "client");
  mkdirSync(source);
  const pkg = unpack(source, "@serve-tools/postgres-" + host, toolsVersion, toolsIntegrity[host]);
  const from = join(pkg, "pg"), to = join(cwd, "pgtools");
  mkdirSync(join(to, "bin"), { recursive: true });
  copyFileSync(join(pkg, "LICENSE.md"), join(to, "POSTGRESQL.txt"));
  copyFileSync(join(from, "LICENSE"), join(to, "LICENSE"));
  const programs = ["pg_basebackup", "pg_verifybackup"];
  for (const name of programs) copyFileSync(binary(from, name), binary(to, name));
  if (windows) {
    for (const name of ["libpq", "libssl-3-x64", "libcrypto-3-x64", "liblz4", "libzstd", "libintl-9", "libiconv-2", "libwinpthread-1"]) {
      copyFileSync(join(from, "bin", name + ".dll"), join(to, "bin", name + ".dll"));
    }
    // The server's app-local CRT has already passed the x64 and signature checks.
    copyFileSync(join(server, "bin", "vcruntime140.dll"), join(to, "bin", "vcruntime140.dll"));
    const notices = "commandlinetools_3rd_party_licenses.txt";
    copyFileSync(join(from, notices), join(to, notices));
  } else {
    const lib = join(to, "lib");
    mkdirSync(lib);
    if (process.platform === "darwin") {
      for (const name of ["libpq.5.dylib", "libssl.3.dylib", "libcrypto.3.dylib"]) {
        copyFileSync(join(from, "lib", name), join(lib, name));
      }
      execFileSync("/usr/bin/codesign", ["--verify", "--strict", ...programs.map(name => binary(to, name)),
        ...readdirSync(lib).map(name => join(lib, name))]);
    } else {
      // npm drops symlinks. Install libpq under the SONAME the clients use.
      const pq = join(lib, "libpq.so.5");
      copyFileSync(join(from, "lib/libpq.so.5.18"), pq);
      const deps = execFileSync("ldd", [binary(to, "pg_basebackup")], { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
      const loaded = deps.match(/libpq\.so\.5 => (.+) \(0x/);
      if (!loaded || realpathSync(loaded[1]) !== realpathSync(pq)) throw new Error("Backup tools must use their bundled libpq.");
    }
  }
  return to;
}

// Build step only. Do not install a package or run its lifecycle scripts.
export async function stagePostgres(dest) {
  const host = postgresPackage(process.platform, process.arch);
  const parent = dirname(resolve(dest));
  mkdirSync(parent, { recursive: true });
  const cwd = mkdtempSync(join(parent, ".postgres-"));
  try {
    const pkg = unpack(cwd, "@embedded-postgres/" + host, version, integrity[host]);
    const root = join(pkg, "native");
    const manifest = join(root, "pg-symlinks.json");
    for (const { source, target } of JSON.parse(readFileSync(manifest, "utf8"))) {
      const link = resolve(pkg, target);
      const file = resolve(pkg, source);
      if (dirname(link) !== join(root, "lib") || dirname(file) !== dirname(link)) {
        throw new Error("Unexpected PostgreSQL library path.");
      }
      symlinkSync(basename(file), link);
    }
    rmSync(manifest);
    copyFileSync(join(pkg, "LICENSE.md"), join(root, "LICENSE.md"));
    const notices = process.platform === "linux"
      ? ["OpenSSL-1.1.1", "zlib-v1.2.11"] : ["OpenSSL-3", "zlib-v1.4", "lz4", "zstd"];
    for (const name of ["POSTGRESQL", ...notices]) {
      copyFileSync(join(import.meta.dirname, "licenses", name + ".txt"), join(root, name + ".txt"));
    }
    if (process.platform === "darwin") thinMacRuntime(root);
    if (process.platform === "win32") stageWindowsRuntime(join(root, "bin"));
    const tools = stageBackupTools(cwd, root);
    const clients = join(parent, "pgtools");
    renameSync(tools, clients);
    renameSync(root, dest);
    // Windows may still hold a directory lock just after an executable exits.
    // Run the checks from the final layout, after both directories have moved.
    for (const name of ["postgres", "initdb", "pg_ctl"]) verifyVersion(dest, name, "17.12");
    for (const name of ["pg_basebackup", "pg_verifybackup"]) verifyVersion(clients, name, "18.4");
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
}
