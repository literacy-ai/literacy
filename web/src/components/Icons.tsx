import { pageIconPath } from "../../../shared/pageIcon";
import type { SVGProps } from "react";

type P = SVGProps<SVGSVGElement> & { size?: number };
const base = (size = 16) => ({
  width: size,
  height: size,
  viewBox: "0 0 20 20",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.5,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
});

export const I = {
  SwitchWorkspace: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <path d="M3 6h14l-3.5-3.5M17 14H3l3.5 3.5" />
    </svg>
  ),
  Page: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <path d={pageIconPath} />
    </svg>
  ),
  Database: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <rect x="3" y="3.5" width="14" height="13" rx="1.5" />
      <path d="M3 7.75h14M3 12.25h14M8 7.75v8.75" />
    </svg>
  ),
  Chevron: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <path d="M8 5.5 12.5 10 8 14.5" />
    </svg>
  ),
  ChevronDown: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <path d="M5.5 8 10 12.5 14.5 8" />
    </svg>
  ),
  Plus: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <path d="M10 4.5v11M4.5 10h11" />
    </svg>
  ),
  Dots: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p} fill="currentColor" stroke="none">
      <circle cx="4.5" cy="10" r="1.4" />
      <circle cx="10" cy="10" r="1.4" />
      <circle cx="15.5" cy="10" r="1.4" />
    </svg>
  ),
  Search: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <circle cx="8.75" cy="8.75" r="5.25" />
      <path d="m12.75 12.75 3.75 3.75" />
    </svg>
  ),
  Sliders: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <path d="M2.5 5.5H9m4 0h4.5m-15 9H7m4 0h6.5" />
      <circle cx="11" cy="5.5" r="2" />
      <circle cx="9" cy="14.5" r="2" />
    </svg>
  ),
  Home: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <path d="M3.5 8.5 10 3.25l6.5 5.25v7.75a.5.5 0 0 1-.5.5h-3.75v-5h-4.5v5H4a.5.5 0 0 1-.5-.5Z" />
    </svg>
  ),
  Trash: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <path d="M3.75 5.5h12.5M8 5.5V3.75h4V5.5M5.25 5.5l.75 11h8l.75-11" />
    </svg>
  ),
  Template: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <rect x="3" y="3" width="6" height="6" rx="1" />
      <rect x="11" y="3" width="6" height="6" rx="1" />
      <rect x="3" y="11" width="6" height="6" rx="1" />
      <path d="M14 11v6M11 14h6" />
    </svg>
  ),
  Import: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <path d="M10 3v9.5M6.25 8.75 10 12.5l3.75-3.75M3.5 13.5v2.25a.75.75 0 0 0 .75.75h11.5a.75.75 0 0 0 .75-.75V13.5" />
    </svg>
  ),
  Star: ({ size, filled, ...p }: P & { filled?: boolean }) => (
    <svg {...base(size)} {...p} fill={filled ? "#f2c94c" : "none"} stroke={filled ? "#f2c94c" : "currentColor"}>
      <path d="m10 2.75 2.2 4.6 5.05.65-3.7 3.5.95 5-4.5-2.45-4.5 2.45.95-5-3.7-3.5 5.05-.65Z" />
    </svg>
  ),
  Comment: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <path d="M4.25 4h11.5a.75.75 0 0 1 .75.75v8a.75.75 0 0 1-.75.75H9l-3.75 3v-3h-1a.75.75 0 0 1-.75-.75v-8A.75.75 0 0 1 4.25 4Z" />
    </svg>
  ),
  Pin: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <path transform="rotate(40 10 10)" d="M6 3h8M7 3v5l-2.5 3v1h11v-1L13 8V3M10 12v6" />
    </svg>
  ),
  Unpin: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <path transform="rotate(40 10 10)" d="M6 3h8M7 3v3M6 9.2 4.5 11v1h11v-1L13 8V3M10 12v6" />
      <path d="M3 3l14 14" />
    </svg>
  ),
  CloseOthers: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <rect x="7.5" y="4" width="5" height="12" rx="1" />
      <path d="m1.5 8.5 3 3m0-3-3 3m14-3 3 3m0-3-3 3" />
    </svg>
  ),
  CloseRight: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <rect x="3" y="4" width="6" height="12" rx="1" />
      <path d="m12.5 7.5 5 5m0-5-5 5" />
    </svg>
  ),
  MoveToWindow: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <rect x="2.5" y="7.5" width="10" height="9" rx="1.5" />
      <path d="M7.5 5.5V5A1.5 1.5 0 0 1 9 3.5h7A1.5 1.5 0 0 1 17.5 5v6a1.5 1.5 0 0 1-1.5 1.5h-1.5" />
    </svg>
  ),
  Collapse: ({ size = 17, expand = false, ...p }: P & { expand?: boolean }) => (
    <svg {...base(size)} strokeWidth={1.6} aria-hidden="true" {...p}>
      <path d={expand ? "m5 8 5-5 5 5M5 12l5 5 5-5" : "m5 3 5 5 5-5M5 17l5-5 5 5"} />
    </svg>
  ),
  DoubleChevronLeft: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <path d="M10 5.5 5.5 10 10 14.5M15 5.5 10.5 10 15 14.5" />
    </svg>
  ),
  Menu: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <path d="M3.5 5.5h13M3.5 10h13M3.5 14.5h13" />
    </svg>
  ),
  Settings: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <circle cx="10" cy="10" r="2.5" />
      <path d="M8.5 2.75h3l.5 2.1 1.5.87 2.08-.62 1.5 2.6-1.58 1.48v1.64l1.58 1.48-1.5 2.6-2.08-.62-1.5.87-.5 2.1h-3l-.5-2.1-1.5-.87-2.08.62-1.5-2.6L4.5 10.82V9.18L2.92 7.7l1.5-2.6 2.08.62L8 4.85Z" />
    </svg>
  ),
  Link: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <path d="M8.5 11.5a3 3 0 0 0 4.25 0l2.5-2.5a3 3 0 0 0-4.25-4.25l-.75.75M11.5 8.5a3 3 0 0 0-4.25 0l-2.5 2.5a3 3 0 0 0 4.25 4.25l.75-.75" />
    </svg>
  ),
  Globe: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <circle cx="10" cy="10" r="7" />
      <path d="M3 10h14M10 3c1.9 2 2.9 4.3 2.9 7s-1 5-2.9 7c-1.9-2-2.9-4.3-2.9-7s1-5 2.9-7Z" />
    </svg>
  ),
  Copy: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <rect x="6.5" y="6.5" width="10" height="10" rx="1.25" />
      <path d="M13.5 6.5V4.25a.75.75 0 0 0-.75-.75h-8.5a.75.75 0 0 0-.75.75v8.5a.75.75 0 0 0 .75.75H6.5" />
    </svg>
  ),
  Edit: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <path d="m12.5 4 3.5 3.5-8.75 8.75H3.75v-3.5Z" />
    </svg>
  ),
  Move: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <path d="M4 10h11M11.5 6.5 15 10l-3.5 3.5" />
    </svg>
  ),
  Restore: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <path d="M4.5 8.5A6 6 0 1 1 4 12M4.5 4.5v4h4" />
    </svg>
  ),
  Lock: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <rect x="4.5" y="9" width="11" height="8" rx="1.25" />
      <path d="M7 9V6.75a3 3 0 0 1 6 0V9" />
    </svg>
  ),
  Info: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <circle cx="10" cy="10" r="7.75" />
      <path d="M10 9.25v4M10 6.5v.1" />
    </svg>
  ),
  Download: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <path d="M10 3.5v9M6.5 9.25 10 12.75l3.5-3.5M4 16.5h12" />
    </svg>
  ),
  Desktop: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <rect x="2" y="3" width="16" height="11" rx="1.75" />
      <path d="M10 14v3M6.5 17h7" />
    </svg>
  ),
  Server: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <rect x="2" y="2.5" width="16" height="6" rx="1.5" />
      <rect x="2" y="11.5" width="16" height="6" rx="1.5" />
      <path d="M5 5.5h.5M5 14.5h.5" />
    </svg>
  ),
  CircleCheck: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <circle cx="10" cy="10" r="8" />
      <path d="m6.5 10 2.4 2.4 4.6-4.8" />
    </svg>
  ),
  Image: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <rect x="3" y="4" width="14" height="12" rx="1.25" />
      <circle cx="7.5" cy="8.25" r="1.25" />
      <path d="m3.5 14 4-4 3 3 2-2 4 4" />
    </svg>
  ),
  Smile: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <circle cx="10" cy="10" r="6.75" />
      <path d="M7.25 11.75a3.25 3.25 0 0 0 5.5 0" />
      <circle cx="7.75" cy="8.25" r=".5" fill="currentColor" />
      <circle cx="12.25" cy="8.25" r=".5" fill="currentColor" />
    </svg>
  ),
  Clock: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <circle cx="10" cy="10" r="6.75" />
      <path d="M10 6.25V10l2.5 1.75" />
    </svg>
  ),
  Close: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <path d="m5.5 5.5 9 9M14.5 5.5l-9 9" />
    </svg>
  ),
  Logout: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <path d="M8 4H4.75a.75.75 0 0 0-.75.75v10.5c0 .41.34.75.75.75H8M12.5 6.5 16 10l-3.5 3.5M16 10H8" />
    </svg>
  ),
  Sun: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <circle cx="10" cy="10" r="3.25" />
      <path d="M10 2.75v1.5M10 15.75v1.5M2.75 10h1.5M15.75 10h1.5M4.9 4.9l1.05 1.05M14.05 14.05l1.05 1.05M4.9 15.1l1.05-1.05M14.05 5.95l1.05-1.05" />
    </svg>
  ),
  SidebarToggle: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <rect x="3" y="4" width="14" height="12" rx="2" />
      <path d="M8 4v12" />
    </svg>
  ),
  Arrow: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <path d="M12.5 5.5 8 10l4.5 4.5" />
    </svg>
  ),
  Bell: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <path d="M5 8.75a5 5 0 0 1 10 0v3.25l1.5 2.5h-13L5 12V8.75ZM8.25 16.5a1.75 1.75 0 0 0 3.5 0" />
    </svg>
  ),
  Cursor: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <path d="M5 3.5 15.5 9l-4.75 1.25L8.5 15z" />
    </svg>
  ),
  Help: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <circle cx="10" cy="10" r="7.25" />
      <path d="M7.9 8a2.15 2.15 0 0 1 4.2.55c0 1.45-2.1 1.8-2.1 3.05" />
      <circle cx="10" cy="14.25" r=".4" fill="currentColor" />
    </svg>
  ),
  Keyboard: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <rect x="2.5" y="5" width="15" height="10" rx="1.5" />
      <path d="M5.5 8h.01M8.5 8h.01M11.5 8h.01M14.5 8h.01M5.5 11h.01M14.5 11h.01M8 11.5h4" />
    </svg>
  ),
  Turn: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <path d="M4 7.5h10.5L12 5M16 12.5H5.5L8 15" />
    </svg>
  ),
  MatchCase: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <path d="M2.5 14.5 6.25 5.5 10 14.5M3.9 11.5h4.7" />
      <circle cx="14" cy="12.25" r="2.25" />
      <path d="M16.25 9.5v5" />
    </svg>
  ),
  WholeWord: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <circle cx="6.5" cy="10" r="2" />
      <path d="M8.5 8v4M11.5 5v7" />
      <circle cx="13.5" cy="10" r="2" />
      <path d="M2.5 13.5v2h15v-2" />
    </svg>
  ),
  Color: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p}>
      <path d="M6 15.5 10 4.5l4 11M7.4 11.75h5.2" />
    </svg>
  ),
};

export function PageIcon({ icon, kind, size = 16 }: { icon: string | null | undefined; kind?: string; size?: number }) {
  if (icon) {
    if (icon.startsWith("/") || icon.startsWith("http")) {
      return <img className="lit-icon-img" src={icon} width={size} height={size} alt="" />;
    }
    return (
      <span className="lit-emoji" style={{ fontSize: size, lineHeight: 1 }}>
        {icon}
      </span>
    );
  }
  return kind === "database" ? <I.Database size={size + 2} /> : <I.Page size={size + 2} />;
}
