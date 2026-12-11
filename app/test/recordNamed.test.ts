/** F7 (github-integration-plan.md, section 4.11): a record that names items. A fake provider stands in for GitHub: its
 *  pull requests name items by address (`rows`) and by key (`keys`, `WEB-<row number>`, resolved by `resolveKey`).
 *
 *  - `dispatch` sends `record.named` on each named live top-level item of a board in the connection's workspace whose
 *    board has a "names the item" automation for the connection. `first`: the cached record did not name it before.
 *  - The trigger `<provider>.record_named` matches by "When" (`first`, `any`, an event) and "Only if it closes the item".
 *  - The steps `<provider>.named_subitem` and `<provider>.named_link` link the record of the run.
 *  - A provider without `mentions` gets none of it (syncDispatchBaseline.test.ts holds its events). */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "../src/automations";
import { ACTIONS } from "../src/automations/actions";
import { checkSaved } from "../src/automations/check";
import { matchingAutomations, runAutomation } from "../src/automations/engine";
import { TRIGGERS } from "../src/automations/triggers";
import type { Ctx } from "../src/ctx";
import "../src/integrations";
import { NO_RECORD, hasMentions, namingEntities, registerSteps } from "../src/integrations/automations";
import { type ChangeSet, EntitySpec, Provider, type RecordData, recordData, remoteField } from "../src/integrations/base";
import type { Api } from "../src/integrations/http";
import * as records from "../src/integrations/records";
import { PROVIDERS, getProvider } from "../src/integrations/registry";
import * as sync from "../src/integrations/sync";
import type { Automation, Board, IntegrationConnection, Row } from "../src/models";
import { type Actor, actor } from "../src/services/actor";
import { type DomainEvent, EVENT_TYPES, PUBLIC_EVENTS, RECORD_CHANGED, RECORD_NAMED, domainEvent, eventFromDict } from "../src/services/events";
import { T0, USER, WS, admin, automation, board, connection, ctx, db, fresh, id, member, recordColumn, row, subitems } from "./integrationBaselineWorld";

/** Pull requests name items: `fields.rows` (addresses), `fields.keys` (`WEB-<number>`), `fields.closes`. Issues name nothing. */
class Namer extends Provider {
  feed: { entity: string; record: RecordData; op: string }[] = [];
  constructor() {
    super();
    this.key = "fakenamer";
    this.label = "Fakehub";
    this.mentionLabel = "pull request";
    this.entities = {
      pull: new EntitySpec("pull", "Pull request", { fields: [remoteField("title", "Title"), remoteField("status", "Status", "status")],
        statuses: { Open: "green", Merged: "purple" }, events: { merged: "Merged" } }),
      issue: new EntitySpec("issue", "Issue", { statuses: { Open: "green" } }),
    };
  }
  async authHeaders(): Promise<Record<string, string>> {
    return {};
  }
  status(_entity: string, fields: Record<string, any>): string | null {
    return fields.status ?? null;
  }
  mentions(entity: string, fields: Record<string, any>): { rows: string[]; keys: string[]; closes: string[] } | null {
    if (entity !== "pull") return null;
    return { rows: fields.rows ?? [], keys: fields.keys ?? [], closes: fields.closes ?? [] };
  }
  /** Any row with that number, in any workspace: the sync's own rules keep the connection's workspace only. */
  resolveKey(ctx: Ctx, _conn: IntegrationConnection, key: string): string | null {
    const m = /^WEB-(\d+)$/.exec(key);
    return m ? ctx.db.value<string>(`SELECT id FROM "row" WHERE number = ?`, Number(m[1])) ?? null : null;
  }
  webUrl(_conn: IntegrationConnection, entity: string, externalId: string): string | null {
    return `https://hub.example/${entity}/${externalId}`;
  }
  async changes(_api: Api, _e: Set<string>, cursor: Record<string, any>): Promise<ChangeSet> {
    const changes = this.feed;
    this.feed = [];
    return { changes, cursor: { ...cursor, at: "x" }, more: false };
  }
}

let namer: Namer;
let conn: IntegrationConnection;
let other: IntegrationConnection;
let B: ReturnType<typeof board>;
let S: ReturnType<typeof subitems>;
let C: ReturnType<typeof board>;
const col: Record<string, string> = {};
let item: Row, second: Row, onC: Row, sub: Row, gone: Row, elsewhere: Row;
let named: string;

