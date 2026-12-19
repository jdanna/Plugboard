/** API types. Response shapes come from the server's response models (app/src/models.ts) through the generated
 *  api-types.ts (`scripts/dev.sh gen-types`); this file re-exports them under their usual names, narrowing what the
 *  server leaves open (configs, settings, literal unions). */
import type { StoredAppearance } from "../theme/schemes";
import type { components } from "./api-types";

type S = components["schemas"];

export type Json = string | number | boolean | null | Json[] | { [k: string]: Json };

/** `restricted`: the member only sees some boards/views (admin-managed access); members lists send it. */
/** `restricted`, `deactivated`: in member lists (`Member`). */
export interface User extends Omit<S["User"], "role"> { role?: Role; restricted?: boolean; deactivated?: boolean }
/** Workspace roles. Server-wide power is the separate `superadmin` flag on the account.
 *  What members and viewers see can be narrowed per person (Settings → Members → Access). */
export type Role = "admin" | "member" | "viewer";
export const ROLE_OPTIONS: { value: string; label: string }[] = [
  { value: "admin", label: "Admin" }, { value: "member", label: "Member" }, { value: "viewer", label: "Viewer" },
];
export const roleLabel = (role?: string | null) => ROLE_OPTIONS.find((r) => r.value === role)?.label ?? role ?? "";
/** Extra choice when adding or inviting someone: a viewer who starts with no board access. */
export const NO_ACCESS_VIEWER = "viewer:none";
export const ADD_ROLE_OPTIONS = [...ROLE_OPTIONS, { value: NO_ACCESS_VIEWER, label: "Viewer (no access)" }];
/** API fields for an ADD_ROLE_OPTIONS choice. */
export const addRole = (choice: string): { role: Role; no_access: boolean } =>
  choice === NO_ACCESS_VIEWER ? { role: "viewer", no_access: true } : { role: choice as Role, no_access: false };
/** Viewers are read-only. */
export const canEditRole = (role?: string | null) => role === "admin" || role === "member";
/** Admins manage a workspace's settings, members and webhooks. */
export const isAdmin = (role?: string | null) => role === "admin";
/** `link_previews`: chat apps' link previews show a linked row's or page's name (app/src/api/routes/unfurl.ts). */
export type Workspace = S["MeWorkspace"];
/** `superadmin`: runs the whole server (Server settings, creating workspaces). */
/** `appearance`: color mode and schemes (null until the user first changes them). */
export interface Me extends Omit<S["Me"], "user" | "appearance"> { user: User; appearance?: StoredAppearance | null }
export type Visibility = S["BoardSummary"]["visibility"];
export type HeaderStyle = "both" | "icon" | "text" | "none";
export const HEADER_STYLES: { value: HeaderStyle; label: string }[] = [
  { value: "both", label: "Icon and text" }, { value: "text", label: "Text only" }, { value: "icon", label: "Icon only" }, { value: "none", label: "None" },
];

/** `header`: what the column header shows. `icon`: a Material Design Icons name shown instead of the type icon.
 *  `summary`: the summary row's operations for the column and the one shown by default; `numeric` replaces them once some
 *  value is a number (columns whose values may or may not be numbers). */
export interface Field extends Omit<S["Field"], "config"> { config: Record<string, any> }
export type FieldSummary = S["FieldSummary"];

export type Group = S["Group"];
export interface ViewConfig {
  filters?: Filter[];
  sort?: { field_id: string; dir: "asc" | "desc" }[];
  /** How a table view orders every item's subitems (columns of the subitems board; sorted in the browser, `fields/sort.ts`). */
  subitem_sort?: { field_id: string; dir: "asc" | "desc" }[];
  hidden?: string[];
  /** Group ids shown collapsed in this view. */
  collapsed?: string[];
  /** Fixed-height groups in this view: group id (the board's id for the flattened list) → rows shown before it scrolls within itself. */
  heights?: Record<string, number>;
  kanban?: KanbanConfig;
  table?: TableConfig;
  calendar?: CalendarConfig;
  gantt?: GanttConfig;
  files?: FilesConfig;
}
/** Table layout, view only: `group_by` groups rows by a column's values instead of the board's groups, `flat` shows one list
 *  (and wins over `group_by`), `fill` sizes that list to the window (instead of a fixed height, `heights[board id]`),
 *  `striped` shades every other row. */
