import { isMobileApp } from "../lib/mobileApp";
import { canWorkLocally, onDevice } from "../lib/api";
import { Logo } from "./Logo";

/** Keep the other destination reachable even when the sidebar can't load. */
export function ChangeConnection() {
  if (isMobileApp()) return <a className="lit-login-hint" href="/auth/mobile/settings">Change server</a>;
  if (!canWorkLocally) return null;
  return <button className="lit-btn lit-login-btn" data-change-server={onDevice ? "server" : "local"}>
    {onDevice ? "Connect to a server…" : "Work on this computer…"}
  </button>;
}

/** Retry only the failed request, leaving tabs and unsynced documents intact. */
export function ConnectionError({
  retry,
  title = "Couldn’t reach Literacy",
  message = onDevice ? "Try again or quit and reopen Literacy." : "Check your connection and make sure the server is running.",
}: { retry: () => void; title?: string; message?: string }) {
  return (
    <div className="lit-login">
      <div className="lit-login-card">
        <Logo className="lit-login-logo" />
        <div role="alert">
          <h1>{title}</h1>
          <p className="lit-login-sub">{message}</p>
        </div>
        <button className="lit-btn lit-btn-primary lit-login-btn" onClick={() => retry()}>Retry</button>
        <ChangeConnection />
      </div>
    </div>
  );
}
