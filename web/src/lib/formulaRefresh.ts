/** Live updates for the answers of formula tiles (widgets/FormulaTiles.tsx, keys `["formulas", workspace, request]`).
 *  The server computes an answer over a whole board, so an answer is asked for again at most once in `GAP_MS`, however
 *  many items change. A change anywhere in the workspace counts: a column can read another board (a lookup, a rollup). */
import type { Query, QueryClient } from "@tanstack/react-query";

export const GAP_MS = 5000;

const last = new WeakMap<Query, number>();
const waiting = new WeakMap<Query, ReturnType<typeof setTimeout>>();

/** Mark the answers of a workspace (without one: all answers) as out of date, now or when `GAP_MS` since their last
 *  mark are over. `now`: for tests. */
export function formulasChanged(qc: QueryClient, workspaceId?: string | null, now = Date.now()): void {
  for (const q of qc.getQueryCache().findAll({ queryKey: workspaceId ? ["formulas", workspaceId] : ["formulas"] })) {
    if (waiting.has(q)) continue;
    const run = () => {
      waiting.delete(q);
      last.set(q, Date.now());
      void qc.invalidateQueries({ queryKey: q.queryKey, exact: true });
    };
    const wait = (last.get(q) ?? -GAP_MS) + GAP_MS - now;
    if (wait <= 0) run();
    else waiting.set(q, setTimeout(run, wait));
  }
}
