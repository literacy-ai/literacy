import { latest, releaseAssets, releaseURL } from "./releaseAssets.mjs";

async function read(url, limit, request) {
  // GitHub redirects to its asset storage. Never include workspace credentials.
  const response = await request(url, {
    signal: AbortSignal.timeout(15000), credentials: "omit", redirect: "follow", cache: "no-store",
  });
  if (!response.ok) throw new Error("Update check failed.");
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > limit) throw new Error("Oversized update response.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// The latest release's manifest for this platform. It names the version and the
// update file's SHA-512, which electron-updater checks after downloading.
export async function releaseManifest(url, request = fetch) {
  return (await read(url, 256 * 1024, request)).toString();
}

// Updates are independent of the active workspace, server version and sign-in.
// With an offer, only check the release feed and leave the installation to the user.
export async function configureUpdates(offer) {
  const { default: { autoUpdater } } = await import("electron-updater");
  const { GenericProvider } = await import("electron-updater/out/providers/GenericProvider.js");
  const assets = releaseAssets(process.platform, process.arch);
  class ReleaseProvider extends GenericProvider {
    async getLatestVersion() {
      const info = await super.getLatestVersion();
      if (!/^\d+\.\d+\.\d+$/.test(info.version)) throw new Error("Expected a stable desktop release.");
      if (!Array.isArray(info.files) || info.files.length !== 1 || info.files[0]?.url !== assets.update
        || info.packages || !/^[A-Za-z0-9+/]{86}==$/.test(info.files[0].sha512)) {
        throw new Error("Invalid desktop artifact.");
      }
      return info;
    }
    resolveFiles(info) {
      const files = super.resolveFiles(info);
      // Pin the actual download to the checked version even if latest changes mid-update.
      files[0].url = new URL(releaseURL(info.version, assets.update));
      return files;
    }
    httpRequest() {
      return releaseManifest(latest + assets.manifest);
    }
  }
  autoUpdater.setFeedURL({ provider: "custom", updateProvider: ReleaseProvider, url: latest });
  autoUpdater.autoDownload = !offer;
  autoUpdater.autoInstallOnAppQuit = !offer;
  autoUpdater.allowDowngrade = false;
  autoUpdater.allowPrerelease = false;
  autoUpdater.disableWebInstaller = true;
  autoUpdater.disableDifferentialDownload = true;
  autoUpdater.logger = null;
  return { offer, updater: autoUpdater, installer: process.platform === "darwin"
    ? (await import("electron")).autoUpdater : autoUpdater };
}

export function scheduleUpdates({ updater, installer, offer }, changed = () => {}) {
  // On Mac, electron-updater hands off the ZIP before Squirrel finishes verification.
  let state = "idle";
  let pending;
  let restarting = false;
  let stopped = false;
  let verificationTimer;
  let offered;
  function set(next) {
    if (stopped || state === next) return;
    clearTimeout(verificationTimer);
    state = next;
    changed(state);
  }
  const onReady = () => set("ready");
  const onError = () => set("error");
  installer.on("update-downloaded", onReady);
  updater.on("error", onError);
  async function check() {
    set("checking");
    try {
      const result = await updater.checkForUpdates();
      // A late native verification or error can arrive during a retry. A
      // manifest result must not replace that state with "current".
      if (!result?.isUpdateAvailable) {
        if (state === "checking") set(result?.isUpdateAvailable === false ? "current" : "error");
        return;
      }
      if (offer) {
        const { version } = result.updateInfo;
        if (state === "checking") set("idle");
        if (!stopped && offered !== version) offer(offered = version);
        return;
      }
      if (state === "checking") set("downloading");
      await result.downloadPromise;
      // Don't leave a missing native verification event blocking every future check.
      if (!stopped && state === "downloading") verificationTimer = setTimeout(onError, 180000);
    } catch {
      if (state !== "ready") onError();
    }
  }
  function refresh(asked) {
    if (asked === true) offered = undefined; // Answer again if someone checks by hand.
    if (stopped || state === "ready" || state === "downloading") return pending;
    return pending ??= check().finally(() => { pending = undefined; });
  }
  // Some installers start before Electron asks the page to unload. Close
  // normally first, allowing unsynced edits to veto the restart.
  async function restart(closeWorkspace) {
    if (stopped || restarting || state !== "ready") return;
    restarting = true;
    try {
      if (await closeWorkspace() && !stopped && state === "ready") {
        updater.quitAndInstall(true, true);
        if (state === "ready") return;
      }
    } catch {
      onError();
    }
    restarting = false;
  }
  const first = setTimeout(refresh, 15000);
  const repeat = setInterval(refresh, 60 * 60 * 1000);
  return {
    get state() { return state; },
    get restarting() { return restarting; },
    refresh, restart,
    stop() {
      stopped = true;
      clearTimeout(first);
      clearInterval(repeat);
      clearTimeout(verificationTimer);
      installer.off("update-downloaded", onReady);
      updater.off("error", onError);
    },
  };
}
