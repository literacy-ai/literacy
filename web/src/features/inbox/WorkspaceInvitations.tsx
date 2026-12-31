import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { IncomingWorkspaceInvite } from "../../../../shared/types";
import { api, ApiError, keys, queryClient, switchWorkspace } from "../../lib/api";
import { toast } from "../../components/Toast";
import { roleLabel, workspacesKey } from "../workspaces/common";
import "./inbox.css";

// These need a decision, so workspace filters, mark-all and archive never hide them.
const invitationsKey = ["workspace-invitations"] as const;

export function useWorkspaceInvitations() {
  return useQuery({
    queryKey: invitationsKey,
    queryFn: () => api<IncomingWorkspaceInvite[]>("workspace-invitations"),
    refetchOnWindowFocus: true,
  });
}

export function WorkspaceInvitations({ invitations, noWorkspace = false }: {
  invitations: ReturnType<typeof useWorkspaceInvitations>;
  noWorkspace?: boolean;
}) {
  const { data, isError, refetch } = invitations;
  if (isError && !data) {
    return <button className="lit-btn lit-btn-sm" onClick={() => void refetch()}>Retry loading workspace invitations</button>;
  }
  if (!data?.length) return null;
  return (
    <section className="lit-workspace-invitations" aria-label="Workspace invitations">
      <h2>Workspace invitations</h2>
      {data.map(invite => <Invitation key={invite.id} invite={invite} noWorkspace={noWorkspace} />)}
    </section>
  );
}

function Invitation({ invite, noWorkspace }: { invite: IncomingWorkspaceInvite; noWorkspace: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function answer(action: "accept" | "decline") {
    setBusy(true);
    setError("");
    try {
      await api(`workspace-invitations/${invite.id}`, { body: { action } });
      queryClient.setQueryData<IncomingWorkspaceInvite[]>(invitationsKey, list => list?.filter(i => i.id !== invite.id));
      if (action === "accept") {
        if (noWorkspace) return void switchWorkspace(invite.workspaceId);
        // Keep the current editor open. The recipient chooses when to switch.
        void queryClient.invalidateQueries({ queryKey: keys.bootstrap });
        void queryClient.invalidateQueries({ queryKey: workspacesKey });
        toast(`Joined ${invite.name}`, { label: "Open workspace", onClick: () => void switchWorkspace(invite.workspaceId) });
      }
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Couldn’t respond. Try again.");
      setBusy(false);
    } finally {
      void queryClient.invalidateQueries({ queryKey: invitationsKey });
    }
  }
  return (
    <div className="lit-workspace-invitation">
      <strong><bdi>{invite.invitedBy || "A workspace owner"}</bdi></strong> invited you to join{" "}
      <strong><bdi>{invite.name}</bdi></strong> as a {roleLabel(invite.role).toLowerCase()}.
      <div className="lit-inbox-request-actions">
        <button className="lit-btn lit-btn-primary lit-inbox-request-btn" disabled={busy} onClick={() => void answer("accept")}>Accept</button>
        <button className="lit-btn lit-inbox-request-btn" disabled={busy} onClick={() => void answer("decline")}>Decline</button>
      </div>
      {error && <div role="alert">{error}</div>}
    </div>
  );
}
