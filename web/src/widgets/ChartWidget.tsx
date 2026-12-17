/** A chart over one or more boards (chartData.ts works out the numbers): bars (up or across, side by side or stacked),
 *  lines, a pie or a heatmap, drawn as SVG. Hovering shows every series' value at a category; "Show as table" lists them
 *  all. Series take their option's color when they have one, else the chart palette's next slot (--chart-1…8),
 *  which starts again after the eighth. */
import { BarChartIcon, PieChartIcon, TableIcon } from "@radix-ui/react-icons";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Field as FormField, Segmented, Select, Skeleton, SwitchRow } from "../components/ui/primitives";
import { isCategoryColumn, isMeasureColumn, type Category } from "../fields/categories";
import { textWidth } from "../fields/measure";
import { numberFormatFor } from "../fields/types";
import { useWorkspace } from "../layout/workspace";
import { useMembers } from "../lib/hooks";
import { cvar, cx, formatNumber } from "../lib/util";
import { localWeekStart } from "./calendarLayout";
import { chartData, heatPercent, niceTicks, pieNote, pieSlices, type ChartData, type Series } from "./chartData";
import { useFrame, useWidgetSearch, WidgetFrame } from "./frame";
import { boardsTitle, ColumnSelect, MissingHint, SourceList, sourceColumns, sourcesFailed, useSources, useSourceControls, useWidgetSettings, type SetupProps } from "./sources";
import { GROUP, type Aggregate, type Bucket, type ChartKind, type ChartWidget } from "./types";

const KINDS: { value: ChartKind; label: string }[] = [
  { value: "bar", label: "Bar" }, { value: "line", label: "Line" }, { value: "pie", label: "Pie" }, { value: "heatmap", label: "Heatmap" },
];

export function ChartWidgetView({ widget }: { widget: ChartWidget }) {
  const ws = useWorkspace();
  const members = useMembers(ws?.id);
  const search = useWidgetSearch("Search items");
  const { data, loading, missing, error: loadError, retry } = useSources(widget.sources, search.q, undefined, (s) => sourceColumns(widget, s));
  const { onChange, editable } = useFrame();
  const settings = useWidgetSettings(widget, ChartSetup);
  const controls = useSourceControls(widget, data);
  const [table, setTable] = useState(false);
  const weekStart = useMemo(localWeekStart, []);
  const chart = useMemo(() => chartData(data, members.data ?? [], widget.bucket ?? "month", weekStart), [data, members.data, widget.bucket, weekStart]);
  const kind = widget.chart ?? "bar";
  const title = boardsTitle(data.map((d) => d.board), "Chart");
  return (
    <WidgetFrame search={search} title={title} hint={chart.measure} className="chart-widget"
      menu={[
        ...controls.entries, settings.entry,
        editable && { kind: "sub", label: "Chart", icon: <BarChartIcon />, items: KINDS.map((k) => ({
          kind: "check", label: k.label, checked: kind === k.value, onChange: () => onChange({ chart: k.value }, true) })) },
        { kind: "check", label: "Show as table", checked: table, onChange: setTable },
        { kind: "separator" },
      ]}>
      {loading ? <Skeleton rows={Math.max(2, widget.h - 4)} /> : !chart.categories.length ? (
        sourcesFailed(loadError) ? <MissingHint count={missing} error={loadError} retry={retry} />
          : <p className="hint">{missing ? "The boards this chart reads couldn't be loaded." : search.q ? "No items match." : "Nothing to chart yet."}</p>
      ) : table ? <ChartTable chart={chart} kind={kind} /> : (
        <Chart chart={chart} kind={kind} horizontal={!!widget.horizontal} stacked={!!widget.stacked} splits={!!widget.label_splits} />
      )}
      {settings.dialog}
      {controls.popover}
    </WidgetFrame>
  );
}

// ── shared drawing ───────────────────────────────────────────────────────

/** Color per series: its option's, or the next palette slot (in series order, so a series keeps its color). The palette
 *  starts again after its eighth color: the legend, the split names and the tooltip tell such series apart. */
function colors(series: { color?: string | null }[]): string[] {
  let slot = 0;
  return series.map((s) => (s.color ? `rgb(${cvar(s.color)})` : `var(--chart-${(slot++ % 8) + 1})`));
}

const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const formatTick = (v: number) => (Math.abs(v) >= 1000 ? compact.format(v) : String(Math.round(v * 100) / 100));

/** A value as its column shows numbers (counts plainly; averages to two decimals unless the column sets its own). */
function formatValue(s: Series | undefined, v: number | null): string {
  if (v === null) return "—";
  const fmt = s?.field ? numberFormatFor(s.field) : {};
  return formatNumber(fmt.decimals == null ? Math.round(v * 100) / 100 : v, fmt);
}

function useSize() {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setSize({ w: Math.floor(e.contentRect.width), h: Math.floor(e.contentRect.height) }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, size] as const;
}

