import { currentPageId, pageHref } from "../lib/router";
import { Logo } from "./Logo";
import { isMobileApp } from "../lib/mobileApp";
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { api, connectionFailed, keys, queryClient, type Session } from "../lib/api";
import { isDesktopWindow } from "../lib/shortcuts";
import { ChangeConnection, ConnectionError } from "./ConnectionError";
import { useAuthConfig } from "./DemoBanner";

const deniedMessage = "This account doesn't have access to Literacy. Please sign in with an approved account.";

// One automatic demo start per page load (effects can run twice).
let demoStarted = false;

// Only preserve known destinations. Other URLs may contain tokens.
function signInUrl() {
  const path = "/auth/oidc";
  const { pathname, search, hash } = location;
  // Keep titles out of the sign-in flow. The page will restore its current title.
  const id = currentPageId(pathname);
  if (!id) return path;
  const params = new URLSearchParams();
  for (const [key, value] of new URLSearchParams(search)) {
    if (["v", "p", "peek", "thread"].includes(key) && /^[\w-]{1,128}$/.test(value)) params.set(key, value);
    if (key === "comment" && value === "1") params.set(key, value);
  }
  const block = /^#[\w-]{1,128}$/.test(hash) ? hash : "";
  const next = pageHref(id) + (params.size ? "?" + params : "") + block;
  return path + "?next=" + encodeURIComponent(next);
}

