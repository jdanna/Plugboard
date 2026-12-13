import { QueryClient, queryOptions, useInfiniteQuery, useMutation, useQuery, useQueryClient, type Query, type QueryKey } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api";
import type { Activity, Automation, Board, BoardSummary, Comment, Connection, Folder, Group, HistoryLimit, Inbox, Me, Meta, Layout, Notebook, NotebookRefs, NotebookSummary, Pane, PaneSummary, Row, RowOrder, RowsPage, TrashPage, User, ViewConfig } from "./types";
import { useToast } from "../components/ui/toast";
import { registerFieldTypes } from "../fields/types";
import { registerEventTypes } from "./events";
import { storedWorkspaceId } from "./storage";
import { timeZone } from "./util";
import { toStored, type Appearance } from "../theme/schemes";
import { itemTooLarge } from "./valueSize";

/** The current user's home layout in a workspace (widgets/types.ts describes them). */
export const homeQuery = (workspaceId: string | undefined) =>
  queryOptions({ queryKey: ["dashboard", workspaceId], queryFn: () => api.get<Layout>(`/workspaces/${workspaceId}/dashboard`), enabled: !!workspaceId });
export const useHome = (workspaceId?: string) => useQuery(homeQuery(workspaceId));

const meQuery = queryOptions({ queryKey: ["me"], queryFn: () => api.get<Me>("/me"), staleTime: 60_000 });
const metaQuery = queryOptions({
  queryKey: ["meta"],
  queryFn: async () => {
    const meta = await api.get<Meta>("/meta");
    registerFieldTypes(meta);
    registerEventTypes(meta);
    return meta;
  },
  staleTime: 3_600_000, // and refetched when the live connection comes back (realtime.ts): the server may have been updated
  refetchInterval: false, // public pages poll every query (PublicPage.tsx); this one only changes with a deploy
});
/** /meta, fetched if it isn't cached yet (registers field and event types). */
export const ensureMeta = (qc: QueryClient) => qc.ensureQueryData(metaQuery);
export const useMe = () => useQuery(meQuery);
export const useMeta = () => useQuery(metaQuery);

/** Start the first screen's queries at boot. Pages are lazy routes and the router renders nothing until the page's chunk
 *  arrives, so without this /me and /meta would wait for that download instead of running alongside it; and the page
 *  itself (its board and rows, pane or notebook) and the sidebar's lists only ask once AppShell has /me and /meta, a round
 *  trip later. Asked here, in the order they matter, they all go out at once. Each is the same query its page or the
 *  sidebar runs, so nothing is fetched twice (a board's whole-row list is what BoardPage starts with before its view is
 *  known; a view with filters or a sort then adds its own). Skipped on the pages used signed out (sign-in, invite, public
 *  links, password reset, account activation), where a 401 would send the visitor to the sign-in page. */
export function prefetchShell(qc: QueryClient) {
  const path = location.pathname;
  if (/^\/(sign|invite\/|p\/|activate$|reset-password$|forgot-password$)/.test(path)) return;
  void qc.prefetchQuery(meQuery);
  void qc.prefetchQuery(metaQuery);
  const page = /^\/(boards|panes|notebooks)\/([0-9a-f-]{36})(?:\/|$)/i.exec(path);
  if (page?.[1] === "boards") {
    void qc.prefetchQuery(boardQuery(page[2]));
    void qc.prefetchQuery(rowsQuery(page[2], { filters: [] }));
    void qc.prefetchQuery(headQuery(page[2]));
  } else if (page?.[1] === "panes") {
    void qc.prefetchQuery(paneQuery(page[2]));
  } else if (page?.[1] === "notebooks") {
    void qc.prefetchQuery(notebookQuery(qc, page[2]));
  }
  // The workspace this browser showed last is the one AppShell opens (unless the page belongs to another, which is rare
  // and only costs these a wasted fetch).
  const ws = storedWorkspaceId();
  if (!ws) return;
  if (page) void qc.prefetchQuery(membersQuery(ws));
  if (path === "/") void qc.prefetchQuery(homeQuery(ws));
  void qc.prefetchQuery(boardsQuery(ws));
  void qc.prefetchQuery(foldersQuery(ws));
  void qc.prefetchQuery(notebooksQuery(ws));
  void qc.prefetchQuery(panesQuery(ws));
}

/** The workspace's integration connections: all of them for admins, those they may build on for other members. */
export const useConnections = (workspaceId: string | undefined) =>
  useQuery({
    queryKey: ["connections", workspaceId],
    queryFn: () => api.get<Connection[]>(`/workspaces/${workspaceId}/connections`),
    enabled: !!workspaceId,
  });

// The sidebar's lists and the pages' own queries are defined once, so `prefetchShell` can start the same ones at boot.
export const boardsQuery = (workspaceId: string | undefined) =>
  queryOptions({ queryKey: ["boards", workspaceId], queryFn: () => api.get<BoardSummary[]>(`/workspaces/${workspaceId}/boards`), enabled: !!workspaceId });
export const useBoards = (workspaceId: string | undefined) => useQuery(boardsQuery(workspaceId));

