/** After this tab makes an item that the board page's filters or search leave out, a notice says why, so it doesn't look
 *  lost. OK only closes it: the view stays as it is. The server judges it (`POST /rows/{id}/hidden-by`), as the row query would. */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Modal } from "../components/ui/primitives";
import { api, ApiError } from "../lib/api";
import { onItemCreated } from "../lib/hooks";
import type { Board, Filter, HiddenBy, Row } from "../lib/types";
import { timeZone } from "../lib/util";
import { useFilterText } from "./filterText";
import { activeFilters } from "./Toolbar";

/** What hides an item: the search, the filters (failing filters per "or" group), or the caller's access to the board. */
interface Why { row: Row; search: string; filters: Filter[]; clauses: number[][]; access: boolean }

/** `filters` and `search`: what the page's row query sends. Returns the notice to render (null when there's none). */
export function useHiddenItemNotice(board: Board | undefined, filters: Filter[], search: string): ReactNode {
  const [why, setWhy] = useState<Why | null>(null);
  const shown = useRef({ board, filters, search });
  shown.current = { board, filters, search };
  useEffect(() => onItemCreated((row) => {
    const { board, filters, search } = shown.current;
    const q = search.trim();
    if (!board || row.board_id !== board.id || (!activeFilters(filters).length && !q)) return;
    api.post<HiddenBy>(`/rows/${row.id}/hidden-by`, { filters, q: q || undefined, tz: timeZone() })
      .then((r) => r.hidden && setWhy({ row, search: r.search ? q : "", filters, clauses: r.clauses, access: false }))
      // Not even readable by its maker: a grant limited to some views, whose filters it doesn't match.
      .catch((e) => e instanceof ApiError && e.status === 404 && setWhy({ row, search: "", filters, clauses: [], access: true }));
  }), []);
  if (!board || !why) return null;
  return <Notice board={board} why={why} onClose={() => setWhy(null)} />;
}

function Notice({ board, why, onClose }: { board: Board; why: Why; onClose: () => void }) {
  const text = useFilterText(board);
  const name = why.row.title?.trim() || "The new item";
  const failing = (clause: number[]) => clause.map((i, n) => <span key={i}>{n ? ", nor " : ""}<b>{text.one(why.filters[i])}</b></span>);
  return (
    <Modal open onOpenChange={(o) => !o && onClose()} title={`${name} isn't shown in this view`}
      description="The item was created, but this view leaves it out:"
      footer={<button className="btn primary" onClick={onClose} autoFocus>OK</button>}>
      <ul className="hidden-item-why">
        {why.access && <li>You see only the items that match the views you were given on this board, and it doesn't match them. A
          workspace admin can change your access.</li>}
        {why.search && <li>It doesn't contain the search text “{why.search}”.</li>}
        {why.clauses.length === 1 && why.clauses[0].map((i) => <li key={i}>It doesn't match the filter <b>{text.one(why.filters[i])}</b>.</li>)}
        {why.clauses.length > 1 && (
          <li>It matches none of the filter's “or” groups:
            <ul>{why.clauses.map((c, n) => <li key={n}>Group {n + 1}: it doesn't match {failing(c)}</li>)}</ul>
          </li>
        )}
      </ul>
      {!why.access && <p className="hint">{why.search && why.clauses.length ? "Clear the search and change the filters to see it."
        : why.search ? "Clear the search to see it." : "Change the filters to see it."}</p>}
    </Modal>
  );
}
