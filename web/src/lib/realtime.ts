import { QueryClient, type Query } from "@tanstack/react-query";
import { formulasChanged } from "./formulaRefresh";
import { CLIENT_ID, api } from "./api";
import { isComputed, linksBoards } from "../fields/types";
import { eventType, eventTypesKnown } from "./events";
import { ensureMeta, insertRow, keepPending, mergeServerRow, pendingEdits, refetchBoardLists, refetchOrderedLists, removeRow, subitemsOf } from "./hooks";
import { onShownWorkspace, shownWorkspaceId } from "./storage";
import type { Board, EventTypeMeta, Me, NotebookRefs, Row, RowsPage } from "./types";

/** `to`: sent to this user only (their notifications changed), with no workspace, board or row.
 *  `o`: the client id of the tab whose request caused the message. The server sends it only to that tab, so a message
 *  with `o` equal to `CLIENT_ID` is the result of this tab's own request. A message of a job has no `o`.
 *  `own` is set here, not by the server: how many messages of this tab's own requests the entry stands for. It is 0 when
 *  one of the messages with the same event, board and row came from somewhere else. */
interface Msg { t: string; w: string; b: string | null; r: string | null; u: string | null; to?: string; o?: string; own?: number }

/** The mutation key of `useUpdateRow` (hooks.ts `UPDATE_ROW`). realtime.test.ts checks that the two agree. */
export const UPDATE_ROW_KEY = "update-row";
/** After the answer to a row edit, a live message of the same edit can still count as covered for this long. */
const OWN_EDIT_MS = 5_000;

/** One `useUpdateRow` edit of this tab. `settled`: when its answer came and was merged into the caches; null before. */
interface OwnEdit { id: number; rowId: string; settled: number | null }

/** The events that one `PATCH /rows/{id}` of `useUpdateRow` gives for the edited row itself: the row changed (values or
 *  group), or only its position did. Every other event is handled in full, also when this tab caused it. */
export function rowEditEvent(ev: EventTypeMeta): boolean {
  return (ev.row === "patch" || ev.row === "place") && !ev.comments && !ev.subitems && !ev.trash && !ev.structural && !ev.bulk;
}

/** The row edits of this tab (`useUpdateRow`), read from the mutation cache. `covers(rowId, n)` answers if `n` live
 *  messages about a row are the results of `n` of these edits, and uses the edits up. Each edit covers one message. For
 *  such a message the tab does not fetch the row again: `useUpdateRow` writes the edit into the caches at once, and its
 *  `onSuccess` merges the server's answer (the same row that the fetch would give) and refetches the row's activity.
 *  An edit that failed covers nothing. An edit that is still on its way covers a message, because its answer follows. */
export function ownRowEdits(qc: QueryClient): { covers: (rowId: string, n?: number) => boolean; stop: () => void } {
  let edits: OwnEdit[] = [];
  const stop = qc.getMutationCache().subscribe((e) => {
    if (e.mutation?.options.mutationKey?.[0] !== UPDATE_ROW_KEY) return;
    const id = e.mutation.mutationId;
    // A mutation that leaves the cache before its answer came can cover nothing.
    if (e.type === "removed") edits = edits.filter((x) => x.id !== id || x.settled !== null);
    if (e.type !== "updated") return;
    const a = e.action;
    if (a.type === "pending") {
      const rowId = (a.variables as { rowId?: string } | undefined)?.rowId;
      if (rowId && !edits.some((x) => x.id === id)) edits.push({ id, rowId, settled: null });
    } else if (a.type === "success") {
      for (const x of edits) if (x.id === id) x.settled = Date.now();
    } else if (a.type === "error") {
      edits = edits.filter((x) => x.id !== id);
    }
  });
  const covers = (rowId: string, n = 1) => {
    const now = Date.now();
    edits = edits.filter((x) => x.settled === null || now - x.settled < OWN_EDIT_MS);
    const mine = edits.filter((x) => x.rowId === rowId).slice(0, n);
    if (n < 1 || mine.length < n) return false;
    edits = edits.filter((x) => !mine.includes(x));
    return true;
  };
  return { covers, stop };
}

/** Per flush and board, the changed rows up to this many are read in one request (`rows/batch`; one row: `GET
 *  /rows/{id}`). More reload the board's lists instead (`reloadLists`). The server's limit of one batch. */