export const foldersQuery = (workspaceId: string | undefined) =>
  queryOptions({ queryKey: ["folders", workspaceId], queryFn: () => api.get<Folder[]>(`/workspaces/${workspaceId}/folders`), enabled: !!workspaceId });

export const notebooksQuery = (workspaceId: string | undefined) =>
  queryOptions({ queryKey: ["notebooks", workspaceId], queryFn: () => api.get<NotebookSummary[]>(`/workspaces/${workspaceId}/notebooks`), enabled: !!workspaceId });
export const useNotebooks = (workspaceId: string | undefined) => useQuery(notebooksQuery(workspaceId));

/** A notebook with its body. Its `refs` also fill `["notebook-refs", id]`, which live updates refetch on their own. */
export const notebookQuery = (qc: QueryClient, notebookId: string | undefined) =>
  queryOptions({
    queryKey: ["notebook", notebookId],
    queryFn: async () => {
      const nb = await api.get<Notebook>(`/notebooks/${notebookId}`);
      qc.setQueryData(["notebook-refs", notebookId], nb.refs);
      return nb;
    },
    enabled: !!notebookId,
  });
export function useNotebook(notebookId: string | undefined) {
  const qc = useQueryClient();
  return useQuery(notebookQuery(qc, notebookId));
}

/** Titles of what a notebook references, as this reader may see them. Filled with the notebook (so opening one doesn't
 *  fetch them twice) and refetched when a referenced row or page changes (`realtime.ts`). */
export const useNotebookRefs = (notebookId: string) =>
  useQuery({ queryKey: ["notebook-refs", notebookId], queryFn: () => api.get<NotebookRefs>(`/notebooks/${notebookId}/refs`), staleTime: 10_000 });

export const panesQuery = (workspaceId: string | undefined) =>
  queryOptions({ queryKey: ["panes", workspaceId], queryFn: () => api.get<PaneSummary[]>(`/workspaces/${workspaceId}/panes`), enabled: !!workspaceId });
export const usePanes = (workspaceId: string | undefined) => useQuery(panesQuery(workspaceId));

export const paneQuery = (paneId: string | undefined) =>
  queryOptions({ queryKey: ["pane", paneId], queryFn: () => api.get<Pane>(`/panes/${paneId}`), enabled: !!paneId });
export const usePane = (paneId: string | undefined) => useQuery(paneQuery(paneId));

export const membersQuery = (workspaceId: string | undefined) =>
  queryOptions({ queryKey: ["members", workspaceId], queryFn: () => api.get<User[]>(`/workspaces/${workspaceId}/members`), enabled: !!workspaceId, staleTime: 60_000 });
export const useMembers = (workspaceId: string | undefined) => useQuery(membersQuery(workspaceId));

/** A board's detail; also for `useQueries` (widgets reading several boards). Boards and their rows don't refetch when
 *  the tab regains focus (every other query does, `main.tsx`): live updates keep them current while the page is open,
 *  and the live connection refetches everything when it comes back (`realtime.ts`), so the refetch only cost a whole
 *  board's download on each return to the tab. */
export const boardQuery = (boardId: string | undefined) =>
  queryOptions({ queryKey: ["board", boardId], queryFn: ({ signal }) => api.get<Board>(`/boards/${boardId}`, { signal }), enabled: !!boardId,
    refetchOnWindowFocus: false });
export const useBoard = (boardId: string | undefined) => useQuery(boardQuery(boardId));

/** `fields`: only these columns in each row's `values` (a widget that reads a few columns of a big board). Such a list
 *  holds every row, so live updates treat it as a whole list when it has no search, filter, sort or limit. */
export interface RowQuery { q?: string; filters?: ViewConfig["filters"]; sort?: ViewConfig["sort"]; limit?: number; fields?: string[] }

/** The cache key's part for a row query: the same rows asked for in different words (`sort: []` or none, `q: ""`) share
 *  one entry, so a widget and the board page don't download a board twice. */
function rowsKey({ q, filters, sort, limit, fields }: RowQuery): RowQuery {
  return { ...(q && { q }), filters: filters ?? [], ...(sort?.length && { sort }), ...(limit !== undefined && { limit }),
    ...(fields && { fields: [...new Set(fields)].sort() }) };
}

const queryBody = (query: RowQuery) => ({ ...query, filters: query.filters ?? [], sort: query.sort ?? [], tz: timeZone() });

/** `signal`: a fetch React Query drops (a newer one replaced it, the page left) is aborted, and the server stops building it. */
export const rowsQuery = (boardId: string | undefined, query: RowQuery = {}) =>
  queryOptions<RowsPage, Error, RowsPage, QueryKey>({
    queryKey: ["rows", boardId, rowsKey(query)],
    queryFn: ({ signal }) => api.post<RowsPage>(`/boards/${boardId}/rows/query`, queryBody(query), { signal }),
    enabled: !!boardId,
    placeholderData: (prev: RowsPage | undefined) => prev,
    refetchOnWindowFocus: false,
  });
export const useRows = (boardId: string | undefined, query: RowQuery = {}) => useQuery(rowsQuery(boardId, query));

