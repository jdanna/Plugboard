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
import { Action, type ActionClass, type ActionContext, ACTIONS, NO_SUBITEM, type Setting, StopAutomation, extensions, register as registerAction } from "../automations/actions";
import { TokenContext, eventRecord, recordHooks } from "../automations/tokens";
import { TRIGGERS, Trigger, type TriggerClass, register as registerTrigger } from "../automations/triggers";
import type { Ctx } from "../ctx";
import { fieldType } from "../fields/base";
import { templateTokens } from "../formula/template";
import type { Automation, Board, Field, Group, IntegrationConnection, Row } from "../models";
import type { Actor } from "../services/actor";
import { BoardService, subitemsBoardOf } from "../services/boards";
import { Invalid } from "../services/errors";
import { type DomainEvent, RECORD_CHANGED, RECORD_NAMED } from "../services/events";
import { boardFields } from "../services/fields";
import { DataGraph } from "../services/graph";
import { GROUP_COLORS } from "../services/monday/mapping";
import { RowService, getRow } from "../services/rows";
import { type EntitySpec, IntegrationError, NAME_KINDS, Provider, type RecordData } from "./base";
import * as connections from "./connections";
import type { Api } from "./http";
import { MAX_FILTER_VALUES, OTHER, groupName, itemName } from "./imports";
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

/** A record that a subitem links changed (`<provider>.subitem_record_changed`). The subitems board's `record.changed`
 *  reaches the item's automations because `subitems` is set (engine.ts `matchingAutomations`). The run's row is the
 *  item, and `a.subitem` is the subitem whose record changed. There is no "added" variant: the sync makes no subitems. */
