/** Where a stored file's bytes are (services/file_storage.py): Plugboard's bucket (`stored_file.remote` NULL), or a
 *  connected service a Files column stores its uploads in (`config.storage`: Dropbox, Google Drive). Everything else about
 *  a file is the same either way (its row in `stored_file`, the values naming it, access, previews, which stay in the
 *  bucket), except that public pages never show or serve a file kept in a service.
 *
 *  A file names the service's account, not a connection (`remote`: `provider`, `account_id`, `entity`, `id`, `path`): any
 *  connection of the workspace to that account reads it, so files outlive a connection removed and made again.
 *
 *  Importing this module sets the hooks services/files.ts (`remoteStorage.put`, `.open`) and services/retention.ts
 *  (`remoteStorage.deletesRemoved`, `.trash`, `.isUnavailable`) leave for it. */
import type { Ctx } from "../ctx";
import { nowIso, uuid } from "../db/sql";
import { fieldType } from "../fields/base";
import { FileField } from "../fields/people";
import { IntegrationError, type Provider } from "../integrations/base";
import * as connections from "../integrations/connections";
import { PROVIDERS } from "../integrations/registry";
import type { Field, IntegrationConnection, StoredFile } from "../models";
import type { Actor } from "./actor";
import { Invalid, NotFound, ServiceError } from "./errors";
import { cleanType, guessType } from "./fileKinds";
import * as files from "./files";
import * as retention from "./retention";

export const MAX_FOLDER = 500;

/** The service holding a file can't be reached through any connection now (removed, or needing a new sign-in). */
export class Unavailable extends ServiceError {
  status = 503;
}

/** The provider's kind of record that is a file Plugboard can upload (`EntitySpec.files` and `uploads`). */
export function fileEntity(provider: Provider | null | undefined): string | null {
  if (!provider) return null;
  return Object.entries(provider.entities).find(([, e]) => e.files && e.uploads)?.[0] ?? null;
}

/** A column's folder as typed (`Clients/Acme`): a path under the connection's upload folder, without empty parts. */
export function cleanFolder(raw: unknown): string {
  // eslint-disable-next-line no-control-regex
  const parts = String(raw ?? "").replaceAll("\\", "/").split("/").map((p) => p.replace(/[\x00-\x1f]/g, "").trim()).filter(Boolean);
  if (parts.some((p) => p === "." || p === "..")) throw new Invalid("A folder name can't be “.” or “..”");
  const folder = parts.join("/");
  if (!folder) throw new Invalid("Name a folder for the column's files");
  if (folder.length > MAX_FOLDER) throw new Invalid(`The folder's path is longer than ${MAX_FOLDER} characters`);
  return folder;
}

/** A Files column's `storage` as saved: a connected service the person may use and write files to, a folder, and
 *  `delete_removed` (off unless asked for): files no item holds any more go to the service's trash. The same one as
 *  before is kept as it is, unchecked, so saving the column for something else never fails over its storage; turning
 *  deletion off needs no check either, turning it on the same as choosing the service. Synchronous (database only). */
export function prepare(ctx: Ctx, workspaceId: string, storage: unknown, old: Record<string, any> | null | undefined,
  actor: Actor | null | undefined, column: string): Record<string, any> {
  if (!storage || typeof storage !== "object" || Array.isArray(storage)) throw new Invalid("Choose where the column keeps its files");
  const st = storage as Record<string, any>;
  const deletes = Boolean(st.delete_removed), deleted = Boolean((old ?? {}).delete_removed);
  if (old && String(st.connection_id ?? "") === String(old.connection_id ?? "") && String(st.folder ?? "") === String(old.folder ?? "")
    && (deletes === deleted || !deletes)) {
    return deletes === deleted ? old : { ...old, delete_removed: false };
  }
  let conn: IntegrationConnection;
  try {
    conn = connections.forWorkspace(ctx, workspaceId, st.connection_id);
  } catch (e) {
    if (!(e instanceof ServiceError)) throw e;
    throw new Invalid("Choose a connected service for the column's files");
  }
  if (actor) connections.checkUsable(ctx, conn, actor);
  const provider = PROVIDERS.get(conn.provider);
  const entity = fileEntity(provider);
  if (!provider || entity === null) throw new Invalid(`${provider ? provider.label : conn.provider} can't keep a column's files`);
  if (conn.status !== "connected") throw new Invalid(`“${conn.name}” needs reconnecting (Settings → Integrations) before it can keep files`);
  connections.checkWritable(conn, `“${column}”`, entity);
  return { connection_id: conn.id, provider: conn.provider, entity, account_id: conn.account_id, folder: cleanFolder(st.folder), delete_removed: deletes };
}

