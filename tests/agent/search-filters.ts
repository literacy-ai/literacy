import assert from "node:assert/strict";
import type { toolCaller } from "./mcp-tools.ts";

type Caller = ReturnType<typeof toolCaller>;

export async function checkSearchFilters(
  alice: Caller, bob: Caller, parent: string, child: string, secret: string, author: string, tag: string,
) {
  const ids = async (args: Record<string, unknown>) =>
    (await alice.call("search", args)).results.map((r: { id: string }) => r.id);
  const within = { parent_ids: [`https://example.test/p/${parent}/plan`] };
  assert.deepEqual(await ids({ ...within, created_by: [author], sort: "created_asc" }), [parent, child]);
  assert.deepEqual(await ids({ ...within, sort: "created_desc", limit: 1 }), [child]);
  assert.deepEqual(await ids({ ...within, created_by: [(await bob.call("whoami")).user.id] }), []);
  assert.deepEqual(await ids({ ...within, query: `frobnicate${tag}`, title_only: true }), []);
  assert.deepEqual(await ids({ ...within, query: `Child ${tag}`, title_only: true }), [child]);
  assert.deepEqual(await ids({ ...within, from: "2100-01-01" }), []);
  assert.deepEqual(await ids({ ...within, to: "2000-01-01T01:00:00+01:00" }), []);
  assert.deepEqual((await bob.call("search", { parent_ids: [secret] })).results, []);
  await alice.fail("search", { from: "2025-02-30" });
  await alice.fail("search", { from: "2025-01-02", to: "2025-01-01" });
  await alice.fail("search", { parent_ids: [`${parent},${child}`] });
}
