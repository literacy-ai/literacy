// A published page for a visitor (lib/visitor.ts): the app's own page, databases and peeks, with
// a sidebar of the published site instead of the workspace's, and nothing that needs an account.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { PublicTreeNode } from "../../../shared/publicPage";
import { currentPageId, pageLink, usePath } from "../lib/router";
import { usePhone, usePanelSwipe } from "../lib/phone";
import { bindGlobalShortcuts } from "../lib/shortcuts";
import { visitorSite } from "../lib/visitor";
import { PagePeek } from "../features/database/Peek";
import { I, PageIcon } from "./Icons";
import { PageView } from "./PageView";
import { SidebarToggle } from "./Sidebar";

export function VisitorApp() {
  const path = usePath();
  const pageId = currentPageId(path);
  const phone = usePhone();
  const [sidebarOpen, setSidebarOpen] = useState(() => localStorage.getItem("lit:sidebar") !== "closed");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawer, setDrawer] = useState<HTMLDivElement | null>(null);
  const closeDrawer = useCallback(() => setDrawerOpen(false), []);
  usePanelSwipe(drawer, closeDrawer, { direction: "left", enabled: phone && drawerOpen, panel: ".lit-sidebar" });
  const open = phone ? drawerOpen : sidebarOpen;

  // Outside the published pages (the app's start page), the app is as it is without visitor mode.
  useEffect(() => {
    if (!pageId) location.replace("/");
  }, [pageId]);
  useEffect(() => setDrawerOpen(false), [path]);
  useEffect(() => {
    if (!phone || !drawerOpen) return;
    return bindGlobalShortcuts([{ combo: "Escape", run: closeDrawer }]);
  }, [phone, drawerOpen, closeDrawer]);
  const openSidebar = () => {
    if (phone) return setDrawerOpen(true);
    localStorage.setItem("lit:sidebar", "open");
    setSidebarOpen(true);
  };
  const closeSidebar = () => {
    if (phone) return setDrawerOpen(false);
    localStorage.setItem("lit:sidebar", "closed");
    setSidebarOpen(false);
  };

  return (
    <div className={`lit-app lit-visitor ${open ? "" : "lit-sidebar-closed"} ${phone && drawerOpen ? "lit-drawer-open" : ""}`}>
      <div className="lit-drawer" ref={setDrawer}>
        <VisitorSidebar open={open} onClose={closeSidebar} currentId={pageId} />
      </div>
      {phone && <div className={drawerOpen ? "lit-drawer-shade lit-drawer-backdrop" : "lit-drawer-shade"} onClick={closeDrawer} aria-hidden />}
      <main className="lit-main">
        {pageId && <PageView key={pageId} pageId={pageId} onJump={() => {}} onOpenSidebar={open ? undefined : openSidebar} />}
      </main>
      <PagePeek />
    </div>
  );
}

const WIDTH = 240;

function VisitorSidebar({ open, onClose, currentId }: { open: boolean; onClose: () => void; currentId: string | null }) {
  const site = visitorSite();
  const byParent = useMemo(() => {
    const m = new Map<string | null, PublicTreeNode[]>();
    for (const n of site?.tree ?? []) m.set(n.parentId, [...(m.get(n.parentId) ?? []), n]);
    for (const list of m.values()) list.sort((a, b) => a.position - b.position);
    return m;
  }, [site]);
  const root = site?.tree.find((n) => n.id === site.rootId);
  // The way to the current page starts open.
  const [expanded, setExpanded] = useState(() => {
    const parents = new Map((site?.tree ?? []).map((n) => [n.id, n.parentId]));
    const open = new Set<string>(root ? [root.id] : []);
    for (let id = currentId ? parents.get(currentId) : null; id; id = parents.get(id) ?? null) open.add(id);
    return open;
  });
  const toggle = (id: string) => setExpanded((s) => {
    const next = new Set(s);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const item = (n: PublicTreeNode, depth: number): React.ReactNode => {
    const kids = byParent.get(n.id) ?? [];
    const isOpen = expanded.has(n.id);
    return (
      <div key={n.id}>
        <a
          {...pageLink(n.id)}
          aria-current={n.id === currentId ? "page" : undefined}
          aria-expanded={n.kind === "database" || !kids.length ? undefined : isOpen}
          data-depth={depth}
          data-id={n.id}
          className={`lit-tree-item ${n.id === currentId ? "lit-active" : ""}`}
          style={{ "--lit-row-indent": `${8 + depth * 12}px` } as React.CSSProperties}
          draggable={false}
        >
          {n.kind === "database" || !kids.length ? (
            <span className="lit-tree-icon"><PageIcon icon={n.icon} kind={n.kind} size={n.icon ? 18 : 16} /></span>
          ) : (
            <span
              className="lit-tree-toggle lit-branch"
              title={isOpen ? "Collapse" : "Expand"}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                toggle(n.id);
              }}
            >
              <span className="lit-tree-icon"><PageIcon icon={n.icon} kind={n.kind} size={n.icon ? 18 : 16} /></span>
              <span className={`lit-tree-chevron ${isOpen ? "lit-open" : ""}`}><I.Chevron size={14} /></span>
            </span>
          )}
          <span className="lit-tree-title" dir="auto">{n.title || (n.kind === "database" ? "Untitled database" : "Untitled")}</span>
        </a>
        {isOpen && kids.map((k) => item(k, depth + 1))}
      </div>
    );
  };
  return (
    <aside className="lit-sidebar" style={{ width: open ? WIDTH : 0 }} aria-hidden={!open} inert={!open} aria-label="Published pages">
      <div className="lit-sidebar-inner" style={{ width: WIDTH }}>
        <div className="lit-sidebar-top">
          <SidebarToggle open toggle={onClose} />
        </div>
        <div className="lit-sidebar-scroll">
          <div className="lit-section" data-section="published">
            {root && item(root, 0)}
          </div>
        </div>
        <div className="lit-sidebar-bottom">
          <a className="lit-workspace lit-visitor-home" href="/" title="Open Literacy">
            <span className="lit-workspace-name">Published with Literacy</span>
          </a>
        </div>
      </div>
    </aside>
  );
}
