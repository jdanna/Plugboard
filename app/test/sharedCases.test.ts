/** The shared cases that the web tests read, run against the backend too. Backend and web must give the same answers:
 *  a change on one side only makes one of the two test runs fail. */
import { describe, expect, it } from "vitest";
import durations from "../../shared-cases/durations.json";
import filterClauses from "../../shared-cases/filter_clauses.json";
import palette from "../../shared-cases/palette.json";
import relativeDays from "../../shared-cases/relative_days.json";
import roles from "../../shared-cases/roles.json";
import rowMeta from "../../shared-cases/row_meta.json";
import { PALETTE } from "../src/fields/select";
import { formatDuration, parseDuration } from "../src/fields/tracking";
import { activeClauses, relativeOffset, ROW_META } from "../src/services/filters";
import { ROLE_RANK, ROLES } from "../src/services/instance";

describe("shared cases on the backend", () => {
  it("relative_days: relativeOffset", () => {
    for (const c of relativeDays.cases) expect(relativeOffset(c.operand), JSON.stringify(c.operand)).toBe(c.offset);
  });

  it("filter_clauses: activeClauses", () => {
    for (const c of filterClauses.cases) {
      expect(activeClauses(c.filters).map((clause) => clause.map((f) => f.field_id)), c.name).toEqual(c.clauses);
    }
  });

  it("durations: parseDuration", () => {
    for (const c of durations.parse) {
      let got: number | null | "error";
      try {
        got = parseDuration(c.input);
      } catch {
        got = "error";
      }
      expect(got, JSON.stringify(c.input)).toBe(c.seconds);
    }
  });

  it("durations: formatDuration", () => {
    for (const c of durations.format) expect(formatDuration(c.seconds), String(c.seconds)).toBe(c.text);
  });

  it("roles: ROLES, ROLE_RANK and the rights of each role", () => {
    expect([...ROLES]).toEqual(roles.roles.map((r) => r.key));
    for (const r of roles.roles) {
      expect(ROLE_RANK[r.key], r.key).toBe(r.rank);
      expect(ROLE_RANK[r.key] >= ROLE_RANK.member, `${r.key} edits`).toBe(r.edits);
      expect(ROLE_RANK[r.key] >= ROLE_RANK.admin, `${r.key} admin`).toBe(r.admin);
    }
  });

  it("row_meta: ROW_META", () => {
    const backend = Object.fromEntries(Object.entries(ROW_META).map(([token, [type, name]]) => [token, { type, name }]));
    expect(backend).toEqual(rowMeta);
  });

  it("palette: PALETTE of select columns", () => {
    expect(PALETTE).toEqual(palette.palette);
  });
});
