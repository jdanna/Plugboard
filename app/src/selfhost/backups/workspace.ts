/** One whole workspace restored from a self-hosted server's snapshot: in place, or as a copy beside it. It reads the
 *  snapshot's tables (`db/`, src/backups/tables.ts), not the JSON files, so it brings back everything the workspace
 *  held: pages, items, comments, activity, members and their access, automations, hooks, connections, file records.
 *
 *  What belongs to a workspace is not a list kept here. A row belongs to it when a chain of `ON DELETE CASCADE`
 *  references leads from the row to the workspace (the user table aside), which is also what deleting the workspace
 *  removes. A new table that hangs off a workspace this way is restored with no change here.
 *
 *  In place: the workspace is deleted with all that hangs off it, then the snapshot's rows go in. As a copy: the rows
 *  get new ids (every id of the workspace, wherever one is written: columns, values, settings), items get new
 *  numbers, and what must be one of a kind stays out (COPY_SKIP), with what names it (`leaveOutOfCopy`).
 *
 *  A reference to something that is gone now (an account deleted since) is emptied, or its row left out, as the
 *  reference's own delete rule says. All of it is one transaction. */
import { forgetKept } from "../../kept";
import { dropBoardCache } from "../../boardCache/index";
import { wakeWorkspace } from "../../integrations/wake";
import { remapUuids } from "../../backups/restore";
import { failRun, patchRun, progressOf } from "../../backups/runs";
import { findSnapshot } from "../../backups/sources";
import { type TableDump, dataTables, decode, rowidAlias, tableColumns } from "../../backups/tables";
import type { ArchiveReader } from "../../backups/archive";
import type { Ctx } from "../../ctx";
import { nowIso, uuid } from "../../db/sql";
import { registerJob } from "../../jobs";
import { type Actor, actor as makeActor } from "../../services/actor";
import { KEPT_QUIET, invalidateBoards } from "../../services/computed";
import { checkDbRoom } from "../../services/entitlements";
import { WORKSPACE_RESTORED, domainEvent, publish } from "../../services/events";
import { r2Key } from "../../storage";
import { destination, destinationSources } from "./destinations";
import { takeSnapshot } from "./runner";
import { readDump } from "./server";

export const RESTORE_WORKSPACE_JOB = "restore_workspace";

type Rec = Record<string, unknown>;
type Dump = { info: TableDump; rows: Map<string, Rec[]> };

