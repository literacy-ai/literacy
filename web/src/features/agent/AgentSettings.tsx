// "API & agents" settings: MCP URL, connection guides, personal access tokens, OAuth apps.
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, queryClient, useBootstrap } from "../../lib/api";
import { I } from "../../components/Icons";
import { askToConfirm } from "../../components/ConfirmDialog";
import { toast } from "../../components/Toast";
import "./agent.css";

type TokenInfo = { id: string; name: string; prefix: string; createdAt: number; lastUsedAt: number | null };
type AppInfo = { clientId: string; name: string; connectedAt: number; lastUsedAt: number | null };
type TokensResponse = {
  tokens: TokenInfo[];
  apps: AppInfo[];
  mcpUrl: string;
  openapiUrl: string;
  docsUrl: string | null;
  oauthEnabled: boolean;
};
type CreatedToken = TokenInfo & { token: string };

type Client = "chatgpt" | "claude" | "opencode" | "other";
const CLIENTS: { id: Client; label: string }[] = [
  { id: "chatgpt", label: "ChatGPT" },
  { id: "claude", label: "Claude" },
  { id: "opencode", label: "OpenCode" },
  { id: "other", label: "Other" },
];

const QUERY_KEY = ["agent-tokens"] as const;
const TOKEN_PLACEHOLDER = "YOUR_TOKEN";

async function copyText(text: string) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      // Fallback for non-secure contexts (plain http on a LAN host).
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      if (!ok) throw new Error("copy failed");
    }
    toast("Copied");
  } catch {
    toast("Could not copy. Select the text and copy it manually.");
  }
}

function formatDate(ms: number) {
  return new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function relativeTime(ms: number | null) {
  if (ms == null) return "never";
  const diff = Date.now() - ms;
  const min = 60_000;
  const hour = 60 * min;
  const day = 24 * hour;
  if (diff < min) return "just now";
  if (diff < hour) return `${Math.floor(diff / min)} min ago`;
  if (diff < day) {
    const h = Math.floor(diff / hour);
    return `${h} hour${h === 1 ? "" : "s"} ago`;
  }
  if (diff < 30 * day) {
    const d = Math.floor(diff / day);
    return d === 1 ? "yesterday" : `${d} days ago`;
  }
  return formatDate(ms);
}

function originOf(url: string) {
  try {
    return new URL(url, window.location.href).origin;
  } catch {
    return window.location.origin;
  }
}

function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  return (
    <button type="button" className="lit-btn lit-btn-sm lit-agent-copy" onClick={() => copyText(text)}>
      <I.Copy size={14} />
      {label}
    </button>
  );
}

function Snippet({ text }: { text: string }) {
  return (
    <div className="lit-agent-snippet">
      <code>{text}</code>
      <button type="button" className="lit-icon-btn lit-agent-snippet-copy" title="Copy" onClick={() => copyText(text)}>
        <I.Copy size={14} />
      </button>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="lit-agent-section">
      <h3 className="lit-agent-section-title">{title}</h3>
      {children}
    </section>
  );
}

