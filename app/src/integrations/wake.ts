/** The next sync of a connection that starts to be used, brought to now. The integrations pass gives a connection that
 *  nothing uses a sync once a day only (sync.ts `duePass`, `unused`); a new use must not wait for it. A path that adds a
 *  record column or an enabled automation, or brings back a board that holds them, calls one of these in its
 *  transaction. Only database statements: services import this module, so it imports no service. */
import type { Ctx } from "../ctx";
import { ids, nowIso } from "../db/sql";

/** The workspace's connections that `text` names (a column's or an automation's JSON). */
export function wakeNamed(ctx: Ctx, workspaceId: string, text: string): void {
  const now = nowIso();
  ctx.db.run(`UPDATE integration_connection SET next_sync_at = ? WHERE workspace_id = ? AND status = 'connected' AND next_sync_at > ?
      AND instr(?, id) > 0`, now, workspaceId, now, text);
}

/** The connections that a column or an enabled automation of these boards (and of their subitems boards) names. */
export function wakeBoards(ctx: Ctx, boardIds: Iterable<string>): void {
  const list = [...new Set(boardIds)];
  if (!list.length) return;
  const now = nowIso();
  ctx.db.run(`UPDATE integration_connection SET next_sync_at = ? WHERE status = 'connected' AND next_sync_at > ? AND id IN (
      SELECT json_extract(f.config, '$.connection_id') FROM field f JOIN board b ON b.id = f.board_id
        WHERE (b.id IN (SELECT value FROM json_each(?)) OR b.parent_board_id IN (SELECT value FROM json_each(?)))
          AND b.workspace_id = integration_connection.workspace_id
      UNION
      SELECT c.id FROM automation a JOIN board b ON b.id = a.board_id JOIN integration_connection c ON c.workspace_id = b.workspace_id
        WHERE a.enabled = 1 AND (b.id IN (SELECT value FROM json_each(?)) OR b.parent_board_id IN (SELECT value FROM json_each(?)))
          AND (instr(a.trigger, c.id) > 0 OR instr(a.actions, c.id) > 0))`, now, now, ids(list), ids(list), ids(list), ids(list));
}

/** Every connection of the workspace (a restore of the whole workspace). */
export function wakeWorkspace(ctx: Ctx, workspaceId: string): void {
  const now = nowIso();
  ctx.db.run("UPDATE integration_connection SET next_sync_at = ? WHERE workspace_id = ? AND status = 'connected' AND next_sync_at > ?",
    now, workspaceId, now);
}
