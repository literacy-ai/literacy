// Following links across workspaces, and the screen for someone with no workspace left.
import { lazy, Suspense, useEffect } from "react";
import { ApiError, logout, useMe, switchWorkspace, usePage, type Bootstrap } from "../../lib/api";
import { WorkspaceInvitations, useWorkspaceInvitations } from "../inbox/WorkspaceInvitations";

/**
 * Opening a link to a page in another workspace the user belongs to switches the tab to that
 * workspace (and stays on the page). A page that is only shared with them, in a workspace
 * they are not part of, opens as a shared page in the current one.
 */
export function useFollowPageWorkspace(pageId: string | null, boot: Bootstrap | undefined): boolean {
  const detail = usePage(pageId);
  const pageWs = detail.data?.page.id === pageId ? detail.data?.page.workspaceId : undefined;
  const current = boot?.workspace?.id;
  const known = !!pageWs && !!boot?.workspaces?.some((w) => w.id === pageWs);
  const switching = !!pageWs && !!current && pageWs !== current && known;
  useEffect(() => {
    if (switching) switchWorkspace(pageWs!, true);
  }, [switching, pageWs]);
  // True while the tab moves to the page's workspace: the page waits, so its editor doesn't
  // connect in the old workspace and get torn down a moment later.
  return switching;
}

/** The server answered that this person is in no workspace (and may not create one). */
export function isNoWorkspace(e: unknown): e is ApiError {
  return e instanceof ApiError && e.status === 403 && (e.code === "no_workspace" || /not in any workspace/i.test(e.message));
}

const AccountPanel = lazy(() => import("../settings/panels").then(m => ({ default: m.AccountPanel })));

export function NoWorkspace({ message }: { message: string }) {
  const removed = !!message && /were removed from/i.test(message);
  const { user, autoLogin } = useMe().data ?? {};
  const invitations = useWorkspaceInvitations();
  return (
    <div className="lit-ws-none">
      <div className="lit-ws-none-card">
        {invitations.data?.length ? <h1>Inbox</h1> : !invitations.isLoading && <>
          <h1>No workspace yet</h1>
          <p>{removed ? message : "You are not in any workspace. Ask someone to invite you."}</p>
        </>}
        <WorkspaceInvitations invitations={invitations} noWorkspace />
        {user && !autoLogin && (
          <Suspense fallback={null}>
            <div className="lit-ws-none-account">
              <AccountPanel user={user} uploads securityOnly />
            </div>
          </Suspense>
        )}
        {!autoLogin && <button className="lit-btn" onClick={logout}>Log out</button>}
      </div>
    </div>
  );
}
