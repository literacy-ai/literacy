import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, onDevice, queryClient, useBootstrap } from "../lib/api";
import type { PageViewer, User } from "../../../shared/types";
import { fullTime, useNow } from "../features/comments/time";
import { Avatar } from "./Avatar";
import { I } from "./Icons";
import { PersonAvatar } from "./PersonAvatar";
import { Popover, useAnchor } from "./Popover";
import "./presence.css";

export type PresenceUser = { clientId: number; userId?: string; name: string; color: string; avatar?: string | null };

/** Avatars shown before the rest fold into "+N". */
export const PRESENCE_MAX = 5;

const viewsKey = (pageId: string) => ["page-views", pageId] as const;

/** Who opened the page and when (none on device, for guests, or when the workspace turned it off). */
function usePageViews(pageId: string | undefined) {
  const guest = useBootstrap().data?.role === "guest";
  return useQuery({
    queryKey: viewsKey(pageId ?? ""),
    queryFn: () => api<{ enabled: boolean; viewers: PageViewer[] }>(`pages/${pageId}/views`),
    enabled: !!pageId && !onDevice && !guest,
    staleTime: 30_000,
  });
}

/**
 * Scroll to a person's cursor in the open page, when they have one (they clicked into the
 * text). Their caret is drawn by the editor with a label of their name in their color.
 */
function jumpToCursor(name: string) {
  const labels = document.querySelectorAll<HTMLElement>(".lit-editor [class*='collaboration-cursor__label'], .lit-editor [class*='collaboration-carets__label']");
  for (const label of labels) {
    if ((label.textContent ?? "").trim() !== name) continue;
    const caret = (label.parentElement as HTMLElement | null) ?? label;
    caret.scrollIntoView({ block: "center", behavior: "smooth" });
    caret.classList.add("lit-cursor-ping");
    window.setTimeout(() => caret.classList.remove("lit-cursor-ping"), 1200);
    return true;
  }
  return false;
}

/** One person in the top bar: on the page now (`live`), or when they last opened it. */
type Person = { key: string; name: string; color: string; avatar?: string | null; email?: string; live: boolean; at?: number; you?: boolean };

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"} ago`;

/** "Last viewed 3 hours ago", in words (the full date and time is the tooltip). */
export function viewedAgo(at: number, now = Date.now()): string {
  const diff = Math.max(0, now - at);
  if (diff < MIN) return "Last viewed just now";
  if (diff < HOUR) return `Last viewed ${plural(Math.floor(diff / MIN), "minute")}`;
  if (diff < DAY) return `Last viewed ${plural(Math.floor(diff / HOUR), "hour")}`;
  if (diff < 30 * DAY) return `Last viewed ${plural(Math.floor(diff / DAY), "day")}`;
  const d = new Date(at);
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return `Last viewed ${d.toLocaleDateString(undefined, sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" })}`;
}

/**
 * You first (when anyone else is listed), then those on the page now (one avatar per person),
 * then everyone else who opened it, newest first.
 */
