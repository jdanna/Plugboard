/** "Snap to grid" (Settings → Appearance): table and Kanban scrolling moves a row top / column left edge at a time. The
 *  wheel and trackpad step from edge to edge as they turn; anything else that scrolls (scrollbar drags, keys, code) moves
 *  to the nearest edge once it comes to rest. CSS scroll snapping can't do it: a table's rows sit inside its sideways
 *  scroller (.grid-scroll), which makes them snap areas of that box rather than of the board's vertical scroll. */

type Axis = "x" | "y";

/** Vertical scrollers and the things whose top edge they rest on. A plain table marked `.snap-table` (the correlate
 *  widget's) rests on its rows, under its sticky head, and sideways on its last head row's cells. */
const V_SCROLLERS = ".board-body, .fixed-body, .kanban-cards, .widget-body";
const V_ITEMS = ".grid-row, .group-head, .kanban-card, .snap-table > tbody > tr";
/** Sideways: tables rest with a column just right of the pinned columns, Kanban with a column at the start. */
const H_SCROLLERS = ".grid-scroll, .board-body.view-table, .board-body.view-kanban, .widget-body";
/** Pixels per line for wheels that report lines (Firefox). */
const LINE = 16;
/** A wheel pause longer than this (ms) starts a new turn. */
const TURN_GAP = 250;

/** Where each item's top sits, as a scrollTop of `el`. Only items `el` scrolls itself (not a nested fixed-height group's
 *  rows), and not a fixed-height group's sticky foot. */
function verticalStops(el: HTMLElement): number[] {
  if (el.matches(".widget-body") && !el.querySelector(".grid, .kanban, .snap-table")) return [];
  const box = el.getBoundingClientRect();
  const stops = [0];
  for (const item of el.querySelectorAll<HTMLElement>(V_ITEMS)) {
    if (item.closest(V_SCROLLERS) !== el || item.closest(".group-foot")) continue;
    // A top-level table's column header sticks to the top (so where it is says nothing), and its rows rest just under it.
    const table = item.closest<HTMLElement>(".shared-x");
    if (table && item.matches(".grid-row.header") && !item.closest(".subitems-wrap")) continue;
    const head = table ? table.querySelector<HTMLElement>(".grid-row.header") : item.closest(".snap-table")?.querySelector<HTMLElement>(":scope > thead");
    stops.push(item.getBoundingClientRect().top - box.top - el.clientTop + el.scrollTop - (head?.offsetHeight ?? 0));
  }
  // Nothing to line up with (the phone's item tree): no edges, rather than only the top.
  return stops.length > 1 ? stops : [];
}

/** Each column's left edge as a scrollLeft of `el`, measured from the first column (which rests there at 0). */
function horizontalStops(el: HTMLElement): number[] {
  let cells: HTMLElement[];
  // A subitem table scrolls itself; the board (or a widget) scrolls all its top-level tables, whose columns line up.
  const row = el.matches(".grid-scroll") ? el.querySelector(":scope > .grid > .grid-frame > .grid-row.header")
    : el.querySelector(".shared-x .grid-row.header, .fixed-head .grid-row.header, .snap-table > thead > tr:last-child");
  if (row) {
    cells = [...row.querySelectorAll<HTMLElement>(":scope > .head-cell:not(.sticky):not(.filler), :scope > th")];
  } else {
    cells = [...el.querySelectorAll<HTMLElement>(".kanban-col")].filter((c) => c.closest(H_SCROLLERS) === el);
  }
  if (!cells.length) return [];
  const first = cells[0].offsetLeft;
  return cells.map((c) => c.offsetLeft - first);
}

/** Tables get room on the right so their far end is a column edge too: the leftmost column always starts right at the
 *  pinned columns, even scrolled all the way. The room is `--snap-pad` on the scroller, which widens the last column of
 *  each table it scrolls (board.css): inside the frames, so every table still ends where a fixed-height group's box does,
 *  and tables that mount later get it too. */
const padded = new Set<HTMLElement>();
const tablesOf = (el: HTMLElement) =>
  el.querySelectorAll<HTMLElement>(el.matches(".grid-scroll") ? ":scope > .grid" : ":is(.shared-x, .fixed-head, .fixed-body) > .grid");

/** How far the last column with a value (not "Add column" or the filler after it) reaches past what `el` shows when
 *  scrolled to the start; 0 or less when every such column shows. */