export const MAX_ROW_FETCHES = 100;
/** While changes keep coming, a board's searched, filtered, sorted and limited lists fetch again at most once in this
 *  time: at the first change at once, then once at the end of the time for all changes in it. Each such fetch reads
 *  every item of the board on the server (`rows/order`), once for each tab. */
export const ORDER_GAP_MS = 3_000;
/** A board's whole lists load again after a flush with more than MAX_ROW_FETCHES changed rows at once. While such
 *  flushes keep coming, the next load waits this long, and the wait doubles up to RELOAD_MAX_MS. */
export const RELOAD_FIRST_MS = 2_000;
export const RELOAD_MAX_MS = 10_000;

/** The client sends "ping" this often; the server answers "pong". */
const PING_MS = 25_000;
/** With no message this long after a ping, the connection is taken as dead (half-open: the browser did not notice the
 *  drop), closed, and opened again. */
const PONG_MS = 10_000;
/** After a reconnect, every query refetches after a random delay of up to this long, so the tabs that a deploy dropped
 *  do not all fetch whole boards at the same moment. */
const CATCH_UP_MS = 5_000;

/** The delay before reconnect attempt `n` (1, 2, …): it doubles from 1 s up to 32 s, and each delay is a random point
 *  between half of it and all of it (jitter), so dropped tabs do not all reconnect together. */
export function reconnectDelay(n: number, random: () => number = Math.random): number {
  const full = 500 * 2 ** Math.min(Math.max(n, 1), 6);
  return Math.round(full / 2 + (random() * full) / 2);
}

/** Kinds of query that show a board's content. */
const BOARD_KINDS = new Set(["board", "rows", "order", "subitems", "row", "tally"]);

/** Board queries whose data arrived before `since` (the first open of the live connection) and that are not fetching now:
 *  an edit made between their fetch and the open was not heard, so they fetch again. A query still in flight at the open
 *  is left alone: it would download a big board twice on every page load. */
export function heardTooLate(qc: QueryClient, since: number): Query[] {
  return qc.getQueryCache().getAll().filter((q) => BOARD_KINDS.has(q.queryKey[0] as string) && q.state.dataUpdatedAt > 0
    && q.state.dataUpdatedAt <= since && q.state.fetchStatus !== "fetching");
}

/** Boards the open pages show: the server only sends row and schema events for these (board events always come). */
function shownBoards(qc: QueryClient): string[] {
  const out = new Set<string>();
  for (const q of qc.getQueryCache().getAll()) {
    if (!q.getObserversCount()) continue;
    const [kind, id] = q.queryKey as [string, string | undefined];
    const data = q.state.data as any;
    if ((kind === "rows" || kind === "order" || kind === "board" || kind === "tally") && id) out.add(id);
    if (kind === "board" && data) {
      // Schema changes there refresh this board's copy of their columns.
      if (data.subitems_board) out.add(data.subitems_board.id);
      for (const l of data.linked_boards ?? []) out.add(l.id);
    }
    if (kind === "row" && data?.board_id) out.add(data.board_id);
    if (kind === "subitems" && data?.board) out.add(data.board.id);
    if (kind === "notebook-refs") for (const b of refBoards(data)) out.add(b);
  }
  return [...out].sort();
}

/** Boards an open notebook references (directly, or through a row on them): their changes can retitle its chips. */
function refBoards(refs: NotebookRefs | undefined): string[] {
  return refs ? [...Object.keys(refs.boards), ...Object.values(refs.rows).map((r) => r.board_id)] : [];
}

/** Events that can change what an open notebook's references show: a referenced row changed, a referenced page was
 *  renamed, recolored or removed, or many rows changed on a board one of its rows is on. */
function touchesRefs(refs: NotebookRefs, m: Msg): boolean {
  if (m.r && refs.rows[m.r]) return true;
  if (!m.b) return false;
  const ev = eventType(m.t);
  if (ev.renames && ev.page) {
    const pages: Record<string, Record<string, unknown>> = { board: refs.boards, notebook: refs.notebooks, pane: refs.panes };
    return !!pages[ev.page]?.[m.b];
  }
  return ev.structural && Object.values(refs.rows).some((r) => r.board_id === m.b);
}

