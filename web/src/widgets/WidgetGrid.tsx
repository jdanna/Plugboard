/** A layout of widgets on a 12-column grid of fixed-height rows. Each widget stays where it was put (column `x`, row `y`),
 *  gaps included; a widget moved or resized onto others pushes them down just far enough, and nothing ever moves up.
 *  Dragging a widget by its header (or its corner, to resize) shows a placeholder where it will land while the others
 *  make room, so dropping never jumps. Knows nothing about where the layout is stored: the page passes the widgets and
 *  saves what `onChange` hands back. Without `editable` nothing can be moved, resized or set up (a pane's viewers).
 *  Anyone can shade a widget (double-click its title bar): it shows only its title bar until opened again, for this visit
 *  only, and what's below it moves up meanwhile (`tighten`). Maximizing one (its title bar's button) hides the others and
 *  fills the page's visible frame with it, until restored; the others stay mounted, keeping their state. Space over a
 *  widget does the same (when nothing else is selected), and Escape restores. With `lazy`, a widget mounts (and loads its
 *  data) only when its card comes within LAZY_MARGIN of the visible part of the page; then it stays mounted. */
import { memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type CSSProperties } from "react";
import { Skeleton } from "../components/ui/primitives";
import { hoverKeyFree, hovered } from "../lib/hoverKeys";
import { cx } from "../lib/util";
import { FrameContext, MAX_H, MIN, type FrameCtx } from "./frame";
import { minWidth, useWidgetModules, widgetComponent } from "./registry";
import type { Widget } from "./types";

export const GAP = 16;
const ROW = 40;
/** The shortest a row gets when the layout is sized to the window (`fill`); a layout needing less scrolls. */
const FILL_MIN = 24;
const COLS = 12;
const MAX_Y = 500;
/** Narrower than this (px), widgets stack in one column at their own heights and can't be moved. */
const NARROW = 640;
/** How far (px) the pointer moves before pressing a header becomes a drag rather than a click. */
const SLOP = 4;
/** A shaded widget's height (px): its title bar and the card's borders (.widget.shaded). */
export const SHADED = 49;
/** The fewest px a maximized widget is tall, however short the window. */
const MAXIMIZED_MIN = 240;
/** The room (px) left under a maximized widget: the widget page's bottom spacer (.page.widget-page::after). */
const PAGE_END = 24;
/** How near (px) to the visible part of the page a `lazy` widget's card comes before the widget mounts (also in
 *  widgets/sources.tsx `prefetchSources`). */
export const LAZY_MARGIN = 400;

/** `mw`: the fewest columns it can be made (its type's `minWidth`). */
interface Box { id: string; x: number; y: number; w: number; h: number; mw: number }
interface Rect { left: number; top: number; width: number; height: number }

type Gesture =
  | { kind: "drag"; id: string; left: number; top: number }
  | { kind: "resize"; id: string; width: number; height: number };

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
/** The fewest rows a widget may have: MIN.h, or more when its content asks for it (FrameCtx.setMinHeight). */
type Floor = (id: string) => number;
const sharesColumns = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w;
const collide = (a: Box, b: Box) => sharesColumns(a, b) && a.y < b.y + b.h && b.y < a.y + a.h;
const readingOrder = (boxes: Box[]) => [...boxes].sort((a, b) => a.y - b.y || a.x - b.x);

/** `fixed` where it is, then the others in reading order, each pushed down below whatever it would overlap. */
function settle(boxes: Box[], fixed?: Box): Box[] {
  const out = fixed ? [fixed] : [];
  for (const b of readingOrder(boxes.filter((x) => x.id !== fixed?.id))) {
    const box = { ...b };
    for (let hits = out.filter((p) => collide(p, box)); hits.length; hits = out.filter((p) => collide(p, box))) {
      box.y = Math.max(...hits.map((p) => p.y + p.h));
    }
    out.push(box);
  }
  return readingOrder(out);
}

/** The layout as stored, in reading order. Widgets without a place (just added, or saved before places were) take the
 *  next spot in a left-to-right flow, below the widgets before them in those columns. */
