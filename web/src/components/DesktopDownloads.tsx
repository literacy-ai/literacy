import { isMobileApp } from "../lib/mobileApp";
import { isDesktopWindow } from "../lib/shortcuts";
import { REPO_URL, useAuthConfig } from "./DemoBanner";
import { I } from "./Icons";
import { Logo } from "./Logo";
import "./desktop-downloads.css";

// Links point at the latest GitHub release. Never send workspace traffic to GitHub to discover a
// version or check availability.

export function useDesktopDownloads() {
  const config = useAuthConfig();
  return !isMobileApp() && !isDesktopWindow() && !!config.data;
}

export function DesktopDownloadItem({ onClose }: { onClose: () => void }) {
  const show = useDesktopDownloads();
  if (!show) return null;
  return (
    <a className="lit-menu-item lit-download-link" href="/download" target="_blank" rel="noopener noreferrer" onClick={onClose}>
      <span className="lit-menu-icon" aria-hidden><I.Desktop /></span>
      <span className="lit-menu-label">Download desktop app</span>
    </a>
  );
}

const processors = { x64: "Intel / AMD", arm64: "Arm64" };
const systems = [
  { name: "macOS", os: "mac", ext: "dmg", processors: { arm64: "Apple silicon", x64: "Intel" },
    help: "Open the disk image and drag Literacy to Applications." },
  { name: "Windows", os: "win", ext: "exe", processors, help: "Run the installer to add Literacy to your Start menu." },
  { name: "Linux", os: "linux", ext: "AppImage", processors, help: "Make the AppImage executable and open it." },
];

export function DesktopDownloads({ inSettings = false }: { inSettings?: boolean }) {
  const contents = (
    <div className="lit-installers">
      {inSettings ? <h2 className="lit-ws-title">Download desktop app</h2> : (
        <>
          <title>Download Literacy</title>
          <Logo size={48} />
          <h1>Download Literacy</h1>
        </>
      )}
      <p>Work on this computer or connect to <strong dir="ltr">{location.host}</strong> to open your existing workspaces.</p>
      <ul>{systems.map(({ name, os, ext, processors, help }) => (
        <li key={os}>
          <h2>{name}</h2>
          <div>
            {Object.entries(processors).map(([arch, label]) => (
              <a key={arch} href={`${REPO_URL}/releases/latest/download/Literacy-${os}-${arch}.${ext}`}
                className="lit-btn lit-download-link" target="_blank" rel="noopener noreferrer"
                aria-label={`Download for ${name} (${label})`}>
                <I.Download size={16} aria-hidden /> {label}
              </a>
            ))}
          </div>
          <p>{help}</p>
        </li>
      ))}</ul>
      <p className="lit-download-note">Installers and updates come from GitHub Releases. The macOS and Windows apps aren’t signed yet, so you may see a warning the first time.{" "}
        <a href={`${REPO_URL}/blob/main/desktop/README.md#install-and-connect`} target="_blank" rel="noopener noreferrer">How to open them</a>
      </p>
      {!inSettings && <a href="/">Open Literacy in your browser</a>}
    </div>
  );
  return inSettings ? contents : <main className="lit-downloads">{contents}</main>;
}
