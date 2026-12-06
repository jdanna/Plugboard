/** What new boards start with (services/board_defaults.py): each template's columns, the first group and view, and a
 *  subitems board's columns. */
export interface ColumnSpec {
  name: string;
  type: string;
  config?: Record<string, unknown>;
}

export const STATUS_OPTIONS = [
  { label: "Not started", color: "slate" },
  { label: "In progress", color: "amber" },
  { label: "Blocked", color: "red" },
  { label: "Done", color: "green" },
];

/** Every board's first column. */
export const PRIMARY_COLUMN: ColumnSpec = { name: "Name", type: "text" };

/** Columns after the primary one. `/meta` lists the templates; an unknown key gets FALLBACK_TEMPLATE. */
export const TEMPLATES: Record<string, { label: string; columns: ColumnSpec[] }> = {
  blank: { label: "Blank", columns: [] },
  project: {
    label: "Project",
    columns: [
      { name: "Owner", type: "people" },
      { name: "Status", type: "single_select", config: { options: STATUS_OPTIONS } },
      { name: "Due date", type: "date" },
      { name: "Priority", type: "single_select", config: { options: [
        { label: "Low", color: "blue" }, { label: "Medium", color: "amber" }, { label: "High", color: "red" }] } },
    ],
  },
};
export const FALLBACK_TEMPLATE = "project";

export const FIRST_GROUP = { name: "Items", color: "teal" };
/** Also a copied board's when its source had none. */
export const FIRST_VIEW = { name: "Table", type: "table" };

export const SUBITEM_COLUMNS: ColumnSpec[] = [
  { name: "Owner", type: "people" },
  { name: "Status", type: "single_select", config: { options: STATUS_OPTIONS } },
];

export function templateColumns(key: string): ColumnSpec[] {
  return (TEMPLATES[key] ?? TEMPLATES[FALLBACK_TEMPLATE]).columns;
}

export function describeTemplates(): Record<string, unknown>[] {
  return Object.entries(TEMPLATES).map(([key, t]) => ({ key, label: t.label, columns: t.columns.map((c) => c.name) }));
}