const pull = (pid: string, fields: Record<string, unknown>, status = "Open") =>
  recordData(pid, `PR ${pid}`, { status, fields: { title: `PR ${pid}`, status, ...fields } });
const key = (r: Row) => `WEB-${r.number}`;

beforeEach(() => {
  fresh();
  namer = new Namer();
  PROVIDERS.set(namer.key, namer);
  registerSteps(namer);
  conn = connection(namer.key, "Fakehub");
  other = connection(namer.key, "Fakehub 2", {}, { account_id: "acct-other" });
  B = board("Work");
  S = subitems(B);
  C = board("Other work");
  col.pull = recordColumn(B, conn, "pull", "Pull request").id;
  col.issue = recordColumn(B, conn, "issue", "Issue").id;
  col.subPull = recordColumn(S, conn, "pull", "PR").id;
  col.subIssue = recordColumn(S, conn, "issue", "Sub issue").id;
  item = row(B, { [B.name_id]: "Login" }, { group_id: B.group_id });
  second = row(B, { [B.name_id]: "Signup" }, { group_id: B.group_id });
  onC = row(C, { [C.name_id]: "Elsewhere on C" }, { group_id: C.group_id });
  sub = row(S, { [S.name_id]: "A subitem" }, { parent_row_id: item.id });
  gone = row(B, { [B.name_id]: "Trashed" }, { group_id: B.group_id, deleted_at: T0 });
  // A row of another workspace: its number is a key too, but not one of the connection's workspace.
  const ws2 = id();
  db.insert("workspace", { id: ws2, name: "W2", created_at: T0, updated_at: T0 });
  const b2 = id();
  db.insert("board", { id: b2, workspace_id: ws2, name: "Theirs", kind: "board", position: 0, created_at: T0, updated_at: T0 });
  elsewhere = row({ id: b2 }, {});
  named = automation(B, "Named", { type: "fakenamer.record_named", connection_id: conn.id, when: "any" }, [{ type: "add_comment", body: "x" }]);
});

afterEach(() => {
  PROVIDERS.delete("fakenamer");
  for (const k of [...TRIGGERS.keys()]) if (k.startsWith("fakenamer.")) TRIGGERS.delete(k);
  for (const k of [...ACTIONS.keys()]) if (k.startsWith("fakenamer.")) ACTIONS.delete(k);
});

/** The `record.named` events that the jobs carry: [row, first, closes, events]. */
function namedJobs(): [string, boolean, boolean, string[]][] {
  const rowName = (rid: string) => Object.entries({ item: item.id, second: second.id, onC: onC.id, sub: sub.id, gone: gone.id, elsewhere: elsewhere.id })
    .find(([, v]) => v === rid)?.[0] ?? rid;
  return db.raw<{ payload: string; row_id: string }>("SELECT payload, row_id FROM job WHERE kind = 'run_automations' ORDER BY id")
    .map((j) => JSON.parse(j.payload).event).filter((e) => e.type === RECORD_NAMED)
    .map((e) => [rowName(e.row_id), e.data.first, e.data.closes, e.data.events]);
}
const see = (recs: RecordData[], entity = "pull", who?: Actor) => db.tx(() => sync.observed(ctx(), conn, entity, recs, { actor: who }));

describe("F7: registration", () => {
  it("a provider with mentions gets the trigger and two steps; their record columns take the kinds that name items", () => {
    expect(hasMentions(namer)).toBe(true);
    expect(namingEntities(namer)).toEqual(["pull"]);
    expect(TRIGGERS.get("fakenamer.record_named")!.describe()).toMatchObject({
      key: "fakenamer.record_named", label: "Fakehub: when a pull request names the item", subitems: false, acts: false,
      settings: [
        { key: "connection_id", type: "integration", label: "Connection", required: true, provider: "fakenamer" },
        { key: "when", type: "select", label: "When", options: ["first", "any", "merged"],
          labels: { first: "It names the item for the first time", any: "It changes in any way", merged: "Merged" } },
        { key: "closes", type: "toggle", label: "Only if it closes the item", default: false },
      ],
    });
    expect(TRIGGERS.get("fakenamer.record_named")!.events).toEqual([RECORD_NAMED]);
    expect(ACTIONS.get("fakenamer.named_subitem")!.describe()).toMatchObject({ label: "Fakehub: add the pull request as a subitem",
      settings: [{ key: "field_id", type: "subitem_record_column", required: true, provider: "fakenamer", entities: ["pull"] }] });
    expect(ACTIONS.get("fakenamer.named_link")!.describe()).toMatchObject({ label: "Fakehub: link the pull request in a column",
      settings: [{ key: "field_id", type: "record_column", required: true, provider: "fakenamer", entities: ["pull"] }] });
    expect(ACTIONS.get("fakenamer.named_subitem")!.writes).toBe(false);
    expect(ACTIONS.get("fakenamer.named_link")!.writes).toBe(false);
  });

  it("a provider without mentions gets none of it", () => {
    for (const p of ["quickbooks", "scope", "paddle", "dropbox", "gdrive", "slack", "ssh"]) {
      expect(hasMentions(getProvider(p))).toBe(false);
      expect(TRIGGERS.get(`${p}.record_named`)).toBeUndefined();
      expect(ACTIONS.get(`${p}.named_subitem`)).toBeUndefined();
      expect(ACTIONS.get(`${p}.named_link`)).toBeUndefined();
    }
  });

  it("record.named is an event type for automations only: not public, no live message", () => {
    expect(EVENT_TYPES[RECORD_NAMED]).toEqual({});
    expect(PUBLIC_EVENTS).not.toContain(RECORD_NAMED);
  });
});

