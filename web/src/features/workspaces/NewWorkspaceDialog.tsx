// "New workspace": a name, then the tab switches to the empty workspace.
import { useState, type FormEvent } from "react";
import { api, switchWorkspace } from "../../lib/api";
import { toast } from "../../components/Toast";
import type { WorkspaceSummary } from "../../../../shared/types";
import { WorkspaceIcon, useEscapeToClose } from "./common";
import "./workspaces.css";

export function NewWorkspaceDialog({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const backdrop = useEscapeToClose(onClose);

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    const n = name.trim();
    if (!n || busy) return;
    setBusy(true);
    try {
      const created = await api<WorkspaceSummary>("workspaces", { body: { name: n } });
      onClose();
      switchWorkspace(created.id);
    } catch (err) {
      toast((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <div ref={backdrop} className="lit-modal-backdrop lit-ws-backdrop" onMouseDown={onClose}>
      <form
        className="lit-modal lit-ws-create"
        role="dialog"
        aria-modal="true"
        aria-labelledby="lit-ws-create-title"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={submit}
      >
        <h2 id="lit-ws-create-title" className="lit-ws-create-title">
          Create a new workspace
        </h2>
        <p className="lit-ws-create-sub">A workspace has its own pages, members and settings.</p>
        <label className="lit-ws-label" htmlFor="lit-ws-create-name">
          Workspace name
        </label>
        <div className="lit-ws-create-row">
          <WorkspaceIcon name={name} size="lg" />
          <input
            id="lit-ws-create-name"
            name="new-workspace-name"
            className="lit-input"
            placeholder="Personal, Work, Family…"
            autoComplete="off"
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <div className="lit-ws-create-actions">
          <button type="button" className="lit-btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="lit-btn lit-btn-primary" disabled={!name.trim() || busy}>
            Create workspace
          </button>
        </div>
      </form>
    </div>
  );
}
