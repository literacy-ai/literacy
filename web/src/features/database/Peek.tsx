import { PageFind } from "../../components/editor/PageFind";
// Side peek: opens a database row in a panel on the right.
// The open row is kept in the URL (?p=<rowId>) so reload and Back work.
// Any other page opens in the same kind of panel with Alt+click or "Open in side peek"
// (PagePeek below); it is kept as ?peek=<pageId>, apart from the database's own ?p=.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { hintOf, isComposing, matches, workspaceKeys } from "../../lib/shortcuts";
import { STEP_ROW } from "../../lib/commands";
import { toast } from "../../components/Toast";
import { Popover, useAnchor } from "../../components/Popover";
import { I, PageIcon } from "../../components/Icons";
import { EmojiPicker } from "../../components/EmojiPicker";
import { requestEditorFocus } from "../../lib/editorFocus";
import { Editor } from "../../components/LazyEditor";
import { LoadingBody, LoadError, useLoadedData } from "../../components/LoadingBody";
import { toggleFavorite } from "../../lib/pageActions";
import { type Bootstrap, connectionFailed, keys, patchPage, queryClient, saveTitle, treeMap, useBootstrap, usePage } from "../../lib/api";
import { useDeferredSave } from "../../lib/saveTracker";
import { HistoryButton } from "../../components/HistoryDialog";
import { PageMenu } from "../../components/PageMenu";
import { Backlinks, coverStyle, pageShell, useTitleArea } from "../../components/PageView";
import { ShareButton } from "../sharing/ShareMenu";
import { editorPageTarget } from "../../lib/openEditorLink";
import { currentPageId, isNewTabClick, onNavigate, pageLink, pushInApp } from "../../lib/router";
import type { DatabaseSchema, Page } from "../../../../shared/types";
import { updateRow, useDatabase, type DbData } from "./data";
import { DatabaseView, RowProperties } from "./lazy";
import "./database.css";
import { DI } from "./icons";
import { atLeast, PageAccessProvider, usePageAccess } from "../sharing/access";
import { useSeenPage } from "../inbox/data";
import { isVisitor } from "../../lib/visitor";

// ---- URL state

const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());
window.addEventListener("popstate", notify);
// In-app navigation (lib/router.ts) changes the URL too: a page link clicked in the peek drops it.
onNavigate(notify);

const ROW = "p";
const PAGE = "peek";
const peekParam = (name = ROW) => new URLSearchParams(location.search).get(name);

function subscribePeek(cb: () => void) {
  listeners.add(cb);
  return () => void listeners.delete(cb);
}

export function usePeekId(name = ROW): string | null {
  return useSyncExternalStore(subscribePeek, () => peekParam(name));
}

/** An explicit side peek overrides the view's default for just this history entry. */
export function useSidePeekOverride() {
  return useSyncExternalStore(subscribePeek, () => !!history.state?.litSidePeek);
}

function urlWith(id: string | null, name = ROW) {
  const sp = new URLSearchParams(location.search);
  if (id) {
    // Row and page previews share a single slot, including links inside a preview.
    sp.delete(name === ROW ? PAGE : ROW);
    sp.set(name, id);
  } else sp.delete(name);
  const q = sp.toString();
  return location.pathname + (q ? `?${q}` : "") + location.hash;
}

/** Open a row in the side peek. Switching rows replaces the history entry. */
export function openPeek(id: string, name = ROW, side = false) {
  const cur = peekParam(name);
  if (cur === id && side === !!history.state?.litSidePeek) return;
  const state = { ...history.state, litSidePeek: side };
  if (cur || peekParam(name === ROW ? PAGE : ROW)) history.replaceState(state, "", urlWith(id, name));
  else pushInApp(urlWith(id, name), { ...state, litPeek: true });
  notify();
}

function stepRow(id: string) {
  openPeek(id, ROW, history.state?.litSidePeek);
}

/**
 * Close the peek. If we pushed the history entry, going back keeps history clean (Back after
 * closing does not reopen it). `replace` avoids the asynchronous history.back() when another
 * navigation may follow right away (an outside click on a sidebar link, for example).
 */
