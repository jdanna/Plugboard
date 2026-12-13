import { afterEach, describe, expect, it } from "vitest";
import { sinceFilter } from "./integrations";

const zone = process.env.TZ;
afterEach(() => { process.env.TZ = zone; });

describe("an import's day filter", () => {
  it("sends the day and the reader's local midnight", () => {
    process.env.TZ = "Europe/Berlin";
    expect(sinceFilter("2026-06-01")).toEqual({ since: "2026-06-01", since_at: "2026-05-31T22:00:00.000Z" });
    process.env.TZ = "America/New_York";
    expect(sinceFilter("2026-12-01")).toEqual({ since: "2026-12-01", since_at: "2026-12-01T05:00:00.000Z" });
  });
  it("sends only the text when it is not a day", () => {
    expect(sinceFilter("soon")).toEqual({ since: "soon" });
  });
});
