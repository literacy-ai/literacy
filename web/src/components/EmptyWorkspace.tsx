import { workspaceKeys } from "../lib/shortcuts";
import { I } from "./Icons";
import { Logo } from "./Logo";
import { hintOf } from "./PageMenu";
import { createAndOpen, SidebarToggle } from "./Sidebar";
import { toast } from "./Toast";

export function EmptyWorkspace({ canCreate, onOpenSidebar, onSearch }: {
  canCreate: boolean;
  onOpenSidebar?: () => void;
  onSearch: () => void;
}) {
  const create = () => void createAndOpen({ parentId: null, isPrivate: true }).catch(error => toast(error.message));
  return (
    <div className="lit-page">
      {onOpenSidebar && (
        <header className="lit-topbar">
          <SidebarToggle open={false} toggle={onOpenSidebar} />
        </header>
      )}
      <div className="lit-scroller lit-empty-workspace">
        <div>
          <h1>
            <span aria-hidden="true"><Logo size={48} /></span>
            Literacy
          </h1>
          <button onClick={event => {
            // WebKit doesn't focus clicked buttons. Give search a target to restore on Escape.
            event.currentTarget.focus({ preventScroll: true });
            onSearch();
          }}>
            <I.Search /> Search pages and commands <kbd aria-hidden>{hintOf(workspaceKeys.search[0])}</kbd>
          </button>
          {canCreate && (
            <button onClick={create}>
              <I.Edit /> New page {workspaceKeys.newPage && <kbd aria-hidden>{hintOf(workspaceKeys.newPage)}</kbd>}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
