import { Avatar as SharedAvatar } from "../../components/Avatar";
// The Share menu: invite people by name or email at a
// level, the list of people with access (with inherited access marked), general
// access for the workspace, and Copy link.
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, keys, onDevice, queryClient, useBootstrap } from "../../lib/api";
import { navigate, pageLink } from "../../lib/router";
import { I } from "../../components/Icons";
import { MenuDivider, Popover, useAnchor } from "../../components/Popover";
import { copyPageLink, copyText } from "../../components/PageMenu";
import { toast } from "../../components/Toast";
import { askToConfirm } from "../../components/ConfirmDialog";
import { LEVEL_INFO, accessKey, levelLabel, type AccessLevel } from "./access";
import { requestAccess } from "./RequestAccess";
import "./sharing.css";

type Origin = { id: string; title: string; icon: string | null; kind: string; visible: boolean } | null;

type Person = {
  type: "user" | "email";
  id: string;
  name: string;
  email: string;
  avatar: string | null;
  color: string | null;
  level: AccessLevel;
  guest: boolean;
  you: boolean;
  inheritedFrom: Origin;
};

export type ShareInfo = {
  pageId: string;
  unlinked: boolean;
  level: AccessLevel;
  canShare: boolean;
  link: string;
  workspace: { id: string; name: string; level: AccessLevel | null; inheritedFrom: Origin; isTopLevel: boolean };
  people: Person[];
  /** "Anyone on the web with link" in General access. null: this server does not publish. */
  publish: PublishInfo | null;
};

export type PublishInfo = {
  enabled: boolean;
  canPublish: boolean;
  canUnpublish: boolean;
  reason: string | null;
  published: { url: string; publishedAt: number } | null;
  pages: number | null;
  via: { id: string; title: string; url: string } | null;
  ownSharing: boolean;
};

type Candidate = { id: string; name: string; email: string; avatar: string | null; color: string | null; guest: boolean };
type Invitee = { key: string; userId?: string; email?: string; label: string; avatar: string | null; color: string | null };

const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$|^[^\s@,;]+@local$/;
export const sharingKey = (pageId: string) => ["sharing", pageId] as const;

export function InviteHint({ link }: { link: "page link" | "server URL" }) {
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
  const hint = local ? "This link works only on this device." : `Share the ${link} yourself.`;
  return <span className="lit-share-hint">Literacy doesn’t send email. {hint}</span>;
}

/** After a change: the menu, this user's sidebar and open pages follow. */
function applied(pageId: string, info: ShareInfo | { removed: true }) {
  queryClient.invalidateQueries({ queryKey: keys.bootstrap });
  queryClient.invalidateQueries({ queryKey: ["page"] });
  queryClient.invalidateQueries({ queryKey: ["access"] });
  if ("removed" in info) {
    queryClient.removeQueries({ queryKey: sharingKey(pageId) });
    return;
  }
  queryClient.setQueryData(sharingKey(pageId), info);
  queryClient.setQueryData(accessKey(pageId), info.level);
}

/**
 * How long the menu stays hidden waiting for its first answer. A quick answer (the usual case)
 * opens the menu complete, at its final size; a slow one shows the placeholder below meanwhile.
 */
const HOLD_MS = 150;

export function ShareButton({ pageId }: { pageId: string }) {
  const share = useAnchor();
  if (onDevice) return null;
  return (
    <>
      <button className={`lit-topbar-btn ${share.anchor ? "lit-active" : ""}`} onClick={share.open}>
        Share
      </button>
      {share.anchor && <ShareMenu pageId={pageId} anchor={share.anchor} onClose={share.close} />}
    </>
  );
}

