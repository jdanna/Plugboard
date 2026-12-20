/** Google Drive (files) through the Drive API v3 (integrations/gdrive). Each record is a file: items link one, lookups
 *  show its folder, size, dates and owner, Files views show it with Drive's thumbnail, and members upload files to it
 *  (into the connection's upload folder, in My Drive). Each workspace registers its own Google Cloud app (OAuth client),
 *  or uses the Worker's (`GDRIVE_CLIENT_ID`, `GDRIVE_CLIENT_SECRET`); signing in asks for offline access, so Google gives
 *  a refresh token.
 *
 *  A sign-in asks for the scope `drive.file`: Plugboard reads and changes only the files it made and the files the
 *  person chose in Google's file picker (`pickerConfig`; the web app opens it, src/integrations/picker.ts). A read-only
 *  connection asks for the same scope, and its `Api` refuses the writes. A connection signed in earlier keeps the scope
 *  Google granted then (all of Drive, or all of it read-only) until its next sign-in: `limitedAccess` tells the two
 *  apart from the stored tokens. On a limited connection a folder made outside Plugboard is not visible. So the upload
 *  folder is always one that Plugboard made: when the person's Drive has a folder of the same name already, Plugboard
 *  makes a second one beside it.
 *
 *  Drive has no paths: a file names its parent folders by id, so a record's `path` is worked out by walking its parents
 *  (each folder read once while one `Api` lives, `Folders`); a file in a folder shared with the account but outside My
 *  Drive starts at the first folder it can read, one in a shared drive at that drive. Changes come from the changes feed
 *  (`changes.list` after a page token, shared drives included). Google Docs, Sheets, Slides and Drawings have no bytes of
 *  their own: they're read as PDFs (`files.export`, up to 10 MB). Folders and shortcuts aren't records. */
import type { IntegrationConnection } from "../../models";
import type { Ctx } from "../../ctx";
import { edition } from "../../edition";
import { type ChangeSet, EntitySpec, IntegrationError, OAuthError, type PickerConfig, Provider, type RecordData, type RemoteChange, type RemoteContent,
  cleanPath, importSpec, quote, readPages, recordData, remoteField as f, streamed, uploadPath, usesPlatformApp } from "../base";
import { type Api, ApiResponse } from "../http";
import { register } from "../registry";

const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
/** What a sign-in asks for: the files Plugboard made, and the files chosen in the picker. */
export const SCOPE = "https://www.googleapis.com/auth/drive.file";
/** What sign-ins asked for before: all of Drive, or all of it read-only. Connections that hold them keep them. */
export const FULL_SCOPE = "https://www.googleapis.com/auth/drive";
export const FULL_READ_SCOPE = "https://www.googleapis.com/auth/drive.readonly";
/** What a limited connection is told when it asks for a folder it cannot see. */
export const LIMITED_HELP = "Plugboard can read only files it made or files you chose. Choose the files with the picker.";
const FOLDER = "application/vnd.google-apps.folder";
const SHORTCUT = "application/vnd.google-apps.shortcut";
const NATIVE = "application/vnd.google-apps.";
/** Google's own kinds of document, read as PDFs; the others (Forms, Sites, Maps) can't be read at all. */
const EXPORTS: Record<string, string> = Object.fromEntries(["document", "spreadsheet", "presentation", "drawing"].map((k) => [`${NATIVE}${k}`, "application/pdf"]));
const FILE_FIELDS = "id,name,mimeType,size,modifiedTime,createdTime,parents,driveId,owners(displayName,emailAddress)," +
  "lastModifyingUser(displayName),starred,shared,webViewLink,trashed,version,description";
const PAGE = 1000;
const SEARCH_MAX = 100;
/** Folder changes of one page whose cached files get their new path, and the files of one folder. */
const MOVED_FOLDERS = 20;
const MOVED_FILES = 2000;

/** Upload folders that a request looks for or makes right now, by tenant, connection and path. Two uploads that start
 *  together share one answer: else each finds no folder and each makes its own. */