/** Text cut to fit `max` px, with an ellipsis. */
function fit(text: string, max: number, size = 12, weight = 400): string {
  if (textWidth(text, weight, size) <= max) return text;
  let lo = 0, hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (textWidth(text.slice(0, mid) + "…", weight, size) <= max) lo = mid; else hi = mid - 1;
  }
  return lo ? text.slice(0, lo) + "…" : "";
}

/** A tooltip at a point in the viewport (`clientX`, `clientY`). */
interface Tip { x: number; y: number; title: string; rows: { color: string; label: string; value: string; line?: boolean }[] }

/** The tooltip over the page, not inside the chart (which would clip it, or scroll to it): right of the pointer, or left
 *  of it near the window's right edge, and kept above the window's bottom. Scrolling away hides it. */
function TipBox({ tip, onHide }: { tip: Tip | null; onHide: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !tip) return;
    const { width, height } = el.getBoundingClientRect();
    const left = tip.x + 12 + width <= window.innerWidth - 8 ? tip.x + 12 : tip.x - 12 - width;
    el.style.left = `${Math.max(8, left)}px`;
    el.style.top = `${Math.max(8, Math.min(tip.y - 8, window.innerHeight - 8 - height))}px`;
  }, [tip]);
  useEffect(() => {
    if (!tip) return;
    window.addEventListener("scroll", onHide, { capture: true, passive: true });
    return () => window.removeEventListener("scroll", onHide, { capture: true });
  }, [tip, onHide]);
  if (!tip) return null;
  return createPortal(
    <div ref={ref} className="chart-tip">
      <div className="chart-tip-title">{tip.title}</div>
      {tip.rows.map((r, i) => (
        <div key={i} className="chart-tip-row">
          <span className={cx("chart-key", r.line && "line")} style={{ background: r.color }} />
          <strong className="num">{r.value}</strong>
          <span className="truncate">{r.label}</span>
        </div>
      ))}
    </div>,
    document.body,
  );
}

function Legend({ items, line }: { items: { label: string; color: string }[]; line?: boolean }) {
  return (
    <div className="chart-legend">
      {items.map((it, i) => (
        <span key={i} className="chart-legend-item"><span className={cx("chart-key", line && "line")} style={{ background: it.color }} />{it.label}</span>
      ))}
    </div>
  );
}

/** A bar's outline: square where it leaves the baseline, 4px rounded at its data end. */
function barPath(x: number, y: number, w: number, h: number, end: "top" | "bottom" | "right" | "left", round = true): string {
  if (w <= 0 || h <= 0) return "";
  const r = round ? Math.min(4, w / 2, h / 2) : 0;
  const x2 = x + w, y2 = y + h;
  switch (end) {
    case "top": return `M${x},${y2}V${y + r}Q${x},${y} ${x + r},${y}H${x2 - r}Q${x2},${y} ${x2},${y + r}V${y2}Z`;
    case "bottom": return `M${x},${y}V${y2 - r}Q${x},${y2} ${x + r},${y2}H${x2 - r}Q${x2},${y2} ${x2},${y2 - r}V${y}Z`;
    case "right": return `M${x},${y}H${x2 - r}Q${x2},${y} ${x2},${y + r}V${y2 - r}Q${x2},${y2} ${x2 - r},${y2}H${x}Z`;
    case "left": return `M${x2},${y}H${x + r}Q${x},${y} ${x},${y + r}V${y2 - r}Q${x},${y2} ${x + r},${y2}H${x2}Z`;
  }
}

function Chart({ chart, kind, horizontal, stacked, splits }: { chart: ChartData; kind: ChartKind; horizontal: boolean; stacked: boolean; splits: boolean }) {
  const [ref, size] = useSize();
  const [tip, setTip] = useState<Tip | null>(null);
  const hideTip = useMemo(() => () => setTip(null), []);
  // Kept between renders, so the memoized drawings skip the re-render each tooltip move makes here.
  const palette = useMemo(() => colors(chart.series), [chart.series]);
  // Bars naming their splits need no legend.
  const legend = chart.series.length > 1 && kind !== "pie" && kind !== "heatmap" && !(kind === "bar" && splits)
    ? <Legend items={chart.series.map((s, i) => ({ label: s.label, color: palette[i] }))} line={kind === "line"} /> : null;
  const props = { chart, palette, w: size.w, h: size.h, setTip };
  return (
    <div className="chart">
      {legend}
      <div ref={ref} className={cx("chart-plot", kind === "bar" && horizontal && "scroll")} onPointerLeave={hideTip}>
        {size.w > 0 && (kind === "line" ? <LineChart {...props} />
          : kind === "pie" ? <PieChart {...props} />
          : kind === "heatmap" ? <Heatmap {...props} />
          : horizontal ? <BarsAcross {...props} stacked={stacked} splits={splits && chart.series.length > 1} />
          : <BarsUp {...props} stacked={stacked} splits={splits && chart.series.length > 1} />)}
        <TipBox tip={tip} onHide={hideTip} />
      </div>
    </div>
  );
}