function ShareMenu({ pageId, anchor, onClose }: { pageId: string; anchor: HTMLElement; onClose: () => void }) {
  const { data: info, error } = useQuery({
    queryKey: sharingKey(pageId),
    queryFn: () => api<ShareInfo>(`pages/${pageId}/sharing`),
  });
  const ready = !!info || !!error;
  const [held, setHeld] = useState(!ready);
  useEffect(() => {
    if (ready) return setHeld(false);
    const t = setTimeout(() => setHeld(false), HOLD_MS);
    return () => clearTimeout(t);
  }, [ready]);

  const run = async (fn: () => Promise<ShareInfo | { removed: true }>) => {
    try {
      const next = await fn();
      applied(pageId, next);
      if ("removed" in next) {
        onClose();
        toast("You no longer have access to this page");
        navigate("/", true);
      }
      return true;
    } catch (e) {
      toast((e as Error).message);
      return false;
    }
  };

  // Changing access that comes from a parent page asks first ("Change and unlink").
  const [unlink, setUnlink] = useState<{ from: NonNullable<Origin>; apply: () => void } | null>(null);
  const guarded = (from: Origin, apply: () => void) => (from ? setUnlink({ from, apply }) : apply());
  const learn = useRef<HTMLButtonElement>(null);
  const [learnOpen, setLearnOpen] = useState(false);

  return (
    <Popover anchor={anchor} onClose={onClose} placement="bottom-end" width={460} className={`lit-share ${held && !ready ? "lit-share-held" : ""}`}>
      <div className="lit-share-tabs" role="tablist">
        <span className="lit-share-tab lit-active" role="tab" aria-selected>
          Share
        </span>
      </div>
      {!info ? (
        error ? (
          <div className="lit-share-loading">{(error as Error).message}</div>
        ) : (
          <SharePlaceholder pageId={pageId} />
        )
      ) : (
        <>
          {info.unlinked && <div className="lit-share-note">Sharing is unlinked from the parent page.</div>}
          {info.canShare ? (
            <InviteRow
              pageId={pageId}
              people={info.people}
              onInvite={(people, level) => run(() => api(`pages/${pageId}/sharing/invite`, { body: { people, level } }))}
            />
          ) : (
            <AccessNote level={info.level} pageId={pageId} />
          )}
          <div className="lit-share-list" aria-label="People with access">
            {info.people.map((p) => (
              <PersonRow
                key={`${p.type}:${p.id}`}
                person={p}
                editable={info.canShare}
                onLevel={(level) =>
                  guarded(p.inheritedFrom, () => void run(() => api(`pages/${pageId}/sharing/people`, { method: "PATCH", body: { type: p.type, id: p.id, level } })))
                }
              />
            ))}
          </div>
          <div className="lit-share-heading">General access</div>
          <GeneralRow
            info={info}
            onLevel={(level) =>
              guarded(info.workspace.inheritedFrom, () => void run(() => api(`pages/${pageId}/sharing/general`, { method: "PUT", body: { level } })))
            }
            web={{
              publish: () => void run(() => api(`pages/${pageId}/publish`, { method: "PUT", body: {} })),
              remove: () => run(() => api(`pages/${pageId}/publish`, { method: "DELETE" })),
            }}
          />
        </>
      )}
      <div className="lit-share-footer">
        <button ref={learn} className="lit-share-hint lit-share-learn" aria-expanded={learnOpen} onClick={() => setLearnOpen(true)}>
          <I.Help size={14} /> Learn about sharing
        </button>
        <button className="lit-btn lit-share-copy" onClick={() => void copyPageLink(pageId)}>
          <I.Link size={14} /> Copy link
        </button>
      </div>
      {learnOpen && learn.current && (
        <Popover anchor={learn.current} onClose={() => setLearnOpen(false)} width={340} className="lit-share-about">
          <div className="lit-share-about-title">How sharing works</div>
          <ul>
            {LEVEL_INFO.map((l) => (
              <li key={l.level}>
                <b>{l.label}</b>: {l.description.toLowerCase()}.
              </li>
            ))}
            <li>Sub-pages get the same access as their parent page, unless you change it on the sub-page.</li>
            <li>Someone invited by email gets access when they sign in with that address. People outside the workspace join as guests and see only pages shared with them.</li>
            <li>People who can't open a page can ask for access. The request arrives in the Inbox of the people with full access.</li>
            {info?.publish && (
              <li>
                Anyone on the web with link can read the page and its sub-pages at their usual links, without signing in. Sub-pages with their own sharing stay private. Comments, history,
                people's details and links to private pages are left out. Members with full access can turn it on; workspace owners can turn it off for the workspace.
              </li>
            )}
          </ul>
        </Popover>
      )}
      {unlink && (
        <Popover anchor={anchor} onClose={() => setUnlink(null)} placement="center" width={340} sheet={false} className="lit-share-confirm">
          <div className="lit-share-confirm-title">Change access on this page?</div>
          <div className="lit-share-confirm-text">
            This access comes from {unlink.from.visible ? <b>{unlink.from.title || "Untitled"}</b> : "a parent page"}.
            Other permissions stay as they are. Future sharing changes on the parent won’t apply to this page.
          </div>
          <div className="lit-share-confirm-actions">
            <button className="lit-btn" onClick={() => setUnlink(null)}>
              Cancel
            </button>
            <button
              className="lit-btn lit-btn-primary"
              autoFocus
              onClick={() => {
                const { apply } = unlink;
                setUnlink(null);
                apply();
              }}
            >
              Change and unlink
            </button>
          </div>
        </Popover>
      )}
    </Popover>
  );
}

