/** A board as one HTML file (the "HTML" export): the items in the board's layout (a section per group in the group's
 *  color, select columns as colored labels) in the reader's color scheme. The file holds no script, no picture and no
 *  link to this server: it reads the same offline. The texts come from the server (`POST /boards/{id}/export`, format
 *  `table`); the label colors come from the columns' options. */
import type { ExportTable } from "../lib/types";
import { COLORS } from "../lib/util";
import { GROUP_COLUMN } from "../pages/exportOptions";

/** A column's part that the file needs: its type's alignment and its options. */
export interface HtmlColumn { id: string; config?: Record<string, unknown> | null }

export interface BoardHtmlInput {
  table: ExportTable;
  /** The board's columns (for the options of select columns). */
  fields: HtmlColumn[];
  /** The scheme's tokens (theme/engine.ts `schemeVars`). */
  vars: Record<string, string>;
  mode: "light" | "dark";
  /** The line under the title, e.g. "exported December 14, 2026". */
  exported: string;
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ESCAPES[c]);

const colorOf = (c: unknown): string => ((COLORS as readonly string[]).includes(String(c)) ? String(c) : "slate");

interface Option { label: string; color: string }

function optionsOf(field: HtmlColumn | undefined): Map<string, Option> {
  const raw = field?.config?.options;
  const out = new Map<string, Option>();
  if (!Array.isArray(raw)) return out;
  for (const o of raw) {
    const label = typeof o?.label === "string" ? o.label : "";
    if (label && !out.has(label)) out.set(label, { label, color: colorOf(o.color) });
  }
  return out;
}

/** The options that a cell's text names. The server joins the labels of a multi select with ", ", and a label can hold
 *  ", " itself: the longest label that starts the rest of the text wins. Null when a part of the text is no label. */
export function labelsIn(text: string, options: Map<string, Option>): Option[] | null {
  const whole = options.get(text);
  if (whole) return [whole];
  const byLength = [...options.values()].sort((a, b) => b.label.length - a.label.length);
  const found: Option[] = [];
  let rest = text;
  while (rest) {
    const hit = byLength.find((o) => rest === o.label || rest.startsWith(o.label + ", "));
    if (!hit) return null;
    found.push(hit);
    rest = rest.slice(hit.label.length + 2);
  }
  return found.length ? found : null;
}

const RIGHT = new Set(["number", "auto_number", "subitem_math"]);
const CENTER = new Set(["checkbox", "single_select", "button"]);
const alignOf = (type: string) => (RIGHT.has(type) ? "r" : CENTER.has(type) ? "c" : "");

