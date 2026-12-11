/** Baseline of the imports from a connected service (github-integration-plan.md, section 7.1, step 1): an import with
 *  subitems makes the same board, columns, groups, items, subitems and automations as today (`imports.run`,
 *  src/integrations/imports.ts). The providers are the real ones; only their list and read calls are replaced, so
 *  nothing goes to the network. Every import of every provider saves exactly the automations of
 *  integrationImportCases.ts. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/automations";
import "../src/integrations";
import { type RecordData, recordData } from "../src/integrations/base";
import * as imports from "../src/integrations/imports";
import { PROVIDERS, getProvider } from "../src/integrations/registry";
import type { Automation, Board, Field, Group, IntegrationConnection, Row } from "../src/models";
import { IMPORT_CASES, resolveNames } from "./integrationImportCases";
import { WS, admin, connection, ctx, db, fresh } from "./integrationBaselineWorld";

beforeEach(() => {
  fresh();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Replaces the provider's list and read calls. `lists` answers `listRecords` by entity; `byId` answers `fetch`. */
function serve(providerKey: string, lists: Record<string, RecordData[]>, byId: RecordData[] = []) {
  const p = getProvider(providerKey);
  const calls: unknown[][] = [];
  vi.spyOn(p, "listRecords").mockImplementation(async (_api, entity, where, after) => {
    calls.push(["list", entity, where, after]);
    const all = lists[entity] ?? [];
    const parents = where.parents as string[] | undefined;
    return [parents ? all.filter((r) => parents.includes(String(r.fields[String(where.parent_field)]))) : all, null];
  });
  vi.spyOn(p, "fetch").mockImplementation(async (_api, entity, ids) => {
    calls.push(["fetch", entity, ids]);
    return byId.filter((r) => ids.includes(r.id));
  });
  return calls;
}

/** The board as names: its fields (configs with column ids as names), groups, rows and automations. */
function described(boardId: string): Record<string, unknown> {
  const b = db.get<Board>("board", boardId)!;
  const fields = db.all<Field>("field", "SELECT * FROM field WHERE board_id = ? ORDER BY position, created_at", boardId);
  const allFields = db.all<Field>("field", "SELECT * FROM field");
  const groups = db.all<Group>("board_group", "SELECT * FROM board_group WHERE board_id = ? ORDER BY position", boardId);
  const fieldName = (fid: unknown) => allFields.find((f) => f.id === fid)?.name ?? fid;
  const groupName = (gid: unknown) => db.get<Group>("board_group", String(gid))?.name ?? gid;
  const named = (v: unknown): unknown => resolveIds(v, fieldName, groupName);
  const rows = db.all<Row>("row", `SELECT * FROM "row" WHERE board_id = ? ORDER BY number`, boardId);
  /** A subitem's parent, by the parent's name. */
  const parentName = (pid: string) => {
    const p = db.get<Row>("row", pid)!;
    const primary = allFields.find((f) => f.board_id === p.board_id && f.is_primary)!;
    return String(p.data[primary.id] ?? pid);
  };
  const automations = db.all<Automation>("automation", "SELECT * FROM automation WHERE board_id = ? ORDER BY created_at, rowid", boardId);
  return {
    name: b.name, kind: b.kind,
    fields: fields.map((f) => ({ name: f.name, type: f.type, primary: Boolean(f.is_primary), config: named(f.config) })),
    groups: groups.map((g) => ({ name: g.name, color: g.color })),
    rows: rows.map((r) => ({ group: r.group_id ? groupName(r.group_id) : null,
      parent: r.parent_row_id ? parentName(r.parent_row_id) : null,
      data: Object.fromEntries(Object.entries(r.data).map(([k, v]) => [String(fieldName(k)), v])) })),
    automations: automations.map((a) => ({ name: a.name, enabled: Boolean(a.enabled), conditions: a.conditions, trigger: named(a.trigger), actions: named(a.actions) })),
  };
}

/** Column ids and group ids in `value` as `col:<name>` and `group:<name>`; a connection id as "conn". */
function resolveIds(value: unknown, fieldName: (id: unknown) => unknown, groupName: (id: unknown) => unknown, key = ""): unknown {
  if (typeof value === "string" && /^[0-9a-f-]{36}$/.test(value)) {
    if (key === "connection_id") return "conn";
    if (key === "group_id") return `group:${groupName(value)}`;
    return `col:${fieldName(value)}`;
  }
  if (Array.isArray(value)) return value.map((v) => resolveIds(v, fieldName, groupName, key));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveIds(v, fieldName, groupName, k)]));
  return value;
}

const subitemsOf = (boardId: string) => db.value<string>("SELECT id FROM board WHERE parent_board_id = ?", boardId);

