/** What every page made of widgets shares (home, panes): the layout as shown and its saving, its settings (tabs, lock,
 *  window height: `useLayoutPage`, the header's pieces and the ⋯ menu's entries), the grid or its empty state, the Add
 *  widget dialog and the item panel that rows opened from widgets show in. Each page brings its own header around those
 *  pieces and says where the layout is stored. */
import { Cross2Icon, DashboardIcon, LockClosedIcon, MagnifyingGlassIcon, Pencil1Icon, PlusIcon, RowSpacingIcon, TrashIcon } from "@radix-ui/react-icons";
import { useQueryClient, type QueryKey } from "@tanstack/react-query";
import { Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router";
import { useRowParam } from "../board/context";
import { RowPanel } from "../board/lazy";
import { useConfirm } from "../components/ui/confirm";
import { nativeContextMenu, type MenuEntry } from "../components/ui/menu";
import { usePrompt } from "../components/ui/prompt";
import { useSearchShortcut } from "../components/ui/SearchInput";
import { Skeleton } from "../components/ui/primitives";
import { TabStrip } from "../components/ui/TabStrip";
import { api } from "../lib/api";
import { useOpenedOnce } from "../lib/lazy";
import { useApiAction, useDebouncedSave } from "../lib/hooks";
import type { Layout, LayoutTab } from "../lib/types";
import { AddWidget } from "./AddWidget";
import { PageSearchContext, WidgetTabsContext } from "./frame";
import { prefetchSources } from "./sources";
import { newWidgetId, onTab, tabOf, type Widget } from "./types";
import { closeGaps, WidgetGrid } from "./WidgetGrid";
import { modShortcut } from "../lib/util";

/** The layout shown, following `stored` (the server's copy) and saved through `persist` half a second after the last
 *  change, or at once when `save(next, true)`. While changes are waiting or on their way, the server's copy (a save's
 *  answer, the refetch its live update brings) is older than what's shown and isn't taken up: typing into a widget's
 *  filter saves as it goes, and each answer put back the text as it was when that save left, dropping what came since. */
function useWidgetLayout(stored: Widget[] | undefined, persist: (next: Widget[]) => Promise<unknown>) {
  const run = useApiAction();
  const [widgets, setWidgets] = useState<Widget[] | null>(null);
  const edits = useRef({ made: 0, landed: 0 });
  // The layout whose save failed, while no later save worked: the page marks it "Not saved" and offers Retry. A reload
  // would else go back to the stored layout without a word.
  const [unsaved, setUnsaved] = useState<Widget[] | null>(null);
  useEffect(() => { if (stored && edits.current.made === edits.current.landed) setWidgets(stored); }, [stored]);
  const saveLayout = useDebouncedSave((next: Widget[], n: number) => run(async () => { await persist(next); return true; }, { failed: "Couldn't save layout" })
    .then((ok) => { if (n === edits.current.made) setUnsaved(ok ? null : next); })
    .finally(() => { edits.current.landed = Math.max(edits.current.landed, n); }), 500);
  const save = (next: Widget[], immediate = false) => {
    setWidgets(next);
    saveLayout(next, ++edits.current.made);
    if (immediate) saveLayout.flush();
  };
  const retry = () => { if (unsaved) save(unsaved, true); };
  return { widgets, save, unsaved: !!unsaved, retry };
}

const UNLOCK_FIRST = "Unlock the layout first";

/** A page's layout of widgets with its settings, a pane's or a home's alike: `layout` is stored under `queryKey`, its
 *  widgets saved with a PUT to `put` and its settings with a PATCH to `patch` (both answer the whole layout). Tabs are
 *  layouts of their own: the grid, Add widget and Close gaps get the open tab's widgets (`?tab=`), and saves put them back
 *  among the rest. `canEdit`: may arrange it (a locked layout stays as it is until it's unlocked). Returns the pieces a
 *  page puts in its header (`tabStrip` beside its name, `tools` on the right, `menu` in its ⋯ and right-click menus,
 *  `addWidget` in the latter) and `body`, the layout itself. */
export function useLayoutPage({ layout, queryKey, put, patch, canEdit, noun, empty }: {
  layout: Layout | undefined; queryKey: QueryKey; put: string; patch: string; canEdit: boolean; noun: string; empty: string;
}) {
  const qc = useQueryClient();
  const run = useApiAction();
  const prompt = usePrompt();
  const confirm = useConfirm();
  const [adding, setAdding] = useState(false);
  const [search, setSearch] = useState("");
  const stored = useWidgetLayout(layout?.widgets as Widget[] | undefined, async (widgets) => {
    const res = await api.put<Layout>(put, { widgets });
    qc.setQueryData<Layout>(queryKey, (old) => ({ ...old, ...res }));
  });
  const settings = (body: Partial<Layout>, failed: string) => run(
    () => api.patch<Layout>(patch, body).then((res) => qc.setQueryData<Layout>(queryKey, (old) => ({ ...old, ...res }))), { failed });

  const tabs = layout?.tabs ?? [];
  const [params, setParams] = useSearchParams();
  const tab = tabs.find((t) => t.id === params.get("tab"))?.id ?? tabs[0]?.id;
  const openTab = (id: string) => setParams((p) => { p.set("tab", id); return p; });
  const all = stored.widgets;
  const shown = all && onTab(all, tabs, tab);
  // The open tab's boards and rows start loading now, beside the widgets' code, instead of once each widget has rendered.
  useEffect(() => {
    if (all) prefetchSources(qc, onTab(all, layout?.tabs ?? [], tab));
  }, [all, layout?.tabs, tab]); // eslint-disable-line react-hooks/exhaustive-deps
  const change = (next: Widget[], immediate?: boolean) => stored.save(
    tabs.length ? [...(all ?? []).filter((w) => tabOf(w, tabs) !== tab), ...next.map((w) => ({ ...w, tab }))] : next, immediate);

  const locked = !!layout?.layout_locked;
  const editable = canEdit && !locked;
  const setLocked = (layout_locked: boolean) => settings({ layout_locked }, layout_locked ? "Couldn't lock the layout" : "Couldn't unlock the layout");
  const saveTabs = (next: LayoutTab[], failed: string) => settings({ tabs: next }, failed);
  const addTab = async () => {
    // The first tab made takes the widgets there are; the new one starts empty.
    const base = tabs.length ? tabs : [{ id: newWidgetId(), name: "Tab 1" }];
    const name = await prompt({ title: "New tab", value: `Tab ${base.length + 1}` });
    if (!name?.trim()) return;
    const added = { id: newWidgetId(), name: name.trim().slice(0, 100) };
    await saveTabs([...base, added], "Couldn't add tab");
    openTab(added.id);
  };
  const renameTab = async (t: LayoutTab) => {
    const name = await prompt({ title: "Rename tab", value: t.name });
    if (name?.trim()) saveTabs(tabs.map((x) => (x.id === t.id ? { ...x, name: name.trim().slice(0, 100) } : x)), "Couldn't rename tab");
  };
  const deleteTab = async (t: LayoutTab) => {
    const left = tabs.filter((x) => x.id !== t.id);
    const has = (all ?? []).some((w) => tabOf(w, tabs) === t.id);
    if (!(await confirm({ title: `Delete tab “${t.name}”?`, confirm: "Delete", danger: true,
      description: left.length ? (has ? `Its widgets move to “${left[0].name}”, below the ones there.` : undefined) : `Its widgets stay: the ${noun} goes back to one layout.` }))) return;
    saveTabs(left, "Couldn't delete tab");
  };
  const moveWidget = (id: string, to: string) => all && stored.save(all.map((w) => {
    if (w.id !== id) return w;
    const { x: _x, y: _y, ...rest } = w;  // placed below what's on that tab
    return { ...rest, tab: to } as Widget;
  }), true);

  const menu: MenuEntry[] = canEdit ? [
    { label: "Close gaps", icon: <RowSpacingIcon />, disabled: locked || !shown?.length, title: locked ? UNLOCK_FIRST : undefined,
      onSelect: () => shown && change(closeGaps(shown), true) },
    { label: "Add tab", icon: <PlusIcon />, disabled: locked, title: locked ? UNLOCK_FIRST : undefined, onSelect: addTab },
    { kind: "check", label: "Lock layout", checked: locked, onChange: setLocked },
    { kind: "check", label: "Window height", checked: !!layout?.fill_height, onChange: (fill_height) => settings({ fill_height }, "Couldn't change the layout") },
  ] : [];
  const tabStrip: ReactNode = tabs.length > 0 && (
    <TabStrip label="Tabs" active={tab} onOpen={openTab} onRename={editable ? (id) => renameTab(tabs.find((t) => t.id === id)!) : undefined}
      onReorder={editable ? (ids) => saveTabs(ids.flatMap((id) => tabs.filter((t) => t.id === id)), "Couldn't reorder tabs") : undefined}
      tabs={tabs.map((t) => ({ id: t.id, label: t.name, menu: editable ? [
        { label: "Rename", icon: <Pencil1Icon />, onSelect: () => renameTab(t) },
        { kind: "separator" },
        { label: "Delete tab", icon: <TrashIcon />, danger: true, onSelect: () => deleteTab(t) },
      ] : undefined }))}
      add={editable && <button className="btn ghost icon sm" aria-label="Add tab" title="Add tab" onClick={addTab}><PlusIcon /></button>} />
  );
  const tools = (
    <>
      <PageSearch value={search} onChange={setSearch} />
      {stored.unsaved && (
        <button className="btn danger" role="alert" title="The last change of the layout was not saved. A reload would lose it." onClick={stored.retry}>
          Not saved · Retry
        </button>
      )}
      {locked && canEdit && (
        <button className="btn ghost" title="The layout is locked: unlock it to move, resize, add or remove widgets" onClick={() => setLocked(false)}>
          <LockClosedIcon /> Locked
        </button>
      )}
      {editable && <button className="btn" onClick={() => setAdding(true)}><DashboardIcon /> Add widget</button>}
    </>
  );
  const addWidget: MenuEntry = editable && { label: "Add widget", icon: <DashboardIcon />, onSelect: () => setAdding(true) };
  const body = (
    <WidgetTabsContext.Provider value={tabs.length ? { tabs, move: moveWidget } : null}>
      <WidgetPage key={tab} widgets={shown} fill={!!layout?.fill_height} onChange={change} editable={editable} adding={adding} onAddingChange={setAdding}
        search={search} empty={canEdit && tabs.length ? "This tab is empty." : empty} />
    </WidgetTabsContext.Provider>
  );
  return { menu, tabStrip, tools, addWidget, body };
}

/** The page header's search across every widget: each widget's own search box takes this text (WidgetPage's `search`). */
export function PageSearch({ value, onChange }: { value: string; onChange: (text: string) => void }) {
  const ref = useSearchShortcut();
  return (
    <label className="page-search">
      <MagnifyingGlassIcon />
      <input ref={ref} value={value} placeholder="Search all widgets" title={`Search all widgets (${modShortcut("S")})`} aria-label="Search all widgets" {...nativeContextMenu}
        onChange={(e) => onChange(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") { onChange(""); e.currentTarget.blur(); } }} />
      {value && <button className="btn ghost icon sm" aria-label="Clear search" onClick={() => onChange("")}><Cross2Icon /></button>}
    </label>
  );
}

/** `search`: the page's search, filling every widget's own search box. `fill`: the layout is sized to the window (WidgetGrid). */
function WidgetPage({ widgets, onChange, editable = true, adding, onAddingChange, empty, search = "", fill }: {
  widgets: Widget[] | null; onChange: (next: Widget[], immediate?: boolean) => void; editable?: boolean;
  adding: boolean; onAddingChange: (open: boolean) => void; empty: string; search?: string; fill?: boolean;
}) {
  // Items opened from widgets show over the page.
  const rowParam = useRowParam();
  const rowPanelUsed = useOpenedOnce(!!rowParam.rowId);
  return (
    <>
      {!widgets ? <Skeleton rows={6} /> : widgets.length ? (
        <PageSearchContext.Provider value={search}><WidgetGrid widgets={widgets} onChange={onChange} editable={editable} fill={fill} lazy /></PageSearchContext.Provider>
      ) : (
        <div className="empty">
          <p>{empty}</p>
          {editable && <button className="btn" onClick={() => onAddingChange(true)}><DashboardIcon /> Add widget</button>}
        </div>
      )}
      {rowPanelUsed && (
        <Suspense fallback={null}>
          <RowPanel rowId={rowParam.rowId} tab={rowParam.tab} openRow={rowParam.openRow} onClose={rowParam.close} />
        </Suspense>
      )}
      {editable && <AddWidget open={adding} onOpenChange={onAddingChange} widgets={widgets ?? []} onAdd={(w) => onChange([...(widgets ?? []), w], true)} />}
    </>
  );
}