interface DrawProps { chart: ChartData; palette: string[]; w: number; h: number; setTip: (t: Tip | null) => void }

/** The series' values at a category, for the tooltip: those at zero or empty left out, unless every one is. */
function tipRows(chart: ChartData, palette: string[], i: number, line = false): Tip["rows"] {
  const rows = chart.series.map((s, j) => ({ color: palette[j], label: s.measure && s.measure !== chart.measure ? `${s.label} · ${s.measure}` : s.label, value: formatValue(s, s.values[i]), line, v: s.values[i] }));
  const some = rows.filter((r) => r.v);
  return (some.length ? some : rows).map(({ v: _, ...r }) => r);
}

/** The largest of `f` over `items`, at least `start`. A loop, not `Math.max(...list)`: a spread of a long list throws. */
function maxOf<T>(items: readonly T[], f: (item: T, i: number) => number, start = -Infinity): number {
  let max = start;
  for (let i = 0; i < items.length; i++) {
    const v = f(items[i], i);
    if (v > max) max = v;
  }
  return max;
}

/** The value range bars and lines cover (stacks add up their series). */
function extent(chart: ChartData, stacked: boolean): [number, number] {
  let lo = 0, hi = 0;
  if (stacked) {
    for (let i = 0; i < chart.categories.length; i++) {
      let up = 0, down = 0;
      for (const s of chart.series) {
        const v = s.values[i] ?? 0;
        if (v > 0) up += v; else down += v;
      }
      hi = Math.max(hi, up); lo = Math.min(lo, down);
    }
  } else {
    for (const s of chart.series) {
      for (const v of s.values) {
        if (v === null) continue;
        hi = Math.max(hi, v); lo = Math.min(lo, v);
      }
    }
  }
  return [lo, hi];
}

const AXIS = 12;  // axis text size
const SPLIT = 10.5;  // split names' text size (.chart-split)

/** A category's labels: a lone bar its value, a stack its total (when its series add up), and bars side by side each
 *  their own value (a total over them would read as the tallest one's). */
function barLabels(chart: ChartData, i: number, stacked: boolean): { total: string | null; each: boolean } {
  const vals = chart.series.map((s) => s.values[i]).filter((v): v is number => v !== null && v !== 0);
  if (!vals.length) return { total: null, each: false };
  if (chart.series.length === 1 || (stacked && chart.additive)) return { total: formatValue(chart.series[0], vals.reduce((a, b) => a + b, 0)), each: false };
  return { total: null, each: !stacked };
}

/** A bar's value: as its column shows it (form 0), as a plain number (1), or to one decimal (2); "" for none (-1). */
const valueLabel = (s: Series, v: number, form: number) =>
  form === 0 ? formatValue(s, v) : form === 1 ? formatTick(v) : form === 2 ? String(Math.round(v * 10) / 10) : "";

/** The far end of a category's bars: the top of its stack or tallest bar, and the bottom of its negative ones. */
function barEnds(chart: ChartData, i: number, stacked: boolean): [number, number] {
  const vals = chart.series.map((s) => s.values[i] ?? 0);
  if (stacked) return [vals.filter((v) => v > 0).reduce((a, b) => a + b, 0), vals.filter((v) => v < 0).reduce((a, b) => a + b, 0)];
  return [Math.max(0, ...vals), Math.min(0, ...vals)];
}

/** Where each series' bar sits among a category's bars side by side, and how many places the category takes. Bars keep a
 *  place per series (an empty one leaves a gap), so color and position both tell them apart; `packed` (splits name every
 *  bar) closes the gaps, the category's bars side by side and centered. */
function places(chart: ChartData, i: number, packed: boolean): { at: number[]; count: number } {
  if (!packed) return { at: chart.series.map((_, j) => j), count: chart.series.length };
  let n = 0;
  const at = chart.series.map((s) => (s.values[i] ? n++ : -1));
  return { at, count: Math.max(1, n) };
}

/** Bars side by side in the fullest category: what each bar's thickness is shared by. */
const barGroups = (chart: ChartData, stacked: boolean, packed: boolean) =>
  stacked ? 1 : maxOf(chart.categories, (_, i) => places(chart, i, packed).count, 1);

/** A split's name cut to `max` px, or nothing when that would leave only a stub of it. */
function splitFit(label: string, max: number): string {
  const text = fit(label, max, SPLIT, 500);
  return text === label || text.length >= 5 ? text : "";
}

/** A split's name inside its bar, at the end on the baseline: across the bar when every name fits the bars' width, else
 *  running up it, cut to the bar's length; left out of bars too short for it. */
