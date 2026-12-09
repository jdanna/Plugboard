/** The record cache must not hide news from the sync. A record can reach the cache outside the change feed: a picker's
 *  search, a step that wrote it, a file upload, a related record read to link it. The feed's later sight of that record
 *  must still do what it would do without that copy: add the item for a new record, and read again the records that
 *  carry a changed name. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Ctx } from "../src/ctx";
import type { Db } from "../src/db/sql";
import type { Env } from "../src/env";
import { ACTIONS } from "../src/automations/actions";
import { TRIGGERS } from "../src/automations/triggers";
import { createsWith, registerSteps } from "../src/integrations/automations";
import { type ChangeSet, EntitySpec, type ImportRelated, Provider, type RecordData, type RemoteChange, recordData } from "../src/integrations/base";
import type { Api } from "../src/integrations/http";
import "../src/integrations";
import * as records from "../src/integrations/records";
import { PROVIDERS } from "../src/integrations/registry";
import * as sync from "../src/integrations/sync";
import type { ExternalRecord, IntegrationConnection } from "../src/models";
import { actor } from "../src/services/actor";
import type { TenantDO } from "../src/tenant";
import { memoryDb } from "./sqlite";

let db: Db;
const T0 = "2026-01-01T00:00:00.000Z";
const owner = { background: () => undefined, secret: () => "owner-secret-for-tests-0123456789" } as unknown as TenantDO;
const ctx = () => new Ctx(db, {} as Env, { id: "t1", slug: "t", origin: "https://t.example", status: "active" }, owner);
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const USER = id(1), WS = id(2), CONN = id(3);
const admin = actor({ type: "user", user_id: USER, label: "Ana" });

/** A provider with invoices that name a customer. The test writes its feed (`feed`) and what the service holds (`remote`). */
class Fake extends Provider {
  feed: RemoteChange[] = [];
  remote = new Map<string, RecordData>();
  fetched: string[] = [];
  constructor() {
    super();
    this.key = "fakecache";
    this.label = "Fake";
    this.pollMinutes = 10;
    this.entities = { customer: new EntitySpec("customer", "Customer"), invoice: new EntitySpec("invoice", "Invoice") };
  }
  async authHeaders(): Promise<Record<string, string>> {
    return {};
  }
  async startCursor(): Promise<Record<string, any>> {
    return { after: "0" };
  }
  override links(entity: string): ImportRelated[] {
    return entity === "invoice" ? [{ field: "customer_id", entity: "customer", label: "Customer" }] : [];
  }
  async fetch(_api: Api, entity: string, ids: string[]): Promise<RecordData[]> {
    this.fetched.push(...ids.map((i) => `${entity}|${i}`));
    return ids.flatMap((i) => this.remote.get(`${entity}|${i}`) ?? []);
  }
  async changes(_api: Api, _e: Set<string>, cursor: Record<string, any>): Promise<ChangeSet> {
    const changes = this.feed;
    this.feed = [];
    return { changes, cursor: { after: String(Number(cursor.after) + 1) }, more: false };
  }
}

let fake: Fake;
let n = 100;
const conn = () => db.get<IntegrationConnection>("integration_connection", CONN)!;
const cached = (entity: string, rid: string) => db.one<ExternalRecord>("external_record",
  "SELECT * FROM external_record WHERE connection_id = ? AND entity = ? AND external_id = ?", CONN, entity, rid);

/** A board with a record column of `entity`. `addNew`: an automation adds an item for each new record; `related`: its
 *  step also links each invoice's customer in a second column. */
