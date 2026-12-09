/** Automation steps on integration records, for every provider (integrations/automations.py): triggers for new records
 *  and for changes to linked ones, and actions creating or changing records, each registered per provider ("QuickBooks:
 *  add an item for each new record", key `quickbooks.record_created`; "QuickBooks: create a record", `quickbooks.record_create`).
 *  Their settings read the providers' entity specs from `/meta`:
 *
 *  - `record_column`: a record column on the board (`provider`, `entities` and `needs` "creatable"/"updatable" narrow it);
 *  - `record_event`: one of the column's entity's events (`record_key`: the setting naming the column; `exclude`);
 *  - `remote_values`: templates per writable field of that entity (`mode` "create" or "update");
 *  - `remote_lines`: line items, one from templates or one per subitem (`{source: "single"|"subitems", values}`);
 *  - `integration`: a connection of `provider`, for steps that need no column (`writes_to`: the write target it changes);
 *  - `remote_field`: one of the column's entity's fields (`kinds` narrows them; `empty` names the choice of none);
 *  - `record_links`: record columns on the board for the related records the entity names (`Provider.links`), by field;
 *  - `toggle`: on or off; with `entities`, shown only when the column links one of those kinds;
 *  - `remote_choice`: an entry of one of the provider's lists (`Provider.listChoices`), or text typed in its place.
 *
 *  Automations bypass access checks, so `checkStep` (set as `extensions.checkStep`) validates these when saved, and
 *  `RemoteAction` re-checks what may have changed since (the column, its connection). Steps that change the service
 *  (`RemoteAction.writes`) mark their column and connection settings `writes`; saving one on a read-only connection is
 *  refused, as is changing a kind of record the connection's credentials can't (`Provider.writeAccess`).
 *
 *  Port notes: every remote step is a network step (`static network = true`): the engine awaits it without a
 *  transaction, and the step writes in one synchronous stretch (`a.ctx.db.tx`) after the service answered.
 *  `registerSteps(provider)` registers a provider's generic steps; integrations/index.ts calls it per provider, then the
 *  provider's own (`<provider>/actions.ts`). */
import { Action, type ActionClass, type ActionContext, ACTIONS, type Setting, StopAutomation, extensions, register as registerAction } from "../automations/actions";
import { TokenContext } from "../automations/tokens";
import { TRIGGERS, Trigger, type TriggerClass, register as registerTrigger } from "../automations/triggers";
import type { Ctx } from "../ctx";
import { fieldType } from "../fields/base";
import type { Automation, Board, Field, Group, IntegrationConnection } from "../models";
import type { Actor } from "../services/actor";
import { BoardService } from "../services/boards";
import { Invalid } from "../services/errors";
import { type DomainEvent, RECORD_CHANGED } from "../services/events";
import { boardFields } from "../services/fields";
import { DataGraph } from "../services/graph";
import { GROUP_COLORS } from "../services/monday/mapping";
import { RowService } from "../services/rows";
import { type EntitySpec, IntegrationError, NAME_KINDS, type Provider, type RecordData } from "./base";
import * as connections from "./connections";
import { OTHER, groupName, itemName } from "./imports";
import * as records from "./records";
import { PROVIDERS, getProvider } from "./registry";
import * as sync from "./sync";

export const MAX_LINES = 100;

/** A record items link changed. Registered once per provider (`<provider>.record_changed`), listing its columns only.
 *  Items just added for new records are `RecordCreatedTrigger`'s, not this one's. */
export class RecordTrigger extends Trigger {
  static key = "record_changed";
  static label = "When a linked record changes";
  static description = "A record an item links in the column changes: an invoice is paid, an estimate accepted, a name edited…";
  static events = [RECORD_CHANGED];
  static settings: Setting[] = [
    { key: "field_id", type: "record_column", label: "Record column", required: true },
    { key: "event", type: "record_event", label: "When it's", record_key: "field_id", exclude: ["created"] },
  ];

  matches(event: DomainEvent, boardId: string): boolean {
    if (!super.matches(event, boardId) || event.data.added || event.data.field_id !== String(this.config.field_id ?? "")) return false;
    const want = this.config.event || "any";
    return want === "any" || ((event.data.events as string[]) ?? []).includes(want);
  }
}

