/** Row history (services/activity.py). */
import type { Ctx } from "../ctx";
import { nowIso } from "../db/sql";
import type { Change } from "../fields";
import type { Activity, Row } from "../models";
import type { Actor } from "./actor";

export interface LogOpts {
  change?: Change | null;
  fieldId?: string | null;
  fieldName?: string | null;
  old?: unknown;
  new?: unknown;
  oldText?: string | null;
  newText?: string | null;
  meta?: Record<string, unknown> | null;
}

/** `meta` key of an entry: which texts (`old`, `new`) equal their value and are not stored twice (`withTexts`). */
const SAME_TEXT = "text_is_value";
/** Saves of the same column by the same actor within this time of the item's last entry merge into that entry: it keeps
 *  its old value and takes the new one. Scripts, syncs and typing that save a column again and again then use one of
 *  the item's kept edits (`retention.row_activity.count`), and the history writes one row instead of many. */
export const MERGE_MS = 5 * 60_000;

/** An entry's texts, each stored once when it equals its value. Values are kept whole: history cuts nothing. */
function stored(old: unknown, nw: unknown, oldText: string | null, newText: string | null, meta: Record<string, unknown> | null) {
  const same: string[] = [];
  if (oldText && oldText === old) {
    same.push("old");
    oldText = null;
  }
  if (newText && newText === nw) {
    same.push("new");
    newText = null;
  }
  const { [SAME_TEXT]: _was, ...rest } = meta ?? {};
  return { old_value: old ?? null, new_value: nw ?? null, old_text: oldText || null, new_text: newText || null, meta: same.length ? { ...rest, [SAME_TEXT]: same } : rest };
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export function log(ctx: Ctx, row: Row, actor: Actor, action: string, o: LogOpts = {}): void {
  let { fieldId = null, fieldName = null, old = null, new: nw = null, oldText = null, newText = null, meta = null } = o;
  if (o.change) {
    const c = o.change;
    fieldId = c.field.id;
    fieldName = c.field.name;
    old = c.old;
    nw = c.new;
    oldText = c.oldText;
    newText = c.newText;
    meta = { ...(c.meta ?? {}), field_type: c.field.type, ...(meta ?? {}) };
  }
  const now = nowIso();
  if (action === "updated" && fieldId && merge(ctx, row, actor, fieldId, nw, newText, meta, now)) return;
  ctx.db.insert("row_activity", {
    row_id: row.id, board_id: row.board_id, actor_type: actor.type, actor_id: actor.user_id, actor_label: actor.label,
    action, field_id: fieldId, field_name: fieldName, ...stored(old, nw, oldText, newText, meta), created_at: now,
  });
}

/** Merge a change into the item's last entry when that entry is a change of the same column by the same actor made
 *  within MERGE_MS. A change back to the entry's old value deletes the entry: nothing changed. True when merged. */
function merge(ctx: Ctx, row: Row, actor: Actor, fieldId: string, nw: unknown, newText: string | null,
  meta: Record<string, unknown> | null, now: string): boolean {
  const last = ctx.db.one<Activity>("row_activity", "SELECT * FROM row_activity WHERE row_id = ? ORDER BY id DESC LIMIT 1", row.id);
  if (!last || last.action !== "updated" || last.field_id !== fieldId || last.actor_type !== actor.type
    || (last.actor_id ?? null) !== (actor.user_id ?? null) || (last.actor_label ?? null) !== (actor.label ?? null)
    || Date.parse(now) - Date.parse(last.created_at) > MERGE_MS) return false;
  const was = withTexts(last);
  if (sameJson(was.old_value, nw)) {
    ctx.db.run("DELETE FROM row_activity WHERE id = ?", last.id);
    return true;
  }
  const { truncated: _cut, ...lastMeta } = (was.meta ?? {}) as Record<string, unknown>;
  ctx.db.update("row_activity", { ...stored(was.old_value, nw, was.old_text, newText, { ...lastMeta, ...(meta ?? {}) }), created_at: now }, "id = ?", last.id);
  return true;
}

/** A stored entry with both texts back (`log` keeps a text that equals its value only once) and its own `meta` keys
 *  removed. Every reader of `old_text` and `new_text` must read the entry through this. */
export function withTexts(a: Activity): Activity {
  const { [SAME_TEXT]: same, ...meta } = (a.meta ?? {}) as Record<string, unknown>;
  if (!Array.isArray(same)) return a;
  return {
    ...a,
    meta,
    old_text: same.includes("old") && typeof a.old_value === "string" ? a.old_value : a.old_text,
    new_text: same.includes("new") && typeof a.new_value === "string" ? a.new_value : a.new_text,
  };
}
