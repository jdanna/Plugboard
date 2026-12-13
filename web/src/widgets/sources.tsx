/** What summary, chart, calendar, Gantt and correlate widgets share: loading their sources (boards, as the reader, through the
 *  board page's own queries so live updates refresh them), and the pieces of their settings forms. */
import { ArrowDownIcon, ArrowUpIcon, CaretSortIcon, Cross2Icon, MixerHorizontalIcon, PlusIcon } from "@radix-ui/react-icons";
import { Popover } from "radix-ui";
import { useQueries, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { allOps, SUMMARY_LABELS, summaryOp } from "../board/summary";
import { PopoverBox } from "../components/ui/HoverScroll";
import { TypeIcon } from "../fields/icons";
import { hasValue, ROW_META } from "../fields/types";
import { Field as FormField, Modal, Select } from "../components/ui/primitives";
import type { MenuEntry } from "../components/ui/menu";
import { useWorkspace } from "../layout/workspace";
import { activeFilters, FilterEditor, onlyTyped, SortEditor } from "../board/Toolbar";
import { boardQuery, MAX_TALLY_FIELDS, orderQuery, pickRows, rowsQuery, tallyQuery, useBoard, useBoards, useSettled, type RowQuery, type RowTally } from "../lib/hooks";
import { errorMessage, isPublic } from "../lib/api";
import { loadErrorKind } from "../lib/loadErrors";
import type { Board, Field, Filter, Row, RowsPage } from "../lib/types";
import { useFrame } from "./frame";
import type { SourceRows } from "./chartData";
import { cx } from "../lib/util";
import { COUNT, GROUP, isReady, readsRows, type Source, type Widget } from "./types";

/** Each source's board and its rows: those its filters keep, in its order (and matching `q`, the board's own search, when
 *  given). Filters and sorts on columns deleted since are left out. `data` holds the sources that have loaded, in order;
 *  `missing` counts those that failed (deleted since, or no longer visible). */
export function useSources(sources: Source[], q = "", wantsRows?: (s: Source) => boolean, columns?: (s: Source) => string[] | null): {
  loading: boolean; missing: number; data: SourceRows[];
  /** The first failure, for MissingHint (a deleted board, or a failed request), and a way to ask the failed ones again. */
  error: unknown; retry: () => void;
} {
  const qc = useQueryClient();
  // A source whose rows the widget does not show (`wantsRows`: a summary's source with only formula tiles) loads its
  // board alone and has no rows here.
  const wants = sources.map((s) => wantsRows?.(s) ?? true);
  const boardSet = unique(sources.map((s) => boardQuery(s.board_id)));
  const boardResults = useQueries({ queries: boardSet.list });
  const boards = boardSet.at.map((i) => boardResults[i]);
  // A value typed into a source's filter asks for rows once typing pauses, not at each keystroke (the board page's way).
  const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
  const asked = useSettled(sources, JSON.stringify(sources.map((s) => [s.board_id, s.filters, s.sort])), (a, b) =>
    a.length === b.length && b.every((s, i) => s.board_id === a[i].board_id && same(s.sort, a[i].sort)
      && (same(s.filters, a[i].filters) || onlyTyped(boards[i]?.data, activeFilters(a[i].filters), activeFilters(s.filters)))));
  // Widgets of a page that read the same rows share one query (one per key, `unique`), and so does the board page.
  const rowQueries = asked.map((s, i) => (wants[i] ?? true ? sourceRowsQuery(s, boards[i]?.data, q, columns?.(s) ?? null, qc) : noRowsQuery(s)));
  const rowSet = unique(rowQueries);
  const rowResults = useQueries({ queries: rowSet.list });
  const rows = rowSet.at.map((i) => rowResults[i]);
  // A tally has no order: its rows are counts of values (`tallyPage`).
  const orderBoard = (i: number) => (wants[i] ?? true) && !isTally(rowQueries[i]) ? boards[i]?.data : undefined;
  const orderSet = unique(asked.map((s, i) => sourceOrderQuery(s, orderBoard(i), q)));
  const orderResults = useQueries({ queries: orderSet.list });
  const orders = orderSet.at.map((i) => orderResults[i]);
  const ordered = asked.map((s, i) => !!sourceOrderQuery(s, orderBoard(i), q).enabled);
  // A source's last rows while its query changes (each character typed into a filter): useQueries gives a new key a new
  // observer, which has no previous data for placeholderData to keep, so the source would drop out of `data` (the
  // filter popover then lost its input) and the widget blank to a skeleton.
  const kept = useRef(new Map<string, RowsPage>());
  const pages = rows.map((r, i) => {
    const k = `${i}:${sources[i].board_id}`;
    const order = orders[i]?.data;
    const page = wants[i] === false ? NO_ROWS : r.data && (!ordered[i] ? r.data : order ? pickRows(r.data, order) : undefined);
    if (page) kept.current.set(k, page);
    return page ?? kept.current.get(k);
  });
  // The same list until a board or its rows refetch, so what widgets work out from it is kept between renders.
  const stamp = [...boards, ...rows, ...orders].map((x) => x?.dataUpdatedAt).join();
  const data = useMemo(() => sources.flatMap((source, i): SourceRows[] => {
    const board = boards[i]?.data, page = pages[i];
    return board && page ? [{ source, board, rows: page.rows }] : [];
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [sources, stamp]);
  return {
    loading: boards.some((x) => x.isLoading) || rows.some((x, i) => (x.isLoading || (ordered[i] && orders[i].isLoading)) && !pages[i]),
    missing: boards.filter((x) => x.isError).length + rows.filter((x, i) => x.isError || (ordered[i] && orders[i].isError)).length,
    data,
    error: [...boards, ...rows, ...orders.filter((_, i) => ordered[i])].find((x) => x.isError)?.error ?? null,
    retry: () => { for (const x of [...boards, ...rows, ...orders]) if (x.isError) void x.refetch(); },
  };
}

/** Each distinct query of `options` once (`list`, for `useQueries`, which warns about repeated keys), and where each of
 *  `options` is in it (`at`). */
function unique<T extends { queryKey: readonly unknown[] }>(options: T[]): { list: T[]; at: number[] } {
  const index = new Map<string, number>();
  const list: T[] = [];
  const at = options.map((o) => {
    const key = JSON.stringify(o.queryKey);
    let i = index.get(key);
    if (i === undefined) {
      index.set(key, (i = list.length));
      list.push(o);
    }
    return i;
  });
  return { list, at };
}

/** Live updates (or a public page's polling) keep sources' rows current, so mounting a widget again (another tab of a
 *  pane, the home page again) does not fetch them again within this time. */
export const SOURCE_STALE_MS = 5 * 60_000;

const NO_ROWS: RowsPage = { rows: [], total: 0, limit: 0, offset: 0 };
/** In place of a source's row query when its rows are not wanted: it never runs. */
const noRowsQuery = (s: Source) => ({ queryKey: ["no-rows", s.board_id] as const, queryFn: (): Promise<RowsPage> => Promise.resolve(NO_ROWS), enabled: false, staleTime: Infinity });

/** A source's row query: its filters and sort, less those on columns deleted since, and the search `q`. */
export function sourceQuery(s: Source, board: Board | undefined, q = ""): RowQuery {
  const known = (id: string) => id === GROUP || id in ROW_META || !!board?.fields.some((f) => f.id === id);
  return { filters: activeFilters(s.filters?.filter((f) => known(f.field_id))), sort: s.sort?.filter((x) => known(x.field_id)) ?? [], ...(q && { q }) };
}

/** True when a source reads its board's whole row list, which every widget of the page and the board page share, and
 *  only the order of its sort. A source with filters or a search asks for its own rows instead: a few rows of a big board
 *  should not cost all of it. A public page always asks for its own: its link serves only the page's own row queries. */
const sharesWholeList = (query: RowQuery) => !isPublic() && !query.q && !query.filters?.length;

/** A source's rows, as `useSources` asks for them: the board's whole list (`sharesWholeList`), else its own query.
 *  `columns`: the only columns the widget reads (`sourceColumns`; null: every column). Then the source asks for a tally
 *  (`tallyQuery`): each distinct set of these values with its row count, a few kilobytes and a SQL read on the server
 *  for a 10,000-item board. The rows are then one stand-in row for each item, which holds only these values and the
 *  group (`tallyPage`). The board's whole list is still used when the cache of `qc` holds it already (the board page,
 *  or a widget that reads every column). A public page has no tally route: it asks for the rows with only these
 *  values (`fields`). */
export function sourceRowsQuery(s: Source, board: Board | undefined, q = "", columns: string[] | null = null, qc?: QueryClient) {
  const query = sourceQuery(s, board, q);
  const whole = sharesWholeList(query);
  const cached = whole && !!qc?.getQueryData(rowsQuery(s.board_id, {}).queryKey);
  if (columns && !cached && !isPublic() && columns.length <= MAX_TALLY_FIELDS) {
    const t = tallyQuery(s.board_id, { ...query, fields: columns.length ? columns : [GROUP] });
    const fields = (t.queryKey[2] as RowQuery).fields!;
    // The same rows for the same answer, so what a widget works out from them is kept between renders.
    const select = (data: RowTally) => tallyPage(data, fields);
    return { ...t, select, enabled: !!board, staleTime: SOURCE_STALE_MS } as unknown as ReturnType<typeof rowsQuery> & { enabled: boolean; staleTime: number };
  }
  const fields = columns && !cached ? { fields: columns } : {};
  return { ...rowsQuery(s.board_id, { ...(whole ? {} : query), ...fields }), enabled: !!board, staleTime: SOURCE_STALE_MS };
}

const isTally = (o: { queryKey: readonly unknown[] }) => o.queryKey[0] === "tally";

const TALLY_PAGES = new WeakMap<RowTally, RowsPage>();
/** A tally as a page of rows: for each distinct set of values, one stand-in row (`values` with only `fields`, and the
 *  group for `$group`), repeated once for each item that holds it. A summary and a chart read only these. */
export function tallyPage(t: RowTally, fields: string[]): RowsPage {
  let page = TALLY_PAGES.get(t);
  if (page) return page;
  const rows: Row[] = [];
  t.tallies.forEach(([n, ...values], i) => {
    const row = { id: `tally-${i}`, group_id: null, values: {} } as unknown as Row;
    fields.forEach((f, k) => {
      if (f === GROUP) row.group_id = values[k] as string | null;
      else if (values[k] !== null && values[k] !== undefined) row.values[f] = values[k];
    });
    for (let c = 0; c < (n as number); c++) rows.push(row);
  });
  TALLY_PAGES.set(t, (page = { rows, total: t.total, limit: t.total, offset: 0 }));
  return page;
}

/** The columns of a source that a widget reads, when it reads only some: a summary's columns, a chart's categories,
 *  measure and splits (`$group` for a chart by group). Null for the other widgets, which show items with any of their
 *  columns. */
export function sourceColumns(w: Widget, s: Source): string[] | null {
  const ids = w.type === "summary" ? s.fields ?? [] : w.type === "chart" ? [s.x, s.y, s.by] : null;
  if (!ids) return null;
  // A chart by group reads the rows' group (`$group`, which a tally counts too). A summary never does.
  return [...new Set(ids.filter((k): k is string => !!k && k !== COUNT && (k !== GROUP || w.type === "chart")))];
}

/** The order of a source's sort over the board's whole list, when it reads that list and has a sort; else disabled. */
export function sourceOrderQuery(s: Source, board: Board | undefined, q = "") {
  const query = sourceQuery(s, board, q);
  const enabled = !!board && sharesWholeList(query) && !!query.sort?.length;
  return { ...orderQuery(s.board_id, query, enabled), staleTime: SOURCE_STALE_MS };
}

/** A grid row and its gap (px): WidgetGrid's ROW + GAP. Not imported: board views import this module, and WidgetGrid
 *  brings the widget registry with it. */
const GRID_ROW_PX = 56;
/** WidgetGrid's LAZY_MARGIN. */
const LAZY_MARGIN = 400;

/** Whether a widget's stored place starts within the first screen of the layout (and LAZY_MARGIN). A widget without a
 *  place counts as near. A widget further down loads its rows when it mounts: with WidgetGrid's `lazy`, only when the
 *  page comes near it. */
const startsNear = (w: Widget) =>
  w.y === undefined || w.y === null || typeof window === "undefined" || w.y * GRID_ROW_PX <= window.innerHeight + LAZY_MARGIN;

/** Start the boards (and sources' rows) a layout's widgets read as soon as the layout is known, while the widgets' code
 *  downloads: otherwise each widget asks for its boards once its chunk is in, and for their rows once those are. Only what
 *  isn't cached yet is fetched, with the very queries the widgets then run. The caller passes only the widgets that show
 *  (the open tab's); of those, only the rows of the widgets near the top (`startsNear`). */
export function prefetchSources(qc: QueryClient, widgets: Widget[]) {
  const started = new Set<string>();
  const once = (key: readonly unknown[]) => {
    const k = JSON.stringify(key);
    if (started.has(k)) return false;
    started.add(k);
    return true;
  };
  for (const w of widgets) {
    if (w.type === "board_view") {
      if (w.board_id && once(["board", w.board_id])) void qc.ensureQueryData(boardQuery(w.board_id)).catch(() => undefined);
      continue;
    }
    if (!("sources" in w) || !isReady(w) || !startsNear(w)) continue;
    for (const s of w.sources) {
      if (!s.board_id) continue;
      if (!readsRows(w, s)) {
        if (once(["board", s.board_id])) void qc.ensureQueryData(boardQuery(s.board_id)).catch(() => undefined);
        continue;
      }
      void qc.ensureQueryData(boardQuery(s.board_id))
        .then((board) => {
          const rows = sourceRowsQuery(s, board, "", sourceColumns(w, s), qc), order = sourceOrderQuery(s, board);
          return Promise.all([
            once(rows.queryKey) && qc.ensureQueryData(rows),
            !isTally(rows) && order.enabled && once(order.queryKey) && qc.ensureQueryData(order),
          ]);
        })
        .catch(() => undefined);  // the widget shows the failure itself
    }
  }
}

/** A source's column by key; undefined once it's been deleted. */
export const sourceField = (board: Board, key: string | null | undefined) => (key ? board.fields.find((f) => f.id === key) : undefined);

/** Board names, for widget titles: "Roadmap", "Roadmap & Bugs", "Roadmap & 2 more". */
export function boardsTitle(boards: Board[], fallback: string): string {
  if (!boards.length) return fallback;
  if (boards.length <= 2) return boards.map((b) => b.name).join(" & ");
  return `${boards[0].name} & ${boards.length - 1} more`;
}

/** "Filter…" and "Sort…" for the widget's menu (layout editors only; `sort` where order shows), and the popover they open
 *  under it: the board toolbar's editors, for one source at a time. Changes save with the widget. */
export function useSourceControls(widget: Widget & { sources: Source[] }, data: SourceRows[], { sort = false } = {}):
  { entries: MenuEntry[]; popover: ReactNode } {
  const { onChange, editable } = useFrame();
  const [open, setOpen] = useState<"filter" | "sort" | null>(null);
  const [index, setIndex] = useState(0);
  const loaded = data.filter((d) => widget.sources.includes(d.source));
  const current = loaded.find((d) => d.source === widget.sources[index]) ?? loaded[0];
  const at = current ? widget.sources.indexOf(current.source) : -1;
  const set = (patch: Partial<Source>) => onChange({ sources: widget.sources.map((s, i) => (i === at ? { ...s, ...patch } : s)) } as Partial<Widget>);
  const count = (pick: (s: Source) => unknown[] | undefined) => widget.sources.reduce((n, s) => n + (pick(s)?.length ?? 0), 0);
  const filters = widget.sources.reduce((n, s) => n + activeFilters(s.filters).length, 0);
  const entries: MenuEntry[] = !editable || !loaded.length ? [] : [
    { label: `Filter…${filters ? ` (${filters})` : ""}`, icon: <MixerHorizontalIcon />, onSelect: () => setOpen("filter") },
    sort && { label: `Sort…${count((s) => s.sort) ? ` (${count((s) => s.sort)})` : ""}`, icon: <CaretSortIcon />, onSelect: () => setOpen("sort") },
  ];
  const popover = open && current && (
    <MenuPopover filters={open === "filter"} onClose={() => setOpen(null)}>
      {loaded.length > 1 && (
        <div className="widget-source-pick">
          <Select value={String(at)} onChange={(v) => setIndex(Number(v))} ariaLabel="Board"
            options={loaded.map((d) => ({ value: String(widget.sources.indexOf(d.source)), label: d.board.name }))} />
        </div>
      )}
      {open === "filter"
        ? <FilterEditor board={current.board} filters={current.source.filters ?? []} onChange={(f) => set({ filters: f })} />
        : <SortEditor board={current.board} sort={current.source.sort ?? []} onChange={(s) => set({ sort: s })}
          hint={at === 0 ? "The order of the primary board's items." : "The order of the matching items beside each primary item, and of the lines while the primary board has no sort."} />}
    </MenuPopover>
  );
  return { entries, popover };
}

/** A popover a widget's menu opens (its filters or sorts), under the widget's title bar. */
export function MenuPopover({ filters, onClose, children }: { filters?: boolean; onClose: () => void; children: ReactNode }) {
  return (
    <Popover.Root open onOpenChange={(o) => !o && onClose()}>
      <Popover.Anchor asChild><span className="widget-anchor" /></Popover.Anchor>
      <Popover.Portal>
        {/* Opened from the menu, which hands focus back to its button as it closes: only a click outside closes this. */}
        <PopoverBox collisionPadding={8} className={cx("popover wide", filters && "filters")} sideOffset={4} align="end"
          onFocusOutside={(e) => e.preventDefault()}>
          {children}
        </PopoverBox>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** Under a widget reading several boards, when some couldn't be loaded: deleted since or no longer visible, or a failed
 *  request (offline, a server error), which gets its reason and Retry. */
export function MissingHint({ count, error, retry }: { count: number; error?: unknown; retry?: () => void }) {
  if (count <= 0) return null;
  const which = count === 1 ? "A board" : `${count} boards`;
  if (!error || loadErrorKind(error) === "missing") return <p className="hint">{which} couldn't be loaded.</p>;
  return (
    <p className="hint" role="alert">
      {which} couldn't be loaded: {errorMessage(error).replace(/\.$/, "")}.{" "}
      {retry && <button className="link-btn" onClick={retry}>Retry</button>}
    </p>
  );
}

/** True when the sources failed for a reason other than a deleted or hidden board. */
export const sourcesFailed = (error: unknown) => !!error && loadErrorKind(error) === "failed";

// ── settings ─────────────────────────────────────────────────────────────

/** What a widget type's settings form gets: the widget as it would be saved, and how to change it. */
export interface SetupProps<W extends Widget> { widget: W; onChange: (w: W) => void }

/** The frame menu's "Settings…" entry and the dialog it opens (layout editors only), saving the widget at once. */
export function useWidgetSettings<W extends Widget>(widget: W, Setup: (p: SetupProps<W>) => ReactNode):
  { entry: MenuEntry; dialog: ReactNode } {
  const { onChange, editable } = useFrame();
  const [draft, setDraft] = useState<W | null>(null);
  const entry: MenuEntry = editable && { label: "Settings…", onSelect: () => setDraft(widget) };
  const dialog = draft && (
    <Modal open onOpenChange={(o) => !o && setDraft(null)} title="Widget settings"
      footer={<>
        <button className="btn ghost" onClick={() => setDraft(null)}>Cancel</button>
        <button className="btn primary" disabled={!isReady(draft)} onClick={() => { onChange(draft, true); setDraft(null); }}>Save</button>
      </>}>
      <Setup widget={draft} onChange={setDraft} />
    </Modal>
  );
  return { entry, dialog };
}

const NONE = "-";

/** The boards a widget reads, one card each: the board and whatever the type asks of it (`children`). `min`/`max`: how
 *  many it needs and takes; `labels` name the cards (correlate: primary, others); `distinct`: each board once; `fixed`:
 *  how many lead cards can't be removed or moved (correlate's primary); `movable`: the others can be reordered; `filters`:
 *  each card has a Filter button (the board toolbar's editor, in a popover beside the board, so cards stay short). */
export function SourceList({ sources, onChange, min = 1, max = 12, labels, blank = {}, start, distinct, fixed = 0, movable, filters, children }: {
  sources: Source[]; onChange: (s: Source[]) => void; min?: number; max?: number; labels?: string[]; distinct?: boolean; fixed?: number;
  movable?: boolean; filters?: boolean;
  /** What a newly added source starts with besides its board. */
  blank?: Partial<Source>;
  /** Its columns once its board has loaded, for a source that has none chosen yet (`fields` unset). */
  start?: (board: Board, source: Source) => Partial<Source>;
  children: (board: Board, source: Source, set: (patch: Partial<Source>) => void, index: number) => ReactNode;
}) {
  const ws = useWorkspace();
  const boards = useBoards(ws?.id);
  const options = (boards.data ?? []).map((b) => ({ value: b.id, label: b.name }));
  const free = (keep?: string) => (distinct ? options.filter((o) => o.value === keep || !sources.some((s) => s.board_id === o.value)) : options);
  const set = (i: number, patch: Partial<Source>) => onChange(sources.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  const move = (i: number, by: number) => {
    const next = [...sources];
    [next[i], next[i + by]] = [next[i + by], next[i]];
    onChange(next);
  };
  const reorder = movable && sources.length - fixed > 1;
  const [adding, setAdding] = useState(sources.length === 0);
  return (
    <div className="stack source-list">
      {sources.map((s, i) => (
        <SourceCard key={i} source={s} label={labels?.[i]} boards={free(s.board_id)} start={start} filters={filters} onChange={(patch) => set(i, patch)}
          onRemove={sources.length > min && i >= fixed ? () => onChange(sources.filter((_, j) => j !== i)) : undefined}
          onMove={reorder && i >= fixed ? { up: i > fixed ? () => move(i, -1) : undefined, down: i < sources.length - 1 ? () => move(i, 1) : undefined } : undefined}>
          {(board, source, setSource) => children(board, source, setSource, i)}
        </SourceCard>
      ))}
      {sources.length < max && (adding || sources.length < min ? (
        <FormField label={labels?.[sources.length] ?? (sources.length ? "Add a board" : "Board")}>
          {/* A fresh picker after each pick (an unset value would keep showing the last one). */}
          <Select key={sources.length} value={undefined} placeholder="Choose a board" options={free()}
            onChange={(id) => { onChange([...sources, { board_id: id, ...blank }]); setAdding(false); }} />
        </FormField>
      ) : (
        <button className="btn ghost sm" style={{ alignSelf: "flex-start" }} onClick={() => setAdding(true)}><PlusIcon /> Add a board</button>
      ))}
    </div>
  );
}

function SourceCard({ source, label, boards, start, filters, onChange, onRemove, onMove, children }: {
  source: Source; label?: string; boards: { value: string; label: string }[]; start?: (board: Board, source: Source) => Partial<Source>; filters?: boolean;
  onChange: (patch: Partial<Source>) => void; onRemove?: () => void; onMove?: { up?: () => void; down?: () => void };
  children: (board: Board, source: Source, set: (patch: Partial<Source>) => void) => ReactNode;
}) {
  const board = useBoard(source.board_id);
  useEffect(() => {
    if (board.data && start && source.fields === undefined) onChange(start(board.data, source));
  }, [board.data, source.fields]);  // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="source-card">
      <div className="source-card-head">
        <FormField label={label ?? "Board"}>
          {/* Another board's columns mean nothing here: changing the board starts its settings over. */}
          <Select value={source.board_id} options={boards}
            onChange={(id) => id !== source.board_id && onChange({ board_id: id, fields: start ? undefined : [], ops: {}, x: null, y: null, by: null, key: null, link: null, depends: null, milestone: null, color_by: null })} />
        </FormField>
        <span className="row source-tools">
          {filters && board.data && <SourceFilter board={board.data} filters={source.filters ?? []} onChange={(f) => onChange({ filters: f })} />}
          {onMove && <>
            <button className="btn ghost icon sm" aria-label="Move up" title="Move up" disabled={!onMove.up} onClick={onMove.up}><ArrowUpIcon /></button>
            <button className="btn ghost icon sm" aria-label="Move down" title="Move down" disabled={!onMove.down} onClick={onMove.down}><ArrowDownIcon /></button>
          </>}
          {onRemove && <button className="btn ghost icon sm" aria-label="Remove board" title="Remove board" onClick={onRemove}><Cross2Icon /></button>}
        </span>
      </div>
      {board.data && children(board.data, source, onChange)}
    </div>
  );
}

/** A source card's Filter button and the popover it opens. */
function SourceFilter({ board, filters, onChange }: { board: Board; filters: Filter[]; onChange: (f: Filter[]) => void }) {
  const count = activeFilters(filters).length;
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button className={cx("btn ghost sm", count > 0 && "active")} title={`Filter ${board.name}'s items`}>
          <MixerHorizontalIcon /> Filter{count > 0 && ` (${count})`}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <PopoverBox collisionPadding={8} className="popover wide filters" sideOffset={6} align="end">
          <FilterEditor board={board} filters={filters} onChange={onChange} />
        </PopoverBox>
      </Popover.Portal>
    </Popover.Root>
  );
}

const columnLabel = (f: Field) => <span className="row" style={{ gap: 6 }}><TypeIcon type={f.type} icon={f.icon} /> {f.name}</span>;

/** One column of a board (or GROUP, the board's groups, when `groups`), or none when `none` names that choice. */
export function ColumnSelect({ board, value, onChange, filter, none, groups, placeholder = "Choose a column" }: {
  board: Board; value: string | null | undefined; onChange: (key: string | null) => void; filter: (f: Field) => boolean;
  none?: string; groups?: boolean; placeholder?: string;
}) {
  const options = [
    ...(none ? [{ value: NONE, label: <span className="subtle">{none}</span> }] : []),
    ...(groups ? [{ value: GROUP, label: "Group" }] : []),
    ...board.fields.filter(filter).map((f) => ({ value: f.id, label: columnLabel(f) })),
  ];
  return <Select value={value ?? (none ? NONE : undefined)} placeholder={placeholder} options={options}
    onChange={(v) => onChange(v === NONE ? null : v)} />;
}

/** Several columns in order, each removable, with `extra` beside each (a summary's calculation). COUNT, when `count`
 *  names it, stands for the items themselves. `movable`: their order shows (a table's columns), so each can move up or down. */
export function ColumnList({ board, value, onChange, filter, count, extra, movable, addLabel = "Add a column" }: {
  board: Board; value: string[]; onChange: (keys: string[]) => void; filter: (f: Field) => boolean; count?: string;
  extra?: (key: string) => ReactNode; movable?: boolean; addLabel?: string;
}) {
  const move = (i: number, by: number) => {
    const next = [...value];
    [next[i], next[i + by]] = [next[i + by], next[i]];
    onChange(next);
  };
  const name = (k: string) => (k === COUNT ? count : board.fields.find((f) => f.id === k)?.name) ?? "Deleted column";
  const left = [
    ...(count && !value.includes(COUNT) ? [{ value: COUNT, label: count }] : []),
    ...board.fields.filter((f) => filter(f) && !value.includes(f.id)).map((f) => ({ value: f.id, label: columnLabel(f) })),
  ];
  return (
    <div className={cx("column-list", extra && "with-extra")}>
      {value.map((k, i) => (
        <div key={k} className="column-list-item">
          <span className="truncate">{name(k)}</span>
          {extra?.(k)}
          {movable && value.length > 1 && <>
            <button className="btn ghost icon sm" aria-label={`Move ${name(k)} up`} title="Move up" disabled={i === 0} onClick={() => move(i, -1)}><ArrowUpIcon /></button>
            <button className="btn ghost icon sm" aria-label={`Move ${name(k)} down`} title="Move down" disabled={i === value.length - 1} onClick={() => move(i, 1)}><ArrowDownIcon /></button>
          </>}
          <button className="btn ghost icon sm" aria-label={`Remove ${name(k)}`} onClick={() => onChange(value.filter((x) => x !== k))}><Cross2Icon /></button>
        </div>
      ))}
      {left.length > 0 && <Select key={value.length} value={undefined} placeholder={addLabel} options={left} onChange={(k) => onChange([...value, k])} />}
    </div>
  );
}

/** A source's columns to summarize (and COUNT, its items), each with its calculation (`ops`). */
export function SummaryColumns({ board, source, set, movable }: { board: Board; source: Source; set: (patch: Partial<Source>) => void; movable?: boolean }) {
  const ops = source.ops ?? {};
  const opSelect = (key: string) => {
    const f = board.fields.find((x) => x.id === key);
    if (!f) return null;
    return (
      <Select value={ops[key] ?? summaryOp(f, [], undefined)} style={{ width: 170 }} ariaLabel={`Calculation for ${f.name}`}
        options={allOps(f).map((o) => ({ value: o, label: SUMMARY_LABELS[o] }))} onChange={(o) => set({ ops: { ...ops, [key]: o } })} />
    );
  };
  return (
    <ColumnList board={board} value={source.fields ?? []} count="Item count" movable={movable} addLabel="Add a column to summarize"
      filter={(f) => hasValue(f.type) && allOps(f).length > 0}
      onChange={(fields) => set({ fields, ops: Object.fromEntries(Object.entries(ops).filter(([k]) => fields.includes(k))) })}
      extra={opSelect} />
  );
}