/** A record of the column's kind was created in the service: the sync adds an item linking it (one per board, unless an
 *  item links it already), then this runs on it (`<provider>.record_created`). Adding the item is enough, so it needs no
 *  steps (`acts`): an import's "add new ones" automation has none unless it also keeps groups. */
export class RecordCreatedTrigger extends Trigger {
  static key = "record_created";
  static label = "Add an item for each new record";
  static description = "This trigger adds the item itself: one for each new record of the column's kind (a new customer, a new invoice…), " +
    "linked in the column. No step is needed for that. The steps then run on the new item. With “Only if”, a record gets its item " +
    "when it first matches.";
  static events = [RECORD_CHANGED];
  static acts = true;
  static settings: Setting[] = [{ key: "field_id", type: "record_column", label: "Record column", required: true }];

  static validate(config: Record<string, any>): Record<string, any> {
    config = super.validate(config);
    const folder = config.folder;
    if (folder !== null && folder !== undefined && (typeof folder !== "string" || folder.length > 1000)) {
      throw new Invalid("Trigger: the folder is a path of at most 1,000 characters");
    }
    return config;
  }

  matches(event: DomainEvent, boardId: string): boolean {
    return super.matches(event, boardId) && Boolean(event.data.added) && event.data.field_id === String(this.config.field_id ?? "");
  }
}

/** The record column an automation adds items for new records through, if it's a record-created trigger. */
export function createsWith(trigger: Record<string, any>): string | null {
  const kind = TRIGGERS.get(String(trigger.type ?? ""));
  return kind && kind.prototype instanceof RecordCreatedTrigger && trigger.field_id ? String(trigger.field_id) : null;
}

/** A record-created trigger of a provider with file records: only new files in a folder add items (an import of one
 *  folder sets them, so files added elsewhere in the service stay out). Empty: anywhere. */
export const FOLDER_SETTINGS: Setting[] = [
  { key: "folder", type: "plain_text", label: "Only files in this folder", placeholder: "/Clients/Acme (empty: any folder)" },
  { key: "recursive", type: "toggle", label: "And in its subfolders", default: true },
];

/** What a record-created trigger asks of new records (`Provider.matches`): its folder, when it names one. */
export function whereOf(trigger: Record<string, any>): Record<string, any> {
  const folder = String(trigger.folder ?? "").trim();
  return folder ? { folder, recursive: trigger.recursive !== false } : {};
}

/** An action on a connected service. `recordColumn(a)` resolves a record column setting on the row's board with its
 *  connection, provider and entity, re-checked at run time; `remember` stores what a step wrote and tells the rows linking
 *  it, as the sync tells its changes (`sync.written`), so open boards show it now and the sync sees nothing new. `writes`:
 *  it changes something in the service (false for steps that only read, like attaching a PDF), so read-only connections
 *  can't be used for it. */
export class RemoteAction extends Action {
  static writes = true;
  static network = true;

  static describe(): Record<string, unknown> {
    const out = super.describe();
    if (this.writes) out.settings = this.settings.map((s) => (["record_column", "integration"].includes(s.type) ? { ...s, writes: true } : s));
    return out;
  }

  recordColumn(a: ActionContext, key = "field_id"): [Field, IntegrationConnection, Provider, EntitySpec] {
    const f = a.graph.field(this.config[key]);
    if (!f || f.board_id !== a.row.board_id || !fieldType(f).cls.linksRecords) throw new Invalid("The record column no longer exists");
    const cfg = f.config ?? {};
    const conn = connections.getConnection(a.ctx, cfg.connection_id);
    if (!conn) throw new Invalid(`“${f.name}”: its connection was removed`);
    connections.requirePlan(a.ctx, conn.provider); // a paused connection runs no step
    const provider = getProvider(conn.provider);
    const spec = provider.entity(String(cfg.entity));
    if (this.cls.writes) connections.checkWritable(conn, `“${f.name}”`, spec.key); // its credentials may have changed since the step was saved
    return [f, conn, provider, spec];
  }