function people(presence: PresenceUser[], viewers: PageViewer[], me: User | undefined): Person[] {
  const out: Person[] = [];
  const seen = new Set<string>(me ? [me.id] : []);
  const known = new Map(viewers.map((v) => [v.user.id, v.user]));
  for (const p of presence) {
    if (p.userId && seen.has(p.userId)) continue;
    if (p.userId) seen.add(p.userId);
    out.push({ key: p.userId ?? `client:${p.clientId}`, name: p.name, color: p.color, avatar: p.avatar, email: p.userId ? known.get(p.userId)?.email : undefined, live: true });
  }
  for (const v of viewers) {
    if (seen.has(v.user.id)) continue;
    seen.add(v.user.id);
    out.push({ key: v.user.id, name: v.user.name, color: v.user.color, avatar: v.user.avatar, email: v.user.email, live: false, at: v.at });
  }
  // Alone on a page that nobody else opened: no avatars at all.
  if (me && out.length) out.unshift({ key: me.id, name: me.name, color: me.color, avatar: me.avatar, email: me.email, live: true, you: true });
  return out;
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const status = (p: Person, now: number) => (p.you ? "You" : p.live ? "Viewing now" : p.at ? viewedAgo(p.at, now) : "");
const displayName = (p: Person) => (p.you ? `${p.name} (You)` : p.name);

/** Hover (or tap) card for one person: viewing now or when they last did, name, email. */
function PersonCard({ person, anchor, now, onClose, onEnter, onLeave }: {
  person: Person; anchor: HTMLElement; now: number; onClose: () => void; onEnter: () => void; onLeave: () => void;
}) {
  return (
    <Popover anchor={anchor} onClose={onClose} placement="bottom-end" width={300} className="lit-person-card">
      <div onMouseEnter={onEnter} onMouseLeave={onLeave}>
        {!person.you && (
          <div className={`lit-person-card-status ${person.live ? "lit-live" : ""}`} title={person.at ? fullTime(person.at) : undefined}>
            {person.live && <span className="lit-live-dot" aria-hidden="true" />}
            {status(person, now)}
          </div>
        )}
        <div className="lit-person-card-body">
          <Avatar user={person} size={56} />
          <div className="lit-person-card-text">
            <div className="lit-person-card-name" dir="auto">{displayName(person)}</div>
            {person.email && <div className="lit-person-card-email">{person.email}</div>}
          </div>
        </div>
        {!person.you && person.live && (
          <div className="lit-person-card-actions">
            <button className="lit-btn" onClick={() => { onClose(); jumpToCursor(person.name); }}>
              <I.Cursor size={15} /> Show cursor
            </button>
          </div>
        )}
      </div>
    </Popover>
  );
}

/**
 * Who is on the page and who opened it before: a few avatars, then "+N" that opens the whole
 * list. Hovering an avatar shows when that person viewed the page.
 */
export function PresenceAvatars({ presence, pageId }: { presence: PresenceUser[]; pageId?: string }) {
  const more = useAnchor();
  const me = useBootstrap().data?.user;
  const views = usePageViews(pageId);
  const now = useNow();
  /** The person whose card is open, by key: it follows updates (they leave, their views load). */
  const [card, setCard] = useState<{ key: string; el: HTMLElement } | null>(null);
  const timer = useRef(0);
  const hover = (next: { key: string; el: HTMLElement } | null, delay: number) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCard(next), delay);
  };
  useEffect(() => () => window.clearTimeout(timer.current), []);

  // Someone came or left: who viewed it, and when, changed.
  const liveIds = [...new Set(presence.map((p) => p.userId ?? ""))].sort().join(",");
  const first = useRef(true);
  useEffect(() => {
    if (first.current) return void (first.current = false);
    if (!pageId) return;
    const t = window.setTimeout(() => void queryClient.invalidateQueries({ queryKey: viewsKey(pageId) }), 1000);
    return () => window.clearTimeout(t);
  }, [liveIds, pageId]);

  const list = people(presence, views.data?.viewers ?? [], me);
  if (!list.length) return null;
  const shown = list.slice(0, PRESENCE_MAX);
  const rest = list.length - shown.length;
  const others = list.filter((p) => !p.you);
  const live = others.filter((p) => p.live).length;
  const cardPerson = card && card.el.isConnected ? list.find((p) => p.key === card.key) : undefined;
  const label = live
    ? `${live} ${live === 1 ? "person" : "people"} viewing${others.length > live ? `, ${others.length - live} viewed before` : ""}`
    : `${others.length} ${others.length === 1 ? "person" : "people"} viewed this page`;
  return (
    <div className="lit-presence" role="group" aria-label={label}>
      {shown.map((p) => (
        <button
          key={p.key}
          className={`lit-presence-avatar ${p.live ? "lit-presence-live" : "lit-presence-away"}`}
          aria-label={p.you ? `${p.name} (you)` : `${p.name}, ${status(p, now).toLowerCase()}`}
          aria-haspopup="dialog"
          onMouseEnter={(e) => hover({ key: p.key, el: e.currentTarget }, card ? 0 : 350)}
          onMouseLeave={() => hover(null, 200)}
          onClick={(e) => {
            window.clearTimeout(timer.current);
            if (p.live && !p.you && jumpToCursor(p.name)) return;
            setCard({ key: p.key, el: e.currentTarget });
          }}
        >
          <PersonAvatar person={p} title={p.name} />
        </button>
      ))}
      {rest > 0 && (
        <button
          className={`lit-presence-more ${more.anchor ? "lit-active" : ""}`}
          aria-label={`${rest} more. Show everyone`}
          aria-haspopup="true"
          onClick={more.open}
        >
          +{rest}
        </button>
      )}
      {cardPerson && card && (
        <PersonCard
          person={cardPerson}
          anchor={card.el}
          now={now}
          onClose={() => setCard(null)}
          onEnter={() => window.clearTimeout(timer.current)}
          onLeave={() => hover(null, 200)}
        />
      )}
      {more.anchor && (
        <Popover anchor={more.anchor} onClose={more.close} placement="bottom-end" width={280} className="lit-presence-menu">
          <div className="lit-presence-menu-title">{live ? `${live} viewing now` : "Viewed by"}</div>
          {list.map((p) => (
            <button
              key={p.key}
              className="lit-menu-item"
              title={p.at ? fullTime(p.at) : undefined}
              onClick={() => {
                if (p.live && !p.you) jumpToCursor(p.name);
                more.close();
              }}
            >
              <span className={`lit-presence-menu-avatar ${p.live ? "lit-presence-live" : "lit-presence-away"}`}>
                <PersonAvatar person={p} />
              </span>
              <span className="lit-menu-label" dir="auto">{displayName(p)}</span>
              <span className="lit-menu-hint">{p.you ? "" : p.live ? "Now" : capitalize(status(p, now).replace("Last viewed ", ""))}</span>
            </button>
          ))}
        </Popover>
      )}
    </div>
  );
}