/** `POST /boards/{id}/rows/tally`: each distinct set of values of `fields` among a query's rows, with its row count
 *  (`[n, value of fields[0], …]`). `$group` is the row's group id. */
export interface RowTally { total: number; tallies: unknown[][] }
/** Most columns of one tally (the server's `MAX_TALLY_FIELDS`). */
export const MAX_TALLY_FIELDS = 200;

/** A query's rows as counts of the distinct values of `fields` (a summary or a chart widget of a big board): a few
 *  kilobytes in place of every row. The key holds the columns sorted, and the answer's values follow that order. Live
 *  updates fetch it again (`refetchBoardLists`, `refetchOrderedLists`). */
export const tallyQuery = (boardId: string | undefined, query: RowQuery & { fields: string[] }) => {
  const key = rowsKey({ q: query.q, filters: query.filters, fields: query.fields });
  return queryOptions<RowTally, Error, RowTally, QueryKey>({
    queryKey: ["tally", boardId, key],
    queryFn: ({ signal }) => api.post<RowTally>(`/boards/${boardId}/rows/tally`, { filters: key.filters, ...(key.q && { q: key.q }), fields: key.fields, tz: timeZone() }, { signal }),
    enabled: !!boardId,
    placeholderData: (prev: RowTally | undefined) => prev,
    refetchOnWindowFocus: false,
  });
};

/** Items a board page shows before the whole board arrives (`headQuery`): a screenful and more. */
export const HEAD_ROWS = 200;

/** A board's first items in board order, asked for beside the whole board, which a big board takes a second or more to
 *  send: the page shows these meanwhile (`headPage`). Outside the `rows` lists, so live updates never touch it. */
export const headQuery = (boardId: string | undefined, enabled = true) =>
  queryOptions<RowsPage, Error, RowsPage, QueryKey>({
    queryKey: ["rows-head", boardId],
    queryFn: ({ signal }) => api.post<RowsPage>(`/boards/${boardId}/rows/query`, queryBody({ limit: HEAD_ROWS }), { signal }),
    enabled: !!boardId && enabled,
    refetchOnWindowFocus: false,
    gcTime: 30_000, // kept past the boot's prefetch, never long enough to show stale items on a later visit
  });

/** The first items of a board (group by group) cut to the groups they hold whole: each group before the last one they
 *  reach, empty ones too, or every group when they are the whole board. Null when that's no group: a group count or an
 *  empty group shown from part of the board would be wrong. */
export function headPage(page: RowsPage, groups: Group[]): { rows: Row[]; groups: Group[] } | null {
  if (page.rows.length >= page.total) return { rows: page.rows, groups };
  const i = groups.findIndex((g) => g.id === page.rows.at(-1)?.group_id);
  if (i <= 0) return null;
  const kept = groups.slice(0, i);
  const ids = new Set(kept.map((g) => g.id));
  return { rows: page.rows.filter((r) => r.group_id && ids.has(r.group_id)), groups: kept };
}

/** The order of a searched, filtered or sorted list, as item ids: what `useBoardRows` shows from the whole board. It costs
 *  the server tens of milliseconds where the rows themselves cost a second or more on a big board. */
export const orderQuery = (boardId: string | undefined, query: RowQuery, enabled = true) =>
  queryOptions<RowOrder, Error, RowOrder, QueryKey>({
    queryKey: ["order", boardId, rowsKey(query)],
    queryFn: ({ signal }) => api.post<RowOrder>(`/boards/${boardId}/rows/order`, queryBody(query), { signal }),
    enabled: !!boardId && enabled,
    placeholderData: (prev: RowOrder | undefined) => prev,
    refetchOnWindowFocus: false,
  });

/** The rows of `ids` that `page` holds, in that order; ids it doesn't hold yet are left out (a new row arrives with its own
 *  live update). */
export function pickRows(page: RowsPage, order: RowOrder): RowsPage {
  const byId = new Map(page.rows.map((r) => [r.id, r]));
  const rows = order.ids.flatMap((id) => byId.get(id) ?? []);
  return { rows, total: order.total, limit: page.limit, offset: 0 };
}

/** A board's rows as a board page shows them: the whole board, downloaded once and kept current by live updates, and for a
 *  search, filters or a sort just their order from the server. Changing the sort, or someone's edit moving a row, then
 *  costs an order instead of the whole board again. Answers like `useRows`. A query with a `limit` (a table widget's first
 *  rows) is a page, not the whole board: it's asked for as it is. So is a search or filters with `narrow` (widgets): a few
 *  rows of a big board shouldn't cost all of it. */
