/** Estimate the width a column needs to show its content ("Fit width"). */
import type { Field, Row, User } from "../lib/types";
import { formatBytes, formatDate, formatNumber } from "../lib/util";
import { formatDateValue } from "./dates";
import { formatDuration, timerOf } from "./durations";
import { isEmptyValue, isMultiValued, numberFormatFor, referenceElement } from "./types";

let ctx2d: CanvasRenderingContext2D | null = null;
// Canvas measuring is the slow part of fitting a column; most cells repeat a few labels.
const measured = new Map<string, number>();
// Widths taken before the web font loaded are the fallback font's.
if (typeof document !== "undefined") document.fonts?.addEventListener?.("loadingdone", () => measured.clear());
export function textWidth(text: string, weight = 400, size = 15): number {
  const key = `${weight}|${size}|${text}`;
  const hit = measured.get(key);
  if (hit !== undefined) return hit;
  if (!ctx2d) ctx2d = document.createElement("canvas").getContext("2d");
  if (!ctx2d) return text.length * 8;
  ctx2d.font = `${weight} ${size}px "Hanken Grotesk Variable", system-ui, sans-serif`;
  const w = ctx2d.measureText(text).width;
  if (measured.size > 20000) measured.clear();
  measured.set(key, w);
  return w;
}

const PILL = 26;  // horizontal padding + border of a pill
const CHIP = 22;
const GAP = 5;
const FIT_LINKS = 2;
const MORE = 30;  // FitItems' "+N"

function optionLabel(field: Field, id: string): string {
  return (field.config.options ?? []).find((o: any) => o.id === id)?.label ?? "";
}

function contentWidth(field: Field, value: any, members: User[], lookup: (id: string) => Field | undefined): number {
  if (isEmptyValue(value)) return 0;
  const list = (items: string[], pad: number, size = 13.5, weight = 600) =>
    items.reduce((s, t) => s + textWidth(t, weight, size) + pad + GAP, 0);
  switch (field.type) {
    case "single_select":
      // Status cells overhang the cell by 6px a side; the label has 8px + 14px padding a side (the caret sits in it).
      return textWidth(optionLabel(field, value), 650, 14) + 34;
    case "multi_select":
      return list((value as string[]).map((id) => optionLabel(field, id)), PILL);
    case "people": {
      const ids: string[] = value;
      // A stack: 30px avatars overlapping by 6px, four at most then "+N", with room to spare inside the popover cell's padding.
      if (ids.length > 1 || field.config.avatars_only) return 30 + (Math.min(ids.length, 4) + (ids.length > 4 ? 1 : 0) - 1) * 24 + 14;
      return 38 + textWidth(members.find((m) => m.id === ids[0])?.name ?? "", 400);
    }
    case "file":
      return list((value as { name: string }[]).map((f) => f.name), CHIP, 13.5, 400);
    case "connection": {  // room for the first few links and the "+N" after them: a cell linking many would make the column page-wide
      const links = value as { title: string }[];
      return list(links.slice(0, FIT_LINKS).map((f) => f.title), CHIP, 13.5, 400) + (links.length > FIT_LINKS ? MORE + GAP : 0);
    }
    case "record":  // the name and the open link
      return textWidth(value.name ?? "", 400) + CHIP + 22;
    case "record_field":
      return textWidth(typeof value === "number" ? (field.config.value_type === "bytes" ? formatBytes(value) : formatNumber(value, numberFormatFor(field))) : String(value))
        + (field.config.value_type === "status" ? PILL : 0);
    case "checkbox":
      return 24;
    case "time_tracking": {  // the button, then the time (a running clock is about as wide as 10h 30m)
      const t = timerOf(value);
      return 30 + textWidth(t?.startedAt != null ? "0:00:00" : formatDuration(t?.seconds ?? 0));
    }
    case "rating":
      return (field.config.max ?? 5) * 19;
    case "button":
      return textWidth(field.config.label || "Run", 650, 13.5) + 28;
    case "number":
      return typeof value === "number" ? textWidth(formatNumber(value, field.config)) : 0;
    case "date":
    case "created_at":
    case "updated_at":
      return textWidth(formatDateValue(value));
    case "reference": {
      const target = referenceElement(field, lookup);
      const agg = field.config.aggregate ?? "list";
      if (typeof value === "number") return textWidth(formatNumber(value, numberFormatFor(field, target)));
      if (!Array.isArray(value) || !target) return textWidth(String(value));
      if (agg === "first") return contentWidth(target, value, members, lookup);
      if (isMultiValued(target.type)) return contentWidth(target, value, members, lookup);
      return value.reduce((s: number, v: any) => s + contentWidth(target, v, members, lookup) + CHIP + GAP, 0);
    }
    case "subitem_math": {
      const target = lookup(field.config.target_field_id);
      const agg = field.config.aggregate ?? "sum";
      if ((agg === "first" || agg === "last") && target) return contentWidth(target, value, members, lookup);
      if (agg === "earliest" || agg === "latest") return textWidth(formatDate(String(value), String(value).length > 10));
      return textWidth(typeof value === "number" ? formatNumber(value, numberFormatFor(field, target)) : String(value));
    }
    case "formula":
      if (value && typeof value === "object" && "error" in value) return 60;
      return textWidth(typeof value === "number" ? formatNumber(value, field.config) : Array.isArray(value) ? value.join(", ") : String(value));
    default:
      return textWidth(String(value));
  }
}

/** `extra`: room a cell needs besides its value (the name column's controls), for every row or per row. */
export function fitWidth(field: Field, rows: Row[], members: User[], lookup: (id: string) => Field | undefined,
  extra: number | ((row: Row, index: number) => number) = 0): number {
  const header = field.header === "icon" || field.header === "none" ? 56 : textWidth(field.name, 650, 13.5) + (field.header === "text" ? 42 : 64);
  const more = typeof extra === "number" ? () => extra : extra;
  let content = 0;
  rows.forEach((r, i) => { content = Math.max(content, contentWidth(field, r.values?.[field.id], members, lookup) + more(r, i)); });
  // cell padding + caret for popover-style editors
  const chrome = 22 + (isMultiValued(field.type) || field.type === "long_text" ? 20 : 0);
  return Math.round(Math.max(80, Math.min(560, Math.max(header, content + chrome))));
}