export class SubitemRecordTrigger extends RecordTrigger {
  static key = "subitem_record_changed";
  static label = "When a subitem's linked record changes";
  static description = "A record a subitem links in the column changes: an invoice is paid, an estimate accepted, a name edited… " +
    "Steps act on the item. {$subitem[Column]} tokens and the record steps can reach the subitem.";
  static subitems = true;
  static settings: Setting[] = [
    { key: "field_id", type: "subitem_record_column", label: "Subitem record column", required: true },
    { key: "event", type: "record_event", label: "When it's", record_key: "field_id", exclude: ["created"] },
  ];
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
    // `filters` and `statuses` mean something only for a provider that keeps them (`triggerKeeps`). For any other
    // provider the keys are left as they are, unchecked, as before the GitHub work: a saved trigger still saves.
    const keeps = triggerKeeps(this.key);
    if (keeps.filters && config.filters !== null && config.filters !== undefined) checkFilters(this.key, config.filters);
    if (keeps.statuses && config.statuses !== null && config.statuses !== undefined) {
      const st = config.statuses;
      if (!Array.isArray(st) || st.length > MAX_FILTER_VALUES || st.some((v) => typeof v !== "string" || !v.trim() || v.length > MAX_FILTER_TEXT)) {
        throw new Invalid(`Trigger: the statuses are a list of up to ${MAX_FILTER_VALUES} status names`);
      }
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

/** What a record-created trigger of this type (`<provider>.record_created`) keeps besides its folder: `statuses` when
 *  an import of the provider keeps its statuses (`ImportSpec.newStatuses`), `filters` when the provider has its own
 *  import filters (`ImportSpec.extraFilters`). Every other provider reads neither key, as before: a stray key in a saved
 *  trigger changes nothing. */
export function triggerKeeps(type: string): { statuses: boolean; filters: boolean } {
  const provider = PROVIDERS.get(type.split(".")[0]);
  if (!provider) return { statuses: false, filters: false };
  return { statuses: provider.imports.some((i) => i.newStatuses === true), filters: providerFilters(provider).length > 0 };
}

/** The longest value of a provider filter in a record-created trigger (as imports.ts allows). */
const MAX_FILTER_TEXT = 200;

/** A record-created trigger of a provider with its own import filters (`ImportSpec.extraFilters`): only new records
 *  that match them add items (an import with those filters sets them, so records outside them stay out). Empty: any. */
export function filterSettings(provider: Provider): Setting[] {
  const filters = providerFilters(provider);
  return filters.length ? [{ key: "filters", type: "record_filters", label: "Only records that match", filters }] : [];
}

/** The provider's own import filters, each once (by key). */
function providerFilters(provider: Provider): { key: string; label: string; choices: string; multiple: boolean }[] {
  const out = new Map<string, { key: string; label: string; choices: string; multiple: boolean }>();
  for (const spec of provider.imports) {
    for (const f of spec.extraFilters ?? []) if (!out.has(f.key)) out.set(f.key, { key: f.key, label: f.label, choices: f.choices, multiple: f.multiple });
  }
  return [...out.values()];
}

/** A record-created trigger's `filters`: the provider's filter keys, each with a text or a list of texts. */
function checkFilters(triggerKey: string, filters: unknown): void {
  const provider = PROVIDERS.get(triggerKey.split(".")[0]);
  if (!filters || typeof filters !== "object" || Array.isArray(filters)) throw new Invalid("Trigger: the filters must map each filter to its values");
  const known = new Map(provider ? providerFilters(provider).map((f) => [f.key, f]) : []);
  for (const [key, value] of Object.entries(filters)) {
    const f = known.get(key);
    if (!f) throw new Invalid(`Trigger: ${provider?.label ?? "the service"} has no filter '${key}'`);
    const list = Array.isArray(value) ? value : [value];
    if (!list.length || list.length > MAX_FILTER_VALUES || list.some((v) => typeof v !== "string" || !v.trim() || v.length > MAX_FILTER_TEXT)) {
      throw new Invalid(`Trigger: '${f.label}' takes up to ${MAX_FILTER_VALUES} values, each a text of up to ${MAX_FILTER_TEXT} characters`);
    }
    if (!f.multiple && list.length > 1) throw new Invalid(`Trigger: '${f.label}' takes one value`);
  }
}

/** What a record-created trigger asks of new records (`Provider.matches`): its folder, when it names one, and the
 *  provider's own filters (`filters`, from an import with them). */
export function whereOf(trigger: Record<string, any>): Record<string, any> {
  const folder = String(trigger.folder ?? "").trim();
  const out: Record<string, any> = folder ? { folder, recursive: trigger.recursive !== false } : {};
  const keeps = triggerKeeps(String(trigger.type ?? ""));
  // The statuses of an import that keeps them (`ImportSpec.newStatuses`). A trigger without them is as before.
  if (keeps.statuses && Array.isArray(trigger.statuses) && trigger.statuses.length) out.statuses = trigger.statuses.map(String);
  const filters = keeps.filters ? trigger.filters : null;
  if (filters && typeof filters === "object" && !Array.isArray(filters)) {
    for (const [key, value] of Object.entries(filters as Record<string, unknown>)) {
      if (!(key in out) && value !== null && value !== undefined && !(Array.isArray(value) && !value.length)) out[key] = value;
    }
  }
  return out;
}

/** An action on a connected service. `recordColumn(a)` resolves a record column setting on the row's board with its
 *  connection, provider and entity, re-checked at run time; `remember` stores what a step wrote and tells the rows linking
 *  it, as the sync tells its changes (`sync.written`), so open boards show it now and the sync sees nothing new. `writes`:
 *  it changes something in the service (false for steps that only read, like attaching a PDF), so read-only connections
 *  can't be used for it. */
export class RemoteAction extends Action {
  static writes = true;
  static network = true;
  /** In an automation that a subitem starts, a record column setting may name a column of the subitems board: the step
   *  then acts on the subitem's record (`target`). Off for steps that set up the item itself (`RecordItem`). Not in /meta. */
  static subitemRecords = true;

  static describe(): Record<string, unknown> {
    const out = super.describe();
    if (this.writes) out.settings = this.settings.map((s) => (["record_column", "integration"].includes(s.type) ? { ...s, writes: true } : s));
    return out;
  }

  /** The row whose cell `f` the step reads and writes. A column of the item's board resolves to the item first, as
   *  before F12. Else, in an automation that a subitem starts, a column of the subitems board resolves to the subitem
   *  (StopAutomation when the run has none). Any other column no longer exists for the step. */
  target(a: ActionContext, f: Field): Row {
    if (f.board_id === a.row.board_id) return a.row;
    if ((this.constructor as typeof RemoteAction).subitemRecords && startedBySubitem(a.automation)
      && isSubitemsBoardOf(a.ctx, f.board_id, a.row.board_id)) {
      if (!a.subitem) throw new StopAutomation(NO_SUBITEM);
      return a.subitem;
    }
    throw new Invalid("The record column no longer exists");
  }

  recordColumn(a: ActionContext, key = "field_id"): [Field, IntegrationConnection, Provider, EntitySpec] {
    // A subitems board's column is not in the run's graph when the subitem is gone: read it from the database then.
    const f = a.graph.field(this.config[key]) ?? (startedBySubitem(a.automation) ? fieldById(a.ctx, this.config[key]) : null);
    if (!f || !fieldType(f).cls.linksRecords) throw new Invalid("The record column no longer exists");
    this.target(a, f);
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
    const row = this.target(a, f);
    const v = (row.data ?? {})[f.id];
    if (!v) throw new StopAutomation(`“${f.name}” is empty on this ${row === a.row ? "item" : "subitem"}`);
    return String(v);
  }

  /** Synchronous: call it in the step's `a.ctx.db.tx`, after the service answered. */
  remember(a: ActionContext, conn: IntegrationConnection, entity: string, rec: RecordData): void {
    sync.written(a.ctx, conn, entity, rec, a.actor);
  }

  /** The row of `f` as the database holds it now. The run read its copy before the step's awaits, and another request
   *  can have changed the row meanwhile. The copy is updated in place. null: the row is gone, in the trash, or on
   *  another board than `f`. Synchronous: call it in the step's last `a.ctx.db.tx`, after the last await. */
  freshTarget(a: ActionContext, f: Field): Row | null {
    const row = this.target(a, f);
    const now = getRow(a.ctx, row.id);
    if (!now || now.deleted_at || now.board_id !== f.board_id) return null;
    Object.assign(row, now);
    return row;
  }

  /** The stop of a step whose row is gone, in the trash or moved after the service made `rec`. The run log keeps the
   *  record's name and id, because no cell links the record. */
  notLinked(a: ActionContext, f: Field, rec: RecordData): StopAutomation {
    const what = f.board_id === a.row.board_id ? "item" : "subitem";
    return new StopAutomation(`The ${what} was deleted or moved during the step, so “${f.name}” does not link ${rec.display}`,
      { created: rec.display, id: rec.id });
  }

  /** Links `rec` in `f` on the row as stored now. null: the row is gone, in the trash or moved (see `notLinked`). Else
   *  `replaced` names the other record that the cell linked before, for the run log (no cell links it now). */
  link(a: ActionContext, f: Field, rec: RecordData): { replaced?: { record: string; id: string } } | null {
    const row = this.freshTarget(a, f);
    if (!row) return null;
    const before = (row.data ?? {})[f.id];
    new RowService(a.ctx, a.actor).update(row, { [f.id]: rec.id });
    if (!before || String(before) === String(rec.id)) return {};
    const cfg = f.config ?? {};
    const old = records.getMany(a.ctx, String(cfg.connection_id ?? ""), String(cfg.entity ?? ""), [String(before)]).get(String(before));
    return { replaced: { record: old?.display || `#${before}`, id: String(before) } };
  }

  /** Adds the file `fileId` to the Files column `files` of the row as stored now, so a file that a person added during
   *  the step's awaits stays. false: the row is gone, in the trash or moved. */
  addFile(a: ActionContext, files: Field, fileId: string): boolean {
    const row = this.freshTarget(a, files);
    if (!row) return false;
    const g = new DataGraph(a.ctx);
    g.load([row]);
    const current = ((g.value(row, files) as { id: string }[] | null) ?? []).map((x) => x.id);
    new RowService(a.ctx, a.actor).update(row, { [files.id]: [...current, fileId] });
    return true;
  }

  /** The rendered values of the step's templates. `provider`: its `valueEscape` escapes the board values of a field
   *  (GitHub: Markdown). People fields are rendered again without it (`peopleValues`). */
  values(a: ActionContext, spec: EntitySpec, creating: boolean, provider: Provider | null = null): Record<string, any> {
    const out: Record<string, any> = {};
    for (const [k, template] of Object.entries(this.config.values ?? {})) {
      const remote = spec.field(k);
      if (!remote || !remote.writable) continue;
      const escape = provider?.valueEscape(spec.key, k) ?? null;
      out[k] = escape ? a.tokens.render(template, { escape }) : a.tokens.render(template);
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

  /** The values that name people (`Provider.peopleFields`): each token of a People column in their templates becomes
   *  the people's accounts at the service. A person without an account is left out and named in the run's log. Changes
   *  `values`; returns the part of the log. */
  async peopleValues(a: ActionContext, api: Api, provider: Provider, spec: EntitySpec, values: Record<string, any>): Promise<Record<string, unknown>> {
    const missing = new Set<string>();
    let reason = "";
    for (const k of provider.peopleFields(spec.key)) {
      const template = (this.config.values ?? {})[k];
      if (typeof template !== "string" || !(k in values)) continue;
      let text = template;
      let found = false;
      for (const token of new Set(templateTokens(template))) {
        const ids = peopleOfToken(a, token);
        if (!ids) continue;
        found = true;
        const got = ids.length ? await provider.peopleAccounts(a, api, ids) : { accounts: [], missing: [], reason: "" };
        for (const m of got.missing) missing.add(m);
        if (got.reason) reason = got.reason;
        text = text.split(`{${token}}`).join(got.accounts.join(", "));
      }
      if (found) values[k] = a.tokens.render(text).split(",").map((x) => x.trim()).filter(Boolean).join(", ");
    }
    return missing.size ? { skipped_people: [...missing], ...(reason ? { skipped_reason: reason } : {}) } : {};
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

/** The people that a token names on the run's item: a People column (`{Owner}`, `{@Owner}`), or another `{@…}` token
 *  (who started the run, a member). null: the token names no people. */
export function peopleOfToken(a: ActionContext, token: string): string[] | null {
  if (token.startsWith("@")) {
    try {
      return a.tokens.mentioned(token);
    } catch {
      return null; // the normal rendering reports the error
    }
  }
  const f = a.graph.tokenField(a.row.board_id, token);
  if (!f || !a.graph.ftype(f).namesUsers) return null;
  const v = a.graph.value(a.row, f);
  const ids = a.graph.ftype(f).userIds(v);
  return Array.isArray(v) ? v.map(String).filter((u) => ids.has(u)) : [...ids].sort();
}

/** Whether a subitem starts the automation (its trigger fires on subitems). */
export function startedBySubitem(automation: Pick<Automation, "trigger"> | null | undefined): boolean {
  return Boolean(TRIGGERS.get(String((automation?.trigger ?? {}).type ?? ""))?.subitems);
}

/** Whether `boardId` is the subitems board of `parentId`. */
function isSubitemsBoardOf(ctx: Ctx, boardId: string, parentId: string): boolean {
  return ctx.db.value<string | null>("SELECT parent_board_id FROM board WHERE id = ? AND kind = 'subitems'", boardId) === parentId;
}

function fieldById(ctx: Ctx, id: unknown): Field | null {
  return id ? ctx.db.get<Field>("field", String(id).toLowerCase()) ?? null : null;
}

function recordColumnSetting(extra: Setting = {}): Setting {
  return { key: "field_id", type: "record_column", label: "Record column", required: true, ...extra };
}

/** Steps that create a record and link it: whether one already linked gives way (on, the default) or the step is skipped. */
export const REPLACE: Setting = { key: "replace", type: "toggle", label: "Replace the record the item links already", default: true };

/** Before creating a record to link in `f`: skip when the item links one and the step doesn't replace it. */
export function checkLinked(action: Action, a: ActionContext, f: Field): void {
  const row = action instanceof RemoteAction ? action.target(a, f) : a.row;
  if ((row.data ?? {})[f.id] && !(action.config[REPLACE.key] ?? REPLACE.default)) throw new StopAutomation(`“${f.name}” is linked already`);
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
    const values = this.values(a, spec, true, provider);
    const lines = this.lines(a, spec);
    const options: Record<string, any> = Object.fromEntries(provider.createSettings.map((s) => [s.key, Boolean(this.config[s.key] ?? s.default ?? false)]));
    options.item_id = this.target(a, f).id; // the item, or the subitem whose record it is (F12)
    const api = await connections.api(a.ctx, conn);
    const people = await this.peopleValues(a, api, provider, spec, values);
    const rec = await provider.create(api, spec.key, values, lines, options);
    const linked = a.ctx.db.tx(() => {
      this.remember(a, conn, spec.key, rec);
      return this.link(a, f, rec);
    });
    // The result stays as it was (the baseline of remoteActionRuns.test.ts pins it). The item's history keeps the id
    // of a record that the new one replaced.
    if (!linked) throw this.notLinked(a, f, rec);
    return { created: rec.display, id: rec.id, ...people };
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
    const values = this.values(a, spec, false, provider);
    const api = await connections.api(a.ctx, conn);
    const people = await this.peopleValues(a, api, provider, spec, values);
    const rec = await provider.update(api, spec.key, externalId, values);
    a.ctx.db.tx(() => this.remember(a, conn, spec.key, rec));
    return { updated: rec.display, ...people, ...provider.notApplied(spec.key, values, rec) };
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
  static subitemRecords = false; // it sets up the item: its column is always on the item's board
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
      // Compare with the item as stored now: a person can have changed it during `fetchRelated`.
      const row = this.freshTarget(a, f);
      if (!row) throw new StopAutomation("The item was deleted or moved during the step");
      const [values, groupId] = itemFor(a.ctx, a.actor, a.board, conn, provider, spec, this.config, data);
      const changed = Object.fromEntries(Object.entries(values).filter(([k, v]) => (row.data ?? {})[k] !== v));
      const moved = groupId !== null && groupId !== row.group_id ? groupId : null;
      const n = Object.keys(changed).length;
      if (n || moved) new RowService(a.ctx, a.actor).update(row, changed, { groupId: moved });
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

// ── F7: a record that names items (`Provider.mentions`) ──

/** Whether the provider's records can name items: it overrides `Provider.mentions`. */
export function hasMentions(provider: Provider): boolean {
  return provider.mentions !== Provider.prototype.mentions;
}

/** The kinds of record that can name items: `mentions` gives a result (not null) for them, also with empty fields. */
export function namingEntities(provider: Provider): string[] {
  if (!hasMentions(provider)) return [];
  return Object.keys(provider.entities).filter((e) => provider.mentions(e, {}) !== null);
}

/** "a pull request", "an issue". */
const withArticle = (noun: string): string => `${/^[aeiou]/i.test(noun) ? "an" : "a"} ${noun}`;

/** A record names the item (`<provider>.record_named`): its key (`WEB-120`) or its address is in the record. The sync
 *  sends `record.named` on each item that a changed record names, on a board with this trigger for the connection
 *  (sync.ts `dispatch`). The run's row is the named item. "When": the first time the record names it (`first`), one
 *  of the record's events, or any change. `closes`: only when the record closes the item ("fixes WEB-120"). */
export class RecordNamedTrigger extends Trigger {
  static key = "record_named";
  static label = "When a record names the item";
  static description = "A {record} names the item: its key or its address is in the {record}. The steps run on the item. " +
    "{$record.id}, {$record.name} and {$record.url} give the {record}.";
  static events = [RECORD_NAMED];
  static settings: Setting[] = [
    { key: "connection_id", type: "integration", label: "Connection", required: true },
    { key: "when", type: "select", label: "When", options: ["first", "any"], labels: { first: "It names the item for the first time", any: "It changes in any way" } },
    { key: "closes", type: "toggle", label: "Only if it closes the item", default: false },
  ];

  static validate(config: Record<string, any>): Record<string, any> {
    config = super.validate(config);
    const when = this.settings.find((s) => s.key === "when")?.options as string[] | undefined;
    if (config.when !== null && config.when !== undefined && config.when !== "" && !(when ?? []).includes(config.when)) {
      throw new Invalid("Trigger: 'When': choose one of its choices");
    }
    if (config.closes !== null && config.closes !== undefined && typeof config.closes !== "boolean") {
      throw new Invalid("Trigger: 'Only if it closes the item' must be on or off");
    }
    return config;
  }

  matches(event: DomainEvent, boardId: string): boolean {
    if (!super.matches(event, boardId) || event.data.connection_id !== String(this.config.connection_id ?? "")) return false;
    if (this.config.closes && !event.data.closes) return false;
    const want = this.config.when || "first";
    if (want === "any") return true;
    if (want === "first") return Boolean(event.data.first);
    return ((event.data.events as string[] | undefined) ?? []).includes(want);
  }
}

/** What a step that needs the record of the run says without one. */
export const NO_RECORD = "No record: this step runs only when a record of the service starts the automation";

/** The record that started the run (`record.named`, `record.changed`) and the record column `f`'s connection, when `f`
 *  links records of that kind through the same connection. StopAutomation without a record, or for another kind. */
function runRecord(a: ActionContext, f: Field): [Record<string, any>, IntegrationConnection] {
  const data = eventRecord(a.event);
  if (!data) throw new StopAutomation(NO_RECORD);
  const cfg = f.config ?? {};
  if (cfg.connection_id !== data.connection_id || cfg.entity !== data.entity) {
    throw new StopAutomation(`“${f.name}” links other records than the one that started the run`);
  }
  const conn = connections.getConnection(a.ctx, cfg.connection_id);
  if (!conn) throw new Invalid(`“${f.name}”: its connection was removed`);
  connections.requirePlan(a.ctx, conn.provider); // a paused connection runs no step
  return [data, conn];
}

/** The record's name: the cached one, else the event's. */
function recordName(a: ActionContext, conn: IntegrationConnection, data: Record<string, any>): string {
  const id = String(data.external_id);
  const rec = records.getMany(a.ctx, conn.id, String(data.entity), [id]).get(id);
  return rec?.display || String(data.name ?? "") || `#${id}`;
}

/** `<provider>.named_subitem`: a subitem that links the record that started the run, in a record column of the
 *  subitems board, named as the service names the record. Nothing happens when a live subitem of the item links the
 *  record already: a second `first` (after the cache lost the record) adds no second subitem. Changes nothing in the
 *  service. */
export class NamedSubitem extends Action {
  static key = "named_subitem";
  static label = "Add the record as a subitem";
  static description = "Adds a subitem that links the {record} that started the run, named as the {record}. When a subitem of the item " +
    "links it already, nothing happens. Only in an automation that a {record} starts.";
  static settings: Setting[] = [{ key: "field_id", type: "subitem_record_column", label: "Subitem record column", required: true }];

  run(a: ActionContext): Record<string, unknown> {
    const f = fieldById(a.ctx, this.config.field_id);
    if (!f || !fieldType(f).cls.linksRecords || !isSubitemsBoardOf(a.ctx, f.board_id, a.row.board_id)) {
      throw new Invalid("The subitem record column no longer exists");
    }
    const [data, conn] = runRecord(a, f);
    const id = String(data.external_id);
    const name = recordName(a, conn, data);
    const have = a.ctx.db.value<string>(`SELECT id FROM "row" WHERE parent_row_id = ? AND board_id = ? AND deleted_at IS NULL
      AND json_extract(data, ?) = ? ORDER BY position, number LIMIT 1`, a.row.id, f.board_id, `$."${f.id}"`, id);
    if (have) return { subitem: have, skipped: `A subitem links “${name}” already` };
    const sub = a.ctx.db.get<Board>("board", f.board_id);
    if (!sub || sub.deleted_at) throw new Invalid("The subitem record column no longer exists");
    const values: Record<string, unknown> = { [f.id]: id };
    const primary = boardFields(a.ctx, sub.id).find((x) => x.is_primary);
    if (primary && primary.id !== f.id && !fieldType(primary).computed) values[primary.id] = name;
    const created = new RowService(a.ctx, a.actor).create(sub, values, { parentRowId: a.row.id });
    return { created_row_id: created.id, record: name };
  }
}

/** `<provider>.named_link`: the record that started the run, linked in a record column of the item (the latest one
 *  wins). For one record per item and no subitems. Changes nothing in the service. */
export class NamedLink extends Action {
  static key = "named_link";
  static label = "Link the record in a column";
  static description = "Links the {record} that started the run in a record column of the item. A {record} linked there before gives way. " +
    "Only in an automation that a {record} starts.";
  static settings: Setting[] = [recordColumnSetting()];

  run(a: ActionContext): Record<string, unknown> {
    const f = a.graph.field(this.config.field_id);
    if (!f || !fieldType(f).cls.linksRecords || f.board_id !== a.row.board_id) throw new Invalid("The record column no longer exists");
    const [data, conn] = runRecord(a, f);
    const id = String(data.external_id);
    const name = recordName(a, conn, data);
    if ((a.row.data ?? {})[f.id] === id) return { linked: name, changed: false };
    new RowService(a.ctx, a.actor).update(a.row, { [f.id]: id });
    return { linked: name };
  }
}

/** `{$record.url}`: where the record of a record event opens in its service. */
recordHooks.url = (ctx, data) => {
  const conn = connections.getConnection(ctx, data.connection_id);
  const provider = conn ? PROVIDERS.get(conn.provider) : undefined;
  if (!conn || !provider) return null;
  const id = String(data.external_id);
  const rec = records.getMany(ctx, conn.id, String(data.entity), [id]).get(id);
  return provider.webUrl(conn, String(data.entity), id, rec?.fields ?? null);
};

/** The columns of the board's subitems board, by id (empty when it has none). */
function subitemColumns(ctx: Ctx, board: Board): Map<string, Field> {
  const sub = subitemsBoardOf(ctx, board.id);
  return new Map(sub ? boardFields(ctx, sub.id).map((f) => [f.id, f]) : []);
}

/** Whether a step may name a record column of the subitems board: a remote step that acts on a subitem's record, in an
 *  automation that a subitem starts (F12). */
function takesSubitemRecords(step: Record<string, any>, opts: { subitems?: boolean }): boolean {
  const kind = ACTIONS.get(String(step.type ?? ""));
  return Boolean(opts.subitems && kind && kind.prototype instanceof RemoteAction && (kind as unknown as typeof RemoteAction).subitemRecords);
}

/** A step's record columns must be on this board and its connections usable by whoever saves it (they act as it later),
 *  and not read-only when the step `writes`. A trigger's `subitem_record_column` names a record column of the subitems
 *  board. With `opts.subitems` (a subitem starts the automation), a remote step's record column may be on the subitems
 *  board too (`RemoteAction.target`); without it, the result is the same as before F12. */
export function checkStep(ctx: Ctx, board: Board, step: Record<string, any>, settings: Setting[], actor: Actor,
  opts: { writes?: boolean; subitems?: boolean } = {}): void {
  const cols = new Map(boardFields(ctx, board.id).map((f) => [f.id, f]));
  let subCols: Map<string, Field> | null = null;
  const subitemCols = () => (subCols ??= subitemColumns(ctx, board));
  const onSubitems = takesSubitemRecords(step, opts);
  for (const s of settings) {
    const value = step[s.key];
    if ((s.type === "record_column" || s.type === "subitem_record_column") && value) {
      const own = s.type === "record_column";
      const f = own ? cols.get(String(value)) ?? (onSubitems ? subitemCols().get(String(value)) : undefined) : subitemCols().get(String(value));
      if (!f || !fieldType(f).cls.linksRecords) {
        throw new Invalid(`'${s.label}': choose an integration record column on ${own ? "this board" : "the subitems board"}`);
      }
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
      const named = String(step[s.record_key || "field_id"] ?? "");
      const col = cols.get(named) ?? (onSubitems ? subitemCols().get(named) : undefined);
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
  const settings = [...base.settings.map((s) => (s.type === "record_column" || s.type === "subitem_record_column" ? { ...s, provider: provider.key, ...narrow } : s)), ...extra];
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
  registerTrigger(forProvider(RecordCreatedTrigger as TriggerClass, provider, null, "add an item for each new record",
    [...(files ? FOLDER_SETTINGS : []), ...filterSettings(provider)]));
  registerTrigger(forProvider(RecordTrigger as TriggerClass, provider, null, "when a linked record changes"));
  registerTrigger(forProvider(SubitemRecordTrigger as TriggerClass, provider, null, "when a subitem's linked record changes"));
  registerAction(forProvider(CreateRecord as ActionClass, provider, "creatable", "create a record", provider.createSettings));
  registerAction(forProvider(UpdateRecord as ActionClass, provider, "updatable", "update the linked record"));
  registerAction(forProvider(RecordItem as ActionClass, provider, null, "set up the new record's item"));
  const naming = namingEntities(provider);
  if (naming.length) registerNaming(provider, naming);
}

/** F7, for a provider whose records name items: the trigger "when a <record> names the item" and the steps "add the
 *  <record> as a subitem" and "link the <record> in a column". Their record columns take only the kinds that name items. */
function registerNaming(provider: Provider, naming: string[]): void {
  const noun = provider.mentionLabel;
  const events = new Map<string, string>();
  for (const e of naming) {
    for (const [k, label] of Object.entries(provider.entities[e].allEvents())) if (!["created", "updated", "deleted"].includes(k) && !events.has(k)) events.set(k, label);
  }
  const words = (cls: { description: string }) => cls.description.replaceAll("{record}", noun);
  const trigger = forProvider(RecordNamedTrigger as TriggerClass, provider, null, `when ${withArticle(noun)} names the item`);
  trigger.settings = trigger.settings.map((s) => {
    if (s.type === "integration") return { ...s, provider: provider.key };
    if (s.key === "when") return { ...s, options: [...s.options, ...events.keys()], labels: { ...s.labels, ...Object.fromEntries(events) } };
    return s;
  });
  trigger.description = [words(trigger), provider.mentionNote].filter(Boolean).join(" ");
  registerTrigger(trigger);
  for (const [base, label] of [[NamedSubitem, `add the ${noun} as a subitem`], [NamedLink, `link the ${noun} in a column`]] as const) {
    const cls = forProvider(base as unknown as ActionClass, provider, null, label);
    cls.settings = cls.settings.map((s) => (s.type === "record_column" || s.type === "subitem_record_column" ? { ...s, entities: naming } : s));
    cls.description = words(cls);
    registerAction(cls);
  }
}