export interface TableConfig { group_by?: string; flat?: boolean; fill?: boolean; striped?: boolean }
/** NONE_COLUMN is the column for items with no value. Unset lists mean "all". */
/** `show_labels` (default true) shows each card field's name beside its value. */
/** `field_id` GROUPS_COLUMN: the columns are the board's groups instead of a column's options. A group then shows unless
 *  `hidden_columns` names it (so a new group shows), and `columns` holds only the order. */
export interface KanbanConfig { field_id?: string; columns?: string[]; hidden_columns?: string[]; card_fields?: string[]; show_labels?: boolean }
export const NONE_COLUMN = "__none";
export const GROUPS_COLUMN = "$groups";
/** A calendar view: `fields` are the date columns it shows items on (unset: the board's first), `period` how much at once. */
/** `subitem_fields`: date columns of the subitems board that show the items' subitems too (unset: no subitems). Details shown
 *  after an entry's name: `details` the item's columns on items, `subitem_details` the subitem's on subitems, and
 *  `subitem_item_details` their item's columns on subitems. */
export interface CalendarConfig {
  fields?: string[]; subitem_fields?: string[]; period?: "month" | "week" | "5_days" | "3_days";
  details?: string[]; subitem_details?: string[]; subitem_item_details?: string[] | null;
}
export type GanttScale = "day" | "week" | "month" | "quarter";
/** What moving an item does to those waiting for it: `push` later when they'd overlap (the default), `keep` their gap, `none`. */
export type GanttShift = "push" | "keep" | "none";
/** Which columns a Gantt reads: `fields` the date column bars run along (a cell's date or range), or a start and an end column
 *  (unset: the board's first date column); `depends` the connection column listing what each item waits for; `milestone` the
 *  checkbox column marking milestones; `color_by` the column whose options color bars (unset: the group's color). */
export interface GanttColumnIds { fields?: string[]; depends?: string | null; milestone?: string | null; color_by?: string | null }
/** A Gantt view: its columns, `group_by` a column to group rows by instead of the board's groups, `scale` how much time a screen holds. */
export interface GanttConfig extends GanttColumnIds { group_by?: string | null; scale?: GanttScale; shift?: GanttShift }
export type FilesLayout = "items" | "gallery" | "list";
export type FilesOrder = "item" | "name" | "newest" | "size" | "type";
/** A files view: `types` the kinds ("image") and extensions ("ext:pdf") it shows (none: all), `group_by` a column to group by
 *  instead of the board's groups (NONE_COLUMN: one list), `fit` whole pictures rather than filled tiles, `subitems` (default
 *  true) their files too, `empty_items` items without files too. */
export interface FilesConfig {
  layout?: FilesLayout; types?: string[]; order?: FilesOrder; size?: "s" | "m" | "l"; fit?: boolean; group_by?: string | null;
  subitems?: boolean; empty_items?: boolean;
}
export interface View extends Omit<S["View"], "config"> { config: ViewConfig }
/** `join` links a filter to the one before it (default "and"); AND binds tighter than OR. */
export interface Filter { field_id: string; op: string; value?: any; join?: "and" | "or" }

/** `visibility` "private" = only `created_by` sees it; inside a folder, the folder's setting applies. `summary`: summary row
 *  settings (hidden, and the calculation chosen per column id). */
export interface BoardSummary extends Omit<S["BoardSummary"], "summary"> { summary: { hidden?: boolean | null; fields?: Record<string, string> | null } }

export type Folder = S["Folder"];

/** What notebooks, panes and later page types share (boards have their own summary). */
type PageSummaryBase = S["PageSummary"];