export function useBoardRows(boardId: string | undefined, query: RowQuery = {}, { narrow = false } = {}) {
  const asked = query.limit !== undefined || (narrow && !!(query.q || query.filters?.length));
  const whole = useRows(boardId, asked ? query : {});
  const ordered = !asked && !!(query.q || query.filters?.length || query.sort?.length);
  const order = useQuery(orderQuery(boardId, query, ordered));
  // What's on screen while a new order loads: the last order (or the whole list, when it had none). Showing nothing would
  // put a skeleton up and then build the whole grid again, which costs a big board more than the order itself.
  const last = useRef<{ boardId: string | undefined; order: RowOrder | null } | null>(null);
  if (last.current && last.current.boardId !== boardId) last.current = null;
  const shown = ordered ? order.data ?? last.current?.order : null;
  if (whole.data && (!ordered || order.data)) last.current = { boardId, order: ordered ? order.data! : null };
  const waiting = ordered && !order.data && last.current !== null;
  const data = useMemo(() => {
    if (!whole.data || (ordered && shown === undefined)) return undefined;
    return shown ? pickRows(whole.data, shown) : whole.data;
  }, [whole.data, shown, ordered]);
  return {
    data,
    isLoading: whole.isLoading || (ordered && order.isLoading && !waiting),
    isPlaceholderData: whole.isPlaceholderData || (ordered && (order.isPlaceholderData || waiting)),
    isFetching: whole.isFetching || (ordered && order.isFetching),
    error: whole.error ?? (ordered ? order.error : null),
    /** Fetch again after a failure: the whole list, and the order when one is asked. */
    refetch: () => { void whole.refetch(); if (ordered) void order.refetch(); },
  };
}

export const useSubitems = (rowId: string | undefined, enabled = true) =>
  useQuery({
    queryKey: ["subitems", rowId],
    queryFn: () => api.get<RowsPage & { board: Board | null }>(`/rows/${rowId}/subitems`),
    enabled: !!rowId && enabled,
    // Like boards and rows: live updates keep a shown table current, and each one costs a board's detail to fetch.
    refetchOnWindowFocus: false,
  });

export const useRow = (rowId: string | undefined) =>
  useQuery({ queryKey: ["row", rowId], queryFn: () => api.get<Row>(`/rows/${rowId}`), enabled: !!rowId });

export const useActivity = (rowId: string | undefined) =>
  useQuery({ queryKey: ["activity", rowId], queryFn: () => api.get<Activity[]>(`/rows/${rowId}/activity`), enabled: !!rowId });

/** How many edits an item's history keeps (fewer while the database is near full). Not on public links. */
export const useHistoryLimit = (rowId: string | undefined) =>
  useQuery({ queryKey: ["history-limit", rowId], queryFn: () => api.get<HistoryLimit>(`/rows/${rowId}/history-limit`), enabled: !!rowId, staleTime: 60_000 });

/** The workspace's trash matching `q`, newest first, a page at a time (`fetchNextPage` follows the server's `next`). */
export const useTrash = (workspaceId: string | undefined, q: string, enabled = true) =>
  useInfiniteQuery({
    queryKey: ["trash", workspaceId, q],
    queryFn: ({ pageParam }) => api.get<TrashPage>(`/workspaces/${workspaceId}/trash?${new URLSearchParams({ q, limit: "50", ...(pageParam ? { cursor: pageParam } : {}) })}`),
    initialPageParam: null as string | null,
    getNextPageParam: (p) => p.next,
    enabled: !!workspaceId && enabled,
    staleTime: 0,
  });

/** The bell: pages of the signed-in user's notifications, newest first (`inbox.changed` refetches them live). */
export const useInbox = () =>
  useInfiniteQuery({
    queryKey: ["inbox"],
    queryFn: ({ pageParam }) => api.get<Inbox>(`/me/inbox${pageParam ? `?before=${pageParam}` : ""}`),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next,
  });

export const useComments = (rowId: string | undefined) =>
  useQuery({ queryKey: ["comments", rowId], queryFn: () => api.get<Comment[]>(`/rows/${rowId}/comments`), enabled: !!rowId });

export const useAutomations = (boardId: string | undefined) =>
  useQuery({ queryKey: ["automations", boardId], queryFn: () => api.get<Automation[]>(`/boards/${boardId}/automations`), enabled: !!boardId });

type SubitemsPage = RowsPage & { board: Board | null };

/** Apply `fn` to rows in every cached list/detail that contains them: one pass over the caches however many rows. */
export function patchRowCaches(qc: QueryClient, ids: string | Iterable<string>, fn: (r: Row) => Row) {
  const set = new Set(typeof ids === "string" ? [ids] : ids);
  const cache = qc.getQueryCache();
  // Only the lists holding a row are set: setting any other, even to the same page, marks it updated, and whatever reads
  // its update time (widgets' sources) works everything out again, on every edit anywhere.
  for (const q of [...cache.findAll({ queryKey: ["rows"] }), ...cache.findAll({ queryKey: ["rows-head"] }), ...cache.findAll({ queryKey: ["subitems"] })]) {
    const page = q.state.data as RowsPage | undefined;
    if (page?.rows.some((r) => set.has(r.id))) qc.setQueryData(q.queryKey, { ...page, rows: page.rows.map((r) => (set.has(r.id) ? fn(r) : r)) });
  }
  for (const id of set) if (qc.getQueryData(["row", id])) qc.setQueryData<Row>(["row", id], (r) => (r ? fn(r) : r));
}

