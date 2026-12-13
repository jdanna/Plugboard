/** A Gantt chart, shared by a board's Gantt view and the Gantt widget: items down the side, each a bar along a line of days.
 *  Bars drag to move, their ends to resize; the dot past a bar's end drags to the item that waits for it, drawing an arrow
 *  (click one to remove it, red when the second item starts before the first ends). Moving an item carries those waiting
 *  for it along (`shift`, ganttLayout.ts `cascade`), shown as it drags. Items with no dates wait under "Not scheduled",
 *  where dragging along a line gives them dates. A press on a touch screen scrolls, so there bars only open.
 *  The arrow keys move a focused bar as a preview and write it once when the keys stop (ganttKeys.ts): Alt moves the
 *  start, Shift the end. "Schedule from today" gives an unscheduled item dates, and the bar's context menu adds and
 *  removes dependencies (ganttDeps.ts): the keyboard's ways to do what the drags do.
 *
 *  One scroller holds it all, the side list and header sticking to its edges; only the lines, ticks and arrows near the
 *  viewport are drawn. A pointer move during a drag redraws what it changed and no more: lines are memoized on plain values,
 *  so everything they call is stable (`GanttActions`), and the header and arrows sit apart from them. Pure logic is in
 *  ganttLayout.ts. */
import { CalendarIcon, ChevronRightIcon } from "@radix-ui/react-icons";
import { Popover } from "radix-ui";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { useStableFn } from "../board/gridShared";
import { PopoverBox } from "../components/ui/HoverScroll";
import { WithContextMenu, type MenuEntry } from "../components/ui/menu";
import { Segmented } from "../components/ui/primitives";
import { useToast } from "../components/ui/toast";
import { useUpdateRow } from "../lib/hooks";
import type { GanttScale, GanttShift } from "../lib/types";
import { colorStyle, cvar, cx } from "../lib/util";
import { localWeekStart } from "./calendarLayout";
import {
  arrowPath, cascade, chartRange, clipSpan, DAY_WIDTH, dayDate, dayNumber, dragged, extent, ganttGraph, ganttLines, inConflict, scaleTicks, SCALES, scheduleValues, shiftValues,
  UNSCHEDULED, waitsFor, type DragKind, type GanttItem, type GanttLine, type GanttSection, type Span,
} from "./ganttLayout";
import { dependencyEntries } from "./ganttDeps";
import { keyKind, keyMover, type KeyMove } from "./ganttKeys";

const ROW = 34, HEAD = 52;  // px: a line, the time header
const LIST = 260, LIST_NARROW = 132;  // px: the side list
const CHUNK = 320, LINES = 8;  // px, lines: scrolling this far redraws what's near the viewport; that much more is drawn around it
const MIN_BAR = 6;  // px: a bar's least width, for days too thin to see on the widest scales

/** A pointer held down. `over`: the item a dragged link would land on. */
interface Press { kind: DragKind | "link" | "new"; item: GanttItem; x: number; y: number; day: number; started: boolean; at?: number; over?: GanttItem | null }

type Drag =
  | { kind: DragKind; item: GanttItem; delta: number }
  | { kind: "new"; item: GanttItem; a: number; b: number }
  | { kind: "link"; item: GanttItem; x: number; y: number; over: GanttItem | null };

/** Where a chart is drawn: its first and last day, px per day, and how wide the side list and the days are. */
interface Geometry { from: number; to: number; dayWidth: number; list: number; width: number }
/** What a drag would do: the item held, and those it would carry along. */
interface Preview { rowId: string; next: Span; moves: Map<string, Span> }
/** What lines call. Stable across renders, or memoized lines would redraw for nothing. */
interface GanttActions {
  begin: (e: ReactPointerEvent, kind: Press["kind"], item: GanttItem) => void;
  open: (rowId: string) => void;
  nudge: (e: ReactKeyboardEvent, item: GanttItem) => void;
  /** A key came up on a bar, or the bar lost focus: the keyboard move may be written now. */
  release: (e: ReactKeyboardEvent) => void;
  settle: () => void;
  toggle: (line: Extract<GanttLine, { kind: "section" }>) => void;
  /** Give an unscheduled item one day: today. */
  schedule: (item: GanttItem) => void;
  /** The bar's right-click menu (also the keyboard's context-menu key): what the dot and the arrows do. */
  menu: (item: GanttItem) => MenuEntry[];
}