function board(entity: string, opts: { addNew?: boolean; related?: boolean } = {}): { id: string; col: string; customerCol: string | null } {
  const b = id(n++), col = id(n++);
  db.insert("board", { id: b, workspace_id: WS, name: entity, kind: "board", position: n, created_at: T0, updated_at: T0 });
  db.insert("board_group", { id: id(n++), board_id: b, name: "G", position: 0, created_at: T0, updated_at: T0 });
  db.insert("field", { id: id(n++), board_id: b, name: "Name", type: "text", config: {}, position: 0, is_primary: true, created_at: T0, updated_at: T0 });
  const record = (fid: string, e: string, position: number) => db.insert("field", { id: fid, board_id: b, name: e, type: "record",
    config: { connection_id: CONN, provider: fake.key, entity: e }, position, is_primary: false, created_at: T0, updated_at: T0 });
  record(col, entity, 1);
  let customerCol: string | null = null;
  if (opts.related) record((customerCol = id(n++)), "customer", 2);
  if (opts.addNew) {
    const step = { type: `${fake.key}.record_item`, field_id: col, ...(customerCol ? { related: { customer_id: customerCol } } : {}) };
    db.insert("automation", { id: id(n++), board_id: b, name: `Add new ${entity}`, enabled: true, trigger: { type: `${fake.key}.record_created`, field_id: col },
      conditions: [], actions: [step], created_by: USER, run_count: 0, created_at: T0, updated_at: T0 });
  }
  return { id: b, col, customerCol };
}

const link = (b: { id: string; col: string }, rid: string) => db.insert("row", { id: id(n++), number: db.next("row_number"), board_id: b.id, position: n,
  data: { [b.col]: rid }, created_at: T0, updated_at: T0 });
const items = (b: { id: string; col: string }) => db.raw<{ v: string }>(
  "SELECT json_extract(data, ?) AS v FROM \"row\" WHERE board_id = ? AND deleted_at IS NULL ORDER BY number", `$."${b.col}"`, b.id).map((r) => r.v);
const run = () => sync.sync(ctx(), conn(), fake);

beforeEach(() => {
  db = memoryDb();
  db.insert("user", { id: USER, name: "Ana", email: "ana@x.test", emailVerified: 1, createdAt: T0, updatedAt: T0 });
  db.insert("workspace", { id: WS, name: "W", created_at: T0, updated_at: T0 });
  db.insert("workspace_member", { id: id(4), workspace_id: WS, user_id: USER, role: "admin", created_at: T0 });
  fake = new Fake();
  PROVIDERS.set(fake.key, fake);
  registerSteps(fake);
  db.insert("integration_connection", { id: CONN, workspace_id: WS, provider: fake.key, name: "C", status: "connected", credentials: "",
    tokens: "", account_id: "acct", account_name: "Acct", settings: { poll_minutes: 10 }, cursor: { after: "5" }, webhook_token: "ih_x",
    created_at: T0, updated_at: T0 });
});

afterEach(() => {
  PROVIDERS.delete("fakecache");
});

describe("a new order of a new customer", () => {
  it("adds the order's item with its customer, and the customer's item, and does not read the customer twice", async () => {
    const orders = board("invoice", { addNew: true, related: true });
    const customers = board("customer", { addNew: true });
    const c = recordData("c9", "Acme"), i = recordData("i9", "Order 9 · Acme", { fields: { customer_id: "c9" } });
    fake.remote.set("customer|c9", c);
    fake.feed = [{ entity: "customer", record: c, op: "created" }, { entity: "invoice", record: i, op: "created" }];
    await run();
    expect(items(orders)).toEqual(["i9"]);
    expect(items(customers)).toEqual(["c9"]);
    expect(db.value(`SELECT json_extract(data, ?) FROM "row" WHERE board_id = ?`, `$."${orders.customerCol}"`, orders.id)).toBe("c9");
    // The feed carried the customer: no second read from the service.
    expect(fake.fetched).toEqual([]);
  });
});

