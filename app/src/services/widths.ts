/** Column widths are each person's own (services/widths.py). A column's `width` and `fit_width` are its default (set when
 *  it's made, or by a PATCH through the API); resizing or fitting it in the table writes the caller's `field_width` row,
 *  which overrides either for them alone. Serialized columns carry the caller's values, so clients read
 *  `width`/`fit_width` as before. */
import type { Ctx } from "../ctx";
import { ids } from "../db/sql";
import type { Field } from "../models";
import type { Actor } from "./actor";
import { Invalid } from "./errors";

export const MIN_WIDTH = 60;
export const MAX_WIDTH = 800;

type FieldWidth = { field_id: string; width: number | null; fit_width: boolean | null };

/** Put the caller's own widths into serialized columns (in place). Without a signed-in user (public links, system
 *  actors) the defaults stay. */
export function apply(ctx: Ctx, act: Actor | null | undefined, ...lists: Iterable<Record<string, any>>[]): void {
  if (!act?.user_id) return;
  const fields = lists.flatMap((ds) => [...ds]);
  if (!fields.length) return;
  const rows = ctx.db.all<FieldWidth>("field_width",
    "SELECT field_id, width, fit_width FROM field_width WHERE user_id = ? AND field_id IN (SELECT value FROM json_each(?))",
    act.user_id, ids(new Set(fields.map((d) => String(d.id)))));
  const own = new Map(rows.map((w) => [w.field_id, w]));
  for (const d of fields) {
    const w = own.get(String(d.id));
    if (!w) continue;
    if (w.width !== null) d.width = w.width;
    if (w.fit_width !== null) d.fit_width = w.fit_width;
  }
}

/** Set the caller's width and/or auto-fit for a column (the keys given; the other keeps what it was). */
export function place(ctx: Ctx, act: Actor, f: Field, values: { width?: number | null; fit_width?: boolean | null }): void {
  if (!act.user_id) throw new Invalid("Column widths need a signed-in user");
  const set: Record<string, number | boolean | null> = {};
  if ("width" in values && values.width !== undefined) {
    set.width = values.width === null ? null : Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.trunc(values.width)));
  }
  if ("fit_width" in values && values.fit_width !== undefined) set.fit_width = values.fit_width;
  const keys = Object.keys(set);
  if (!keys.length) return;
  ctx.db.run(
    `INSERT INTO field_width (user_id, field_id, ${keys.join(", ")}) VALUES (?, ?, ${keys.map(() => "?").join(", ")})
     ON CONFLICT(user_id, field_id) DO UPDATE SET ${keys.map((k) => `${k} = excluded.${k}`).join(", ")}`,
    act.user_id, f.id, ...keys.map((k) => set[k]));
}
