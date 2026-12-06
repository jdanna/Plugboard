/** The edition rule (src/edition.ts): shared code never imports src/saas/, and the self-hosted entry never reaches it.
 *  The open-source export leaves src/saas/ out, so a break here is a break of the self-hosted build. */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = resolve(__dirname, "../src");
const SAAS = join(SRC, "saas");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(n) ? [p] : [];
  });
}

/** The relative imports of a file (static, dynamic and side-effect), as absolute paths. */
function imports(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const out: string[] = [];
  for (const m of text.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["'](\.{1,2}\/[^"']+)["']/g)) {
    const base = resolve(dirname(file), m[1]);
    const hit = [`${base}.ts`, `${base}.tsx`, join(base, "index.ts"), base].find((p) => { try { return statSync(p).isFile(); } catch { return false; } });
    if (hit) out.push(hit);
  }
  return out;
}

const inSaas = (p: string) => p === SAAS || p.startsWith(SAAS + "/");
/** The SaaS entry is the one shared-folder file that loads src/saas/. */
const SAAS_ENTRY = join(SRC, "index.ts");

describe("edition rule", () => {
  it("no file outside src/saas/ imports from it (except the SaaS entry)", () => {
    const bad = files(SRC)
      .filter((f) => !inSaas(f) && f !== SAAS_ENTRY)
      .flatMap((f) => imports(f).filter(inSaas).map((i) => `${relative(SRC, f)} → ${relative(SRC, i)}`));
    expect(bad).toEqual([]);
  });

  it("the self-hosted entry never reaches src/saas/", () => {
    const seen = new Set<string>();
    const stack = [join(SRC, "selfhost.ts")];
    while (stack.length) {
      const f = stack.pop()!;
      if (seen.has(f)) continue;
      seen.add(f);
      stack.push(...imports(f));
    }
    expect([...seen].filter(inSaas)).toEqual([]);
    expect(seen.has(join(SRC, "tenant.ts"))).toBe(true);
  });
});