export function closePeek(opts: { replace?: boolean; name?: string } = {}) {
  const name = opts.name ?? ROW;
  if (!peekParam(name)) return;
  if (history.state?.litPeek && !opts.replace) history.back();
  else {
    history.replaceState(history.state, "", urlWith(null, name));
    notify();
  }
}

/** Open any page in the side peek (Alt+click on a page link, "Open in side peek"). */
export function openPagePeek(id: string) {
  // A row of the database on screen opens in the database's own peek, with its properties and arrows.
  const open = currentPageId(location.pathname);
  if (id === open) return; // already on screen
  const db = open ? queryClient.getQueryData<DbData>(keys.database(open)) : undefined;
  if (db?.rows.some((r) => r.id === id)) return openPeek(id, ROW, true);
  openPeek(id, PAGE);
}

/**
 * The row the peek shows, and whether it is on its way out: a closed peek stays on screen for its
 * slide-out (pointer events off), instead of vanishing in one frame.
 */
export function useShownPeek(id: string | null, center = false): [string | null, boolean, boolean] {
  const [shown, setShown] = useState({ id, center });
  const [closing, setClosing] = useState(false);
  // Derived from the URL during render, so the panel never unmounts and remounts on the way out.
  if (id && (id !== shown.id || center !== shown.center || closing)) {
    setShown({ id, center });
    setClosing(false);
  } else if (!id && shown.id && !closing) {
    setClosing(true);
  }
  useEffect(() => {
    if (!closing) return;
    const ms = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? 0 : PEEK_OUT_MS;
    const t = setTimeout(() => {
      setShown({ id: null, center: false });
      setClosing(false);
    }, ms);
    return () => clearTimeout(t);
  }, [closing]);
  // Back removes the override from history before the side panel finishes sliding out.
  return [id ?? (closing ? shown.id : null), !id && closing, id ? center : shown.center];
}

// A background link should leave the current preview intact. Alt-click
// switches previews in place, so don't dismiss it before the click arrives.
function keepPreview(e: MouseEvent) {
  if (!(isNewTabClick(e) || e.altKey) || !(e.target instanceof Element)) return false;
  const href = e.target.closest("a")?.getAttribute("href");
  return !!href && !!editorPageTarget(href);
}

// ---- panel

const WIDTH_KEY = "lit-db-peek-width";
/** Matches the lit-db-peek-out animation in database.css. */
const PEEK_OUT_MS = 200;

function usePeekPanel(name: typeof PAGE | typeof ROW, closing: boolean) {
  const panel = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(() => Number(localStorage.getItem(WIDTH_KEY)) || 0);

  useEffect(() => {
    if (closing) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector(".lit-popover, .bn-suggestion-menu, .bn-toolbar, .mantine-Menu-dropdown, .lit-modal-backdrop")) return;
      const t = e.target as HTMLElement;
      // First Esc leaves a text field, second one closes.
      if (t instanceof HTMLElement && panel.current?.contains(t) && (t.isContentEditable || t.matches("textarea, input"))) {
        t.blur();
        panel.current?.focus();
        return;
      }
      closePeek({ name });
    };
    const onDown = (e: MouseEvent) => {
      const t = e.target;
      if (!(t instanceof Element) || panel.current?.contains(t) || keepPreview(e)) return;
      if (t.closest(".lit-popover, .lit-toasts, .lit-modal-backdrop, .mantine-Popover-dropdown, .mantine-Menu-dropdown")) return;
      // A click in the database may open another row.
      if (t.closest(name === ROW ? ".lit-db, .bn-container" : ".bn-ui-container")) return;
      closePeek({ name, replace: true });
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDown);
    };
  }, [name, closing]);

  return { panel, width, resizer: <PeekResizer setWidth={setWidth} /> };
}

