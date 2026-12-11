/** Widget layouts: a list of widgets in reading order on a 12-column grid, each at column `x` and row `y`, `w` columns
 *  wide and `h` rows tall. Gaps are allowed; the client keeps widgets from overlapping (WidgetGrid).
 *
 *  The home page holds one per user and workspace (`user_dashboard.widgets`); each pane holds one the workspace shares
 *  (`pane.widgets`). Either may have tabs, a layout each (`tabs`: still one list, each widget naming its `tab`, placed
 *  among that tab's widgets only; `tabOf`, `retab`). Both use the same calls: `WidgetIn` to parse, `cleanWidgets` to
 *  validate against what the saver may see, `visibleWidgets` to filter for a reader. A shared layout also needs
 *  `mergeHidden` on save: its editors don't all see the same widgets. Layouts hold references only; widgets load their
 *  content through the usual endpoints, as the reader. A widget type is a `WidgetType` in `WIDGET_TYPES`; the web client
 *  has the matching registry in web/src/widgets/registry.tsx.
 *
 *  Summary, chart, calendar, gantt, correlate and combine widgets read several boards (`sources`, each a board, every
 *  item of it, and the columns the widget uses). They show only to readers who see every one of their boards, so whoever
 *  edits one has seen all of it (`mergeHidden` relies on that). (services/layouts.py) */
import { z } from "zod";
import type { Ctx } from "../ctx";
import { ids } from "../db/sql";
import { registeredTypes } from "../fields/base";
import type { Board, Notebook, View } from "../models";
import type { Visibility } from "./access";
import { Conflict, Invalid } from "./errors";
import { MAX_TILES, MAX_TILE_EXPRESSION } from "./limits";
import { checkTiles } from "./tileCheck";

// Per tab on a pane with tabs (each is a layout of its own); per layout otherwise.
export const MAX_WIDGETS = 40;
export const MAX_TABS = 20;
// A pages widget hides folders by id; this stands for the pages that aren't in a folder.
export const UNFILED = "unfiled";
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
// A source's column: a field id, or "$group" (the board's groups, chart categories) and "$count" (items, summaries).
export const GROUP = "$group", COUNT = "$count";
// Filters and sorts may also name an item's own times and authors (filters.ROW_META), which aren't columns.
export const META_KEYS = ["$created_at", "$updated_at", "$created_by", "$updated_by"];
export const MAX_SOURCES = 12;

/** A UUID as pydantic reads one (any case), kept lower case. */
export const Uuid = z.string().regex(new RegExp(`^${UUID}$`, "i"), "Input should be a valid UUID").transform((s) => s.toLowerCase());
const ColumnKey = z.string().regex(new RegExp(`^(${UUID}|\\$group|\\$count)$`));
const FilterKey = z.string().regex(new RegExp(`^(${UUID}|\\$group|\\$(created|updated)_(at|by))$`));
const SortKey = z.string().regex(new RegExp(`^(${UUID}|\\$(created|updated)_(at|by))$`));
const Dir = z.enum(["asc", "desc"]).default("asc");

const small = (v: unknown) => (JSON.stringify(v ?? null) ?? "null").length <= 2000;

/** A view's filter (services/filters.ts), narrowing a source's rows. */
const SourceFilter = z.object({
  field_id: FilterKey,
  op: z.string().max(20).default("eq"),
  value: z.any().refine(small, "Filter value too long").default(null),
  join: z.enum(["and", "or"]).nullable().default(null),
});

const SourceSort = z.object({ field_id: SortKey, dir: Dir });

function knownOps(): Set<string> {
  const out = new Set<string>();
  for (const t of registeredTypes().values()) for (const op of t.allSummaryOps()) out.add(op);
  return out;
}