  connection(a: ActionContext, key = "connection_id"): [IntegrationConnection, Provider] {
    let conn: IntegrationConnection;
    try {
      conn = connections.forWorkspace(a.ctx, a.board.workspace_id, this.config[key]);
    } catch {
      throw new Invalid("The connection was removed");
    }
    connections.requirePlan(a.ctx, conn.provider); // a paused connection runs no step
    if (this.cls.writes) {
      const setting = this.cls.settings.find((s) => s.key === key) ?? {};
      connections.checkWritable(conn, `“${conn.name}”`, setting.writes_to ?? null);
    }
    return [conn, getProvider(conn.provider)];
  }

  linkedId(a: ActionContext, f: Field): string {
    const v = (a.row.data ?? {})[f.id];
    if (!v) throw new StopAutomation(`“${f.name}” is empty on this item`);
    return String(v);
  }

  /** Synchronous: call it in the step's `a.ctx.db.tx`, after the service answered. */
  remember(a: ActionContext, conn: IntegrationConnection, entity: string, rec: RecordData): void {
    sync.written(a.ctx, conn, entity, rec, a.actor);
  }

  link(a: ActionContext, f: Field, rec: RecordData): void {
    new RowService(a.ctx, a.actor).update(a.row, { [f.id]: rec.id });
  }

  values(a: ActionContext, spec: EntitySpec, creating: boolean): Record<string, any> {
    const out: Record<string, any> = {};
    for (const [k, template] of Object.entries(this.config.values ?? {})) {
      const remote = spec.field(k);
      if (!remote || !remote.writable) continue;
      out[k] = a.tokens.render(template);
    }
    if (creating) {
      for (const remote of spec.fields) {
        if (remote.writable && remote.required && (out[remote.key] === null || out[remote.key] === undefined || out[remote.key] === "")) {
          throw new Invalid(`${spec.label}: '${remote.label}' is required`);
        }
      }
    }
    return out;
  }

  lines(a: ActionContext, spec: EntitySpec): Record<string, any>[] {
    const cfg = this.config.lines ?? {};
    const templates = Object.fromEntries(Object.entries(cfg.values ?? {}).filter(([k]) => spec.lines.some((f) => f.key === k)));
    if (!spec.lines.length || !Object.keys(templates).length) return [];
    const render = (t: TokenContext) => Object.fromEntries(Object.entries(templates).map(([k, v]) => [k, t.render(v)]));
    if (cfg.source !== "subitems") return [render(a.tokens)];
    const g = new DataGraph(a.ctx);
    g.load([a.row]);
    g.ensureChildren(a.row.board_id, [a.row.id]);
    const kids = g.subitems(a.row).slice(0, MAX_LINES);
    g.load(kids);
    return kids.map((kid) => {
      const tokens = new TokenContext(g, kid, a.event, a.tokens.user);
      tokens.prepare(templates);
      return render(tokens);
    });
  }
}

function recordColumnSetting(extra: Setting = {}): Setting {
  return { key: "field_id", type: "record_column", label: "Record column", required: true, ...extra };
}

/** Steps that create a record and link it: whether one already linked gives way (on, the default) or the step is skipped. */
export const REPLACE: Setting = { key: "replace", type: "toggle", label: "Replace the record the item links already", default: true };

/** Before creating a record to link in `f`: skip when the item links one and the step doesn't replace it. */
export function checkLinked(action: Action, a: ActionContext, f: Field): void {
  if ((a.row.data ?? {})[f.id] && !(action.config[REPLACE.key] ?? REPLACE.default)) throw new StopAutomation(`“${f.name}” is linked already`);
}

export class CreateRecord extends RemoteAction {
  static key = "record_create";
  static label = "Create a record";
  static description = "Creates a record of the kind the column links ({kinds}) and links it there. To create invoices, add a column " +
    "linking invoices. When the item links one already, the new one takes its place (or, with Replace off, the step is skipped).";
  static settings: Setting[] = [
    recordColumnSetting(),
    { key: "values", type: "remote_values", label: "Values", record_key: "field_id", mode: "create" },
    { key: "lines", type: "remote_lines", label: "Line items", record_key: "field_id" },
    REPLACE,
  ];

