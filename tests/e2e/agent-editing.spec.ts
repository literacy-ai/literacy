// What an agent's edits must not cost people: their comments, their words, and the links they wrote.
import type { Page } from "@playwright/test";
import { apiPage, editor, expect, test, uniq } from "./fixtures";

const api = async (page: Page, method: string, path: string, data?: unknown) => {
  const r = await page.request.fetch(`/api/${path}`, { method, data });
  expect(r.ok(), `${method} ${path}: ${await r.text()}`).toBeTruthy();
  return r.json();
};
const read = (page: Page, id: string) => api(page, "GET", `agent/pages/${id}/content?format=both`);
const history = async (page: Page, id: string) => (await api(page, "GET", `pages/${id}/history`)) as { id: string; preview: string; author: string | null }[];
/** Text each comment is attached to, in the order they were written. */
const anchors = async (page: Page, id: string) =>
  ((await api(page, "GET", `agent/pages/${id}/comments`)).threads as { anchor: { blockId: string; text: string } | null }[]).map((t) => t.anchor?.text ?? null);

async function note(page: Page, markdown: string) {
  const { id } = await apiPage(page, { title: uniq("Agent editing") });
  await api(page, "PUT", `agent/pages/${id}/content`, { markdown });
  return { id, blocks: (await read(page, id)).blocks as any[] };
}
const comment = (page: Page, id: string, blockId: string, quote?: string) => api(page, "POST", `agent/pages/${id}/comments`, { text: "Note", blockId, quote });
const update = (page: Page, id: string, blockId: string, data: unknown) => api(page, "PATCH", `agent/pages/${id}/blocks/${blockId}`, data);

test("a comment stays on its words when an agent rewrites the block around them", async ({ user: page }) => {
  const { id, blocks: [first, second, third, table] } = await note(page,
    "The beta ships in March, says the beta team.\n\nשלחנו את הגרסה today to everyone.\n\nAll of this line.\n\n| Role | Defense |\n|---|---|\n| Mage | Barrier |");
  await api(page, "POST", `agent/pages/${id}/comments`, { text: "1", blockId: first.id, quote: "beta" });
  await comment(page, id, second.id, "את הגרסה");
  await comment(page, id, third.id);
  await comment(page, id, table.id, "Barrier");
  expect(await anchors(page, id)).toEqual(["beta", "את הגרסה", "All of this line.", "Barrier"]);

  // Same word twice, and once inside a longer word: the closest whole word keeps the comment.
  await update(page, id, first.id, { markdown: "Alphabeta. The **beta** ships in April, says the beta team." });
  await update(page, id, second.id, { markdown: "אתמול שלחנו את הגרסה to everyone." });
  // A comment on a whole block follows the block.
  await update(page, id, third.id, { type: "heading", props: { level: 2 }, content: "Something else" });
  await update(page, id, table.id, { content: { type: "tableContent", rows: [{ cells: ["Role", "Range", "Defense"] }, { cells: ["Mage", "Far", "Barrier"] }] } });
  expect(await anchors(page, id)).toEqual(["beta", "את הגרסה", "Something else", "Barrier"]);
  await page.goto(`/p/${id}`);
  await editor(page);
  const marks = page.locator(".bn-thread-mark");
  await expect(marks).toHaveText(["beta", "את הגרסה", "Something else", "Barrier"]);
  // On the bold word, not on "Alphabeta" or the last one.
  await expect(page.locator("strong").filter({ has: page.locator(".bn-thread-mark") }).or(page.locator(".bn-thread-mark").filter({ has: page.locator("strong") })).first()).toHaveText("beta");

  // The words are gone: so is the place, but not the comment.
  await update(page, id, first.id, { markdown: "Nothing left of it." });
  expect(await anchors(page, id)).toEqual([null, "את הגרסה", "Something else", "Barrier"]);
});

