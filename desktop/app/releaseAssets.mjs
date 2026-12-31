// GitHub Releases has one flat asset namespace for all six native builds.
export const releases = "https://github.com/literacy-ai/literacy/releases/";
export const latest = releases + "latest/download/";
export const releaseURL = (version, file) => releases + "download/desktop-v" + version + "/" + file;

export function releaseAssets(platform, arch) {
  const os = { darwin: "mac", win32: "win", linux: "linux" }[platform];
  if (!os || !["x64", "arm64"].includes(arch)) throw new Error("Unsupported release platform.");
  const target = os + "-" + arch;
  const stem = "Literacy-" + target;
  const installer = stem + { mac: ".dmg", win: ".exe", linux: ".AppImage" }[os];
  return { installer, update: os === "mac" ? stem + ".zip" : installer, manifest: "latest-" + target + ".yml" };
}
