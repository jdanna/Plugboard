/** Product updates in the bell: entries of the server's changelog, as `update_notice` rows (migration 18). They belong
 *  to no workspace: the inbox lists them next to the notifications (src/api/routes/inbox.ts).
 *
 *  An edition gives the entries and registers the type `UPDATE_KIND` (src/services/notifications.ts `registerType`).
 *  The hosted service reads its changelog when a new build runs (src/saas/changelog.ts). A self-hosted server gives
 *  none, so its table stays empty and its people see no such switch. */
import type { Ctx } from "../ctx";
import { nowIso, uuid } from "../db/sql";
import type { User } from "../models";
import { notifyUser } from "./events";
import { inAppOn } from "./notifications";

/** The kind of an update in the bell, and the key of its switch on Profile → Notifications. */
export const UPDATE_KIND = "plugboard_update";

/** One changelog entry as it is delivered. `at`: when it was released on this server's channel (ISO). */
export interface UpdateEntry {
  id: string;
  title: string;
  body: string;
  at: string;
}

/** The longest title and body that a row keeps. The release gate refuses longer text (scripts/predeploy-lib.mjs). */
export const TITLE_MAX = 120;
export const BODY_MAX = 2000;
/** Update rows older than this are deleted at the next delivery. It is longer than the time in which the hosted
 *  service still delivers an entry (`DELIVER_DAYS` in src/saas/changelog.ts), so a deleted row never comes back. */
export const KEEP_DAYS = 180;

/** Give each entry to every active person who has the switch on and whose account is older than the entry. A person
 *  who has the entry already gets nothing (the unique pair). Synchronous: run it in one `ctx.db.tx`. Returns the
 *  number of new rows. */
export function deliverUpdates(ctx: Ctx, entries: UpdateEntry[], now = Date.now()): number {
  ctx.db.run("DELETE FROM update_notice WHERE created_at < ?", new Date(now - KEEP_DAYS * 86_400_000).toISOString());
  if (!entries.length) return 0;
  const people = ctx.db.raw<Pick<User, "id" | "createdAt">>('SELECT id, createdAt FROM "user"');
  const on = new Set(inAppOn(ctx, people.map((p) => p.id), UPDATE_KIND));
  const told = new Set<string>();
  let added = 0;
  for (const e of entries) {
    const to = people.filter((p) => on.has(p.id) && p.createdAt < e.at).map((p) => p.id);
    if (!to.length) continue;
    const title = e.title.slice(0, TITLE_MAX), body = e.body.slice(0, BODY_MAX);
    for (const u of to) {
      // A person who has the entry already: the unique pair ignores the row.
      if (!ctx.db.run("INSERT OR IGNORE INTO update_notice (id, user_id, entry_id, title, body, created_at, read_at) VALUES (?, ?, ?, ?, ?, ?, NULL)",
        uuid(), u, e.id, title, body, e.at || nowIso())) continue;
      told.add(u);
      added++;
    }
  }
  for (const u of told) notifyUser(ctx, u);
  return added;
}
