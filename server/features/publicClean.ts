// Cleaning a published page for visitors (publicApi.ts): what stays, what goes and how links,
// files and people are written. Every field is copied on purpose; anything unknown is left out.
import { createHmac, randomBytes } from "node:crypto";
import { pageHref } from "../../shared/pageUrl.ts";
import { schema as editorSchema } from "../../shared/schema.ts";
import type { PublicLinkInfo } from "../../shared/publicPage.ts";
import { TITLE_PROP_ID, type DatabaseSchema, type DatabaseView, type FilterGroup, type LinkedRules, type Page, type PropertyDef, type ViewFilter } from "../../shared/types.ts";

const PRIVATE_TYPES = new Set(["person", "created_by", "last_edited_by"]);
const COLORS = new Set(["default", "gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"]);

const STAND_IN_KEY = randomBytes(32);

/**
 * What a visitor gets for a private page's id where the app needs one (a row's database, a page's
 * parent, a relation's database): an id of the same shape that says nothing about the page. The
 * same page gets the same one until the server restarts.
 */
export function standIn(id: string) {
  return createHmac("sha256", STAND_IN_KEY).update(id).digest("hex").slice(0, 16);
}

/** The page's own id when it is public, else its stand-in. */
export const shownId = (id: string, isPublic: (id: string) => boolean) => (isPublic(id) ? id : standIn(id));

export type Ctx = {
  /** The app's address (PUBLIC_URL): links into it never reach a visitor unless they point at a public page. */
  app: string;
  /** A public page's address, or null. */
  page(id: string): string | null;
  /** The public address of an upload of this page (`/uploads/<name>`), or null. */
  file(url: string): string | null;
  /** The made-up id of a mentioned person of the workspace, or null. */
  user(id: string): string | null;
  /** Public databases with their rows here (embeds show only those). */
  databases: Set<string>;
};