/** The cached copy of a row with the most values: the open item's, else a list's (lists may hold only some columns). */
export function cachedRow(qc: QueryClient, rowId: string): Row | undefined {
  let best = qc.getQueryData<Row>(["row", rowId]);
  const cache = qc.getQueryCache();
  for (const q of [...cache.findAll({ queryKey: ["rows"] }), ...cache.findAll({ queryKey: ["subitems"] })]) {
    const r = (q.state.data as RowsPage | undefined)?.rows?.find((x) => x.id === rowId);
    if (r && Object.keys(r.values ?? {}).length > Object.keys(best?.values ?? {}).length) best = r;
  }
  return best;
}

/** Throws the size warning (`lib/valueSize.ts`) when these values would make the item too large to save. */
export function checkItemSize(qc: QueryClient, rowId: string | null, values: Record<string, unknown> | undefined) {
  if (!values || !Object.keys(values).length) return;
  const problem = itemTooLarge({ ...(rowId ? cachedRow(qc, rowId)?.values : undefined), ...values });
  if (problem) throw new Error(problem);
}

/** A cached list holding the whole board in position order (no search, filters, sort or limit). Rows can go into and out
 *  of it without asking the server, since the views order rows themselves. Other lists refetch. */
export function isWholeList(key: QueryKey): boolean {
  const o = (key[2] ?? {}) as RowQuery;
  return !(o.q || o.filters?.length || o.sort?.length || o.limit !== undefined);
}

/** Subitem lists showing rows of board `b` (the subitems board). */
export const subitemsOf = (b: string) => (q: Query) => (q.state.data as SubitemsPage | undefined)?.board?.id === b;

/** Refetch every list of a board's rows (and the subitem lists, for a subitems board). */
export function refetchBoardLists(qc: QueryClient, boardId: string) {
  refetchAfter(qc, ["rows", boardId]);
  refetchAfter(qc, ["tally", boardId]);
  qc.invalidateQueries({ queryKey: ["order", boardId] });
  qc.invalidateQueries({ queryKey: ["subitems"], predicate: subitemsOf(boardId) });
}

/** Refetch a board's searched, filtered, sorted or limited lists and orders, and its tallies: a change to its rows can move
 *  rows into or out of them. */
export function refetchOrderedLists(qc: QueryClient, boardId: string) {
  qc.invalidateQueries({ queryKey: ["rows", boardId], predicate: (q) => !isWholeList(q.queryKey) });
  qc.invalidateQueries({ queryKey: ["order", boardId] });
  // A tally counts the values themselves: any change to a row can change it.
  refetchAfter(qc, ["tally", boardId]);
}

/** Lists waiting for their current fetch to end before they fetch again (`refetchAfter`), per client. */
const waiting = new WeakMap<QueryClient, Set<string>>();

/** Refetch the lists under `key`, but never start a second fetch of one while one is under way: a list being fetched
 *  fetches once more when that fetch ends. Invalidating would drop the running fetch and start another each time, and a
 *  burst of live updates (each batch a few hundred milliseconds apart) could then keep a big board, a second or more to
 *  fetch, from ever arriving. */
export function refetchAfter(qc: QueryClient, key: QueryKey) {
  let set = waiting.get(qc);
  if (!set) {
    const queued = (set = new Set<string>());
    waiting.set(qc, queued);
    qc.getQueryCache().subscribe((e) => {
      const q = e.query;
      if (e.type !== "updated" || !queued.has(q.queryHash) || q.state.fetchStatus === "fetching") return;
      queued.delete(q.queryHash);
      void qc.invalidateQueries({ queryKey: q.queryKey, exact: true });
    });
  }
  for (const q of qc.getQueryCache().findAll({ queryKey: key })) {
    if (q.state.fetchStatus === "fetching") set.add(q.queryHash);
    else void qc.invalidateQueries({ queryKey: q.queryKey, exact: true });
  }
}

/** The row as lists hold it: without the named values, link and trash flag a single row's endpoints add. */
function listRow({ fields: _f, url: _u, deleted: _d, ...row }: Row): Row {
  return row;
}

/** Put a new, restored or duplicated row into the whole-board lists of its board, and a subitem into its parent's list
 *  (setting the parent's count), unless they hold it already. Callers refetch the other lists (`refetchOrderedLists`). */
export function insertRow(qc: QueryClient, row: Row) {
  const r = listRow(row);
  const add = <P extends RowsPage>(page: P | undefined) =>
    !page || page.rows.some((x) => x.id === r.id) ? page : { ...page, rows: [...page.rows, r], total: page.total + 1 };
  qc.setQueriesData<RowsPage>({ queryKey: ["rows", r.board_id], predicate: (q) => isWholeList(q.queryKey) }, add);
  if (!r.parent_row_id) return;
  const key = ["subitems", r.parent_row_id];
  const page = qc.getQueryData<SubitemsPage>(key);
  // Not shown, or the first subitem (which made the subitems board): the list comes from the server.
  if (page?.board?.id !== r.board_id) {
    qc.invalidateQueries({ queryKey: key });
    return;
  }
  const next = add(page)!;
  qc.setQueryData(key, next);
  patchRowCaches(qc, r.parent_row_id, (p) => ({ ...p, subitem_count: next.rows.length }));
}