const dayX = (g: Geometry, day: number) => (day - g.from) * g.dayWidth;
// Bars, summaries and arrows are cut at the chart's edges (`clipSpan`): a date years away doesn't stretch the chart.
const barLeft = (g: Geometry, item: GanttItem, span: Span) => {
  const s = clipSpan(span, g);
  return item.milestone ? dayX(g, s.to) + g.dayWidth / 2 - 8 : dayX(g, s.from);
};
const barRight = (g: Geometry, item: GanttItem, span: Span) => {
  const s = clipSpan(span, g);
  return item.milestone ? dayX(g, s.to) + g.dayWidth / 2 + 8 : Math.max(dayX(g, s.to + 1), dayX(g, s.from) + MIN_BAR);
};
/** A fade at each cut end of a bar: it goes on past the chart's edge. */
function cutMask(cutStart: boolean, cutEnd: boolean): CSSProperties | undefined {
  if (!cutStart && !cutEnd) return undefined;
  const mask = `linear-gradient(to right, ${cutStart ? "transparent, #000 14px" : "#000"}, ${cutEnd ? "#000 calc(100% - 14px), transparent" : "#000"})`;
  return { maskImage: mask, WebkitMaskImage: mask };
}
const spanIn = (preview: Preview | null, item: GanttItem) => (preview?.rowId === item.rowId ? preview.next : preview?.moves.get(item.rowId) ?? item.span);

const daysLabel = (n: number) => `${n} ${n === 1 ? "day" : "days"}`;
// Made once: a formatter costs far more to build than to use, and every bar on screen labels itself.
const THIS_YEAR = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const OTHER_YEAR = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });
function spanLabel({ from, to }: Span): string {
  const f = dayDate(from).getFullYear() === new Date().getFullYear() ? THIS_YEAR : OTHER_YEAR;
  return from === to ? f.format(dayDate(from)) : f.formatRange(dayDate(from), dayDate(to));
}

/** An item's line: its name, and its bar or the place to draw one. `draft`: the bar being drawn on it. */
const ItemLine = memo(function ItemLine({ item, top, geo, start, end, linking, moved, held, target, draft, actions }: {
  item: GanttItem; top: number; geo: Geometry; start: number | null; end: number | null; linking: boolean;
  moved: boolean; held: boolean; target: boolean; draft: Span | null; actions: GanttActions;
}) {
  const { begin, open, nudge, release, settle, schedule, menu } = actions;
  const s = start === null ? null : { from: start, to: end! };
  const left = s ? barLeft(geo, item, s) : 0, barWidth = s ? Math.max(barRight(geo, item, s) - left, MIN_BAR) : 0;
  const cut = s ? clipSpan(s, geo) : null, cutStart = !!cut?.cutStart, cutEnd = !!cut?.cutEnd;
  const fits = !item.milestone && barWidth > item.title.length * 6.2 + 16;
  return (
    <div className="gantt-line" data-gantt-row={item.rowId} style={{ top, height: ROW, width: geo.list + geo.width }}>
      <button className="gantt-name item" style={{ width: geo.list }} title={item.title} onClick={() => open(item.rowId)}>
        <span className="truncate">{item.title}</span>
      </button>
      <div className={cx("gantt-lane", !s && item.movable && "open")} style={{ width: geo.width }} onPointerDown={!s && item.movable ? (e) => begin(e, "new", item) : undefined}>
        {/* The keyboard's way to give an item dates (a pointer draws them along the lane). */}
        {!s && !draft && item.movable && (
          <button className="btn ghost sm gantt-sticky gantt-schedule" style={{ left: geo.list + 8 }} onPointerDown={(e) => e.stopPropagation()}
            onClick={() => schedule(item)} aria-label={`Schedule ${item.title} from today`}><CalendarIcon /> Schedule from today</button>
        )}
        {s && <>
          <div className={cx("gantt-bar", item.milestone && "milestone", held && "held", moved && "moved", target && "target")}
            style={{ ...colorStyle(item.color), left, width: barWidth }}>
            <WithContextMenu items={() => menu(item)} disabled={!(linking && item.canEdit)}>
              <button className="gantt-bar-body" title={`${item.title}\n${spanLabel(s)} · ${daysLabel(s.to - s.from + 1)}${cutStart || cutEnd ? "\nGoes on past the edge of the chart" : ""}\n${item.source}`}
                aria-label={`${item.title}, ${spanLabel(s)}`}
                aria-keyshortcuts={item.movable ? `ArrowLeft ArrowRight${item.milestone ? "" : " Alt+ArrowLeft Alt+ArrowRight Shift+ArrowLeft Shift+ArrowRight"}` : undefined}
                style={{ ...(item.movable && { cursor: "grab" }), ...cutMask(cutStart, cutEnd) }} onClick={() => open(item.rowId)} onKeyDown={(e) => nudge(e, item)} onKeyUp={release} onBlur={settle}
                onPointerDown={item.movable ? (e) => begin(e, "move", item) : undefined}>
                {fits && <span className="truncate">{item.title}</span>}
              </button>
            </WithContextMenu>
            {/* A cut end is not where the item ends: it has no grip. */}
            {item.movable && !item.milestone && <>
              {!cutStart && <span className="gantt-grip start" onPointerDown={(e) => begin(e, "start", item)} />}
              {!cutEnd && <span className="gantt-grip end" onPointerDown={(e) => begin(e, "end", item)} />}
            </>}
            {linking && item.canEdit && (
              <span className="gantt-dot" title="Drag to the item that waits for this one" onPointerDown={(e) => begin(e, "link", item)} />
            )}
            {held && <span className="gantt-tip">{spanLabel(s)} · {daysLabel(s.to - s.from + 1)}</span>}
          </div>
          {!fits && <span className="gantt-label truncate" style={{ left: left + barWidth + 14 }}>{item.title}</span>}
        </>}
        {draft && (
          <div className="gantt-bar held draft" style={{ ...colorStyle(item.color), left: dayX(geo, draft.from), width: (draft.to - draft.from + 1) * geo.dayWidth }}>
            <span className="gantt-tip">{spanLabel(draft)}</span>
          </div>
        )}
      </div>
    </div>
  );
});

