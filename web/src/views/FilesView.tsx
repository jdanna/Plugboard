/** A board's files: each item's on its card, or every file as a gallery or a list (fileItems.ts gathers and lays them out).
 *  Search, filters and sort come from the toolbar; hiding a column of files leaves them out. A file opens in the viewer
 *  (`?file=`, with `?fileview=` naming the view, so links and Back work), an item in its panel. Long text's files are named by
 *  the server (`/boards/{id}/text-files`); those and subitems' aren't on public links. */
import { ChevronDownIcon, ChevronRightIcon, DownloadIcon, ImageIcon, ListBulletIcon, MixerVerticalIcon, OpenInNewWindowIcon, PlayIcon, PlusIcon, UploadIcon, ViewGridIcon } from "@radix-ui/react-icons";
import { useQueries } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Popover } from "radix-ui";
import { memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import { CellEditProvider } from "../board/CellEditor";
import { useBoardCtx } from "../board/context";
import { useStableFn } from "../board/gridShared";
import { boardLookup, valueGroupFields, valueGrouping } from "../board/valueGroups";
import { FileBadge, FileThumb } from "../components/FileThumb";
import { PopoverBox } from "../components/ui/HoverScroll";
import { ActionMenu } from "../components/ui/menu";
import { Field as FormField, Segmented, Select, Spinner, SwitchRow, UploadMeter } from "../components/ui/primitives";
import { fileSource } from "../fields/files";
import { MdiIcon } from "../fields/icons";
import { isEditableType, remoteFiles } from "../fields/types";
import { useRemoteUploadFields, useUpload, useUploadItems } from "../fields/upload";
import { pickRecords, useFilePicker, usePickerFields } from "../integrations/GooglePicker";
import { MAX_PICK, fileCount, itemValues } from "../integrations/picker";
import { api, isPublic } from "../lib/api";
import { fileExt, fileKind, isPdf, kindDef, type FileKind } from "../lib/fileKinds";
import { downloadFile, type ViewedFile } from "../lib/files";
import { rowsQuery, useApiAction, useRows, useUpdateRow } from "../lib/hooks";
import { lazyNamed, useOpenedOnce } from "../lib/lazy";
import { NONE_COLUMN, type Board, type Connection, type Field, type FileRef, type FilesConfig, type FilesLayout, type FilesOrder, type Row, type ViewConfig } from "../lib/types";
import { colorStyle, cx, formatBytes, formatDate } from "../lib/util";
import { byGroup } from "../widgets/ganttLayout";
import { CardCounts, CardField } from "./Kanban";
import { cardFields, filesColumns } from "./filesFields";
import { collect, countTypes, lines, narrow, ordered, shownFiles, textFileIds, toggleType, type FileEntry, type FileField, type FileItem, type FileSection, type Line } from "./fileItems";

const FileViewer = lazyNamed(() => import("../components/FileViewer"), "FileViewer");

const NO_FILES: FilesConfig = {};
const NONE: string[] = [];
const GAP = 12;
/** The narrowest a card or a tile may be, by size. */
const CARD = { s: 240, m: 300, l: 400 };
const TILE = { s: 130, m: 190, l: 280 };
/** Files on a card before its "more": small tiles leave room for another line of three. */
const CARD_TILES = { s: 9, m: 6, l: 6 }, CARD_LINES = 4;
const TEXT_BATCH = 1000;

/** The columns of `board`, of those shown, whose files the view shows. */
function fileFields(board: Board, config: ViewConfig): FileField[] {
  const lookup = boardLookup(board);
  return filesColumns(board, config).flatMap((field) => fileField(field, lookup));
}

function subitemFileFields(board: Board): FileField[] {
  const own = board.subitems_board?.fields ?? [];
  const lookup = (id: string) => own.find((f) => f.id === id) ?? boardLookup(board)(id);
  return own.flatMap((field) => fileField(field, lookup));
}

function fileField(field: Field, lookup: (id: string) => Field | undefined): FileField[] {
  const source = fileSource(field, lookup);
  return source ? [{ field, source, service: remoteFiles(field)?.service }] : [];
}

/** What the files in rows' long text are, by id, as far as it's known yet. */
function useTextFiles(asks: { boardId: string | undefined; rows: Row[]; fields: FileField[] }[]): { texts: Map<string, FileRef>; loading: boolean } {
  const batches = useMemo(() => (isPublic() ? [] : asks.flatMap(({ boardId, rows, fields }) => {
    const text = fields.filter((f) => f.source === "text");
    const held = text.length ? rows.flatMap((r) => { const ids = [...new Set(text.flatMap((f) => textFileIds(r.values[f.field.id])))]; return ids.length ? [[r.id, ids] as const] : []; }) : [];
    return Array.from({ length: Math.ceil(held.length / TEXT_BATCH) }, (_, i) => ({ boardId, rows: Object.fromEntries(held.slice(i * TEXT_BATCH, (i + 1) * TEXT_BATCH)) }));
  })), asks.flatMap((a) => [a.boardId, a.rows, a.fields])); // eslint-disable-line react-hooks/exhaustive-deps
  return useQueries({
    queries: batches.map((b) => ({
      queryKey: ["text-files", b.boardId, b.rows],
      queryFn: () => api.post<{ files: Record<string, Omit<FileRef, "id">> }>(`/boards/${b.boardId}/text-files`, { rows: b.rows }),
      staleTime: Infinity,
    })),
    combine: combineTexts,
  });
}
const combineTexts = (results: { data?: { files: Record<string, Omit<FileRef, "id">> }; isLoading: boolean }[]) => ({
  texts: new Map(results.flatMap((r) => Object.entries(r.data?.files ?? {}).map(([id, f]) => [id, { id, ...f }] as const))),
  loading: results.some((r) => r.isLoading),
});

/** What the view shows of `rows`: items with their files (unnarrowed), as they load. */
function useFileItems(board: Board, rows: Row[], config: ViewConfig): { items: FileItem[]; loading: boolean; fields: FileField[] } {
  const sub = board.subitems_board;
  const fields = useMemo(() => fileFields(board, config), [board, config.hidden]); // eslint-disable-line react-hooks/exhaustive-deps
  const withSubitems = config.files?.subitems !== false && !isPublic();
  const subFields = useMemo(() => (withSubitems ? subitemFileFields(board) : []), [board, withSubitems]);
  // Only subitems that may hold files, in the order of their items' lists.
  const subRows = useRows(sub && subFields.length ? sub.id : undefined, SUB_QUERY(subFields));
  const subs = useMemo(() => (subFields.length ? subRows.data?.rows ?? [] : []), [subFields, subRows.data]);
  const { texts, loading } = useTextFiles([{ boardId: board.id, rows, fields }, { boardId: sub?.id, rows: subs, fields: subFields }]);
  const items = useMemo(() => collect(rows, fields, subs, subFields, texts), [rows, fields, subs, subFields, texts]);
  return { items, fields, loading: loading || (subFields.length > 0 && subRows.isLoading) };
}
const SUB_QUERY = (fields: FileField[]): Parameters<typeof rowsQuery>[1] =>
  ({ filters: fields.map((f, i) => ({ field_id: f.field.id, op: "not_empty", join: i ? "or" as const : "and" as const })), sort: [] });

export function FilesView({ board, rows, config, setConfig, viewId }: {
  board: Board; rows: Row[]; config: ViewConfig; setConfig: (c: ViewConfig) => void; viewId?: string;
}) {
  const ctx = useBoardCtx();
  // The layout is saved with the view by those who can (setConfig); kept here too, for places that don't save (a
  // board view widget, a public link).
  // What's kept here gives way when the view's own settings change (the toolbar, someone else).
  const [own, setOwn] = useState<{ over?: FilesConfig; patch: FilesConfig }>({ patch: NO_FILES });
  const patch = own.over === config.files ? own.patch : NO_FILES;
  const f = { ...config.files, ...patch };
  const set = (change: FilesConfig) => { setOwn({ over: config.files, patch: { ...patch, ...change } }); setConfig({ ...config, files: { ...f, ...change } }); };
  const layout: FilesLayout = f.layout ?? "items";
  const order: FilesOrder = f.order ?? "item";
  const { items, fields, loading } = useFileItems(board, rows, config);
  const counts = useMemo(() => countTypes(items), [items]);
  const shownCount = useMemo(() => countTypes(narrow(items, f.types, false)).total, [items, f.types]);
  const typesKey = (f.types ?? []).join();
  const sections = useMemo(() => {
    const shown = narrow(items, f.types, layout === "items" && !!f.empty_items);
    const byId = new Map(shown.map((i) => [i.row.id, i]));
    const section = (id: string, name: string, color: string | null, list: Row[]): FileSection =>
      ({ id, name, color, items: list.flatMap((r) => byId.get(r.id) ?? []) });
    const field = valueGroupFields(board).find((x) => x.id === f.group_by);
    if (f.group_by === NONE_COLUMN) return [{ id: board.id, name: "", color: null, items: shown }];
    if (field) {
      const g = valueGrouping(field, rows, ctx.members, boardLookup(board));
      return g.groups.map((x) => section(x.id, x.name, x.color ?? null, g.rows.get(x.id) ?? [])).filter((s) => s.items.length);
    }
    const grouped = byGroup(rows);
    return board.groups.map((g) => section(g.id, g.name, g.color ?? null, grouped.get(g.id) ?? [])).filter((s) => s.items.length);
  }, [items, rows, board, typesKey, layout, f.empty_items, f.group_by, ctx.members]); // eslint-disable-line react-hooks/exhaustive-deps
  // Where files dropped on a card go: Files columns, and record columns of a service's files this member can upload to.
  const remoteTargets = useRemoteUploadFields(useMemo(() => fields.filter((x) => x.source === "record").map((x) => x.field), [fields]));
  const remoteKey = remoteTargets.map((x) => x.id).join();
  // Record columns whose files this member can choose in the service's own picker (Google Drive's).
  const pickTargets = usePickerFields(useMemo(() => fields.filter((x) => x.source === "record").map((x) => x.field), [fields]));
  const targets = useMemo(() => (ctx.canEdit ? [...fields.filter((x) => x.source === "column" && isEditableType(x.field.type)).map((x) => x.field), ...remoteTargets] : []),
    [fields, ctx.canEdit, remoteKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const details = useMemo(() => cardFields(board, config), [board, config.hidden]); // eslint-disable-line react-hooks/exhaustive-deps

  const viewer = useViewer(sections, layout, order, viewId, !loading && rows.length > 0);
  const openFile = useStableFn(viewer.open);
  const openRow = useStableFn((id: string) => ctx.openRow(id));

  if (!board.fields.some((x) => fileSource(x, boardLookup(board))) && !subitemFileFields(board).length) {
    return <div className="empty" style={{ margin: 24 }}>A files view shows the files on a board's items. {ctx.canEdit ? "Add a Files column to this board to put some there." : "This board doesn't have a Files column yet."}</div>;
  }
  return (
    <CellEditProvider>
      <div className="files-view">
        <div className="files-bar">
          <span className="files-summary truncate">{shownCount.toLocaleString()} {shownCount === 1 ? "file" : "files"}{f.types?.length ? ` · ${typesLabel(f.types)}` : ""}</span>
          {pickTargets.length > 0 && board.kind === "board" && <ChooseItems board={board} targets={pickTargets} />}
          {remoteTargets.length > 0 && <UploadItems board={board} fields={remoteTargets} />}
          <Segmented label="Layout" value={layout} onChange={(v) => set({ layout: v })} options={LAYOUTS} />
        </div>
        {sections.length ? (
          <FileLines sections={sections} layout={layout} order={order} size={f.size ?? "m"} fit={!!f.fit} headings={sections.length > 1} collapsed={config.collapsed}
            onCollapsed={(collapsed) => setConfig({ ...config, collapsed })} details={details} targets={targets} openFile={openFile} openRow={openRow}
            hasSubitems={board.kind === "board"} />
        ) : loading ? <div className="files-empty"><Spinner /></div> : (
          <div className="files-empty">
            <MdiIcon name="file-multiple-outline" size={36} />
            <p>{counts.total ? "No files of these types here." : rows.length ? "No files on these items yet." : "No items to show."}</p>
            {counts.total > 0 ? <button className="btn sm" onClick={() => set({ types: [] })}>Show every type</button>
              : rows.length > 0 && targets.length > 0 && <button className="btn sm" onClick={() => set({ layout: "items", empty_items: true })}>Show the items, to add files to them</button>}
          </div>
        )}
      </div>
      {viewer.element}
    </CellEditProvider>
  );
}

/** Choose files in the service's own picker (Google Drive's): a new item for each, in the board's first group, linking
 *  it. The way to add files that the connection cannot find by itself (its access is limited to chosen files). */
function ChooseItems({ board, targets }: { board: Board; targets: { field: Field; connection: Connection }[] }) {
  const pick = useFilePicker();
  const run = useApiAction();
  const [busy, setBusy] = useState(false);
  const service = (f: Field) => remoteFiles(f)?.service ?? f.name;
  const label = (f: Field) => (targets.filter((x) => service(x.field) === service(f)).length > 1 ? `${service(f)} · ${f.name}` : service(f));
  const choose = async ({ field, connection }: { field: Field; connection: Connection }) => {
    const files = await pick(connection.id, { multi: true, max: MAX_PICK, title: `Choose files for ${board.name}` });
    if (!files) return;
    setBusy(true);
    const primary = board.fields.find((x) => x.is_primary);
    await run(async () => {
      const found = await pickRecords(field.id, files);
      if (!found.length) throw new Error(`${service(field)} did not give Plugboard these files. Choose them again.`);
      // One after another: the items keep the order the files were chosen in.
      for (const o of found) await api.post(`/boards/${board.id}/rows`, { values: itemValues(field, primary, !!primary && isEditableType(primary.type), o) });
      return found.length;
    }, { failed: `Couldn't add the files from ${service(field)}`, ok: (n) => `${fileCount(n)} added`, invalidate: [["rows", board.id]] });
    setBusy(false);
  };
  const button = (
    <button className="btn sm" disabled={busy} onClick={targets.length === 1 ? () => void choose(targets[0]) : undefined}
      title={targets.length === 1 ? `A new item for each file you choose, linking it in ${targets[0].field.name}` : undefined}>
      {busy ? <Spinner /> : <MdiIcon name="folder-search-outline" size={15} />} {targets.length === 1 ? `Choose from ${label(targets[0].field)}` : "Choose from…"}
    </button>
  );
  return targets.length > 1 ? <ActionMenu items={targets.map((t) => ({ label: label(t.field), onSelect: () => void choose(t) }))}>{button}</ActionMenu> : button;
}

/** Upload files to a service (Dropbox, Google Drive): a new item for each, in the board's first group, linking it. */
function UploadItems({ board, fields }: { board: Board; fields: Field[] }) {
  const { upload, busy, progress } = useUploadItems();
  const input = useRef<HTMLInputElement>(null);
  const target = useRef<Field>(fields[0]);
  const choose = (f: Field) => { target.current = f; input.current?.click(); };
  const service = (f: Field) => remoteFiles(f)?.service ?? f.name;
  // Columns of one service are told apart by their names.
  const label = (f: Field) => (fields.filter((x) => service(x) === service(f)).length > 1 ? `${service(f)} · ${f.name}` : service(f));
  const button = (
    <button className="btn sm" disabled={busy} onClick={fields.length === 1 ? () => choose(fields[0]) : undefined}
      title={fields.length === 1 ? `A new item for each file, linking it in ${fields[0].name}` : undefined}>
      {busy ? <UploadMeter progress={progress} /> : <><UploadIcon /> {fields.length === 1 ? `Upload to ${label(fields[0])}` : "Upload to…"}</>}
    </button>
  );
  return (
    <>
      {fields.length > 1 ? <ActionMenu items={fields.map((f) => ({ label: label(f), onSelect: () => choose(f) }))}>{button}</ActionMenu> : button}
      <input ref={input} type="file" multiple hidden onChange={(e) => { void upload(target.current, board.id, e.target.files); e.target.value = ""; }} />
    </>
  );
}

const LAYOUTS: { value: FilesLayout; label: React.ReactNode }[] = [
  { value: "items", label: <span className="files-layout" title="A card per item"><ViewGridIcon /> <span>Items</span></span> },
  { value: "gallery", label: <span className="files-layout" title="Every file as a tile"><ImageIcon /> <span>Gallery</span></span> },
  { value: "list", label: <span className="files-layout" title="Every file on a line"><ListBulletIcon /> <span>List</span></span> },
];

/** The viewer over a view's files: the open one is in the address, if it's this view's. */
function useViewer(sections: FileSection[], layout: FilesLayout, order: FilesOrder, viewId: string | undefined, settled: boolean) {
  const ctx = useBoardCtx();
  const update = useUpdateRow();
  const [params, setParams] = useSearchParams();
  const mine = params.get("fileview") === (viewId ?? "");
  const at = mine ? params.get("file") : null;
  const used = useOpenedOnce(!!at);
  const put = (key: string | null, replace: boolean) => setParams((p) => {
    for (const k of ["file", "fileview"]) p.delete(k);
    if (key) { p.set("file", key); p.set("fileview", viewId ?? ""); }
    return p;
  }, { replace });
  const files = useMemo((): ViewedFile[] => (at ? shownFiles(sections, layout, order).map((e) => ({
    key: e.key, file: e.file, rowId: e.row.id, item: titleOf(e), column: e.field.name,
    // In one step: two changes of the address in a row would each start from the address as it was.
    open: isPublic() ? undefined : () => setParams((p) => {
      for (const k of ["file", "fileview", "rowtab"]) p.delete(k);
      p.set("row", e.row.id);
      return p;
    }),
    remove: !ctx.canEdit ? undefined : e.source === "column" && isEditableType(e.field.type) ? () => {
      const rest = ((e.row.values[e.field.id] ?? []) as FileRef[]).filter((x) => x.id !== e.file.id);
      update.mutate({ rowId: e.row.id, values: { [e.field.id]: rest.map((x) => x.id) }, optimistic: { [e.field.id]: rest } });
    } : e.source === "record" ? () => update.mutate({ rowId: e.row.id, values: { [e.field.id]: null }, optimistic: { [e.field.id]: null } }) : undefined,
  })) : []), [sections, layout, order, at, ctx.canEdit]); // eslint-disable-line react-hooks/exhaustive-deps
  // A link to a file that's gone, or filtered away since: nothing to show.
  const gone = !!at && settled && !files.some((x) => x.key === at);
  // Not at once: on the way to the next file, the one just removed is still in the address for a moment.
  useEffect(() => {
    if (!gone) return;
    const timer = setTimeout(() => put(null, true), 1000);
    return () => clearTimeout(timer);
  }, [gone]); // eslint-disable-line react-hooks/exhaustive-deps
  return {
    open: (key: string) => put(key, false),
    element: used && (
      <Suspense fallback={null}><FileViewer files={files} at={at} onAt={(key) => put(key, true)} onClose={() => put(null, true)} /></Suspense>
    ),
  };
}

const titleOf = (e: FileEntry) => (e.row === e.item ? e.row.title || "Untitled" : `${e.item.title || "Untitled"} › ${e.row.title || "Untitled"}`);

/** What the files shown are narrowed to, in words ("" for every file). */
const typesLabel = (types: string[]) => types.map((t) => (t.startsWith("ext:") ? extLabel(t.slice(4)) : kindDef(t as FileKind)?.label ?? t)).join(", ");
const extLabel = (ext: string) => (ext ? `.${ext}` : "No extension");

/** All files, or any mix of kinds and extensions, of those the board has. */
function TypeChooser({ board, rows, config, types, onChange }: { board: Board; rows: Row[]; config: ViewConfig; types: string[]; onChange: (types: string[]) => void }) {
  const { items } = useFileItems(board, rows, config);
  const counts = useMemo(() => countTypes(items), [items]);
  const exts = counts.kinds.flatMap((k) => k.exts);
  // Chosen kinds and extensions the files no longer have still show, so they can be unchosen.
  const kinds = [...counts.kinds, ...types.filter((t) => !t.startsWith("ext:") && kindDef(t as FileKind) && !counts.kinds.some((k) => k.key === t)).map((t) => ({ key: t as FileKind, count: 0 }))];
  const lost = types.filter((t) => t.startsWith("ext:") && !exts.some((e) => `ext:${e.ext}` === t)).map((t) => ({ ext: t.slice(4), count: 0 }));
  const chip = (type: string, label: string, count: number) => (
    <button key={type} type="button" className={cx("files-type", types.includes(type) && "active")} aria-pressed={types.includes(type)}
      onClick={() => onChange(toggleType(types, type, !types.includes(type)))}>{label} <span>{count}</span></button>
  );
  return (
    <div className="field">
      <span>File types</span>
      <div className="files-types" role="group" aria-label="File types">
        <button type="button" className={cx("files-type", !types.length && "active")} aria-pressed={!types.length} onClick={() => onChange([])}>All <span>{counts.total}</span></button>
        {kinds.map((k) => chip(k.key, kindDef(k.key).label, k.count))}
      </div>
      {exts.length + lost.length > 0 && (
        <div className="files-types exts" role="group" aria-label="Specific types">{[...exts, ...lost].map((e) => chip(`ext:${e.ext}`, extLabel(e.ext), e.count))}</div>
      )}
    </div>
  );
}

interface LinesProps {
  sections: FileSection[]; layout: FilesLayout; order: FilesOrder; size: "s" | "m" | "l"; fit: boolean; headings: boolean;
  collapsed?: string[]; onCollapsed: (ids: string[]) => void; details: Field[]; targets: Field[]; hasSubitems: boolean;
  openFile: (key: string) => void; openRow: (id: string) => void;
}

/** The files, a line at a time (a heading, a line of cards or tiles, a file), drawing only the lines near the window. */
function FileLines({ sections, layout, order, size, fit, headings, collapsed: saved, onCollapsed, details, targets, hasSubitems, openFile, openRow }: LinesProps) {
  const scroll = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = scroll.current!;
    const measure = () => { const s = getComputedStyle(el); setWidth(el.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight)); };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const [folded, setFolded] = useState<string[] | null>(null);
  const collapsed = folded ?? saved ?? NONE;
  const toggle = (id: string) => {
    const next = collapsed.includes(id) ? collapsed.filter((x) => x !== id) : [...collapsed, id];
    setFolded(next);
    onCollapsed(next);
  };
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const expand = useStableFn((id: string) => setExpanded((s) => { const n = new Set(s); if (!n.delete(id)) n.add(id); return n; }));
  // Phones get two tiles across, whatever the size.
  const min = layout === "items" ? CARD[size] : width < 480 ? Math.min(TILE[size], 150) : TILE[size];
  const columns = layout === "list" ? 1 : Math.max(1, Math.floor((width + GAP) / (min + GAP)));
  const all = useMemo(() => lines(sections, layout, columns, order, collapsed, headings), [sections, layout, columns, order, collapsed, headings]);
  // Kept while the lines are: a new one measures every line again.
  const keyOf = useCallback((i: number) => all[i].key, [all]);
  const tileW = (width - GAP * (columns - 1)) / columns;
  const estimate = (l: Line) => {
    if (l.type === "head") return 44;
    if (l.type === "row") return 53;
    if (l.type === "tiles") return Math.round(tileW * 0.75) + 52 + GAP;
    return 96 + details.length * 30 + Math.max(...l.items.map((i) => (i.files.length ? 120 : 0))) + GAP;
  };
  const v = useVirtualizer({ count: width ? all.length : 0, getScrollElement: () => scroll.current, estimateSize: (i) => estimate(all[i]), getItemKey: keyOf, overscan: 4 });
  // Sizes kept from another layout or width don't hold.
  useEffect(() => v.measure(), [layout, columns, size]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className={cx("files-scroll", `files-${layout}`)} ref={scroll}>
      <div className="files-canvas" style={{ height: v.getTotalSize(), "--columns": columns } as React.CSSProperties}>
        {v.getVirtualItems().map((it) => {
          const l = all[it.index];
          return (
            <div key={it.key} data-index={it.index} ref={v.measureElement} className="files-line" style={{ transform: `translateY(${it.start}px)` }}>
              {l.type === "head" ? (
                <button className="files-head" style={colorStyle(l.section.color ?? "slate")} aria-expanded={l.open} onClick={() => toggle(l.section.id)}>
                  {l.open ? <ChevronDownIcon /> : <ChevronRightIcon />}<span className="kanban-col-dot" /><span className="truncate">{l.section.name}</span>
                  <span className="count">{l.count} {l.count === 1 ? "file" : "files"}</span>
                </button>
              ) : l.type === "cards" ? (
                <div className="files-grid">
                  {l.items.map((i) => (
                    <FileCard key={i.row.id} item={i} order={order} size={size} fit={fit} details={details} targets={targets} hasSubitems={hasSubitems}
                      expanded={expanded.has(i.row.id)} expand={expand} openFile={openFile} openRow={openRow} />
                  ))}
                </div>
              ) : l.type === "tiles" ? (
                <div className="files-grid">{l.files.map((e) => <FileTile key={e.key} entry={e} fit={fit} openFile={openFile} openRow={openRow} />)}</div>
              ) : <FileRow entry={l.file} openFile={openFile} openRow={openRow} />}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Files that show as a picture on a card; the others show as lines. */
const isPicture = (f: FileRef) => ["image", "video"].includes(fileKind(f)) || isPdf(f);

function Thumb({ entry, fit, badge = true }: { entry: FileEntry; fit?: boolean; badge?: boolean }) {
  const kind = fileKind(entry.file);
  return (
    <>
      <FileThumb file={entry.file} rowId={entry.row.id} fit={fit} />
      {kind === "video" && <span className="file-play"><PlayIcon width={18} height={18} /></span>}
      {badge && kind !== "image" && <FileBadge file={entry.file} />}
    </>
  );
}

const FileTile = memo(function FileTile({ entry, fit, openFile, openRow }: { entry: FileEntry; fit: boolean; openFile: (key: string) => void; openRow: (id: string) => void }) {
  return (
    <figure className="file-tile">
      <button className="file-tile-open" onClick={() => openFile(entry.key)} aria-label={`Open ${entry.file.name}`}><Thumb entry={entry} fit={fit} /></button>
      <figcaption>
        <span className="truncate file-tile-name" title={entry.file.name}>{entry.file.name}</span>
        <ItemLink entry={entry} openRow={openRow} />
      </figcaption>
    </figure>
  );
});

function ItemLink({ entry, openRow }: { entry: FileEntry; openRow: (id: string) => void }) {
  const title = titleOf(entry);
  if (isPublic()) return <span className="file-item-link truncate" title={title}>{title}</span>;
  return <button className="file-item-link truncate" title={`Open ${title}`} onClick={() => openRow(entry.row.id)}>{title}</button>;
}

const FileRow = memo(function FileRow({ entry, openFile, openRow }: { entry: FileEntry; openFile: (key: string) => void; openRow: (id: string) => void }) {
  const { file } = entry;
  return (
    <div className="file-row">
      <button className="file-row-open" onClick={() => openFile(entry.key)} aria-label={`Open ${file.name}`}>
        <span className="file-row-thumb"><Thumb entry={entry} badge={false} /></span>
        <span className="file-row-name truncate">{file.name}</span>
      </button>
      <span className="file-row-item"><ItemLink entry={entry} openRow={openRow} /></span>
      <span className="file-row-field truncate">{entry.field.name}</span>
      <span className="file-row-type">{fileExt(file.name) ? <FileBadge file={file} /> : kindDef(fileKind(file)).label}</span>
      <span className="file-row-size num">{formatBytes(file.size)}</span>
      <span className="file-row-date">{formatDate(file.created_at)}</span>
      <button className="btn ghost icon sm file-row-download" onClick={() => void downloadFile(file, entry.row.id)} aria-label={`Download ${file.name}`} title="Download"><DownloadIcon /></button>
    </div>
  );
});

const FileCard = memo(function FileCard({ item, order, size, fit, details, targets, hasSubitems, expanded, expand, openFile, openRow }: {
  item: FileItem; order: FilesOrder; size: "s" | "m" | "l"; fit: boolean; details: Field[]; targets: Field[]; hasSubitems: boolean; expanded: boolean; expand: (id: string) => void;
  openFile: (key: string) => void; openRow: (id: string) => void;
}) {
  const { row } = item;
  const { upload, busy, progress } = useUpload();
  const input = useRef<HTMLInputElement>(null);
  const target = useRef<Field | null>(null);
  const [over, setOver] = useState(false);
  // Files dropped on an item with several Files columns wait for one to be picked.
  const [dropped, setDropped] = useState<File[] | null>(null);
  const files = ordered(item.files, order);
  const pictures = files.filter((e) => isPicture(e.file)), others = files.filter((e) => !isPicture(e.file));
  const limit = CARD_TILES[size];
  const tiles = expanded || pictures.length <= limit ? pictures : pictures.slice(0, limit - 1);
  const rows = expanded || others.length <= CARD_LINES + 1 ? others : others.slice(0, CARD_LINES);
  const more = files.length - tiles.length - rows.length;
  const drop = (list: FileList) => {
    const kept = Array.from(list);
    if (!kept.length) return;
    if (targets.length === 1) void upload(row, targets[0], kept);
    else setDropped(kept);
  };
  const choose = (f: Field) => { target.current = f; input.current?.click(); };
  const dragsFiles = (e: React.DragEvent) => targets.length > 0 && e.dataTransfer.types.includes("Files");
  const add = <button className="btn ghost sm files-add" disabled={busy} onClick={targets.length === 1 ? () => choose(targets[0]) : undefined}>{busy ? <UploadMeter progress={progress} /> : <><PlusIcon /> Add files</>}</button>;
  return (
    <article className={cx("file-card", over && "over")} aria-label={row.title || "Untitled"}
      onDragOver={(e) => { if (dragsFiles(e)) { e.preventDefault(); setOver(true); } }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(false); }}
      onDrop={(e) => { if (!dragsFiles(e)) return; e.preventDefault(); setOver(false); drop(e.dataTransfer.files); }}>
      <header className="file-card-head">
        {isPublic() ? <span className="file-card-title">{row.title || <span className="subtle">Untitled</span>}</span> : (
          <button className="file-card-title" onClick={() => openRow(row.id)} title="Open the item">{row.title || <span className="subtle">Untitled</span>} <OpenInNewWindowIcon className="file-card-go" width={13} height={13} /></button>
        )}
        <CardCounts row={row} hasSubitems={hasSubitems} />
      </header>
      {details.length > 0 && <div className="kanban-card-fields no-labels file-card-fields">{details.map((f) => <CardField key={f.id} field={f} row={row} showLabel={false} />)}</div>}
      {tiles.length > 0 && (
        <div className={cx("file-mosaic", `n${pictures.length === 4 ? 2 : Math.min(pictures.length, 3)}`)}>
          {tiles.map((e) => (
            <button key={e.key} className="file-tile-open" onClick={() => openFile(e.key)} title={`${e.file.name}${e.row === e.item ? "" : ` · ${e.row.title}`}`} aria-label={`Open ${e.file.name}`}><Thumb entry={e} fit={fit} /></button>
          ))}
          {tiles.length < pictures.length && <button className="file-more" onClick={() => expand(row.id)} title="Show them all">+{pictures.length - tiles.length}</button>}
        </div>
      )}
      {rows.length > 0 && (
        <div className="file-lines">
          {rows.map((e) => (
            <button key={e.key} className="file-line" onClick={() => openFile(e.key)} title={e.file.name}>
              <FileThumb file={e.file} rowId={e.row.id} fallback={<FileBadge file={e.file} />} />
              <span className="truncate" style={{ flex: 1 }}>{e.file.name}</span>
              <span className="hint">{formatBytes(e.file.size)}</span>
            </button>
          ))}
        </div>
      )}
      <span className="spacer" />
      <footer className="file-card-foot">
        {targets.length > 1 ? <ActionMenu items={targets.map((f) => ({ label: f.name, onSelect: () => choose(f) }))}>{add}</ActionMenu> : targets.length === 1 ? add : null}
        <span className="spacer" />
        {(more > 0 || expanded) && <button className="btn ghost sm" onClick={() => expand(row.id)}>{expanded ? "Show fewer" : `Show ${more} more`}</button>}
        {!targets.length && !more && !expanded && <span className="hint">{files.length} {files.length === 1 ? "file" : "files"}</span>}
      </footer>
      {targets.length > 0 && <input ref={input} type="file" multiple hidden onChange={(e) => { if (target.current) void upload(row, target.current, e.target.files); e.target.value = ""; }} />}
      {over && <div className="file-drop"><UploadIcon /> Drop to add</div>}
      {dropped && (
        <div className="file-drop pick" role="group" aria-label="Column to add to">
          <span className="hint">Add {dropped.length === 1 ? dropped[0].name : `${dropped.length} files`} to</span>
          {targets.map((f) => <button key={f.id} className="btn sm" onClick={() => { setDropped(null); void upload(row, f, dropped); }}>{f.name}</button>)}
          <button className="btn ghost sm" onClick={() => setDropped(null)}>Cancel</button>
        </div>
      )}
    </article>
  );
});

const BOARD_GROUPS = "__groups";
const ORDERS: { value: FilesOrder; label: string }[] = [
  { value: "item", label: "As their items are" }, { value: "name", label: "Name" }, { value: "newest", label: "Newest first" },
  { value: "size", label: "Largest first" }, { value: "type", label: "Type" },
];

/** Toolbar control: file types, grouping, the files' order, tiles, and what's included. */
export function FilesCustomize({ board, rows, config, setConfig }: { board: Board; rows: Row[]; config: ViewConfig; setConfig: (c: ViewConfig) => void }) {
  const f = config.files ?? NO_FILES;
  const set = (patch: FilesConfig) => setConfig({ ...config, files: { ...f, ...patch } });
  const types = f.types ?? [];
  const groupable = valueGroupFields(board);
  const groupBy = f.group_by === NONE_COLUMN || groupable.some((x) => x.id === f.group_by) ? f.group_by! : BOARD_GROUPS;
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button className={cx("btn sm", types.length > 0 && "active")}><MixerVerticalIcon /> Customize{types.length ? ` · ${types.length}` : ""}</button>
      </Popover.Trigger>
      <Popover.Portal>
        <PopoverBox collisionPadding={8} className="popover wide" sideOffset={6} align="start">
          <div className="stack" style={{ gap: 12 }}>
            <TypeChooser board={board} rows={rows} config={config} types={types} onChange={(t) => set({ types: t.length ? t : undefined })} />
            <FormField label="Group by">
              <Select value={groupBy} onChange={(v) => set({ group_by: v === BOARD_GROUPS ? undefined : v })} style={{ width: "100%" }}
                options={[{ value: BOARD_GROUPS, label: "The board's groups" }, { value: NONE_COLUMN, label: "Nothing (one list)" }, ...groupable.map((x) => ({ value: x.id, label: x.name }))]} />
            </FormField>
            <FormField label="Order of files" hint="Sort orders the items; this orders their files.">
              <Select value={f.order ?? "item"} onChange={(v) => set({ order: v as FilesOrder })} options={ORDERS} style={{ width: "100%" }} />
            </FormField>
            {/* Not a label, whose clicks would go to the first button. */}
            <div className="field files-size">
              <span>Size of cards and tiles</span>
              <Segmented label="Size of cards and tiles" value={f.size ?? "m"} onChange={(size) => set({ size })} options={[{ value: "s", label: "Small" }, { value: "m", label: "Medium" }, { value: "l", label: "Large" }]} />
            </div>
            <SwitchRow label="Whole pictures" hint="Fit each picture in its tile rather than fill it." checked={!!f.fit} onChange={(v) => set({ fit: v || undefined })} />
            {subitemFileFields(board).length > 0 && (
              <SwitchRow label="Subitems' files" hint="Show them with their item's." checked={f.subitems !== false} onChange={(v) => set({ subitems: v ? undefined : false })} />
            )}
            <SwitchRow label="Items without files" hint="Show their cards too, to add files to." checked={!!f.empty_items} onChange={(v) => set({ empty_items: v || undefined })} />
            <p className="hint">Hide a column to leave its files or values out.</p>
          </div>
        </PopoverBox>
      </Popover.Portal>
    </Popover.Root>
  );
}