export function storageOf(field: Field | null | undefined): Record<string, any> | null {
  if (!field || !fieldType(field).cls.acceptsUploads) return null;
  const storage = (field.config ?? {}).storage;
  return storage && typeof storage === "object" && !Array.isArray(storage) && storage.provider ? storage : null;
}

/** A connected connection of the workspace to that service account: `preferred` when it is one, else the oldest. */
export function connectionFor(ctx: Ctx, workspaceId: string, provider: string, accountId: unknown, preferred: unknown = null): IntegrationConnection | null {
  const conns = ctx.db.all<IntegrationConnection>("integration_connection",
    "SELECT * FROM integration_connection WHERE workspace_id = ? AND provider = ? AND account_id = ? ORDER BY created_at",
    workspaceId, provider, String(accountId ?? ""));
  const want = String(preferred ?? "");
  const ordered = [...conns.filter((c) => c.id === want), ...conns.filter((c) => c.id !== want)];
  return ordered.find((c) => c.status === "connected") ?? null;
}

function unavailable(label: string): Unavailable {
  return new Unavailable(`No connection to the ${label} account that keeps this file: reconnect it in Settings → Integrations`);
}

/** Where a Files column's uploads go: a connection, its kind of file record, and the column's folder. */
export interface Target {
  conn: IntegrationConnection;
  entity: string;
  folder: string;
  fieldId: string;
}

/** Where uploads into `field` go: null for Plugboard's bucket. Refused (with why) when its service can't take them now. */
export function target(ctx: Ctx, workspaceId: string, field: Field | null | undefined): Target | null {
  const storage = storageOf(field);
  if (!storage || !field) return null;
  const provider = PROVIDERS.get(String(storage.provider));
  const label = provider ? provider.label : String(storage.provider);
  const conn = connectionFor(ctx, workspaceId, String(storage.provider), storage.account_id, storage.connection_id);
  if (!conn || !provider) {
    throw new Invalid(`“${field.name}” keeps its files in ${label}, but no connection to that account works now: reconnect it in ` +
      "Settings → Integrations, or keep the column's files in Plugboard");
  }
  connections.requirePlan(ctx, conn.provider); // no upload to a paused connection; its files still open (`serveRemote`)
  const entity = String(storage.entity || fileEntity(provider) || "");
  connections.checkWritable(conn, `“${field.name}”`, entity);
  return { conn, entity, folder: String(storage.folder ?? ""), fieldId: field.id };
}

/** The file sent to the column's service and its record, not yet in the database (as `files.putFile`). */
export async function put(ctx: Ctx, t: Target, actor: Actor, workspaceId: string, upload: files.Upload): Promise<StoredFile> {
  const id = uuid();
  const name = files.safeName(upload.name);
  const ctype = cleanType(upload.type) || guessType(name) || "application/octet-stream";
  const provider = PROVIDERS.get(t.conn.provider)!;
  const blob = upload.body instanceof Blob ? upload.body : new Blob([upload.body as ArrayBuffer]);
  const rec = await provider.upload(await connections.api(ctx, t.conn), t.entity, blob, name, ctype, upload.size, t.folder);
  const remote = { provider: t.conn.provider, account_id: t.conn.account_id, entity: t.entity, id: rec.id, path: (rec.fields ?? {}).path ?? null, field_id: t.fieldId };
  const now = nowIso();
  // The key names its previews, which stay in the bucket; nothing else is stored under it.
  return { id, workspace_id: workspaceId, storage_key: `${workspaceId}/${id}/${name}`, filename: name, content_type: ctype, size: upload.size,
    uploaded_by: actor.user_id, unreferenced_since: null, needs_check: true, preview: null, remote, created_at: now, updated_at: now };
}