test("comments survive a whole page rewrite only where the words are unmistakable", async ({ user: page }) => {
  const { id, blocks } = await note(page, "Launch is on Friday morning.\n\nAsk the team.\n\nThe end.\n\nTell the press.");
  await comment(page, id, blocks[0].id, "Friday morning");
  await comment(page, id, blocks[1].id, "the");
  await comment(page, id, blocks[2].id, "end");
  await api(page, "PUT", `agent/pages/${id}/content`, { markdown: "# Plan\n\nWe launch Friday morning.\n\nAsk the team.\n\nTell the press.\n\nWeekend plans." });
  // "the" is on the page twice, and "end" is only part of a word now.
  expect(await anchors(page, id)).toEqual(["Friday morning", null, null]);

  // Sending blocks back with their ids keeps every comment in place.
  const next = (await read(page, id)).blocks as any[];
  const ask = next.find((b) => b.content === "Ask the team.");
  await comment(page, id, ask.id, "the");
  await api(page, "PUT", `agent/pages/${id}/content`, { blocks: next.map((b) => (b.id === ask.id ? { ...b, content: "Ask the whole team." } : b)) });
  expect(await anchors(page, id)).toEqual(["Friday morning", null, null, "the"]);

  // Deleting commented text must not move the comment to the same words elsewhere.
  const now = (await read(page, id)).blocks as any[];
  await api(page, "POST", `agent/pages/${id}/edit`, { operations: [{ action: "delete", ids: [ask.id] }, { action: "update", id: now[0].id, markdown: "# New plan" }] });
  expect(await anchors(page, id)).toEqual(["Friday morning", null, null, null]);

  // Restoring an earlier version keeps them too.
  const version = (await history(page, id)).find((v) => v.preview.includes("Friday morning"))!;
  await api(page, "POST", `pages/${id}/history/${version.id}/restore`);
  expect((await read(page, id)).markdown).toContain("Friday morning");
  expect(await anchors(page, id)).toContain("Friday morning");
});

test("history keeps what a person wrote before an agent replaces it, and every agent edit", async ({ user: page }) => {
  const { id } = await apiPage(page, { title: uniq("History") });
  await page.goto(`/p/${id}`);
  const ed = await editor(page);
  await ed.click();
  await page.keyboard.type("First words.");
  // The page's first regular version, which would otherwise be the last one for ten minutes.
  await expect.poll(async () => (await history(page, id)).length, { timeout: 15_000 }).toBe(1);
  await page.keyboard.press("Enter");
  await page.keyboard.type("Written a minute later.");
  await expect.poll(async () => (await read(page, id)).markdown).toContain("Written a minute later.");
  let { revision } = await api(page, "PUT", `agent/pages/${id}/content`, { markdown: "Agent draft." });
  await expect(ed).toHaveText("Agent draft.");
  // The person's text before the agent replaced it, then the page as the agent left it, by the
  // person the agent acts for.
  let versions = await history(page, id);
  expect(versions.map((v) => v.preview)).toEqual(["Agent draft.", "First words.\nWritten a minute later.", "First words."]);
  expect(versions[0].author).toBeTruthy();

  // The agent revising its own draft right away updates its version, so a burst of small edits
  // can't push older versions out.
  for (let i = 0; i < 5; i++) {
    const { blocks } = await read(page, id);
    ({ revision } = await update(page, id, blocks[0].id, { markdown: `Agent draft ${i}.`, ifRevision: revision }));
  }
  versions = await history(page, id);
  expect(versions.map((v) => v.preview)).toEqual(["Agent draft 4.", "First words.\nWritten a minute later.", "First words."]);

  // After someone else writes, the agent's next edit is a version of its own.
  await ed.getByText("Agent draft 4.").click();
  await page.keyboard.press("End");
  await page.keyboard.type(" And mine.");
  await expect.poll(async () => (await read(page, id)).markdown).toContain("And mine.");
  // The revision from the agent's last edit is stale now, so it can't overwrite this.
  const stale = await page.request.put(`/api/agent/pages/${id}/content`, { data: { markdown: "Overwrite", ifRevision: revision } });
  expect(stale.status()).toBe(409);
  await api(page, "POST", `agent/pages/${id}/blocks`, { markdown: "More from the agent." });
  versions = await history(page, id);
  expect(versions).toHaveLength(4);
  expect(versions[0].preview).toBe("Agent draft 4. And mine.\nMore from the agent.");
  // Deleting what the person typed is a new version, so the version holding their words stays.
  const { blocks } = await read(page, id);
  await api(page, "POST", `agent/pages/${id}/blocks/delete`, { ids: [blocks[0].id] });
  versions = await history(page, id);
  expect(versions.map((v) => v.preview)).toEqual([
    "More from the agent.",
    "Agent draft 4. And mine.\nMore from the agent.",
    "Agent draft 4.",
    "First words.\nWritten a minute later.",
    "First words.",
  ]);
});

