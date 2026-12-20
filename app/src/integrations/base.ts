/** What an integration provider is (integrations/base.py): the records it offers (`EntitySpec`), how to connect to it
 *  (OAuth 2.0), and how to read, search, watch and write its records. The rest of Plugboard (connections, the record cache,
 *  sync, record columns, automations, the settings page) works through this contract only, so a new service is one
 *  `Provider` subclass.
 *
 *  The least a provider implements: `key`, `label`, `entities`, `credentialFields`, and `search` and `fetch`. With `oauth`
 *  set, admins sign in through the provider (authorization-code flow); without it the credentials are the sign-in (an API
 *  key), checked by `accountInfo` when saved, and `authHeaders` says how requests carry them. Without `changes`, the sync
 *  re-reads the records rows link (`fetch`) and reports what differs.
 *
 *  Port notes: network calls are async, everything that reads the record cache is synchronous. Files travel as `Blob`s
 *  (uploads) and `ReadableStream`s (downloads): a Worker has no file objects. HMACs come from WebCrypto, so
 *  `verifyWebhook` may return a promise. */
import type { ActionContext } from "../automations/actions";
import type { Ctx } from "../ctx";
import { type AppTokenRequest, edition } from "../edition";
import { DateTime, toDate, toNumber } from "../formula/values";
import type { Env } from "../env";
import type { IntegrationConnection } from "../models";
import type { PublicApp } from "../services/entitlements";
import { Invalid } from "../services/errors";
import type { Api, ApiResponse } from "./http";

/** `bytes`: a number of bytes (a file's size), shown as "2.4 MB" and counted like a number. */
export const FIELD_TYPES = ["text", "number", "money", "bytes", "date", "bool", "status", "email", "url"];
/** Fields that can name items (imports, `record_item` steps). */
export const NAME_KINDS = ["text", "email", "url"];
/** Connection settings Plugboard keeps beside a provider's plain credentials: no credential may use them. */
export const RESERVED_SETTINGS = ["usable_by", "poll_minutes", "read_only", "writable", "webhook_error", "webhook", "app", "limited"];

/** Whether the connection uses the server's OAuth app (`settings.app`, set when it is made: src/edition.ts `oauthApps`).
 *  It has no client id and no client secret of its own: the server makes its token calls. */
export function usesPlatformApp(conn: Pick<IntegrationConnection, "settings">): boolean {
  return (conn.settings ?? {}).app === "platform";
}
/** Every entity's events; `EntitySpec.events` adds named transitions ("paid", "overdue"…). */
export const BASE_EVENTS: Record<string, string> = { created: "Created", updated: "Changed", deleted: "Deleted" };

/** The provider refused or couldn't be reached; the message is shown as is (run logs, toasts). */
export class IntegrationError extends Invalid {
  /** The service's HTTP status, when the error is its answer (0: none). The original's `status` (taken here by the
   *  response status every ServiceError has). */
  remoteStatus = 0;
  /** The service's own short error code or summary, when it gave one. */
  summary = "";
  /** When the service allows requests again (ms since the epoch), when it said so (a rate limit's reset): a failed sync
   *  waits at least until then (sync.ts `run`). */
  retryAt: number | null = null;
}

/** The poll interval of a connection whose admin chose none (`Provider.pollMinutes`). */
export const DEFAULT_POLL_MINUTES = 15;
/** The shortest poll interval that an admin may choose (`connections.ts` `POLL_MINUTES`). */
export const MIN_POLL_MINUTES = 10;
/** Minutes between polls while webhooks bring the changes (`Provider.webhooksLive`): the poll is then a safety net for a
 *  webhook that came late or never. The admin's interval counts when it is longer. */
export const HOOKED_POLL_MINUTES = 30;
/** A verified webhook in this time means that the service's webhooks arrive (`webhooksLive`). */
export const HOOK_FRESH_MS = 86_400_000;

/** The minutes between syncs that the admin set, else the provider's; never less than `MIN_POLL_MINUTES`. */
export function pollMinutes(conn: { settings: Record<string, any> | null }, provider?: Provider): number {
  return Math.max(MIN_POLL_MINUTES, Math.trunc(Number((conn.settings ?? {}).poll_minutes)) || provider?.pollMinutes || DEFAULT_POLL_MINUTES);
}

/** What `Provider.webhooksLive` reads: an `Api`, or the same facts of a stored connection (the connection's settings). */
export interface HookFacts {
  creds: Record<string, any>;
  platform: boolean;
  lastHookAt: string | null;
}

export class OAuthError extends IntegrationError {
  constructor(message: string, readonly code = "") {
    super(message);
  }
}

/** One field of a record. `writable`: automations may set it; `required`: creating needs it; `readable` false: only
 *  written, so lookups, tokens, imports and pickers leave it out. */
export interface RemoteField {
  key: string;
  label: string;
  kind: string;
  writable: boolean;
  required: boolean;
  hint: string;
  readable: boolean;
}

export function remoteField(key: string, label: string, kind = "text", opts: Partial<RemoteField> = {}): RemoteField {
  return { key, label, kind, writable: false, required: false, hint: "", readable: true, ...opts };
}

/** A kind of record. `statuses`: label → palette color. `lines`: the fields of line items. `files`: each record is a file.
 *  `uploads`: members can send files there. */
export class EntitySpec {
  readonly fields: RemoteField[];
  readonly statuses: Record<string, string>;
  readonly events: Record<string, string>;
  readonly searchable: boolean;
  readonly creatable: boolean;
  readonly updatable: boolean;
  readonly lines: RemoteField[];
  readonly files: boolean;
  readonly uploads: boolean;

  constructor(readonly key: string, readonly label: string, opts: { fields?: RemoteField[]; statuses?: Record<string, string>;
    events?: Record<string, string>; searchable?: boolean; creatable?: boolean; updatable?: boolean; lines?: RemoteField[];
    files?: boolean; uploads?: boolean } = {}) {
    this.fields = opts.fields ?? [];
    this.statuses = opts.statuses ?? {};
    this.events = opts.events ?? {};
    this.searchable = opts.searchable ?? true;
    this.creatable = opts.creatable ?? false;
    this.updatable = opts.updatable ?? false;
    this.lines = opts.lines ?? [];
    this.files = opts.files ?? false;
    this.uploads = opts.uploads ?? false;
  }

  field(key: unknown): RemoteField | null {
    return this.fields.find((f) => f.key === key) ?? null;
  }

  /** A field records carry (not one that's only written). */
  readField(key: unknown): RemoteField | null {
    const f = this.field(String(key ?? ""));
    return f && f.readable ? f : null;
  }

  allEvents(): Record<string, string> {
    return { ...BASE_EVENTS, ...this.events };
  }

  describe(): Record<string, unknown> {
    return {
      key: this.key, label: this.label, fields: this.fields,
      statuses: Object.entries(this.statuses).map(([label, color]) => ({ label, color })),
      events: Object.entries(this.allEvents()).map(([key, label]) => ({ key, label })),
      searchable: this.searchable, creatable: this.creatable, updatable: this.updatable, lines: this.lines,
      files: this.files, uploads: this.uploads,
    };
  }
}

/** `folder`: records in one folder of the service, for file records. `ids`: only the records the person chose in the
 *  service's own picker (`Provider.pickerConfig`), read by id. */
export const IMPORT_FILTERS = ["statuses", "since", "active", "folder", "ids"];

/** UTC offsets reach from -12 to +14 hours: a day's local midnight lies this close to its UTC midnight. */
const MAX_OFFSET_MS = 14 * 3600_000;