describe("F7: dispatch sends record.named", () => {
  it("the first time: on each named item, by address and by key (in that order), with closes", () => {
    const c = ctx();
    db.tx(() => sync.observed(c, conn, "pull", [pull("p1", { keys: [key(item)], rows: [second.id.toUpperCase()], closes: [key(item)] })]));
    expect(namedJobs()).toEqual([["second", true, false, ["updated"]], ["item", true, true, ["updated"]]]);
    expect(c.live).toEqual([]); // no live message: the rows did not change
    const ev = JSON.parse(db.value<string>("SELECT payload FROM job WHERE kind = 'run_automations' AND row_id = ?", item.id)!).event;
    expect(ev).toMatchObject({ type: RECORD_NAMED, board_id: B.id, row_id: item.id,
      actor: { type: "system", label: "Fakehub" },
      data: { connection_id: conn.id, provider: "fakenamer", entity: "pull", external_id: "p1", name: "PR p1", status: "Open", op: "updated",
        events: ["updated"], changes: [], first: true, closes: true } });
  });

  it("named again: first is false; a new name is first; a removed key sends nothing for that item", () => {
    see([pull("p1", { keys: [key(item), key(second)] })]);
    db.run("DELETE FROM job");
    see([pull("p1", { keys: [key(item), key(second)], title: "Renamed" })]);
    expect(namedJobs()).toEqual([["item", false, false, ["updated"]], ["second", false, false, ["updated"]]]);
    db.run("DELETE FROM job");
    see([pull("p1", { keys: [key(item)], rows: [onC.id], title: "Again" })]);
    expect(namedJobs()).toEqual([["item", false, false, ["updated"]]]); // onC's board has no automation; second is named no more
  });

  it("a key named after the record was cached is first for that item only", () => {
    see([pull("p1", { keys: [key(item)] })]);
    db.run("DELETE FROM job");
    see([pull("p1", { keys: [key(item), key(second)], closes: [key(second)] }, "Merged")]);
    expect(namedJobs()).toEqual([["item", false, false, ["updated", "merged"]], ["second", true, true, ["updated", "merged"]]]);
  });

  it("a key of another workspace's row, a subitem, a trashed item and an unknown key send nothing", () => {
    see([pull("p1", { keys: [key(elsewhere), key(sub), key(gone), "WEB-99999", "nonsense"], rows: [sub.id, gone.id, elsewhere.id, "not-a-row"] })]);
    expect(namedJobs()).toEqual([]);
  });

  it("an item on a board without the automation, or the automation of another connection, a disabled one: nothing", () => {
    automation(C, "Other connection", { type: "fakenamer.record_named", connection_id: other.id }, [{ type: "add_comment", body: "x" }]);
    automation(C, "Disabled", { type: "fakenamer.record_named", connection_id: conn.id }, [{ type: "add_comment", body: "x" }], { enabled: false });
    see([pull("p1", { rows: [onC.id] })]);
    expect(namedJobs()).toEqual([]);
  });

  it("no automation listening: no event and no job", () => {
    db.run("DELETE FROM automation");
    see([pull("p1", { keys: [key(item)] })]);
    expect(db.value("SELECT COUNT(*) FROM job WHERE kind = 'run_automations'")).toBe(0);
  });

  it("a kind that names nothing, a record seen again unchanged, and a deleted record send nothing", () => {
    see([recordData("i1", "Issue 1", { fields: { keys: [key(item)] } })], "issue");
    see([pull("p1", { keys: [key(item)] })]);
    db.run("DELETE FROM job");
    see([pull("p1", { keys: [key(item)] })]);
    see([{ ...pull("p1", { keys: [key(item)] }), deleted: true }]);
    expect(namedJobs()).toEqual([]);
  });

  it("the sync's own feed tells the named items, and the row that links the record hears record.changed as before", async () => {
    db.run(`UPDATE "row" SET data = json_set(data, '$."${col.pull}"', 'p1') WHERE id = ?`, item.id);
    db.tx(() => records.store(ctx(), conn.id, "pull", [pull("p1", { keys: [key(item)] })], { fed: true }));
    namer.feed = [{ entity: "pull", record: pull("p1", { keys: [key(item)] }, "Merged"), op: "updated" }];
    const changed = await sync.sync(ctx(), conn, namer);
    expect(changed.map((c) => [c.rec.external_id, c.events, c.beforeFields?.status])).toEqual([["p1", ["updated", "merged"], "Open"]]);
    const types = db.raw<{ payload: string }>("SELECT payload FROM job WHERE kind = 'run_automations' ORDER BY id").map((j) => JSON.parse(j.payload).event.type);
    expect(types).toEqual([RECORD_NAMED]); // no automation of B listens for record.changed
    expect(namedJobs()).toEqual([["item", false, false, ["updated", "merged"]]]);
  });

  it("a step's own write tells the items as that step's actor", () => {
    const step = actor({ type: "automation", user_id: USER, label: "⚡ Step", depth: 1, automation_id: "a-step" });
    db.tx(() => sync.written(ctx(), conn, "pull", pull("p1", { keys: [key(item)] }), step));
    const ev = JSON.parse(db.value<string>("SELECT payload FROM job WHERE kind = 'run_automations'")!).event;
    expect(ev.actor).toMatchObject({ type: "automation", automation_id: "a-step", depth: 1 });
  });
});

