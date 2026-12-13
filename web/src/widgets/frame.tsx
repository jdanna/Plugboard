/** The card every widget renders in: drag grip, title, the widget's own header buttons and menu, plus what all widgets
 *  share (rename, width, remove) and the resize corner. WidgetGrid provides the context; widget types render the frame. */
import { ArrowRightIcon, ChevronDownIcon, ChevronUpIcon, Cross2Icon, DragHandleDots2Icon, EnterFullScreenIcon, ExitFullScreenIcon, HeightIcon, MagnifyingGlassIcon, MoveIcon, Pencil1Icon, TrashIcon, WidthIcon } from "@radix-ui/react-icons";
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { ActionMenu, nativeContextMenu, WithContextMenu, type MenuEntry } from "../components/ui/menu";
import { usePrompt } from "../components/ui/prompt";
import { useDebounced } from "../lib/hooks";
import { colorStyle, cx } from "../lib/util";
import { tabOf, type Widget } from "./types";

export interface FrameCtx {
  widget: Widget;
  /** The layout can be changed here (false: a pane the reader can only view). Widgets hide their layout settings too. */
  editable: boolean;
  /** Being dragged or resized. */
  active: boolean;
  /** Showing only its title bar (the reader's own, for this visit); `onShade` toggles it. */
  shaded: boolean;
  onShade: () => void;
  /** Filling the grid's frame, the other widgets hidden (also the reader's own, for this visit); `onMaximize` toggles it. */
  maximized: boolean;
  onMaximize: () => void;
  /** The size it will take while its corner is being dragged. */
  resizing: { w: number; h: number } | null;
  /** Pressing the header (drag to move) and the corner (drag to resize); WidgetGrid runs both gestures. */
  onGrab: (e: React.PointerEvent) => void;
  onResizeStart: (e: React.PointerEvent) => void;
  onChange: (patch: Partial<Widget>, immediate?: boolean) => void;
  onRemove: () => void;
  /** Moves the card one step (the menu's Move entries; absent where the grid has no places, as in tests). */
  onStep?: (dir: "left" | "right" | "up" | "down") => void;
  /** The ways `onStep` offers now: up and down only in the one-column layout of a narrow window. */
  steps?: readonly ("left" | "right" | "up" | "down")[];
  /** The card can't be resized shorter than this many px. */
  setMinHeight: (px: number) => void;
}

/** A widget's fewest and most rows (WidgetGrid sizes widgets by them; the menu's Height entries keep to them). */
export const MIN = { h: 3 };
export const MAX_H = 40;

/** The menu's Move and Height entries: the keyboard's way to do what the drag of the header and of the corner do. Move
 *  offers only `steps` (no left or right in one column); Height steps two rows (the width has its own entry). */
export function layoutEntries({ widget, steps, onStep, onChange, maximized, shaded }: Pick<FrameCtx, "widget" | "onStep" | "onChange" | "maximized" | "shaded">
  & { steps: readonly ("left" | "right" | "up" | "down")[] }): MenuEntry[] {
  if (maximized) return [];
  return [
    !!onStep && { kind: "sub", label: "Move", icon: <MoveIcon />, items: steps.map((d) => ({ label: `Move ${d}`, onSelect: () => onStep(d) })) },
    !shaded && { kind: "sub", label: "Height", icon: <HeightIcon />, items: [
      { label: "Taller", disabled: widget.h >= MAX_H, onSelect: () => onChange({ h: Math.min(MAX_H, widget.h + 2) }, true) },
      { label: "Shorter", disabled: widget.h <= MIN.h, onSelect: () => onChange({ h: Math.max(MIN.h, widget.h - 2) }, true) },
    ] },
  ];
}

export const FrameContext = createContext<FrameCtx | null>(null);
/** A pane's tabs, for each widget's "Move to tab" (null: the page has none). */
export const WidgetTabsContext = createContext<{ tabs: { id: string; name: string }[]; move: (widgetId: string, tabId: string) => void } | null>(null);

/** The pane of a public page (null elsewhere): a widget that asks the link for more than rows names it. */
export const PublicPaneContext = createContext<string | null>(null);