const makingFolders = new Map<string, Promise<string>>();
const THUMB_SIZES: Record<string, string> = { tile: "s256", large: "s1600" };
const THUMB_HOSTS = [".googleusercontent.com", ".google.com", ".googleapis.com"];
const ALL_DRIVES = { supportsAllDrives: "true" };
const LISTS = { ...ALL_DRIVES, includeItemsFromAllDrives: "true" };
/** `listRecords`: no folder, every file the connection can see. Never a Drive id (`ID`). */
const EVERYWHERE = "*";
const NOT_FILES = `mimeType != '${FOLDER}' and mimeType != '${SHORTCUT}' and trashed = false`;

const SETUP = `1. In the [Google Cloud console](https://console.cloud.google.com/apis/library/drive.googleapis.com), pick or create a
   project and **enable the Google Drive API and the Google Picker API**.
2. Under *Google Auth Platform* set up the consent screen (*Internal* for a Google Workspace organization; otherwise
   *External* in *Testing*, adding the accounts that will connect as test users), and add the scope \`…/auth/drive.file\`.
3. Under *Clients* create an **OAuth client** of type *Web application* with this **authorized redirect URI**: \`{redirect_uri}\`
4. Copy the **Client ID** and **Client secret** here. Optionally name the folder in My Drive that files uploaded from Plugboard
   go to. Plugboard makes this folder itself, also when My Drive has a folder of that name already.
5. For the file picker ("Choose from Google Drive"): under *Credentials* create an **API key**, restricted to the
   *Google Picker API* and to two websites: the address of this Plugboard with \`/*\` after it, and \`https://docs.google.com/*\`.
   After you connect, enter the key and the **project number** (on the project's *Welcome* page) in the connection's settings.

With the scope \`drive.file\`, Plugboard reads only the files it made and the files you choose in the picker. It does not
see the other files and folders in your Drive.`;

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