describe("F7: the trigger's matching", () => {
  const event = (data: Record<string, unknown>, boardId = B.id, rowId = item.id): DomainEvent => domainEvent({ type: RECORD_NAMED, workspace_id: WS,
    board_id: boardId, row_id: rowId, actor: admin, data: { connection_id: conn.id, provider: "fakenamer", entity: "pull", external_id: "p1",
      name: "PR p1", events: ["updated"], first: false, closes: false, ...data } });
  const matches = (config: Record<string, unknown>, e: DomainEvent) => new (TRIGGERS.get("fakenamer.record_named")!)({ type: "fakenamer.record_named",
    connection_id: conn.id, ...config }).matches(e, B.id);

  it("When: first (the default), any, an event", () => {
    for (const when of [undefined, "", "first"]) {
      expect(matches({ when }, event({ first: true }))).toBe(true);
      expect(matches({ when }, event({ first: false }))).toBe(false);
    }
    expect(matches({ when: "any" }, event({}))).toBe(true);
    expect(matches({ when: "merged" }, event({ events: ["updated", "merged"] }))).toBe(true);
    expect(matches({ when: "merged" }, event({ events: ["updated"], first: true }))).toBe(false);
  });

  it("Only if it closes the item", () => {
    expect(matches({ when: "any", closes: true }, event({ closes: true }))).toBe(true);
    expect(matches({ when: "any", closes: true }, event({ closes: false }))).toBe(false);
    expect(matches({ when: "first", closes: true }, event({ first: true, closes: true }))).toBe(true);
    expect(matches({ when: "first", closes: false }, event({ first: true, closes: false }))).toBe(true);
  });

  it("another connection, another board, another event type: no", () => {
    expect(matches({ when: "any", connection_id: other.id }, event({}))).toBe(false);
    expect(new (TRIGGERS.get("fakenamer.record_named")!)({ connection_id: conn.id, when: "any" }).matches(event({}), C.id)).toBe(false);
    expect(matches({ when: "any" }, domainEvent({ type: RECORD_CHANGED, workspace_id: WS, board_id: B.id, row_id: item.id,
      data: { connection_id: conn.id, events: ["updated"], first: true } }))).toBe(false);
  });

  it("the engine starts the automation for its event, and a record.changed starts no record_named automation", () => {
    expect(matchingAutomations(ctx(), event({})).map((a) => a.id)).toEqual([named]);
    expect(matchingAutomations(ctx(), domainEvent({ type: RECORD_CHANGED, workspace_id: WS, board_id: B.id, row_id: item.id, actor: admin,
      data: { field_id: col.pull, connection_id: conn.id, events: ["updated"] } }))).toEqual([]);
  });
});

