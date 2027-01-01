// Shared contract between server and web. Keep in sync on both sides.
import type { Reminder } from "./reminders.ts";
import type { Repeat, TaskSettings } from "./tasks.ts";

export type User = {
  id: string;
  email: string;
  name: string;
  avatar: string | null;
  color: string;
};

export type PageKind = "page" | "database";

export type Page = {
  id: string;
  parentId: string | null;
  kind: PageKind;
  /** Set when this page is a row of a database. Equal to parentId in that case. */
  databaseId: string | null;
  title: string;
  icon: string | null;
  cover: string | null;
  /** Row property values, keyed by PropertyDef.id. Only used for database rows. */
  props: Record<string, PropValue>;
  isTemplate: boolean;
  isPrivate: boolean;
  fullWidth: boolean;
  smallText: boolean;
  font: "default" | "serif" | "mono";
  /** Locked pages can't be edited in the app until unlocked. */
  locked: boolean;
  position: number;
  createdBy: string | null;
  updatedBy: string | null;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
  /** The workspace the page belongs to (every page belongs to exactly one). */
  workspaceId?: string;
};

/** Per-page access, from most to least: share and delete / edit / comment / read only. */
export type AccessLevel = "full" | "edit" | "comment" | "view";

/**
 * Per-user settings that follow a person to every device and browser. Every key is optional:
 * a missing key means the default.
 */
export type UserSettings = {
  /** Sidebar sections top to bottom, by id ("favorites", "shared", "private", "workspace", "recents"). */
  sidebarSections?: string[];
  /** Hiding sections leaves their order and contents intact. */
  hiddenSidebarSections?: string[];
  /** Calendars and date pickers start the week on Monday (default: Sunday). */
  startWeekOnMonday?: boolean;
  /** Personal display choices only. Explicit database formats take precedence. */
  dateFormat?: Exclude<DateFormat, "relative">;
  numberStyle?: "plain" | "commas" | "spaces";
  /** An IANA time zone picked by hand. Missing: follow the device ("Set timezone automatically"). */
  timezone?: string;
  /** What "/" opens after loading the app: the last visited page (default) or an empty workspace. */
  startPage?: "last" | "empty";
  /** In-app (Inbox) notifications by kind. A missing kind is on. */
  notifications?: NotificationPrefs;
  /** false: others don't see when this person viewed a page, and no views of theirs are kept. Missing: shown. */
  showPageViews?: boolean;
};

/** Someone who opened a page, and when they last did (GET /api/pages/:id/views). */
export type PageViewer = { user: User; at: number };

/** The kinds of Inbox notifications a person can turn off in Settings > Notifications. */
export type NotificationKind = "mentions" | "comments" | "assignments" | "invites";
export type NotificationPrefs = Partial<Record<NotificationKind, boolean>>;

/** Lightweight node for the sidebar tree. */
export type TreeNode = Pick<
  Page,
  "id" | "parentId" | "kind" | "title" | "icon" | "isPrivate" | "isTemplate" | "position"
> & {
  hasChildren: boolean;
  /** The signed-in user's access to this page. */
  level?: AccessLevel;
  /** Last edit, for ranking Cmd+K's instant title matches like the server does. */
  updatedAt?: number;
  /** Who made the last edit, shown by Cmd+K's instant title matches. Missing when unknown. */
  updatedBy?: string;
  // How the page looks, so it can be drawn before its details arrive. Missing means the default.
  cover?: string | null;
  locked?: boolean;
  font?: Page["font"];
  fullWidth?: boolean;
  smallText?: boolean;
  /** Set on pages the sidebar shows at the top of a section (top-level pages, and pages shared on their own). */
  section?: "workspace" | "private" | "shared";
};

export type PropType =
  | "text"
  | "number"
  | "select"
  | "multi_select"
  | "status"
  | "date"
  | "checkbox"
  | "url"
  | "email"
  | "phone"
  | "person"
  | "relation"
  | "created_time"
  | "last_edited_time"
  | "created_by"
  | "last_edited_by";

export type SelectColor =
  | "default"
  | "gray"
  | "brown"
  | "orange"
  | "yellow"
  | "green"
  | "blue"
  | "purple"
  | "pink"
  | "red";

/** Status options belong to one of three groups. */
export type StatusGroup = "todo" | "in_progress" | "complete";

