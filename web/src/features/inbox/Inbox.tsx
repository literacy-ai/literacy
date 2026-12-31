import { Avatar as SharedAvatar } from "../../components/Avatar";
// Inbox: a sidebar row with an unread badge that opens a panel next to the sidebar.
// Items: who did what where, a preview, when, an unread dot; hover to mark read or archive.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useMenuAnchor } from "../../components/ContextMenu";
import { openPageTab } from "../../lib/pageTabs";
import { backgroundClick, openPage, showPageContextMenu } from "../../lib/router";
import { I, PageIcon } from "../../components/Icons";
import { useSubmenu } from "../../components/menuKeys";
import { MenuDivider, MenuItem, Popover, useAnchor } from "../../components/Popover";
import {
  INBOX_CATEGORIES,
  NOTIFY_LABEL,
  inboxVerb,
  isInboxCategory,
  type InboxActor,
  type InboxCategory,
  type InboxItem,
  type InboxView,
  type NotifyLevel,
} from "../../../../shared/inbox";
import { answerAccessRequest, markAll, markItems, reactToComment, replyToThread, setNotifyLevel, useFollowing, useInbox, useUnreadCount } from "./data";
import { useUnsavedDraft } from "../../lib/saveTracker";
import { LEVEL_INFO, levelLabel, type AccessLevel } from "../sharing/access";
import { toast } from "../../components/Toast";
import { focusInPage } from "./focus";
import { WorkspaceInvitations, useWorkspaceInvitations } from "./WorkspaceInvitations";
import { isPhone, usePhone } from "../../lib/phone";
import { PushInboxBanner } from "../push/PushPrompt";
import { dateLabel } from "../../../../shared/blocks";
import "./inbox.css";

// ---------------------------------------------------------------------------
// Sidebar row

/** `onOpen`: also called when the panel opens (on phones the sidebar drawer gets out of the way).
 *  `onBack`: called when the panel opened from this row is closed with its close button (phones: back to the drawer). */