/** Only an address that opens a web page or a mail program becomes a link. */
const WEB = /^https?:\/\/[^\s<>"']+$/i;
const MAIL = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/;

function cell(text: string, type: string, options: Map<string, Option>): string {
  if (!text) return "";
  if (type === "single_select" || type === "multi_select") {
    const labels = labelsIn(text, options);
    if (labels) {
      const cls = type === "single_select" ? "status" : "pill";
      return labels.map((o) => `<span class="${cls} c-${o.color}">${esc(o.label)}</span>`).join(type === "single_select" ? "" : " ");
    }
  }
  if (type === "url" && WEB.test(text)) return `<a href="${esc(text)}" rel="noopener noreferrer">${esc(text)}</a>`;
  if (type === "email" && MAIL.test(text)) return `<a href="mailto:${esc(text)}">${esc(text)}</a>`;
  return esc(text);
}

const CSS = `
*{box-sizing:border-box}
html{color-scheme:var(--mode)}
body{margin:0;padding:28px 32px 48px;background:var(--bg);color:var(--text);font:14px/1.45 "Hanken Grotesk Variable","Hanken Grotesk",system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
h1,h2{font-family:"Bricolage Grotesque Variable","Bricolage Grotesque",system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;letter-spacing:-0.01em;margin:0}
h1{font-size:28px;line-height:1.2}
.meta{color:var(--hint);font-size:13px;margin:4px 0 22px}
section{--c:var(--c-slate);margin:0 0 30px}
h2{font-size:17.5px;font-weight:700;color:rgb(var(--c));padding:0 0 6px;display:flex;align-items:baseline;gap:8px}
.count{font-size:12px;font-weight:600;color:var(--hint)}
.wrap{overflow-x:auto;border:1px solid var(--border);border-left:4px solid rgb(var(--c));border-radius:10px;background:var(--surface)}
table{border-collapse:collapse;width:100%}
th,td{padding:7px 12px;text-align:left;vertical-align:middle;border-bottom:1px solid var(--border);border-right:1px solid var(--border)}
th:last-child,td:last-child{border-right:none}
tbody tr:last-child td{border-bottom:none}
th{font-size:13px;font-weight:650;color:var(--muted);background:var(--surface-2);white-space:nowrap;border-bottom-color:var(--border-strong)}
td{white-space:pre-wrap;overflow-wrap:anywhere;min-width:90px;max-width:460px}
td:first-child{font-weight:600;min-width:200px}
.r{text-align:right;font-variant-numeric:tabular-nums}
.c{text-align:center}
a{color:var(--accent)}
.pill{--c:var(--c-slate);display:inline-block;padding:1px 10px;margin:1px 0;border-radius:99px;font-size:13px;font-weight:600;white-space:nowrap;background:rgba(var(--c),0.14);color:rgb(var(--c));border:1px solid rgba(var(--c),0.25)}
html[data-theme="light"] .pill{background:rgba(var(--c),0.16);color:color-mix(in srgb,rgb(var(--c)) 55%,#000)}
.status{--c:var(--c-slate);display:block;padding:4px 10px;border-radius:7px;font-weight:650;text-align:center;white-space:nowrap;color:var(--on-fill);background:rgb(var(--c))}
.empty{color:var(--hint)}
${COLORS.map((c) => `.c-${c}{--c:var(--c-${c})}`).join("")}
@media print{body{padding:0}.wrap{overflow:visible}th{-webkit-print-color-adjust:exact;print-color-adjust:exact}.pill,.status{-webkit-print-color-adjust:exact;print-color-adjust:exact}}
`.trim();

/** A token's value may not end the style element or the rule that holds it. */
const safeValue = (v: string) => v.replace(/[<>{};]/g, "");

export function boardHtml({ table: t, fields, vars, mode, exported }: BoardHtmlInput): string {
  const groupAt = t.columns.findIndex((c) => c.id === GROUP_COLUMN);
  const columns = t.columns.map((c, i) => ({ ...c, at: i })).filter((c) => c.id !== GROUP_COLUMN);
  const byId = new Map(fields.map((f) => [f.id, f]));
  const options = columns.map((c) => optionsOf(byId.get(c.id)));
  const all = t.rows.map((_, i) => i);
  const sections = groupAt < 0
    ? [{ name: "", color: "slate", rows: all }]
    : t.groups.map((g) => ({ name: g.name, color: colorOf(g.color), rows: all.filter((i) => t.rows[i].group_id === g.id) })).filter((s) => s.rows.length);

  const head = `<thead><tr>${columns.map((c) => `<th${alignOf(c.type) ? ` class="${alignOf(c.type)}"` : ""}>${esc(c.name)}</th>`).join("")}</tr></thead>`;
  const row = (r: number) => `<tr>${columns.map((c, i) => {
    const a = alignOf(c.type);
    return `<td${a ? ` class="${a}"` : ""}>${cell(t.rows[r].cells[c.at] ?? "", c.type, options[i])}</td>`;
  }).join("")}</tr>`;
  const body = sections.map((s) => [
    `<section class="c-${s.color}">`,
    s.name ? `<h2>${esc(s.name)} <span class="count">${s.rows.length.toLocaleString("en-US")}</span></h2>` : "",
    `<div class="wrap"><table>${head}<tbody>`,
    s.rows.map(row).join("\n"),
    "</tbody></table></div></section>",
  ].join("\n")).join("\n");

  const n = t.rows.length;
  const root = Object.entries(vars).filter(([k]) => /^--[\w-]+$/.test(k)).map(([k, v]) => `${k}:${safeValue(v)}`).join(";");
  return [
    "<!DOCTYPE html>",
    `<html lang="en" data-theme="${mode}">`,
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${esc(t.title)}</title>`,
    `<style>:root{--mode:${mode};${root}}\n${CSS}</style>`,
    "</head>",
    "<body>",
    `<h1>${esc(t.title)}</h1>`,
    `<p class="meta">${n.toLocaleString("en-US")} ${n === 1 ? "item" : "items"} · ${esc(exported)}</p>`,
    n ? body : '<p class="empty">No items.</p>',
    "</body>",
    "</html>",
    "",
  ].join("\n");
}
