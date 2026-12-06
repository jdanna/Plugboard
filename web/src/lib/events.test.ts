import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** Live updates read the server's event registry (`eventType(m.t)` flags), not event names. */
describe("realtime.ts", () => {
  const src = readFileSync(new URL("./realtime.ts", import.meta.url), "utf8");
  it("doesn't classify events by name", () => {
    expect(src.match(/m\.t\.startsWith|\.test\(m\.t\)|m\.t\s*[!=]==|"(?:row|rows|board|notebook|pane|field|group|view|comment|subitems|links)\.\w+"/g)).toBeNull();
  });
});
