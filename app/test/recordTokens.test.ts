/** F10 (github-integration-plan.md, sections 4.11 and 5): the tokens `{$record.id}`, `{$record.name}` and
 *  `{$record.url}` give the record of a record event (`record.changed`, `record.named`): a run that a record changes,
 *  that "add an item for each new record" or a subitem's record starts. A record column takes the id, so the steps
 *  `create_subitem` and `set_field` can link the record. Any other run gives them empty. A template without
 *  `{$record` renders as before. `/meta` lists them with `record: true`, and `record_triggers` names the triggers that
 *  give them. */
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HonoEnv } from "../src/api/app";
import * as boardRoutes from "../src/api/routes/boards";
import "../src/automations";
import { ACTIONS } from "../src/automations/actions";
import { runAutomation } from "../src/automations/engine";
import { RECORD_TOKENS, TokenContext } from "../src/automations/tokens";
import { TRIGGERS } from "../src/automations/triggers";
import "../src/integrations";
import { registerSteps } from "../src/integrations/automations";
import { EntitySpec, Provider, recordData } from "../src/integrations/base";
import * as records from "../src/integrations/records";
import { PROVIDERS } from "../src/integrations/registry";
import type { IntegrationConnection, Row } from "../src/models";
import { DataGraph } from "../src/services/graph";
import { type DomainEvent, RECORD_CHANGED, RECORD_NAMED, ROW_UPDATED, domainEvent } from "../src/services/events";
import { WS, admin, automation, board, connection, ctx, db, field, fresh, recordColumn, row, subitems } from "./integrationBaselineWorld";

class Linky extends Provider {
  constructor() {
    super();
    this.key = "fakelinky";
    this.label = "Linky";
    this.entities = { Invoice: new EntitySpec("Invoice", "Invoice", { statuses: { Open: "blue", Paid: "green" } }) };
  }
  webUrl(_conn: IntegrationConnection, entity: string, externalId: string, fields: Record<string, any> | null = null): string | null {
    return `https://linky.example/${entity}/${externalId}?n=${fields?.number ?? ""}`;
  }
}

let conn: IntegrationConnection;
let B: ReturnType<typeof board>;
let S: ReturnType<typeof subitems>;
const col: Record<string, string> = {};
let item: Row, kid: Row;

beforeEach(() => {
  fresh();
  const p = new Linky();
  PROVIDERS.set(p.key, p);
  registerSteps(p);
  conn = connection(p.key, "Linky");
  B = board("Orders");
  S = subitems(B);
  col.invoice = recordColumn(B, conn, "Invoice", "Invoice").id;
  col.notes = field(B, "Notes", "text").id;
  col.subInvoice = recordColumn(S, conn, "Invoice", "Line invoice").id;
  item = row(B, { [B.name_id]: "Order 1", [col.invoice]: "i1" }, { group_id: B.group_id });
  kid = row(S, { [S.name_id]: "Widget", [col.subInvoice]: "i9" }, { parent_row_id: item.id });
  db.tx(() => records.store(ctx(), conn.id, "Invoice", [recordData("i1", "#1", { fields: { number: "1" } }), recordData("i9", "#9", { fields: { number: "9" } }),
    recordData("i7", "#7", { fields: { number: "7" } })], { fed: true }));
});

afterEach(() => {
  PROVIDERS.delete("fakelinky");
  for (const k of [...TRIGGERS.keys()]) if (k.startsWith("fakelinky.")) TRIGGERS.delete(k);
  for (const k of [...ACTIONS.keys()]) if (k.startsWith("fakelinky.")) ACTIONS.delete(k);
});

const recordEvent = (type: string, boardId: string, rowId: string, data: Record<string, unknown> = {}): DomainEvent => domainEvent({ type,
  workspace_id: WS, board_id: boardId, row_id: rowId, actor: admin, data: { field_id: col.invoice, connection_id: conn.id, provider: "fakelinky",
    entity: "Invoice", external_id: "i1", name: "#1", status: "Paid", op: "updated", events: ["updated"], changes: [], ...data } });
const render = (template: string, event: DomainEvent | null) => {
  const g = new DataGraph(ctx());
  g.load([item]);
  const t = new TokenContext(g, item, event, null);
  t.prepare(template);
  return t.render(template);
};