/** The import's `since_at`: the instant the reader's day `since` starts where they are (the web app sends its local
 *  midnight). An ISO time to the second with `Z`, or null when it is missing, has no zone, does not parse, or lies more than 14 hours
 *  from the UTC midnight of `since`. A provider that reads times uses it; without it, the day starts at UTC midnight as
 *  before. A provider that compares calendar days (QuickBooks, Scope) reads only `since`. */
export function sinceAt(where: { since?: unknown; since_at?: unknown }): string | null {
  const day = typeof where.since === "string" && /^\d{4}-\d{2}-\d{2}$/.test(where.since) ? where.since : null;
  const at = typeof where.since_at === "string" ? Date.parse(where.since_at) : NaN;
  if (!day || !Number.isFinite(at) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(where.since_at as string)) return null;
  if (Math.abs(at - Date.parse(`${day}T00:00:00Z`)) > MAX_OFFSET_MS) return null;
  return new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Subitems an import can add: records of `entity` whose field `parentField` holds the parent record's id. */
export interface ImportChild {
  key: string;
  label: string;
  entity: string;
  parentField: string;
  fields: string[];
  /** The subitems are records of the import's own kind (GitHub's sub-issues, plan F5). Without it, the registry refuses
   *  a child of the same kind. With it, a record that is also a subitem of another imported record comes in once, as
   *  that subitem (one level: a subitem of a subitem stays an item). */
  sameKind?: boolean;
}

/** A record column an import can add beside the main one, linking the record whose id the main record's `field` holds. */
export interface ImportRelated {
  field: string;
  entity: string;
  label: string;
}

/** A filter of an import that the provider defines, beside `IMPORT_FILTERS` (a GitHub import's repositories): the import
 *  dialog shows the entries of the provider's list `choices` (`Provider.choices`, read through `listChoices`) to pick
 *  from. What the person picks reaches `listRecords` and `countRecords` as `where[key]`: a list of the chosen values
 *  (`multiple`), else one value. Nothing picked: the key is absent. */
export interface ImportFilter {
  key: string;
  label: string;
  choices: string;
  multiple: boolean;
  /** Keys of other filters of the same import whose chosen values the list depends on (GitHub's labels: the chosen
   *  repositories). The import dialog sends them as the list's context (`?repositories=a,b`). Absent: none. */
  context?: string[];
}

/** A board an import makes from a provider's records: one item per record of `entity`. */
export interface ImportSpec {
  key: string;
  label: string;
  description: string;
  entity: string;
  fields: string[];
  groupBy: string[];
  filters: string[];
  sinceLabel: string;
  defaultStatuses: string[];
  children: ImportChild[];
  related: ImportRelated[];
  /** The provider's own filters (`ImportFilter`). Absent: none. */
  extraFilters?: ImportFilter[];
  /** The import's "add new ones" automation keeps the chosen statuses too (`trigger.statuses`): a new record gets an
   *  item only with one of them (GitHub's failed workflow runs). Absent: any status, as before. */
  newStatuses?: boolean;
}

export function importSpec(key: string, label: string, description: string, entity: string, opts: Partial<ImportSpec> = {}): ImportSpec {
  return { key, label, description, entity, fields: [], groupBy: [], filters: [], sinceLabel: "Created on or after", defaultStatuses: [],
    children: [], related: [], extraFilters: [], ...opts };
}

export function describeImport(s: ImportSpec): Record<string, unknown> {
  return {
    key: s.key, label: s.label, description: s.description, entity: s.entity, fields: s.fields, group_by: s.groupBy,
    filters: s.filters, since_label: s.sinceLabel, default_statuses: s.defaultStatuses,
    children: s.children.map((c) => ({ key: c.key, label: c.label, entity: c.entity, fields: c.fields })),
    related: s.related.map((r) => ({ field: r.field, entity: r.entity, label: r.label })),
    // Only when the import has some, so the description of every other import stays as it was.
    ...(s.extraFilters?.length ? { extra_filters: s.extraFilters.map((f) => ({ key: f.key, label: f.label, choices: f.choices, multiple: f.multiple,
      // Only a filter whose list depends on other filters names them: every other filter is described as before.
      ...(f.context?.length ? { context: [...f.context] } : {}) })) } : {}),
  };
}

/** A record as the provider gives it: `display` names it in cells and pickers, `fields` follow the EntitySpec. */
export interface RecordData {
  id: string;
  display: string;
  fields: Record<string, any>;
  status: string | null;
  version: string | null;
  deleted: boolean;
}

export function recordData(id: string, display: string, opts: Partial<RecordData> = {}): RecordData {
  return { id, display, fields: {}, status: null, version: null, deleted: false, ...opts };
}

/** A file's bytes as the service sends them (`Provider.download`): `body` streams them (the caller must drain or cancel
 *  it), `length` when known, and `contentRange` with status 206 when the request asked for part of the file. */
export interface RemoteContent {
  body: ReadableStream<Uint8Array> | null;
  contentType: string;
  length: number | null;
  status: number;
  contentRange: string | null;
  /** When it isn't the record's own name (a Google Doc sent as a PDF). */
  filename: string | null;
}

/** A file response (`Api.stream`) as `download` returns it: its bytes, its length unless the service compressed it on the
 *  way, and its range when it sent part of the file. */
export function streamed(r: Response, contentType: string, filename: string | null = null): RemoteContent {
  const plain = !r.headers.get("content-encoding");
  const length = r.headers.get("content-length");
  return {
    body: r.body, contentType, length: plain && length && /^\d+$/.test(length) ? Number(length) : null,
    status: r.status === 206 ? 206 : 200, contentRange: r.status === 206 ? r.headers.get("content-range") : null, filename,
  };
}

/** One entry of a list a provider's step picks from: what's stored, how it's shown, a note beside it. */
/** A record that a light search found (`Provider.searchLight`): what a picker shows, and no more. */
export interface LightHit {
  id: string;
  name: string;
  status: string | null;
  url: string | null;
}

export interface Choice {
  value: string;
  label: string;
  hint: string;
}

export interface RemoteChange {
  entity: string;
  record: RecordData;
  /** created | updated | deleted | seen (created when the cache lacks it, else updated: a feed that can't tell). */
  op: string;
}

/** What a webhook says changed (`Provider.webhookHints`, the hosted `requestIntegrationSync`): ids of the records it is
 *  about (`nodes`), its event names (`events`), and other references (`refs`, a GitHub commit as `owner/repo@sha`). The
 *  sync keeps them in the connection's cursor as `cursor.hints` (`CursorHints`) until a sync reads them. */
export interface SyncHints {
  nodes: string[];
  events: string[];
  refs?: string[];
}

/** The hints a connection's cursor holds (`cursor.hints`, src/integrations/sync.ts `addHints`): sets without repeats,
 *  in the order they came, at most `HINT_LIMITS` each. `overflow`: more came than a set holds, so some were dropped (a
 *  poll finds them). Absent when there are none. A provider with `readsHints` reads them in `changes` and returns in
 *  its cursor's `hints` only those it did not read yet (no `hints`: it read them all). */
export interface CursorHints {
  nodes: string[];
  events: string[];
  refs: string[];
  overflow?: boolean;
}

/** Facts about a connection for its settings page (`Provider.connectionDetails`): lines of label and value, an optional
 *  list (`more`: how many entries the list leaves out), and an optional link to the service's own settings. */
export interface ConnectionDetails {
  facts: { label: string; value: string }[];
  list?: { label: string; items: string[]; more: number } | null;
  link?: { label: string; url: string } | null;
}

/** `more`: the provider stopped at a page's end; the sync asks again right away. */
export interface ChangeSet {
  changes: RemoteChange[];
  cursor: Record<string, any>;
  more: boolean;
}

/** The pages of a change feed that one sync reads at most (`readPages`). */
export const FEED_PAGES = 10;
/** `readPages` asks for no next page when less than this is left of the sync's network time (`Api.deadline`): the
 *  sync still reads linked records after the feed. */
export const FEED_RESERVE_MS = 60_000;

/** The feed's pages from `cursor` on, as one change set: the next page while `goOn` (default: the page says "more"),
 *  up to `FEED_PAGES`, while the sync has time, and while the cursor moves. A feed that changes all over the account
 *  (Dropbox, Google Drive) then needs no quick sync for each page. A later page that fails ends the read: the pages
 *  before it count, and the next sync asks that page again (and shows its error, if it fails again). */
export async function readPages(api: Api, cursor: Record<string, any>, page: (cursor: Record<string, any>) => Promise<ChangeSet>,
  goOn: (cs: ChangeSet) => boolean = (cs) => cs.more): Promise<ChangeSet> {
  let cs = await page(cursor);
  const changes = [...cs.changes];
  for (let n = 1; n < FEED_PAGES && goOn(cs); n++) {
    if (api.deadline !== null && api.deadline - Date.now() < FEED_RESERVE_MS) break;
    let next: ChangeSet;
    try {
      next = await page(cs.cursor);
    } catch {
      break;
    }
    // The same cursor again: the sync sees it at its next read of this page (`stuck`).
    if (JSON.stringify(next.cursor) === JSON.stringify(cs.cursor)) break;
    changes.push(...next.changes);
    cs = next;
  }
  return { changes, cursor: cs.cursor, more: cs.more };
}

/** Authorization-code flow. `accountParam`: the callback parameter naming the account connected (Intuit's `realmId`). */
export interface OAuth2 {
  authorizeUrl: string;
  tokenUrl: string;
  revokeUrl?: string | null;
  scopes: string[];
  accountParam?: string | null;
}

/** What the service's own file picker needs in the browser (Google's: the project number, the browser API key and the
 *  OAuth client id). It holds no secret. */
export type PickerConfig = Record<string, string>;

export type Snapshot = { display?: string; status?: string | null; fields?: Record<string, any>; deleted?: boolean };
export type CredentialField = Record<string, any> & { key: string; label: string };

function basic(user: string, password: string): string {
  return "Basic " + btoa(unescape(encodeURIComponent(`${user}:${password}`)));
}

export class Provider {
  key = "";
  label = "";
  description = "";
  /** Material Design Icons name, in one color. */
  icon = "puzzle-outline";
  /** The service's own mark: a one-color SVG in `web/public/integrations/`. */
  logo = "";
  docsUrl = "";
  /** Steps shown when connecting; `{redirect_uri}` is filled in. */
  setupHelp = "";
  /** What a workspace admin enters, in automation settings' shape plus `secret` (sealed, never sent back), `help` and
   *  `after_connect`. */
  credentialFields: CredentialField[] = [];
  /** null: the credentials are the sign-in (`accountInfo` checks them when saved). */
  oauth: OAuth2 | null = null;
  entities: Record<string, EntitySpec> = {};
  pollMinutes = DEFAULT_POLL_MINUTES;
  /** What the service allows (its request limits, a metered plan), for the connection's settings. Plain text. */
  limitNote = "";
  /** Requests in flight per connection. */
  maxConcurrency = 5;
  /** Seconds between two slices of "Refresh from <service>" (`refresh.ts`, 100 records a slice). The default suits a
   *  service that is asked once for each record. A provider that reads a slice in one or two requests sets less. */
  refreshGap = 90;
  /** The provider can call `/api/integrations/hooks/<token>` (`verifyWebhook`). */
  webhooks = false;
  /** Plugboard registers that URL with the service itself (`registerWebhook`). */
  registersWebhooks = false;
  /** A workspace may connect several accounts (else one at a time). */
  multipleConnections = false;
  /** What the provider keeps with the tokens that refreshing them keeps too (Dropbox's team root). */
  tokenExtras: string[] = [];
  imports: ImportSpec[] = [];
  /** More settings for the provider's "create a record" step: toggles, handed to `create` as `options`. */
  createSettings: Record<string, any>[] = [];
  /** Lists the provider's steps pick from, read live (`listChoices`): key → what they are. */
  choices: Record<string, string> = {};
  /** What steps without a record column change, for `writeAccess` to name beside entity keys: key → label. */
  writeTargets: Record<string, string> = {};

  /** The access token comes from the app, not from the OAuth refresh flow (a GitHub App's installation token).
   *  `refreshTokens` then asks for a new token (`appTokenRequest`): through the server's app (`OAuthApps.appToken`)
   *  for a connection on it, else with the connection's own app keys (`appToken`). `http.ts` asks for one before the
   *  token expires and once after a 401, as for OAuth. The sign-in is an installation: `signInUrl` starts it and
   *  `finishInstall` finishes it, in place of a code exchange. Needs `oauth` too (the app's own sign-in), which the
   *  rest of the connect flow (own app keys or the server's app, the state) uses as for any OAuth provider. */
  appTokens = false;
  /** `changes` reads the webhook hints in `cursor.hints` (`CursorHints`). Without it, no hint is kept for the
   *  provider's connections. */
  readsHints = false;
  /** The noun of a record that names items (`mentions`), in the names of its trigger and steps: "GitHub: when a pull
   *  request names the item". Only a provider that overrides `mentions` uses it. */
  mentionLabel = "record";
  /** A warning for the setting "Who can use it" of a connection (`usable_by`): what a member can do with it (GitHub:
   *  start any workflow). Shown under the setting. */
  usableByHelp = "";
  /** A sentence added to the help of the trigger "when a <record> names the item": which records name items (GitHub:
   *  only pull requests of people of the repository). */
  mentionNote = "";
  /** Settings of a connection that the provider owns, shown on the connection page beside the common ones (GitHub's
   *  item key prefix): automation settings' shape (`key`, `type` "text", `label`, `help`, `placeholder`). Their values
   *  live in `settings` and pass `connectionSettings`. */
  connectionFields: CredentialField[] = [];
  /** The service can make the admin's own app from a manifest ("Create the GitHub App for me"): the connect dialog offers
   *  it with own keys (`POST /workspaces/{id}/integrations/<key>/manifest`). */
  createsApp = false;

  /** Credential fields that a connection on the server's OAuth app (`usesPlatformApp`) does not have: the app supplies
   *  them, or the server does their work (QuickBooks' webhook verifier). */
  platformFields: string[] = ["client_id", "client_secret"];

  /** SaaS addition: an OAuth app shared by every customer, from the Worker's variables (`<KEY>_CLIENT_ID`,
   *  `<KEY>_CLIENT_SECRET`). A connection's own client id and secret win when entered; with these set, they may be left
   *  empty. */
  envCredentials(env: Env): Record<string, string> {
    if (!this.oauth) return {};
    const vars = env as unknown as Record<string, unknown>;
    const id = vars[`${this.key.toUpperCase()}_CLIENT_ID`];
    const secret = vars[`${this.key.toUpperCase()}_CLIENT_SECRET`];
    return typeof id === "string" && id && typeof secret === "string" && secret ? { client_id: id, client_secret: secret } : {};
  }

  /** `env`: credential fields the Worker's variables supply stop being required. `app`: the server's OAuth app for
   *  this customer (src/edition.ts `oauthApps`), which does the same for `platformFields`. `server_app`: a connection
   *  needs no app keys of its own. */
  describe(env?: Env, app: PublicApp | null = null): Record<string, unknown> {
    const supplied = env ? this.envCredentials(env) : {};
    const platform = this.oauth !== null && Boolean(app) && !supplied.client_id; // the Worker's own variables win
    const given = (k: string) => Boolean(supplied[k]) || (platform && this.platformFields.includes(k));
    return {
      key: this.key, label: this.label, description: this.description, icon: this.icon, logo: this.logo, docs_url: this.docsUrl,
      setup_help: this.setupHelp,
      credential_fields: this.credentialFields.map((f) => (given(f.key) ? { ...f, required: false } : f)),
      server_app: this.oauth !== null && (platform || Boolean(supplied.client_id)),
      oauth: this.oauth !== null, webhooks: this.webhooks, registers_webhooks: this.registersWebhooks,
      multiple_connections: this.multipleConnections,
      connection_fields: this.connectionFields,
      ...(this.usableByHelp ? { usable_by_help: this.usableByHelp } : {}),
      creates_app: this.createsApp,
      write_targets: Object.entries(this.writeTargets).map(([key, label]) => ({ key, label })),
      entities: Object.values(this.entities).map((e) => ({ ...e.describe(), links: this.links(e.key) })),
      imports: this.imports.map(describeImport),
    };
  }

  /** The provider's own settings of a connection (`connectionFields`), checked: `values` is what an admin sent (only
   *  the keys sent change), `current` the stored settings. `creating`: a new connection, which may get defaults. Runs in
   *  the transaction that writes the connection, so a check against other connections holds. Returns the settings to
   *  store. Throws Invalid or Conflict for a value it refuses. */
  connectionSettings(_ctx: Ctx, _conn: Pick<IntegrationConnection, "id" | "workspace_id">, _values: Record<string, any>,
    current: Record<string, any>, _creating: boolean): Record<string, any> {
    return current;
  }

  /** The prefix of item keys (`WEB` of `WEB-120`) that the connection's records use to name items, or null. The item
   *  view offers "Copy key" and "Copy branch name" with it. */
  itemKeyPrefix(_conn: Pick<IntegrationConnection, "settings">): string | null {
    return null;
  }

  /** The related records a record of this kind names (its imports' `related`), which steps can link in record columns. */
  links(entity: string): ImportRelated[] {
    const out = new Map<string, ImportRelated>();
    for (const spec of this.imports) {
      if (spec.entity !== entity) continue;
      for (const r of spec.related) if (!out.has(r.field)) out.set(r.field, r);
    }
    return [...out.values()];
  }

  importSpec(key: string): ImportSpec {
    const spec = this.imports.find((i) => i.key === key);
    if (!spec) throw new IntegrationError(`${this.label} has no import '${key}'`);
    return spec;
  }

  entity(key: string): EntitySpec {
    const spec = this.entities[key];
    if (!spec) throw new IntegrationError(`${this.label} has no records of kind '${key}'`);
    return spec;
  }

  // ── connecting (OAuth 2.0 when `oauth` is set; override for other schemes) ──
  /** What authenticates a request: the OAuth bearer token (refreshed as needed). Credential providers override it. */
  async authHeaders(api: Api): Promise<Record<string, string>> {
    return { Authorization: `Bearer ${await api.accessToken()}` };
  }

  authorizeParams(api: Api, redirectUri: string, state: string): Record<string, string> {
    return { client_id: String(api.creds.client_id ?? ""), response_type: "code", scope: (this.oauth?.scopes ?? []).join(" "),
      redirect_uri: redirectUri, state };
  }

  async exchangeCode(api: Api, code: string, redirectUri: string): Promise<Record<string, any>> {
    return this.tokenRequest(api, { grant_type: "authorization_code", code, redirect_uri: redirectUri });
  }

  async refreshTokens(api: Api): Promise<Record<string, any>> {
    if (this.appTokens) return this.newAppToken(api);
    const refresh = api.tokens.refresh_token;
    if (!refresh) throw new OAuthError("No refresh token", "invalid_grant");
    return this.tokenRequest(api, { grant_type: "refresh_token", refresh_token: String(refresh) });
  }

  async revoke(api: Api): Promise<void> {
    const token = api.tokens.refresh_token || api.tokens.access_token;
    if (this.oauth?.revokeUrl && token && api.platform) {
      await edition.oauthApps?.revoke(api.ctx, this.key, String(token)); // the server holds the client secret
    } else if (this.oauth?.revokeUrl && token) {
      await api.request("POST", this.oauth.revokeUrl, { json: { token }, auth: false, headers: this.clientAuth(api) });
    }
  }

  clientAuth(api: Api): Record<string, string> {
    return { Authorization: basic(String(api.creds.client_id ?? ""), String(api.creds.client_secret ?? "")), Accept: "application/json" };
  }

  async tokenRequest(api: Api, form: Record<string, string>): Promise<Record<string, any>> {
    if (!this.oauth) throw new IntegrationError(`${this.label} has no sign-in`);
    let r: { status: number; body: Record<string, any> };
    if (api.platform) r = await this.platformToken(api, form);
    else {
      const answer = await api.request("POST", this.oauth.tokenUrl, { data: form, auth: false, headers: this.clientAuth(api) });
      r = { status: answer.status, body: (answer.jsonOr({}) ?? {}) as Record<string, any> };
    }
    const body = r.body;
    if (r.status >= 400 || !body.access_token) {
      // Most services send the code alone; Dropbox sends "invalid_client: <why>".
      const error = String(body.error ?? "");
      const i = error.indexOf(":");
      const code = (i < 0 ? error : error.slice(0, i)).trim();
      const why = i < 0 ? "" : error.slice(i + 1).trim();
      throw new OAuthError(`${this.label} refused the sign-in: ${body.error_description || why || code || `HTTP ${r.status}`}`, code);
    }
    const now = Date.now() / 1000;
    const out: Record<string, any> = { access_token: body.access_token, refresh_token: body.refresh_token || api.tokens.refresh_token,
      expires_at: now + (Math.trunc(Number(body.expires_in)) || 3600) };
    // What was granted (`writeAccess` reads it; a refresh that doesn't say keeps it), and what the provider keeps beside the tokens.
    const scope = body.scope || api.tokens.scope;
    if (scope) out.scope = String(scope);
    for (const k of this.tokenExtras) if (k in api.tokens) out[k] = api.tokens[k];
    if (body.x_refresh_token_expires_in) out.refresh_expires_at = now + Math.trunc(Number(body.x_refresh_token_expires_in));
    return out;
  }

  /** `tokenRequest` for a connection on the server's OAuth app: the server adds the client id, the secret and its
   *  redirect address, and gives the provider's answer back unchanged. Only that answer can be an OAuthError. When the
   *  server refuses or cannot be asked, the failure passes (IntegrationError): the connection stays connected, and a
   *  sync tries again later. */
  private async platformToken(api: Api, form: Record<string, string>): Promise<{ status: number; body: Record<string, any> }> {
    const apps = edition.oauthApps;
    const gone = () => new IntegrationError(`Plugboard's ${this.label} app is not available for this workspace now. ` +
      "The connection works again when the app is back. To use your own app keys, add a new connection");
    if (!apps || !apps.app(api.ctx, this.key)) throw gone();
    let r: Response | null;
    let text: string;
    try {
      r = await apps.token(api.ctx, this.key, form.grant_type === "refresh_token"
        ? { grant: "refresh_token", refresh_token: String(form.refresh_token ?? "") } : { grant: "authorization_code", code: String(form.code ?? "") });
      text = r ? await r.text() : "";
    } catch (e) {
      throw new IntegrationError(`Couldn't reach Plugboard's sign-in service for ${this.label}: ${e instanceof Error ? e.name : "Error"}`);
    }
    if (!r) throw new IntegrationError(`Plugboard's sign-in service for ${this.label} is not set up on this server`);
    let body: Record<string, any> = {};
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object") body = parsed;
    } catch {
      // not JSON: the status decides
    }
    const error = body.error;
    if (error === "app_unavailable") throw gone();
    if (error === "rate_limited") throw new IntegrationError(`Too many sign-in requests for ${this.label}: try again in a minute`);
    // Any other answer of the server itself (not the provider's): a failure that passes too.
    if (r.status >= 500 || (r.status >= 400 && typeof error !== "string")) {
      throw new IntegrationError(`Plugboard's sign-in service for ${this.label} did not answer (HTTP ${r.status}): try again in a minute`);
    }
    return { status: r.status, body };
  }

  /** Where the admin goes to sign in (or to install the app, `appTokens`). `state` is signed (with `<slug>~` in front
   *  for a connection on the server's app). Default: `oauth.authorizeUrl` with `authorizeParams`. */
  signInUrl(api: Api, redirectUri: string, state: string): string {
    if (!this.oauth) throw new IntegrationError(`${this.label} has no sign-in`);
    return `${this.oauth.authorizeUrl}?${new URLSearchParams(this.authorizeParams(api, redirectUri, state)).toString()}`;
  }

  /** `appTokens`: the browser came back from the installation to `/integrations/callback` (connections.ts `complete`
   *  calls it after its checks of the state's MAC, nonce and user). `params`: the callback's query without `state`,
   *  `code` and `error`. On the server's app, the account that `oauth.accountParam` names (`installation_id`) is the
   *  one that the server checked and that this connection claimed with the server's one-time `grant` before this call;
   *  `code` is empty. With own app keys there is no server: `code` is the person's sign-in code, and the provider must
   *  check that the person may connect the installation. It sets in `api.settings` what the connection keeps (the
   *  installation id for `appTokenRequest`; settings it changes there are stored, except `RESERVED_SETTINGS`), and may
   *  set `api.tokens` (the first token; else the first request asks for one). `accountInfo(api, params)` runs after it. */
  async finishInstall(_api: Api, _code: string, _params: Record<string, string>, _redirectUri: string): Promise<void> {
    throw new IntegrationError(`${this.label} can't finish an installation`);
  }

  /** The text for an error code that the callback brought (`error`) for this provider, or null for the default text.
   *  Only asked for `appTokens` providers. */
  callbackError(_code: string): string | null {
    return null;
  }

  // ── app tokens (`appTokens`) ──
  /** What the next app token is for. Default: the connection's installation (`settings.installation_id`). */
  appTokenRequest(api: Api): AppTokenRequest {
    return { installation_id: String(api.settings.installation_id ?? "") };
  }

  /** A new app token made with the connection's own app keys (no server app: a self-hosted server, or a connection with
   *  its own keys). Returns the tokens to keep, as `appTokenFrom` gives them. Throw OAuthError with code
   *  `invalid_grant` when the installation is gone (the connection then needs reconnecting); any other error passes. */
  async appToken(_api: Api, _request: AppTokenRequest): Promise<Record<string, any>> {
    throw new IntegrationError(`${this.label}: this connection has no app keys to make a token with`);
  }

  /** The tokens to keep from the provider's token answer: `access_token` (its `token` or `access_token`) and
   *  `expires_at` in seconds (its `expires_at` as a time or in seconds, else `expires_in`, else an hour). */
  appTokenFrom(body: Record<string, any>): Record<string, any> {
    const token = body.token ?? body.access_token;
    if (typeof token !== "string" || !token) throw new IntegrationError(`${this.label} gave no token`);
    const now = Date.now() / 1000;
    let expires = NaN;
    if (typeof body.expires_at === "string") expires = Date.parse(body.expires_at) / 1000;
    else if (typeof body.expires_at === "number") expires = body.expires_at > 1e11 ? body.expires_at / 1000 : body.expires_at;
    if (!Number.isFinite(expires) && Number(body.expires_in) > 0) expires = now + Math.trunc(Number(body.expires_in));
    return { access_token: token, expires_at: Number.isFinite(expires) ? expires : now + 3600 };
  }

  /** The provider refused (its status of 400 or more, and its body) to make a token or to show the installation. A
   *  404 or a 410 (the installation is gone) needs reconnecting (OAuthError `invalid_grant`); anything else passes,
   *  and a later sync tries again. */
  appTokenRefused(status: number, body: Record<string, any>): IntegrationError {
    const why = typeof body.message === "string" && body.message ? `: ${body.message.slice(0, 200)}` : "";
    if (status === 404 || status === 410) return new OAuthError(`${this.label} no longer reaches this installation (HTTP ${status})${why}`, "invalid_grant");
    const e = new IntegrationError(`${this.label} refused a token (HTTP ${status})${why}`);
    e.remoteStatus = status;
    return e;
  }

  /** A new app token for the connection (`appTokens`), through the server's app or the connection's own keys. */
  async newAppToken(api: Api): Promise<Record<string, any>> {
    const request = this.appTokenRequest(api);
    if (!request.installation_id) throw new OAuthError(`${this.label}: this connection has no installation`, "invalid_grant");
    if (!api.platform) return this.appToken(api, request);
    const r = await this.askPlatform(api, (apps) => apps.appToken?.(api.ctx, this.key, request));
    if (r.status >= 400) throw this.appTokenRefused(r.status, r.body);
    return this.appTokenFrom(r.body);
  }

  /** The installation as the server's app sees it (a connection on the server's app only): the provider's answer
   *  (GitHub's `GET /app/installations/{id}`). With own app keys, the provider reads it itself. */
  async appInstallation(api: Api, installationId: string): Promise<Record<string, any>> {
    if (!api.platform) throw new IntegrationError(`${this.label}: only a connection on Plugboard's app reads the installation through Plugboard`);
    const r = await this.askPlatform(api, (apps) => apps.appInstallation?.(api.ctx, this.key, installationId));
    if (r.status >= 400) throw this.appTokenRefused(r.status, r.body);
    return r.body;
  }

  /** A call of the server's app for an app-token provider. The provider's answer comes back as it is. The server's own
   *  refusals (a body with an `error` text) pass as IntegrationError, so the connection stays connected; only
   *  `installation_unknown` (the server no longer maps the installation to this customer) needs reconnecting. */
  private async askPlatform(api: Api, call: (apps: NonNullable<typeof edition.oauthApps>) => Promise<Response | null> | undefined): Promise<{ status: number; body: Record<string, any> }> {
    const apps = edition.oauthApps;
    const gone = () => new IntegrationError(`Plugboard's ${this.label} app is not available for this workspace now. ` +
      "The connection works again when the app is back. To use your own app keys, add a new connection");
    if (!apps || !apps.app(api.ctx, this.key)) throw gone();
    let r: Response | null | undefined;
    let text: string;
    try {
      r = await call(apps);
      text = r ? await r.text() : "";
    } catch (e) {
      throw new IntegrationError(`Couldn't reach Plugboard's ${this.label} app: ${e instanceof Error ? e.name : "Error"}`);
    }
    if (!r) throw new IntegrationError(`Plugboard's ${this.label} app is not set up on this server`);
    let body: Record<string, any> = {};
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed;
    } catch {
      // not JSON: the status decides
    }
    const error = body.error;
    if (error === "app_unavailable") throw gone();
    if (error === "rate_limited") throw new IntegrationError(`Too many token requests for ${this.label}: try again in a minute`);
    if (error === "installation_unknown") {
      throw new OAuthError(`Plugboard's ${this.label} app no longer reaches this installation: connect again`, "invalid_grant");
    }
    if (r.status >= 500 || (r.status >= 400 && typeof error === "string")) {
      throw new IntegrationError(`Plugboard's ${this.label} app did not answer (HTTP ${r.status}): try again in a minute`);
    }
    return { status: r.status, body };
  }

  /** The account id that the server's webhooks name for this connection (the hosted accounts report, `OAuthApps.account`).
   *  Default: the connection's account. GitHub: its installation. */
  routingAccount(conn: Pick<IntegrationConnection, "account_id" | "settings">): string | null {
    return conn.account_id;
  }

  /** The account connected (id, name), once tokens exist (OAuth; `params` are the callback's) or once credentials are
   *  entered (throw IntegrationError when they don't work). A connection never switches account, and record columns whose
   *  connection was removed carry on with a new one for the same account, so return a stable id when there is one. */
  async accountInfo(_api: Api, _params: Record<string, string>): Promise<[string | null, string]> {
    return [null, this.label];
  }

  /** What these credentials may change in the service: entity keys and `writeTargets` keys, asked once signed in and kept
   *  on the connection (`settings.writable`). null: whatever the provider can change. */
  async writeAccess(_api: Api): Promise<Set<string> | null> {
    return null;
  }

  /** Whether these tokens reach only a part of the account: the files that Plugboard made, and the files that the
   *  person chose in the service's own picker (Google's `drive.file`). null: the provider has no such limit, or the
   *  tokens do not say. Kept on the connection at each sign-in (`settings.limited`). */
  limitedAccess(_tokens: Record<string, any>): boolean | null {
    return null;
  }

  /** The values the service's own file picker needs in the browser, for this connection. null: the provider has no
   *  picker, or the server does not have the values. The picker gives a limited connection (`limitedAccess`) its
   *  access to more files. */
  pickerConfig(_ctx: Ctx, _conn: Pick<IntegrationConnection, "settings">): PickerConfig | null {
    return null;
  }

  // ── records ──
  async search(_api: Api, _entity: string, _q: string, _limit: number): Promise<RecordData[]> {
    throw new IntegrationError(`${this.label} records of this kind can't be searched`);
  }

  /** The picker's search when a whole record costs the service much more than its name (GitHub: a pull request's
   *  counts). The hits are not records and are never stored: the route answers a cached record from the cache and
   *  marks any other hit `pending`, and `/records/pick` reads the one that a person picks. null (the default, and for
   *  a search this way does not cover): the route calls `search`. */
  async searchLight(_api: Api, _entity: string, _q: string, _limit: number): Promise<LightHit[] | null> {
    return null;
  }

  /** These records, by id (unknown ones left out); the sync uses it to fill the cache and, without `changes`, to poll. */
  async fetch(_api: Api, _entity: string, _ids: string[]): Promise<RecordData[]> {
    throw new IntegrationError(`${this.label} records of this kind can't be read`);
  }

  /** Where syncing starts: changes before connecting aren't events. */
  async startCursor(_api: Api): Promise<Record<string, any>> {
    return {};
  }

  /** What changed among these kinds since `cursor`. `linked`: ids rows link to, per kind, for a provider that has to
   *  re-read them (this default polls them, so records nothing links are never seen and `created` never happens). */
  async changes(api: Api, entities: Set<string>, cursor: Record<string, any>, linked: Map<string, Set<string>>): Promise<ChangeSet> {
    const out: RemoteChange[] = [];
    for (const e of [...entities].sort()) {
      for (const rec of await this.fetch(api, e, [...(linked.get(e) ?? [])].sort())) {
        out.push({ entity: e, record: rec, op: rec.deleted ? "deleted" : "updated" });
      }
    }
    return { changes: out, cursor: { ...cursor }, more: false };
  }

  /** One page of the records matching `where`, newest first, and where the next page starts (null after the last), for
   *  imports. `where` may hold `statuses`, `since`, `active` and `parents` with `parent_field`. */
  async listRecords(_api: Api, _entity: string, _where: Record<string, any>, _after: any = null): Promise<[RecordData[], any]> {
    throw new IntegrationError(`${this.label} records of this kind can't be listed`);
  }

  /** About how many records `listRecords` would give, for the import's preview; null when the service can't say cheaply. */
  async countRecords(_api: Api, _entity: string, _where: Record<string, any>): Promise<number | null> {
    return null;
  }

  /** A new record. `options`: the step's `createSettings`, and `item_id`, the item it's made for. */
  async create(_api: Api, _entity: string, _values: Record<string, any>, _lines: Record<string, any>[],
    _options: Record<string, any> | null = null): Promise<RecordData> {
    throw new IntegrationError(`${this.label} records of this kind can't be created`);
  }

  async update(_api: Api, _entity: string, _externalId: string, _values: Record<string, any>): Promise<RecordData> {
    throw new IntegrationError(`${this.label} records of this kind can't be changed`);
  }

  /** Today's date (ISO) for the statuses of the connection's records (`status`): the day in the connection's time zone
   *  when the provider keeps one. Default: the UTC date. */
  today(_conn: Pick<IntegrationConnection, "settings">, now: Date = new Date()): string {
    return now.toISOString().slice(0, 10);
  }

  /** The record's status label (one of the spec's `statuses`), from its normalized fields; recomputed daily, so it may
   *  depend on the date (`today`: an ISO date). */
  status(_entity: string, _fields: Record<string, any>, _today: string): string | null {
    return null;
  }

  /** Named events (`EntitySpec.events`) between two snapshots (`{status, fields}`; old is null when new). */
  transitions(entity: string, old: Snapshot | null, nw: Snapshot): string[] {
    const before = old?.status;
    const after = nw.status;
    const spec = this.entities[entity];
    if (!spec || before === after || !after) return [];
    return Object.entries(spec.events).filter(([, label]) => label === after).map(([k]) => k);
  }

  /** The entries of one of `choices` (Slack's channels), for a step's picker or an import's filter. `context`: what the
   *  list depends on, from the query of the choices route (`{repo: "owner/name"}` for a repository's labels); empty
   *  when the caller sends none. A list that does not depend on anything ignores it. */
  async listChoices(_api: Api, kind: string, _context: Record<string, string> = {}): Promise<Choice[]> {
    throw new IntegrationError(`${this.label} has no list of ${kind}`);
  }

  /** A webhook's signature. `creds`: the connection's settings and secrets, with `webhook` (what `registerWebhook`
   *  returned) for a provider that registers its own. `headers`: lowercase names. */
  verifyWebhook(_creds: Record<string, any>, _headers: Record<string, string>, _body: Uint8Array): boolean | Promise<boolean> {
    return false;
  }

  /** What a webhook that `verifyWebhook` accepted says changed (the connection's own webhook address), for a provider
   *  with `readsHints`. null: nothing (the sync reads the feed as usual). */
  webhookHints(_headers: Record<string, string>, _body: Uint8Array): SyncHints | null {
    return null;
  }

  /** Whether a webhook's hints (`SyncHints`, from the server or the connection's own webhook address) concern this
   *  connection at all. false: they are dropped and no sync is queued (GitHub: a workflow run of a repository that no
   *  board watches). Synchronous: it may read the database, never the network. Default: true. */
  hintsWanted(_ctx: Ctx, _conn: IntegrationConnection, _hints: SyncHints): boolean {
    return true;
  }

  /** The writable fields of a kind that name accounts of people (GitHub: the assignees). In such a value of the steps
   *  "Create a record" and "Update the linked record", a token of a People column (`{Owner}`, `{@Owner}`) gives the
   *  people's accounts at the service (`peopleAccounts`), not their names. Default: none. */
  peopleFields(_entity: string): string[] {
    return [];
  }

  /** The escape of board values in a writable field of the steps "Create a record" and "Update the linked record": the
   *  step renders the field's template with it, so only the values from the board are escaped and the template's own
   *  text stays as written (GitHub: Markdown, `escapeValue`). null: the values go as they are. Default: null. */
  valueEscape(_entity: string, _key: string): ((text: string) => string) | null {
    return null;
  }

  /** The accounts at the service of these people of the workspace, as the service's write takes them. `missing`: the
   *  names of the people without an account. Only called for a provider with `peopleFields`. */
  async peopleAccounts(_a: ActionContext, _api: Api, _userIds: string[]): Promise<{ accounts: string[]; missing: string[]; reason: string }> {
    return { accounts: [], missing: [], reason: "" };
  }

  /** What a write asked that the record read again after it does not show (the service dropped it without an error),
   *  for the run log of "Update the linked record". Default: nothing. */
  notApplied(_entity: string, _values: Record<string, unknown>, _after: RecordData): Record<string, unknown> {
    return {};
  }

  /** The minutes from the end of a good sync to the next one (`next_sync_at`). `poll`: the admin's or the provider's
   *  interval (`pollMinutes`); `cursor`: the provider's cursor after the sync. Default: `poll`, and at least
   *  `HOOKED_POLL_MINUTES` while webhooks bring the changes (`webhooksLive`), since each webhook queues a sync of its own. */
  syncMinutes(api: Api, _cursor: Record<string, any>, poll: number, now: Date): number {
    return this.webhooksLive(api, now) ? Math.max(poll, HOOKED_POLL_MINUTES) : poll;
  }

  /** Whether webhooks bring the changes now, so that polls can be rarer. Default: a verified webhook arrived in the last
   *  day (`last_hook_at`, `HOOK_FRESH_MS`). A webhook that was set up but never arrives keeps the poll interval. */
  webhooksLive(api: HookFacts, now: Date): boolean {
    const at = api.lastHookAt ? Date.parse(api.lastHookAt) : NaN;
    return this.webhooks && Number.isFinite(at) && now.getTime() - at < HOOK_FRESH_MS;
  }

  /** Seconds to wait before the same request again, when this answer says that the service limits the requests (a
   *  limit that the service tells with another status than 429), else null. `attempt` counts from 0. A 429 needs no
   *  override: `Retry-After`, else 1, 2, 4… seconds (http.ts). */
  rateLimitWait(_r: ApiResponse, _attempt: number): number | null {
    return null;
  }

  /** With `registersWebhooks`: have the service call `url` when records change, at each sign-in. `kept`: what the last
   *  call returned. Returns what to keep, sealed with the credentials. IntegrationError: there's no webhook, and why. */
  async registerWebhook(_api: Api, _url: string, _kept: Record<string, any>): Promise<Record<string, any>> {
    throw new IntegrationError(`${this.label} can't register webhooks`);
  }

  /** The connection is being removed: take its webhook out of the service (best effort). */
  async unregisterWebhook(_api: Api, _kept: Record<string, any>): Promise<void> {}

  // ── files (`EntitySpec.files`) ──
  /** What Files views show of a file record, from its cached fields. `version` changes with the content. */
  fileRef(_entity: string, fields: Record<string, any>, version: string | null): Record<string, unknown> {
    const size = fields.size;
    return {
      name: String(fields.name ?? ""), size: typeof size === "number" ? Math.trunc(size) : 0,
      content_type: String(fields.content_type || "application/octet-stream"),
      created_at: String(fields.modified_at || fields.modified || "") || null, version,
    };
  }

  /** The file's bytes, streamed, or the part `range` (a `Range` header) asks for. */
  async download(_api: Api, _entity: string, _externalId: string, _range: string | null = null): Promise<RemoteContent> {
    throw new IntegrationError(`${this.label} files can't be read`);
  }

  /** A small picture of the file (`size` "tile" or "large"), or null when the service has none for its kind. */
  async thumbnail(_api: Api, _entity: string, _externalId: string, _size: string): Promise<Uint8Array | null> {
    return null;
  }

  /** A new file record from these bytes, in the connection's upload folder, or in `folder` under it. */
  async upload(_api: Api, _entity: string, _file: Blob, _filename: string, _contentType: string, _size: number, _folder = ""): Promise<RecordData> {
    throw new IntegrationError(`${this.label} can't take files`);
  }

  /** Move a file Plugboard stored there to the service's trash. A file that's gone already is no error. */
  async trash(_api: Api, _entity: string, _externalId: string): Promise<void> {
    throw new IntegrationError(`${this.label} can't remove files`);
  }

  /** The items a record of this kind names, from its fields (F7, src/integrations/sync.ts `dispatch`). `rows`: item ids
   *  that the record names by their address. `keys`: item keys that the provider cannot resolve itself (`WEB-120`):
   *  `resolveKey` resolves them for a connection. `closes`: the part of `rows` and `keys` that the record closes. null:
   *  records of this kind name no items. The sync calls it with empty fields (`{}`) to learn which kinds can name
   *  items: give empty lists then, not null, for such a kind. The default: no kind names items. */
  mentions(_entity: string, _fields: Record<string, any>): { rows: string[]; keys: string[]; closes: string[] } | null {
    return null;
  }

  /** The item (a row id) that `key` (one of `mentions`' `keys`) names for this connection, or null. The sync then
   *  keeps it only when it is a live top-level item of a board in the connection's workspace. Synchronous: it may read
   *  the database (`ctx.db`), never the network. */
  resolveKey(_ctx: Ctx, _conn: IntegrationConnection, _key: string): string | null {
    return null;
  }

  /** `matches` for a record of the connection `conn`, from the sync. A provider can read the connection's settings here
   *  (GitHub: a repository that a filter names by an earlier name). Default: `matches`. */
  matchesFor(_conn: IntegrationConnection, entity: string, record: RecordData, where: Record<string, any>): boolean {
    return this.matches(entity, record, where);
  }

  /** The part of a record-created trigger's `where` (`whereOf`) that a refused record must pass now to be asked again at
   *  its next change (records.ts `HELD`): what a later change of the record can still make true is left out. null: the
   *  record never waits. Default: the trigger's statuses (an import's `newStatuses`) can change; without statuses it
   *  never waits. */
  waitWhere(where: Record<string, any>): Record<string, any> | null {
    if (!Array.isArray(where.statuses) || !where.statuses.length) return null;
    const { statuses: _statuses, ...rest } = where;
    return rest;
  }

  /** Whether a record passes an import's filters: the import's "add new ones" automation adds items only for those. */
  matches(_entity: string, record: RecordData, where: Record<string, any>): boolean {
    const statuses = where.statuses as string[] | undefined;
    if (statuses?.length && !statuses.includes(record.status as string)) return false;
    const folder = String(where.folder ?? "").trim();
    if (folder) return inFolder(String(record.fields.path ?? ""), folder, where.recursive ?? true ? true : false);
    return true;
  }

  /** `changes` as the record cache explains them, read before they're stored (only reads it): a service whose feed names
   *  a deleted record by something other than its id (Dropbox: its path) finds the record here. Synchronous. */
  settle(_ctx: Ctx, _connectionId: string, changes: RemoteChange[]): RemoteChange[] {
    return changes;
  }

  /** What a GET to the connection's webhook URL answers (Dropbox's `challenge`); null: 404. */
  hookChallenge(_query: Record<string, string>): string | null {
    return null;
  }

  /** What the connection page shows of the connected account beyond its name (GitHub: the repositories the
   *  installation reaches, and where to change them), from the connection's settings. null: nothing more. */
  connectionDetails(_ctx: Ctx, _conn: IntegrationConnection): ConnectionDetails | null {
    return null;
  }

  /** Where the record opens in the provider's own app. `fields`: the cached record's, when the address needs them. */
  webUrl(_conn: IntegrationConnection, _entity: string, _externalId: string, _fields: Record<string, any> | null = null): string | null {
    return null;
  }

  /** Whether a request could change something in the service: a read-only connection refuses those. `body`: what the
   *  request sends (`RequestOpts.json`, `data` or `content`; a `Blob` for `Api.stream`), for a service whose reads can be
   *  POSTs (GitHub's GraphQL queries). Providers that do not need it ignore it. */
  isWrite(method: string, _url: string, _body?: unknown): boolean {
    return !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase());
  }
}

