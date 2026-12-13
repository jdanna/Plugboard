/** A self-hosted server's snapshot: a full export of the installation (src/backups/export.ts, the files included when the
 *  settings say so), written to the files bucket and then copied to each destination that is on. After the copy the
 *  destination's old snapshots go (settings.ts `keep`), and the local file is deleted.
 *
 *  A run (src/backups/runs.ts, kind `backup`) that the job below carries out. One destination that fails does not stop
 *  the others; the run then fails and names each failure, and the owners get an email. */
import { DOWNLOAD_HOURS, keysOf } from "../../backups/downloads";
import { EXPORTS, INDEX_SUFFIX, deleteExport, failedBoardNames, partSizeFor, writeFullExport } from "../../backups/export";
import { type Run, active, addRun, patchRun, progressOf, runs } from "../../backups/runs";
import { STAMP } from "../../backups/sources";
import type { Ctx } from "../../ctx";
import { nowIso } from "../../db/sql";
import { registerJob, registerPass } from "../../jobs";
import { enqueue } from "../../services/events";
import { superadminIds } from "../../services/instance";
import * as mail from "../../services/mail";
import { r2Key } from "../../storage";
import { type Destination, type Tag, destinations, patchDestination, storeOf } from "./destinations";
import type { WritableStore } from "./s3";
import { due, keep, nextRun, setState, settings, state } from "./settings";

export const SNAPSHOT_JOB = "selfhost_snapshot";
export const SNAPSHOT_FOLDER = "exports/snapshots/";
/** The copies of single boards made before a restore in place (api/routes/restores.ts) stay in the files bucket. */
const LOCAL_RESTORE_FOLDER = "exports/restore/";

/** Queue a snapshot. Call it inside a `ctx.db.tx`. */
export function queueSnapshot(ctx: Ctx, o: { trigger: Tag; by?: { id: string; name?: string | null; email?: string | null } | null; destinationIds?: string[] | null }): Run {
  const run = addRun(ctx, { kind: "backup", trigger: o.trigger, by: o.by ?? null, params: { destination_ids: o.destinationIds ?? null } });
  enqueue(ctx, SNAPSHOT_JOB, { run_id: run.id }, { maxAttempts: 1 });
  return run;
}

export const snapshotBusy = (ctx: Ctx): boolean => runs(ctx).some((r) => r.kind === "backup" && active(r));

/** Copy an object of the files bucket to a store, a part at a time. */
async function copyOut(ctx: Ctx, key: string, size: number, store: WritableStore, to: string, say: (text: string) => void): Promise<void> {
  // The part size follows the archive's size, so the upload stays below the store's 10,000 parts. Too large an archive
  // is refused before the upload starts.
  const part = partSizeFor(size);
  const up = await store.upload(to);
  try {
    for (let at = 0; at < size; at += part) {
      const obj = await ctx.env.FILES.get(r2Key(ctx, key), { range: { offset: at, length: Math.min(part, size - at) } });
      if (!obj) throw new Error("The snapshot was removed while it was copied");
      await up.part(new Uint8Array(await obj.arrayBuffer()));
      say(`${Math.min(100, Math.round(((at + part) / size) * 100))}%`);
    }
    await up.finish();
  } catch (e) {
    await up.abort();
    throw e;
  }
}

interface Held {
  tag: Tag;
  name: string;
  time: string;
  keys: string[];
}

/** The snapshots a destination holds, by folder. */
export async function held(store: WritableStore): Promise<Held[]> {
  const out = new Map<string, Held>();
  for (const tag of ["nightly", "manual", "restore"] as const) {
    for (const o of await store.list(`${tag}/`)) {
      const name = o.key.split("/")[1] ?? "";
      const m = STAMP.exec(name);
      if (!m) continue;
      const id = `${tag}/${name}`;
      if (!out.has(id)) out.set(id, { tag, name, time: `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.000Z`, keys: [] });
      out.get(id)!.keys.push(o.key);
    }
  }
  return [...out.values()];
}

/** Delete what the settings no longer keep. Returns how many snapshots stay. */
async function prune(ctx: Ctx, store: WritableStore): Promise<number> {
  const s = settings(ctx);
  const all = await held(store);
  const regular = all.filter((h) => h.tag !== "restore");
  const kept = keep(regular.map((h) => ({ id: `${h.tag}/${h.name}`, time: h.time })), s);
  const cutoff = new Date(Date.now() - s.pre_restore_days * 86_400_000).toISOString();
  const gone = all.filter((h) => (h.tag === "restore" ? h.time < cutoff : !kept.has(`${h.tag}/${h.name}`)));
  for (const h of gone) await store.delete(h.keys);
  return all.length - gone.length;
}

