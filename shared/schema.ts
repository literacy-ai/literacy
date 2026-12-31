// Editor schema shared by the browser editor and the server (import,
// search indexing, Markdown export). Uses only core (non-React) specs so it runs in Node.
import { displayCrop, imageCrop } from "./imageCrop.ts";
import { linkIcon } from "./linkIcon.ts";
import { linkNode, linkStyles } from "./linkStyles.ts";
import {
  defaultStyleSpecs,
  BlockNoteSchema,
  createBlockSpec,
  createHeadingBlockSpec,
  createInlineContentSpec,
  defaultBlockSpecs,
  defaultInlineContentSpecs,
} from "@blocknote/core";
import { previewCard, BookmarkBlock, CodeBlock, DateMention, EmbedBlock, EquationBlock, InlineEquation, LinkMention, TocBlock } from "./blocks.ts";
import { calloutIcon, pageIconPath } from "./pageIcon.ts";

type PageInfo = { title: string; icon: string | null; exists?: boolean };
type Resolver = (pageId: string) => PageInfo | undefined;

type ChildPage = { id: string; title: string; icon: string | null };
type ChildResolver = (id: string) => ChildPage[];
let childrenOf: ChildResolver = () => [];
let resolver: Resolver = () => undefined;
const listeners = new Set<() => void>();

/** The app sets this so links show live titles and icons. */
export function setPageResolver(r: Resolver, children?: ChildResolver) {
  if (children) childrenOf = children;
  resolver = r;
  listeners.forEach((l) => l());
}

/** Call when titles/icons change so mounted links re-render. */
export function notifyPageInfoChanged() {
  listeners.forEach((l) => l());
}

function label(pageId: string) {
  const info = resolver(pageId);
  return {
    title: info?.title || "Untitled",
    icon: info?.icon || null,
    missing: info?.exists === false,
  };
}

function bindLive(el: HTMLElement, paint: () => void) {
  paint();
  listeners.add(paint);
  return () => listeners.delete(paint);
}

function navigate(pageId: string, e: MouseEvent) {
  // Cmd/Ctrl/Shift+click and other buttons: the browser opens the link in a new tab or window.
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
  e.preventDefault();
  // Alt+click opens the page in the side peek.
  window.dispatchEvent(new CustomEvent(e.altKey ? "literacy:peek" : "literacy:navigate", { detail: { pageId } }));
}

/** Page navigation outside editor text uses the page menu. */
function pageContextMenu(pageId: string, e: MouseEvent) {
  e.preventDefault();
  e.stopPropagation();
  window.dispatchEvent(new CustomEvent("literacy:page-context", { detail: { pageId, x: e.clientX, y: e.clientY } }));
}

function iconImage(src: string, fallback: () => void) {
  const img = document.createElement("img");
  img.alt = "";
  img.referrerPolicy = "no-referrer";
  img.draggable = false;
  img.loading = "lazy";
  img.addEventListener("error", fallback, { once: true });
  img.src = src;
  return img;
}

function pageIcon(value: string | null, className: string) {
  const icon = document.createElement("span");
  icon.className = className;
  icon.setAttribute("aria-hidden", "true");
  const fallback = () => {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 20 20");
    const path = document.createElementNS(svg.namespaceURI, "path");
    path.setAttribute("d", pageIconPath);
    svg.append(path);
    icon.replaceChildren(svg);
  };
  if (!value) fallback();
  else if (/^(?:\/uploads\/|\/p\/[a-z0-9]{16}\/f\/|https?:\/\/)/i.test(value)) icon.append(iconImage(value, fallback));
  else icon.textContent = value;
  return icon;
}

/** Inline @-mention of another page. */
export const PageMention = createInlineContentSpec(
  {
    type: "pageMention",
    propSchema: { ...linkStyles, pageId: { default: "" }, viewId: { default: "" } },
    content: "none",
  } as const,
  {
    render: (ic) => {
      const { dom, destroy } = livePageLink(ic.props.pageId, true);
      return { dom: linkNode(dom), destroy };
    },
    toExternalHTML: (ic) => {
      const a = document.createElement("a");
      a.href = `literacy:${ic.props.pageId}`;
      // Preserve the live link when the clipboard only carries standard HTML.
      a.dataset.inlineContentType = "pageMention";
      a.dataset.pageId = ic.props.pageId;
      if (ic.props.viewId) a.dataset.viewId = ic.props.viewId;
      a.textContent = label(ic.props.pageId).title;
      return { dom: a };
    },
  },
);

type UserInfo = { name: string } | null | undefined;
let userResolver: (userId: string) => UserInfo = () => undefined;

