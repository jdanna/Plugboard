/** Dropbox (files) through its HTTP API v2 (integrations/dropbox). Each record is a file: items link one, lookups show
 *  its path, size and dates, Files views show it with Dropbox's thumbnail, and members upload files to it (into the
 *  connection's upload folder). Each workspace registers its own Dropbox app (scoped access), or uses the Worker's
 *  (`DROPBOX_CLIENT_ID`, `DROPBOX_CLIENT_SECRET`); signing in asks for a refresh token (`token_access_type=offline`), and
 *  the granted scopes say whether Plugboard may write (`files.content.write`).
 *
 *  Dropbox reads with POST (JSON in the body, or in the `Dropbox-API-Arg` header for content endpoints), so `isWrite`
 *  lists the writes. On a team account with a team space, paths start at the team's root (`Dropbox-API-Path-Root`, from
 *  the account's `root_info`, kept with the tokens). Changes come from a recursive `list_folder` cursor over the whole
 *  account (`list_folder/continue`): a deleted entry names only its path, so it's matched to the cached record of that
 *  path. Dropbox's webhook (set in the app's console) only says an account changed: it wakes a sync, after Dropbox checked
 *  the URL with a GET `challenge`. Ids are Dropbox's (`id:…`), which survive renames and moves. */
import type { Ctx } from "../../ctx";
import type { IntegrationConnection } from "../../models";
import { type ChangeSet, EntitySpec, IntegrationError, Provider, type RecordData, type RemoteChange, type RemoteContent, folderPath, guessType,
  importSpec, inFolder, quote, readPages, recordData, remoteField as f, streamed, uploadPath } from "../base";
import { hex, hmacSha256, sameText } from "../crypto";
import { type Api, ApiResponse } from "../http";
import { register } from "../registry";

const API = "https://api.dropboxapi.com/2";
const CONTENT = "https://content.dropboxapi.com/2";
const APP = "https://www.dropbox.com";
export const SCOPES = ["account_info.read", "files.metadata.read", "files.content.read", "files.content.write"];
export const WRITE_SCOPE = "files.content.write";
/** Endpoints that change something; every other one only reads (all are POSTs). */
const WRITES = ["/files/upload", "/files/move_v2", "/files/upload_session/", "/files/delete_v2"];
/** list_folder's largest page. */
const PAGE = 2000;
const SEARCH_MAX = 100;
/** Linked files read again in one sync after Dropbox reset the cursor. */
const REREAD = 100;
/** /files/upload takes up to 150 MB; bigger files go in an upload session. */
const SINGLE_UPLOAD = 150 * 1024 * 1024;
/** Bytes per upload session call (a multiple of 4 MB). */
const SESSION_CHUNK = 64 * 1024 * 1024;
const THUMB_SIZES: Record<string, string> = { tile: "w256h256", large: "w1024h768" };
const CHALLENGE = /^[A-Za-z0-9_-]{1,200}$/;

const SETUP = `1. Sign in at [dropbox.com/developers/apps](https://www.dropbox.com/developers/apps) and **Create app**: *Scoped access*,
   *Full Dropbox*, any name.
2. On its *Permissions* tab tick \`account_info.read\`, \`files.metadata.read\`, \`files.content.read\` and, so members can upload
   and rename files from Plugboard, \`files.content.write\`; then **Submit**.
3. On its *Settings* tab add this **redirect URI**: \`{redirect_uri}\`
4. Copy the **App key** and **App secret** here. Optionally name the folder that files uploaded from Plugboard go to.
5. Optional, for changes within seconds instead of minutes: once connected, open this connection's *Settings*, copy its
   **Webhook URL** into the app's *Webhooks* setting. Plugboard must be reachable from the internet for this.`;

const FILE = new EntitySpec("file", "File", {
  fields: [
    f("name", "Name", "text", { writable: true, hint: "Renames the file in its folder" }),
    f("path", "Path"),
    f("folder", "Folder"),
    f("size", "Size", "bytes"),
    f("content_type", "Type"),
    f("modified", "Modified", "date"),
    f("client_modified", "Modified on the device", "date"),
    f("id", "Dropbox ID"),
  ],
  searchable: true, updatable: true, files: true, uploads: true,
});

export class DropboxError extends IntegrationError {
  constructor(message: string, summary = "", status = 0) {
    super(message);
    this.summary = summary;
    this.remoteStatus = status;
  }
}

