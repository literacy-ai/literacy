// Custom BlockNote blocks and inline content for code with language controls,
// equations, dates, table of contents, web bookmarks and embeds. Core (non-React) specs,
// so the server can export and index them too. Interactive parts (pickers, popups) are
// React components in web/src/components/editor; a block asks for one with a "lit-ui"
// DOM event (see requestUI), which the editor around it answers.
import { linkNode, linkStyles } from "./linkStyles.ts";
import { calendarDay, numericDate, onCalendarChange, preferredDate } from "./calendar.ts";
import { fitReminder, isReminder, reminderLabel } from "./reminders.ts";
import { createBlockSpec, createCodeBlockSpec, createInlineContentSpec } from "@blocknote/core";

/** What a block asks the editor's React side to open. */
export type UIRequest =
  | { kind: "codeLanguage"; blockId: string; anchor: HTMLElement }
  | { kind: "codeMenu"; blockId: string; anchor: HTMLElement }
  | { kind: "equation"; blockId: string; anchor: HTMLElement }
  | { kind: "inlineEquation"; anchor: HTMLElement; expression: string }
  | { kind: "date"; anchor: HTMLElement; date: string }
  | { kind: "calloutIcon"; blockId: string; anchor: HTMLElement }
  | { kind: "embed" | "display"; blockId: string; anchor: HTMLElement };

export const UI_EVENT = "lit-ui";