/** The scopes Google granted with these tokens. */
const scopes = (tokens: Record<string, any>): string[] => String(tokens.scope ?? "").split(/\s+/).filter(Boolean);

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
      help: "A folder path in My Drive, such as Plugboard/Uploads. Plugboard makes it, also when a folder of that name exists already. Empty: My Drive itself." },
    { key: "app_id", type: "text", label: "Project number", after_connect: true, max_length: 40,
      help: "The number of the Google Cloud project, for the file picker. Empty: no picker." },
    { key: "api_key", type: "text", label: "Browser API key", after_connect: true, max_length: 200,
      help: "An API key of the same project, restricted to the Google Picker API and to this site, for the file picker." },
  ];
  /** The server's app brings the picker's values too (`PublicApp.app_id`, `api_key`). */
  platformFields = ["client_id", "client_secret", "app_id", "api_key"];
  oauth = { authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth", tokenUrl: "https://oauth2.googleapis.com/token",
    revokeUrl: "https://oauth2.googleapis.com/revoke", scopes: [SCOPE] };
  entities = { file: FILE };
  limitNote = "Google Drive's request limits are far above what a sync needs: a sync reads one page of changes to the files that Plugboard may see. Drive sends Plugboard no webhooks, so changes arrive within the poll interval.";

  /** Drive tells its rate limits with 403 `rateLimitExceeded` or `userRateLimitExceeded`, and asks for exponential
   *  backoff with some randomness. */
  rateLimitWait(r: ApiResponse, attempt: number): number | null {
    if (r.status !== 403 || !["rateLimitExceeded", "userRateLimitExceeded"].includes(problem(r)[0])) return null;
    const retry = Number(r.headers.get("retry-after"));
    return Number.isFinite(retry) && retry > 0 ? retry : 2 ** attempt + Math.random();
  }
  imports = [
    importSpec("files", "Files in a folder", "An item for each file in a folder of My Drive (and its subfolders, if you like), with its size, dates and owner",
      "file", { fields: ["size", "modified", "owner"], groupBy: ["folder", "content_type", "owner"], filters: ["folder", "ids"] }),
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
    if (reason === "appNotAuthorizedToFile" || reason === "appNotAuthorizedToChild") {
      throw new DriveError(`Google Drive: ${LIMITED_HELP}`, reason, 403);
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
    return { ...super.authorizeParams(api, redirectUri, state), scope: SCOPE, access_type: "offline", prompt: "consent",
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
    const granted = scopes(api.tokens);
    return !granted.length ? null : new Set(granted.includes(SCOPE) || granted.includes(FULL_SCOPE) ? ["file"] : []);
  }

  /** `drive.file` without a scope for all of Drive. Tokens that name no scope do not say (null). */
  limitedAccess(tokens: Record<string, any>): boolean | null {
    const granted = scopes(tokens);
    if (!granted.length) return null;
    return granted.includes(SCOPE) && !granted.includes(FULL_SCOPE) && !granted.includes(FULL_READ_SCOPE);
  }

  private limited(api: Api): boolean {
    return this.limitedAccess(api.tokens) === true;
  }

  /** Google's picker needs the project number (it gives the chosen files to this app), a browser API key and the
   *  OAuth client id. They come from the server's app, from the connection's own settings, or from the Worker's
   *  variables. The Worker's variables count only for a connection that uses the Worker's OAuth client: the project
   *  number must be that of the client that signed in. */
  pickerConfig(ctx: Ctx, conn: Pick<IntegrationConnection, "settings">): PickerConfig | null {
    const settings = conn.settings ?? {};
    let from: Record<string, unknown>;
    if (usesPlatformApp(conn)) from = { ...(edition.oauthApps?.app(ctx, this.key) ?? {}) };
    else if (settings.client_id) from = settings;
    else from = { client_id: this.envCredentials(ctx.env).client_id, app_id: ctx.env.GDRIVE_APP_ID, api_key: ctx.env.GDRIVE_API_KEY };
    const [client_id, app_id, api_key] = ["client_id", "app_id", "api_key"].map((k) => String(from[k] ?? "").trim());
    return client_id && /^\d{1,40}$/.test(app_id) && api_key ? { client_id, app_id, api_key } : null;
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
      let root: Record<string, any> = {};
      try {
        root = (await this.call(api, "GET", "/files/root", { params: { fields: "id" }, missingOk: true })) ?? {};
      } catch (e) {
        // A limited connection may not read My Drive's own folder. Its alias works in queries and as a parent.
        if (!(e instanceof DriveError && e.remoteStatus === 403 && this.limited(api))) throw e;
      }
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

  /** Reads the folders above `parents` that are not known yet, one level at a time, the folders of a level together
   *  (the connection's slots limit the requests in flight). `path` then answers from memory. Files in 20 folders cost
   *  the time of the deepest path, not the sum of all paths. */
  private async warm(api: Api, parents: (string | null)[]): Promise<void> {
    const folders = this.folders(api), root = await this.root(api);
    const unknown = (list: (string | null)[]) => [...new Set(list.filter((x): x is string => Boolean(x) && x !== root && !folders.known.has(x!)))];
    let level = unknown(parents);
    for (let depth = 0; level.length && depth < 50; depth++) {
      const got = await Promise.all(level.map((id) => (ID.test(id)
        ? this.call(api, "GET", `/files/${id}`, { params: { fields: "name,parents", ...ALL_DRIVES }, missingOk: true }) : null)));
      const up: (string | null)[] = [];
      level.forEach((id, i) => {
        const g = got[i];
        const entry: [string, string | null] = g ? [String(g.name ?? ""), (g.parents ?? [null])[0] ?? null] : ["", null];
        folders.known.set(id, entry);
        if (entry[0]) up.push(entry[1]);
      });
      level = unknown(up);
    }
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
    const mine = files.filter((file) => this.isFile(file));
    await this.warm(api, mine.map((file) => (file.parents ?? [null])[0] ?? null));
    const out: RecordData[] = [];
    for (const file of mine) out.push(await this.record(api, file)); // every folder is known: no request
    return out;
  }

  async search(api: Api, _entity: string, text: string, limit: number): Promise<RecordData[]> {
    const query = NOT_FILES + (text.trim() ? ` and name contains '${q(text.trim().slice(0, 200))}'` : "");
    const found = (await this.call(api, "GET", "/files", { params: { q: query, pageSize: Math.min(Math.max(limit, 1), SEARCH_MAX), corpora: "allDrives",
      orderBy: "modifiedTime desc", fields: `files(${FILE_FIELDS})`, ...LISTS } })) ?? {};
    return (await this.records(api, found.files ?? [])).slice(0, limit);
  }

  async fetch(api: Api, _entity: string, ids: string[]): Promise<RecordData[]> {
    // The files are asked together: the connection's slots limit the requests in flight.
    const files = await Promise.all(ids.filter((i) => ID.test(i)).map((i) => this.call(api, "GET", `/files/${i}`, { params: { fields: FILE_FIELDS, ...ALL_DRIVES }, missingOk: true })));
    return this.records(api, files.filter((file): file is Record<string, any> => Boolean(file)));
  }

  async startCursor(api: Api): Promise<Record<string, any>> {
    const got = (await this.call(api, "GET", "/changes/startPageToken", { params: ALL_DRIVES })) ?? {};
    return { page: got.startPageToken ?? null };
  }

  async changes(api: Api, entities: Set<string>, cursor: Record<string, any>, linked: Map<string, Set<string>>): Promise<ChangeSet> {
    if (!entities.has("file")) return { changes: [], cursor: { ...cursor }, more: false };
    if (!cursor.page) return { changes: [], cursor: await this.startCursor(api), more: false };
    // The feed names every change in the Drive, not only the files rows link: one sync reads several pages.
    return readPages(api, cursor, (c) => this.page(api, c, linked));
  }

  /** One page of the change feed after `cursor`. */
  private async page(api: Api, cursor: Record<string, any>, linked: Map<string, Set<string>>): Promise<ChangeSet> {
    const page = (await this.call(api, "GET", "/changes", { params: { pageToken: cursor.page, pageSize: PAGE, includeRemoved: "true", ...LISTS,
      fields: `nextPageToken,newStartPageToken,changes(changeType,removed,fileId,file(${FILE_FIELDS}))` } })) ?? {};
    const folders = this.folders(api);
    // Files nothing links and no trigger wants are dropped by the sync anyway: skip them before their paths are read.
    const mine = linked.get("file") ?? new Set<string>();
    const wanted = api.unlinkedWanted === null || api.unlinkedWanted.has("file");
    const list = ((page.changes ?? []) as Record<string, any>[]).filter((c) => (c.changeType ?? "file") === "file");
    const kept = (c: Record<string, any>) => {
      const file = c.file ?? {};
      return !c.removed && !file.trashed && Object.keys(file).length > 0 && this.isFile(file) && (wanted || mine.has(String(file.id)));
    };
    const moved: string[] = [];
    for (const c of list) {
      const file = c.file ?? {};
      if (file.mimeType !== FOLDER) continue;
      folders.known.delete(String(file.id)); // renamed or moved: read again for the paths under it
      if (!c.removed && !file.trashed && file.id) moved.push(String(file.id));
    }
    await this.warm(api, list.filter(kept).map((c) => (c.file.parents ?? [null])[0] ?? null));
    const out: RemoteChange[] = [];
    for (const c of list) {
      const file = c.file ?? {};
      if (file.mimeType === FOLDER) continue;
      if (c.removed || file.trashed) {
        out.push({ entity: "file", record: recordData(String(c.fileId || file.id || ""), "", { deleted: true }), op: "deleted" });
      } else if (kept(c)) {
        out.push({ entity: "file", record: await this.record(api, file), op: "seen" });
      }
    }
    // The cached files under a renamed or moved folder, with their new path: Drive reports only the folder. They go
    // first, so a file's own change in this page wins.
    const told = new Set(out.map((c) => c.record.id));
    const under: RemoteChange[] = [];
    for (const id of [...new Set(moved)].slice(0, MOVED_FOLDERS)) {
      for (const rec of await this.movedFiles(api, id)) {
        if (told.has(rec.id) || !(wanted || mine.has(rec.id))) continue;
        told.add(rec.id);
        under.push({ entity: "file", record: rec, op: "seen" });
      }
    }
    if (under.length) out.unshift(...under);
    const next = page.nextPageToken;
    return { changes: out, cursor: { page: next || page.newStartPageToken || cursor.page }, more: Boolean(next) };
  }

  /** The cached files under the folder `id`, as records with the path the folder has now. Empty when the path did not
   *  change. The folder's earlier path comes from a cached file right in it: without one, files in its subfolders keep
   *  their path until they change themselves. */
  private async movedFiles(api: Api, id: string): Promise<RecordData[]> {
    const db = api.ctx.db;
    const base = "FROM external_record WHERE connection_id = ? AND entity = 'file' AND deleted = 0";
    const old = db.value<string>(`SELECT json_extract(fields, '$.folder') ${base} AND json_extract(fields, '$.parent') = ? LIMIT 1`, api.connId, id);
    if (!old || old === "/") return [];
    const now = "/" + (await this.path(api, id)).join("/");
    if (now === "/" || now === old) return [];
    const out: RecordData[] = [];
    for (const r of db.raw<{ external_id: string; display: string; status: string | null; fields: string; version: string | null }>(
      `SELECT external_id, display, status, fields, version ${base}
          AND (json_extract(fields, '$.folder') = ? OR substr(json_extract(fields, '$.folder'), 1, ?) = ?) LIMIT ${MOVED_FILES}`,
      api.connId, old, old.length + 1, old + "/")) {
      const fields = (typeof r.fields === "string" ? JSON.parse(r.fields || "{}") : r.fields ?? {}) as Record<string, any>;
      const folder = now + String(fields.folder ?? "").slice(old.length);
      out.push(recordData(r.external_id, r.display, { status: r.status, version: r.version,
        fields: { ...fields, folder, path: folder.replace(/\/+$/, "") + "/" + String(fields.name ?? "") } }));
    }
    return out;
  }

  /** The folder of My Drive at `path` (by names, as typed or in any case), made when `create`. A limited connection
   *  finds only the folders Plugboard made: it makes its own beside a folder of the same name that it cannot see, and
   *  without `create` it says that it cannot see the folder. */
  private folderId(api: Api, path: string, create = false): Promise<string> {
    if (!create) return this.findFolder(api, path, false);
    const key = JSON.stringify([api.ctx.tenant.id, api.connId, path.toLowerCase()]);
    let making = makingFolders.get(key);
    if (!making) {
      making = this.findFolder(api, path, true).finally(() => makingFolders.delete(key));
      makingFolders.set(key, making);
    }
    return making;
  }

  private async findFolder(api: Api, path: string, create: boolean): Promise<string> {
    let current = await this.root(api);
    for (const name of path.replaceAll("\\", "/").split("/").map((p) => p.trim()).filter(Boolean)) {
      const found = (await this.call(api, "GET", "/files", { params: {
        q: `'${current}' in parents and mimeType = '${FOLDER}' and trashed = false and name = '${q(name)}'`, pageSize: 10, orderBy: "createdTime",
        fields: "files(id,name)", ...LISTS } })) ?? {}; // the oldest of several folders of one name, at every upload
      const hits = found.files ?? [];
      if (hits.length) current = String(hits[0].id);
      else if (create) {
        const made = (await this.call(api, "POST", "/files", { params: { ...ALL_DRIVES, fields: "id" }, json: { name, mimeType: FOLDER, parents: [current] } })) ?? {};
        current = String(made.id);
      } else throw new IntegrationError(this.limited(api) ? `Plugboard can't see a folder ${path} in My Drive. ${LIMITED_HELP}` : `My Drive has no folder ${path}`);
    }
    return current;
  }

  /** A page of one folder's files at a time; with `recursive`, its subfolders are queued as each folder starts. A
   *  limited connection asked for every folder gets every file it can see in one list (`EVERYWHERE`): a file chosen
   *  in the picker is often in a folder that the connection cannot see, so a walk through the folders never finds it. */
  async listRecords(api: Api, _entity: string, where: Record<string, any>, after: any = null): Promise<[RecordData[], any]> {
    const folder = cleanPath(String(where.folder ?? ""));
    const recursive = Boolean(where.recursive ?? true);
    let state: { todo: string[]; page: string | null } = after && typeof after === "object" ? { ...after }
      : { todo: [!folder && recursive && this.limited(api) ? EVERYWHERE : await this.folderId(api, folder)], page: null };
    const fid = state.todo[0];
    if (recursive && state.page === null && fid !== EVERYWHERE) state.todo = [...state.todo, ...(await this.subfolders(api, fid))];
    const within = fid === EVERYWHERE ? "" : `'${fid}' in parents and `;
    const page = (await this.call(api, "GET", "/files", { params: { q: `${within}${NOT_FILES}`, pageSize: PAGE, orderBy: "modifiedTime desc",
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
    if (!meta) throw new DriveError(this.limited(api) ? `Google Drive has no such file, or Plugboard may not read it. ${LIMITED_HELP}` : "Google Drive has no such file any more", "notFound", 404);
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
