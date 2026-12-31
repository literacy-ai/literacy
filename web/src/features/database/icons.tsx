// Icons used by database views (property types, view layouts, toolbar).
import type { ReactNode, SVGProps } from "react";
import type { PropType, ViewType } from "../../../../shared/types";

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
const mk = (d: ReactNode) => ({ size, ...p }: P) => (
  <svg {...base(size)} {...p}>
    {d}
  </svg>
);

export const DI = {
  // The title property: a capital and a small "a", in strokes like the other icons.
  Title: mk(<path d="M1.5 15.5 5.5 4.5l4 11M3 11.5h5M18 8.5v7M12.8 12a2.6 3.5 0 1 0 5.2 0 2.6 3.5 0 1 0-5.2 0" />),
  Text: mk(<path d="M4 5h12M4 9h12M4 13h12M4 17h7" />),
  Number: mk(<path d="M7.5 3.5 6 16.5M14 3.5l-1.5 13M3.5 7.5h13M3 12.5h13" />),
  Select: mk(
    <>
      <circle cx="10" cy="10" r="6.75" />
      <path d="m7.25 8.75 2.75 2.75 2.75-2.75" />
    </>,
  ),
  MultiSelect: mk(<path d="M7.5 5.5h9M7.5 10h9M7.5 14.5h9M3.5 5.5h.5M3.5 10h.5M3.5 14.5h.5" />),
  Status: mk(
    <>
      <path d="M10 3.25a6.75 6.75 0 1 1-6.75 6.75" strokeDasharray="2 2.2" />
      <path d="M10 3.25a6.75 6.75 0 0 0-6.75 6.75" />
      <circle cx="10" cy="10" r="2.5" fill="currentColor" stroke="none" />
    </>,
  ),
  Date: mk(
    <>
      <rect x="3.25" y="4.25" width="13.5" height="12.5" rx="1.5" />
      <path d="M3.25 8h13.5M7 2.75v3M13 2.75v3" />
    </>,
  ),
  /** An alarm clock: a date with a reminder. */
  Alarm: mk(
    <>
      <circle cx="10" cy="11" r="5.75" />
      <path d="M10 8v3l2 1.25M3.5 5.25l2.25-2M16.5 5.25l-2.25-2M6 16.25l-1 1.25M14 16.25l1 1.25" />
    </>,
  ),
  /** Two curved arrows: a due date that repeats. */
  Repeat: mk(
    <>
      <path d="M4.25 9.25V8.5a3 3 0 0 1 3-3h8.5M13.25 3l2.5 2.5-2.5 2.5" />
      <path d="M15.75 10.75v.75a3 3 0 0 1-3 3h-8.5M6.75 17l-2.5-2.5 2.5-2.5" />
    </>,
  ),
  Checkbox: mk(
    <>
      <rect x="3.5" y="3.5" width="13" height="13" rx="2.5" />
      <path d="m6.75 10.25 2.25 2.25 4.25-4.75" />
    </>,
  ),
  Url: mk(
    <path d="M8.5 11.5a3 3 0 0 0 4.25 0l2.5-2.5a3 3 0 0 0-4.25-4.25l-.75.75M11.5 8.5a3 3 0 0 0-4.25 0l-2.5 2.5a3 3 0 0 0 4.25 4.25l.75-.75" />,
  ),
  Email: mk(
    <>
      <circle cx="10" cy="10" r="2.75" />
      <path d="M12.75 10v1.25a2 2 0 0 0 4 0V10a6.75 6.75 0 1 0-2.5 5.25" />
    </>,
  ),
  Phone: mk(
    <path d="M6.75 3.5H4.5a1 1 0 0 0-1 1.1 12.5 12.5 0 0 0 11.9 11.9 1 1 0 0 0 1.1-1v-2.25a1 1 0 0 0-.75-.97l-2.4-.6a1 1 0 0 0-.95.27l-.95.95A9 9 0 0 1 7.6 8.95l.95-.95a1 1 0 0 0 .27-.95l-.6-2.4a1 1 0 0 0-.97-.75Z" />,
  ),
  Person: mk(
    <>
      <circle cx="10" cy="7" r="3.25" />
      <path d="M3.75 16.5a6.25 6.25 0 0 1 12.5 0" />
    </>,
  ),
  Relation: mk(<path d="M7 13 13.5 6.5M8.5 6.5h5v5M5 4.5h-.5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V15" />),
  CreatedTime: mk(
    <>
      <circle cx="10" cy="10" r="6.75" />
      <path d="M10 6.25V10l2.5 1.75" />
    </>,
  ),
  CreatedBy: mk(
    <>
      <circle cx="10" cy="10" r="6.75" />
      <circle cx="10" cy="8.5" r="2.25" />
      <path d="M6 14.75a4.75 4.75 0 0 1 8 0" />
    </>,
  ),
  // views
  Table: mk(
    <>
      <rect x="3" y="3.5" width="14" height="13" rx="1.5" />
      <path d="M3 7.75h14M3 12.25h14M8 7.75v8.75" />
    </>,
  ),
  Board: mk(
    <>
      <rect x="3" y="3.5" width="4" height="13" rx="1" />
      <rect x="8.5" y="3.5" width="4" height="9" rx="1" />
      <rect x="14" y="3.5" width="3" height="6" rx="1" />
    </>,
  ),
  List: mk(<path d="M7 5.5h9.5M7 10h9.5M7 14.5h9.5M3.5 5.5h.5M3.5 10h.5M3.5 14.5h.5" />),
  Calendar: mk(
    <>
      <rect x="3.25" y="4.25" width="13.5" height="12.5" rx="1.5" />
      <path d="M3.25 8h13.5M7 2.75v3M13 2.75v3M6.5 11h1M9.5 11h1M12.5 11h1M6.5 13.75h1M9.5 13.75h1" />
    </>,
  ),
  Gallery: mk(
    <>
      <rect x="3" y="3" width="6" height="6" rx="1" />
      <rect x="11" y="3" width="6" height="6" rx="1" />
      <rect x="3" y="11" width="6" height="6" rx="1" />
      <rect x="11" y="11" width="6" height="6" rx="1" />
    </>,
  ),
  // toolbar & misc
  Filter: mk(<path d="M3.5 5h13M6 10h8M8.5 15h3" />),
  Sort: mk(<path d="M6.5 3.75v12.5M3.75 13.5l2.75 2.75 2.75-2.75M13.5 16.25V3.75M10.75 6.5l2.75-2.75 2.75 2.75" />),
  ArrowUp: mk(<path d="M10 16V4M5.5 8.5 10 4l4.5 4.5" />),
  ArrowDown: mk(<path d="M10 4v12M5.5 11.5 10 16l4.5-4.5" />),
  EyeOff: mk(
    <>
      <path d="M3 3l14 14M8.2 5.3A7.6 7.6 0 0 1 10 5c4.5 0 7 5 7 5a12 12 0 0 1-2.1 2.8M5.4 6.6A12 12 0 0 0 3 10s2.5 5 7 5a7 7 0 0 0 3.2-.8" />
      <path d="M8.6 8.6a2 2 0 0 0 2.8 2.8" />
    </>,
  ),
  Eye: mk(
    <>
      <path d="M3 10s2.5-5 7-5 7 5 7 5-2.5 5-7 5-7-5-7-5Z" />
      <circle cx="10" cy="10" r="2" />
    </>,
  ),
  Handle: ({ size, ...p }: P) => (
    <svg {...base(size)} {...p} fill="currentColor" stroke="none">
      <circle cx="7.5" cy="5" r="1.25" />
      <circle cx="12.5" cy="5" r="1.25" />
      <circle cx="7.5" cy="10" r="1.25" />
      <circle cx="12.5" cy="10" r="1.25" />
      <circle cx="7.5" cy="15" r="1.25" />
      <circle cx="12.5" cy="15" r="1.25" />
    </svg>
  ),
  Open: mk(<path d="M11.5 3.5h5v5M16.5 3.5 10 10M8.5 4.5h-4a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1v-4" />),
  Check: mk(<path d="m4.5 10.5 3.5 3.5 7.5-8" />),
  Layout: mk(
    <>
      <rect x="3" y="3.5" width="14" height="13" rx="1.5" />
      <path d="M8 3.5v13" />
    </>,
  ),
  Group: mk(
    <>
      <rect x="3" y="3.5" width="14" height="5" rx="1" />
      <rect x="3" y="11.5" width="14" height="5" rx="1" />
    </>,
  ),
  DoubleChevronRight: mk(<path d="M10 5.5 14.5 10 10 14.5M5 5.5 9.5 10 5 14.5" />),
  Expand: mk(<path d="M11.5 3.5h5v5M16.5 3.5l-5 5M8.5 16.5h-5v-5M3.5 16.5l5-5" />),
  ChevronLeft: mk(<path d="M12 5.5 7.5 10l4.5 4.5" />),
  ChevronRight: mk(<path d="M8 5.5 12.5 10 8 14.5" />),
  Duplicate: mk(
    <>
      <rect x="6.5" y="6.5" width="10" height="10" rx="1.25" />
      <path d="M13.5 6.5V4.25a.75.75 0 0 0-.75-.75h-8.5a.75.75 0 0 0-.75.75v8.5a.75.75 0 0 0 .75.75H6.5" />
    </>,
  ),
  Template: mk(
    <>
      <rect x="3.5" y="3.5" width="13" height="13" rx="1.5" />
      <path d="M3.5 7.5h13M7.5 7.5v9" />
    </>,
  ),
  /** Edit property: sliders. */
  Sliders: mk(<path d="M3.5 6h6M13.5 6h3M3.5 14h3M10.5 14h6M11.5 4v4M8.5 12v4" />),
  /** Calculate: a sigma. */
  Sigma: mk(<path d="M15 4.5H5.5l5 5.5-5 5.5H15" />),
  /** Freeze up to column: a pin. */
  Pin: mk(<path d="M7.5 3.5h5M8.5 3.5v5l-2.5 3h8l-2.5-3v-5M10 11.5v5" />),
  /** Wrap text. */
  Wrap: mk(<path d="M3.5 5.5h13M3.5 10h10.5a2.5 2.5 0 0 1 0 5H11m1.5-1.75L10.75 15l1.75 1.75M3.5 14.5h4" />),
  InsertLeft: mk(<path d="M9.5 3.5h7v13h-7M3.5 10h7M6 7.5 3.5 10 6 12.5" />),
  InsertRight: mk(<path d="M10.5 3.5h-7v13h7M16.5 10h-7M14 7.5l2.5 2.5-2.5 2.5" />),
  ArrowUpDown: mk(<path d="M7 16.5v-13M4.25 6.25 7 3.5l2.75 2.75M13 3.5v13M10.25 13.75 13 16.5l2.75-2.75" />),
};