function requestUI(el: HTMLElement, detail: UIRequest) {
  el.dispatchEvent(new CustomEvent(UI_EVENT, { bubbles: true, detail }));
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

// ---------------------------------------------------------------------------
// Code

// The languages @blocknote/code-block can highlight (ids are Shiki's). Listed here so the
// highlighter itself (Shiki) stays out of the main bundle and loads with the first code block.
export const CODE_LANGUAGES: Record<string, { name: string; aliases?: string[] }> = {
  c: { name: "C", aliases: ["c"] },
  csharp: { name: "C#", aliases: ["c#","csharp","cs"] },
  cpp: { name: "C++", aliases: ["cpp","c++"] },
  css: { name: "CSS", aliases: ["css"] },
  glsl: { name: "GLSL", aliases: ["glsl"] },
  graphql: { name: "GraphQL", aliases: ["graphql","gql"] },
  haskell: { name: "Haskell", aliases: ["haskell","hs"] },
  html: { name: "HTML", aliases: ["html"] },
  java: { name: "Java", aliases: ["java"] },
  javascript: { name: "JavaScript", aliases: ["javascript","js"] },
  json: { name: "JSON", aliases: ["json"] },
  jsonl: { name: "JSON Lines", aliases: ["jsonl"] },
  jsonc: { name: "JSON with Comments", aliases: ["jsonc"] },
  jsx: { name: "JSX", aliases: ["jsx"] },
  julia: { name: "Julia", aliases: ["julia","jl"] },
  kotlin: { name: "Kotlin", aliases: ["kotlin","kt","kts"] },
  latex: { name: "LaTeX", aliases: ["latex"] },
  less: { name: "Less", aliases: ["less"] },
  lua: { name: "Lua", aliases: ["lua"] },
  markdown: { name: "Markdown", aliases: ["markdown","md"] },
  mdx: { name: "MDX", aliases: ["mdx"] },
  mermaid: { name: "Mermaid", aliases: ["mermaid","mmd"] },
  "objective-c": { name: "Objective C", aliases: ["objective-c","objc"] },
  php: { name: "PHP", aliases: ["php"] },
  text: { name: "Plain Text", aliases: ["text","txt","plain"] },
  postcss: { name: "PostCSS", aliases: ["postcss"] },
  pug: { name: "Pug", aliases: ["pug","jade"] },
  python: { name: "Python", aliases: ["python","py"] },
  r: { name: "R", aliases: ["r"] },
  regexp: { name: "RegExp", aliases: ["regexp","regex"] },
  ruby: { name: "Ruby", aliases: ["ruby","rb"] },
  haml: { name: "Ruby Haml", aliases: ["haml"] },
  rust: { name: "Rust", aliases: ["rust","rs"] },
  sass: { name: "Sass", aliases: ["sass"] },
  scala: { name: "Scala", aliases: ["scala"] },
  scss: { name: "SCSS", aliases: ["scss"] },
  shellscript: { name: "Shell", aliases: ["shellscript","bash","sh","shell","zsh"] },
  sql: { name: "SQL", aliases: ["sql"] },
  svelte: { name: "Svelte", aliases: ["svelte"] },
  swift: { name: "Swift", aliases: ["swift"] },
  tsx: { name: "TSX", aliases: ["tsx","typescriptreact"] },
  typescript: { name: "TypeScript", aliases: ["typescript","ts"] },
  vue: { name: "Vue", aliases: ["vue"] },
  "vue-html": { name: "Vue HTML", aliases: ["vue-html"] },
  wasm: { name: "WebAssembly", aliases: ["wasm"] },
  wgsl: { name: "WGSL", aliases: ["wgsl"] },
  xml: { name: "XML", aliases: ["xml"] },
  yaml: { name: "YAML", aliases: ["yaml","yml"] },
};

export function languageName(id: string) {
  return CODE_LANGUAGES[id]?.name ?? (id ? id : "Plain Text");
}

const baseCode = createCodeBlockSpec({ supportedLanguages: CODE_LANGUAGES, defaultLanguage: "text" });

/**
 * Code block: the language name at the top left (click to pick one), "Copy" and
 * "•••" (Wrap code, Caption) at the top right on hover, and an optional caption below.
 */
export const CodeBlock = createBlockSpec(
  {
    type: "codeBlock",
    propSchema: { language: { default: "text" }, wrap: { default: false }, caption: { default: "" } },
    content: "plain",
  },
  {
    ...(baseCode.implementation as any),
    meta: { ...(baseCode.implementation.meta as any), highlight: (b: any) => b.props.language },
    render: (block: any, editor: any) => {
      const wrap = el("div", "lit-code");
      wrap.classList.toggle("lit-code-wrap", !!block.props.wrap);
      const bar = el("div", "lit-code-bar");
      bar.contentEditable = "false";
      const lang = el("button", "lit-code-lang");
      lang.type = "button";
      lang.textContent = languageName(block.props.language);
      lang.append(chevron());
      const right = el("div", "lit-code-actions");
      const copy = el("button", "lit-code-btn lit-code-copy");
      copy.type = "button";
      copy.textContent = "Copy";
      const more = el("button", "lit-code-btn lit-code-more");
      more.type = "button";
      more.setAttribute("aria-label", "More actions");
      more.textContent = "•••";
      right.append(copy, more);
      bar.append(lang, right);
      const pre = el("pre");
      const code = el("code");
      pre.append(code);
      // Code is not prose: no spell check, autocorrect or grammar extensions. They also rescan
      // the text each time highlighting redraws it.
      pre.spellcheck = false;
      pre.setAttribute("autocorrect", "off");
      pre.setAttribute("autocapitalize", "off");
      pre.setAttribute("data-gramm", "false");
      pre.setAttribute("data-enable-grammarly", "false");
      const caption = el("div", "lit-code-caption");
      caption.contentEditable = "false";
      const input = el("input", "lit-code-caption-input");
      input.placeholder = "Write a caption";
      input.value = block.props.caption;
      caption.append(input);
      caption.hidden = !block.props.caption;
      wrap.append(bar, pre, caption);

      const stop = (e: Event) => e.preventDefault();
      lang.addEventListener("mousedown", stop);
      copy.addEventListener("mousedown", stop);
      more.addEventListener("mousedown", stop);
      lang.addEventListener("click", () => editor.isEditable && requestUI(lang, { kind: "codeLanguage", blockId: block.id, anchor: lang }));
      more.addEventListener("click", () => requestUI(more, { kind: "codeMenu", blockId: block.id, anchor: more }));
      copy.addEventListener("click", () => {
        const text = editor.getBlock(block.id)?.content?.map((c: any) => c.text ?? "").join("") ?? code.textContent ?? "";
        void navigator.clipboard?.writeText(text).catch(() => {});
        copy.textContent = "Copied!";
        setTimeout(() => (copy.textContent = "Copy"), 1200);
      });
      input.readOnly = !editor.isEditable;
      const saveCaption = () => {
        const b = editor.getBlock(block.id);
        if (b && b.props.caption !== input.value) editor.updateBlock(b, { props: { caption: input.value } });
        if (!input.value) caption.hidden = true;
      };
      input.addEventListener("blur", saveCaption);
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === "Escape") {
          e.preventDefault();
          input.blur();
        }
      });
      // "Caption" in the ••• menu shows the field and focuses it.
      wrap.addEventListener("lit-code-caption", () => {
        caption.hidden = false;
        input.focus();
      });
      return {
        dom: wrap,
        contentDOM: code,
        // Events in the chrome are ours, not ProseMirror's.
        stopEvent: (e: Event) => bar.contains(e.target as Node) || caption.contains(e.target as Node),
        ignoreMutation: (m: any) => !code.contains(m.target as Node) && m.target !== code,
      } as any;
    },
  } as any,
  baseCode.extensions as any,
);