  async run(a: ActionContext): Promise<Record<string, unknown>> {
    const [f, conn, provider, spec] = this.recordColumn(a);
    checkLinked(this, a, f);
    const values = this.values(a, spec, true);
    const lines = this.lines(a, spec);
    const options: Record<string, any> = Object.fromEntries(provider.createSettings.map((s) => [s.key, Boolean(this.config[s.key] ?? s.default ?? false)]));
    options.item_id = a.row.id;
    const rec = await provider.create(await connections.api(a.ctx, conn), spec.key, values, lines, options);
    a.ctx.db.tx(() => {
      this.remember(a, conn, spec.key, rec);
      this.link(a, f, rec);
    });
    return { created: rec.display, id: rec.id };
  }
}

export class UpdateRecord extends RemoteAction {
  static key = "record_update";
  static label = "Update the linked record";
  static description = "Set fields of the record linked in the column ({kinds}); empty values are left alone.";
  static settings: Setting[] = [
    recordColumnSetting(),
    { key: "values", type: "remote_values", label: "Values", record_key: "field_id", mode: "update", required: true },
  ];

  async run(a: ActionContext): Promise<Record<string, unknown>> {
    const [f, conn, provider, spec] = this.recordColumn(a);
    const externalId = this.linkedId(a, f);
    const rec = await provider.update(await connections.api(a.ctx, conn), spec.key, externalId, this.values(a, spec, false));
    a.ctx.db.tx(() => this.remember(a, conn, spec.key, rec));
    return { updated: rec.display };
  }
}

/** The item for a record, set up from it: named by one of its fields, in the group one of its fields names, linking the
 *  related records it names in record columns. As the first step after a record-created trigger it's how the sync makes
 *  the new record's item (`itemFor`), so the item comes in whole and the step finds it set; run on any other item, it sets
 *  them where they differ. An import's "add new ones" automation is this step, holding the import's choices. */
export class RecordItem extends RemoteAction {
  static key = "record_item";
  static label = "Set up the new record's item";
  static description = "The trigger “add an item for each new record” adds the item. This step only chooses its name, its group and the " +
    "related records it links. Under a branch, the item is added only down the path that holds this step. On an item that's there " +
    "already, it sets them again.";
  static writes = false;
  static settings: Setting[] = [
    recordColumnSetting(),
    { key: "name_field", type: "remote_field", label: "Name the item by", record_key: "field_id", kinds: [...NAME_KINDS], empty: "The name the service shows" },
    { key: "group_by", type: "remote_field", label: "Group by", record_key: "field_id", empty: "Don't group (the first group)" },
    { key: "related", type: "record_links", label: "Link related records", record_key: "field_id" },
  ];

  async run(a: ActionContext): Promise<Record<string, unknown>> {
    const [f, conn, provider, spec] = this.recordColumn(a);
    const rec = a.graph.record(conn.id, spec.key, this.linkedId(a, f));
    if (!rec) throw new StopAutomation(`“${f.name}”: the record isn't known yet`);
    const data = records.asData(rec);
    await fetchRelated(a.ctx, a.board.id, conn, provider, spec.key, this.config, data.fields);
    return a.ctx.db.tx(() => {
      const [values, groupId] = itemFor(a.ctx, a.actor, a.board, conn, provider, spec, this.config, data);
      const changed = Object.fromEntries(Object.entries(values).filter(([k, v]) => (a.row.data ?? {})[k] !== v));
      const moved = groupId !== null && groupId !== a.row.group_id ? groupId : null;
      const n = Object.keys(changed).length;
      if (n || moved) new RowService(a.ctx, a.actor).update(a.row, changed, { groupId: moved });
      return { item: rec.display, changed: n + (moved ? 1 : 0) };
    });
  }
}

/** The automation's first step when it's "add the item for the record" on `f` (the sync makes new records' items with it). */
export function firstRecordItem(automation: Automation, f: Field): Record<string, any> | null {
  const first = ((automation.actions ?? [])[0] ?? {}) as Record<string, any>;
  const kind = ACTIONS.get(String(first.type ?? ""));
  return kind && kind.prototype instanceof RecordItem && String(first.field_id ?? "") === f.id ? first : null;
}

