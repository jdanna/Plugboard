/** Answers that modules keep in memory for each database (a public page's version, its member list, its search text).
 *  Each module registers how it forgets them. `forgetKept` forgets all of them for one database: after its data was
 *  replaced (a restore of the whole server or of a workspace, a move in) or deleted, no kept answer of the old data may
 *  answer again. `TenantDO.stopReads` calls it too. */
import type { Db } from "./db/sql";

const forgetters: ((db: Db) => void)[] = [];

/** Register how a module forgets what it keeps for a database. Call it once, at the module's load. */
export function registerKept(forget: (db: Db) => void): void {
  forgetters.push(forget);
}

/** Forget every kept answer of `db`. */
export function forgetKept(db: Db): void {
  for (const forget of forgetters) forget(db);
}
