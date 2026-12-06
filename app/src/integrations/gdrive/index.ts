/** Google Drive (files) through the Drive API v3 (integrations/gdrive). Each record is a file: items link one, lookups
 *  show its folder, size, dates and owner, Files views show it with Drive's thumbnail, and members upload files to it
 *  (into the connection's upload folder, in My Drive). Each workspace registers its own Google Cloud app (OAuth client),
 *  or uses the Worker's (`GDRIVE_CLIENT_ID`, `GDRIVE_CLIENT_SECRET`); signing in asks for offline access, so Google gives
 *  a refresh token. The scope is all of Drive, or only reading it for a read-only connection; the granted scope says
 *  whether Plugboard may write (`writeAccess`).
 *
 *  Drive has no paths: a file names its parent folders by id, so a record's `path` is worked out by walking its parents
 *  (each folder read once while one `Api` lives, `Folders`); a file in a folder shared with the account but outside My
 *  Drive starts at the first folder it can read, one in a shared drive at that drive. Changes come from the changes feed
 *  (`changes.list` after a page token, shared drives included). Google Docs, Sheets, Slides and Drawings have no bytes of
 *  their own: they're read as PDFs (`files.export`, up to 10 MB). Folders and shortcuts aren't records. */
import type { IntegrationConnection } from "../../models";
import { type ChangeSet, EntitySpec, IntegrationError, OAuthError, Provider, type RecordData, type RemoteChange, type RemoteContent, cleanPath,
  importSpec, quote, recordData, remoteField as f, streamed, uploadPath } from "../base";
import { type Api, ApiResponse } from "../http";
import { register } from "../registry";

const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
export const SCOPE = "https://www.googleapis.com/auth/drive";
export const READ_SCOPE = "https://www.googleapis.com/auth/drive.readonly";
const FOLDER = "application/vnd.google-apps.folder";
const SHORTCUT = "application/vnd.google-apps.shortcut";
const NATIVE = "application/vnd.google-apps.";
/** Google's own kinds of document, read as PDFs; the others (Forms, Sites, Maps) can't be read at all. */
const EXPORTS: Record<string, string> = Object.fromEntries(["document", "spreadsheet", "presentation", "drawing"].map((k) => [`${NATIVE}${k}`, "application/pdf"]));
const FILE_FIELDS = "id,name,mimeType,size,modifiedTime,createdTime,parents,driveId,owners(displayName,emailAddress)," +
  "lastModifyingUser(displayName),starred,shared,webViewLink,trashed,version,description";
const PAGE = 1000;
const SEARCH_MAX = 100;
const THUMB_SIZES: Record<string, string> = { tile: "s256", large: "s1600" };
const THUMB_HOSTS = [".googleusercontent.com", ".google.com", ".googleapis.com"];
const ALL_DRIVES = { supportsAllDrives: "true" };
const LISTS = { ...ALL_DRIVES, includeItemsFromAllDrives: "true" };
const NOT_FILES = `mimeType != '${FOLDER}' and mimeType != '${SHORTCUT}' and trashed = false`;

const SETUP = `1. In the [Google Cloud console](https://console.cloud.google.com/apis/library/drive.googleapis.com), pick or create a
   project and **enable the Google Drive API**.
2. Under *Google Auth Platform* set up the consent screen (*Internal* for a Google Workspace organization; otherwise
   *External* in *Testing*, adding the accounts that will connect as test users), and add the scope \`…/auth/drive\`.
3. Under *Clients* create an **OAuth client** of type *Web application* with this **authorized redirect URI**: \`{redirect_uri}\`
4. Copy the **Client ID** and **Client secret** here. Optionally name the folder in My Drive that files uploaded from Plugboard
   go to.`;

