// A person's round avatar: their photo when they have one, else their initial on their color.
// The initial also shows when the photo fails to load. One component for every place a person
// appears (members list, Settings, Share menu, Inbox, history, mentions, search).
import { useEffect, useState } from "react";
import "./avatar.css";

export type AvatarUser = { name: string; avatar?: string | null; color?: string | null };
export type AvatarSize = "xs" | "sm" | "md" | "lg" | "xl";

export function Avatar({ user, size = "md", className = "", title }: { user: AvatarUser; size?: AvatarSize | number; className?: string; title?: string }) {
  const [failed, setFailed] = useState<string | null>(null);
  // A new photo gets a new try.
  useEffect(() => setFailed(null), [user.avatar]);
  const src = user.avatar && failed !== user.avatar ? user.avatar : null;
  const initial = (Array.from(user.name.trim())[0] ?? "?").toUpperCase();
  return (
    <span
      className={`lit-avatar lit-person-avatar ${typeof size === "number" ? "" : `lit-person-avatar-${size}`} ${className}`}
      style={{
        background: src ? "transparent" : (user.color ?? "#999"),
        ...(typeof size === "number" && { width: size, height: size, fontSize: Math.round(size * 0.48) }),
      }}
      title={title}
      aria-hidden={title ? undefined : true}
    >
      {src ? <img src={src} alt="" referrerPolicy="no-referrer" draggable={false} onError={() => setFailed(src)} /> : initial}
    </span>
  );
}
