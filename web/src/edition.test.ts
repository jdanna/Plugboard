/** The edition rule (src/edition.tsx): shared code reaches src/saas/ only through src/edition.tsx, and the self-hosted
 *  edition file exports the same names. The open-source export leaves src/saas/ out. */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import * as hosted from "./edition";
import * as selfhost from "./edition.selfhost";

const SRC = __dirname;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(n) ? [p] : [];
  });
}

describe("edition rule", () => {
  it("no shared file imports src/saas/ (only src/edition.tsx does)", () => {
    const bad = files(SRC)
      .filter((f) => !relative(SRC, f).startsWith("saas/") && relative(SRC, f) !== "edition.tsx")
      .filter((f) => /from\s+["'][./]*\/?saas\/|import\(\s*["'][./]*\/?saas\//.test(readFileSync(f, "utf8")))
      .map((f) => relative(SRC, f));
    expect(bad).toEqual([]);
  });

  it("both edition files export the same names", () => {
    expect(Object.keys(selfhost).sort()).toEqual(Object.keys(hosted).sort());
  });
});