function layoutOf(widgets: Widget[], floor: Floor): Box[] {
  const placed: Box[] = [];
  let cursor = 0;
  for (const wd of widgets) {
    const mw = minWidth(wd.type);
    const w = clamp(wd.w, mw, COLS);
    const x = clamp(wd.x ?? (cursor + w <= COLS ? cursor : 0), 0, COLS - w);
    cursor = x + w;
    const box = { id: wd.id, x, y: 0, w, h: Math.max(wd.h, floor(wd.id)), mw };
    box.y = wd.y ?? Math.max(0, ...placed.filter((p) => sharesColumns(p, box)).map((p) => p.y + p.h));
    placed.push(box);
  }
  return settle(placed);
}

/** The layout packed tight ("Close gaps"): each widget, in reading order, moved up and then left as far as it goes, over
 *  and over until none can move. Returned in reading order, every widget with its place. */
export function closeGaps(widgets: Widget[]): Widget[] {
  const boxes = layoutOf(widgets, () => MIN.h);
  const free = (c: Box) => !boxes.some((o) => o.id !== c.id && collide(o, c));
  for (let moved = true; moved;) {
    moved = false;
    for (const b of readingOrder(boxes)) {
      while (b.y > 0 && free({ ...b, y: b.y - 1 })) { b.y--; moved = true; }
      while (b.x > 0 && free({ ...b, x: b.x - 1 })) { b.x--; moved = true; }
    }
  }
  const byId = new Map(widgets.map((w) => [w.id, w]));
  return readingOrder(boxes).map((b) => ({ ...byId.get(b.id)!, x: b.x, y: b.y }) as Widget);
}

export type Step = "left" | "right" | "up" | "down";

/** The layout after the widget's menu moves `id` one step: the keyboard's way to do what a drag does. Left and right
 *  move it one column. Up takes the place of the nearest widget above it in the same columns, which goes below it;
 *  down lets the nearest widget below it do that. null: it cannot move that way. */
export function stepLayout(boxes: Box[], id: string, dir: Step): Box[] | null {
  const cur = boxes.find((b) => b.id === id);
  if (!cur) return null;
  if (dir === "left" || dir === "right") {
    const x = cur.x + (dir === "left" ? -1 : 1);
    return x < 0 || x + cur.w > COLS ? null : settle(boxes, { ...cur, x });
  }
  const nearest = (list: Box[], key: (b: Box) => number) => list.sort((a, b) => key(a) - key(b) || a.x - b.x)[0];
  if (dir === "up") {
    const above = nearest(boxes.filter((b) => b.id !== id && sharesColumns(b, cur) && b.y < cur.y), (b) => cur.y - b.y);
    return above ? settle(boxes, { ...cur, y: above.y }) : null;
  }
  const below = nearest(boxes.filter((b) => b.id !== id && sharesColumns(b, cur) && b.y > cur.y), (b) => b.y - cur.y);
  return below ? stepLayout(boxes, below.id, "up") : null;
}

/** The layout a gesture shows (and leaves when it ends) for a grid whose columns are `colW` px wide. Always worked out
 *  from the layout before the gesture, so widgets pushed aside come back when the pointer moves on. */
function gestureLayout(start: Box[], g: Gesture, colW: number, row: number, floor: Floor): Box[] {
  const cur = start.find((b) => b.id === g.id);
  if (!cur) return start;
  if (g.kind === "drag") {
    const x = clamp(Math.round(g.left / (colW + GAP)), 0, COLS - cur.w);
    return settle(start, { ...cur, x, y: clamp(Math.round(g.top / (row + GAP)), 0, MAX_Y) });
  }
  const w = clamp(Math.round((g.width + GAP) / (colW + GAP)), cur.mw, COLS - cur.x);
  const h = clamp(Math.round((g.height + GAP) / (row + GAP)), floor(cur.id), MAX_H);
  return settle(start, { ...cur, w, h });
}

/** Where each card is drawn (px), from its slot. Shaded widgets keep only their title bar and what's below moves up into
 *  the room they leave: each widget keeps its gap to the nearest widget above it (the one it sat under) and clears the
 *  others. Nothing moves sideways; with nothing shaded, or `still` (a drag runs: the pointer maps onto the real rows),
 *  every card is in its slot. A resize needs only the card's own top, so cards stay pulled up meanwhile. */