export type SelectOption = {
  id: string;
  name: string;
  color: SelectColor;
  /** Status properties only. Missing: guessed from the name, see statusGroupOf in dbModel. */
  group?: StatusGroup;
};

/** Number formats (Number, Number with commas, Percent, then currencies). */
export type NumberFormat =
  | "number"
  | "number_with_commas"
  | "percent"
  | "dollar"
  | "canadian_dollar"
  | "singapore_dollar"
  | "euro"
  | "pound"
  | "yen"
  | "ruble"
  | "rupee"
  | "won"
  | "yuan"
  | "real"
  | "lira"
  | "rupiah"
  | "franc"
  | "hong_kong_dollar"
  | "new_zealand_dollar"
  | "krona"
  | "norwegian_krone"
  | "mexican_peso"
  | "rand"
  | "new_taiwan_dollar"
  | "danish_krone"
  | "zloty"
  | "baht"
  | "forint"
  | "koruna"
  | "shekel"
  | "chilean_peso"
  | "philippine_peso"
  | "dirham"
  | "colombian_peso"
  | "riyal"
  | "ringgit"
  | "leu"
  | "argentine_peso"
  | "uruguayan_peso"
  | "peruvian_sol";

/** Date formats: Full date, Month/Day/Year, Day/Month/Year, Year/Month/Day, Relative. */
export type DateFormat = "full" | "mdy" | "dmy" | "ymd" | "relative";
export type TimeFormat = "12" | "24";

/** Row page: Always show / Hide when empty / Always hide (saved for every page of the database). */
export type PropVisibility = "show" | "hide_empty" | "hide";

export type PropertyDef = {
  id: string;
  name: string;
  type: PropType;
  /** For select / multi_select / status */
  options?: SelectOption[];
  /** Where the "No ..." group goes among the options when grouping in manual order. Missing: first. */
  emptyGroupIndex?: number;
  /** For number */
  numberFormat?: NumberFormat;
  /** For number: fixed decimal places (0-8); missing means as many as needed. */
  decimals?: number;
  /** For relation: id of the target database page */
  relationDatabaseId?: string;
  /** Person and relation properties can allow at most one selection. */
  limitOne?: boolean;
  /** For date, created_time, last_edited_time. Missing: "full" and "12". */
  dateFormat?: DateFormat;
  timeFormat?: TimeFormat;
  /** On the row page. Missing: "show". */
  visibility?: PropVisibility;
  /** Keep this property above the other properties on every row page. */
  pinned?: boolean;
};

/**
 * Value shapes by type:
 * text/url/email/phone: string
 * number: number | null
 * select/status: option id | null
 * multi_select: option id[]
 * date: { start: string (ISO date or datetime); end?: string; reminder?, tz?, by?, repeat? } | null
 *   (reminder: see shared/reminders.ts; tz: the zone it was set in; by: who is reminded, set by the server;
 *   repeat: how the Due date of a task database repeats, see shared/tasks.ts)
 * checkbox: boolean
 * person: user id[]
 * relation: page id[]
 * created_time/last_edited_time/created_by/last_edited_by: computed, not stored
 */
export type PropValue =
  | string
  | number
  | boolean
  | null
  | string[]
  | { start: string; end?: string; reminder?: Exclude<Reminder, "">; tz?: string; by?: string; repeat?: Repeat };

/** The title column of every database has this fixed property id. */
export const TITLE_PROP_ID = "title";

export type FilterOp =
  | "is"
  | "is_not"
  | "contains"
  | "does_not_contain"
  | "starts_with"
  | "ends_with"
  | "is_empty"
  | "is_not_empty"
  | "gt"
  | "lt"
  | "gte"
  | "lte"
  | "before"
  | "after"
  | "on_or_before"
  | "on_or_after"
  | "between"
  | "relative"
  /** Checkbox aliases for "is" true / false. The app writes "is" / "is_not" with a boolean value. */
  | "is_checked"
  | "is_not_checked";

/**
 * `value` by property type:
 * select/status/multi_select/person/relation: an id, or several ids (any of them); person also "me"
 * date: "YYYY-MM-DD" or a relative day ("today", "tomorrow", "yesterday", "one_week_ago",
 *   "one_week_from_now", "one_month_ago", "one_month_from_now"); "between": { start, end } of those;
 *   "relative": "past:N:unit" / "next:N:unit" / "this:1:unit" with unit day / week / month / year
 * checkbox: true (Checked) or false (Unchecked)
 */