function SplitOnBar({ label, x, w, base, len, up, across }: { label: string; x: number; w: number; base: number; len: number; up: boolean; across: boolean }) {
  const at = up ? base - 5 : base + 5;
  if (across) {
    return len < 16 ? null : <text className="chart-split on-bar" x={x + w / 2} y={at} dy={up ? 0 : "0.75em"} textAnchor="middle">{label}</text>;
  }
  const text = w >= 13 ? splitFit(label, len - 10) : "";
  return text ? (
    <text className="chart-split on-bar" x={x + w / 2} y={at} dy="0.35em" textAnchor={up ? "start" : "end"} transform={`rotate(-90 ${x + w / 2} ${at})`}>{text}</text>
  ) : null;
}

/** Bars standing up from the baseline, one band per category; `splits` names each series at the bottom of its bar. */
const BarsUp = memo(function BarsUp({ chart, palette, w, h, setTip, stacked, splits }: DrawProps & { stacked: boolean; splits: boolean }) {
  const ticks = niceTicks(...extent(chart, stacked));
  // Room above the plot for the totals on the tallest bars.
  const left = Math.max(...ticks.map((t) => textWidth(formatTick(t), 400, AXIS))) + 10, bottom = 22, top = 20;
  const pw = Math.max(1, w - left - 4), ph = Math.max(1, h - top - bottom);
  const lo = ticks[0], hi = ticks[ticks.length - 1];
  const y = (v: number) => top + ph * (1 - (v - lo) / (hi - lo));
  const n = chart.categories.length, band = pw / n, groups = barGroups(chart, stacked, splits);
  // Bars take a fixed share of their category's width, so the gaps between categories keep their proportion at any size.
  const thick = Math.max(2, (band * 0.9 - (groups - 1) * 2) / groups);
  // Category labels: every k-th when they'd crowd.
  const every = Math.max(1, Math.ceil(70 / band));
  // One form for every bar's own value: the fullest that fits over all of them (none: the tooltip and table have them).
  const form = [0, 1, 2].find((k) => chart.series.every((s) => s.values.every((v) => !v || textWidth(valueLabel(s, v, k), 600, AXIS) <= thick + 2))) ?? -1;
  // One direction for every split name: across the bars when they all fit, else up them.
  const across = chart.series.every((s) => textWidth(s.label, 500, SPLIT) <= thick - 6);
  return (
    <svg width={w} height={h} role="img" aria-label={`Bar chart: ${chart.measure} by category`}>
      {ticks.map((t) => (
        <g key={t}>
          <line className="chart-grid" x1={left} x2={left + pw} y1={y(t)} y2={y(t)} />
          <text className="chart-axis" x={left - 6} y={y(t)} dy="0.32em" textAnchor="end">{formatTick(t)}</text>
        </g>
      ))}
      {chart.categories.map((c, i) => {
        const { at, count } = stacked ? { at: [], count: 1 } : places(chart, i, splits);
        const x0 = left + i * band, width = count * thick + (count - 1) * 2, start = x0 + (band - width) / 2;
        const labels = barLabels(chart, i, stacked), ends = barEnds(chart, i, stacked);
        let up = 0, down = 0;
        return (
          <g key={c.key}>
            <rect className="chart-hit" x={x0} y={top} width={band} height={ph}
              onPointerMove={(e) => setTip({ x: e.clientX, y: e.clientY, title: c.label, rows: tipRows(chart, palette, i) })} />
            {chart.series.map((s, j) => {
              const v = s.values[i];
              if (!v) return null;
              if (stacked) {
                const base = v > 0 ? up : down;
                const next = base + v;
                if (v > 0) up = next; else down = next;
                const outermost = chart.series.slice(j + 1).every((t) => !t.values[i] || Math.sign(t.values[i]!) !== Math.sign(v));
                const y1 = y(Math.max(base, next)), y2 = y(Math.min(base, next));
                const gap = outermost ? 0 : 2;
                return (
                  <g key={s.key}>
                    <path className="chart-bar" d={barPath(start, v > 0 ? y1 + gap : y1, thick, y2 - y1 - gap, v > 0 ? "top" : "bottom", outermost)} fill={palette[j]} />
                    {splits && <SplitOnBar label={s.label} x={start} w={thick} base={v > 0 ? y2 : y1} len={y2 - y1 - gap} up={v > 0} across={across} />}
                  </g>
                );
              }
              const y1 = y(Math.max(0, v)), y2 = y(Math.min(0, v)), x_ = start + at[j] * (thick + 2);
              const label = labels.each ? valueLabel(s, v, form) : null;
              return (
                <g key={s.key}>
                  <path className="chart-bar" d={barPath(x_, y1, thick, y2 - y1, v > 0 ? "top" : "bottom")} fill={palette[j]} />
                  {splits && <SplitOnBar label={s.label} x={x_} w={thick} base={v > 0 ? y2 : y1} len={y2 - y1} up={v > 0} across={across} />}
                  {label && (
                    <text className="chart-value" x={x_ + thick / 2} y={v > 0 ? y1 - 5 : y2 + 14} textAnchor="middle">{label}</text>
                  )}
                </g>
              );
            })}
            {labels.total && (
              <text className="chart-value" x={start + width / 2} y={ends[0] > 0 || ends[1] === 0 ? y(ends[0]) - 5 : y(ends[1]) + 14} textAnchor="middle">{labels.total}</text>
            )}
            {i % every === 0 && <text className="chart-axis" x={x0 + band / 2} y={h - 6} textAnchor="middle">{fit(c.short ?? c.label, band * every - 8, AXIS)}</text>}
          </g>
        );
      })}
      <line className="chart-baseline" x1={left} x2={left + pw} y1={y(0)} y2={y(0)} />
    </svg>
  );
});

