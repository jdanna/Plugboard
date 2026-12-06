/** Ordering by float `position`: new items go after the last one (fractional inserts happen on the client). */
import type { Ctx } from "../ctx";

/** One past the highest position in `table` among rows matching `where` (1 when there are none). */
export function nextPosition(ctx: Ctx, table: string, where: string, ...params: unknown[]): number {
  return Number(ctx.db.value(`SELECT coalesce(max(position), 0) FROM "${table}" WHERE ${where}`, ...(params as never[])) ?? 0) + 1;
}

/** The highest position anyone gave anything in the workspace's sidebar (0 for none). */
export function lastNavPosition(ctx: Ctx, workspaceId: string): number {
  return Number(ctx.db.value("SELECT coalesce(max(position), 0) FROM nav_position WHERE workspace_id = ?", workspaceId) ?? 0);
}

/** Folders and pages share the sidebar's order, so a new one goes after the last of any of them. */
export function nextNavPosition(ctx: Ctx, workspaceId: string): number {
  return Math.max(
    ...["board", "notebook", "pane", "board_folder"].map((t) => nextPosition(ctx, t, "workspace_id = ?", workspaceId)),
    lastNavPosition(ctx, workspaceId) + 1,
  );
}