function ClientGuide({ client, data, token }: { client: Client; data: TokensResponse; token: string | null }) {
  const { mcpUrl, openapiUrl } = data;
  const tok = token ?? TOKEN_PLACEHOLDER;
  const tokenHint = token ? null : (
    <p className="lit-agent-hint">
      Replace <code>{TOKEN_PLACEHOLDER}</code> with a personal access token from the section below.
    </p>
  );

  if (client === "claude") {
    return (
      <div className="lit-agent-guide">
        <p className="lit-agent-guide-lead">claude.ai and Claude Desktop</p>
        <ol className="lit-agent-steps">
          <li>
            Open <b>Settings → Connectors → Add custom connector</b>.
          </li>
          <li>
            Name it <b>Literacy</b> and paste this URL:
            <Snippet text={mcpUrl} />
          </li>
          <li>
            Click <b>Connect</b>. Sign in to Literacy if asked, then click <b>Allow</b>.
          </li>
        </ol>
        <p className="lit-agent-hint">
          claude.ai connects from the internet, so this Literacy URL must be publicly reachable over HTTPS. Claude
          Desktop uses the same connector settings.
        </p>
      </div>
    );
  }

  if (client === "opencode") {
    return (
      <div className="lit-agent-guide">
        <p className="lit-agent-guide-lead">Sign in with your browser (recommended)</p>
        <ol className="lit-agent-steps">
          <li>
            Run this in your terminal:
            <Snippet text={`opencode mcp add literacy --global --url ${mcpUrl}`} />
          </li>
          <li>
            In OpenCode, run <code>/mcps</code>, pick <b>literacy</b>, and sign in.
          </li>
        </ol>
        <p className="lit-agent-guide-lead">Or use a personal access token</p>
        <Snippet text={`opencode mcp add literacy --global --url ${mcpUrl} --header "Authorization=Bearer ${tok}"`} />
        {tokenHint}
      </div>
    );
  }

  if (client === "chatgpt") {
    return (
      <div className="lit-agent-guide">
        <p className="lit-agent-guide-lead">ChatGPT connector</p>
        <ol className="lit-agent-steps">
          <li>
            Open <b>Settings → Apps &amp; Connectors → Advanced settings</b> and turn on <b>Developer mode</b>.
          </li>
          <li>
            Click <b>Create</b>. Set <b>MCP server URL</b> to:
            <Snippet text={mcpUrl} />
          </li>
          <li>
            Set <b>Authentication</b> to <b>OAuth</b>, then click <b>Allow</b> in Literacy.
          </li>
        </ol>
        <p className="lit-agent-guide-lead">Custom GPT (Actions)</p>
        <ol className="lit-agent-steps">
          <li>
            In the GPT editor, open <b>Configure → Actions</b> and choose <b>Import from URL</b>:
            <Snippet text={openapiUrl} />
          </li>
          <li>
            Set <b>Authentication</b> to <b>API key</b>, <b>Auth type</b> to <b>Bearer</b>, and paste a personal access
            token.
          </li>
        </ol>
      </div>
    );
  }

  const origin = originOf(mcpUrl);
  return (
    <div className="lit-agent-guide">
      <p className="lit-agent-guide-lead">Any MCP client (Streamable HTTP)</p>
      <ol className="lit-agent-steps">
        <li>
          Server URL:
          <Snippet text={mcpUrl} />
        </li>
        <li>
          Add this header:
          <Snippet text={`Authorization: Bearer ${tok}`} />
        </li>
      </ol>
      <p className="lit-agent-guide-lead">REST API</p>
      <Snippet text={`curl -H "Authorization: Bearer ${tok}" ${origin}/api/agent/me`} />
      <p className="lit-agent-hint">
        OpenAPI spec:{" "}
        <a href={openapiUrl} target="_blank" rel="noreferrer">
          {openapiUrl}
        </a>
      </p>
      {tokenHint}
    </div>
  );
}

