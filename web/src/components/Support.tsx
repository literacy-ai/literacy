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

function ProjectLink({ icon, label, path }: { icon: React.ReactNode; label: string; path: string }) {
  return (
    <a className="lit-menu-item" href={REPO_URL + path} target="_blank" rel="noopener noreferrer">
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
      </nav>
    </Popover>
  );
}