/** One board a summary, chart, calendar, gantt or correlate widget reads; only what the widget's type uses is stored. */
const SourceIn = z.object({
  board_id: Uuid,
  fields: z.array(ColumnKey).max(50).default([]),
  ops: z.record(ColumnKey, z.string().max(20)).default({}).superRefine((v, ctx) => {
    const known = knownOps();
    const bad = [...new Set(Object.values(v))].filter((op) => !known.has(op)).sort();
    if (bad.length) ctx.addIssue({ code: "custom", message: `Unknown calculation: ${bad[0]}` });
  }),
  x: ColumnKey.nullable().default(null),
  y: ColumnKey.nullable().default(null),
  agg: z.enum(["count", "sum", "avg", "min", "max"]).default("count"),
  by: ColumnKey.nullable().default(null),
  key: ColumnKey.nullable().default(null),
  link: ColumnKey.nullable().default(null),
  depends: ColumnKey.nullable().default(null),
  milestone: ColumnKey.nullable().default(null),
  color_by: ColumnKey.nullable().default(null),
  filters: z.array(SourceFilter).max(50).default([]),
  sort: z.array(SourceSort).max(10).default([]),
  summarize: z.boolean().default(false),
  details: z.array(ColumnKey).max(50).default([]),
  subitem_fields: z.array(ColumnKey).max(50).default([]),
  subitem_details: z.array(ColumnKey).max(50).default([]),
  subitem_item_details: z.array(ColumnKey).max(50).nullable().default(null),
});
export type Source = z.infer<typeof SourceIn>;

// A combine widget's own column keys ("$name", "n:<type>:<name>" when matched by name, "c:<id>" when matched by hand):
// the web client's alone, so only their size is checked. Each source's `filters` and `fields` hold what they stand for.
const CombineKey = z.string().min(1).max(240);

/** A column matched by hand: one column of some of the boards (at most one each), shown as one. */
const CombineColumn = z.object({ key: CombineKey, name: z.string().min(1).max(200), fields: z.array(Uuid).min(1).max(MAX_SOURCES) });
const CombineFilter = SourceFilter.extend({ field_id: CombineKey });
const CombineSort = z.object({ field_id: CombineKey, dir: Dir });
const CombineTable = z.object({ group_by: CombineKey.nullable().default(null), flat: z.boolean().nullable().default(null), striped: z.boolean().nullable().default(null) });

/** A combine widget's table, as a view's config but on its own columns (the web client writes each source's `filters`
 *  from `filters`, as that board's own, whenever it saves). */
const CombineView = z.object({
  filters: z.array(CombineFilter).max(50).default([]),
  sort: z.array(CombineSort).max(10).default([]),
  hidden: z.array(CombineKey).max(200).default([]),
  table: CombineTable.nullable().default(null),
  heights: z.record(CombineKey, z.number().int().min(1).max(500)).nullable().default(null)
    .refine((v) => v === null || Object.keys(v).length <= 50, "At most 50 heights"),
  /** The widget's own column widths, by its column keys. The source boards' columns keep theirs. */
  widths: z.record(CombineKey, z.number().int().min(70).max(800)).nullable().default(null)
    .refine((v) => v === null || Object.keys(v).length <= 200, "At most 200 widths"),
});

const randomId = () => crypto.randomUUID().replaceAll("-", "").slice(0, 12);

/** A formula tile of a summary widget: a formula over all items of the widget's boards (services/tiles.ts). The stored
 *  `expression` names columns by id. */
const FormulaTileIn = z.object({
  id: z.string().min(1).max(40).default(randomId),
  label: z.string().max(100).default(""),
  expression: z.string().max(MAX_TILE_EXPRESSION),
  decimals: z.number().int().min(0).max(6).nullable().default(null),
  prefix: z.string().max(10).default(""),
  suffix: z.string().max(10).default(""),
});

