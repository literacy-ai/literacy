import { test, expect } from "@playwright/test";
import WebSocket from "ws";
import { BASE, DB, T, attachServerOutputOnFailure, call, ok, signIn, startFresh, type Srv } from "./fresh";
import { query } from "./pg";
import { ySharedSocket } from "./yclient";

let server: Srv;
attachServerOutputOnFailure();
test.beforeAll(async () => { server = await startFresh(); });
test.afterAll(async () => { await server?.stop(); });

function connect(path: string, cookie: string, origin?: string, host?: string) {
  const ws = new WebSocket(BASE.replace(/^http/, "ws") + path, {
    headers: { cookie, ...(host ? { host } : {}) },
    origin,
  });
  const opened = new Promise<number>((resolve, reject) => {
    ws.once("open", () => resolve(101));
    ws.once("unexpected-response", (_, res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
      ws.terminate();
    });
    ws.once("error", reject);
  });
  const closed = new Promise<number>((resolve) => ws.once("close", resolve));
  return { ws, opened, closed };
}

test("browser upgrades require the Literacy origin on both socket routes", async () => {
  const { cookie } = await signIn({ name: `Origin ${T}` });
  for (const path of ["/events", "/collab"]) {
    for (const origin of ["https://other.example", "null", "http://localhost:5173"]) {
      const other = connect(path, cookie, origin);
      try {
        expect(await other.opened, path + " " + origin).toBe(403);
      } finally {
        other.ws.terminate();
      }
    }
    for (const origin of [BASE, BASE.replace("localhost", "127.0.0.1"), undefined]) {
      const local = connect(path, cookie, origin);
      try {
        expect(await local.opened).toBe(101);
      } finally {
        local.ws.close();
      }
    }
    // Vite forwards the developer's localhost Host header with the upgrade.
    const vite = connect(path, cookie, "http://localhost:5173", "localhost:5173");
    try {
      expect(await vite.opened).toBe(101);
    } finally {
      vite.ws.close();
    }
  }
});

for (const reason of ["logout", "rotation", "expiry"] as const) {
  test(`${reason} closes live edits and events for that session only`, async () => {
    const name = `Session ${reason} ${T}`;
    const first = await signIn({ name });
    const other = await signIn({ name });
    const page = await ok(first, "POST", "/api/pages", { title: "Private note" });
    if (reason === "expiry") {
      await query(DB, "UPDATE sessions SET expires_at = $1 WHERE id = $2", [Date.now() + 3000, first.cookie.split("=")[1]]);
    }
    const events = connect("/events", first.cookie, BASE);
    const keep = connect("/events", other.cookie, BASE);
    const editor = ySharedSocket(BASE, first.cookie);
    const remaining = ySharedSocket(BASE, other.cookie);
    try {
      expect(await events.opened).toBe(101);
      expect(await keep.opened).toBe(101);
      const one = editor.open(page.id);
      const two = remaining.open(page.id);
      await Promise.all([one.synced, two.synced]);
      if (reason === "logout") await ok(first, "POST", "/auth/logout");
      if (reason === "rotation") await ok(first, "POST", "/auth/dev", { name });
      expect(await events.closed).toBe(4401);
      await one.closed;
      expect(await connect("/events", first.cookie, BASE).opened).toBe(401);
      expect((await call(first, "GET", "/api/bootstrap")).status).toBe(401);
      expect(keep.ws.readyState).toBe(WebSocket.OPEN);
      expect(two.provider.isSynced).toBe(true);
      expect((await call(other, "GET", "/api/bootstrap")).status).toBe(200);
    } finally {
      events.ws.close();
      keep.ws.close();
      editor.close();
      remaining.close();
    }
  });
}
