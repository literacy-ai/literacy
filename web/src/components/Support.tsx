import { useLayoutEffect, useRef } from "react";
import { workspaceKeys } from "../lib/shortcuts";
import { REPO_URL } from "./DemoBanner";
import { DesktopDownloadItem } from "./DesktopDownloads";
import { I } from "./Icons";
import { hintOf } from "./PageMenu";
import { MenuDivider, MenuItem, Popover } from "./Popover";

function BugIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
      <rect x="6.5" y="7.5" width="11" height="14" rx="5.5" />
      <path d="M9 8V6a3 3 0 0 1 6 0v2M7 11 3.5 9M6.5 15h-4M7 18l-3.5 2M17 11l3.5-2M17.5 15h4M17 18l3.5 2M12 13v4" />
    </svg>
  );
}

function GitHubIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  );
}

const WEBSITE_URL = "https://literacy.so";

function ProjectLink({ icon, label, path, href = REPO_URL + path }: { icon: React.ReactNode; label: string; path?: string; href?: string }) {
  return (
    <a className="lit-menu-item" href={href} target="_blank" rel="noopener noreferrer">
      <span className="lit-menu-icon" aria-hidden>{icon}</span>
      <span className="lit-menu-label">{label}</span>
      <span className="lit-menu-hint" aria-hidden>
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
          <path d="M4 12 12 4M4.5 4H12v7.5" />
        </svg>
      </span>
    </a>
  );
}

export function Support({ anchor, onClose, shortcuts }: { anchor: HTMLElement; onClose: () => void; shortcuts: () => void }) {
  const panel = useRef<HTMLElement>(null);
  useLayoutEffect(() => panel.current?.querySelector("a")?.focus({ preventScroll: true }), []);
  return (
    <Popover anchor={anchor} placement="bottom-end" toggleOnAnchorClick width={300} onClose={onClose}>
      <nav ref={panel} className="lit-support" aria-labelledby="lit-support-title"
        onKeyDown={e => {
          if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
          e.preventDefault();
          const rows = [...e.currentTarget.querySelectorAll<HTMLElement>(".lit-menu-item")];
          const index = rows.indexOf(e.target as HTMLElement);
          rows[(index + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length]?.focus();
        }}
        onBlur={e => {
          if (e.relatedTarget && e.relatedTarget !== anchor && !e.currentTarget.contains(e.relatedTarget)) onClose();
        }}
      >
        <h2 id="lit-support-title">Support and questions</h2>
        <ProjectLink icon={<I.Comment />} label="Ask a question" path="/issues/new?template=question.md" />
        <ProjectLink icon={<BugIcon />} label="Report a bug" path="/issues/new?template=bug.md" />
        <ProjectLink icon={<I.Search />} label="Search existing issues" path="/issues?q=is%3Aissue" />
        <MenuDivider />
        <ProjectLink icon={<I.Page />} label="Documentation" path="#readme" />
        <DesktopDownloadItem onClose={onClose} />
        <MenuItem icon={<I.Keyboard />} label="Keyboard shortcuts" hint={hintOf(workspaceKeys.help[0])} onClick={shortcuts} />
        <MenuDivider />
        <p>Keep private data out of GitHub issues.</p>
        <ProjectLink icon={<I.Lock />} label="Report a security problem" path="/blob/main/SECURITY.md" />
        <MenuDivider />
        <ProjectLink icon={<GitHubIcon />} label="Literacy on GitHub" href={REPO_URL} />
        <ProjectLink icon={<I.Globe />} label="literacy.so" href={WEBSITE_URL} />
      </nav>
    </Popover>
  );
}