function hiddenColumns(el: HTMLElement): number {
  const row = el.matches(".grid-scroll") ? el.querySelector(":scope > .grid > .grid-frame > .grid-row.header")
    : el.querySelector(".shared-x .grid-row.header, .fixed-head .grid-row.header");
  const cells = row ? [...row.querySelectorAll<HTMLElement>(":scope > .head-cell:not(.filler):not(.add-col)")] : [];
  if (!cells.length) return 0;
  const box = el.getBoundingClientRect();
  const right = cells[cells.length - 1].getBoundingClientRect().right - box.left - el.clientLeft + el.scrollLeft;
  return right - (el.clientWidth - (parseFloat(getComputedStyle(el).paddingRight) || 0));
}

function padToStop(el: HTMLElement) {
  const old = parseFloat(el.style.getPropertyValue("--snap-pad")) || 0;
  // Only a box that scrolls sideways itself gets room: a top-level table's box (.grid-scroll.shared-x) does not (the
  // board scrolls it), and its end mask reaching into the board's padding is no hidden column. No table any more
  // (another view): a room left from before would only let the page scroll sideways.
  const o = el.isConnected ? getComputedStyle(el).overflowX : "";
  const has = (o === "auto" || o === "scroll") && tablesOf(el).length > 0;
  const natural = el.scrollWidth - el.clientWidth - old;
  const stops = has ? horizontalStops(el) : [];
  // Room only when a column is hidden: an overflow of only "Add column" scrolls to its end, as without snapping.
  const end = has && natural > 1 && hiddenColumns(el) > 1 ? stops.find((s) => s >= natural - 1) ?? natural : natural;
  const pad = Math.max(0, Math.round(end - natural));
  if (Math.abs(pad - old) < 1) return;
  if (pad) {
    el.style.setProperty("--snap-pad", `${pad}px`);
    padded.add(el);
    watchPadded();
  } else {
    el.style.removeProperty("--snap-pad");
    padded.delete(el);
  }
}

/** A room fits the content it was made for. The same scroller can show other content later (React keeps `.board-body`
 *  when another board or view of the same kind opens), and the window, the columns or the sidebar can change its width.
 *  While a scroller has a room, this watches it and its tables, and measures the room again after each change. A
 *  removed table reports a size of 0, so a change of content is seen too. Only scrollers with a room are watched. */
let watcher: ResizeObserver | null = null;
const watched = new Map<HTMLElement, Set<Element>>();
function watchPadded() {
  if (typeof ResizeObserver === "undefined") return;
  watcher ??= new ResizeObserver(() => {
    for (const el of [...padded]) padToStop(el);
    watchPadded();
  });
  for (const [el, items] of watched) {
    if (padded.has(el)) continue;
    for (const item of items) watcher.unobserve(item);
    watched.delete(el);
  }
  for (const el of padded) {
    const items = watched.get(el) ?? new Set<Element>();
    watched.set(el, items);
    for (const item of [el, ...tablesOf(el)]) {
      if (items.has(item)) continue;
      items.add(item);
      watcher.observe(item);
    }
    for (const item of items) if (!item.isConnected) { watcher.unobserve(item); items.delete(item); }
  }
}

const stopsOf = (el: HTMLElement, axis: Axis) => {
  if (axis === "y") return verticalStops(el);
  padToStop(el);
  return horizontalStops(el);
};
const posOf = (el: HTMLElement, axis: Axis) => (axis === "y" ? el.scrollTop : el.scrollLeft);
const maxOf = (el: HTMLElement, axis: Axis) => (axis === "y" ? el.scrollHeight - el.clientHeight : el.scrollWidth - el.clientWidth);

/** Whether `el` is a box the user can scroll along `axis` (overflow auto/scroll, with something to scroll). */
function scrollable(el: HTMLElement, axis: Axis): boolean {
  const s = getComputedStyle(el);
  const o = axis === "y" ? s.overflowY : s.overflowX;
  return (o === "auto" || o === "scroll") && maxOf(el, axis) > 1;
}

const dragging = () =>
  !!document.querySelector(".grid-row.dragging, .group-list-dragging, .kanban-card.dragging, .kanban-col.dragging, [data-widget-gesture]");

/** The stop nearest `want`, counting the ends (so the last rows are always reachable). */
function nearest(stops: number[], want: number, max: number): number {
  let best = 0;
  for (const s of [...stops, max]) if (s >= 0 && s <= max && Math.abs(s - want) < Math.abs(best - want)) best = s;
  return best;
}

/** At rest: move to the nearest edge, unless at the far end. */
function settle(el: HTMLElement) {
  if (dragging()) return;
  const to: ScrollToOptions = { behavior: "smooth" };
  for (const axis of ["y", "x"] as Axis[]) {
    if (!el.matches(axis === "y" ? V_SCROLLERS : H_SCROLLERS) || !scrollable(el, axis)) continue;
    const stops = stopsOf(el, axis);
    const at = posOf(el, axis), max = maxOf(el, axis);
    if (!stops.length || at >= max - 1) continue;
    const best = nearest(stops, at, max);
    if (Math.abs(best - at) >= 1) to[axis === "y" ? "top" : "left"] = best;
  }
  if (to.top !== undefined || to.left !== undefined) el.scrollTo(to);
}

