import { ChevronDownIcon, ColumnSpacingIcon, CopyIcon, DotsHorizontalIcon, GlobeIcon, LightningBoltIcon, LockClosedIcon, Pencil1Icon, PlusIcon, Share2Icon, StarIcon, TrashIcon, WidthIcon } from "@radix-ui/react-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Tabs } from "radix-ui";
import { useBoardActions } from "../board/actions";
import { ActionMenu, WithContextMenu, type MenuEntry } from "../components/ui/menu";
import { usePrompt } from "../components/ui/prompt";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useParams, useSearchParams } from "react-router";
import { BOARD_FULL_HINT, BoardContext, findField, useBoardCtxValue, type RowTab } from "../board/context";
import { primaryChrome } from "../board/gridShared";
import { AutomationsPanel, FieldDialog, IntegrationsPanel, RowPanel } from "../board/lazy";
import { activeFilters, onlyTyped, Toolbar } from "../board/Toolbar";
import { useConfirm } from "../components/ui/confirm";
import { holdsDates } from "../fields/dates";
import { fitWidth } from "../fields/measure";
import { PageTitle } from "../components/ui/PageTitle";
import { TabStrip } from "../components/ui/TabStrip";
import { Skeleton, TitleSkeleton } from "../components/ui/primitives";
import { useToast } from "../components/ui/toast";
import { openPublicLinks } from "../layout/publicLinks";
import { useFollowWorkspace, useWorkspace } from "../layout/workspace";
import { api } from "../lib/api";
import { useOpenedOnce } from "../lib/lazy";
import { headPage, headQuery, setOwnWidths, useApiAction, useBoard, useBoardRows, useDebouncedSave, useMembers, useMeta, useSettled } from "../lib/hooks";
import { PHONE, useMediaQuery } from "../lib/media";
import { canEditRole, type Field, type View, type ViewConfig } from "../lib/types";
import { colorStyle, cx } from "../lib/util";
import { resolveView, VIEW_TYPES, viewColumns, viewType } from "../views/registry";
import { NewItemDialog } from "../widgets/draft";
import { useHiddenItemNotice } from "../board/HiddenItemNotice";
import { LoadError } from "../components/LoadError";
import { takeServerView } from "../board/viewConfig";

