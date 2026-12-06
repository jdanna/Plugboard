/** Column-type helpers shared by views, editors, measuring and summaries. Facts the server owns come from
 *  `GET /meta` (`FieldType.describe()`); AppShell waits for it before rendering, so they're known by the time any board
 *  shows. Code outside `fields/` asks these instead of comparing `field.type` (fieldTypeGuard.test.ts checks). */
import type { Field, FieldTypeMeta, Meta } from "../lib/types";

let types = new Map<string, FieldTypeMeta>();
/** Kinds of record that are files (`EntityMeta.files`), as `provider:entity`, and whether Plugboard uploads there. */
let fileEntities = new Map<string, { uploads: boolean; service: string }>();

/** Services' names by key (`dropbox` → "Dropbox"). */
let services = new Map<string, string>();

/** Called with each /meta response (`useMeta`). */
export function registerFieldTypes(meta: Meta) {
  types = new Map(meta.field_types.map((t) => [t.key, t]));
  services = new Map((meta.integrations ?? []).map((p) => [p.key, p.label]));
  fileEntities = new Map((meta.integrations ?? []).flatMap((p) => p.entities.filter((e) => e.files).map((e) => [`${p.key}:${e.key}`, { uploads: e.uploads, service: p.label }] as const)));
}

const flag = (key: keyof FieldTypeMeta, fallback = false) => (type: string) => (types.get(type)?.[key] as boolean | undefined) ?? fallback;

/** The server works values out (formulas, references, system columns): `FieldType.computed`. */
export const isComputed = flag("computed");

/** Values are lists of items (tags, people, files, links): `FieldType.multi_valued` on the server. */
export const isMultiValued = flag("multi_valued");

/** The column holds a value at all (buttons don't): filters, sorts, pickers and formulas leave the others out. */
export const hasValue = flag("has_value", true);

/** People can write it: it holds a value and isn't computed. */
export const isEditableType = (type: string) => hasValue(type) && !isComputed(type);

/** Its type can't change (connections). */
export const isTypeLocked = flag("type_locked");

/** Links rows to another board (`config.target_board_id`): connections. */
export const linksBoards = flag("links_boards");

/** Values link records of an integration connection (`config.connection_id`, `provider`, `entity`): record columns. */
export const linksRecords = flag("links_records");

/** Files are uploaded into it. */
export const acceptsUploads = flag("accepts_uploads");

/** A record column linking files a service keeps (Dropbox, Google Drive): `uploads` when Plugboard can add new ones there.
 *  Undefined for every other column. */
export const remoteFiles = (field: Field): { uploads: boolean; service: string } | undefined =>
  linksRecords(field.type) ? fileEntities.get(`${field.config.provider}:${field.config.entity}`) : undefined;

/** The name of the service keeping a Files column's file (`FileRef.stored_in`), or undefined when Plugboard keeps it. */
export const storedIn = (file: { stored_in?: string | null }): string | undefined =>
  file.stored_in ? services.get(file.stored_in) ?? file.stored_in : undefined;

/** Values are Markdown, which may show or attach files (long text). */
export const isMarkdown = flag("markdown");

/** Spreadsheet imports can fill it: `FieldType.can_import()` (a value that isn't computed or a file). */
export const isImportable = flag("importable");

/** Public forms can ask for it: `FieldType.form_input`. */
export const isFormInput = flag("form_input");

/** Clicking it is the event (buttons). */
export const isClickable = flag("clickable");

/** Numbers show through the column's own format, so rollups of it reuse that format. */
export const inheritsNumberFormat = flag("inherits_number_format");

/** Its values are workspace members (People): automation comments can @mention them (`{@Column}`). */
export const namesUsers = flag("names_users");

/** The type's name, as the column dialog lists it ("Status", "Date"). */
export const typeLabel = (type: string): string => types.get(type)?.label ?? type;

