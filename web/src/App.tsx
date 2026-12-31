import { useCallback, useRef, useEffect, useLayoutEffect, useState } from "react";
import { connectionFailed, useBootstrap, useMe } from "./lib/api";
import { installHistoryKeys } from "./lib/historyKeys";
import { connectEvents } from "./lib/events";
import { watchUpdates } from "./lib/updates";
import { installIntentPrefetch } from "./lib/prefetch";
import { prefetchDatabaseCodeWhenIdle } from "./features/database/lazy";
import { canStepInApp, currentPageId, navigate, openPage, usePath } from "./lib/router";
import { isMobileApp } from "./lib/mobileApp";
import { Login } from "./components/Login";
import { DesktopDownloads } from "./components/DesktopDownloads";
import { ConnectionError } from "./components/ConnectionError";
import { createAndOpen, Sidebar } from "./components/Sidebar";
import { PageView } from "./components/PageView";
import { EmptyWorkspace } from "./components/EmptyWorkspace";
import { WorkspaceCommands } from "./components/WorkspaceCommands";
import { QuickSwitcher } from "./features/search/QuickSwitcher";
import { useTheme } from "./lib/theme";
import { toast, Toaster } from "./components/Toast";
import { ShortcutsHelp } from "./components/ShortcutsHelp";
import { Support } from "./components/Support";
import { I } from "./components/Icons";
import { workspaceKeys, bindGlobalShortcuts, isComposing, isMac, isTypingTarget, matches } from "./lib/shortcuts";
import { DemoBanner } from "./components/DemoBanner";
import { WorkspaceContextMenu } from "./components/WorkspaceContextMenu";
import { PageMenu } from "./components/PageMenu";
import { PagePeek } from "./features/database/Peek";
import { usePhone, usePanelSwipe } from "./lib/phone";
import { NoWorkspace, isNoWorkspace, useFollowPageWorkspace } from "./features/workspaces/follow";
import { PageTabs, tabsAfterRestart } from "./components/PageTabs";
import { isDesktopWindow, readTabs, tabKey, usePageTabsEnabled } from "./lib/pageTabs";
import { useTabTitle } from "./lib/tabTitle";
import { usePush } from "./lib/push";
import { useQuery } from "@tanstack/react-query";
import { enterVisitorMode, fetchPublicPage, useVisitor } from "./lib/visitor";
import { VisitorApp } from "./components/VisitorApp";

// Outside a workspace there is no Settings dialog for the desktop menu to open.
function UpdateMenuHint() {
  useEffect(() => {
    if (!isDesktopWindow()) return;
    const hint = () => toast("Checking for desktop updates…");
    window.addEventListener("literacy:check-updates", hint);
    return () => window.removeEventListener("literacy:check-updates", hint);
  }, []);
  return null;
}

export function App() {
  useTheme();
  if (/^\/download\/?$/.test(location.pathname)) return <DesktopDownloads />;
  // Messages outlast the workspace they came from, as when it is deleted.
  return <><Session /><Toaster /></>;
}

function Session() {
  const visitor = useVisitor();
  const me = useMe();
  // Signed out at a page's address: it may be published (lib/visitor.ts).
  const pageId = currentPageId(location.pathname);
  const signedOut = !visitor && me.isSuccess && !me.data?.user;
  const published = useQuery({
    queryKey: ["published", pageId],
    queryFn: () => fetchPublicPage(pageId!),
    enabled: signedOut && !!pageId && !isMobileApp(),
    retry: false,
    staleTime: Infinity,
  });
  useEffect(() => {
    if (signedOut && published.data) enterVisitorMode(published.data);
  }, [signedOut, published.data]);
  if (visitor) return <VisitorApp />;
  if (me.isLoading) return <div className="lit-splash" />;
  if (!me.data?.user) {
    if (connectionFailed(me)) return <ConnectionError retry={me.refetch} />;
    if (me.error) return <ConnectionError retry={me.refetch} title="Couldn’t sign in to Literacy" message={me.error.message} />;
    if (published.isLoading || published.data) return <div className="lit-splash" />;
    return <><Login />{isDesktopWindow() && <UpdateMenuHint />}</>;
  }
  return <Workspace />;
}

