import { ChevronDownIcon, ChevronUpIcon } from "@radix-ui/react-icons";
import { Popover } from "radix-ui";
import { useLayoutEffect, useRef, type ComponentProps, type HTMLAttributes, type Ref } from "react";

/** The arrows' height, and so how near an end a pointer scrolls the list: as the Select primitive's arrows. */
const EDGE = 22;
/** Pixels per millisecond, about Radix Select's pace (an item every 50 ms). */
const SPEED = 0.6;
/** Pointer moves that a list inside another has scrolled on, so the one around it doesn't scroll as well. */
const claimed = new WeakSet<Event>();

/** A scrolling list (`className` and the other props are its element's) with an arrow over each end while there's more
 *  that way. Like Select's arrows, a mouse or pen resting on one scrolls the list. The arrows take no pointer events, so the
 *  wheel, the scrollbar, touch and clicks all reach the list as they would without them; the list itself never changes. */
export function HoverScroll({ ref, children, ...props }: HTMLAttributes<HTMLDivElement> & { ref?: Ref<HTMLDivElement> }) {
  const view = useRef<HTMLDivElement | null>(null);
  const up = useRef<HTMLSpanElement>(null);
  const down = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const el = view.current, top = up.current, bottom = down.current;
    if (!el || !top || !bottom) return;
    let dir = 0, raf = 0, last = 0, pending = 0;
    // Rounded up as Radix Select does: zoomed, a list's last scroll position can fall a fraction short of the end.
    const room = () => [el.scrollTop > 0.5, Math.ceil(el.scrollTop) < el.scrollHeight - el.clientHeight];
    const show = () => {
      const [u, d] = room();
      top.hidden = !u;
      bottom.hidden = !d;
    };
    /** Over the list's padding box, short of its scrollbar (the list's margins and borders stay its own). */
    const place = () => {
      const x = el.offsetLeft + el.clientLeft, y = el.offsetTop + el.clientTop;
      for (const a of [top, bottom]) Object.assign(a.style, { left: `${x}px`, width: `${el.clientWidth}px` });
      top.style.top = `${y}px`;
      bottom.style.top = `${y + el.clientHeight - EDGE}px`;
      show();
    };
    const stop = () => {
      dir = 0;
      cancelAnimationFrame(raf);
    };
    const step = (t: number) => {
      const was = el.scrollTop;
      // At least a pixel, which every browser moves by: a step that doesn't move means the end, and stops.
      el.scrollTop += dir * Math.max(1, SPEED * (last ? Math.min(t - last, 50) : 16));
      last = t;
      const [u, d] = room();
      if ((dir < 0 ? u : d) && el.scrollTop !== was) raf = requestAnimationFrame(step);
      else stop();
    };
    const move = (e: PointerEvent) => {
      // Touch scrolls by dragging, and a pressed button is a drag (the scrollbar's, a selection's): neither is hovering.
      if (e.pointerType === "touch" || e.buttons || claimed.has(e)) return stop();
      const r = el.getBoundingClientRect();
      const x = e.clientX - r.left - el.clientLeft, y = e.clientY - r.top - el.clientTop;
      const [u, d] = room();
      const next = x < 0 || x > el.clientWidth ? 0 : y < EDGE && u ? -1 : y > el.clientHeight - EDGE && d ? 1 : 0;
      if (next) claimed.add(e);
      if (next === dir) return;
      stop();
      dir = next;
      last = 0;
      if (dir) raf = requestAnimationFrame(step);
    };
    const later = () => {
      if (pending) return;
      pending = requestAnimationFrame(() => {
        pending = 0;
        show();
      });
    };
    place();
    const resized = new ResizeObserver(place);
    resized.observe(el);
    // Items filtered, loaded or expanded change what there is to scroll without changing the list's own size.
    const changed = new MutationObserver(later);
    changed.observe(el, { childList: true, subtree: true, characterData: true });
    el.addEventListener("scroll", show, { passive: true });
    el.addEventListener("pointerenter", show);
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerleave", stop);
    el.addEventListener("pointerdown", stop);
    // The wheel takes over from the arrow until the pointer moves again.
    el.addEventListener("wheel", stop, { passive: true });
    return () => {
      stop();
      cancelAnimationFrame(pending);
      resized.disconnect();
      changed.disconnect();
      el.removeEventListener("scroll", show);
      el.removeEventListener("pointerenter", show);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerleave", stop);
      el.removeEventListener("pointerdown", stop);
      el.removeEventListener("wheel", stop);
    };
  }, []);
  const setView = (node: HTMLDivElement | null) => {
    view.current = node;
    if (typeof ref === "function") ref(node);
    else if (ref) ref.current = node;
  };
  return (
    <div className="hover-scroll">
      <div ref={setView} {...props}>{children}</div>
      <span ref={up} className="hover-scroll-arrow" aria-hidden hidden><ChevronUpIcon /></span>
      <span ref={down} className="hover-scroll-arrow" aria-hidden hidden><ChevronDownIcon /></span>
    </div>
  );
}

/** A popover's box, no taller than the window leaves room for: past that its body (`className`, `style`) scrolls, with
 *  arrows. The other props are Radix's Content's. */
export function PopoverBox({ className, style, children, ...props }: ComponentProps<typeof Popover.Content>) {
  return (
    <Popover.Content {...props} className="pop-frame">
      <HoverScroll className={className} style={style}>{children}</HoverScroll>
    </Popover.Content>
  );
}