export function BoardPage() {
  const { boardId } = useParams();
  const [params, setParams] = useSearchParams();
  const board = useBoard(boardId);
  const ws = useWorkspace();
  const switching = useFollowWorkspace(board.data?.workspace_id);
  const members = useMembers(ws?.id);
  const qc = useQueryClient();
  const toast = useToast();
  const run = useApiAction();
  const confirm = useConfirm();
  const prompt = usePrompt();
  const boardActions = useBoardActions(ws?.id);
  // What the toolbar's search box reports once typing pauses (its own text stays there, so keystrokes don't re-render the page).
  const [search, setSearch] = useState("");
  // The open view is in the address too (`?view=`), so a reload (or a copied link) opens it again.
  const [viewId, setViewId] = useState<string | null>(() => params.get("view"));
  const [addColumn, setAddColumn] = useState(false);
  // New items are filled in first and created on confirm, in the first group.
  const [creating, setCreating] = useState(false);
  const [localConfig, setLocalConfig] = useState<ViewConfig | null>(null);
  // An open file's address names its view (views/FilesView.tsx).
  const fileView = params.get("fileview");
  const tab = params.get("tab") ?? "table";
  const phone = useMediaQuery(PHONE);
  const openRowId = params.get("row");
  const fieldDialogUsed = useOpenedOnce(addColumn);
  const rowPanelUsed = useOpenedOnce(!!openRowId);

  useEffect(() => {
    setViewId(params.get("view"));
    setLocalConfig(null);
    setSearch("");
    setCreating(false);
  }, [boardId]); // eslint-disable-line react-hooks/exhaustive-deps

  const view = resolveView(board.data, viewId);
  // The address follows the open view (replacing the entry: switching views isn't a step Back undoes); none for the board's
  // default, or a view that's gone.
  useEffect(() => {
    if (!board.data || board.data.id !== boardId) return;
    const named = viewId && board.data.views.some((v) => v.id === viewId) ? viewId : null;
    if ((params.get("view") ?? null) === named) return;
    setParams((p) => { if (named) p.set("view", named); else p.delete("view"); return p; }, { replace: true });
  }, [viewId, board.data, boardId, params, setParams]);
  useEffect(() => {
    if (!fileView || !view || fileView === view.id || !board.data?.views.some((v) => v.id === fileView)) return;
    setViewId(fileView);
    setLocalConfig(null);
  }, [fileView, board.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const config: ViewConfig = localConfig ?? view?.config ?? {};
  // Within one view, a value being typed into a filter asks for rows once typing pauses; another view or board, at once.
  const scope = `${boardId}:${view?.id ?? ""}`;
  const typed = activeFilters(config.filters);
  const { filters } = useSettled({ scope, filters: typed }, JSON.stringify([scope, typed]),
    (a, b) => a.scope === b.scope && onlyTyped(board.data, a.filters, b.filters));
  const rows = useBoardRows(boardId, { q: search || undefined, filters, sort: config.sort });
  // A table in board order shows the board's first items while the whole board loads (the groups they hold whole).
  const headable = viewType(view?.type).key === "table" && !search && !filters.length && !config.sort?.length && !config.table?.group_by
    && !config.table?.flat;
  const head = useQuery(headQuery(boardId, headable && !rows.data));
  const partial = headable && !rows.data && head.data && board.data ? headPage(head.data, board.data.groups) : null;
  // A new item this view's filters or search leave out: a notice says why (OK closes it, the view stays).
  const hiddenNotice = useHiddenItemNotice(board.data, filters, search);
  // Unfiltered, `total` is the board's item count; searched or filtered it's a lower bound, still enough to tell it's full.
  const limit = useMeta().data?.limits.rows_per_board;
  const total = rows.data?.total ?? 0;
  const full = !!limit && total >= limit;
  const nearlyFull = !!limit && !search && !filters.length && total >= limit * 0.9;

  // Saves of the view on their way: until they end, the server's copy is older than this tab's.
  const sendingView = useRef(0);
  const saveView = useDebouncedSave(async (viewId: string, c: ViewConfig) => {
    sendingView.current++;
    try {
      await run(() => api.patch(`/views/${viewId}`, { config: c }), { failed: "Couldn't save view", invalidate: [["board", boardId]] });
    } finally {
      sendingView.current--;
    }
  }, 400);
  // Leaving a board saves its pending change (to that board's view) right away.
  useEffect(() => saveView.flush, [boardId]); // eslint-disable-line react-hooks/exhaustive-deps
  // The view whose save waits. The debounce keeps one call, so a change to another view first sends the waiting one.
  const savingView = useRef<string | null>(null);
  // Read-only roles, and members granted only some views, tweak the view locally without saving it.
  const savesView = !!view && canEditRole(ws?.role) && !board.data?.views_locked;
  // The server's copy of the view changed (another person's save, or this tab's own): show it (viewConfig.ts).
  const serverConfig = JSON.stringify(view?.config ?? {});
  useEffect(() => {
    if (takeServerView({ local: !!localConfig, saves: savesView, waiting: saveView.waiting(), sending: sendingView.current > 0 })) setLocalConfig(null);
  }, [serverConfig]); // eslint-disable-line react-hooks/exhaustive-deps
  const setConfig = (c: ViewConfig) => {
    setLocalConfig(c);
    if (view && savesView) {
      if (savingView.current !== view.id) saveView.flush();
      savingView.current = view.id;
      saveView(view.id, c);
    }
  };

  const patchBoard = useMutation({
    mutationFn: (body: Record<string, unknown>) => api.patch(`/boards/${boardId}`, body),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["board", boardId] });
      qc.invalidateQueries({ queryKey: ["boards"] });
    },
    onError: (e) => toast.error("Couldn't update board", e),
  });

  const openRow = useCallback((id: string, tab?: RowTab) => setParams((p) => {
    p.set("row", id);
    if (tab && tab !== "details") p.set("rowtab", tab); else p.delete("rowtab");
    return p;
  }), [setParams]);
  const ctx = useBoardCtxValue(board.data, ws, members.data, openRow, full);

  // "?new=1" (links to a new item): opens the New item dialog, once.
  useEffect(() => {
    if (params.get("new") !== "1" || !board.data || !ws) return;
    setParams((p) => { p.delete("new"); return p; }, { replace: true });
    if (canEditRole(ws.role) && !full) setCreating(true);
  }, [params, board.data, ws, setParams, full]);

  // The loaded page's frame (title row, toolbar, body), so neither the title nor the toolbar moves when the board arrives,
  // and the rows' placeholder sits where the rows will.
  if (board.isLoading || switching) return (
    <div className="page board-page" aria-busy="true">
      <div className="board-head"><div className="board-title-row"><TitleSkeleton /><span className="spacer" /><span className="sk-bar sk-icon" /></div></div>
      <div className="toolbar"><span className="sk-bar sk-tools" /></div>
      <div className="board-body"><Skeleton rows={10} /></div>
    </div>
  );
  if (board.error || !board.data || !ctx) return <LoadError page what="board" error={board.error} retry={() => void board.refetch()} />;
  const b = board.data;
  const setTab = (t: string) => setParams((p) => { p.set("tab", t); return p; });

  const canManageViews = ctx.canEdit && !b.views_locked;
  const type = viewType(view?.type);
  const groupsHidden = type.groupsHidden?.(b, config) ?? null;
  // Send the open view's waiting change before the switch, so a quick edit of the next view does not replace it.
  const openView = (id: string | null) => { saveView.flush(); setViewId(id); setLocalConfig(null); };
  const addView = (key: string) => {
    const t = viewType(key);
    return run(async () => {
      const v = await api.post<{ id: string }>(`/boards/${b.id}/views`, {
        name: b.views.some((x) => x.name === t.label) ? `${t.label} ${b.views.length + 1}` : t.label, type: t.key, config: t.initialConfig?.(b) ?? {},
      });
      await qc.invalidateQueries({ queryKey: ["board", b.id] });
      openView(v.id);
    }, { failed: "Couldn't add view" });
  };

  // The first view (the main table) stays first (TabStrip `fixed`).
  const reorderViews = (ids: string[]) => {
    const views = ids.flatMap((id) => b.views.filter((v) => v.id === id));
    qc.setQueryData<typeof b>(["board", b.id], (old) => old && { ...old, views });
    run(() => api.post(`/boards/${b.id}/views/reorder`, { ids }), { failed: "Couldn't reorder views", invalidate: [["board", b.id]] });
  };
  /** A view's menu (its tab's right-click, and the phone's views menu). */
  const renameView = async (v: View) => {
    const name = await prompt({ title: "Rename view", value: v.name });
    if (name?.trim()) run(() => api.patch(`/views/${v.id}`, { name: name.trim() }), { failed: "Couldn't rename view", invalidate: [["board", b.id]] });
  };
  /** Copies a view (type and config, as shown if it's open) to just after it, and opens the copy. */
  const duplicateView = (v: View) => run(async () => {
    const copy = await api.post<{ id: string }>(`/boards/${b.id}/views`, { name: `${v.name} (copy)`.slice(0, 200), type: v.type, config: v.id === view?.id ? config : v.config });
    const ids = b.views.map((x) => x.id);
    if (ids[ids.length - 1] !== v.id) {
      ids.splice(ids.indexOf(v.id) + 1, 0, copy.id);
      await api.post(`/boards/${b.id}/views/reorder`, { ids });
    }
    await qc.invalidateQueries({ queryKey: ["board", b.id] });
    openView(copy.id);
  }, { failed: "Couldn't duplicate view" });
  const viewItems = (v: View): MenuEntry[] => {
    const rename = () => renameView(v);
    return [
      { label: "Open", icon: viewType(v.type).icon, onSelect: () => openView(v.id) },
      canManageViews && { label: "Rename", icon: <Pencil1Icon />, onSelect: rename },
      canManageViews && { label: "Duplicate", icon: <CopyIcon />, onSelect: () => duplicateView(v) },
      canManageViews && { label: "Public links…", icon: <GlobeIcon />, onSelect: () => openPublicLinks({ view_id: v.id }, `${b.name} · ${v.name}`, viewColumns(b, v).some(holdsDates)) },
      canManageViews && v.id !== b.default_view_id && { label: "Set as default view", icon: <StarIcon />, onSelect: () => patchBoard.mutate({ default_view_id: v.id }) },
      canManageViews && { kind: "separator" },
      canManageViews && { label: "Delete view", icon: <TrashIcon />, danger: true, disabled: b.views.length <= 1, onSelect: async () => {
        if (!(await confirm({ title: `Delete view “${v.name}”?`, confirm: "Delete", danger: true }))) return;
        run(async () => { await api.del(`/views/${v.id}`); openView(null); }, { failed: "Couldn't delete view", invalidate: [["board", b.id]] });
      } },
    ];
  };

  /** The open table's columns as it shows them: all set to fit their content, or the ones that aren't fitted to it once
   *  (the items shown now, as Fit width now does). Phones show no columns. */
  const patchFields = (body: (f: Field) => { width?: number; fit_width?: boolean } | null) => {
    const changes = type.columns(b, config).flatMap((f) => { const p = body(f); return p ? [[f.id, p] as const] : []; });
    if (changes.length) setOwnWidths(run, changes);
  };
  const shown = rows.data?.rows ?? [];
  // Widths are each person's own, so viewers size their columns too.
  const columnItems: MenuEntry[] = !phone && type.key === "table" ? [
    { kind: "separator" },
    { label: "Set visible columns to auto-fit", icon: <ColumnSpacingIcon />, onSelect: () => patchFields((f) => (f.fit_width ? null : { fit_width: true })) },
    { label: "Fit visible column widths", icon: <WidthIcon />, onSelect: () => patchFields((f) => {
      if (f.fit_width) return null;
      const w = fitWidth(f, shown, ctx.members, (id) => findField(ctx, id), f.is_primary ? (r) => primaryChrome(r, b.kind === "board") : 0);
      return w === f.width ? null : { width: w };
    }) },
  ] : [];

  return (
    <BoardContext.Provider value={ctx}>
      {/* The page itself doesn't scroll: the header stays put and each tab scrolls inside its own area. */}
      <div className="page board-page" style={colorStyle(b.color, "--tile")}>
        {/* Phones show the items only: no Automations or API & webhooks sections. */}
        <Tabs.Root value={phone ? "table" : tab} onValueChange={setTab} className="board-tabs-root">
        <div className="board-head">
          <WithContextMenu items={() => boardActions.menu(b, ctx.canEdit, { viewId: view?.id, config, search }, columnItems)}>
          <div className="board-title-row">
            <PageTitle value={b.name} canEdit={ctx.canEdit} onSave={(name) => patchBoard.mutate({ name })} />
            {b.visibility === "private" && <span className="private-badge" title="Only you can see this board"><LockClosedIcon /> Private</span>}
            {/* The views sit beside the name, as a pane's tabs do, so they take no line of their own. */}
            {!phone && tab === "table" && (b.views.length > 1 || canManageViews) && (
              <TabStrip label="Views" active={view?.id} onOpen={openView} onRename={canManageViews ? (id) => renameView(b.views.find((v) => v.id === id)!) : undefined}
                onReorder={canManageViews ? reorderViews : undefined}
                tabs={b.views.map((v, i) => ({
                  id: v.id, menu: viewItems(v), fixed: i === 0, title: v.id === b.default_view_id ? "Default view" : undefined,
                  label: <>{viewType(v.type).icon} {v.name}{v.id === b.default_view_id && b.views.length > 1 && <span className="default-dot" aria-label="default" />}</>,
                }))}
                add={canManageViews && (
                  <ActionMenu items={VIEW_TYPES.map((t) => ({ label: `${t.label} view`, icon: t.icon, onSelect: () => addView(t.key) }))}>
                    <button className="btn ghost icon sm" aria-label="Add view" title="Add view"><PlusIcon /></button>
                  </ActionMenu>
                )} />
            )}
            <span className="spacer" />
            {!phone && <Tabs.List className="board-tabs" aria-label="Board sections">
              <Tabs.Trigger value="table" className="board-tab">{type.icon} Board</Tabs.Trigger>
              <Tabs.Trigger value="automations" className="board-tab"><LightningBoltIcon /> Automations {b.automation_count > 0 && <span className="count-badge">{b.automation_count}</span>}</Tabs.Trigger>
              <Tabs.Trigger value="integrations" className="board-tab"><Share2Icon /> API &amp; webhooks</Tabs.Trigger>
            </Tabs.List>}
            <ActionMenu items={boardActions.menu(b, ctx.canEdit, { viewId: view?.id, config, search }, columnItems)} align="end">
              <button className="btn ghost icon" aria-label="Board options"><DotsHorizontalIcon /></button>
            </ActionMenu>
          </div>
          </WithContextMenu>
          {b.description && <p className="board-desc">{b.description}</p>}
        </div>
          <Tabs.Content value="table" className="board-tab-content">
            {phone && view ? (
              // Phones: one menu holds the views, the open view's actions and Add view.
              <div className="row view-menu-row">
                <ActionMenu items={[
                  { kind: "label", label: "Views" },
                  ...b.views.map((v): MenuEntry => ({ kind: "check", label: v.name, checked: v.id === view.id, onChange: () => openView(v.id) })),
                  { kind: "separator" },
                  { kind: "sub", label: `This view (${view.name})`, icon: type.icon, items: viewItems(view).slice(1) },
                  canManageViews && { kind: "sub", label: "Add view", icon: <PlusIcon />, items: VIEW_TYPES.map((t) => ({ label: `${t.label} view`, icon: t.icon, onSelect: () => addView(t.key) })) },
                ]}>
                  <button className="btn ghost sm view-menu-btn">{type.icon} <span className="truncate">{view.name}</span> <ChevronDownIcon /></button>
                </ActionMenu>
              </div>
            ) : null}
            <Toolbar board={b} config={config} setConfig={setConfig} search={search} setSearch={setSearch} canEdit={ctx.canEdit} full={full}
              hideColumns={!!type.hidesColumns} compact={phone} extra={type.toolbar?.({ board: b, rows: rows.data?.rows ?? [], config, setConfig })}
              onAdd={() => setCreating(true)} />
            {(full || nearlyFull) && limit && (
              <div className={cx("board-limit", full && "full")} role="status">
                {full && <><strong>Board is full</strong> · </>}
                {total.toLocaleString()} of {limit.toLocaleString()} items{full && ". Delete items or split the board to add more."}
              </div>
            )}
            <WithContextMenu disabled={!ctx.canEdit} items={() => [
              { label: "New item", icon: <PlusIcon />, disabled: full, title: full ? BOARD_FULL_HINT : undefined, onSelect: () => setCreating(true) },
              { label: "New group", icon: <PlusIcon />, disabled: !!groupsHidden, title: groupsHidden ?? undefined, onSelect: () => run(() => api.post(`/boards/${b.id}/groups`, { name: "New group" }),
                { failed: "Couldn't add group", invalidate: [["board", b.id]] }) },
              { label: "Add column", icon: <PlusIcon />, onSelect: () => setAddColumn(true) },
            ]}>
            <div className={cx("board-body", `view-${type.key}`)}>
              {partial ? type.render({ board: { ...b, groups: partial.groups }, rows: partial.rows, config, setConfig, viewId: view?.id })
                : rows.isLoading ? <Skeleton rows={10} />
                : rows.error && !rows.data ? <LoadError what="items" error={rows.error} retry={rows.refetch} />
                : type.render({ board: b, rows: rows.data?.rows ?? [], config, setConfig, viewId: view?.id, search })}
            </div>
            </WithContextMenu>
            {creating && (
              <NewItemDialog ctx={ctx} groupId={b.groups[0]?.id ?? null} onClose={() => setCreating(false)}
                first={type.columns(b, config)} />
            )}
            {hiddenNotice}
            {fieldDialogUsed && (
              <Suspense fallback={null}>
                <FieldDialog board={b} open={addColumn} onOpenChange={setAddColumn} sampleRowId={rows.data?.rows[0]?.id} />
              </Suspense>
            )}
          </Tabs.Content>
          <Tabs.Content value="automations" className="board-tab-content scroll">
            <Suspense fallback={<Skeleton rows={6} />}><AutomationsPanel board={b} /></Suspense>
          </Tabs.Content>
          <Tabs.Content value="integrations" className="board-tab-content scroll">
            <Suspense fallback={<Skeleton rows={6} />}><IntegrationsPanel board={b} /></Suspense>
          </Tabs.Content>
        </Tabs.Root>
      </div>
      {rowPanelUsed && (
        <Suspense fallback={null}>
          <RowPanel rowId={openRowId} tab={params.get("rowtab") as RowTab | null}
            onClose={() => setParams((p) => { p.delete("row"); p.delete("rowtab"); return p; })} />
        </Suspense>
      )}
    </BoardContext.Provider>
  );
}
