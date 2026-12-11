/** The escape of board values in GitHub Markdown (integrations/github/markdown.ts), against the bypasses of review
 *  finding S-L1. Each case is a value that GitHub read as a mention or an issue reference before the fix. */
import { describe, expect, it } from "vitest";
import { escapeValue } from "../src/integrations/github/markdown";

const Z = "​";

/** What GitHub reads as a mention (`@x`) or a reference (`#1`, `o/r#1`, an issue address) after it decodes the
 *  entities, with the zero-width space as a break: a stand-in for GitHub's own reading. */
function live(text: string): string[] {
  const decoded = text.replace(/&#x([0-9a-f]+);/gi, (_m, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&commat;/g, "@").replace(/&num;/g, "#");
  const out: string[] = [];
  for (const m of decoded.matchAll(/(?<![A-Za-z0-9_])@[A-Za-z0-9][A-Za-z0-9-]*(\/[A-Za-z0-9_.-]+)?/g)) out.push(m[0]);
  for (const m of decoded.matchAll(/(?<![A-Za-z0-9_])(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d+/g)) out.push(m[0]);
  for (const m of decoded.matchAll(/https?:\/\/github\.com\/[^\s/]+\/[^\s/]+\/(?:issues|pull|discussions)\/\d+/g)) out.push(m[0]);
  return out;
}

const BYPASSES = [
  "@@org/team", "`@org/team", "&#64;org/team", "&#x40;user", "&#35;12", "o/r&#35;5", "&commat;org/team", "&num;7",
  "https://github.com/o/r/issues/5", "see https://github.com/acme/web/pull/12 now", "x`@alex`", "(`#12`)",
];

describe("bypasses of the escape (S-L1)", () => {
  it("each one reads as a mention or a reference without the escape", () => {
    for (const text of BYPASSES) expect(live(text), text).not.toEqual([]);
  });

  it("names nobody and links no issue after the escape", () => {
    for (const text of BYPASSES) expect(live(escapeValue(text)), text).toEqual([]);
  });

  it("keeps the visible text: only zero-width spaces are added", () => {
    for (const text of BYPASSES) expect(escapeValue(text).replaceAll(Z, ""), text).toBe(text);
  });

  it("is idempotent", () => {
    for (const text of BYPASSES) {
      const once = escapeValue(text);
      expect(escapeValue(once), text).toBe(once);
    }
  });

  it("keeps an email address, an ampersand in text, a word with a sign, and the plain address of a repository", () => {
    for (const text of ["joe@example.com", "AT&T and R&D", "a & b", "a#1", "https://github.com/acme/web", "WEB-120", "# Heading", "#hashtag"]) {
      expect(escapeValue(text), text).toBe(text);
    }
  });
});