export function useFrame(): FrameCtx {
  const ctx = useContext(FrameContext);
  if (!ctx) throw new Error("FrameContext missing");
  return ctx;
}

/** A widget's own search, for its title bar: what's typed, and `q`, the same a moment after typing stops (for queries).
 *  It's the reader's alone, never saved with the layout. */
export interface WidgetSearch { text: string; setText: (t: string) => void; q: string; placeholder: string }

/** A page's search across its widgets (a pane's header box): typing there fills every widget's own search with the same
 *  text; a widget's box can still be changed on its own afterwards. */
export const PageSearchContext = createContext("");

export function useWidgetSearch(placeholder = "Search"): WidgetSearch {
  const page = useContext(PageSearchContext);
  const [text, setText] = useState(page);
  useEffect(() => setText(page), [page]);
  return { text, setText, q: useDebounced(text.trim(), 250), placeholder };
}

/** The search toggle, opening into a box; Escape clears and closes it. */
function SearchBox({ search }: { search: WidgetSearch }) {
  const [open, setOpen] = useState(false);
  const shown = open || !!search.text;
  if (!shown) {
    return <button className="btn ghost icon sm widget-search-open" aria-label={search.placeholder} title={search.placeholder} onClick={() => setOpen(true)}><MagnifyingGlassIcon /></button>;
  }
  const close = () => { search.setText(""); setOpen(false); };
  return (
    <span className="widget-search">
      <MagnifyingGlassIcon />
      {/* Focus only when opened here: filled from the page's search, typing stays in that box. */}
      <input autoFocus={open} value={search.text} placeholder={search.placeholder} aria-label={search.placeholder} {...nativeContextMenu}
        onChange={(e) => search.setText(e.target.value)} onBlur={() => !search.text && setOpen(false)}
        onKeyDown={(e) => e.key === "Escape" && close()} />
      {search.text && <button className="btn ghost icon sm" aria-label="Clear search" onClick={close}><Cross2Icon /></button>}
    </span>
  );
}

/** `title` is the default name (the person can rename the widget); `href` makes it a link. `search` adds a search box. `minContent` measures how much
 *  of the body (px from its top edge, padding included) must stay visible; the card then can't be made shorter than that.
 *  `menu` may depend on what was right-clicked (the element; null for the ⋯ button), so an entry can act on the line under the pointer. */
