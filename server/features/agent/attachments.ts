import { linkFilename, originalFilename } from "../../../shared/filename.ts";
import { randomBytes } from "node:crypto";
import { EncryptJWT, jwtDecrypt } from "jose";
import { isLoopback } from "../../login.ts";
import { AgentError, PUBLIC_URL } from "./common.ts";

const handle = /^\/uploads\/[a-z0-9]{16}(?:\.[a-z0-9_-]{1,32})?$/;

export function uploadName(value: unknown) {
  if (typeof value !== "string" || !handle.test(value)) throw new AgentError(400, "Use a file_id from get_page or upload_file.");
  return value.slice("/uploads/".length);
}

// Only report references already visible in the returned blocks. A pasted
// handle never confers access to the original upload or its metadata.
export function attachments(blocks: any[]) {
  const files: { file_id: string; block_id: string; name?: string }[] = [];
  function visit(items: any[]) {
    for (const block of items) {
      const add = (file_id: unknown, name: string | null) => {
        if (typeof file_id === "string" && handle.test(file_id))
          files.push({ file_id, block_id: block.id, ...(name && { name }) });
      };
      if (block.props?.url) add(block.props.url, originalFilename(String(block.props.name ?? "")));
      if (Array.isArray(block.content)) for (const item of block.content) {
        if (item.type === "link" && Array.isArray(item.content))
          add(item.href, linkFilename(item.content.map((t: any) => t.text ?? "").join("")));
      }
      if (block.children?.length) visit(block.children);
    }
  }
  visit(blocks);
  return files;
}

// Seal the grant so file links reveal neither the workspace nor the issuing
// token's hash. A server restart invalidates outstanding links.
const key = randomBytes(32);
export const DOWNLOAD_TTL_SECONDS = 300;
const audience = "literacy-download";

export async function downloadLink(kind: "pat" | "oauth", hash: string, workspace: string, name: string, ref?: { page: string; block: string }) {
  const url = new URL(`${PUBLIC_URL}/api/agent/downloads/${encodeURIComponent(name)}`);
  if (url.protocol !== "https:" && !isLoopback(url.hostname)) throw new AgentError(403, "File downloads require HTTPS.");
  const ticket = await new EncryptJWT({ kind, hash, workspace, name, ref })
    .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
    .setAudience(audience).setExpirationTime(`${DOWNLOAD_TTL_SECONDS}s`).encrypt(key);
  url.searchParams.set("ticket", ticket);
  return { download_url: url.href, expires_in: DOWNLOAD_TTL_SECONDS };
}

export async function downloadGrant(name: string, ticket: unknown) {
  if (typeof ticket !== "string" || ticket.length > 1024 || !handle.test("/uploads/" + name)) return;
  try {
    const { payload } = await jwtDecrypt(ticket, key, {
      audience, requiredClaims: ["exp"], keyManagementAlgorithms: ["dir"], contentEncryptionAlgorithms: ["A256GCM"],
    });
    const { kind, hash, workspace } = payload;
    if (payload.name === name && (kind === "pat" || kind === "oauth") && typeof hash === "string" && typeof workspace === "string")
      return { kind, hash, workspace, ...(payload.ref ? { ref: payload.ref as { page: string; block: string } } : {}) } as const;
  } catch {
    // Malformed, expired and modified links all look like missing files.
  }
}