/** `Dropbox-API-Arg`: JSON in ASCII (headers can't carry more), DEL escaped too. */
function arg(value: Record<string, unknown>): string {
  return JSON.stringify(value).replace(/[\u007f-￿]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

function summaryOf(r: ApiResponse): string {
  const body = r.jsonOr(undefined);
  if (body === undefined || body === null || typeof body !== "object") return r.text ? r.text.slice(0, 200) : `HTTP ${r.status}`;
  const s = body.error_summary || body.error;
  return s ? (typeof s === "string" ? s : JSON.stringify(s)) : `HTTP ${r.status}`;
}

const day = (value: unknown): string | null => (value ? String(value).slice(0, 10) : null);

/** A path's folder, as Dropbox shows it ("/" for the top). */
export function parentOf(path: string): string {
  const p = String(path ?? "");
  const i = p.lastIndexOf("/");
  return (i < 0 ? p : p.slice(0, i)) || "/";
}

/** A file's metadata as a record. `modified_at` (the full time, beside the day lookups show) orders Files views by newest. */
export function record(meta: Record<string, any>): RecordData {
  const path = String(meta.path_display || meta.path_lower || "");
  const name = String(meta.name || path.slice(path.lastIndexOf("/") + 1));
  const fields = { name, path: path || null, folder: path ? parentOf(path) : null, size: meta.size ?? null,
    content_type: guessType(name) || "application/octet-stream", modified: day(meta.server_modified), client_modified: day(meta.client_modified),
    modified_at: meta.server_modified ?? null, id: meta.id ?? null };
  return recordData(String(meta.id ?? ""), name, { fields, version: String(meta.rev ?? "") || null });
}

const JSON_HEADERS = { "Content-Type": "application/json" };
const OCTET = { "Content-Type": "application/octet-stream" };

export class Dropbox extends Provider {
  key = "dropbox";
  label = "Dropbox";
  description = "Link items to files in Dropbox, show their size and dates, see them in Files views, and upload files to Dropbox.";
  icon = "dropbox";
  docsUrl = "https://www.dropbox.com/developers/documentation/http/documentation";
  setupHelp = SETUP;
  credentialFields = [
    { key: "client_id", type: "text", label: "App key", required: true },
    { key: "client_secret", type: "password", label: "App secret", required: true, secret: true, help: "Also checks the signature of Dropbox's webhook." },
    { key: "upload_folder", type: "text", label: "Folder for uploads",
      help: "Where files uploaded from Plugboard go, such as /Plugboard/Uploads (made when needed). Empty: the top of Dropbox." },
  ];
  oauth = { authorizeUrl: `${APP}/oauth2/authorize`, tokenUrl: "https://api.dropboxapi.com/oauth2/token", scopes: SCOPES };
  entities = { file: FILE };
  limitNote = "Dropbox limits the requests of each account and asks Plugboard to wait when there are too many. A sync reads the account's changes since the last sync; the app's webhook makes the polls rarer.";
  imports = [
    importSpec("files", "Files in a folder", "An item for each file in a Dropbox folder (and its subfolders, if you like), with its size and dates",
      "file", { fields: ["size", "modified"], groupBy: ["folder", "content_type"], filters: ["folder"] }),
  ];
  webhooks = true;
  multipleConnections = true;
  tokenExtras = ["path_root"];

  // ── requests ──
  async authHeaders(api: Api): Promise<Record<string, string>> {
    const headers: Record<string, string> = { Authorization: `Bearer ${await api.accessToken()}` };
    if (api.tokens.path_root) headers["Dropbox-API-Path-Root"] = arg({ ".tag": "root", root: String(api.tokens.path_root) });
    return headers;
  }

  isWrite(method: string, url: string): boolean {
    return !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase()) && WRITES.some((w) => url.includes(w));
  }

  /** An RPC endpoint; its parsed answer. DropboxError (with Dropbox's error summary) on failure; one Dropbox says is
   *  about the sign-in marks the connection as needing reconnecting. */
  async call(api: Api, path: string, body: unknown = null): Promise<Record<string, any>> {
    const r = await api.request("POST", API + path, { content: body !== null ? JSON.stringify(body) : "null", headers: JSON_HEADERS });
    await this.check(api, r.status, () => summaryOf(r));
    try {
      return r.json() || {};
    } catch {
      throw new IntegrationError("Dropbox sent an unreadable answer");
    }
  }

  private async check(api: Api, status: number, read: () => string): Promise<void> {
    if (status < 400) return;
    const summary = read();
    if (status === 401) {
      await api.refused(`Dropbox refused the sign-in (${summary}): reconnect in Settings → Integrations`);
      throw new DropboxError("Dropbox refused the sign-in: reconnect it in Settings → Integrations", summary, 401);
    }
    if (status === 403) {
      throw new DropboxError(`Dropbox: the app lacks a permission for this (${summary}); tick it on the app's Permissions tab and reconnect`, summary, 403);
    }
    if (status === 429) throw new DropboxError("Dropbox is busy (rate limit); try again in a minute", summary, 429);
    throw new DropboxError(`Dropbox: ${summary}`, summary, status);
  }

  /** A streamed response read whole, as `request` gives them. */
  private async whole(r: Response): Promise<ApiResponse> {
    return new ApiResponse(r.status, r.headers, new Uint8Array(await r.arrayBuffer()));
  }

  // ── signing in ──
  /** `force_reapprove`: Dropbox shows its approval page every time. Without it, a person who approved the app before is
   *  sent straight back, so a new connection or a reconnect looks as if no sign-in happened. */
  authorizeParams(api: Api, redirectUri: string, state: string): Record<string, string> {
    return { ...super.authorizeParams(api, redirectUri, state), token_access_type: "offline", force_reapprove: "true" };
  }

  async revoke(api: Api): Promise<void> {
    if (api.tokens.access_token) await api.request("POST", API + "/auth/token/revoke", { content: "null", headers: JSON_HEADERS });
  }

  async accountInfo(api: Api, _params: Record<string, string>): Promise<[string | null, string]> {
    const account = await this.call(api, "/users/get_current_account");
    const root = account.root_info ?? {};
    // A team space: paths start at the team's root.
    if (root.root_namespace_id && root.root_namespace_id !== root.home_namespace_id) api.tokens.path_root = String(root.root_namespace_id);
    else delete api.tokens.path_root;
    const name = (account.name ?? {}).display_name || account.email || "Dropbox";
    return [String(account.account_id ?? "") || null, String(name)];
  }

  async writeAccess(api: Api): Promise<Set<string> | null> {
    const granted = String(api.tokens.scope ?? "").split(/\s+/).filter(Boolean);
    return !granted.length ? null : new Set(granted.includes(WRITE_SCOPE) ? ["file"] : []);
  }

  // ── reading ──
  async search(api: Api, _entity: string, q: string, limit: number): Promise<RecordData[]> {
    if (!q.trim()) {
      const page = await this.call(api, "/files/list_folder", { path: "", recursive: false, limit: Math.min(Math.max(limit, 1), PAGE) });
      return ((page.entries ?? []) as Record<string, any>[]).filter((m) => m[".tag"] === "file").map(record).slice(0, limit);
    }
    const found = await this.call(api, "/files/search_v2", { query: q.trim().slice(0, 200), options: {
      file_status: "active", filename_only: false, max_results: Math.min(Math.max(limit, 1), SEARCH_MAX) } });
    const metas = ((found.matches ?? []) as Record<string, any>[]).map((m) => (m.metadata ?? {}).metadata ?? {});
    return metas.filter((m) => m[".tag"] === "file").map(record).slice(0, limit);
  }

  private async meta(api: Api, externalId: string): Promise<Record<string, any> | null> {
    let meta: Record<string, any>;
    try {
      meta = await this.call(api, "/files/get_metadata", { path: externalId, include_deleted: false });
    } catch (e) {
      if (e instanceof DropboxError && e.remoteStatus === 409) return null; // not found, or not a path it knows
      throw e;
    }
    return meta[".tag"] === "file" ? meta : null;
  }

  /** The files are asked together: the connection's slots (`maxConcurrency`) limit the requests in flight. */
  async fetch(api: Api, _entity: string, ids: string[]): Promise<RecordData[]> {
    const metas = await Promise.all(ids.map((i) => (i.startsWith("id:") ? this.meta(api, i) : null)));
    return metas.filter((m): m is Record<string, any> => m !== null).map(record);
  }

  async startCursor(api: Api): Promise<Record<string, any>> {
    const latest = await this.call(api, "/files/list_folder/get_latest_cursor", { path: "", recursive: true, include_deleted: true });
    return { cursor: latest.cursor ?? null };
  }

  async changes(api: Api, entities: Set<string>, cursor: Record<string, any>, linked: Map<string, Set<string>>): Promise<ChangeSet> {
    if (!entities.has("file")) return { changes: [], cursor: { ...cursor }, more: false };
    if (!cursor.cursor) return { changes: [], cursor: await this.startCursor(api), more: false };
    if (typeof cursor.reread === "string") return this.reread(api, cursor, linked);
    // The feed names every change in the account, not only the files rows link: one sync reads several pages. A reset
    // cursor ends the read (its files are read again a batch a sync).
    return readPages(api, cursor, (c) => this.page(api, c, linked), (cs) => cs.more && typeof cs.cursor.reread !== "string");
  }

  /** One page of `list_folder/continue` after `cursor`. */
  private async page(api: Api, cursor: Record<string, any>, linked: Map<string, Set<string>>): Promise<ChangeSet> {
    let page: Record<string, any>;
    try {
      page = await this.call(api, "/files/list_folder/continue", { cursor: cursor.cursor });
    } catch (e) {
      if (!(e instanceof DropboxError) || e.remoteStatus !== 409 || !e.summary.includes("reset")) throw e;
      // Dropbox reset the cursor (rare): start over from now, and read again what rows link. The new cursor is kept
      // first, and the files are read `REREAD` a sync: all of them in one sync can take longer than a job may run, and
      // then no cursor is kept and each sync starts over.
      return this.reread(api, { ...(await this.startCursor(api)), reread: "" }, linked);
    }
    const out: RemoteChange[] = [];
    for (const m of (page.entries ?? []) as Record<string, any>[]) {
      const tag = m[".tag"];
      if (tag === "file") out.push({ entity: "file", record: record(m), op: "seen" }); // created when the cache lacks it
      else if (tag === "deleted") {
        // Only its path: `settle` matches it to the cached record of that path.
        out.push({ entity: "file", record: recordData("path:" + String(m.path_lower ?? ""), String(m.name ?? ""), { deleted: true }), op: "deleted" });
      }
    }
    return { changes: out, cursor: { cursor: page.cursor || cursor.cursor }, more: Boolean(page.has_more) };
  }

  /** The next linked files after `cursor.reread` (ids in order), read again after a reset of the cursor. Changes since
   *  the new cursor wait until every file is read. */
  private async reread(api: Api, cursor: Record<string, any>, linked: Map<string, Set<string>>): Promise<ChangeSet> {
    const after = String(cursor.reread ?? "");
    const left = [...(linked.get("file") ?? [])].sort().filter((i) => i > after);
    const batch = left.slice(0, REREAD);
    const recs = await this.fetch(api, "file", batch);
    const { reread: _done, ...rest } = cursor;
    const more = left.length > batch.length;
    return { changes: recs.map((r) => ({ entity: "file", record: r, op: "updated" })), cursor: more ? { ...rest, reread: batch[batch.length - 1] } : rest, more };
  }

  /** Deleted entries name a path, not an id: the cached files at that path (or under it, a deleted folder) are the ones
   *  gone, each in the entry's place, so a file entry later in the page (a file made again) still wins. A file that the
   *  same page names at another path moved: the deleted entry of its old path is no deletion, in either order (GAPE-8).
   *  Dropbox's `path_lower` lowers every letter, SQLite's `lower()` only A to Z: the cached path is lowered here in
   *  JavaScript, so a path such as "/Ärzte/a.pdf" matches its deleted entry "/ärzte" (GAPE-7). */
  settle(ctx: Ctx, connectionId: string, changes: RemoteChange[]): RemoteChange[] {
    const isPath = (c: RemoteChange) => c.op === "deleted" && c.record.id.startsWith("path:");
    const trim = (p: string) => p.replace(/\/+$/, "");
    const gone = new Set(changes.filter(isPath).map((c) => trim(c.record.id.slice(5))));
    if (!gone.size) return changes;
    // The path at which the page names each file (the last entry wins).
    const named = new Map<string, string>();
    for (const c of changes) if (c.op !== "deleted" && c.record.fields?.path) named.set(c.record.id, String(c.record.fields.path).toLowerCase());
    // Each cached file is checked against its own path and the folders above it: a compare of each file with each
    // deleted path took seconds for a page of deletions.
    const hits = new Map<string, string[]>();
    for (const row of ctx.db.raw<{ external_id: string; p: string | null }>(
      `SELECT external_id, json_extract(fields, '$.path') AS p FROM external_record
        WHERE connection_id = ? AND entity = 'file' AND deleted = 0 AND json_extract(fields, '$.path') IS NOT NULL`, connectionId)) {
      if (row.p === null) continue;
      const h = { external_id: row.external_id, p: String(row.p).toLowerCase() };
      // A deleted entry names the file's own path, or a folder above it: the path up to one of its "/".
      const add = (key: string) => {
        if (!gone.has(key)) return;
        if (!hits.has(key)) hits.set(key, []);
        hits.get(key)!.push(h.external_id);
      };
      add(h.p);
      for (let at = h.p.indexOf("/"); at >= 0; at = h.p.indexOf("/", at + 1)) if (at < h.p.length - 1 || at === 0) add(h.p.slice(0, at));
    }
    const out: RemoteChange[] = [];
    for (const c of changes) {
      if (!isPath(c)) {
        out.push(c);
        continue;
      }
      const key = trim(c.record.id.slice(5));
      for (const id of hits.get(key) ?? []) {
        const now = named.get(id);
        if (now !== undefined && now !== key && !now.startsWith(`${key}/`)) continue; // moved out of the deleted path
        out.push({ entity: "file", record: recordData(id, "", { deleted: true }), op: "deleted" });
      }
    }
    return out;
  }

  private whereFolder(where: Record<string, any>): [string, boolean] {
    return [folderPath(String(where.folder ?? "")), Boolean(where.recursive ?? true)];
  }

  async listRecords(api: Api, _entity: string, where: Record<string, any>, after: any = null): Promise<[RecordData[], any]> {
    const [folder, recursive] = this.whereFolder(where);
    let page: Record<string, any>;
    try {
      page = after ? await this.call(api, "/files/list_folder/continue", { cursor: after })
        : await this.call(api, "/files/list_folder", { path: folder, recursive, limit: PAGE });
    } catch (e) {
      if (e instanceof DropboxError && e.remoteStatus === 409 && e.summary.includes("not_found")) throw new IntegrationError(`Dropbox has no folder ${folder || "/"}`);
      throw e;
    }
    const recs = ((page.entries ?? []) as Record<string, any>[]).filter((m) => m[".tag"] === "file").map(record);
    const at = (r: RecordData) => String(r.fields.modified_at ?? "");
    recs.sort((a, b) => (at(a) < at(b) ? 1 : at(a) > at(b) ? -1 : 0));
    return [recs, page.has_more ? page.cursor : null];
  }

  matches(_entity: string, rec: RecordData, where: Record<string, any>): boolean {
    const [folder, recursive] = this.whereFolder(where);
    return !folder || inFolder(String(rec.fields.path ?? ""), folder, recursive);
  }

  // ── files ──
  async download(api: Api, _entity: string, externalId: string, range: string | null = null): Promise<RemoteContent> {
    const headers: Record<string, string> = { "Dropbox-API-Arg": arg({ path: externalId }) };
    if (range) headers.Range = range;
    const r = await api.stream("POST", CONTENT + "/files/download", { headers });
    if (r.status === 416) {
      await r.body?.cancel();
      throw new DropboxError("Dropbox: no such part of the file", "range", 416);
    }
    if (r.status >= 400) {
      const whole = await this.whole(r);
      await this.check(api, whole.status, () => summaryOf(whole));
    }
    let meta: Record<string, any> = {};
    try {
      meta = JSON.parse(r.headers.get("dropbox-api-result") || "{}");
    } catch { /* no name: the caller's */ }
    const name = String(meta.name ?? "");
    return streamed(r, (name ? guessType(name) : null) || "application/octet-stream");
  }

  async thumbnail(api: Api, _entity: string, externalId: string, size: string): Promise<Uint8Array | null> {
    const a = { resource: { ".tag": "path", path: externalId }, format: "jpeg", size: THUMB_SIZES[size] ?? "w256h256", mode: "fitone_bestfit" };
    const r = await api.request("POST", CONTENT + "/files/get_thumbnail_v2", { headers: { "Dropbox-API-Arg": arg(a) } });
    if (r.status === 409) return null; // not a kind Dropbox draws, too big, or gone
    await this.check(api, r.status, () => summaryOf(r));
    return r.content;
  }

  async upload(api: Api, _entity: string, file: Blob, filename: string, _contentType: string, size: number, folder = ""): Promise<RecordData> {
    // The folder as typed: Dropbox makes it when missing.
    const commit = { path: `${uploadPath(api, folder)}/${filename}`, mode: "add", autorename: true, mute: false };
    const sent = async (r: Response): Promise<ApiResponse> => {
      const whole = await this.whole(r);
      await this.check(api, whole.status, () => summaryOf(whole));
      return whole;
    };
    if (size <= SINGLE_UPLOAD) {
      return record((await sent(await api.stream("POST", CONTENT + "/files/upload", { headers: { ...OCTET, "Dropbox-API-Arg": arg(commit) }, body: file }))).json());
    }
    // A big file: an upload session, a chunk at a time.
    let r = await api.request("POST", CONTENT + "/files/upload_session/start", { headers: { ...OCTET, "Dropbox-API-Arg": arg({ close: false }) }, content: "" });
    await this.check(api, r.status, () => summaryOf(r));
    const sessionId = r.json().session_id;
    let offset = 0;
    while (offset < size) {
      const chunk = Math.min(SESSION_CHUNK, size - offset);
      const a = { cursor: { session_id: sessionId, offset }, close: offset + chunk >= size };
      await sent(await api.stream("POST", CONTENT + "/files/upload_session/append_v2", { headers: { ...OCTET, "Dropbox-API-Arg": arg(a) },
        body: file.slice(offset, offset + chunk) }));
      offset += chunk;
    }
    r = await api.request("POST", CONTENT + "/files/upload_session/finish", { content: "",
      headers: { ...OCTET, "Dropbox-API-Arg": arg({ cursor: { session_id: sessionId, offset: size }, commit }) } });
    await this.check(api, r.status, () => summaryOf(r));
    return record(r.json());
  }

  /** Dropbox keeps deleted files restorable (30 days or more, by plan). */
  async trash(api: Api, _entity: string, externalId: string): Promise<void> {
    const r = await api.request("POST", API + "/files/delete_v2", { content: JSON.stringify({ path: externalId }), headers: JSON_HEADERS });
    if (r.status === 409 && r.text.includes("not_found")) return;
    await this.check(api, r.status, () => summaryOf(r));
  }

  // ── writing ──
  async update(api: Api, _entity: string, externalId: string, values: Record<string, any>): Promise<RecordData> {
    const meta = await this.meta(api, externalId);
    if (!meta) throw new IntegrationError("Dropbox has no such file any more");
    const name = String(values.name ?? "").trim().replaceAll("/", "-");
    if (!name || name === meta.name) return record(meta);
    const folder = parentOf(String(meta.path_display ?? ""));
    const moved = await this.call(api, "/files/move_v2", { from_path: externalId, to_path: `${folder.replace(/\/+$/, "")}/${name}`,
      autorename: false, allow_ownership_transfer: false });
    return record(moved.metadata ?? {});
  }

  // ── webhooks ──
  hookChallenge(query: Record<string, string>): string | null {
    const challenge = String(query.challenge ?? "");
    return CHALLENGE.test(challenge) ? challenge : null;
  }

  /** `X-Dropbox-Signature`: hex HMAC-SHA256 over the raw body, keyed by the app secret. */
  async verifyWebhook(creds: Record<string, any>, headers: Record<string, string>, body: Uint8Array): Promise<boolean> {
    const secret = String(creds.client_secret ?? ""), sig = String(headers["x-dropbox-signature"] ?? "");
    if (!secret || !sig) return false;
    return sameText(hex(await hmacSha256(secret, body)), sig.trim().toLowerCase());
  }

  /** The file in Dropbox's web app, which opens it by its folder and name (Dropbox has no address for an id). */
  webUrl(_conn: IntegrationConnection, _entity: string, _externalId: string, fields: Record<string, any> | null = null): string | null {
    const path = String((fields ?? {}).path ?? "");
    if (!path) return null;
    const folder = parentOf(path);
    return `${APP}/home${quote(folder !== "/" ? folder : "")}?preview=${quote(String((fields ?? {}).name ?? ""))}`;
  }
}
register(new Dropbox());