/** As automations/engine.ts `BRANCH` and `branchLanes` (not imported: the engine loads after the steps). */
const BRANCH = "branch";
const branchLanes = (step: Record<string, any>): Record<string, any>[][] =>
  [...((step.paths ?? []) as Record<string, any>[]).map((p) => (p.actions ?? []) as Record<string, any>[]), (step.otherwise ?? []) as Record<string, any>[]];

const isItemStep = (step: Record<string, any> | undefined, f: Field): boolean => {
  const kind = ACTIONS.get(String(step?.type ?? ""));
  return Boolean(kind && kind.prototype instanceof RecordItem && String(step!.field_id ?? "") === f.id);
};

/** Whether a record-created automation wants the item of a new record. `matches`: whether conditions pass on the item
 *  as it would be. Its "Only if" must pass. When an "If" (a branch) comes before "add the item for the record", the item
 *  is wanted only down a path that starts with that step: the person put the step there to add items only then.
 *  Without that step under a branch, the trigger alone adds the item, as before. */
export function wantsItem(automation: Automation, f: Field, matches: (conditions: Record<string, any>[]) => boolean): boolean {
  if (!matches((automation.conditions ?? []) as Record<string, any>[])) return false;
  const first = (steps: Record<string, any>[]) => steps[0] as Record<string, any> | undefined;
  /** An item step at the head of some path under this list's first branch. */
  const gated = (steps: Record<string, any>[]): boolean => {
    const s = first(steps);
    return Boolean(s && s.type === BRANCH && branchLanes(s).some((lane) => isItemStep(first(lane), f) || gated(lane)));
  };
  let steps = (automation.actions ?? []) as Record<string, any>[];
  if (!gated(steps)) return true;
  for (let depth = 0; depth < 10; depth++) {
    const s = first(steps);
    if (isItemStep(s, f)) return true;
    if (!s || s.type !== BRANCH) return false;
    const paths = (s.paths ?? []) as Record<string, any>[];
    const chosen = paths.findIndex((p) => matches(p.conditions ?? []));
    steps = branchLanes(s)[chosen < 0 ? paths.length : chosen];
  }
  return false;
}

function linksTo(f: Field | undefined, conn: IntegrationConnection, entity: string): boolean {
  if (!f) return false;
  const cfg = f.config ?? {};
  return fieldType(f).cls.linksRecords && cfg.connection_id === conn.id && cfg.entity === entity;
}

/** The related records a `RecordItem` step links for a record with these fields: entity → [column id, record id] pairs. */
export function relatedWanted(ctx: Ctx, boardId: string, conn: IntegrationConnection, provider: Provider, entity: string,
  config: Record<string, any>, fields: Record<string, any>): Map<string, [string, string][]> {
  const cols = new Map(boardFields(ctx, boardId).map((f) => [f.id, f]));
  const links = new Map(provider.links(entity).map((r) => [r.field, r]));
  const wanted = new Map<string, [string, string][]>();
  for (const [key, colId] of Object.entries(config.related ?? {})) {
    const link = links.get(key);
    const rid = fields[key];
    if (link && rid && linksTo(cols.get(String(colId)), conn, link.entity)) {
      if (!wanted.has(link.entity)) wanted.set(link.entity, []);
      wanted.get(link.entity)!.push([String(colId), String(rid)]);
    }
  }
  return wanted;
}

/** Fetch and cache the related records `itemFor` will link that the cache lacks (the network half of the original's
 *  `item_for`). A service that can't be asked leaves them unlinked: linked once it answers (the step run again), or never. */
export async function fetchRelated(ctx: Ctx, boardId: string, conn: IntegrationConnection, provider: Provider, entity: string,
  config: Record<string, any>, fields: Record<string, any>): Promise<void> {
  for (const [ent, pairs] of relatedWanted(ctx, boardId, conn, provider, entity, config, fields)) {
    const wanted = [...new Set(pairs.map(([, rid]) => rid))].sort();
    const cached = records.getMany(ctx, conn.id, ent, wanted);
    const missing = wanted.filter((i) => !cached.has(i));
    if (!missing.length) continue;
    try {
      const found = await provider.fetch(await connections.api(ctx, conn), ent, missing);
      ctx.db.tx(() => records.store(ctx, conn.id, ent, found));
    } catch (e) {
      if (!(e instanceof IntegrationError)) throw e;
    }
  }
}

