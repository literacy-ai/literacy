import { PageFind } from "./editor/PageFind";
import { jumpToSubpages, useSubpages, useSubpagesBelow } from "./editor/SubpagesFooter";
import { isComposing, workspaceKeys } from "../lib/shortcuts";
import { useDeferredSave } from "../lib/saveTracker";
import { copyPageLink, hintOf, RenameBox } from "./PageMenu";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, connectionFailed, currentWorkspaceId, keys, onDevice, patchPage, queryClient, saveTitle, treeMap, uploadFile, useBootstrap, usePage, type Bootstrap, type Crumb, type PageDetail } from "../lib/api";
import { cameFromHistory, currentPageId, navigate, openPage, pageHref, pageLink, showPageContextMenu, usePageAddress } from "../lib/router";
import { DatabaseView, RowProperties } from "../features/database/lazy";
import { prefetchDatabase, useDatabase, type DbData } from "../features/database/data";
import type { TreeNode } from "../../../shared/types";
import { Editor, type Presence } from "./LazyEditor";
import { enterVisitorMode, fetchPublicPage, isVisitor } from "../lib/visitor";
import { onEditorFocus, onTitleSplit, requestEditorFocus, requestTitleSplit } from "../lib/editorFocus";
import { CommentsUnreadDot, startPageComment } from "../features/comments/Comments";
import { EmojiPicker } from "./EmojiPicker";
import { freshPages, SidebarToggle } from "./Sidebar";
import { startFromTemplate, TemplatesPanel } from "./TemplatesPanel";
import { I, PageIcon } from "./Icons";
import { PageMenu } from "./PageMenu";
import { forgetPage } from "../lib/undo";
import { toggleFavorite } from "../lib/pageActions";
import { useMenuAnchor } from "./ContextMenu";
import { Popover, useAnchor } from "./Popover";
import { HistoryButton } from "./HistoryDialog";
import { toast } from "./Toast";
import { Outline } from "./Outline";
import { OfflineIndicator } from "./OfflineIndicator";
import { ConnectionError } from "./ConnectionError";
import { LoadingBody, LoadError, useLoadedData } from "./LoadingBody";
import { PresenceAvatars } from "./PresenceAvatars";
import { TrashBanner } from "./TrashBanner";
import { AccessChip, ShareButton } from "../features/sharing/ShareMenu";
import { RequestAccess } from "../features/sharing/RequestAccess";
import { useSeenPage } from "../features/inbox/data";
import { PageAccessProvider, pageAbilities, type AccessLevel } from "../features/sharing/access";
import { COVERS } from "../../../shared/covers";


/** Where an image cover is shown, as a percentage from the top (saved in the cover link as #lit-y=NN). */
export function coverY(cover: string) {
  const m = /#lit-y=(\d+(?:\.\d+)?)$/.exec(cover);
  return m ? Math.max(0, Math.min(100, Number(m[1]))) : 50;
}
const withCoverY = (cover: string, y: number) => `${cover.replace(/#lit-y=[\d.]+$/, "")}#lit-y=${Math.round(y)}`;

