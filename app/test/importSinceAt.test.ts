/** An import's day filter where the reader is (`since_at`): the web app sends its local midnight next to the day.
 *  Paddle and GitHub read times, so they start at that instant; without it the day starts at UTC midnight as before.
 *  QuickBooks and Scope compare calendar days and read only `since`. A fake `fetch` answers; nothing goes out. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/integrations";
import { sinceAt } from "../src/integrations/base";
import * as connections from "../src/integrations/connections";
import * as crypto from "../src/integrations/crypto";
import { searchQueries } from "../src/integrations/github/graphql";
import * as imports from "../src/integrations/imports";
import { getProvider } from "../src/integrations/registry";
import type { IntegrationConnection } from "../src/models";
import { connection, ctx, db, fresh } from "./integrationBaselineWorld";

/** A reader in UTC+2 picks 1 June: the day starts at 22:00 UTC on 31 May. */
const DAY = "2026-06-01";
const AT = "2026-05-31T22:00:00Z";

describe("sinceAt", () => {
  it("gives the reader's midnight as a UTC time to the second", () => {
    expect(sinceAt({ since: DAY, since_at: "2026-05-31T22:00:00.000Z" })).toBe(AT);
    expect(sinceAt({ since: DAY, since_at: "2026-06-01T00:00:00+02:00" })).toBe(AT);
    expect(sinceAt({ since: DAY, since_at: "2026-06-01T10:00:00Z" })).toBe("2026-06-01T10:00:00Z");
  });

  it("gives null without a day, for a time without a zone, and for one more than 14 hours from the day", () => {
    expect(sinceAt({ since_at: AT })).toBeNull();
    expect(sinceAt({ since: DAY })).toBeNull();
    expect(sinceAt({ since: DAY, since_at: "2026-06-01T00:00:00" })).toBeNull();
    expect(sinceAt({ since: DAY, since_at: "2026-05-30T22:00:00Z" })).toBeNull();
    expect(sinceAt({ since: DAY, since_at: "not a time" })).toBeNull();
  });
});

describe("an import's choice", () => {
  beforeEach(() => fresh());

  it("keeps since_at with the day and passes it to the provider", () => {
    const c = imports.choose(getProvider("github"), "issues", { since: DAY, sinceAt: "2026-06-01T00:00:00+02:00" });
    expect(c.sinceAt).toBe(AT);
    expect(imports.whereOfChoice(c)).toMatchObject({ since: DAY, since_at: AT });
  });

  it("works as before without since_at, and refuses one that does not start the day", () => {
    const c = imports.choose(getProvider("github"), "issues", { since: DAY });
    expect(c.sinceAt).toBeNull();
    expect(imports.whereOfChoice(c)).not.toHaveProperty("since_at");
    expect(() => imports.choose(getProvider("github"), "issues", { since: DAY, sinceAt: "2026-07-01T00:00:00Z" })).toThrow(/since_at/);
  });
});

describe("GitHub's search count", () => {
  it("starts at since_at when the import has it, else at the day", () => {
    expect(searchQueries("Issue", { since: DAY, sinceAt: AT }, ["o/r"])[0]).toContain(`updated:>=${AT}`);
    expect(searchQueries("Issue", { since: DAY }, ["o/r"])[0]).toContain(`updated:>=${DAY}`);
  });
});

describe("Paddle's transactions", () => {
  type Call = { url: URL };
  let calls: Call[] = [];
  beforeEach(() => { fresh(); calls = []; });
  afterEach(() => vi.unstubAllGlobals());

  function serve(data: Record<string, unknown>[]) {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      calls.push({ url });
      return Response.json({ data: url.pathname.endsWith("/transactions") ? data : [], meta: { pagination: { estimated_total: data.length, has_more: false } } });
    });
  }
  async function api() {
    const c = connection("paddle", "paddle", {}, {});
    db.run("UPDATE integration_connection SET credentials = ?, tokens = ? WHERE id = ?", await crypto.seal(ctx(), { api_key: "k" }),
      await crypto.seal(ctx(), { access_token: "tok" }), c.id);
    const a = await connections.api(ctx(), db.get<IntegrationConnection>("integration_connection", c.id)!);
    a.sleeper = async () => undefined;
    return a;
  }

  it("asks for those created from since_at, and stops at the first older one", async () => {
    serve([
      { id: "txn_3", status: "paid", created_at: "2026-06-02T09:00:00Z", items: [] },
      { id: "txn_2", status: "paid", created_at: "2026-05-31T23:00:00Z", items: [] },
      { id: "txn_1", status: "paid", created_at: "2026-05-31T21:00:00Z", items: [] },
    ]);
    const paddle = getProvider("paddle");
    const a = await api();
    await paddle.countRecords(a, "Transaction", { since: DAY, since_at: AT });
    expect(calls[0].url.searchParams.get("created_at[GTE]")).toBe(AT);
    const [recs] = await paddle.listRecords(a, "Transaction", { since: DAY, since_at: AT });
    expect(recs.map((r) => r.id)).toEqual(["txn_3", "txn_2"]);
  });

  it("starts at UTC midnight without since_at, as before", async () => {
    serve([
      { id: "txn_3", status: "paid", created_at: "2026-06-02T09:00:00Z", items: [] },
      { id: "txn_2", status: "paid", created_at: "2026-05-31T23:00:00Z", items: [] },
    ]);
    const paddle = getProvider("paddle");
    const a = await api();
    await paddle.countRecords(a, "Transaction", { since: DAY });
    expect(calls[0].url.searchParams.get("created_at[GTE]")).toBe(`${DAY}T00:00:00Z`);
    const [recs] = await paddle.listRecords(a, "Transaction", { since: DAY });
    expect(recs.map((r) => r.id)).toEqual(["txn_3"]);
  });
});