export type NotebookSummary = PageSummaryBase;
export type PaneSummary = PageSummaryBase;
/** One thing in the trash (`GET /workspaces/{id}/trash`), and a page of them (`next`: the cursor for the following one). */
export type TrashItem = S["TrashItem"];
export type TrashPage = S["TrashPage"];
/** A pane: a layout of widgets the workspace shares (widgets/types.ts). `widgets` holds only those the reader can see. */
export type LayoutTab = S["LayoutTab"];
/** A widget layout, a pane's or a home's: its settings and the widgets the reader can see (widgets/types.ts). */
export interface Layout { widgets: any[]; layout_locked: boolean; fill_height: boolean; tabs: LayoutTab[] }
export interface Pane extends PaneSummary, Layout {}

/** What a notebook's {{row:…}}, {{board:…}}, {{notebook:…}}, {{pane:…}} and {{file:…}} tokens point at, as far as the reader
 *  can see. Ids missing here are gone or hidden from them. `board_id` is the top-level board (a subitem's parent board). Pages
 *  are keyed by their kind's `path` (layout/pageTypes.tsx). */
export type PageRef = S["PageRef"];
export type NotebookRefs = S["NotebookRefs"];

/** `version` goes up with every body change; saves send the version they started from and get 409 if it moved on. */
export type Notebook = S["Notebook"];

/** A starting point for a board's new items (or a subitems board's subitems), saved from one of its rows. */
export type Preset = S["Preset"];
/** A board with its columns (the subitems board, connected boards). */
export interface BoardWithFields extends BoardSummary { fields: Field[] }
/** `views_locked`: the member only has some views of this board, so they can't add, edit or delete views. */
export interface Board extends BoardWithFields, Omit<S["BoardDetail"], keyof BoardWithFields | "views" | "subitems_board" | "linked_boards"> {
  views: View[];
  subitems_board: (BoardWithFields & { presets: Preset[] }) | null;
  linked_boards: BoardWithFields[];
}

/** `values` by column id; `fields` by column name (`format=named`/`full`); `url` and `deleted` come with single rows. */
export interface Row extends Omit<S["Row"], "values" | "fields"> { values: Record<string, any>; fields?: Record<string, any> | null }

/** `total` counts every matching row; `rows` is the page at `offset` (at most `limit` rows). */
export interface RowsPage extends Omit<S["RowsPage"], "rows"> { rows: Row[] }
/** The ids `rows/query` would return, in its order, without their values (`POST /boards/{id}/rows/order`). */
export type RowOrder = S["RowOrder"];
/** Why a page's filters and search leave a row out (`POST /rows/{id}/hidden-by`). */
export type HiddenBy = S["HiddenBy"];

export type Activity = S["Activity"];
export type HistoryLimit = S["HistoryLimit"];
/** A workspace's connection to an outside service (Settings → Integrations); admins get the admin-only fields. */
export type Connection = S["Connection"];
export type ConnectionCreated = S["ConnectionCreated"];
/** How a connection syncs and what it sent (admins; `Connection.sync`). */
export type ConnectionSync = S["ConnectionSync"];
/** A record a record column can link, as its picker lists it. */
export type RecordOption = S["RecordOption"];
export type Choice = S["Choice"];
/** An integration (`meta.integrations`) and the kinds of record it offers. */
export type ProviderMeta = S["ProviderMeta"];
export type EntityMeta = S["EntityMeta"];
export type RemoteFieldMeta = S["RemoteFieldMeta"];
/** A board Import → a connection can make (`ProviderMeta.imports`). */
export type ImportSpecMeta = S["ImportSpecMeta"];
/** A file a service keeps, on a record cell of a kind of record that is files (`EntityMeta.files`). `version` changes with it. */
export interface RecordFile { id: string; name: string; size: number; content_type: string; created_at: string | null; version: string | null }
/** A record column's value (`record` cells). `file`: for records that are files, and not on public links. */
export interface RecordValue { id: string; name: string; status: string | null; url: string | null; missing: boolean; file?: RecordFile }
/** `secret` is whole only in the responses that create or rotate it. */
export type Webhook = S["Webhook"];
export type Comment = S["Comment"];