/** Bars running across from the category labels; scrolls when there are more than fit. `splits` names each series in
 *  small text under its bar (or, stacked, its part of the bar). */
const BarsAcross = memo(function BarsAcross({ chart, palette, w, h, setTip, stacked, splits }: DrawProps & { stacked: boolean; splits: boolean }) {
  const ticks = niceTicks(...extent(chart, stacked));
  const labelW = Math.min(w * 0.35, maxOf(chart.categories, (c) => textWidth(c.label, 400, AXIS)) + 10);
  const groups = barGroups(chart, stacked, splits);
  // Room after the longest bar for its total.
  const widest = maxOf(chart.categories, (_, i) => {
    const l = barLabels(chart, i, stacked);
    return l.total ? textWidth(l.total, 600, AXIS) : l.each ? maxOf(chart.series, (s) => textWidth(formatValue(s, s.values[i]), 600, AXIS)) : 0;
  }, 0);
  const bottom = 20, top = 4, right = 12 + widest;
  const under = splits ? 13 : 0;  // a line under each bar for its split's name
  const band = Math.max((h - top - bottom) / chart.categories.length, groups * 10 + 6, under && (groups * (10 + under) + (groups - 1) * 2) / 0.85);
  const height = Math.max(h, top + bottom + band * chart.categories.length);
  const pw = Math.max(1, w - labelW - right), ph = band * chart.categories.length;
  const lo = ticks[0], hi = ticks[ticks.length - 1];
  const x = (v: number) => labelW + pw * ((v - lo) / (hi - lo));
  const thick = Math.max(2, (band * 0.85 - (groups - 1) * 2) / groups - under);
  // A split's name from the bar's baseline end, as far as its part of the bar goes (or, the last part or a bar of its
  // own, the edge of the chart).
  const splitUnder = (label: string, x1: number, x2: number, y_: number, up: boolean, last: boolean) => {
    const text = splitFit(label, (last ? (up ? w - x1 : x2 - labelW) : x2 - x1) - 4);
    return text && <text className="chart-split" x={up ? x1 + 1 : x2 - 1} y={y_ + thick + 10} textAnchor={up ? "start" : "end"}>{text}</text>;
  };
  return (
    <svg width={w} height={height} role="img" aria-label={`Bar chart: ${chart.measure} by category`}>
      {ticks.map((t) => (
        <g key={t}>
          <line className="chart-grid" x1={x(t)} x2={x(t)} y1={top} y2={top + ph} />
          <text className="chart-axis" x={x(t)} y={top + ph + 14} textAnchor="middle">{formatTick(t)}</text>
        </g>
      ))}
      {chart.categories.map((c, i) => {
        const { at, count } = stacked ? { at: [], count: 1 } : places(chart, i, splits);
        const y0 = top + i * band, height_ = count * (thick + under) + (count - 1) * 2, start = y0 + (band - height_) / 2;
        const labels = barLabels(chart, i, stacked), ends = barEnds(chart, i, stacked);
        let right_ = 0, left_ = 0;
        return (
          <g key={c.key}>
            <rect className="chart-hit" x={0} y={y0} width={w} height={band}
              onPointerMove={(e) => setTip({ x: e.clientX, y: e.clientY, title: c.label, rows: tipRows(chart, palette, i) })} />
            <text className="chart-axis" x={labelW - 8} y={y0 + band / 2} dy="0.32em" textAnchor="end">{fit(c.label, labelW - 10, AXIS)}</text>
            {chart.series.map((s, j) => {
              const v = s.values[i];
              if (!v) return null;
              if (stacked) {
                const base = v > 0 ? right_ : left_;
                const next = base + v;
                if (v > 0) right_ = next; else left_ = next;
                const outermost = chart.series.slice(j + 1).every((t) => !t.values[i] || Math.sign(t.values[i]!) !== Math.sign(v));
                const x1 = x(Math.min(base, next)), x2 = x(Math.max(base, next));
                const gap = outermost ? 0 : 2;
                return (
                  <g key={s.key}>
                    <path className="chart-bar" d={barPath(v > 0 ? x1 : x1 + gap, start, x2 - x1 - gap, thick, v > 0 ? "right" : "left", outermost)} fill={palette[j]} />
                    {splits && splitUnder(s.label, v > 0 ? x1 : x1 + gap, v > 0 ? x2 - gap : x2, start, v > 0, outermost)}
                  </g>
                );
              }
              const x1 = x(Math.min(0, v)), x2 = x(Math.max(0, v)), y_ = start + at[j] * (thick + under + 2);
              return (
                <g key={s.key}>
                  <path className="chart-bar" d={barPath(x1, y_, x2 - x1, thick, v > 0 ? "right" : "left")} fill={palette[j]} />
                  {splits && splitUnder(s.label, x1, x2, y_, v > 0, true)}
                  {labels.each && thick >= 11 && (
                    <text className="chart-value" x={v > 0 ? x2 + 5 : x1 - 5} y={y_ + thick / 2} dy="0.32em"
                      textAnchor={v > 0 ? "start" : "end"}>{formatValue(s, v)}</text>
                  )}
                </g>
              );
            })}
            {labels.total && (
              <text className="chart-value" x={ends[0] > 0 || ends[1] === 0 ? x(ends[0]) + 5 : x(ends[1]) - 5} y={start + thick / 2} dy="0.32em"
                textAnchor={ends[0] > 0 || ends[1] === 0 ? "start" : "end"}>{labels.total}</text>
            )}
          </g>
        );
      })}
      <line className="chart-baseline" x1={x(0)} x2={x(0)} y1={top} y2={top + ph} />
    </svg>
  );
});

