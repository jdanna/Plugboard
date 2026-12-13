/** The "Add new …" automation of an import with the provider's own filters (`ImportSpec.extraFilters`, F3): its trigger
 *  keeps them (`filters`), and the sync adds an item only for a new record that matches them (`whereOf`,
 *  `Provider.matches`). An import without them saves the trigger as before (integrationImportBaseline.test.ts). */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "../src/automations";
import { ACTIONS } from "../src/automations/actions";
import { validateDefinition } from "../src/automations/engine";
import { TRIGGERS } from "../src/automations/triggers";
import "../src/integrations";
import { filterSettings, registerSteps, whereOf } from "../src/integrations/automations";
import { EntitySpec, Provider, type RecordData, importSpec, recordData, remoteField } from "../src/integrations/base";
import type { Api } from "../src/integrations/http";
import * as imports from "../src/integrations/imports";
import * as records from "../src/integrations/records";
import { PROVIDERS, getProvider } from "../src/integrations/registry";
import * as sync from "../src/integrations/sync";
import type { Automation, IntegrationConnection, Row } from "../src/models";
import { admin, connection, ctx, db, fresh } from "./integrationBaselineWorld";

/** Issues in repositories, with labels. `matches` reads the two filters. */
class Hub extends Provider {
  listed: Record<string, any>[] = [];
  constructor() {
    super();
    this.key = "fakehub";
    this.label = "Fakehub";
    this.entities = { issue: new EntitySpec("issue", "Issue", { fields: [remoteField("repo", "Repository"), remoteField("labels", "Labels")],
      statuses: { Open: "green", Closed: "slate" } }) };
    this.choices = { repositories: "Repositories", labels: "Labels" };
    this.imports = [importSpec("issues", "Issues", "One item per issue.", "issue", { fields: ["repo"],
      extraFilters: [{ key: "repositories", label: "Repositories", choices: "repositories", multiple: true },
        { key: "label", label: "Label", choices: "labels", multiple: false }] })];
  }
  async authHeaders(): Promise<Record<string, string>> {
    return {};
  }
  async listRecords(_api: Api, _entity: string, where: Record<string, any>): Promise<[RecordData[], any]> {
    this.listed.push(where);
    return [[issue("1", "o/a", ["bug"])], null];
  }
  matches(entity: string, record: RecordData, where: Record<string, any>): boolean {
    if (!super.matches(entity, record, where)) return false;
    const repos = where.repositories as string[] | undefined;
    if (repos?.length && !repos.includes(record.fields.repo)) return false;
    if (where.label && !(record.fields.labels as string[]).includes(where.label)) return false;
    return true;
  }
}

const issue = (n: string, repo: string, labels: string[] = []) => recordData(`is${n}`, `#${n}`, { status: "Open", fields: { repo, labels } });

let hub: Hub;
let conn: IntegrationConnection;

beforeEach(() => {
  fresh();
  hub = new Hub();
  PROVIDERS.set(hub.key, hub);
  registerSteps(hub);
  conn = connection(hub.key, "Fakehub");
});

afterEach(() => {
  PROVIDERS.delete("fakehub");
  for (const k of [...TRIGGERS.keys()]) if (k.startsWith("fakehub.")) TRIGGERS.delete(k);
  for (const k of [...ACTIONS.keys()]) if (k.startsWith("fakehub.")) ACTIONS.delete(k);
});

const addNew = (boardId: string) => db.one<Automation>("automation", "SELECT * FROM automation WHERE board_id = ? AND name LIKE 'Add new%'", boardId)!;

/** A new record, as the sync's feed would give it, through `dispatch`. */
function arrive(rec: RecordData): void {
  const c = ctx();
  db.tx(() => {
    const [[, stored]] = records.store(c, conn.id, "issue", [rec], { fed: true });
    sync.dispatch(c, conn, hub, sync.usage(c, conn), [{ entity: "issue", rec: stored, op: "created", events: ["created"], changes: [] }]);
  });
}

describe("the import's own filters in its \"Add new\" automation", () => {
  it("the trigger keeps them, and only new records that match them get an item", async () => {
    const choice = imports.choose(hub, "issues", { addNew: true, extra: { repositories: ["o/a", "o/b"], label: "bug" } });
    const result = await imports.run(ctx(), admin, conn, choice, { board: null, name: "" });
    expect(hub.listed).toEqual([{ repositories: ["o/a", "o/b"], label: "bug" }]);
    expect(result.notes).toEqual(["An automation adds an item for each new issue that matches the import's filters, whatever its status"]);
    const boardId = String(result.board_id);
    const a = addNew(boardId);
    expect(a.trigger).toEqual({ type: "fakehub.record_created", field_id: expect.any(String), filters: { repositories: ["o/a", "o/b"], label: "bug" } });
    expect(whereOf(a.trigger)).toEqual({ repositories: ["o/a", "o/b"], label: "bug" });
    arrive(issue("2", "o/b", ["bug", "ui"]));
    arrive(issue("3", "o/c", ["bug"]));
    arrive(issue("4", "o/a", ["docs"]));
    const items = db.all<Row>("row", `SELECT * FROM "row" WHERE board_id = ? ORDER BY number`, boardId).map((r) => Object.values(r.data));
    expect(items.map((v) => v.find((x) => String(x).startsWith("is")))).toEqual(["is1", "is2"]);
  });

  it("without filters the trigger is saved as before, and every new record gets an item", async () => {
    const choice = imports.choose(hub, "issues", { addNew: true });
    const result = await imports.run(ctx(), admin, conn, choice, { board: null, name: "" });
    expect(result.notes).toEqual(["An automation adds an item for each new issue, whatever its status"]);
    const a = addNew(String(result.board_id));
    expect(Object.keys(a.trigger)).toEqual(["type", "field_id"]);
    expect(whereOf(a.trigger)).toEqual({});
    arrive(issue("3", "o/c"));
    expect(db.value("SELECT COUNT(*) FROM row WHERE board_id = ?", String(result.board_id))).toBe(2);
  });
});