export function InboxButton({ onOpen, onBack }: { onOpen?: () => void; onBack?: () => void } = {}) {
  const [open, setOpen] = useState(false);
  const pending = useWorkspaceInvitations().data?.length ?? 0;
  const unread = useUnreadCount();
  const count = unread + pending;
  const ref = useRef<HTMLButtonElement>(null);
  const fromRow = useRef(false);
  // The "Open inbox" command.
  useEffect(() => {
    const show = () => setOpen((o) => {
      if (!o) {
        fromRow.current = false;
        onOpen?.();
      }
      return true;
    });
    window.addEventListener("literacy:inbox", show);
    return () => window.removeEventListener("literacy:inbox", show);
  }, [onOpen]);
  return (
    <>
      <button
        ref={ref}
        className={`lit-side-btn lit-inbox-btn ${open ? "lit-active" : ""}`}
        aria-label={`Inbox${unread ? `, ${unread} unread` : ""}${pending ? `, ${pending} workspace invitation${pending === 1 ? "" : "s"}` : ""}`}
        aria-expanded={open}
        onClick={() => {
          if (!open) {
            fromRow.current = true;
            onOpen?.();
          }
          setOpen((o) => !o);
        }}
      >
        <span className="lit-side-icon">
          <InboxIcon />
        </span>
        <span className="lit-side-label">Inbox</span>
        {count > 0 && (
          <span className="lit-inbox-badge" data-testid="inbox-badge">
            {count > 99 ? "99+" : count}
          </span>
        )}
      </button>
      {open && (
        <InboxPanel
          button={ref.current}
          onClose={() => setOpen(false)}
          onBack={() => {
            setOpen(false);
            if (fromRow.current) onBack?.();
          }}
        />
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Panel

/** Titles and chips of the views. */
const VIEW_LABEL: Record<InboxView, string> = { inbox: "Inbox", unread: "Unread", archived: "Archived", all: "All updates" };
/** Filter menu labels. */
const VIEW_OPTION: Record<InboxView, string> = {
  inbox: "Unread and read",
  unread: "Unread only",
  archived: "Archived",
  all: "All workspace updates",
};
const CATEGORIES = Object.keys(INBOX_CATEGORIES) as InboxCategory[];

function storedView(): InboxView {
  const v = localStorage.getItem("lit:inbox-view");
  return v === "unread" || v === "archived" || v === "all" ? v : "inbox";
}

function storedTypes(): InboxCategory[] {
  const raw = localStorage.getItem("lit:inbox-types");
  return raw ? raw.split(",").filter(isInboxCategory) : [];
}

/** The panel sits against the sidebar's right edge and follows it when the sidebar is resized. */
function useSidebarEdge(button: HTMLElement | null) {
  const [left, setLeft] = useState(() => edge(button));
  useLayoutEffect(() => {
    const side = button?.closest(".lit-sidebar");
    const update = () => setLeft(edge(button));
    update();
    if (!side) return;
    const ro = new ResizeObserver(update);
    ro.observe(side);
    window.addEventListener("resize", update);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [button]);
  return left;
}

function edge(button: HTMLElement | null) {
  const r = button?.closest(".lit-sidebar")?.getBoundingClientRect();
  return r && r.width > 0 ? Math.round(r.right) : 0;
}

type Group = { pageId: string; items: InboxItem[] };

/** Notifications of the same page together: groups in the order of their newest notification. */
function groupByPage(items: InboxItem[]): Group[] {
  const byPage = new Map<string, Group>();
  for (const it of items) {
    let g = byPage.get(it.page.id);
    if (!g) byPage.set(it.page.id, (g = { pageId: it.page.id, items: [] }));
    g.items.push(it);
  }
  return [...byPage.values()];
}

export function InboxPanel({ button, onClose, onBack = onClose }: { button: HTMLElement | null; onClose: () => void; onBack?: () => void }) {
  const phone = usePhone();
  const [view, setView] = useState<InboxView>(storedView);
  const [types, setTypes] = useState<InboxCategory[]>(storedTypes);
  const [selected, setSelected] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const q = useInbox(view, types);
  const invitations = useWorkspaceInvitations();
  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  const groups = useMemo(() => groupByPage(items), [q.data]);
  const filter = useAnchor();
  const more = useMenuAnchor();
  const ref = useRef<HTMLDivElement>(null);
  const left = useSidebarEdge(button);
  const now = useNow();

  // Closes on a click outside (the page, other sidebar rows) and on Escape.
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement;
      if (ref.current?.contains(t) || t.closest?.(".lit-popover, .lit-inbox-btn, .lit-modal-backdrop")) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || document.querySelector(".lit-popover")) return;
      // Escape in a reply box closes the box, not the Inbox.
      if ((e.target as HTMLElement | null)?.closest?.(".lit-inbox-reply")) return;
      onClose();
    };
    const t = setTimeout(() => document.addEventListener("mousedown", onDown, true), 0);
    document.addEventListener("keydown", onKey);
    return () => {
      clearTimeout(t);
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const pickView = (v: InboxView) => {
    setView(v);
    localStorage.setItem("lit:inbox-view", v);
    filter.close();
  };

  const toggleType = (c: InboxCategory) => {
    const next = types.includes(c) ? types.filter((x) => x !== c) : CATEGORIES.filter((x) => x === c || types.includes(x));
    setTypes(next);
    localStorage.setItem("lit:inbox-types", next.join(","));
  };

  const open = (it: InboxItem) => {
    setSelected(it.id);
    if (!it.readAt) void markItems([it.id], { read: true });
    openPage(it.page.id);
    focusInPage(it.page.id, { blockId: it.blockId, threadId: it.threadId });
    // On a phone the Inbox covers the page: get out of the way.
    if (isPhone()) onClose();
  };

  const onScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    if (q.hasNextPage && !q.isFetchingNextPage && el.scrollTop + el.clientHeight > el.scrollHeight - 200) void q.fetchNextPage();
  };

  const filtered = view !== "inbox" || types.length > 0;
  const hasUnread = items.some((it) => !it.readAt && !it.archivedAt);
  const row = (it: InboxItem) => <InboxRow key={it.id} item={it} now={now} selected={selected === it.id} onOpen={() => open(it)} />;

  return createPortal(
    <div ref={ref} className="lit-inbox-panel" style={{ left }} role="dialog" aria-label="Inbox">
      <div className="lit-inbox-head" onContextMenu={more.context}>
        <div className="lit-inbox-title">{view === "inbox" ? "Inbox" : VIEW_LABEL[view]}</div>
        <div className="lit-inbox-head-actions">
          <button
            className={`lit-icon-btn ${filtered ? "lit-inbox-filtered" : ""} ${filter.anchor ? "lit-active" : ""}`}
            title="Filter"
            aria-label="Filter"
            onClick={filter.open}
          >
            <FilterIcon />
          </button>
          <button className={`lit-icon-btn ${more.anchor ? "lit-active" : ""}`} title="More" aria-label="More" onClick={more.open}>
            <I.Dots size={16} />
          </button>
          {/* On a phone the panel fills the screen: "«" would read as "collapse the sidebar". */}
          <button className="lit-icon-btn lit-inbox-close" title="Close" aria-label="Close inbox" onClick={onBack}>
            {phone ? <I.Close size={20} /> : <I.DoubleChevronLeft size={16} />}
          </button>
        </div>
      </div>
      {filtered && (
        <div className="lit-inbox-chips">
          {view !== "inbox" && (
            <button className="lit-inbox-chip" onClick={() => pickView("inbox")} title="Back to Inbox">
              {VIEW_LABEL[view]} <I.Close size={10} />
            </button>
          )}
          {types.map((c) => (
            <button key={c} className="lit-inbox-chip" onClick={() => toggleType(c)} title={`Stop filtering by ${INBOX_CATEGORIES[c].label}`}>
              {INBOX_CATEGORIES[c].label} <I.Close size={10} />
            </button>
          ))}
        </div>
      )}
      <div className="lit-inbox-list" onScroll={onScroll}>
        <PushInboxBanner />
        <WorkspaceInvitations invitations={invitations} />
        {groups.map((g) => {
          if (g.items.length === 1) return row(g.items[0]);
          const page = g.items[0].page;
          const isCollapsed = collapsed.has(g.pageId);
          const unread = g.items.filter((it) => !it.readAt && !it.archivedAt).length;
          return (
            <div key={`g:${g.pageId}`} className={`lit-inbox-group ${isCollapsed ? "lit-collapsed" : ""}`} data-page={g.pageId}>
              <button
                className="lit-inbox-group-head"
                onContextMenu={e => {
                  e.preventDefault();
                  showPageContextMenu(page.id, e.clientX, e.clientY);
                }}
                aria-expanded={!isCollapsed}
                title={isCollapsed ? "Show notifications" : "Hide notifications"}
                onClick={() =>
                  setCollapsed((s) => {
                    const next = new Set(s);
                    if (!next.delete(g.pageId)) next.add(g.pageId);
                    return next;
                  })
                }
              >
                <span className="lit-inbox-group-caret" aria-hidden>
                  <I.ChevronDown size={10} />
                </span>
                <span className="lit-inbox-group-icon">
                  <PageIcon icon={page.icon} kind={page.kind} size={14} />
                </span>
                <span className="lit-inbox-group-title">{page.title || "Untitled"}</span>
                <span className="lit-inbox-group-count" aria-label={`${g.items.length} notifications${unread ? `, ${unread} unread` : ""}`}>
                  {unread > 0 && <span className="lit-inbox-group-dot" />}
                  {g.items.length}
                </span>
              </button>
              {!isCollapsed && g.items.map(row)}
            </div>
          );
        })}
        {q.isFetchingNextPage && <div className="lit-inbox-more">Loading…</div>}
        {!q.isLoading && !invitations.isLoading && !invitations.data?.length && items.length === 0 && <Empty view={view} types={types} />}
      </div>

      {filter.anchor && (
        <Popover anchor={filter.anchor} onClose={filter.close} placement="bottom-end" width={230}>
          <div className="lit-menu-label-row">Show</div>
          {(["inbox", "unread", "archived", "all"] as InboxView[]).map((v) => (
            <MenuItem key={v} label={VIEW_OPTION[v]} hint={view === v ? <Check /> : undefined} onClick={() => pickView(v)} />
          ))}
          <MenuDivider />
          <div className="lit-menu-label-row">Type</div>
          {CATEGORIES.map((c) => (
            <button key={c} className="lit-menu-item" role="menuitemcheckbox" aria-checked={types.includes(c)} onClick={() => toggleType(c)}>
              <span className="lit-menu-icon">
                <CategoryIcon category={c} />
              </span>
              <span className="lit-menu-label">{INBOX_CATEGORIES[c].label}</span>
              {types.includes(c) && (
                <span className="lit-menu-hint">
                  <Check />
                </span>
              )}
            </button>
          ))}
        </Popover>
      )}
      {more.anchor && (
        <Popover anchor={more.anchor} onClose={more.close} placement={more.anchor instanceof HTMLElement ? "bottom-end" : "bottom-start"} width={220}>
          <MenuItem
            icon={<CheckAllIcon />}
            label="Mark all as read"
            onClick={() => {
              more.close();
              void markAll({ read: true });
            }}
          />
          <MenuItem
            icon={<ArchiveIcon />}
            label="Archive all"
            onClick={() => {
              more.close();
              void markAll({ archived: true });
            }}
          />
          <MenuItem
            icon={<ArchiveIcon />}
            label="Archive read"
            onClick={() => {
              more.close();
              void markAll({ archived: true, onlyRead: true });
            }}
          />
          {!hasUnread && view === "unread" && <div className="lit-menu-empty">Nothing unread</div>}
        </Popover>
      )}
    </div>,
    document.body,
  );
}

function Empty({ view, types }: { view: InboxView; types: InboxCategory[] }) {
  const [title, text] =
    view === "archived"
      ? ["No archived notifications", "Notifications you archive show up here."]
      : view === "unread"
        ? ["You're all caught up", "No unread notifications."]
        : types.length === 1 && types[0] === "mentions"
          ? ["No mentions", "When someone @mentions you, it shows up here."]
          : types.length
            ? ["Nothing here", `No ${types.map((c) => INBOX_CATEGORIES[c].label.toLowerCase()).join(" or ")} notifications.`]
            : ["You're all caught up",
              "You'll be notified here about @mentions, replies to your comments, comments on pages you follow, assignments, pages shared with you and requests for access."];
  return (
    <div className="lit-inbox-empty">
      <div className="lit-inbox-empty-art" aria-hidden>
        <InboxIcon size={36} />
      </div>
      <div className="lit-inbox-empty-title">{title}</div>
      <div className="lit-inbox-empty-text">{text}</div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// One notification

const LEVEL: Record<string, string> = { full: "Full access", edit: "Can edit", comment: "Can comment", view: "Can view" };
/** Quick reactions shown above the full picker. */
const REACTIONS = ["👍", "❤️", "😄", "🎉", "👀", "✅"];

function InboxRow({ item, now, selected, onOpen }: { item: InboxItem; now: number; selected: boolean; onOpen: () => void }) {
  const unread = !item.readAt && !item.archivedAt;
  const isComment = item.type === "reply" || item.type === "comment" || item.type === "comment_mention";
  // Reply and react without leaving the Inbox: for comments, when the reader may comment on the page.
  const canAnswer = isComment && !!item.threadId && !!item.commentId && item.canComment !== false;
  const [replying, setReplying] = useState(false);
  const [replies, setReplies] = useState<string[]>([]);
  const [reacted, setReacted] = useState<string[]>([]);
  const react = useAnchor();
  const more = useMenuAnchor();
  const stop = (fn: () => void) => (e: React.MouseEvent) => {
    e.stopPropagation();
    fn();
  };

  const openBackground = (e: React.MouseEvent) => {
    if (!backgroundClick(e) || !(e.target instanceof Element) || !e.currentTarget.contains(e.target) ||
        e.target.closest('button, a, input, textarea, select, [contenteditable="true"]')) return false;
    e.preventDefault();
    if (e.type !== "mousedown") openPageTab(item.page.id, true, item.blockId ? "#" + item.blockId : "");
    return true;
  };

  const toggleReaction = async (emoji: string) => {
    react.close();
    const on = !reacted.includes(emoji);
    setReacted((l) => (on ? [...l, emoji] : l.filter((x) => x !== emoji)));
    try {
      await reactToComment(item.page.id, item.threadId!, item.commentId!, emoji, on);
      if (!item.readAt) void markItems([item.id], { read: true });
    } catch (e) {
      setReacted((l) => (on ? l.filter((x) => x !== emoji) : [...l, emoji]));
      toast((e as Error).message);
    }
  };

  const sendReply = async (text: string) => {
    await replyToThread(item.page.id, item.threadId!, text);
    setReplies((l) => [...l, text]);
    setReplying(false);
    if (!item.readAt) void markItems([item.id], { read: true });
  };

  return (
    <div
      className={`lit-inbox-item ${unread ? "lit-unread" : ""} ${selected ? "lit-selected" : ""} ${react.anchor || more.anchor ? "lit-menu-open" : ""}`}
      role="button"
      tabIndex={0}
      data-id={item.id}
      data-type={item.type}
      onContextMenu={more.context}
      onMouseDown={openBackground}
      onAuxClick={openBackground}
      onClick={e => { if (!openBackground(e)) onOpen(); }}
      onKeyDown={(e) => {
        // Keys typed in the reply box or on the row's buttons are theirs.
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen();
        }
      }}
    >
      {unread && <span className="lit-inbox-dot" aria-label="Unread" />}
      {item.type === "reminder" ? (
        <span className="lit-inbox-avatar lit-inbox-reminder-icon" aria-hidden>
          <AlarmIcon />
        </span>
      ) : (
        <Avatar actor={item.actor} />
      )}
      <div className="lit-inbox-body">
        <div className="lit-inbox-line">
          <span className="lit-inbox-text">
            <span className="lit-inbox-actor">{item.type === "reminder" ? "Reminder" : (item.actor?.name ?? "Someone")}</span> {inboxVerb(item)}{" "}
            <span className="lit-inbox-page" title={item.page.path ? `${item.page.path} / ${item.page.title || "Untitled"}` : undefined}>
              <span className="lit-inbox-page-icon">
                <PageIcon icon={item.page.icon} kind={item.page.kind} size={14} />
              </span>
              <span className="lit-inbox-page-title" dir="auto">{item.page.title || "Untitled"}</span>
            </span>
          </span>
          <span className="lit-inbox-time" title={new Date(item.createdAt).toLocaleString(undefined, { dateStyle: "full", timeStyle: "short" })}>
            {when(item.createdAt, now)}
          </span>
        </div>
        {item.type === "assigned" ? (
          <div className="lit-inbox-prop">
            <span className="lit-inbox-prop-name">
              <PersonIcon /> {item.meta.property ?? "Person"}
            </span>
            <span className="lit-inbox-prop-db">in {item.meta.database || "a database"}</span>
          </div>
        ) : item.type === "shared" ? (
          <div className="lit-inbox-prop">
            <span className="lit-inbox-prop-name">{LEVEL[item.meta.level ?? ""] ?? "Shared"}</span>
            {item.page.path && <span className="lit-inbox-prop-db">in {item.page.path}</span>}
          </div>
        ) : item.type === "access_request" ? (
          <AccessRequest item={item} />
        ) : item.type === "reminder" && item.meta.property ? (
          <div className="lit-inbox-prop">
            <span className="lit-inbox-prop-name">
              <AlarmIcon size={12} /> {item.meta.property}: {item.meta.date ? dateLabel(item.meta.date, item.meta.time ?? "") : ""}
            </span>
            <span className="lit-inbox-prop-db">in {item.meta.database || "a database"}</span>
          </div>
        ) : (
          item.snippet && <div dir="auto" className={`lit-inbox-snippet ${isComment ? "lit-inbox-snippet-comment" : ""}`}>{item.snippet}</div>
        )}
        {reacted.length > 0 && (
          <div className="lit-inbox-reactions" onClick={(e) => e.stopPropagation()}>
            {reacted.map((emoji) => (
              <button key={emoji} className="lit-inbox-reaction" title="Remove your reaction" aria-label={`Remove reaction ${emoji}`} onClick={() => void toggleReaction(emoji)}>
                {emoji} <span>1</span>
              </button>
            ))}
          </div>
        )}
        {replies.map((text, i) => (
          <div key={i} className="lit-inbox-replied">
            <span className="lit-inbox-replied-who">You replied</span> <bdi>{text}</bdi>
          </div>
        ))}
        {canAnswer && replying && <ReplyBox onSend={sendReply} onCancel={() => setReplying(false)} />}
      </div>
      <div className="lit-inbox-actions" onClick={(e) => e.stopPropagation()}>
        {canAnswer && (
          <>
            <ActionButton label="Add reaction" onClick={(e) => (e.stopPropagation(), react.open(e))} icon={<I.Smile size={16} />} />
            <ActionButton label="Reply" onClick={stop(() => setReplying(true))} icon={<ReplyIcon />} />
          </>
        )}
        <ActionButton
          label={unread ? "Mark as read" : "Mark as unread"}
          onClick={stop(() => void markItems([item.id], { read: !item.readAt }))}
          icon={unread ? <CheckIcon /> : <UnreadIcon />}
        />
        <ActionButton
          label={item.archivedAt ? "Move to inbox" : "Archive"}
          onClick={stop(() => void markItems([item.id], { archived: !item.archivedAt }))}
          icon={item.archivedAt ? <UnarchiveIcon /> : <ArchiveIcon />}
        />
        <ActionButton label="More actions" onClick={(e) => (e.stopPropagation(), more.open(e))} icon={<I.Dots size={16} />} />
      </div>
      {canAnswer && react.anchor && (
        <Popover anchor={react.anchor} onClose={react.close} placement="bottom-end" className="lit-inbox-react-menu">
          <div className="lit-inbox-react-row" onClick={(e) => e.stopPropagation()}>
            {REACTIONS.map((emoji) => (
              <button
                key={emoji}
                className={`lit-inbox-react ${reacted.includes(emoji) ? "lit-active" : ""}`}
                aria-label={`React with ${emoji}`}
                aria-pressed={reacted.includes(emoji)}
                onClick={() => void toggleReaction(emoji)}
              >
                {emoji}
              </button>
            ))}
          </div>
        </Popover>
      )}
      {more.anchor && (
        <Popover anchor={more.anchor} onClose={more.close} placement={more.anchor instanceof HTMLElement ? "bottom-end" : "bottom-start"} width={240}>
          <div onClick={(e) => e.stopPropagation()}>
            {!(more.anchor instanceof HTMLElement) && <>
              <MenuItem icon={<I.Page />} label="Open page" onClick={() => { more.close(); onOpen(); }} />
              <MenuItem icon={<I.Plus />} label="Open in new tab" onClick={() => { more.close(); openPageTab(item.page.id); }} />
              <MenuDivider />
            </>}
            {item.page.kind !== "database" && (
              <>
                <div className="lit-menu-label-row">Notify me</div>
                <NotifyOptions pageId={item.page.id} onDone={more.close} />
                <MenuDivider />
              </>
            )}
            <MenuItem
              icon={unread ? <CheckIcon /> : <UnreadIcon />}
              label={unread ? "Mark as read" : "Mark as unread"}
              onClick={() => {
                more.close();
                void markItems([item.id], { read: !item.readAt });
              }}
            />
            <MenuItem
              icon={item.archivedAt ? <UnarchiveIcon /> : <ArchiveIcon />}
              label={item.archivedAt ? "Move to inbox" : "Archive"}
              onClick={() => {
                more.close();
                void markItems([item.id], { archived: !item.archivedAt });
              }}
            />
          </div>
        </Popover>
      )}
    </div>
  );
}

/** "Reply…" under a comment notification: Enter sends, Shift+Enter adds a line, Escape closes. */
function ReplyBox({ onSend, onCancel }: { onSend: (text: string) => Promise<void>; onCancel: () => void }) {
  const [text, setText] = useState("");
  useUnsavedDraft(!!text.trim());
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => ref.current?.focus(), []);
  // On a phone the keyboard shrinks the panel (mobile.css): keep the focused box in view above it.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv || !isPhone()) return;
    const show = () => {
      const el = ref.current;
      const box = el?.closest<HTMLElement>(".lit-inbox-reply");
      const list = el?.closest<HTMLElement>(".lit-inbox-list");
      if (!el || !box || !list || document.activeElement !== el) return;
      const l = list.getBoundingClientRect();
      const b = box.getBoundingClientRect();
      if (b.bottom > l.bottom - 8) list.scrollTop += b.bottom - l.bottom + 8;
      else if (b.top < l.top + 8) list.scrollTop -= l.top + 8 - b.top;
    };
    show();
    vv.addEventListener("resize", show);
    return () => vv.removeEventListener("resize", show);
  }, []);
  // Grows with its text, up to a few lines.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [text]);
  const send = async () => {
    const t = text.trim();
    if (!t || busy) return;
    setBusy(true);
    try {
      await onSend(t);
    } catch (e) {
      toast((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <div className="lit-inbox-reply" onClick={(e) => e.stopPropagation()}>
      <textarea
        ref={ref}
        rows={1}
        dir="auto"
        value={text}
        placeholder="Reply…"
        aria-label="Reply"
        maxLength={5000}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            void send();
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onCancel();
          }
        }}
      />
      <button className="lit-inbox-reply-send" title="Send" aria-label="Send reply" disabled={!text.trim() || busy} onClick={() => void send()}>
        <SendIcon />
      </button>
    </div>
  );
}

/** A request for access: who asks, then Approve (at a level) and Decline, or how it ended. */
function AccessRequest({ item }: { item: InboxItem }) {
  const asked = (item.meta.level ?? "view") as AccessLevel;
  const [level, setLevel] = useState<AccessLevel>(asked in LEVEL ? asked : "view");
  const [busy, setBusy] = useState(false);
  const picker = useAnchor();
  const status = item.meta.status ?? "pending";
  const answer = async (a: "approve" | "decline") => {
    if (!item.meta.requestId || busy) return;
    setBusy(true);
    try {
      await answerAccessRequest(item.meta.requestId, a, a === "approve" ? level : undefined);
      toast(a === "approve" ? `${item.actor?.name ?? "They"} can now open this page` : "Request declined");
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="lit-inbox-request" onClick={(e) => e.stopPropagation()}>
      {item.meta.email && <div className="lit-inbox-request-email">{item.meta.email}</div>}
      {status === "pending" ? (
        <div className="lit-inbox-request-actions">
          <button className="lit-inbox-request-level" aria-label="Access level" onClick={picker.open}>
            {levelLabel(level)} <I.ChevronDown size={10} />
          </button>
          <button className="lit-btn lit-btn-primary lit-inbox-request-btn" disabled={busy} onClick={() => void answer("approve")}>
            Approve
          </button>
          <button className="lit-btn lit-inbox-request-btn" disabled={busy} onClick={() => void answer("decline")}>
            Decline
          </button>
        </div>
      ) : (
        <div className="lit-inbox-prop">
          <span className="lit-inbox-prop-name">{status === "approved" ? `Approved · ${LEVEL[item.meta.level ?? ""] ?? "Access given"}` : "Declined"}</span>
        </div>
      )}
      {picker.anchor && (
        <Popover anchor={picker.anchor} onClose={picker.close} placement="bottom-start" width={290} className="lit-share-menu">
          {LEVEL_INFO.map((l) => (
            <button
              key={l.level}
              className={`lit-menu-item lit-share-option ${l.level === level ? "lit-active" : ""}`}
              onClick={() => {
                setLevel(l.level);
                picker.close();
              }}
            >
              <span className="lit-share-who">
                <span className="lit-share-name">{l.label}</span>
                <span className="lit-share-sub">{l.description}</span>
              </span>
              {l.level === level && <Check />}
            </button>
          ))}
        </Popover>
      )}
    </div>
  );
}

function ActionButton({ label, icon, onClick }: { label: string; icon: ReactNode; onClick: (e: React.MouseEvent) => void }) {
  return (
    <button className="lit-inbox-action" title={label} aria-label={label} onClick={onClick}>
      {icon}
    </button>
  );
}

function Avatar({ actor }: { actor: InboxActor | null }) {
  return <SharedAvatar user={actor ?? { name: "?", color: "#9b9a97" }} className="lit-inbox-avatar" />;
}

// ---------------------------------------------------------------------------
// "Notify me" in the page and notification menus: which comments on a page reach
// the Inbox. All comments: every new comment. Replies and @mentions: only those.

const NOTIFY_HELP: Record<NotifyLevel, string> = {
  all: "Every new comment on this page",
  replies: "Only replies to your comments and @mentions of you",
};

/** The two levels with a check on the current one. */
export function NotifyOptions({ pageId, onDone }: { pageId: string; onDone?: () => void }) {
  const { data } = useFollowing(pageId);
  return (
    <>
      {(["all", "replies"] as NotifyLevel[]).map((l) => (
        <button
          key={l}
          className="lit-menu-item lit-inbox-notify-option"
          role="menuitemradio"
          aria-checked={data?.level === l}
          title={NOTIFY_HELP[l]}
          disabled={!data}
          onClick={() => {
            if (data?.level !== l) void setNotifyLevel(pageId, l);
            onDone?.();
          }}
        >
          <span className="lit-menu-label">{NOTIFY_LABEL[l]}</span>
          {data?.level === l && (
            <span className="lit-menu-hint">
              <Check />
            </span>
          )}
        </button>
      ))}
    </>
  );
}

/** Page menu row "Notify me" with the current level; opens the two levels as a submenu. */
export function FollowMenuItem({ pageId, onDone }: { pageId: string; onDone?: () => void }) {
  const { data } = useFollowing(pageId);
  const sub = useSubmenu();
  if (!data) return null;
  return (
    <>
      <button className={`lit-menu-item ${sub.anchor ? "lit-active" : ""}`} {...sub.trigger}>
        <span className="lit-menu-icon">
          <BellIcon />
        </span>
        <span className="lit-menu-label">Notify me</span>
        <span className="lit-menu-hint lit-inbox-notify-hint">
          {NOTIFY_LABEL[data.level]} <I.Chevron size={10} />
        </span>
      </button>
      {sub.anchor && (
        <Popover anchor={sub.anchor} onClose={sub.close} placement="right-start" width={230}>
          <div {...sub.panel}>
            <NotifyOptions pageId={pageId} onDone={() => { sub.close(); onDone?.(); }} />
          </div>
        </Popover>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Time

function useNow() {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

/** "Just now", "5m ago", "3h ago", "Yesterday", "Monday", "Dec 3", "Dec 3, 2025". */
export function when(ts: number, now = Date.now()) {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return "Just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  const d = new Date(ts);
  const today = new Date(now);
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(today) - day(d)) / 86_400_000);
  if (days === 0) return `${h}h ago`;
  if (days === 1) return "Yesterday";
  if (days < 7) return d.toLocaleDateString(undefined, { weekday: "long" });
  return d.toLocaleDateString(
    undefined,
    d.getFullYear() === today.getFullYear() ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" },
  );
}

// ---------------------------------------------------------------------------
// Icons (20-unit grid, like components/Icons.tsx)

const svg = (size = 16) => ({
  width: size,
  height: size,
  viewBox: "0 0 20 20",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.5,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
});

export function InboxIcon({ size = 16 }: { size?: number }) {
  return (
    <svg {...svg(size)}>
      <path d="M3.25 11.5 5.1 4.55A.75.75 0 0 1 5.82 4h8.36a.75.75 0 0 1 .72.55l1.85 6.95V15.5a.75.75 0 0 1-.75.75H4a.75.75 0 0 1-.75-.75Z" />
      <path d="M3.5 11.5h3.6l.95 1.75h3.9l.95-1.75h3.6" />
    </svg>
  );
}
function FilterIcon() {
  return (
    <svg {...svg(16)}>
      <path d="M3.5 5.5h13M6 10h8M8.5 14.5h3" />
    </svg>
  );
}
function CheckIcon() {
  return (
    <svg {...svg(16)}>
      <path d="m4.5 10.5 3.5 3.5 7.5-8" />
    </svg>
  );
}
function CheckAllIcon() {
  return (
    <svg {...svg(16)}>
      <path d="m2 10.5 3.5 3.5L13 6M9.5 13.5l.5.5 7.5-8" />
    </svg>
  );
}
function UnreadIcon() {
  return (
    <svg {...svg(16)}>
      <circle cx="10" cy="10" r="3" fill="currentColor" stroke="none" />
    </svg>
  );
}
function ArchiveIcon() {
  return (
    <svg {...svg(16)}>
      <rect x="3" y="4" width="14" height="3.5" rx=".75" />
      <path d="M4.25 7.5v7.75c0 .41.34.75.75.75h10c.41 0 .75-.34.75-.75V7.5M8 10.75h4" />
    </svg>
  );
}
function UnarchiveIcon() {
  return (
    <svg {...svg(16)}>
      <rect x="3" y="4" width="14" height="3.5" rx=".75" />
      <path d="M4.25 7.5v7.75c0 .41.34.75.75.75h10c.41 0 .75-.34.75-.75V7.5M10 14v-4.25M8.25 11.5 10 9.75l1.75 1.75" />
    </svg>
  );
}
function AlarmIcon({ size = 16 }: { size?: number }) {
  return (
    <svg {...svg(size)}>
      <circle cx="10" cy="11" r="6" />
      <path d="M10 8v3l2 1.5M4 4.5 6 3M16 4.5 14 3" />
    </svg>
  );
}
function PersonIcon() {
  return (
    <svg {...svg(12)}>
      <circle cx="10" cy="6.75" r="3" />
      <path d="M4 16.25c.5-3 3-4.5 6-4.5s5.5 1.5 6 4.5" />
    </svg>
  );
}
function BellIcon({ off }: { off?: boolean }) {
  return (
    <svg {...svg(16)}>
      <path d="M5.25 13.5V9a4.75 4.75 0 0 1 9.5 0v4.5l1.25 1.5H4l1.25-1.5ZM8.25 17a1.9 1.9 0 0 0 3.5 0" />
      {off && <path d="M3.5 3.5 16.5 16.5" />}
    </svg>
  );
}
function ReplyIcon() {
  return (
    <svg {...svg(16)}>
      <path d="M8 5.5 3.75 9.75 8 14M4.25 9.75h7.5a4.5 4.5 0 0 1 4.5 4.5v.5" />
    </svg>
  );
}
function SendIcon() {
  return (
    <svg {...svg(14)}>
      <path d="M10 15.5v-11M5.5 9 10 4.5 14.5 9" />
    </svg>
  );
}
function CategoryIcon({ category }: { category: InboxCategory }) {
  if (category === "access") return <I.Lock size={16} />;
  if (category === "discussions") return <I.Comment size={16} />;
  if (category === "mentions")
    return (
      <svg {...svg(16)}>
        <circle cx="10" cy="10" r="2.75" />
        <path d="M12.75 7.25v3.5a1.75 1.75 0 0 0 3.5 0V10a6.25 6.25 0 1 0-2.5 5" />
      </svg>
    );
  return <BellIcon />;
}
function Check() {
  return (
    <span className="lit-inbox-check">
      <CheckIcon />
    </span>
  );
}