const LineChart = memo(function LineChart({ chart, palette, w, h, setTip }: DrawProps) {
  const [hover, setHover] = useState<number | null>(null);
  const ticks = niceTicks(...extent(chart, false));
  const left = Math.max(...ticks.map((t) => textWidth(formatTick(t), 400, AXIS))) + 10, bottom = 22, top = 10, right = 12;
  const pw = Math.max(1, w - left - right), ph = Math.max(1, h - top - bottom);
  const lo = ticks[0], hi = ticks[ticks.length - 1];
  const n = chart.categories.length;
  const x = (i: number) => left + (n === 1 ? pw / 2 : (pw * i) / (n - 1));
  const y = (v: number) => top + ph * (1 - (v - lo) / (hi - lo));
  const step = n > 1 ? pw / (n - 1) : pw;
  const widest = maxOf(chart.categories, (c) => textWidth(c.short ?? c.label, 400, AXIS));
  const every = Math.max(1, Math.ceil((Math.min(widest, 120) + 12) / step));
  const markers = n <= 40;
  const move = (e: React.PointerEvent<SVGRectElement>) => {
    const px = e.nativeEvent.offsetX;
    const i = Math.max(0, Math.min(n - 1, Math.round(n === 1 ? 0 : ((px - left) / pw) * (n - 1))));
    setHover(i);
    setTip({ x: e.currentTarget.ownerSVGElement!.getBoundingClientRect().left + x(i), y: e.clientY, title: chart.categories[i].label, rows: tipRows(chart, palette, i, true) });
  };
  // A line breaks where a value is missing.
  const path = (s: Series) => s.values.map((v, i) => (v === null ? "" : `${i && s.values[i - 1] !== null ? "L" : "M"}${x(i)},${y(v)}`)).join("");
  return (
    <svg width={w} height={h} role="img" aria-label={`Line chart: ${chart.measure} over categories`} onPointerLeave={() => setHover(null)}>
      {ticks.map((t) => (
        <g key={t}>
          <line className="chart-grid" x1={left} x2={left + pw} y1={y(t)} y2={y(t)} />
          <text className="chart-axis" x={left - 6} y={y(t)} dy="0.32em" textAnchor="end">{formatTick(t)}</text>
        </g>
      ))}
      {chart.categories.map((c, i) => i % every === 0 && (
        <text key={c.key} className="chart-axis" x={Math.min(Math.max(x(i), left + 30), left + pw - 30)} y={h - 6} textAnchor="middle">
          {fit(c.short ?? c.label, Math.min(step * every - 12, 120), AXIS)}
        </text>
      ))}
      {chart.series.length === 1 && n > 1 && (
        <path className="chart-area" fill={palette[0]}
          d={`${path(chart.series[0])}${chart.series[0].values.every((v) => v !== null) ? `L${x(n - 1)},${y(Math.max(lo, 0))}L${x(0)},${y(Math.max(lo, 0))}Z` : ""}`} />
      )}
      {hover !== null && <line className="chart-crosshair" x1={x(hover)} x2={x(hover)} y1={top} y2={top + ph} />}
      {chart.series.map((s, j) => (
        <g key={s.key}>
          <path className="chart-line" d={path(s)} stroke={palette[j]} />
          {s.values.map((v, i) => v !== null && (markers || i === hover || i === n - 1) && (
            <circle key={i} className="chart-dot" cx={x(i)} cy={y(v)} r={i === hover ? 5 : 4} fill={palette[j]} />
          ))}
        </g>
      ))}
      <rect className="chart-hit" x={left - 8} y={top} width={pw + 16} height={ph} onPointerMove={move} />
    </svg>
  );
});

