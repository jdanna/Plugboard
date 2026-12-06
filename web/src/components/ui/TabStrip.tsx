import { useState, type ReactNode } from "react";
import { cx } from "../../lib/util";
import { WithContextMenu, type MenuEntry } from "./menu";

export interface StripTab {
  id: string; label: ReactNode; title?: string;
  /** Its right-click menu. */
  menu?: MenuEntry[];
  /** Stays where it is: it doesn't drag, and nothing drops before it (a board's first view). */
  fixed?: boolean;
}

/** A page's tabs beside its name (a board's views, a pane's tabs): click to open, double-click to rename, right-click for
 *  the tab's menu, drag to reorder (`onReorder`: the ids in their new order). `add` goes after the last. */
export function TabStrip({ tabs, active, onOpen, onRename, onReorder, add, label }: {
  tabs: StripTab[]; active: string | undefined; onOpen: (id: string) => void; onRename?: (id: string) => void;
  onReorder?: (ids: string[]) => void; add?: ReactNode; label: string;
}) {
  const [drag, setDrag] = useState<string | null>(null);
  const [over, setOver] = useState<{ id: string; after: boolean } | null>(null);
  const end = () => { setDrag(null); setOver(null); };
  const drop = (targetId: string, after: boolean) => {
    const dragged = tabs.find((t) => t.id === drag);
    if (!dragged || dragged.id === targetId) return;
    const next = tabs.filter((t) => t.id !== dragged.id);
    const lead = next.findIndex((t) => !t.fixed);
    next.splice(Math.max(lead < 0 ? next.length : lead, next.findIndex((t) => t.id === targetId) + (after ? 1 : 0)), 0, dragged);
    if (!next.every((t, i) => t.id === tabs[i].id)) onReorder?.(next.map((t) => t.id));
  };
  return (
    // Tabs have menus of their own: a right-click on one doesn't also open the page header's.
    <div className="row tab-strip" role="group" aria-label={label} onContextMenu={(e) => e.stopPropagation()}>
      {tabs.map((t) => (
        <WithContextMenu key={t.id} items={t.menu ?? []} disabled={!t.menu?.length}>
          <button className={cx("btn ghost sm view-tab", t.id === active && "active", drag === t.id && "dragging",
            over?.id === t.id && drag && drag !== t.id && (over.after ? "drop-after" : "drop-before"))}
            aria-current={t.id === active ? "page" : undefined} title={t.title}
            draggable={!!onReorder && !t.fixed}
            onDragStart={(e) => { setDrag(t.id); e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/x-tab", t.id); }}
            onDragOver={(e) => {
              if (!drag) return;
              e.preventDefault();
              const r = e.currentTarget.getBoundingClientRect();
              setOver({ id: t.id, after: !!t.fixed || e.clientX > r.left + r.width / 2 });
            }}
            onDragLeave={() => setOver((o) => (o?.id === t.id ? null : o))}
            onDrop={(e) => { e.preventDefault(); if (over) drop(t.id, over.after); end(); }}
            onDragEnd={end}
            onClick={() => onOpen(t.id)}
            onDoubleClick={() => onRename?.(t.id)}>
            {t.label}
          </button>
        </WithContextMenu>
      ))}
      {add}
    </div>
  );
}