const FILE = new EntitySpec("file", "File", {
  fields: [
    f("name", "Name", "text", { writable: true }),
    f("description", "Description", "text", { writable: true }),
    f("path", "Path"),
    f("folder", "Folder"),
    f("size", "Size", "bytes"),
    f("content_type", "Type"),
    f("modified", "Modified", "date"),
    f("created", "Created", "date"),
    f("owner", "Owner"),
    f("modified_by", "Last modified by"),
    f("starred", "Starred", "bool"),
    f("shared", "Shared", "bool"),
    f("link", "Link", "url"),
    f("id", "Drive ID"),
  ],
  searchable: true, updatable: true, files: true, uploads: true,
});

export class DriveError extends IntegrationError {
  constructor(message: string, readonly reason = "", status = 0) {
    super(message);
    this.summary = reason;
    this.remoteStatus = status;
  }
}

const ID = /^[A-Za-z0-9_-]{1,200}$/;

/** A file id as it goes in a URL's path: Drive's ids are letters, digits, `-` and `_`. */
function idOf(externalId: string): string {
  if (!ID.test(externalId || "")) throw new DriveError("Google Drive has no such file", "notFound", 404);
  return externalId;
}

/** Text inside a Drive query's quotes. */
const q = (value: string): string => value.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
const day = (value: unknown): string | null => (value ? String(value).slice(0, 10) : null);

function problem(r: ApiResponse): [string, string] {
  const body = r.jsonOr(undefined);
  if (body === undefined) return ["", r.text.slice(0, 200) || `HTTP ${r.status}`];
  const err = (body ?? {}).error ?? {};
  if (typeof err === "string") return [err, err];
  const reason = String(((err.errors ?? [{}])[0] ?? {}).reason || err.status || "");
  return [reason, String(err.message || reason || `HTTP ${r.status}`)];
}

/** Folder names and parents, read once each while one `Api` lives (a sync, a search), for files' paths. */
class Folders {
  readonly known = new Map<string, [string, string | null]>();
  root: string | null = null;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

export class GoogleDrive extends Provider {
  key = "gdrive";
  label = "Google Drive";
  description = "Link items to files in Google Drive, show their size, dates and owner, see them in Files views, and upload files to Drive.";
  icon = "google-drive";
  docsUrl = "https://developers.google.com/workspace/drive/api/guides/about-sdk";
  setupHelp = SETUP;
  credentialFields = [
    { key: "client_id", type: "text", label: "Client ID", required: true },
    { key: "client_secret", type: "password", label: "Client secret", required: true, secret: true },
    { key: "upload_folder", type: "text", label: "Folder for uploads",
      help: "A folder path in My Drive, such as Plugboard/Uploads, made when needed. Empty: My Drive itself." },
  ];
  oauth = { authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth", tokenUrl: "https://oauth2.googleapis.com/token",
    revokeUrl: "https://oauth2.googleapis.com/revoke", scopes: [SCOPE] };
  entities = { file: FILE };
  imports = [
    importSpec("files", "Files in a folder", "An item for each file in a folder of My Drive (and its subfolders, if you like), with its size, dates and owner",
      "file", { fields: ["size", "modified", "owner"], groupBy: ["folder", "content_type", "owner"], filters: ["folder"] }),
  ];
  multipleConnections = true;

  // ── requests ──
  /** A request; its parsed answer (null for a missing file when `missingOk`). DriveError with Google's message. */
  async call(api: Api, method: string, url: string, opts: { params?: Record<string, unknown>; json?: unknown; missingOk?: boolean } = {}): Promise<Record<string, any> | null> {
    const r = await api.request(method, url.startsWith("https://") ? url : API + url, { params: opts.params, ...(opts.json !== undefined ? { json: opts.json } : {}) });
    if (r.status === 404 && opts.missingOk) return null;
    await this.check(api, r);
    try {
      return r.json() || {};
    } catch {
      throw new IntegrationError("Google Drive sent an unreadable answer");
    }
  }

