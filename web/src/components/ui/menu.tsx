/** One menu definition, rendered as a dropdown (click) or a context menu (right-click). */
import { CheckIcon, ChevronLeftIcon, ChevronRightIcon } from "@radix-ui/react-icons";
import { ContextMenu, DropdownMenu } from "radix-ui";
import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { PHONE, useMediaQuery } from "../../lib/media";
import { colorStyle, COLORS } from "../../lib/util";
import { HoverScroll } from "./HoverScroll";

/** A small icon button at the right of an item (rename, delete…), doing its own thing instead of the item's. */
export interface MenuItemAction { icon: ReactNode; label: string; onSelect: () => void }

export type MenuEntry =
  | { kind?: "item"; label: ReactNode; icon?: ReactNode; onSelect: () => void; danger?: boolean; disabled?: boolean; hint?: string; title?: string;
      /** Shown on hover and while the item is highlighted. In an `ActionMenu`, which closes before running one. */
      actions?: MenuItemAction[] }
  | { kind: "check"; label: ReactNode; checked: boolean; onChange: (v: boolean) => void }
  | { kind: "sub"; label: ReactNode; icon?: ReactNode; items: MenuEntry[]; disabled?: boolean }
  | { kind: "colors"; value?: string | null; onSelect: (c: string) => void; label?: string }
  | { kind: "label"; label: ReactNode }
  | { kind: "separator" }
  | false
  | null
  | undefined;

type NS = typeof DropdownMenu | typeof ContextMenu;

/** Closes the open menu (an item's `actions` run once it has). */
const CloseMenu = createContext<() => void>(() => {});

/** On phones, opens the `sub` entry at this index (of the shown entries) in place of the menu: beside it there's no room. */
const Drill = createContext<((i: number) => void) | null>(null);

/** Radix selects an item on a pointerup that didn't start on it, so the press stays here. */
const stop = (e: React.SyntheticEvent) => e.stopPropagation();

function ItemActions({ actions }: { actions: MenuItemAction[] }) {
  const close = useContext(CloseMenu);
  return (
    <span className="menu-item-actions">
      {actions.map((a) => (
        <button key={a.label} type="button" className="menu-item-action" aria-label={a.label} title={a.label} tabIndex={-1}
          onPointerDown={(e) => { stop(e); e.preventDefault(); }} onPointerUp={stop}
          onClick={(e) => { stop(e); close(); a.onSelect(); }}>
          {a.icon}
        </button>
      ))}
    </span>
  );
}

/** A function for `items` is called here, inside the open menu, so it sees state from the moment the menu opened
 *  (e.g. which cell was right-clicked), not from the trigger's last render. */
function Entries({ ns, items }: { ns: NS; items: MenuEntry[] | (() => MenuEntry[]) }) {
  const R = ns as any;
  const drill = useContext(Drill);
  const list = (typeof items === "function" ? items() : items).filter(Boolean) as Exclude<MenuEntry, false | null | undefined>[];
  return (
    <>
      {list.map((e, i) => {
        switch (e.kind) {
          case "separator":
            return i > 0 && i < list.length - 1 ? <R.Separator key={i} className="menu-sep" /> : null;
          case "label":
            return <R.Label key={i} className="menu-label tag">{e.label}</R.Label>;
          case "check":
            return (
              <R.CheckboxItem key={i} className="menu-item" checked={e.checked} onCheckedChange={(v: boolean) => e.onChange(v)} onSelect={(ev: Event) => ev.preventDefault()}>
                <span className="menu-check"><R.ItemIndicator><CheckIcon /></R.ItemIndicator></span>
                <span className="menu-text">{e.label}</span>
              </R.CheckboxItem>
            );
          case "colors":
            return (
              <div key={i}>
                {e.label && <R.Label className="menu-label tag">{e.label}</R.Label>}
                <div className="swatches" style={{ padding: "4px 8px 8px", gridTemplateColumns: "repeat(6, 1fr)" }}>
                  {COLORS.map((c) => (
                    <R.Item key={c} asChild onSelect={() => e.onSelect(c)}>
                      <button className="swatch" style={colorStyle(c)} data-active={e.value === c} aria-label={c} />
                    </R.Item>
                  ))}
                </div>
              </div>
            );
          case "sub":
            if (drill) return (
              <R.Item key={i} className="menu-item" disabled={e.disabled || !e.items.filter(Boolean).length}
                onSelect={(ev: Event) => { ev.preventDefault(); drill(i); }}>
                {e.icon}<span className="menu-text">{e.label}</span><span className="shortcut menu-chevron"><ChevronRightIcon /></span>
              </R.Item>
            );
            return (
              <R.Sub key={i}>
                <R.SubTrigger className="menu-item" disabled={e.disabled || !e.items.filter(Boolean).length}>
                  {e.icon}<span className="menu-text">{e.label}</span><span className="shortcut menu-chevron"><ChevronRightIcon /></span>
                </R.SubTrigger>
                <R.Portal>
                  <R.SubContent className="pop-frame" sideOffset={4} collisionPadding={8}>
                    <HoverScroll className="menu"><Entries ns={ns} items={e.items} /></HoverScroll>
                  </R.SubContent>
                </R.Portal>
              </R.Sub>
            );
          default:
            return (
              <R.Item key={i} className={`menu-item${e.danger ? " danger" : ""}`} disabled={e.disabled} title={e.title} onSelect={e.onSelect}>
                {e.icon}<span className="menu-text">{e.label}</span>{e.hint && <span className="shortcut">{e.hint}</span>}
                {!!e.actions?.length && <ItemActions actions={e.actions} />}
              </R.Item>
            );
        }
      })}
    </>
  );
}