function PeekResizer({ setWidth }: { setWidth: (width: number) => void }) {
  const drag = useRef<{ id: number; x: number; width: number } | null>(null);
  const finish = (e?: React.PointerEvent) => {
    if (!drag.current || (e && drag.current.id !== e.pointerId)) return;
    drag.current = null;
    document.body.classList.remove("lit-resizing");
  };
  useEffect(() => finish, []);

  return (
    <div className="lit-db-peek-resizer" style={{ touchAction: "none" }}
      onPointerDown={e => {
        if (e.button !== 0 || drag.current) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { id: e.pointerId, x: e.clientX, width: e.currentTarget.parentElement!.offsetWidth };
        document.body.classList.add("lit-resizing");
      }}
      onPointerMove={e => {
        const start = drag.current;
        if (start?.id !== e.pointerId) return;
        setWidth(Math.max(420, Math.min(window.innerWidth - 120, start.width + start.x - e.clientX)));
      }}
      onPointerUp={e => {
        if (drag.current?.id === e.pointerId) localStorage.setItem(WIDTH_KEY, String(e.currentTarget.parentElement!.offsetWidth));
      }}
      onPointerCancel={finish}
      onLostPointerCapture={finish}
    />
  );
}

export function RowPeek({
  dbId,
  rowId,
  schema,
  order = [],
  dbLocked = false,
  closing = false,
  center = false,
}: {
  dbId: string;
  rowId: string;
  schema: DatabaseSchema;
  order?: string[];
  dbLocked?: boolean;
  /** Closed and sliding out: shown, but no longer reacting. */
  closing?: boolean;
  /** Center peek (the view's "Open pages in"): a dialog in the middle over a dimmed page. */
  center?: boolean;
}) {
  const database = useDatabase(dbId, schema);
  const data = useLoadedData(database, dbId);
  const boot = useBootstrap();
  // The peek sits on the database page: rows have its level unless shared on their own.
  const dbLevel = usePageAccess();
  // The same detail request as a full page supplies access, favorites and backlinks.
  const query = usePage(rowId);
  const detail = useLoadedData(query, rowId);
  useSeenPage(rowId, query.isSuccess && !!detail);
  const unavailable = (query.isError && !connectionFailed(query)) || (database.isError && !connectionFailed(database));
  const row = unavailable ? undefined : data?.rows.find((r) => r.id === rowId) ?? data?.templates.find((r) => r.id === rowId);
  const level = detail?.access ?? dbLevel;
  const [commentsFor, setCommentsFor] = useState<string | null>(null);
  const editable = !!row && !row.deletedAt && !row.locked && atLeast(level, "edit");
  const { panel, width, resizer } = usePeekPanel(ROW, closing);
  const idx = order.indexOf(rowId);

  // Only an access denial or a loaded database can confirm the row is gone.
  useEffect(() => {
    if (unavailable || (data && !row)) closePeek({ replace: true });
  }, [unavailable, data, row]);

  // Ctrl+Shift+K / Ctrl+Shift+J go to the previous / next row.
  useEffect(() => {
    if (closing) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isComposing(e)) return;
      const step = matches(e, workspaceKeys.previousRow) ? -1 : matches(e, workspaceKeys.nextRow) ? 1 : 0;
      if (!step || document.querySelector(".lit-modal-backdrop, .lit-popover, dialog[open]")) return;
      const to = order[idx + step];
      e.preventDefault();
      if (to) stepRow(to);
    };
    const onCommand = (e: Event) => {
      const step = (e as CustomEvent<-1 | 1>).detail;
      const to = order[idx + step];
      if (to) stepRow(to);
      else toast(step < 0 ? "This is the first row" : "This is the last row");
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener(STEP_ROW, onCommand);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener(STEP_ROW, onCommand);
    };
  }, [order, idx, closing]);

  return createPortal(
    <>
    {center && <div className={`lit-db-peek-backdrop ${closing ? "lit-db-peek-closing" : ""}`} onMouseDown={() => closePeek({ replace: true })} />}
    <div
      className={`lit-db-peek ${center ? "lit-db-peek-center" : ""} ${closing ? "lit-db-peek-closing" : ""}`}
      ref={panel}
      tabIndex={-1}
      role="dialog"
      aria-label="Page preview"
      aria-hidden={closing || undefined}
      data-page-id={rowId}
      style={width && !center ? { width } : undefined}
    >
      {!center && resizer}
      <div className="lit-db-peek-top">
        <button className="lit-db-peek-btn" title="Close (Esc)" onClick={() => closePeek()}>
          {center ? <I.Close size={16} /> : <DI.DoubleChevronRight size={18} />}
        </button>
        <a className="lit-db-peek-btn" title="Open as full page" {...pageLink(rowId)}>
          <DI.Expand size={16} />
        </a>
        <span className="lit-db-peek-sep" />
        <button
          className="lit-db-peek-btn"
          title={`Previous page (${hintOf(workspaceKeys.previousRow)})`}
          disabled={idx <= 0}
          onClick={() => idx > 0 && stepRow(order[idx - 1])}
        >
          <I.ChevronDown size={16} style={{ transform: "rotate(180deg)" }} />
        </button>
        <button
          className="lit-db-peek-btn"
          title={`Next page (${hintOf(workspaceKeys.nextRow)})`}
          disabled={idx < 0 || idx >= order.length - 1}
          onClick={() => idx >= 0 && idx < order.length - 1 && stepRow(order[idx + 1])}
        >
          <I.ChevronDown size={16} />
        </button>
        {!closing && <PageFind key={"find-" + rowId} container={panel} />}
        {row && <PeekActions key={rowId} page={detail?.page ?? row} canSeeHistory={atLeast(detail?.access, "edit")} isFavorite={!!detail?.isFavorite} showComments={commentsFor === rowId}
          toggle={() => setCommentsFor(id => id === rowId ? null : rowId)} />}
      </div>
      <div className="lit-db-peek-scroll" key={rowId}>
        {row?.cover && <div className="lit-page-peek-cover" style={coverStyle(row.cover)} />}
        {row && boot.data ? (
          <div className={previewBody(detail?.page ?? row)}>
            <PeekHeader dbId={dbId} page={row} editable={editable} />
            {!detail && connectionFailed(query) && <LoadError message="Couldn’t load page details." retry={() => void query.refetch()} />}
            {detail && <Backlinks pageId={row.id} first={detail.backlinks} backlinkCount={detail.backlinkCount ?? detail.backlinks.length} />}
            <RowProperties page={row} schema={data?.schema ?? schema} level={level} dbLevel={dbLevel} dbLocked={dbLocked} />
            <Editor
              key={row.id}
              pageId={row.id}
              me={boot.data.user}
              users={boot.data.users}
              editable={!row.deletedAt && !row.locked}
              // The database's level until the row's own arrives: rows have it unless shared on
              // their own, and the editor need not wait for a round trip to connect.
              access={level ?? undefined}
              locked={row.locked}
              showComments={commentsFor === rowId}
              onCloseComments={() => setCommentsFor(null)}
              offerComment
              rowDatabaseId={row.isTemplate ? undefined : dbId}
            />
          </div>
        ) : (
          <div className="lit-db-peek-body">
            {/* Row edits need the database cache. Show the verified title until it arrives. */}
            {!unavailable && !data && detail?.page.databaseId === dbId &&
              <PeekHeader key="pending" dbId={dbId} page={detail.page} editable={false} />}
            {connectionFailed(database)
              ? <LoadError message="Couldn’t load rows." retry={() => void database.refetch()} />
              : <LoadingBody />}
          </div>
        )}
      </div>
    </div>
    </>,
    document.body,
  );
}