  private async check(api: Api, r: ApiResponse): Promise<void> {
    if (r.status < 400) return;
    const [reason, message] = problem(r);
    if (r.status === 401) {
      await api.refused(`Google refused the sign-in (${message}): reconnect in Settings → Integrations`);
      throw new DriveError("Google refused the sign-in: reconnect it in Settings → Integrations", reason, 401);
    }
    if (r.status === 429 || ["rateLimitExceeded", "userRateLimitExceeded"].includes(reason)) {
      throw new DriveError("Google Drive is busy (rate limit); try again in a minute", reason, 429);
    }
    if (reason === "insufficientPermissions" || reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT") {
      throw new DriveError("Google Drive: the connection may only read Drive; reconnect it allowing changes", reason, 403);
    }
    if (reason === "exportSizeLimitExceeded") {
      throw new DriveError("Google Drive can't send this document as a PDF: it's over 10 MB. Open it in Drive instead", reason, 403);
    }
    throw new DriveError(`Google Drive: ${message}`, reason, r.status);
  }

  private async checkStream(api: Api, r: Response): Promise<void> {
    if (r.status >= 400) await this.check(api, new ApiResponse(r.status, r.headers, new Uint8Array(await r.arrayBuffer())));
  }

  // ── signing in ──
  clientAuth(_api: Api): Record<string, string> {
    return { Accept: "application/json" }; // Google takes the client's id and secret in the form
  }

  private client(api: Api): Record<string, string> {
    return { client_id: String(api.creds.client_id ?? ""), client_secret: String(api.creds.client_secret ?? "") };
  }

  authorizeParams(api: Api, redirectUri: string, state: string): Record<string, string> {
    return { ...super.authorizeParams(api, redirectUri, state), scope: api.readOnly ? READ_SCOPE : SCOPE, access_type: "offline", prompt: "consent",
      include_granted_scopes: "false" };
  }

  async exchangeCode(api: Api, code: string, redirectUri: string): Promise<Record<string, any>> {
    return this.tokenRequest(api, { grant_type: "authorization_code", code, redirect_uri: redirectUri, ...this.client(api) });
  }

  async refreshTokens(api: Api): Promise<Record<string, any>> {
    const refresh = api.tokens.refresh_token;
    if (!refresh) throw new OAuthError("No refresh token", "invalid_grant");
    return this.tokenRequest(api, { grant_type: "refresh_token", refresh_token: refresh, ...this.client(api) });
  }

  async revoke(api: Api): Promise<void> {
    const token = api.tokens.refresh_token || api.tokens.access_token;
    if (token) await api.request("POST", "https://oauth2.googleapis.com/revoke", { data: { token }, auth: false });
  }

  async accountInfo(api: Api, _params: Record<string, string>): Promise<[string | null, string]> {
    const about = (await this.call(api, "GET", "/about", { params: { fields: "user(displayName,emailAddress,permissionId)" } })) ?? {};
    const user = about.user ?? {};
    return [String(user.permissionId ?? "") || null, String(user.emailAddress || user.displayName || "Google Drive")];
  }

  async writeAccess(api: Api): Promise<Set<string> | null> {
    const granted = String(api.tokens.scope ?? "").split(/\s+/).filter(Boolean);
    return !granted.length ? null : new Set(granted.includes(SCOPE) ? ["file"] : []);
  }

  // ── records ──
  private folders(api: Api): Folders {
    let known = api.scratch.get("gdrive_folders") as Folders | undefined;
    if (!known) api.scratch.set("gdrive_folders", (known = new Folders()));
    return known;
  }

  private async root(api: Api): Promise<string> {
    const folders = this.folders(api);
    if (folders.root === null) {
      const root = (await this.call(api, "GET", "/files/root", { params: { fields: "id" } })) ?? {};
      folders.root = String(root.id || "root");
    }
    return folders.root;
  }

  /** The names of the folders down to `parent`, from My Drive's top (or the first folder the account can read). */
  private async path(api: Api, parent: string | null): Promise<string[]> {
    const folders = this.folders(api), root = await this.root(api);
    const names: string[] = [];
    const seen = new Set<string>();
    while (parent && parent !== root && !seen.has(parent) && names.length < 50) {
      seen.add(parent);
      if (!folders.known.has(parent)) {
        const got = ID.test(parent) ? await this.call(api, "GET", `/files/${parent}`, { params: { fields: "name,parents", ...ALL_DRIVES }, missingOk: true }) : null;
        folders.known.set(parent, got ? [String(got.name ?? ""), (got.parents ?? [null])[0] ?? null] : ["", null]);
      }
      const [name, up] = folders.known.get(parent)!;
      if (!name) break;
      names.push(name);
      parent = up;
    }
    return names.reverse();
  }