const pagesText = (n: number) => (n <= 1 ? "this page" : `this page and ${n - 1 >= 9999 ? "thousands of" : n - 1} sub-page${n - 1 === 1 ? "" : "s"}`);

type WebActions = { publish: () => void; remove: () => Promise<boolean> };

/** Under the web row: what it covers. The link is the page's usual one (Copy link). */
function WebNote({ web }: { web: PublishInfo }) {
  return (
    <div className="lit-share-webnote">
      <I.Info size={14} />
      <span>
        {web.published ? `Anyone with the link can view ${pagesText(web.pages ?? 1)}, without signing in.` : "Anyone with the link can view this page, without signing in."}
        {web.via && <> Shared with the web from {web.via.title ? <a className="lit-share-origin" {...pageLink(web.via.id)}>{web.via.title}</a> : "a parent page"}.</>}
      </span>
    </div>
  );
}

/** For people who cannot share: their level, and (below edit) "Request edit access". */
function AccessNote({ level, pageId }: { level: AccessLevel; pageId?: string }) {
  const [asked, setAsked] = useState(false);
  const canAsk = !!pageId && (level === "view" || level === "comment");
  return (
    <div className="lit-share-note">
      You have {levelLabel(level).toLowerCase().replace(/^can /, "")} access. Only people with full access can invite others.
      {canAsk && (
        <button
          className="lit-share-request"
          disabled={asked}
          onClick={async () => {
            if (await requestAccess(pageId!, "edit")) setAsked(true);
          }}
        >
          {asked ? "Request sent" : "Request edit access"}
        </button>
      )}
    </div>
  );
}

/**
 * The menu's layout while its people load: the same rows at the same heights, with gray bars
 * where names go, so nothing moves when the answer comes. What the app already knows decides the
 * rows: the user's level (invite field or note), and a private page lists one person, its owner.
 */
function SharePlaceholder({ pageId }: { pageId: string }) {
  const boot = useBootstrap();
  const node = boot.data?.tree.find((n) => n.id === pageId);
  const level = node?.level ?? queryClient.getQueryData<AccessLevel>(accessKey(pageId)) ?? "full";
  const member = boot.data?.role !== "guest";
  const people = node?.isPrivate ? 1 : 0;
  return (
    <div className="lit-share-placeholder" aria-busy="true" aria-hidden inert>
      {level === "full" ? (
        <div className="lit-share-invite">
          <div className="lit-share-invite-row">
            <div className="lit-share-field">
              <input className="lit-share-input" disabled tabIndex={-1} placeholder={member ? "Email or name, separated by commas" : "Email, separated by commas"} />
            </div>
            <button className="lit-btn lit-btn-primary lit-share-invite-btn" disabled tabIndex={-1}>
              Invite
            </button>
          </div>
          <InviteHint link="page link" />
        </div>
      ) : (
        <AccessNote level={level} />
      )}
      <div className="lit-share-list">
        {Array.from({ length: people }, (_, i) => (
          <PlaceholderRow key={i} />
        ))}
      </div>
      <div className="lit-share-heading">General access</div>
      <PlaceholderRow general canShare={level === "full"} />
    </div>
  );
}

function PlaceholderRow({ general, canShare }: { general?: boolean; canShare?: boolean }) {
  return (
    <div className={`lit-share-row ${general ? "lit-share-general" : ""}`}>
      <span className={`lit-share-bone ${general ? "lit-share-bone-icon" : "lit-share-bone-avatar"}`} />
      <div className="lit-share-who">
        {/* Who has general access is a button for people who can change it (a little taller). */}
        <span className={general && canShare ? "lit-share-general-who" : "lit-share-name"}>
          <span className="lit-share-bone lit-share-bone-line" style={{ width: general ? 150 : 120 }} />
          {"\u200b" /* a line of text's height */}
        </span>
        <span className="lit-share-sub">
          <span className="lit-share-bone lit-share-bone-line" style={{ width: general ? 230 : 160 }} />
        </span>
      </div>
    </div>
  );
}