/** A section's heading, with the span of its items. `hint`: say how to schedule what's under it. */
const SectionLine = memo(function SectionLine({ line, top, geo, hint, actions }: {
  line: Extract<GanttLine, { kind: "section" }>; top: number; geo: Geometry; hint: boolean; actions: GanttActions;
}) {
  const none = line.id === UNSCHEDULED;
  return (
    <div className="gantt-line section" style={{ top, height: ROW, width: geo.list + geo.width }}>
      <button className="gantt-name" style={{ width: geo.list }} aria-expanded={!line.collapsed} onClick={() => actions.toggle(line)}>
        <ChevronRightIcon className={cx("gantt-caret", !line.collapsed && "open")} />
        {!none && <span className="chart-key" style={{ background: `rgb(${cvar(line.color)})` }} />}
        <span className="truncate">{line.name}</span>
        <span className="subtle num">{line.count}</span>
      </button>
      {line.span && (() => {
        const s = clipSpan(line.span, geo);
        return (
          <span className="gantt-summary" style={{ ...colorStyle(line.color), ...cutMask(s.cutStart, s.cutEnd), left: geo.list + dayX(geo, s.from), width: Math.max(MIN_BAR, (s.to - s.from + 1) * geo.dayWidth) }}
            title={`${line.name}: ${spanLabel(line.span)}`} />
        );
      })()}
      {hint && <span className="hint gantt-sticky gantt-hint" style={{ left: geo.list + 12, marginLeft: 12 }}>Drag along a line, or use Schedule from today, to give an item its dates</span>}
    </div>
  );
});

/** The arrows near the viewport, without the one being drawn: that changes on every pointer move, these only as bars do. */
const Arrows = memo(function Arrows({ links, lineOf, geo, left, top, width, height, preview, quiet, onPick }: {
  links: { before: GanttItem; after: GanttItem }[]; lineOf: Map<string, number>; geo: Geometry;
  left: number; top: number; width: number; height: number; preview: Preview | null; quiet: boolean;
  onPick: (before: GanttItem, after: GanttItem, x: number, y: number) => void;
}) {
  return links.map(({ before, after }) => {
    const a = spanIn(preview, before)!, b = spanIn(preview, after)!;
    const y1 = lineOf.get(before.rowId)! * ROW + ROW / 2, y2 = lineOf.get(after.rowId)! * ROW + ROW / 2;
    const x1 = barRight(geo, before, a), x2 = barLeft(geo, after, b);
    if (Math.max(y1, y2) < top || Math.min(y1, y2) > top + height || Math.max(x1, x2) < left || Math.min(x1, x2) > left + width) return null;
    const d = arrowPath(x1, y1, x2, y2, ROW), conflict = inConflict(a, b);
    return (
      <g key={`${before.rowId}:${after.rowId}`}>
        <path className={cx("gantt-arrow", conflict && "conflict")} d={d} markerEnd={`url(#gantt-head${conflict ? "-conflict" : ""})`} />
        {after.canEdit && !quiet && (
          <path className="gantt-arrow-hit" d={d} onClick={(e) => onPick(before, after, e.clientX, e.clientY)}>
            <title>{`${before.title} → ${after.title}${conflict ? "\nStarts before the first one ends" : ""}`}</title>
          </path>
        )}
      </g>
    );
  });
});