export const WidgetIn = z.object({
  id: z.string().max(40).default(randomId),
  tab: z.string().max(40).nullable().default(null),
  type: z.enum(["pages", "board_view", "notebook", "summary", "chart", "calendar", "gantt", "correlate", "combine"]).default("board_view"),
  title: z.string().max(200).nullable().default(null),
  x: z.number().int().min(0).max(11).nullable().default(null),
  y: z.number().int().min(0).max(500).nullable().default(null),
  w: z.number().int().min(1).max(12).default(6),
  h: z.number().int().min(3).max(40).default(10),
  board_id: Uuid.nullable().default(null),
  view_id: Uuid.nullable().default(null),
  group_heights: z.record(z.string().regex(new RegExp(`^${UUID}$`)), z.number().int().min(1).max(500)).nullable().default(null)
    .refine((v) => v === null || Object.keys(v).length <= 200, "At most 200 group heights"),
  notebook_id: Uuid.nullable().default(null),
  show_toolbar: z.boolean().default(false),
  show_board_header: z.boolean().default(true),
  hidden_folders: z.array(z.string().regex(new RegExp(`^(${UNFILED}|${UUID})$`))).max(500).default([]),
  tile_size: z.enum(["default", "small"]).default("default"),
  sources: z.array(SourceIn).max(MAX_SOURCES).default([]),
  formulas: z.array(FormulaTileIn).max(MAX_TILES).default([]),
  chart: z.enum(["bar", "line", "pie", "heatmap"]).default("bar"),
  horizontal: z.boolean().default(false),
  stacked: z.boolean().default(false),
  label_splits: z.boolean().default(false),
  bucket: z.enum(["day", "week", "month", "quarter", "year"]).default("month"),
  matched_only: z.boolean().default(false),
  period: z.enum(["month", "week", "5_days", "3_days"]).default("month"),
  scale: z.enum(["day", "week", "month", "quarter"]).default("week"),
  shift: z.enum(["push", "keep", "none"]).default("push"),
  match: z.enum(["name", "manual"]).default("name"),
  columns: z.array(CombineColumn).max(100).default([]),
  view: CombineView.default(() => CombineView.parse({})),
});
export type Widget = z.infer<typeof WidgetIn>;
export type Stored = Record<string, any>;

/** The body of a layout save (dashboard PUT, pane widgets PUT). */
export const WidgetsIn = z.object({ widgets: z.array(WidgetIn) });

const LayoutTabIn = z.object({ id: z.string().regex(/^[0-9a-f]{6,40}$/), name: z.string().min(1).max(100) });

/** A widget layout's settings, a pane's or a home's (`updateLayout`; schemas.LayoutPatch). */
export const LayoutPatch = z.object({
  layout_locked: z.boolean().nullable().optional(),
  fill_height: z.boolean().nullable().optional(),
  tabs: z.array(LayoutTabIn).max(MAX_TABS).nullable().optional(),
});

type SourceAttr = keyof Source;

export interface WidgetType {
  key: string;
  maxPerLayout?: number;
  /** The fewest grid columns it can be made (the web client's `minWidth`); narrower is widened. */
  minW: number;
  /** What's stored beyond id, type, title, size and position. */
  stored: (keyof Widget)[];
  /** Raise Invalid unless the widget's references are in the workspace and visible to the saver. */
  check(ctx: Ctx, workspaceId: string, vis: Visibility, w: Widget): void;
  /** Whether a stored widget still points at something the reader can see. */
  visible(vis: Visibility, w: Stored): boolean;
  /** The stored widget once these boards and notebooks are gone for good (null: remove it). */
  forget(w: Stored, boards: Set<string>, notebooks: Set<string>): Stored | null;
  /** The stored widget once a view is deleted (it falls back to the board's default). */
  forgetView(w: Stored, viewId: string): Stored;
  /** Sources widgets: each source as stored. */
  store?(w: Widget): Stored[];
  /** More to store, only when the widget has it (a layout saved before keeps its shape). */
  storeMore?(w: Widget): Stored;
}