export function WidgetFrame({ title, href, color, hint, actions, menu = [], className, minContent, search, children }: {
  title: string; href?: string; color?: string | null; hint?: ReactNode; actions?: ReactNode; menu?: MenuEntry[] | ((target: Element | null) => MenuEntry[]);
  className?: string; minContent?: (body: HTMLElement) => number; search?: WidgetSearch; children: ReactNode;
}) {
  const tabs = useContext(WidgetTabsContext);
  const { widget, editable, active, shaded, onShade, maximized, onMaximize, resizing, onGrab, onResizeStart, onChange, onRemove, onStep, steps = ["left", "right", "up", "down"], setMinHeight } = useFrame();
  const card = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  // Re-measured after every render (the content may have changed) and whenever the body or its content changes size.
  // Not while shaded: the body is hidden, and the widget keeps its height for when it opens again.
  useLayoutEffect(() => {
    const c = card.current, b = body.current;
    if (!minContent || !c || !b || shaded) return;
    const measure = () => {
      const content = minContent(b);
      if (!content) return setMinHeight(0);
      const cs = getComputedStyle(c);
      setMinHeight(b.getBoundingClientRect().top - c.getBoundingClientRect().top + content
        + parseFloat(getComputedStyle(b).paddingBottom) + parseFloat(cs.borderBottomWidth));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(b);
    if (b.firstElementChild) ro.observe(b.firstElementChild);
    return () => ro.disconnect();
  });
  const prompt = usePrompt();
  const name = widget.title || title;
  const targeted = typeof menu === "function";
  const [clicked, setClicked] = useState<Element | null>(null);

  const shadeItem: MenuEntry = shaded ? { label: "Expand", icon: <ChevronDownIcon />, onSelect: onShade }
    : { label: "Collapse", icon: <ChevronUpIcon />, onSelect: onShade };
  const maximizeItem: MenuEntry = maximized ? { label: "Restore", icon: <ExitFullScreenIcon />, onSelect: onMaximize }
    : { label: "Maximize", icon: <EnterFullScreenIcon />, onSelect: onMaximize };
  const itemsFor = (target: Element | null): MenuEntry[] => {
    const own = typeof menu === "function" ? menu(target) : menu;
    return !editable ? [...own, shadeItem, maximizeItem] : [
      ...own,
      shadeItem,
      maximizeItem,
      { label: "Rename", icon: <Pencil1Icon />, onSelect: async () => {
        const t = await prompt({ title: "Widget title", value: widget.title ?? "", placeholder: title });
        if (t !== null) onChange({ title: t.trim() || null }, true);
      } },
      ...layoutEntries({ widget, steps, onStep, onChange, maximized, shaded }),
      { kind: "sub", label: "Width", icon: <WidthIcon />, items: [3, 4, 6, 8, 12].map((n) => ({ label: n === 12 ? "Full" : `${n}/12`, onSelect: () => onChange({ w: n }, true) })) },
      !!tabs && tabs.tabs.length > 1 && { kind: "sub", label: "Move to tab", icon: <ArrowRightIcon />,
        items: tabs.tabs.filter((t) => t.id !== tabOf(widget, tabs.tabs)).map((t) => ({ label: t.name, onSelect: () => tabs.move(widget.id, t.id) })) },
      { kind: "separator" },
      { label: "Remove widget", icon: <TrashIcon />, danger: true, onSelect: onRemove },
    ];
  };
  const items = itemsFor(null);

  // The whole card has the widget's menu. Content with menus of its own (tiles, rows, columns) keeps them: the innermost
  // right-click menu wins.
  return (
    <WithContextMenu items={targeted ? itemsFor(clicked) : items}>
      <div ref={card} className={cx("widget card", className, active && "active", !editable && "fixed", shaded && "shaded", maximized && "maximized")} style={colorStyle(color, "--tile")}
        onContextMenu={targeted ? (e) => setClicked(e.target as Element) : undefined}>
        {/* Double-clicking the bar's empty space (or its plain title) shades the widget. */}
        <div className="widget-head" onPointerDown={editable && !maximized ? onGrab : undefined}
          onDoubleClick={(e) => !(e.target as Element).closest("a, button, input, select, textarea, .widget-search") && onShade()}>
          {editable && !maximized && <span className="widget-grip"><DragHandleDots2Icon /></span>}
          {href ? <Link to={href} className="widget-title truncate" draggable={false}>{name}</Link> : <span className="widget-title truncate">{name}</span>}
          {hint !== undefined && <span className="hint">{hint}</span>}
          {search && <SearchBox search={search} />}
          {actions}
          {items.some(Boolean) && (
            <ActionMenu items={items} align="end">
              <button className="btn ghost icon sm" aria-label="Widget options">⋯</button>
            </ActionMenu>
          )}
          <span className="widget-controls">
            <button className="btn ghost icon sm" aria-label={shaded ? "Expand" : "Collapse"} title={shaded ? "Expand" : "Collapse"} onClick={onShade}>
              {shaded ? <ChevronDownIcon /> : <ChevronUpIcon />}
            </button>
            <button className="btn ghost icon sm" aria-label={maximized ? "Restore" : "Maximize"} title={maximized ? "Restore" : "Maximize"} onClick={onMaximize}>
              {maximized ? <ExitFullScreenIcon /> : <EnterFullScreenIcon />}
            </button>
          </span>
        </div>
        <div ref={body} className="widget-body">{children}</div>
        {editable && !shaded && !maximized && <span className="widget-resize" onPointerDown={onResizeStart} title="Drag to resize" />}
        {resizing && <span className="widget-size">{resizing.w} × {resizing.h}</span>}
      </div>
    </WithContextMenu>
  );
}