export type ViewFilter = { propId: string; op: FilterOp; value?: PropValue };
/** Advanced filter: rules joined by And / Or, with groups nested up to 3 levels deep. */
export type FilterGroup = { op: "and" | "or"; items: (ViewFilter | FilterGroup)[] };
export type ViewSort = { propId: string; dir: "asc" | "desc" };

export type ViewType = "table" | "board" | "list" | "calendar" | "gallery";

/** A column's calculation in the table footer (and a board group's count). */
export type CalcFn =
  | "none"
  | "count_all"
  | "count_values"
  | "count_unique"
  | "count_empty"
  | "count_not_empty"
  | "percent_empty"
  | "percent_not_empty"
  | "sum"
  | "average"
  | "median"
  | "min"
  | "max"
  | "range"
  | "earliest"
  | "latest"
  | "date_range"
  | "checked"
  | "unchecked"
  | "percent_checked"
  | "percent_unchecked";

/** Conditional color: rows (or one property's cells) matching a filter get a color. */
export type ColorRule = { id: string; filter: ViewFilter; color: SelectColor; apply: "row" | "property" };

/** Board grouping of a date property. */
export type DateGrouping = "relative" | "day" | "week" | "month" | "year";

export type DatabaseView = {
  id: string;
  name: string;
  type: ViewType;
  filters: ViewFilter[];
  sorts: ViewSort[];
  /** Property used for board columns or table and list sections. */
  groupBy?: string;
  /** calendar: date property */
  dateProp?: string;
  /** property ids hidden in this view */
  hidden: string[];
  /** table: column widths in px by property id */
  widths: Record<string, number>;
  /** property order in this view (ids). Missing ids go at the end. */
  order: string[];

  // ---- Optional settings. Omitted values use the view defaults.
  /** Tabs show both the layout icon and view name unless one is hidden. */
  tabDisplay?: "icon" | "text";
  /** Footer calculation per property id. */
  calcs?: Record<string, CalcFn>;
  /** table: columns up to and including this property stay put while scrolling sideways. */
  freezeTo?: string;
  /** table: property ids whose cells wrap. */
  wrap?: string[];
  /** table: wrap every column. board/gallery: wrap all properties. */
  wrapAll?: boolean;
  /** table: vertical lines between columns (default on). */
  verticalLines?: boolean;
  /** Show page icons next to titles (default on). */
  showIcon?: boolean;
  /** board/gallery: what the top of a card shows (gallery default "cover", board default "none"). */
  cardPreview?: "none" | "cover";
  /** board/gallery card size (default "medium"). */
  cardSize?: "small" | "medium" | "large";
  /** board/gallery: fit the preview image instead of cropping it. */
  fitImage?: boolean;
  /** board: tint columns with their option color (default on). */
  colorColumns?: boolean;
  /** Hide groups with no rows. */
  hideEmptyGroups?: boolean;
  /** Order of groups (default "manual": groupOrder, else the natural order; "alphabetical" is A to Z, "reverse" Z to A). */
  groupSort?: "manual" | "alphabetical" | "reverse";
  /** Group keys that are hidden ("" is the "No ..." group). */
  hiddenGroups?: string[];
  /**
   * This view's manual order of groups, by key ("" is the "No ..." group), saved by dragging them.
   * Groups it doesn't list follow in their natural order. Missing: the natural order.
   */
  groupOrder?: string[];
  /** How a date property groups. */
  dateGrouping?: DateGrouping;
  /** board: what each group heading counts. Missing: count all. */
  groupCalc?: { propId: string; fn: CalcFn };
  /** calendar: month or week (default month). */
  calendarMode?: "month" | "week";
  /** calendar: show Saturday and Sunday (default on). */
  showWeekends?: boolean;
  /** calendar: weeks start on Monday (default Sunday). */
  weekStartsMonday?: boolean;
  /** board/list/gallery: items shown before "Load more" (default 50 for board/list/gallery). */
  loadLimit?: 10 | 25 | 50 | 100;
  /** Where a page of this view opens: side peek (default), center peek or the full page. */
  openIn?: "side" | "center" | "full";
  /** The template "New" uses in this view (a template page id). Missing: an empty page. */
  defaultTemplate?: string;
  /** Conditional color rules, first match wins. */
  colors?: ColorRule[];
  /** Advanced filter: rows must also pass this group (simple filters still all apply). */
  advanced?: FilterGroup;
  /** Shared rules for individual linked blocks. Stored with the protected source. */
  linked?: Record<string, LinkedRules>;
};

