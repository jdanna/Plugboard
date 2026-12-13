import { ArrowRightIcon, MagnifyingGlassIcon } from "@radix-ui/react-icons";
import { useQuery } from "@tanstack/react-query";
import { Dialog } from "radix-ui";
import { useEffect, useId, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { useRowParam } from "../board/context";
import { HoverScroll } from "../components/ui/HoverScroll";
import { api, errorMessage } from "../lib/api";
import { isEnter } from "../lib/util";
import { useMe } from "../lib/hooks";
import { groupLabel, visibleSections } from "../settings/sections";
import { pageHref, pageType, usePages } from "./pageTypes";
import { useWorkspace } from "./workspace";

interface Hit { id: string; title: string; board_id: string; board_name: string; parent_row_id: string | null }
interface Choice { key: string; label: string; hint: string; go: () => void; open?: () => void }

/** The line under an empty list: "Searching…" while the text waits for its search (the debounce, then the request), the
 *  error of a failed search, and "No matches" only for a search that answered. */
export function paletteStatus(q: string, debounced: string, hits: { isFetching: boolean; error: unknown }): string {
  if (q !== debounced || hits.isFetching) return "Searching…";
  if (hits.error) return `The search failed: ${errorMessage(hits.error)}`;
  return "No matches";
}

/** Pages that show the item panel over themselves (`?row=`): an item chosen there opens on top; elsewhere search goes to it. */
const PANEL_PAGES = /^\/(?:(?:boards|notebooks|panes)\/[^/]+)?$/;

export function SearchPalette({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const ws = useWorkspace();
  const pages = usePages(ws?.id);
  const me = useMe();
  const navigate = useNavigate();
  const location = useLocation();
  const { openRow } = useRowParam();
  // Only a page that loaded shows the panel: "not found" for a stale link doesn't, so items there are gone to.
  const overPage = PANEL_PAGES.test(location.pathname) && (location.pathname === "/" || pages.pages.some((p) => pageHref(p) === location.pathname));
  const [q, setQ] = useState("");
  const [debounced, setDebounced] = useState("");
  const [active, setActive] = useState(0);
  const listId = useId();
  useEffect(() => {
    const t = setTimeout(() => setDebounced(q), 150);
    return () => clearTimeout(t);
  }, [q]);
  useEffect(() => { if (!open) setQ(""); }, [open]);
  const hits = useQuery({
    queryKey: ["search", ws?.id, debounced],
    queryFn: () => api.get<Hit[]>(`/workspaces/${ws!.id}/search?q=${encodeURIComponent(debounced)}`),
    enabled: !!ws && debounced.trim().length > 0,
  });
  const pageHits = pages.pages.filter((p) => q && p.item.name.toLowerCase().includes(q.toLowerCase())).slice(0, 8);
  const needle = q.trim().toLowerCase();
  const sectionHits = needle ? visibleSections(me.data, ws).filter((s) => `settings ${s.label} ${groupLabel(s.group, ws)}`.toLowerCase().includes(needle)).slice(0, 4) : [];
  const items: Choice[] = [
    ...sectionHits.map((s) => ({ key: `s:${s.path}`, label: s.label, hint: `Settings · ${groupLabel(s.group, ws)}`, go: () => navigate(`/settings/${s.path}`) })),
    ...pageHits.map((p) => ({ key: `${p.kind}:${p.item.id}`, label: p.item.name, hint: pageType(p.kind).label, go: () => navigate(pageHref(p)) })),
    ...(hits.data ?? []).map((h) => ({ key: h.id, label: h.title || "Untitled", hint: h.board_name + (h.parent_row_id ? " · subitem" : ""), go: () => navigate(`/rows/${h.id}`),
      open: overPage ? () => openRow(h.id) : undefined })),
  ];
  useEffect(() => setActive(0), [q, debounced, pages.pages.length]);
  const list = useRef<HTMLDivElement>(null);
  // Arrow keys move the highlight; keep it in view (clear of the list's arrows, its scroll-padding). Not when the pointer moved
  // it: that item is in view already, and scrolling to it would run on as the list scrolls under a resting pointer.
  const byKey = useRef(false);
  useEffect(() => {
    if (!byKey.current) return;
    byKey.current = false;
    list.current?.querySelector(".palette-item[data-active=true]")?.scrollIntoView({ block: "nearest" });
  }, [active]);
  /** An item opens over the page where it can (`go`: to its board instead); pages and settings are gone to. */
  const choose = (i: number, go = false) => {
    const it = items[i];
    if (!it) return;
    if (it.open && !go) it.open(); else it.go();
    onOpenChange(false);
  };
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="overlay" />
        <Dialog.Content className="dialog palette" aria-describedby={undefined}>
          <Dialog.Title className="sr-only">Search</Dialog.Title>
          <div className="row" style={{ padding: "4px 8px" }}>
            <MagnifyingGlassIcon width={18} height={18} />
            {/* A combobox, as Members' PersonInput: a screen reader names the highlighted choice as ↑ and ↓ move it. */}
            <input className="input bare" style={{ fontSize: 17 }} autoFocus placeholder="Search pages, items and settings…" value={q} onChange={(e) => setQ(e.target.value)}
              aria-label="Search pages, items and settings" role="combobox" aria-expanded={items.length > 0} aria-controls={listId}
              aria-autocomplete="list" aria-activedescendant={items[active] ? `${listId}-${active}` : undefined}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") { e.preventDefault(); byKey.current = true; setActive((a) => Math.min(a + 1, items.length - 1)); }
                if (e.key === "ArrowUp") { e.preventDefault(); byKey.current = true; setActive((a) => Math.max(a - 1, 0)); }
                if (isEnter(e)) choose(active, e.metaKey || e.ctrlKey);
              }} />
          </div>
          {items.length > 0 && (
            <HoverScroll ref={list} id={listId} role="listbox" aria-label="Results" className="option-list" style={{ maxHeight: 360 }}>
              {items.map((it, i) => (
                <div key={it.key} className="palette-item" role="presentation" data-active={i === active} onMouseEnter={() => setActive(i)}>
                  <button id={`${listId}-${i}`} role="option" aria-selected={i === active} className="option-btn" data-active={i === active}
                    onClick={() => choose(i)} tabIndex={-1}>
                    <span className="truncate" style={{ fontWeight: 550 }}>{it.label}</span>
                    <span className="hint" style={{ marginLeft: "auto" }}>{it.hint}</span>
                  </button>
                  {it.open && (
                    <button className="btn ghost icon sm palette-go" onClick={() => choose(i, true)} tabIndex={-1} aria-hidden
                      aria-label={`Go to ${it.label} on its board`} title="Go to it on its board (⌘/Ctrl+Enter)"><ArrowRightIcon /></button>
                  )}
                </div>
              ))}
            </HoverScroll>
          )}
          {items.some((it) => it.open) && <p className="hint palette-keys">Enter opens an item here · ⌘/Ctrl+Enter or its arrow button goes to its board</p>}
          {q && !items.length && <p className="hint" style={{ padding: 10 }} role="status">{paletteStatus(q, debounced, hits)}</p>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
