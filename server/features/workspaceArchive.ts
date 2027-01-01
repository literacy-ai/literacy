// The archive describes a point-in-time copy. No SQL, collaborative updates,
// account credentials or source storage keys are accepted from a file.
import { checkCommentBody } from "../../shared/commentBody.ts";
import * as Y from "yjs";
import { prosemirrorToYDoc, yDocToProsemirrorJSON } from "y-prosemirror";
import { z } from "zod";
import { currentPageId } from "../../shared/pageUrl.ts";
import { linkedPageKey, UNAVAILABLE_RELATION } from "../../shared/dbModel.ts";
import { DOC_FRAGMENT, THREADS_MAP } from "../../shared/schema.ts";
import type { DatabaseSchema, FilterGroup, LinkedRules, Page, ViewFilter } from "../../shared/types.ts";
import { editor } from "../content.ts";
import { cleanText } from "../pg.ts";
import { newId } from "../db.ts";
import { cleanProperties, cleanViews } from "./databases.ts";
import { cleanRepeat, cleanTaskSettings, fitTaskSettings, isCompleteSetting } from "../../shared/tasks.ts";

export const limits = {
  pages: 20_000, files: 20_000, entries: 60_000,
  manifest: 16 << 20, document: 8 << 20, json: 256 << 20, uploads: 512 << 20,
};

export class ArchiveError extends Error {}
export function check(ok: unknown, message = "Invalid or incomplete Literacy workspace."): asserts ok {
  if (!ok) throw new ArchiveError(message);
}

const id = z.string().regex(/^[a-z0-9]{16}$/);
const actor = z.string().min(1).max(128);
const time = z.number().int().nonnegative().max(8_640_000_000_000_000);
const asset = z.string().max(8192).nullable();
const data = z.record(z.string(), z.unknown());
const page = z.strictObject({
  id, parentId: id.nullable(), databaseId: id.nullable(), kind: z.enum(["page", "database"]),
  title: z.string(), icon: asset, cover: asset, position: z.number(),
  isPrivate: z.boolean(), isTemplate: z.boolean(), locked: z.boolean(), fullWidth: z.boolean(),
  smallText: z.boolean(), font: z.enum(["default", "serif", "mono"]),
  createdBy: actor.nullable(), updatedBy: actor.nullable(), createdAt: time, updatedAt: time, deletedAt: time.nullable(),
  // searchHidden is part of format version 1. It is always exported as false and ignored on import.
  props: data, searchHidden: z.boolean(), favorite: z.number().nullable(),
  restricted: z.boolean(), document: z.boolean(),
  // The page's own workspace (general access) row, if any.
  general: z.enum(["full", "edit", "comment", "view", "none"]).nullable().optional(),
  database: z.strictObject({ properties: z.array(data), views: z.array(data), tasks: data.optional() }).nullable(),
  history: z.array(z.strictObject({ id, createdAt: time, createdBy: actor.nullable() })).max(100),
});

export const fileName = /^[a-z0-9]{16}(\.[a-z0-9_-]{1,32})?$/;
export const manifest = z.strictObject({
  format: z.literal("literacy"), version: z.literal(1),
  name: z.string().min(1).max(100), icon: z.string().max(128).nullable(),
  exportedBy: actor, origin: z.string().max(2048),
  pages: z.array(page).max(limits.pages),
  attachments: z.array(z.strictObject({
    name: z.string().regex(fileName), originalName: z.string().max(512).optional(), contentType: z.string().max(255).optional(),
    pages: z.array(id), size: z.number().int().nonnegative(),
    createdAt: time, createdBy: actor.nullable(),
  })).max(limits.files),
});
export type Manifest = z.infer<typeof manifest>;
export type ArchivedPage = Manifest["pages"][number];

// Bound nested structures before walking rich text, filters or the page tree.
// Reject dangerous object keys even in maps that the editor will copy later.
export function parseJSON(bytes: Buffer) {
  const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  let count = 0;
  function visit(v: unknown, depth: number) {
    check(depth < 160 && ++count < 2_000_000);
    if (typeof v === "string") check(cleanText(v) === v);
    if (!v || typeof v !== "object") return;
    for (const [k, child] of Object.entries(v)) {
      check(!["__proto__", "prototype", "constructor"].includes(k) && cleanText(k) === k);
      visit(child, depth + 1);
    }
  }
  visit(value, 0);
  return value;
}

// ProseMirror JSON retains inline marks (including comment anchors), table
// structure and block IDs, without carrying the editor's deleted CRDT data.
export function documentJSON(doc: Y.Doc) {
  return {
    content: yDocToProsemirrorJSON(doc, DOC_FRAGMENT),
    threads: doc.getMap(THREADS_MAP).toJSON(),
    blockEdits: doc.getMap("blockEdits").toJSON(),
  };
}