describe("a feed that cannot tell a new record from a changed one (\"seen\")", () => {
  it("adds the item for a record that a picker or a step cached first", async () => {
    const files = board("invoice", { addNew: true });
    const rec = recordData("i1", "Scan 1");
    db.tx(() => sync.observed(ctx(), conn(), "invoice", [rec])); // a picker's search finds the new record before the sync
    fake.feed = [{ entity: "invoice", record: rec, op: "seen" }];
    await run();
    expect(items(files)).toEqual(["i1"]);
    // Seen again, changed: the feed knows it now, and the board links it.
    fake.feed = [{ entity: "invoice", record: recordData("i1", "Scan 1 (2)"), op: "seen" }];
    await run();
    expect(items(files)).toEqual(["i1"]);
  });

  it("adds the item for a file that Plugboard uploaded from another board", async () => {
    const files = board("invoice", { addNew: true });
    const other = board("invoice");
    const rec = recordData("i2", "Upload");
    db.tx(() => {
      sync.written(ctx(), conn(), "invoice", rec, admin);
      link(other, "i2");
    });
    fake.feed = [{ entity: "invoice", record: rec, op: "seen" }];
    await run();
    expect(items(files)).toEqual(["i2"]);
    expect(items(other)).toEqual(["i2"]);
  });

  it("does not add an item again for a record that the feed or an import gave before", async () => {
    const files = board("invoice", { addNew: true });
    fake.feed = [{ entity: "invoice", record: recordData("i3", "Old"), op: "seen" }];
    await run();
    expect(items(files)).toEqual(["i3"]);
    db.tx(() => sync.observed(ctx(), conn(), "invoice", [recordData("i4", "Imported")], { fed: true })); // an import: it makes its own items
    db.run(`UPDATE "row" SET deleted_at = ? WHERE board_id = ?`, T0, files.id); // the person removes the item
    // A picker reads both again; then both change in the service.
    db.tx(() => sync.observed(ctx(), conn(), "invoice", [recordData("i3", "Old"), recordData("i4", "Imported")]));
    fake.feed = [{ entity: "invoice", record: recordData("i3", "Old v2"), op: "seen" }, { entity: "invoice", record: recordData("i4", "Imported v2"), op: "seen" }];
    await run();
    expect(items(files)).toEqual([]);
  });
});

describe("an automation that adds items \"only if\"", () => {
  it("adds no item for a new record that fails its conditions, and adds it when the record first passes them", async () => {
    const orders = board("invoice", { addNew: true });
    const name = db.value<string>("SELECT id FROM field WHERE board_id = ? AND is_primary = 1", orders.id);
    db.run("UPDATE automation SET conditions = ? WHERE board_id = ?", JSON.stringify([{ field_id: name, op: "contains", value: "Paid" }]), orders.id);
    fake.feed = [{ entity: "invoice", record: recordData("i7", "Order 7 · Draft"), op: "created" }];
    await run();
    expect(items(orders)).toEqual([]);
    // Changed, still a draft: nothing.
    fake.feed = [{ entity: "invoice", record: recordData("i7", "Order 7 · Draft (2)"), op: "updated" }];
    await run();
    expect(items(orders)).toEqual([]);
    fake.feed = [{ entity: "invoice", record: recordData("i7", "Order 7 · Paid"), op: "updated" }];
    await run();
    expect(items(orders)).toEqual(["i7"]);
    expect(cached("invoice", "i7")?.pending).toBe(0);
    // The person removes the item; a later change does not bring it back.
    db.run(`UPDATE "row" SET deleted_at = ? WHERE board_id = ?`, T0, orders.id);
    fake.feed = [{ entity: "invoice", record: recordData("i7", "Order 7 · Paid (2)"), op: "updated" }];
    await run();
    expect(items(orders)).toEqual([]);
  });

  it("reads a condition on a lookup column of the record (its status) before the item exists", async () => {
    const orders = board("invoice", { addNew: true });
    const status = id(n++);
    db.insert("field", { id: status, board_id: orders.id, name: "Status", type: "record_field", config: { record_field_id: orders.col, field: "status", value_type: "status" },
      position: 5, is_primary: false, created_at: T0, updated_at: T0 });
    db.run("UPDATE automation SET conditions = ? WHERE board_id = ?", JSON.stringify([{ field_id: status, op: "neq", value: "Draft" }]), orders.id);
    const order = (st: string) => recordData("i6", "Order 6", { status: st, fields: { status: st } });
    fake.feed = [{ entity: "invoice", record: order("Draft"), op: "created" }];
    await run();
    expect(items(orders)).toEqual([]);
    fake.feed = [{ entity: "invoice", record: order("Paid"), op: "updated" }];
    await run();
    expect(items(orders)).toEqual(["i6"]);
  });

  it("with an If before \"add the item for the record\": adds the item only down the path that holds the step", async () => {
    const orders = board("invoice", { addNew: true });
    const name = db.value<string>("SELECT id FROM field WHERE board_id = ? AND is_primary = 1", orders.id);
    const step = { type: `${fake.key}.record_item`, field_id: orders.col };
    db.run("UPDATE automation SET actions = ? WHERE board_id = ?", JSON.stringify([{ type: "branch",
      paths: [{ name: "Paid", conditions: [{ field_id: name, op: "contains", value: "Paid" }], actions: [step] }], otherwise: [] }]), orders.id);
    fake.feed = [{ entity: "invoice", record: recordData("i10", "Order 10 · Draft"), op: "created" }];
    await run();
    expect(items(orders)).toEqual([]);
    fake.feed = [{ entity: "invoice", record: recordData("i10", "Order 10 · Paid"), op: "updated" }];
    await run();
    expect(items(orders)).toEqual(["i10"]);
  });

  it("with an If that holds no item step: the trigger adds the item, as before", async () => {
    const orders = board("invoice", { addNew: true });
    const name = db.value<string>("SELECT id FROM field WHERE board_id = ? AND is_primary = 1", orders.id);
    db.run("UPDATE automation SET actions = ? WHERE board_id = ?", JSON.stringify([{ type: "branch",
      paths: [{ name: "Paid", conditions: [{ field_id: name, op: "contains", value: "Paid" }], actions: [] }], otherwise: [] }]), orders.id);
    fake.feed = [{ entity: "invoice", record: recordData("i11", "Order 11 · Draft"), op: "created" }];
    await run();
    expect(items(orders)).toEqual(["i11"]);
  });

  it("does not add an item for an old record that only changes", async () => {
    const orders = board("invoice", { addNew: true });
    const name = db.value<string>("SELECT id FROM field WHERE board_id = ? AND is_primary = 1", orders.id);
    db.run("UPDATE automation SET conditions = ? WHERE board_id = ?", JSON.stringify([{ field_id: name, op: "contains", value: "Paid" }]), orders.id);
    fake.feed = [{ entity: "invoice", record: recordData("i8", "Order 8 · Paid"), op: "updated" }];
    await run();
    expect(items(orders)).toEqual([]);
  });
});