/** Take a deleted row out of every cached list. Lists other than whole-board ones refetch too (a limited list fills up). */
export function removeRow(qc: QueryClient, rowId: string) {
  const drop = <P extends RowsPage>(page: P) => ({ ...page, rows: page.rows.filter((r) => r.id !== rowId), total: Math.max(0, page.total - 1) });
  for (const q of qc.getQueryCache().findAll({ queryKey: ["rows"] })) {
    const page = q.state.data as RowsPage | undefined;
    if (!page?.rows.some((r) => r.id === rowId)) continue;
    qc.setQueryData(q.queryKey, drop(page));
    if (!isWholeList(q.queryKey)) qc.invalidateQueries({ queryKey: q.queryKey, exact: true });
  }
  for (const q of qc.getQueryCache().findAll({ queryKey: ["subitems"] })) {
    const page = q.state.data as SubitemsPage | undefined;
    if (!page?.rows.some((r) => r.id === rowId)) continue;
    const next = drop(page);
    qc.setQueryData(q.queryKey, next);
    patchRowCaches(qc, q.queryKey[1] as string, (p) => ({ ...p, subitem_count: next.rows.length }));
  }
}

/** Refetch one row and merge it in (a subitem's parent after its subitems changed: count, subitem math). */
export function refreshRow(qc: QueryClient, rowId: string) {
  api.get<Row>(`/rows/${rowId}?format=values`).then((row) => mergeServerRow(qc, row)).catch(() => undefined);
}

/** Merge a server copy of a row into the caches, unless the cache already holds a newer one. Copies arrive out
 *  of order: a PATCH response is built before the automations it triggers run, and on a slow link it can land
 *  after the realtime refetch that already shows their changes (e.g. a move to another group), undoing them. */
export function mergeServerRow(qc: QueryClient, row: Row, keep: (cached: Row) => Partial<Row> = () => ({})) {
  patchRowCaches(qc, row.id, (r) => (Date.parse(row.updated_at) < Date.parse(r.updated_at) ? r : { ...r, ...row, ...keep(r) }));
}

/** Adjust a row's comment count in every cached list right away, then confirm it from the server
 *  (so counts are right even when the realtime connection is down). */
export function bumpCommentCount(qc: QueryClient, rowId: string, delta: number) {
  patchRowCaches(qc, rowId, (r) => ({ ...r, comment_count: Math.max(0, (r.comment_count ?? 0) + delta) }));
  api.get<Row>(`/rows/${rowId}?format=values`)
    .then((row) => patchRowCaches(qc, rowId, (r) => ({ ...r, comment_count: row.comment_count ?? 0 })))
    .catch(() => undefined);
}

/** One `useUpdateRow` call: what it sends, and what it shows until the server answers. */
export interface RowEdit {
  rowId: string; values?: Record<string, any>; group_id?: string; position?: number;
  /** What to show until the server answers, when it differs from what's sent (e.g. ids vs {id, title}). */
  optimistic?: Record<string, any>;
}

const UPDATE_ROW = ["update-row"];

/** What a row's cached copy keeps over a server copy while other edits of the row are still on their way: the values,
 *  group and position those edits set. The server copy was built before them, so it would put the old values back
 *  until their own answers come. */
export function keepPending(cached: Row, server: Row, pending: RowEdit[]): Partial<Row> {
  const out: Partial<Row> = {};
  const keys = new Set(pending.flatMap((p) => [...Object.keys(p.values ?? {}), ...Object.keys(p.optimistic ?? {})]));
  if (keys.size) out.values = { ...server.values, ...Object.fromEntries([...keys].map((k) => [k, cached.values?.[k]])) };
  if (pending.some((p) => p.group_id !== undefined)) out.group_id = cached.group_id;
  if (pending.some((p) => p.position !== undefined)) out.position = cached.position;
  return out;
}

/** Edits of row `rowId` (made in this tab) still waiting for the server, other than `self`. */
export function pendingEdits(qc: QueryClient, rowId: string, self?: RowEdit): RowEdit[] {
  return qc.getMutationCache().findAll({ mutationKey: UPDATE_ROW, status: "pending" })
    .map((m) => m.state.variables as RowEdit | undefined)
    .filter((v): v is RowEdit => !!v && v !== self && v.rowId === rowId);
}

/** How long a settled edit of this tab guards the lists against older copies of its row. */
export const EDIT_GUARD_MS = 60_000;
const guarded = new WeakSet<QueryClient>();

/** A row list that the server built before an edit of this tab can arrive after the edit's answer (a whole board takes
 *  a second or more). The list would put the old row back, and the live message of the tab's own edit fetches nothing.
 *  So, once per client: each fetched list of rows gets the newer server copies of this tab's recent edits, and the
 *  values of the edits still on their way. */