/** The app (and the server, for exports) sets this so person mentions show live names. */
export function setUserResolver(r: (userId: string) => UserInfo) {
  userResolver = r;
  listeners.forEach((l) => l());
}

const userName = (userId: string) => userResolver(userId)?.name || "Unknown user";

/** Inline @-mention of a person: the person is notified (see server/features/inbox.ts). */
export const Mention = createInlineContentSpec(
  {
    type: "mention",
    propSchema: { user: { default: "" } },
    content: "none",
  } as const,
  {
    render: (ic) => {
      const span = document.createElement("span");
      span.className = "lit-user-mention";
      span.dataset.userId = ic.props.user;
      span.contentEditable = "false";
      const destroy = bindLive(span, () => {
        span.innerHTML = "";
        const at = document.createElement("span");
        at.className = "lit-user-mention-at";
        at.textContent = "@";
        span.append(at, document.createTextNode(userName(ic.props.user)));
      });
      return { dom: span, destroy };
    },
    toExternalHTML: (ic) => {
      const span = document.createElement("span");
      span.textContent = `@${userName(ic.props.user)}`;
      return { dom: span };
    },
  },
);

// Inline and standalone references share the same live title, icon and navigation.
function livePageLink(id: string, inline = false) {
  const dom = pageAnchor(id, inline);
  let previous: ReturnType<typeof label> | undefined;
  const destroy = bindLive(dom, () => {
    const info = label(id);
    // Preserve an active local caret when an unrelated page changes.
    if (previous && previous.title === info.title && previous.icon === info.icon && previous.missing === info.missing) return;
    previous = info;
    dom.classList.toggle("lit-mention-missing", info.missing);
    paintPage(dom, info);
  });
  return { dom, destroy };
}

function pageAnchor(id: string, inline = false) {
  const a = document.createElement("a");
  a.className = inline ? "lit-mention" : "lit-page-block";
  a.dataset.pageId = id;
  a.href = `/p/${id}`;
  a.contentEditable = "false";
  a.addEventListener("click", (e) => navigate(id, e));
  // Inline links have their own editor menu. Leave Shift+right-click
  // and text selections to the browser.
  if (!inline) a.addEventListener("contextmenu", (e) => pageContextMenu(id, e));
  return a;
}

function paintPage(a: HTMLAnchorElement, info: { icon: string | null; title: string }) {
  const base = a.classList.contains("lit-mention") ? "lit-mention" : "lit-page-block";
  const icon = pageIcon(info.icon, base + "-icon");
  const t = document.createElement("span");
  t.className = base + "-title";
  t.textContent = info.title || "Untitled";
  a.replaceChildren(icon, t);
}

/** A live list scoped to the containing editor, including after copy or move. */
export const SubpagesBlock = createBlockSpec(
  { type: "subpages", propSchema: {}, content: "none" },
  {
    render: () => {
      const nav = document.createElement("nav");
      nav.className = "lit-subpages";
      nav.setAttribute("aria-label", "Subpages");
      nav.contentEditable = "false";
      let last: ChildPage[] | undefined;
      const paint = () => {
        const id = nav.closest<HTMLElement>("[data-editor-page]")?.dataset.editorPage;
        if (!id) return;
        const pages = childrenOf(id);
        // Keep the link under the pointer when unrelated pages change.
        const previous = last;
        if (previous && previous.length === pages.length && pages.every((p, i) =>
          p.id === previous[i].id && p.title === previous[i].title && p.icon === previous[i].icon
        )) return;
        last = pages;
        nav.replaceChildren();
        if (!pages.length) {
          const empty = document.createElement("div");
          empty.className = "lit-toc-empty";
          empty.textContent = "No subpages yet.";
          nav.append(empty);
        }
        for (const child of pages) {
          const a = pageAnchor(child.id);
          paintPage(a, child);
          nav.append(a);
        }
      };
      // BlockNote attaches the node after render returns.
      queueMicrotask(paint);
      listeners.add(paint);
      return { dom: nav, destroy: () => { listeners.delete(paint); } };
    },
    toExternalHTML: () => null as any,
  },
);

export type PageDisplay = "link" | "preview" | "embedded";
export type ReferenceSlot = {
  id: string;
  props: { pageId: string; display: PageDisplay; viewId: string };
  host: HTMLElement;
};