export type { ApiResponse };

/** A folder path as typed, tidied: `/a/b` (capitals kept), "" for the top. */
export function cleanPath(path: unknown): string {
  const parts = String(path ?? "").replaceAll("\\", "/").split("/").map((p) => p.trim()).filter((p) => p && p !== ".");
  return parts.length ? "/" + parts.join("/") : "";
}

/** A folder path as Plugboard compares them: `cleanPath`, lowercase (as Dropbox compares paths). */
export function folderPath(path: unknown): string {
  return cleanPath(path).toLowerCase();
}

/** The connection's upload folder (`cleanPath`). */
export function uploadFolder(api: Api): string {
  return cleanPath(String(api.creds.upload_folder ?? ""));
}

/** Where uploads go: the connection's upload folder, and `folder` under it ("" for the top). */
export function uploadPath(api: Api, folder = ""): string {
  return cleanPath(`${uploadFolder(api)}/${folder}`);
}

/** Whether a file's path (`/a/b/c.pdf`) is in `folder` (directly, or anywhere under it when `recursive`). */
export function inFolder(filePath: string, folder: string, recursive = true): boolean {
  const p = folderPath(filePath);
  const parent = p.slice(0, Math.max(0, p.lastIndexOf("/")));
  const root = folderPath(folder);
  return parent === root || (recursive && (root === "" || parent.startsWith(root + "/")));
}