export function PropIcon({ type, title, size = 16 }: { type: PropType; title?: boolean; size?: number }) {
  if (title) return <DI.Title size={size} />;
  const C = {
    text: DI.Text,
    number: DI.Number,
    select: DI.Select,
    multi_select: DI.MultiSelect,
    status: DI.Status,
    date: DI.Date,
    checkbox: DI.Checkbox,
    url: DI.Url,
    email: DI.Email,
    phone: DI.Phone,
    person: DI.Person,
    relation: DI.Relation,
    created_time: DI.CreatedTime,
    last_edited_time: DI.CreatedTime,
    created_by: DI.CreatedBy,
    last_edited_by: DI.CreatedBy,
  }[type];
  return <C size={size} />;
}

export function ViewIcon({ type, size = 16 }: { type: ViewType; size?: number }) {
  const C = { table: DI.Table, board: DI.Board, list: DI.List, calendar: DI.Calendar, gallery: DI.Gallery }[type];
  return <C size={size} />;
}

export const VIEW_TYPES: ViewType[] = ["table", "board", "list", "calendar", "gallery"];
export const VIEW_LABEL: Record<ViewType, string> = {
  table: "Table",
  board: "Board",
  list: "List",
  calendar: "Calendar",
  gallery: "Gallery",
};
