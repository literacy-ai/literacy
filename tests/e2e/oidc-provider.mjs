// Test-only OIDC provider in a throwaway child process. No outbound fetches.
import { createHash } from "node:crypto";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

const { OIDC_ISSUER: issuer, OIDC_CLIENT_ID: clientId, OIDC_CLIENT_SECRET: secret } = process.env;
const google = issuer === "https://accounts.google.com";
if (clientId !== "fixture-client" || secret !== "unused" ||
    (!google && !/^https:\/\/id\.example\.test\/realms\/[a-z-]+$/.test(issuer)) ||
    !/^\/literacy_e2e_\d+$/.test(new URL(process.env.DATABASE_URL).pathname)) {
  throw new Error("This sign-in fixture requires synthetic credentials and a disposable database.");
}
const discovery = {
  issuer,
  authorization_endpoint: issuer + (google ? "/o/oauth2/v2/auth" : "/authorize"),
  token_endpoint: google ? "https://oauth2.googleapis.com/token" : issuer + "/token",
  jwks_uri: google ? "https://www.googleapis.com/oauth2/v3/certs" : issuer + "/keys",
  response_types_supported: ["code"],
  subject_types_supported: ["public"],
  id_token_signing_alg_values_supported: ["RS256"],
  token_endpoint_auth_methods_supported: google ? ["client_secret_post"] : ["client_secret_basic"],
  code_challenge_methods_supported: ["S256"],
};
const { privateKey, publicKey } = await generateKeyPair("RS256");
const jwk = await exportJWK(publicKey);
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  if (request.method === "GET" && request.url === issuer + "/.well-known/openid-configuration") {
    return Response.json(discovery);
  }
  if (request.method === "GET" && request.url === discovery.jwks_uri) {
    return Response.json({ keys: [{ ...jwk, kid: "fixture", alg: "RS256" }] });
  }
  if (request.method !== "POST" || request.url !== discovery.token_endpoint) throw new Error("Unexpected request in sign-in test");
  const body = new URLSearchParams(await request.text());
  const header = request.headers.get("authorization");
  const basic = header?.startsWith("Basic ") && decodeURIComponent(Buffer.from(header.slice(6), "base64").toString()) === clientId + ":" + secret;
  const post = body.get("client_id") === clientId && body.get("client_secret") === secret;
  if (google ? !post : !basic) {
    return Response.json({ error: "invalid_client" }, { status: 401 });
  }
  // The test authorization code carries the challenge originally sent to the provider.
  const { challenge, badSignature, ...claims } = JSON.parse(body.get("code"));
  const verifier = body.get("code_verifier");
  const callback = process.env.PUBLIC_URL + "/auth/oidc/callback";
  if (body.get("grant_type") !== "authorization_code" || body.get("redirect_uri") !== callback ||
      !verifier || createHash("sha256").update(verifier).digest("base64url") !== challenge) {
    return Response.json({ error: "invalid_grant" }, { status: 400 });
  }
  const now = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({
    iss: issuer, aud: clientId, email_verified: true,
    iat: now, exp: now + 120, ...claims,
  }).setProtectedHeader({ alg: "RS256", kid: "fixture" }).sign(privateKey);
  // Keep the token syntactically valid while invalidating only its signature.
  const signature = token.lastIndexOf(".") + 1;
  const invalid = token.slice(0, signature) + (token[signature] === "A" ? "B" : "A") + token.slice(signature + 1);
  return Response.json({ access_token: "unused", id_token: badSignature ? invalid : token, token_type: "Bearer" },
    { headers: { "cache-control": "no-store", pragma: "no-cache" } });
};