/** A file's type from its name (Python's `mimetypes.guess_type`, the kinds people keep in Dropbox). */
const MIME: Record<string, string> = {
  pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  svg: "image/svg+xml", bmp: "image/bmp", tif: "image/tiff", tiff: "image/tiff", heic: "image/heic", ico: "image/vnd.microsoft.icon",
  txt: "text/plain", csv: "text/csv", html: "text/html", htm: "text/html", css: "text/css", md: "text/markdown", xml: "application/xml",
  json: "application/json", js: "text/javascript", zip: "application/zip", gz: "application/gzip", tar: "application/x-tar",
  "7z": "application/x-7z-compressed", rar: "application/vnd.rar",
  doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text", ods: "application/vnd.oasis.opendocument.spreadsheet", rtf: "application/rtf",
  mp3: "audio/mpeg", wav: "audio/x-wav", m4a: "audio/mp4", ogg: "audio/ogg", flac: "audio/flac",
  mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", avi: "video/x-msvideo", mkv: "video/x-matroska", m4v: "video/mp4",
  eps: "application/postscript", ai: "application/postscript", psd: "image/vnd.adobe.photoshop", ics: "text/calendar",
};

export function guessType(name: string): string | null {
  const i = name.lastIndexOf(".");
  return i < 0 ? null : MIME[name.slice(i + 1).toLowerCase()] ?? null;
}

