import { allowedOrigin } from "./origin.ts";
import { fileHeaders, StorageError, checkRemote } from "./storage.ts";
import { startBackups } from "./backups/service.ts";
import { serveApp } from "./static.ts";
import { readBuildInfo } from "../shared/buildInfo.mjs";
import express from "express";
import path from "node:path";
import fs from "node:fs";
import { authRouter, appAuthRouter, requireBrowserSession, requireSessionUser, requireUser } from "./auth.ts";
import { compressJson } from "./compress.ts";
import { pagesRouter } from "./pages.ts";
import { databasesRouter } from "./features/databases.ts";
import { searchRouter } from "./features/search.ts";
import { linkPreviewRouter } from "./features/linkPreview.ts";
import { accountSecurityRoutes } from "./features/account.ts";
import { settingsRouter } from "./features/settings.ts";
import { pageViewsRouter } from "./features/pageViews.ts";
import { pushRouter } from "./features/push.ts";
import { importRouter } from "./features/import.ts";
import { recoverWorkspaceImports } from "./features/restoreWorkspace.ts";
import { sharingRouter } from "./features/sharing.ts";
import { threadsRouter } from "./features/threads.ts";
import { inboxRouter } from "./features/inbox.ts";
import { uploadAccess, workspaceInvitationsRouter, workspaceReady, workspacesRouter } from "./features/workspaces.ts";
import { createServer, pendingUploadEdits } from "./collab.ts";
import { monitor } from "./monitor.ts";
import { UPLOAD_DIR, PageLimitError, PropertyLimitError, q } from "./db.ts";
import { DocumentLimitError } from "./docLimits.ts";
import { historyRouter, setHistoryHocuspocus } from "./history.ts";
import { startTrashSweeper } from "./trash.ts";
import { startReminders } from "./features/reminders.ts";
// Repeating tasks: listens to row changes.
import "./features/tasks.ts";
import { demoAuthRouter, startDemo } from "./demo.ts";
import { optionGuards } from "./serverOptions.ts";
import { publicSite } from "./features/publicSite.ts";
import { publicApi } from "./features/publicApi.ts";
import { AGENT_UPLOAD_JSON_LIMIT, LOCAL_PORT as PORT } from "./features/agent/common.ts";
import {
  agentApiRouter,
  agentPublicRouter,
  agentRateLimit,
  mcpRouter,
  normalizeClientIp,
  redeemDownload,
  setAgentHocuspocus,
  tokensRouter,
} from "./features/agent/index.ts";

const app = express();
app.disable("x-powered-by");

/**
 * TRUST_PROXY: how many reverse proxies sit in front of the app (Express "trust proxy").
 * Unset or "false": none, req.ip is the socket address and X-Forwarded-* is ignored.
 * A number (e.g. 1 behind a reverse proxy): trust that many hops of X-Forwarded-For.
 * Anything else is passed as is (e.g. "loopback", "10.0.0.0/8, 172.16.0.0/12").
 * Absolute URLs always come from PUBLIC_URL, never from forwarded host headers.
 */
function trustProxySetting(raw = process.env.TRUST_PROXY): boolean | number | string {
  const v = (raw ?? "").trim();
  if (!v || v === "false" || v === "0") return false;
  if (v === "true") return true;
  if (/^\d+$/.test(v)) return Number(v);
  return v;
}
app.set("trust proxy", trustProxySetting());
if (app.get("trust proxy") === true) {
  console.warn("[proxy] TRUST_PROXY=true trusts any X-Forwarded-For value, so clients can pick their own IP for rate limits. Prefer a hop count such as 1.");
}

// Some proxies forward "ip:port"; strip the port so every limiter sees one key per client.
app.use(normalizeClientIp);
// A browser's session cannot authorize a form or script on another site.
// Agent clients use independent bearer credentials and OAuth endpoints.
app.use(["/auth", "/api"], (req, res, next) => {
  if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && !/^Bearer\s/i.test(req.headers.authorization ?? "") && !allowedOrigin(req)) {
    return res.status(403).json({ error: "Open Literacy to make this change." });
  }
  next();
});
app.use(agentRateLimit);
app.use("/api", compressJson);
// Authenticate before reading large base64 uploads. MCP checks its own bearer token.
// Downloads use a signed ticket and must precede the authenticated agent router.
app.use(mcpRouter);
app.get("/api/agent/downloads/:name", redeemDownload);
const json = express.json({ limit: "5mb" });
app.use("/api/agent", requireUser, workspaceReady, optionGuards);
app.post("/api/agent/uploads", express.json({ limit: AGENT_UPLOAD_JSON_LIMIT }));
app.use("/api/agent", json, agentApiRouter);
app.use("/auth", appAuthRouter);
app.use(json);

