import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/** Code outside `fields/` doesn't branch on a column's type key: it asks the type (helpers in fields/types.ts, read from
 *  `/meta`, or the type's entry in FIELD_UI / VIEWS). The keys come from the backend's field types (app/src/fields). */
const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, "..");
const backendFields = join(src, "../../app/src/fields");
const keys = readdirSync(backendFields).filter((f) => f.endsWith(".ts"))
  .flatMap((f) => [...readFileSync(join(backendFields, f), "utf8").matchAll(/^\s+static (?:override )?key = "(\w+)"/gm)].map((m) => m[1]));
const KEY = `"(?:${keys.join("|")})"`;
const patterns = [
  new RegExp(`\\.type\\s*[!=]==?\\s*${KEY}`),  // f.type === "button"
  new RegExp(`${KEY}\\s*[!=]==?\\s*[\\w?.]*\\.type\\b`),  // "button" === f.type
  new RegExp(`\\[[^\\]]*${KEY}[^\\]]*\\]\\.includes\\([\\w?.]*\\.type\\)`),  // ["number", "formula"].includes(f.type)
  new RegExp(`\\b[A-Z_]{3,}\\.(?:includes|has)\\([\\w?.]*\\.type\\)`),  // TYPE_LIST.includes(f.type)
  new RegExp(`case ${KEY}:`),  // switch (f.type)
];

/** Where a per-type branch is the point: the column dialog's config forms (one per type, in the lazy dialog chunk). */
const ALLOWED: Record<string, RegExp> = { "board/FieldDialog.tsx": /^\s*case "\w+":/ };

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(name) && !name.endsWith(".test.ts") ? [p] : [];
  });
}

describe("field types", () => {
  it("knows the backend's type keys", () => expect(keys).toEqual(expect.arrayContaining(["text", "button", "connection", "formula"])));

  it("aren't compared by key outside fields/", () => {
    const hits: string[] = [];
    for (const file of files(src)) {
      const rel = relative(src, file);
      if (rel.startsWith("fields/")) continue;
      readFileSync(file, "utf8").split("\n").forEach((line, i) => {
        if (patterns.some((p) => p.test(line)) && !ALLOWED[rel]?.test(line)) hits.push(`${rel}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(hits).toEqual([]);
  });

  it("catches the usual shapes", () => {
    const bad = ['f.type === "button"', 'field?.type !== "formula"', '["single_select", "multi_select"].includes(field.type)',
      'VALUE_GROUP_TYPES.includes(f.type)', '    case "connection":', '"date" === f.type'];
    const fine = ['e.type === "updated"', 'setting.type === "group"', 'a.actor.type === "api"', 'isClickable(f.type)'];
    for (const line of bad) expect(patterns.some((p) => p.test(line)), line).toBe(true);
    for (const line of fine) expect(patterns.some((p) => p.test(line)), line).toBe(false);
  });
});