const PieChart = memo(function PieChart({ chart, w, h, setTip }: DrawProps) {
  const slices = pieSlices(chart);
  const palette = colors(slices.map((s) => s.category));
  const total = slices.reduce((s, x) => s + x.value, 0);
  const side = w >= 360;  // legend beside the pie when there's room, under it otherwise
  const r = Math.max(10, Math.min(side ? Math.min(w * 0.45, h) / 2 : Math.min(w, h * 0.6) / 2, 160) - 4);
  const cx_ = side ? r + 4 : w / 2, cy = r + 4;
  const pct = (v: number) => `${Math.round((v / total) * 1000) / 10}%`;
  let a0 = -Math.PI / 2;
  const arcs = slices.map((s, i) => {
    const a1 = a0 + (s.value / total) * Math.PI * 2;
    const large = a1 - a0 > Math.PI ? 1 : 0;
    const p = (a: number) => `${cx_ + r * Math.cos(a)},${cy + r * Math.sin(a)}`;
    const d = slices.length === 1 ? `M${cx_ - r},${cy}a${r},${r} 0 1,0 ${2 * r},0a${r},${r} 0 1,0 ${-2 * r},0` : `M${cx_},${cy}L${p(a0)}A${r},${r} 0 ${large} 1 ${p(a1)}Z`;
    a0 = a1;
    return { d, s, color: palette[i] };
  });
  const tipFor = (e: React.PointerEvent, s: (typeof slices)[number], color: string) =>
    setTip({ x: e.clientX, y: e.clientY, title: s.category.label,
      rows: [{ color, label: `${pct(s.value)} of ${formatValue(chart.series[0], total)}`, value: formatValue(chart.series[0], s.value) }] });
  return (
    <div className={cx("chart-pie", side && "side")} style={{ height: h }}>
      <svg width={side ? 2 * r + 8 : w} height={2 * r + 8} role="img" aria-label={`Pie chart: ${chart.measure} by category`}>
        {arcs.map(({ d, s, color }) => <path key={s.category.key} className="chart-slice" d={d} fill={color} onPointerMove={(e) => tipFor(e, s, color)} />)}
      </svg>
      <div className="chart-pie-legend">
        {pieNote(chart) && <p className="hint">{pieNote(chart)}</p>}
        {arcs.map(({ s, color }) => (
          <div key={s.category.key} className="chart-pie-row">
            <span className="chart-key" style={{ background: color }} />
            <span className="truncate">{s.category.label}</span>
            <span className="num">{formatValue(chart.series[0], s.value)}</span>
            <span className="num hint">{pct(s.value)}</span>
          </div>
        ))}
      </div>
    </div>
  );
});

/** Series as rows, categories as columns, darker for more. */
const Heatmap = memo(function Heatmap({ chart, w, h, setTip }: DrawProps) {
  // Shade by size: a negative value is as dark as a positive one of its size (a color-mix below 0 % is not valid).
  const max = maxOf(chart.series, (s) => maxOf(s.values, (v) => Math.abs(v ?? 0), 0), 0);
  const labelW = Math.min(w * 0.3, maxOf(chart.series, (s) => textWidth(s.label, 400, AXIS)) + 10);
  const bottom = 22, top = 2;
  const cols = chart.categories.length, rows = chart.series.length;
  const cw = Math.max(4, (w - labelW) / cols), ch = Math.max(14, Math.min(48, (h - top - bottom) / rows));
  const every = Math.max(1, Math.ceil(70 / cw));
  const shade = (v: number | null) => (v ? `color-mix(in oklab, var(--chart-1) ${heatPercent(v, max)}%, var(--surface-2))` : "var(--surface-2)");
  return (
    <svg width={w} height={Math.max(h, top + bottom + ch * rows)} role="img" aria-label={`Heatmap: ${chart.measure}`}>
      {chart.series.map((s, j) => (
        <g key={s.key}>
          <text className="chart-axis" x={labelW - 8} y={top + j * ch + ch / 2} dy="0.32em" textAnchor="end">{fit(s.label, labelW - 10, AXIS)}</text>
          {s.values.map((v, i) => (
            <rect key={i} className="chart-cell" x={labelW + i * cw + 1} y={top + j * ch + 1} width={Math.max(1, cw - 2)} height={ch - 2} rx={3} fill={shade(v)}
              onPointerMove={(e) => setTip({ x: e.clientX, y: e.clientY, title: `${chart.categories[i].label} · ${s.label}`,
                rows: [{ color: shade(v), label: s.measure ?? chart.measure, value: formatValue(s, v) }] })} />
          ))}
        </g>
      ))}
      {chart.categories.map((c, i) => i % every === 0 && (
        <text key={c.key} className="chart-axis" x={labelW + i * cw + cw / 2} y={top + rows * ch + 15} textAnchor="middle">{fit(c.short ?? c.label, cw * every - 8, AXIS)}</text>
      ))}
    </svg>
  );
});

