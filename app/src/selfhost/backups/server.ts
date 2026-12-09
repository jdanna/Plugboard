/** A restore of the whole self-hosted server from a snapshot: every workspace, account and setting goes back to the
 *  snapshot's moment. The snapshot's tables (`db/`, src/backups/tables.ts) are read into memory, then replace the
 *  database in one transaction: the server is never half restored, and a restore that fails changes nothing.
 *
 *  What stays as it is here: the backup destinations, settings and runs (`_meta` keys `backup_…`) and the server's own
 *  record. Everyone is signed out. Waiting jobs of the snapshot are dropped: they belong to its moment.
 *  After the load, a file that the bucket lacks comes back from the snapshot, when the snapshot holds files. */
import { forgetAllCopies } from "../../boardCache/index";
import type { ArchiveReader } from "../../backups/archive";
import { DUMP_INFO, type TableDump, chunkPath, loadTables } from "../../backups/tables";
import { failRun, patchRun, progressOf } from "../../backups/runs";
import { findSnapshot } from "../../backups/sources";
import type { Ctx } from "../../ctx";
import { nowIso } from "../../db/sql";
import { MIGRATIONS } from "../../db/schema";
import { registerJob } from "../../jobs";
import { r2Key } from "../../storage";
import { seal, unseal } from "../../integrations/crypto";
import * as audit from "../../services/audit";
import { destination, destinationSources, destinations, patchDestination } from "./destinations";
import { takeSnapshot } from "./runner";

export const RESTORE_SERVER_JOB = "restore_server";

/** The `_meta` keys a restore leaves as they are on this server. */
const keepMeta = (key: string) => key.startsWith("backup_") || key === "tenant" || key.startsWith("live:sub:");

const utf8 = new TextDecoder();

export interface ServerRestoreResult {
  snapshot_time: string;
  workspaces: number;
  rows: number;
  files_restored: number;
  files_missing: number;
}

/** The snapshot's tables, parsed. Awaits: call it before the load. */
export async function readDump(archive: ArchiveReader): Promise<{ info: TableDump; rows: Map<string, Record<string, unknown>[]> }> {
  const info = await archive.json<TableDump>(DUMP_INFO);
  if (!info) throw new Error("This snapshot holds no database: it was made by an older version, or it is a copy of one board");
  const known = Math.max(...MIGRATIONS.map((m) => m.version));
  if (info.schema_version > known) throw new Error("That snapshot comes from a newer version of Plugboard: update this server first");
  const rows = new Map<string, Record<string, unknown>[]>();
  for (const t of info.tables) {
    const list: Record<string, unknown>[] = [];
    for (let n = 0; n < t.chunks; n++) {
      const data = await archive.read(chunkPath(t.name, n));
      if (!data) throw new Error(`The snapshot is not whole: ${chunkPath(t.name, n)} is missing`);
      for (const line of utf8.decode(data).split("\n")) if (line) list.push(JSON.parse(line));
    }
    if (list.length !== t.rows) throw new Error(`The snapshot is not whole: ${t.name} has ${list.length} of ${t.rows} rows`);
    rows.set(t.name, list);
  }
  return { info, rows };
}

/** Replace the database. Synchronous: one transaction. */
export function applyDump(ctx: Ctx, dump: { info: TableDump; rows: Map<string, Record<string, unknown>[]> }): number {
  return ctx.db.tx(() => {
    const loaded = loadTables(ctx.db, dump.info, dump.rows, keepMeta);
    ctx.db.run("DELETE FROM session");
    ctx.db.run("DELETE FROM job");
    forgetAllCopies(ctx.db);
    return loaded;
  });
}

/** Put back the files that the database names and the bucket lacks. */
async function restoreFiles(ctx: Ctx, archive: ArchiveReader, say: (text: string) => void): Promise<{ restored: number; missing: number }> {
  let restored = 0;
  let missing = 0;
  for (const ws of archive.manifest.workspaces) {
    const files = (await archive.json<{ id: string; storage_key: string; content_type: string | null; path: string | null; stored_in: string | null }[]>(`workspaces/${ws.id}/files.json`)) ?? [];
    for (const f of files) {
      if (f.stored_in || !f.storage_key) continue;
      const key = r2Key(ctx, f.storage_key);
      if (await ctx.env.FILES.head(key)) continue;
      const data = f.path ? await archive.read(f.path) : null;
      if (!data) {
        missing++;
        continue;
      }
      await ctx.env.FILES.put(key, data, { httpMetadata: { contentType: f.content_type || "application/octet-stream" } });
      if (++restored % 10 === 0) say(`Putting files back (${restored})`);
    }
  }
  return { restored, missing };
}

registerJob(RESTORE_SERVER_JOB, async (ctx, payload) => {
  const id = Number(payload.run_id);
  const run = patchRun(ctx, id, { status: "running", started_at: nowIso(), progress: "Reading the snapshot" });
  if (!run) return;
  const say = progressOf(ctx, id);
  try {
    const p = run.params as { destination_id: string; snapshot_id: string; backup_first: boolean };
    const sources = destinationSources(ctx, destination(ctx, p.destination_id));
    const found = findSnapshot(sources, p.snapshot_id);
    const archive = found ? await found.source.open(found.name) : null;
    if (!archive) throw new Error("That snapshot is no longer there");
    const dump = await readDump(archive);
    let before: Record<string, unknown> | null = null;
    if (p.backup_first) {
      patchRun(ctx, id, { progress: "Backing up the server as it is now" });
      const taken = await takeSnapshot(ctx, "restore", null, say);
      const failed = Object.entries(taken.failures);
      if (failed.length) throw new Error(`The backup before the restore failed, so nothing was changed. ${failed.map(([name, error]) => `${name}: ${error}`).join("; ")}`);
      before = taken.result;
    }
    patchRun(ctx, id, { progress: "Restoring the database" });
    // The destinations stay, but the dump brings its own secret (`_meta.secret`). Open their secrets with the secret of
    // now and seal them again with the restored one. Else a destination added on a new server cannot be opened.
    const opened: [string, Record<string, any>][] = [];
    for (const d of destinations(ctx)) {
      try {
        opened.push([d.id, await unseal(ctx, d.secrets)]);
      } catch {
        // A destination that cannot be opened now stays as it is.
      }
    }
    const rows = applyDump(ctx, dump);
    ctx.owner.resetAuth();
    // Written after the dump is in: the restored database holds the audit log of the snapshot.
    audit.record(ctx, audit.SYSTEM_ACTOR, "data.server_restored", { kind: "installation", label: archive.manifest.created_at }, { snapshot_time: archive.manifest.created_at });
    for (const [destId, secrets] of opened) patchDestination(ctx, destId, { secrets: await seal(ctx, secrets) });
    // The run list is kept, so this run is still there. Every session is gone: each page asks its user to sign in at its next request.
    patchRun(ctx, id, { progress: "Putting files back" });
    const files = await restoreFiles(ctx, archive, say);
    const result: ServerRestoreResult = { snapshot_time: archive.manifest.created_at, workspaces: archive.manifest.workspaces.length, rows,
      files_restored: files.restored, files_missing: files.missing };
    patchRun(ctx, id, { status: "done", progress: null, finished_at: nowIso(), result: { ...result, backup_first: before } });
  } catch (e) {
    failRun(ctx, id, e);
  }
});