/** What a `RecordItem` step gives `rec`'s item: values by column id (its name, the related records it names that the
 *  cache holds: `fetchRelated` fills it first) and its group (made when the board lacks it; null: no grouping).
 *  Synchronous: call it inside `ctx.db.tx`. */
export function itemFor(ctx: Ctx, actor: Actor, board: Board, conn: IntegrationConnection, provider: Provider, entity: EntitySpec,
  config: Record<string, any>, data: RecordData): [Record<string, unknown>, string | null] {
  const cols = boardFields(ctx, board.id);
  const values: Record<string, unknown> = {};
  const primary = cols.find((f) => f.is_primary);
  if (primary && !fieldType(primary).computed) values[primary.id] = itemName(data, config.name_field);
  for (const [ent, pairs] of relatedWanted(ctx, board.id, conn, provider, entity.key, config, data.fields)) {
    const cached = records.getMany(ctx, conn.id, ent, pairs.map(([, rid]) => rid));
    for (const [colId, rid] of pairs) if (cached.has(rid) && !cached.get(rid)!.deleted) values[colId] = rid;
  }
  const remote = config.group_by ? entity.readField(config.group_by) : null;
  if (!remote) return [values, null];
  const name = groupName(data, remote)[0];
  const groups = ctx.db.all<Group>("board_group", "SELECT * FROM board_group WHERE board_id = ? ORDER BY position", board.id);
  let found = groups.find((g) => g.name.toLowerCase() === name.toLowerCase())
    ?? groups.find((g) => g.name === OTHER && !["status", "date"].includes(remote.kind));
  if (!found) {
    const color = (remote.kind === "status" ? entity.statuses[name] : null) || GROUP_COLORS[groups.length % GROUP_COLORS.length];
    const first = remote.kind === "date" && groups.length ? groups[0].position - 1 : null; // months run newest first
    found = new BoardService(ctx, actor).createGroup(board, name.slice(0, 200), color, first);
  }
  return [values, found.id];
}

/** A step's record columns must be on this board and its connections usable by whoever saves it (they act as it later),
 *  and not read-only when the step `writes`. */
export function checkStep(ctx: Ctx, board: Board, step: Record<string, any>, settings: Setting[], actor: Actor, opts: { writes?: boolean } = {}): void {
  const cols = new Map(boardFields(ctx, board.id).map((f) => [f.id, f]));
  for (const s of settings) {
    const value = step[s.key];
    if (s.type === "record_column" && value) {
      const f = cols.get(String(value));
      if (!f || !fieldType(f).cls.linksRecords) throw new Invalid(`'${s.label}': choose an integration record column on this board`);
      const cfg = f.config ?? {};
      let conn: IntegrationConnection;
      try {
        conn = connections.forWorkspace(ctx, board.workspace_id, cfg.connection_id);
      } catch {
        throw new Invalid(`“${f.name}”: its connection was removed`);
      }
      connections.checkUsable(ctx, conn, actor);
      const provider = getProvider(conn.provider);
      const spec = provider.entities[String(cfg.entity)];
      const fits = Boolean(spec) && (!s.provider || provider.key === s.provider) && (!s.entities?.length || s.entities.includes(spec.key))
        && (s.needs !== "creatable" || spec.creatable) && (s.needs !== "updatable" || spec.updatable);
      if (opts.writes) connections.checkWritable(conn, s.label, spec ? spec.key : null);
      if (!fits) throw new Invalid(`'${s.label}': “${f.name}” can't be used for this step`);
    } else if ((s.type === "remote_field" || s.type === "record_links") && value) {
      const col = cols.get(String(step[s.record_key || "field_id"] ?? ""));
      const cfg = col?.config ?? {};
      const provider = PROVIDERS.get(String(cfg.provider ?? ""));
      const spec = provider?.entities[String(cfg.entity)];
      if (!spec || !provider) throw new Invalid(`'${s.label}': choose the record column first`);
      if (s.type === "remote_field") {
        const remote = spec.readField(String(value));
        if (!remote || (s.kinds?.length && !s.kinds.includes(remote.kind))) throw new Invalid(`'${s.label}': ${spec.label} has no field '${value}' for this`);
      } else {
        const links = new Map(provider.links(spec.key).map((r) => [r.field, r]));
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Invalid(`'${s.label}' must map fields to columns`);
        for (const [key, colId] of Object.entries(value)) {
          const target = cols.get(String(colId));
          const link = links.get(key);
          if (!link || !target || !fieldType(target).cls.linksRecords || (target.config ?? {}).connection_id !== cfg.connection_id
            || (target.config ?? {}).entity !== link.entity) {
            throw new Invalid(`'${s.label}': choose a column linking ${link ? link.label.toLowerCase() : key} records through the same connection`);
          }
        }
      }
    } else if (s.type === "remote_choice" && value !== null && value !== undefined && typeof value !== "string") {
      throw new Invalid(`'${s.label}' must be text`);
    } else if (s.type === "integration" && value) {
      const conn = connections.forWorkspace(ctx, board.workspace_id, value);
      if (s.provider && conn.provider !== s.provider) throw new Invalid(`'${s.label}': choose a ${PROVIDERS.get(s.provider)?.label ?? ""} connection`);
      connections.checkUsable(ctx, conn, actor);
      if (opts.writes) connections.checkWritable(conn, s.label, s.writes_to ?? null);
    }
  }
}
extensions.checkStep = checkStep;