const base = (key: string, o: Partial<WidgetType> = {}): WidgetType => ({
  key, minW: 2, stored: [],
  check() {},
  visible: () => true,
  forget: (w) => w,
  forgetView: (w) => w,
  ...o,
});

function liveBoard(vis: Visibility, id: unknown): Board | undefined {
  const b = vis.boards.get(String(id ?? "").toLowerCase());
  return b && b.deleted_at === null && vis.seesBoard(b) ? b : undefined;
}

const boardViewWidget = base("board_view", {
  stored: ["board_id", "view_id", "group_heights"],
  forget: (w, boards) => (boards.has(String(w.board_id)) ? null : w),
  forgetView: (w, viewId) => (w.view_id === viewId ? { ...w, view_id: null } : w),
  check(ctx, workspaceId, vis, w) {
    const b = w.board_id ? ctx.db.get<Board>("board", w.board_id) : undefined;
    if (!b || b.workspace_id !== workspaceId || b.deleted_at !== null || b.kind !== "board" || !vis.seesBoard(b)) {
      throw new Invalid("Widget board not found in this workspace");
    }
    if (w.view_id) {
      const v = ctx.db.get<View>("board_view", w.view_id);
      if (!v || v.board_id !== b.id) throw new Invalid("Widget view not found on its board");
    }
  },
  visible: (vis, w) => liveBoard(vis, w.board_id) !== undefined,
});

const notebookWidget = base("notebook", {
  stored: ["notebook_id", "show_toolbar"],
  forget: (w, _boards, notebooks) => (notebooks.has(String(w.notebook_id)) ? null : w),
  check(ctx, workspaceId, vis, w) {
    const nb = w.notebook_id ? ctx.db.get<Notebook>("notebook", w.notebook_id) : undefined;
    if (!nb || nb.workspace_id !== workspaceId || nb.deleted_at !== null || !vis.seesNotebook(nb)) {
      throw new Invalid("Widget notebook not found in this workspace");
    }
  },
  visible(vis, w) {
    const n = vis.notebooks.get(String(w.notebook_id ?? "").toLowerCase());
    return !!n && n.deleted_at === null && vis.seesNotebook(n);
  },
});

/** The column keys a source attribute names: a key, a list or dict of them, or filters and sorts (their columns). */
function keys(v: unknown): string[] {
  if (v === null || v === undefined) return [];
  if (Array.isArray(v)) return v.map((x) => (x && typeof x === "object" ? String((x as { field_id: string }).field_id) : String(x)));
  if (typeof v === "object") return Object.keys(v as object);
  return [String(v)];
}

function columnIds(ctx: Ctx, boardId: string): Set<string> {
  return new Set(ctx.db.raw<{ id: string }>("SELECT id FROM field WHERE board_id = ?", boardId).map((r) => r.id));
}

function anyColumn(ctx: Ctx, fieldIds: Iterable<string>): boolean {
  return ctx.db.value("SELECT id FROM field WHERE id IN (SELECT value FROM json_each(?)) LIMIT 1", ids(fieldIds)) !== undefined;
}

interface SourcesOpts {
  stored?: (keyof Widget)[];
  minW?: number;
  /** What each source stores. */
  sourceFields: SourceAttr[];
  /** How many sources it takes. */
  fewest?: number;
  most?: number;
  /** Source attributes naming columns ("fields", "x"…), checked against the board. */
  columns: SourceAttr[];
  /** Of those, what the widget reads on without: a deleted column drops out instead of refusing every save. */
  forgiving?: SourceAttr[];
}