export type InboxKind = "mention" | "assigned" | "comment_reply" | "item_comment" | "plugboard_update";
/** A notification in the bell; `row` (or `notebook`) is as the reader sees it now (subitems give their parent board).
 *  A "plugboard_update" is a product update: no workspace, row or notebook, and `update` holds its title and text. */
export interface InboxItem extends Omit<S["InboxItem"], "kind"> { kind: InboxKind }
/** A page of the bell: `next` is the `before` for the following page. */
export interface Inbox extends Omit<S["Inbox"], "items"> { items: InboxItem[] }
export type NotificationSettings = S["NotificationSettings"];

export interface FieldTypeMeta extends Omit<S["FieldTypeMeta"], "default_config"> { default_config: Record<string, any> }
export type SettingMeta = S["SettingMeta"];
export type StepMeta = S["ActionMeta"] | S["TriggerMeta"];
/** How an event type is handled (`EventType` in app/src/services/events.ts documents each flag). */
export type EventTypeMeta = S["EventTypeMeta"];
/** `board_templates`: what a new board can start with (`template` when creating one); columns after the primary one. */
export interface Meta extends Omit<S["Meta"], "field_types"> { field_types: FieldTypeMeta[] }

export interface Automation extends Omit<S["Automation"], "trigger" | "conditions" | "actions"> {
  trigger: { type: string; [k: string]: any };
  conditions: Filter[];
  actions: { type: string; [k: string]: any }[];
}

export interface AutomationRun {
  id: number;
  row_id: string | null;
  event: string;
  status: "running" | "success" | "failed" | "skipped";
  log: any[];
  error: string | null;
  started_at: string;
  finished_at: string | null;
}

/** `created_at`: when it was uploaded (a value's, to the second; missing on a file just gone). `remote`: a file a service
 *  keeps (Dropbox, Google Drive), read through the row's record column (`row`, `field`), never by its id; `url` opens it there.
 *  `stored_in`: the service a Files column keeps the file in (its `storage`), read by its id like any stored file. */
export interface FileRef {
  id: string; name: string; size: number; content_type: string; created_at?: string | null; stored_in?: string | null;
  remote?: { row: string; field: string; version?: string | null; url?: string | null; service: string };
}

export type ImportPreview = S["ImportPreview"];
export type ImportSheet = S["ImportSheet"];
export type ImportColumn = S["ImportColumn"];
export type ImportResult = S["ImportResult"];
export type MondayBoard = S["MondayBoard"];
export type MondayImportResult = S["MondayImportResult"];
export type MondayImportEvent = S["MondayImportEvent"];
export type ItemProblem = S["ItemProblem"];
export type IntegrationImportPreview = S["IntegrationImportPreview"];
export type IntegrationImportResult = S["IntegrationImportResult"];
export type IntegrationImportEvent = S["IntegrationImportEvent"];
export type ExportTable = S["ExportTable"];
export type MoveResult = S["MoveResult"];
export type PasswordResetAvailability = S["PasswordResetAvailability"];
export type PasswordResetLink = S["PasswordResetLink"];
export type MoveMode = S["RowMoveIn"]["columns"];
export type MergeResult = S["MergeResult"];
export type MergeMode = S["MergeIn"]["columns"];

/** Server → Backups (superadmins). */
export type BackupOverview = S["BackupOverview"];
export type BackupSettings = S["BackupSettings"];
export type BackupDestination = S["BackupDestination"];
export type BackupKind = S["BackupKind"];
export type BackupRun = S["BackupRun"];
export type BackupSnapshot = S["BackupSnapshot"];
export type BackupTest = S["BackupTest"];
export type BackupRestoreStarted = S["BackupRestoreStarted"];
export type BackupRestoreStatus = S["BackupRestoreStatus"];
/** What a snapshot's manifest says about each workspace in it. */
export interface BackupWorkspace {
  id: string; name: string; boards: number; items: number; notebooks: number; panes: number; members: number; files: number; file_bytes: number;
}