describe("the \"Add new\" automation on a board that holds the most automations", () => {
  it("is not made, and the import's note says so", async () => {
    const first = await imports.run(ctx(), admin, conn, imports.choose(hub, "issues", {}), { board: null, name: "" });
    const boardId = String(first.board_id);
    db.setMeta("entitlements", { plan: "p", seats: 10, storage_bytes: 0, automation_runs_per_month: 0, api_requests_per_minute: 0, features: {}, flags: {},
      updated_at: "2026-01-01T00:00:00.000Z", automations_per_board: 1 });
    db.insert("automation", { id: "00000000-0000-4000-8000-0000000a0001", board_id: boardId, name: "Mine", enabled: true, trigger: { type: "row_created" },
      conditions: [], actions: [], run_count: 0, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" });
    hub.listRecords = async () => [[issue("5", "o/a")], null];
    const board = db.get<import("../src/models").Board>("board", boardId)!;
    const again = await imports.run(ctx(), admin, conn, imports.choose(hub, "issues", { addNew: true }), { board, name: "" });
    expect(again.notes).toEqual(["The board holds 1 automations, the most it can hold, so the import did not add the automation “Add new issues”. Delete an automation and import again to add it"]);
    expect(db.value("SELECT COUNT(*) FROM automation WHERE board_id = ?", boardId)).toBe(1);
    expect(again.items).toBe(1);
  });
});

describe("the trigger's filters setting and its checks", () => {
  it("only a provider with its own import filters gets the setting", () => {
    expect(filterSettings(hub)).toEqual([{ key: "filters", type: "record_filters", label: "Only records that match", filters: [
      { key: "repositories", label: "Repositories", choices: "repositories", multiple: true },
      { key: "label", label: "Label", choices: "labels", multiple: false }] }]);
    expect(TRIGGERS.get("fakehub.record_created")!.settings.map((s) => s.key)).toEqual(["field_id", "filters"]);
    for (const p of ["quickbooks", "scope", "paddle", "dropbox", "gdrive"]) expect(filterSettings(getProvider(p))).toEqual([]);
  });

  it("refuses an unknown filter and values that are not short texts", () => {
    const check = (filters: unknown) => {
      try {
        validateDefinition({ type: "fakehub.record_created", field_id: "f", filters }, [], []);
        return "ok";
      } catch (e) {
        return (e as Error).message;
      }
    };
    expect(check({ repositories: ["o/a"], label: "bug" })).toBe("ok");
    expect(check(null)).toBe("ok");
    expect(check(["o/a"])).toBe("Trigger: the filters must map each filter to its values");
    expect(check({ nope: ["x"] })).toBe("Trigger: Fakehub has no filter 'nope'");
    expect(check({ repositories: [] })).toBe("Trigger: 'Repositories' takes up to 100 values, each a text of up to 200 characters");
    expect(check({ repositories: [3] })).toBe("Trigger: 'Repositories' takes up to 100 values, each a text of up to 200 characters");
    expect(check({ repositories: ["x".repeat(201)] })).toBe("Trigger: 'Repositories' takes up to 100 values, each a text of up to 200 characters");
    expect(check({ label: ["a", "b"] })).toBe("Trigger: 'Label' takes one value");
    // A provider without its own filters ignores the key, as before (recordCreatedStrayKeys.test.ts).
    expect(() => validateDefinition({ type: "quickbooks.record_created", field_id: "f", filters: { repositories: ["o/a"] } }, [], [])).not.toThrow();
  });

  it("whereOf keeps the folder of a file trigger as before, and adds the filters", () => {
    expect(whereOf({ folder: "/A", recursive: false })).toEqual({ folder: "/A", recursive: false });
    const t = "fakehub.record_created";
    expect(whereOf({ type: t, folder: " ", filters: { label: "bug", repositories: [] } })).toEqual({ label: "bug" });
    expect(whereOf({ type: t, folder: "/A", filters: { folder: "/B", label: "x" } })).toEqual({ folder: "/A", recursive: true, label: "x" });
    // A trigger of a provider without filters reads none of them.
    expect(whereOf({ type: "quickbooks.record_created", filters: { label: "bug" } })).toEqual({});
  });
});