  async record(api: Api, file: Record<string, any>): Promise<RecordData> {
    const parent: string | null = (file.parents ?? [null])[0] ?? null;
    const folder = "/" + (await this.path(api, parent)).join("/");
    const size = file.size;
    const owner = (file.owners ?? [{}])[0] ?? {};
    const fields = {
      name: file.name ?? null, description: file.description || null, path: folder.replace(/\/+$/, "") + "/" + String(file.name ?? ""),
      folder, size: /^\d+$/.test(String(size ?? "")) ? Number(size) : null, content_type: file.mimeType ?? null,
      modified: day(file.modifiedTime), created: day(file.createdTime), owner: owner.displayName || owner.emailAddress || null,
      modified_by: (file.lastModifyingUser ?? {}).displayName ?? null, starred: Boolean(file.starred), shared: Boolean(file.shared),
      link: file.webViewLink ?? null, id: file.id ?? null, modified_at: file.modifiedTime ?? null, parent,
    };
    return recordData(String(file.id ?? ""), String(file.name ?? ""), { fields, version: String(file.version ?? "") || null, deleted: Boolean(file.trashed) });
  }

  private isFile(file: Record<string, any>): boolean {
    return ![FOLDER, SHORTCUT].includes(file.mimeType);
  }

  private async records(api: Api, files: Record<string, any>[]): Promise<RecordData[]> {
    const out: RecordData[] = [];
    for (const file of files) if (this.isFile(file)) out.push(await this.record(api, file));
    return out;
  }

  async search(api: Api, _entity: string, text: string, limit: number): Promise<RecordData[]> {
    const query = NOT_FILES + (text.trim() ? ` and name contains '${q(text.trim().slice(0, 200))}'` : "");
    const found = (await this.call(api, "GET", "/files", { params: { q: query, pageSize: Math.min(Math.max(limit, 1), SEARCH_MAX), corpora: "allDrives",
      orderBy: "modifiedTime desc", fields: `files(${FILE_FIELDS})`, ...LISTS } })) ?? {};
    return (await this.records(api, found.files ?? [])).slice(0, limit);
  }

  async fetch(api: Api, _entity: string, ids: string[]): Promise<RecordData[]> {
    const out: RecordData[] = [];
    for (const i of ids) {
      if (!ID.test(i)) continue;
      const file = await this.call(api, "GET", `/files/${i}`, { params: { fields: FILE_FIELDS, ...ALL_DRIVES }, missingOk: true });
      if (file && this.isFile(file)) out.push(await this.record(api, file));
    }
    return out;
  }

  async startCursor(api: Api): Promise<Record<string, any>> {
    const got = (await this.call(api, "GET", "/changes/startPageToken", { params: ALL_DRIVES })) ?? {};
    return { page: got.startPageToken ?? null };
  }

