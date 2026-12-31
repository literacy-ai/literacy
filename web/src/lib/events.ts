import { currentWorkspaceId, keys, queryClient, sessionEnded, type TabLabels } from "./api";
import { navigate } from "./router";
import { resetUndo } from "./undo";
import { checkWebUpdate } from "./updates";
import { applyRemoteRows } from "../features/database/data";
import { showLiveNotification } from "./push";
import type { EventMessage } from "../../../shared/types";

// Refetches asked for by events are gathered for a moment, so a burst of events (an import, an
// agent writing many pages) reloads each query once instead of once per event. Each refetch
// would otherwise cancel and restart the previous one.
const GATHER_MS = 60;
const MAX_WAIT_MS = 400;
const queued = new Map<string, readonly unknown[]>();
let flushTimer = 0;
let firstQueued = 0;

function refetchSoon(...queryKeys: (readonly unknown[])[]) {
  for (const k of queryKeys) queued.set(JSON.stringify(k), k);
  const now = Date.now();
  if (!flushTimer) firstQueued = now;
  clearTimeout(flushTimer);
  flushTimer = window.setTimeout(flush, now - firstQueued >= MAX_WAIT_MS ? 0 : GATHER_MS);
}

function flush() {
  flushTimer = 0;
  const all = [...queued.values()];
  queued.clear();
  // Everything (a reconnect): one call covers the rest.
  if (all.some((k) => k.length === 0)) return void queryClient.invalidateQueries();
  for (const queryKey of all) void queryClient.invalidateQueries({ queryKey });
}

/** Keeps the cache fresh: the server tells us what changed and we refetch it (or, for rows, patch it). */
export function connectEvents() {
  let ws: WebSocket | null = null;
  // Whether this window is in front and focused: the server skips push notifications while it is.
  let sentFocus: boolean | null = null;
  const sendFocus = () => {
    const on = document.visibilityState === "visible" && document.hasFocus();
    if (ws?.readyState !== WebSocket.OPEN || (on === sentFocus && ws === focusSocket)) return;
    ws.send(on ? "active" : "inactive");
    sentFocus = on;
    focusSocket = ws;
  };
  let focusSocket: WebSocket | null = null;
  for (const type of ["focus", "blur"]) window.addEventListener(type, sendFocus);
  document.addEventListener("visibilitychange", sendFocus);
  let retry = 500;
  let stopped = false;
  let connectedBefore = false;
  const open = () => {
    ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/events`);
    ws.onopen = () => {
      retry = 500;
      sendFocus();
      // After a dropped connection, events may have been missed: reload what is shown. The first
      // connection needs nothing (the app just loaded it all), or every load fetched twice.
      if (connectedBefore) {
        refetchSoon([]);
        void checkWebUpdate();
      }
      connectedBefore = true;
    };
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data) as EventMessage;
      // Another of the user's workspaces changed: this tab does not show it.
      const elsewhere = (msg.type === "tree" || msg.type === "access") && !!msg.workspaceId && msg.workspaceId !== currentWorkspaceId();
      switch (msg.type) {
        case "tree":
          if (elsewhere) break;
          // Pages came, went, moved or were renamed. Open pages reload too: one in the trash with
          // its parent shows the banner. Database rows send no tree events (they are not in it).
          refetchSoon(keys.bootstrap, keys.trash, keys.templates, keys.tabLabels, ["page"]);
          break;
        case "access":
          // Sharing changed: levels, Share menus and recents (pages may have come or gone).
          // Pages of another workspace can be open here (shared pages), so levels always refresh.
          // A related database can lose access without sending its own database event.
          refetchSoon(["access"], ["sharing"], keys.recent, keys.tabLabels, ["page"], ["database"], ["search"]);
          break;
        case "page":
          refetchSoon(keys.page(msg.id), ["access", msg.id], ["sharing", msg.id]);
          break;
        case "database":
          // Also a row restored from the trash.
          refetchSoon(keys.database(msg.id), keys.page(msg.id), keys.trash);
          break;
        case "rows":
          // Changed rows come with the event: patch the cached database (and open row pages) in place.
          applyRemoteRows(msg.databaseId, msg.rows);
          // A restored background tab may have no page or database open to patch.
          for (const [, labels] of queryClient.getQueriesData<TabLabels>({ queryKey: keys.tabLabels, type: "active" })) {
            if (labels && msg.rows.some(r => {
              const label = labels[r.id];
              return label && (r.deletedAt || label.title !== r.title || label.icon !== r.icon);
            })) refetchSoon(keys.tabLabels);
          }
          // A row moved to the trash shows up there (rows send no tree events).
          if (msg.rows.some((r) => r.deletedAt)) refetchSoon(keys.trash);
          break;
        case "favorites":
          refetchSoon(keys.bootstrap);
          break;
        case "inbox":
          // The switcher shows unread counts of the other workspaces.
          refetchSoon(["workspaces"]);
          break;
        case "notify":
          showLiveNotification(msg.message);
          break;
        case "workspace-invitations":
          refetchSoon(["workspace-invitations"]);
          break;
        case "workspaces":
          // Joined, left, renamed or a role changed: the switcher, settings and (role) the sidebar.
          refetchSoon(keys.bootstrap, ["workspaces"], ["workspace-members"], ["workspace-invitations"]);
          break;
      }
      window.dispatchEvent(new CustomEvent("literacy:event", { detail: msg }));
    };
    ws.onclose = (e) => {
      if (stopped) return;
      if (e.code === 4401) return sessionEnded();
      setTimeout(open, retry);
      retry = Math.min(retry * 2, 10_000);
    };
  };
  open();
  return () => {
    stopped = true;
    for (const type of ["focus", "blur"]) window.removeEventListener(type, sendFocus);
    document.removeEventListener("visibilitychange", sendFocus);
    ws?.close();
  };
}