type Need = "creatable" | "updatable" | null;

function kinds(provider: Provider, test: Need): string {
  const labels = Object.values(provider.entities).filter((e) => test === null || e[test]).map((e) => e.label.toLowerCase());
  if (!labels.length) return "";
  return labels.slice(0, -1).join(", ") + (labels.length > 1 ? " or " : "") + labels[labels.length - 1];
}

/** `base` as a step of one provider: its own key and label ("QuickBooks: …"), record column settings narrowed to that
 *  provider's columns (and kinds it can create or change, listed in `entities` so the editor can tell which connections
 *  may write one), then the provider's `extra` settings. */
function forProvider<T extends ActionClass | TriggerClass>(base: T, provider: Provider, needs: Need, label: string, extra: Setting[] = []): T {
  const clash = extra.map((s) => s.key).filter((k) => base.settings.some((s) => s.key === k));
  if (clash.length) throw new Error(`${provider.key}: step settings can't be named ${clash.sort().join(", ")}`);
  const narrow = needs ? { needs, entities: Object.entries(provider.entities).filter(([, e]) => e[needs]).map(([k]) => k) } : {};
  const settings = [...base.settings.map((s) => (s.type === "record_column" ? { ...s, provider: provider.key, ...narrow } : s)), ...extra];
  const cls = class extends (base as any) {} as unknown as T;
  Object.defineProperty(cls, "name", { value: `${base.name}_${provider.key}` });
  cls.key = `${provider.key}.${base.key}`;
  cls.label = `${provider.label}: ${label}`;
  cls.settings = settings;
  cls.description = base.description.replaceAll("{kinds}", kinds(provider, needs));
  return cls;
}

/** A provider with records gets the generic steps under its name (its own follow: `<provider>/actions.ts`); one without
 *  (Slack: steps only) just its own. */
export function registerSteps(provider: Provider): void {
  if (!Object.keys(provider.entities).length) return;
  const files = Object.values(provider.entities).some((e) => e.files);
  registerTrigger(forProvider(RecordCreatedTrigger as TriggerClass, provider, null, "add an item for each new record", files ? FOLDER_SETTINGS : []));
  registerTrigger(forProvider(RecordTrigger as TriggerClass, provider, null, "when a linked record changes"));
  registerAction(forProvider(CreateRecord as ActionClass, provider, "creatable", "create a record", provider.createSettings));
  registerAction(forProvider(UpdateRecord as ActionClass, provider, "updatable", "update the linked record"));
  registerAction(forProvider(RecordItem as ActionClass, provider, null, "set up the new record's item"));
}