  async changes(api: Api, entities: Set<string>, cursor: Record<string, any>, linked: Map<string, Set<string>>): Promise<ChangeSet> {
    if (!entities.has("file")) return { changes: [], cursor: { ...cursor }, more: false };
    if (!cursor.page) return { changes: [], cursor: await this.startCursor(api), more: false };
    const page = (await this.call(api, "GET", "/changes", { params: { pageToken: cursor.page, pageSize: PAGE, includeRemoved: "true", ...LISTS,
      fields: `nextPageToken,newStartPageToken,changes(changeType,removed,fileId,file(${FILE_FIELDS}))` } })) ?? {};
    const folders = this.folders(api);
    // Files nothing links and no trigger wants are dropped by the sync anyway: skip them before their paths are read.
    const mine = linked.get("file") ?? new Set<string>();
    const wanted = api.unlinkedWanted === null || api.unlinkedWanted.has("file");
    const out: RemoteChange[] = [];
    for (const c of (page.changes ?? []) as Record<string, any>[]) {
      if ((c.changeType ?? "file") !== "file") continue;
      const file = c.file ?? {};
      if (file.mimeType === FOLDER) {
        folders.known.delete(String(file.id)); // renamed or moved: read again for the paths under it
        continue;
      }
      if (c.removed || file.trashed) {
        out.push({ entity: "file", record: recordData(String(c.fileId || file.id || ""), "", { deleted: true }), op: "deleted" });
      } else if (Object.keys(file).length && this.isFile(file) && (wanted || mine.has(String(file.id)))) {
        out.push({ entity: "file", record: await this.record(api, file), op: "seen" });
      }
    }
    const next = page.nextPageToken;
    return { changes: out, cursor: { page: next || page.newStartPageToken || cursor.page }, more: Boolean(next) };
  }

  /** The folder of My Drive at `path` (by names, as typed or in any case), made when `create`. */
  private async folderId(api: Api, path: string, create = false): Promise<string> {
    let current = await this.root(api);
    for (const name of path.replaceAll("\\", "/").split("/").map((p) => p.trim()).filter(Boolean)) {
      const found = (await this.call(api, "GET", "/files", { params: {
        q: `'${current}' in parents and mimeType = '${FOLDER}' and trashed = false and name = '${q(name)}'`, pageSize: 10, fields: "files(id,name)", ...LISTS } })) ?? {};
      const hits = found.files ?? [];
      if (hits.length) current = String(hits[0].id);
      else if (create) {
        const made = (await this.call(api, "POST", "/files", { params: { ...ALL_DRIVES, fields: "id" }, json: { name, mimeType: FOLDER, parents: [current] } })) ?? {};
        current = String(made.id);
      } else throw new IntegrationError(`My Drive has no folder ${path}`);
    }
    return current;
  }

  /** A page of one folder's files at a time; with `recursive`, its subfolders are queued as each folder starts. */
  async listRecords(api: Api, _entity: string, where: Record<string, any>, after: any = null): Promise<[RecordData[], any]> {
    let state: { todo: string[]; page: string | null } = after && typeof after === "object" ? { ...after }
      : { todo: [await this.folderId(api, cleanPath(String(where.folder ?? "")))], page: null };
    const fid = state.todo[0];
    if ((where.recursive ?? true) && state.page === null) state.todo = [...state.todo, ...(await this.subfolders(api, fid))];
    const page = (await this.call(api, "GET", "/files", { params: { q: `'${fid}' in parents and ${NOT_FILES}`, pageSize: PAGE, orderBy: "modifiedTime desc",
      fields: `nextPageToken,files(${FILE_FIELDS})`, ...(state.page ? { pageToken: state.page } : {}), ...LISTS } })) ?? {};
    const recs = await this.records(api, page.files ?? []);
    if (page.nextPageToken) state.page = page.nextPageToken;
    else state = { todo: state.todo.slice(1), page: null };
    return [recs, state.todo.length ? state : null];
  }

  private async subfolders(api: Api, fid: string): Promise<string[]> {
    const out: string[] = [];
    let token: string | null = null;
    for (;;) {
      const page: Record<string, any> = (await this.call(api, "GET", "/files", { params: { q: `'${fid}' in parents and mimeType = '${FOLDER}' and trashed = false`,
        pageSize: PAGE, fields: "nextPageToken,files(id)", ...(token ? { pageToken: token } : {}), ...LISTS } })) ?? {};
      for (const file of page.files ?? []) out.push(String(file.id));
      token = page.nextPageToken ?? null;
      if (!token) return out;
    }
  }

