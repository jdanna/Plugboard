import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { cx } from "../../lib/util";

const MORE_W = 30; // room kept for the "+N" chip

/** Items' natural widths by element, for items hidden since (a hidden item measures 0, and showing it again to measure
 *  it would make the browser lay the page out again). Trusted while the item's text is the same and the fonts haven't
 *  changed (widths taken before the web font loaded are the fallback font's). */
const widths = new WeakMap<HTMLElement, { text: string; fonts: number; width: number }>();
let fonts = 0;
if (typeof document !== "undefined") document.fonts?.addEventListener?.("loadingdone", () => { fonts++; });

/** Cells waiting to be fitted. They're fitted together, every cell's measurements before any cell's changes: a change
 *  (hiding an item) before the next cell's measurements would make the browser lay the page out again for each one,
 *  and a table shows hundreds of these cells at once, more with every scroll. Microtasks run before the frame is
 *  painted, so what shows is the fitted line, as with a layout effect. */
const pending = new Set<HTMLElement>();
let flushing = false;
function schedule(el: HTMLElement | null) {
  if (!el) return;
  pending.add(el);
  if (flushing) return;
  flushing = true;
  queueMicrotask(() => {
    flushing = false;
    const cells = [...pending];
    pending.clear();
    const writes = cells.map(plan);
    for (const write of writes) write?.();
  });
}

/** Measure a cell's items and return what to change, or null for a cell gone from the page. */
function plan(el: HTMLElement): (() => void) | null {
  if (!el.isConnected) return null;
  const items = Array.from(el.children).filter((c): c is HTMLElement => c instanceof HTMLElement && !c.classList.contains("fit-more"));
  const more = el.querySelector<HTMLElement>(":scope > .fit-more");
  const show = (shown: number) => () => {
    items.forEach((c, i) => { c.style.display = i < shown ? "" : "none"; });
    if (!more) return;
    const n = items.length - shown;
    more.style.display = n > 0 ? "" : "none";
    if (n > 0) {
      more.textContent = `+${n}`;
      more.title = `${n} more`;
    }
  };
  if (items.length < 2) return show(items.length);
  const measure = (c: HTMLElement) => {
    // The first item may be shrunk by the flex layout; scrollWidth gives its natural width.
    const width = Math.max(c.offsetWidth, c.scrollWidth + 2);
    widths.set(c, { text: c.textContent ?? "", fonts, width });
    return width;
  };
  const known = (c: HTMLElement) => {
    const hit = widths.get(c);
    return hit && hit.text === (c.textContent ?? "") && hit.fonts === fonts ? hit.width : null;
  };
  let sizes = items.map((c) => (c.style.display === "none" ? known(c) : measure(c)));
  if (sizes.some((w) => w === null)) {
    // A hidden item changed: show them all to measure (rare, and one layout for this cell alone).
    for (const c of items) c.style.display = "";
    sizes = items.map(measure);
  }
  const gap = parseFloat(getComputedStyle(el).columnGap) || 0;
  const avail = el.clientWidth;
  const total = sizes.reduce<number>((s, w) => s + (w ?? 0), 0) + gap * (items.length - 1);
  if (total <= avail + 0.5) return show(items.length);
  let used = 0;
  let shown = 0;
  for (const w of sizes) {
    const next = used + (shown ? gap : 0) + (w ?? 0);
    if (shown > 0 && next + gap + MORE_W > avail) break;
    used = next;
    shown++;
  }
  return show(shown);
}

/** A single line of chips/pills that shows as many as fit, then "+N" for the rest.
 *  Hidden items stay in the DOM (display: none) so the full list is one click away in the cell's popover. */
export function FitItems({ children, className }: { children: ReactNode; className?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  // Children can change on any render (values, widths), so re-fit after each one; and when the cell's width changes.
  useLayoutEffect(() => schedule(ref.current));
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => schedule(el));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  return (
    <span ref={ref} className={cx("cell-items fit", className)}>
      {children}
      {/* Filled in by `plan`, which shows it when items are hidden; React never changes it, so what `plan` set stays. */}
      <span className="fit-more" style={{ display: "none" }} />
    </span>
  );
}