// Keep the shared schema usable on the server. The browser mounts its interactive
// controls into these slots through React portals in the owning editor.
const references = new WeakMap<object, ReturnType<typeof createSlots>>();
function createSlots() {
  const listeners = new Set<() => void>();
  let slots: ReferenceSlot[] = [];
  const notify = () => queueMicrotask(() => listeners.forEach(f => f()));
  return {
    read: () => slots,
    subscribe(f: () => void) {
      listeners.add(f);
      return () => { listeners.delete(f); };
    },
    mount(slot: ReferenceSlot) {
      slots = [...slots, slot];
      notify();
      return () => {
        slots = slots.filter(s => s !== slot);
        notify();
      };
    },
  };
}
export function referenceSlots(editor: object) {
  if (!references.has(editor)) references.set(editor, createSlots());
  return references.get(editor)!;
}

/** An explicit page reference, independent of the sidebar hierarchy. */
export const PageBlock = createBlockSpec(
  {
    type: "page",
    propSchema: {
      pageId: { default: "" },
      display: { default: "link", values: ["link", "preview", "embedded"] as const },
      viewId: { default: "" },
    },
    content: "none",
  },
  {
    render: (block, editor) => {
      const { dom: a, destroy: off } = livePageLink(block.props.pageId, block.props.display === "link");
      const host = document.createElement("div");
      const preview = block.props.display === "preview";
      const dom = preview ? previewCard("div", a, host) : document.createElement("div");
      if (!preview) dom.append(a, host);
      dom.classList.add("lit-reference");
      dom.contentEditable = "false";
      dom.dataset.display = block.props.display;
      // The portal handles these before they reach the surrounding text editor.
      // Otherwise ProseMirror selects the entire atom on every table click.
      for (const event of ["mousedown", "keydown", "paste", "copy", "cut", "drop", "dragstart"]) {
        dom.addEventListener(event, e => {
          if (host.contains(e.target as Node)) e.stopPropagation();
        });
      }
      const unmount = referenceSlots(editor).mount({ id: block.id, props: block.props, host });
      return { dom, ignoreMutation: () => true, destroy: () => { off(); unmount(); } };
    },
    toExternalHTML: (block) => {
      const p = document.createElement("p");
      const a = document.createElement("a");
      a.href = `literacy:${block.props.pageId}`;
      a.textContent = label(block.props.pageId).title;
      p.append(a);
      return { dom: p };
    },
  },
);

/**
 * Callout: an icon next to tinted rich text. Its nested blocks sit inside
 * the tint too (the frame wraps the content and the children). Click the icon to pick another.
 */
export const CalloutBlock = createBlockSpec(
  {
    type: "callout",
    propSchema: {
      emoji: { default: "💡" },
      backgroundColor: { default: "gray" },
      textColor: { default: "default" },
    },
    content: "inline",
  },
  {
    render: () => {
      const content = document.createElement("div");
      content.className = "lit-callout-content";
      return { dom: content, contentDOM: content };
    },
    renderFrame: (block, editor) => {
      const wrap = document.createElement("div");
      const icon = document.createElement("span");
      icon.className = "lit-callout-icon";
      icon.contentEditable = "false";
      icon.title = "Change icon";
      const slot = document.createElement("div");
      slot.className = "lit-callout-body";
      wrap.append(icon, slot);
      let id = block.id;
      let previousIcon: string | undefined;
      const paint = (b: typeof block) => {
        id = b.id;
        wrap.className = `lit-callout lit-callout-${b.props.backgroundColor}`;
        if (previousIcon === b.props.emoji) return;
        previousIcon = b.props.emoji;
        const { upload, text } = calloutIcon(b.props.emoji);
        if (upload) {
          const img = iconImage(upload, () => img.replaceWith(text));
          icon.replaceChildren(img);
        } else icon.textContent = text;
        icon.classList.toggle("lit-callout-icon-none", !b.props.emoji);
      };
      paint(block);
      icon.addEventListener("mousedown", (e) => e.preventDefault());
      icon.addEventListener("click", () => {
        if (!editor.isEditable) return;
        icon.dispatchEvent(new CustomEvent("lit-ui", { bubbles: true, detail: { kind: "calloutIcon", blockId: id, anchor: icon } }));
      });
      return {
        dom: wrap,
        slot,
        update: (b) => {
          paint(b);
          return true;
        },
      };
    },
    toExternalHTML: (block) => {
      const q = document.createElement("blockquote");
      const content = document.createElement("span");
      q.append(calloutIcon(block.props.emoji).text, " ", content);
      return { dom: q, contentDOM: content };
    },
  },
);

const renderImage = defaultBlockSpecs.image.implementation.render!;

// New images and videos start centered: it suits narrow ones and right-to-left pages alike.
// Saved blocks keep their own alignment, since the editor stores it with every block.
const centered = <T extends { default: string }>(prop: T) => ({ ...prop, default: "center" as const });