  // ── files ──
  async download(api: Api, _entity: string, externalId: string, range: string | null = null): Promise<RemoteContent> {
    externalId = idOf(externalId);
    const meta = await this.call(api, "GET", `/files/${externalId}`, { params: { fields: "name,mimeType", ...ALL_DRIVES }, missingOk: true });
    if (!meta) throw new DriveError("Google Drive has no such file any more", "notFound", 404);
    let mime = String(meta.mimeType ?? "");
    const name = String(meta.name || "file");
    let r: Response;
    let filename: string | null = null;
    if (mime.startsWith(NATIVE)) {
      const exportAs = EXPORTS[mime];
      if (!exportAs) throw new DriveError("Google Drive can't send this kind of document; open it in Drive", "notExportable", 400);
      r = await api.stream("GET", `${API}/files/${externalId}/export`, { params: { mimeType: exportAs } });
      mime = exportAs;
      filename = `${name}.pdf`;
    } else {
      r = await api.stream("GET", `${API}/files/${externalId}`, { params: { alt: "media", ...ALL_DRIVES }, headers: range ? { Range: range } : null });
    }
    await this.checkStream(api, r);
    return streamed(r, mime || "application/octet-stream", filename);
  }

  async thumbnail(api: Api, _entity: string, externalId: string, size: string): Promise<Uint8Array | null> {
    const meta = await this.call(api, "GET", `/files/${idOf(externalId)}`, { params: { fields: "thumbnailLink", ...ALL_DRIVES }, missingOk: true });
    let link = String((meta ?? {}).thumbnailLink ?? "");
    const host = hostOf(link);
    if (!link.startsWith("https://") || !THUMB_HOSTS.some((h) => host.endsWith(h))) return null; // none, or somewhere the account's token mustn't go
    link = link.replace(/=s\d+$/, "") + "=" + (THUMB_SIZES[size] ?? "s256");
    const r = await api.request("GET", link);
    return r.status === 200 ? r.content : null;
  }

  async upload(api: Api, _entity: string, file: Blob, filename: string, contentType: string, size: number, folder = ""): Promise<RecordData> {
    const parent = await this.folderId(api, uploadPath(api, folder), true);
    const r = await api.request("POST", UPLOAD, { params: { uploadType: "resumable", ...ALL_DRIVES }, json: { name: filename, parents: [parent] },
      headers: { "X-Upload-Content-Type": contentType, "X-Upload-Content-Length": String(size) } });
    await this.check(api, r);
    const session = r.headers.get("location") ?? "";
    if (hostOf(session) !== "www.googleapis.com") throw new IntegrationError("Google Drive didn't say where to send the file");
    // The session's address carries its id in its query, which `params` would replace.
    const sent = await api.stream("PUT", `${session}&fields=${quote(FILE_FIELDS)}`, { headers: { "Content-Type": contentType }, body: file });
    const whole = new ApiResponse(sent.status, sent.headers, new Uint8Array(await sent.arrayBuffer()));
    await this.check(api, whole);
    return this.record(api, whole.json());
  }

  /** Drive's trash keeps a file 30 days. */
  async trash(api: Api, _entity: string, externalId: string): Promise<void> {
    await this.call(api, "PATCH", `/files/${idOf(externalId)}`, { params: { fields: "id", ...ALL_DRIVES }, json: { trashed: true }, missingOk: true });
  }

  async update(api: Api, _entity: string, externalId: string, values: Record<string, any>): Promise<RecordData> {
    const body: Record<string, string> = {};
    for (const k of ["name", "description"]) if (k in values && values[k] !== null && values[k] !== undefined) body[k] = String(values[k]).trim();
    if (body.name === "") delete body.name;
    const file = await this.call(api, "PATCH", `/files/${idOf(externalId)}`, { params: { fields: FILE_FIELDS, ...ALL_DRIVES }, json: body });
    return this.record(api, file ?? {});
  }

  webUrl(_conn: IntegrationConnection, _entity: string, externalId: string, fields: Record<string, any> | null = null): string | null {
    const link = String((fields ?? {}).link ?? "");
    if (link.startsWith("https://")) return link;
    return ID.test(externalId) ? `https://drive.google.com/file/d/${externalId}/view` : null;
  }
}
register(new GoogleDrive());
