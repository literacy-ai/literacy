import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useMediaQuery } from "@mantine/hooks";
import { hintOf, workspaceKeys } from "../lib/shortcuts";
import { revealBlock } from "../lib/headingFolds";
import { CommandPalette } from "./CommandPalette";

type Heading = { id: string; el: HTMLElement; text: string; level: number };

/** Some BlockNote headings omit the default level. */
function headingLevel(el: HTMLElement) {
  const tag = el.querySelector(".bn-inline-content")?.tagName ?? "";
  const level = el.dataset.level ?? tag.slice(1);
  return /^[1-6]$/.test(level) ? Number(level) : 1;
}

// Read the rendered link labels so renames and access changes flow through
// without copying titles into the document. Skip emoji icons and remote carets.
function headingText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  if (node instanceof HTMLElement) {
    if (node.matches(".lit-mention-icon, .lit-link-mention-icon, [class*='collaboration-cursor']")) return "";
    if (node.tagName === "BR") return " ";
  }
  return Array.from(node.childNodes, headingText).join("");
}

// The editor can arrive after the page title, or remount on a permission change.
function observeHeadings(scroller: HTMLElement, pageId: string, update: (list: Heading[]) => void) {
  const selector = `.lit-editor[data-editor-page="${CSS.escape(pageId)}"] .bn-editor`;
  let root: HTMLElement | null = null;
  let frame = 0;
  let prev: Heading[] = [];
  const read = () => {
    frame = 0;
    const list: Heading[] = [];
    root = scroller.querySelector(selector);
    for (const el of root?.querySelectorAll<HTMLElement>('[data-content-type="heading"]') ?? []) {
      const id = el.closest<HTMLElement>('[data-node-type="blockContainer"]')?.dataset.id;
      const body = el.querySelector<HTMLElement>(".bn-inline-content");
      const text = body && (body.querySelector(".lit-mention, .lit-link-mention")
        ? headingText(body).replace(/\u2060/g, "")
        : body.innerText).trim();
      if (id && text) list.push({ id, el, text, level: headingLevel(el) });
    }
    if (list.length === prev.length && list.every((h, i) => {
      const p = prev[i];
      return h.el === p.el && h.id === p.id && h.text === p.text && h.level === p.level;
    })) return;
    prev = list;
    update(list);
  };
  const observer = new MutationObserver(records => {
    if (frame) return;
    // Ignore the outline's own updates, and normal typing outside headings.
    const editor = root;
    if (editor?.isConnected && !records.some(({ target, type }) => {
      if (!editor.contains(target)) return false;
      return type !== "characterData" || target.parentElement?.closest('[data-content-type="heading"]');
    })) return;
    frame = requestAnimationFrame(read);
  });
  observer.observe(scroller, { childList: true, subtree: true, characterData: true, attributeFilter: ["data-level", "data-content-type", "data-id"] });
  read();
  return () => {
    observer.disconnect();
    cancelAnimationFrame(frame);
  };
}

function currentHeading(scroller: HTMLElement, headings: Heading[], cursor?: Element | null) {
  const view = scroller.getBoundingClientRect();
  // While writing, the section containing the caret can start halfway down the screen.
  // Once the caret scrolls out of view, use the same position as the page outline.
  if (cursor && scroller.contains(cursor)) {
    const rect = cursor.getBoundingClientRect();
    if (rect.height && rect.bottom > view.top && rect.top < view.bottom) {
      return Math.max(0, headings.findLastIndex(h =>
        h.el === cursor || !!(h.el.compareDocumentPosition(cursor) & Node.DOCUMENT_POSITION_FOLLOWING)));
    }
  }
  const threshold = view.top + 96;
  let current = 0;
  for (const [i, h] of headings.entries()) {
    const rect = h.el.getBoundingClientRect();
    if (!rect.height) continue; // Inside a closed toggle or folded section.
    if (rect.top >= threshold) break;
    current = i;
  }
  return current;
}

function revealHeading(heading: Heading) {
  const { el, id } = heading;
  if (!el.isConnected) return;
  // Open just what hides the heading, leaving its own section alone.
  revealBlock(el);
  el.dispatchEvent(new CustomEvent("literacy:focus-heading", { bubbles: true, detail: id }));
  el.scrollIntoView({ block: "start", behavior: "instant" });
  // Changing the class of a ProseMirror node can make the editor replace it.
  // Animate the heading directly without changing the document or its children.
  const accent = getComputedStyle(document.documentElement).getPropertyValue("--lit-accent").trim();
  const color = `color-mix(in srgb, ${accent} 20%, transparent)`;
  el.animate([{ backgroundColor: color }, { backgroundColor: color, offset: 0.4 }, { backgroundColor: "transparent" }],
    { id: "lit-heading-flash", duration: 1400, easing: "ease-out" });
}