// There is one kind of heading, and every heading folds the section below it (see
// web/src/lib/headingFolds.ts). A heading saved with BlockNote's isToggleable property is read
// as usual, then drawn, edited and exported like any other heading.
const heading = defaultBlockSpecs.heading;
const plainHeading = createHeadingBlockSpec({ allowToggleHeadings: false }).implementation;
const Heading: typeof heading = {
  ...heading,
  implementation: {
    ...heading.implementation,
    ...plainHeading,
    // Enter continues inside a heading that has nested blocks, at the top of its section.
    experimental_keyboard: block => block.children.length ? { enter: "into-children" } : {},
    // Pasted <details> with a heading keep their content nested below it.
    parse(el) {
      const props = heading.implementation.parse?.(el);
      return props && { ...props, isToggleable: false };
    },
    parseContent: heading.implementation.parseContent,
    renderFrame: undefined,
  } as typeof heading.implementation,
};

export const schema = BlockNoteSchema.create({
  styleSpecs: { linkIcon, ...defaultStyleSpecs },
  blockSpecs: {
    ...defaultBlockSpecs,
    heading: Heading,
    image: {
      ...defaultBlockSpecs.image,
      config: {
        ...defaultBlockSpecs.image.config,
        propSchema: {
          ...defaultBlockSpecs.image.config.propSchema,
          textAlignment: centered(defaultBlockSpecs.image.config.propSchema.textAlignment),
          crop: { default: "" },
        },
      },
      implementation: {
        ...defaultBlockSpecs.image.implementation,
        render(this: ThisParameterType<typeof renderImage>, ...args: Parameters<typeof renderImage>) {
          const result = renderImage.apply(this, args);
          const crop = imageCrop((args[0].props as { crop?: string }).crop);
          const image = crop && result.dom.querySelector<HTMLImageElement>("img.bn-visual-media");
          if (crop && image && this.renderType === "nodeView") displayCrop(image, crop);
          return result;
        },
      },
    },
    video: {
      ...defaultBlockSpecs.video,
      config: {
        ...defaultBlockSpecs.video.config,
        propSchema: {
          ...defaultBlockSpecs.video.config.propSchema,
          textAlignment: centered(defaultBlockSpecs.video.config.propSchema.textAlignment),
        },
      },
    },
    // A linked file can have an opaque URL with no extension. Remember which
    // player it came from without changing the URL or guessing from its label.
    file: {
      ...defaultBlockSpecs.file,
      config: {
        ...defaultBlockSpecs.file.config,
        propSchema: {
          ...defaultBlockSpecs.file.config.propSchema,
          crop: { default: "" },
          mediaType: { default: "", values: ["", "image", "video", "audio"] as const },
        },
      },
    },
    codeBlock: CodeBlock(),
    page: PageBlock(),
    subpages: SubpagesBlock(),
    callout: CalloutBlock(),
    equation: EquationBlock(),
    toc: TocBlock(id => label(id).title, bindLive),
    bookmark: BookmarkBlock(),
    embed: EmbedBlock(),
  },
  inlineContentSpecs: {
    ...defaultInlineContentSpecs,
    pageMention: PageMention,
    mention: Mention,
    inlineEquation: InlineEquation,
    dateMention: DateMention,
    linkMention: LinkMention,
  },
});

export type LiteracySchema = typeof schema;

// Comments: paragraphs with the default styles (no colors, like BlockNote's comment schema),
// plus @ mentions of people and pages. The comment editors' @ menu inserts them.
const { textColor: _textColor, backgroundColor: _backgroundColor, ...commentStyleSpecs } = defaultStyleSpecs;
// BlockNote creates the floating composer and saved comment views itself.
// Give those paragraphs the same per-block direction as the page editor.
const renderParagraph = defaultBlockSpecs.paragraph.implementation.render!;
export const commentSchema = BlockNoteSchema.create({
  blockSpecs: {
    paragraph: {
      ...defaultBlockSpecs.paragraph,
      implementation: {
        ...defaultBlockSpecs.paragraph.implementation,
        render(this: ThisParameterType<typeof renderParagraph>, ...args: Parameters<typeof renderParagraph>) {
          const result = renderParagraph.apply(this, args);
          if ("dir" in result.dom) result.dom.dir = "auto";
          return result;
        },
      },
    },
  },
  inlineContentSpecs: { ...defaultInlineContentSpecs, pageMention: PageMention, mention: Mention },
  styleSpecs: commentStyleSpecs,
});

/** Name of the Y.XmlFragment that holds page content in each Y.Doc. */
export const DOC_FRAGMENT = "document-store";
/** Name of the Y.Map that holds comment threads in each Y.Doc. */
export const THREADS_MAP = "threads";