/** Ids of rows held by any cached list or detail: only those are worth refetching. */
function cachedRowIds(qc: QueryClient): Set<string> {
  const ids = new Set<string>();
  for (const key of ["rows", "subitems"]) {
    for (const [, page] of qc.getQueriesData<RowsPage>({ queryKey: [key] })) for (const r of page?.rows ?? []) ids.add(r.id);
  }
  for (const [, row] of qc.getQueriesData<Row>({ queryKey: ["row"] })) if (row) ids.add(row.id);
  return ids;
}

/** Cached rows linking to any of `ids` through a Connection (rowId -> boardId): they show those rows' titles and
 *  Reference values, which change with them although no event names the linking rows. */
function linkingRows(qc: QueryClient, ids: Set<string>): Map<string, string> {
  const conns = new Map<string, string[]>();
  for (const [, b] of qc.getQueriesData<Board>({ queryKey: ["board"] })) {
    for (const d of b ? [b, b.subitems_board] : []) if (d) conns.set(d.id, d.fields.filter((f) => linksBoards(f.type)).map((f) => f.id));
  }
  const out = new Map<string, string>();
  const visit = (r: Row | undefined) => {
    const links = (f: string) => r?.values?.[f];
    if (r && conns.get(r.board_id)?.some((f) => Array.isArray(links(f)) && links(f).some((v: { id?: string }) => v?.id && ids.has(v.id)))) {
      out.set(r.id, r.board_id);
    }
  };
  for (const key of ["rows", "subitems"]) for (const [, page] of qc.getQueriesData<RowsPage>({ queryKey: [key] })) page?.rows?.forEach(visit);
  for (const [, row] of qc.getQueriesData<Row>({ queryKey: ["row"] })) visit(row);
  return out;
}

/** Some cached list could show a row of board `b`, so a new or restored row there is worth fetching. */
function showsRowsOf(qc: QueryClient, b: string): boolean {
  return qc.getQueryCache().findAll({ queryKey: ["rows", b] }).length > 0
    || qc.getQueryCache().findAll({ queryKey: ["subitems"], predicate: subitemsOf(b) }).length > 0;
}

/** Events after which a board's lists refetch whole: many rows changed (bulk actions, links, a column's values, a deleted
 *  group's rows moving), or the board was renumbered (`row.reordered` without a row). */
const embeds = (b: string) => (q: Query) => {
  const d = q.state.data as Board | undefined;
  return !!d && (d.subitems_board?.id === b || d.linked_boards?.some((l) => l.id === b));
};

/** One socket of the live feed and what belongs to it. `at`: the path it connects to, or null for none. */
interface Link {
  sock: WebSocket | null;
  at: string | null;
  retry: number;
  /** A later open is a reconnect. */
  opened: boolean;
  /** The board ids last sent as the subscription. */
  sent: string[] | null;
  ping?: number;
  pong?: number;
  reconnect?: number;
}

/** The path of the shown workspace's own socket, or null when the main socket carries its events. The shown workspace
 *  is the one this tab shows (`shownWorkspaceId`), or the first of the list (as layout/AppShell.tsx chooses it). `feeds` of /me names the workspaces
 *  that have a socket of their own; a server that keeps everything in one database gives none. */
export function feedPath(me: Me | undefined, stored: string | null): string | null {
  const feeds = (me as { feeds?: string[] } | undefined)?.feeds;
  if (!feeds?.length) return null;
  const list = me?.workspaces ?? [];
  const shown = (list.find((w) => w.id === stored) ?? list[0])?.id;
  return shown && feeds.includes(shown) ? `/api/ws?w=${shown}&client=${CLIENT_ID}` : null;
}

/** Live updates: the API relays Postgres NOTIFY messages over a WebSocket. We batch
 *  incoming events and invalidate the affected React Query caches. */