describe("F7: the checks of a save", () => {
  const save = (trigger: Record<string, unknown>, actions: Record<string, unknown>[], by: Actor = admin) => {
    const a = { id: "x", board_id: B.id, name: "", enabled: true, trigger, conditions: [], actions, created_by: by.user_id } as unknown as Automation;
    try {
      checkSaved(ctx(), a, db.get<Board>("board", B.id)!);
      return "saved";
    } catch (e) {
      return `${(e as Error).constructor.name}: ${(e as Error).message}`;
    }
  };
  const T = (extra: Record<string, unknown> = {}) => ({ type: "fakenamer.record_named", connection_id: conn.id, ...extra });
  const comment = [{ type: "add_comment", body: "x" }];

  it("the trigger: its connection, When and the toggle", () => {
    expect(save(T({ when: "merged", closes: true }), comment)).toBe("saved");
    expect(save({ type: "fakenamer.record_named" }, comment)).toBe("Invalid: Trigger: 'Connection' is required");
    expect(save(T({ when: "closed" }), comment)).toBe("Invalid: Trigger: 'When': choose one of its choices");
    expect(save(T({ closes: "yes" }), comment)).toBe("Invalid: Trigger: 'Only if it closes the item' must be on or off");
    const qb = connection("quickbooks", "QuickBooks");
    expect(save(T({ connection_id: qb.id }), comment)).toBe("Invalid: 'Connection': choose a Fakehub connection");
    expect(save(T(), comment, member)).toBe("Forbidden: Only workspace admins can use the “Fakehub” connection");
  });

  it("the steps: a pull request column of the subitems board, or of the item's board", () => {
    expect(save(T(), [{ type: "fakenamer.named_subitem", field_id: col.subPull }, { type: "fakenamer.named_link", field_id: col.pull }])).toBe("saved");
    expect(save(T(), [{ type: "fakenamer.named_subitem" }])).toBe("Invalid: Fakehub: add the pull request as a subitem: 'Subitem record column' is required");
    expect(save(T(), [{ type: "fakenamer.named_subitem", field_id: col.pull }]))
      .toBe("Invalid: 'Subitem record column': choose an integration record column on the subitems board");
    expect(save(T(), [{ type: "fakenamer.named_subitem", field_id: col.subIssue }]))
      .toBe("Invalid: 'Subitem record column': “Sub issue” can't be used for this step");
    expect(save(T(), [{ type: "fakenamer.named_link", field_id: col.subPull }]))
      .toBe("Invalid: 'Record column': choose an integration record column on this board");
    expect(save(T(), [{ type: "fakenamer.named_link", field_id: col.issue }])).toBe("Invalid: 'Record column': “Issue” can't be used for this step");
  });
});

