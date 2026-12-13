/** Integrations as `/meta` describes them (backend app/integrations): providers, the kinds of record they offer, and what
 *  a record column (`config.provider`, `config.entity`) links to. */
import type { Connection, EntityMeta, Field, ImportSpecMeta, Meta, ProviderMeta, SettingMeta, StepMeta } from "./types";

export function providerOf(meta: Meta | undefined, key: string | undefined): ProviderMeta | undefined {
  return key ? meta?.integrations.find((p) => p.key === key) : undefined;
}

export function entityOf(meta: Meta | undefined, provider: string | undefined, entity: string | undefined): EntityMeta | undefined {
  return entity ? providerOf(meta, provider)?.entities.find((e) => e.key === entity) : undefined;
}

/** Whether a service has records (record columns, syncing, read-only connections); Slack has only automation steps. */
/** The fields an entity's records carry: what lookups, tokens, imports and pickers offer (not the ones only create steps write). */
export const readableFields = (entity: EntityMeta | undefined) => (entity?.fields ?? []).filter((f) => f.readable);

export const holdsRecords = (p: ProviderMeta | undefined) => !!p?.entities.length;

/** The kind of record a record column links, e.g. QuickBooks' Invoice. */
export const entityOfColumn = (meta: Meta | undefined, field: Field | undefined) =>
  field ? entityOf(meta, field.config.provider, field.config.entity) : undefined;

/** The palette color of one of an entity's statuses. */
export const statusColor = (entity: EntityMeta | undefined, status: string | null | undefined) =>
  status ? entity?.statuses.find((s) => s.label === status)?.color ?? "slate" : undefined;

/** Whether the connection may change `target` (an entity key, or one of its provider's `write_targets`): not read-only, and
 *  its credentials allow it (`writable`, read when it signed in; null: whatever the provider can change). */
export const canWrite = (c: Connection, target?: string | null) =>
  !c.read_only && (!target || !c.writable || c.writable.includes(target));

/** A setting a step changes the service through (`writes`) can't use a read-only connection, nor one whose credentials
 *  can't change `target`: the kind of record of the column it picks, or the `integration` setting's `writes_to` (the
 *  server refuses both too). */
export const writableConnection = (setting: SettingMeta, c: Connection | undefined, target: string | null | undefined = setting.writes_to) =>
  !setting.writes || !c || canWrite(c, target);

/** What a setting that writes may change: the kinds of record its column may link (`entities`), or its `writes_to`. */
const writeTargets = (s: SettingMeta): (string | null | undefined)[] =>
  s.type === "record_column" && Array.isArray(s.entities) && s.entities.length ? s.entities as string[] : [s.writes_to];

/** A step working through a service (a setting naming a provider, or picking a connection) is offered only while a
 *  connection it could use is signed in (`connected`, not pending or needing a new sign-in) and usable by this member, and,
 *  for a setting that changes the service (`writes`), may change one of the things the setting could (the server refuses
 *  the rest too). Steps of services with no such connection aren't offered at all. Undefined `connections` (still loading)
 *  offers none of them. */
export function stepAvailable(step: StepMeta, connections: Connection[] | undefined): boolean {
  return step.settings.every((s) => {
    if (!s.provider && s.type !== "integration") return true;
    return (connections ?? []).some((c) => (!s.provider || c.provider === s.provider) && c.status === "connected" && c.usable
      && writeTargets(s).some((t) => writableConnection(s, c, t)));
  });
}

/** The providers a workspace can connect now. A provider connects one account per workspace unless it says otherwise: then
 *  it leaves the list once connected (one that may connect several, Slack, stays, offering another). */
export const availableProviders = (meta: Meta | undefined, connections: Connection[] | undefined) =>
  (meta?.integrations ?? []).filter((p) => p.multiple_connections || !(connections ?? []).some((c) => c.provider === p.key));

/** The provider `?connect=<key>` opens the connect dialog for: only one the workspace can connect now, only for an admin. */
export const providerToConnect = (key: string | null, meta: Meta | undefined, connections: Connection[] | undefined, admin: boolean) =>
  key && admin ? availableProviders(meta, connections).find((p) => p.key === key) ?? null : null;

// An older server leaves `server_app`, `platform_app`, `limited` and `picker` out: absent means false.
/** The server supplies the provider's OAuth app (a platform app, or the Worker's `<KEY>_CLIENT_ID`): no own keys needed. */
export const serverApp = (p: ProviderMeta | undefined) => !!p?.oauth && !!p.server_app;
/** The connection signs in through the platform's app: it has no own keys, and no webhook address of its own. */
export const platformApp = (c: Connection | undefined) => !!c?.platform_app;

/** The connection reads only the files Plugboard made in the service and the files a person chose in the service's own
 *  picker (Google Drive's `drive.file`): it sees no other folder. */
export const limitedAccess = (c: Connection | undefined) => !!c?.limited;

/** The service's own file picker can open for this member: the server has what it needs (`picker`), and the member
 *  may use the connection. The picker is how a limited connection reaches a file that Plugboard did not make. */
export const canPick = (c: Connection | undefined) => !!c && !!c.picker && c.usable && c.status === "connected";

/** The hint under a folder field of a limited connection; undefined for any other connection. */
export const limitedFolderHint = (c: Connection | undefined, service: string) =>
  limitedAccess(c) ? `Plugboard sees only the folders that it made in ${service}. It does not find a folder that you made there.` : undefined;

/** Credential fields that belong to an OAuth app: its keys, the environment its keys are for (QuickBooks), the
 *  token that checks its webhooks, and the values of its file picker (Google Drive). The server's app brings all of them. */