const reaction = z.object({ userId: actor, emoji: z.string(), createdAt: time });
const comment = z.object({
  id: actor, userId: actor, createdAt: time, updatedAt: time, deletedAt: time.nullish(),
  body: z.array(data).nullish(), reactionsByUser: z.record(z.string(), reaction),
  metadata: z.unknown().optional(),
});
const thread = z.object({
  id: actor, comments: z.array(comment), createdAt: time, updatedAt: time,
  deletedAt: time.nullish(), resolved: z.boolean(), resolvedBy: actor.nullish(), resolvedUpdatedAt: time.nullish(),
  metadata: z.unknown().optional(),
});
const document = z.strictObject({
  content: data, threads: z.record(z.string(), thread),
  blockEdits: z.record(z.string(), z.object({ userId: actor, at: time })),
});

export class References {
  readonly pages = new Map<string, string>();
  private linkedPages?: Map<string, string>;
  readonly files = new Map<string, string>();
  private readonly people = new Map<string, string>();
  readonly databases = new Map<string, DatabaseSchema>();
  missing = false;

  constructor(private source: Manifest, owner: string) {
    this.people.set(source.exportedBy, owner);
    for (const p of source.pages) {
      check(!this.pages.has(p.id), "Duplicate page in workspace.");
      this.pages.set(p.id, newId());
    }
    for (const f of source.attachments) {
      check(!this.files.has(f.name));
      this.files.set(f.name, newId() + f.name.slice(16));
    }
  }

  // Never connect imported mentions, comments or people fields to another
  // account on this installation, even when an ID happens to match.
  person = (old: string): string => {
    if (!this.people.has(old)) this.people.set(old, newId());
    return this.people.get(old)!;
  };

  target = (old: string) => {
    const id = this.pages.get(old);
    if (!id && old) this.missing = true;
    return id ?? "";
  };