function chevron() {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 20 20");
  s.setAttribute("width", "12");
  s.setAttribute("height", "12");
  s.innerHTML = '<path d="M6 8l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>';
  return s;
}

// ---------------------------------------------------------------------------
// Equations (KaTeX, loaded on first use)

let katexP: Promise<any> | null = null;
function renderTeX(target: HTMLElement, tex: string, display: boolean) {
  katexP ??= import("katex").then((m) => m.default ?? m);
  void katexP.then((k) => {
    try {
      k.render(tex, target, { displayMode: display, throwOnError: true });
      target.classList.remove("lit-tex-error");
    } catch {
      target.textContent = display ? "Invalid equation" : tex;
      target.classList.add("lit-tex-error");
    }
  }).catch(() => {
    // KaTeX was not fetched (offline, or the page is being left): show the source, try again next time.
    katexP = null;
    target.textContent = tex;
  });
}

/** Block equation: a centered formula; click (or Enter when selected) to edit it. */
export const EquationBlock = createBlockSpec(
  { type: "equation", propSchema: { expression: { default: "" } }, content: "none" },
  {
    render: (block, editor) => {
      const wrap = el("div", "lit-equation");
      wrap.contentEditable = "false";
      if (block.props.expression) {
        const out = el("div", "lit-equation-tex");
        wrap.append(out);
        renderTeX(out, block.props.expression, true);
      } else {
        wrap.classList.add("lit-equation-empty");
        wrap.append(el("span", "lit-equation-empty-icon", "√x"), el("span", "", "Add a TeX equation"));
      }
      wrap.addEventListener("click", () => {
        if (editor.isEditable) requestUI(wrap, { kind: "equation", blockId: block.id, anchor: wrap });
      });
      return { dom: wrap };
    },
    toExternalHTML: (block) => {
      const p = el("p", "", `$$${block.props.expression}$$`);
      return { dom: p };
    },
  },
);

/** Inline equation ($$x$$ or the formatting toolbar). Click to edit. */
export const InlineEquation = createInlineContentSpec(
  { type: "inlineEquation", propSchema: { expression: { default: "" } }, content: "none" } as const,
  {
    render: (ic, _update, editor) => {
      const span = el("span", "lit-inline-equation");
      span.contentEditable = "false";
      if (ic.props.expression) renderTeX(span, ic.props.expression, false);
      else {
        span.classList.add("lit-inline-equation-empty");
        span.textContent = "New equation";
      }
      span.addEventListener("click", () => {
        if (editor.isEditable) requestUI(span, { kind: "inlineEquation", anchor: span, expression: ic.props.expression });
      });
      return { dom: span };
    },
    toExternalHTML: (ic) => ({ dom: el("span", "", `$${ic.props.expression}$`) }),
  },
);

// ---------------------------------------------------------------------------
// Dates

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function parseDay(s: string) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
}