/** `sections`: what to show, in order. `onScale`, `onCollapsed`: choices the caller keeps. `legend`: what bars' colors mean.
 *  `children` show under the navigation (hints). */
export function Gantt({ sections, scale, onScale, shift, openRow, collapsed, onCollapsed, legend, children }: {
  sections: GanttSection[]; scale: GanttScale; onScale: (s: GanttScale) => void; shift: GanttShift; openRow: (id: string) => void;
  collapsed: string[]; onCollapsed: (ids: string[]) => void; legend?: { name: string; color: string | null }[]; children?: ReactNode;
}) {
  const update = useUpdateRow();
  const toast = useToast();
  const scroller = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [port, setPort] = useState({ x: 0, y: 0 });  // the scroll position in CHUNKs and LINES
  const [unscheduled, setUnscheduled] = useState(false);
  const [drag, setDrag] = useState<Drag | null>(null);
  // An arrow-key move of a bar, shown as a preview until the keys stop (widgets/ganttKeys.ts).
  const [keyMove, setKeyMove] = useState<KeyMove<GanttItem> | null>(null);
  const [arrow, setArrow] = useState<{ before: GanttItem; after: GanttItem; x: number; y: number } | null>(null);
  const press = useRef<Press | null>(null);
  const pointer = useRef({ x: 0, y: 0 });
  const clicked = useRef(false);  // a drag just ended: the click it leaves isn't one
  const weekStart = useMemo(localWeekStart, []);
  const today = dayNumber(new Date());

  const closed = useMemo(() => new Set(collapsed), [collapsed]);
  const lines = useMemo(() => ganttLines(sections, closed, unscheduled), [sections, closed, unscheduled]);
  const graph = useMemo(() => ganttGraph(sections.flatMap((s) => s.items)), [sections]);
  const spans = useMemo(() => [...graph.byRow.values()].flatMap((i) => (i.span ? [i.span] : [])), [graph]);
  const linking = useMemo(() => [...graph.byRow.values()].some((i) => i.columns.depends), [graph]);

  const list = size.w < 640 ? LIST_NARROW : LIST;
  const chartWidth = Math.max(0, size.w - list);
  const dayWidth = DAY_WIDTH[scale];
  const range = useMemo(() => chartRange(spans, today, scale, Math.ceil(chartWidth / dayWidth)), [spans, today, scale, chartWidth, dayWidth]);
  const width = (range.to - range.from + 1) * dayWidth;
  const geo = useMemo<Geometry>(() => ({ from: range.from, to: range.to, dayWidth, list, width }), [range.from, range.to, dayWidth, list, width]);
  const x = (day: number) => dayX(geo, day);

  /** The day under a point of the screen. */
  const dayAt = (clientX: number) => {
    const el = scroller.current!;
    return range.from + Math.floor((clientX - el.getBoundingClientRect().left + el.scrollLeft - list) / dayWidth);
  };

  // ── position ─────────────────────────────────────────────────────────
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize((s) => (s.w === el.clientWidth && s.h === el.clientHeight ? s : { w: el.clientWidth, h: el.clientHeight })));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Where to bring into view after the next layout: a day, this far across the chart.
  const focus = useRef<{ day: number; at: number } | null>(null);
  const placed = useRef<{ from: number; scale: GanttScale } | null>(null);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !chartWidth) return;
    if (!placed.current) {
      // First today, if the work is under way, else where it starts (within the chart).
      const whole = extent(spans), all = whole && clipSpan(whole, range);
      focus.current = { day: !all || (all.from <= today && today <= all.to) ? today : all.from, at: 1 / 4 };
    }
    if (focus.current) {
      el.scrollLeft = x(focus.current.day) - chartWidth * focus.current.at;
      focus.current = null;
    } else if (placed.current?.scale === scale && placed.current.from !== range.from) {
      el.scrollLeft += (placed.current.from - range.from) * dayWidth;  // the chart grew at its start: stay on the same days
    }
    placed.current = { from: range.from, scale };
  }, [range.from, scale, chartWidth > 0]);  // eslint-disable-line react-hooks/exhaustive-deps

  const onScroll = () => {
    const el = scroller.current!;
    const next = { x: Math.floor(el.scrollLeft / CHUNK), y: Math.floor(el.scrollTop / ROW / LINES) };
    setPort((p) => (p.x === next.x && p.y === next.y ? p : next));
  };
  const goTo = (day: number, at: number, s = scale) => {
    focus.current = { day, at };
    if (s !== scale) onScale(s);
    else {
      const el = scroller.current!;
      el.scrollTo({ left: x(day) - chartWidth * at, behavior: "smooth" });
      focus.current = null;
    }
  };
  const zoom = (s: GanttScale) => goTo(dayAt(scroller.current!.getBoundingClientRect().left + list + chartWidth / 3), 1 / 3, s);
  const fit = () => {
    const whole = extent(spans);
    if (!whole) return;
    const all = clipSpan(whole, range);
    const days = all.to - all.from + 3;
    goTo(all.from - 1, 0, SCALES.find((s) => days * DAY_WIDTH[s.value] <= chartWidth)?.value ?? "quarter");
  };

  // ── editing ──────────────────────────────────────────────────────────
  const write = (item: GanttItem, next: Span) =>
    update.mutate({ rowId: item.rowId, values: shiftValues(item, next.from - item.span!.from, next.to - item.span!.to) });

  /** Give an item this span, and those waiting for it theirs. */
  const moveItem = (item: GanttItem, next: Span) => {
    if (next.from === item.span!.from && next.to === item.span!.to) return;
    const moves = cascade(graph, item.rowId, next, shift);
    write(item, next);
    for (const [id, span] of moves) write(graph.byRow.get(id)!, span);
    if (moves.size) toast.info(`Moved ${moves.size} ${moves.size === 1 ? "item" : "items"} waiting for this one`);
  };

  const canLink = (before: GanttItem, after: GanttItem) => {
    const column = after.columns.depends;
    return !!column && after.canEdit && !!after.span && before.rowId !== after.rowId && column.config.target_board_id === before.boardId
      && !after.after.includes(before.rowId) && !waitsFor(graph, before.rowId, after.rowId);
  };
  const addLink = (before: GanttItem, after: GanttItem) => {
    const id = after.columns.depends!.id;
    update.mutate({ rowId: after.rowId, values: { [id]: { add: [before.rowId] } },
      optimistic: { [id]: [...((after.row.values[id] as unknown[] | null) ?? []), { id: before.rowId, title: before.title }] } });
  };
  const removeLink = (before: GanttItem, after: GanttItem) => {
    const id = after.columns.depends!.id;
    update.mutate({ rowId: after.rowId, values: { [id]: { remove: [before.rowId] } },
      optimistic: { [id]: ((after.row.values[id] as { id: string }[] | null) ?? []).filter((v) => v.id !== before.rowId) } });
  };

  /** A press goes on tracking the pointer wherever it goes, even if the line it began on scrolls away. */
  const track = useStableFn((clientX: number, clientY: number) => {
    const p = press.current;
    if (!p) return;
    pointer.current = { x: clientX, y: clientY };
    if (!p.started && Math.abs(clientX - p.x) < 4 && Math.abs(clientY - p.y) < 4) return;
    p.started = true;
    if (p.kind !== "link") {
      const day = dayAt(clientX);
      if (day === p.at) return;  // moving within a day changes nothing
      p.at = day;
      return setDrag(p.kind === "new" ? { kind: "new", item: p.item, a: p.day, b: day } : { kind: p.kind, item: p.item, delta: day - p.day });
    }
    const el = scroller.current!, box = el.getBoundingClientRect();
    const over = document.elementFromPoint(clientX, clientY)?.closest<HTMLElement>("[data-gantt-row]")?.dataset.ganttRow;
    const target = over ? graph.byRow.get(over) : undefined;
    p.over = target && canLink(p.item, target) ? target : null;
    setDrag({ kind: "link", item: p.item, x: clientX - box.left + el.scrollLeft - list, y: clientY - box.top + el.scrollTop - HEAD, over: p.over });
  });

  const finish = useStableFn((commit: boolean) => {
    const p = press.current;
    press.current = null;
    setDrag(null);
    // Escape already ended it, or it moved: the click the release leaves behind opens nothing.
    clicked.current = !p || p.started;
    setTimeout(() => { clicked.current = false; });
    if (!p || !commit) return;
    const day = dayAt(pointer.current.x);
    if (p.kind === "new") {
      const end = p.started ? day : p.day;
      update.mutate({ rowId: p.item.rowId, values: scheduleValues(p.item.columns, { from: Math.min(p.day, end), to: Math.max(p.day, end) }) });
    } else if (p.started && p.kind === "link") {
      if (p.over) addLink(p.item, p.over);
    } else if (p.started && p.kind !== "link") {
      moveItem(p.item, dragged(p.item.span!, p.kind, day - p.day));
    }
  });

  const begin = useStableFn((e: ReactPointerEvent, kind: Press["kind"], item: GanttItem) => {
    if (e.button !== 0 || e.pointerType === "touch") return;
    e.stopPropagation();
    keys.settle();  // a keyboard move still on screen is written first
    press.current = { kind, item, x: e.clientX, y: e.clientY, day: dayAt(e.clientX), started: false };
    pointer.current = { x: e.clientX, y: e.clientY };
    const move = (ev: PointerEvent) => track(ev.clientX, ev.clientY);
    const stop = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
      finish(ev.type === "pointerup");
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
  });
  const open = useStableFn((rowId: string) => { if (!clicked.current) openRow(rowId); });
  // The item as the chart holds it now: a live update may have changed it since the first press.
  const commitKey = useStableFn((m: KeyMove<GanttItem>) => {
    const item = graph.byRow.get(m.item.rowId) ?? m.item;
    if (item.span) moveItem(item, dragged(item.span, m.kind, m.delta));
  });
  const keys = useMemo(() => keyMover<GanttItem>({ show: setKeyMove, same: (a, b) => a.rowId === b.rowId, commit: commitKey }), [commitKey]);
  useEffect(() => () => keys.settle(), [keys]);
  const nudge = useStableFn((e: ReactKeyboardEvent, item: GanttItem) => {
    if (e.key === "Escape" && keys.cancel()) { e.preventDefault(); e.stopPropagation(); return; }
    if (!item.movable || !item.span || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
    e.preventDefault();  // also the browser's Alt+← and Alt+→ (back and forward)
    keys.press(item, keyKind(e, item.milestone), e.key === "ArrowLeft" ? -1 : 1, e.repeat);
  });
  const release = useStableFn((e: ReactKeyboardEvent) => { if (e.key === "ArrowLeft" || e.key === "ArrowRight") keys.release(); });
  const settle = useStableFn(() => keys.settle());
  const toggle = useStableFn((line: Extract<GanttLine, { kind: "section" }>) => {
    if (line.id === UNSCHEDULED) setUnscheduled((v) => !v);
    else onCollapsed(closed.has(line.id) ? collapsed.filter((id) => id !== line.id) : [...collapsed, line.id]);
  });
  const schedule = useStableFn((item: GanttItem) => {
    update.mutate({ rowId: item.rowId, values: scheduleValues(item.columns, { from: today, to: today }) });
  });
  const menu = useStableFn((item: GanttItem): MenuEntry[] => [
    { label: "Open", onSelect: () => openRow(item.rowId) },
    { kind: "separator" },
    ...dependencyEntries(graph.byRow.get(item.rowId) ?? item, graph.byRow.values(), graph.byRow, { canLink, add: addLink, remove: removeLink }),
  ]);
  const actions = useMemo<GanttActions>(() => ({ begin, open, nudge, release, settle, toggle, schedule, menu }),
    [begin, open, nudge, release, settle, toggle, schedule, menu]);
  const pick = useStableFn((before: GanttItem, after: GanttItem, x: number, y: number) => setArrow({ before, after, x, y }));

  const dragging = !!drag;
  useEffect(() => {
    if (!dragging) return;
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); finish(false); } };
    // Near the sides, the chart scrolls under the pointer.
    let frame = 0;
    const tick = () => {
      const el = scroller.current;
      if (el) {
        const box = el.getBoundingClientRect(), at = pointer.current.x;
        const left = at - (box.left + list + 40), right = at - (box.right - 40);
        const by = left < 0 ? left : right > 0 ? right : 0;
        if (by) {
          el.scrollLeft += Math.max(-24, Math.min(24, by / 3));
          track(pointer.current.x, pointer.current.y);
        }
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    window.addEventListener("keydown", key, true);
    return () => { cancelAnimationFrame(frame); window.removeEventListener("keydown", key, true); };
  }, [dragging, list, finish, track]);

  // ── drawing ──────────────────────────────────────────────────────────
  const preview = useMemo((): Preview | null => {
    const held = drag && drag.kind !== "new" && drag.kind !== "link" ? drag : !drag && keyMove?.item.span ? keyMove : null;
    if (!held) return null;
    const next = dragged(held.item.span!, held.kind, held.delta);
    return { rowId: held.item.rowId, next, moves: cascade(graph, held.item.rowId, next, shift) };
  }, [drag, keyMove, graph, shift]);

  const lineOf = useMemo(() => {
    const at = new Map<string, number>();
    lines.forEach((l, i) => { if (l.kind === "item" && l.item.span && !at.has(l.item.rowId)) at.set(l.item.rowId, i); });
    return at;
  }, [lines]);
  const links = useMemo(() => [...lineOf.keys()].flatMap((id) => {
    const after = graph.byRow.get(id)!;
    return after.after.flatMap((b) => (lineOf.has(b) ? [{ before: graph.byRow.get(b)!, after }] : []));
  }), [lineOf, graph]);
  const scheduling = useMemo(() => lines.some((l) => l.kind === "item" && !l.item.span && l.item.movable), [lines]);

  const firstLine = Math.max(0, port.y * LINES - LINES);
  const lineCount = Math.ceil(size.h / ROW) + LINES * 3;
  const shown = lines.slice(firstLine, firstLine + lineCount);
  const near = useMemo(() => links.filter(({ before, after }) => {
    const a = lineOf.get(before.rowId)!, b = lineOf.get(after.rowId)!;
    return Math.max(a, b) >= firstLine && Math.min(a, b) <= firstLine + lineCount;
  }), [links, lineOf, firstLine, lineCount]);
  // Kept inside the chart: the arrows' layer is as big as this, and would otherwise make the scroller's area bigger. Zooming
  // out shrinks the chart a render before the scroll position catches up, so `viewLeft` can pass its end.
  const viewLeft = Math.max(0, (port.x - 1) * CHUNK), viewWidth = Math.max(0, Math.min(size.w + CHUNK * 3, width - viewLeft));
  const viewTop = firstLine * ROW, viewHeight = Math.max(0, Math.min(lineCount, lines.length - firstLine)) * ROW;

  const header = useMemo(() => {
    // Ticks only for the days near the viewport: a chart can run for decades of days.
    const near: Span = {
      from: Math.max(range.from, geo.from + Math.floor(viewLeft / geo.dayWidth) - 1),
      to: Math.min(range.to, geo.from + Math.ceil((viewLeft + viewWidth) / geo.dayWidth) + 1),
    };
    const ticks = near.to >= near.from ? scaleTicks(scale, near, weekStart) : { top: [], bottom: [] };
    const inView = (t: { day: number; days: number }) => dayX(geo, t.day + t.days) >= viewLeft && dayX(geo, t.day) <= viewLeft + viewWidth;
    const style = (t: { day: number; days: number }) => ({ left: dayX(geo, t.day), width: t.days * geo.dayWidth });
    const bottom = ticks.bottom.filter(inView);
    const line = today >= geo.from && today <= range.to ? dayX(geo, today) + geo.dayWidth / 2 : null;
    return {
      scale: <>
        {ticks.top.filter(inView).map((t) => <span key={t.day} className="gantt-tick top" style={style(t)}><span className="gantt-sticky" style={{ left: geo.list + 8 }}>{t.label}</span></span>)}
        {bottom.map((t) => <span key={t.day} className={cx("gantt-tick", t.day === today && "today", t.weekend && "weekend")} style={style(t)}>{t.label}</span>)}
      </>,
      grid: <>
        {bottom.map((t) => <i key={t.day} className={cx("gantt-column", t.weekend && "weekend")} style={style(t)} />)}
        {line !== null && <i className="gantt-today" style={{ left: line }} />}
      </>,
    };
  }, [scale, weekStart, geo, viewLeft, viewWidth, today, range.from, range.to]);

  return (
    <div className="gantt">
      <div className="cal-nav">
        <span className="cal-nav-move">
          <button className="btn ghost sm" onClick={() => goTo(today, 1 / 4)}>Today</button>
          <button className="btn ghost sm" title="Show every item at once" disabled={!spans.length} onClick={fit}>Fit</button>
        </span>
        <Segmented inline label="Zoom" value={scale} onChange={zoom} options={SCALES} />
      </div>
      {children}
      {legend && legend.length > 1 && (
        <div className="chart-legend">
          {legend.map((l) => <span key={`${l.name}:${l.color}`} className="chart-legend-item"><span className="chart-key" style={{ background: `rgb(${cvar(l.color)})` }} />{l.name}</span>)}
        </div>
      )}
      <div ref={scroller} className={cx("gantt-scroll", drag && "dragging")} onScroll={onScroll}>
        <div className="gantt-canvas" style={{ width: list + width }}>
          <div className="gantt-head" style={{ height: HEAD }}>
            <div className="gantt-corner" style={{ width: list }} />
            <div className="gantt-scale" style={{ width }}>{header.scale}</div>
          </div>
          <div className="gantt-body" style={{ minHeight: lines.length * ROW }}>
            <div className="gantt-grid" style={{ left: list, width }}>{header.grid}</div>
            <svg className="gantt-arrows" style={{ left: list + viewLeft, top: viewTop, width: viewWidth, height: viewHeight }}
              viewBox={`${viewLeft} ${viewTop} ${viewWidth} ${viewHeight}`}>
              <defs>
                <marker id="gantt-head" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L8 4L0 8z" /></marker>
                <marker id="gantt-head-conflict" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path className="conflict" d="M0 0L8 4L0 8z" /></marker>
              </defs>
              <Arrows links={near} lineOf={lineOf} geo={geo} left={viewLeft} top={viewTop} width={viewWidth} height={viewHeight} preview={preview} quiet={dragging} onPick={pick} />
              {drag?.kind === "link" && drag.item.span && (
                <path className="gantt-arrow drawing" d={`M${barRight(geo, drag.item, drag.item.span)} ${(lineOf.get(drag.item.rowId) ?? 0) * ROW + ROW / 2}L${drag.x} ${drag.y}`} />
              )}
            </svg>
            {shown.map((line, n) => {
              const top = (firstLine + n) * ROW;
              if (line.kind === "section") return <SectionLine key={line.id} line={line} top={top} geo={geo} actions={actions} hint={line.id === UNSCHEDULED && !line.collapsed && scheduling} />;
              const { item } = line, s = spanIn(preview, item);
              const heldHere = !!preview && preview.rowId === item.rowId, drawn = drag?.kind === "new" && drag.item.rowId === item.rowId && !s;
              return (
                <ItemLine key={line.key} item={item} top={top} geo={geo} start={s?.from ?? null} end={s?.to ?? null} linking={linking} actions={actions}
                  moved={!!preview?.moves.has(item.rowId)} held={heldHere} target={drag?.kind === "link" && drag.over?.rowId === item.rowId}
                  draft={drawn ? { from: Math.min(drag.a, drag.b), to: Math.max(drag.a, drag.b) } : null} />
              );
            })}
          </div>
        </div>
      </div>
      {arrow && (
        <Popover.Root open onOpenChange={(o) => !o && setArrow(null)}>
          <Popover.Anchor virtualRef={{ current: { getBoundingClientRect: () => DOMRect.fromRect({ x: arrow.x, y: arrow.y, width: 0, height: 0 }) } }} />
          <Popover.Portal>
            <PopoverBox className="popover gantt-link-menu" sideOffset={6} collisionPadding={8}>
              <div className="hint">{arrow.after.title} waits for {arrow.before.title}</div>
              <button className="btn ghost sm" onClick={() => { removeLink(arrow.before, arrow.after); setArrow(null); }}>Remove dependency</button>
            </PopoverBox>
          </Popover.Portal>
        </Popover.Root>
      )}
    </div>
  );
}