/** Python's `urllib.parse.quote(s, safe)`: everything but letters, digits, `_.-~` and `safe` percent-encoded. */
export function quote(s: unknown, safe = "/"): string {
  let out = encodeURIComponent(String(s ?? "")).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  for (const ch of safe) out = out.replaceAll(encodeURIComponent(ch), ch);
  return out;
}

/** A rendered value as an ISO day (`to_date(value)`, its date part); throws when it isn't a date. */
export function isoDay(value: unknown): string {
  const d = toDate(value);
  if (d === null) throw new RangeError("not a date");
  if (d instanceof DateTime) return new Date(d.ms + d.offsetMin * 60_000).toISOString().slice(0, 10);
  return `${String(d.y).padStart(4, "0")}-${String(d.m).padStart(2, "0")}-${String(d.d).padStart(2, "0")}`;
}

/** A number in a value of a remote step (a rendered template), as `toNumber` reads it (strict), with one more rule: a
 *  comma must group three digits before the decimal point ("1,250.00"). Text such as "12,50" (a decimal comma) or "1,2"
 *  is refused: `toNumber` drops every comma, and 1250 would go to the service. The result must be finite. Throws
 *  RangeError for text that is not such a number. */
export function remoteNumber(value: unknown): number {
  if (typeof value === "string") {
    const t = value.trim().replace(/[$€£%]/g, "").trim();
    if (t.includes(",") && !/^[+-]?\d{1,3}(,\d{3})+(\.\d+)?$/.test(t)) throw new RangeError(`'${value}' is not a number`);
  }
  const n = toNumber(value, { strict: true });
  if (!Number.isFinite(n)) throw new RangeError(`'${value}' is not a number`);
  return n;
}