export function connectRealtime(qc: QueryClient): () => void {
  let closed = false;
  let timer: number | undefined;
  let subTimer: number | undefined;
  // The main socket, for everything this server sends. `feed`: the socket of the shown workspace, when the server keeps
  // that workspace's data apart and names it in `feeds` of /me (the hosted service). A self-hosted server names none.
  const main: Link = { sock: null, at: `/api/ws?client=${CLIENT_ID}`, retry: 0, opened: false, sent: null };
  const feed: Link = { sock: null, at: null, retry: 0, opened: false, sent: null };
  const links = [main, feed];
  const pending = new Map<string, Msg>();
  let deadline: number | undefined; // when the batch being gathered flushes at the latest
  const ownEdits = ownRowEdits(qc);

  const subscribeOn = (l: Link) => {
    if (l.sock?.readyState !== 1) return;
    const boards = shownBoards(qc);
    if (l.sent && boards.join() === l.sent.join()) return;
    l.sock.send(JSON.stringify({ subscribe: boards }));
    l.sent = boards;
  };
  const sendSubscription = () => links.forEach(subscribeOn);
  // A newly shown board subscribes at once, so its events aren't missed while it loads; dropping boards can wait.
  const resubscribe = () => {
    window.clearTimeout(subTimer);
    const boards = shownBoards(qc);
    if (links.some((l) => l.sent && boards.some((b) => !l.sent!.includes(b)))) sendSubscription();
    else subTimer = window.setTimeout(sendSubscription, 2000);
  };
  // Cache events come in bursts (a page mounting, a flush setting many lists): look at the cache once per burst.
  let queued = false;
  const unwatch = qc.getQueryCache().subscribe((e) => {
    if (queued || !(e.type === "observerAdded" || e.type === "observerRemoved" || e.type === "removed"
      || (e.type === "updated" && e.action.type === "success"))) return;
    queued = true;
    queueMicrotask(() => { queued = false; resubscribe(); follow(); });
  });

  const refetchLists = (b: string) => refetchBoardLists(qc, b);

  // Per board: when its ordered lists last fetched again, and the fetch that waits for the end of ORDER_GAP_MS.
  const orders = new Map<string, { at: number; timer?: number }>();
  const refetchOrdered = (b: string) => {
    const now = Date.now();
    const o = orders.get(b);
    if (!o || now - o.at >= ORDER_GAP_MS) {
      orders.set(b, { at: now });
      return refetchOrderedLists(qc, b);
    }
    if (o.timer !== undefined) return;
    o.timer = window.setTimeout(() => {
      o.timer = undefined;
      o.at = Date.now();
      refetchOrderedLists(qc, b);
    }, o.at + ORDER_GAP_MS - now);
  };

  // Per board: when its whole lists last loaded again after too many changed rows, the wait before the next load, and
  // the load that waits.
  const reloads = new Map<string, { at: number; gap: number; timer?: number }>();
  const reloadLists = (b: string) => {
    const now = Date.now();
    const r = reloads.get(b);
    // The first time, or after a quiet time: at once.
    if (!r || now - r.at >= r.gap + RELOAD_MAX_MS) {
      reloads.set(b, { at: now, gap: RELOAD_FIRST_MS });
      return refetchLists(b);
    }
    if (r.timer !== undefined) return;
    r.timer = window.setTimeout(() => {
      r.timer = undefined;
      r.at = Date.now();
      r.gap = Math.min(r.gap * 2, RELOAD_MAX_MS);
      refetchLists(b);
    }, Math.max(0, r.at + r.gap - now));
  };

  /** A board's schema changed by columns being added or removed: once it has refetched, refetch the lists too if a new
   *  column is one the server fills in (computed values, links) or the board has computed columns (which may have read a
   *  removed one), and drop removed columns' values from cached rows. Boards whose schema isn't cached (subitems boards)
   *  just refetch. */
  const columnsChanged = (b: string) => {
    const before = qc.getQueryData<Board>(["board", b]);
    if (!before) return refetchLists(b);
    const old = new Set(before.fields.map((f) => f.id));
    void qc.invalidateQueries({ queryKey: ["board", b] }).then(() => {
      const after = qc.getQueryData<Board>(["board", b]);
      if (!after) return;
      const ids = new Set(after.fields.map((f) => f.id));
      const added = after.fields.filter((f) => !old.has(f.id));
      if (added.some((f) => isComputed(f.type) || linksBoards(f.type)) || (ids.size < old.size && after.fields.some((f) => isComputed(f.type)))) {
        return refetchLists(b);
      }
      if (ids.size >= old.size) return;
      const strip = (r: Row) => (r.board_id === b ? { ...r, values: Object.fromEntries(Object.entries(r.values).filter(([k]) => ids.has(k))) } : r);
      qc.setQueriesData<RowsPage>({ queryKey: ["rows", b] }, (page) => page && { ...page, rows: page.rows.map(strip) });
    });
  };

  /** A fetched copy of a row that was created, restored or moved: merge it where it is, add it where it's missing. */
  const place = (row: Row) => {
    if (row.deleted) return removeRow(qc, row.id);
    mergeServerRow(qc, row);
    insertRow(qc, row);
  };

  const flush = () => {
    // Events are read through the server's registry (/meta); hold them until it's here.
    if (!eventTypesKnown()) return void ensureMeta(qc).then(flush, () => window.setTimeout(flush, 2000));
    const msgs = [...pending.values()];
    pending.clear();
    // A workspace restored from a backup: anything cached may be stale, so everything refetches.
    if (msgs.some((m) => eventType(m.t).reset)) return void qc.invalidateQueries();
    // The answers of formula tiles: any change of a board's items or columns, at most once in a few seconds.
    for (const w of new Set(msgs.filter((m) => m.b).map((m) => m.w ?? null))) formulasChanged(qc, w);
    const boards = new Set<string>();
    const schema = new Set<string>();
    // Single-row edits: refetch just that row and patch it into the caches (cheap on big boards). New, restored and moved
    // rows are fetched and spliced in; deleted ones taken out. Many-row changes, and lists with search, filters, sort or a
    // limit, refetch the whole list.
    const patchable = new Map<string, string>(); // rowId -> boardId
    const placed = new Map<string, string>(); // rowId -> boardId
    const recount = new Set<string>(); // parent rows whose subitems changed (count, subitem math)
    const structural = new Set<string>();
    const columns = new Set<string>();
    for (const m of msgs) {
      const ev = eventType(m.t);
      if (ev.inbox) {
        qc.invalidateQueries({ queryKey: ["inbox"] });
        continue;
      }
      // This tab's own row edit (`useUpdateRow`): the caches hold the row, or the edit's answer brings it. The row, its
      // activity and its copies in the lists are not fetched again. All the rest still runs: the orders and the
      // filtered lists (the edit can move the row), the rows that link to it, and the notebooks that name it.
      const covered = !!m.own && !!m.r && rowEditEvent(ev) && ownEdits.covers(m.r, m.own);
      if (m.r) {
        if (!covered) {
          qc.invalidateQueries({ queryKey: ["row", m.r] });
          qc.invalidateQueries({ queryKey: ["activity", m.r] });
        }
        if (ev.comments) qc.invalidateQueries({ queryKey: ["comments", m.r] });
        if (ev.subitems) qc.invalidateQueries({ queryKey: ["subitems", m.r] });
      }
      if (ev.trash) qc.invalidateQueries({ queryKey: ["trash", m.w] });
      // Folder changes can move notebooks and panes too.
      if (ev.page === "board" || ev.page === "folder") qc.invalidateQueries({ queryKey: ["boards", m.w] });
      if (ev.page === "folder") for (const k of ["notebooks", "panes"]) qc.invalidateQueries({ queryKey: [k, m.w] });
      // A board or notebook that's renamed, moved, made private or deleted can change which of an open pane's widgets
      // the reader may see; the server filters them, so refetch.
      if (ev.renames && ev.page !== "pane") qc.invalidateQueries({ queryKey: ["pane"] });
      if (ev.page === "notebook" || ev.page === "pane") {
        qc.invalidateQueries({ queryKey: [`${ev.page}s`, m.w] });
        if (m.b) qc.invalidateQueries({ queryKey: [ev.page, m.b] });
        continue;
      }
      if (ev.bulk) {
        // One event for a whole bulk action: refresh open rows of that board instead of fetching each.
        qc.invalidateQueries({ queryKey: ["row"], predicate: (q) => (q.state.data as Row | undefined)?.board_id === m.b });
        qc.invalidateQueries({ queryKey: ["activity"] });
      }
      if (!m.b) continue;
      boards.add(m.b);
      if (ev.schema) schema.add(m.b);
      const placing = ev.row === "create" || ev.row === "place";
      if (covered) continue;
      if (ev.row === "remove" && m.r) removeRow(qc, m.r);
      else if (placing && m.r) placed.set(m.r, m.b);
      else if (ev.row === "patch" && m.r) patchable.set(m.r, m.b);
      else if (ev.structural || placing) structural.add(m.b);  // placing without a row: renumbered
      else if (ev.columns) columns.add(m.b);
      if (ev.subitems && m.r) recount.add(m.r);
    }
    // Rows elsewhere linking to an edited row: refetch them like edits of their own.
    const edited = new Set(msgs.filter((m) => m.r && eventType(m.t).linking).map((m) => m.r!));
    const dependents = edited.size ? linkingRows(qc, edited) : new Map<string, string>();
    for (const [rowId, b] of dependents) {
      if (patchable.has(rowId) || boards.has(b)) continue;
      patchable.set(rowId, b);
      boards.add(b);
    }
    for (const b of boards) {
      if (structural.has(b)) refetchLists(b);
      // A page (home widgets) depends on order too: an edit can move a row into or out of it.
      else refetchOrdered(b);
    }
    for (const b of columns) if (!structural.has(b)) columnsChanged(b);
    const cached = cachedRowIds(qc);
    const created = new Set(msgs.filter((m) => m.r && eventType(m.t).row === "create").map((m) => m.r!));
    const fetches: [string, string, boolean][] = [
      // A new row this client already holds is its own (from the create's response): nothing to fetch.
      ...[...placed].filter(([r, b]) => !structural.has(b) && showsRowsOf(qc, b) && !(created.has(r) && cached.has(r)))
        .map(([r, b]): [string, string, boolean] => [r, b, true]),
      ...[...patchable].filter(([r, b]) => !structural.has(b) && !placed.has(r) && cached.has(r)).map(([r, b]): [string, string, boolean] => [r, b, false]),
    ];
    const apply = (row: Row, rowId: string, isPlaced: boolean) => (isPlaced ? place(row)
      : mergeServerRow(qc, row, (r) => ({
        subitem_count: recount.has(rowId) ? row.subitem_count : r.subitem_count,
        // This tab's own edits of the row that are still on their way stay on screen.
        ...keepPending(r, row, pendingEdits(qc, rowId)),
      })));
    const byBoard = new Map<string, [string, boolean][]>();
    for (const [rowId, b, isPlaced] of fetches) byBoard.set(b, [...(byBoard.get(b) ?? []), [rowId, isPlaced]]);
    for (const [b, list] of byBoard) {
      if (list.length > MAX_ROW_FETCHES) {
        reloadLists(b);
      } else if (list.length === 1) {
        const [[rowId, isPlaced]] = list;
        api.get<Row>(`/rows/${rowId}?format=values`)
          .then((row) => apply(row, rowId, isPlaced))
          // A row this reader can't see (a view-restricted member) isn't theirs to show.
          .catch((e) => !(isPlaced && e?.status === 404) && refetchLists(b));
      } else {
        // The rows of one board in one request: one request for each tab, not one for each row.
        api.post<{ rows: Row[] }>(`/boards/${b}/rows/batch`, { ids: list.map(([rowId]) => rowId), format: "values" })
          .then(({ rows }) => {
            const got = new Map(rows.map((r) => [r.id, r]));
            let missing = false;
            for (const [rowId, isPlaced] of list) {
              const row = got.get(rowId);
              if (row) apply(row, rowId, isPlaced);
              // A row this reader can't see is left out of the answer: a new one isn't theirs to show.
              else if (!isPlaced) missing = true;
            }
            if (missing) refetchLists(b);
          })
          .catch(() => refetchLists(b));
      }
    }
    for (const b of schema) {
      if (columns.has(b)) continue; // columnsChanged refetches it
      qc.invalidateQueries({ queryKey: ["board", b] });
      qc.invalidateQueries({ queryKey: ["board"], predicate: embeds(b) });
      // Subitem tables read their board (its settings, presets) from the subitems list.
      qc.invalidateQueries({ queryKey: ["subitems"], predicate: subitemsOf(b) });
    }
    for (const b of columns) qc.invalidateQueries({ queryKey: ["board"], predicate: embeds(b) });
    // Automations' text names columns by id, sent as their names now (a renamed column, its own board's or a linked one's).
    if (schema.size || columns.size) qc.invalidateQueries({ queryKey: ["automations"] });
    // Open notebooks show titles of the rows and pages they reference; their text refetches only on their own events.
    qc.invalidateQueries({ queryKey: ["notebook-refs"], predicate: (q) => {
      const refs = q.state.data as NotebookRefs | undefined;
      return !!refs && msgs.some((m) => touchesRefs(refs, m));
    } });
  };

  const flushBatch = () => {
    deadline = undefined;
    flush();
  };

  let catchUp: number | undefined;

  /** Forget a link's socket: no more of its events, and its timers stop. */
  const drop = (l: Link) => {
    const sock = l.sock;
    window.clearInterval(l.ping);
    window.clearTimeout(l.pong);
    l.sock = null;
    if (!sock) return;
    sock.onopen = sock.onmessage = sock.onclose = null;
    try {
      sock.close();
    } catch {
      /* already closed */
    }
  };
  const retryLater = (l: Link) => {
    if (closed) return;
    l.retry = Math.min(l.retry + 1, 6);
    window.clearTimeout(l.reconnect);
    l.reconnect = window.setTimeout(() => connect(l), reconnectDelay(l.retry));
  };

  const connect = (l: Link) => {
    if (!l.at) return;
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const sock = new WebSocket(`${proto}://${location.host}${l.at}`);
    l.sock = sock;
    sock.onopen = () => {
      if (l.opened) {
        // Back after a drop (sleep, a deploy, a network change): whatever happened meanwhile wasn't heard, so everything
        // shown refetches, /meta included (the server may have been updated). Boards and rows rely on this: they don't
        // refetch on tab focus (lib/hooks.ts). A random delay spreads the tabs' refetches.
        window.clearTimeout(catchUp);
        catchUp = window.setTimeout(() => void qc.invalidateQueries(), Math.random() * CATCH_UP_MS);
      } else {
        // The first open: what the page fetched before it may have missed edits made in between.
        for (const q of heardTooLate(qc, Date.now())) void qc.invalidateQueries({ queryKey: q.queryKey, exact: true });
      }
      l.opened = true;
      l.retry = 0;
      l.sent = null;
      subscribeOn(l);
      window.clearInterval(l.ping);
      l.ping = window.setInterval(() => {
        if (sock.readyState !== 1) return;
        sock.send("ping");
        window.clearTimeout(l.pong);
        l.pong = window.setTimeout(() => {
          drop(l);
          retryLater(l);
        }, PONG_MS);
      }, PING_MS);
    };
    sock.onmessage = (e) => {
      // Any message shows the connection is alive.
      window.clearTimeout(l.pong);
      if (e.data === "pong") return;
      try {
        const m = JSON.parse(e.data) as Msg;
        const key = `${m.t}:${m.b}:${m.r}`;
        // One entry stands for every message with the same key. It counts as this tab's own only if all of them are.
        const before = pending.get(key);
        m.own = m.o === CLIENT_ID && (!before || before.own! > 0) ? (before?.own ?? 0) + 1 : 0;
        pending.set(key, m);
        // Each event waits for a quiet 120 ms to join the batch, but a steady stream still flushes every 500 ms.
        deadline ??= Date.now() + 500;
        window.clearTimeout(timer);
        timer = window.setTimeout(flushBatch, Math.max(0, Math.min(120, deadline - Date.now())));
      } catch {
        /* ignore */
      }
    };
    sock.onclose = () => {
      drop(l);
      retryLater(l);
    };
  };

  /** Keep the second socket on the workspace that the page shows. Called after each burst of cache events: a change of
   *  workspace and a new /me both cause one. */
  function follow() {
    if (closed) return;
    const want = feedPath(qc.getQueryData<Me>(["me"]), shownWorkspaceId());
    if (want === feed.at) return;
    drop(feed);
    window.clearTimeout(feed.reconnect);
    feed.at = want;
    feed.retry = 0;
    feed.opened = false;
    feed.sent = null;
    connect(feed);
  }

  connect(main);
  follow();
  const unfollow = onShownWorkspace(follow);
  return () => {
    closed = true;
    unwatch();
    unfollow();
    ownEdits.stop();
    window.clearTimeout(subTimer);
    window.clearTimeout(catchUp);
    window.clearTimeout(timer);
    for (const o of orders.values()) window.clearTimeout(o.timer);
    for (const r of reloads.values()) window.clearTimeout(r.timer);
    for (const l of links) {
      window.clearTimeout(l.reconnect);
      drop(l);
    }
  };
}
