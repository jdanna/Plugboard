import { Navigate, useParams, useSearchParams } from "react-router";
import { Spinner } from "../components/ui/primitives";
import { useBoard, useRow } from "../lib/hooks";

/** /rows/:id → open the row on its board (subitems open on the parent board), keeping `rowtab` and `comment` (the bell's
 *  links to a comment). */
export function RowRedirect() {
  const { rowId } = useParams();
  const [params] = useSearchParams();
  const row = useRow(rowId);
  const board = useBoard(row.data?.board_id);
  if (row.error) return <div className="page"><div className="page-inner"><div className="empty">Item not found.</div></div></div>;
  if (!row.data || !board.data) return <div className="page"><div className="page-inner"><Spinner /></div></div>;
  const target = board.data.kind === "subitems" ? board.data.parent_board_id : board.data.id;
  const keep = new URLSearchParams({ row: row.data.id });
  for (const k of ["rowtab", "comment"]) if (params.get(k)) keep.set(k, params.get(k)!);
  return <Navigate to={`/boards/${target}?${keep}`} replace />;
}
