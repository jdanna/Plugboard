/** Stray keys in a record-created trigger (review finding R-A1). At HEAD (before the GitHub work) `validate` passed
 *  unknown keys through and `whereOf` read only `folder` and `recursive`. `statuses` and `filters` mean something only for
 *  a provider with an import that keeps its statuses (`ImportSpec.newStatuses`) or with its own import filters
 *  (`ImportSpec.extraFilters`): GitHub today. For QuickBooks, Dropbox, Google Drive and Paddle a saved trigger with such
 *  keys must behave as at HEAD. */
import { describe, expect, it } from "vitest";
import "../src/automations";
import { TRIGGERS } from "../src/automations/triggers";
import "../src/integrations";
import { whereOf } from "../src/integrations/automations";

const FIELD = "00000000-0000-4000-8000-0000000000f1";
const STRAY = { statuses: ["Paid"], filters: { repo: "x", labels: ["bug"] } };

describe("a QuickBooks trigger with stray keys, as at HEAD", () => {
  it("asks nothing of new records: an Open invoice is not held back by statuses [\"Paid\"]", () => {
    for (const p of ["quickbooks", "paddle"]) {
      expect(whereOf({ type: `${p}.record_created`, field_id: FIELD, ...STRAY }), p).toEqual({});
    }
  });

  it("a file provider still reads only its folder", () => {
    for (const p of ["dropbox", "gdrive"]) {
      expect(whereOf({ type: `${p}.record_created`, field_id: FIELD, folder: "/Clients", recursive: false, ...STRAY }), p)
        .toEqual({ folder: "/Clients", recursive: false });
    }
  });

  it("saves the trigger with any value of the stray keys, unchanged", () => {
    for (const p of ["quickbooks", "dropbox", "gdrive", "paddle"]) {
      const cls = TRIGGERS.get(`${p}.record_created`)!;
      for (const stray of [STRAY, { statuses: "Paid" }, { filters: { repo: "x" } }, { filters: "x", statuses: [1, 2] }]) {
        const config = { field_id: FIELD, ...stray };
        expect(cls.validate({ ...config }), `${p} ${JSON.stringify(stray)}`).toEqual(config);
      }
    }
  });
});

describe("GitHub keeps both", () => {
  it("reads statuses and its filters, and checks them", () => {
    expect(whereOf({ type: "github.record_created", field_id: FIELD, statuses: ["Failed"], filters: { repositories: ["acme/web"] } }))
      .toEqual({ statuses: ["Failed"], repositories: ["acme/web"] });
    const cls = TRIGGERS.get("github.record_created")!;
    expect(() => cls.validate({ field_id: FIELD, statuses: "Failed" })).toThrow(/statuses/);
    expect(() => cls.validate({ field_id: FIELD, filters: "x" })).toThrow(/filters/);
  });
});