describe("the wording of the record-created trigger and its item step", () => {
  it("changes only the labels: saved automations name the same keys", () => {
    for (const key of ["paddle", "quickbooks", "scope", "dropbox", "gdrive"]) {
      const trigger = TRIGGERS.get(`${key}.record_created`), step = ACTIONS.get(`${key}.record_item`);
      expect(trigger?.describe()).toMatchObject({ key: `${key}.record_created`, acts: true });
      expect(String(trigger?.label)).toMatch(/: add an item for each new record$/);
      expect(String(step?.label)).toMatch(/: set up the new record's item$/);
      expect(createsWith({ type: `${key}.record_created`, field_id: "f" })).toBe("f");
    }
  });
});

describe("a name changed outside the feed", () => {
  it("reads again the records that carry the name, also when the feed then says nothing new", async () => {
    const invoices = board("invoice");
    link(invoices, "i1");
    db.tx(() => {
      records.store(ctx(), CONN, "customer", [recordData("c1", "Old name")]);
      records.store(ctx(), CONN, "invoice", [recordData("i1", "Invoice 1 · Old name", { fields: { customer_id: "c1" } })]);
    });
    // A step renames the customer in the service, and the cache gets the new name at once.
    const renamed = recordData("c1", "New name");
    db.tx(() => sync.written(ctx(), conn(), "customer", renamed, admin));
    expect(db.value("SELECT COUNT(*) FROM job WHERE kind = 'integration_sync' AND status = 'pending'")).toBe(1);
    fake.remote.set("invoice|i1", recordData("i1", "Invoice 1 · New name", { fields: { customer_id: "c1" } }));
    fake.feed = [{ entity: "customer", record: renamed, op: "updated" }]; // the same as the cache: no news by itself
    await run();
    expect(fake.fetched).toEqual(["invoice|i1"]);
    expect(cached("invoice", "i1")?.display).toBe("Invoice 1 · New name");
    // Done once: the next sync does not read it again.
    fake.fetched = [];
    await run();
    expect(fake.fetched).toEqual([]);
  });
});

describe("a linked record that the cache lacks", () => {
  it("keeps what the feed just gave when the read by id does not return the record", async () => {
    const invoices = board("invoice");
    link(invoices, "i5");
    fake.feed = [{ entity: "invoice", record: recordData("i5", "Invoice 5"), op: "updated" }];
    await run(); // `fetch` returns nothing for i5
    expect(cached("invoice", "i5")).toMatchObject({ display: "Invoice 5", deleted: false });
  });
});
