/** Integrations as `/meta` describes them (backend app/integrations): providers, the kinds of record they offer, and what
 *  a record column (`config.provider`, `config.entity`) links to. */
import type { Connection, EntityMeta, Field, Meta, ProviderMeta, SettingMeta, StepMeta } from "./types";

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

/** What a connection may change in its service, for its settings: null when it can change whatever its provider can (or
 *  holds no records); otherwise the labels of the kinds of record and write targets its credentials allow. */
export function writableLabels(p: ProviderMeta | undefined, c: Connection): string[] | null {
  if (!c.writable || !p) return null;
  const labels = new Map([...p.entities.map((e) => [e.key, e.label] as const), ...p.write_targets.map((t) => [t.key, t.label] as const)]);
  return c.writable.map((k) => labels.get(k) ?? k);
}