export function JumpToHeading({ pageId, peek, cursor, onClose }: {
  pageId: string | null;
  peek: boolean;
  cursor?: Element | null;
  onClose: () => void;
}) {
  const [headings, setHeadings] = useState<Heading[]>([]);
  const [current, setCurrent] = useState<string>();
  useLayoutEffect(() => {
    const selector = peek ? '.lit-db-peek:not([aria-hidden="true"]) .lit-db-peek-scroll' : ".lit-main .lit-scroller";
    const scroller = document.querySelector<HTMLElement>(selector);
    if (!scroller || !pageId) return;
    return observeHeadings(scroller, pageId, list => {
      setHeadings(list);
      setCurrent(list[currentHeading(scroller, list, cursor)]?.id);
    });
  }, [pageId, peek, cursor]);
  // Filtering hides the parent headings. Keep their names beside matching sections.
  const parents: string[] = [];
  const commands = headings.map(h => {
    parents.length = h.level - 1;
    const path = parents.filter(Boolean).join(" / ");
    parents.push(h.text);
    return {
      id: h.id, label: h.text, indent: h.level - 1, path,
      icon: <span className="lit-glyph" data-glyph={`H${h.level}`} />,
      run: () => revealHeading(h),
    };
  });
  return <CommandPalette groups={[{ label: "Headings", commands }]} onClose={onClose}
    picker={{ title: "Jump to heading", action: "Jump", current,
      empty: commands.length ? "No matching headings" : "No headings on this page" }} />;
}

type OutlineProps = { onJump: () => void; pageId: string; scroller: React.RefObject<HTMLDivElement | null> };

/** Only observe the editor when there's room for the right-edge outline. */
export function Outline(props: OutlineProps) {
  return useMediaQuery("(width > 1000px)") ? <PageOutline {...props} /> : null;
}

function PageOutline({ pageId, scroller, onJump }: OutlineProps) {
  const [headings, setHeadings] = useState<Heading[]>([]);
  const [active, setActive] = useState(0);
  const outline = useRef<HTMLElement>(null);
  const visible = headings.length >= 2;

  useEffect(() => {
    if (scroller.current) return observeHeadings(scroller.current, pageId, setHeadings);
  }, [pageId, scroller]);

  useLayoutEffect(() => {
    const el = scroller.current;
    const nav = outline.current;
    if (!el || !nav) return;
    // The outline is positioned against the whole page. Only reserve space
    // for a classic scrollbar on the right, even if the scroller is RTL.
    const update = () => nav.style.setProperty("--lit-outline-gutter", `${el.offsetWidth - el.clientWidth - el.clientLeft}px`);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [scroller, visible]);

  useEffect(() => {
    const el = scroller.current;
    if (!el || headings.length < 2) return;
    const onScroll = () => setActive(currentHeading(el, headings));
    el.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
    return () => el.removeEventListener("scroll", onScroll);
  }, [headings, scroller]);

  if (!visible) return null;
  return (
    <nav ref={outline} className="lit-outline" aria-label="Table of contents">
      <div className="lit-outline-lines">
        {headings.map((h, i) => (
          <span key={i} className={`lit-outline-line lit-l${h.level} ${i === active ? "lit-active" : ""}`} />
        ))}
      </div>
      <div className="lit-outline-panel">
        <button className="lit-outline-jump" onClick={onJump} aria-haspopup="dialog">
          Jump to heading <kbd dir="ltr">{hintOf(workspaceKeys.jumpHeading)}</kbd>
        </button>
        <div className="lit-outline-list">
          {headings.map((h, i) => (
            <button
              key={i}
              className={`lit-outline-item lit-l${h.level} ${i === active ? "lit-active" : ""}`}
              onClick={() => {
                revealBlock(h.el);
                h.el.scrollIntoView({ behavior: "smooth", block: "start" });
              }}
            >
              <bdi>{h.text}</bdi>
            </button>
          ))}
        </div>
      </div>
    </nav>
  );
}