/** "Email or name" field with chips, member suggestions, a level picker and Invite. */
function InviteRow({
  pageId,
  people,
  onInvite,
}: {
  pageId: string;
  people: Person[];
  onInvite: (people: ({ userId: string } | { email: string })[], level: AccessLevel) => Promise<boolean>;
}) {
  const boot = useBootstrap();
  const member = boot.data?.role !== "guest";
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<Invitee[]>([]);
  const [level, setLevel] = useState<AccessLevel>("edit");
  const [active, setActive] = useState(0);
  const [focused, setFocused] = useState(false);
  const [busy, setBusy] = useState(false);
  const levelMenu = useRef<HTMLButtonElement>(null);
  const [levelOpen, setLevelOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const q = query.trim();
  const { data: found = [] } = useQuery({
    queryKey: ["sharing-people", q.toLowerCase()],
    queryFn: () => api<Candidate[]>(`sharing/people?q=${encodeURIComponent(q)}`),
    enabled: member && focused,
    staleTime: 10_000,
  });

  const has = (key: string) => picked.some((p) => p.key === key);
  const already = new Set(people.filter((p) => !p.inheritedFrom).map((p) => (p.type === "user" ? `user:${p.id}` : `email:${p.id}`)));
  const suggestions: Invitee[] = useMemo(() => {
    const out: Invitee[] = found
      .filter((c) => !has(`user:${c.id}`) && !already.has(`user:${c.id}`))
      .slice(0, 6)
      .map((c) => ({ key: `user:${c.id}`, userId: c.id, label: c.name, avatar: c.avatar, color: c.color, email: c.email }));
    const email = q.toLowerCase();
    if (EMAIL_RE.test(email) && !found.some((c) => c.email.toLowerCase() === email) && !has(`email:${email}`)) {
      out.push({ key: `email:${email}`, email, label: email, avatar: null, color: null });
    }
    return out;
  }, [found, q, picked, people]);

  useEffect(() => setActive(0), [q]);

  const add = (inv: Invitee | undefined) => {
    if (!inv) return;
    setPicked((p) => (p.some((x) => x.key === inv.key) ? p : [...p, inv]));
    setQuery("");
    input.current?.focus();
  };

  /** Typed text that is an email (or several, comma separated) counts as picked. */
  const typedEmails = () =>
    q
      .split(/[,;\s]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
  const canInvite = picked.length > 0 || (q !== "" && typedEmails().every((e) => EMAIL_RE.test(e)));

  const invite = async () => {
    const list = [...picked];
    for (const e of q ? typedEmails() : []) {
      if (!EMAIL_RE.test(e)) return toast(`"${e}" is not an email address`);
      if (!list.some((x) => x.email === e)) list.push({ key: `email:${e}`, email: e, label: e, avatar: null, color: null });
    }
    if (!list.length) return;
    setBusy(true);
    const ok = await onInvite(
      list.map((p) => (p.userId ? { userId: p.userId } : { email: p.email! })),
      level,
    );
    setBusy(false);
    if (ok) {
      setPicked([]);
      setQuery("");
      const who = list.length === 1 ? list[0].label : `${list.length} people`;
      toast(`Invited ${who}. No email sent.`, { label: "Copy page link", onClick: () => void copyPageLink(pageId) });
    }
  };

  const showList = focused && (suggestions.length > 0 || (q !== "" && !member));
  return (
    <div className="lit-share-invite">
      <div className="lit-share-invite-row">
        <div className={`lit-share-field ${focused ? "lit-focus" : ""}`} onMouseDown={(e) => e.target === e.currentTarget && (e.preventDefault(), input.current?.focus())}>
          {picked.map((p) => (
            <span key={p.key} className="lit-share-chip">
              {p.label}
              <button aria-label={`Remove ${p.label}`} onClick={() => setPicked((l) => l.filter((x) => x.key !== p.key))}>
                <I.Close size={10} />
              </button>
            </span>
          ))}
          <input
            ref={input}
            className="lit-share-input"
            placeholder={picked.length ? "" : member ? "Email or name, separated by commas" : "Email, separated by commas"}
            value={query}
            aria-label="Invite people"
            onFocus={() => setFocused(true)}
            onBlur={() => setTimeout(() => setFocused(false), 150)}
            onChange={(e) => {
              const v = e.target.value;
              // A comma or space after an email turns it into a chip.
              const m = /^(.*?)[,;\s]$/.exec(v);
              if (m && EMAIL_RE.test(m[1].trim().toLowerCase())) {
                const email = m[1].trim().toLowerCase();
                const known = found.find((c) => c.email.toLowerCase() === email);
                add(known ? { key: `user:${known.id}`, userId: known.id, label: known.name, avatar: known.avatar, color: known.color } : { key: `email:${email}`, email, label: email, avatar: null, color: null });
                return;
              }
              setQuery(v);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "ArrowDown" && suggestions.length) {
                e.preventDefault();
                setActive((a) => (a + 1) % suggestions.length);
              } else if (e.key === "ArrowUp" && suggestions.length) {
                e.preventDefault();
                setActive((a) => (a - 1 + suggestions.length) % suggestions.length);
              } else if (e.key === "Enter") {
                e.preventDefault();
                if (q && suggestions[active]) add(suggestions[active]);
                else if (canInvite) void invite();
              } else if (e.key === "Backspace" && !query && picked.length) {
                setPicked((l) => l.slice(0, -1));
              }
            }}
          />
        </div>
        {(picked.length > 0 || q) && (
          <button ref={levelMenu} className="lit-share-level lit-share-invite-level" onClick={() => setLevelOpen(true)}>
            {levelLabel(level)} <I.ChevronDown size={10} />
          </button>
        )}
        <button className="lit-btn lit-btn-primary lit-share-invite-btn" disabled={!canInvite || busy} onClick={() => void invite()}>
          Invite
        </button>
      </div>
      <InviteHint link="page link" />
      {showList && (
        <div className="lit-share-suggest" role="listbox" onMouseDown={(e) => e.preventDefault()}>
          {suggestions.length > 0 && <div className="lit-share-suggest-head">{member ? "Select a person" : "Invite by email"}</div>}
          {suggestions.map((s, i) => (
            <button
              key={s.key}
              role="option"
              aria-selected={i === active}
              className={`lit-menu-item lit-share-suggest-item ${i === active ? "lit-active" : ""}`}
              onMouseMove={() => i !== active && setActive(i)}
              onClick={() => add(s)}
            >
              <Avatar name={s.label} avatar={s.avatar} color={s.color} email={!s.userId} />
              <span className="lit-share-who">
                <span className="lit-share-name">{s.userId ? s.label : `Invite ${s.label}`}</span>
                {s.userId && s.email && <span className="lit-share-sub">{s.email}</span>}
                {!s.userId && <span className="lit-share-sub">They'll join as a guest when they sign in with this email</span>}
              </span>
            </button>
          ))}
          {!suggestions.length && <div className="lit-menu-empty">Type a full email address</div>}
        </div>
      )}
      {levelOpen && levelMenu.current && (
        <LevelMenu
          anchor={levelMenu.current}
          value={level}
          onPick={(l) => {
            if (l !== "none") setLevel(l);
            setLevelOpen(false);
          }}
          onClose={() => setLevelOpen(false)}
        />
      )}
    </div>
  );
}

function PersonRow({ person: p, editable, onLevel }: { person: Person; editable: boolean; onLevel: (l: AccessLevel | "none") => void }) {
  const btn = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const pending = p.type === "email";
  const sub = [pending ? "Invited, hasn't signed in yet" : p.email];
  return (
    <div className="lit-share-row" data-person={pending ? p.id : p.email || p.name}>
      <Avatar name={p.name} avatar={p.avatar} color={p.color} email={pending} />
      <div className="lit-share-who">
        <span className="lit-share-name">
          {p.name}
          {p.you && <span className="lit-share-you"> (You)</span>}
          {p.guest && !pending && <span className="lit-share-tag">Guest</span>}
        </span>
        <span className="lit-share-sub">
          {sub.filter(Boolean).join(" · ")}
          {p.inheritedFrom && <Inherited from={p.inheritedFrom} />}
        </span>
      </div>
      {editable ? (
        <button ref={btn} className="lit-share-level" onClick={() => setOpen(true)} aria-label={`Access for ${p.name}`}>
          {levelLabel(p.level)} <I.ChevronDown size={10} />
        </button>
      ) : (
        <span className="lit-share-level lit-static">{levelLabel(p.level)}</span>
      )}
      {open && btn.current && (
        <LevelMenu
          anchor={btn.current}
          value={p.level}
          removable
          onPick={(l) => {
            setOpen(false);
            if (l !== p.level) onLevel(l);
          }}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}

function Inherited({ from }: { from: NonNullable<Origin> }) {
  return (
    <span className="lit-share-inherited">
      {" · "}
      {from.visible ? (
        <>
          From{" "}
          <a className="lit-share-origin" {...pageLink(from.id)}>
            {from.title || "Untitled"}
          </a>
        </>
      ) : (
        "From a parent page"
      )}
    </span>
  );
}

function GeneralRow({ info, onLevel, web: actions }: { info: ShareInfo; onLevel: (l: AccessLevel | "none") => void; web: WebActions }) {
  const ws = info.workspace;
  const who = useRef<HTMLButtonElement>(null);
  const lvl = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<"who" | "level" | null>(null);
  const open = ws.level !== null;
  const title = open ? `Everyone at ${ws.name}` : "Only people invited";
  const verb: Record<AccessLevel, string> = { full: "has full access", edit: "can edit", comment: "can comment", view: "can view" };
  return (
    <>
      <div className="lit-share-row lit-share-general">
        <span className={`lit-share-general-icon ${open ? "lit-open" : ""}`}>
          {open ? <span className="lit-share-ws-initial">{ws.name[0]?.toUpperCase() ?? "L"}</span> : <I.Lock size={16} />}
        </span>
        <div className="lit-share-who">
          {info.canShare ? (
            <button ref={who} className="lit-share-general-who" onClick={() => setMenu("who")}>
              {title} <I.ChevronDown size={10} />
            </button>
          ) : (
            <span className="lit-share-name">{title}</span>
          )}
          <span className="lit-share-sub">
            {open ? `Everyone at ${ws.name} ${verb[ws.level!]}` : "Only people listed above can open this page"}
            {ws.inheritedFrom && <Inherited from={ws.inheritedFrom} />}
          </span>
        </div>
        {open &&
          (info.canShare ? (
            <button ref={lvl} className="lit-share-level" onClick={() => setMenu("level")} aria-label="General access level">
              {levelLabel(ws.level!)} <I.ChevronDown size={10} />
            </button>
          ) : (
            <span className="lit-share-level lit-static">{levelLabel(ws.level!)}</span>
          ))}
        {menu === "who" && who.current && (
          <Popover anchor={who.current} onClose={() => setMenu(null)} width={300} className="lit-share-menu">
            <button className={`lit-menu-item lit-share-option ${!open ? "lit-active" : ""}`} onClick={() => (setMenu(null), open && onLevel("none"))}>
              <span className="lit-menu-icon">
                <I.Lock size={16} />
              </span>
              <span className="lit-share-who">
                <span className="lit-share-name">Only people invited</span>
              </span>
              {!open && <Check />}
            </button>
            <button className={`lit-menu-item lit-share-option ${open ? "lit-active" : ""}`} onClick={() => (setMenu(null), !open && onLevel("full"))}>
              <span className="lit-menu-icon">
                <span className="lit-share-ws-initial lit-small-initial">{ws.name[0]?.toUpperCase() ?? "L"}</span>
              </span>
              <span className="lit-share-who">
                <span className="lit-share-name">Everyone at {ws.name}</span>
              </span>
              {open && <Check />}
            </button>
          </Popover>
        )}
        {menu === "level" && lvl.current && (
          <LevelMenu anchor={lvl.current} value={ws.level!} onPick={(l) => (setMenu(null), l !== ws.level && onLevel(l))} onClose={() => setMenu(null)} />
        )}
      </div>
      {info.publish && <WebRow web={info.publish} actions={actions} />}
    </>
  );
}

/**
 * "Anyone on the web with link": its own setting, next to the workspace's. No access, or Can view (the
 * page and its sub-pages at their usual links, without signing in). Public through a parent page:
 * changed on that page.
 */
function WebRow({ web, actions }: { web: PublishInfo; actions: WebActions }) {
  const btn = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const own = !!web.published;
  const on = own || !!web.via;
  const label = on ? "Can view" : "No access";
  const changeable = own ? web.canUnpublish : !web.via && web.canPublish;
  const why = web.via ? "Shared with the web from a parent page. Change it there." : !changeable ? (web.reason ?? undefined) : undefined;
  // Going public is the one sharing change that reaches people outside the server: ask first.
  const goPublic = async () => {
    const n = web.pages ?? 1;
    const ok = await askToConfirm({
      message: `Make this page public? Anyone with the link will be able to read ${pagesText(n)}, without signing in.`,
      confirmLabel: "Make public",
    });
    if (ok) actions.publish();
  };
  return (
    <>
      <div className="lit-share-row lit-share-web">
        <span className={`lit-share-general-icon ${on ? "lit-open" : ""}`}>
          <I.Globe size={16} />
        </span>
        <div className="lit-share-who">
          <span className="lit-share-name">Anyone on the web with link</span>
        </div>
        {changeable ? (
          <button ref={btn} className="lit-share-level" onClick={() => setOpen(true)} aria-label="Web access">
            {label} <I.ChevronDown size={10} />
          </button>
        ) : (
          <span className="lit-share-level lit-static" title={why}>
            {label}
          </span>
        )}
        {open && btn.current && (
          <Popover anchor={btn.current} onClose={() => setOpen(false)} placement="bottom-end" width={280} className="lit-share-menu">
            <button className={`lit-menu-item lit-share-option ${!own ? "lit-active" : ""}`} onClick={() => (setOpen(false), own && void actions.remove())}>
              <span className="lit-share-who">
                <span className="lit-share-name">No access</span>
                <span className="lit-share-sub">Only the people above can open it</span>
              </span>
              {!own && <Check />}
            </button>
            <button className={`lit-menu-item lit-share-option ${own ? "lit-active" : ""}`} onClick={() => (setOpen(false), !own && void goPublic())}>
              <span className="lit-share-who">
                <span className="lit-share-name">Can view</span>
                <span className="lit-share-sub">Anyone with the link can read it</span>
              </span>
              {own && <Check />}
            </button>
          </Popover>
        )}
      </div>
      {on && <WebNote web={web} />}
    </>
  );
}

function LevelMenu({
  anchor,
  value,
  removable,
  onPick,
  onClose,
}: {
  anchor: HTMLElement;
  value: AccessLevel;
  removable?: boolean;
  onPick: (l: AccessLevel | "none") => void;
  onClose: () => void;
}) {
  return (
    <Popover anchor={anchor} onClose={onClose} placement="bottom-end" width={290} className="lit-share-menu">
      {LEVEL_INFO.map((l) => (
        <button key={l.level} className={`lit-menu-item lit-share-option ${l.level === value ? "lit-active" : ""}`} onClick={() => onPick(l.level)}>
          <span className="lit-share-who">
            <span className="lit-share-name">{l.label}</span>
            <span className="lit-share-sub">{l.description}</span>
          </span>
          {l.level === value && <Check />}
        </button>
      ))}
      {removable && (
        <>
          <MenuDivider />
          <button className="lit-menu-item lit-danger lit-share-remove" onClick={() => onPick("none")}>
            <span className="lit-menu-label">Remove</span>
          </button>
        </>
      )}
    </Popover>
  );
}

function Check() {
  return (
    <svg className="lit-share-check" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3 8.5 6.5 12 13 4.5" />
    </svg>
  );
}

function Avatar({ name, avatar, color, email }: { name: string; avatar: string | null; color: string | null; email?: boolean }) {
  if (email) {
    return (
      <span className="lit-avatar lit-share-avatar lit-share-avatar-email" aria-hidden>
        @
      </span>
    );
  }
  return <SharedAvatar user={{ name, avatar, color }} className="lit-share-avatar" />;
}

/** "View only" / "Can comment" next to Share when the page is read-only for you. */
export function AccessChip({ level }: { level: AccessLevel | null | undefined }) {
  if (level !== "view" && level !== "comment") return null;
  return (
    <span className="lit-access-chip" title={level === "view" ? "You can view this page" : "You can view and comment on this page"}>
      {level === "view" ? <I.Lock size={12} /> : <I.Comment size={12} />}
      {level === "view" ? "View only" : "Can comment"}
    </span>
  );
}
