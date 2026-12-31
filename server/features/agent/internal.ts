// Agents act through the same REST API as the web app: tools and agent routes
// call /api over loopback with the caller's own credentials, so visibility
// rules, server option guards and change events apply exactly as for a person.
import type { Request } from "express";
import { AgentError, INTERNAL_HEADER, INTERNAL_KEY, LOCAL_PORT as PORT, PUBLIC_URL } from "./common.ts";

export { PUBLIC_URL };

/** Who an internal call acts as. Carry the authorized workspace through nested calls. */
export type Caller = { authorization?: string; cookie?: string; workspace?: string };

export function callerOf(req: Request): Caller {
  const bearer = /^Bearer\s/i.test(req.headers.authorization ?? "");
  return bearer ? { authorization: req.headers.authorization, workspace: req.workspaceId } : { cookie: req.headers.cookie, workspace: req.workspaceId };
}

export async function callApi<T = any>(caller: Caller, method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { [INTERNAL_HEADER]: INTERNAL_KEY };
  if (caller.authorization) headers.authorization = caller.authorization;
  else if (caller.cookie) headers.cookie = caller.cookie;
  if (caller.workspace) headers["x-workspace"] = caller.workspace;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`http://127.0.0.1:${PORT}/api${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: any = text;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {}
  if (!res.ok) {
    const msg = (data && typeof data === "object" && data.error) || res.statusText || "Request failed";
    throw new AgentError(res.status, res.status === 404 && msg === "Not Found" ? "Not found" : msg);
  }
  return data as T;
}