describe("F10: the record tokens", () => {
  it("a record.changed and a record.named event give the record's id, name and address", () => {
    const tpl = "{$record.id}|{$record.name}|{$record.url}|{$RECORD.ID}";
    expect(render(tpl, recordEvent(RECORD_CHANGED, B.id, item.id))).toBe("i1|#1|https://linky.example/Invoice/i1?n=1|i1");
    expect(render(tpl, recordEvent(RECORD_NAMED, B.id, item.id, { external_id: "i9", name: "#9" }))).toBe("i9|#9|https://linky.example/Invoice/i9?n=9|i9");
  });

  it("any other run gives them empty", () => {
    const tpl = "[{$record.id}|{$record.name}|{$record.url}]";
    expect(render(tpl, null)).toBe("[||]");
    expect(render(tpl, domainEvent({ type: ROW_UPDATED, workspace_id: WS, board_id: B.id, row_id: item.id, data: { external_id: "x" } }))).toBe("[||]");
    expect(render(tpl, recordEvent(RECORD_CHANGED, B.id, item.id, { external_id: null }))).toBe("[||]");
  });

  it("a template without {$record renders as before, with or without a record event", () => {
    const tpl = "{Name}: {$row.id} {$event} [{$change.field}] [{Notes}]";
    const before = render(tpl, domainEvent({ type: RECORD_CHANGED, workspace_id: WS, board_id: B.id, row_id: item.id, data: {} }));
    expect(render(tpl, recordEvent(RECORD_CHANGED, B.id, item.id))).toBe(before);
    expect(before).toBe(`Order 1: ${item.id} record.changed [] []`);
    // A token that only starts like one is still unknown.
    expect(render("{$recordx}", recordEvent(RECORD_CHANGED, B.id, item.id))).toBe("#ERROR(Unknown token {$recordx})");
  });

  it("create_subitem links the record in a subitem's record column; set_field links it on the item", async () => {
    const aid = automation(B, "A", { type: "fakelinky.record_changed", field_id: col.invoice, event: "any" }, [
      { type: "create_subitem", values: { [S.name_id]: "{$record.name}", [col.subInvoice]: "{$record.id}" } },
      { type: "set_field", field_id: col.notes, value: "{$record.url}" },
    ]);
    const r = await runAutomation(ctx(), aid, recordEvent(RECORD_CHANGED, B.id, item.id, { external_id: "i7", name: "#7" }));
    expect(r.status).toBe("success");
    const made = db.all<Row>("row", `SELECT * FROM "row" WHERE parent_row_id = ? ORDER BY number`, item.id).map((x) => x.data);
    expect(made).toEqual([{ [S.name_id]: "Widget", [col.subInvoice]: "i9" }, { [S.name_id]: "#7", [col.subInvoice]: "i7" }]);
    expect(db.get<Row>("row", item.id)!.data[col.notes]).toBe("https://linky.example/Invoice/i7?n=7");
  });

  it("a subitem's record trigger gives the subitem's record; an item added for a new record gives that record", async () => {
    const sub = automation(B, "Sub", { type: "fakelinky.subitem_record_changed", field_id: col.subInvoice }, [{ type: "set_field", field_id: col.notes, value: "{$record.id}" }]);
    await runAutomation(ctx(), sub, recordEvent(RECORD_CHANGED, S.id, kid.id, { field_id: col.subInvoice, external_id: "i9", name: "#9" }));
    expect(db.get<Row>("row", item.id)!.data[col.notes]).toBe("i9");
    const made = automation(B, "New", { type: "fakelinky.record_created", field_id: col.invoice }, [{ type: "set_field", field_id: col.notes, value: "{$record.name}" }]);
    await runAutomation(ctx(), made, recordEvent(RECORD_CHANGED, B.id, item.id, { added: true, op: "created", events: ["created"] }));
    expect(db.get<Row>("row", item.id)!.data[col.notes]).toBe("#1");
  });
});

describe("F10: /meta", () => {
  it("lists the record tokens with record: true, and the triggers that give them", async () => {
    const app = new Hono<HonoEnv>();
    app.use("*", async (c, next) => {
      c.set("ctx", ctx());
      await next();
    });
    app.route("/", boardRoutes.router);
    const meta = await (await app.request("/meta")).json() as { tokens: Record<string, unknown>[]; record_triggers: string[] };
    expect(meta.tokens.filter((t) => String(t.token).startsWith("$record"))).toEqual(
      Object.entries(RECORD_TOKENS).map(([token, label]) => ({ token, label, record: true })));
    expect(meta.tokens.filter((t) => t.record).map((t) => t.token)).toEqual(["$record.id", "$record.name", "$record.url"]);
    for (const k of ["quickbooks.record_changed", "quickbooks.record_created", "quickbooks.subitem_record_changed", "fakelinky.record_changed"]) {
      expect(meta.record_triggers).toContain(k);
    }
    for (const k of ["row_updated", "subitem_field_changed", "schedule", "button_clicked"]) expect(meta.record_triggers).not.toContain(k);
  });
});