export type LinkedRules = Pick<DatabaseView, "filters" | "advanced" | "sorts" | "groupBy" | "groupSort" | "hiddenGroups" | "groupOrder" | "hideEmptyGroups" | "dateGrouping">;

export type DatabaseSchema = {
  pageId: string;
  properties: PropertyDef[]; // always includes the title property first
  views: DatabaseView[];
  /** Task database setting (shared/tasks.ts). Missing: never set up. */
  tasks?: TaskSettings;
};

/** Server -> client realtime invalidation messages on /events */
export type EventMessage =
  /** The sidebar tree changed. workspaceId: only people in that workspace are told. */
  | { type: "tree"; workspaceId?: string }
  | { type: "page"; id: string }
  | { type: "database"; id: string } // schema/views changed, or rows changed in a way not sent as "rows"
  /** Rows created, edited or deleted (deletedAt set): the full rows as the server now has them. */
  | { type: "rows"; databaseId: string; rows: Page[] }
  | { type: "favorites"; userId: string }
  | { type: "presence"; pageId: string; users: User[] }
  /** Access to a page was granted to one person (sent only to them). userId is null for an email with no account yet. */
  | { type: "shared"; pageId: string; userId: string | null; email: string; level: AccessLevel; by: string }
  /** Sharing changed somewhere (no details): clients refresh access levels, Share menus and recents. */
  | { type: "access"; workspaceId?: string }
  /** The user's list of workspaces changed: joined, left, removed, renamed or a new role (sent only to them). */
  | { type: "workspaces"; userId: string }
  | { type: "workspace-invitations"; userId: string }
  /** The user's inbox changed: a new notification, or some were read or archived (sent only to them). */
  | { type: "inbox"; userId: string }
  /**
   * Something new in the user's Inbox while they aren't looking at Literacy (sent only to them): open
   * windows show it as a system notification (the desktop apps, and browsers without push).
   */
  | { type: "notify"; userId: string; message: PushMessage }
  /** The user's settings changed, e.g. on another device (sent only to them). */
  | { type: "settings"; userId: string }
  /** The user opened a page (in any tab or device, or through the API): their recent list changed. */
  | { type: "recent"; userId: string; id: string };

export type SearchResult = {
  id: string;
  title: string;
  icon: string | null;
  kind: PageKind;
  path: string; // breadcrumb text like "Parent / Child"
  snippet: string;
  updatedAt: number;
  /** A page or database row template (only set when true). */
  isTemplate?: true;
  /** Who last edited it (a user id; its name comes from the people the app already has). */
  updatedBy?: string | null;
};

export type WorkspaceRole = "owner" | "member" | "guest";

/** A workspace as one user sees it (switcher, settings). */
export type WorkspaceSummary = {
  id: string;
  name: string;
  /** One letter or emoji shown in the workspace's square. null: the first letter of the name. */
  icon: string | null;
  role: WorkspaceRole;
  /** Owners and members (guests not counted). */
  members: number;
  /** Unread Inbox notifications in this workspace. */
  unread: number;
  /** Members see who viewed a page and when (owners can turn it off). */
  pageViews: boolean;
  /** Members may publish pages to the web. null: this server does not publish. */
  publishing: boolean | null;
};

export type WorkspaceMember = {
  id: string;
  name: string;
  email: string;
  avatar: string | null;
  color: string;
  role: WorkspaceRole;
  you: boolean;
};

export type WorkspaceInvite = { email: string; role: WorkspaceRole; invitedBy: string | null; createdAt: number };

/** Pending invitations for the signed-in account, independent of the active workspace. */
export type IncomingWorkspaceInvite = {
  id: string;
  workspaceId: string;
  name: string;
  role: WorkspaceRole;
  invitedBy: string | null;
};

/** GET /api/workspaces/:id/members */
export type WorkspaceMembers = {
  members: WorkspaceMember[];
  invites: WorkspaceInvite[];
  /** Workspace owners may invite, change roles and remove people. */
  canManage: boolean;
};

/**
 * A push notification as the service worker gets it (web/public/sw.js): the system notification's
 * text, and what a click opens.
 */
export type PushMessage = {
  title: string;
  body: string;
  /** Notifications with the same tag replace each other on screen (one per page). */
  tag: string;
  open?: { id: string; pageId: string; blockId: string | null; threadId: string | null };
};
