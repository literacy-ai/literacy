// Decide who signs a public build before any credential is used. An unsigned
// build must be requested, and a partial certificate never falls back to one.
import { pathToFileURL } from "node:url";

const certificate = ["CSC_NAME", "CSC_LINK", "CSC_KEY_PASSWORD"];
const required = {
  darwin: [...certificate, "MAC_API_KEY", "APPLE_API_KEY_ID", "APPLE_API_ISSUER"],
  win32: certificate,
  linux: [],
};

export function signing(platform, env) {
  const names = required[platform];
  if (!names) throw new Error("Unsupported release platform.");
  const missing = names.filter(name => !env[name]?.trim());
  if (!missing.length) return names.length ? "publisher" : "none";
  if (missing.length < names.length) {
    throw new Error("Incomplete publisher settings. Missing " + missing.join(", ") + ".");
  }
  if (env.DESKTOP_UNSIGNED === "enabled") return "unsigned";
  throw new Error("No publisher certificate. Add one, or set DESKTOP_UNSIGNED=enabled to publish unsigned installers.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(signing(process.platform, process.env));
}
