/** A small world for the baseline tests of automations on integration records (automationDefinitions, automationMatching,
 *  remoteActionRuns, syncDispatchBaseline, integrationImportBaseline): a workspace with an admin and a member, and helpers
 *  that write boards, columns, rows, connections and automations as the app stores them. Ids come from a counter, so each
 *  test gets the same ids. Call `fresh()` in `beforeEach`. */
import { Ctx } from "../src/ctx";
import type { Db } from "../src/db/sql";
import type { Env } from "../src/env";
import type { Board, Field, IntegrationConnection, Row } from "../src/models";
import { type Actor, actor } from "../src/services/actor";
import type { TenantDO } from "../src/tenant";
import { memoryDb } from "./sqlite";

export const T0 = "2026-01-01T00:00:00.000Z";
export let db: Db;
let n = 0;
export const id = (): string => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;

export const USER = "00000000-0000-4000-8000-0000000000a1";
export const MEMBER = "00000000-0000-4000-8000-0000000000a2";
export const WS = "00000000-0000-4000-8000-0000000000a3";
export const admin: Actor = actor({ type: "user", user_id: USER, label: "Ana" });
export const member: Actor = actor({ type: "user", user_id: MEMBER, label: "Ben" });

const owner = { background: () => undefined, secret: () => "owner-secret-for-tests-0123456789" } as unknown as TenantDO;
export const ctx = (): Ctx => new Ctx(db, {} as Env, { id: "t1", slug: "t", origin: "https://t.example", status: "active" }, owner);

/** An empty database with the workspace "W": Ana (admin) and Ben (member). */
export function fresh(): void {
  db = memoryDb();
  n = 0;
  db.insert("user", { id: USER, name: "Ana", email: "ana@x.test", emailVerified: 1, createdAt: T0, updatedAt: T0 });
  db.insert("user", { id: MEMBER, name: "Ben", email: "ben@x.test", emailVerified: 1, createdAt: T0, updatedAt: T0 });
  db.insert("workspace", { id: WS, name: "W", created_at: T0, updated_at: T0 });
  db.insert("workspace_member", { id: id(), workspace_id: WS, user_id: USER, role: "admin", created_at: T0 });
  db.insert("workspace_member", { id: id(), workspace_id: WS, user_id: MEMBER, role: "member", created_at: T0 });
}

export function connection(provider: string, name: string, settings: Record<string, unknown> = {}, values: Record<string, unknown> = {}): IntegrationConnection {
  const cid = id();
  db.insert("integration_connection", { id: cid, workspace_id: WS, provider, name, status: "connected", credentials: "", tokens: "",
    account_id: `acct-${provider}`, account_name: name, settings, cursor: {}, webhook_token: `ih_${cid}`, created_at: T0, updated_at: T0, ...values });
  return db.get<IntegrationConnection>("integration_connection", cid)!;
}

/** A board with the group "G" and the primary text column "Name". */
export function board(name: string): Board & { name_id: string; group_id: string } {
  const b = id();
  db.insert("board", { id: b, workspace_id: WS, name, kind: "board", position: n, created_at: T0, updated_at: T0 });
  const g = id();
  db.insert("board_group", { id: g, board_id: b, name: "G", position: 0, created_at: T0, updated_at: T0 });
  const nameId = field({ id: b } as Board, "Name", "text", {}, true).id;
  return { ...db.get<Board>("board", b)!, name_id: nameId, group_id: g };
}

/** The subitems board of `parent`, with its primary text column "Name". */
export function subitems(parent: Board): Board & { name_id: string } {
  const b = id();
  db.insert("board", { id: b, workspace_id: WS, name: `${parent.name} subitems`, kind: "subitems", parent_board_id: parent.id, position: 0,
    created_at: T0, updated_at: T0 });
  const nameId = field({ id: b } as Board, "Name", "text", {}, true).id;
  return { ...db.get<Board>("board", b)!, name_id: nameId };
}

export function field(b: Pick<Board, "id">, name: string, type: string, config: Record<string, unknown> = {}, primary = false): Field {
  const fid = id();
  db.insert("field", { id: fid, board_id: b.id, name, type, config, position: n, is_primary: primary, created_at: T0, updated_at: T0 });
  return db.get<Field>("field", fid)!;
}

/** A record column as the app stores it (fields/integration.ts `validateConfig`). */
export function recordColumn(b: Pick<Board, "id">, conn: Pick<IntegrationConnection, "id" | "provider" | "account_id">, entity: string, name: string): Field {
  return field(b, name, "record", { connection_id: conn.id, provider: conn.provider, entity, account_id: conn.account_id });
}

export function row(b: Pick<Board, "id">, data: Record<string, unknown>, extra: Record<string, unknown> = {}): Row {
  const rid = id();
  const number = db.next("row_number");
  db.insert("row", { id: rid, number, board_id: b.id, position: number, data, created_at: T0, updated_at: T0, ...extra });
  return db.get<Row>("row", rid)!;
}

export function automation(b: Pick<Board, "id">, name: string, trigger: Record<string, unknown>, actions: Record<string, unknown>[],
  extra: Record<string, unknown> = {}): string {
  const aid = id();
  db.insert("automation", { id: aid, board_id: b.id, name, enabled: true, trigger, conditions: [], actions, created_by: USER, run_count: 0,
    created_at: T0, updated_at: T0, ...extra });
  return aid;
}