function Workspace() {
  const path = usePath();
  const pageId = currentPageId(path);
  const boot = useBootstrap();
  const [sidebarOpen, setSidebarOpen] = useState(() => localStorage.getItem("lit:sidebar") !== "closed");
  const [dialog, setDialog] = useState<"search" | "newTab" | "commands" | "headings" | "workspaces" | "move" | "shortcuts" | "support" | null>(null);
  const pickTab = useCallback(() => setDialog("newTab"), []);
  const supportButton = useRef<HTMLButtonElement>(null);
  // Phones: the sidebar is a drawer over the page, closed until the menu button opens it.
  const phone = usePhone();
  const tabs = usePageTabsEnabled();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawer, setDrawer] = useState<HTMLDivElement | null>(null);
  const closeDrawer = useCallback(() => setDrawerOpen(false), []);
  usePanelSwipe(drawer, closeDrawer, { direction: "left", enabled: phone && drawerOpen, panel: ".lit-sidebar" });
  const navOpen = phone ? drawerOpen : sidebarOpen;
  const tabBoot = tabs ? boot.data : undefined;

  useEffect(() => connectEvents(), []);
  useEffect(watchUpdates, []);
  // Push notifications in this browser (lib/push.ts): resubscribe, and open clicked ones.
  usePush(useMe().data?.user?.id, !!boot.data);
  useEffect(installHistoryKeys, []);
  // Links start loading their page when the pointer rests on them (lib/prefetch.ts).
  useEffect(() => installIntentPrefetch(), []);
  useEffect(() => prefetchDatabaseCodeWhenIdle(), []);
  // A link to a page in another of the user's workspaces switches to it.
  const switchingWorkspace = useFollowPageWorkspace(pageId, boot.data);
  useTabTitle(pageId, boot.data?.tree);

  useEffect(() => {
    localStorage.setItem("lit:sidebar", sidebarOpen ? "open" : "closed");
  }, [sidebarOpen]);

  useEffect(() => {
    if (!phone || !drawerOpen) return;
    return bindGlobalShortcuts([{ combo: "Escape", run: () => {
      if (document.querySelector(".lit-modal-backdrop, .lit-popover, .lit-inbox-panel")) return false;
      closeDrawer();
    } }]);
  }, [phone, drawerOpen, closeDrawer]);

  // Picking a page in the drawer closes it.
  useEffect(() => setDrawerOpen(false), [path]);

  // Only the initial bare root may resume a page. Closing the last tab or
  // returning to the empty workspace with Back must survive a restart.
  const restored = useRef(false);
  const restart = !restored.current && tabBoot && path === "/" && !location.search && !location.hash
    ? tabsAfterRestart(tabBoot) : undefined;
  useLayoutEffect(() => {
    if (pageId) localStorage.setItem("lit:last", pageId);
    else if (path === "/" && restored.current) localStorage.removeItem("lit:last");
  }, [pageId, path]);
  useLayoutEffect(() => {
    if (!boot.data || restored.current) return;
    restored.current = true;
    if (restart) {
      try { if (restart.key) localStorage.removeItem(restart.key); } catch { /* Storage unavailable. */ }
      const page = restart.strip.pages[restart.strip.active];
      if (page) openPage(page, true);
      return;
    }
    if (path !== "/" || location.search || location.hash || (boot.data.settings?.startPage ?? "last") !== "last") return;
    // Only new windows should follow the shared last page. A reloaded
    // window can have its own active tab, or intentionally have none.
    let last: string | null = localStorage.getItem("lit:last");
    if (isDesktopWindow()) {
      const key = tabKey(boot.data);
      try {
        if (sessionStorage.getItem(key)) {
          const strip = readTabs(key);
          last = strip.pages[strip.active] ?? null;
        }
      } catch { /* Fall back to the shared startup preference. */ }
    }
    // The first visit starts at the top of the sidebar: the Welcome page in a new workspace.
    if (!last && !boot.data.recent?.length) {
      last = boot.data.tree.find(n => !n.parentId && n.kind === "page" && !n.isTemplate && n.section === "workspace")?.id ?? null;
    }
    if (last && boot.data.tree.some(n => n.id === last)) openPage(last, true);
  }, [path, boot.data, restart]);

  // Capture before the editor or table consumes horizontal arrows. Escape
  // selects a block but leaves DOM focus in the contenteditable editor.
  useEffect(() => {
    if (!isMac) return;
    const onKey = (e: KeyboardEvent) => {
      if (!e.metaKey || e.defaultPrevented || isComposing(e)) return;
      const delta = matches(e, workspaceKeys.backArrow) ? -1 : matches(e, workspaceKeys.forwardArrow) ? 1 : 0;
      if (!delta) return;
      const target = e.target instanceof Element ? e.target : document.activeElement;
      if (isTypingTarget(target) && !target?.matches(".bn-editor.lit-block-mode")) return;
      if (document.querySelector(".lit-modal-backdrop, .lit-popover, .lit-confirm-backdrop, dialog[open]")) return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat && canStepInApp(delta)) history.go(delta);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // Shortcuts without a palette entry. WorkspaceCommands binds the commands it lists.
  useEffect(
    () =>
      bindGlobalShortcuts([
        { combo: workspaceKeys.commands, run: e => {
          if (e.repeat) return;
          setDialog(d => d === "commands" ? null : "commands");
        } },
        { combo: "?", notWhileTyping: true, run: () => setDialog("shortcuts") },
      ]),
    [],
  );

  if (boot.isLoading) return isMobileApp()
    ? <div className="lit-login" role="status"><p className="lit-login-sub">Opening Literacy…</p></div>
    : <div className="lit-splash" />;
  if (isNoWorkspace(boot.error)) return <><NoWorkspace message={boot.error.message} /><UpdateMenuHint /></>;
  if (!boot.data && connectionFailed(boot)) return <ConnectionError retry={boot.refetch} />;

  const workspaces = boot.data?.workspaces ?? [];
  const currentId = boot.data?.workspace?.id;
  const destinations = currentId && workspaces.length > 1 ? workspaces.filter(w => w.id !== currentId) : [];
  const canCreate = !!boot.data && boot.data.role !== "guest";
  const openSidebar = () => (phone ? setDrawerOpen(true) : setSidebarOpen(true));
  // Phones open the drawer from Quick actions. Tabbed windows use the tab strip.
  const openFromHeader = phone || tabs || sidebarOpen ? undefined : openSidebar;
  const openSupport = () => {
    if (phone) closeDrawer();
    setDialog("support");
  };

  return (
    <div data-page-tabs={tabBoot ? "" : undefined} onContextMenuCapture={e => {
      // Shift bypasses even nested right-click handlers. Keep browser editing tools in form fields.
      const target = e.target as Element;
      if (e.shiftKey || target.closest("input, textarea, select") ||
          (target.closest("audio, video") && !target.closest(".lit-editor .bn-editor"))) e.stopPropagation();
    }} className={`lit-app ${navOpen ? "" : "lit-sidebar-closed"} ${phone && drawerOpen ? "lit-drawer-open" : ""}`}>
      <div className="lit-drawer" ref={setDrawer}>
        <Sidebar
          open={navOpen}
          onOpen={openSidebar}
          onClose={() => (phone ? setDrawerOpen(false) : setSidebarOpen(false))}
          onSupport={phone ? openSupport : undefined}
          onSearch={() => {
            setDialog("search");
            if (phone) setDrawerOpen(false);
          }}
          currentId={pageId}
        />
      </div>
      {phone && <div className={drawerOpen ? "lit-drawer-shade lit-drawer-backdrop" : "lit-drawer-shade"} onClick={closeDrawer} aria-hidden />}
      <main className="lit-main">
        <DemoBanner />
        {tabBoot && (
          <PageTabs key={`${tabBoot.user.id}:${tabBoot.workspace?.id}`} boot={tabBoot} pageId={pageId} restart={restart?.strip}
            onOpenSidebar={navOpen ? undefined : openSidebar} onNewTab={pickTab} />
        )}
        {switchingWorkspace ? null : pageId ? (
          <PageView onJump={() => setDialog("headings")} key={pageId} pageId={pageId} onOpenSidebar={openFromHeader} />
        ) : (
          <EmptyWorkspace onOpenSidebar={openFromHeader} canCreate={canCreate}
            onSearch={() => setDialog("search")} />
        )}
        {phone && !drawerOpen && !dialog && !switchingWorkspace && (
          <PhoneActions sidebar={openSidebar} search={() => setDialog("search")} canCreate={canCreate} />
        )}
      </main>
      <PagePeek />
      <PageContextMenu />
      <WorkspaceContextMenu pageId={pageId} canCreate={canCreate}
        search={() => setDialog("search")} sidebarOpen={sidebarOpen} toggleSidebar={() => setSidebarOpen(s => !s)} />
      {dialog === "newTab" && (
        <QuickSwitcher newTab onClose={() => setDialog(null)} />
      )}
      {boot.data && !switchingWorkspace && (
        <WorkspaceCommands open={dialog === "commands" || dialog === "search"} commandsOnly={dialog === "commands"} moving={dialog === "move"} move={() => setDialog("move")}
          boot={boot.data} pageId={pageId} onClose={() => setDialog(null)}
          picker={dialog === "headings" || dialog === "workspaces" ? dialog : null} pick={setDialog}
          destinations={destinations}
          search={() => setDialog(d => d === "search" ? null : "search")}
          help={() => setDialog(d => d === "shortcuts" ? null : "shortcuts")}
          support={openSupport}
          toggleSidebar={() => phone ? setDrawerOpen(o => !o) : setSidebarOpen(o => !o)} />
      )}
      {dialog === "shortcuts" && <ShortcutsHelp canSwitchWorkspace={destinations.length > 0} onClose={() => setDialog(null)} />}
      <button
        ref={supportButton}
        className="lit-help-btn"
        aria-label="Support and questions"
        aria-expanded={dialog === "support"}
        title="Support and questions"
        onClick={() => setDialog(d => d === "support" ? null : "support")}
      >
        <I.Help size={18} />
      </button>
      {dialog === "support" && supportButton.current && (
        <Support anchor={supportButton.current} onClose={() => setDialog(null)} shortcuts={() => setDialog("shortcuts")} />
      )}
    </div>
  );
}

function PhoneActions({ sidebar, search, canCreate }: { sidebar: () => void; search: () => void; canCreate: boolean }) {
  const [creating, setCreating] = useState(false);
  async function create() {
    setCreating(true);
    try {
      await createAndOpen({ parentId: null, isPrivate: true });
    } catch (error) {
      toast((error as Error).message);
    } finally {
      setCreating(false);
    }
  }
  return (
    <nav className="lit-phone-actions" aria-label="Quick actions">
      <button aria-label="Open sidebar" onClick={sidebar}><I.Menu size={23} /></button>
      <button className="lit-phone-search" onClick={search}><I.Search size={20} /> Search</button>
      {canCreate && <button aria-label="New private page" disabled={creating} onClick={create}><I.Edit size={22} /></button>}
    </nav>
  );
}

export { navigate };

/** The page menu at the pointer, for right-clicks on page links outside React (mentions, sub-page blocks). */
function PageContextMenu() {
  const [at, setAt] = useState<{ pageId: string; x: number; y: number } | null>(null);
  useEffect(() => {
    const on = (e: Event) => setAt((e as CustomEvent).detail);
    window.addEventListener("literacy:page-context", on);
    return () => window.removeEventListener("literacy:page-context", on);
  }, []);
  if (!at) return null;
  return <PageMenu key={`${at.pageId}:${at.x}:${at.y}`} pageId={at.pageId} anchor={{ x: at.x, y: at.y }} onClose={() => setAt(null)} placement="bottom-start" />;
}
