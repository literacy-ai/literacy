// Settings groups account, workspace and server controls by who can manage them.
import { ImportPanel } from "../import/ImportDialog";
import { useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, canWorkLocally, onDevice, workspaceHeaders, keys, queryClient, switchWorkspace, useBootstrap, useMe, type Bootstrap } from "../../lib/api";
import { isMobileApp } from "../../lib/mobileApp";
import { hasPendingSaves } from "../../lib/pendingSaves";
import { isDesktopWindow, usePageTabMode } from "../../lib/pageTabs";
import { usePhone } from "../../lib/phone";
import { askToConfirm, ConfirmDialog } from "../../components/ConfirmDialog";
import { Avatar } from "../../components/Avatar";
import { DesktopDownloads, useDesktopDownloads } from "../../components/DesktopDownloads";
import { AboutPanel } from "../../components/Updates";
import { I } from "../../components/Icons";
import { copyText } from "../../components/PageMenu";
import { EmojiPicker } from "../../components/EmojiPicker";
import { MenuDivider, Popover } from "../../components/Popover";
import { toast } from "../../components/Toast";
import type { WorkspaceInvite, WorkspaceMember, WorkspaceMembers, WorkspaceRole, WorkspaceSummary } from "../../../../shared/types";
import { AgentSettingsPanel } from "../agent/AgentSettings";
import { AccountPanel, NotificationsPanel, PreferencesPanel } from "../settings/panels";
import { SettingRow, Switch, TypeToConfirm } from "../settings/controls";
import { InviteHint } from "../sharing/ShareMenu";
import {
  Check,
  PeopleIcon,
  ROLE_INFO,
  WorkspaceIcon,
  membersKey,
  roleLabel,
  useEscapeToClose,
  useWorkspaces,
  workspacesKey,
} from "./common";
import "./workspaces.css";

export type SettingsTab = "account" | "preferences" | "notifications" | "connections" | "general" | "members" | "server" | "import" | "downloads" | "about";

const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$|^[^\s@,;]+@local$/;

type Ws = { id: string | null; name: string; icon: string | null; role: WorkspaceRole; pageViews: boolean; publishing: boolean | null };

const stroke = { fill: "none", stroke: "currentColor", strokeWidth: 1.4, strokeLinecap: "round", strokeLinejoin: "round" } as const;
const BellIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" {...stroke} aria-hidden>
    <path d="M4 7a4 4 0 0 1 8 0v2.5l1.25 2H2.75L4 9.5V7ZM6.5 13.5a1.5 1.5 0 0 0 3 0" />
  </svg>
);
const PlugIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" {...stroke} aria-hidden>
    <path d="M6 2v3M10 2v3M4.5 5h7v2.5a3.5 3.5 0 0 1-7 0V5ZM8 11v3" />
  </svg>
);

/**
 * The Settings dialog, opened on `tab`. (The name is from when it held only the workspace's
 * pages; the workspace menu and "AI agents" still open it by this name.)
 */