/** Not copied: what is one of a kind (keys, tokens, addresses, sign-ins to other services) and the logs of what ran. */
const COPY_SKIP = new Set(["board_cache", "board_change", "api_key", "invite", "public_link", "inbound_hook", "integration_connection", "integration_usage", "external_record", "webhook_delivery", "automation_run", "notification"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface WorkspaceRestoreResult {
  workspace_id: string;
  name: string;
  copy: boolean;
  snapshot_time?: string;
  rows: number;
  /** Rows left out, or references emptied, because what they point at is gone. */
  dropped: number;
  /** Stored files of the workspace: [key in the snapshot, key now]. The caller puts back the ones the bucket lacks. */
  files: [string, string][];
}

const UUIDS = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const parsed = (v: unknown): Rec => {
  if (v && typeof v === "object") return { ...(v as Rec) };
  try {
    const o = JSON.parse(String(v ?? "{}"));
    return o && typeof o === "object" && !Array.isArray(o) ? o : {};
  } catch {
    return {};
  }
};
const namesAny = (values: unknown[], ids: Set<string>) => values.some((v) => (typeof v === "string" ? v : JSON.stringify(v ?? null)).match(UUIDS)?.some((u) => ids.has(u.toLowerCase())));

/** A copy leaves out what is one of a kind (COPY_SKIP). Before the ids are mapped, nothing may still name such a row, or
 *  the copy would keep the original workspace's connection (rule: workspaces stay isolated). The same rules as
 *  Import → Another workspace (services/workspaceImport/source.ts `copiedField`):
 *  - a column loses its connection (`connection_id` null) and the connected storage of its new files (`storage`);
 *  - an automation that names a row left out is left out;
 *  - a file kept in a connected service (`remote`) is left out, and the items no longer list it.
 *  Returns the rows to copy and how many rows it left out besides COPY_SKIP. */
function leaveOutOfCopy(input: Map<string, Rec[]>): { rows: Map<string, Rec[]>; left: number } {
  const rows = new Map(input);
  const skipped = new Set<string>();
  for (const t of COPY_SKIP) {
    for (const r of rows.get(t) ?? []) if (typeof r.id === "string" && UUID.test(r.id)) skipped.add(r.id.toLowerCase());
    rows.delete(t);
  }
  let left = 0;
  const remote = new Set<string>();
  const files = rows.get("stored_file");
  if (files) {
    rows.set("stored_file", files.filter((f) => {
      if (!f.remote) return true;
      remote.add(String(f.id).toLowerCase());
      left++;
      return false;
    }));
  }
  const fields = rows.get("field");
  if (fields) {
    rows.set("field", fields.map((f) => {
      const cfg = parsed(f.config);
      if (!("connection_id" in cfg) && !("storage" in cfg)) return f;
      if (cfg.connection_id) cfg.connection_id = null;
      delete cfg.storage;
      return { ...f, config: typeof f.config === "string" ? JSON.stringify(cfg) : cfg };
    }));
  }
  const autos = rows.get("automation");
  if (autos) {
    const gone = new Set([...skipped, ...remote]);
    rows.set("automation", autos.filter((a) => {
      if (!namesAny([a.trigger, a.conditions, a.actions], gone)) return true;
      left++;
      return false;
    }));
  }
  const items = rows.get("row");
  if (items && remote.size) {
    rows.set("row", items.map((r) => {
      const data = parsed(r.data);
      let changed = false;
      for (const [k, v] of Object.entries(data)) {
        if (!Array.isArray(v)) continue;
        const kept = v.filter((x) => !(x && typeof x === "object" && typeof (x as Rec).id === "string" && remote.has(String((x as Rec).id).toLowerCase())));
        if (kept.length !== v.length) {
          data[k] = kept;
          changed = true;
        }
      }
      return changed ? { ...r, data: typeof r.data === "string" ? JSON.stringify(data) : data } : r;
    }));
  }
  return { rows, left };
}

interface Fk { id: number; from: string; table: string; to: string | null; on_delete: string }

const fks = (ctx: Ctx, table: string) => ctx.db.raw<Fk & Record<string, never>>(`PRAGMA foreign_key_list("${table}")`) as unknown as Fk[];

/** The rows of the dump that belong to the workspace, by table. */
function owned(ctx: Ctx, dump: Dump, workspaceId: string): Map<string, Rec[]> {
  const ws = (dump.rows.get("workspace") ?? []).find((r) => r.id === workspaceId);
  if (!ws) throw new Error("That workspace is not in this snapshot");
  const mine = new Map<string, Set<Rec>>([["workspace", new Set([ws])]]);
  // The values other rows refer to, by table and column.
  const keys = new Map<string, Set<unknown>>([["workspace.id", new Set([workspaceId])]]);
  const chains = new Map(dump.info.tables.map((t) => [t.name, fks(ctx, t.name).filter((f) => f.on_delete === "CASCADE" && f.table !== "user")]));
  for (let changed = true; changed; ) {
    changed = false;
    for (const t of dump.info.tables) {
      const up = chains.get(t.name) ?? [];
      if (!up.length || t.name === "workspace") continue;
      let set = mine.get(t.name);
      for (const r of dump.rows.get(t.name) ?? []) {
        if (set?.has(r)) continue;
        if (!up.some((f) => r[f.from] != null && keys.get(`${f.table}.${f.to ?? "id"}`)?.has(r[f.from]))) continue;
        if (!set) mine.set(t.name, (set = new Set()));
        set.add(r);
        changed = true;
        // Other rows may refer to any of its columns: note the ones that references name.
        for (const [k, v] of Object.entries(r)) {
          if (v == null || (k !== "id" && !REFERRED.get(ctx)?.has(`${t.name}.${k}`))) continue;
          let ks = keys.get(`${t.name}.${k}`);
          if (!ks) keys.set(`${t.name}.${k}`, (ks = new Set()));
          ks.add(v);
        }
      }
    }
  }
  return new Map(dump.info.tables.filter((t) => mine.has(t.name)).map((t) => [t.name, (dump.rows.get(t.name) ?? []).filter((r) => mine.get(t.name)!.has(r))]));
}

/** `table.column` pairs that some reference points at, read once from the schema. */
const REFERRED = {
  cache: new WeakMap<object, Set<string>>(),
  get(ctx: Ctx): Set<string> {
    let s = this.cache.get(ctx.db);
    if (!s) {
      s = new Set();
      // Only the app's own tables: a Durable Object refuses any statement that names one of the runtime's.
      for (const name of dataTables(ctx.db)) for (const f of fks(ctx, name)) s.add(`${f.table}.${f.to ?? "id"}`);
      this.cache.set(ctx.db, s);
    }
    return s;
  },
};

interface Violation { table: string; rowid: number; fk: Fk }

/** Rows of these tables that refer to something that is not there. Plain queries: a Durable Object does not allow
 *  `PRAGMA foreign_key_check`. */
function violations(ctx: Ctx, tables: Iterable<string>): Violation[] {
  const out: Violation[] = [];
  for (const table of tables) {
    for (const fk of fks(ctx, table)) {
      const to = fk.to ?? "id";
      for (const r of ctx.db.raw<{ rowid: number }>(`SELECT c.rowid AS rowid FROM "${table}" c WHERE c."${fk.from}" IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM "${fk.table}" p WHERE p."${to}" = c."${fk.from}")`)) out.push({ table, rowid: r.rowid, fk });
    }
  }
  return out;
}
const mark = (v: Violation) => `${v.table}:${v.rowid}:${v.fk.id}`;

/** Replace the workspace, or add a copy of it. Synchronous: call it once, it is one transaction. */
export function applyWorkspace(ctx: Ctx, who: Actor, dump: Dump, workspaceId: string, mode: "copy" | "replace", opts: { name?: string } = {}): WorkspaceRestoreResult {
  const db = ctx.db;
  const restored = db.tx(() => {
    let rows = owned(ctx, dump, workspaceId);
    let targetId = workspaceId;
    const fileKeys = new Map<string, string>(); // file id in the snapshot → its key there
    for (const f of rows.get("stored_file") ?? []) if (!f.remote) fileKeys.set(String(f.id), String(f.storage_key));
    const idMap = new Map<string, string>();
    let left = 0; // rows a copy leaves out because they name what it does not copy
    if (mode === "copy") {
      checkDbRoom(ctx); // a copy adds a whole workspace
      const cut = leaveOutOfCopy(rows);
      rows = cut.rows;
      left = cut.left;
      for (const list of rows.values()) for (const r of list) if (typeof r.id === "string" && UUID.test(r.id)) idMap.set(r.id.toLowerCase(), uuid());
      rows = new Map([...rows].map(([t, list]) => [t, remapUuids(list, idMap)]));
      targetId = idMap.get(workspaceId.toLowerCase())!;
      const ws = rows.get("workspace")![0];
      ws.name = (opts.name || "").trim().slice(0, 200) || `${ws.name} (restored ${nowIso().slice(0, 10)})`;
      for (const a of rows.get("automation") ?? []) a.enabled = 0;
      for (const h of rows.get("webhook_subscription") ?? []) h.enabled = 0;
    }
    const touched = [...rows.keys()];
    const known = new Set(violations(ctx, touched).map(mark));
    db.run("PRAGMA defer_foreign_keys = ON");
    if (mode === "replace") {
      db.run("DELETE FROM workspace WHERE id = ?", workspaceId);
      if (db.value("SELECT 1 FROM board WHERE workspace_id = ? LIMIT 1", workspaceId)) throw new Error("The workspace's pages were not removed: this database does not enforce references");
    }
    db.setMeta(KEPT_QUIET, true);
    let loaded = 0;
    for (const [table, list] of rows) {
      const cols = tableColumns(db, table);
      if (!cols.length) continue;
      const alias = rowidAlias(cols);
      const pk = alias ? cols.find((c) => c.pk)!.name : null;
      // A numbered log gets new numbers: the ones in the snapshot may be taken since.
      const names = cols.map((c) => c.name).filter((n) => n !== pk || table === "sqlite_sequence");
      const sql = `INSERT OR IGNORE INTO "${table}" (${names.map((n) => `"${n}"`).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`;
      for (const r of list) {
        // An item's number is one of a kind: a copy's items get new ones, and so does an item whose number is taken since.
        if (table === "row") {
          const taken = (n: unknown) => Boolean(db.value('SELECT 1 FROM "row" WHERE number = ?', n as number));
          if (mode === "copy") r.number = db.next("row_number");
          while (taken(r.number)) r.number = db.next("row_number");
        }
        // A column added since the snapshot takes its default: leave it out of this row's insert.
        const have = names.filter((n) => n in r);
        const q = have.length === names.length ? sql : `INSERT OR IGNORE INTO "${table}" (${have.map((n) => `"${n}"`).join(", ")}) VALUES (${have.map(() => "?").join(", ")})`;
        loaded += db.run(q, ...have.map((n) => decode(r[n]))) ? 1 : 0;
      }
    }
    // What points at something that is gone: empty the reference, or drop the row, as its delete rule says.
    let dropped = 0;
    for (let round = 0; round < 50; round++) {
      const bad = violations(ctx, touched).filter((v) => !known.has(mark(v)));
      if (!bad.length) break;
      for (const v of bad) {
        const fk = v.fk;
        const col = tableColumns(db, v.table).find((c) => c.name === fk.from);
        if (col && fk.on_delete === "SET NULL" && !col.notnull) db.run(`UPDATE "${v.table}" SET "${fk.from}" = NULL WHERE rowid = ?`, v.rowid);
        else db.run(`DELETE FROM "${v.table}" WHERE rowid = ?`, v.rowid);
        dropped++;
      }
    }
    if (violations(ctx, touched).some((v) => !known.has(mark(v)))) throw new Error("The workspace's data does not fit this server's data: nothing was changed");
    db.run("DELETE FROM _meta WHERE key = ?", KEPT_QUIET);
    if (!db.value("SELECT 1 FROM workspace WHERE id = ?", targetId)) throw new Error("The workspace could not be written: nothing was changed");

    // Whoever restores a copy is its admin.
    if (mode === "copy" && who.user_id) {
      if (!db.run("UPDATE workspace_member SET role = 'admin', restricted = 0 WHERE workspace_id = ? AND user_id = ?", targetId, who.user_id)) {
        db.insert("workspace_member", { id: uuid(), workspace_id: targetId, user_id: who.user_id, role: "admin", restricted: false, created_at: nowIso() });
      }
    }
    const boardIds = db.raw<{ id: string }>("SELECT id FROM board WHERE workspace_id = ?", targetId).map((b) => b.id);
    invalidateBoards(ctx, boardIds);
    // Copies of boards (src/boardCache/) that came with the snapshot name objects of another past.
    dropBoardCache(ctx, boardIds);
    // The connections that came back, or that the workspace's columns and automations use again (`wake.ts`).
    wakeWorkspace(ctx, targetId);
    publish(ctx, domainEvent({ type: WORKSPACE_RESTORED, workspace_id: targetId, actor: who, data: {}, visibility: true }));
    const origin = new Map([...idMap].map(([from, to]) => [to, from]));
    const files: [string, string][] = db.raw<{ id: string; storage_key: string }>("SELECT id, storage_key FROM stored_file WHERE workspace_id = ? AND remote IS NULL", targetId)
      .flatMap((f) => {
        const from = mode === "copy" ? origin.get(f.id) : f.id;
        const key = from ? fileKeys.get(from) : undefined;
        return key ? [[key, f.storage_key] as [string, string]] : [];
      });
    return { workspace_id: targetId, name: String(db.value("SELECT name FROM workspace WHERE id = ?", targetId)), copy: mode === "copy", rows: loaded, dropped: dropped + left, files };
  });
  // The answers kept in memory (a public page's version and search text) belong to the data before.
  forgetKept(db);
  return restored;
}

/** Put back the files the bucket lacks: from the object the snapshot's record names (a copy has new keys), else from
 *  the snapshot itself when it holds files. */
export async function putFiles(ctx: Ctx, archive: ArchiveReader, workspaceId: string, files: [string, string][], say: (text: string) => void): Promise<{ restored: number; missing: number }> {
  const listed = (await archive.json<{ storage_key: string; content_type: string | null; path: string | null }[]>(`workspaces/${workspaceId}/files.json`)) ?? [];
  const inArchive = new Map(listed.map((f) => [f.storage_key, f]));
  let restored = 0;
  let missing = 0;
  for (const [from, to] of files) {
    if (await ctx.env.FILES.head(r2Key(ctx, to))) continue;
    const entry = inArchive.get(from);
    let data: ArrayBuffer | Uint8Array | null = null;
    let type = entry?.content_type || "application/octet-stream";
    if (from !== to) {
      const obj = await ctx.env.FILES.get(r2Key(ctx, from));
      if (obj) {
        data = await obj.arrayBuffer();
        type = obj.httpMetadata?.contentType || type;
      }
    }
    if (!data && entry?.path) data = await archive.read(entry.path);
    if (!data) {
      missing++;
      continue;
    }
    await ctx.env.FILES.put(r2Key(ctx, to), data, { httpMetadata: { contentType: type } });
    if (++restored % 10 === 0) say(`Putting files back (${restored})`);
  }
  return { restored, missing };
}

registerJob(RESTORE_WORKSPACE_JOB, async (ctx, payload) => {
  const id = Number(payload.run_id);
  const run = patchRun(ctx, id, { status: "running", started_at: nowIso(), progress: "Reading the snapshot" });
  if (!run) return;
  const say = progressOf(ctx, id);
  try {
    const p = run.params as { destination_id: string; snapshot_id: string; workspace_id: string; mode: "copy" | "replace"; name: string | null; backup_first: boolean };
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
    patchRun(ctx, id, { progress: "Restoring the workspace" });
    const who = makeActor({ type: "user", user_id: run.requested_by, label: run.requested_label ?? "" });
    const { files, ...result } = applyWorkspace(ctx, who, dump, p.workspace_id, p.mode, { name: p.name ?? undefined });
    patchRun(ctx, id, { progress: "Putting files back" });
    const put = await putFiles(ctx, archive, p.workspace_id, files, say);
    patchRun(ctx, id, { status: "done", progress: null, finished_at: nowIso(),
      result: { ...result, snapshot_time: archive.manifest.created_at, files_restored: put.restored, files_missing: put.missing, backup_first: before } });
  } catch (e) {
    failRun(ctx, id, e);
  }
});