/** Local files that no run needs any more:
 *  - the copies made before a board restore, past their time;
 *  - a download's folder (`exports/<stamp>-<id>/`) that no run names, when its newest object is older than a download
 *    is kept and one hour. A server that stopped in the middle of a download leaves such a folder.
 *  The folders of other kinds (`snapshots/`, `restore/`, `nightly/`) are not download folders: their names do not start
 *  with a time. */
export async function pruneLocal(ctx: Ctx): Promise<void> {
  const cutoff = Date.now() - settings(ctx).pre_restore_days * 86_400_000;
  const prefix = r2Key(ctx, LOCAL_RESTORE_FOLDER);
  const listed = await ctx.env.FILES.list({ prefix, limit: 1000 });
  const old = listed.objects.filter((o) => o.uploaded.getTime() < cutoff).map((o) => o.key);
  if (old.length) await ctx.env.FILES.delete(old);

  const exportsKey = r2Key(ctx, EXPORTS);
  const named = new Set(runs(ctx).flatMap((r) => keysOf(r)).map((k) => r2Key(ctx, k)));
  const folders = new Map<string, { keys: string[]; newest: number; named: boolean }>();
  let cursor: string | undefined;
  do {
    const page = await ctx.env.FILES.list({ prefix: exportsKey, cursor, limit: 1000 });
    for (const o of page.objects) {
      const rest = o.key.slice(exportsKey.length);
      const slash = rest.indexOf("/");
      if (slash < 0 || !STAMP.test(rest.slice(0, slash))) continue;
      const folder = rest.slice(0, slash);
      const f = folders.get(folder) ?? { keys: [], newest: 0, named: false };
      f.keys.push(o.key);
      f.newest = Math.max(f.newest, o.uploaded.getTime());
      if (named.has(o.key)) f.named = true;
      folders.set(folder, f);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  const stale = Date.now() - (DOWNLOAD_HOURS + 1) * 3_600_000;
  const gone = [...folders.values()].filter((f) => !f.named && f.newest < stale).flatMap((f) => f.keys);
  for (let i = 0; i < gone.length; i += 1000) await ctx.env.FILES.delete(gone.slice(i, i + 1000));
}

/** Delete what an earlier snapshot left in the files bucket: its run stopped before it deleted its local copy (a
 *  restart, an error). Only one snapshot runs at a time, so nothing under the folder is in use. */
async function clearSnapshots(ctx: Ctx): Promise<void> {
  const prefix = r2Key(ctx, SNAPSHOT_FOLDER);
  let listed;
  do {
    listed = await ctx.env.FILES.list({ prefix, limit: 1000 });
    if (listed.objects.length) await ctx.env.FILES.delete(listed.objects.map((o) => o.key));
  } while (listed.truncated && listed.objects.length);
}

function alert(ctx: Ctx, failures: Record<string, string>): void {
  const owners = [...superadminIds(ctx, { active: true })];
  if (!owners.length || !mail.configured(ctx)) return;
  const emails = ctx.db.raw<{ email: string }>('SELECT email FROM "user" WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(owners)).map((u) => u.email);
  const [text, html] = mail.render(ctx, {
    heading: "A backup failed",
    lines: [...Object.entries(failures).map(([name, error]) => `${name}: ${error}`), "The server tries again at the next scheduled time."],
    button: ["Open Backups", `${ctx.tenant.origin}/settings/server/backups`],
  });
  for (const to of emails) mail.queue(ctx, to, "Plugboard: a backup failed", text, html);
}

export interface SnapshotOutcome {
  result: Record<string, unknown>;
  /** By destination name (or "This server"): what went wrong. Empty when every copy was written. */
  failures: Record<string, string>;
}

/** Write a snapshot and copy it to the destinations (`wanted`: these; otherwise every one that is on). */
export async function takeSnapshot(ctx: Ctx, tag: Tag, wanted: string[] | null, say: (text: string) => void): Promise<SnapshotOutcome> {
  const targets: Destination[] = destinations(ctx).filter((d) => (wanted?.length ? wanted.includes(d.id) : d.enabled));
  const failures: Record<string, string> = {};
  const outcome: Record<string, { name: string; ok: boolean; added?: number; error?: string }> = {};
  let local: string | null = null;
  let result: Record<string, unknown> = {};
  try {
    if (!targets.length) throw new Error("No destination is on: add one, or turn one on");
    await clearSnapshots(ctx);
    const s = settings(ctx);
    const out = await writeFullExport(ctx, { includeFiles: s.include_files, tables: true, folder: SNAPSHOT_FOLDER, progress: say });
    local = out.key;
    const name = out.folderKey.slice(SNAPSHOT_FOLDER.length); // "<stamp>-<id>/"
    const index = await (await ctx.env.FILES.get(r2Key(ctx, out.key + INDEX_SUFFIX)))?.text();
    const failed = failedBoardNames(ctx, out);
    result = { snapshot: name.replace(/\/$/, ""), size: out.bytes, include_files: s.include_files, workspaces: (out.manifest.workspaces as unknown[]).length,
      // The page shows `warnings` under the run: a board that could not be written is not in the snapshot.
      ...(failed.length ? { failed_boards: failed, warnings: [`${failed.length === 1 ? "One board" : `${failed.length} boards`} could not be written, so the snapshot lacks ${failed.length === 1 ? "it" : "them"}: ${failed.slice(0, 5).map((b) => `“${b.name}”`).join(", ")}${failed.length > 5 ? " and others" : ""}.`] } : {}) };
    for (const d of targets) {
      let store: WritableStore | null = null;
      try {
        store = await storeOf(ctx, d);
        const to = `${tag}/${name}${out.filename}`;
        await copyOut(ctx, out.key, out.bytes, store, to, (pct) => say(`Copying to ${d.name}: ${pct}`));
        // The index goes last, as in the files bucket: an archive without one is still whole.
        if (index) await store.put(to + INDEX_SUFFIX, index, "application/json");
        const left = await prune(ctx, store);
        patchDestination(ctx, d.id, { last_ok_at: nowIso(), last_error: null, snapshots: left });
        outcome[d.id] = { name: d.name, ok: true, added: out.bytes };
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        failures[d.name] = message;
        outcome[d.id] = { name: d.name, ok: false, error: message };
        patchDestination(ctx, d.id, { last_error: message });
      } finally {
        await Promise.resolve(store?.close?.()).catch(() => undefined);
      }
    }
  } catch (e) {
    failures["This server"] = e instanceof Error ? e.message : String(e);
  }
  if (local) await deleteExport(ctx, local).catch(() => undefined);
  await pruneLocal(ctx).catch(() => undefined);
  if (!Object.keys(failures).length) setState(ctx, { last_success_at: nowIso() });
  return { result: { ...result, destinations: outcome }, failures };
}

registerJob(SNAPSHOT_JOB, async (ctx, payload) => {
  const id = Number(payload.run_id);
  const run = patchRun(ctx, id, { status: "running", started_at: nowIso(), progress: "Starting" });
  if (!run) return;
  const tag = (["nightly", "manual", "restore"].includes(run.trigger) ? run.trigger : "manual") as Tag;
  const { result, failures } = await takeSnapshot(ctx, tag, run.params.destination_ids as string[] | null, progressOf(ctx, id));
  if (Object.keys(failures).length) {
    patchRun(ctx, id, { status: "failed", progress: null, finished_at: nowIso(), result,
      error: Object.entries(failures).map(([name, error]) => `${name}: ${error}`).join("; ").slice(0, 2000) });
    ctx.db.tx(() => alert(ctx, failures));
  } else {
    patchRun(ctx, id, { status: "done", progress: null, finished_at: nowIso(), result });
  }
}, { restartable: true });

// The nightly snapshot: queued once a day from the time the settings give. The pass says when it is next due, so the
// server does not wake to look.
registerPass({
  name: "selfhost_backup",
  everySeconds: 3600,
  due: (ctx) => {
    if (!destinations(ctx).some((d) => d.enabled)) return null;
    return nextRun(settings(ctx), state(ctx), new Date())?.getTime() ?? null;
  },
  run: (ctx) => {
    const s = settings(ctx);
    const now = new Date();
    if (!due(s, state(ctx), now) || !destinations(ctx).some((d) => d.enabled)) return;
    ctx.db.tx(() => {
      setState(ctx, { scheduled_for: new Intl.DateTimeFormat("en-CA", { timeZone: s.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now) });
      if (!runs(ctx).some((r) => r.kind === "backup" && r.trigger === "nightly" && active(r))) queueSnapshot(ctx, { trigger: "nightly" });
    });
  },
});
