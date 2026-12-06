import { readFileSync } from "node:fs";
import openapiTS, { astToString } from "openapi-typescript";
import { describe, expect, it } from "vitest";

/** api-types.ts is generated from the committed API schema (shared-cases/openapi.json, which the backend's suite
 *  keeps current): after an API change, `scripts/dev.sh gen-types` rewrites both. */
describe("api-types.ts", () => {
  it("is generated from the current schema", async () => {
    const schema = new URL("../../../shared-cases/openapi.json", import.meta.url);
    const fresh = astToString(await openapiTS(schema));
    const body = (s: string) => s.replace(/^\/\*\*[\s\S]*?\*\/\s*/, "").trim();
    expect(body(readFileSync(new URL("./api-types.ts", import.meta.url), "utf8"))).toBe(body(fresh));
  }, 20_000);
});