export function guardRowLists(qc: QueryClient) {
  if (guarded.has(qc)) return;
  guarded.add(qc);
  const settled = new Map<string, { row: Row; at: number }>();
  qc.getMutationCache().subscribe((e) => {
    if (e.type !== "updated" || e.action.type !== "success" || e.mutation.options.mutationKey?.[0] !== UPDATE_ROW[0]) return;
    const row = e.action.data as Row | undefined;
    if (!row?.id) return;
    const had = settled.get(row.id);
    if (!had || Date.parse(had.row.updated_at) <= Date.parse(row.updated_at)) settled.set(row.id, { row, at: Date.now() });
  });
  qc.getQueryCache().subscribe((e) => {
    if (e.type !== "updated" || e.action.type !== "success" || e.action.manual) return;
    if (!["rows", "rows-head", "subitems"].includes(e.query.queryKey[0] as string)) return;
    const now = Date.now();
    for (const [id, s] of settled) if (now - s.at > EDIT_GUARD_MS) settled.delete(id);
    const page = e.query.state.data as RowsPage | undefined;
    if (!page?.rows?.length) return;
    const waiting = qc.getMutationCache().findAll({ mutationKey: UPDATE_ROW, status: "pending" }).map((m) => m.state.variables as RowEdit | undefined);
    if (!settled.size && !waiting.length) return;
    let changed = false;
    const rows = page.rows.map((r) => {
      let next = r;
      const s = settled.get(r.id);
      if (s && Date.parse(r.updated_at) < Date.parse(s.row.updated_at)) next = { ...next, ...s.row, subitem_count: next.subitem_count };
      for (const w of waiting) {
        if (w?.rowId !== r.id) continue;
        next = {
          ...next,
          values: { ...next.values, ...(w.values ?? {}), ...(w.optimistic ?? {}) },
          group_id: w.group_id ?? next.group_id,
          position: w.position ?? next.position,
        };
      }
      if (next !== r) changed = true;
      return next;
    });
    if (changed) qc.setQueryData(e.query.queryKey, { ...page, rows });
  });
}

/** Lists of subitems that hold row `rowId`. */
const holdsRow = (rowId: string) => (q: Query) => !!(q.state.data as RowsPage | undefined)?.rows?.some((r) => r.id === rowId);

export function useUpdateRow() {
  const qc = useQueryClient();
  const toast = useToast();
  guardRowLists(qc);
  return useMutation({
    mutationKey: UPDATE_ROW,
    mutationFn: ({ rowId, values, group_id, position }: RowEdit) => api.patch<Row>(`/rows/${rowId}`, { values: values ?? {}, group_id, position }),
    onMutate: ({ rowId, values, group_id, position, optimistic }) => {
      // Too large: nothing is sent, and onError says why.
      checkItemSize(qc, rowId, values);
      patchRowCaches(qc, rowId, (r) => ({
        ...r,
        values: { ...r.values, ...(values ?? {}), ...(optimistic ?? {}) },
        group_id: group_id ?? r.group_id,
        position: position ?? r.position,
      }));
    },
    onSuccess: (row, edit) => {
      const pending = pendingEdits(qc, row.id, edit);
      mergeServerRow(qc, row, (r) => ({ subitem_count: r.subitem_count, ...keepPending(r, row, pending) }));
      qc.invalidateQueries({ queryKey: ["activity", row.id] });
    },
    onError: (e, { rowId }) => {
      toast.error("Couldn't save", e);
      // Every copy the edit changed at once comes back from the server: lists, subitem lists and the open item.
      qc.invalidateQueries({ queryKey: ["rows"] });
      qc.invalidateQueries({ queryKey: ["order"] });
      qc.invalidateQueries({ queryKey: ["subitems"], predicate: holdsRow(rowId) });
      qc.invalidateQueries({ queryKey: ["row", rowId] });
    },
  });
}

/** Move a subitem under another parent row: at `position` among its subitems, else last. Both parents' lists and counts
 *  refresh. */
export function useMoveSubitem() {
  const qc = useQueryClient();
  const run = useApiAction();
  return (rowId: string, from: string | null | undefined, to: string, position?: number) => run(async () => {
    await api.patch<Row>(`/rows/${rowId}`, { parent_row_id: to, position });
    for (const id of [from, to]) if (id) refreshRow(qc, id);
  }, { failed: "Couldn't move subitem", invalidate: [["subitems", to], ...(from ? [["subitems", from]] : []), ["row", rowId], ["activity", rowId]] });
}

const createdListeners = new Set<(row: Row) => void>();
/** Items (not subitems) this tab just made through `useCreateRow`: the board page tells when its view hides one. */
export function onItemCreated(fn: (row: Row) => void) {
  createdListeners.add(fn);
  return () => { createdListeners.delete(fn); };
}

export function useCreateRow(boardId: string, parentRowId?: string) {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: async (body: { values: Record<string, any>; group_id?: string | null; position?: number; preset_id?: string }) => {
      checkItemSize(qc, null, body.values);
      return parentRowId ? api.post<Row>(`/rows/${parentRowId}/subitems`, body) : api.post<Row>(`/boards/${boardId}/rows`, body);
    },
    onSuccess: (row) => {
      insertRow(qc, row);
      refetchOrderedLists(qc, row.board_id);
      if (row.parent_row_id) refreshRow(qc, row.parent_row_id);
      else for (const fn of createdListeners) fn(row);
    },
    onError: (e) => toast.error("Couldn't create item", e),
  });
}

