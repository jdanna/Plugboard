/** A calendar of items, shared by the calendar widget and a board's calendar view: a month, a week, or 5 or 3 days at a time;
 *  a date range is one bar across its days. Items open over the page. Days with more than fit show "+N more", listing them all. */
import { ChevronLeftIcon, ChevronRightIcon, PlusIcon } from "@radix-ui/react-icons";
import { Popover } from "radix-ui";
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { PopoverBox } from "../components/ui/HoverScroll";
import { Segmented } from "../components/ui/primitives";
import { dateSpan } from "../fields/dates";
import { cellText } from "../fields/text";
import type { Board, Field, Row, User } from "../lib/types";
import { colorStyle, cvar, cx } from "../lib/util";
import { lastDay, layoutWeek, localWeekStart, periodRows, shiftPeriod, startOfDay, type CalDetail, type CalItem, type Period, type Placed } from "./calendarLayout";

/** Columns an entry shows after its name: what's in them for a row, as text; empty ones left out. */
export interface Details { fields: Field[]; members: User[]; lookup: (id: string) => Field | undefined }
const detailsOf = (row: Row, d: Details | undefined): CalDetail[] | undefined =>
  d?.fields.flatMap((f) => {
    const text = cellText(f, row.values[f.id], d.members, d.lookup).trim();
    return text ? [{ label: f.name, text }] : [];
  });

/** A board's dated items, in the rows' order; an item with two date columns shows once for each. */
export function boardItems(board: Board, rows: Row[], fields: Field[], details?: Details): CalItem[] {
  return rows.flatMap((r) => fields.flatMap((f) => {
    const span = dateSpan(f, r.values[f.id]);
    return span ? [{ id: `${r.id}:${f.id}`, rowId: r.id, title: r.title || "Untitled", ...span, color: board.color ?? null,
      source: fields.length > 1 ? `${board.name} · ${f.name}` : board.name, details: detailsOf(r, details) }] : [];
  }));
}

/** Subitems of the items shown (`parents`, by id) on the subitems board's date columns, after their items' entries; each shows
 *  its item's name above its own. Details: the subitem's own columns (`details`), then its item's (`itemDetails`). */
export function subitemItems(board: Board, subs: Row[], fields: Field[], parents: Map<string, Row>, details?: Details, itemDetails?: Details): CalItem[] {
  return subs.flatMap((s) => {
    const parent = s.parent_row_id ? parents.get(s.parent_row_id) : undefined;
    if (!parent) return [];
    return fields.flatMap((f) => {
      const span = dateSpan(f, s.values[f.id]);
      return span ? [{ id: `${s.id}:${f.id}`, rowId: s.id, title: s.title || "Untitled", ...span, color: board.color ?? null,
        source: fields.length > 1 ? `${board.name} subitems · ${f.name}` : `${board.name} subitems`, parent: parent.title || "Untitled",
        details: [...(detailsOf(s, details) ?? []), ...(detailsOf(parent, itemDetails) ?? []).map((d) => ({ ...d, label: `Item · ${d.label}` }))] }] : [];
    });
  });
}

export const PERIODS: { value: Period; label: string }[] = [
  { value: "month", label: "Month" }, { value: "week", label: "Week" }, { value: "5_days", label: "5 days" }, { value: "3_days", label: "3 days" },
];

const HEAD = 22, GAP = 2, MORE = 19, LINE = 15, PAD = 4;  // px: a day's number, the space between lanes, "+N more", an entry's line and padding

/** `onPeriod`: the period chosen (the caller keeps it). `onAdd`: a day's New item, for people who can add items. `children`
 *  show under the navigation (hints). */
