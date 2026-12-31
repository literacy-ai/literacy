// Shared bits of the workspace switcher and settings: the workspace's square icon,
// role names, the list query and small icons.
export { useEscapeToClose } from "../../lib/useEscapeToClose";
import { useQuery } from "@tanstack/react-query";
import { api, currentWorkspaceId, useBootstrap } from "../../lib/api";
import type { WorkspaceRole, WorkspaceSummary } from "../../../../shared/types";

export const workspacesKey = ["workspaces"] as const;
export const membersKey = (id: string) => ["workspace-members", id] as const;

/** Every workspace the user belongs to. The bootstrap's copy shows until the list loads. */
export function useWorkspaces() {
  const boot = useBootstrap().data;
  const q = useQuery({
    queryKey: workspacesKey,
    queryFn: () => api<WorkspaceSummary[]>("workspaces"),
    placeholderData: boot?.workspaces,
  });
  const id = boot?.workspace?.id ?? currentWorkspaceId();
  let list = q.data ?? boot?.workspaces ?? [];
  // A server without the list still has the current workspace.
  if (!list.length && boot?.workspace) {
    list = [{ ...boot.workspace, icon: boot.workspace.icon ?? null, role: boot.role ?? "member", members: boot.users.length, unread: 0, pageViews: true, publishing: null }];
  }
  const current = list.find((w) => w.id === id);
  return { list, current, id };
}

const segmenter = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;

/** The characters a person sees (an emoji with modifiers counts as one). */
export function graphemes(s: string): string[] {
  return segmenter ? Array.from(segmenter.segment(s), (x) => x.segment) : Array.from(s);
}

/** What the workspace's square shows: its icon, else the first letter of its name. */
export function wsGlyph(name: string, icon?: string | null): string {
  const g = icon?.trim() || graphemes(name.trim())[0] || "";
  return isEmoji(g) ? g : g.toUpperCase();
}

export function isEmoji(s: string) {
  return /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(s);
}

/** The workspace's square: a letter on a dark square, or an emoji. */
export function WorkspaceIcon({
  name,
  icon,
  size = "md",
  className = "",
}: {
  name: string;
  icon?: string | null;
  size?: "sm" | "md" | "lg";
  className?: string;
}) {
  const g = wsGlyph(name, icon);
  return (
    <span className={`lit-ws-icon lit-ws-icon-${size} ${isEmoji(g) ? "lit-ws-icon-emoji" : ""} ${g ? "" : "lit-ws-icon-empty"} ${className}`} aria-hidden>
      {g}
    </span>
  );
}

export const ROLE_INFO: { role: WorkspaceRole; label: string; description: string }[] = [
  { role: "owner", label: "Workspace owner", description: "Can change workspace settings and invite new members" },
  { role: "member", label: "Member", description: "Can see and create pages in the workspace" },
  { role: "guest", label: "Guest", description: "Can only see pages shared with them" },
];

export function roleLabel(r: WorkspaceRole) {
  return ROLE_INFO.find((x) => x.role === r)?.label ?? r;
}

export function Check({ className = "lit-ws-check" }: { className?: string }) {
  return (
    <svg className={className} width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3 8.5 6.5 12 13 4.5" />
    </svg>
  );
}

export function PeopleIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="7.5" cy="7" r="2.75" />
      <path d="M2.75 16c.4-2.6 2.3-4.25 4.75-4.25s4.35 1.65 4.75 4.25" />
      <path d="M12.75 4.6a2.6 2.6 0 0 1 0 4.8M14.5 11.9c1.5.5 2.5 1.9 2.75 4.1" />
    </svg>
  );
}

export function PersonPlusIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="8" cy="7" r="3" />
      <path d="M2.75 16.25c.45-2.8 2.5-4.5 5.25-4.5 1.2 0 2.3.33 3.15.95" />
      <path d="M15 11v5M12.5 13.5h5" />
    </svg>
  );
}
