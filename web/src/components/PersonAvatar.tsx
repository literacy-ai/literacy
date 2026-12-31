import { Avatar } from "./Avatar";

export function PersonAvatar({
  person,
  size = "sm",
  title,
}: {
  person: { name: string; color: string; avatar?: string | null };
  size?: "sm" | "xs";
  title?: string;
}) {
  return <Avatar user={person} size={size === "sm" ? 24 : 20} className={`lit-avatar-${size}`} title={title} />;
}