function previewBody(page: Page) {
  return [
    "lit-db-peek-body",
    page.cover && "lit-page-peek-has-cover",
    page.smallText && "lit-small-text",
    page.fullWidth && "lit-full-width",
    `lit-font-${page.font}`,
  ].filter(Boolean).join(" ");
}

function PeekActions({ page, isFavorite, canSeeHistory, showComments, toggle }: {
  canSeeHistory: boolean;
  page: Page;
  isFavorite: boolean;
  showComments: boolean;
  toggle: () => void;
}) {
  const menu = useAnchor();
  const pageId = page.id;
  // Visitors of a published page have no account to share, keep or comment with.
  if (isVisitor()) return null;
  return (
    <>
      <div className="lit-page-peek-actions">
        <ShareButton pageId={pageId} />
        {canSeeHistory && !page.deletedAt && <HistoryButton className="lit-db-peek-btn lit-topbar-history" pageId={pageId} locked={page.locked} />}
        {page.kind !== "database" && (
          <button
            className={`lit-db-peek-btn ${showComments ? "lit-active" : ""}`}
            title="View all comments"
            aria-pressed={showComments}
            onClick={toggle}
          >
            <I.Comment />
          </button>
        )}
        <button className="lit-db-peek-btn lit-page-peek-fav" title={isFavorite ? "Remove from Favorites" : "Add to Favorites"} onClick={() => void toggleFavorite(pageId, isFavorite)}>
          <I.Star filled={isFavorite} />
        </button>
        <button className="lit-db-peek-btn" title="Style, export, and more…" onClick={menu.open}>
          <I.Dots />
        </button>
      </div>
      {menu.anchor && <PageMenu pageId={pageId} anchor={menu.anchor} onClose={menu.close} extended />}
    </>
  );
}