/** A board's schema and rows, and every subitem list (they embed the subitems board). All boards without an id. */
export const boardDataKeys = (boardId?: string): QueryKey[] =>
  boardId ? [["board", boardId], ["rows", boardId], ["subitems"]] : [["board"], ["rows"], ["subitems"]];

export function invalidateBoardData(qc: QueryClient, boardId?: string) {
  for (const queryKey of boardDataKeys(boardId)) qc.invalidateQueries({ queryKey });
}

export interface ApiActionOptions<T> {
  /** Toast title when `fn` throws; the error's message becomes the description. */
  failed: string;
  /** Info toast on success. */
  ok?: string | ((result: T) => string);
  /** Queries to refetch afterwards, whether `fn` succeeded or not (a failed write may still have changed something). */
  invalidate?: QueryKey[];
}

/** `run(fn, opts)`: await an API call, toast its outcome, refresh queries. Resolves to `fn`'s result, or undefined
 *  when it failed; it never rejects, so event handlers can call it bare. */
export function useApiAction() {
  const qc = useQueryClient();
  const toast = useToast();
  return useCallback(async <T,>(fn: () => Promise<T>, { failed, ok, invalidate = [] }: ApiActionOptions<T>): Promise<T | undefined> => {
    try {
      const result = await fn();
      if (ok) toast.info(typeof ok === "function" ? ok(result) : ok);
      return result;
    } catch (e) {
      toast.error(failed, e);
      return undefined;
    } finally {
      for (const queryKey of invalidate) qc.invalidateQueries({ queryKey });
    }
  }, [qc, toast]);
}

/** Set the caller's own width and/or auto-fit for columns (`[field id, change]` each; widths are each person's own, so
 *  nobody else's table changes), then refresh the boards and subitem tables showing them. */
export const setOwnWidths = (run: ReturnType<typeof useApiAction>, changes: (readonly [string, { width?: number; fit_width?: boolean }])[]) =>
  run(() => Promise.all(changes.map(([id, body]) => api.put(`/fields/${id}/width`, body))),
    { failed: "Couldn't change the column width", invalidate: [["board"], ["subitems"]] });

let appearanceSaves: Promise<unknown> = Promise.resolve();

/** Save the color mode and schemes: the ["me"] cache changes at once (AppShell repaints from it), then the PUT runs
 *  after any earlier one so the server keeps the last choice. A failure puts the previous value back. */
export function useSaveAppearance() {
  const qc = useQueryClient();
  const toast = useToast();
  return useCallback((next: Appearance) => {
    const body = toStored(next);
    const prev = qc.getQueryData<Me>(["me"])?.appearance;
    qc.setQueryData<Me>(["me"], (m) => m && { ...m, appearance: body });
    appearanceSaves = appearanceSaves.then(() => api.put("/me/appearance", body)).catch((e) => {
      qc.setQueryData<Me>(["me"], (m) => m && { ...m, appearance: prev });
      toast.error("Couldn't save appearance", e);
    });
    return appearanceSaves;
  }, [qc, toast]);
}

/** `value`, once it has stopped changing for `ms`. */
export function useDebounced<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const t = window.setTimeout(() => setSettled(value), ms);
    return () => window.clearTimeout(t);
  }, [value, ms]);
  return settled;
}

/** `value` as what it drives should see it: a change `typing(applied, value)` calls typing applies once `value` has kept
 *  still for `ms`; any other change applies at once. `key` identifies the value (it may be a new object each render). */
export function useSettled<T>(value: T, key: string, typing: (applied: T, next: T) => boolean, ms = 250): T {
  const [applied, setApplied] = useState({ key, value });
  const wait = key !== applied.key && typing(applied.value, value);
  useEffect(() => {
    if (key === applied.key) return;
    const t = window.setTimeout(() => setApplied({ key, value }), wait ? ms : 0);
    return () => window.clearTimeout(t);
  }, [key, wait]); // eslint-disable-line react-hooks/exhaustive-deps
  return wait ? applied.value : value;
}

/** Debounced `save(...args)`: each call replaces the pending one, which runs `ms` later, on `flush()`, or when the
 *  component unmounts, so a change made just before leaving isn't lost. A pending call keeps the `save` it was
 *  made with (and so the view, board or workspace that `save` closes over). */
export function useDebouncedSave<A extends unknown[]>(save: (...args: A) => unknown, ms: number) {
  const pending = useRef<{ timer: number; run: () => void } | null>(null);
  const flush = useCallback(() => {
    const p = pending.current;
    if (!p) return;
    pending.current = null;
    window.clearTimeout(p.timer);
    p.run();
  }, []);
  useEffect(() => flush, [flush]);
  const schedule = (...args: A) => {
    if (pending.current) window.clearTimeout(pending.current.timer);
    pending.current = { timer: window.setTimeout(flush, ms), run: () => save(...args) };
  };
  /** Whether a call waits for its time. */
  const waiting = () => !!pending.current;
  return Object.assign(schedule, { flush, waiting });
}