/** Reads `sources` (boards and their columns). */
function sourcesWidget(key: string, o: SourcesOpts, extra: Partial<WidgetType> = {}): WidgetType {
  const fewest = o.fewest ?? 1, most = o.most ?? MAX_SOURCES, forgiving = o.forgiving ?? [];
  const special = new Set([GROUP, COUNT, ...META_KEYS]);
  return base(key, {
    stored: o.stored ?? [], minW: o.minW ?? 2,
    check(ctx, workspaceId, vis, w) {
      if (fewest > 1 && !(fewest <= w.sources.length && w.sources.length <= most)) throw new Invalid(`A ${key} widget reads ${fewest} to ${most} boards`);
      if (!w.sources.length) throw new Invalid(`A ${key} widget needs a board`);
      for (const src of w.sources) {
        const b = vis.boards.get(src.board_id);
        if (!b || b.workspace_id !== workspaceId || b.deleted_at !== null || b.kind !== "board" || !vis.seesBoard(b)) {
          throw new Invalid("Widget board not found in this workspace");
        }
        const named = new Set(o.columns.flatMap((attr) => keys(src[attr])).filter((k) => !special.has(k)));
        if (!named.size) continue;
        const have = columnIds(ctx, b.id);
        const missing = new Set([...named].filter((k) => !have.has(k.toLowerCase())));
        const lenient = new Set(forgiving.flatMap((attr) => keys(src[attr])));
        const dropped = new Set([...missing].filter((k) => lenient.has(k)));
        // Deleting a column deletes its row, so one that's still there is another board's.
        if ([...missing].some((k) => !dropped.has(k)) || (dropped.size && anyColumn(ctx, dropped))) throw new Invalid("Widget column not found on its board");
        for (const attr of forgiving) {
          const v = src[attr] as unknown;
          (src as Record<string, unknown>)[attr] = Array.isArray(v) ? v.filter((k) => !dropped.has(k)) : dropped.has(v as string) ? null : v;
        }
      }
    },
    store: (w) => w.sources.map((s) => Object.fromEntries((["board_id", ...o.sourceFields] as SourceAttr[]).map((k) => [k, s[k]]))),
    visible(vis, w) {
      const sources = (w.sources ?? []) as Stored[];
      return sources.length > 0 && sources.every((s) => liveBoard(vis, s.board_id) !== undefined);
    },
    forget(w, boards) {
      const all = (w.sources ?? []) as Stored[];
      const sources = all.filter((s) => !boards.has(String(s.board_id)));
      if (sources.length === all.length) return w;
      return sources.length >= fewest ? { ...w, sources } : null;
    },
    ...extra,
  });
}

/** Its subitem settings name columns of each board's subitems board; a deleted one drops out, as deleted detail columns do. */
function calendarWidget(): WidgetType {
  const t = sourcesWidget("calendar", {
    stored: ["period"], sourceFields: ["fields", "filters", "details", "subitem_fields", "subitem_details", "subitem_item_details"],
    columns: ["fields", "filters", "details", "subitem_item_details"], forgiving: ["details", "subitem_item_details"],
  });
  const check = t.check, store = t.store!;
  t.check = (ctx, workspaceId, vis, w) => {
    check(ctx, workspaceId, vis, w);
    for (const src of w.sources) {
      const named = new Set([...src.subitem_fields, ...src.subitem_details]);
      if (!named.size) continue;
      const sub = ctx.db.value<string>("SELECT id FROM board WHERE parent_board_id = ? AND deleted_at IS NULL", src.board_id);
      const have = sub ? columnIds(ctx, sub) : new Set<string>();
      const gone = [...named].filter((k) => !have.has(k));
      if (gone.some((k) => k.startsWith("$"))) throw new Invalid("Widget column not found on its board");
      // Deleting a column deletes its row, so one that's still there is another board's.
      if (gone.length && anyColumn(ctx, gone)) throw new Invalid("Widget column not found on its board");
      src.subitem_fields = src.subitem_fields.filter((k) => have.has(k));
      src.subitem_details = src.subitem_details.filter((k) => have.has(k));
    }
  };
  // Subitem and detail settings only when set (an empty `subitem_item_details` is set: no item columns on subitems).
  t.store = (w) => store(w).map((s) => Object.fromEntries(Object.entries(s).filter(([k, v]) =>
    !((["details", "subitem_fields", "subitem_details"].includes(k) && Array.isArray(v) && v.length === 0) || (k === "subitem_item_details" && v === null)))));
  return t;
}

