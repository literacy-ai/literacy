import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { serverOrigin } from "./policy.mjs";

const loopback = "127.0.0.1";
const token = () => randomBytes(32).toString("base64url");

function callback(req, port, state) {
  if (req.method !== "GET" || req.headersDistinct.host?.length !== 1 ||
    req.headers.host !== loopback + ":" + port || !req.url.startsWith("/callback?") ||
    (req.headers["sec-fetch-mode"] && req.headers["sec-fetch-mode"] !== "navigate") ||
    (req.headers["sec-fetch-dest"] && req.headers["sec-fetch-dest"] !== "document")) return;
  const params = new URLSearchParams(req.url.slice("/callback?".length));
  if (params.size !== 2 || params.get("state") !== state) return;
  const code = params.get("code");
  if (code && /^[\w-]{43}$/.test(code)) return { code };
  const error = params.get("error");
  if (error === "denied" || error === "failed") return { error };
}

// Strip the one-time code from browser history. The response never includes
// server input, a sign-in link, credentials, or any remote resources.
function finishBrowser(res, success) {
  const logo = readFileSync(new URL("./logo.svg", import.meta.url)).toString("base64");
  const nonce = token();
  res.setHeader("Content-Security-Policy", `default-src 'none'; img-src data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`);
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(`<!doctype html><html lang="en"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Literacy Desktop</title>
    <script nonce="${nonce}">history.replaceState(null, "", "/")</script>
    <style nonce="${nonce}">
      :root{color-scheme:light dark}
      body{display:grid;min-height:100svh;margin:0;place-items:center;text-align:center;
        font:16px/1.5 system-ui,sans-serif;background:light-dark(#fff,#191919);color:light-dark(#292929,#eee)}
      main{padding:24px}h1{font-size:24px;margin:16px 0 4px}p{margin:0;opacity:.7}
    </style>
    <main><img width="48" height="48" alt="" src="data:image/svg+xml;base64,${logo}">
    <h1>${success ? "You’re signed in" : "Sign-in didn’t finish"}</h1>
    <p>You can close this tab and return to Literacy.</p></main></html>`);
}

// Only the main process knows the verifier. A browser redirect alone cannot
// be used to mint a session. The session cookie stays in this server's partition.
export async function desktopSignIn({ origin, open, request, signal, finishing, timeout = 300_000 }) {
  if (signal.aborted) return "idle";
  if (!origin || serverOrigin(origin) !== origin) return "failed";
  const verifier = token();
  const state = token();
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const { promise, resolve } = Promise.withResolvers();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
  const cancel = () => resolve(signal.aborted ? "idle" : "expired");
  deadline.addEventListener("abort", cancel, { once: true });
  let accepted = false;
  const server = createServer({ maxHeaderSize: 8192 }, async (req, res) => {
    res.setHeader("Connection", "close");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const result = !accepted && !deadline.aborted && callback(req, server.address().port, state);
    if (!result) return res.writeHead(400).end();
    accepted = true;
    let status = result.error ?? "failed";
    if (result.code) {
      try {
        finishing();
        const reply = await request(origin + "/auth/desktop/exchange", {
          method: "POST", credentials: "include", redirect: "error", cache: "no-store",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code: result.code, verifier }),
          signal: AbortSignal.any([deadline, AbortSignal.timeout(12_000)]),
        });
        if (reply.status === 200 && !reply.redirected && (await reply.json()).ok === true) status = "success";
      } catch {
        // Keep request details out of the UI and logs.
      }
    }
    if (deadline.aborted) return;
    // Let the browser receive the complete page before closing the sockets.
    // Closing the tab during exchange should still sign the desktop app in.
    if (res.destroyed) return resolve(status);
    res.once("close", () => resolve(status));
    try { finishBrowser(res, status === "success"); }
    catch { res.destroy(); }
  });
  server.on("error", () => resolve("failed"));
  server.listen({ host: loopback, port: 0, exclusive: true }, async () => {
    if (deadline.aborted) return;
    const url = new URL("/auth/desktop/start", origin);
    url.search = new URLSearchParams({ port: String(server.address().port), state, challenge });
    try { await open(url.href); }
    catch { resolve("failed"); }
  });
  try { return await promise; }
  finally {
    deadline.removeEventListener("abort", cancel);
    server.close();
    server.closeAllConnections();
  }
}