export function WorkspaceSettings({ tab: initial, onClose }: { tab: SettingsTab; onClose: () => void }) {
  const boot = useBootstrap().data;
  const autoLogin = useMe().data?.autoLogin;
  const downloads = useDesktopDownloads();
  const { current, id } = useWorkspaces();
  const [tab, setTab] = useState<SettingsTab>(initial);
  const tabMode = usePageTabMode();
  const [search, setSearch] = useState("");
  const backdrop = useEscapeToClose(search ? () => setSearch("") : onClose);
  const phone = usePhone();
  // The desktop menu can request About while Settings is already open.
  useLayoutEffect(() => {
    const about = () => { setTab("about"); setSearch(""); };
    window.addEventListener("literacy:check-updates", about);
    return () => window.removeEventListener("literacy:check-updates", about);
  }, []);
  // A direct link or search can select a tab beyond the visible part of the strip.
  useLayoutEffect(() => {
    if (!search) {
      backdrop.current?.querySelector(".lit-ws-tab.lit-active")?.scrollIntoView({ inline: "center", block: "nearest" });
    }
  }, [tab, search, phone, backdrop, !!boot]);
  if (!boot) return null;

  const ws: Ws = {
    id,
    name: current?.name ?? boot.workspace?.name ?? "",
    icon: current?.icon ?? boot.workspace?.icon ?? null,
    role: boot.role ?? current?.role ?? "member",
    pageViews: current?.pageViews ?? true,
    publishing: current?.publishing ?? null,
  };
  const me = boot.user;
  // Guests can't read the member list.
  const guest = ws.role === "guest";
  const canImport = !guest;
  const canExport = canImport;
  const importLabel = canExport ? "Import & export" : "Import";
  const groups: { label: string; tabs: { id: SettingsTab; label: string; icon: ReactNode }[] }[] = [
    {
      label: "Account",
      tabs: [
        {
          id: "account",
          label: me.name,
          icon: <Avatar user={me} size="xs" className="lit-set-nav-avatar" />,
        },
        { id: "preferences", label: "Preferences", icon: <I.Sliders size={16} /> },
        ...(!onDevice ? [
          { id: "notifications" as const, label: "Notifications", icon: <BellIcon /> },
          { id: "connections" as const, label: "AI agents", icon: <PlugIcon /> },
        ] : []),
      ],
    },
    {
      label: "Workspace",
      tabs: [
        { id: "general", label: "General", icon: <I.Settings size={16} /> },
        ...(guest || onDevice ? [] : [{ id: "members" as const, label: "People", icon: <PeopleIcon size={16} /> }]),
        ...(canImport ? [{ id: "import" as const, label: importLabel, icon: <I.Import size={16} /> }] : []),
      ],
    },
  ];
  const desktop = isDesktopWindow();
  groups.push({ label: "Literacy", tabs: [
    ...(desktop || isMobileApp() ? [{ id: "server" as const, label: canWorkLocally ? "Local or server" : "Server address", icon: <I.Link size={16} /> }] : []),
    ...(downloads ? [{ id: "downloads" as const, label: "Download desktop app", icon: <I.Desktop size={16} /> }] : []),
    { id: "about", label: "About", icon: <I.Info size={16} /> },
  ] });
  // Permission changes can remove the selected tab while Settings is open.
  const shown = groups.some(g => g.tabs.some(t => t.id === tab)) ? tab : "general";
  const terms: Record<SettingsTab, string> = {
    account: "profile preferred name photo avatar " + (autoLogin ? "automatic sign in" : "email log out devices delete account"),
    preferences: "appearance theme dark light calendar start week monday timezone time zone date number format decimal separators open on start empty workspace last visited page" + (tabMode === "on" || tabMode === "off" ? " show page tabs" : ""),
    notifications: "inbox comments mentions replies assignments page invites",
    connections: "api tokens connections mcp",
    general: "workspace name icon delete workspace",
    members: "members guests invites invite link roles",
    server: "change switch connect server address url host endpoint copy" + (canWorkLocally ? " local storage offline this computer device workspaces backups" : ""),
    downloads: "install installer macos windows linux",
    about: "version update check reload build" + (desktop ? " desktop restart" : ""),
    import: "literacy workspace notion markdown csv zip upload pages" + (canExport ? " download" : ""),
  };
  const words = search.trim().toLowerCase().split(/\s+/);
  const results = groups.map(({ label, tabs }) => ({
    label,
    tabs: tabs.filter((t) => {
      const text = `${label} ${t.label} ${terms[t.id]}`.toLowerCase();
      return words.every((word) => text.includes(word));
    }),
  })).filter((g) => g.tabs.length);
  const selectTab = (id: SettingsTab) => {
    if (phone) backdrop.current?.querySelector(".lit-ws-content")?.scrollTo(0, 0);
    setTab(id);
    setSearch("");
  };

  return (
    <div ref={backdrop} className="lit-modal-backdrop lit-ws-backdrop lit-ws-settings-backdrop" onMouseDown={onClose}>
      <div className="lit-modal lit-ws-settings" role="dialog" aria-modal="true" aria-label="Settings" onMouseDown={(e) => e.stopPropagation()}>
        <nav className="lit-ws-nav" aria-label="Settings">
          <input
            className="lit-input lit-settings-search"
            type="search"
            aria-label="Search settings"
            placeholder="Search settings"
            enterKeyHint={phone ? "search" : undefined}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && results.length) {
                if (phone) e.currentTarget.blur();
                selectTab(results[0].tabs[0].id);
              }
            }}
          />
          {!results.length && <span role="status">No matching settings</span>}
          <div className="lit-settings-tabs" role="tablist" aria-label="Settings" aria-orientation={phone ? "horizontal" : "vertical"}>
            {results.map((g) => (
              <div key={g.label} className="lit-ws-nav-section">
                <div className="lit-ws-nav-group">{g.label}</div>
                <div className="lit-ws-tabs">
                  {g.tabs.map((t) => (
                    <button
                      key={t.id}
                      id={`lit-ws-tab-${t.id}`}
                      role="tab"
                      aria-selected={shown === t.id}
                      aria-controls="lit-ws-panel"
                      className={`lit-ws-tab ${shown === t.id ? "lit-active" : ""}`}
                      onClick={() => selectTab(t.id)}
                    >
                      {t.icon}
                      <span className="lit-ws-tab-label">{t.label}</span>
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </nav>
        <div className="lit-ws-content" id="lit-ws-panel" role="tabpanel" aria-label={groups.flatMap((g) => g.tabs).find((t) => t.id === shown)?.label}>
          <button className="lit-icon-btn lit-ws-close" title="Close" aria-label="Close" onClick={onClose}>
            <I.Close size={16} />
          </button>
          <div className="lit-ws-page" data-tab={shown}>
            {shown === "account" ? (
              <AccountPanel user={me} uploads={boot.uploads} autoLogin={autoLogin} />
            ) : shown === "preferences" ? (
              <PreferencesPanel />
            ) : shown === "notifications" ? (
              <NotificationsPanel />
            ) : shown === "connections" ? (
              <AgentSettingsPanel />
            ) : shown === "server" ? (
              <ServerAddress canExport={canExport} />
            ) : shown === "about" ? (
              <AboutPanel onDownload={downloads ? () => selectTab("downloads") : undefined} />
            ) : shown === "downloads" ? (
              <DesktopDownloads inSettings />
            ) : shown === "import" ? (
              <>
                <h2 className="lit-ws-title">{importLabel}</h2>
                <ImportPanel onClose={onClose} />
                {canExport && <WorkspaceExport name={ws.name} />}
              </>
            ) : shown === "general" ? (
              <General key={ws.id ?? ""} ws={ws} boot={boot} onClose={onClose} />
            ) : ws.id ? (
              <Members key={ws.id} wsId={ws.id} wsName={ws.name} focusInvite={initial === "members"} />
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

async function copyServerUrl() {
  try {
    await copyText(location.origin);
    toast("Server URL copied");
  } catch {
    toast(`Couldn’t copy the server URL. Share ${location.origin}`);
  }
}

function ServerAddress({ canExport }: { canExport: boolean }) {
  if (canWorkLocally) return <>
    <h2 className="lit-ws-title">Local or server</h2>
    <SettingRow label="On this computer" description="Work offline without an account. Your pages stay on this computer.">
      {onDevice ? <span className="lit-ws-help">Current</span> :
        <button type="button" className="lit-btn lit-ws-btn" data-change-server="local">Work on this computer…</button>}
    </SettingRow>
    <SettingRow label={onDevice ? "Server" : "Current server"}
      description={onDevice ? "Share pages and work across devices." : <bdi dir="ltr">{location.origin}</bdi>}>
      {!onDevice && <button type="button" className="lit-btn lit-ws-btn" onClick={() => void copyServerUrl()}>Copy server URL</button>}
      <button type="button" className="lit-btn lit-ws-btn" data-change-server="server">
        {onDevice ? "Connect to a server…" : "Change server…"}
      </button>
    </SettingRow>
    <p className="lit-ws-note">Switching doesn’t move or sync pages.{canExport && " Use Import & export to copy a workspace between locations."}</p>
    {onDevice && <p className="lit-ws-note">Open Literacy → Local Backups in the app menu to see the last backup, choose a folder or change the storage limit.</p>}
  </>;
  const canChange = isMobileApp() || document.documentElement.hasAttribute("data-change-server");
  return (
    <>
      <h2 className="lit-ws-title">Server address</h2>
      <label className="lit-ws-field">
        <span className="lit-ws-label">Current server</span>
        <input className="lit-input lit-ws-input" dir="ltr" readOnly value={location.origin} onFocus={e => e.target.select()} />
      </label>
      <div className="lit-ws-actions" style={{ flexWrap: "wrap" }}>
        {canChange && <button type="button" className="lit-btn lit-ws-btn" data-change-server onClick={isMobileApp() ? () => {
          if (hasPendingSaves(true)) return toast("Wait for your edits to sync before changing servers.");
          location.assign("/auth/mobile/settings");
        } : undefined}>Change server…</button>}
        <button type="button" className="lit-btn lit-ws-btn" onClick={() => void copyServerUrl()}>Copy server URL</button>
      </div>
      <p className="lit-ws-note">
        {isMobileApp() ? "You can reconnect to this server later." : canChange ? "Your workspace stays open until the new server connects." : "Choose Literacy → Change Server… in the app menu."}
      </p>
    </>
  );
}

// ---------- General ----------

function WorkspaceExport({ name }: { name: string }) {
  const [busy, setBusy] = useState(false);
  async function download() {
    setBusy(true);
    try {
      const res = await fetch("/api/export", { method: "POST", headers: workspaceHeaders() });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || "Could not export workspace.");
      const a = document.createElement("a");
      a.download = (name.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim() || "Workspace") + ".literacy";
      a.href = URL.createObjectURL(await res.blob());
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="lit-ws-section">
      <SettingRow label="Export workspace" description={
        "Save the pages you can read, including private pages, databases, files, comments, available history and Trash. " +
        "Keep the file private. It’s unencrypted."
      }>
        <button className="lit-btn lit-ws-btn" disabled={busy} onClick={download}>
          {busy ? "Preparing file…" : "Download .literacy"}
        </button>
      </SettingRow>
    </div>
  );
}

function General({ ws, boot, onClose }: { ws: Ws; boot: Bootstrap; onClose: () => void }) {
  const { workspaces } = boot;
  const owner = ws.role === "owner";
  const [name, setName] = useState(ws.name);
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const iconBtn = useRef<HTMLButtonElement>(null);
  // Owners see Leave only when another owner stays behind.
  const { data: people } = useQuery({
    queryKey: membersKey(ws.id ?? ""),
    queryFn: () => api<WorkspaceMembers>(`workspaces/${ws.id}/members`),
    enabled: owner && !!ws.id,
  });
  const owners = people?.members.filter((m) => m.role === "owner").length ?? 0;
  const canLeave = !!ws.id && (!owner || owners > 1);
  const canDelete = boot.canDeleteWorkspace && !!ws.id && owner;

  const nextName = name.trim();
  const canSave = owner && !!ws.id && nextName !== ws.name && !!nextName && !busy;

  const patch = async (body: { name?: string; icon?: string | null; pageViews?: boolean; publishing?: boolean }) => {
    setBusy(true);
    try {
      const saved = await api<WorkspaceSummary>(`workspaces/${ws.id}`, { method: "PATCH", body });
      // Show it at once; the refetch brings the rest.
      queryClient.setQueryData<WorkspaceSummary[]>(workspacesKey, (l) => l?.map((w) => (w.id === saved.id ? { ...w, name: saved.name, icon: saved.icon, pageViews: saved.pageViews, publishing: saved.publishing } : w)));
      if (body.publishing !== undefined) queryClient.invalidateQueries({ queryKey: ["sharing"] });
      if (body.pageViews !== undefined) queryClient.invalidateQueries({ queryKey: ["page-views"] });
      queryClient.setQueryData<Bootstrap>(keys.bootstrap, (b) =>
        b?.workspace?.id === saved.id ? { ...b, workspace: { ...b.workspace, name: saved.name, icon: saved.icon } } : b,
      );
      if (body.name !== undefined) setName(saved.name);
      queryClient.invalidateQueries({ queryKey: keys.bootstrap });
      queryClient.invalidateQueries({ queryKey: workspacesKey });
      toast("Workspace updated");
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const save = (e: FormEvent) => {
    e.preventDefault();
    if (canSave) void patch({ name: nextName });
  };

  /** The workspace is gone for me (left or deleted): show another one. */
  const moveOn = (message: string) => {
    const others = (queryClient.getQueryData<WorkspaceSummary[]>(workspacesKey) ?? workspaces ?? []).filter((w) => w.id !== ws.id);
    onClose();
    toast(message);
    // No workspace left: the server can provide a new one or require an invitation.
    if (others[0]) switchWorkspace(others[0].id);
    else queryClient.resetQueries();
  };

  const leave = async () => {
    if (!ws.id) return;
    if (!await askToConfirm({ message: `Leave ${ws.name}? You will lose access to its pages unless someone invites you again.`, confirmLabel: "Leave workspace" })) return;
    try {
      await api(`workspaces/${ws.id}/leave`, { method: "POST" });
    } catch (err) {
      toast((err as Error).message);
      return;
    }
    moveOn(`You left ${ws.name}`);
  };

  const remove = async (typed: string) => {
    await api(`workspaces/${ws.id}`, { method: "DELETE", body: { confirm: typed } });
    setDeleting(false);
    moveOn(`${ws.name} was deleted`);
  };

  return (
    <>
      <form className="lit-ws-section" onSubmit={save}>
        <h2 className="lit-ws-title">Workspace settings</h2>
        <div className="lit-ws-field">
          <label className="lit-ws-label" htmlFor="lit-ws-name">
            Name
          </label>
          <div className="lit-ws-add-row lit-ws-name-row">
            <input
              id="lit-ws-name"
              name="workspace-name"
              className="lit-input lit-ws-input"
              value={name}
              readOnly={!owner}
              autoComplete="off"
              onChange={(e) => setName(e.target.value)}
            />
            {owner && (
              <button type="submit" className="lit-btn lit-btn-primary lit-ws-btn" disabled={!canSave}>
                Update
              </button>
            )}
          </div>
          <div className="lit-ws-help">Choose a name you’ll recognize, like Personal or Work.</div>
        </div>
        <div className="lit-ws-field">
          <span className="lit-ws-label" id="lit-ws-icon-label">
            Icon
          </span>
          <div className="lit-ws-icon-row">
            <button
              type="button"
              ref={iconBtn}
              className="lit-ws-icon-pick"
              aria-labelledby="lit-ws-icon-label"
              aria-haspopup="dialog"
              title={owner ? "Change icon" : undefined}
              disabled={!owner || !ws.id}
              onClick={() => setPicking(true)}
            >
              <WorkspaceIcon name={name || ws.name} icon={ws.icon} size="lg" />
            </button>
          </div>
          <div className="lit-ws-help">Pick an emoji. It shows in the sidebar. Without one, the first letter of the name is used.</div>
        </div>
        {!onDevice && <SettingRow id="workspace-page-views" label="Page views"
          description={!ws.pageViews
            ? "Off. Nobody sees who viewed a page, and no views are kept."
            : "Members see who viewed a page and when, on the avatars at the top of the page. Turning this off deletes the views kept so far."}>
          <Switch label="Page views" checked={ws.pageViews} disabled={!owner || busy}
            onChange={(v) => void patch({ pageViews: v })} />
        </SettingRow>}
        {!onDevice && ws.publishing !== null && <SettingRow id="workspace-publishing" label="Publishing"
          description={ws.publishing
            ? "Members with full access to a page can publish it to the web, where anyone with the link can read it. Turning this off unpublishes every page in the workspace."
            : "Off. No page in this workspace can be published."}>
          <Switch label="Publishing" checked={ws.publishing} disabled={!owner || busy}
            onChange={(v) => void patch({ publishing: v })} />
        </SettingRow>}
        {!owner && <div className="lit-ws-note">Only workspace owners can change these settings.</div>}
      </form>
      {owner && picking && iconBtn.current && (
        <Popover anchor={iconBtn.current} onClose={() => setPicking(false)} width={352} className="lit-ws-icon-popover">
          <EmojiPicker
            onPick={(emoji) => {
              setPicking(false);
              if (emoji !== ws.icon) void patch({ icon: emoji });
            }}
            onRemove={
              ws.icon
                ? () => {
                    setPicking(false);
                    void patch({ icon: null });
                  }
                : undefined
            }
          />
        </Popover>
      )}
      {(canLeave || canDelete) && (
        <div className="lit-ws-section">
          <h3 className="lit-ws-subtitle lit-ws-danger-title">Danger zone</h3>
          {canLeave && (
            <div className="lit-ws-danger-row">
              <div className="lit-ws-danger-text">
                <div>Leave this workspace</div>
                <div className="lit-ws-help">You will lose access to its pages unless someone invites you again.</div>
              </div>
              <button type="button" className="lit-btn lit-btn-danger lit-ws-btn" onClick={() => void leave()}>
                Leave workspace
              </button>
            </div>
          )}
          {canDelete && (
            <div className="lit-ws-danger-row">
              <div className="lit-ws-danger-text">
                <div>Delete entire workspace</div>
                <div className="lit-ws-help">Permanently delete every page, file and member list of this workspace.</div>
              </div>
              <button type="button" className="lit-btn lit-btn-danger lit-ws-btn" onClick={() => setDeleting(true)}>
                Delete entire workspace
              </button>
            </div>
          )}
        </div>
      )}
      {canDelete && deleting && (
        <TypeToConfirm
          title="Delete this entire workspace permanently?"
          body={`This action cannot be undone. This will permanently delete the workspace, including all pages and files, for everyone in it.`}
          expect={ws.name}
          prompt={
            <>
              Please type in the name of the workspace, <b>{ws.name}</b>, to confirm.
            </>
          }
          action="Permanently delete workspace"
          onConfirm={remove}
          onClose={() => setDeleting(false)}
        />
      )}
    </>
  );
}

// ---------- People ----------

type InviteLink = { enabled: boolean; url: string | null };
const inviteLinkKey = (id: string) => ["workspace-invite-link", id] as const;

/** Workspace owners can copy the invite link or turn it off. */
function InviteLinkRow({ wsId }: { wsId: string }) {
  const { data } = useQuery({ queryKey: inviteLinkKey(wsId), queryFn: () => api<InviteLink>(`workspaces/${wsId}/invite-link`), refetchOnMount: "always" });
  if (!data) return null;
  const toggle = async (enabled: boolean) => {
    try {
      queryClient.setQueryData(inviteLinkKey(wsId), await api<InviteLink>(`workspaces/${wsId}/invite-link`, { method: "PUT", body: { enabled } }));
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const copy = async () => {
    if (!data.url) return;
    try {
      await navigator.clipboard.writeText(data.url);
      toast("Invite link copied");
    } catch {
      toast("Could not copy. Select the link and copy it by hand.");
    }
  };
  return (
    <div className="lit-ws-section lit-ws-link">
      <div className="lit-set-row" data-setting="invite-link">
        <div className="lit-set-row-text">
          <div className="lit-set-row-label">Invite link to add members</div>
          <div className="lit-set-row-desc">
            Anyone allowed to sign in to this server can use the link to join as a member. Turn it off and on again to make a new link.
          </div>
        </div>
        <div className="lit-set-row-control">
          {data.enabled && (
            <button type="button" className="lit-btn lit-ws-btn lit-ws-link-copy" onClick={() => void copy()}>
              Copy link
            </button>
          )}
          <Switch label="Invite link" checked={data.enabled} onChange={(v) => void toggle(v)} />
        </div>
      </div>
      {data.enabled && data.url && (
        <input className="lit-input lit-ws-link-url" readOnly value={data.url} aria-label="Invite link" onFocus={(e) => e.currentTarget.select()} />
      )}
    </div>
  );
}

function Members({ wsId, wsName, focusInvite }: { wsId: string; wsName: string; focusInvite: boolean }) {
  const { data, error } = useQuery({
    queryKey: membersKey(wsId),
    queryFn: () => api<WorkspaceMembers>(`workspaces/${wsId}/members`),
    // Refresh pending invitations and membership whenever People opens.
    refetchOnMount: "always",
  });
  const canManage = !!data?.canManage;
  const [list, setList] = useState<"members" | "guests">("members");
  const [query, setQuery] = useState("");

  /** Apply a change; the server answers with the new list. */
  const run = async (fn: () => Promise<WorkspaceMembers>, done?: string) => {
    try {
      const next = await fn();
      queryClient.setQueryData(membersKey(wsId), next);
      queryClient.invalidateQueries({ queryKey: workspacesKey });
      queryClient.invalidateQueries({ queryKey: keys.bootstrap });
      if (done) toast(done);
      return true;
    } catch (e) {
      toast((e as Error).message);
      return false;
    }
  };

  const base = `workspaces/${encodeURIComponent(wsId)}`;
  const invite = async (emails: string[], role: WorkspaceRole) => {
    const who = emails.length === 1 ? emails[0] : `${emails.length} people`;
    const ok = await run(
      () => api<WorkspaceMembers>(`${base}/invites`, { body: { emails, role, confirmOwner: role === "owner" } }),
      `Invited ${who}. No email sent.`,
    );
    // Show where the invited people landed.
    if (ok) {
      setList(role === "guest" ? "guests" : "members");
      setQuery("");
    }
    return ok;
  };
  const setRole = (m: WorkspaceMember, role: WorkspaceRole) =>
    run(() => api<WorkspaceMembers>(`${base}/members/${encodeURIComponent(m.id)}`, { method: "PATCH", body: { role } }));
  const remove = (m: WorkspaceMember) =>
    run(() => api<WorkspaceMembers>(`${base}/members/${encodeURIComponent(m.id)}`, { method: "DELETE" }), `Removed ${m.name} from ${wsName}`);
  const cancel = (inv: WorkspaceInvite) =>
    run(() => api<WorkspaceMembers>(`${base}/invites`, { method: "DELETE", body: { email: inv.email } }), `Canceled the invite for ${inv.email}`);

  const isGuest = (role: WorkspaceRole) => role === "guest";
  const counts = useMemo(() => {
    // An existing member can also have a pending invitation to become an owner.
    const members = new Set<string>();
    const guests = new Set<string>();
    for (const person of [...(data?.members ?? []), ...(data?.invites ?? [])]) {
      (isGuest(person.role) ? guests : members).add(person.email);
    }
    return { members: members.size, guests: guests.size };
  }, [data]);
  const needle = query.trim().toLowerCase();
  const inList = (role: WorkspaceRole) => isGuest(role) === (list === "guests");
  const members = (data?.members ?? []).filter((m) => inList(m.role) && (!needle || m.name.toLowerCase().includes(needle) || m.email.toLowerCase().includes(needle)));
  const invites = (data?.invites ?? []).filter((i) => inList(i.role) && (!needle || i.email.includes(needle)));

  return (
    <>
      <h2 className="lit-ws-title">People</h2>
      {canManage && <InviteLinkRow wsId={wsId} />}
      {canManage && <InviteBox wsName={wsName} onInvite={invite} autoFocus={focusInvite} />}
      {!data ? (
        <div className="lit-ws-loading">{error ? (error as Error).message : "Loading…"}</div>
      ) : (
        <>
          <div className="lit-ws-people-bar">
            <div className="lit-ws-people-tabs" role="tablist" aria-label="People">
              {(["members", "guests"] as const).map((t) => (
                <button
                  key={t}
                  type="button"
                  role="tab"
                  aria-selected={list === t}
                  className={`lit-ws-people-tab ${list === t ? "lit-active" : ""}`}
                  data-list={t}
                  onClick={() => setList(t)}
                >
                  {t === "members" ? "Members" : "Guests"} <span className="lit-ws-people-count">{counts[t]}</span>
                </button>
              ))}
            </div>
            <label className="lit-ws-people-search">
              <I.Search size={14} />
              <input name="people-search" placeholder="Search by name or email" aria-label="Search people" autoComplete="off" value={query} onChange={(e) => setQuery(e.target.value)} />
            </label>
          </div>
          <div className="lit-ws-people" aria-label={list === "members" ? "Members of this workspace" : "Guests of this workspace"}>
            <div className="lit-ws-people-head">
              <span>User</span>
              <span className="lit-ws-people-role">Role</span>
              <span className="lit-ws-row-end" />
            </div>
            {members.map((m) => (
              <MemberRow key={m.id} member={m} canManage={canManage} onRole={(r) => void setRole(m, r)} onRemove={() => void remove(m)} />
            ))}
            {invites.map((inv) => (
              <div key={inv.email} className="lit-ws-row lit-ws-invite" data-email={inv.email}>
                <span className="lit-ws-person">
                  <span className="lit-avatar lit-ws-avatar lit-ws-avatar-email" aria-hidden>
                    @
                  </span>
                  <span className="lit-ws-who">
                    <span className="lit-ws-name">
                      {inv.email}
                      <span className="lit-ws-tag">Invited</span>
                    </span>
                    <span className="lit-ws-sub">Waiting for them to accept</span>
                  </span>
                </span>
                <span className="lit-ws-role-cell">
                  <span className="lit-ws-role-text">{roleLabel(inv.role)}</span>
                </span>
                <span className="lit-ws-row-end">
                  {canManage && (
                    <button className="lit-icon-btn lit-ws-invite-cancel" title="Cancel invite" aria-label={`Cancel the invite for ${inv.email}`} onClick={() => void cancel(inv)}>
                      <I.Close size={12} />
                    </button>
                  )}
                </span>
              </div>
            ))}
            {!members.length && !invites.length && (
              <div className="lit-ws-people-empty">
                {needle ? "No results" : list === "guests" ? "No guests yet. Guests only see the pages shared with them." : "No members yet."}
              </div>
            )}
          </div>
        </>
      )}
    </>
  );
}

function InviteBox({ wsName, onInvite, autoFocus }: {
  wsName: string;
  onInvite: (emails: string[], role: WorkspaceRole) => Promise<boolean>;
  autoFocus: boolean;
}) {
  const [text, setText] = useState("");
  const [role, setRole] = useState<WorkspaceRole>("member");
  const [ownerEmails, setOwnerEmails] = useState<string[] | null>(null);
  const [menu, setMenu] = useState(false);
  const [busy, setBusy] = useState(false);
  const roleBtn = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);

  const send = async (emails: string[], selected: WorkspaceRole) => {
    setBusy(true);
    const ok = await onInvite(emails, selected);
    setBusy(false);
    setOwnerEmails(null);
    if (ok) {
      setText("");
      if (selected === "owner") setRole("member");
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const emails = [...new Set(text.split(/[,;\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean))];
    if (!emails.length || busy || ownerEmails) return;
    const bad = emails.find((x) => !EMAIL_RE.test(x));
    if (bad) return toast(`"${bad}" is not an email address`);
    if (role === "owner") setOwnerEmails(emails);
    else void send(emails, role);
  };

  return (
    <form className="lit-ws-section lit-ws-add" onSubmit={submit}>
      <h3 className="lit-ws-subtitle">Add members</h3>
      <div className="lit-ws-add-row">
        <input
          ref={input}
          disabled={busy}
          name="invite-emails"
          className="lit-input lit-ws-input"
          placeholder="Emails, separated by commas"
          aria-label="Emails to invite"
          autoComplete="off"
          autoFocus={autoFocus}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <button type="button" ref={roleBtn} disabled={busy} className="lit-ws-dropdown lit-ws-invite-role" aria-haspopup="menu" onClick={() => setMenu(true)}>
          {roleLabel(role)} <I.ChevronDown size={10} />
        </button>
        <button type="submit" className="lit-btn lit-btn-primary lit-ws-btn" disabled={!text.trim() || busy}>
          Invite
        </button>
      </div>
      <div className="lit-ws-help">
        People sign in with the invited address and accept or decline in Inbox.
        {role === "guest" && " Guests only see pages shared with them."}
        <div>
          {/* An address-based invitation should never give guests a reusable member link. */}
          <InviteHint link="server URL" />{" "}
          <button type="button" className="lit-text-btn" onClick={() => void copyServerUrl()}>Copy server URL</button>
        </div>
      </div>
      {menu && roleBtn.current && (
        <RoleMenu
          anchor={roleBtn.current}
          value={role}
          onPick={(r) => {
            setMenu(false);
            setRole(r);
          }}
          onClose={() => setMenu(false)}
        />
      )}
      {ownerEmails && (
        <ConfirmDialog
          message={`Invite ${ownerEmails.join(", ")} to “${wsName}” as ${ownerEmails.length === 1 ? "a workspace owner" : "workspace owners"}? Owners can remove other owners, including you, and delete the workspace.`}
          confirmLabel={ownerEmails.length === 1 ? "Invite as owner" : "Invite as owners"}
          focusCancel
          busy={busy}
          onConfirm={() => void send(ownerEmails, "owner")}
          onCancel={() => {
            if (busy) return;
            setOwnerEmails(null);
            input.current?.focus();
          }}
        />
      )}
    </form>
  );
}

function MemberRow({
  member: m,
  canManage,
  onRole,
  onRemove,
}: {
  member: WorkspaceMember;
  canManage: boolean;
  onRole: (r: WorkspaceRole) => void;
  onRemove: () => void;
}) {
  const btn = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <div className="lit-ws-row lit-ws-member" data-user-id={m.id}>
      <span className="lit-ws-person">
<Avatar user={m} size="md" className="lit-ws-avatar" />
        <span className="lit-ws-who">
          <span className="lit-ws-name">
            {m.name}
            {m.you && <span className="lit-ws-you"> (You)</span>}
          </span>
          <span className="lit-ws-sub">{m.email}</span>
        </span>
      </span>
      <span className="lit-ws-role-cell">
        {canManage ? (
          <button ref={btn} className="lit-ws-dropdown lit-ws-role" aria-haspopup="menu" onClick={() => setOpen(true)}>
            {roleLabel(m.role)} <I.ChevronDown size={10} />
          </button>
        ) : (
          <span className="lit-ws-role-text">{roleLabel(m.role)}</span>
        )}
      </span>
      <span className="lit-ws-row-end" />
      {canManage && open && btn.current && (
        <RoleMenu
          anchor={btn.current}
          value={m.role}
          // Leaving is in General; the menu doesn't remove you.
          onRemove={m.you ? undefined : onRemove}
          onPick={(r) => {
            setOpen(false);
            if (r !== m.role) onRole(r);
          }}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}

function RoleMenu({
  anchor,
  value,
  onPick,
  onRemove,
  onClose,
}: {
  anchor: HTMLElement;
  value: WorkspaceRole;
  onPick: (r: WorkspaceRole) => void;
  onRemove?: () => void;
  onClose: () => void;
}) {
  return (
    <Popover anchor={anchor} onClose={onClose} placement="bottom-end" width={300} className="lit-ws-role-menu">
      {ROLE_INFO.map((r) => (
        <button
          key={r.role}
          className={`lit-menu-item lit-ws-role-option ${r.role === value ? "lit-active" : ""}`}
          aria-current={r.role === value || undefined}
          onClick={() => onPick(r.role)}
        >
          <span className="lit-ws-who">
            <span className="lit-ws-name">{r.label}</span>
            <span className="lit-ws-sub lit-ws-wrap">{r.description}</span>
          </span>
          {r.role === value && <Check />}
        </button>
      ))}
      {onRemove && (
        <>
          <MenuDivider />
          <button
            className="lit-menu-item lit-danger lit-ws-remove"
            onClick={() => {
              onClose();
              onRemove();
            }}
          >
            <span className="lit-menu-label">Remove from workspace</span>
          </button>
        </>
      )}
    </Popover>
  );
}