describe("QuickBooks: customers with their invoices as subitems", () => {
  const customers = [
    recordData("c1", "Acme", { fields: { name: "Acme", email: "ap@acme.test", balance: 150, active: true } }),
    recordData("c2", "Bolt", { fields: { name: "Bolt", email: null, balance: 0, active: true } }),
  ];
  const invoices = [
    recordData("i1", "#1 · Acme", { status: "Open", fields: { number: "1", customer_id: "c1", total: 100, balance: 100, status: "Open" } }),
    recordData("i2", "#2 · Acme", { status: "Paid", fields: { number: "2", customer_id: "c1", total: 50, balance: 0, status: "Paid" } }),
    recordData("i3", "#3 · Bolt", { status: "Open", fields: { number: "3", customer_id: "c2", total: 70, balance: 70, status: "Open" } }),
    recordData("i4", "#4 · Other", { status: "Open", fields: { number: "4", customer_id: "c9", total: 1, balance: 1, status: "Open" } }),
    recordData("i5", "#5 · Acme", { status: "Open", deleted: true, fields: { number: "5", customer_id: "c1" } }),
  ];

  it("makes the board, its columns, the items, the subitems and the automation", async () => {
    const conn = connection("quickbooks", "QuickBooks");
    const calls = serve("quickbooks", { Customer: customers, Invoice: invoices });
    const choice = imports.choose(getProvider("quickbooks"), "customers", { fields: ["email", "balance"], child: "invoices",
      childFields: ["number", "total", "status"], addNew: true, nameField: "email", active: true });
    const result = await imports.run(ctx(), admin, conn, choice, { board: null, name: "" });
    expect(calls).toEqual([
      ["list", "Customer", { active: true }, null],
      ["list", "Invoice", { parents: ["c1", "c2"], parent_field: "customer_id" }, null],
    ]);
    const boardId = String(result.board_id);
    expect({ ...result, board_id: "board" }).toEqual({ name: "Customers", board_id: "board", items: 2, subitems: 3,
      notes: ["An automation adds an item for each new customer, whatever its status"], problem_count: 0, problems: [] });
    const cfg = (entity: string) => ({ connection_id: "conn", provider: "quickbooks", entity, account_id: conn.account_id });
    expect(described(boardId)).toEqual({
      name: "Customers", kind: "board",
      fields: [
        { name: "Name", type: "text", primary: true, config: {} },
        { name: "Customer", type: "record", primary: false, config: cfg("Customer") },
        { name: "Email", type: "record_field", primary: false, config: { record_field_id: "col:Customer", field: "email", value_type: "email" } },
        { name: "Open balance", type: "record_field", primary: false, config: { record_field_id: "col:Customer", field: "balance", value_type: "money" } },
      ],
      groups: [{ name: "Customers", color: "teal" }],
      rows: [
        { group: "Customers", parent: null, data: { Customer: "c1", Name: "ap@acme.test" } },
        { group: "Customers", parent: null, data: { Customer: "c2", Name: "Bolt" } },
      ],
      automations: IMPORT_CASES.find((c) => c.provider === "quickbooks" && c.import === "customers")!.automations.map((a) => ({ ...a, enabled: true, conditions: [] })),
    });
    const sub = subitemsOf(boardId)!;
    expect(described(sub)).toEqual({
      name: "Customers · Subitems", kind: "subitems",
      fields: [
        { name: "Name", type: "text", primary: true, config: {} },
        { name: "Invoice", type: "record", primary: false, config: cfg("Invoice") },
        { name: "Number", type: "record_field", primary: false, config: { record_field_id: "col:Invoice", field: "number", value_type: "text" } },
        { name: "Total", type: "record_field", primary: false, config: { record_field_id: "col:Invoice", field: "total", value_type: "money" } },
        { name: "Status", type: "record_field", primary: false, config: { record_field_id: "col:Invoice", field: "status", value_type: "status" } },
      ],
      groups: [],
      rows: [
        { group: null, parent: "ap@acme.test", data: { Invoice: "i1", Name: "#1 · Acme" } },
        { group: null, parent: "ap@acme.test", data: { Invoice: "i2", Name: "#2 · Acme" } },
        { group: null, parent: "Bolt", data: { Invoice: "i3", Name: "#3 · Bolt" } },
      ],
      automations: [],
    });
    // The records are cached as fed: the sync does not add their items again.
    expect(db.raw("SELECT entity, external_id, pending FROM external_record ORDER BY entity, external_id")).toEqual([
      { entity: "Customer", external_id: "c1", pending: 0 }, { entity: "Customer", external_id: "c2", pending: 0 },
      { entity: "Invoice", external_id: "i1", pending: 0 }, { entity: "Invoice", external_id: "i2", pending: 0 },
      { entity: "Invoice", external_id: "i3", pending: 0 },
    ]);
  });

  it("into the same board again: only new records come in, and the automation is not doubled", async () => {
    const conn = connection("quickbooks", "QuickBooks");
    serve("quickbooks", { Customer: customers, Invoice: invoices });
    const opts = { fields: ["email"], child: "invoices", childFields: ["number"], addNew: true, nameField: "email" };
    const first = await imports.run(ctx(), admin, conn, imports.choose(getProvider("quickbooks"), "customers", opts), { board: null, name: "Clients" });
    const boardId = String(first.board_id);
    vi.restoreAllMocks();
    serve("quickbooks", { Customer: [...customers, recordData("c3", "Core", { fields: { name: "Core", email: "c@core.test" } })],
      Invoice: [...invoices, recordData("i6", "#6 · Core", { status: "Open", fields: { number: "6", customer_id: "c3" } })] });
    const board = db.get<Board>("board", boardId)!;
    const again = await imports.run(ctx(), admin, conn, imports.choose(getProvider("quickbooks"), "customers", { ...opts, fields: ["email", "phone"] }),
      { board, name: "" });
    expect({ ...again, board_id: "board" }).toEqual({ name: "Clients", board_id: "board", items: 1, subitems: 1,
      notes: ["An automation adds an item for each new customer, whatever its status"], problem_count: 0, problems: [] });
    const d = described(boardId) as { fields: { name: string }[]; rows: unknown[]; automations: unknown[] };
    expect(d.fields.map((f) => f.name)).toEqual(["Name", "Customer", "Email", "Phone"]);
    expect(d.rows).toHaveLength(3);
    expect(d.automations).toHaveLength(1);
    expect((described(subitemsOf(boardId)!) as { rows: unknown[] }).rows).toEqual([
      { group: null, parent: "ap@acme.test", data: { Invoice: "i1", Name: "#1 · Acme" } },
      { group: null, parent: "ap@acme.test", data: { Invoice: "i2", Name: "#2 · Acme" } },
      { group: null, parent: "Bolt", data: { Invoice: "i3", Name: "#3 · Bolt" } },
      { group: null, parent: "c@core.test", data: { Invoice: "i6", Name: "#6 · Core" } },
    ]);
  });
});

