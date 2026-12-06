/** Row history (services/activity.py). */
import type { Ctx } from "../ctx";
import { nowIso } from "../db/sql";
import type { Change } from "../fields";
import type { Row } from "../models";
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
  ctx.db.insert("row_activity", {
    row_id: row.id, board_id: row.board_id, actor_type: actor.type, actor_id: actor.user_id, actor_label: actor.label,
    action, field_id: fieldId, field_name: fieldName, old_value: old ?? null, new_value: nw ?? null,
    old_text: oldText || null, new_text: newText || null, meta: meta ?? {}, created_at: nowIso(),
  });
}
