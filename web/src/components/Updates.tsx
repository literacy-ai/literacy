import { useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import type { BuildInfo } from "../../../shared/buildInfo.mjs";
import { api, onDevice } from "../lib/api";
import { hasPendingSaves, usePendingSaves } from "../lib/pendingSaves";
import { checkForUpdates, checkWebUpdate, reloadAllWindows, serverBuildKey, updateState, useUpdates } from "../lib/updates";
import { SettingRow } from "../features/settings/controls";
import { I } from "./Icons";
import { Logo } from "./Logo";
import { toast } from "./Toast";
import "./updates.css";

const waiting = "Finish editing or wait for changes to sync";

async function reload() {
  const result = await checkWebUpdate();
  if (result.status === "error") return toast("Couldn’t reach the server. Try again later.");
  const state = updateState();
  if (state === "current") return toast("Literacy is up to date");
  if (state !== "reload") return;
  // Typing or a save can start while the server responds.
  if (hasPendingSaves()) return toast(waiting);
  reloadAllWindows();
}

function Apply({ restart, compact = false }: { restart: boolean; compact?: boolean }) {
  const pending = usePendingSaves(restart);
  const label = restart ? "Restart to update" : "Reload to update";
  const apply = (e: MouseEvent<HTMLButtonElement>) => {
    if (hasPendingSaves(restart)) {
      e.preventDefault();
      toast(waiting);
    } else if (restart) {
      // The desktop preload handles this trusted click after the save guard.
      if (e.isTrusted) window.dispatchEvent(new Event("literacy:prepare-restart"));
    } else {
      void reload();
    }
  };
  return (
    <button type="button" className={compact ? "lit-update-badge" : "lit-btn lit-ws-btn"}
      data-install-desktop-update={restart ? "" : undefined}
      title={pending ? waiting : label} aria-label={label}
      disabled={pending} onClick={apply}>
      {compact ? (
        <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor"
          strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M10 3v9m-3.5-3.5L10 12l3.5-3.5M3 12v2.5A2.5 2.5 0 0 0 5.5 17h9a2.5 2.5 0 0 0 2.5-2.5V12" />
        </svg>
      ) : pending ? waiting : label}
    </button>
  );
}

export function UpdateBadge() {
  const { state } = useUpdates();
  if (state === "restart" || state === "reload") return <Apply compact restart={state === "restart"} />;
  if (state !== "downloading") return null;
  return <span className="lit-update-progress" role="status" title={messages.downloading} aria-label="Downloading update" />;
}

const messages = {
  idle: "Checks automatically",
  checking: "Checking for updates…",
  current: "Up to date",
  downloading: "Downloading and verifying the update…",
  restart: "Update ready. It will also install when you quit.",
  reload: "Update available",
  error: "Couldn’t check for updates.",
  disabled: onDevice ? "Automatic updates are unavailable in this build." : "This build can only check for changes on the server.",
  serverCurrent: "The server is up to date. This build doesn’t update itself.",
  development: "Development build",
};

function BuildRow({ name, version, commit }: { name: "Desktop" | "Server"; version: string; commit?: string | null }) {
  const Icon = I[name];
  return (
    <div>
      <dt><Icon size={18} aria-hidden />{name}</dt>
      <dd dir="ltr">
        <span>{version}</span>
        {commit && <><span aria-hidden>·</span><code>{commit.slice(0, 8)}</code></>}
      </dd>
    </div>
  );
}

function Licenses({ close }: { close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  const notices = useQuery({
    queryKey: ["third-party-licenses"],
    queryFn: async ({ signal }) => {
      const response = await fetch("/third-party-licenses.txt", { signal, redirect: "error" });
      if (!response.ok || !response.headers.get("content-type")?.startsWith("text/plain")) throw new Error();
      return response.text();
    },
    refetchOnWindowFocus: false, retry: false, gcTime: 0,
  });
  return (
    <dialog ref={ref} className="lit-licenses" aria-labelledby="lit-licenses-title"
      onCancel={close} onKeyDown={e => e.stopPropagation()} onClick={e => { if (e.target === e.currentTarget) close(); }}>
      <header>
        <strong id="lit-licenses-title">Third-party licenses</strong>
        <button type="button" className="lit-icon-btn" aria-label="Close licenses" onClick={close}><I.Close /></button>
      </header>
      {notices.isPending ? <p role="status">Loading licenses…</p> : notices.isError ? (
        <p role="alert">Couldn’t load licenses. <button type="button" className="lit-btn" onClick={() => void notices.refetch()}>Try again</button></p>
      ) : (
        <pre dir="ltr" tabIndex={0}>{notices.data.split(/(https:\/\/[^\s<>()"]+[^\s<>()".,;:])/g).map((part, i) =>
          i % 2 ? <a key={i} href={part} target="_blank" rel="noopener noreferrer">{part}</a> : part
        )}</pre>
      )}
    </dialog>
  );
}

export function AboutPanel({ onDownload }: { onDownload?: () => void }) {
  const [licenses, setLicenses] = useState(false);
  const { state, version, server: serverCheck, desktop } = useUpdates();
  // A build that cannot update itself: say what the server check found, so a click is answered.
  const shown = state === "disabled" && !onDevice && serverCheck === "current" ? "serverCurrent" : state;
  const busy = state === "checking" || state === "downloading";
  const canCheck = state !== "development" && !(onDevice && state === "disabled");
  const build = useQuery({
    queryKey: serverBuildKey, enabled: !onDevice,
    queryFn: ({ signal }) => api<BuildInfo>("build", { signal }),
    gcTime: 0, staleTime: 0, refetchOnWindowFocus: true, retry: false,
  });
  const server = build.isSuccess && !build.isFetching ? build.data : null;
  const missing = build.isFetching ? "Checking…" : "Unavailable";
  return (
    <>
      <h2 className="lit-ws-title">About</h2>
      <div className="lit-update-brand">
        <Logo size={38} />
        <SettingRow label="Literacy" description={
          <span role="status">{(shown === "current" || shown === "serverCurrent") && <I.CircleCheck size={14} aria-hidden />}{messages[shown]}</span>
        }>
          {state === "restart" || state === "reload" ? <Apply restart={state === "restart"} /> : canCheck && (
            <button type="button" className="lit-btn lit-ws-btn" disabled={busy}
              data-check-desktop-update={desktop ? "" : undefined} onClick={checkForUpdates}>
              {state === "error" ? "Try again" : "Check for updates"}
            </button>
          )}
        </SettingRow>
      </div>
      <dl className="lit-build-details" aria-label="Versions">
        {desktop && <BuildRow name="Desktop" version={version ?? "Unavailable"} commit={document.documentElement.dataset.desktopCommit} />}
        {!onDevice && <BuildRow name="Server" version={server?.version ?? (server?.commit ? "Unreleased" : missing)} commit={server?.commit} />}
      </dl>
      {onDownload && (
        <SettingRow label="Desktop app" description="Install Literacy on your computer.">
          <button className="lit-btn lit-ws-btn" onClick={onDownload}>
            Download desktop app
          </button>
        </SettingRow>
      )}
      <button type="button" className="lit-licenses-link" aria-haspopup="dialog" onClick={() => setLicenses(true)}>
        Third-party licenses
      </button>
      {licenses && <Licenses close={() => setLicenses(false)} />}
    </>
  );
}
