import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { onDevice, treeNode } from "../lib/api";
import { collabConnected, delayUntilStalled, discardUnsaved, hasPendingEdits, onCollabStatus, unsyncedPages, type UnsyncedPage } from "../lib/collab";
import { openPage, pageLink } from "../lib/router";
import { askToConfirm } from "./ConfirmDialog";
import { Popover } from "./Popover";
import "./presence.css";

/** A dropped live-editing connection shows only when it stays down (a blip reconnects by itself). */
export const OFFLINE_DELAY_MS = 2500;

const subscribeBrowser = (cb: () => void) => {
  window.addEventListener("online", cb);
  window.addEventListener("offline", cb);
  return () => {
    window.removeEventListener("online", cb);
    window.removeEventListener("offline", cb);
  };
};

/** True while this tab cannot reach the server: the browser is offline, or live editing lost its connection. */
export function useOffline() {
  const browserOnline = useSyncExternalStore(subscribeBrowser, () => onDevice || navigator.onLine);
  const socketUp = useSyncExternalStore(onCollabStatus, collabConnected);
  const [socketDown, setSocketDown] = useState(false);
  useEffect(() => {
    if (socketUp) return void setSocketDown(false);
    const t = window.setTimeout(() => setSocketDown(true), OFFLINE_DELAY_MS);
    return () => clearTimeout(t);
  }, [socketUp]);
  return !browserOnline || socketDown;
}

/** "Offline" in the top bar while the connection is lost. */
export function OfflineIndicator() {
  const offline = useOffline();
  const pending = useSyncExternalStore(onCollabStatus, hasPendingEdits);
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!pending) return setSlow(false);
    const check = () => {
      const remaining = delayUntilStalled(OFFLINE_DELAY_MS);
      if (remaining > 0) timer = window.setTimeout(check, remaining);
      else setSlow(true);
    };
    let timer = window.setTimeout(check, OFFLINE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [pending]);
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  if (!offline && !(pending && slow)) return null;
  // Online but without the server (a restart or deploy, usually brief): say it is coming back.
  const reconnecting = (onDevice || navigator.onLine) && !pending;
  const icon = (
    <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M6.2 7.1A4.2 4.2 0 0 0 5.5 15.5h8.3M8.3 5.2a4.6 4.6 0 0 1 6.2 3.6 3.4 3.4 0 0 1 1.9 5.6" />
      <path d="m3.5 3.5 13 13" />
    </svg>
  );
  if (!pending) {
    const title = reconnecting ? "Can’t reach the server right now. You can keep working; changes sync when it’s back." : "Keep this tab open until your changes sync.";
    return (
      <span className="lit-offline" role="status" title={title}>
        {icon}
        {reconnecting ? "Reconnecting…" : "Offline"}
      </span>
    );
  }
  // Which pages: the edits may be on another page, or in another workspace.
  return (
    <>
      <button ref={button} type="button" className="lit-offline lit-offline-btn" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {icon}
        Unsynced edits
      </button>
      {open && button.current && (
        <Popover anchor={button.current} onClose={() => setOpen(false)} toggleOnAnchorClick placement="bottom-end" width={320} className="lit-unsynced">
          <UnsyncedList onOpen={() => setOpen(false)} />
        </Popover>
      )}
    </>
  );
}

function UnsyncedList({ onOpen }: { onOpen: () => void }) {
  const pages = useSyncExternalStore(onCollabStatus, unsyncedList);
  return (
    <div className="lit-unsynced-body" role="status">
      <p className="lit-unsynced-lead">
        {pages.some((p) => !p.problem) ? "These edits aren’t saved on the server yet. They save by themselves when it’s reachable." : "These edits couldn’t be saved."}
      </p>
      <ul>
        {pages.map((p) => {
          const title = p.title ?? treeNode(p.page)?.title;
          return (
            <li key={p.page}>
              <a className="lit-unsynced-page" dir="auto" {...pageLink(p.page, () => (onOpen(), openPage(p.page)))}>
                {title || "Untitled"}
              </a>
              <span className="lit-unsynced-state">{p.problem ?? "Saving…"}</span>
              {p.problem && p.workspace && (
                <button
                  type="button"
                  className="lit-unsynced-discard"
                  onClick={async () => {
                    const ok = await askToConfirm({ message: `Discard the unsaved edits on “${title || "Untitled"}”? They can’t be brought back.`, confirmLabel: "Discard" });
                    if (ok) discardUnsaved(p.page, p.workspace!);
                  }}
                >
                  Discard
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// useSyncExternalStore needs the same object until something changes.
let lastList: UnsyncedPage[] = [];
function unsyncedList() {
  const next = unsyncedPages();
  const same = next.length === lastList.length && next.every((p, i) => JSON.stringify(p) === JSON.stringify(lastList[i]));
  return same ? lastList : (lastList = next);
}