export function Calendar({ items, period, onPeriod, openRow, onAdd, children }: {
  items: CalItem[]; period: Period; onPeriod: (p: Period) => void; openRow: (id: string) => void; onAdd?: (day: Date) => void; children?: ReactNode;
}) {
  const [anchor, setAnchor] = useState(() => startOfDay(new Date()));
  const weekStart = useMemo(localWeekStart, []);
  const weeks = useMemo(() => periodRows(period, anchor, weekStart), [period, anchor, weekStart]);
  const days = weeks.flat();
  const choose = (p: Period) => {
    // Today, if it's showing, else the first day shown, starts the new period.
    const now = startOfDay(new Date());
    setAnchor(days.some((d) => d.getTime() === now.getTime()) ? now : days.find((d) => period !== "month" || d.getMonth() === anchor.getMonth()) ?? anchor);
    onPeriod(p);
  };
  const placed = useMemo(() => weeks.map((w) => layoutWeek(w, items)), [weeks, items]);
  const shift = (n: number) => setAnchor((a) => shiftPeriod(period, a, n));
  const month = period === "month" ? anchor.getMonth() : null;
  const unit = period === "month" ? "month" : period === "week" ? "week" : `${days.length} days`;
  const shown = period === "month" ? anchor.toLocaleDateString(undefined, { month: "long", year: "numeric" })
    : new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" }).formatRange(days[0], days[days.length - 1]);
  const today = startOfDay(new Date()).getTime();
  const sources = [...new Map(items.map((i) => [i.source, i.color])).entries()];
  return (
    <div className="cal">
      {/* In the body rather than a title bar, so it wraps onto a second line when the calendar is narrow. */}
      <div className="cal-nav">
        <span className="cal-nav-move">
          <button className="btn ghost icon sm" aria-label={`Previous ${unit}`} onClick={() => shift(-1)}><ChevronLeftIcon /></button>
          <button className="btn ghost icon sm" aria-label={`Next ${unit}`} onClick={() => shift(1)}><ChevronRightIcon /></button>
          <button className="btn ghost sm" onClick={() => setAnchor(startOfDay(new Date()))}>Today</button>
          <span className="cal-shown">{shown}</span>
        </span>
        <Segmented inline label="Show" value={period} onChange={choose} options={PERIODS} />
      </div>
      {children}
      {sources.length > 1 && (
        <div className="chart-legend">
          {sources.map(([name, color]) => <span key={name} className="chart-legend-item"><span className="chart-key" style={{ background: `rgb(${cvar(color)})` }} />{name}</span>)}
        </div>
      )}
      <div className="cal-weekdays" style={{ gridTemplateColumns: `repeat(${weeks[0].length}, 1fr)` }}>
        {weeks[0].map((d) => <span key={d.getDay()}>{d.toLocaleDateString(undefined, { weekday: "short" })}</span>)}
      </div>
      <div className="cal-weeks">
        {weeks.map((week, wi) => (
          <Week key={week[0].getTime()} week={week} placed={placed[wi]} month={month} today={today} openRow={openRow} onAdd={onAdd} />
        ))}
      </div>
    </div>
  );
}

/** A row of days. `month`: the month a month view shows (days outside it are dimmed); null for the shorter periods. Lanes
 *  are grid rows as tall as their tallest entry (an entry's columns wrap onto as many lines as they need), so how many fit
 *  is measured: every lane is laid out, then either all show, the last cut to the whole lines there's room for (at least
 *  its name), or those that fit whole show with "+N more" under them and the rest stay hidden. */