/** Every number the chart draws, for reading exactly (and without color). */
function ChartTable({ chart, kind }: { chart: ChartData; kind: ChartKind }) {
  const single = kind === "pie" || chart.series.length === 1;
  const total = chart.totals.reduce<number>((s, v) => s + (v ?? 0), 0);
  return (
    <table className="chart-table">
      <thead>
        <tr><th />{single ? <th className="num">{chart.measure}</th> : chart.series.map((s) => <th key={s.key} className="num">{s.label}</th>)}
          {kind === "pie" && <th className="num">Share</th>}</tr>
      </thead>
      <tbody>
        {chart.categories.map((c: Category, i) => (
          <tr key={c.key}>
            <td>{c.label}</td>
            {single ? <td className="num">{formatValue(chart.series[0], kind === "pie" ? chart.totals[i] : chart.series[0].values[i])}</td>
              : chart.series.map((s) => <td key={s.key} className="num">{formatValue(s, s.values[i])}</td>)}
            {kind === "pie" && <td className="num">{total ? `${Math.round(((chart.totals[i] ?? 0) / total) * 1000) / 10}%` : "—"}</td>}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// ── settings ─────────────────────────────────────────────────────────────

const BUCKETS: { value: Bucket; label: string }[] = [
  { value: "day", label: "Day" }, { value: "week", label: "Week" }, { value: "month", label: "Month" }, { value: "quarter", label: "Quarter" }, { value: "year", label: "Year" },
];
const AGGS: { value: Aggregate; label: string }[] = [
  { value: "sum", label: "Sum" }, { value: "avg", label: "Average" }, { value: "min", label: "Minimum" }, { value: "max", label: "Maximum" },
];
const COUNT_ITEMS = "-count";

export function ChartSetup({ widget, onChange }: SetupProps<ChartWidget>) {
  const kind = widget.chart ?? "bar";
  const set = (patch: Partial<ChartWidget>) => onChange({ ...widget, ...patch });
  const icon: Record<ChartKind, ReactNode> = { bar: <BarChartIcon />, line: <BarChartIcon />, pie: <PieChartIcon />, heatmap: <TableIcon /> };
  return (
    <div className="stack">
      <Segmented label="Chart" value={kind} onChange={(chart) => set({ chart })}
        options={KINDS.map((k) => ({ value: k.value, label: <>{icon[k.value]} {k.label}</> }))} />
      {kind === "bar" && (
        <>
          <SwitchRow label="Bars across" hint="Easier to read long category names." checked={!!widget.horizontal} onChange={(horizontal) => set({ horizontal })} />
          <SwitchRow label="Stack series" hint="Each category's series in one bar instead of side by side." checked={!!widget.stacked} onChange={(stacked) => set({ stacked })} />
          <SwitchRow label="Label splits" hint="Name each bar's split on it instead of in a legend: under bars across, at the bottom of bars up."
            checked={!!widget.label_splits} onChange={(label_splits) => set({ label_splits })} />
        </>
      )}
      <FormField label="Group dates by" hint="When the categories are dates.">
        <Select value={widget.bucket ?? "month"} onChange={(b) => set({ bucket: b as Bucket })} options={BUCKETS} style={{ width: 160 }} />
      </FormField>
      <SourceList sources={widget.sources} onChange={(sources) => set({ sources })} blank={{ x: GROUP, agg: "count" }}>
        {(board, source, setSource) => (
          <div className="source-fields">
            <FormField label={kind === "pie" ? "Slices" : kind === "heatmap" ? "Columns" : "Categories"}>
              <ColumnSelect board={board} value={source.x} groups filter={isCategoryColumn} onChange={(x) => setSource({ x })} />
            </FormField>
            <FormField label="Value">
              <Select value={source.agg && source.agg !== "count" && source.y ? source.y : COUNT_ITEMS}
                options={[{ value: COUNT_ITEMS, label: "Count of items" }, ...board.fields.filter(isMeasureColumn).map((f) => ({ value: f.id, label: f.name }))]}
                onChange={(y) => setSource(y === COUNT_ITEMS ? { y: null, agg: "count" } : { y, agg: source.agg && source.agg !== "count" ? source.agg : "sum" })} />
            </FormField>
            {source.y && source.agg && source.agg !== "count" && (
              <FormField label="Combined as">
                <Select value={source.agg} options={AGGS} onChange={(agg) => setSource({ agg: agg as Aggregate })} />
              </FormField>
            )}
            {kind !== "pie" && (
              <FormField label={kind === "heatmap" ? "Rows" : "Split by"}>
                <ColumnSelect board={board} value={source.by} groups filter={isCategoryColumn} onChange={(by) => setSource({ by })}
                  none={kind === "heatmap" ? "One row per board" : "Nothing"} />
              </FormField>
            )}
          </div>
        )}
      </SourceList>
    </div>
  );
}