export function coverStyle(cover: string) {
  if (cover.startsWith("cover:")) return { background: (COVERS[Number(cover.slice(6))] ?? COVERS[0]).background };
  const url = cover.replace(/#lit-y=[\d.]+$/, "");
  return { backgroundImage: `url("${url}")`, backgroundSize: "cover", backgroundPosition: `center ${coverY(cover)}%` };
}

export function PageView({
  pageId,
  onOpenSidebar,
  onJump,
}: {
  onJump: () => void;
  pageId: string;
  onOpenSidebar?: () => void;
}) {
  const query = usePage(pageId);
  const detail = useLoadedData(query, pageId);
  usePageAddress(pageId, query.isSuccess ? detail?.page.title : undefined);
  const visitor = isVisitor();
  useSeenPage(pageId, query.isSuccess && !!detail && !visitor);
  const boot = useBootstrap();
  const [presence, setPresence] = useState<Presence[]>([]);
  const [showComments, setShowComments] = useState(false);
  // A database row's "Comment" action opens the row with ?comment=1: the box for a comment on
  // the page opens under the title, focused (features/comments, Discussion).
  const onPresence = useCallback((p: Presence[]) => setPresence(p), []);
  const node = boot.data ? treeMap(boot.data.tree).get(pageId) : undefined;

  // A database's rows load alongside its page, not after it (the sidebar already knows the kind).
  useLayoutEffect(() => {
    if (node?.kind === "database") prefetchDatabase(pageId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageId]);

  // Until the page's details arrive, it is drawn from what the app already knows: the sidebar
  // tree (title, icon, cover, level, breadcrumbs) or the cached database a row belongs to. The
  // editor connects at the same time instead of after the details.
  const data = detail ?? (boot.data ? pageShell(pageId, node, boot.data) : undefined);
  const dbId = data?.page.kind === "database" ? pageId : data?.page.databaseId ?? null;
  // The schema comes with the details; the database's rows (already loading) bring it too.
  const dbQuery = useDatabase(!detail?.database && dbId ? dbId : null);
  const dbData = useLoadedData(dbQuery, dbId ?? "");
  const loaded = !!data;
  const scroller = useRef<HTMLDivElement>(null);
  useScrollMemory(pageId, scroller, loaded);

  const unavailable = connectionFailed(query);
  // The sidebar can open a page and sync its editor before the details arrive.
  // Keep that editor mounted if only the details fail. Never reuse a rejected response.
  if (unavailable && !detail && (!node?.level || !data || query.data)) return (
    <div className="lit-page">
      <Topbar onOpenSidebar={onOpenSidebar} />
      <ConnectionError retry={query.refetch} />
    </div>
  );
  if (query.error && !unavailable) {
    return (
      <>
        {!onDevice && !visitor && <PublishedCopy pageId={pageId} />}
        <Topbar onOpenSidebar={onOpenSidebar} />
        <div className="lit-notfound">
          <div className="lit-notfound-title">This page couldn't be found</div>
          {visitor ? (
            <p className="lit-muted">It may have been unpublished, or it isn't public.</p>
          ) : !onDevice && (
            <>
              <p className="lit-muted">It may have been deleted, or you don't have access to it.</p>
              <RequestAccess key={pageId} pageId={pageId} />
            </>
          )}
          {visitor ? (
            <a className="lit-btn" href="/">Open Literacy</a>
          ) : (
            <button className="lit-btn" onClick={() => navigate("/")}>
              Back to my content
            </button>
          )}
        </div>
      </>
    );
  }
  if (!data) {
    // Not in the sidebar (another workspace's page, a row of a database not loaded yet): keep the
    // top bar in place while the page loads, so it does not blank out and redraw.
    return (
      <div className="lit-page">
        <Topbar onOpenSidebar={onOpenSidebar} />
        <div className="lit-page-body lit-pending-page"><LoadingBody /></div>
      </div>
    );
  }
  const { page, ancestors, backlinks, isFavorite } = data;
  const database = data.database ?? dbData?.schema ?? null;
  const deleted = !!page.deletedAt;
  const isDatabase = page.kind === "database";
  const me = boot.data!.user;
  const fontClass = `lit-font-${page.font}`;
  // What this user may do here: Can view reads, Can comment adds comments, Can edit and Full access write.
  const level = data.access ?? null;
  const can = pageAbilities(page, level);
  const editable = !deleted && !page.locked && can.edit;
  // Breadcrumbs follow the live tree (renames show at once); rows and pages outside it use the details.
  const crumbs = node && boot.data ? pageCrumbs(boot.data.tree, pageId, ancestors) : [...ancestors, { id: page.id, title: page.title, icon: page.icon, kind: page.kind }];
  // In the user's Private section: the top of its chain is a private page of theirs.
  const root = node && boot.data ? treeMap(boot.data.tree).get(crumbs[0]?.id ?? "") : undefined;
  const isPrivate = !!root && (root.section ? root.section === "private" : root.isPrivate);

  return (
    <div className={`lit-page ${page.fullWidth || isDatabase ? "lit-full-width" : ""} ${page.smallText ? "lit-small-text" : ""} ${fontClass}`}>
      <Topbar
        onOpenSidebar={onOpenSidebar}
        crumbs={crumbs}
        pageId={page.id}
        updatedAt={page.updatedAt || undefined}
        locked={page.locked && !deleted}
        isDatabase={isDatabase}
        access={level}
        presence={presence}
        isFavorite={isFavorite}
        isPrivate={isPrivate}
        canRename={editable}
        canSeeHistory={can.edit && !deleted}
        onToggleComments={isDatabase ? undefined : () => setShowComments((s) => !s)}
      >
        <PageFind key={page.id} container={scroller} />
      </Topbar>
      {deleted && <TrashBanner pageId={page.id} deletedAt={page.deletedAt} canDelete={can.trash} />}
      {page.isTemplate && !deleted && (
        <div className="lit-template-banner">
          This page is a template. New pages made from it start with this content.
        </div>
      )}
      <PageAccessProvider value={level}>
      <div className="lit-scroller" ref={scroller}>
        {!isDatabase && !showComments && <Outline onJump={onJump} pageId={page.id} scroller={scroller} />}
        {page.cover && <Cover pageId={page.id} cover={page.cover} editable={editable} />}
        <div className={`lit-page-body ${page.cover ? "lit-has-cover" : ""} ${page.icon ? "lit-has-icon" : ""}`}>
          <PageHeader
            pageId={page.id}
            title={page.title}
            icon={page.icon}
            cover={page.cover}
            kind={page.kind}
            editable={editable}
            backlinks={backlinks}
            backlinkCount={data.backlinkCount ?? backlinks.length}
            onComment={isDatabase || page.databaseId || deleted || !can.comment ? undefined : () => startPageComment(page.id)}
          />
          {unavailable && !detail && <LoadError message="Couldn’t load page details." retry={() => void query.refetch()} />}
          {page.databaseId && database && <RowProperties page={page} schema={database} />}
          {isDatabase ? (
            database ? <DatabaseView pageId={page.id} schema={database} locked={page.locked} />
              : dbQuery.isError || dbQuery.isPaused ? <LoadError message="Couldn’t load database." retry={() => void dbQuery.refetch()} />
              : <LoadingBody kind="rows" />
          ) : (
            <Editor
              key={page.id}
              pageId={page.id}
              me={me}
              users={boot.data!.users}
              editable={!deleted && !page.locked}
              access={level ?? "view"}
              locked={page.locked}
              showComments={showComments}
              offerComment={!!page.databaseId && !deleted}
              rowDatabaseId={!page.isTemplate ? page.databaseId : null}
              onCloseComments={() => setShowComments(false)}
              onPresence={onPresence}
            />
          )}
          {!isDatabase && editable && !page.databaseId && !page.isTemplate && freshPages.has(page.id) && (
            <NewPageHint page={page} canCreateDatabase={!node?.hasChildren && (!!page.parentId || boot.data?.role !== "guest")} />
          )}
        </div>
      </div>
      </PageAccessProvider>
    </div>
  );
}

/**
 * The page as far as the app knows it without asking the server: a page of the sidebar tree, or
 * a row of a database already loaded. Backlinks and other details fill in when they arrive.
 */
export function pageShell(id: string, node: TreeNode | undefined, boot: Bootstrap): PageDetail | undefined {
  const favorite = boot.favorites.some((f) => f.id === id);
  if (node) {
    return {
      page: {
        id,
        parentId: node.parentId,
        kind: node.kind,
        databaseId: null,
        title: node.title,
        icon: node.icon,
        cover: node.cover ?? null,
        props: {},
        isTemplate: node.isTemplate,
        isPrivate: node.isPrivate,
        fullWidth: !!node.fullWidth,
        smallText: !!node.smallText,
        font: node.font ?? "default",
        locked: !!node.locked,
        position: node.position,
        createdBy: null,
        updatedBy: null,
        createdAt: 0,
        updatedAt: node.updatedAt ?? 0,
        deletedAt: null,
      },
      ancestors: treeCrumbs(boot.tree, id).slice(0, -1),
      backlinks: [],
      isFavorite: favorite,
      database: node.kind === "database" ? queryClient.getQueryData<DbData>(keys.database(id))?.schema ?? null : null,
      access: node.level,
    };
  }
  for (const [, d] of queryClient.getQueriesData<DbData>({ queryKey: ["database"] })) {
    const row = d?.rows.find((r) => r.id === id) ?? d?.templates.find((r) => r.id === id);
    if (!row?.databaseId) continue;
    const db = treeMap(boot.tree).get(row.databaseId);
    return {
      page: row,
      ancestors: db ? treeCrumbs(boot.tree, db.id) : [],
      backlinks: [],
      isFavorite: favorite,
      database: d!.schema,
      // Rows have their database's level unless shared on their own (the details tell).
      access: db?.level,
    };
  }
  return undefined;
}

export function Topbar({
  children,
  onOpenSidebar,
  crumbs = [],
  pageId,
  updatedAt,
  locked,
  isDatabase,
  access,
  presence = [],
  isFavorite,
  isPrivate,
  canRename,
  canSeeHistory,
  onToggleComments,
}: {
  children?: React.ReactNode;
  isPrivate?: boolean;
  /** Clicking the last crumb renames the page. */
  canRename?: boolean;
  canSeeHistory?: boolean;
  /** The user's level on the page: decides Share, the "View only" chip and unlocking. */
  access?: AccessLevel | null;
  onOpenSidebar?: () => void;
  crumbs?: Crumb[];
  pageId?: string;
  updatedAt?: number;
  locked?: boolean;
  isDatabase?: boolean;
  presence?: Presence[];
  isFavorite?: boolean;
  onToggleComments?: () => void;
}) {
  const menu = useAnchor();
  const hiddenMenu = useAnchor();
  const parentButton = useRef<HTMLButtonElement>(null);
  const rename = useAnchor();
  const shown = crumbs.length > 4 ? [crumbs[0], null, ...crumbs.slice(-2)] : crumbs;
  const hidden = crumbs.length > 4 ? crumbs.slice(1, -2) : [];
  const last = crumbs[crumbs.length - 1];
  const currentCrumb = useRef<HTMLAnchorElement>(null);
  // Visitors of a published page: where they are, and nothing that needs an account.
  const visitor = isVisitor();
  const openRename = () => {
    const el = currentCrumb.current;
    if (el) rename.open({ currentTarget: el });
  };
  return (
    <header className="lit-topbar">
      {onOpenSidebar && <SidebarToggle open={false} toggle={onOpenSidebar} />}
      <nav className="lit-crumbs" aria-label="Breadcrumb">
        {crumbs.length > 1 && (
          <button ref={parentButton} className="lit-icon-btn lit-parent-pages" aria-label="Parent pages"
            aria-expanded={!!hiddenMenu.anchor && hiddenMenu.anchor === parentButton.current} onClick={hiddenMenu.open}>
            {/* An "up" chevron: the page menu on the right is the "•••". */}
            <I.ChevronDown style={{ transform: "rotate(180deg)" }} />
          </button>
        )}
        {shown.map((c, i) => (
          <span key={c ? c.id : "ellipsis"} className="lit-crumb-wrap">
            {i > 0 && <span className="lit-crumb-sep">/</span>}
            {c ? (
              <a
                className={`lit-crumb ${c === last && rename.anchor ? "lit-active" : ""}`}
                aria-current={c === last ? "page" : undefined}
                title={c.title || "Untitled"}
                ref={c === last ? currentCrumb : undefined}
                data-page-id={c.id}
                draggable={false}
                // The current page's crumb renames it; the others open their page.
                {...pageLink(c.id, c === last && pageId === c.id ? () => canRename && rename.anchor === null && openRename() : undefined)}
                onContextMenu={visitor ? undefined : (e) => {
                  e.preventDefault();
                  showPageContextMenu(c.id, e.clientX, e.clientY);
                }}
              >
                <PageIcon icon={c.icon} kind={c.kind} size={16} />
                <span dir="auto">{c.title || "Untitled"}</span>
              </a>
            ) : (
              <button
                className={`lit-crumb lit-crumb-more ${hiddenMenu.anchor ? "lit-active" : ""}`}
                aria-label={`${hidden.length} more pages`}
                onClick={hiddenMenu.open}
              >
                …
              </button>
            )}
          </span>
        ))}
        {isPrivate && (
          <span className="lit-private-chip" title="Only you can see this page">
            <I.Lock size={12} /> Private
          </span>
        )}
      </nav>
      {children}
      {visitor ? <div className="lit-topbar-right" /> : <div className="lit-topbar-right">
        {locked && pageId && (
          <button
            className="lit-topbar-btn lit-locked"
            title={isDatabase ? "Properties and views are locked. Unlocked rows remain editable." : access === "full" ? "Unlock to edit" : "Locked by someone with full access"}
            disabled={access !== "full"}
            onClick={() => void patchPage(pageId, { locked: false })}
          >
            <I.Lock size={13} /> {isDatabase ? "Database locked" : "Locked"}
          </button>
        )}
        <AccessChip level={access} />
        {updatedAt && <span className="lit-edited">Edited {timeAgo(updatedAt)}</span>}
        <OfflineIndicator />
        <PresenceAvatars presence={presence} pageId={pageId} />
        {pageId && <ShareButton pageId={pageId} />}
        {pageId && (
          <button
            className="lit-icon-btn lit-topbar-link"
            aria-label="Copy link"
            title={`Copy link ${hintOf(workspaceKeys.copyLink)}`}
            onClick={() => void copyPageLink(pageId)}
          >
            <I.Link />
          </button>
        )}
        {pageId && canSeeHistory && <HistoryButton key={pageId} className="lit-icon-btn lit-topbar-history" pageId={pageId} locked={locked} />}
        {onToggleComments && (
          <button className="lit-icon-btn" title="View all comments" onClick={onToggleComments}>
            <I.Comment />
            <CommentsUnreadDot pageId={pageId} />
          </button>
        )}
        {pageId && (
          <button
            className="lit-icon-btn lit-topbar-fav"
            title={isFavorite ? "Remove from Favorites" : "Add to Favorites"}
            onClick={() => void toggleFavorite(pageId, !!isFavorite)}
          >
            <I.Star filled={isFavorite} />
          </button>
        )}
        {pageId && (
          <button className="lit-icon-btn" title="Style, export, and more…" onClick={menu.open}>
            <I.Dots />
          </button>
        )}
      </div>}
      {menu.anchor && pageId && <PageMenu pageId={pageId} anchor={menu.anchor} onClose={menu.close} extended />}
      {hiddenMenu.anchor && (
        <Popover anchor={hiddenMenu.anchor} onClose={hiddenMenu.close} width={260}>
          {(hiddenMenu.anchor === parentButton.current ? crumbs.slice(0, -1) : hidden).map((c) => (
            <a key={c.id} className="lit-menu-item lit-crumb-menu-item" {...pageLink(c.id, () => (hiddenMenu.close(), openPage(c.id)))}>
              <span className="lit-menu-icon">
                <PageIcon icon={c.icon} kind={c.kind} />
              </span>
              <span className="lit-menu-label" dir="auto">{c.title || "Untitled"}</span>
            </a>
          ))}
        </Popover>
      )}
      {canRename && rename.anchor && pageId && last && (
        <Popover anchor={rename.anchor} onClose={rename.close} placement="bottom-start" width={320} className="lit-rename-pop">
          <RenameBox pageId={pageId} title={last.title} icon={last.icon} kind={last.kind ?? "page"} onDone={rename.close} />
        </Popover>
      )}
    </header>
  );
}

/** Where each page was last scrolled to, by page id (this tab only). */
const scrollMemory = new Map<string, number>();

/**
 * Back and Forward reopen a page where it was scrolled to. The content arrives in steps (page,
 * then the editor's document or the database rows), so the position is applied as it grows,
 * until it is reached, the reader scrolls, or a moment passes.
 */
function useScrollMemory(pageId: string, ref: React.RefObject<HTMLDivElement | null>, ready: boolean) {
  const [target] = useState(() => (cameFromHistory() ? scrollMemory.get(pageId) ?? 0 : 0));
  useLayoutEffect(() => {
    const el = ref.current;
    if (!ready || !el) return;
    const save = () => scrollMemory.set(pageId, el.scrollTop);
    el.addEventListener("scroll", save, { passive: true });
    const cancels = ["wheel", "touchstart", "keydown", "mousedown"];
    let ro: ResizeObserver | null = null;
    let timer = 0;
    const stop = () => {
      ro?.disconnect();
      ro = null;
      clearTimeout(timer);
      for (const t of cancels) el.removeEventListener(t, stop);
    };
    if (target > 0 && typeof ResizeObserver !== "undefined") {
      const apply = () => {
        el.scrollTop = target;
        if (Math.abs(el.scrollTop - target) < 2) stop();
      };
      ro = new ResizeObserver(apply);
      for (const child of Array.from(el.children)) ro.observe(child);
      for (const t of cancels) el.addEventListener(t, stop, { passive: true });
      timer = window.setTimeout(stop, 2000);
    }
    return () => {
      stop();
      // The last scroll event may not have fired yet when the page is left right after scrolling.
      if (el.isConnected) save();
      el.removeEventListener("scroll", save);
    };
  }, [pageId, ref, ready, target]);
}

/** Breadcrumbs for a page from the sidebar tree (its visible ancestors, then the page). */
function treeCrumbs(tree: TreeNode[], id: string): Crumb[] {
  const byId = treeMap(tree);
  const out: Crumb[] = [];
  for (let n = byId.get(id); n && out.length < 50; n = n.parentId ? byId.get(n.parentId) : undefined) {
    out.unshift({ id: n.id, title: n.title, icon: n.icon, kind: n.kind });
  }
  return out;
}

/**
 * Breadcrumbs from the live tree, completed by the page's details where the tree stops short:
 * database rows are not in the tree, so a page under a row would otherwise start at itself.
 * A page shared on its own (a display root) keeps its short trail.
 */
function pageCrumbs(tree: TreeNode[], id: string, ancestors: Crumb[]): Crumb[] {
  const chain = treeCrumbs(tree, id);
  const top = chain[0] && treeMap(tree).get(chain[0].id);
  if (!top?.parentId || top.section) return chain;
  const at = ancestors.findIndex((a) => a.id === top.id);
  return [...(at >= 0 ? ancestors.slice(0, at) : ancestors), ...chain];
}

export function timeAgo(t: number) {
  const s = (Date.now() - t) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}d ago`;
  return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

function Cover({ pageId, cover, editable }: { pageId: string; cover: string; editable: boolean }) {
  const picker = useMenuAnchor();
  const isImage = !cover.startsWith("cover:");
  // Reposition: drag the image up or down, then Save position.
  const [y, setY] = useState<number | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const style = coverStyle(cover);
  // After Save the chosen spot stays on screen until the saved cover comes back (no jump to the old one).
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    setSaving(false);
    setY(null);
  }, [cover]);
  const shown = y === null ? style : { ...style, backgroundPosition: `center ${y}%` };
  const drag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (y === null || saving || e.button !== 0) return;
    if ((e.target as HTMLElement).closest(".lit-cover-actions")) return;
    e.preventDefault();
    const el = ref.current!;
    const start = e.clientY;
    const from = y;
    const h = el.offsetHeight;
    const move = (ev: PointerEvent) => setY(Math.max(0, Math.min(100, from - ((ev.clientY - start) / h) * 100)));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  return (
    <div
      ref={ref}
      className={`lit-cover ${y !== null && !saving ? "lit-cover-repositioning" : ""}`}
      style={shown}
      onContextMenu={editable && y === null ? picker.context : undefined}
      onPointerDown={drag}
    >
      {y !== null && !saving && <div className="lit-cover-hint">Drag image to reposition</div>}
      {editable && (
        <div className={`lit-cover-actions ${(y !== null && !saving) || picker.anchor ? "lit-shown" : ""}`}>
          {y === null || saving ? (
            <>
              <button onClick={picker.open}>Change cover</button>
              {isImage && <button onClick={() => setY(coverY(cover))}>Reposition</button>}
            </>
          ) : (
            <>
              <button
                onClick={() => {
                  const next = withCoverY(cover, y);
                  if (next === cover) return setY(null);
                  setSaving(true);
                  patchPage(pageId, { cover: next }).catch((e) => {
                    toast((e as Error).message);
                    setSaving(false);
                    setY(null);
                  });
                }}
              >
                Save position
              </button>
              <button onClick={() => setY(null)}>Cancel</button>
            </>
          )}
        </div>
      )}
      {picker.anchor && (
        <Popover anchor={picker.anchor} onClose={picker.close} placement="bottom-end" width={540}>
          <CoverPicker pageId={pageId} onDone={picker.close} />
        </Popover>
      )}
    </div>
  );
}

function CoverPicker({ pageId, onDone }: { pageId: string; onDone: () => void }) {
  const [tab, setTab] = useState<"gallery" | "upload" | "link">("gallery");
  const [url, setUrl] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  return (
    <div className="lit-cover-picker">
      <div className="lit-emoji-tabs lit-cover-tabs" role="tablist">
        {(["gallery", "upload", "link"] as const).map((t) => (
          <button key={t} role="tab" aria-selected={tab === t} className={`lit-emoji-tab ${tab === t ? "lit-active" : ""}`} onClick={() => setTab(t)}>
            {t === "gallery" ? "Gallery" : t === "upload" ? "Upload" : "Link"}
          </button>
        ))}
        <span style={{ flex: 1 }} />
        <button
          className="lit-text-btn"
          onClick={() => {
            patchPage(pageId, { cover: null });
            onDone();
          }}
        >
          Remove
        </button>
      </div>
      {tab === "gallery" && (
        <>
          <div className="lit-emoji-group">Color &amp; gradient</div>
          <div className="lit-cover-grid">
            {COVERS.map((c, i) => (
              <button
                key={i}
                className="lit-cover-swatch"
                title={c.name}
                aria-label={c.name}
                style={{ background: c.background }}
                onClick={() => {
                  patchPage(pageId, { cover: `cover:${i}` });
                  onDone();
                }}
              />
            ))}
          </div>
        </>
      )}
      {tab === "upload" && (
        <div className="lit-cover-pane">
          <button className="lit-btn lit-cover-upload" onClick={() => fileRef.current?.click()}>
            Upload file
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            hidden
            onChange={async (e) => {
              const f = e.target.files?.[0];
              if (!f) return;
              const u = await uploadFile(f);
              patchPage(pageId, { cover: u });
              onDone();
            }}
          />
          <div className="lit-muted lit-small">Images wider than 1500 pixels work best.</div>
        </div>
      )}
      {tab === "link" && (
        <div className="lit-cover-pane">
          <input
            className="lit-input"
            autoFocus
            placeholder="Paste an image link…"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && /^https?:\/\//.test(url)) {
                patchPage(pageId, { cover: url });
                onDone();
              }
            }}
          />
          <button
            className="lit-btn lit-btn-primary"
            disabled={!/^https?:\/\//.test(url)}
            onClick={() => {
              patchPage(pageId, { cover: url });
              onDone();
            }}
          >
            Submit
          </button>
          <div className="lit-muted lit-small">Works with any image from the web.</div>
        </div>
      )}
    </div>
  );
}

export function Backlinks({ pageId, first, backlinkCount }: { pageId: string; first: Crumb[]; backlinkCount: number }) {
  const [showBacklinks, setShowBacklinks] = useState(false);
  // The rest of a long list loads when it is opened.
  const rest = useQuery({
    queryKey: ["backlinks", pageId],
    queryFn: () => api<Crumb[]>(`pages/${pageId}/backlinks`),
    enabled: showBacklinks && backlinkCount > first.length,
  });
  const backlinks = showBacklinks && rest.data ? rest.data : first;
  // Sub-pages are listed below the text; while that list is out of view, say so up here.
  const subpages = useSubpages(pageId).length;
  const below = useSubpagesBelow(pageId);
  if (!backlinkCount && !below) return null;
  return (
    <div className="lit-backlinks">
      <div className="lit-backlinks-row">
        {backlinkCount > 0 && (
          <button className="lit-ghost-btn" onClick={() => setShowBacklinks((s) => !s)}>
            <I.Link size={14} /> {backlinkCount} backlink{backlinkCount === 1 ? "" : "s"}
          </button>
        )}
        {below && (
          <button className="lit-ghost-btn" onClick={() => jumpToSubpages(below)}>
            <I.Page size={14} /> {subpages} sub-page{subpages === 1 ? "" : "s"}
          </button>
        )}
      </div>
      {showBacklinks && (
        <div className="lit-backlinks-list">
          {backlinks.map((b) => (
            <a
              key={b.id}
              className="lit-backlink"
              data-page-id={b.id}
              {...pageLink(b.id)}
              onContextMenu={(e) => {
                e.preventDefault();
                showPageContextMenu(b.id, e.clientX, e.clientY);
              }}
            >
              <PageIcon icon={b.icon} kind={b.kind} size={14} />
              <span dir="auto">{b.title || "Untitled"}</span>
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

function PageHeader({
  pageId,
  title,
  icon,
  cover,
  kind,
  editable,
  backlinks: first,
  backlinkCount,
  onComment,
}: {
  pageId: string;
  title: string;
  icon: string | null;
  cover: string | null;
  kind: string;
  editable: boolean;
  /** The first backlinks (the page's details carry a few, and the count). */
  backlinks: Crumb[];
  backlinkCount: number;
  onComment?: () => void;
}) {
  const emoji = useAnchor();
  return (
    <div className="lit-page-header">
      {icon && (
        <button className="lit-page-icon" onClick={editable ? emoji.open : undefined}>
          <PageIcon icon={icon} size={78} />
        </button>
      )}
      {(editable || onComment) && (
        <div className="lit-header-controls">
          {editable && !icon && (
            <button
              className="lit-ghost-btn"
              onClick={(e) => {
                emoji.open(e);
              }}
            >
              <I.Smile size={14} /> Add icon
            </button>
          )}
          {editable && !cover && (
            <button
              className="lit-ghost-btn"
              onClick={() => patchPage(pageId, { cover: `cover:${Math.floor(Math.random() * 8)}` })}
            >
              <I.Image size={14} /> Add cover
            </button>
          )}
          {onComment && (
            <button className="lit-ghost-btn" onClick={onComment}>
              <I.Comment size={14} /> Add comment
            </button>
          )}
        </div>
      )}
      <TitleInput pageId={pageId} title={title} editable={editable} database={kind === "database"} />
      <Backlinks pageId={pageId} first={first} backlinkCount={backlinkCount} />
      {emoji.anchor && (
        <Popover anchor={emoji.anchor} onClose={emoji.close} width={400}>
          <EmojiPicker
            onPick={(e) => {
              patchPage(pageId, { icon: e });
              emoji.close();
            }}
            onRemove={
              icon
                ? () => {
                    patchPage(pageId, { icon: null });
                    emoji.close();
                  }
                : undefined
            }
          />
        </Popover>
      )}
    </div>
  );
}

/** Keep the title tall enough for its text when a page or preview changes width. */
export function useTitleArea(value: string) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fit = () => {
      el.style.height = "0px";
      el.style.height = el.scrollHeight + "px";
    };
    fit();
    // Resizing the sidebar or preview can rewrap a title without changing its text.
    if (!el.parentElement || typeof ResizeObserver === "undefined") return;
    let width = el.parentElement.clientWidth;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.target.clientWidth === width) return;
      width = entry.target.clientWidth;
      fit();
    });
    observer.observe(el.parentElement);
    return () => observer.disconnect();
  }, [value]);

  return ref;
}

function TitleInput({
  pageId,
  title,
  editable,
  database,
}: {
  pageId: string;
  title: string;
  editable: boolean;
  database: boolean;
}) {
  const [value, setValue] = useState(title);
  const ref = useTitleArea(value);
  const focused = useRef(false);
  const titleSave = useDeferredSave(250);

  useEffect(() => {
    if (!focused.current) setValue(title);
  }, [title]);

  // Focus the title of a fresh, empty page.
  useEffect(() => {
    if (!title && editable) ref.current?.focus();
  }, []);

  return (
    <textarea
      ref={ref}
      className="lit-title"
      dir="auto"
      rows={1}
      value={value}
      placeholder={database ? "Untitled database" : "Untitled"}
      readOnly={!editable}
      spellCheck
      onFocus={() => (focused.current = true)}
      onBlur={() => {
        focused.current = false;
        titleSave.cancel();
        if (value !== title) void saveTitle(pageId, value);
      }}
      onChange={(e) => {
        const v = e.target.value.replace(/\n/g, "");
        setValue(v);
        // Update the sidebar instantly, persist shortly after.
        queryClient.setQueryData(keys.bootstrap, (b: any) =>
          b ? { ...b, tree: b.tree.map((n: any) => (n.id === pageId ? { ...n, title: v } : n)) } : b,
        );
        titleSave.schedule(() => void saveTitle(pageId, v));
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.defaultPrevented && !isComposing(e.nativeEvent)) {
          e.preventDefault();
          e.currentTarget.blur();
          return;
        }
        // Cmd+Enter is a command of the page's text, not a new line.
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          return;
        }
        if ((e.key === "Enter" || e.key === "ArrowDown") && !e.nativeEvent.isComposing) {
          if (database) {
            // A database has no text editor to receive the rest of a split title.
            if (e.key === "Enter") {
              e.preventDefault();
              e.currentTarget.blur();
            }
            return;
          }
          e.preventDefault();
          // Enter mid-title: the text after the caret becomes a new first block.
          const el = e.currentTarget;
          const at = el.selectionEnd ?? value.length;
          if (e.key === "Enter" && editable && at < value.length) {
            const before = value.slice(0, el.selectionStart ?? at);
            setValue(before);
            titleSave.cancel();
            void saveTitle(pageId, before);
            queryClient.setQueryData(keys.bootstrap, (b: any) =>
              b ? { ...b, tree: b.tree.map((n: any) => (n.id === pageId ? { ...n, title: before } : n)) } : b,
            );
            requestTitleSplit(pageId, value.slice(at));
            return;
          }
          // The page's editor puts the caret at the start of the first block (Editor.tsx).
          requestEditorFocus(pageId);
        }
      }}
    />
  );
}

/** Only while the new page is empty and the writer hasn't moved into its body. */
function NewPageHint({ page, canCreateDatabase }: {
  page: { id: string; parentId: string | null; isPrivate: boolean };
  canCreateDatabase: boolean;
}) {
  const hint = useRef<HTMLDivElement>(null);
  const [, setGone] = useState(false);
  const templates = useAnchor();
  useEffect(() => {
    const done = () => {
      freshPages.delete(page.id);
      setGone(true);
    };
    const startWriting = (id: string) => { if (id === page.id) done(); };
    const root = hint.current?.closest<HTMLElement>(".lit-page-body");
    if (!root) return;
    const ed = () => root.querySelector<HTMLElement>(".lit-editor .bn-editor");
    const hasContent = () => {
      const el = ed();
      if (!el) return false;
      return !!el.textContent || el.querySelectorAll(".bn-block-outer").length > 1 ||
        !!el.querySelector('.bn-block-content:not([data-content-type="paragraph"]), .bn-inline-content [data-inline-content-type]');
    };
    const onFocusIn = (e: FocusEvent) => (e.target as HTMLElement).closest?.(".lit-page .lit-editor") && done();
    const mo = new MutationObserver(() => hasContent() && done());
    mo.observe(root, { subtree: true, childList: true, characterData: true });
    if (hasContent()) done();
    const stopFocus = onEditorFocus(startWriting);
    const stopSplit = onTitleSplit(startWriting);
    root.addEventListener("focusin", onFocusIn);
    return () => {
      mo.disconnect();
      stopFocus();
      stopSplit();
      root.removeEventListener("focusin", onFocusIn);
    };
  }, [page.id]);
  const makeDatabase = async (tasks = false) => {
    const body = hint.current?.closest<HTMLElement>(".lit-page-body");
    if (!body || body.inert || !freshPages.has(page.id)) return;
    const workspace = currentWorkspaceId();
    // Don't let a second click or keystroke turn into a competing edit.
    body.inert = true;
    try {
      const { database } = await api<Pick<PageDetail, "database">>(`pages/${page.id}/database`, { method: "POST", body: tasks ? { tasks } : {} });
      freshPages.delete(page.id);
      if (currentWorkspaceId() !== workspace) return;
      // Preserve local title edits even when the save on blur is still in flight.
      queryClient.setQueryData<PageDetail>(keys.page(page.id), d =>
        d && { ...d, page: { ...d.page, kind: "database" }, database });
      queryClient.invalidateQueries({ queryKey: keys.bootstrap });
    } catch (error) {
      toast((error as Error).message);
      if (currentWorkspaceId() === workspace) queryClient.invalidateQueries({ queryKey: keys.page(page.id) });
    } finally {
      body.inert = false;
      // WebKit can ignore focus until it paints the page without inert.
      const title = body.querySelector<HTMLTextAreaElement>("textarea.lit-title");
      requestAnimationFrame(() => {
        if (title?.isConnected && !title.value && document.activeElement === document.body) title.focus({ preventScroll: true });
      });
    }
  };
  if (!freshPages.has(page.id)) return null;
  return (
    <div ref={hint} className="lit-new-hint">
      <div className="lit-new-hint-text">Press Enter to start writing</div>
      <div className="lit-new-hint-label">Get started with</div>
      {canCreateDatabase && (
        <button className="lit-new-hint-item" onClick={() => void makeDatabase()}>
          <I.Database size={16} /> Database
        </button>
      )}
      {canCreateDatabase && (
        // A database of tasks: a board by Status, My tasks, reminders for the assignees.
        <button className="lit-new-hint-item" onClick={() => void makeDatabase(true)}>
          <I.CircleCheck size={16} /> Tasks
        </button>
      )}
      <button className="lit-new-hint-item" onClick={templates.open}>
        <I.Template size={16} /> Templates
      </button>
      <button className="lit-new-hint-item" onClick={() => window.dispatchEvent(new CustomEvent("literacy:import"))}>
        <I.Import size={16} /> Import
      </button>
      {templates.anchor && (
        <Popover anchor={templates.anchor} onClose={templates.close} width={340}>
          <TemplatesPanel
            onClose={templates.close}
            onUse={async (template) => {
              // The empty page gives way to one made from the template: in the same place, or a
              // new row of the template's database.
              freshPages.delete(page.id);
              await startFromTemplate(template, { parentId: page.parentId, isPrivate: page.isPrivate });
              await api(`pages/${page.id}`, { method: "DELETE" }).catch(() => {});
              await api(`pages/${page.id}/permanent`, { method: "DELETE" }).then(() => forgetPage(page.id), () => {});
              queryClient.invalidateQueries({ queryKey: keys.bootstrap });
            }}
          />
        </Popover>
      )}
    </div>
  );
}

/**
 * A page this person can't open in the app may be published: then this tab shows it as visitors
 * see it (lib/visitor.ts) until it reloads.
 */
function PublishedCopy({ pageId }: { pageId: string }) {
  useEffect(() => {
    let live = true;
    fetchPublicPage(pageId)
      .then((data) => {
        if (live && data && currentPageId(location.pathname) === pageId) enterVisitorMode(data);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [pageId]);
  return null;
}