const APP_FIELDS = new Set([
  "client_id", "client_secret", "environment", "webhook_verifier", "app_id", "api_key",
  // A GitHub App's keys.
  "app_slug", "private_key", "webhook_secret",
]);

const APP_KEYS = new Set(["client_id", "client_secret"]);

/** The credential fields the connect dialog asks for: never the `after_connect` ones (they need the connection first). When
 *  the connection is to use the server's app (`ownApp` false), none of the app's keys, and none of its other fields that
 *  the server no longer requires (the platform's app sets QuickBooks' environment; the Worker's own keys do not). */
export function connectFields(p: ProviderMeta, ownApp: boolean): SettingMeta[] {
  const simple = serverApp(p) && !ownApp;
  return p.credential_fields.filter((f) => !f.after_connect && !(simple && APP_FIELDS.has(f.key) && (APP_KEYS.has(f.key) || !f.required)));
}

/** The credential fields a connection's settings show: all of them, less the app's on a connection through the platform's app. */
export function settingsFields(p: ProviderMeta | undefined, c: Connection): SettingMeta[] {
  const fields = p?.credential_fields ?? [];
  return platformApp(c) ? fields.filter((f) => !APP_FIELDS.has(f.key)) : fields;
}

/** A required field among `fields` (the ones shown) that is still empty. */
export const missingCredential = (fields: SettingMeta[], values: Record<string, string>) =>
  fields.some((f) => f.required && !values[f.key]?.trim());

/** Only the values of the fields shown: a hidden field's value (a select's default) must not reach the server. */
export const shownValues = (fields: SettingMeta[], values: Record<string, string>) =>
  Object.fromEntries(fields.filter((f) => f.key in values).map((f) => [f.key, values[f.key]]));

/** What a connection may change in its service, for its settings: null when it can change whatever its provider can (or
 *  holds no records); otherwise the labels of the kinds of record and write targets its credentials allow. */
export function writableLabels(p: ProviderMeta | undefined, c: Connection): string[] | null {
  if (!c.writable || !p) return null;
  const labels = new Map([...p.entities.map((e) => [e.key, e.label] as const), ...p.write_targets.map((t) => [t.key, t.label] as const)]);
  return c.writable.map((k) => labels.get(k) ?? k);
}

/** A filter that an import's provider defines (`extra_filters` of an import in `/meta`; backend `ImportFilter`): the
 *  entries of the provider's list `choices` (`GET /connections/{id}/choices/{kind}`) to pick from. The import sends what
 *  is picked as `extra_filters: {key: values}`; nothing picked: no filter. */
export interface ImportFilterMeta {
  key: string;
  label: string;
  choices: string;
  multiple: boolean;
  /** Keys of other filters whose chosen values the list depends on (GitHub labels: repositories). */
  context?: string[];
}

/** The longest value of one key of a list's context that the server takes. */
const MAX_CONTEXT_VALUE = 500;

/** The query of a filter's list: the chosen values of the filters it depends on, joined with commas, as many as fit in
 *  one value. Empty when none is chosen. */
export function filterContext(filter: ImportFilterMeta, chosen: Record<string, string[]>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of filter.context ?? []) {
    let joined = "";
    for (const v of chosen[key] ?? []) {
      const next = joined ? `${joined},${v}` : v;
      if (next.length > MAX_CONTEXT_VALUE) break;
      joined = next;
    }
    if (joined) out[key] = joined;
  }
  return out;
}

/** The provider filters that have a value and that the import kind has, as the import sends them; undefined when none
 *  has. A value of a filter of another kind (a label chosen before a change to pull requests) is never sent. */
export function chosenFilters(filters: ImportFilterMeta[], chosen: Record<string, string[]>): Record<string, string[]> | undefined {
  const keys = new Set(filters.map((f) => f.key));
  const out = Object.fromEntries(Object.entries(chosen).filter(([k, v]) => keys.has(k) && v.length));
  return Object.keys(out).length ? out : undefined;
}

/** The provider's own filters of an import (none for most). */
export const importFilters = (spec: ImportSpecMeta | undefined): ImportFilterMeta[] =>
  ((spec as (ImportSpecMeta & { extra_filters?: ImportFilterMeta[] }) | undefined)?.extra_filters) ?? [];

/** The answer of `POST /fields/{id}/records/refresh`: the refresh of a record column runs as a job on the server. */
export interface RecordRefresh { started: boolean; total: number; done: number; batch: number; gap_seconds: number }

/** What to tell the person who started a refresh: how many records, and about how long it takes. */
export function refreshNote(r: RecordRefresh, service: string): string {
  if (!r.total) return "No item of this column links a record";
  const left = Math.max(0, r.total - r.done);
  const minutes = Math.ceil(Math.max(0, Math.ceil(left / Math.max(1, r.batch)) - 1) * r.gap_seconds / 60);
  const time = minutes < 1 ? "It takes a moment." : `It takes about ${minutes} minute${minutes === 1 ? "" : "s"}.`;
  const count = `${r.total.toLocaleString("en-US")} record${r.total === 1 ? "" : "s"}`;
  return r.started ? `Reading ${count} from ${service} again. ${time}` : `A refresh of this column runs already (${r.done.toLocaleString("en-US")} of ${count}). ${time}`;
}

/** An import's day filter: the day as picked (`since`), and when it starts where the reader is (`since_at`, their local
 *  midnight as an ISO time). Providers that read times (Paddle, GitHub) use `since_at`; QuickBooks and Scope compare the
 *  day. No `since_at` for text that is not a day. */
export function sinceFilter(day: string): { since: string; since_at?: string } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return { since: day };
  const start = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(start.getTime()) ? { since: day } : { since: day, since_at: start.toISOString() };
}
