// Asking people to turn on push notifications: a card in the sidebar, a line at the top of the
// Inbox, and the switch in Settings > Notifications. The browser's own question comes only after
// someone clicks Turn on (browsers ignore or penalize sites that ask out of the blue).
import { useState } from "react";
import { I } from "../../components/Icons";
import { toast } from "../../components/Toast";
import { enablePush, isBrave, snoozePushPrompt, usePushPromptVisible, usePushState, type PushState } from "../../lib/push";
import { isDesktopWindow } from "../../lib/shortcuts";
import "./push.css";

/** Turn notifications on, and say what happened. */
export async function turnOnPush(): Promise<PushState> {
  try {
    const next = await enablePush();
    if (next === "on") toast("Notifications are on in this browser");
    else if (next === "live")
      toast(
        isDesktopWindow()
          ? "Notifications are on"
          : isBrave()
            ? "Notifications are on while Literacy is open. To get them with Literacy closed, see Settings > Notifications."
            : "Notifications are on while Literacy is open in a tab",
      );
    else if (next === "blocked") toast("Notifications are blocked. Allow them in your browser’s site settings.");
    return next;
  } catch {
    toast("Couldn’t turn on notifications in this browser");
    return "off";
  }
}

const INSTALL_HINT = "On iPhone and iPad, tap Share, then Add to Home Screen, and open Literacy from there.";

/** The sidebar card, until notifications are on (or it was dismissed three times). */
export function PushPromptCard() {
  const visible = usePushPromptVisible();
  const state = usePushState();
  const [busy, setBusy] = useState(false);
  if (!visible) return null;
  const install = state === "install";
  return (
    <div className="lit-push-card" role="region" aria-label="Notifications">
      <div className="lit-push-card-head">
        <I.Bell size={16} />
        <span className="lit-push-card-title">Get notified</span>
        <button className="lit-icon-btn lit-push-card-close" title="Not now" aria-label="Not now" onClick={snoozePushPrompt}>
          <I.Close size={12} />
        </button>
      </div>
      <p className="lit-push-card-text">
        {install ? INSTALL_HINT : "Know when someone mentions you, replies to you or shares a page, even with Literacy closed."}
      </p>
      {!install && (
        <button
          className="lit-btn lit-btn-primary lit-push-card-btn"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            await turnOnPush();
            setBusy(false);
          }}
        >
          Turn on notifications
        </button>
      )}
    </div>
  );
}

/** One line at the top of the Inbox while notifications are off in this browser. */
export function PushInboxBanner() {
  const state = usePushState();
  if (state !== "off" && state !== "install") return null;
  return (
    <div className="lit-push-banner">
      <I.Bell size={14} />
      {state === "install" ? (
        <span>Add Literacy to your Home Screen to get notifications.</span>
      ) : (
        <>
          <span>Get a notification when something lands here.</span>
          <button className="lit-push-banner-btn" onClick={() => void turnOnPush()}>
            Turn on
          </button>
        </>
      )}
    </div>
  );
}

export { INSTALL_HINT };