export function dayString(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** "Today", "Tomorrow", "Yesterday" near now, else "December 16, 2026"; plus the time when set. */
export function dateLabel(date: string, time = "", now: Date | null = calendarDay()) {
  const d = parseDay(date);
  if (!d) return date || "Invalid date";
  const today = now ? new Date(now.getFullYear(), now.getMonth(), now.getDate()) : null;
  const days = today ? Math.round((d.getTime() - today.getTime()) / 86400000) : NaN;
  const format = preferredDate();
  const day = days === 0 ? "Today" : days === 1 ? "Tomorrow" : days === -1 ? "Yesterday" :
    format === "full" ? `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}` : numericDate(d, format);
  if (!time) return day;
  const [h, m] = time.split(":").map(Number);
  return `${day} ${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

const dayListeners = new Set<() => void>();
let dayTimer: ReturnType<typeof setInterval> | null = null;
let lastDay = "";
/** Repaint dates when the day changes, so "Today" becomes "Yesterday" overnight. */
function onNewDay(paint: () => void) {
  dayListeners.add(paint);
  if (!dayTimer && typeof window !== "undefined") {
    lastDay = dayString(calendarDay());
    dayTimer = setInterval(() => {
      const d = dayString(calendarDay());
      if (d !== lastDay) {
        lastDay = d;
        dayListeners.forEach((l) => l());
      }
    }, 60_000);
  }
  const unsubscribe = onCalendarChange(paint);
  return () => {
    unsubscribe();
    dayListeners.delete(paint);
    if (!dayListeners.size && dayTimer) {
      clearInterval(dayTimer);
      dayTimer = null;
    }
  };
}

function alarmIcon() {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 20 20");
  s.setAttribute("width", "13");
  s.setAttribute("height", "13");
  s.setAttribute("class", "lit-date-alarm");
  s.setAttribute("aria-hidden", "true");
  s.innerHTML = '<g fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="10" cy="11" r="6"/><path d="M10 8v3l2 1.5M4 4.5 6 3M16 4.5 14 3"/></g>';
  return s;
}

function liveDateLabel(props: { date: string; time?: string }) {
  return `@${dateLabel(props.date, props.time)}`;
}

/**
 * @date mention: a live date, click to change it. With a reminder (shared/reminders.ts) it shows an
 * alarm clock and turns red on the day and once past due. reminder: how long before; tz: the zone
 * it was set in; user: who set it (the server reminds them and the people @mentioned in the block).
 */
export const DateMention = createInlineContentSpec(
  {
    type: "dateMention",
    propSchema: { date: { default: "" }, time: { default: "" }, reminder: { default: "" }, tz: { default: "" }, user: { default: "" } },
    content: "none",
  } as const,
  {
    render: (ic, _update, editor) => {
      const span = el("span", "lit-date-mention");
      span.contentEditable = "false";
      span.dataset.date = ic.props.date;
      const reminder = isReminder(ic.props.reminder) ? fitReminder(ic.props.reminder, !!ic.props.time) : "";
      if (reminder) {
        span.classList.add("lit-date-reminder");
        span.title = `Reminder: ${reminderLabel(reminder, !!ic.props.time)}`;
      }
      const paint = () => {
        span.textContent = liveDateLabel(ic.props);
        if (!reminder) return;
        span.append(alarmIcon());
        // On the day and past due: red, as a nudge.
        span.classList.toggle("lit-date-due", !!ic.props.date && ic.props.date <= dayString(calendarDay()));
      };
      paint();
      const destroy = onNewDay(paint);
      span.addEventListener("click", () => {
        if (editor.isEditable) requestUI(span, { kind: "date", anchor: span, date: ic.props.date });
      });
      return { dom: span, destroy: () => void destroy() };
    },
    // Exports and copies keep the date itself: "Today" would be wrong tomorrow.
    toExternalHTML: (ic) => ({ dom: el("span", "", `@${dateLabel(ic.props.date, ic.props.time, null)}`) }),
  },
);

// ---------------------------------------------------------------------------
// Table of contents

/** /toc: the page's headings as links, kept up to date. */
export const TocBlock = (
  pageTitle: (pageId: string) => string,
  bindLive: (nav: HTMLElement, paint: () => void) => () => void,
) => createBlockSpec(
  { type: "toc", propSchema: { textColor: { default: "default" } }, content: "none" },
  {
    render: (_block, editor) => {
      const nav = el("nav", "lit-toc");
      nav.contentEditable = "false";
      // Resolve page titles with the current reader's access. Never store a
      // referenced page's name in the surrounding document.
      const label = (part: any): string => {
        if (typeof part === "string") return part;
        if (Array.isArray(part)) return part.map(label).join("");
        if (part?.type === "pageMention") return pageTitle(part.props.pageId);
        if (part?.type === "linkMention") return part.props.title || part.props.url;
        if (part?.type === "dateMention") return liveDateLabel(part.props);
        return part?.text ?? (part?.content ? label(part.content) : "");
      };
      type Heading = { id: string; level: number; text: string };
      let previous: Heading[] | undefined;
      const paint = () => {
        const heads: Heading[] = [];
        const walk = (bs: any[]) => {
          for (const b of bs) {
            if (b.type === "heading" && b.props.level <= 3) {
              const text = label(b.content).trim();
              heads.push({ id: b.id, level: b.props.level, text });
            }
            if (b.children?.length) walk(b.children);
          }
        };
        walk(editor.document);
        // Keep the link under the pointer on unrelated changes.
        if (previous?.length === heads.length && previous.every((h, i) =>
          h.id === heads[i].id && h.level === heads[i].level && h.text === heads[i].text
        )) return;
        previous = heads;
        nav.innerHTML = "";
        if (!heads.length) {
          nav.append(el("div", "lit-toc-empty", "Add headings to create a table of contents."));
          return;
        }
        const min = Math.min(...heads.map((h) => h.level));
        for (const h of heads) {
          const a = el("a", `lit-toc-item lit-toc-l${h.level - min + 1}`, h.text || "Untitled");
          a.dir = "auto";
          a.href = `#${h.id}`;
          a.addEventListener("click", (e) => {
            e.preventDefault();
            const target = editor.prosemirrorView?.dom.querySelector(`[data-node-type="blockContainer"][data-id="${CSS.escape(h.id)}"]`);
            // Open the folded sections around it first (web/src/lib/headingFolds.ts).
            target?.dispatchEvent(new CustomEvent("literacy:reveal-block", { bubbles: true }));
            target?.scrollIntoView({ block: "start", behavior: "smooth" });
          });
          nav.append(a);
        }
      };
      const unsubscribe = bindLive(nav, paint);
      const offDate = onNewDay(paint);
      const off = editor.onChange(paint);
      return { dom: nav, destroy: () => { unsubscribe(); offDate(); off?.(); } };
    },
    toExternalHTML: () => null as any,
  },
)();

