// Web Push: send one encrypted message to a browser's push service (no third-party library).
//
// - The message is encrypted for that browser only (RFC 8291, "aes128gcm"): the push service
//   (Google, Mozilla, Apple, Microsoft) carries it but cannot read it.
// - The request is signed with the server's key pair (VAPID, RFC 8292), so the push service
//   knows it comes from the server the browser subscribed to.
import crypto from "node:crypto";

export type PushKeys = { publicKey: string; privateKey: string };
export type PushTarget = { endpoint: string; p256dh: string; auth: string };

const b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url");
const fromB64u = (s: string) => Buffer.from(s, "base64url");

/** A new P-256 key pair: the public key as the raw point browsers expect (base64url), the private key as PEM. */
export function newPushKeys(): PushKeys {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const raw = Buffer.concat([Buffer.from([4]), fromB64u(jwk.x!), fromB64u(jwk.y!)]);
  return { publicKey: b64u(raw), privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
}

/** The browser's keys are well formed: a 65-byte P-256 point and a 16-byte secret. */
export function validKeys(p256dh: unknown, auth: unknown): boolean {
  if (typeof p256dh !== "string" || typeof auth !== "string" || p256dh.length > 200 || auth.length > 100) return false;
  const point = fromB64u(p256dh);
  return point.length === 65 && point[0] === 4 && fromB64u(auth).length === 16;
}

/** RFC 8291: the message encrypted for one browser, as the request body. */
export function encryptPayload(target: Pick<PushTarget, "p256dh" | "auth">, plaintext: Uint8Array, salt = crypto.randomBytes(16)): Buffer {
  const uaPublic = fromB64u(target.p256dh);
  const authSecret = fromB64u(target.auth);
  const ecdh = crypto.createECDH("prime256v1");
  const asPublic = ecdh.generateKeys();
  const shared = ecdh.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync("sha256", shared, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  // One record: the text, then 0x02 (last record).
  const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, body]);
}

/** RFC 8292: the Authorization header for one push service, valid for 12 hours. */
export function vapidAuthorization(endpoint: string, keys: PushKeys, subject: string, now = Date.now()): string {
  const enc = (o: object) => b64u(Buffer.from(JSON.stringify(o)));
  const unsigned = `${enc({ typ: "JWT", alg: "ES256" })}.${enc({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })}`;
  const signature = crypto.sign("sha256", Buffer.from(unsigned), { key: keys.privateKey, dsaEncoding: "ieee-p1363" });
  return `vapid t=${unsigned}.${b64u(signature)}, k=${keys.publicKey}`;
}

/**
 * The push services browsers use. Only these receive requests: a subscription is sent by the
 * browser, so without this list anyone could make the server call any address.
 */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^([a-z0-9-]+\.)*push\.services\.mozilla\.com$/, /^([a-z0-9-]+\.)*notify\.windows\.com$/, /^([a-z0-9-]+\.)*push\.apple\.com$/];
/** Tests only: a local receiver on 127.0.0.1. */
const loopbackForTests = process.env.LITERACY_PUSH_TEST_LOOPBACK === "1" && process.env.NODE_ENV !== "production";

export function allowedEndpoint(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== "string" || endpoint.length > 2048) return false;
  const url = URL.parse(endpoint);
  if (!url || url.username || url.password) return false;
  if (loopbackForTests && url.protocol === "http:" && url.hostname === "127.0.0.1") return true;
  return url.protocol === "https:" && !url.port && PUSH_HOSTS.some((h) => h.test(url.hostname));
}

export type SendResult = "sent" | "gone" | "failed";

/** Send one message. "gone": the browser unsubscribed, or the subscription expired (forget it). */
export async function sendPush(target: PushTarget, payload: object, keys: PushKeys, subject: string): Promise<SendResult> {
  if (!allowedEndpoint(target.endpoint)) return "gone";
  const body = encryptPayload(target, Buffer.from(JSON.stringify(payload)));
  try {
    const res = await fetch(target.endpoint, {
      method: "POST",
      headers: {
        Authorization: vapidAuthorization(target.endpoint, keys, subject),
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        // Kept by the push service up to a day while the device is offline.
        TTL: "86400",
        Urgency: "normal",
      },
      body: new Uint8Array(body),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    await res.body?.cancel().catch(() => {});
    if (res.status === 404 || res.status === 410) return "gone";
    if (!res.ok) {
      console.error(`[push] ${new URL(target.endpoint).host} answered ${res.status}`);
      return "failed";
    }
    return "sent";
  } catch (e) {
    console.error(`[push] sending failed: ${(e as Error).message}`);
    return "failed";
  }
}
