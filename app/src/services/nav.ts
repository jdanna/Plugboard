/** The sidebar's order is each person's own (services/nav.py). Folders, what's in them and who sees what are the
 *  workspace's; where a folder or page sits among its neighbors is per user (`nav_position`), falling back to the item's own
 *  `position` (its place when made, or before order was per person) until they drag it. Lists of pages and folders return
 *  the caller's positions. */
import type { Ctx } from "../ctx";
import { ids } from "../db/sql";
import type { Actor } from "./actor";

export const KINDS = ["board", "notebook", "pane", "folder"] as const;
export type NavKind = (typeof KINDS)[number];
/** Kind → the table that holds the item's shared default position. */
export const NAV_TABLES: Record<NavKind, string> = { board: "board", notebook: "notebook", pane: "pane", folder: "board_folder" };

/** The caller's positions in the workspace by item id (none without a signed-in user). */
export function mine(ctx: Ctx, workspaceId: string, act: Actor): Record<string, number> {
  if (!act.user_id) return {};
  const rows = ctx.db.raw<{ item_id: string; position: number }>(
    "SELECT item_id, position FROM nav_position WHERE user_id = ? AND workspace_id = ?", act.user_id, workspaceId);
  return Object.fromEntries(rows.map((r) => [r.item_id, r.position]));
}

/** Serialized items with the caller's positions, sorted by them (stable: ties keep the order they came in). */
export function ordered<T extends Record<string, any>>(items: T[], positions: Record<string, number>): T[] {
  for (const d of items) if (d.id in positions) (d as Record<string, any>).position = positions[d.id];
  return items.map((d, i) => [d, i] as const).sort((a, b) => a[0].position - b[0].position || a[1] - b[1]).map(([d]) => d);
}

/** One serialized item with the caller's position. */
export function own<T extends Record<string, any>>(ctx: Ctx, act: Actor, item: T): T {
  if (act.user_id) {
    const pos = ctx.db.value<number>("SELECT position FROM nav_position WHERE user_id = ? AND item_id = ?", act.user_id, item.id);
    if (pos !== undefined && pos !== null) (item as Record<string, any>).position = pos;
  }
  return item;
}

/** Put a folder or page at `position` in the caller's sidebar. Without a signed-in user (system actors) the shared
 *  default moves instead. */
export function place(ctx: Ctx, act: Actor, kind: NavKind, item: { id: string; workspace_id: string; position: number }, position: number): void {
  if (!act.user_id) {
    item.position = position;
    ctx.db.run(`UPDATE ${NAV_TABLES[kind]} SET position = ? WHERE id = ?`, position, item.id);
    if (kind === "board") ctx.info.delete(`board:${item.id}`);
    return;
  }
  ctx.db.run(
    `INSERT INTO nav_position (user_id, item_id, workspace_id, kind, position) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id, item_id) DO UPDATE SET position = excluded.position`,
    act.user_id, item.id, item.workspace_id, kind, position);
}

/** The highest position anyone gave anything in the workspace (0 for none), so new items go after all of them. */
export function last(ctx: Ctx, workspaceId: string): number {
  return Number(ctx.db.value("SELECT coalesce(max(position), 0) FROM nav_position WHERE workspace_id = ?", workspaceId) ?? 0);
}

/** Everyone's positions for deleted folders or purged pages. */
export function forget(ctx: Ctx, itemIds: Iterable<string>): void {
  const keys = [...itemIds].map(String);
  if (keys.length) ctx.db.run("DELETE FROM nav_position WHERE item_id IN (SELECT value FROM json_each(?))", ids(keys));
}