describe("F7: the steps", () => {
  const namedEvent = (pid = "p1") => domainEvent({ type: RECORD_NAMED, workspace_id: WS, board_id: B.id, row_id: item.id, actor: admin,
    data: { connection_id: conn.id, provider: "fakenamer", entity: "pull", external_id: pid, name: `PR ${pid} (event)`, events: ["updated"], first: true, closes: false } });
  const kids = () => db.all<Row>("row", `SELECT * FROM "row" WHERE parent_row_id = ? AND deleted_at IS NULL ORDER BY number`, item.id).map((r) => r.data);
  beforeEach(() => {
    db.tx(() => records.store(ctx(), conn.id, "pull", [pull("p1", {}), pull("p2", {})], { fed: true }));
  });

  it("add as a subitem: adds it once, named as the record, then skips the duplicate", async () => {
    const aid = automation(B, "Sub", { type: "fakenamer.record_named", connection_id: conn.id }, [
      { type: "fakenamer.named_subitem", field_id: col.subPull }, { type: "add_comment", body: "{$record.name} {$record.id} {$record.url}" }]);
    const r1 = await runAutomation(ctx(), aid, namedEvent());
    expect(r1.status).toBe("success");
    expect(kids()).toEqual([{ [S.name_id]: "A subitem" }, { [S.name_id]: "PR p1", [col.subPull]: "p1" }]);
    const r2 = await runAutomation(ctx(), aid, namedEvent());
    expect(r2.log[1]).toMatchObject({ status: "ok", result: { skipped: "A subitem links “PR p1” already" } });
    expect(r2.log[2]).toMatchObject({ status: "ok" }); // the later steps still run
    expect(kids()).toHaveLength(2);
    expect(db.raw<{ body: string }>("SELECT body FROM row_comment ORDER BY created_at").map((c) => c.body))
      .toEqual(["PR p1 (event) p1 https://hub.example/pull/p1", "PR p1 (event) p1 https://hub.example/pull/p1"]);
    // A trashed subitem does not count: the record gets a subitem again.
    db.run(`UPDATE "row" SET deleted_at = ? WHERE parent_row_id = ? AND json_extract(data, '$."${col.subPull}"') = 'p1'`, T0, item.id);
    await runAutomation(ctx(), aid, namedEvent());
    expect(kids()).toEqual([{ [S.name_id]: "A subitem" }, { [S.name_id]: "PR p1", [col.subPull]: "p1" }]);
  });

  it("outside a record event the steps stop with a clear message", async () => {
    for (const step of [{ type: "fakenamer.named_subitem", field_id: col.subPull }, { type: "fakenamer.named_link", field_id: col.pull }]) {
      const aid = automation(B, "S", { type: "fakenamer.record_named", connection_id: conn.id }, [step, { type: "add_comment", body: "after" }]);
      const r = await runAutomation(ctx(), aid, domainEvent({ type: "automation.test", workspace_id: WS, board_id: B.id, row_id: item.id, actor: admin }));
      expect(r.status).toBe("success");
      expect(r.log).toHaveLength(2);
      expect(r.log[1]).toMatchObject({ result: { stopped: NO_RECORD } });
    }
    expect(kids()).toHaveLength(1);
    expect(db.value("SELECT COUNT(*) FROM row_comment")).toBe(0);
  });

  it("a record of another kind stops the step", async () => {
    const aid = automation(B, "S", { type: "fakenamer.record_changed", field_id: col.issue }, [{ type: "fakenamer.named_subitem", field_id: col.subPull }]);
    const r = await runAutomation(ctx(), aid, domainEvent({ type: RECORD_CHANGED, workspace_id: WS, board_id: B.id, row_id: item.id, actor: admin,
      data: { field_id: col.issue, connection_id: conn.id, entity: "issue", external_id: "i1", name: "Issue 1", events: ["updated"] } }));
    expect(r.log[1]).toMatchObject({ result: { stopped: "“PR” links other records than the one that started the run" } });
  });

  it("link in a column: sets the item's column, the latest record wins", async () => {
    const aid = automation(B, "Link", { type: "fakenamer.record_named", connection_id: conn.id }, [{ type: "fakenamer.named_link", field_id: col.pull }]);
    const r1 = await runAutomation(ctx(), aid, namedEvent("p1"));
    expect(r1.log[1]).toMatchObject({ status: "ok", result: { linked: "PR p1" } });
    expect(db.get<Row>("row", item.id)!.data[col.pull]).toBe("p1");
    const again = await runAutomation(ctx(), aid, namedEvent("p1"));
    expect(again.log[1]).toMatchObject({ result: { linked: "PR p1", changed: false } });
    await runAutomation(ctx(), aid, namedEvent("p2"));
    expect(db.get<Row>("row", item.id)!.data[col.pull]).toBe("p2");
  });

  it("from the sync to the run: the job's event runs the automation on the named item", async () => {
    db.run("DELETE FROM automation");
    const aid = automation(B, "R6", { type: "fakenamer.record_named", connection_id: conn.id, when: "first" }, [
      { type: "fakenamer.named_subitem", field_id: col.subPull }]);
    see([pull("p3", { keys: [key(item)] })]);
    const jobs = db.raw<{ payload: string }>("SELECT payload FROM job WHERE kind = 'run_automations'");
    expect(jobs).toHaveLength(1);
    const ev = eventFromDict(JSON.parse(jobs[0].payload).event);
    expect(matchingAutomations(ctx(), ev).map((a) => a.id)).toEqual([aid]);
    await runAutomation(ctx(), aid, ev);
    expect(kids()).toEqual([{ [S.name_id]: "A subitem" }, { [S.name_id]: "PR p3", [col.subPull]: "p3" }]);
  });
});