/** Settings > AI agents: MCP URL, connection guides, personal access tokens, connected apps. */
export function AgentSettingsPanel() {
  const boot = useBootstrap().data;
  const { data, isLoading, error } = useQuery({
    queryKey: QUERY_KEY,
    queryFn: () => api<TokensResponse>("tokens"),
  });
  const [client, setClient] = useState<Client>("claude");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<CreatedToken | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const refresh = () => queryClient.invalidateQueries({ queryKey: QUERY_KEY });

  const createToken = async () => {
    const n = name.trim();
    if (!n || busy) return;
    setBusy(true);
    try {
      const t = await api<CreatedToken>("tokens", { body: { name: n } });
      if (!mounted.current) return;
      setCreated(t);
      setName("");
      await refresh();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const revokeToken = async (t: TokenInfo) => {
    if (!await askToConfirm({ message: `Revoke the token “${t.name}”? Anything using it will stop working right away.`, confirmLabel: "Revoke" })) return;
    setPending(t.id);
    try {
      await api(`tokens/${encodeURIComponent(t.id)}`, { method: "DELETE" });
      if (created?.id === t.id) setCreated(null);
      await refresh();
      toast("Token revoked");
    } catch (e) {
      toast((e as Error).message);
    } finally {
      if (mounted.current) setPending(null);
    }
  };

  const disconnectApp = async (a: AppInfo) => {
    if (!await askToConfirm({ message: `Disconnect ${a.name}? It will lose access to all current and future workspaces until you connect it again.`, confirmLabel: "Disconnect" })) return;
    setPending(a.clientId);
    try {
      await api(`tokens/apps/${encodeURIComponent(a.clientId)}`, { method: "DELETE" });
      await refresh();
      toast(`${a.name} disconnected`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      if (mounted.current) setPending(null);
    }
  };

  return (
    <div className="lit-agent lit-agent-panel">
      <h2 className="lit-ws-title" id="lit-agent-title">
        AI agents
      </h2>
      <div className="lit-agent-lead">
        <p className="lit-agent-subtitle">
          Connected apps can read and edit with your permissions in all current and future workspaces.
          {boot?.workspace && <> Personal tokens created here only work in {boot.workspace.name}.</>}
        </p>
      </div>
      <div className="lit-agent-panel-body">
        <div className="lit-agent-body">
          {isLoading && <div className="lit-muted">Loading…</div>}
          {!isLoading && error && (
            <div className="lit-agent-note lit-agent-note-error">
              Could not load settings: {(error as Error).message}
            </div>
          )}
          {data && (
            <>
              <Section title="MCP server URL">
                <div className="lit-agent-url-row">
                  <input
                    className="lit-input lit-agent-mono"
                    readOnly
                    value={data.mcpUrl}
                    onFocus={(e) => e.currentTarget.select()}
                    aria-label="MCP server URL"
                  />
                  <CopyButton text={data.mcpUrl} />
                </div>
              </Section>

              <Section title="Connect an assistant">
                <div className="lit-agent-tabs" role="tablist">
                  {CLIENTS.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      role="tab"
                      aria-selected={client === c.id}
                      className={`lit-agent-tab ${client === c.id ? "lit-agent-tab-active" : ""}`}
                      onClick={() => setClient(c.id)}
                    >
                      {c.label}
                    </button>
                  ))}
                </div>
                <ClientGuide client={client} data={data} token={created?.token ?? null} />
                {!data.oauthEnabled && (
                  <div className="lit-agent-note">
                    Sign-in connectors (claude.ai, ChatGPT) need the server's <code>PUBLIC_URL</code> to be HTTPS.
                    Personal access tokens still work.
                  </div>
                )}
                {data.docsUrl && (
                  <a className="lit-agent-link" href={data.docsUrl} target="_blank" rel="noreferrer">
                    Full guide →
                  </a>
                )}
              </Section>

              <Section title="Personal access tokens">
                <p className="lit-agent-desc">
                  A token acts as you, with full access to this workspace. Keep it secret.
                </p>
                <form
                  className="lit-agent-create"
                  onSubmit={(e) => {
                    e.preventDefault();
                    createToken();
                  }}
                >
                  <input
                    className="lit-input"
                    placeholder="e.g. OpenCode on laptop"
                    value={name}
                    maxLength={100}
                    onChange={(e) => setName(e.target.value)}
                    aria-label="Token name"
                  />
                  <button type="submit" className="lit-btn lit-btn-primary" disabled={!name.trim() || busy}>
                    {busy ? "Creating…" : "Create token"}
                  </button>
                </form>

                {created && (
                  <div className="lit-agent-secret">
                    <div className="lit-agent-secret-title">New token "{created.name}"</div>
                    <div className="lit-agent-url-row">
                      <input
                        className="lit-input lit-agent-mono"
                        readOnly
                        value={created.token}
                        onFocus={(e) => e.currentTarget.select()}
                        aria-label="New token"
                      />
                      <CopyButton text={created.token} />
                    </div>
                    <div className="lit-agent-secret-warn">Copy it now. You won't be able to see it again.</div>
                  </div>
                )}

                {data.tokens.length === 0 ? (
                  <div className="lit-agent-empty">No tokens yet.</div>
                ) : (
                  <ul className="lit-agent-list">
                    {data.tokens.map((t) => (
                      <li key={t.id} className="lit-agent-row">
                        <div className="lit-agent-row-main">
                          <div className="lit-agent-row-name">
                            {t.name} <span className="lit-agent-mono lit-agent-prefix">{t.prefix}…</span>
                          </div>
                          <div className="lit-agent-row-meta">
                            Created {formatDate(t.createdAt)} · Last used {relativeTime(t.lastUsedAt)}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="lit-btn lit-btn-sm lit-btn-danger"
                          disabled={pending === t.id}
                          onClick={() => revokeToken(t)}
                        >
                          Revoke
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </Section>

              <Section title="Connected apps">
                {data.apps.length === 0 ? (
                  <div className="lit-agent-empty">No apps connected yet.</div>
                ) : (
                  <ul className="lit-agent-list">
                    {data.apps.map((a) => (
                      <li key={a.clientId} className="lit-agent-row">
                        <div className="lit-agent-row-main">
                          <div className="lit-agent-row-name">{a.name}</div>
                          <div className="lit-agent-row-meta">
                            All workspaces · Connected {formatDate(a.connectedAt)} · Last used {relativeTime(a.lastUsedAt)}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="lit-btn lit-btn-sm lit-btn-danger"
                          disabled={pending === a.clientId}
                          onClick={() => disconnectApp(a)}
                        >
                          Disconnect
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </Section>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
