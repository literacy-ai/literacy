import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { allowedEndpoint, encryptPayload, newPushKeys, vapidAuthorization, validKeys } from "../server/webPush.ts";

/** A browser's side of a subscription: its key pair and auth secret. */
function browser() {
  const ecdh = crypto.createECDH("prime256v1");
  const pub = ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return { ecdh, p256dh: pub.toString("base64url"), auth: auth.toString("base64url"), authRaw: auth, pub };
}

/** What the browser does with the body (RFC 8291, receiving side). */
function decrypt(b: ReturnType<typeof browser>, body: Buffer): string {
  const salt = body.subarray(0, 16);
  assert.equal(body.readUInt32BE(16), 4096);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const shared = b.ecdh.computeSecret(asPublic);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), b.pub, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync("sha256", shared, b.authRaw, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const data = body.subarray(21 + idlen);
  const decipher = crypto.createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(data.subarray(data.length - 16));
  const plain = Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]);
  assert.equal(plain[plain.length - 1], 2, "last-record delimiter");
  return plain.subarray(0, -1).toString();
}

test("a message is encrypted so only the subscribed browser can read it", () => {
  const b = browser();
  const text = JSON.stringify({ title: "Maya Chen mentioned you in Launch plan", body: "שלום, can you check this?" });
  assert.equal(decrypt(b, encryptPayload(b, Buffer.from(text))), text);
  // Another browser cannot.
  assert.throws(() => decrypt(browser(), encryptPayload(b, Buffer.from(text))));
});

test("the request is signed with the server's key for the push service's origin", () => {
  const keys = newPushKeys();
  const header = vapidAuthorization("https://fcm.googleapis.com/fcm/send/abc", keys, "https://app.example.org", 1_700_000_000_000);
  const [, jwt, k] = /^vapid t=([^,]+), k=(.+)$/.exec(header)!;
  assert.equal(k, keys.publicKey);
  const [h, p, sig] = jwt.split(".");
  const payload = JSON.parse(Buffer.from(p, "base64url").toString());
  assert.deepEqual(payload, { aud: "https://fcm.googleapis.com", exp: 1_700_000_000 + 12 * 3600, sub: "https://app.example.org" });
  const raw = Buffer.from(keys.publicKey, "base64url");
  const key = crypto.createPublicKey({ key: { kty: "EC", crv: "P-256", x: raw.subarray(1, 33).toString("base64url"), y: raw.subarray(33).toString("base64url") }, format: "jwk" });
  assert.ok(crypto.verify("sha256", Buffer.from(`${h}.${p}`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url")));
});

test("only browsers' push services receive requests", () => {
  for (const ok of [
    "https://fcm.googleapis.com/fcm/send/x",
    "https://updates.push.services.mozilla.com/wpush/v2/x",
    "https://web.push.apple.com/QW",
    "https://wns2-par02p.notify.windows.com/w/?token=x",
  ]) assert.ok(allowedEndpoint(ok), ok);
  for (const bad of [
    "http://fcm.googleapis.com/x",
    "https://fcm.googleapis.com:8443/x",
    "https://evil.example/fcm.googleapis.com",
    "https://fcm.googleapis.com.evil.example/x",
    "https://user:pw@fcm.googleapis.com/x",
    "http://127.0.0.1:9/x",
    "https://169.254.169.254/latest",
    42,
  ]) assert.ok(!allowedEndpoint(bad), String(bad));
});

test("browser keys must be a P-256 point and a 16-byte secret", () => {
  const b = browser();
  assert.ok(validKeys(b.p256dh, b.auth));
  assert.ok(!validKeys(b.p256dh.slice(4), b.auth));
  assert.ok(!validKeys(b.p256dh, crypto.randomBytes(8).toString("base64url")));
  assert.ok(!validKeys(undefined, b.auth));
});