const shown = (items: MenuEntry[]) => items.filter(Boolean) as Exclude<MenuEntry, false | null | undefined>[];

/** A menu's scrolling body. On desktop, submenus open beside it (Radix's Sub). On phones there's no room beside it, so a
 *  submenu opens in its place, under a Back item. What's open is a path of indexes into the entries as built now, so a
 *  submenu's checks stay current; `rebuild` (a context menu's next right-click) starts again from the top. */
function MenuBody({ ns, items, rebuild }: { ns: NS; items: MenuEntry[] | (() => MenuEntry[]); rebuild?: number }) {
  const R = ns as any;
  const phone = useMediaQuery(PHONE);
  const [open, setOpen] = useState<{ path: number[]; rebuild?: number }>({ path: [] });
  const view = useRef<HTMLDivElement>(null);
  const path = phone && open.rebuild === rebuild ? open.path : [];
  const depth = path.length;
  // Opening or leaving a submenu replaces the highlighted item: the menu takes the focus (arrow keys go on from there).
  const moved = useRef(false);
  useLayoutEffect(() => {
    if (!moved.current) return;
    moved.current = false;
    const el = view.current;
    if (!el) return;
    el.scrollTop = 0;
    el.closest<HTMLElement>("[role=menu]")?.focus({ preventScroll: true });
  }, [depth]);
  if (!phone) return <HoverScroll className="menu"><Entries key={rebuild} ns={ns} items={items} /></HoverScroll>;
  let list = typeof items === "function" ? items() : items;
  const at: number[] = [];
  let title: ReactNode = null;
  for (const i of path) {
    const e = shown(list)[i];
    if (!e || e.kind !== "sub") break;  // the entries changed under it: show as far as still holds
    at.push(i);
    title = e.label;
    list = e.items;
  }
  const go = (next: number[]) => { moved.current = true; setOpen({ path: next, rebuild }); };
  return (
    <HoverScroll ref={view} className="menu">
      {at.length > 0 && (
        <>
          <R.Item className="menu-item" onSelect={(ev: Event) => { ev.preventDefault(); go(at.slice(0, -1)); }}>
            <ChevronLeftIcon /><span className="menu-text">Back</span>
          </R.Item>
          <R.Label className="menu-label tag">{title}</R.Label>
        </>
      )}
      <Drill.Provider value={(i) => go([...at, i])}>
        <Entries key={`${rebuild}:${at.join(".")}`} ns={ns} items={list} />
      </Drill.Provider>
    </HoverScroll>
  );
}

export function ActionMenu({ items, children, align = "start", side }: { items: MenuEntry[]; children: ReactNode; align?: "start" | "end"; side?: "top" | "bottom" }) {
  const [open, setOpen] = useState(false);
  return (
    <DropdownMenu.Root open={open} onOpenChange={setOpen}>
      <DropdownMenu.Trigger asChild>{children}</DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        {/* The press that closes the menu only closes it: Firefox would otherwise start a text selection under it. */}
        <DropdownMenu.Content className="pop-frame" sideOffset={4} align={align} side={side} collisionPadding={8}
          onPointerDownOutside={(e) => e.detail.originalEvent.preventDefault()}>
          <CloseMenu.Provider value={() => setOpen(false)}>
            <MenuBody ns={DropdownMenu} items={items} />
          </CloseMenu.Provider>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/** Wrap any element to give it a right-click menu. Inputs keep the native menu. */
export function WithContextMenu({ items, children, disabled }: { items: MenuEntry[] | (() => MenuEntry[]); children: ReactNode; disabled?: boolean }) {
  // Each right-click rebuilds the items, also when the menu is already open from an earlier one.
  const [opened, setOpened] = useState(0);
  if (disabled) return <>{children}</>;
  return (
    <ContextMenu.Root modal={false}>
      <ContextMenu.Trigger asChild onContextMenu={() => setOpened((n) => n + 1)}>{children}</ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content className="pop-frame" collisionPadding={8}>
          <MenuBody ns={ContextMenu} items={items} rebuild={opened} />
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}

/** Stop the row/board context menu from replacing the browser's menu inside text inputs. */
export const nativeContextMenu = { onContextMenu: (e: React.MouseEvent) => e.stopPropagation() };