describe("QuickBooks: invoices grouped by status, kept in their status's group", () => {
  it("makes a group per status, links the customer, and saves both automations", async () => {
    const conn = connection("quickbooks", "QuickBooks");
    const calls = serve("quickbooks", { Invoice: [
      recordData("i1", "#1 · Acme", { status: "Paid", fields: { number: "1", customer_id: "c1", status: "Paid" } }),
      recordData("i2", "#2 · Bolt", { status: "Overdue", fields: { number: "2", customer_id: "c2", status: "Overdue" } }),
      recordData("i3", "#3 · Acme", { status: "Open", fields: { number: "3", customer_id: "c1", status: "Open" } }),
    ] }, [recordData("c1", "Acme")]);
    const choice = imports.choose(getProvider("quickbooks"), "invoices", { fields: ["total"], groupBy: "status", related: ["customer_id"],
      keepGroups: true, addNew: true, nameField: "number" });
    const result = await imports.run(ctx(), admin, conn, choice, { board: null, name: "Open invoices" });
    expect(calls).toEqual([["list", "Invoice", {}, null], ["fetch", "Customer", ["c1", "c2"]]]);
    expect({ ...result, board_id: "board" }).toEqual({ name: "Open invoices", board_id: "board", items: 3, subitems: 0, notes: [
      "An automation moves an item to its status's group when the invoice changes",
      "An automation adds an item for each new invoice, whatever its status"], problem_count: 0, problems: [] });
    const d = described(String(result.board_id)) as Record<string, unknown>;
    expect(d.fields).toEqual([
      { name: "Name", type: "text", primary: true, config: {} },
      { name: "Invoice", type: "record", primary: false, config: { connection_id: "conn", provider: "quickbooks", entity: "Invoice", account_id: conn.account_id } },
      { name: "Total", type: "record_field", primary: false, config: { record_field_id: "col:Invoice", field: "total", value_type: "money" } },
      { name: "Status", type: "record_field", primary: false, config: { record_field_id: "col:Invoice", field: "status", value_type: "status" } },
      { name: "Customer", type: "record", primary: false, config: { connection_id: "conn", provider: "quickbooks", entity: "Customer", account_id: conn.account_id } },
    ]);
    expect(d.groups).toEqual([
      { name: "Open", color: "blue" }, { name: "Partially paid", color: "orange" }, { name: "Overdue", color: "red" },
      { name: "Paid", color: "green" }, { name: "Voided", color: "slate" },
    ]);
    expect(d.rows).toEqual([
      { group: "Paid", parent: null, data: { Invoice: "i1", Name: "1", Customer: "c1" } },
      { group: "Overdue", parent: null, data: { Invoice: "i2", Name: "2" } },
      { group: "Open", parent: null, data: { Invoice: "i3", Name: "3", Customer: "c1" } },
    ]);
    expect(d.automations).toEqual(IMPORT_CASES.find((c) => c.provider === "quickbooks" && c.import === "invoices")!.automations
      .map((a) => ({ ...a, enabled: true, conditions: [] })));
  });
});