export function Login() {
  const cfg = useAuthConfig();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  // Why sign-in was refused (e.g. an owner removed this person).
  const [error, setError] = useState<string | null>(null);

  const devLogin = async () => {
    setBusy(true);
    setError(null);
    try {
      await api("/auth/dev", { body: { name } });
      await queryClient.invalidateQueries({ queryKey: keys.me });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const demoLogin = async () => {
    demoStarted = true;
    setBusy(true);
    setError(null);
    try {
      await api("/auth/demo", { body: {} });
      await queryClient.invalidateQueries({ queryKey: keys.me });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  // The demo needs no choice from the visitor: start it right away (the button retries).
  const demo = !!cfg.data?.demo;
  useEffect(() => {
    if (demo && !demoStarted) void demoLogin();
  }, [demo]);

  if (!cfg.data && connectionFailed(cfg)) return <ConnectionError retry={cfg.refetch} />;
  const provider = cfg.data?.oidc;
  return (
    <div className="lit-login">
      <div className="lit-login-card">
        <Logo className="lit-login-logo" />
        <h1>{cfg.data?.demo ? "Explore Literacy" : "Log in to Literacy"}</h1>
        <p className="lit-login-sub">
          {cfg.data?.demo ? `A private workspace with sample pages, just for you. No sign-up. It's deleted after ${cfg.data.demoHours} hours.`
            : "Open-source workspace for notes, wikis and databases."}
        </p>
        {cfg.data?.demo && (
          <>
            <button className="lit-btn lit-btn-primary lit-login-btn" data-demo-login onClick={demoLogin} disabled={busy}>
              {busy ? "Preparing your workspace…" : "Open the demo"}
            </button>
            {error && <p className="lit-login-error" role="alert">{error}</p>}
          </>
        )}
        {provider && (
          <ProviderSignIn label={provider.label} desktopSignIn={cfg.data?.desktopSignIn}>
            {provider.google && <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden>
              {/* Google's "G", as its sign-in branding guidelines provide it. */}
              <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>
              <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>
              <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>
              <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>
            </svg>}
            Continue with {provider.label}
          </ProviderSignIn>
        )}
        {cfg.data?.devLogin && (
          <form
            className="lit-login-dev"
            onSubmit={(e) => {
              e.preventDefault();
              devLogin();
            }}
          >
            <input
              className="lit-input"
              placeholder="Your name or email"
              value={name}
              autoFocus
              onChange={(e) => setName(e.target.value)}
            />
            <button className="lit-btn lit-btn-primary lit-login-btn" disabled={busy}>
              Continue
            </button>
            {error && (
              <p className="lit-login-error" role="alert">
                {error}
              </p>
            )}
            <p className="lit-login-hint">Local sign-in has no password. Use the same name or email each time.</p>
          </form>
        )}
        <ChangeConnection />
      </div>
    </div>
  );
}

function observeSignIn(notify: () => void) {
  const observer = new MutationObserver(notify);
  observer.observe(document.documentElement, { attributeFilter: ["data-desktop-sign-in"] });
  return () => observer.disconnect();
}

function ProviderSignIn({ label, desktopSignIn, children }: {
  label: string; desktopSignIn?: boolean; children: ReactNode;
}) {
  const className = "lit-btn lit-login-btn lit-btn-provider";
  if (isMobileApp()) return <MobileSignIn className={className}>{children}</MobileSignIn>;
  if (!isDesktopWindow()) return <BrowserSignIn className={className}>{children}</BrowserSignIn>;
  if (!desktopSignIn || !document.documentElement.hasAttribute("data-desktop-sign-in")) {
    return <p className="lit-login-sub">Open {location.origin} in your browser to sign in with {label}.</p>;
  }
  return <DesktopSignIn className={className}>{children}</DesktopSignIn>;
}

function BrowserSignIn({ className, children }: { className: string; children: ReactNode }) {
  const [denied] = useState(() => new URLSearchParams(location.search).get("signin") === "denied");
  useEffect(() => {
    if (!denied) return;
    // Show the message once. Reloading or copying the link should not repeat it.
    const url = new URL(location.href);
    url.searchParams.delete("signin");
    history.replaceState(history.state, "", url);
  }, [denied]);
  return <>
    <a className={className} href={signInUrl()}>{children}</a>
    {denied && <p className="lit-login-error" role="alert">{deniedMessage}</p>}
  </>;
}

function DesktopSignIn({ className, children }: { className: string; children: ReactNode }) {
  const state = useSyncExternalStore(observeSignIn, () => document.documentElement.dataset.desktopSignIn);
  const error = state === "denied" ? deniedMessage
    : state === "expired" ? "Sign-in timed out. Please try again."
    : state === "failed" ? "Couldn’t sign in. Please try again." : null;
  if (state === "waiting" || state === "finishing") {
    return (
      <>
        <p className="lit-login-sub" role="status">
          {state === "waiting" ? "Waiting for you to sign in from your browser…" : "Opening Literacy…"}
        </p>
        {state === "waiting" && <button className={className} data-cancel-sign-in>Cancel</button>}
      </>
    );
  }
  return (
    <>
      <button className={className} data-start-sign-in>{children}</button>
      {error ? <p className="lit-login-error" role="alert">{error}</p> :
        <p className="lit-login-hint">Opens your browser to sign in to {location.host}.</p>}
    </>
  );
}

function MobileSignIn({ className, children }: { className: string; children: ReactNode }) {
  const config = useAuthConfig();
  const [status, setStatus] = useState<"idle" | "waiting" | "finishing" | "failed" | "denied">("idle");
  useEffect(() => {
    if (status !== "waiting") return;
    const finish = async (event: Event) => {
      const { code, verifier, error } = (event as CustomEvent).detail;
      if (error === "cancelled") return setStatus("idle");
      if (!code || !verifier) return setStatus(error === "denied" ? "denied" : "failed");
      setStatus("finishing");
      try {
        const signal = AbortSignal.timeout(20_000);
        const res = await fetch("/auth/mobile/exchange", {
          signal,
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code, verifier }), redirect: "error",
        });
        // Keep the loaded WebView alive while the system browser dismisses.
        // Confirm the session cookie before handing control to the workspace.
        if (res.ok) {
          const session = await api<Session>("/auth/me", { signal });
          if (session.user) {
            queryClient.setQueryData(keys.me, session);
            return;
          }
        }
      } catch { /* Stay on the sign-in screen and allow a fresh attempt. */ }
      setStatus("failed");
    };
    window.addEventListener("literacy:mobile-sign-in", finish, { once: true });
    return () => window.removeEventListener("literacy:mobile-sign-in", finish);
  }, [status]);
  if (!config.data?.mobileSignIn) return <p className="lit-login-sub">Update this server to enable mobile sign-in.</p>;
  if (status === "finishing") return <p className="lit-login-sub" role="status">Opening Literacy…</p>;
  if (status === "waiting") return <>
    <p className="lit-login-sub" role="status">Waiting for you to sign in from your browser…</p>
    <a className={className} href="/auth/mobile/cancel" onClick={() => setStatus("idle")}>Cancel</a>
  </>;
  return <>
    <a className={className} href="/auth/mobile/connect" onClick={() => setStatus("waiting")}>{children}</a>
    {status === "denied" && <p className="lit-login-error" role="alert">{deniedMessage}</p>}
    {status === "failed" && <p className="lit-login-error" role="alert">Couldn’t sign in. Try again.</p>}
  </>;
}