// ---- any page in the side peek

/**
 * The side peek for ordinary pages, mounted once by the app. It shows the page's icon, title and
 * content (with a database row's properties); Esc, the » button or a click outside close it, and
 * "Open as full page" opens it.
 */
export function PagePeek() {
  const id = usePeekId(PAGE);
  const [shown, closing] = useShownPeek(id);
  useEffect(() => {
    const on = (e: Event) => openPagePeek((e as CustomEvent).detail.pageId);
    window.addEventListener("literacy:peek", on);
    return () => window.removeEventListener("literacy:peek", on);
  }, []);
  return shown ? <PagePeekPanel key={shown} pageId={shown} closing={closing} /> : null;
}

function PagePeekPanel({ pageId, closing }: { pageId: string; closing: boolean }) {
  const query = usePage(pageId);
  const detail = useLoadedData(query, pageId);
  useSeenPage(pageId, query.isSuccess && !!detail);
  const boot = useBootstrap();
  // Start sync alongside the details if this workspace already knows the page and its access.
  const unavailable = query.isError && !connectionFailed(query);
  const node = boot.data && treeMap(boot.data.tree).get(pageId);
  const data = detail ?? (!unavailable && !query.data && node?.level && boot.data ? pageShell(pageId, node, boot.data) : undefined);
  const { panel, width, resizer } = usePeekPanel(PAGE, closing);
  const close = (replace = false) => closePeek({ name: PAGE, replace });
  const [showComments, setShowComments] = useState(false);
  const page = data?.page;
  const level = data?.access ?? null;
  const editable = !!page && !page.deletedAt && !page.locked && atLeast(level, "edit");
  // A database shows its views and rows: the schema comes with the details, or with its rows.
  const isDatabase = page?.kind === "database" || node?.kind === "database";
  const dbQuery = useDatabase(isDatabase && !detail?.database ? pageId : null);
  const dbData = useLoadedData(dbQuery, pageId);
  const database = isDatabase ? (detail?.database ?? dbData?.schema ?? null) : null;

  // A transient failure leaves the preview open for retry.
  useEffect(() => {
    if (unavailable) close(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unavailable]);

  return createPortal(
    <div
      className={`lit-db-peek lit-page-peek ${closing ? "lit-db-peek-closing" : ""}`}
      ref={panel}
      tabIndex={-1}
      role="dialog"
      aria-label="Page preview"
      aria-hidden={closing || undefined}
      data-page-id={pageId}
      style={width ? { width } : undefined}
    >
      {resizer}
      <div className="lit-db-peek-top">
        <button className="lit-db-peek-btn" title="Close (Esc)" onClick={() => close()}>
          <DI.DoubleChevronRight size={18} />
        </button>
        <a className="lit-db-peek-btn" title="Open as full page" {...pageLink(pageId)}>
          <DI.Expand size={16} />
        </a>
        {!closing && <PageFind key={pageId} container={panel} />}
        {page && <PeekActions page={page} canSeeHistory={atLeast(level, "edit")} isFavorite={!!data.isFavorite} showComments={showComments} toggle={() => setShowComments(v => !v)} />}
      </div>
      <div className="lit-db-peek-scroll">
        {page?.cover && <div className="lit-page-peek-cover" style={coverStyle(page.cover)} />}
        {page && boot.data ? (
          <div className={previewBody(page)} key={page.id}>
            <PeekHeader page={page} editable={editable} />
            {!detail && connectionFailed(query) && <LoadError message="Couldn’t load page details." retry={() => void query.refetch()} />}
            <Backlinks pageId={page.id} first={data.backlinks} backlinkCount={data.backlinkCount ?? data.backlinks.length} />
            {page.databaseId && data?.database && <RowProperties page={page} schema={data.database} level={level} />}
            {page.kind === "database" ? (
              database ? (
                <PageAccessProvider value={level}>
                  <DatabaseView pageId={page.id} schema={database} locked={page.locked} peek />
                </PageAccessProvider>
              ) : dbQuery.isError || dbQuery.isPaused ? (
                <LoadError message="Couldn’t load database." retry={() => void dbQuery.refetch()} />
              ) : (
                <LoadingBody kind="rows" />
              )
            ) : (
              <Editor
                key={page.id}
                pageId={page.id}
                me={boot.data.user}
                users={boot.data.users}
                editable={!page.deletedAt && !page.locked}
                access={level ?? undefined}
                locked={page.locked}
                showComments={showComments}
                onCloseComments={() => setShowComments(false)}
                offerComment={!!page.databaseId}
                rowDatabaseId={!page.isTemplate ? page.databaseId : null}
              />
            )}
          </div>
        ) : (
          <div className="lit-db-peek-body">
            {connectionFailed(query)
              ? <LoadError message="Couldn’t load page." retry={() => void query.refetch()} />
              : <LoadingBody />}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

function PeekHeader({ page, editable, dbId }: { page: Page; editable: boolean; dbId?: string }) {
  const [value, setValue] = useState(page.title);
  const titleSave = useDeferredSave(300);
  const ref = useTitleArea(value);
  const [emoji, setEmoji] = useState<HTMLElement | null>(null);
  useEffect(() => {
    // Focus alone must not hide a collaborator’s rename.
    if (!titleSave.pending()) setValue(page.title);
  }, [page.title, titleSave]);

  useEffect(() => {
    // Autofocus row titles on desktop, but avoid opening a touch keyboard just to read.
    if (dbId && editable && (!page.title || window.matchMedia("(min-width: 768px) and (pointer: fine)").matches)) {
      ref.current?.focus({ preventScroll: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const save = (patch: Partial<Pick<Page, "title" | "icon">>) => {
    if (dbId) updateRow(dbId, page.id, patch);
    else if (patch.title !== undefined) void saveTitle(page.id, patch.title);
    else patchPage(page.id, patch).catch((e) => toast((e as Error).message));
  };
  return (
    <div className="lit-db-peek-header">
      {page.icon ? (
        <button className="lit-db-peek-icon" disabled={!editable} onClick={(e) => setEmoji(e.currentTarget)}>
          <PageIcon icon={page.icon} size={48} />
        </button>
      ) : !editable ? null : (
        <div className="lit-db-peek-controls">
          <button className="lit-ghost-btn" onClick={(e) => setEmoji(e.currentTarget)}>
            <I.Smile size={14} /> Add icon
          </button>
        </div>
      )}
      <textarea
        ref={ref}
        className="lit-db-peek-title"
        dir="auto"
        rows={1}
        value={value}
        placeholder={page.kind === "database" ? "Untitled database" : "Untitled"}
        readOnly={!editable}
        onBlur={titleSave.flush}
        onChange={(e) => {
          const v = e.target.value.replace(/\n/g, "");
          setValue(v);
          // The sidebar follows as you type, like the page's own title.
          if (!dbId) queryClient.setQueryData<Bootstrap>(keys.bootstrap, b =>
            b ? { ...b, tree: b.tree.map(n => (n.id === page.id ? { ...n, title: v } : n)) } : b,
          );
          titleSave.schedule(() => {
            if (v !== page.title) save({ title: v });
          });
        }}
        onKeyDown={(e) => {
          if (!e.nativeEvent.isComposing && (e.key === "Enter" || e.key === "ArrowDown")) {
            e.preventDefault();
            if (page.kind !== "database") requestEditorFocus(page.id);
          }
        }}
      />
      {emoji && (
        <Popover anchor={emoji} onClose={() => setEmoji(null)} width={400}>
          <EmojiPicker
            onPick={(icon) => {
              save({ icon });
              setEmoji(null);
            }}
            onRemove={
              page.icon
                ? () => {
                    save({ icon: null });
                    setEmoji(null);
                  }
                : undefined
            }
          />
        </Popover>
      )}
    </div>
  );
}