export function tighten(boxes: Box[], px: (b: Box) => Rect, shaded: ReadonlySet<string>, still: boolean): Map<string, Rect> {
  const out = new Map<string, Rect>();
  const move = !still && boxes.some((b) => shaded.has(b.id));
  for (const b of readingOrder(boxes)) {
    const r = px(b);
    const above = move ? boxes.filter((p) => sharesColumns(p, b) && p.y + p.h <= b.y) : [];
    let top = r.top;
    if (above.length) {
      const gap = (p: Box) => { const o = px(p); return r.top - o.top - o.height; };
      const near = Math.min(...above.map(gap));
      top = Math.max(...above.map((p) => { const d = out.get(p.id)!; return d.top + d.height + (gap(p) === near ? near : GAP); }));
    }
    out.set(b.id, { ...r, top, height: shaded.has(b.id) ? SHADED : r.height });
  }
  return out;
}

/** The nearest ancestor that scrolls vertically, for scrolling while dragging near its edge. */
function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if (o === "auto" || o === "scroll") return p;
  }
  return null;
}

const WidgetLoading = () => <div className="widget card"><Skeleton rows={3} /></div>;

/** A function that keeps its identity across renders and always calls the latest `fn` (as board/gridShared.ts
 *  `useStableFn`; set during render, so children's layout effects see the latest one). */
function useStable<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback((...args: A) => ref.current(...args), []);
}

/** What a cell calls, by widget id. Stable across renders, so memoized cells skip the renders a gesture makes. */
interface CellActions {
  shade: (id: string) => void;
  maximize: (id: string) => void;
  begin: (id: string, kind: Gesture["kind"], e: React.PointerEvent) => void;
  change: (id: string, patch: Partial<Widget>, immediate?: boolean) => void;
  setMinHeight: (id: string, px: number) => void;
  remove: (id: string) => void;
  step: (id: string, dir: Step) => void;
}

/** One widget's card. Takes plain values and stable actions only: a pointer move during a drag re-renders the cards that
 *  move, not every widget. */
const WidgetCell = memo(function WidgetCell({ w, editable, gesture, shaded, maximized, hidden, resizeW, resizeH, left, top, width, height, actions, near, narrow, Component }: {
  w: Widget; editable: boolean; gesture: Gesture["kind"] | null; shaded: boolean; maximized: boolean; hidden: boolean;
  /** One column (a narrow window): every widget is as wide as the grid, so it cannot move left or right. */
  narrow: boolean;
  resizeW: number | null; resizeH: number | null; left: number; top: number; width: number; height: number; actions: CellActions;
  /** False: the card is far from the visible part of the page, so the widget does not mount yet (`lazy`). */
  near: boolean;
  /** The widget's component, null while its module loads. A prop, so that the card renders again when the module
   *  arrives: the card is a memo, and the load re-renders only the grid (`useWidgetModules`). */
  Component: ComponentType<{ widget: never }> | null;
}) {
  const id = w.id;
  const frame = useMemo<FrameCtx>(() => ({
    widget: w, editable, active: !!gesture, shaded, maximized,
    resizing: resizeW !== null && resizeH !== null ? { w: resizeW, h: resizeH } : null,
    onShade: () => actions.shade(id), onMaximize: () => actions.maximize(id),
    onGrab: (e) => actions.begin(id, "drag", e), onResizeStart: (e) => actions.begin(id, "resize", e),
    onChange: (patch, immediate) => actions.change(id, patch, immediate),
    setMinHeight: (px) => actions.setMinHeight(id, px),
    onRemove: () => actions.remove(id),
    onStep: (dir) => actions.step(id, dir),
    steps: narrow ? ["up", "down"] : ["left", "right", "up", "down"],
  }), [w, id, editable, gesture, shaded, maximized, resizeW, resizeH, actions, narrow]);
  const style: CSSProperties = { width, height, transform: `translate(${left}px, ${top}px)` };
  return (
    <div className={cx("widget-cell", gesture && `is-${gesture}`, hidden && "hidden")} style={style} inert={hidden} data-widget-id={id}>
      <FrameContext.Provider value={frame}>
        <Suspense fallback={<WidgetLoading />}>
          {Component && near ? <Component widget={w as never} /> : <WidgetLoading />}
        </Suspense>
      </FrameContext.Provider>
    </div>
  );
});

/** `fill` ("Window height"): rows are as tall as it takes for the layout to end at the bottom of the window, so the page
 *  doesn't scroll; a layout too long for that (rows under FILL_MIN) keeps scrolling. */
