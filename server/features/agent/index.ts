// AI agent access: personal tokens, OAuth for MCP connectors, the MCP server,
// agent REST endpoints and the OpenAPI spec. Mounted from server/index.ts.
import { Router } from "express";
import fs from "node:fs";
import path from "node:path";
import { PUBLIC_URL } from "./internal.ts";
import { MCP_URL, oauthReachable, oauthRouter } from "./oauth.ts";
import { openApiSpec } from "./openapi.ts";
import { setAgentLinks, tokensRouter } from "./tokens.ts";

export { agentApiRouter, redeemDownload } from "./api.ts";
export { mcpRouter } from "./mcp.ts";
export { agentRateLimit, normalizeClientIp } from "./ratelimit.ts";
export { setAgentHocuspocus } from "./live.ts";
export { tokensRouter };

const DOCS_FILE = path.resolve("docs/agents.md");

setAgentLinks(() => ({
  mcpUrl: MCP_URL,
  openapiUrl: `${PUBLIC_URL}/api/openapi.json`,
  docsUrl: fs.existsSync(DOCS_FILE) ? `${PUBLIC_URL}/docs/agents.md` : null,
  oauthEnabled: oauthReachable,
}));

/** Public endpoints (their own auth): OAuth, OpenAPI spec, docs. Mount before the SPA fallback. */
export const agentPublicRouter = Router();
agentPublicRouter.use(oauthRouter);
agentPublicRouter.get("/api/openapi.json", (_req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.json(openApiSpec());
});
agentPublicRouter.get("/docs/agents.md", (_req, res) => {
  if (!fs.existsSync(DOCS_FILE)) return res.status(404).end();
  res.setHeader("Content-Type", "text/markdown; charset=utf-8");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.send(fs.readFileSync(DOCS_FILE, "utf8"));
});
