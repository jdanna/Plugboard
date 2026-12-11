/** The cost of `item_keys` on every board load (`GET /boards/:id`, review finding R-C): before the fix it read every
 *  column of every connected connection of the workspace (sealed credentials and tokens included) on each load. Now it
 *  reads only the connections of providers that have item keys (GitHub), only the columns it needs, once per request. */
import { describe, expect, it, vi } from "vitest";
import "../src/integrations";
import { itemKeyPrefixes } from "../src/integrations/connections";
import { WS, connection, ctx, db, fresh } from "./integrationBaselineWorld";

function queries(run: () => void): string[] {
  const seen: string[] = [];
  const exec = db.sql.exec.bind(db.sql);
  const spy = vi.spyOn(db.sql, "exec").mockImplementation(((q: string, ...p: unknown[]) => {
    seen.push(q);
    return exec(q, ...p);
  }) as typeof db.sql.exec);
  try {
    run();
  } finally {
    spy.mockRestore();
  }
  return seen.filter((q) => /integration_connection/.test(q));
}

describe("item_keys of a board", () => {
  it("reads only GitHub's connections, without their secrets", () => {
    fresh();
    for (const p of ["quickbooks", "dropbox", "gdrive"]) connection(p, p);
    connection("github", "GitHub", { item_prefix: "WEB" });
    const c = ctx();
    let got: ReturnType<typeof itemKeyPrefixes> = [];
    const qs = queries(() => (got = itemKeyPrefixes(c, WS)));
    expect(got.map((x) => [x.prefix, x.provider])).toEqual([["WEB", "github"]]);
    expect(qs).toHaveLength(1);
    expect(qs[0]).not.toMatch(/SELECT \*/);
    expect(qs[0]).not.toMatch(/credentials|tokens/);
    expect(qs[0]).toMatch(/provider IN/);
  });

  it("asks the database once per request", () => {
    fresh();
    connection("github", "GitHub", { item_prefix: "WEB" });
    const c = ctx();
    const qs = queries(() => {
      itemKeyPrefixes(c, WS);
      itemKeyPrefixes(c, WS);
    });
    expect(qs).toHaveLength(1);
  });
});