// ---------------------------------------------------------------------------
// Web bookmark and embed

/** Preview links can also arrive through imports, collaborators and the clipboard. */
export function previewUrl(value: unknown) {
  const url = typeof value === "string" && URL.parse(value);
  return url && /^https?:$/.test(url.protocol) && !url.username && !url.password ? url : null;
}

function setPreviewLink(a: HTMLAnchorElement, value: string) {
  if (previewUrl(value)) a.href = value;
}

/** Shared card for live page references and external links. The caller owns
 * navigation and the body, which can be a live React portal or static text. */
export function previewCard<K extends "a" | "div">(tag: K, heading: HTMLElement, body: HTMLElement) {
  const card = el(tag, "lit-preview-card");
  card.contentEditable = "false";
  heading.classList.add("lit-page-block");
  card.append(heading, body);
  return card;
}

/** A web bookmark: title, description, icon and image from the page (server/features/linkPreview.ts). */
export const BookmarkBlock = createBlockSpec(
  {
    type: "bookmark",
    propSchema: { url: { default: "" }, title: { default: "" }, description: { default: "" }, icon: { default: "" }, image: { default: "" } },
    content: "none",
  },
  {
    render: (block, editor) => {
      if (!block.props.url) {
        const wrap = el("div", "lit-embed");
        wrap.contentEditable = "false";
        const empty = el("button", "lit-embed-empty", "Add a link preview");
        empty.type = "button";
        empty.addEventListener("click", () => editor.isEditable && requestUI(empty, { kind: "embed", blockId: block.id, anchor: empty }));
        wrap.append(empty);
        return { dom: wrap };
      }
      const heading = el("div");
      const badge = el("span", "lit-page-block-icon", "↗");
      if (block.props.icon) {
        const icon = el("img", "lit-bookmark-icon");
        icon.alt = "";
        icon.referrerPolicy = "no-referrer";
        icon.addEventListener("error", () => badge.textContent = "↗");
        icon.src = block.props.icon;
        badge.replaceChildren(icon);
      }
      const title = el("span", "lit-page-block-title lit-bookmark-title", block.props.title || block.props.url);
      title.dir = "auto";
      heading.append(badge, title);
      const body = el("div");
      if (block.props.description) {
        const summary = el("div", "lit-preview-summary", block.props.description);
        summary.dir = "auto";
        body.append(summary);
      }
      const host = previewUrl(block.props.url)?.hostname.replace(/^www\./, "");
      if (host) body.append(el("div", "lit-bookmark-url", host));
      const a = previewCard("a", heading, body);
      a.classList.add("lit-bookmark");
      setPreviewLink(a, block.props.url);
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      if (block.props.image) {
        const box = el("div", "lit-bookmark-image");
        const img = el("img");
        img.referrerPolicy = "no-referrer";
        img.src = block.props.image;
        img.alt = "";
        img.addEventListener("error", () => box.remove());
        box.append(img);
        a.append(box);
      }
      return { dom: a };
    },
    toExternalHTML: (block) => {
      const p = el("p");
      const a = el("a", "", block.props.title || block.props.url);
      setPreviewLink(a, block.props.url);
      p.append(a);
      return { dom: p };
    },
  },
);