test("a page an agent creates with content starts with that version", async ({ user: page }) => {
  const r = await page.request.post("/api/agent/pages", { data: { title: uniq("Agent page"), markdown: "Written by an agent." } });
  expect(r.ok(), await r.text()).toBeTruthy();
  const { id } = await r.json();
  const versions = await history(page, id);
  expect(versions.map((v) => v.preview)).toEqual(["Written by an agent."]);
});

test("links keep the text people chose, and page titles stay live", async ({ user: page }) => {
  const title = uniq("Should parties [choose] a *difficulty* level?");
  const target = await apiPage(page, { title });
  const url = new URL(`/p/${target.id}`, page.url()).href;
  const { id } = await note(page, `Try the [difficulty selector](/p/${target.id}) or the [**bold** one](/p/${target.id}).`);
  await api(page, "POST", `agent/pages/${id}/blocks`, { blocks: [{ type: "paragraph", content: ["See ", { type: "pageMention", props: { pageId: target.id } }] }] });
  const kinds = async () => (await read(page, id)).blocks.map((b: any) => b.content.filter((c: any) => c.type !== "text").map((c: any) => c.type));
  expect(await kinds()).toEqual([["link", "link"], ["pageMention"]]);

  // Writing the page back from its own Markdown changes neither.
  const { markdown } = await read(page, id);
  expect(markdown).toContain("[difficulty selector]");
  await api(page, "PUT", `agent/pages/${id}/content`, { markdown });
  expect(await kinds()).toEqual([["link", "link"], ["pageMention"]]);
  expect((await read(page, id)).markdown).toBe(markdown);
  // Both kinds count as links to the page, and open it in the app.
  expect((await api(page, "GET", `agent/pages/${target.id}`)).backlinks.map((b: any) => b.id)).toEqual([id]);
  await page.goto(`/p/${id}`);
  await editor(page);
  await page.getByRole("link", { name: "difficulty selector" }).click();
  await expect(page.locator(".lit-title")).toHaveValue(title);

  // A bare address and a link to a sub-page by its title still turn into page links.
  const child = await apiPage(page, { title: uniq("Child"), parentId: id });
  await api(page, "PUT", `agent/pages/${id}/content`, { markdown: `<${url}>\n\n[${child.title}](/p/${child.id})\n\n[my notes](/p/${child.id})` });
  const blocks = (await read(page, id)).blocks as any[];
  expect(blocks.map((b) => b.type)).toEqual(["paragraph", "page", "paragraph"]);
  expect([blocks[0], blocks[2]].map((b) => b.content.find((c: any) => c.type !== "text").type)).toEqual(["pageMention", "link"]);
});

test("an agent resizes an image while it is open in the editor", async ({ user: page }) => {
  const { id } = await apiPage(page, { title: uniq("Resize") });
  // A 40×20 PNG, wider than tall, so the width alone decides its size.
  const png = Buffer.from(await page.evaluate(() => {
    const c = document.createElement("canvas");
    c.width = 40; c.height = 20;
    c.getContext("2d")!.fillRect(0, 0, 40, 20);
    return c.toDataURL("image/png").split(",")[1];
  }), "base64").toString("base64");
  const { blockId } = await api(page, "POST", "agent/uploads", { base64: png, filename: "box.png", pageId: id });
  await page.goto(`/p/${id}`);
  const ed = await editor(page);
  const media = ed.locator('[data-content-type="image"] .bn-visual-media-wrapper');
  await expect(media).toBeVisible();
  const width = () => media.evaluate((e) => Math.round(e.getBoundingClientRect().width));

  await update(page, id, blockId, { props: { previewWidth: 200 } });
  await expect.poll(width).toBe(200);
  // Wider than the page: shown at the page's width, as with the resize handles.
  await update(page, id, blockId, { props: { previewWidth: 4000 } });
  const column = await ed.evaluate((e) => e.firstElementChild!.clientWidth);
  await expect.poll(width).toBeLessThanOrEqual(column);
  // Back to its natural size.
  await update(page, id, blockId, { props: { previewWidth: null } });
  await expect.poll(width).toBe(40);
});