/** Its formula tiles read only the widget's own boards, which `check` holds to the workspace. A widget can have only
 *  formula tiles: its sources then name no column. */
function summaryWidget(): WidgetType {
  const t = sourcesWidget("summary", { minW: 1, stored: ["show_board_header"], sourceFields: ["fields", "ops", "filters"], columns: ["fields", "ops", "filters"] });
  const check = t.check;
  t.check = (ctx, workspaceId, vis, w) => {
    check(ctx, workspaceId, vis, w);
    if (w.formulas.length) w.formulas = checkTiles(ctx, w.sources.map((s) => vis.boards.get(s.board_id)!), w.formulas);
  };
  t.storeMore = (w) => (w.formulas.length ? { formulas: w.formulas } : {});
  return t;
}

/** A primary board, then the boards whose items show beside its own. Each of those links to the primary on its own: its
 *  `link` names a column of the primary's, so it's checked there; the widget goes with its primary. */
function correlateWidget(): WidgetType {
  const t = sourcesWidget("correlate", {
    stored: ["matched_only"], sourceFields: ["fields", "ops", "summarize", "key", "link", "filters", "sort"],
    columns: ["fields", "ops", "key", "filters", "sort"], fewest: 2, most: 4,
  });
  const check = t.check, forget = t.forget;
  t.check = (ctx, workspaceId, vis, w) => {
    check(ctx, workspaceId, vis, w);
    const links = w.sources.slice(1).map((s) => s.link).filter((l): l is string => !!l);
    if (links.length) {
      const have = columnIds(ctx, w.sources[0].board_id);
      if (!links.every((l) => have.has(l))) throw new Invalid("Widget column not found on its board");
    }
  };
  t.forget = (w, boards, notebooks) => {
    const sources = (w.sources ?? []) as Stored[];
    return sources.length && boards.has(String(sources[0].board_id)) ? null : forget(w, boards, notebooks);
  };
  return t;
}

/** Several boards in one table. Each board once; a column matched by hand takes columns of those boards only. */
function combineWidget(): WidgetType {
  const t = sourcesWidget("combine", { stored: ["match", "columns", "view"], sourceFields: ["fields", "filters"], columns: ["fields", "filters"] });
  const check = t.check;
  t.check = (ctx, workspaceId, vis, w) => {
    check(ctx, workspaceId, vis, w);
    const boards = w.sources.map((s) => s.board_id);
    if (new Set(boards).size !== boards.length) throw new Invalid("A combine widget reads each board once");
    if (new Set(w.columns.map((c) => c.key)).size !== w.columns.length) throw new Invalid("Combined column keys must be unique");
    const named = [...new Set(w.columns.flatMap((c) => c.fields))];
    if (named.length) {
      const owner = new Map(ctx.db.raw<{ id: string; board_id: string }>(
        "SELECT id, board_id FROM field WHERE id IN (SELECT value FROM json_each(?))", ids(named)).map((r) => [r.id, r.board_id]));
      for (const c of w.columns) {
        const on = c.fields.map((f) => owner.get(f));
        if (on.some((b) => b === undefined || !boards.includes(b)) || new Set(on).size !== on.length) throw new Invalid("Combined column not found on its boards");
      }
    }
  };
  return t;
}

export const WIDGET_TYPES: Record<string, WidgetType> = Object.fromEntries([
  // The workspace's page tiles (boards and notebooks, by folder).
  base("pages", { maxPerLayout: 1, stored: ["hidden_folders", "tile_size"] }),
  boardViewWidget,
  notebookWidget,
  summaryWidget(),
  sourcesWidget("chart", { stored: ["chart", "horizontal", "stacked", "label_splits", "bucket"], sourceFields: ["x", "y", "agg", "by", "filters"],
    columns: ["x", "y", "by", "filters"] }),
  calendarWidget(),
  sourcesWidget("gantt", { stored: ["scale", "shift"], sourceFields: ["fields", "depends", "milestone", "color_by", "filters"],
    columns: ["fields", "depends", "milestone", "color_by", "filters"], forgiving: ["fields", "depends", "milestone", "color_by"] }),
  correlateWidget(),
  combineWidget(),
].map((t) => [t.key, t]));

