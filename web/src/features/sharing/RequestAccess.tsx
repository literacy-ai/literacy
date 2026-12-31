// Request access to a page or a higher permission level. People with full access
// can respond from their Inbox.
// The server answers the same whether or not the page exists, so nothing here can tell.
import { useState } from "react";
import { api } from "../../lib/api";
import { toast } from "../../components/Toast";
import type { AccessLevel } from "./access";

const sentKey = (pageId: string) => `lit:access-request:${pageId}`;
/** A request stays "sent" in this browser for a day (the server ignores repeats anyway). */
const SENT_FOR = 24 * 3_600_000;

function wasSent(pageId: string) {
  const at = Number(localStorage.getItem(sentKey(pageId)));
  return Number.isFinite(at) && at > 0 && Date.now() - at < SENT_FOR;
}

/** Send a request (level: what is asked for; none: just to open the page). True when it went through. */
export async function requestAccess(pageId: string, level?: Exclude<AccessLevel, "full">): Promise<boolean> {
  try {
    await api(`pages/${encodeURIComponent(pageId)}/access-request`, { body: level ? { level } : { level: "view" } });
    localStorage.setItem(sentKey(pageId), String(Date.now()));
    return true;
  } catch (e) {
    toast((e as Error).message);
    return false;
  }
}

/** The button on the "page couldn't be found" screen. */
export function RequestAccess({ pageId }: { pageId: string }) {
  const [sent, setSent] = useState(() => wasSent(pageId));
  const [busy, setBusy] = useState(false);
  if (sent) {
    return (
      <p className="lit-request-access-sent" role="status">
        Request sent. If this page exists, the people who manage it were asked to give you access. You'll get a notification in your Inbox when they do.
      </p>
    );
  }
  return (
    <button
      className="lit-btn lit-btn-primary lit-request-access"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        if (await requestAccess(pageId)) setSent(true);
        setBusy(false);
      }}
    >
      Request access
    </button>
  );
}
