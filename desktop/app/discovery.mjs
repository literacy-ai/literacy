import { isLoopback } from "./policy.mjs";

const address = "localhost:18370";

export function desktopSignInError(origin, { oidc, desktopSignIn, autoLogin = false, devLogin, demo }) {
  if (oidc) {
    if (desktopSignIn === true && !autoLogin && !devLogin && !demo && typeof oidc.label === "string") return null;
    return `Use Literacy in your browser to sign in with ${oidc.label || "your identity provider"}.`;
  }
  if (autoLogin === true && isLoopback(origin) && !devLogin && !demo) return null;
  if (autoLogin === false && (devLogin === true) !== (demo === true)) return null;
  return "Check your Literacy server address.";
}

// Any local app can use this port. Only suggest a matching Literacy
// configuration, and leave connecting to the user.
export async function discoverLocalServer(request = fetch) {
  try {
    const response = await request(`http://${address}/auth/config`, {
      redirect: "error", credentials: "omit", signal: AbortSignal.timeout(1200),
    });
    if (!response.ok || !/^application\/json(?:;|$)/i.test(response.headers.get("content-type"))) {
      await response.body?.cancel();
      return null;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > 4096) return null;
      chunks.push(chunk);
    }
    const config = JSON.parse(Buffer.concat(chunks).toString());
    const { devLogin, demo } = config;
    if (typeof devLogin !== "boolean" || typeof demo !== "boolean") return null;
    if (!desktopSignInError(`http://${address}`, config)) return address;
  } catch {
    // No server, a timeout or an unrelated response all leave manual entry available.
  }
  return null;
}