/** The error of a write that the service answered with a server error (5xx): the service can have made the change
 *  before it failed, as after a timeout. `detail`: the service's message. */
export function unsureWrite(label: string, detail: string): IntegrationError {
  return new IntegrationError(`${label} answered with an error (${detail}), so the change may or may not have been made: check ${label} before running it again`);
}

/** Today's date (ISO) in the IANA time zone `zone`, or in UTC when `zone` is empty or unknown. */
export function todayInZone(zone: unknown, now: Date = new Date()): string {
  if (typeof zone === "string" && zone && zone !== "UTC") {
    try {
      return new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
    } catch {
      // An unknown zone: UTC.
    }
  }
  return now.toISOString().slice(0, 10);
}

/** Whether `zone` is an IANA time zone that this runtime knows. */
export function knownZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** Python's `round(x, digits)`, near enough for money and quantities. */
export function roundTo(x: number, digits: number): number {
  const k = 10 ** digits;
  return Math.round((x + Number.EPSILON) * k) / k;
}

/** Now as Python's `datetime.now(timezone.utc).isoformat(timespec="seconds")` writes it (cursors keep the format). */
export function isoSeconds(at: Date = new Date()): string {
  return at.toISOString().slice(0, 19) + "+00:00";
}

/** `datetime.fromisoformat`, in UTC when the text names no zone; null when it isn't a time. */
export function parseWhen(value: unknown): Date | null {
  const s = String(value ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}/.test(s)) return null;
  const zoned = /(Z|[+-]\d{2}:?\d{2})$/i.test(s) || s.length <= 10;
  const t = Date.parse(zoned ? s : s + "Z");
  return Number.isNaN(t) ? null : new Date(t);
}
