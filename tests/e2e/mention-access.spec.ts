// A page mention names the mentioned page only to people who can open it: search (snippets and
// matches), version history previews and Markdown (agents, export) never show the title of a
// page the reader cannot see.
import type { Page } from "@playwright/test";
import { test, expect, signIn, apiPage, pageErrors } from "./fixtures";

let n = 0;
const tag = () => `${Date.now().toString(36).slice(-5)}${(n++).toString(36)}`;

type Hit = { id: string; snippet: string };

test("titles of mentioned pages show only to people who can open them", async ({ browser }) => {
  const t = tag();
  const owner = await signIn(browser, `Ada ${t}`);
  const reader = await signIn(browser, `Cal ${t}`);

  // The owner's private page, mentioned (in text and in a table) on a workspace page both can edit.
  const secret = await apiPage(owner, { title: `Secret ${t}`, isPrivate: true });
  const shared = await apiPage(owner, { title: `Roadmap ${t}` });
  const mention = { type: "pageMention", props: { pageId: secret.id } };
  const ins = await owner.request.post(`/api/agent/pages/${shared.id}/blocks`, {
    data: {
      blocks: [
        { type: "paragraph", content: [`Budget word${t} see `, mention, " for details"] },
        { type: "table", content: { type: "tableContent", rows: [{ cells: [["Owner"], [mention]] }] } },
      ],
    },
  });
  expect(ins.ok(), await ins.text()).toBeTruthy();
  expect([403, 404]).toContain((await reader.request.get(`/api/pages/${secret.id}`)).status());

  const search = async (who: Page, q: string) => {
    const r = await who.request.get(`/api/search?q=${encodeURIComponent(q)}`);
    expect(r.ok()).toBeTruthy();
    return (await r.json()) as Hit[];
  };
  // Search: the snippet of the shared page does not name the secret page, and the shared page
  // cannot be found by the secret page's title either (the index never holds other pages' titles).
  const hits = await search(reader, `word${t}`);
  expect(hits.map((h) => h.id)).toEqual([shared.id]);
  expect(hits[0].snippet).toContain(`word${t}`);
  expect(hits[0].snippet).not.toContain("Secret");
  expect(await search(reader, `Secret ${t}`)).toEqual([]);
  expect((await search(owner, `Secret ${t}`)).map((h) => h.id)).toEqual([secret.id]);

  // Version history: the agent's write saved a version; its preview follows the reader's access.
  const preview = async (who: Page) => {
    const r = await who.request.get(`/api/pages/${shared.id}/history`);
    expect(r.ok(), await r.text()).toBeTruthy();
    return ((await r.json()) as { preview: string }[]).map((v) => v.preview).join("\n");
  };
  await expect.poll(() => preview(owner), { timeout: 10_000 }).toContain(`see Secret ${t} for details`);
  const seen = await preview(reader);
  expect(seen).toContain("see Deleted page for details");
  expect(seen).not.toContain("Secret");

  // Markdown for agents and the Markdown export: the link stays, the title only for the owner,
  // also where the mention sits in a table cell.
  const markdown = async (who: Page) => {
    const r = await who.request.get(`/api/agent/pages/${shared.id}?format=markdown`);
    expect(r.ok(), await r.text()).toBeTruthy();
    const agent = ((await r.json()) as { markdown: string }).markdown;
    const file = await who.request.get(`/api/pages/${shared.id}/markdown`);
    expect(file.ok()).toBeTruthy();
    return { agent, file: await file.text() };
  };
  const mine = await markdown(owner);
  const theirs = await markdown(reader);
  for (const md of [mine.agent, mine.file]) expect(md.split(`Secret ${t}`).length - 1).toBe(2);
  for (const md of [theirs.agent, theirs.file]) {
    expect(md).not.toContain("Secret");
    expect(md.split("Deleted page").length - 1).toBe(2);
    expect(md).toContain(`/p/${secret.id}`);
  }

  for (const p of [owner, reader]) expect(pageErrors(p), "browser errors").toEqual([]);
  for (const p of [owner, reader]) await p.context().close();
});
