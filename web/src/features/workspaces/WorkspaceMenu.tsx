// Workspace and account menu in the sidebar footer:
// the current workspace with Settings and Invite members, the user's workspaces to switch
// between, New workspace, then the account items the sidebar passes in (appearance, log out).
import { useEffect, useState, type ReactNode } from "react";
import { canWorkLocally, onDevice, switchWorkspace, useBootstrap } from "../../lib/api";
import { Avatar } from "../../components/Avatar";
import { I } from "../../components/Icons";
import { MenuDivider, MenuItem, Popover } from "../../components/Popover";
import { useEscapeToClose, Check, PersonPlusIcon, WorkspaceIcon, useWorkspaces } from "./common";
import type { WorkspaceSettings, SettingsTab } from "./WorkspaceSettings";
import { NewWorkspaceDialog } from "./NewWorkspaceDialog";
import "./workspaces.css";
import "./workspaceMenu.css";

/** A dialog the menu opens. It outlives the menu, so the sidebar keeps it. */
export type WorkspaceDialogState = { kind: "settings"; tab: SettingsTab } | { kind: "create" };

export function WorkspaceMenu({
  anchor,
  onClose,
  onDialog,
  children,
}: {
  anchor: HTMLElement;
  onClose: () => void;
  onDialog: (d: WorkspaceDialogState) => void;
  /** Preferences, support and sign-out actions below the workspace list. */
  children: ReactNode;
}) {
  const boot = useBootstrap().data;
  const { list, current, id } = useWorkspaces();
  if (!boot) return null;
  const name = current?.name ?? boot.workspace?.name ?? `${boot.user.name.split(" ")[0]}'s Literacy`;
  const icon = current?.icon ?? boot.workspace?.icon ?? null;
  const members = current?.members ?? boot.users.length;
  const canSwitch = list.length > 1;
  const canInvite = !onDevice && boot.invites && boot.role === "owner";
  const canCreate = !!boot.canCreateWorkspace;
  const open = (d: WorkspaceDialogState) => {
    onClose();
    onDialog(d);
  };

  return (
    <Popover anchor={anchor} onClose={onClose} toggleOnAnchorClick focusMenu width={300} className="lit-ws-menu">
      <div className="lit-ws-head">
        <div className="lit-ws-head-row">
          <WorkspaceIcon name={name} icon={icon} size="lg" />
          <div className="lit-ws-head-text">
            <div className="lit-ws-head-name" dir="auto">{name}</div>
            <div className="lit-ws-head-sub">
              {onDevice ? "On this computer" : boot.role === "guest" ? "Guest" : `${members} member${members === 1 ? "" : "s"}`}
            </div>
          </div>
        </div>
      </div>
      <div className="lit-ws-actions">
        <MenuItem icon={<I.Settings size={18} />} label="Settings" onClick={() => open({ kind: "settings", tab: "general" })} />
        {canInvite && (
          <MenuItem icon={<PersonPlusIcon size={18} />} label="Invite members" onClick={() => open({ kind: "settings", tab: "members" })} />
        )}
      </div>
      <MenuDivider />
      <div className="lit-account-user">
        <Avatar user={boot.user} size={24} />
        <div className="lit-ws-head-text">
          <div className="lit-account-name" dir="auto">{boot.user.name}</div>
          {!onDevice && <div className="lit-ws-email">{boot.user.email}</div>}
        </div>
      </div>
      {canSwitch && (
        <div className="lit-ws-list" role="group" aria-label="Workspaces">
          {list.map((w) => {
            const isCurrent = w.id === id;
            return (
              <button
                key={w.id}
                className={`lit-menu-item lit-ws-item ${isCurrent ? "lit-ws-current" : ""}`}
                data-workspace-id={w.id}
                aria-current={isCurrent || undefined}
                onClick={() => {
                  onClose();
                  if (!isCurrent) switchWorkspace(w.id);
                }}
              >
                <WorkspaceIcon name={w.name} icon={w.icon} size="sm" />
                <span className="lit-ws-item-name" dir="auto">{w.name}</span>
                {w.role === "guest" && <span className="lit-ws-guest">Guest</span>}
                <span className="lit-ws-item-end">
                  {!onDevice && !isCurrent && w.unread > 0 && (
                    <span className="lit-ws-unread" title={`${w.unread} unread`}>
                      {w.unread > 99 ? "99+" : w.unread}
                    </span>
                  )}
                  {isCurrent && <Check />}
                </span>
              </button>
            );
          })}
        </div>
      )}
      {canCreate && (
        <button className="lit-menu-item lit-ws-new" onClick={() => open({ kind: "create" })}>
          <span className="lit-ws-new-icon">
            <I.Plus size={14} />
          </span>
          <span className="lit-menu-label">New workspace</span>
        </button>
      )}
      {(canSwitch || canCreate) && <MenuDivider />}
      {canWorkLocally && (
        <button className="lit-menu-item" data-change-server={onDevice ? "server" : "local"} onClick={onClose}>
          <span className="lit-menu-icon">{onDevice ? <I.Server size={16} /> : <I.Desktop size={16} />}</span>
          <span className="lit-menu-label">{onDevice ? "Connect to a server…" : "Work on this computer…"}</span>
        </button>
      )}
      {children}
    </Popover>
  );
}

/** The dialog the menu asked for. */
export function WorkspaceDialog({ dialog, onClose }: { dialog: WorkspaceDialogState; onClose: () => void }) {
  if (dialog.kind === "create") return <NewWorkspaceDialog onClose={onClose} />;
  return <SettingsDialog tab={dialog.tab} onClose={onClose} />;
}

// Keep Settings off the editor startup path. A failed download can be retried
// by reopening the dialog without reloading a page with unsaved edits.
let loadedSettings: typeof WorkspaceSettings | null = null;
function SettingsDialog({ tab, onClose }: { tab: SettingsTab; onClose: () => void }) {
  const [Panel, setPanel] = useState(() => loadedSettings);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (Panel) return;
    let active = true;
    import("./WorkspaceSettings").then(
      (m) => {
        loadedSettings = m.WorkspaceSettings;
        if (active) setPanel(() => m.WorkspaceSettings);
      },
      () => { if (active) setFailed(true); },
    );
    return () => { active = false; };
  }, [Panel]);
  if (Panel) return <Panel tab={tab} onClose={onClose} />;
  return <SettingsLoading failed={failed} onClose={onClose} />;
}

function SettingsLoading({ failed, onClose }: { failed: boolean; onClose: () => void }) {
  const backdrop = useEscapeToClose(onClose);
  return (
    <div ref={backdrop} className="lit-modal-backdrop" onMouseDown={onClose}>
      <div className="lit-confirm" role="status" onMouseDown={e => e.stopPropagation()}>
        {failed ? "Couldn’t load Settings. Check your connection and try again." : "Loading Settings…"}
        <button className="lit-ghost-btn" onClick={onClose}>Close</button>
      </div>
    </div>
  );
}