const health = monitor({
  database: async () => {
    if ((await q.value("SHOW transaction_read_only")) !== "off") throw new Error("Database is read-only");
  },
  uploads: async () => {
    if (process.env.LITERACY_UPLOAD_S3_BUCKET) {
      const key = await q.value<string>("SELECT object_key FROM uploads WHERE object_key IS NOT NULL LIMIT 1");
      if (key) await checkRemote(key);
    }
  },
  failedSaves: () => server.hocuspocus.failedStores.size,
  directory: UPLOAD_DIR,
});
app.get("/readyz", (_req, res) => res.set("Cache-Control", "no-store").sendStatus(health.ready() ? 200 : 503));

app.use("/auth", authRouter, demoAuthRouter);
const buildInfo = readBuildInfo();
app.get("/api/build", requireBrowserSession, (_req, res) => {
  res.set("Cache-Control", "private, no-store").json(buildInfo);
});
// Uploaded files: media display inline, anything else downloads. All are
// sandboxed so an uploaded HTML/SVG file can never run script on our origin.
app.use("/uploads", uploadAccess, express.static(UPLOAD_DIR, { setHeaders: fileHeaders }));
// OAuth and OpenAPI (own auth), token management (browser session only).
app.use(agentPublicRouter);
const accountSecurity = express.Router();
accountSecurityRoutes(accountSecurity);
app.use("/api", accountSecurity);
app.use("/api/workspace-invitations", requireBrowserSession, workspaceInvitationsRouter);
app.use("/api/tokens", requireSessionUser, tokensRouter);
// Published pages for visitors: no session needed, none read (features/publicApi.ts).
app.use(publicApi);
// requireUser picks the workspace. workspaceReady handles first-use onboarding.
app.use(
  "/api",
  requireUser,
  workspaceReady,
  optionGuards,
  pagesRouter,
  historyRouter,
  databasesRouter,
  searchRouter,
  linkPreviewRouter,
  settingsRouter,
  pageViewsRouter,
  pushRouter,
  importRouter,
  inboxRouter,
  sharingRouter,
  threadsRouter,
  workspacesRouter,
);
app.use("/api", (_req, res) => res.status(404).json({ error: "Not found" }));

// Published pages, for visitors who can't open them in the app (everyone else gets the app).
app.use(publicSite);

// Production: serve the built web app.
const dist = path.resolve(process.env.DIST_DIR ?? "dist");
if (fs.existsSync(dist)) {
  app.use(serveApp(dist));
}

app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (res.headersSent) return next(err);
  if (err instanceof DocumentLimitError) return res.status(413).json({ error: err.message });
  // Parser errors may contain private request bodies. Never log them.
  if (err?.type === "entity.too.large") return res.status(413).json({ error: "Request body too large" });
  if (err?.type === "entity.parse.failed") return res.status(400).json({ error: "Invalid JSON" });
  if (err instanceof PropertyLimitError) return res.status(400).json({ error: err.message });
  if (err instanceof PageLimitError) return res.status(err.status).json({ error: err.message });
  if (err instanceof StorageError) {
    console.warn("[storage]", err.message);
    return res.status(502).json({ error: "Attachment storage is unavailable. Try again later." });
  }
  // Text the database cannot take (a NUL byte, a malformed value in an id): the request's fault.
  if (err?.code === "22021" || err?.code === "22P02") {
    console.warn("bad request:", err.message);
    return res.status(400).json({ error: "Bad request" });
  }
  console.error(err);
  res.status(500).json({ error: "Server error" });
});

// A safety net: a promise that fails with nobody waiting for it is logged, and the server keeps
// serving everyone else. Each such failure is still a bug to fix where it starts.
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled rejection (the server keeps running):", reason);
});

const server = createServer(app);
setHistoryHocuspocus(server.hocuspocus);
setAgentHocuspocus(server.hocuspocus);
// The public demo removes ended sandboxes (DEMO_MODE only).
await startDemo();
await recoverWorkspaceImports().catch(() => console.warn("[storage] Could not verify an interrupted local import"));
// Pages that stayed in Trash past the retention time are deleted for good.
startTrashSweeper(pendingUploadEdits);
// Reminders on dates go out as Inbox notifications when they are due.
startReminders();
startBackups();
health.start();
export const listening = server.listen(PORT).then(() => {
  console.log(`Literacy server on http://localhost:${PORT}`);
  return server;
});
