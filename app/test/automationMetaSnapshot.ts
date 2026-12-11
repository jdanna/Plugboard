/** The automation part of `/meta` (src/api/routes/boards.ts `meta`) as one JSON value, for the baseline test
 *  automationMeta.test.ts. Triggers and steps are keyed by their `key`. The descriptions are left out: they are help
 *  text, and a saved automation does not hold them. Everything else that a saved automation or the editor reads is in. */
import "../src/automations";
import { ACTIONS } from "../src/automations/actions";
import { EXTRA_TOKENS, SUBITEM_TOKENS } from "../src/automations/tokens";
import { TRIGGERS } from "../src/automations/triggers";
import "../src/integrations";
import { PROVIDERS } from "../src/integrations/registry";

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** A plain JSON copy: `undefined` values go away, as they do in the `/meta` answer. */
const plain = (v: unknown): Json => JSON.parse(JSON.stringify(v)) as Json;

const byKey = <T>(list: [string, T][]): Record<string, T> => Object.fromEntries(list);

export function metaSnapshot(): Record<string, Json> {
  const triggers = byKey([...TRIGGERS.values()].map((t) => {
    const { description: _d, ...rest } = t.describe();
    return [t.key, plain(rest)];
  }));
  const actions = byKey([...ACTIONS.values()].map((a) => {
    const { description: _d, ...rest } = a.describe();
    return [a.key, plain({ ...rest, outputs: a.outputs, writes: a.writes, network: a.network })];
  }));
  const tokens: Record<string, Json> = {};
  for (const [token, label] of Object.entries(EXTRA_TOKENS)) tokens[token] = { label };
  for (const [token, label] of Object.entries(SUBITEM_TOKENS)) tokens[token] = { label, subitem: true };
  for (const a of ACTIONS.values()) for (const [token, label] of Object.entries(a.outputs ?? {})) tokens[token] = { label, step: a.key };
  // What the settings `record_column`, `record_event`, `remote_values`, `remote_lines`, `remote_field` and
  // `record_links` read: each provider's kinds of record, their fields, events, statuses, lines and links.
  const providers = byKey([...PROVIDERS.values()].map((p) => [p.key, plain({
    label: p.label,
    create_settings: p.createSettings,
    choices: p.choices,
    write_targets: p.writeTargets,
    imports: byKey(p.imports.map((i) => [i.key, { entity: i.entity, fields: i.fields, group_by: i.groupBy, filters: i.filters,
      children: byKey(i.children.map((c) => [c.key, { entity: c.entity, parent_field: c.parentField, fields: c.fields }])),
      related: byKey(i.related.map((r) => [r.field, { entity: r.entity, label: r.label }])) }])),
    entities: byKey(Object.values(p.entities).map((e) => [e.key, {
      label: e.label, creatable: e.creatable, updatable: e.updatable, files: e.files, uploads: e.uploads, searchable: e.searchable,
      statuses: e.statuses, events: e.allEvents(),
      fields: byKey(e.fields.map((f) => [f.key, f])),
      lines: byKey(e.lines.map((f) => [f.key, f])),
      links: byKey(p.links(e.key).map((l) => [l.field, { entity: l.entity, label: l.label }])),
    }])),
  })]));
  return { triggers: plain(triggers), actions: plain(actions), tokens, providers };
}