/** What a layout starts as: the page tiles across the full width. */
export const DEFAULT_WIDGETS: Stored[] = [{ id: "pages", type: "pages", title: null, w: 12, h: 12, hidden_folders: [], tile_size: "default" }];

export function defaultWidgets(): Stored[] {
  return JSON.parse(JSON.stringify(DEFAULT_WIDGETS));
}

/** The tab a stored widget is on: its own while that exists, else the first (null: the layout has no tabs). */
export function tabOf(w: Stored, tabs: Stored[]): string | null {
  const tabIds = tabs.map((t) => t.id as string);
  return tabIds.includes(w.tab) ? w.tab : tabIds.length ? tabIds[0] : null;
}

/** Each tab's layout (the whole layout, without tabs) within what one holds. */
function checkSizes(widgets: Stored[]): void {
  for (const tab of new Set(widgets.map((w) => w.tab ?? null))) {
    const on = widgets.filter((w) => (w.tab ?? null) === tab);
    if (on.length > MAX_WIDGETS) throw new Invalid(`At most ${MAX_WIDGETS} widgets` + (tab ? " on a tab" : ""));
    for (const t of Object.values(WIDGET_TYPES)) {
      if (t.maxPerLayout !== undefined && on.filter((w) => w.type === t.key).length > t.maxPerLayout) {
        throw new Invalid(`Only ${t.maxPerLayout} ${t.key} widget allowed`);
      }
    }
  }
}

/** A layout after its tabs changed from `old` to `new`. Widgets stay on tabs that remain; those of a removed tab move to
 *  the first one left (or, with none left, into the one layout), below what's there: they lose their place, which was
 *  among another tab's widgets. The first tabs made take the whole layout as it is, and removing the only tab leaves it so. */
export function retab(widgets: Stored[], old: Stored[], nw: Stored[]): Stored[] {
  const tabIds = nw.map((t) => t.id as string), before = old.map((t) => t.id as string);
  const out: Stored[] = [];
  for (const w of widgets) {
    const was = tabOf(w, old);
    const dest = was !== null && tabIds.includes(was) ? was : tabIds.length ? tabIds[0] : null;
    // Whose places the destination keeps: its own, or (a layout that wasn't there before) the old first one's.
    const home = dest !== null && before.includes(dest) ? dest : before.length ? before[0] : null;
    const kept = Object.fromEntries(Object.entries(w).filter(([k]) => k !== "tab" && (was === home || (k !== "x" && k !== "y"))));
    out.push(dest ? { ...kept, tab: dest } : kept);
  }
  checkSizes(out);
  return out;
}

/** Validate a layout being saved and return it as stored (only the fields its widgets' types use). `tabs`: the pane's,
 *  which each widget's `tab` is held to (home has none). */
export function cleanWidgets(ctx: Ctx, workspaceId: string, vis: Visibility, widgets: Widget[], tabs: Stored[] | null = null): Stored[] {
  if (new Set(widgets.map((w) => w.id)).size !== widgets.length) throw new Invalid("Widget ids must be unique");
  const out: Stored[] = [];
  for (const w of widgets) {
    const t = WIDGET_TYPES[w.type];
    t.check(ctx, workspaceId, vis, w);
    w.w = Math.max(w.w, t.minW);
    const fields: (keyof Widget)[] = ["id", "type", "title", "w", "h", ...t.stored];
    if (w.x !== null) {
      w.x = Math.min(w.x, 12 - w.w);
      fields.push("x");
    }
    if (w.y !== null) fields.push("y");
    const stored: Stored = Object.fromEntries(fields.map((k) => [k, w[k]]));
    if (t.store) stored.sources = t.store(w);
    if (t.storeMore) Object.assign(stored, t.storeMore(w));
    const tab = tabOf({ tab: w.tab }, tabs ?? []);
    if (tab) stored.tab = tab;
    out.push(stored);
  }
  checkSizes(out);
  return out;
}