/** The table/Kanban box a wheel turn along `axis` should step: the first box under the pointer that can still move that
 *  way, like the browser's own chaining. null leaves the event to the browser (another kind of scroller is in the way);
 *  "stop" swallows it (sideways over subitems never reaches the parent table). */
function wheelTarget(start: Element | null, axis: Axis, dir: number): HTMLElement | "stop" | null {
  for (let el = start; el && el !== document.body; el = el.parentElement) {
    if (axis === "x" && el.matches(".subitems-wrap")) return "stop";
    if (!(el instanceof HTMLElement) || !scrollable(el, axis)) continue;
    if (!el.matches(axis === "y" ? V_SCROLLERS : H_SCROLLERS)) return null;
    const at = posOf(el, axis);
    if (dir > 0 ? at < maxOf(el, axis) - 1 : at > 0) return el;
  }
  return null;
}

/** Start snapping table/Kanban scrolling on the page; returns the undo. */
export function installSnapScroll(): () => void {
  // One wheel turn: the box it steps and how far the wheel has gone past the last edge it stepped to.
  let turn: { el: HTMLElement; axis: Axis; rest: number; at: number } | null = null;
  const onWheel = (e: WheelEvent) => {
    if (e.ctrlKey || e.defaultPrevented || dragging()) return;
    let dx = e.deltaX, dy = e.deltaY;
    if (e.shiftKey && !dx) [dx, dy] = [dy, 0];
    const axis: Axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
    const unit = e.deltaMode === 1 ? LINE : e.deltaMode === 2 ? (axis === "y" ? innerHeight : innerWidth) : 1;
    const d = (axis === "x" ? dx : dy) * unit;
    if (!d) return;
    if (axis === "x") for (let n = e.target as Element | null; n; n = n.parentElement) if (n instanceof HTMLElement && n.matches(H_SCROLLERS)) padToStop(n);
    const el = wheelTarget(e.target as Element, axis, Math.sign(d));
    if (el === "stop") return e.preventDefault();
    const stops = el && stopsOf(el, axis);
    if (!el || !stops?.length) return;
    e.preventDefault();
    const now = performance.now();
    if (!turn || turn.el !== el || turn.axis !== axis || now - turn.at > TURN_GAP || Math.sign(turn.rest) === -Math.sign(d)) {
      turn = { el, axis, rest: 0, at: now };
    }
    turn.at = now;
    const at = posOf(el, axis), max = maxOf(el, axis);
    const want = Math.max(0, Math.min(max, at + turn.rest + d));
    // The edge nearest where the wheel has got to, only ever forwards (`at` itself until it's past halfway).
    let best = at;
    for (const s of [...stops, max]) {
      if (s >= 0 && s <= max && (d > 0 ? s > at + 0.5 : s < at - 0.5) && Math.abs(s - want) < Math.abs(best - want)) best = s;
    }
    // Not past halfway to the next edge yet: keep the distance for the next event.
    if (Math.abs(best - at) < 1) { turn.rest = want - at; return; }
    turn.rest = want - best;
    if (axis === "y") el.scrollTop = best;
    else el.scrollLeft = best;
  };

  const native = "onscrollend" in window;
  const timers = new Map<HTMLElement, number>();
  const target = (e: Event) => (e.target instanceof HTMLElement && e.target.matches(`${V_SCROLLERS}, ${H_SCROLLERS}`) ? e.target : null);
  const onEnd = (e: Event) => {
    const el = target(e);
    if (el) settle(el);
  };
  // Without scrollend (older Safari), a scroll that has been still for a moment has ended.
  const onScroll = (e: Event) => {
    const el = target(e);
    if (!el) return;
    clearTimeout(timers.get(el));
    timers.set(el, window.setTimeout(() => { timers.delete(el); settle(el); }, 150));
  };
  const [type, handler] = native ? ["scrollend", onEnd] as const : ["scroll", onScroll] as const;
  document.addEventListener(type, handler, { capture: true, passive: true });
  document.addEventListener("wheel", onWheel, { capture: true, passive: false });
  return () => {
    document.removeEventListener(type, handler, { capture: true });
    document.removeEventListener("wheel", onWheel, { capture: true });
    for (const t of timers.values()) clearTimeout(t);
    for (const el of padded) el.style.removeProperty("--snap-pad");
    padded.clear();
    watcher?.disconnect();
    watcher = null;
    watched.clear();
  };
}