/** A file kept in a service, as the service sends it (`RemoteContent`; whoever takes it drains or cancels its body). */
export async function openRemote(ctx: Ctx, f: StoredFile, range: string | null) {
  const remote = f.remote ?? {};
  const provider = PROVIDERS.get(String(remote.provider ?? ""));
  const label = provider ? provider.label : "connected service";
  const conn = connectionFor(ctx, f.workspace_id, String(remote.provider ?? ""), remote.account_id);
  if (!conn || !provider) throw unavailable(label);
  try {
    return await provider.download(await connections.api(ctx, conn), String(remote.entity || fileEntity(provider)), String(remote.id), range);
  } catch (e) {
    if (e instanceof IntegrationError && (e.remoteStatus === 404 || e.summary.includes("not_found"))) throw new NotFound(`${label} has no such file any more`);
    throw e;
  }
}

/** A file kept in a service, as a response (the files route serves it to whoever may read the file). */
export async function serveRemote(ctx: Ctx, f: StoredFile, opts: { download: boolean; range: string | null }): Promise<Response> {
  let content;
  try {
    content = await openRemote(ctx, f, opts.range);
  } catch (e) {
    if (e instanceof IntegrationError && e.remoteStatus === 416) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${f.size}` } });
    throw e;
  }
  const headers: Record<string, string> = { ...files.fileHeaders(f.filename, f.content_type, { download: opts.download, cache: "private, max-age=300" }),
    "Content-Type": f.content_type };
  if (content.length !== null) headers["Content-Length"] = String(content.length);
  if (content.contentRange) headers["Content-Range"] = content.contentRange;
  return new Response(content.body, { status: content.status, headers });
}

/** Whether a file no item holds any more goes to the service's trash: the column it was uploaded through says so now
 *  (`delete_removed`) and still keeps its files in that account. Otherwise Plugboard leaves it in the service and only
 *  forgets it. */
export function deletesRemoved(ctx: Ctx, remote: Record<string, any>): boolean {
  const fieldId = String(remote.field_id ?? "");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(fieldId)) return false;
  const storage = storageOf(ctx.db.get<Field>("field", fieldId.toLowerCase()));
  return Boolean(storage && storage.delete_removed && storage.provider === remote.provider && String(storage.account_id) === String(remote.account_id));
}

/** Move a file kept in a service to its trash (the orphan sweep, once no item holds it). */
export async function trash(ctx: Ctx, workspaceId: string, remote: Record<string, any>): Promise<void> {
  const provider = PROVIDERS.get(String(remote.provider ?? ""));
  const conn = connectionFor(ctx, workspaceId, String(remote.provider ?? ""), remote.account_id);
  if (!conn || !provider) throw unavailable(provider ? provider.label : "connected service");
  await provider.trash(await connections.api(ctx, conn), String(remote.entity || fileEntity(provider)), String(remote.id));
}

files.remoteStorage.put = async (ctx, actor, workspaceId, field, upload) => {
  const t = target(ctx, workspaceId, field);
  return t ? put(ctx, t, actor, workspaceId, upload) : null;
};
files.remoteStorage.open = serveRemote;
retention.remoteStorage.deletesRemoved = deletesRemoved;
retention.remoteStorage.trash = trash;
retention.remoteStorage.isUnavailable = (e) => e instanceof Unavailable;
FileField.prepareStorage = prepare;