/** The stored widgets the reader can see; ones whose board or notebook is gone or hidden are left out. */
export function visibleWidgets(vis: Visibility, widgets: Stored[]): Stored[] {
  return widgets.filter((w) => WIDGET_TYPES[w.type ?? ""]?.visible(vis, w) ?? false);
}

/** A layout without the boards and notebooks deleted for good (widgets that need them go). */
export function forgetPages(widgets: Stored[], boards: Set<string>, notebooks: Set<string>): Stored[] {
  const out: Stored[] = [];
  for (const w of widgets) {
    const t = WIDGET_TYPES[w.type ?? ""];
    const kept = t ? t.forget(w, boards, notebooks) : w;
    if (kept !== null) out.push(kept);
  }
  return out;
}

/** A layout without a deleted view: widgets showing it fall back to the board's default. */
export function forgetView(widgets: Stored[], viewId: string): Stored[] {
  return widgets.map((w) => WIDGET_TYPES[w.type ?? ""]?.forgetView(w, viewId) ?? w);
}

export interface LayoutHolder {
  layout_locked: boolean;
  fill_height: boolean;
  tabs: Stored[];
  widgets: Stored[];
}

/** A layout (a pane's or a home's) as `vis`'s reader gets it: its settings, and only the widgets they can see. */
export function layoutDetail(holder: LayoutHolder, vis: Visibility): Record<string, unknown> {
  return { layout_locked: Boolean(holder.layout_locked), fill_height: Boolean(holder.fill_height), tabs: holder.tabs ?? [],
    widgets: visibleWidgets(vis, holder.widgets ?? []) };
}

/** The settings a pane and a home share (LayoutPatch): `layout_locked`, `fill_height` and `tabs`, whose widgets move
 *  with them (`retab`). Tabs are refused while the layout is locked, as widget saves are. Changes `holder` in place. */
export function updateLayout(holder: LayoutHolder, changes: Record<string, any>): void {
  if (changes.layout_locked !== null && changes.layout_locked !== undefined) holder.layout_locked = changes.layout_locked;
  if (changes.fill_height !== null && changes.fill_height !== undefined) holder.fill_height = changes.fill_height;
  const tabs = changes.tabs as Stored[] | null | undefined;
  if (tabs !== null && tabs !== undefined && JSON.stringify(tabs) !== JSON.stringify(holder.tabs ?? [])) {
    if (holder.layout_locked) throw new Conflict("This layout is locked; unlock it to change tabs");
    if (new Set(tabs.map((t) => t.id)).size !== tabs.length) throw new Invalid("Tab ids must be unique");
    holder.widgets = retab(holder.widgets ?? [], holder.tabs ?? [], tabs);
    holder.tabs = tabs;
  }
}

/** A shared layout as saved by someone who sees only some of it: `cleaned` (what they sent, validated) plus the stored
 *  widgets hidden from them, unchanged. Their editor never showed those, so saving can't remove them; a widget sent with
 *  a hidden one's id is dropped, so nobody can change or retarget a widget they can't see. */
export function mergeHidden(vis: Visibility, stored: Stored[], cleaned: Stored[]): Stored[] {
  const hidden = stored.filter((w) => visibleWidgets(vis, [w]).length === 0);
  const hiddenIds = new Set(hidden.map((w) => w.id));
  const out = [...cleaned.filter((w) => !hiddenIds.has(w.id)), ...hidden];
  checkSizes(out);
  return out;
}