function Week({ week, placed, month, today, openRow, onAdd }: {
  week: Date[]; placed: Placed[]; month: number | null; today: number; openRow: (id: string) => void; onAdd?: (day: Date) => void;
}) {
  const n = week.length;
  const lanes = placed.reduce((m, p) => Math.max(m, p.lane + 1), 0);
  const ref = useRef<HTMLDivElement>(null);
  // Lanes shown, the top of "+N more" (below the last of them), and the height the last lane's entries are cut to.
  const [fit, setFit] = useState<{ shown: number; more: number; cut: number | null }>({ shown: Infinity, more: HEAD, cut: null });
  // After every render (entries may have changed) and whenever the week changes size (wrapping changes heights).
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // Tops don't depend on any lane's cut, and only the last lane is ever cut, so measuring again lands on the same answer.
    const measure = () => {
      const tops: number[] = [], bottoms: number[] = [];
      for (const s of el.querySelectorAll<HTMLElement>(":scope > .cal-slot")) {
        const l = Number(s.dataset.lane);
        tops[l] = s.offsetTop;
        bottoms[l] = Math.max(bottoms[l] ?? 0, s.offsetTop + s.offsetHeight);
      }
      const height = el.clientHeight, last = tops.length - 1;
      let shown = tops.length, cut: number | null = null;
      if (last >= 0 && tops[last] + MORE <= height) {
        cut = Math.floor((height - tops[last] - PAD) / LINE) * LINE;
      } else {
        shown = 0;
        while (shown < last && bottoms[shown] + GAP + MORE <= height) shown++;
      }
      const more = shown ? bottoms[shown - 1] + GAP : HEAD;
      setFit((f) => (f.shown === shown && f.more === more && f.cut === cut ? f : { shown, more, cut }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  });
  const shown = fit.shown;
  return (
    <div ref={ref} className="cal-week"
      style={{ gridTemplateColumns: `repeat(${n}, 1fr)`, gridTemplateRows: `${HEAD}px ${lanes ? `repeat(${lanes}, auto) ` : ""}1fr`, rowGap: GAP,
        ...(fit.cut !== null && { "--cal-cut": `${fit.cut}px` }) }}>
      {week.map((d, i) => {
        const hidden = placed.filter((p) => p.lane >= shown && p.col <= i && i < p.col + p.span);
        const all = placed.filter((p) => p.col <= i && i < p.col + p.span);
        const label = d.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });
        return (
          <div key={i} className={cx("cal-day", month !== null && d.getMonth() !== month && "other", d.getTime() === today && "today")} style={{ gridColumn: i + 1 }}>
            <span className="cal-date">{d.getDate()}</span>
            {onAdd && (
              <button className="btn ghost icon sm cal-add" aria-label={`New item on ${label}`} title="New item" onClick={() => onAdd(d)}><PlusIcon /></button>
            )}
            {hidden.length > 0 && (
              <Popover.Root>
                <Popover.Trigger asChild>
                  <button className="cal-more" style={{ top: fit.more }}>+{hidden.length} more</button>
                </Popover.Trigger>
                <Popover.Portal>
                  <PopoverBox className="popover cal-day-list" sideOffset={4} collisionPadding={8}>
                    <div className="hint">{label}</div>
                    {all.map((p) => <ItemBar key={p.item.id} p={p} openRow={openRow} list />)}
                  </PopoverBox>
                </Popover.Portal>
              </Popover.Root>
            )}
          </div>
        );
      })}
      {placed.map((p) => (
        <div key={p.item.id} className={cx("cal-slot", p.lane >= shown && "hidden", p.lane === lanes - 1 && fit.cut !== null && "cut")} data-lane={p.lane}
          aria-hidden={p.lane >= shown || undefined}
          style={{ gridColumn: `${p.col + 1} / span ${p.span}`, gridRow: p.lane + 2 }}>
          <ItemBar p={p} openRow={openRow} />
        </div>
      ))}
    </div>
  );
}

function ItemBar({ p, openRow, list }: { p: Placed; openRow: (id: string) => void; list?: boolean }) {
  const { item } = p;
  const time = item.allDay ? "" : item.start.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const days = lastDay(item).getTime() !== startOfDay(item.start).getTime();
  // Each column's value on its own, wrapping onto the next line when the entry is too narrow for the rest.
  const details = !!item.details?.length && (
    <span className="cal-details">{item.details.map((d, i) => <span key={i} className="cal-detail">{d.text}</span>)}</span>
  );
  const when = item.allDay
    ? (days ? `${item.start.toLocaleDateString()} – ${lastDay(item).toLocaleDateString()}` : item.start.toLocaleDateString())
    : `${item.start.toLocaleString()} – ${item.end.toLocaleString()}`;
  return (
    <button className={cx("cal-item", (days || list) && "bar", item.parent !== undefined && "sub", (!!item.details?.length || item.parent !== undefined) && "has-details", p.cutStart && !list && "cut-start", p.cutEnd && !list && "cut-end")}
      style={colorStyle(item.color)}
      title={[item.title, ...(item.parent !== undefined ? [`Subitem of ${item.parent}`] : []), ...(item.details ?? []).map((d) => `${d.label}: ${d.text}`),
        when, item.source].join("\n")}
      onClick={() => openRow(item.rowId)}>
      {time && !days && <span className="cal-time num">{time}</span>}
      {item.parent !== undefined ? (
        // A subitem: its item's name on top, then its own name and its details.
        <span className="cal-lines">
          <span className="truncate cal-parent">{item.parent}</span>
          <span className="truncate cal-title">{item.title}</span>
          {details}
        </span>
      ) : (
        <span className="cal-lines">
          <span className="truncate cal-title">{item.title}</span>
          {details}
        </span>
      )}
    </button>
  );
}