describe("every import of every provider", () => {
  it("saves exactly the automations of integrationImportCases.ts", async () => {
    for (const c of IMPORT_CASES) {
      const provider = PROVIDERS.get(c.provider)!;
      const spec = provider.importSpec(c.import);
      const entity = provider.entity(spec.entity);
      const status = Object.keys(entity.statuses)[0] ?? null;
      const fields: Record<string, unknown> = { folder: "/Clients/Acme", owner: "ana@x.test", type: "Service", company: "Acme", email: "a@acme.test",
        content_type: "application/pdf", path: "/Clients/Acme/a.pdf", ...(status ? { status } : {}) };
      for (const rel of spec.related) fields[rel.field] = `${rel.entity}-1`;
      serve(c.provider, { [spec.entity]: [recordData("r1", "Record 1", { status, fields })] },
        spec.related.map((rel) => recordData(`${rel.entity}-1`, `${rel.entity} 1`)));
      const conn: IntegrationConnection = connection(c.provider, `${c.provider} ${c.import}`);
      const choice = imports.choose(provider, c.import, { groupBy: c.groupBy, nameField: c.nameField, folder: c.folder, related: c.related,
        keepGroups: c.keep.length > 0, addNew: true });
      expect(choice.keepGroups).toBe(c.keep.length > 0);
      const result = await imports.run(ctx(), admin, conn, choice, { board: null, name: "" });
      const d = described(String(result.board_id)) as { automations: unknown[]; fields: { name: string }[]; groups: { name: string }[] };
      expect({ import: `${c.provider}.${c.import}`, automations: d.automations })
        .toEqual({ import: `${c.provider}.${c.import}`, automations: c.automations.map((a) => ({ ...a, enabled: true, conditions: [] })) });
      expect(d.fields.filter((f) => f.name in c.columns).map((f) => f.name).sort()).toEqual(Object.keys(c.columns).sort());
      if (c.keep.length) expect(d.groups.map((g) => g.name)).toEqual(c.keep);
      vi.restoreAllMocks();
    }
    expect(db.value("SELECT COUNT(*) FROM automation")).toBe(IMPORT_CASES.reduce((n, c) => n + c.automations.length, 0));
    expect(db.value("SELECT COUNT(DISTINCT workspace_id) FROM board")).toBe(1);
    expect(db.value("SELECT workspace_id FROM board LIMIT 1")).toBe(WS);
  });

  it("names the right column in each saved automation, by id", async () => {
    const c = IMPORT_CASES.find((x) => x.provider === "scope" && x.import === "invoices")!;
    const provider = PROVIDERS.get("scope")!;
    serve("scope", { Invoice: [recordData("v1", "Invoice 1", { status: "Sent", fields: { status: "Sent", contact_id: "k1", scope_id: "s1" } })] },
      [recordData("k1", "Ana"), recordData("s1", "Website")]);
    const conn = connection("scope", "Scope");
    const result = await imports.run(ctx(), admin, conn, imports.choose(provider, "invoices", { groupBy: "status", related: c.related, keepGroups: true, addNew: true }),
      { board: null, name: "" });
    const boardId = String(result.board_id);
    const ids = Object.fromEntries(db.all<Field>("field", "SELECT * FROM field WHERE board_id = ?", boardId).map((f) => [f.name, f.id]));
    const gids = Object.fromEntries(db.all<Group>("board_group", "SELECT * FROM board_group WHERE board_id = ?", boardId).map((g) => [g.name, g.id]));
    const saved = db.all<Automation>("automation", "SELECT * FROM automation WHERE board_id = ? ORDER BY created_at, rowid", boardId)
      .map((a) => ({ name: a.name, trigger: a.trigger, actions: a.actions }));
    expect(saved).toEqual(c.automations.map((a) => resolveNames(a, (kind, name) => (kind === "col" ? ids[name] : gids[name]))));
  });
});