/** http(s) and mailto addresses only. Everything else (javascript:, data:, app links) is dropped. */
export function safeUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const url = raw.trim();
  if (/^mailto:[^\s<>"]+$/i.test(url)) return url;
  const u = URL.parse(url);
  return u && (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password ? u.href : null;
}

/**
 * A link into the app: { id } for a page link (`/p/<id>`, relative or on the app's address, however
 * it is written), {} for any other app address, null for links elsewhere.
 */
export function appLink(href: string, appOrigin: string): { id?: string } | null {
  const app = URL.parse(appOrigin);
  const url = URL.parse(href.trim(), appOrigin);
  if (!app || !url) return null;
  const relative = !/^[a-z][a-z0-9+.-]*:/i.test(href.trim()) && !href.trim().startsWith("//");
  const sameHost = url.hostname === app.hostname && (url.protocol === "http:" || url.protocol === "https:");
  if (!relative && !sameHost) return null;
  const id = /^\/p\/([a-z0-9]{16})(?:[/-]|$)/.exec(url.pathname)?.[1];
  return id ? { id } : {};
}

export function uploadName(url: string): string | null {
  return /^\/uploads\/([a-z0-9]{16}(?:\.[a-z0-9_-]{1,32})?)(?:[?#].*)?$/.exec(url)?.[1] ?? null;
}

/** Another page's icon: emoji, or its upload through that page's own file route. */
export function iconOf(pageId: string, icon: string | null | undefined): string | null {
  if (!icon) return null;
  const name = uploadName(icon);
  if (name) return `${pageHref(pageId)}/f/${name}`;
  if (icon.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(icon)) return null;
  return icon.slice(0, 64);
}

/** A built-in cover, an upload (through the page's file route) or an image on another site. */
export function coverOf(cover: string, file: (url: string) => string | null, app: string): string | null {
  if (/^cover:\d{1,2}$/.test(cover)) return cover;
  const y = /#lit-y=(\d+(?:\.\d+)?)$/.exec(cover)?.[1];
  const url = cover.replace(/#lit-y=[\d.]+$/, "");
  const src = uploadName(url) ? file(url) : external(url, app);
  return src ? (y ? `${src}#lit-y=${y}` : src) : null;
}

/** Media on another site (never the app itself: visitors' browsers would send their sign-in). */
export function external(raw: unknown, app: string): string | null {
  const url = safeUrl(raw);
  if (!url || url.startsWith("mailto:") || appLink(url, app)) return null;
  return url;
}

// ---------------------------------------------------------------------------
// Pages and databases

/** A row or page with only what visitors may see. */
export function cleanPage(p: Page, schema: DatabaseSchema | null, isPublic: (id: string) => boolean, app: string): Page {
  return {
    id: p.id,
    parentId: p.parentId ? shownId(p.parentId, isPublic) : null,
    kind: p.kind,
    databaseId: p.databaseId ? shownId(p.databaseId, isPublic) : null,
    title: p.title,
    icon: iconOf(p.id, p.icon),
    cover: p.cover ? coverOf(p.cover, (url) => `${pageHref(p.id)}/f/${uploadName(url)}`, app) : null,
    props: schema ? cleanProps(p, schema, isPublic) : {},
    isTemplate: false,
    isPrivate: false,
    fullWidth: !!p.fullWidth,
    smallText: !!p.smallText,
    font: p.font === "serif" || p.font === "mono" ? p.font : "default",
    locked: !!p.locked,
    position: Number(p.position) || 0,
    createdBy: null,
    updatedBy: null,
    createdAt: Number(p.createdAt) || 0,
    updatedAt: Number(p.updatedAt) || 0,
    deletedAt: null,
  };
}

/** A relation target: its title and icon only. */
export function stubPage(id: string, databaseId: string, link: PublicLinkInfo | undefined): Page {
  return {
    id, parentId: databaseId, kind: link?.kind ?? "page", databaseId, title: link?.title ?? "", icon: link?.icon ?? null, cover: null, props: {},
    isTemplate: false, isPrivate: false, fullWidth: false, smallText: false, font: "default", locked: false, position: 0,
    createdBy: null, updatedBy: null, createdAt: 0, updatedAt: 0, deletedAt: null,
  };
}

function cleanProps(p: Page, schema: DatabaseSchema, isPublic: (id: string) => boolean): Page["props"] {
  const out: Page["props"] = {};
  for (const prop of schema.properties) {
    if (prop.id === TITLE_PROP_ID) continue;
    const v: unknown = p.props?.[prop.id];
    if (v === undefined || v === null) continue;
    switch (prop.type) {
      case "relation":
        if (Array.isArray(v)) out[prop.id] = v.filter((id): id is string => typeof id === "string" && isPublic(id));
        break;
      case "date":
        // A date's reminder (and who set it) stays private.
        if (v && typeof v === "object" && typeof (v as any).start === "string") {
          const d = v as { start: string; end?: unknown };
          out[prop.id] = (typeof d.end === "string" ? { start: d.start, end: d.end } : { start: d.start }) as any;
        }
        break;
      case "multi_select":
        if (Array.isArray(v)) out[prop.id] = v.filter((x): x is string => typeof x === "string");
        break;
      case "number":
        if (typeof v === "number" && Number.isFinite(v)) out[prop.id] = v;
        break;
      case "checkbox":
        out[prop.id] = !!v;
        break;
      default:
        if (typeof v === "string") out[prop.id] = v;
    }
  }
  return out;
}

/** A database's properties and views without people, templates and links to private pages. */
export function cleanSchema(s: DatabaseSchema, isPublic: (id: string) => boolean): DatabaseSchema {
  const removed = new Set(s.properties.filter((p) => PRIVATE_TYPES.has(p.type)).map((p) => p.id));
  const props: PropertyDef[] = s.properties.filter((p) => !removed.has(p.id))
    .map((p) => (p.relationDatabaseId ? { ...p, relationDatabaseId: shownId(p.relationDatabaseId, isPublic) } : { ...p }));
  const relationIds = new Set(props.filter((p) => p.type === "relation").map((p) => p.id));
  const keep = (id: string | undefined) => (id && !removed.has(id) ? id : undefined);
  const filter = (f: ViewFilter): ViewFilter | null => {
    if (!f || removed.has(f.propId)) return null;
    // Relation filters hold a list of page ids. Anything else keeps none.
    if (relationIds.has(f.propId)) {
      const ids = Array.isArray(f.value) ? f.value : [];
      return { ...f, value: ids.filter((id) => typeof id === "string" && isPublic(id)) };
    }
    return f;
  };
  const group = (g: FilterGroup | undefined): FilterGroup | undefined => {
    if (!g || !Array.isArray(g.items)) return undefined;
    const items = g.items.map((i) => ("items" in i ? group(i) : filter(i))).filter((i): i is ViewFilter | FilterGroup => !!i);
    return { op: g.op === "or" ? "or" : "and", items };
  };
  const groupKeys = (groupBy: string | undefined, keys: string[] | undefined) =>
    !keep(groupBy) ? undefined : relationIds.has(groupBy!) ? keys?.filter((k) => k === "" || isPublic(k)) : keys;
  const rules = <T extends Partial<LinkedRules>>(v: T): T => ({
    ...v,
    filters: Array.isArray(v.filters) ? v.filters.map(filter).filter((f): f is ViewFilter => !!f) : [],
    sorts: Array.isArray(v.sorts) ? v.sorts.filter((x) => x && !removed.has(x.propId)) : [],
    groupBy: keep(v.groupBy),
    // Group keys of a person grouping are account ids, and of a relation grouping page ids.
    hiddenGroups: groupKeys(v.groupBy, v.hiddenGroups),
    groupOrder: groupKeys(v.groupBy, v.groupOrder),
    advanced: group(v.advanced),
  });
  const byId = <T,>(m: Record<string, T> | undefined) => (m ? Object.fromEntries(Object.entries(m).filter(([k]) => !removed.has(k))) : undefined);
  const views = s.views.map((v): DatabaseView => {
    const out: DatabaseView = {
      ...rules(v),
      hidden: (v.hidden ?? []).filter((id) => !removed.has(id)),
      widths: byId(v.widths) ?? {},
      order: (v.order ?? []).filter((id) => !removed.has(id)),
      dateProp: keep(v.dateProp),
      calcs: byId(v.calcs),
      freezeTo: keep(v.freezeTo),
      wrap: v.wrap?.filter((id) => !removed.has(id)),
      groupCalc: v.groupCalc && !removed.has(v.groupCalc.propId) ? v.groupCalc : undefined,
      colors: v.colors?.map((c) => ({ ...c, filter: filter(c.filter)! })).filter((c) => c.filter),
      linked: v.linked ? Object.fromEntries(Object.entries(v.linked).map(([k, r]) => [k, rules(r)])) : undefined,
      defaultTemplate: undefined,
    };
    // Settings that only make sense where someone can add rows go too.
    return out;
  });
  return { pageId: shownId(s.pageId, isPublic), properties: props, views };
}

// ---------------------------------------------------------------------------
// Blocks

const BLOCK_PROPS: Record<string, Set<string>> = Object.fromEntries(
  Object.entries(editorSchema.blockSchema).map(([type, spec]) => [type, new Set(Object.keys((spec as any).propSchema ?? {}))]),
);
const INLINE_PROPS: Record<string, Set<string>> = Object.fromEntries(
  Object.entries(editorSchema.inlineContentSchema).map(([type, spec]) => [type, new Set(Object.keys(typeof spec === "object" && spec ? (spec as any).propSchema ?? {} : {}))]),
);
const MEDIA = new Set(["image", "video", "audio", "file"]);

function props(type: string, raw: unknown, allowed: Set<string> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!raw || typeof raw !== "object" || !allowed) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (!allowed.has(k)) continue;
    if (typeof v === "string") out[k] = v.slice(0, 20_000);
    else if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    else if (typeof v === "boolean") out[k] = v;
  }
  if (typeof out.textColor === "string" && !COLORS.has(out.textColor)) out.textColor = "default";
  if (typeof out.backgroundColor === "string" && !COLORS.has(out.backgroundColor)) out.backgroundColor = "default";
  return out;
}

function styles(raw: unknown, app: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!raw || typeof raw !== "object") return out;
  const s = raw as Record<string, unknown>;
  for (const k of ["bold", "italic", "underline", "strike", "code"]) if (s[k] === true) out[k] = true;
  for (const k of ["textColor", "backgroundColor"]) if (typeof s[k] === "string" && COLORS.has(s[k] as string) && s[k] !== "default") out[k] = s[k];
  if (typeof s.linkIcon === "string" && (s.linkIcon === "/youtube.svg" || external(s.linkIcon, app))) out.linkIcon = s.linkIcon;
  return out;
}

/** Where a link may point: a public page for app links, a safe outside address, or nowhere (null). */
function linkTo(raw: unknown, ctx: Ctx): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const internal = appLink(raw, ctx.app);
  if (internal) return internal.id ? ctx.page(internal.id) : null;
  return safeUrl(raw);
}

const text = (t: string, st: Record<string, unknown> = {}) => ({ type: "text", text: t, styles: st });
const PRIVATE_TEXT = "Private page";

export function cleanInline(content: unknown, ctx: Ctx): any[] {
  if (!Array.isArray(content)) return [];
  const out: any[] = [];
  for (const c of content) {
    if (!c || typeof c !== "object") continue;
    switch (c.type) {
      case "text":
        if (typeof c.text === "string") out.push(text(c.text, styles(c.styles, ctx.app)));
        break;
      case "link": {
        const inner = cleanInline(c.content, ctx).filter((x) => x.type === "text");
        const href = typeof c.href === "string" ? c.href : "";
        // App links point at a public page, and nowhere otherwise (the text stays).
        const url = linkTo(href, ctx);
        if (url) out.push({ type: "link", href: url, content: inner });
        else out.push(...inner);
        break;
      }
      case "pageMention": {
        const id = typeof c.props?.pageId === "string" ? c.props.pageId : "";
        if (ctx.page(id)) out.push({ type: "pageMention", props: { ...props("pageMention", c.props, INLINE_PROPS.pageMention), pageId: id } });
        else out.push(text(PRIVATE_TEXT, { textColor: "gray" }));
        break;
      }
      case "mention": {
        const token = typeof c.props?.user === "string" ? ctx.user(c.props.user) : null;
        if (token) out.push({ type: "mention", props: { user: token } });
        else out.push(text("@Unknown user"));
        break;
      }
      case "inlineEquation":
        out.push({ type: "inlineEquation", props: { expression: String(c.props?.expression ?? "").slice(0, 5000) } });
        break;
      case "dateMention": {
        // The date and time only: a reminder, its time zone and who set it stay private.
        const date = typeof c.props?.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(c.props.date) ? c.props.date : null;
        const time = typeof c.props?.time === "string" && /^\d{2}:\d{2}$/.test(c.props.time) ? c.props.time : "";
        if (date) out.push({ type: "dateMention", props: { date, time, reminder: "", tz: "", user: "" } });
        break;
      }
      case "linkMention": {
        const p = props("linkMention", c.props, INLINE_PROPS.linkMention);
        const raw = typeof p.url === "string" ? p.url : "";
        const url = linkTo(raw, ctx);
        const title = typeof p.title === "string" && p.title ? p.title : raw;
        if (!url) {
          if (title) out.push(text(title));
          break;
        }
        out.push({ type: "linkMention", props: { ...p, url, title: p.title ?? "", icon: external(p.icon, ctx.app) ?? "" } });
        break;
      }
      default:
        // Unknown inline content keeps only its text.
        if (typeof c.text === "string") out.push(text(c.text));
        else if (Array.isArray(c.content)) out.push(...cleanInline(c.content, ctx).filter((x) => x.type === "text"));
    }
  }
  return out;
}

function mediaUrl(raw: unknown, ctx: Ctx): string | null {
  if (typeof raw !== "string") return null;
  if (uploadName(raw)) return ctx.file(raw);
  return external(raw, ctx.app);
}

export function cleanBlocks(blocks: unknown, ctx: Ctx, depth = 0): any[] {
  if (!Array.isArray(blocks) || depth > 40) return [];
  return blocks.flatMap((b) => cleanBlock(b, ctx, depth));
}

function cleanBlock(b: any, ctx: Ctx, depth: number): any[] {
  if (!b || typeof b !== "object" || typeof b.type !== "string") return [];
  const children = cleanBlocks(b.children, ctx, depth + 1);
  const id = typeof b.id === "string" ? b.id.slice(0, 64) : undefined;
  const allowed = BLOCK_PROPS[b.type];
  if (!allowed) {
    // A block type the editor doesn't know: its text and children, nothing else.
    const content = cleanInline(b.content, ctx);
    return [...(content.length ? [{ id, type: "paragraph", props: {}, content, children: [] }] : []), ...children];
  }
  const p = props(b.type, b.props, allowed);
  const block = (extra: Record<string, unknown> = {}) => ({ id, type: b.type, props: p, content: undefined as unknown, children, ...extra });
  if (MEDIA.has(b.type)) {
    const url = mediaUrl(p.url, ctx);
    if (!url) return children;
    p.url = url;
    return [block()];
  }
  switch (b.type) {
    case "page": {
      const target = typeof p.pageId === "string" ? p.pageId : "";
      if (!ctx.page(target)) return [{ id, type: "paragraph", props: {}, content: [text(PRIVATE_TEXT, { textColor: "gray" })], children }];
      // Only databases that are public with their rows here can be embedded; others show as a link.
      if (p.display === "embedded" && !ctx.databases.has(target)) p.display = "link";
      return [block()];
    }
    case "callout": {
      const emoji = typeof p.emoji === "string" ? p.emoji : "";
      p.emoji = uploadName(emoji) ? ctx.file(emoji) ?? "💡" : emoji.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(emoji) ? "💡" : emoji.slice(0, 64);
      return [block({ content: cleanInline(b.content, ctx) })];
    }
    case "bookmark": {
      const url = linkTo(p.url, ctx);
      if (!url || url.startsWith("mailto:")) return children;
      return [block({ props: { ...p, url, icon: external(p.icon, ctx.app) ?? "", image: external(p.image, ctx.app) ?? "" } })];
    }
    case "embed": {
      const url = external(p.url, ctx.app);
      return url ? [block({ props: { ...p, url } })] : children;
    }
    case "table":
      return [block({ content: cleanTable(b.content, ctx) })];
  }
  return [block(Array.isArray(b.content) ? { content: cleanInline(b.content, ctx) } : {})];
}

function cleanTable(content: any, ctx: Ctx) {
  if (!content || !Array.isArray(content.rows)) return { type: "tableContent", rows: [] };
  const num = (v: unknown, max: number) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.min(max, v)) : undefined);
  return {
    type: "tableContent",
    columnWidths: Array.isArray(content.columnWidths) ? content.columnWidths.slice(0, 100).map((w: unknown) => num(w, 4000) ?? null) : undefined,
    headerRows: num(content.headerRows, 1000),
    headerCols: num(content.headerCols, 100),
    rows: content.rows.slice(0, 1000).map((row: any) => ({
      cells: (Array.isArray(row?.cells) ? row.cells : []).slice(0, 100).map((cell: any) => {
        const isCell = cell && typeof cell === "object" && cell.type === "tableCell";
        const cp = isCell && cell.props && typeof cell.props === "object" ? cell.props : {};
        return {
          type: "tableCell",
          props: {
            ...(num(cp.colspan, 100) ? { colspan: num(cp.colspan, 100) } : {}),
            ...(num(cp.rowspan, 1000) ? { rowspan: num(cp.rowspan, 1000) } : {}),
            ...(COLORS.has(cp.textColor) ? { textColor: cp.textColor } : {}),
            ...(COLORS.has(cp.backgroundColor) ? { backgroundColor: cp.backgroundColor } : {}),
            ...(["left", "center", "right", "justify"].includes(cp.textAlignment) ? { textAlignment: cp.textAlignment } : {}),
          },
          content: cleanInline(isCell ? cell.content : Array.isArray(cell) ? cell : [], ctx),
        };
      }),
    })),
  };
}