export function WidgetGrid({ widgets, onChange, editable = true, className, fill = false, lazy = false }: {
  widgets: Widget[]; onChange: (widgets: Widget[], immediate?: boolean) => void; editable?: boolean; className?: string; fill?: boolean;
  /** Mount each widget only when its card comes near the visible part of the page. Not for a layout drawn off-screen
   *  (a PDF export): its widgets would never mount. */
  lazy?: boolean;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [gesture, setGesture] = useState<Gesture | null>(null);
  useWidgetModules(widgets);
  // Widgets glide into place while a gesture runs and just after a change made here, but not when the window resizes.
  const [animate, setAnimate] = useState(false);
  const settleTimer = useRef<number | undefined>(undefined);
  const glide = () => {
    setAnimate(true);
    window.clearTimeout(settleTimer.current);
    settleTimer.current = window.setTimeout(() => setAnimate(false), 300);
  };

  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    setWidth(el.clientWidth);
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const narrow = width > 0 && width < NARROW;
  const colW = (width - GAP * (COLS - 1)) / COLS;
  const [shaded, setShaded] = useState<ReadonlySet<string>>(new Set());
  const [maximizedId, setMaximized] = useState<string | null>(null);
  const [frameH, setFrameH] = useState(0);
  const savedScroll = useRef<number | null>(null);
  const maximized = maximizedId && widgets.some((w) => w.id === maximizedId) ? maximizedId : null;
  /** Shading the maximized widget restores the layout first; maximizing a shaded one opens it. */
  const shade = useStable((id: string) => {
    glide();
    if (id === maximized) setMaximized(null);
    setShaded((s) => { const next = new Set(s); if (!next.delete(id)) next.add(id); return next; });
  });
  const maximize = useStable((id: string) => {
    glide();
    // Before the layout shrinks to the frame, which would clamp the page's scroll.
    const scroller = !maximized && rootRef.current && scrollParent(rootRef.current);
    if (scroller) savedScroll.current = scroller.scrollTop;
    setMaximized((m) => (m === id ? null : id));
    setShaded((s) => { if (!s.has(id)) return s; const next = new Set(s); next.delete(id); return next; });
  });

  // A maximized widget's height (and a `fill` layout's): what the page's scroller shows below the grid's top when scrolled to the top. The page's
  // scroll is put back on restore, so the widget is where it was.
  useLayoutEffect(() => {
    const root = rootRef.current, scroller = root && scrollParent(root);
    if (!root || !scroller) return;
    if (!maximized) {
      if (savedScroll.current !== null) scroller.scrollTop = savedScroll.current;
      savedScroll.current = null;
      if (!fill) return;
    }
    const measure = () => {
      const box = scroller.getBoundingClientRect();
      const top = root.getBoundingClientRect().top - box.top + scroller.scrollTop;
      // Only the part of the scroller on screen: one whose height follows its content would otherwise grow with the widget.
      const shown = Math.min(scroller.clientHeight, window.innerHeight - Math.max(0, box.top));
      setFrameH(Math.max(MAXIMIZED_MIN, shown - top - PAGE_END));
    };
    measure();
    if (maximized) scroller.scrollTop = 0;
    const ro = new ResizeObserver(measure);
    ro.observe(scroller);
    return () => ro.disconnect();
  }, [maximized, fill]);
  // Space over a widget maximizes or restores it, unless something in it has the key (selected rows, a focused cell) or
  // something anywhere does (typing, selected text). With the focus outside the widget (a cell clicked in another one,
  // say) it's taken before the focused element sees it; inside, only if nothing there used it.
  // Escape restores, unless it's for something else: typing (a search box, an editor), a menu, a dialog or the item panel.
  useEffect(() => {
    const space = (capture: boolean) => (e: KeyboardEvent) => {
      if (e.key !== " ") return;
      const cell = hovered(".widget-cell");
      if (!cell?.dataset.widgetId || !rootRef.current?.contains(cell) || capture === cell.contains(document.activeElement)) return;
      if (!hoverKeyFree(e, cell) || cell.querySelector(".row-selected")) return;
      e.preventDefault();
      if (capture) e.stopPropagation();
      maximize(cell.dataset.widgetId);
    };
    const early = space(true), late = space(false);
    const key = (e: KeyboardEvent) => {
      if (!maximized || e.key !== "Escape" || e.defaultPrevented || (e.target as Element).closest?.("input, textarea, select, [contenteditable=true]")) return;
      if (!document.querySelector("[role=dialog], [role=menu]")) maximize(maximized);
    };
    window.addEventListener("keydown", early, true);
    window.addEventListener("keydown", late);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("keydown", early, true);
      window.removeEventListener("keydown", late);
      window.removeEventListener("keydown", key);
    };
  });

  // Content-driven minimum heights, in rows, by widget id.
  const [minRows, setMinRows] = useState<Record<string, number>>({});
  const floor = useCallback<Floor>((id) => clamp(minRows[id] ?? 0, MIN.h, MAX_H), [minRows]);
  const start = useMemo(() => layoutOf(widgets, floor), [widgets, floor]);
  // A row's height: ROW, or with `fill` what makes the layout as it stands (not as a gesture previews it) fit the frame.
  const rows = Math.max(0, ...start.map((b) => b.y + b.h));
  const row = fill && !narrow && rows && frameH ? Math.max(FILL_MIN, (frameH + GAP) / rows - GAP) : ROW;
  const px = (b: Box): Rect => ({ left: b.x * (colW + GAP), top: b.y * (row + GAP), width: b.w * (colW + GAP) - GAP, height: b.h * (row + GAP) - GAP });
  const preview = useMemo((): Box[] => {
    if (narrow) {
      let y = 0;
      return start.map((b) => { const box = { ...b, x: 0, w: COLS, y }; y += b.h; return box; });
    }
    return gesture ? gestureLayout(start, gesture, colW, row, floor) : start;
  }, [start, gesture, narrow, colW, row, floor]);
  const boxes = new Map(preview.map((b) => [b.id, b]));
  const slots = tighten(preview, px, shaded, gesture?.kind === "drag");
  if (maximized) slots.set(maximized, { left: 0, top: 0, width, height: frameH });

  /** Save a layout (in reading order, every widget with its place) made from `list`. Nothing is saved when nothing moved. */
  /** Save `layout` (positions and sizes) over `list` when anything moved, or always when `edited` (settings changed too). */
  const commit = (layout: Box[], list = widgets, edited = false) => {
    const byId = new Map(list.map((w) => [w.id, w]));
    const next = layout.map((b) => ({ ...byId.get(b.id)!, x: b.x, y: b.y, w: b.w, h: b.h }) as Widget);
    const same = (a: Widget, b: Widget) => a.id === b.id && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
    if (edited || next.length !== widgets.length || next.some((w, i) => !same(w, widgets[i]))) {
      glide();
      onChange(next, true);
    }
  };

  // The running gesture's clean-up (window listeners, animation frame), so an unmount mid-gesture leaves nothing behind.
  const endGesture = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    endGesture.current?.();
    window.clearTimeout(settleTimer.current);
  }, []);

  const begin = useStable((id: string, kind: Gesture["kind"], e: React.PointerEvent) => {
    const root = rootRef.current;
    const cell = (e.currentTarget as HTMLElement).closest<HTMLElement>(".widget-cell");
    // React bubbles events from portals (the widget's open menu) through here too; only the card itself starts a gesture.
    if (e.button !== 0 || narrow || !editable || maximized || !root || !cell || !e.currentTarget.contains(e.target as Node)) return;
    if (kind === "drag" && (e.target as Element).closest("button, input, select, textarea, [contenteditable=true]")) return;
    if (kind === "resize") e.preventDefault();
    const r0 = root.getBoundingClientRect(), c0 = cell.getBoundingClientRect();
    const sx = e.clientX, sy = e.clientY;
    // Where the card is held, from its top-left (drag) or bottom-right corner (resize), and where it sits in the grid.
    const grip = kind === "drag" ? { x: sx - c0.left, y: sy - c0.top } : { x: c0.right - sx, y: c0.bottom - sy };
    const at = { x: c0.left - r0.left, y: c0.top - r0.top };
    const scroller = scrollParent(root);
    let pointer = { x: sx, y: sy };
    let started = kind === "resize";
    let raf = 0;
    let last: Gesture | null = null;

    const apply = () => {
      const r = root.getBoundingClientRect();
      last = kind === "drag"
        ? { kind, id, left: pointer.x - r.left - grip.x, top: pointer.y - r.top - grip.y }
        : { kind, id, width: pointer.x + grip.x - r.left - at.x, height: pointer.y + grip.y - r.top - at.y };
      setGesture(last);
    };
    const startGesture = () => {
      started = true;
      document.documentElement.dataset.widgetGesture = kind;
      setAnimate(true);
      window.clearTimeout(settleTimer.current);
      apply();
      // Near the top or bottom of the scrolling page, scroll it, faster the closer the pointer gets to the edge.
      const tick = () => {
        if (scroller) {
          const b = scroller.getBoundingClientRect(), edge = 56;
          const v = pointer.y < b.top + edge ? pointer.y - b.top - edge : pointer.y > b.bottom - edge ? pointer.y - b.bottom + edge : 0;
          if (v) { scroller.scrollTop += Math.round(v / 3); apply(); }
        }
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    };
    if (started) startGesture();

    const move = (ev: PointerEvent) => {
      pointer = { x: ev.clientX, y: ev.clientY };
      if (!started && Math.hypot(pointer.x - sx, pointer.y - sy) > SLOP) startGesture();
      if (started) apply();
    };
    const teardown = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", key);
      cancelAnimationFrame(raf);
      delete document.documentElement.dataset.widgetGesture;
      if (endGesture.current === teardown) endGesture.current = null;
    };
    const finish = (save: boolean) => {
      teardown();
      if (!started) return;
      // A drag that started on the title link mustn't also follow it.
      const stop = (ev: MouseEvent) => { ev.preventDefault(); ev.stopPropagation(); };
      window.addEventListener("click", stop, { capture: true, once: true });
      window.setTimeout(() => window.removeEventListener("click", stop, { capture: true }), 0);
      setGesture(null);
      glide();
      if (save && last) commit(gestureLayout(start, last, colW, row, floor));
    };
    const up = () => finish(true);
    const cancel = () => finish(false);
    const key = (ev: KeyboardEvent) => { if (ev.key === "Escape") finish(false); };
    endGesture.current?.();
    endGesture.current = teardown;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", key);
  });

  const change = useStable((id: string, patch: Partial<Widget>, immediate?: boolean) => {
    const w = widgets.find((x) => x.id === id);
    if (!w) return;
    const list = widgets.map((x) => (x.id === id ? { ...x, ...patch } as Widget : x));
    const cur = start.find((x) => x.id === id)!;
    // A settings dialog sends the whole widget, size included: only a size that differs is a resize.
    const resized = (patch.w !== undefined && patch.w !== w.w) || (patch.h !== undefined && patch.h !== w.h);
    if (!resized) return onChange(list, immediate);
    const width = clamp(patch.w ?? cur.w, cur.mw, COLS);
    const edited = Object.keys(patch).some((k) => !["w", "h", "x", "y"].includes(k));
    commit(settle(start, { ...cur, x: Math.min(cur.x, COLS - width), w: width, h: Math.max(patch.h ?? cur.h, floor(id)) }), list, edited);
  });
  const setMinHeight = useStable((id: string, needed: number) => {
    const n = Math.ceil((needed + GAP) / (row + GAP));
    setMinRows((m) => (m[id] === n ? m : { ...m, [id]: n }));
  });
  const remove = useStable((id: string) => { glide(); onChange(widgets.filter((x) => x.id !== id), true); });
  const step = useStable((id: string, dir: Step) => {
    const next = stepLayout(start, id, dir);
    if (next) commit(next);
  });
  const actions = useMemo<CellActions>(() => ({ shade, maximize, begin, change, setMinHeight, remove, step }),
    [shade, maximize, begin, change, setMinHeight, remove, step]);

  const place = (r: Rect): React.CSSProperties =>
    ({ width: r.width, height: r.height, transform: `translate(${r.left}px, ${r.top}px)` });
  /** Where a widget's card is drawn: its slot, or under the pointer while it's being dragged or resized. */
  const rect = (b: Box) => {
    const p = slots.get(b.id)!;
    if (gesture?.id !== b.id) return p;
    if (gesture.kind === "drag") return { ...p, left: gesture.left, top: gesture.top };
    return { ...p,
      width: clamp(gesture.width, b.mw * (colW + GAP) - GAP, (COLS - b.x) * (colW + GAP) - GAP),
      height: clamp(gesture.height, floor(b.id) * (row + GAP) - GAP, MAX_H * (row + GAP) - GAP) };
  };
  const active = gesture ? boxes.get(gesture.id) : undefined;
  // The grid grows under a card dragged past its end, so the page can scroll on.
  const height = maximized ? frameH : Math.max(0, ...[...slots.values()].map((r) => r.top + r.height), active ? (({ top, height: h }) => top + h)(rect(active)) : 0);

  // DOM order stays fixed (by id) so moving a widget never detaches it, which would reset its scroll and editor state.
  const ordered = [...widgets].sort((a, b) => (a.id < b.id ? -1 : 1));
  const near = useNear(rootRef, lazy && width > 0 ? ordered.map((w) => w.id).join() : null);
  const isNear = (id: string) => !lazy || near.has(id) || maximized === id;
  const cells = width > 0 && ordered.map((w) => {
    const b = boxes.get(w.id)!;
    const mine = gesture?.id === w.id ? gesture : null;
    const r = rect(b);
    return (
      <WidgetCell key={w.id} w={w} editable={editable} gesture={mine?.kind ?? null} shaded={shaded.has(w.id)} maximized={maximized === w.id}
        hidden={!!maximized && maximized !== w.id} resizeW={mine?.kind === "resize" ? b.w : null} resizeH={mine?.kind === "resize" ? b.h : null}
        left={r.left} top={r.top} width={r.width} height={r.height} actions={actions} near={isNear(w.id)} narrow={narrow} Component={widgetComponent(w.type)} />
    );
  });

  return (
    <div ref={rootRef} className={cx("dash", className, narrow && "narrow", animate && "animate", maximized && "maximized")} style={{ height }}>
      {active && <div className="widget-placeholder" style={place(slots.get(active.id)!)} />}
      {cells}
    </div>
  );
}

