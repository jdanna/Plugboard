/** Outgoing webhook signatures against the cases both sides must pass (shared-cases/webhook_signatures.json), and the
 *  URL guard of services/webhooks.ts. */
import { describe, expect, it } from "vitest";
import cases from "../../shared-cases/webhook_signatures.json";
import { BlockedURL, checkUrl, sign } from "../src/services/webhooks";

describe("webhook signatures", () => {
  for (const c of cases.cases) {
    it(`signs t=${c.t} (${c.body.length} chars)`, async () => {
      expect(await sign(c.secret, c.body, c.t)).toBe(c.header);
    });
  }
});

describe("webhook URL guard", () => {
  const blocked = ["ftp://example.com/x", "file:///etc/passwd", "http://localhost/x", "http://LOCALHOST./x", "http://127.0.0.1/x",
    "http://2130706433/x", "http://0x7f.1/x", "http://[::1]/x", "http://[::ffff:127.0.0.1]/x", "http://169.254.169.254/latest/meta-data",
    "http://metadata.google.internal/x", "http://0.0.0.0/x", "http://224.0.0.1/x", "http://240.0.0.1/x", "http://[fe80::1]/x", "http://postgres:5432/"];
  for (const url of blocked) it(`refuses ${url}`, () => expect(() => checkUrl(url)).toThrow(BlockedURL));

  it("allows public hosts", () => {
    expect(checkUrl("https://example.com/hook")).toBe(true);
    expect(checkUrl("https://8.8.8.8/hook")).toBe(true);
    expect(checkUrl("https://[2606:4700:4700::1111]/hook")).toBe(true);
  });

  it("marks private addresses as not public", () => {
    expect(checkUrl("http://10.0.0.5/hook")).toBe(false);
    expect(checkUrl("http://192.168.1.1/hook")).toBe(false);
    expect(checkUrl("http://[fd00::1]/hook")).toBe(false);
  });
});