/** The value input filters (and automation conditions) offer: the column's options, a checkbox, a date or text. */
export const filterInput = (type: string): FieldTypeMeta["filter_input"] => types.get(type)?.filter_input ?? "text";

/** Rows can be grouped by the column's values in a table view's Group by, or as Kanban columns. */
export const isGroupable = (type: string, where: "table" | "kanban") => types.get(type)?.groupable.includes(where) ?? false;

/** No value: null, "" or an empty list. */
export const isEmptyValue = (v: unknown) => v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);

const SUBITEM_NUMERIC = ["sum", "avg", "median", "min", "max", "range"];

/** The `formatNumber` settings for a column's numeric values; `target` is the column a Reference or Subitem math
 *  column reads. Mirrors the backend's `text()`: Reference sums and the like take the target's formatting, Subitem
 *  math its own settings, else (for sums and the like) the target's; counts are plain numbers. */
export function numberFormatFor(field: Field, target?: Field): Record<string, any> {
  const cfg = field.config;
  switch (field.type) {
    case "number":
    case "formula":
      return cfg;
    case "time_tracking":
      return { duration: true };
    case "reference":
      return cfg.aggregate !== "count" && target && inheritsNumberFormat(target.type) ? numberFormatFor(target) : {};
    case "record_field":
      return cfg.value_type === "money" ? { decimals: 2 } : {};
    case "subitem_math": {
      const agg = cfg.aggregate ?? "sum";
      const own = cfg.decimals != null || cfg.prefix || cfg.suffix;
      if (!own && SUBITEM_NUMERIC.includes(agg)) return target && inheritsNumberFormat(target.type) ? numberFormatFor(target) : {};
      return { decimals: cfg.decimals, prefix: cfg.prefix, suffix: cfg.suffix || (agg === "percent" ? "%" : "") };
    }
    default:
      return {};
  }
}

/** Reference aggregates whose value is the target's own values. */
export const LISTING = ["list", "unique", "first"];

/** The column a Reference's items belong to: its target, or, when the target is a Reference listing values itself, that
 *  one's element (a reference to a reference shows the far column's values). Mirrors `ReferenceField.element`; the board
 *  detail's `linked_boards` include the boards such chains reach. */
export function referenceElement(field: Field, lookup: (id: string) => Field | undefined): Field | undefined {
  let target = lookup(field.config.target_field_id);
  const seen = new Set([field.id]);
  while (target && target.type === "reference" && !seen.has(target.id) && LISTING.includes(target.config.aggregate ?? "list")) {
    seen.add(target.id);
    const next = lookup(target.config.target_field_id);
    if (!next) return target;
    target = next;
  }
  return target;
}

/** Every item's own times and authors, filterable on any board whether or not a column shows them: `$` tokens like the
 *  group's, read as the system column types (the backend's `filters.ROW_META`; tests/shared/row_meta.json). */
export const ROW_META: Record<string, { type: string; name: string }> = {
  $created_at: { type: "created_at", name: "Date created" },
  $updated_at: { type: "updated_at", name: "Date modified" },
  $created_by: { type: "created_by", name: "Created by" },
  $updated_by: { type: "updated_by", name: "Modified by" },
};

/** The columns a board's filters (and automation conditions) can name: its own that hold values, then ROW_META's as
 *  columns. `all`: also those a column of the same type already shows (to read saved filters back). */
export function filterFields(board: { id: string; fields: Field[] }, all = false): Field[] {
  const own = board.fields.filter((f) => hasValue(f.type));
  const meta = Object.entries(ROW_META)
    .filter(([, m]) => all || !own.some((f) => f.type === m.type))
    .map(([id, m]) => ({
      id, board_id: board.id, type: m.type, name: m.name, config: {}, description: null, fit_width: false, header: "both", icon: null,
      is_primary: false, position: Infinity, width: 160, summary: { ops: [], default: "none" },
    }) as unknown as Field);
  return [...own, ...meta];
}