/** The iframe address for a link, for sites that allow embedding. */
export function embedSrc(url: string): string | null {
  const u = previewUrl(url);
  if (!u) return null;
  const host = u.hostname.replace(/^www\./, "");
  if (host === "youtube.com" || host === "m.youtube.com") {
    const v = u.searchParams.get("v") ?? (/^\/(?:shorts|embed)\/([\w-]+)/.exec(u.pathname)?.[1] ?? null);
    return v ? `https://www.youtube.com/embed/${v}` : null;
  }
  if (host === "youtu.be") return `https://www.youtube.com/embed/${u.pathname.slice(1)}`;
  if (host === "vimeo.com" && /^\/\d+/.test(u.pathname)) return `https://player.vimeo.com/video/${u.pathname.slice(1).split("/")[0]}`;
  if (host === "loom.com" && u.pathname.startsWith("/share/")) return `https://www.loom.com/embed/${u.pathname.slice(7)}`;
  if (host === "figma.com") return `https://www.figma.com/embed?embed_host=literacy&url=${encodeURIComponent(url)}`;
  if (host === "codepen.io" && u.pathname.includes("/pen/")) return url.replace("/pen/", "/embed/");
  if (host === "google.com" && u.pathname.startsWith("/maps")) return `https://maps.google.com/maps?q=${encodeURIComponent(u.searchParams.get("q") ?? u.pathname.split("/")[3] ?? "")}&output=embed`;
  if (host === "open.spotify.com") return `https://open.spotify.com/embed${u.pathname}`;
  // Anything else is tried as is; many sites refuse to be framed.
  return u.href;
}

/** /embed: a site in a frame. */
export const EmbedBlock = createBlockSpec(
  { type: "embed", propSchema: { url: { default: "" }, height: { default: 360 } }, content: "none" },
  {
    render: (block, editor) => {
      const wrap = el("div", "lit-embed");
      wrap.contentEditable = "false";
      const src = block.props.url ? embedSrc(block.props.url) : null;
      if (!src) {
        const empty = el("button", "lit-embed-empty", "Embed a link");
        empty.type = "button";
        empty.addEventListener("click", () => editor.isEditable && requestUI(empty, { kind: "embed", blockId: block.id, anchor: empty }));
        wrap.append(empty);
        return { dom: wrap };
      }
      // Events inside a third-party iframe belong to that site. Keep its
      // source and our display controls outside the player.
      const header = el("div", "lit-embed-header");
      const source = el("a", "", new URL(block.props.url).hostname.replace(/^www\./, "") + " ↗");
      source.href = block.props.url;
      source.target = "_blank";
      source.rel = "noopener noreferrer";
      const options = el("button", "", "•••");
      options.type = "button";
      options.title = "Change display";
      options.setAttribute("aria-label", options.title);
      options.addEventListener("click", () => editor.isEditable && requestUI(options, { kind: "display", blockId: block.id, anchor: options }));
      header.append(source, options);
      wrap.append(header);
      const frame = el("iframe");
      frame.src = src;
      frame.height = String(block.props.height || 360);
      frame.setAttribute("sandbox", "allow-scripts allow-same-origin allow-popups allow-forms");
      frame.setAttribute("allow", "fullscreen; picture-in-picture; encrypted-media");
      frame.setAttribute("loading", "lazy");
      frame.setAttribute("referrerpolicy", "strict-origin-when-cross-origin");
      wrap.append(frame);
      return { dom: wrap };
    },
    toExternalHTML: (block) => {
      const p = el("p");
      const a = el("a", "", block.props.url);
      setPreviewLink(a, block.props.url);
      p.append(a);
      return { dom: p };
    },
  },
);

/** A link pasted "as mention": the site's icon and title inline. */
export const LinkMention = createInlineContentSpec(
  { type: "linkMention", propSchema: { ...linkStyles, url: { default: "" }, title: { default: "" }, icon: { default: "" } }, content: "none" } as const,
  {
    render: (ic) => {
      const a = el("a", "lit-link-mention");
      a.contentEditable = "false";
      setPreviewLink(a, ic.props.url);
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      if (ic.props.icon) {
        const img = el("img", "lit-link-mention-icon");
        img.src = ic.props.icon;
        img.alt = "";
        img.addEventListener("error", () => img.remove());
        a.append(img);
      }
      a.append(el("span", "lit-link-mention-title", ic.props.title || ic.props.url));
      return { dom: linkNode(a) };
    },
    toExternalHTML: (ic) => {
      const a = el("a", "", ic.props.title || ic.props.url);
      setPreviewLink(a, ic.props.url);
      return { dom: a };
    },
  },
);
