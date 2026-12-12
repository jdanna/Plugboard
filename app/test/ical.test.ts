/** The text escape and the line fold of the iCalendar feed (services/ical.ts, RFC 5545 sections 3.1 and 3.3.11). */
import { describe, expect, it } from "vitest";
import { escape, fold } from "../src/services/ical";

describe("ical escape", () => {
  it("escapes the backslash, the semicolon, the comma and line breaks", () => {
    expect(escape("Review; sign; send")).toBe("Review\\; sign\\; send");
    expect(escape("a\\b")).toBe("a\\\\b");
    expect(escape("a,b")).toBe("a\\,b");
    expect(escape("one\r\ntwo\rthree\nfour")).toBe("one\\ntwo\\nthree\\nfour");
  });

  it("escapes the backslash before the other characters", () => {
    expect(escape("\\;")).toBe("\\\\\\;");
  });
});

describe("ical fold", () => {
  const utf8 = new TextEncoder();

  it("keeps a line of 75 octets whole", () => {
    const line = "x".repeat(75);
    expect(fold(line)).toBe(line);
  });

  it("folds at 75 octets and starts each continued line with a space", () => {
    const out = fold("y".repeat(200)).split("\r\n");
    expect(out.length).toBeGreaterThan(1);
    for (const part of out) expect(utf8.encode(part).length).toBeLessThanOrEqual(75);
    for (const part of out.slice(1)) expect(part.startsWith(" ")).toBe(true);
    expect(out.map((p, i) => (i ? p.slice(1) : p)).join("")).toBe("y".repeat(200));
  });

  it("never splits a UTF-8 character", () => {
    const out = fold("é".repeat(60)).split("\r\n");
    for (const part of out) expect(utf8.encode(part).length).toBeLessThanOrEqual(75);
    expect(out.map((p, i) => (i ? p.slice(1) : p)).join("")).toBe("é".repeat(60));
  });
});
