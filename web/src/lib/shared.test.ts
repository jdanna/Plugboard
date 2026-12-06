import { describe, expect, it } from "vitest";
import fileKinds from "../../../shared-cases/file_kinds.json";
import palette from "../../../shared-cases/palette.json";
import roles from "../../../shared-cases/roles.json";
import rowMeta from "../../../shared-cases/row_meta.json";
import { ROW_META } from "../fields/types";
import { canEditRole, isAdmin, ROLE_OPTIONS } from "./types";
import { FILE_KINDS, fileExt, fileKind, matchesTypes } from "./fileKinds";
import { COLORS } from "./util";

/** Constants the backend owns, checked against the shared cases its tests use too. */
describe("shared constants", () => {
  it("palette matches PALETTE", () => expect([...COLORS]).toEqual(palette.palette));
  it("row meta matches filters.ROW_META", () => expect(ROW_META).toEqual(rowMeta));
  it("file kinds match services/file_kinds.py", () => {
    expect(FILE_KINDS.map(({ key, extensions, types }) => ({ key, extensions, types }))).toEqual(fileKinds.kinds);
    for (const c of fileKinds.cases) expect([fileExt(c.name), fileKind(c)], c.name).toEqual([c.ext, c.kind]);
    for (const c of fileKinds.matches) expect(matchesTypes(c.types, c), `${c.types} ${c.name}`).toBe(c.matches);
  });
  it("roles match ROLES and their rights", () => {
    expect(ROLE_OPTIONS).toEqual(roles.roles.map((r) => ({ value: r.key, label: r.label })));
    for (const r of roles.roles) {
      expect(canEditRole(r.key), r.key).toBe(r.edits);
      expect(isAdmin(r.key), r.key).toBe(r.admin);
    }
  });
});
