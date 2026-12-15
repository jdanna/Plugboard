/** A board as one HTML file (the "HTML" export): the items in the board's layout (a section per group in the group's
 *  color, select columns as colored labels) in the reader's color scheme. The file holds no picture and no address of
 *  this server or of another: it reads the same offline. Each group has the board's summary row. Its one script is
 *  in the file: a search box that narrows the items while the reader types, group names that close and open their
 *  group, column names that sort the items, and column edges that the reader drags (or moves with ← and →) to resize
 *  a column. Without the script the file still shows every item. The texts come from the server (`POST /boards/{id}/export`, format
 *  `table`); the label colors come from the columns' options. */
import type { ExportTable } from "../lib/types";
import type { SummaryData } from "./summaryData";
import { COLORS } from "../lib/util";
import { GROUP_COLUMN } from "../pages/exportOptions";

/** A column's part that the file needs: its options, and its width on the board in pixels (none: as wide as its
 *  content needs). */
export interface HtmlColumn { id: string; config?: Record<string, unknown> | null; width?: number | null }

export interface BoardHtmlInput {
  table: ExportTable;
  /** The board's columns (for the options of select columns). */
  fields: HtmlColumn[];
  /** The scheme's tokens (theme/engine.ts `schemeVars`). */
  vars: Record<string, string>;
  mode: "light" | "dark";
  /** The summary row of each group, by the group's id ("" when the file has no groups): one entry for each column of
   *  `table.columns`, null for a column without a value. Absent: no summary rows. */
  summaries?: Record<string, (SummaryData | null)[]>;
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
.meta{color:var(--hint);font-size:13px;margin:4px 0 14px}
.bar{position:sticky;top:0;z-index:2;background:var(--bg);padding:8px 0 14px;display:none}
.js .bar{display:block}
.bar input{width:320px;max-width:100%;padding:7px 12px;border-radius:9px;border:1px solid var(--border-strong);background:var(--surface);color:var(--text);font:inherit}
.bar input::placeholder{color:var(--hint)}
.bar input:focus{outline:2px solid var(--accent);outline-offset:1px}
.fixed .wrap{display:inline-block;max-width:100%;vertical-align:top}
.fixed table{table-layout:fixed}
.fixed td,.fixed th{min-width:0;max-width:none;overflow:hidden}
.fixed th{text-overflow:ellipsis}
th{position:relative}
.rz{position:absolute;top:0;right:-4px;width:9px;height:100%;cursor:col-resize;touch-action:none;z-index:1}
.rz:hover,.rz:focus-visible,.rz.on{background:rgba(var(--accent-rgb),0.45);outline:none}
.resizing{cursor:col-resize;user-select:none}
[hidden]{display:none!important}
section{--c:var(--c-slate);margin:0 0 30px}
h2{font-size:17.5px;font-weight:700;color:rgb(var(--c));padding:0 0 6px;display:flex;align-items:baseline;gap:8px}
.tog,.sort{all:unset;cursor:pointer;border-radius:6px}
.tog:focus-visible,.sort:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.chev{display:none;width:16px;font-size:13px}
.js .chev{display:inline-block}
.shut .chev{transform:rotate(-90deg)}
.shut .wrap{display:none}
.searching .shut .wrap{display:block}
.fixed.searching .shut .wrap{display:inline-block}
.sort{display:block;width:100%;overflow:hidden;text-overflow:ellipsis}
th.r .sort{text-align:right}
th.c .sort{text-align:center}
.dir{margin-left:5px;color:var(--accent)}
tfoot td{border-bottom:none;border-top:1px solid var(--border-strong);border-right-color:transparent;color:var(--muted);font-size:13px;font-weight:400;text-align:center;white-space:nowrap;font-variant-numeric:tabular-nums}
tfoot td:first-child{text-align:left;font-weight:400}
.st{font-size:11.5px;font-weight:650;color:var(--subtle);letter-spacing:0.02em;margin-right:5px}
.tag{font-size:12px;font-weight:650;color:var(--hint);text-transform:uppercase;letter-spacing:0.04em}
.dist{display:flex;height:8px;border-radius:99px;overflow:hidden;background:var(--surface-3)}
.dist span{background:rgb(var(--c))}
.searching tfoot{display:none}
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
@media print{body{padding:0}.bar,.rz,.chev{display:none!important}.shut .wrap{display:block}.dist span{-webkit-print-color-adjust:exact;print-color-adjust:exact}.wrap{overflow:visible}th{-webkit-print-color-adjust:exact;print-color-adjust:exact}.pill,.status{-webkit-print-color-adjust:exact;print-color-adjust:exact}}
`.trim();

/** The file's script. It reads only the page it is in. Search: an item shows when its text holds every typed word; a
 *  group without a shown item hides, a closed group with one opens, the counts follow and the summary rows hide (they
 *  count every item). Groups: a click on a group's name closes or opens it. Sort: a click on a column's name sorts the
 *  items of each group by the column's text, as numbers in a number column, then the other way, then as exported.
 *  Resize: the columns of every group get the same fixed widths (the board's, or the widest content of each), so one
 *  drag resizes a column in every group. */
const SCRIPT = [
  "(function(){",
  "var d=document,root=d.documentElement,tables=[].slice.call(d.querySelectorAll('table'));",
  "if(!tables.length)return;root.classList.add('js');",
  "var each=function(list,f){[].forEach.call(list,f)};",
  "var input=d.getElementById('q'),meta=d.getElementById('n'),none=d.getElementById('none'),total=d.querySelectorAll('tbody tr').length;",
  "var texts=new Map();each(d.querySelectorAll('tbody tr'),function(tr,i){tr._i=i;texts.set(tr,tr.textContent.toLowerCase())});",
  "var word=function(n){return n.toLocaleString('en-US')+(n===1?' item':' items')};",
  "function search(){var words=input.value.toLowerCase().split(/\\s+/).filter(Boolean),shown=0;",
  "each(d.querySelectorAll('section'),function(sec){var n=0;each(sec.querySelectorAll('tbody tr'),function(tr){",
  "var t=texts.get(tr),ok=words.every(function(w){return t.indexOf(w)>=0});tr.hidden=!ok;if(ok)n++});",
  "sec.hidden=!n;var c=sec.querySelector('.count');if(c)c.textContent=n.toLocaleString('en-US');shown+=n});",
  "d.body.classList.toggle('searching',words.length>0);",
  "meta.textContent=words.length?shown.toLocaleString('en-US')+' of '+word(total):word(total);none.hidden=shown>0}",
  "input.addEventListener('input',search);",
  "d.addEventListener('keydown',function(e){if(e.key==='/'&&d.activeElement!==input){e.preventDefault();input.focus()}",
  "else if(e.key==='Escape'&&d.activeElement===input&&input.value){input.value='';search()}});",
  "each(d.querySelectorAll('.tog'),function(b){b.setAttribute('aria-expanded','true');b.addEventListener('click',function(){",
  "var shut=b.closest('section').classList.toggle('shut');b.setAttribute('aria-expanded',shut?'false':'true')})});",
  "var sorted={col:-1,dir:0},collator=new Intl.Collator(undefined,{numeric:true,sensitivity:'base'});",
  "var num=function(t){var n=parseFloat(t.replace(/[^0-9.eE+-]/g,''));return isNaN(n)?null:n};",
  "function sort(col,numeric){sorted.dir=sorted.col===col?(sorted.dir===1?-1:sorted.dir===-1?0:1):1;sorted.col=col;var dir=sorted.dir;",
  "tables.forEach(function(t){var body=t.tBodies[0],rows=[].slice.call(body.rows);",
  "var key=function(tr){var x=tr.cells[col].textContent.trim();return numeric&&x?num(x):x};",
  "rows.sort(function(a,b){if(!dir)return a._i-b._i;var x=key(a),y=key(b),ex=x===''||x===null,ey=y===''||y===null;",
  "if(ex||ey)return ex&&ey?a._i-b._i:ex?1:-1;",
  "var c=numeric?x-y:collator.compare(x,y);return c?c*dir:a._i-b._i});",
  "rows.forEach(function(tr){body.appendChild(tr)});",
  "each(t.querySelectorAll('th'),function(th,i){var on=i===col&&dir;th.setAttribute('aria-sort',on?(dir===1?'ascending':'descending'):'none');",
  "th.querySelector('.dir').textContent=on?(dir===1?'\\u25B2':'\\u25BC'):''})})}",
  "var MIN=48,cols=tables[0].querySelectorAll('th').length,w=[];",
  "tables.forEach(function(t){each(t.querySelectorAll('th'),function(th,i){",
  "var set=parseFloat(th.getAttribute('data-w'));w[i]=set>0?set:Math.max(w[i]||0,Math.ceil(th.getBoundingClientRect().width))})});",
  "var groups=tables.map(function(t){var g=d.createElement('colgroup');for(var i=0;i<cols;i++)g.appendChild(d.createElement('col'));t.insertBefore(g,t.firstChild);return g});",
  "function apply(){var all=0;w.forEach(function(x){all+=x});tables.forEach(function(t,k){t.style.width=all+'px';",
  "each(groups[k].children,function(c,i){c.style.width=w[i]+'px'})})}",
  "apply();d.body.classList.add('fixed');",
  "tables.forEach(function(t){each(t.querySelectorAll('th'),function(th,i){",
  "th.setAttribute('aria-sort','none');th.querySelector('.sort').addEventListener('click',function(){sort(i,th.classList.contains('r'))});",
  "var h=d.createElement('span');h.className='rz';h.tabIndex=0;h.setAttribute('role','separator');h.setAttribute('aria-orientation','vertical');",
  "h.setAttribute('aria-label','Resize column '+th.textContent);th.appendChild(h);",
  "h.addEventListener('pointerdown',function(e){e.preventDefault();var x=e.clientX,from=w[i];h.setPointerCapture(e.pointerId);h.classList.add('on');d.body.classList.add('resizing');",
  "var move=function(ev){w[i]=Math.max(MIN,from+ev.clientX-x);apply()};",
  "var up=function(){h.removeEventListener('pointermove',move);h.removeEventListener('pointerup',up);h.removeEventListener('pointercancel',up);h.classList.remove('on');d.body.classList.remove('resizing')};",
  "h.addEventListener('pointermove',move);h.addEventListener('pointerup',up);h.addEventListener('pointercancel',up)});",
  "h.addEventListener('keydown',function(e){var by=e.key==='ArrowRight'?16:e.key==='ArrowLeft'?-16:0;if(!by)return;e.preventDefault();w[i]=Math.max(MIN,w[i]+by);apply()})})});",
  "})();",
].join("\n");

/** A token's value may not end the style element or the rule that holds it. */
const safeValue = (v: string) => v.replace(/[<>{};]/g, "");

function summaryCell(d: SummaryData | null | undefined): string {
  if (!d) return "";
  if (d.kind === "dist") {
    const parts = d.segments.map((x) => `<span class="c-${colorOf(x.color)}" style="width:${((x.n / d.total) * 100).toFixed(2)}%" title="${x.n}"></span>`);
    return `<div class="dist">${parts.join("")}</div>`;
  }
  return `${d.tag ? `<span class="st">${esc(d.tag)}</span>` : ""}${esc(d.text)}`;
}

export function boardHtml({ table: t, fields, vars, mode, exported, summaries }: BoardHtmlInput): string {
  const groupAt = t.columns.findIndex((c) => c.id === GROUP_COLUMN);
  const columns = t.columns.map((c, i) => ({ ...c, at: i })).filter((c) => c.id !== GROUP_COLUMN);
  const byId = new Map(fields.map((f) => [f.id, f]));
  const options = columns.map((c) => optionsOf(byId.get(c.id)));
  const all = t.rows.map((_, i) => i);
  const sections = groupAt < 0
    ? [{ id: "", name: "", color: "slate", rows: all }]
    : t.groups.map((g) => ({ id: g.id, name: g.name, color: colorOf(g.color), rows: all.filter((i) => t.rows[i].group_id === g.id) })).filter((s) => s.rows.length);

  const head = `<thead><tr>${columns.map((c) => {
    const a = alignOf(c.type), width = byId.get(c.id)?.width;
    return `<th${a ? ` class="${a}"` : ""}${width && width > 0 ? ` data-w="${Math.round(width)}"` : ""}><button type="button" class="sort">${esc(c.name)}<span class="dir"></span></button></th>`;
  }).join("")}</tr></thead>`;
  const count = (k: number) => `${k.toLocaleString("en-US")} ${k === 1 ? "item" : "items"}`;
  const foot = (id: string, k: number) => {
    const cells = summaries?.[id];
    if (!cells) return "";
    return `<tfoot><tr>${columns.map((c, i) => `<td>${i === 0 ? `<span class="tag">${count(k)}</span>` : summaryCell(cells[c.at])}</td>`).join("")}</tr></tfoot>`;
  };
  const row = (r: number) => `<tr>${columns.map((c, i) => {
    const a = alignOf(c.type);
    return `<td${a ? ` class="${a}"` : ""}>${cell(t.rows[r].cells[c.at] ?? "", c.type, options[i])}</td>`;
  }).join("")}</tr>`;
  const body = sections.map((s) => [
    `<section class="c-${s.color}">`,
    s.name ? `<h2><button type="button" class="tog"><span class="chev">▾</span>${esc(s.name)}</button> <span class="count">${s.rows.length.toLocaleString("en-US")}</span></h2>` : "",
    `<div class="wrap"><table>${head}<tbody>`,
    s.rows.map(row).join("\n"),
    `</tbody>${foot(s.id, s.rows.length)}</table></div></section>`,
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
    `<p class="meta"><span id="n">${count(n)}</span> · ${esc(exported)}</p>`,
    n ? '<div class="bar"><input id="q" type="search" placeholder="Search" aria-label="Search the items" autocomplete="off"></div>' : "",
    n ? body : '<p class="empty">No items.</p>',
    n ? '<p class="empty" id="none" hidden>No item matches the search.</p>' : "",
    n ? `<script>\n${SCRIPT}\n</script>` : "",
    "</body>",
    "</html>",
    "",
  ].join("\n");
}