  url(raw: string) {
    const local = this.source.origin && raw.startsWith(this.source.origin + "/") ? raw.slice(this.source.origin.length) : raw;
    const path = local.split(/[?#]/, 1)[0];
    const pageId = currentPageId(path) ?? /^literacy:([a-z0-9]+)$/.exec(path)?.[1];
    if (pageId) {
      const dest = this.target(pageId);
      if (!dest) return "#unavailable";
      const suffix = local.slice(path.length).replace(/([?&]peek=)([a-z0-9]+)/g, (_, key, id) => key + this.target(id));
      return "/p/" + dest + suffix;
    }
    const upload = /^\/uploads\/([^?#]+)([?#].*)?$/.exec(local);
    if (upload) {
      const dest = this.files.get(upload[1]);
      if (!dest) this.missing = true;
      return dest ? "/uploads/" + dest + (upload[2] || "") : "#unavailable";
    }
    check(!/^(javascript|vbscript|file|data):/i.test(raw.replace(/[\x00-\x20]/g, "")), "Unsupported link in workspace.");
    return raw;
  }

  // Rewrite typed references only. A literal page ID, code sample or filename
  // inside a text block must survive byte for byte.
  private rewrite(value: unknown) {
    if (!value || typeof value !== "object") return;
    for (const [key, item] of Object.entries(value)) {
      if (typeof item !== "string") {
        if (["href", "url", "src", "image", "previewImage", "icon", "emoji", "pageId", "databaseId", "user", "userId"].includes(key)) check(item == null);
        this.rewrite(item);
      } else if (key === "pageId" || key === "databaseId") Object.assign(value, { [key]: this.target(item) });
      else if (key === "user" || key === "userId") Object.assign(value, { [key]: this.person(item) });
      else if (["href", "url", "src", "image", "previewImage", "icon", "emoji"].includes(key)) Object.assign(value, { [key]: this.url(item) });
    }
  }

  readDocument(raw: unknown) {
    const archived = document.parse(raw);
    this.rewrite(archived.content);
    const schema = editor.editor.pmSchema;
    check(archived.content.type === "doc");
    const node = schema.nodeFromJSON(archived.content);
    if (node.childCount) node.check();
    const doc = prosemirrorToYDoc(node, DOC_FRAGMENT);
    const threads = doc.getMap(THREADS_MAP);
    for (const [key, { comments, ...info }] of Object.entries(archived.threads)) {
      check(key === info.id);
      if (info.resolvedBy) info.resolvedBy = this.person(info.resolvedBy);
      const t = new Y.Map<unknown>(Object.entries(info));
      const list = new Y.Array<Y.Map<unknown>>();
      list.push(comments.map(({ reactionsByUser, ...item }) => {
        this.rewrite(item.body);
        // A body the comment editor can't draw would blank the page: keep the comment, not the body.
        if (item.body != null) {
          try {
            item.body = checkCommentBody(item.body);
          } catch {
            item.body = checkCommentBody([{ type: "paragraph", content: [{ type: "text", text: "This comment couldn't be imported.", styles: {} }] }]);
          }
        }
        item.userId = this.person(item.userId);
        const c = new Y.Map<unknown>(Object.entries(item));
        const reactions = new Y.Map();
        for (const r of Object.values(reactionsByUser)) {
          r.userId = this.person(r.userId);
          reactions.set(r.userId + "-" + r.emoji, new Y.Map<unknown>(Object.entries(r)));
        }
        c.set("reactionsByUser", reactions);
        return c;
      }));
      t.set("comments", list);
      threads.set(key, t);
    }
    for (const [key, edit] of Object.entries(archived.blockEdits))
      doc.getMap("blockEdits").set(key, { ...edit, userId: this.person(edit.userId) });
    return doc;
  }

  database(p: ArchivedPage) {
    check(p.database && p.database.views.length > 0);
    check([...p.database.properties, ...p.database.views].every(item =>
      typeof item.id === "string" && !!item.id && item.id.length <= 64));
    const properties = cleanProperties(p.database.properties);
    check(properties.every(p => !Object.hasOwn(Object.prototype, p.id) && p.id !== "prototype"));
    const views = cleanViews(p.database.views, properties);
    check(properties.length === p.database.properties.length && views.length === p.database.views.length);
    for (const prop of properties) {
      if (prop.relationDatabaseId) prop.relationDatabaseId = this.target(prop.relationDatabaseId);
    }
    const byId = new Map(properties.map(prop => [prop.id, prop.type]));
    const filter = (f: ViewFilter | FilterGroup) => {
      if ("items" in f) return f.items.forEach(filter);
      const kind = byId.get(f.propId);
      if (kind !== "relation" && kind !== "person" && kind !== "created_by" && kind !== "last_edited_by") return;
      const remap = (s: string) => kind === "relation" ? this.target(s) : s === "me" ? s : this.person(s);
      if (Array.isArray(f.value)) f.value = f.value.map(remap).filter(Boolean);
      else if (typeof f.value === "string") f.value = remap(f.value);
    };
    const remapRules = (view: LinkedRules) => {
      view.filters.forEach(filter);
      if (view.advanced) filter(view.advanced);
      const kind = view.groupBy ? byId.get(view.groupBy) : undefined;
      if (kind === "person" || kind === "relation") {
        const remapKeys = (keys: string[]) => keys.map(s => !s || s === UNAVAILABLE_RELATION ? s :
          kind === "person" ? this.person(s) : this.target(s) || UNAVAILABLE_RELATION);
        if (view.hiddenGroups) view.hiddenGroups = remapKeys(view.hiddenGroups);
        if (view.groupOrder) view.groupOrder = [...new Set(remapKeys(view.groupOrder))];
      }
    };
    for (const [index, view] of views.entries()) {
      check(view.type === p.database.views[index].type);
      if (view.defaultTemplate) view.defaultTemplate = this.target(view.defaultTemplate) || undefined;
      remapRules(view);
      view.colors?.forEach(rule => filter(rule.filter));
      if (view.linked) {
        this.linkedPages ??= new Map([...this.pages].map(([old, id]) => [linkedPageKey(old), linkedPageKey(id)]));
        const linked: Record<string, LinkedRules> = {};
        for (const [key, rules] of Object.entries(view.linked)) {
          const [host, block] = key.split(".");
          const target = this.linkedPages.get(host);
          if (!target) continue;
          remapRules(rules);
          linked[target + "." + block] = rules;
        }
        if (Object.keys(linked).length) view.linked = linked;
        else delete view.linked;
      }
    }
    // The task setting (shared/tasks.ts): kept when its properties came along.
    const tasks = p.database.tasks === undefined ? null : cleanTaskSettings(p.database.tasks);
    const fit = tasks && fitTaskSettings(tasks, properties);
    this.databases.set(p.id, fit && (fit.assignee || fit.done || fit.due)
      ? { pageId: this.target(p.id), properties, views, tasks: isCompleteSetting(fit) ? fit : { ...fit, enabled: false } }
      : { pageId: this.target(p.id), properties, views });
  }

  row(p: ArchivedPage): Page["props"] {
    if (!p.databaseId) return {};
    const schema = this.databases.get(p.databaseId);
    check(schema);
    const props: Page["props"] = {};
    for (const prop of schema.properties) {
      const v = p.props[prop.id];
      if (v === undefined) continue;
      if (v === null) props[prop.id] = null;
      else if (prop.type === "person" || prop.type === "relation") {
        check(Array.isArray(v) && v.every(x => typeof x === "string"));
        props[prop.id] = v.map(prop.type === "person" ? this.person : this.target).filter(Boolean);
      } else if (prop.type === "url" && typeof v === "string") props[prop.id] = this.url(v);
      else if (typeof v === "string" || typeof v === "boolean" || typeof v === "number") props[prop.id] = v;
      else if (Array.isArray(v) && v.every(x => typeof x === "string")) props[prop.id] = v;
      else {
        const date = z.object({ start: z.string(), end: z.string().optional() }).parse(v);
        // A task's repeat rule comes along (checked); reminders don't (they belong to people).
        const repeat = cleanRepeat((v as { repeat?: unknown }).repeat);
        props[prop.id] = repeat ? { ...date, repeat } : date;
      }
    }
    return props;
  }
}