/** Whether a card is within `margin` px of the visible part of the page, by its box and the box of what it scrolls in.
 *  A card without a size is not drawn (its layout is hidden): it is not near. */
export function isNearView(card: { top: number; bottom: number; width: number; height: number }, view: { top: number; bottom: number }, margin: number): boolean {
  if (card.width <= 0 && card.height <= 0) return false;
  return card.bottom >= view.top - margin && card.top <= view.bottom + margin;
}

/** The ids of the cards (`.widget-cell`, by `data-widget-id`) under `rootRef` that have come within LAZY_MARGIN of the
 *  visible part of the page, its scrolling ancestor's. A card stays in the set once it is there. `cells`: the ids of the
 *  drawn cards, joined (a new card is watched too), or null to watch nothing.
 *
 *  The cards are measured: when they are drawn, when anything scrolls, and when the layout or the window changes size.
 *  An IntersectionObserver did this before. Its first report did not always come on a page too short to scroll, so the
 *  widgets stayed empty until something moved. */
function useNear(rootRef: React.RefObject<HTMLDivElement | null>, cells: string | null): ReadonlySet<string> {
  const [near, setNear] = useState<ReadonlySet<string>>(() => new Set());
  const seen = useRef(near);
  seen.current = near;
  useEffect(() => {
    const root = rootRef.current;
    if (cells === null || !root) return;
    const scroller = scrollParent(root);
    let frame = 0;
    const measure = () => {
      frame = 0;
      const box = scroller?.getBoundingClientRect();
      const view = { top: Math.max(0, box?.top ?? 0), bottom: Math.min(window.innerHeight, box?.bottom ?? window.innerHeight) };
      const come: string[] = [];
      for (const el of root.querySelectorAll<HTMLElement>(":scope > .widget-cell")) {
        const id = el.dataset.widgetId ?? "";
        if (id && !seen.current.has(id) && isNearView(el.getBoundingClientRect(), view, LAZY_MARGIN)) come.push(id);
      }
      if (come.length) setNear((s) => new Set([...s, ...come]));
    };
    const soon = () => { frame ||= requestAnimationFrame(measure); };
    measure();
    // Capture: a scroll event does not bubble, and any ancestor's scroll moves the cards.
    document.addEventListener("scroll", soon, { capture: true, passive: true });
    window.addEventListener("resize", soon);
    // The layout grows, shrinks, or is shown after it was hidden.
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(soon);
    ro?.observe(root);
    if (scroller) ro?.observe(scroller);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("scroll", soon, { capture: true });
      window.removeEventListener("resize", soon);
      ro?.disconnect();
    };
  }, [rootRef, cells]);
  return near;
}
